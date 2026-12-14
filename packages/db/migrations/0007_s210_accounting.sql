-- S210 accounting core: chart of accounts, fiscal years and periods, cost centers and dimensions,
-- currencies and exchange rates, double-entry journals and the posting engine (voucher numbering,
-- reversal, period close/reopen), reconciliation checks.
--
-- Safeguards enforced IN THE DATABASE (not only the API):
--   * debit = credit (transaction and base currency) for every booked journal — deferred constraint trigger
--   * exact NUMERIC arithmetic; amounts limited to the currency's decimals; base rounded half-up once per line
--   * posted journals and their lines cannot be updated or deleted (only posted -> reversed by the engine)
--   * only the engine (functions owned by rar_ledger) can post, submit, reverse, close and reopen
--   * no posting into a closed period: posting holds FOR SHARE on the period row, closing takes FOR UPDATE
--   * duplicate posting: one booked journal per (company, source_type, source_id); idempotency keys unique
--   * no cross-company lines: every line FK includes (tenant_id, company_id)
SET search_path = app;

-- ---------------------------------------------------------------------------------------------
-- Currencies (global reference) and exchange rates (company-level)
-- ---------------------------------------------------------------------------------------------
CREATE TABLE currencies (
  code char(3) PRIMARY KEY CHECK (code ~ '^[A-Z]{3}$'),
  name text NOT NULL,
  decimals int NOT NULL CHECK (decimals BETWEEN 0 AND 4)
);
INSERT INTO currencies VALUES
  ('BDT', 'Bangladeshi taka', 2), ('USD', 'US dollar', 2), ('EUR', 'Euro', 2), ('GBP', 'Pound sterling', 2),
  ('INR', 'Indian rupee', 2), ('CNY', 'Chinese yuan', 2), ('JPY', 'Japanese yen', 0), ('AED', 'UAE dirham', 2),
  ('SAR', 'Saudi riyal', 2), ('SGD', 'Singapore dollar', 2), ('MYR', 'Malaysian ringgit', 2), ('KWD', 'Kuwaiti dinar', 3);

ALTER TABLE companies ADD FOREIGN KEY (base_currency) REFERENCES currencies(code);
ALTER TABLE price_lists ADD FOREIGN KEY (currency) REFERENCES currencies(code);
-- Journals at or above this base amount need maker-checker approval; NULL = never required.
ALTER TABLE companies ADD COLUMN journal_approval_threshold numeric(20,4) CHECK (journal_approval_threshold >= 0);

CREATE TABLE exchange_rates (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  currency char(3) NOT NULL REFERENCES currencies(code),
  rate_date date NOT NULL,
  rate numeric(20,10) NOT NULL CHECK (rate > 0),            -- base units per 1 unit of currency
  source text NOT NULL DEFAULT 'manual' CHECK (length(source) <= 60),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, company_id, currency, rate_date),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies(tenant_id, id)
);

/** Rate on or before a date; 1 for the base currency; NULL when no rate exists (callers refuse). */
CREATE FUNCTION fx_rate(p_currency char(3), p_date date) RETURNS numeric LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN p_currency = (SELECT base_currency FROM app.companies WHERE id = app.current_company()) THEN 1::numeric
    ELSE (SELECT rate FROM app.exchange_rates WHERE tenant_id = app.current_tenant() AND company_id = app.current_company()
           AND currency = p_currency AND rate_date <= p_date ORDER BY rate_date DESC LIMIT 1) END
$$;

-- ---------------------------------------------------------------------------------------------
-- Chart of accounts
-- ---------------------------------------------------------------------------------------------
CREATE TABLE account_groups (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  parent_id uuid,
  code text NOT NULL CHECK (code ~ '^[0-9A-Z][0-9A-Z-]{0,19}$'),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  nature text NOT NULL CHECK (nature IN ('asset', 'liability', 'equity', 'income', 'expense')),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, company_id, code),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies(tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, parent_id) REFERENCES account_groups(tenant_id, company_id, id)
);

CREATE TABLE accounts (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  group_id uuid NOT NULL,
  code text NOT NULL CHECK (code ~ '^[0-9A-Z][0-9A-Z-]{0,19}$'),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 150),
  nature text NOT NULL CHECK (nature IN ('asset', 'liability', 'equity', 'income', 'expense')),
  -- control accounts are fed by subledgers: receivable/payable lines need a party; inventory only from S220
  control_kind text NOT NULL DEFAULT 'none' CHECK (control_kind IN ('none', 'receivable', 'payable', 'inventory', 'tax')),
  allow_manual boolean NOT NULL DEFAULT true,
  currency char(3) REFERENCES currencies(code),          -- NULL = any currency
  requires_cost_center boolean NOT NULL DEFAULT false,
  -- system roles the engine looks up: opening_balance_equity, fx_rounding, retained_earnings
  system_role text CHECK (system_role IN ('opening_balance_equity', 'fx_rounding', 'retained_earnings')),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'archived')),
  version int NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, company_id, code),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, group_id) REFERENCES account_groups(tenant_id, company_id, id),
  CHECK (control_kind <> 'inventory' OR NOT allow_manual)
);
CREATE UNIQUE INDEX accounts_system_role ON accounts (tenant_id, company_id, system_role) WHERE system_role IS NOT NULL;
CREATE TRIGGER bump_version BEFORE UPDATE ON accounts FOR EACH ROW EXECUTE FUNCTION bump_version();

