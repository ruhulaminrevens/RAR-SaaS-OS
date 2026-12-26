-- Report speed on large ledgers: booked totals per account and day, kept by the ledger itself.
--
-- Trial balance, chart of accounts and general ledger used to add up every line ever booked. They now read
-- account_daily_balances: one row per account and day, whatever the number of vouchers on that day.
-- The journal list and the fiscal calendar counted every voucher; they now read journal_daily_counts.
--
-- Safeguards:
--   * only the rar_ledger engine role can write the two tables; the API role can only read them, under the same RLS
--   * rows are added in the SAME transaction that books the journal, so a report can never be ahead or behind
--   * a reversal is its own booked journal; the original stays booked, so nothing is ever subtracted
--   * ledger_reconcile() compares both tables with the journals (daily_balance_mismatch, daily_count_mismatch)
SET search_path = app;

CREATE TABLE account_daily_balances (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  account_id uuid NOT NULL,
  journal_date date NOT NULL,
  debit_base numeric(24,4) NOT NULL,
  credit_base numeric(24,4) NOT NULL,
  line_count bigint NOT NULL CHECK (line_count > 0),
  PRIMARY KEY (tenant_id, company_id, account_id, journal_date),
  FOREIGN KEY (tenant_id, company_id, account_id) REFERENCES accounts(tenant_id, company_id, id)
) WITH (fillfactor = 80);

CREATE TABLE journal_daily_counts (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  journal_date date NOT NULL,
  voucher_type text NOT NULL,
  booked bigint NOT NULL,                              -- posted, including those reversed later
  reversed bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, company_id, journal_date, voucher_type),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies(tenant_id, id),
  CHECK (reversed BETWEEN 0 AND booked)
) WITH (fillfactor = 80);

-- Existing books. Migrations run as rar_owner, which FORCE ROW LEVEL SECURITY would hide every row from, so it is
-- lifted for this transaction only. ALTER TABLE also locks out postings until the migration commits.
ALTER TABLE journals NO FORCE ROW LEVEL SECURITY;
ALTER TABLE journal_lines NO FORCE ROW LEVEL SECURITY;
INSERT INTO account_daily_balances (tenant_id, company_id, account_id, journal_date, debit_base, credit_base, line_count)
SELECT l.tenant_id, l.company_id, l.account_id, j.journal_date, sum(l.debit_base), sum(l.credit_base), count(*)
  FROM journal_lines l JOIN journals j ON j.tenant_id = l.tenant_id AND j.id = l.journal_id
 WHERE j.state IN ('posted', 'reversed') GROUP BY 1, 2, 3, 4;
INSERT INTO journal_daily_counts (tenant_id, company_id, journal_date, voucher_type, booked, reversed)
SELECT tenant_id, company_id, journal_date, voucher_type, count(*), count(*) FILTER (WHERE state = 'reversed')
  FROM journals WHERE state IN ('posted', 'reversed') GROUP BY 1, 2, 3, 4;
ALTER TABLE journals FORCE ROW LEVEL SECURITY;
ALTER TABLE journal_lines FORCE ROW LEVEL SECURITY;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['account_daily_balances', 'journal_daily_counts'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY; ALTER TABLE %I FORCE ROW LEVEL SECURITY', t, t);
    EXECUTE format('CREATE POLICY company_scope ON %I USING (tenant_id = current_tenant() AND in_company(company_id)) WITH CHECK (tenant_id = current_tenant() AND in_company(company_id))', t);
  END LOOP;
END$$;
GRANT SELECT ON account_daily_balances, journal_daily_counts TO rar_app;
GRANT SELECT, INSERT ON account_daily_balances, journal_daily_counts TO rar_ledger;
GRANT UPDATE (debit_base, credit_base, line_count) ON account_daily_balances TO rar_ledger;
GRANT UPDATE (booked, reversed) ON journal_daily_counts TO rar_ledger;

/**
 * Adds a newly booked (or newly reversed) journal to the daily tables. Runs at COMMIT (deferred): the rows are shared
 * by every posting of the day, so they are locked last and only briefly. One advisory lock per company comes first, so
 * two transactions can never hold each other's rows (no deadlock with stock, voucher or document locks).
 */
CREATE FUNCTION journal_daily_totals() RETURNS trigger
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
CREATE CONSTRAINT TRIGGER journal_daily_totals AFTER UPDATE OF state ON journals DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.state IN ('posted', 'reversed') AND NEW.state <> OLD.state) EXECUTE FUNCTION journal_daily_totals();

-- Same checks as before plus daily_balance_mismatch and daily_count_mismatch: rows that differ from the journals.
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
      FROM booked b JOIN journal_lines l ON l.journal_id = b.id GROUP BY 1, 2)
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
$$;

GRANT CREATE ON SCHEMA app TO rar_ledger;   -- needed only to transfer ownership; revoked below
ALTER FUNCTION journal_daily_totals() OWNER TO rar_ledger;
REVOKE CREATE ON SCHEMA app FROM rar_ledger;
REVOKE ALL ON FUNCTION journal_daily_totals() FROM PUBLIC;

-- Journal list: newest first per company; drafts and pending journals are few and counted live.
CREATE INDEX journals_list ON journals (tenant_id, company_id, journal_date DESC, created_at DESC);
CREATE INDEX journals_open ON journals (tenant_id, company_id, journal_date) WHERE state IN ('draft', 'pending_approval');
-- Customer/supplier ledger and credit exposure.
CREATE INDEX journal_lines_party ON journal_lines (tenant_id, company_id, party_id, account_id) WHERE party_id IS NOT NULL;
