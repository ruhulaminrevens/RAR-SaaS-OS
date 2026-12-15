-- S230 business posting engine: the single entry point through which Purchase, Sales, Cash & Bank and
-- Manufacturing documents (S300+) will book stock and accounting together, plus the reference fixture that
-- proves the finance and stock engines reconcile to exact amounts and replay without change.
--
-- A business posting is identified by (company, source_type, source_ref), e.g. ('purchase_grn', 'GRN-0001').
-- Posting it again with the same content is a replay and changes nothing; the same source with different
-- content is refused (POSTING_SOURCE_CONFLICT). Stock lines are booked by the S220 engine functions at cost
-- and the caller's journal (one per posting) carries inventory vs. the line's offset account
-- (GRNI for a receipt, COGS for a shipment or a sales return, WIP for a production issue, ...).
--
-- Safeguards enforced IN THE DATABASE:
--   * only business_post / business_posting_reverse / business_posting_link_journal (SECURITY DEFINER,
--     owned by rar_stock) write postings and their lines: rar_app has SELECT only
--   * one posting per source (unique index; concurrent duplicates wait and then replay)
--   * content fingerprint stored with the posting: a different payload for the same source is refused
--   * returns at original cost: a return line names the issue line it returns and cannot return more than
--     was issued (counting only live postings); the issue's posting row is locked, so concurrent returns and
--     a reversal of the issue are serialised
--   * offset accounts: active, posting accounts of this company, never an inventory control account
--   * the S220 safeguards (negative stock, reservations, closed periods, row locks) apply unchanged
SET search_path = app;

-- stock movements can now come from business postings
ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_doc_type_check;
ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_doc_type_check CHECK (doc_type IN ('adjustment', 'transfer', 'posting'));
ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_kind_check;
ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_kind_check CHECK (kind IN ('opening', 'adjustment_in', 'adjustment_out',
  'transfer_out', 'transfer_in', 'reversal_in', 'reversal_out', 'receipt_in', 'issue_out', 'return_in'));
ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_check1;
ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_direction CHECK (
  (kind IN ('opening', 'adjustment_in', 'transfer_in', 'reversal_in', 'receipt_in', 'return_in')) = (quantity > 0));

CREATE TABLE business_postings (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  source_type text NOT NULL CHECK (source_type ~ '^[a-z][a-z_]{2,29}$'),
  source_ref text NOT NULL CHECK (length(source_ref) BETWEEN 1 AND 100),
  posting_date date NOT NULL,
  narration text NOT NULL CHECK (length(narration) BETWEEN 1 AND 500),
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),   -- sha256 of the canonical payload
  state text NOT NULL DEFAULT 'posted' CHECK (state IN ('posted', 'reversed')),
  stock_value numeric(20,4) NOT NULL DEFAULT 0,                      -- signed net stock value booked
  journal_id uuid,
  reversal_journal_id uuid,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  reversed_by uuid REFERENCES users(id),
  reversed_at timestamptz,
  reversal_date date,
  reversal_reason text CHECK (length(reversal_reason) <= 300),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, company_id, source_type, source_ref),
  FOREIGN KEY (tenant_id, company_id, journal_id) REFERENCES journals(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, reversal_journal_id) REFERENCES journals(tenant_id, company_id, id),
  CHECK ((state = 'reversed') = (reversed_at IS NOT NULL))
);

