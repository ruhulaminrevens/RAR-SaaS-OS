-- S290 fix found by the concurrent invariant test: reversing a FIFO issue that consumed two layers of the same
-- age (a layer and the layer re-created by an earlier reversal or transfer share layer_date and seq) inserted two
-- layers with the same (movement, layer_date, seq) and failed with a unique violation. The mirror now merges
-- allocations of the same age into one layer: same quantity, same value, same age, so valuation is unchanged.
SET search_path = app;

CREATE OR REPLACE FUNCTION stock_in_mirror(p_out uuid, p_warehouse uuid, p_date date, p_kind text, p_doc_type text, p_doc_id uuid, p_line_id uuid,
  p_reversal boolean) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE m stock_movements%ROWTYPE; it record; b stock_balances%ROWTYPE; mid uuid; mseq bigint; a record;
BEGIN
  SELECT * INTO m FROM stock_movements WHERE company_id = current_company() AND id = p_out;
  it := stock_item(m.variant_id);
  SELECT * INTO b FROM stock_balances WHERE company_id = current_company() AND warehouse_id = p_warehouse AND variant_id = m.variant_id FOR UPDATE;
  INSERT INTO stock_movements (tenant_id, company_id, warehouse_id, variant_id, movement_date, kind, quantity, value, doc_type, doc_id, doc_line_id,
                               reversal_of, on_hand_after, value_after, created_by)
  VALUES (current_tenant(), current_company(), p_warehouse, m.variant_id, p_date, p_kind, -m.quantity, -m.value, p_doc_type, p_doc_id, p_line_id,
          CASE WHEN p_reversal THEN m.id END, b.on_hand - m.quantity, b.value - m.value, current_app_user())
  RETURNING id, seq INTO mid, mseq;
  IF it.method = 'fifo' THEN
    FOR a IN SELECT sum(al.quantity) AS quantity, sum(al.value) AS value, ly.layer_date, ly.seq
               FROM stock_cost_allocations al JOIN stock_cost_layers ly ON ly.id = al.layer_id
              WHERE al.movement_id = m.id GROUP BY ly.layer_date, ly.seq ORDER BY ly.layer_date, ly.seq LOOP
      INSERT INTO stock_cost_layers (tenant_id, company_id, warehouse_id, variant_id, movement_id, layer_date, seq, qty_in, qty_remaining, value_in, value_remaining)
      VALUES (current_tenant(), current_company(), p_warehouse, m.variant_id, mid, a.layer_date, a.seq, a.quantity, a.quantity, a.value, a.value);
    END LOOP;
  END IF;
  UPDATE stock_balances SET on_hand = on_hand - m.quantity, value = value - m.value, last_seq = mseq, updated_at = now()
   WHERE company_id = current_company() AND warehouse_id = p_warehouse AND variant_id = m.variant_id;
  RETURN mid;
END$$;
