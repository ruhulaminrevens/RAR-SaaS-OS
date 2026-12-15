-- S290 finance controls requested in the owner's review of PR #8:
--   1. engine journals are verified IN THE DATABASE: a journal with source 'inventory' or 'posting' must belong
--      to its stock document / business posting and move inventory exactly by that document's values; a reversal
--      of such a journal is valid only together with the document's own reversal. rar_app can no longer issue or
--      reverse engine journals by itself (checked at commit: stock, ledger and links commit together or not at all)
--   2. backdated stock movements are refused: no movement may precede a later movement of the same item in the
--      same warehouse (no silent retrospective re-costing; a re-cost workflow would need its own approval)
--   3. reversals at or above the approval thresholds need an approved, independent request (journals, stock
--      adjustments, business postings): enforced in ledger_reverse, the single reversal path of all of them
--   4. approval thresholds change only through an approved request (kind finance.threshold-change, proposer and
--      checker distinct); rar_app has no write access to the threshold columns any more
SET search_path = app;

-- ---------------------------------------------------------------------------------------------------------------
-- 1. Engine journal verification (deferred: runs at commit, when the document, the journal and the link exist)
-- ---------------------------------------------------------------------------------------------------------------
/** Per-variant inventory movement of a journal vs. the document's stock values; 0 = identical. */
CREATE FUNCTION engine_journal_mismatch(p_journal uuid, p_doc_kind text, p_doc uuid) RETURNS int
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = app, pg_temp AS $$
  WITH jl AS (
    SELECT coalesce(l.variant_id, '00000000-0000-0000-0000-000000000000'::uuid) v, sum(l.debit_base - l.credit_base) amt
      FROM journal_lines l JOIN accounts a ON a.tenant_id = l.tenant_id AND a.id = l.account_id
     WHERE l.journal_id = p_journal AND a.control_kind = 'inventory' GROUP BY 1),
  dl AS (
    SELECT coalesce(variant_id, '00000000-0000-0000-0000-000000000000'::uuid) v, sum(value) amt FROM stock_adjustment_lines WHERE p_doc_kind = 'adjustment' AND adjustment_id = p_doc GROUP BY 1
    UNION ALL
    SELECT coalesce(variant_id, '00000000-0000-0000-0000-000000000000'::uuid) v, sum(value) amt FROM business_posting_lines WHERE p_doc_kind = 'posting' AND posting_id = p_doc GROUP BY 1)
  SELECT count(*)::int FROM jl FULL JOIN dl ON jl.v = dl.v WHERE coalesce(jl.amt, 0) <> coalesce(dl.amt, 0)
$$;