-- Account nature always follows its group.
CREATE FUNCTION account_nature_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
BEGIN
  NEW.nature := (SELECT nature FROM account_groups WHERE tenant_id = NEW.tenant_id AND id = NEW.group_id);
  RETURN NEW;
END$$;
CREATE TRIGGER account_nature_guard BEFORE INSERT OR UPDATE OF group_id ON accounts FOR EACH ROW EXECUTE FUNCTION account_nature_guard();

-- S200 company configuration now gets its account links.
ALTER TABLE party_companies ADD FOREIGN KEY (tenant_id, company_id, receivable_account_id) REFERENCES accounts(tenant_id, company_id, id);
ALTER TABLE party_companies ADD FOREIGN KEY (tenant_id, company_id, payable_account_id) REFERENCES accounts(tenant_id, company_id, id);
ALTER TABLE product_companies ADD FOREIGN KEY (tenant_id, company_id, income_account_id) REFERENCES accounts(tenant_id, company_id, id);
ALTER TABLE product_companies ADD FOREIGN KEY (tenant_id, company_id, expense_account_id) REFERENCES accounts(tenant_id, company_id, id);
ALTER TABLE product_companies ADD FOREIGN KEY (tenant_id, company_id, inventory_account_id) REFERENCES accounts(tenant_id, company_id, id);
ALTER TABLE product_companies ADD FOREIGN KEY (tenant_id, company_id, cogs_account_id) REFERENCES accounts(tenant_id, company_id, id);

-- ---------------------------------------------------------------------------------------------
-- Cost centers and financial dimensions
-- ---------------------------------------------------------------------------------------------
CREATE TABLE cost_centers (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  code text NOT NULL CHECK (code ~ '^[0-9A-Z][0-9A-Z-]{0,19}$'),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'archived')),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, company_id, code),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies(tenant_id, id)
);

CREATE TABLE dimension_types (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  code text NOT NULL CHECK (code ~ '^[0-9A-Z][0-9A-Z-]{0,19}$'),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, company_id, code),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies(tenant_id, id)
);
CREATE TABLE dimension_values (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  type_id uuid NOT NULL,
  code text NOT NULL CHECK (code ~ '^[0-9A-Z][0-9A-Z-]{0,19}$'),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'archived')),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, company_id, type_id, code),
  UNIQUE (tenant_id, company_id, type_id, id),
  FOREIGN KEY (tenant_id, company_id, type_id) REFERENCES dimension_types(tenant_id, company_id, id)
);

-- ---------------------------------------------------------------------------------------------
-- Fiscal years and periods
-- ---------------------------------------------------------------------------------------------
CREATE TABLE fiscal_years (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  code text NOT NULL CHECK (code ~ '^[0-9A-Z][0-9A-Z-]{1,11}$'),
  start_date date NOT NULL,
  end_date date NOT NULL,
  state text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'closed')),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, company_id, code),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies(tenant_id, id),
  CHECK (end_date > start_date AND end_date < start_date + 400),
  EXCLUDE USING gist (tenant_id WITH =, company_id WITH =, daterange(start_date, end_date, '[]') WITH &&)
);

CREATE TABLE periods (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  fiscal_year_id uuid NOT NULL,
  number int NOT NULL CHECK (number BETWEEN 1 AND 13),
  start_date date NOT NULL,
  end_date date NOT NULL,
  state text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'closed')),
  closed_at timestamptz,
  closed_by uuid REFERENCES users(id),
  reopen_count int NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, company_id, fiscal_year_id, number),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, fiscal_year_id) REFERENCES fiscal_years(tenant_id, company_id, id),
  CHECK (end_date >= start_date),
  EXCLUDE USING gist (tenant_id WITH =, company_id WITH =, daterange(start_date, end_date, '[]') WITH &&)
);

-- ---------------------------------------------------------------------------------------------
-- Voucher numbering, journals, lines
-- ---------------------------------------------------------------------------------------------
CREATE TABLE voucher_series (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  voucher_type text NOT NULL,
  fiscal_year_id uuid NOT NULL,
  next_number bigint NOT NULL DEFAULT 1 CHECK (next_number >= 1),
  PRIMARY KEY (tenant_id, company_id, voucher_type, fiscal_year_id),
  FOREIGN KEY (tenant_id, company_id, fiscal_year_id) REFERENCES fiscal_years(tenant_id, company_id, id)
);

