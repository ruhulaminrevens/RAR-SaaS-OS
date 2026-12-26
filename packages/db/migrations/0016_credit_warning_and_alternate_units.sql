-- Owner decisions of 2026-12-26 for the money part (S320):
--   1. The credit limit never blocks. Whoever enters a voucher for a party sees its closing balance, limit, credit used
--      and what is left. The check "exposure within limit" on approved sales orders is dropped; the snapshot stays.
--   2. Trade documents are entered in pieces (PCS, base unit) or in an alternate unit such as cartons (CTN). Stock,
--      prices and matching stay in the base unit; the order line also keeps the unit and quantity as entered.
--
-- The balance of a party is shown on every voucher screen, so it is kept by the ledger (party_balances) like the
-- daily totals of migration 0015: written only by rar_ledger, in the transaction that books the journal, compared
-- with the journals by ledger_reconcile() (party_balance_mismatch).
SET search_path = app;

-- ---------------------------------------------------------------------------------------------
-- Party balances
-- ---------------------------------------------------------------------------------------------
CREATE TABLE party_balances (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  party_id uuid NOT NULL,
  account_id uuid NOT NULL,
  debit_base numeric(24,4) NOT NULL,
  credit_base numeric(24,4) NOT NULL,
  line_count bigint NOT NULL CHECK (line_count > 0),
  PRIMARY KEY (tenant_id, company_id, party_id, account_id),
  FOREIGN KEY (tenant_id, party_id) REFERENCES parties(tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, account_id) REFERENCES accounts(tenant_id, company_id, id)
) WITH (fillfactor = 80);

-- Existing books (see 0015 for why FORCE ROW LEVEL SECURITY is lifted inside this transaction).
ALTER TABLE journals NO FORCE ROW LEVEL SECURITY;
ALTER TABLE journal_lines NO FORCE ROW LEVEL SECURITY;
INSERT INTO party_balances (tenant_id, company_id, party_id, account_id, debit_base, credit_base, line_count)
SELECT l.tenant_id, l.company_id, l.party_id, l.account_id, sum(l.debit_base), sum(l.credit_base), count(*)
  FROM journal_lines l JOIN journals j ON j.tenant_id = l.tenant_id AND j.id = l.journal_id
 WHERE j.state IN ('posted', 'reversed') AND l.party_id IS NOT NULL GROUP BY 1, 2, 3, 4;
ALTER TABLE journals FORCE ROW LEVEL SECURITY;
ALTER TABLE journal_lines FORCE ROW LEVEL SECURITY;

ALTER TABLE party_balances ENABLE ROW LEVEL SECURITY;
ALTER TABLE party_balances FORCE ROW LEVEL SECURITY;
CREATE POLICY company_scope ON party_balances USING (tenant_id = current_tenant() AND in_company(company_id))
  WITH CHECK (tenant_id = current_tenant() AND in_company(company_id));
GRANT SELECT ON party_balances TO rar_app;
GRANT SELECT, INSERT ON party_balances TO rar_ledger;
GRANT UPDATE (debit_base, credit_base, line_count) ON party_balances TO rar_ledger;

-- As in 0015, plus the party balances. The advisory lock of the company still comes before any shared row.
CREATE OR REPLACE FUNCTION journal_daily_totals() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('daily-totals:' || NEW.company_id, 0));
  IF NEW.state = 'reversed' THEN
    -- amounts stay: the original remains booked and its reversal journal carries the mirror amounts
    UPDATE journal_daily_counts SET reversed = reversed + 1
     WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND journal_date = NEW.journal_date AND voucher_type = NEW.voucher_type;
    IF NOT FOUND THEN RAISE EXCEPTION 'DAILY_TOTALS_NOT_UPDATED' USING ERRCODE = '42501'; END IF;
    RETURN NULL;
  END IF;
  INSERT INTO party_balances AS b (tenant_id, company_id, party_id, account_id, debit_base, credit_base, line_count)
  SELECT l.tenant_id, l.company_id, l.party_id, l.account_id, sum(l.debit_base), sum(l.credit_base), count(*)
    FROM journal_lines l WHERE l.tenant_id = NEW.tenant_id AND l.journal_id = NEW.id AND l.party_id IS NOT NULL
   GROUP BY l.tenant_id, l.company_id, l.party_id, l.account_id
  ON CONFLICT (tenant_id, company_id, party_id, account_id) DO UPDATE
    SET debit_base = b.debit_base + excluded.debit_base, credit_base = b.credit_base + excluded.credit_base,
        line_count = b.line_count + excluded.line_count;
  INSERT INTO account_daily_balances AS b (tenant_id, company_id, account_id, journal_date, debit_base, credit_base, line_count)
  SELECT l.tenant_id, l.company_id, l.account_id, NEW.journal_date, sum(l.debit_base), sum(l.credit_base), count(*)
    FROM journal_lines l WHERE l.tenant_id = NEW.tenant_id AND l.journal_id = NEW.id
   GROUP BY l.tenant_id, l.company_id, l.account_id
  ON CONFLICT (tenant_id, company_id, account_id, journal_date) DO UPDATE
    SET debit_base = b.debit_base + excluded.debit_base, credit_base = b.credit_base + excluded.credit_base,
        line_count = b.line_count + excluded.line_count;
  -- fail closed: a booked journal that is not in the balances (e.g. scope lost before commit) must not commit
  IF NOT FOUND THEN RAISE EXCEPTION 'DAILY_TOTALS_NOT_UPDATED' USING ERRCODE = '42501'; END IF;
  INSERT INTO journal_daily_counts AS n (tenant_id, company_id, journal_date, voucher_type, booked)
  VALUES (NEW.tenant_id, NEW.company_id, NEW.journal_date, NEW.voucher_type, 1)
  ON CONFLICT (tenant_id, company_id, journal_date, voucher_type) DO UPDATE SET booked = n.booked + 1;
  RETURN NULL;