CREATE FUNCTION engine_journal_verify() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE j journals%ROWTYPE; o journals%ROWTYPE; ok boolean; doc uuid;
BEGIN
  SELECT * INTO j FROM journals WHERE tenant_id = NEW.tenant_id AND id = NEW.id;
  IF NOT FOUND OR j.state NOT IN ('posted', 'reversed') THEN RETURN NULL; END IF;
  IF j.reversal_of IS NOT NULL THEN
    SELECT * INTO o FROM journals WHERE tenant_id = j.tenant_id AND id = j.reversal_of;
    IF o.source_type = 'inventory' AND o.source_id LIKE 'adjustment:%' THEN
      ok := EXISTS (SELECT 1 FROM stock_adjustments WHERE tenant_id = j.tenant_id AND journal_id = o.id AND state = 'reversed' AND reversal_journal_id = j.id);
    ELSIF o.source_type IN ('inventory', 'posting') THEN
      ok := EXISTS (SELECT 1 FROM business_postings WHERE tenant_id = j.tenant_id AND journal_id = o.id AND state = 'reversed' AND reversal_journal_id = j.id);
    ELSE
      ok := true;
    END IF;
    IF NOT ok THEN RAISE EXCEPTION 'ENGINE_JOURNAL_UNVERIFIED reversal of % without its document reversal', o.voucher_no USING ERRCODE = '42501'; END IF;
    RETURN NULL;
  END IF;
  IF j.source_type NOT IN ('inventory', 'posting') THEN RETURN NULL; END IF;
  BEGIN
    doc := CASE WHEN j.source_type = 'posting' THEN j.source_id
                WHEN j.source_id LIKE 'adjustment:%' THEN substr(j.source_id, 12)
                WHEN j.source_id LIKE 'posting:%' THEN substr(j.source_id, 9) END::uuid;
  EXCEPTION WHEN invalid_text_representation THEN doc := NULL;
  END;
  IF j.source_type = 'inventory' AND j.source_id LIKE 'adjustment:%' THEN
    ok := EXISTS (SELECT 1 FROM stock_adjustments WHERE tenant_id = j.tenant_id AND id = doc AND journal_id = j.id AND state IN ('posted', 'reversed'))
          AND engine_journal_mismatch(j.id, 'adjustment', doc) = 0;
  ELSIF doc IS NOT NULL AND (j.source_type = 'posting' OR j.source_id LIKE 'posting:%') THEN
    ok := EXISTS (SELECT 1 FROM business_postings WHERE tenant_id = j.tenant_id AND id = doc AND journal_id = j.id)
          AND engine_journal_mismatch(j.id, 'posting', doc) = 0;
  ELSE
    ok := false;
  END IF;
  IF NOT ok THEN RAISE EXCEPTION 'ENGINE_JOURNAL_UNVERIFIED % % is not the booking of a stock document or business posting', j.source_type, j.source_id USING ERRCODE = '42501'; END IF;
  RETURN NULL;
END$$;
CREATE CONSTRAINT TRIGGER engine_journal_verify AFTER INSERT OR UPDATE OF state ON journals
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION engine_journal_verify();

/** A posted document with value has its journal; a reversed one has its reversal journal (checked at commit). */
CREATE FUNCTION engine_document_verify() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE st text; val numeric; jid uuid; rjid uuid; haslines boolean;
BEGIN
  IF TG_TABLE_NAME = 'stock_adjustments' THEN
    SELECT state, total_value, journal_id, reversal_journal_id, EXISTS (SELECT 1 FROM stock_adjustment_lines l WHERE l.adjustment_id = d.id AND l.value <> 0)
      INTO st, val, jid, rjid, haslines FROM stock_adjustments d WHERE tenant_id = NEW.tenant_id AND id = NEW.id;
  ELSE
    SELECT state, stock_value, journal_id, reversal_journal_id, EXISTS (SELECT 1 FROM business_posting_lines l WHERE l.posting_id = d.id AND l.value <> 0)
      INTO st, val, jid, rjid, haslines FROM business_postings d WHERE tenant_id = NEW.tenant_id AND id = NEW.id;
  END IF;
  IF st IN ('posted', 'reversed') AND haslines AND jid IS NULL THEN
    RAISE EXCEPTION 'ENGINE_JOURNAL_MISSING %', TG_TABLE_NAME USING ERRCODE = '42501';
  END IF;
  IF st = 'reversed' AND jid IS NOT NULL AND rjid IS NULL THEN
    RAISE EXCEPTION 'ENGINE_REVERSAL_INCOMPLETE %', TG_TABLE_NAME USING ERRCODE = '42501';
  END IF;
  RETURN NULL;
END$$;
CREATE CONSTRAINT TRIGGER engine_document_verify AFTER INSERT OR UPDATE OF state ON stock_adjustments
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION engine_document_verify();
CREATE CONSTRAINT TRIGGER engine_document_verify AFTER INSERT OR UPDATE OF state ON business_postings
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION engine_document_verify();