CREATE TABLE journals (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  -- JV manual, OB opening, RV reversal; SI/PI/RC/PM/IV reserved for S220+ engines
  voucher_type text NOT NULL CHECK (voucher_type IN ('JV', 'OB', 'RV', 'SI', 'PI', 'RC', 'PM', 'IV')),
  voucher_no text,
  journal_date date NOT NULL,
  period_id uuid,
  currency char(3) NOT NULL REFERENCES currencies(code),
  exchange_rate numeric(20,10) NOT NULL DEFAULT 1 CHECK (exchange_rate > 0),
  narration text NOT NULL CHECK (length(narration) BETWEEN 1 AND 500),
  source_type text NOT NULL DEFAULT 'manual' CHECK (source_type ~ '^[a-z_]{3,30}$'),
  source_id text CHECK (length(source_id) <= 100),
  idempotency_key text CHECK (length(idempotency_key) BETWEEN 8 AND 100),
  state text NOT NULL DEFAULT 'draft' CHECK (state IN ('draft', 'pending_approval', 'posted', 'reversed')),
  reversal_of uuid,
  reversed_by uuid,
  amends uuid,
  approval_request_id uuid,
  total_base numeric(20,4),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  posted_by uuid REFERENCES users(id),
  posted_at timestamptz,
  version int NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies(tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, period_id) REFERENCES periods(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, reversal_of) REFERENCES journals(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, reversed_by) REFERENCES journals(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, amends) REFERENCES journals(tenant_id, company_id, id),
  CHECK ((state IN ('posted', 'reversed')) = (voucher_no IS NOT NULL AND period_id IS NOT NULL AND posted_at IS NOT NULL)),
  CHECK ((state = 'reversed') = (reversed_by IS NOT NULL))
);
CREATE UNIQUE INDEX journals_voucher_no ON journals (tenant_id, company_id, voucher_no) WHERE voucher_no IS NOT NULL;
CREATE UNIQUE INDEX journals_idempotency ON journals (tenant_id, company_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
-- one live booking per source document (a reversed booking frees the source for a corrected one)
CREATE UNIQUE INDEX journals_one_booking_per_source ON journals (tenant_id, company_id, source_type, source_id)
  WHERE source_id IS NOT NULL AND state IN ('pending_approval', 'posted');
CREATE UNIQUE INDEX journals_one_reversal ON journals (tenant_id, company_id, reversal_of) WHERE reversal_of IS NOT NULL;
CREATE INDEX journals_date ON journals (tenant_id, company_id, journal_date) WHERE state IN ('posted', 'reversed');

CREATE TABLE journal_lines (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  journal_id uuid NOT NULL,
  line_no int NOT NULL CHECK (line_no BETWEEN 1 AND 10000),
  account_id uuid NOT NULL,
  party_id uuid,
  debit numeric(20,4) NOT NULL DEFAULT 0 CHECK (debit >= 0),
  credit numeric(20,4) NOT NULL DEFAULT 0 CHECK (credit >= 0),
  debit_base numeric(20,4),
  credit_base numeric(20,4),
  cost_center_id uuid,
  description text CHECK (length(description) <= 300),
  -- S220 contract: inventory journals carry the moved variant and quantity per line
  variant_id uuid,
  quantity numeric(20,6),
  is_system boolean NOT NULL DEFAULT false,            -- engine-added FX rounding line
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, journal_id, line_no),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, journal_id) REFERENCES journals(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, account_id) REFERENCES accounts(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES party_companies(tenant_id, company_id, party_id),
  FOREIGN KEY (tenant_id, company_id, cost_center_id) REFERENCES cost_centers(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, variant_id) REFERENCES product_variants(tenant_id, id),
  CHECK (is_system OR ((debit > 0) <> (credit > 0))),
  CHECK (NOT is_system OR (debit = 0 AND credit = 0 AND debit_base IS NOT NULL)),
  CHECK ((debit_base IS NULL) = (credit_base IS NULL))
);
CREATE INDEX journal_lines_account ON journal_lines (tenant_id, company_id, account_id);
CREATE INDEX journal_lines_journal ON journal_lines (tenant_id, journal_id);

CREATE TABLE journal_line_dimensions (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  line_id uuid NOT NULL,
  type_id uuid NOT NULL,
  value_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, line_id, type_id),
  FOREIGN KEY (tenant_id, company_id, line_id) REFERENCES journal_lines(tenant_id, company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, company_id, type_id, value_id) REFERENCES dimension_values(tenant_id, company_id, type_id, id)
);

-- ---------------------------------------------------------------------------------------------
-- Immutability guards. current_user is 'rar_ledger' only inside the engine's SECURITY DEFINER functions.
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION journal_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
DECLARE engine boolean := current_user = 'rar_ledger';
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'draft' OR NEW.voucher_no IS NOT NULL OR NEW.posted_at IS NOT NULL OR NEW.reversed_by IS NOT NULL
       OR (NEW.reversal_of IS NOT NULL AND NOT engine) OR (NEW.voucher_type IN ('RV') AND NOT engine) THEN
      RAISE EXCEPTION 'JOURNAL_ENGINE_ONLY' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    IF OLD.state <> 'draft' THEN RAISE EXCEPTION 'JOURNAL_POSTED_IMMUTABLE' USING ERRCODE = '42501'; END IF;
    RETURN OLD;
  END IF;
  -- UPDATE
  IF OLD.state IN ('posted', 'reversed') THEN
    IF engine AND OLD.state = 'posted' AND NEW.state = 'reversed' AND OLD.reversed_by IS NULL AND NEW.reversed_by IS NOT NULL
       AND (to_jsonb(NEW) - ARRAY['state', 'reversed_by', 'version']) = (to_jsonb(OLD) - ARRAY['state', 'reversed_by', 'version']) THEN
      NEW.version := OLD.version + 1;
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'JOURNAL_POSTED_IMMUTABLE' USING ERRCODE = '42501';
  END IF;
  IF NEW.state <> OLD.state AND NOT engine THEN RAISE EXCEPTION 'JOURNAL_ENGINE_ONLY' USING ERRCODE = '42501'; END IF;
  IF NOT engine AND (NEW.voucher_no IS DISTINCT FROM OLD.voucher_no OR NEW.period_id IS DISTINCT FROM OLD.period_id
       OR NEW.posted_at IS DISTINCT FROM OLD.posted_at OR NEW.posted_by IS DISTINCT FROM OLD.posted_by
       OR NEW.total_base IS DISTINCT FROM OLD.total_base OR NEW.approval_request_id IS DISTINCT FROM OLD.approval_request_id
       OR NEW.created_by IS DISTINCT FROM OLD.created_by OR NEW.reversal_of IS DISTINCT FROM OLD.reversal_of) THEN
    RAISE EXCEPTION 'JOURNAL_ENGINE_ONLY' USING ERRCODE = '42501';
  END IF;
  IF OLD.state = 'pending_approval' AND NOT engine THEN RAISE EXCEPTION 'JOURNAL_LOCKED_FOR_APPROVAL' USING ERRCODE = '55000'; END IF;
  NEW.version := OLD.version + 1;
  RETURN NEW;