CREATE TABLE business_posting_lines (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  posting_id uuid NOT NULL,
  line_no int NOT NULL CHECK (line_no BETWEEN 1 AND 500),
  warehouse_id uuid NOT NULL,
  variant_id uuid NOT NULL,
  quantity numeric(20,6) NOT NULL CHECK (quantity <> 0),        -- signed, base unit: + receipt/return, - issue
  unit_cost numeric(20,6) CHECK (unit_cost >= 0),               -- receipts only
  returns_line_id uuid,                                         -- returns only: the issue line being returned
  value numeric(20,4) NOT NULL,                                 -- signed value booked
  movement_id uuid NOT NULL,
  inventory_account_id uuid NOT NULL,
  offset_account_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, posting_id, line_no),
  FOREIGN KEY (tenant_id, company_id, posting_id) REFERENCES business_postings(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, warehouse_id) REFERENCES warehouses(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, variant_id) REFERENCES product_variants(tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, returns_line_id) REFERENCES business_posting_lines(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, movement_id) REFERENCES stock_movements(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, inventory_account_id) REFERENCES accounts(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, offset_account_id) REFERENCES accounts(tenant_id, company_id, id),
  CHECK (quantity > 0 OR (unit_cost IS NULL AND returns_line_id IS NULL)),
  CHECK (quantity < 0 OR ((unit_cost IS NULL) <> (returns_line_id IS NULL)))
);
CREATE INDEX business_posting_lines_returns ON business_posting_lines (tenant_id, company_id, returns_line_id) WHERE returns_line_id IS NOT NULL;

/**
 * Books a business posting. Returns the posting and whether it was a replay (same source, same fingerprint:
 * nothing changes). p_lines: [{ "warehouseId", "variantId", "quantity" (signed, base unit), "unitCost"
 * (receipts), "returnsLineId" (returns), "offsetAccountId" }]. Lines go in (receipts, returns) first, then out,
 * each in line order. The caller reads business_posting_lines for the values and posts one journal.
 */