-- ---------------------------------------------------------------------------------------------------------------
-- 2. No backdated stock movements (the balance rows are locked FOR UPDATE before any movement: race-free)
-- ---------------------------------------------------------------------------------------------------------------
CREATE FUNCTION stock_no_backdating() RETURNS trigger LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
DECLARE later date;
BEGIN
  SELECT max(movement_date) INTO later FROM stock_movements
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND warehouse_id = NEW.warehouse_id AND variant_id = NEW.variant_id;
  IF later > NEW.movement_date THEN
    RAISE EXCEPTION 'STOCK_BACKDATED % is before the last movement of this item in this warehouse (%)', NEW.movement_date, later USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END$$;
CREATE TRIGGER stock_no_backdating BEFORE INSERT ON stock_movements FOR EACH ROW EXECUTE FUNCTION stock_no_backdating();

-- ---------------------------------------------------------------------------------------------------------------
-- 3. Reversal approvals: ledger_reverse is the only reversal path for journals, stock adjustments and postings
-- ---------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ledger_reverse(p_journal uuid, p_date date, p_reason text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE j journals%ROWTYPE; rid uuid; thr numeric; athr numeric; gross numeric; need boolean;
BEGIN
  SELECT * INTO j FROM journals WHERE id = p_journal AND company_id = current_company() FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'JOURNAL_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;
  IF j.state = 'reversed' THEN RAISE EXCEPTION 'JOURNAL_ALREADY_REVERSED' USING ERRCODE = '55000'; END IF;
  IF j.state <> 'posted' THEN RAISE EXCEPTION 'JOURNAL_NOT_POSTED' USING ERRCODE = '55000'; END IF;
  IF j.reversal_of IS NOT NULL THEN RAISE EXCEPTION 'REVERSAL_OF_REVERSAL' USING ERRCODE = '55000'; END IF;
  IF p_reason IS NULL OR length(trim(p_reason)) < 3 THEN RAISE EXCEPTION 'REASON_REQUIRED' USING ERRCODE = '23514'; END IF;
  -- S290: a reversal at or above the threshold that applied to the original needs an approved independent request
  SELECT journal_approval_threshold INTO thr FROM companies WHERE id = current_company();
  need := thr IS NOT NULL AND j.total_base >= thr;
  IF j.source_type = 'inventory' AND j.source_id LIKE 'adjustment:%' THEN
    SELECT adjustment_approval_threshold INTO athr FROM inventory_settings WHERE company_id = current_company();
    SELECT coalesce(sum(abs(l.value)), 0) INTO gross FROM stock_adjustment_lines l WHERE l.adjustment_id = substr(j.source_id, 12)::uuid;
    need := need OR (athr IS NOT NULL AND gross >= athr);
  END IF;
  IF need AND NOT EXISTS (SELECT 1 FROM approval_requests r WHERE r.company_id = current_company() AND r.state = 'approved'
       AND r.kind IN ('ledger.journal-reverse', 'inventory.adjustment-reverse', 'posting.reverse') AND r.target = 'journal:' || j.id) THEN
    RAISE EXCEPTION 'REVERSAL_NEEDS_APPROVAL %', j.voucher_no USING ERRCODE = '42501';
  END IF;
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

-- ---------------------------------------------------------------------------------------------------------------
-- 4. Thresholds change only through an approved finance.threshold-change request
-- ---------------------------------------------------------------------------------------------------------------
/** Applies an approved threshold change. Refuses if the value changed since the request (no lost update). */
CREATE FUNCTION finance_threshold_apply(p_approval uuid) RETURNS numeric
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE r approval_requests%ROWTYPE; setting text; v_from numeric; v_to numeric; cur numeric;
BEGIN
  SELECT * INTO r FROM approval_requests WHERE id = p_approval AND company_id = current_company() FOR UPDATE;
  IF NOT FOUND OR r.kind <> 'finance.threshold-change' OR r.state <> 'approved' THEN
    RAISE EXCEPTION 'THRESHOLD_CHANGE_NOT_APPROVED' USING ERRCODE = '42501';
  END IF;
  setting := r.payload ->> 'setting';
  v_from := (r.payload ->> 'from')::numeric;
  v_to := (r.payload ->> 'to')::numeric;
  IF v_to IS NOT NULL AND (v_to < 0 OR v_to <> round(v_to, 4)) THEN RAISE EXCEPTION 'THRESHOLD_INVALID' USING ERRCODE = '22023'; END IF;
  IF setting = 'journal' THEN
    SELECT journal_approval_threshold INTO cur FROM companies WHERE id = current_company() FOR UPDATE;
    IF cur IS DISTINCT FROM v_from THEN RAISE EXCEPTION 'THRESHOLD_CHANGED' USING ERRCODE = '40001'; END IF;
    UPDATE companies SET journal_approval_threshold = v_to WHERE id = current_company();
  ELSIF setting = 'stock_adjustment' THEN
    SELECT adjustment_approval_threshold INTO cur FROM inventory_settings WHERE company_id = current_company() FOR UPDATE;
    IF cur IS DISTINCT FROM v_from THEN RAISE EXCEPTION 'THRESHOLD_CHANGED' USING ERRCODE = '40001'; END IF;
    INSERT INTO inventory_settings (tenant_id, company_id, adjustment_approval_threshold) VALUES (current_tenant(), current_company(), v_to)
    ON CONFLICT (tenant_id, company_id) DO UPDATE SET adjustment_approval_threshold = EXCLUDED.adjustment_approval_threshold;
  ELSE
    RAISE EXCEPTION 'THRESHOLD_INVALID' USING ERRCODE = '22023';
  END IF;
  RETURN v_to;
END$$;

REVOKE UPDATE (journal_approval_threshold) ON companies FROM rar_app;
REVOKE INSERT, UPDATE ON inventory_settings FROM rar_app;
GRANT INSERT (tenant_id, company_id, adjustment_account_id) ON inventory_settings TO rar_app;
GRANT UPDATE (adjustment_account_id) ON inventory_settings TO rar_app;

-- policies for the new approval kinds (existing tenants; the seed adds them for new ones)
INSERT INTO approval_policies (tenant_id, kind, approver_permission, required_approvals)
SELECT t.id, k.kind, k.perm, 1 FROM tenants t CROSS JOIN (VALUES
  ('ledger.journal-reverse', 'accounting.journal-vouchers.approve'),
  ('inventory.adjustment-reverse', 'inventory.adjustments.approve'),
  ('posting.reverse', 'accounting.journal-vouchers.approve'),
  ('finance.threshold-change', 'finance-controls.thresholds.approve')) AS k(kind, perm)
ON CONFLICT DO NOTHING;

-- ownership and grants
GRANT SELECT ON stock_adjustments, stock_adjustment_lines, business_postings, business_posting_lines TO rar_stock;
GRANT SELECT ON approval_requests, inventory_settings, stock_adjustment_lines TO rar_ledger;
GRANT UPDATE (journal_approval_threshold) ON companies TO rar_ledger;
GRANT INSERT (tenant_id, company_id, adjustment_approval_threshold), UPDATE (adjustment_approval_threshold) ON inventory_settings TO rar_ledger;
-- FOR UPDATE on the request and on the threshold rows needs an UPDATE grant on some column
GRANT UPDATE (version) ON approval_requests TO rar_ledger;

GRANT CREATE ON SCHEMA app TO rar_stock, rar_ledger;   -- needed only to transfer ownership; revoked below
ALTER FUNCTION engine_journal_mismatch(uuid, text, uuid) OWNER TO rar_stock;
ALTER FUNCTION engine_journal_verify() OWNER TO rar_stock;
ALTER FUNCTION engine_document_verify() OWNER TO rar_stock;
ALTER FUNCTION finance_threshold_apply(uuid) OWNER TO rar_ledger;
REVOKE CREATE ON SCHEMA app FROM rar_stock, rar_ledger;
REVOKE ALL ON FUNCTION engine_journal_mismatch(uuid, text, uuid), engine_journal_verify(), engine_document_verify(), finance_threshold_apply(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION finance_threshold_apply(uuid) TO rar_app;
