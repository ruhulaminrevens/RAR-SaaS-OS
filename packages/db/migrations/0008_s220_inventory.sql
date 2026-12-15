-- S220 inventory engine: warehouses, append-only stock movements, cost layers (FIFO) and weighted average,
-- stock balances (rebuildable projection), reservations, inter-warehouse transfers, stock adjustments
-- (including opening stock) and the reconciliation of stock valuation to the general ledger.
--
-- Safeguards enforced IN THE DATABASE (not only the API):
--   * only the stock engine (SECURITY DEFINER functions owned by rar_stock) writes movements, layers,
--     allocations, balances and reservations: rar_app has SELECT only on those tables
--   * stock movements are append-only (nobody holds UPDATE or DELETE on them); corrections are reversals
--   * negative stock is refused: balance CHECK (on_hand >= 0) plus an explicit check with a clear message
--   * issues and transfers cannot take stock that is reserved for someone else (available = on hand - reserved)
--   * concurrency: every change locks the affected balance rows FOR UPDATE in (warehouse, variant) order
--   * no stock movement in a closed period: FOR SHARE on the period row, as the ledger does
--   * one movement per (document line, kind); one live journal per stock document (ledger contract)
--   * exact NUMERIC: quantities 6 decimals in the variant's base unit, values rounded half-up to the base
--     currency's decimals once per movement, so stock value ties to the GL to the last minor unit
SET search_path = app;

-- branches get a company-qualified key so a warehouse cannot point at another company's branch
ALTER TABLE branches ADD CONSTRAINT branches_company_id UNIQUE (tenant_id, company_id, id);

-- ---------------------------------------------------------------------------------------------
-- Warehouses and company inventory settings
-- ---------------------------------------------------------------------------------------------
CREATE TABLE warehouses (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  code text NOT NULL CHECK (code ~ '^[A-Z0-9][A-Z0-9-]{0,19}$'),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  branch_id uuid,
  address text CHECK (length(address) <= 500),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'archived')),
  version int NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, company_id, code),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies(tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, branch_id) REFERENCES branches(tenant_id, company_id, id)
);
CREATE TRIGGER bump_version BEFORE UPDATE ON warehouses FOR EACH ROW EXECUTE FUNCTION bump_version();

CREATE TABLE inventory_settings (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  -- offset account for stock gains and losses (count differences, damage, expiry, ...)
  adjustment_account_id uuid,
  -- adjustments whose absolute value is at or above this base amount need maker-checker; NULL = never
  adjustment_approval_threshold numeric(20,4) CHECK (adjustment_approval_threshold >= 0),
  version int NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, company_id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies(tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, adjustment_account_id) REFERENCES accounts(tenant_id, company_id, id)
);
CREATE TRIGGER bump_version BEFORE UPDATE ON inventory_settings FOR EACH ROW EXECUTE FUNCTION bump_version();

-- ---------------------------------------------------------------------------------------------
-- Stock ledger (engine-only)
-- ---------------------------------------------------------------------------------------------
CREATE TABLE stock_balances (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  warehouse_id uuid NOT NULL,
  variant_id uuid NOT NULL,
  on_hand numeric(20,6) NOT NULL DEFAULT 0 CHECK (on_hand >= 0),     -- negative stock is never allowed in S220
  value numeric(20,4) NOT NULL DEFAULT 0 CHECK (value >= 0),
  last_seq bigint,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, company_id, warehouse_id, variant_id),
  FOREIGN KEY (tenant_id, company_id, warehouse_id) REFERENCES warehouses(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, variant_id) REFERENCES product_variants(tenant_id, id),
  CHECK (on_hand > 0 OR value = 0)
);

CREATE TABLE stock_movements (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  seq bigint GENERATED ALWAYS AS IDENTITY,
  warehouse_id uuid NOT NULL,
  variant_id uuid NOT NULL,
  movement_date date NOT NULL,
  kind text NOT NULL CHECK (kind IN ('opening', 'adjustment_in', 'adjustment_out', 'transfer_out', 'transfer_in', 'reversal_in', 'reversal_out')),
  quantity numeric(20,6) NOT NULL CHECK (quantity <> 0),        -- signed, base unit of the variant
  value numeric(20,4) NOT NULL,                                 -- signed, base currency
  doc_type text NOT NULL CHECK (doc_type IN ('adjustment', 'transfer')),
  doc_id uuid NOT NULL,
  doc_line_id uuid NOT NULL,
  reversal_of uuid,
  on_hand_after numeric(20,6) NOT NULL,
  value_after numeric(20,4) NOT NULL,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, warehouse_id) REFERENCES warehouses(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, variant_id) REFERENCES product_variants(tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, reversal_of) REFERENCES stock_movements(tenant_id, company_id, id),
  CHECK (value = 0 OR sign(value) = sign(quantity)),
  CHECK ((kind IN ('opening', 'adjustment_in', 'transfer_in', 'reversal_in')) = (quantity > 0))
);
-- source uniqueness: a document line produces each kind of movement at most once
CREATE UNIQUE INDEX stock_movements_source ON stock_movements (tenant_id, company_id, doc_type, doc_line_id, kind);
CREATE UNIQUE INDEX stock_movements_one_reversal ON stock_movements (tenant_id, company_id, reversal_of) WHERE reversal_of IS NOT NULL;
CREATE INDEX stock_movements_item ON stock_movements (tenant_id, company_id, variant_id, warehouse_id, seq);
CREATE INDEX stock_movements_doc ON stock_movements (tenant_id, company_id, doc_type, doc_id);

-- FIFO cost layers (weighted-average items keep their value on the balance row only)
CREATE TABLE stock_cost_layers (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  warehouse_id uuid NOT NULL,
  variant_id uuid NOT NULL,
  movement_id uuid NOT NULL,
  layer_date date NOT NULL,                 -- age of the stock (kept across transfers)
  seq bigint NOT NULL,
  qty_in numeric(20,6) NOT NULL CHECK (qty_in > 0),
  qty_remaining numeric(20,6) NOT NULL CHECK (qty_remaining >= 0 AND qty_remaining <= qty_in),
  value_in numeric(20,4) NOT NULL CHECK (value_in >= 0),
  value_remaining numeric(20,4) NOT NULL CHECK (value_remaining >= 0 AND value_remaining <= value_in),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, movement_id) REFERENCES stock_movements(tenant_id, company_id, id),
  CHECK (qty_remaining > 0 OR value_remaining = 0)
);
CREATE INDEX stock_cost_layers_open ON stock_cost_layers (tenant_id, company_id, warehouse_id, variant_id, layer_date, seq) WHERE qty_remaining > 0;
CREATE UNIQUE INDEX stock_cost_layers_movement ON stock_cost_layers (tenant_id, movement_id, layer_date, seq);