CREATE FUNCTION business_post(p_source_type text, p_source_ref text, p_date date, p_narration text, p_fingerprint text, p_lines jsonb,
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

/** Reverses a posting's stock at the original values (issues come back, receipts and returns go out). The caller reverses the journal. */
CREATE FUNCTION business_posting_reverse(p_id uuid, p_date date, p_reason text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE p business_postings%ROWTYPE; l record; d date;
BEGIN
  SELECT * INTO p FROM business_postings WHERE id = p_id AND company_id = current_company() FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'POSTING_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;
  IF p.state = 'reversed' THEN RAISE EXCEPTION 'POSTING_ALREADY_REVERSED' USING ERRCODE = '55000'; END IF;
  IF p_reason IS NULL OR length(trim(p_reason)) < 3 THEN RAISE EXCEPTION 'REASON_REQUIRED' USING ERRCODE = '23514'; END IF;
  d := coalesce(p_date, p.posting_date);
  IF d < p.posting_date THEN RAISE EXCEPTION 'REVERSAL_BEFORE_ORIGINAL' USING ERRCODE = '23514'; END IF;
  -- an issue that has live returns against it cannot be reversed: reverse the returns first
  IF EXISTS (SELECT 1 FROM business_posting_lines r JOIN business_postings rp ON rp.tenant_id = r.tenant_id AND rp.id = r.posting_id
               JOIN business_posting_lines o ON o.tenant_id = r.tenant_id AND o.id = r.returns_line_id
              WHERE o.posting_id = p.id AND rp.state = 'posted') THEN
    RAISE EXCEPTION 'POSTING_HAS_RETURNS' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM business_posting_lines WHERE posting_id = p.id) THEN
    PERFORM stock_assert_period(d);
    PERFORM stock_lock(array_agg(bl.warehouse_id), array_agg(bl.variant_id)) FROM business_posting_lines bl WHERE bl.posting_id = p.id;
    FOR l IN SELECT bl.* FROM business_posting_lines bl WHERE bl.posting_id = p.id ORDER BY (bl.quantity > 0), bl.line_no LOOP
      IF l.quantity < 0 THEN
        PERFORM stock_in_mirror(l.movement_id, l.warehouse_id, d, 'reversal_in', 'posting', p.id, l.id, true);
      ELSE
        PERFORM stock_out_mirror(l.movement_id, d, 'posting', p.id, l.id);
      END IF;
    END LOOP;
  END IF;
  UPDATE business_postings SET state = 'reversed', reversed_by = current_app_user(), reversed_at = now(), reversal_date = d,
         reversal_reason = trim(p_reason) WHERE id = p.id;
  RETURN p.journal_id;
END$$;

/** Links the journal the caller posted for a business posting (checked: posted, this posting's source). */
CREATE FUNCTION business_posting_link_journal(p_id uuid, p_journal uuid, p_reversal boolean) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE j journals%ROWTYPE;
BEGIN
  SELECT * INTO j FROM journals WHERE id = p_journal AND company_id = current_company();
  IF NOT FOUND OR j.state NOT IN ('posted', 'reversed') THEN RAISE EXCEPTION 'POSTING_JOURNAL_INVALID' USING ERRCODE = '23514'; END IF;
  IF p_reversal THEN
    UPDATE business_postings SET reversal_journal_id = j.id
     WHERE id = p_id AND company_id = current_company() AND state = 'reversed' AND journal_id = j.reversal_of AND reversal_journal_id IS NULL;
  ELSE
    IF NOT ((j.source_type = 'inventory' AND j.source_id = 'posting:' || p_id) OR (j.source_type = 'posting' AND j.source_id = p_id::text)) THEN
      RAISE EXCEPTION 'POSTING_JOURNAL_INVALID' USING ERRCODE = '23514';
    END IF;
    UPDATE business_postings SET journal_id = j.id WHERE id = p_id AND company_id = current_company() AND state = 'posted' AND journal_id IS NULL;
  END IF;
  IF NOT FOUND THEN RAISE EXCEPTION 'POSTING_JOURNAL_INVALID' USING ERRCODE = '23514'; END IF;
END$$;

-- reconciliation also covers business postings
CREATE OR REPLACE FUNCTION stock_reconcile() RETURNS TABLE (check_name text, problems numeric, detail text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = app, pg_temp AS $$
  WITH mv AS (
    SELECT warehouse_id, variant_id, sum(quantity) q, sum(value) v FROM stock_movements WHERE company_id = current_company() GROUP BY 1, 2),
  cmp AS (
    SELECT coalesce(b.warehouse_id, mv.warehouse_id) w, coalesce(b.variant_id, mv.variant_id) vr,
           coalesce(b.on_hand, 0) bq, coalesce(b.value, 0) bv, coalesce(mv.q, 0) mq, coalesce(mv.v, 0) mvv
      FROM (SELECT * FROM stock_balances WHERE company_id = current_company()) b FULL JOIN mv ON mv.warehouse_id = b.warehouse_id AND mv.variant_id = b.variant_id),
  lay AS (
    SELECT warehouse_id, variant_id, sum(qty_remaining) q, sum(value_remaining) v FROM stock_cost_layers
     WHERE company_id = current_company() AND qty_remaining > 0 GROUP BY 1, 2),
  meth AS (
    SELECT v.id variant_id, pc.valuation_method m FROM product_variants v JOIN product_companies pc
        ON pc.tenant_id = v.tenant_id AND pc.product_id = v.product_id AND pc.company_id = current_company()),
  fifo AS (
    SELECT count(*) n FROM stock_balances b JOIN meth ON meth.variant_id = b.variant_id AND meth.m = 'fifo'
      LEFT JOIN lay ON lay.warehouse_id = b.warehouse_id AND lay.variant_id = b.variant_id
     WHERE b.company_id = current_company() AND (b.on_hand <> coalesce(lay.q, 0) OR b.value <> coalesce(lay.v, 0))),
  res AS (
    SELECT count(*) n FROM (SELECT r.warehouse_id, r.variant_id, sum(r.quantity) q FROM stock_reservations r
       WHERE r.company_id = current_company() AND r.state = 'active' AND (r.expires_at IS NULL OR r.expires_at > now()) GROUP BY 1, 2) x
      LEFT JOIN stock_balances b ON b.company_id = current_company() AND b.warehouse_id = x.warehouse_id AND b.variant_id = x.variant_id
     WHERE x.q > coalesce(b.on_hand, 0)),
  stockval AS (
    SELECT (SELECT coalesce(sum(value), 0) FROM stock_balances WHERE company_id = current_company())
         + (SELECT coalesce(sum(total_value), 0) FROM stock_transfers WHERE company_id = current_company() AND state = 'in_transit') v),
  gl AS (
    SELECT coalesce(sum(l.debit_base) - sum(l.credit_base), 0) v
      FROM journal_lines l JOIN journals j ON j.tenant_id = l.tenant_id AND j.id = l.journal_id
      JOIN accounts a ON a.tenant_id = l.tenant_id AND a.id = l.account_id
     WHERE l.company_id = current_company() AND j.state IN ('posted', 'reversed') AND a.control_kind = 'inventory')
  SELECT 'balance_quantity_vs_movements', count(*) FILTER (WHERE bq <> mq)::numeric, NULL FROM cmp
  UNION ALL SELECT 'balance_value_vs_movements', count(*) FILTER (WHERE bv <> mvv)::numeric, NULL FROM cmp
  UNION ALL SELECT 'fifo_layers_vs_balance', n::numeric, NULL FROM fifo
  UNION ALL SELECT 'weighted_average_layers', count(*)::numeric, NULL FROM stock_cost_layers ly JOIN meth ON meth.variant_id = ly.variant_id
     WHERE ly.company_id = current_company() AND meth.m = 'weighted_average' AND ly.qty_remaining > 0
  UNION ALL SELECT 'reservations_over_on_hand', n::numeric, NULL FROM res
  UNION ALL SELECT 'stock_value_vs_gl', stockval.v - gl.v, 'stock ' || stockval.v || ' / GL ' || gl.v FROM stockval, gl
  UNION ALL SELECT 'posted_documents_without_journal',
     (SELECT count(*) FROM stock_adjustments WHERE company_id = current_company() AND state IN ('posted', 'reversed') AND total_value <> 0 AND journal_id IS NULL)
   + (SELECT count(*) FROM business_postings WHERE company_id = current_company() AND journal_id IS NULL
        AND EXISTS (SELECT 1 FROM business_posting_lines bl WHERE bl.posting_id = business_postings.id AND bl.value <> 0)), NULL
  UNION ALL SELECT 'reversed_postings_without_reversal_journal', count(*)::numeric, NULL FROM business_postings
     WHERE company_id = current_company() AND state = 'reversed' AND journal_id IS NOT NULL AND reversal_journal_id IS NULL
$$;

-- RLS, ownership, grants
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['business_postings','business_posting_lines'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY; ALTER TABLE %I FORCE ROW LEVEL SECURITY', t, t);
    EXECUTE format('CREATE POLICY company_scope ON %I USING (tenant_id = current_tenant() AND in_company(company_id)) WITH CHECK (tenant_id = current_tenant() AND in_company(company_id))', t);
  END LOOP;
END$$;

GRANT SELECT, INSERT ON business_postings, business_posting_lines TO rar_stock;
GRANT UPDATE (state, stock_value, journal_id, reversal_journal_id, reversed_by, reversed_at, reversal_date, reversal_reason) ON business_postings TO rar_stock;

GRANT CREATE ON SCHEMA app TO rar_stock;   -- needed only to transfer ownership; revoked below
ALTER FUNCTION business_post(text, text, date, text, text, jsonb) OWNER TO rar_stock;
ALTER FUNCTION business_posting_reverse(uuid, date, text) OWNER TO rar_stock;
ALTER FUNCTION business_posting_link_journal(uuid, uuid, boolean) OWNER TO rar_stock;
REVOKE CREATE ON SCHEMA app FROM rar_stock;

REVOKE ALL ON FUNCTION business_post(text, text, date, text, text, jsonb), business_posting_reverse(uuid, date, text),
  business_posting_link_journal(uuid, uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION business_post(text, text, date, text, text, jsonb), business_posting_reverse(uuid, date, text),
  business_posting_link_journal(uuid, uuid, boolean) TO rar_app;
GRANT SELECT ON business_postings, business_posting_lines TO rar_app;