END$$;
CREATE TRIGGER journal_guard BEFORE INSERT OR UPDATE OR DELETE ON journals FOR EACH ROW EXECUTE FUNCTION journal_guard();

CREATE FUNCTION journal_line_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
DECLARE st text; jid uuid := coalesce(NEW.journal_id, OLD.journal_id); tid uuid := coalesce(NEW.tenant_id, OLD.tenant_id);
BEGIN
  SELECT state INTO st FROM journals WHERE tenant_id = tid AND id = jid;
  IF st IS DISTINCT FROM 'draft' THEN
    -- the engine may fill base amounts / add the rounding line while the journal is still being posted
    IF NOT (current_user = 'rar_ledger' AND st = 'pending_approval') THEN
      RAISE EXCEPTION 'JOURNAL_POSTED_IMMUTABLE' USING ERRCODE = '42501';
    END IF;
  END IF;
  IF TG_OP <> 'DELETE' AND current_user <> 'rar_ledger' AND (NEW.debit_base IS NOT NULL OR NEW.is_system) THEN
    RAISE EXCEPTION 'JOURNAL_ENGINE_ONLY' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.journal_id <> OLD.journal_id OR NEW.company_id <> OLD.company_id) THEN
    RAISE EXCEPTION 'JOURNAL_ENGINE_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN coalesce(NEW, OLD);
END$$;
CREATE TRIGGER journal_line_guard BEFORE INSERT OR UPDATE OR DELETE ON journal_lines FOR EACH ROW EXECUTE FUNCTION journal_line_guard();

CREATE FUNCTION journal_dimension_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
DECLARE st text;
BEGIN
  SELECT j.state INTO st FROM journal_lines l JOIN journals j ON j.tenant_id = l.tenant_id AND j.id = l.journal_id
   WHERE l.tenant_id = coalesce(NEW.tenant_id, OLD.tenant_id) AND l.id = coalesce(NEW.line_id, OLD.line_id);
  IF st IS DISTINCT FROM 'draft' AND current_user <> 'rar_ledger' THEN RAISE EXCEPTION 'JOURNAL_POSTED_IMMUTABLE' USING ERRCODE = '42501'; END IF;
  RETURN coalesce(NEW, OLD);
END$$;
CREATE TRIGGER journal_dimension_guard BEFORE INSERT OR UPDATE OR DELETE ON journal_line_dimensions FOR EACH ROW EXECUTE FUNCTION journal_dimension_guard();

-- Defense in depth: at COMMIT every booked journal balances in transaction and base currency.
CREATE FUNCTION journal_balance_check() RETURNS trigger LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
DECLARE d numeric; c numeric; db numeric; cb numeric; n int; nb int;
BEGIN
  IF NEW.state NOT IN ('posted', 'reversed') THEN RETURN NULL; END IF;
  SELECT coalesce(sum(debit), 0), coalesce(sum(credit), 0), coalesce(sum(debit_base), 0), coalesce(sum(credit_base), 0), count(*), count(debit_base)
    INTO d, c, db, cb, n, nb FROM journal_lines WHERE tenant_id = NEW.tenant_id AND journal_id = NEW.id AND NOT is_system;
  IF d <> c THEN RAISE EXCEPTION 'JOURNAL_UNBALANCED % <> %', d, c USING ERRCODE = '23514'; END IF;
  SELECT coalesce(sum(debit_base), 0), coalesce(sum(credit_base), 0), count(*), count(debit_base)
    INTO db, cb, n, nb FROM journal_lines WHERE tenant_id = NEW.tenant_id AND journal_id = NEW.id;
  IF n < 2 OR nb <> n THEN RAISE EXCEPTION 'JOURNAL_INCOMPLETE' USING ERRCODE = '23514'; END IF;
  IF db <> cb OR db <> NEW.total_base THEN RAISE EXCEPTION 'JOURNAL_UNBALANCED_BASE % <> %', db, cb USING ERRCODE = '23514'; END IF;
  RETURN NULL;
END$$;
CREATE CONSTRAINT TRIGGER journal_balance_check AFTER INSERT OR UPDATE ON journals DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION journal_balance_check();

-- Base currency cannot change once anything is booked.
CREATE FUNCTION base_currency_lock() RETURNS trigger LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
BEGIN
  IF NEW.base_currency <> OLD.base_currency AND EXISTS (SELECT 1 FROM journals WHERE tenant_id = OLD.tenant_id AND company_id = OLD.id AND state IN ('posted', 'reversed')) THEN
    RAISE EXCEPTION 'BASE_CURRENCY_LOCKED' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END$$;