-- which layers an outgoing movement consumed (FIFO), so a transfer or a reversal carries the exact cost
CREATE TABLE stock_cost_allocations (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  movement_id uuid NOT NULL,
  layer_id uuid NOT NULL,
  quantity numeric(20,6) NOT NULL CHECK (quantity > 0),
  value numeric(20,4) NOT NULL CHECK (value >= 0),
  PRIMARY KEY (tenant_id, movement_id, layer_id),
  FOREIGN KEY (tenant_id, company_id, movement_id) REFERENCES stock_movements(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, layer_id) REFERENCES stock_cost_layers(tenant_id, company_id, id)
);

CREATE TABLE stock_reservations (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  warehouse_id uuid NOT NULL,
  variant_id uuid NOT NULL,
  quantity numeric(20,6) NOT NULL CHECK (quantity > 0),
  source_type text NOT NULL CHECK (source_type ~ '^[a-z_]{3,30}$'),
  source_ref text NOT NULL CHECK (length(source_ref) BETWEEN 1 AND 100),
  note text CHECK (length(note) <= 300),
  expires_at timestamptz,
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'released')),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  released_by uuid REFERENCES users(id),
  released_at timestamptz,
  release_reason text CHECK (length(release_reason) <= 300),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, warehouse_id) REFERENCES warehouses(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, variant_id) REFERENCES product_variants(tenant_id, id),
  CHECK ((state = 'released') = (released_at IS NOT NULL))
);
CREATE INDEX stock_reservations_active ON stock_reservations (tenant_id, company_id, warehouse_id, variant_id) WHERE state = 'active';
-- one active reservation per source line (idempotent reserve)
CREATE UNIQUE INDEX stock_reservations_source ON stock_reservations (tenant_id, company_id, source_type, source_ref) WHERE state = 'active';

-- ---------------------------------------------------------------------------------------------
-- Stock documents: adjustments (incl. opening stock) and transfers. Drafts are edited by rar_app;
-- state, values and links change only through the engine.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE stock_adjustments (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  warehouse_id uuid NOT NULL,
  adjustment_date date NOT NULL,
  reason text NOT NULL CHECK (reason IN ('opening', 'count', 'damage', 'expiry', 'loss', 'found', 'other')),
  narration text NOT NULL CHECK (length(narration) BETWEEN 1 AND 500),
  idempotency_key text CHECK (length(idempotency_key) BETWEEN 8 AND 100),
  state text NOT NULL DEFAULT 'draft' CHECK (state IN ('draft', 'pending_approval', 'posted', 'reversed')),
  total_value numeric(20,4),                 -- signed net value booked (in minus out)
  journal_id uuid,
  reversal_journal_id uuid,
  approval_request_id uuid,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  posted_by uuid REFERENCES users(id),
  posted_at timestamptz,
  reversed_by uuid REFERENCES users(id),
  reversed_at timestamptz,
  reversal_date date,
  reversal_reason text CHECK (length(reversal_reason) <= 300),
  version int NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, warehouse_id) REFERENCES warehouses(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, journal_id) REFERENCES journals(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, reversal_journal_id) REFERENCES journals(tenant_id, company_id, id),
  CHECK ((state IN ('posted', 'reversed')) = (posted_at IS NOT NULL)),
  CHECK ((state = 'reversed') = (reversed_at IS NOT NULL))
);
CREATE UNIQUE INDEX stock_adjustments_idempotency ON stock_adjustments (tenant_id, company_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE TABLE stock_adjustment_lines (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  adjustment_id uuid NOT NULL,
  line_no int NOT NULL CHECK (line_no BETWEEN 1 AND 500),
  variant_id uuid NOT NULL,
  uom_id uuid NOT NULL,
  entered_quantity numeric(20,6) NOT NULL CHECK (entered_quantity <> 0),   -- signed, in uom_id
  quantity numeric(20,6) NOT NULL CHECK (quantity <> 0),                   -- signed, base unit
  unit_cost numeric(20,6) CHECK (unit_cost >= 0),                           -- per uom_id; required for stock in
  value numeric(20,4),                                                      -- engine: signed value booked
  movement_id uuid,
  description text CHECK (length(description) <= 300),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, adjustment_id, line_no),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, adjustment_id) REFERENCES stock_adjustments(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, variant_id) REFERENCES product_variants(tenant_id, id),
  FOREIGN KEY (tenant_id, uom_id) REFERENCES uoms(tenant_id, id),
  CHECK (sign(entered_quantity) = sign(quantity)),
  CHECK ((quantity > 0) = (unit_cost IS NOT NULL))
);

CREATE TABLE stock_transfers (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  from_warehouse_id uuid NOT NULL,
  to_warehouse_id uuid NOT NULL,
  transfer_date date NOT NULL,
  narration text NOT NULL CHECK (length(narration) BETWEEN 1 AND 500),
  idempotency_key text CHECK (length(idempotency_key) BETWEEN 8 AND 100),
  state text NOT NULL DEFAULT 'draft' CHECK (state IN ('draft', 'in_transit', 'received')),
  total_value numeric(20,4),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  dispatched_by uuid REFERENCES users(id),
  dispatched_at timestamptz,
  received_by uuid REFERENCES users(id),
  received_at timestamptz,
  receive_date date,
  version int NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, from_warehouse_id) REFERENCES warehouses(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, to_warehouse_id) REFERENCES warehouses(tenant_id, company_id, id),
  CHECK (from_warehouse_id <> to_warehouse_id),
  CHECK ((state IN ('in_transit', 'received')) = (dispatched_at IS NOT NULL)),
  CHECK ((state = 'received') = (received_at IS NOT NULL)),
  CHECK (receive_date IS NULL OR receive_date >= transfer_date)
);
CREATE UNIQUE INDEX stock_transfers_idempotency ON stock_transfers (tenant_id, company_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE TABLE stock_transfer_lines (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  transfer_id uuid NOT NULL,
  line_no int NOT NULL CHECK (line_no BETWEEN 1 AND 500),
  variant_id uuid NOT NULL,
  uom_id uuid NOT NULL,
  entered_quantity numeric(20,6) NOT NULL CHECK (entered_quantity > 0),
  quantity numeric(20,6) NOT NULL CHECK (quantity > 0),
  value numeric(20,4),
  out_movement_id uuid,
  in_movement_id uuid,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, transfer_id, line_no),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, transfer_id) REFERENCES stock_transfers(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, variant_id) REFERENCES product_variants(tenant_id, id),
  FOREIGN KEY (tenant_id, uom_id) REFERENCES uoms(tenant_id, id)
);

-- ---------------------------------------------------------------------------------------------
-- Document guards: only drafts are editable by rar_app; engine fields only by rar_stock.
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION stock_doc_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
DECLARE engine boolean := current_user = 'rar_stock';
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'draft' THEN RAISE EXCEPTION 'STOCK_ENGINE_ONLY' USING ERRCODE = '42501'; END IF;
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    IF OLD.state <> 'draft' THEN RAISE EXCEPTION 'STOCK_DOCUMENT_LOCKED' USING ERRCODE = '42501'; END IF;
    RETURN OLD;
  END IF;
  IF NOT engine THEN
    IF OLD.state <> 'draft' THEN
      RAISE EXCEPTION '%', CASE WHEN OLD.state = 'pending_approval' THEN 'STOCK_LOCKED_FOR_APPROVAL' ELSE 'STOCK_DOCUMENT_LOCKED' END USING ERRCODE = '42501';
    END IF;
    IF NEW.state <> OLD.state THEN RAISE EXCEPTION 'STOCK_ENGINE_ONLY' USING ERRCODE = '42501'; END IF;
  END IF;
  NEW.version := OLD.version + 1;
  RETURN NEW;
