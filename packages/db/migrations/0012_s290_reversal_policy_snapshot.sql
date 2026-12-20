-- S290 follow-up: approval policy cannot be weakened retroactively by a threshold change.
-- New postings store whether the original approval policy required a checker.
-- Existing posted journals without a trustworthy snapshot require independent reversal approval (fail closed).
-- Reversal approvals must match document, date and reason, and be executed in a checker's scope.
SET search_path = app;

ALTER TABLE journals ADD COLUMN reversal_approval_required_at_post boolean;
GRANT SELECT ON stock_adjustments, approval_decisions TO rar_ledger;

CREATE FUNCTION ledger_reversal_current_need(p_company uuid, p_source_type text, p_source_id text,
  p_total numeric, p_approval uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SET search_path = app, pg_temp AS $$
DECLARE thr numeric; athr numeric; gross numeric; stock_approval uuid; need boolean;
BEGIN
  SELECT journal_approval_threshold INTO thr FROM companies WHERE id = p_company AND id = current_company();
  need := p_approval IS NOT NULL OR coalesce(p_total >= thr, false);
  IF p_source_type = 'inventory' AND p_source_id LIKE 'adjustment:%' THEN
    SELECT adjustment_approval_threshold INTO athr FROM inventory_settings WHERE company_id = p_company;
    SELECT approval_request_id INTO stock_approval FROM stock_adjustments WHERE id = substr(p_source_id, 12)::uuid AND company_id = p_company;
    SELECT coalesce(sum(abs(l.value)), 0) INTO gross FROM stock_adjustment_lines l
      WHERE l.adjustment_id = substr(p_source_id, 12)::uuid AND l.company_id = p_company;
    need := need OR stock_approval IS NOT NULL OR coalesce(gross >= athr, false);
  END IF;
  RETURN need;
END$$;
REVOKE ALL ON FUNCTION ledger_reversal_current_need(uuid, text, text, numeric, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ledger_reversal_current_need(uuid, text, text, numeric, uuid) TO rar_app, rar_ledger;

CREATE FUNCTION journal_reversal_policy_snapshot() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
BEGIN
  IF OLD.state NOT IN ('posted', 'reversed') AND NEW.state = 'posted' THEN
    NEW.reversal_approval_required_at_post := ledger_reversal_current_need(
      NEW.company_id, NEW.source_type, NEW.source_id, NEW.total_base, NEW.approval_request_id);
  END IF;
  RETURN NEW;
END$$;
REVOKE ALL ON FUNCTION journal_reversal_policy_snapshot() FROM PUBLIC;
CREATE TRIGGER journal_reversal_policy_snapshot BEFORE UPDATE OF state ON journals
  FOR EACH ROW EXECUTE FUNCTION journal_reversal_policy_snapshot();

-- Shared rule for the API's approval-request path and the actual database reversal guard.
CREATE FUNCTION ledger_reversal_needs_approval(p_journal uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = app, pg_temp AS $$
  SELECT coalesce(j.reversal_approval_required_at_post, true)
      OR ledger_reversal_current_need(j.company_id, j.source_type, j.source_id, j.total_base, j.approval_request_id)
    FROM journals j WHERE j.id = p_journal AND j.company_id = current_company()
$$;
REVOKE ALL ON FUNCTION ledger_reversal_needs_approval(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ledger_reversal_needs_approval(uuid) TO rar_app, rar_ledger;

CREATE OR REPLACE FUNCTION ledger_reverse(p_journal uuid, p_date date, p_reason text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE j journals%ROWTYPE; rid uuid; need boolean;
BEGIN
  SELECT * INTO j FROM journals WHERE id = p_journal AND company_id = current_company() FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'JOURNAL_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;
  IF j.state = 'reversed' THEN RAISE EXCEPTION 'JOURNAL_ALREADY_REVERSED' USING ERRCODE = '55000'; END IF;
  IF j.state <> 'posted' THEN RAISE EXCEPTION 'JOURNAL_NOT_POSTED' USING ERRCODE = '55000'; END IF;
  IF j.reversal_of IS NOT NULL THEN RAISE EXCEPTION 'REVERSAL_OF_REVERSAL' USING ERRCODE = '55000'; END IF;
  IF p_reason IS NULL OR length(trim(p_reason)) < 3 THEN RAISE EXCEPTION 'REASON_REQUIRED' USING ERRCODE = '23514'; END IF;
  -- Preserve the original posting-time control and apply any stricter current threshold.
  need := ledger_reversal_needs_approval(j.id);
  IF need AND NOT EXISTS (
    SELECT 1 FROM approval_requests r
     WHERE r.tenant_id = j.tenant_id AND r.company_id = j.company_id AND r.state = 'approved'
       AND r.target = 'journal:' || j.id
       AND r.payload ->> 'reason' = p_reason
       AND coalesce((r.payload ->> 'date')::date, j.journal_date) = coalesce(p_date, j.journal_date)
       AND (
         (j.source_type IN ('manual', 'opening') AND r.kind = 'ledger.journal-reverse' AND r.payload ->> 'journalId' = j.id::text)
         OR (j.source_type = 'inventory' AND j.source_id LIKE 'adjustment:%' AND r.kind = 'inventory.adjustment-reverse'
             AND r.payload ->> 'adjustmentId' = substr(j.source_id, 12))
         OR (j.source_type = 'inventory' AND j.source_id LIKE 'posting:%' AND r.kind = 'posting.reverse'
             AND r.payload ->> 'postingId' = substr(j.source_id, 9))
         OR (j.source_type = 'posting' AND r.kind = 'posting.reverse' AND r.payload ->> 'postingId' = j.source_id)
       )
       AND EXISTS (SELECT 1 FROM approval_decisions d
                    WHERE d.tenant_id = r.tenant_id AND d.request_id = r.id
                      AND d.decision = 'approve' AND d.decided_by = current_app_user() AND d.decided_by <> r.requested_by)
  ) THEN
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