CREATE TRIGGER base_currency_lock BEFORE UPDATE OF base_currency ON companies FOR EACH ROW EXECUTE FUNCTION base_currency_lock();

-- Valuation method is fixed for S220 once a product has been booked with a quantity.
CREATE FUNCTION valuation_lock() RETURNS trigger LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
BEGIN
  IF NEW.valuation_method <> OLD.valuation_method AND EXISTS (
       SELECT 1 FROM journal_lines l JOIN product_variants v ON v.tenant_id = l.tenant_id AND v.id = l.variant_id
        WHERE l.tenant_id = OLD.tenant_id AND l.company_id = OLD.company_id AND v.product_id = OLD.product_id) THEN
    RAISE EXCEPTION 'VALUATION_METHOD_LOCKED' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END$$;
CREATE TRIGGER valuation_lock BEFORE UPDATE OF valuation_method ON product_companies FOR EACH ROW EXECUTE FUNCTION valuation_lock();

-- ---------------------------------------------------------------------------------------------
-- Posting engine (SECURITY DEFINER, owned by rar_ledger; RLS still applies to rar_ledger)
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION ledger_post(p_journal uuid) RETURNS TABLE (voucher_no text, period_id uuid, total_base numeric)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE
  j journals%ROWTYPE; p periods%ROWTYPE; fy fiscal_years%ROWTYPE; base char(3); bdec int; cdec int;
  bad text; sd numeric; sc numeric; bd numeric; bc numeric; diff numeric; nlines int; rnd uuid; num bigint; vno text;
BEGIN
  IF current_company() IS NULL OR current_app_user() IS NULL THEN RAISE EXCEPTION 'SCOPE' USING ERRCODE = '42501'; END IF;
  SELECT * INTO j FROM journals WHERE id = p_journal AND company_id = current_company() FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'JOURNAL_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;
  IF j.state IN ('posted', 'reversed') THEN RAISE EXCEPTION 'JOURNAL_ALREADY_POSTED' USING ERRCODE = '55000'; END IF;

  -- period: FOR SHARE blocks a concurrent close until this transaction ends, and a close that
  -- committed first is seen here (the row is re-read after the lock wait).
  SELECT * INTO p FROM periods WHERE company_id = j.company_id AND j.journal_date BETWEEN start_date AND end_date FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NO_OPEN_PERIOD' USING ERRCODE = '55000'; END IF;
  IF p.state <> 'open' THEN RAISE EXCEPTION 'PERIOD_CLOSED' USING ERRCODE = '55000'; END IF;
  SELECT * INTO fy FROM fiscal_years WHERE id = p.fiscal_year_id;
  IF fy.state <> 'open' THEN RAISE EXCEPTION 'PERIOD_CLOSED' USING ERRCODE = '55000'; END IF;

  SELECT c.base_currency, cb.decimals INTO base, bdec FROM companies c JOIN currencies cb ON cb.code = c.base_currency WHERE c.id = j.company_id;
  SELECT decimals INTO cdec FROM currencies WHERE code = j.currency;
  IF j.currency = base AND j.exchange_rate <> 1 THEN RAISE EXCEPTION 'BASE_RATE_MUST_BE_ONE' USING ERRCODE = '23514'; END IF;

  -- line validations: first failing line (by line_no) decides the message
  SELECT x.problem INTO bad FROM (
    SELECT l.line_no, CASE
        WHEN a.state <> 'active' THEN 'ACCOUNT_ARCHIVED ' || a.code
        WHEN a.currency IS NOT NULL AND a.currency <> j.currency THEN 'ACCOUNT_CURRENCY ' || a.code
        WHEN a.requires_cost_center AND l.cost_center_id IS NULL THEN 'COST_CENTER_REQUIRED ' || a.code
        WHEN a.control_kind IN ('receivable', 'payable') AND l.party_id IS NULL THEN 'PARTY_REQUIRED ' || a.code
        WHEN a.control_kind = 'inventory' AND j.source_type NOT IN ('inventory', 'reversal') THEN 'INVENTORY_ACCOUNT_ENGINE_ONLY ' || a.code
        WHEN NOT a.allow_manual AND j.source_type IN ('manual', 'opening') THEN 'MANUAL_POSTING_NOT_ALLOWED ' || a.code
        WHEN l.debit <> round(l.debit, cdec) OR l.credit <> round(l.credit, cdec) THEN 'AMOUNT_PRECISION line ' || l.line_no
        WHEN cc.id IS NOT NULL AND cc.state <> 'active' THEN 'COST_CENTER_ARCHIVED ' || cc.code
      END AS problem
      FROM journal_lines l JOIN accounts a ON a.id = l.account_id AND a.company_id = l.company_id
      LEFT JOIN cost_centers cc ON cc.id = l.cost_center_id AND cc.company_id = l.company_id
     WHERE l.journal_id = j.id AND NOT l.is_system) x
   WHERE x.problem IS NOT NULL ORDER BY x.line_no LIMIT 1;
  IF bad IS NOT NULL THEN RAISE EXCEPTION '%', bad USING ERRCODE = '23514'; END IF;

  SELECT count(*), coalesce(sum(debit), 0), coalesce(sum(credit), 0) INTO nlines, sd, sc FROM journal_lines WHERE journal_id = j.id AND NOT is_system;
  IF nlines < 2 THEN RAISE EXCEPTION 'JOURNAL_NEEDS_TWO_LINES' USING ERRCODE = '23514'; END IF;
  IF sd <> sc THEN RAISE EXCEPTION 'JOURNAL_UNBALANCED % <> %', sd, sc USING ERRCODE = '23514'; END IF;

  -- base amounts: each line converted once, half-up to base decimals (reversals keep the original rate)
  DELETE FROM journal_lines WHERE journal_id = j.id AND is_system;
  UPDATE journal_lines SET debit_base = round(debit * j.exchange_rate, bdec), credit_base = round(credit * j.exchange_rate, bdec)
   WHERE journal_id = j.id;
  SELECT sum(debit_base), sum(credit_base) INTO bd, bc FROM journal_lines WHERE journal_id = j.id;
  diff := bd - bc;
  IF diff <> 0 THEN
    -- conversion rounding only: at most half a minor unit per line, booked to the FX rounding account
    IF abs(diff) > nlines * power(10::numeric, -bdec) / 2 THEN RAISE EXCEPTION 'JOURNAL_UNBALANCED_BASE' USING ERRCODE = '23514'; END IF;
    SELECT id INTO rnd FROM accounts WHERE company_id = j.company_id AND system_role = 'fx_rounding' AND state = 'active';
    IF rnd IS NULL THEN RAISE EXCEPTION 'FX_ROUNDING_ACCOUNT_MISSING' USING ERRCODE = '23514'; END IF;
    INSERT INTO journal_lines (tenant_id, company_id, journal_id, line_no, account_id, debit, credit, debit_base, credit_base, description, is_system)
    VALUES (j.tenant_id, j.company_id, j.id, (SELECT max(line_no) + 1 FROM journal_lines WHERE journal_id = j.id), rnd,
            0, 0, CASE WHEN diff < 0 THEN -diff ELSE 0 END, CASE WHEN diff > 0 THEN diff ELSE 0 END, 'FX rounding', true);
    -- the system line carries base amounts only (zero in transaction currency)
    bd := greatest(bd, bc);
  END IF;

  -- gapless voucher number per company, voucher type and fiscal year (row lock serializes; rollback frees it)
  INSERT INTO voucher_series (tenant_id, company_id, voucher_type, fiscal_year_id) VALUES (j.tenant_id, j.company_id, j.voucher_type, fy.id)
  ON CONFLICT DO NOTHING;
  UPDATE voucher_series s SET next_number = s.next_number + 1
   WHERE s.tenant_id = j.tenant_id AND s.company_id = j.company_id AND s.voucher_type = j.voucher_type AND s.fiscal_year_id = fy.id
  RETURNING s.next_number - 1 INTO num;
  vno := j.voucher_type || '-' || fy.code || '-' || lpad(num::text, 6, '0');

  UPDATE journals SET state = 'posted', voucher_no = vno, period_id = p.id, total_base = bd,
         posted_by = current_app_user(), posted_at = now()
   WHERE id = j.id;
  RETURN QUERY SELECT vno, p.id, bd;