END$$;

-- Same checks as before plus party_balance_mismatch.
CREATE OR REPLACE FUNCTION ledger_reconcile() RETURNS TABLE (check_name text, problems numeric, detail text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = app, pg_temp AS $$
  WITH booked AS (SELECT * FROM journals WHERE company_id = current_company() AND state IN ('posted', 'reversed')),
  sums AS (
    SELECT b.id, sum(l.debit_base) d, sum(l.credit_base) c, count(*) - count(l.debit_base) missing
      FROM booked b JOIN journal_lines l ON l.journal_id = b.id GROUP BY b.id),
  series AS (
    SELECT regexp_replace(voucher_no, '-[0-9]+$', '') series, count(*) n, max((regexp_match(voucher_no, '([0-9]+)$'))[1]::bigint) mx
      FROM booked GROUP BY 1),
  daily AS (
    SELECT l.account_id, b.journal_date, sum(l.debit_base) d, sum(l.credit_base) c, count(*) n
      FROM booked b JOIN journal_lines l ON l.journal_id = b.id GROUP BY 1, 2),
  party AS (
    SELECT l.party_id, l.account_id, sum(l.debit_base) d, sum(l.credit_base) c, count(*) n
      FROM booked b JOIN journal_lines l ON l.journal_id = b.id WHERE l.party_id IS NOT NULL GROUP BY 1, 2)
  SELECT 'unbalanced_journals', count(*) FILTER (WHERE d <> c)::numeric, NULL FROM sums
  UNION ALL SELECT 'missing_base_amounts', coalesce(sum(missing), 0)::numeric, NULL FROM sums
  UNION ALL SELECT 'voucher_gaps', coalesce(sum(mx - n), 0)::numeric, string_agg(series, ', ') FILTER (WHERE mx <> n) FROM series
  UNION ALL SELECT 'control_lines_without_party', count(*)::numeric, NULL
    FROM booked b JOIN journal_lines l ON l.journal_id = b.id JOIN accounts a ON a.id = l.account_id
   WHERE a.control_kind IN ('receivable', 'payable') AND l.party_id IS NULL
  UNION ALL SELECT 'trial_balance_difference', coalesce(sum(d) - sum(c), 0), NULL FROM sums
  UNION ALL SELECT 'drafts_with_voucher_number', count(*)::numeric, NULL FROM journals
   WHERE company_id = current_company() AND state IN ('draft', 'pending_approval') AND voucher_no IS NOT NULL
  UNION ALL SELECT 'daily_balance_mismatch', count(*)::numeric, NULL
    FROM daily x FULL JOIN (SELECT * FROM account_daily_balances WHERE company_id = current_company()) y
      ON y.account_id = x.account_id AND y.journal_date = x.journal_date
   WHERE (x.d, x.c, x.n) IS DISTINCT FROM (y.debit_base, y.credit_base, y.line_count)
  UNION ALL SELECT 'daily_count_mismatch', count(*)::numeric, NULL
    FROM (SELECT journal_date, voucher_type, count(*) n, count(*) FILTER (WHERE state = 'reversed') r FROM booked GROUP BY 1, 2) x
    FULL JOIN (SELECT * FROM journal_daily_counts WHERE company_id = current_company()) y
      ON y.journal_date = x.journal_date AND y.voucher_type = x.voucher_type
   WHERE (x.n, x.r) IS DISTINCT FROM (y.booked, y.reversed)
  UNION ALL SELECT 'party_balance_mismatch', count(*)::numeric, NULL
    FROM party x FULL JOIN (SELECT * FROM party_balances WHERE company_id = current_company()) y
      ON y.party_id = x.party_id AND y.account_id = x.account_id
   WHERE (x.d, x.c, x.n) IS DISTINCT FROM (y.debit_base, y.credit_base, y.line_count)
$$;

-- ---------------------------------------------------------------------------------------------
-- Credit limit: information, not a block
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE c text;
BEGIN
  SELECT conname INTO STRICT c FROM pg_constraint
   WHERE conrelid = 'app.sales_orders'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%credit_exposure <= credit_limit%';
  EXECUTE format('ALTER TABLE sales_orders DROP CONSTRAINT %I', c);
END$$;
CREATE INDEX sales_orders_open_customer ON sales_orders (tenant_id, company_id, customer_id) WHERE state = 'approved';

-- ---------------------------------------------------------------------------------------------
-- Alternate units on order lines. NULL = entered in the base unit (all lines before this migration).
-- ---------------------------------------------------------------------------------------------
ALTER TABLE purchase_order_lines ADD COLUMN uom_id uuid, ADD COLUMN entered_quantity numeric(20,6) CHECK (entered_quantity > 0),
  ADD CHECK ((uom_id IS NULL) = (entered_quantity IS NULL)), ADD FOREIGN KEY (tenant_id, uom_id) REFERENCES uoms(tenant_id, id);
ALTER TABLE sales_order_lines ADD COLUMN uom_id uuid, ADD COLUMN entered_quantity numeric(20,6) CHECK (entered_quantity > 0),
  ADD CHECK ((uom_id IS NULL) = (entered_quantity IS NULL)), ADD FOREIGN KEY (tenant_id, uom_id) REFERENCES uoms(tenant_id, id);

/** The base quantity of a line must be the entered quantity converted with the item's own conversion. */
CREATE FUNCTION trade_line_unit_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
DECLARE q numeric;
BEGIN
  IF NEW.uom_id IS NULL THEN RETURN NEW; END IF;
  SELECT uom_convert(NEW.entered_quantity, NEW.uom_id, p.base_uom_id, p.id) INTO q
    FROM product_variants v JOIN products p ON p.tenant_id = v.tenant_id AND p.id = v.product_id
   WHERE v.tenant_id = NEW.tenant_id AND v.id = NEW.variant_id;
  IF q IS NULL OR q <> NEW.quantity THEN RAISE EXCEPTION 'TRADE_UNIT_MISMATCH line %', NEW.line_no USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END$$;
CREATE TRIGGER trade_line_unit_guard BEFORE INSERT ON purchase_order_lines FOR EACH ROW EXECUTE FUNCTION trade_line_unit_guard();
CREATE TRIGGER trade_line_unit_guard BEFORE INSERT ON sales_order_lines FOR EACH ROW EXECUTE FUNCTION trade_line_unit_guard();

/**
 * Units an item can be entered in: [{ id, code, inBase, ordered }], base unit first. `inBase` is how many base units
 * one unit holds. For a line of an order in an alternate unit the content agreed on the order is used, even if the
 * conversion of the item was changed later.
 */
CREATE FUNCTION item_units(p_product uuid, p_order_uom uuid DEFAULT NULL, p_order_quantity numeric DEFAULT NULL, p_order_entered numeric DEFAULT NULL)
RETURNS json LANGUAGE sql STABLE SET search_path = app, pg_temp AS $$
  SELECT json_agg(json_build_object('id', x.id, 'code', x.code, 'inBase', trim_scale(x.f)::text, 'ordered', x.ordered) ORDER BY x.base DESC, x.f, x.code)
    FROM (
      SELECT u.id, u.code, u.id = p.base_uom_id AS base, u.id = coalesce(p_order_uom, p.base_uom_id) AS ordered,
             CASE WHEN u.id = p.base_uom_id THEN 1 WHEN u.id = p_order_uom THEN p_order_quantity / p_order_entered
                  ELSE uom_convert(1, u.id, p.base_uom_id, p.id) END AS f
        FROM products p JOIN uoms u ON u.tenant_id = p.tenant_id
       WHERE p.tenant_id = current_tenant() AND p.id = p_product
         AND (u.id = p.base_uom_id OR u.id = p_order_uom OR (u.state = 'active' AND EXISTS (
           SELECT 1 FROM uom_conversions c WHERE c.tenant_id = p.tenant_id AND (c.product_id IS NULL OR c.product_id = p.id)
              AND ((c.from_uom_id = u.id AND c.to_uom_id = p.base_uom_id) OR (c.to_uom_id = u.id AND c.from_uom_id = p.base_uom_id)))))
    ) x
$$;
REVOKE ALL ON FUNCTION item_units(uuid, uuid, numeric, numeric), trade_line_unit_guard() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION item_units(uuid, uuid, numeric, numeric) TO rar_app;
