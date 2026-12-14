-- S002 real PostgreSQL spike. Synthetic data only. Not the production ledger.
-- Run as a superuser/admin connection (run.mjs sets a random password for the app role); creates two roles:
--   rar_spike_owner : owns tables, runs migrations (never used by the app)
--   rar_spike_app   : app runtime role, NOT owner, NOBYPASSRLS
DROP SCHEMA IF EXISTS spike CASCADE;
DO $$BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='rar_spike_owner') THEN CREATE ROLE rar_spike_owner NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='rar_spike_app') THEN CREATE ROLE rar_spike_app LOGIN; END IF;
END$$;
ALTER ROLE rar_spike_app NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
CREATE SCHEMA spike AUTHORIZATION rar_spike_owner;
SET ROLE rar_spike_owner;
SET search_path = spike;

CREATE TABLE tenant (id text PRIMARY KEY);
CREATE TABLE company (
  tenant_id text NOT NULL REFERENCES tenant(id),
  id text NOT NULL,
  closed boolean NOT NULL DEFAULT false,
  PRIMARY KEY (tenant_id, id)
);
CREATE TABLE journal_entry (
  tenant_id text NOT NULL,
  company_id text NOT NULL,
  id bigint GENERATED ALWAYS AS IDENTITY,
  source text NOT NULL,
  fingerprint text NOT NULL,
  stock_delta bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, company_id, id),
  UNIQUE (tenant_id, company_id, source),
  FOREIGN KEY (tenant_id, company_id) REFERENCES company(tenant_id, id)
);
CREATE TABLE journal_line (
  tenant_id text NOT NULL,
  company_id text NOT NULL,
  entry_id bigint NOT NULL,
  account text NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor <> 0),
  FOREIGN KEY (tenant_id, company_id, entry_id) REFERENCES journal_entry(tenant_id, company_id, id)
);
CREATE TABLE stock_balance (
  tenant_id text NOT NULL,
  company_id text NOT NULL,
  quantity bigint NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  PRIMARY KEY (tenant_id, company_id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES company(tenant_id, id)
);

-- Balanced-entry guard: deferred so all lines of one entry are checked at commit.
CREATE FUNCTION check_entry_balanced() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE s bigint; n int;
BEGIN
  SELECT coalesce(sum(amount_minor),0), count(*) INTO s, n FROM journal_line
   WHERE tenant_id=NEW.tenant_id AND company_id=NEW.company_id AND entry_id=NEW.id;
  IF n < 2 OR s <> 0 THEN RAISE EXCEPTION 'UNBALANCED' USING ERRCODE='23514'; END IF;
  RETURN NULL;
END$$;
CREATE CONSTRAINT TRIGGER journal_entry_balanced AFTER INSERT ON journal_entry
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_entry_balanced();

-- Ledger is append-only for the app role: no UPDATE/DELETE grants.
CREATE FUNCTION scope_tenant() RETURNS text LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('app.tenant_id', true),'') $$;
CREATE FUNCTION scope_company() RETURNS text LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('app.company_id', true),'') $$;

DO $$DECLARE t text;BEGIN
  FOREACH t IN ARRAY ARRAY['company','journal_entry','journal_line','stock_balance'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
  END LOOP;
END$$;
CREATE POLICY company_scope ON company USING (tenant_id = scope_tenant()) WITH CHECK (tenant_id = scope_tenant());
CREATE POLICY entry_scope ON journal_entry USING (tenant_id = scope_tenant() AND company_id = scope_company()) WITH CHECK (tenant_id = scope_tenant() AND company_id = scope_company());
CREATE POLICY line_scope ON journal_line USING (tenant_id = scope_tenant() AND company_id = scope_company()) WITH CHECK (tenant_id = scope_tenant() AND company_id = scope_company());
CREATE POLICY stock_scope ON stock_balance USING (tenant_id = scope_tenant() AND company_id = scope_company()) WITH CHECK (tenant_id = scope_tenant() AND company_id = scope_company());

-- Posting command: SECURITY INVOKER, so RLS applies to the caller (app role).
-- lines: jsonb array of {"account":text,"amount":"<integer minor units>"}
CREATE FUNCTION post_entry(p_source text, p_lines jsonb, p_stock_delta bigint DEFAULT 0)
RETURNS text LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE t text := scope_tenant(); c text := scope_company(); fp text; existing text; eid bigint; closed_flag boolean; q bigint;
BEGIN
  IF t IS NULL OR c IS NULL THEN RAISE EXCEPTION 'SCOPE' USING ERRCODE='42501'; END IF;
  fp := md5(p_source || '|' || p_lines::text || '|' || p_stock_delta);
  -- Idempotency: insert-or-detect under unique constraint (safe under concurrency).
  INSERT INTO journal_entry(tenant_id, company_id, source, fingerprint, stock_delta)
       VALUES (t, c, p_source, fp, p_stock_delta)
  ON CONFLICT (tenant_id, company_id, source) DO NOTHING
  RETURNING id INTO eid;
  IF eid IS NULL THEN
    SELECT fingerprint INTO existing FROM journal_entry WHERE tenant_id=t AND company_id=c AND source=p_source;
    IF existing IS DISTINCT FROM fp THEN RAISE EXCEPTION 'IDEMPOTENCY' USING ERRCODE='23505'; END IF;
    RETURN 'duplicate';
  END IF;
  SELECT company.closed INTO closed_flag FROM company WHERE tenant_id=t AND id=c; -- period-close locking is an S210 item (see ADR-001 gaps)
  IF closed_flag IS NULL THEN RAISE EXCEPTION 'SCOPE' USING ERRCODE='42501'; END IF;
  IF closed_flag THEN RAISE EXCEPTION 'CLOSED' USING ERRCODE='55000'; END IF;
  INSERT INTO journal_line(tenant_id, company_id, entry_id, account, amount_minor)
  SELECT t, c, eid, l->>'account', (l->>'amount')::bigint FROM jsonb_array_elements(p_lines) l;
  IF p_stock_delta <> 0 THEN
    -- Row lock serializes concurrent stock movements; CHECK (quantity>=0) rejects oversell.
    INSERT INTO stock_balance(tenant_id, company_id, quantity) VALUES (t, c, 0) ON CONFLICT DO NOTHING;
    UPDATE stock_balance SET quantity = quantity + p_stock_delta
     WHERE tenant_id=t AND company_id=c RETURNING quantity INTO q;
  END IF;
  SET CONSTRAINTS journal_entry_balanced IMMEDIATE;
  RETURN 'posted';
EXCEPTION WHEN check_violation THEN
  IF SQLERRM LIKE '%stock_balance_quantity_check%' THEN RAISE EXCEPTION 'NEGATIVE_STOCK' USING ERRCODE='23514'; END IF;
  RAISE;
END$$;

CREATE VIEW account_balance WITH (security_invoker = true) AS
  SELECT tenant_id, company_id, account, sum(amount_minor) AS balance_minor
    FROM journal_line GROUP BY 1,2,3;

RESET ROLE;
GRANT USAGE ON SCHEMA spike TO rar_spike_app;
GRANT SELECT ON ALL TABLES IN SCHEMA spike TO rar_spike_app;
GRANT INSERT ON journal_entry, journal_line, stock_balance TO rar_spike_app;
GRANT UPDATE (quantity) ON stock_balance TO rar_spike_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA spike TO rar_spike_app;

-- Seed (admin, bypassing RLS as superuser): two synthetic tenants.
INSERT INTO spike.tenant VALUES ('T1'),('T2');
INSERT INTO spike.company(tenant_id,id) VALUES ('T1','C1'),('T2','C2');
