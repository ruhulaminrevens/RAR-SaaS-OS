-- S290: consistent lock order between a return posting and the reversal of the issue it returns.
-- Found by the S290 concurrent invariant run (deadlock detected, ~1 run in 10): business_post locked stock rows
-- first and the returned issue's posting row later; business_posting_reverse locks the posting row first and the
-- stock rows later. PostgreSQL aborted one of them (nothing was booked wrongly, but a valid action failed).
-- Now both take the posting row(s) first. Function body otherwise identical to 0009; ownership and grants kept.
SET search_path = app;

CREATE OR REPLACE FUNCTION business_post(p_source_type text, p_source_ref text, p_date date, p_narration text, p_fingerprint text, p_lines jsonb,
  OUT posting_id uuid, OUT replay boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE p business_postings%ROWTYPE; dec int := stock_base_decimals(); l record; it record; o record; acc accounts%ROWTYPE;
  mid uuid; v numeric; total numeric := 0; n int := 0; lid uuid; returned numeric;
BEGIN
  IF current_company() IS NULL OR current_app_user() IS NULL THEN RAISE EXCEPTION 'SCOPE' USING ERRCODE = '42501'; END IF;
  IF p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array' OR jsonb_array_length(p_lines) > 500 THEN
    RAISE EXCEPTION 'POSTING_LINES_INVALID' USING ERRCODE = '22023';
  END IF;
  INSERT INTO business_postings (tenant_id, company_id, source_type, source_ref, posting_date, narration, fingerprint, created_by)
  VALUES (current_tenant(), current_company(), p_source_type, p_source_ref, p_date, p_narration, p_fingerprint, current_app_user())
  ON CONFLICT (tenant_id, company_id, source_type, source_ref) DO NOTHING
  RETURNING * INTO p;
  IF NOT FOUND THEN
    -- a concurrent duplicate waited for the first one to commit; same content = replay, other content = refused
    SELECT * INTO p FROM business_postings
     WHERE company_id = current_company() AND source_type = p_source_type AND source_ref = p_source_ref;
    IF p.fingerprint <> p_fingerprint THEN RAISE EXCEPTION 'POSTING_SOURCE_CONFLICT %:%', p_source_type, p_source_ref USING ERRCODE = '23505'; END IF;
    posting_id := p.id; replay := true;
    RETURN;
  END IF;
  posting_id := p.id; replay := false;
  IF jsonb_array_length(p_lines) = 0 THEN RETURN; END IF;

  PERFORM stock_assert_period(p_date);
  -- S290: lock the postings whose issues are returned BEFORE the stock rows, in id order. business_posting_reverse
  -- locks its posting first and the stock second; taking them in the other order deadlocked under load.
  PERFORM 1 FROM business_postings bp JOIN business_posting_lines bl ON bl.tenant_id = bp.tenant_id AND bl.posting_id = bp.id
    WHERE bp.company_id = current_company()
      AND bl.id IN (SELECT (x ->> 'returnsLineId')::uuid FROM jsonb_array_elements(p_lines) x WHERE x ? 'returnsLineId' AND x ->> 'returnsLineId' IS NOT NULL)
    ORDER BY bp.id FOR UPDATE OF bp;
  PERFORM stock_lock(array_agg((x ->> 'warehouseId')::uuid), array_agg((x ->> 'variantId')::uuid)) FROM jsonb_array_elements(p_lines) x;
  FOR l IN SELECT (x.e ->> 'warehouseId')::uuid AS warehouse_id, (x.e ->> 'variantId')::uuid AS variant_id,
                  (x.e ->> 'quantity')::numeric AS quantity, (x.e ->> 'unitCost')::numeric AS unit_cost,
                  (x.e ->> 'returnsLineId')::uuid AS returns_line_id, (x.e ->> 'offsetAccountId')::uuid AS offset_account_id, x.i::int AS line_no
             FROM jsonb_array_elements(p_lines) WITH ORDINALITY AS x(e, i)
            ORDER BY ((x.e ->> 'quantity')::numeric < 0), x.i LOOP
    IF l.quantity IS NULL OR l.quantity = 0 OR l.quantity <> round(l.quantity, 6) THEN RAISE EXCEPTION 'STOCK_QUANTITY_INVALID' USING ERRCODE = '22023'; END IF;
    IF (SELECT state FROM warehouses WHERE id = l.warehouse_id AND company_id = current_company()) IS DISTINCT FROM 'active' THEN
      RAISE EXCEPTION 'WAREHOUSE_ARCHIVED' USING ERRCODE = '23514';
    END IF;
    SELECT * INTO acc FROM accounts WHERE id = l.offset_account_id AND company_id = current_company();
    IF NOT FOUND OR acc.state <> 'active' OR acc.control_kind = 'inventory' THEN
      RAISE EXCEPTION 'POSTING_OFFSET_ACCOUNT_INVALID' USING ERRCODE = '23514';
    END IF;
    it := stock_item(l.variant_id);
    lid := gen_random_uuid();
    IF l.quantity > 0 AND l.returns_line_id IS NULL THEN
      IF l.unit_cost IS NULL OR l.unit_cost < 0 THEN RAISE EXCEPTION 'POSTING_UNIT_COST_REQUIRED' USING ERRCODE = '22023'; END IF;
      v := round(l.quantity * l.unit_cost, dec);
      mid := stock_in(l.warehouse_id, l.variant_id, p_date, l.quantity, v, 'receipt_in', 'posting', p.id, lid);
    ELSIF l.quantity > 0 THEN
      -- a return comes back at the cost of the issue it returns, never more than was issued
      SELECT bl.*, bp.state AS pstate INTO o FROM business_posting_lines bl JOIN business_postings bp ON bp.tenant_id = bl.tenant_id AND bp.id = bl.posting_id
       WHERE bl.id = l.returns_line_id AND bl.company_id = current_company() FOR UPDATE OF bp;
      IF NOT FOUND OR o.quantity > 0 OR o.pstate <> 'posted' OR o.variant_id <> l.variant_id THEN
        RAISE EXCEPTION 'POSTING_RETURN_INVALID' USING ERRCODE = '23514';
      END IF;
      SELECT coalesce(sum(bl.quantity), 0) INTO returned FROM business_posting_lines bl JOIN business_postings bp ON bp.tenant_id = bl.tenant_id AND bp.id = bl.posting_id
       WHERE bl.company_id = current_company() AND bl.returns_line_id = o.id AND bp.state = 'posted';
      IF returned + l.quantity > -o.quantity THEN
        RAISE EXCEPTION 'POSTING_RETURN_EXCEEDS_ISSUE % returned %, issued %', it.sku, trim_scale(returned), trim_scale(-o.quantity) USING ERRCODE = '23514';
      END IF;
      v := CASE WHEN returned + l.quantity = -o.quantity
                THEN -o.value - coalesce((SELECT sum(bl.value) FROM business_posting_lines bl JOIN business_postings bp ON bp.tenant_id = bl.tenant_id AND bp.id = bl.posting_id
                                           WHERE bl.company_id = current_company() AND bl.returns_line_id = o.id AND bp.state = 'posted'), 0)
                ELSE round(-o.value * l.quantity / -o.quantity, dec) END;
      mid := stock_in(l.warehouse_id, l.variant_id, p_date, l.quantity, v, 'return_in', 'posting', p.id, lid);
    ELSE
      SELECT x.movement_id, -x.out_value INTO mid, v FROM stock_out(l.warehouse_id, l.variant_id, p_date, -l.quantity, 'issue_out', 'posting', p.id, lid) x;
    END IF;
    INSERT INTO business_posting_lines (tenant_id, company_id, id, posting_id, line_no, warehouse_id, variant_id, quantity, unit_cost, returns_line_id,
                                        value, movement_id, inventory_account_id, offset_account_id)
    VALUES (current_tenant(), current_company(), lid, p.id, l.line_no, l.warehouse_id, l.variant_id, l.quantity,
            CASE WHEN l.quantity > 0 AND l.returns_line_id IS NULL THEN l.unit_cost END, CASE WHEN l.quantity > 0 THEN l.returns_line_id END,
            v, mid, it.inventory_account, l.offset_account_id);
    total := total + v; n := n + 1;
  END LOOP;
  UPDATE business_postings SET stock_value = total WHERE id = p.id;
END$$;