END$$;
CREATE TRIGGER stock_doc_guard BEFORE INSERT OR UPDATE OR DELETE ON stock_adjustments FOR EACH ROW EXECUTE FUNCTION stock_doc_guard();
CREATE TRIGGER stock_doc_guard BEFORE INSERT OR UPDATE OR DELETE ON stock_transfers FOR EACH ROW EXECUTE FUNCTION stock_doc_guard();

CREATE FUNCTION stock_line_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
DECLARE st text; tid uuid := coalesce(NEW.tenant_id, OLD.tenant_id);
BEGIN
  IF TG_TABLE_NAME = 'stock_adjustment_lines' THEN
    SELECT state INTO st FROM stock_adjustments WHERE tenant_id = tid AND id = coalesce(NEW.adjustment_id, OLD.adjustment_id);
  ELSE
    SELECT state INTO st FROM stock_transfers WHERE tenant_id = tid AND id = coalesce(NEW.transfer_id, OLD.transfer_id);
  END IF;
  IF current_user <> 'rar_stock' THEN
    IF st IS DISTINCT FROM 'draft' THEN RAISE EXCEPTION 'STOCK_DOCUMENT_LOCKED' USING ERRCODE = '42501'; END IF;
    -- engine-filled columns stay empty on drafts (checked generically: both line tables have value)
    IF TG_OP = 'INSERT' AND (to_jsonb(NEW) ->> 'value' IS NOT NULL OR to_jsonb(NEW) ->> 'movement_id' IS NOT NULL
        OR to_jsonb(NEW) ->> 'out_movement_id' IS NOT NULL OR to_jsonb(NEW) ->> 'in_movement_id' IS NOT NULL) THEN
      RAISE EXCEPTION 'STOCK_ENGINE_ONLY' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN coalesce(NEW, OLD);
END$$;
CREATE TRIGGER stock_line_guard BEFORE INSERT OR UPDATE OR DELETE ON stock_adjustment_lines FOR EACH ROW EXECUTE FUNCTION stock_line_guard();
CREATE TRIGGER stock_line_guard BEFORE INSERT OR UPDATE OR DELETE ON stock_transfer_lines FOR EACH ROW EXECUTE FUNCTION stock_line_guard();

-- The valuation method of a product is fixed once it has stock movements or inventory bookings.
CREATE OR REPLACE FUNCTION valuation_lock() RETURNS trigger LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
BEGIN
  IF NEW.valuation_method <> OLD.valuation_method AND (EXISTS (
       SELECT 1 FROM journal_lines l JOIN product_variants v ON v.tenant_id = l.tenant_id AND v.id = l.variant_id
        WHERE l.tenant_id = OLD.tenant_id AND l.company_id = OLD.company_id AND v.product_id = OLD.product_id)
     OR EXISTS (
       SELECT 1 FROM stock_movements m JOIN product_variants v ON v.tenant_id = m.tenant_id AND v.id = m.variant_id
        WHERE m.tenant_id = OLD.tenant_id AND m.company_id = OLD.company_id AND v.product_id = OLD.product_id)) THEN
    RAISE EXCEPTION 'VALUATION_METHOD_LOCKED' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END$$;

-- ---------------------------------------------------------------------------------------------
-- Engine internals (SECURITY DEFINER, owned by rar_stock; RLS still applies to rar_stock)
-- ---------------------------------------------------------------------------------------------