END$$;

/** Draft -> pending_approval (maker-checker); the journal is frozen until approved or recalled. */
CREATE FUNCTION ledger_submit(p_journal uuid, p_approval uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
BEGIN
  UPDATE journals SET state = 'pending_approval', approval_request_id = p_approval
   WHERE id = p_journal AND company_id = current_company() AND state = 'draft';
  IF NOT FOUND THEN RAISE EXCEPTION 'JOURNAL_NOT_DRAFT' USING ERRCODE = '55000'; END IF;
END$$;

/** pending_approval -> draft after a rejection or a failed execution. */
CREATE FUNCTION ledger_recall(p_journal uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
BEGIN
  DELETE FROM journal_lines WHERE journal_id = p_journal AND is_system AND company_id = current_company();
  UPDATE journal_lines SET debit_base = NULL, credit_base = NULL WHERE journal_id = p_journal AND company_id = current_company();
  UPDATE journals SET state = 'draft', approval_request_id = NULL
   WHERE id = p_journal AND company_id = current_company() AND state = 'pending_approval';
END$$;

/**
 * Reverse a posted journal with a mirror journal (same rate, so base amounts mirror exactly), posted
 * through ledger_post into an open period, and mark the original reversed. Returns the reversal id.
 */
CREATE FUNCTION ledger_reverse(p_journal uuid, p_date date, p_reason text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE j journals%ROWTYPE; rid uuid;
BEGIN
  SELECT * INTO j FROM journals WHERE id = p_journal AND company_id = current_company() FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'JOURNAL_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;
  IF j.state = 'reversed' THEN RAISE EXCEPTION 'JOURNAL_ALREADY_REVERSED' USING ERRCODE = '55000'; END IF;
  IF j.state <> 'posted' THEN RAISE EXCEPTION 'JOURNAL_NOT_POSTED' USING ERRCODE = '55000'; END IF;
  IF j.reversal_of IS NOT NULL THEN RAISE EXCEPTION 'REVERSAL_OF_REVERSAL' USING ERRCODE = '55000'; END IF;
  IF p_reason IS NULL OR length(trim(p_reason)) < 3 THEN RAISE EXCEPTION 'REASON_REQUIRED' USING ERRCODE = '23514'; END IF;
  INSERT INTO journals (tenant_id, company_id, voucher_type, journal_date, currency, exchange_rate, narration, source_type, source_id, reversal_of, created_by)
  VALUES (j.tenant_id, j.company_id, 'RV', coalesce(p_date, j.journal_date), j.currency, j.exchange_rate,
          left('Reversal of ' || j.voucher_no || ': ' || trim(p_reason), 500), 'reversal', j.id::text, j.id, current_app_user())
  RETURNING id INTO rid;
  INSERT INTO journal_lines (tenant_id, company_id, journal_id, line_no, account_id, party_id, debit, credit, cost_center_id, description, variant_id, quantity)
  SELECT tenant_id, company_id, rid, line_no, account_id, party_id, credit, debit, cost_center_id, description, variant_id, -quantity
    FROM journal_lines WHERE journal_id = j.id AND NOT is_system;
  INSERT INTO journal_line_dimensions (tenant_id, company_id, line_id, type_id, value_id)
  SELECT d.tenant_id, d.company_id, nl.id, d.type_id, d.value_id
    FROM journal_line_dimensions d JOIN journal_lines ol ON ol.id = d.line_id AND ol.journal_id = j.id
    JOIN journal_lines nl ON nl.journal_id = rid AND nl.line_no = ol.line_no;
  PERFORM ledger_post(rid);
  UPDATE journals SET state = 'reversed', reversed_by = rid WHERE id = j.id;
  RETURN rid;
END$$;

/** Close a period. Waits for in-flight postings (they hold FOR SHARE); refuses with journals awaiting approval. */
CREATE FUNCTION ledger_close_period(p_period uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE p periods%ROWTYPE; n int;
BEGIN
  SELECT * INTO p FROM periods WHERE id = p_period AND company_id = current_company() FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'PERIOD_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;
  IF p.state = 'closed' THEN RAISE EXCEPTION 'PERIOD_ALREADY_CLOSED' USING ERRCODE = '55000'; END IF;
  SELECT count(*) INTO n FROM journals WHERE company_id = p.company_id AND state = 'pending_approval' AND journal_date BETWEEN p.start_date AND p.end_date;
  IF n > 0 THEN RAISE EXCEPTION 'PERIOD_HAS_PENDING_APPROVALS %', n USING ERRCODE = '55000'; END IF;
  UPDATE periods SET state = 'closed', closed_at = now(), closed_by = current_app_user() WHERE id = p.id;
END$$;

CREATE FUNCTION ledger_reopen_period(p_period uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE p periods%ROWTYPE;
BEGIN
  SELECT * INTO p FROM periods WHERE id = p_period AND company_id = current_company() FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'PERIOD_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;
  IF p.state = 'open' THEN RAISE EXCEPTION 'PERIOD_ALREADY_OPEN' USING ERRCODE = '55000'; END IF;
  IF (SELECT state FROM fiscal_years WHERE id = p.fiscal_year_id) = 'closed' THEN RAISE EXCEPTION 'FISCAL_YEAR_CLOSED' USING ERRCODE = '55000'; END IF;
  UPDATE periods SET state = 'open', closed_at = NULL, closed_by = NULL, reopen_count = reopen_count + 1 WHERE id = p.id;
END$$;

CREATE FUNCTION ledger_close_fiscal_year(p_year uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE n int;
BEGIN
  PERFORM 1 FROM fiscal_years WHERE id = p_year AND company_id = current_company() AND state = 'open' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_YEAR_NOT_OPEN' USING ERRCODE = '55000'; END IF;
  SELECT count(*) INTO n FROM periods WHERE fiscal_year_id = p_year AND state = 'open';
  IF n > 0 THEN RAISE EXCEPTION 'FISCAL_YEAR_HAS_OPEN_PERIODS %', n USING ERRCODE = '55000'; END IF;
  UPDATE fiscal_years SET state = 'closed' WHERE id = p_year;
END$$;

/**
 * Reconciliation checks for the current company. Every row must report 0 problems.
 *  unbalanced_journals, missing_base_amounts, voucher_gaps, control_lines_without_party,
 *  trial_balance_difference (base), drafts_with_voucher_number
 */
CREATE FUNCTION ledger_reconcile() RETURNS TABLE (check_name text, problems numeric, detail text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = app, pg_temp AS $$
  WITH booked AS (SELECT * FROM journals WHERE company_id = current_company() AND state IN ('posted', 'reversed')),
  sums AS (
    SELECT b.id, sum(l.debit_base) d, sum(l.credit_base) c, count(*) - count(l.debit_base) missing
      FROM booked b JOIN journal_lines l ON l.journal_id = b.id GROUP BY b.id),
  series AS (
    SELECT regexp_replace(voucher_no, '-[0-9]+$', '') series, count(*) n, max((regexp_match(voucher_no, '([0-9]+)$'))[1]::bigint) mx
      FROM booked GROUP BY 1)
  SELECT 'unbalanced_journals', count(*) FILTER (WHERE d <> c)::numeric, NULL FROM sums
  UNION ALL SELECT 'missing_base_amounts', coalesce(sum(missing), 0)::numeric, NULL FROM sums
  UNION ALL SELECT 'voucher_gaps', coalesce(sum(mx - n), 0)::numeric, string_agg(series, ', ') FILTER (WHERE mx <> n) FROM series
  UNION ALL SELECT 'control_lines_without_party', count(*)::numeric, NULL
    FROM booked b JOIN journal_lines l ON l.journal_id = b.id JOIN accounts a ON a.id = l.account_id
   WHERE a.control_kind IN ('receivable', 'payable') AND l.party_id IS NULL
  UNION ALL SELECT 'trial_balance_difference', coalesce(sum(d) - sum(c), 0), NULL FROM sums
  UNION ALL SELECT 'drafts_with_voucher_number', count(*)::numeric, NULL FROM journals
   WHERE company_id = current_company() AND state IN ('draft', 'pending_approval') AND voucher_no IS NOT NULL
$$;

-- ---------------------------------------------------------------------------------------------
-- RLS, ownership, grants
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['exchange_rates','account_groups','accounts','cost_centers','dimension_types','dimension_values',
                           'fiscal_years','periods','voucher_series','journals','journal_lines','journal_line_dimensions'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY; ALTER TABLE %I FORCE ROW LEVEL SECURITY', t, t);
    EXECUTE format('CREATE POLICY company_scope ON %I USING (tenant_id = current_tenant() AND in_company(company_id)) WITH CHECK (tenant_id = current_tenant() AND in_company(company_id))', t);
  END LOOP;
END$$;

GRANT USAGE ON SCHEMA app TO rar_ledger;
GRANT EXECUTE ON FUNCTION current_tenant(), current_company(), current_app_user(), in_company(uuid) TO rar_ledger;
GRANT SELECT ON companies, memberships, membership_scopes, currencies, accounts, cost_centers, fiscal_years, periods, journals, journal_lines,
  journal_line_dimensions, voucher_series TO rar_ledger;
GRANT INSERT, DELETE ON journal_lines, journal_line_dimensions TO rar_ledger;
GRANT INSERT ON journals, voucher_series TO rar_ledger;
GRANT UPDATE (debit_base, credit_base) ON journal_lines TO rar_ledger;
GRANT UPDATE (state, voucher_no, period_id, total_base, posted_by, posted_at, reversed_by, approval_request_id, version) ON journals TO rar_ledger;
GRANT UPDATE (next_number) ON voucher_series TO rar_ledger;
GRANT UPDATE (state, closed_at, closed_by, reopen_count) ON periods TO rar_ledger;
GRANT UPDATE (state) ON fiscal_years TO rar_ledger;

GRANT CREATE ON SCHEMA app TO rar_ledger;   -- needed only to transfer ownership; revoked below
ALTER FUNCTION ledger_post(uuid) OWNER TO rar_ledger;
ALTER FUNCTION ledger_submit(uuid, uuid) OWNER TO rar_ledger;
ALTER FUNCTION ledger_recall(uuid) OWNER TO rar_ledger;
ALTER FUNCTION ledger_reverse(uuid, date, text) OWNER TO rar_ledger;
ALTER FUNCTION ledger_close_period(uuid) OWNER TO rar_ledger;
ALTER FUNCTION ledger_reopen_period(uuid) OWNER TO rar_ledger;
ALTER FUNCTION ledger_close_fiscal_year(uuid) OWNER TO rar_ledger;
ALTER FUNCTION ledger_reconcile() OWNER TO rar_ledger;
REVOKE CREATE ON SCHEMA app FROM rar_ledger;
REVOKE ALL ON FUNCTION ledger_post(uuid), ledger_submit(uuid, uuid), ledger_recall(uuid), ledger_reverse(uuid, date, text),
  ledger_close_period(uuid), ledger_reopen_period(uuid), ledger_close_fiscal_year(uuid), ledger_reconcile() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ledger_post(uuid), ledger_submit(uuid, uuid), ledger_recall(uuid), ledger_reverse(uuid, date, text),
  ledger_close_period(uuid), ledger_reopen_period(uuid), ledger_close_fiscal_year(uuid), ledger_reconcile(), fx_rate(char, date) TO rar_app;

-- rar_app: read everything in scope; write only drafts and reference data. No UPDATE on journal state/numbers,
-- no UPDATE of posted rows (trigger), no DELETE of anything but draft lines/journals (trigger).
GRANT SELECT ON currencies TO rar_app;
GRANT SELECT, INSERT ON exchange_rates, account_groups, accounts, cost_centers, dimension_types, dimension_values,
  fiscal_years, periods, journals, journal_lines, journal_line_dimensions TO rar_app;
GRANT SELECT ON voucher_series TO rar_app;
GRANT UPDATE (name, parent_id) ON account_groups TO rar_app;
GRANT UPDATE (name, group_id, control_kind, allow_manual, currency, requires_cost_center, state) ON accounts TO rar_app;
GRANT UPDATE (name, state) ON cost_centers, dimension_values TO rar_app;
GRANT UPDATE (name) ON dimension_types TO rar_app;
GRANT UPDATE (journal_date, currency, exchange_rate, narration) ON journals TO rar_app;
GRANT UPDATE (account_id, party_id, debit, credit, cost_center_id, description, line_no) ON journal_lines TO rar_app;
GRANT DELETE ON journals, journal_lines, journal_line_dimensions TO rar_app;
GRANT UPDATE (journal_approval_threshold) ON companies TO rar_app;