/** Stock item facts for a variant in the current company; refuses services and unconfigured products. */
CREATE FUNCTION stock_item(p_variant uuid, OUT method text, OUT inventory_account uuid, OUT sku text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE track boolean; vstate text; pstate text;
BEGIN
  SELECT pc.valuation_method, pc.inventory_account_id, v.sku, p.track_inventory, v.state, p.state
    INTO method, inventory_account, sku, track, vstate, pstate
    FROM product_variants v JOIN products p ON p.tenant_id = v.tenant_id AND p.id = v.product_id
    LEFT JOIN product_companies pc ON pc.tenant_id = p.tenant_id AND pc.company_id = current_company() AND pc.product_id = p.id
   WHERE v.tenant_id = current_tenant() AND v.id = p_variant;
  IF sku IS NULL THEN RAISE EXCEPTION 'STOCK_ITEM_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;
  IF NOT track THEN RAISE EXCEPTION 'STOCK_ITEM_NOT_TRACKED %', sku USING ERRCODE = '23514'; END IF;
  IF method IS NULL OR inventory_account IS NULL THEN RAISE EXCEPTION 'STOCK_ITEM_NOT_CONFIGURED %', sku USING ERRCODE = '23514'; END IF;
END$$;

CREATE FUNCTION stock_base_decimals() RETURNS int LANGUAGE sql STABLE SECURITY DEFINER SET search_path = app, pg_temp AS $$
  SELECT cu.decimals FROM companies c JOIN currencies cu ON cu.code = c.base_currency WHERE c.id = current_company()
$$;

/** Refuses a date outside an open period. FOR SHARE makes a concurrent period close wait for this transaction. */
CREATE FUNCTION stock_assert_period(p_date date) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE p periods%ROWTYPE; fys text;
BEGIN
  SELECT * INTO p FROM periods WHERE company_id = current_company() AND p_date BETWEEN start_date AND end_date FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NO_OPEN_PERIOD' USING ERRCODE = '55000'; END IF;
  SELECT state INTO fys FROM fiscal_years WHERE id = p.fiscal_year_id;
  IF p.state <> 'open' OR fys <> 'open' THEN RAISE EXCEPTION 'PERIOD_CLOSED' USING ERRCODE = '55000'; END IF;
END$$;

/** Quantity held by active, unexpired reservations. */
CREATE FUNCTION stock_reserved(p_warehouse uuid, p_variant uuid) RETURNS numeric
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = app, pg_temp AS $$
  SELECT coalesce(sum(quantity), 0) FROM stock_reservations
   WHERE company_id = current_company() AND warehouse_id = p_warehouse AND variant_id = p_variant
     AND state = 'active' AND (expires_at IS NULL OR expires_at > now())
$$;

/** Creates missing balance rows and locks every listed (warehouse, variant) in a fixed order (no deadlocks). */
CREATE FUNCTION stock_lock(p_warehouses uuid[], p_variants uuid[]) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
BEGIN
  INSERT INTO stock_balances (tenant_id, company_id, warehouse_id, variant_id)
  SELECT DISTINCT current_tenant(), current_company(), w, v FROM unnest(p_warehouses, p_variants) AS k(w, v) ORDER BY 3, 4
  ON CONFLICT DO NOTHING;
  PERFORM 1 FROM stock_balances b
   WHERE b.company_id = current_company() AND (b.warehouse_id, b.variant_id) IN (SELECT w, v FROM unnest(p_warehouses, p_variants) AS k(w, v))
   ORDER BY b.warehouse_id, b.variant_id FOR UPDATE;
END$$;

/** Stock in at a given value. FIFO items get a cost layer of that age; weighted-average items add to the pool. */
CREATE FUNCTION stock_in(p_warehouse uuid, p_variant uuid, p_date date, p_qty numeric, p_value numeric, p_kind text,
  p_doc_type text, p_doc_id uuid, p_line_id uuid, p_reversal_of uuid DEFAULT NULL, p_layer_date date DEFAULT NULL) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE it record; b stock_balances%ROWTYPE; mid uuid; mseq bigint;
BEGIN
  it := stock_item(p_variant);
  SELECT * INTO b FROM stock_balances WHERE company_id = current_company() AND warehouse_id = p_warehouse AND variant_id = p_variant FOR UPDATE;
  INSERT INTO stock_movements (tenant_id, company_id, warehouse_id, variant_id, movement_date, kind, quantity, value, doc_type, doc_id, doc_line_id,
                               reversal_of, on_hand_after, value_after, created_by)
  VALUES (current_tenant(), current_company(), p_warehouse, p_variant, p_date, p_kind, p_qty, p_value, p_doc_type, p_doc_id, p_line_id,
          p_reversal_of, b.on_hand + p_qty, b.value + p_value, current_app_user())
  RETURNING id, seq INTO mid, mseq;
  IF it.method = 'fifo' THEN
    INSERT INTO stock_cost_layers (tenant_id, company_id, warehouse_id, variant_id, movement_id, layer_date, seq, qty_in, qty_remaining, value_in, value_remaining)
    VALUES (current_tenant(), current_company(), p_warehouse, p_variant, mid, coalesce(p_layer_date, p_date), mseq, p_qty, p_qty, p_value, p_value);
  END IF;
  UPDATE stock_balances SET on_hand = on_hand + p_qty, value = value + p_value, last_seq = mseq, updated_at = now()
   WHERE company_id = current_company() AND warehouse_id = p_warehouse AND variant_id = p_variant;
  RETURN mid;
END$$;

/**
 * Stock out at cost. FIFO consumes the oldest layers; weighted average takes value * qty / on_hand.
 * Each portion is rounded half-up to the base currency once; taking the whole remainder takes the whole
 * value, so no rounding residue is ever left on an empty balance. Refuses negative stock and, unless
 * p_ignore_reservations, stock reserved for others.
 */
CREATE FUNCTION stock_out(p_warehouse uuid, p_variant uuid, p_date date, p_qty numeric, p_kind text,
  p_doc_type text, p_doc_id uuid, p_line_id uuid, p_ignore_reservations boolean DEFAULT false, p_reversal_of uuid DEFAULT NULL,
  OUT movement_id uuid, OUT out_value numeric)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE it record; b stock_balances%ROWTYPE; dec int := stock_base_decimals(); avail numeric; need numeric; take numeric; v numeric;
  l record; mseq bigint; wcode text; lids uuid[] := '{}'; lqty numeric[] := '{}'; lval numeric[] := '{}';
BEGIN
  it := stock_item(p_variant);
  SELECT * INTO b FROM stock_balances WHERE company_id = current_company() AND warehouse_id = p_warehouse AND variant_id = p_variant FOR UPDATE;
  avail := coalesce(b.on_hand, 0) - CASE WHEN p_ignore_reservations THEN 0 ELSE stock_reserved(p_warehouse, p_variant) END;
  IF b.on_hand IS NULL OR avail < p_qty THEN
    SELECT code INTO wcode FROM warehouses WHERE id = p_warehouse;
    RAISE EXCEPTION 'STOCK_INSUFFICIENT % at %: available %, requested %', it.sku, wcode, trim_scale(greatest(avail, 0)), trim_scale(p_qty)
      USING ERRCODE = '23514';
  END IF;
  IF it.method = 'weighted_average' THEN
    out_value := CASE WHEN p_qty = b.on_hand THEN b.value ELSE round(b.value * p_qty / b.on_hand, dec) END;
  ELSE
    out_value := 0; need := p_qty;
    FOR l IN SELECT * FROM stock_cost_layers WHERE company_id = current_company() AND warehouse_id = p_warehouse AND variant_id = p_variant
               AND qty_remaining > 0 ORDER BY layer_date, seq FOR UPDATE LOOP
      EXIT WHEN need = 0;
      take := least(need, l.qty_remaining);
      v := CASE WHEN take = l.qty_remaining THEN l.value_remaining ELSE round(l.value_remaining * take / l.qty_remaining, dec) END;
      UPDATE stock_cost_layers SET qty_remaining = qty_remaining - take, value_remaining = value_remaining - v WHERE id = l.id;
      lids := lids || l.id; lqty := lqty || take; lval := lval || v;
      out_value := out_value + v; need := need - take;
    END LOOP;
    IF need <> 0 THEN RAISE EXCEPTION 'STOCK_LAYERS_INCONSISTENT %', it.sku USING ERRCODE = 'XX000'; END IF;
  END IF;
  INSERT INTO stock_movements (tenant_id, company_id, warehouse_id, variant_id, movement_date, kind, quantity, value, doc_type, doc_id, doc_line_id,
                               reversal_of, on_hand_after, value_after, created_by)
  VALUES (current_tenant(), current_company(), p_warehouse, p_variant, p_date, p_kind, -p_qty, -out_value, p_doc_type, p_doc_id, p_line_id,
          p_reversal_of, b.on_hand - p_qty, b.value - out_value, current_app_user())
  RETURNING id, seq INTO movement_id, mseq;
  INSERT INTO stock_cost_allocations (tenant_id, company_id, movement_id, layer_id, quantity, value)
  SELECT current_tenant(), current_company(), movement_id, x.lid, x.q, x.v FROM unnest(lids, lqty, lval) AS x(lid, q, v);
  UPDATE stock_balances SET on_hand = on_hand - p_qty, value = value - out_value, last_seq = mseq, updated_at = now()
   WHERE company_id = current_company() AND warehouse_id = p_warehouse AND variant_id = p_variant;
END$$;

/** Brings back exactly what an outgoing movement took: same value; FIFO layers keep their original age. */
CREATE FUNCTION stock_in_mirror(p_out uuid, p_warehouse uuid, p_date date, p_kind text, p_doc_type text, p_doc_id uuid, p_line_id uuid,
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
    FOR a IN SELECT al.quantity, al.value, ly.layer_date, ly.seq FROM stock_cost_allocations al JOIN stock_cost_layers ly ON ly.id = al.layer_id
              WHERE al.movement_id = m.id ORDER BY ly.layer_date, ly.seq LOOP
      INSERT INTO stock_cost_layers (tenant_id, company_id, warehouse_id, variant_id, movement_id, layer_date, seq, qty_in, qty_remaining, value_in, value_remaining)
      VALUES (current_tenant(), current_company(), p_warehouse, m.variant_id, mid, a.layer_date, a.seq, a.quantity, a.quantity, a.value, a.value);
    END LOOP;
  END IF;
  UPDATE stock_balances SET on_hand = on_hand - m.quantity, value = value - m.value, last_seq = mseq, updated_at = now()
   WHERE company_id = current_company() AND warehouse_id = p_warehouse AND variant_id = m.variant_id;
  RETURN mid;
END$$;

/**
 * Takes back exactly what an incoming movement added (reversal). FIFO: only while its layer is untouched.
 * Weighted average: at the original value, only if what stays behind is still a valid balance.
 */
CREATE FUNCTION stock_out_mirror(p_in uuid, p_date date, p_doc_type text, p_doc_id uuid, p_line_id uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE m stock_movements%ROWTYPE; it record; b stock_balances%ROWTYPE; l stock_cost_layers%ROWTYPE; mid uuid; mseq bigint; wcode text;
BEGIN
  SELECT * INTO m FROM stock_movements WHERE company_id = current_company() AND id = p_in;
  it := stock_item(m.variant_id);
  SELECT * INTO b FROM stock_balances WHERE company_id = current_company() AND warehouse_id = m.warehouse_id AND variant_id = m.variant_id FOR UPDATE;
  IF b.on_hand - stock_reserved(m.warehouse_id, m.variant_id) < m.quantity THEN
    SELECT code INTO wcode FROM warehouses WHERE id = m.warehouse_id;
    RAISE EXCEPTION 'STOCK_INSUFFICIENT % at %: available %, requested %', it.sku, wcode,
      trim_scale(greatest(b.on_hand - stock_reserved(m.warehouse_id, m.variant_id), 0)), trim_scale(m.quantity) USING ERRCODE = '23514';
  END IF;
  IF it.method = 'fifo' THEN
    SELECT * INTO l FROM stock_cost_layers WHERE company_id = current_company() AND movement_id = m.id FOR UPDATE;
    IF l.qty_remaining <> l.qty_in THEN RAISE EXCEPTION 'STOCK_LAYER_CONSUMED %', it.sku USING ERRCODE = '55000'; END IF;
  ELSIF b.value < m.value OR (b.on_hand = m.quantity) <> (b.value = m.value) THEN
    RAISE EXCEPTION 'STOCK_REVERSAL_VALUE %', it.sku USING ERRCODE = '55000';
  END IF;
  INSERT INTO stock_movements (tenant_id, company_id, warehouse_id, variant_id, movement_date, kind, quantity, value, doc_type, doc_id, doc_line_id,
                               reversal_of, on_hand_after, value_after, created_by)
  VALUES (current_tenant(), current_company(), m.warehouse_id, m.variant_id, p_date, 'reversal_out', -m.quantity, -m.value, p_doc_type, p_doc_id, p_line_id,
          m.id, b.on_hand - m.quantity, b.value - m.value, current_app_user())
  RETURNING id, seq INTO mid, mseq;
  IF it.method = 'fifo' THEN
    UPDATE stock_cost_layers SET qty_remaining = 0, value_remaining = 0 WHERE id = l.id;
    INSERT INTO stock_cost_allocations (tenant_id, company_id, movement_id, layer_id, quantity, value)
    VALUES (current_tenant(), current_company(), mid, l.id, l.qty_in, l.value_in);
  END IF;
  UPDATE stock_balances SET on_hand = on_hand - m.quantity, value = value - m.value, last_seq = mseq, updated_at = now()
   WHERE company_id = current_company() AND warehouse_id = m.warehouse_id AND variant_id = m.variant_id;
  RETURN mid;
END$$;

-- ---------------------------------------------------------------------------------------------
-- Engine API (granted to rar_app)
-- ---------------------------------------------------------------------------------------------

/**
 * Books an adjustment (draft or approved pending_approval): stock in at the entered unit cost, stock out at
 * current cost. Returns one row per line with the value booked and the accounts the caller's journal must
 * use (inventory account of the product, offset = opening balance equity or the adjustment account).
 */
CREATE FUNCTION stock_adjustment_post(p_id uuid)
RETURNS TABLE (line_no int, variant_id uuid, quantity numeric, value numeric, inventory_account uuid, offset_account uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE a stock_adjustments%ROWTYPE; dec int := stock_base_decimals(); l record; mid uuid; v numeric; offs uuid; total numeric := 0; n int;
BEGIN
  IF current_company() IS NULL OR current_app_user() IS NULL THEN RAISE EXCEPTION 'SCOPE' USING ERRCODE = '42501'; END IF;
  SELECT * INTO a FROM stock_adjustments WHERE id = p_id AND company_id = current_company() FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'STOCK_DOCUMENT_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;
  IF a.state NOT IN ('draft', 'pending_approval') THEN RAISE EXCEPTION 'STOCK_ALREADY_POSTED' USING ERRCODE = '55000'; END IF;
  IF (SELECT state FROM warehouses WHERE id = a.warehouse_id) <> 'active' THEN RAISE EXCEPTION 'WAREHOUSE_ARCHIVED' USING ERRCODE = '23514'; END IF;
  SELECT count(*) INTO n FROM stock_adjustment_lines sl WHERE sl.adjustment_id = a.id;
  IF n = 0 THEN RAISE EXCEPTION 'STOCK_DOCUMENT_EMPTY' USING ERRCODE = '23514'; END IF;
  IF a.reason = 'opening' AND EXISTS (SELECT 1 FROM stock_adjustment_lines sl WHERE sl.adjustment_id = a.id AND sl.quantity < 0) THEN
    RAISE EXCEPTION 'OPENING_STOCK_IN_ONLY' USING ERRCODE = '23514';
  END IF;
  IF a.reason = 'opening' THEN
    SELECT id INTO offs FROM accounts WHERE company_id = current_company() AND system_role = 'opening_balance_equity' AND state = 'active';
  ELSE
    SELECT adjustment_account_id INTO offs FROM inventory_settings WHERE company_id = current_company();
  END IF;
  IF offs IS NULL THEN RAISE EXCEPTION 'STOCK_OFFSET_ACCOUNT_MISSING' USING ERRCODE = '23514'; END IF;
  PERFORM stock_assert_period(a.adjustment_date);
  PERFORM stock_lock(array_agg(a.warehouse_id), array_agg(sl.variant_id)) FROM stock_adjustment_lines sl WHERE sl.adjustment_id = a.id;
  -- stock in first, then stock out, each in line order: a document that moves an item in and out nets correctly
  FOR l IN SELECT sl.* FROM stock_adjustment_lines sl WHERE sl.adjustment_id = a.id ORDER BY (sl.quantity < 0), sl.line_no LOOP
    IF l.quantity > 0 THEN
      v := round(l.entered_quantity * l.unit_cost, dec);
      mid := stock_in(a.warehouse_id, l.variant_id, a.adjustment_date, l.quantity, v,
                      CASE WHEN a.reason = 'opening' THEN 'opening' ELSE 'adjustment_in' END, 'adjustment', a.id, l.id);
    ELSE
      SELECT o.movement_id, -o.out_value INTO mid, v FROM stock_out(a.warehouse_id, l.variant_id, a.adjustment_date, -l.quantity, 'adjustment_out', 'adjustment', a.id, l.id) o;
    END IF;
    UPDATE stock_adjustment_lines SET value = v, movement_id = mid WHERE id = l.id;
    total := total + v;
  END LOOP;
  UPDATE stock_adjustments SET state = 'posted', total_value = total, posted_by = current_app_user(), posted_at = now() WHERE id = a.id;
  RETURN QUERY SELECT sl.line_no, sl.variant_id, sl.quantity, sl.value, (stock_item(sl.variant_id)).inventory_account, offs
    FROM stock_adjustment_lines sl WHERE sl.adjustment_id = a.id ORDER BY sl.line_no;
END$$;

/** draft -> pending_approval (maker-checker). */
CREATE FUNCTION stock_adjustment_submit(p_id uuid, p_approval uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
BEGIN
  UPDATE stock_adjustments SET state = 'pending_approval', approval_request_id = p_approval
   WHERE id = p_id AND company_id = current_company() AND state = 'draft';
  IF NOT FOUND THEN RAISE EXCEPTION 'STOCK_NOT_DRAFT' USING ERRCODE = '55000'; END IF;
END$$;

/** pending_approval -> draft after a rejection or a refused execution. */
CREATE FUNCTION stock_adjustment_recall(p_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
BEGIN
  UPDATE stock_adjustments SET state = 'draft', approval_request_id = NULL
   WHERE id = p_id AND company_id = current_company() AND state = 'pending_approval';
END$$;

/** Reverses a posted adjustment with mirror movements at the original values; the caller reverses its journal. */
CREATE FUNCTION stock_adjustment_reverse(p_id uuid, p_date date, p_reason text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE a stock_adjustments%ROWTYPE; l record; d date;
BEGIN
  SELECT * INTO a FROM stock_adjustments WHERE id = p_id AND company_id = current_company() FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'STOCK_DOCUMENT_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;
  IF a.state = 'reversed' THEN RAISE EXCEPTION 'STOCK_ALREADY_REVERSED' USING ERRCODE = '55000'; END IF;
  IF a.state <> 'posted' THEN RAISE EXCEPTION 'STOCK_NOT_POSTED' USING ERRCODE = '55000'; END IF;
  IF p_reason IS NULL OR length(trim(p_reason)) < 3 THEN RAISE EXCEPTION 'REASON_REQUIRED' USING ERRCODE = '23514'; END IF;
  d := coalesce(p_date, a.adjustment_date);
  IF d < a.adjustment_date THEN RAISE EXCEPTION 'REVERSAL_BEFORE_ORIGINAL' USING ERRCODE = '23514'; END IF;
  PERFORM stock_assert_period(d);
  PERFORM stock_lock(array_agg(a.warehouse_id), array_agg(sl.variant_id)) FROM stock_adjustment_lines sl WHERE sl.adjustment_id = a.id;
  -- undo stock out first (gives stock back), then take back what came in
  FOR l IN SELECT sl.* FROM stock_adjustment_lines sl WHERE sl.adjustment_id = a.id ORDER BY (sl.quantity > 0), sl.line_no LOOP
    IF l.quantity < 0 THEN
      PERFORM stock_in_mirror(l.movement_id, a.warehouse_id, d, 'reversal_in', 'adjustment', a.id, l.id, true);
    ELSE
      PERFORM stock_out_mirror(l.movement_id, d, 'adjustment', a.id, l.id);
    END IF;
  END LOOP;
  UPDATE stock_adjustments SET state = 'reversed', reversed_by = current_app_user(), reversed_at = now(), reversal_date = d,
         reversal_reason = trim(p_reason) WHERE id = a.id;
  RETURN a.journal_id;
END$$;

/** Links the journal the caller posted for a stock document (checked: posted, inventory source, same document). */
CREATE FUNCTION stock_link_journal(p_id uuid, p_journal uuid, p_reversal boolean) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE j journals%ROWTYPE;
BEGIN
  SELECT * INTO j FROM journals WHERE id = p_journal AND company_id = current_company();
  IF NOT FOUND OR j.state NOT IN ('posted', 'reversed') THEN RAISE EXCEPTION 'STOCK_JOURNAL_INVALID' USING ERRCODE = '23514'; END IF;
  IF p_reversal THEN
    UPDATE stock_adjustments SET reversal_journal_id = j.id
     WHERE id = p_id AND company_id = current_company() AND state = 'reversed' AND journal_id = j.reversal_of AND reversal_journal_id IS NULL;
  ELSE
    IF j.source_type <> 'inventory' OR j.source_id <> 'adjustment:' || p_id THEN RAISE EXCEPTION 'STOCK_JOURNAL_INVALID' USING ERRCODE = '23514'; END IF;
    UPDATE stock_adjustments SET journal_id = j.id WHERE id = p_id AND company_id = current_company() AND state = 'posted' AND journal_id IS NULL;
  END IF;
  IF NOT FOUND THEN RAISE EXCEPTION 'STOCK_JOURNAL_INVALID' USING ERRCODE = '23514'; END IF;
END$$;

/** draft -> in_transit: stock leaves the source warehouse at cost (reserved stock stays). No GL entry inside one company. */
CREATE FUNCTION stock_transfer_dispatch(p_id uuid) RETURNS numeric
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE t stock_transfers%ROWTYPE; l record; o record; total numeric := 0; n int;
BEGIN
  IF current_company() IS NULL OR current_app_user() IS NULL THEN RAISE EXCEPTION 'SCOPE' USING ERRCODE = '42501'; END IF;
  SELECT * INTO t FROM stock_transfers WHERE id = p_id AND company_id = current_company() FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'STOCK_DOCUMENT_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;
  IF t.state <> 'draft' THEN RAISE EXCEPTION 'STOCK_ALREADY_POSTED' USING ERRCODE = '55000'; END IF;
  IF EXISTS (SELECT 1 FROM warehouses WHERE id IN (t.from_warehouse_id, t.to_warehouse_id) AND state <> 'active') THEN
    RAISE EXCEPTION 'WAREHOUSE_ARCHIVED' USING ERRCODE = '23514';
  END IF;
  SELECT count(*) INTO n FROM stock_transfer_lines tl WHERE tl.transfer_id = t.id;
  IF n = 0 THEN RAISE EXCEPTION 'STOCK_DOCUMENT_EMPTY' USING ERRCODE = '23514'; END IF;
  PERFORM stock_assert_period(t.transfer_date);
  PERFORM stock_lock(array_agg(t.from_warehouse_id), array_agg(tl.variant_id)) FROM stock_transfer_lines tl WHERE tl.transfer_id = t.id;
  FOR l IN SELECT tl.* FROM stock_transfer_lines tl WHERE tl.transfer_id = t.id ORDER BY tl.line_no LOOP
    SELECT * INTO o FROM stock_out(t.from_warehouse_id, l.variant_id, t.transfer_date, l.quantity, 'transfer_out', 'transfer', t.id, l.id);
    UPDATE stock_transfer_lines SET value = o.out_value, out_movement_id = o.movement_id WHERE id = l.id;
    total := total + o.out_value;
  END LOOP;
  UPDATE stock_transfers SET state = 'in_transit', total_value = total, dispatched_by = current_app_user(), dispatched_at = now() WHERE id = t.id;
  RETURN total;
END$$;

/** in_transit -> received: the destination gets exactly the dispatched quantity and cost (FIFO ages kept). */
CREATE FUNCTION stock_transfer_receive(p_id uuid, p_date date) RETURNS numeric
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE t stock_transfers%ROWTYPE; l record; d date; mid uuid;
BEGIN
  SELECT * INTO t FROM stock_transfers WHERE id = p_id AND company_id = current_company() FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'STOCK_DOCUMENT_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;
  IF t.state = 'received' THEN RAISE EXCEPTION 'STOCK_ALREADY_RECEIVED' USING ERRCODE = '55000'; END IF;
  IF t.state <> 'in_transit' THEN RAISE EXCEPTION 'STOCK_NOT_DISPATCHED' USING ERRCODE = '55000'; END IF;
  IF (SELECT state FROM warehouses WHERE id = t.to_warehouse_id) <> 'active' THEN RAISE EXCEPTION 'WAREHOUSE_ARCHIVED' USING ERRCODE = '23514'; END IF;
  d := coalesce(p_date, t.transfer_date);
  IF d < t.transfer_date THEN RAISE EXCEPTION 'RECEIVE_BEFORE_DISPATCH' USING ERRCODE = '23514'; END IF;
  PERFORM stock_assert_period(d);
  PERFORM stock_lock(array_agg(t.to_warehouse_id), array_agg(tl.variant_id)) FROM stock_transfer_lines tl WHERE tl.transfer_id = t.id;
  FOR l IN SELECT tl.* FROM stock_transfer_lines tl WHERE tl.transfer_id = t.id ORDER BY tl.line_no LOOP
    mid := stock_in_mirror(l.out_movement_id, t.to_warehouse_id, d, 'transfer_in', 'transfer', t.id, l.id, false);
    UPDATE stock_transfer_lines SET in_movement_id = mid WHERE id = l.id;
  END LOOP;
  UPDATE stock_transfers SET state = 'received', receive_date = d, received_by = current_app_user(), received_at = now() WHERE id = t.id;
  RETURN t.total_value;
END$$;

/** Reserve available stock. Concurrent reservations serialize on the balance row; over-reservation is refused. */
CREATE FUNCTION stock_reserve(p_warehouse uuid, p_variant uuid, p_qty numeric, p_source_type text, p_source_ref text,
  p_expires timestamptz, p_note text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE it record; b stock_balances%ROWTYPE; avail numeric; rid uuid; wcode text;
BEGIN
  IF current_company() IS NULL OR current_app_user() IS NULL THEN RAISE EXCEPTION 'SCOPE' USING ERRCODE = '42501'; END IF;
  IF p_qty IS NULL OR p_qty <= 0 THEN RAISE EXCEPTION 'STOCK_QUANTITY_INVALID' USING ERRCODE = '23514'; END IF;
  IF p_expires IS NOT NULL AND p_expires <= now() THEN RAISE EXCEPTION 'RESERVATION_EXPIRY_PAST' USING ERRCODE = '23514'; END IF;
  it := stock_item(p_variant);
  SELECT code INTO wcode FROM warehouses WHERE id = p_warehouse AND company_id = current_company() AND state = 'active';
  IF wcode IS NULL THEN RAISE EXCEPTION 'WAREHOUSE_ARCHIVED' USING ERRCODE = '23514'; END IF;
  -- idempotent: the same source line keeps one active reservation
  SELECT id INTO rid FROM stock_reservations WHERE company_id = current_company() AND source_type = p_source_type AND source_ref = p_source_ref AND state = 'active';
  IF rid IS NOT NULL THEN RAISE EXCEPTION 'RESERVATION_EXISTS' USING ERRCODE = '23505'; END IF;
  PERFORM stock_lock(ARRAY[p_warehouse], ARRAY[p_variant]);
  SELECT * INTO b FROM stock_balances WHERE company_id = current_company() AND warehouse_id = p_warehouse AND variant_id = p_variant;
  avail := b.on_hand - stock_reserved(p_warehouse, p_variant);
  IF avail < p_qty THEN
    RAISE EXCEPTION 'STOCK_INSUFFICIENT % at %: available %, requested %', it.sku, wcode, trim_scale(greatest(avail, 0)), trim_scale(p_qty) USING ERRCODE = '23514';
  END IF;
  INSERT INTO stock_reservations (tenant_id, company_id, warehouse_id, variant_id, quantity, source_type, source_ref, note, expires_at, created_by)
  VALUES (current_tenant(), current_company(), p_warehouse, p_variant, p_qty, p_source_type, p_source_ref, p_note, p_expires, current_app_user())
  RETURNING id INTO rid;
  RETURN rid;
END$$;

CREATE FUNCTION stock_release(p_id uuid, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE r stock_reservations%ROWTYPE;
BEGIN
  SELECT * INTO r FROM stock_reservations WHERE id = p_id AND company_id = current_company() FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'RESERVATION_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;
  IF r.state <> 'active' THEN RAISE EXCEPTION 'RESERVATION_NOT_ACTIVE' USING ERRCODE = '55000'; END IF;
  UPDATE stock_reservations SET state = 'released', released_by = current_app_user(), released_at = now(), release_reason = p_reason WHERE id = r.id;
END$$;

/**
 * Inventory reconciliation for the current company; every row must report 0.
 *  balance_quantity_vs_movements, balance_value_vs_movements: the projection equals the movement history
 *  fifo_layers_vs_balance: open FIFO layers equal the balance (quantity and value)
 *  weighted_average_layers: weighted-average items carry no open layers
 *  reservations_over_on_hand: active reservations never exceed stock on hand
 *  stock_value_vs_gl: warehouse value + in-transit value = inventory control accounts in the GL (base)
 *  posted_documents_without_journal: every posted adjustment with value has its journal
 */
CREATE FUNCTION stock_reconcile() RETURNS TABLE (check_name text, problems numeric, detail text)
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
  UNION ALL SELECT 'posted_documents_without_journal', count(*)::numeric, NULL FROM stock_adjustments
     WHERE company_id = current_company() AND state IN ('posted', 'reversed') AND total_value <> 0 AND journal_id IS NULL
$$;

-- ---------------------------------------------------------------------------------------------
-- RLS, ownership, grants
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['warehouses','inventory_settings','stock_balances','stock_movements','stock_cost_layers','stock_cost_allocations',
                           'stock_reservations','stock_adjustments','stock_adjustment_lines','stock_transfers','stock_transfer_lines'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY; ALTER TABLE %I FORCE ROW LEVEL SECURITY', t, t);
    EXECUTE format('CREATE POLICY company_scope ON %I USING (tenant_id = current_tenant() AND in_company(company_id)) WITH CHECK (tenant_id = current_tenant() AND in_company(company_id))', t);
  END LOOP;
END$$;

GRANT USAGE ON SCHEMA app TO rar_stock;
GRANT EXECUTE ON FUNCTION current_tenant(), current_company(), current_app_user(), in_company(uuid), in_tenant_workspace(uuid) TO rar_stock;
GRANT SELECT ON companies, memberships, membership_scopes, currencies, accounts, fiscal_years, periods, journals, journal_lines,
  product_variants, products, product_companies, warehouses, inventory_settings TO rar_stock;
GRANT SELECT, INSERT ON stock_movements, stock_cost_layers, stock_cost_allocations, stock_reservations TO rar_stock;
-- SELECT ... FOR SHARE on the period row (the close/posting race guard) needs an UPDATE grant on some column;
-- no engine function ever updates periods.
GRANT UPDATE (reopen_count) ON periods TO rar_stock;
GRANT SELECT, INSERT, UPDATE ON stock_balances TO rar_stock;
GRANT UPDATE (qty_remaining, value_remaining) ON stock_cost_layers TO rar_stock;
GRANT UPDATE (state, released_by, released_at, release_reason) ON stock_reservations TO rar_stock;
GRANT SELECT ON stock_adjustments, stock_adjustment_lines, stock_transfers, stock_transfer_lines TO rar_stock;
GRANT UPDATE (state, total_value, journal_id, reversal_journal_id, approval_request_id, posted_by, posted_at, reversed_by, reversed_at,
  reversal_date, reversal_reason, version) ON stock_adjustments TO rar_stock;
GRANT UPDATE (value, movement_id) ON stock_adjustment_lines TO rar_stock;
GRANT UPDATE (state, total_value, dispatched_by, dispatched_at, received_by, received_at, receive_date, version) ON stock_transfers TO rar_stock;
GRANT UPDATE (value, out_movement_id, in_movement_id) ON stock_transfer_lines TO rar_stock;

GRANT CREATE ON SCHEMA app TO rar_stock;   -- needed only to transfer ownership; revoked below
ALTER FUNCTION stock_item(uuid) OWNER TO rar_stock;
ALTER FUNCTION stock_base_decimals() OWNER TO rar_stock;
ALTER FUNCTION stock_assert_period(date) OWNER TO rar_stock;
ALTER FUNCTION stock_reserved(uuid, uuid) OWNER TO rar_stock;
ALTER FUNCTION stock_lock(uuid[], uuid[]) OWNER TO rar_stock;
ALTER FUNCTION stock_in(uuid, uuid, date, numeric, numeric, text, text, uuid, uuid, uuid, date) OWNER TO rar_stock;
ALTER FUNCTION stock_out(uuid, uuid, date, numeric, text, text, uuid, uuid, boolean, uuid) OWNER TO rar_stock;
ALTER FUNCTION stock_in_mirror(uuid, uuid, date, text, text, uuid, uuid, boolean) OWNER TO rar_stock;
ALTER FUNCTION stock_out_mirror(uuid, date, text, uuid, uuid) OWNER TO rar_stock;
ALTER FUNCTION stock_adjustment_post(uuid) OWNER TO rar_stock;
ALTER FUNCTION stock_adjustment_submit(uuid, uuid) OWNER TO rar_stock;
ALTER FUNCTION stock_adjustment_recall(uuid) OWNER TO rar_stock;
ALTER FUNCTION stock_adjustment_reverse(uuid, date, text) OWNER TO rar_stock;
ALTER FUNCTION stock_link_journal(uuid, uuid, boolean) OWNER TO rar_stock;
ALTER FUNCTION stock_transfer_dispatch(uuid) OWNER TO rar_stock;
ALTER FUNCTION stock_transfer_receive(uuid, date) OWNER TO rar_stock;
ALTER FUNCTION stock_reserve(uuid, uuid, numeric, text, text, timestamptz, text) OWNER TO rar_stock;
ALTER FUNCTION stock_release(uuid, text) OWNER TO rar_stock;
ALTER FUNCTION stock_reconcile() OWNER TO rar_stock;
REVOKE CREATE ON SCHEMA app FROM rar_stock;

-- internals are callable only by the engine itself; rar_app gets the document-level API
REVOKE ALL ON FUNCTION stock_item(uuid), stock_base_decimals(), stock_assert_period(date), stock_reserved(uuid, uuid), stock_lock(uuid[], uuid[]),
  stock_in(uuid, uuid, date, numeric, numeric, text, text, uuid, uuid, uuid, date), stock_out(uuid, uuid, date, numeric, text, text, uuid, uuid, boolean, uuid),
  stock_in_mirror(uuid, uuid, date, text, text, uuid, uuid, boolean), stock_out_mirror(uuid, date, text, uuid, uuid),
  stock_adjustment_post(uuid), stock_adjustment_submit(uuid, uuid), stock_adjustment_recall(uuid), stock_adjustment_reverse(uuid, date, text),
  stock_link_journal(uuid, uuid, boolean), stock_transfer_dispatch(uuid), stock_transfer_receive(uuid, date),
  stock_reserve(uuid, uuid, numeric, text, text, timestamptz, text), stock_release(uuid, text), stock_reconcile() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION stock_adjustment_post(uuid), stock_adjustment_submit(uuid, uuid), stock_adjustment_recall(uuid),
  stock_adjustment_reverse(uuid, date, text), stock_link_journal(uuid, uuid, boolean), stock_transfer_dispatch(uuid), stock_transfer_receive(uuid, date),
  stock_reserve(uuid, uuid, numeric, text, text, timestamptz, text), stock_release(uuid, text), stock_reconcile(), stock_reserved(uuid, uuid) TO rar_app;

-- rar_app: reads everything in scope; writes warehouses, settings and document drafts only
GRANT SELECT, INSERT ON warehouses, inventory_settings TO rar_app;
GRANT UPDATE (name, branch_id, address, state) ON warehouses TO rar_app;
GRANT UPDATE (adjustment_account_id, adjustment_approval_threshold) ON inventory_settings TO rar_app;
GRANT SELECT ON stock_balances, stock_movements, stock_cost_layers, stock_cost_allocations, stock_reservations TO rar_app;
GRANT SELECT, INSERT, DELETE ON stock_adjustments, stock_adjustment_lines, stock_transfers, stock_transfer_lines TO rar_app;
GRANT UPDATE (warehouse_id, adjustment_date, reason, narration) ON stock_adjustments TO rar_app;
GRANT UPDATE (from_warehouse_id, to_warehouse_id, transfer_date, narration) ON stock_transfers TO rar_app;
