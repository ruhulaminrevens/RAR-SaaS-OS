-- S300 Purchase and S310 Sales documents on top of the S230 business posting engine.
--
-- Procure-to-pay: purchase order (draft -> approved by a different user) -> goods receipts (partial, never more
-- than ordered; stock in at the PO price against GRNI) -> supplier bills (3-way match: PO price, received and
-- not yet billed quantity; Dr GRNI + input VAT, Cr AP) -> purchase returns (stock out; billed part as a debit note).
-- Order-to-cash: sales order (draft -> approved by a different user after the credit check; stock reserved) ->
-- deliveries (partial, never more than ordered; reservation released, stock out at cost against COGS) ->
-- sales invoices (never more than delivered and not returned; Dr AR, Cr revenue + output VAT) -> sales returns
-- (stock back at the original issue cost; invoiced part as a credit note).
--
-- Safeguards enforced IN THE DATABASE (rar_app is the caller):
--   * maker-checker: approved_by <> created_by on purchase and sales orders
--   * orders are editable only as drafts; afterwards only the allowed state transitions happen
--   * receipts, bills, returns, deliveries and invoices are immutable once inserted; the only later write is
--     linking the business posting (NULL -> value, once)
--   * quantity limits with row locks on the parent line: no over-receipt, over-billing, over-shipment,
--     over-invoicing or over-return, counting only live documents (posting not reversed)
--   * 3-way match: a bill line has the PO price of its receipt line; an invoice line has the order price
--   * the credited part of a return is fixed by the database (invoiced/billed quantity first)
--   * numbers come from a gapless per-company series inside the transaction; a reversed document keeps its
--     number forever (S290 decision 6) and a correction gets a new number
SET search_path = app;

-- ---------------------------------------------------------------------------------------------
-- Settings and numbering
-- ---------------------------------------------------------------------------------------------
CREATE TABLE trade_settings (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  grni_account_id uuid,                -- goods received not invoiced (2150)
  input_tax_account_id uuid,           -- input VAT recoverable (1150)
  output_tax_account_id uuid,          -- output VAT payable (2120)
  purchase_variance_account_id uuid,   -- cost vs. price difference on purchase returns (5200 by default)
  version int NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, company_id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies(tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, grni_account_id) REFERENCES accounts(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, input_tax_account_id) REFERENCES accounts(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, output_tax_account_id) REFERENCES accounts(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, purchase_variance_account_id) REFERENCES accounts(tenant_id, company_id, id)
);

CREATE TABLE trade_doc_series (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  doc_type text NOT NULL CHECK (doc_type IN ('PO', 'GRN', 'BILL', 'PRT', 'SO', 'DLV', 'INV', 'SRT')),
  next_number bigint NOT NULL DEFAULT 1 CHECK (next_number > 0),
  PRIMARY KEY (tenant_id, company_id, doc_type),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies(tenant_id, id)
);

/** Next document number of the current company (row lock serializes; a rollback frees the number). */
CREATE FUNCTION trade_next_number(p_type text) RETURNS text LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
DECLARE n bigint;
BEGIN
  IF current_company() IS NULL THEN RAISE EXCEPTION 'SCOPE' USING ERRCODE = '42501'; END IF;
  INSERT INTO trade_doc_series (tenant_id, company_id, doc_type) VALUES (current_tenant(), current_company(), p_type) ON CONFLICT DO NOTHING;
  UPDATE trade_doc_series SET next_number = next_number + 1
   WHERE tenant_id = current_tenant() AND company_id = current_company() AND doc_type = p_type RETURNING next_number - 1 INTO n;
  RETURN p_type || '-' || lpad(n::text, 6, '0');
END$$;

-- ---------------------------------------------------------------------------------------------
-- Purchase
-- ---------------------------------------------------------------------------------------------
CREATE TABLE purchase_orders (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  number text NOT NULL CHECK (number ~ '^PO-[0-9]{6,}$'),
  supplier_id uuid NOT NULL,
  warehouse_id uuid NOT NULL,
  order_date date NOT NULL,
  expected_date date,
  narration text NOT NULL CHECK (length(narration) BETWEEN 1 AND 500),
  state text NOT NULL DEFAULT 'draft' CHECK (state IN ('draft', 'approved', 'closed', 'cancelled')),
  net_total numeric(20,4) NOT NULL DEFAULT 0,
  tax_total numeric(20,4) NOT NULL DEFAULT 0,
  gross_total numeric(20,4) NOT NULL DEFAULT 0,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  approved_by uuid REFERENCES users(id),
  approved_at timestamptz,
  closed_by uuid REFERENCES users(id),
  closed_at timestamptz,
  close_reason text CHECK (length(close_reason) <= 300),
  version int NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, company_id, number),
  FOREIGN KEY (tenant_id, supplier_id) REFERENCES parties(tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, warehouse_id) REFERENCES warehouses(tenant_id, company_id, id),
  CHECK (expected_date IS NULL OR expected_date >= order_date),
  CHECK (approved_by IS NULL OR approved_by <> created_by),                    -- maker-checker
  CHECK ((approved_at IS NULL) = (approved_by IS NULL)),
  CHECK (state IN ('draft', 'cancelled') OR approved_at IS NOT NULL),
  CHECK ((state IN ('closed', 'cancelled')) = (closed_at IS NOT NULL))
);

CREATE TABLE purchase_order_lines (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL,
  line_no int NOT NULL CHECK (line_no BETWEEN 1 AND 200),
  variant_id uuid NOT NULL,
  quantity numeric(20,6) NOT NULL CHECK (quantity > 0),       -- base unit
  unit_price numeric(20,4) NOT NULL CHECK (unit_price >= 0),  -- per base unit, base currency, tax excluded
  tax_code_id uuid,
  net numeric(20,4) NOT NULL CHECK (net >= 0),
  description text CHECK (length(description) <= 300),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, order_id, line_no),
  FOREIGN KEY (tenant_id, company_id, order_id) REFERENCES purchase_orders(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, variant_id) REFERENCES product_variants(tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, tax_code_id) REFERENCES tax_codes(tenant_id, company_id, id)
);

CREATE TABLE goods_receipts (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  number text NOT NULL CHECK (number ~ '^GRN-[0-9]{6,}$'),
  order_id uuid NOT NULL,
  supplier_id uuid NOT NULL,
  warehouse_id uuid NOT NULL,
  receipt_date date NOT NULL,
  narration text NOT NULL CHECK (length(narration) BETWEEN 1 AND 500),
  supplier_delivery_ref text CHECK (length(supplier_delivery_ref) <= 100),
  idempotency_key text CHECK (length(idempotency_key) BETWEEN 8 AND 100),
  posting_id uuid,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, company_id, number),
  FOREIGN KEY (tenant_id, company_id, order_id) REFERENCES purchase_orders(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, supplier_id) REFERENCES parties(tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, warehouse_id) REFERENCES warehouses(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, posting_id) REFERENCES business_postings(tenant_id, company_id, id)
);
CREATE UNIQUE INDEX goods_receipts_idempotency ON goods_receipts (tenant_id, company_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE TABLE goods_receipt_lines (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  receipt_id uuid NOT NULL,
  line_no int NOT NULL CHECK (line_no BETWEEN 1 AND 200),
  order_line_id uuid NOT NULL,
  variant_id uuid NOT NULL,
  quantity numeric(20,6) NOT NULL CHECK (quantity > 0),
  unit_cost numeric(20,4) NOT NULL CHECK (unit_cost >= 0),   -- the PO price
  posting_line_id uuid,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, receipt_id, line_no),
  FOREIGN KEY (tenant_id, company_id, receipt_id) REFERENCES goods_receipts(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, order_line_id) REFERENCES purchase_order_lines(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, variant_id) REFERENCES product_variants(tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, posting_line_id) REFERENCES business_posting_lines(tenant_id, company_id, id)
);
CREATE INDEX goods_receipt_lines_order_line ON goods_receipt_lines (tenant_id, order_line_id);

CREATE TABLE supplier_bills (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  number text NOT NULL CHECK (number ~ '^BILL-[0-9]{6,}$'),
  supplier_id uuid NOT NULL,
  supplier_ref text NOT NULL CHECK (length(supplier_ref) BETWEEN 1 AND 100),   -- the supplier's invoice number
  bill_date date NOT NULL,
  due_date date NOT NULL,
  narration text NOT NULL CHECK (length(narration) BETWEEN 1 AND 500),
  net_total numeric(20,4) NOT NULL,
  tax_total numeric(20,4) NOT NULL,
  gross_total numeric(20,4) NOT NULL,
  idempotency_key text CHECK (length(idempotency_key) BETWEEN 8 AND 100),
  posting_id uuid,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, company_id, number),
  FOREIGN KEY (tenant_id, supplier_id) REFERENCES parties(tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, posting_id) REFERENCES business_postings(tenant_id, company_id, id),
  CHECK (due_date >= bill_date),
  CHECK (gross_total = net_total + tax_total)
);
CREATE UNIQUE INDEX supplier_bills_idempotency ON supplier_bills (tenant_id, company_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX supplier_bills_ref ON supplier_bills (tenant_id, company_id, supplier_id, lower(supplier_ref));

CREATE TABLE supplier_bill_lines (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  bill_id uuid NOT NULL,
  line_no int NOT NULL CHECK (line_no BETWEEN 1 AND 200),
  receipt_line_id uuid NOT NULL,
  variant_id uuid NOT NULL,
  quantity numeric(20,6) NOT NULL CHECK (quantity > 0),
  unit_price numeric(20,4) NOT NULL CHECK (unit_price >= 0),
  tax_code_id uuid,
  tax_rate numeric(9,4) NOT NULL DEFAULT 0 CHECK (tax_rate >= 0 AND tax_rate <= 100),
  net numeric(20,4) NOT NULL,
  tax numeric(20,4) NOT NULL,
  gross numeric(20,4) NOT NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, bill_id, line_no),
  FOREIGN KEY (tenant_id, company_id, bill_id) REFERENCES supplier_bills(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, receipt_line_id) REFERENCES goods_receipt_lines(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, variant_id) REFERENCES product_variants(tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, tax_code_id) REFERENCES tax_codes(tenant_id, company_id, id),
  CHECK (gross = net + tax)
);
CREATE INDEX supplier_bill_lines_receipt_line ON supplier_bill_lines (tenant_id, receipt_line_id);

CREATE TABLE purchase_returns (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  number text NOT NULL CHECK (number ~ '^PRT-[0-9]{6,}$'),
  supplier_id uuid NOT NULL,
  return_date date NOT NULL,
  reason text NOT NULL CHECK (length(reason) BETWEEN 3 AND 300),
  net_total numeric(20,4) NOT NULL,      -- debit note (billed part only)
  tax_total numeric(20,4) NOT NULL,
  gross_total numeric(20,4) NOT NULL,
  idempotency_key text CHECK (length(idempotency_key) BETWEEN 8 AND 100),
  posting_id uuid,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, company_id, number),
  FOREIGN KEY (tenant_id, supplier_id) REFERENCES parties(tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, posting_id) REFERENCES business_postings(tenant_id, company_id, id),
  CHECK (gross_total = net_total + tax_total)
);
CREATE UNIQUE INDEX purchase_returns_idempotency ON purchase_returns (tenant_id, company_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE TABLE purchase_return_lines (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  return_id uuid NOT NULL,
  line_no int NOT NULL CHECK (line_no BETWEEN 1 AND 200),
  receipt_line_id uuid NOT NULL,
  variant_id uuid NOT NULL,
  quantity numeric(20,6) NOT NULL CHECK (quantity > 0),
  credited_quantity numeric(20,6) NOT NULL CHECK (credited_quantity >= 0 AND credited_quantity <= quantity),  -- billed part
  unit_price numeric(20,4) NOT NULL CHECK (unit_price >= 0),
  tax_rate numeric(9,4) NOT NULL DEFAULT 0 CHECK (tax_rate >= 0 AND tax_rate <= 100),
  net numeric(20,4) NOT NULL,
  tax numeric(20,4) NOT NULL,
  gross numeric(20,4) NOT NULL,
  posting_line_id uuid,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, return_id, line_no),
  FOREIGN KEY (tenant_id, company_id, return_id) REFERENCES purchase_returns(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, receipt_line_id) REFERENCES goods_receipt_lines(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, variant_id) REFERENCES product_variants(tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, posting_line_id) REFERENCES business_posting_lines(tenant_id, company_id, id),
  CHECK (gross = net + tax)
);
CREATE INDEX purchase_return_lines_receipt_line ON purchase_return_lines (tenant_id, receipt_line_id);

-- ---------------------------------------------------------------------------------------------
-- Sales
-- ---------------------------------------------------------------------------------------------
CREATE TABLE sales_orders (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  number text NOT NULL CHECK (number ~ '^SO-[0-9]{6,}$'),
  customer_id uuid NOT NULL,
  warehouse_id uuid NOT NULL,
  order_date date NOT NULL,
  narration text NOT NULL CHECK (length(narration) BETWEEN 1 AND 500),
  price_list_id uuid,
  state text NOT NULL DEFAULT 'draft' CHECK (state IN ('draft', 'approved', 'closed', 'cancelled')),
  net_total numeric(20,4) NOT NULL DEFAULT 0,
  tax_total numeric(20,4) NOT NULL DEFAULT 0,
  gross_total numeric(20,4) NOT NULL DEFAULT 0,
  credit_limit numeric(20,4),               -- snapshot at approval
  credit_exposure numeric(20,4),            -- AR + open orders + this order at approval
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  approved_by uuid REFERENCES users(id),
  approved_at timestamptz,
  closed_by uuid REFERENCES users(id),
  closed_at timestamptz,
  close_reason text CHECK (length(close_reason) <= 300),
  version int NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, company_id, number),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES parties(tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, warehouse_id) REFERENCES warehouses(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, price_list_id) REFERENCES price_lists(tenant_id, company_id, id),
  CHECK (approved_by IS NULL OR approved_by <> created_by),                    -- maker-checker
  CHECK ((approved_at IS NULL) = (approved_by IS NULL)),
  CHECK (state IN ('draft', 'cancelled') OR approved_at IS NOT NULL),
  CHECK ((state IN ('closed', 'cancelled')) = (closed_at IS NOT NULL)),
  CHECK (credit_limit IS NULL OR credit_exposure <= credit_limit)
);

CREATE TABLE sales_order_lines (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL,
  line_no int NOT NULL CHECK (line_no BETWEEN 1 AND 200),
  variant_id uuid NOT NULL,
  quantity numeric(20,6) NOT NULL CHECK (quantity > 0),
  unit_price numeric(20,4) NOT NULL CHECK (unit_price >= 0),
  list_price numeric(20,4) CHECK (list_price >= 0),
  price_override_reason text CHECK (length(price_override_reason) BETWEEN 3 AND 300),
  tax_code_id uuid,
  net numeric(20,4) NOT NULL CHECK (net >= 0),
  description text CHECK (length(description) <= 300),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, order_id, line_no),
  FOREIGN KEY (tenant_id, company_id, order_id) REFERENCES sales_orders(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, variant_id) REFERENCES product_variants(tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, tax_code_id) REFERENCES tax_codes(tenant_id, company_id, id),
  CHECK (list_price IS NULL OR unit_price = list_price OR price_override_reason IS NOT NULL)
);

CREATE TABLE deliveries (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  number text NOT NULL CHECK (number ~ '^DLV-[0-9]{6,}$'),
  order_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  warehouse_id uuid NOT NULL,
  delivery_date date NOT NULL,
  narration text NOT NULL CHECK (length(narration) BETWEEN 1 AND 500),
  idempotency_key text CHECK (length(idempotency_key) BETWEEN 8 AND 100),
  posting_id uuid,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, company_id, number),
  FOREIGN KEY (tenant_id, company_id, order_id) REFERENCES sales_orders(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES parties(tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, warehouse_id) REFERENCES warehouses(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, posting_id) REFERENCES business_postings(tenant_id, company_id, id)
);
CREATE UNIQUE INDEX deliveries_idempotency ON deliveries (tenant_id, company_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE TABLE delivery_lines (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  delivery_id uuid NOT NULL,
  line_no int NOT NULL CHECK (line_no BETWEEN 1 AND 200),
  order_line_id uuid NOT NULL,
  variant_id uuid NOT NULL,
  quantity numeric(20,6) NOT NULL CHECK (quantity > 0),
  posting_line_id uuid,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, delivery_id, line_no),
  FOREIGN KEY (tenant_id, company_id, delivery_id) REFERENCES deliveries(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, order_line_id) REFERENCES sales_order_lines(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, variant_id) REFERENCES product_variants(tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, posting_line_id) REFERENCES business_posting_lines(tenant_id, company_id, id)
);
CREATE INDEX delivery_lines_order_line ON delivery_lines (tenant_id, order_line_id);

CREATE TABLE sales_invoices (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  number text NOT NULL CHECK (number ~ '^INV-[0-9]{6,}$'),
  customer_id uuid NOT NULL,
  invoice_date date NOT NULL,
  due_date date NOT NULL,
  narration text NOT NULL CHECK (length(narration) BETWEEN 1 AND 500),
  net_total numeric(20,4) NOT NULL,
  tax_total numeric(20,4) NOT NULL,
  gross_total numeric(20,4) NOT NULL,
  idempotency_key text CHECK (length(idempotency_key) BETWEEN 8 AND 100),
  posting_id uuid,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, company_id, number),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES parties(tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, posting_id) REFERENCES business_postings(tenant_id, company_id, id),
  CHECK (due_date >= invoice_date),
  CHECK (gross_total = net_total + tax_total)
);
CREATE UNIQUE INDEX sales_invoices_idempotency ON sales_invoices (tenant_id, company_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE TABLE sales_invoice_lines (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  invoice_id uuid NOT NULL,
  line_no int NOT NULL CHECK (line_no BETWEEN 1 AND 200),
  delivery_line_id uuid NOT NULL,
  variant_id uuid NOT NULL,
  quantity numeric(20,6) NOT NULL CHECK (quantity > 0),
  unit_price numeric(20,4) NOT NULL CHECK (unit_price >= 0),
  tax_code_id uuid,
  tax_rate numeric(9,4) NOT NULL DEFAULT 0 CHECK (tax_rate >= 0 AND tax_rate <= 100),
  net numeric(20,4) NOT NULL,
  tax numeric(20,4) NOT NULL,
  gross numeric(20,4) NOT NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, invoice_id, line_no),
  FOREIGN KEY (tenant_id, company_id, invoice_id) REFERENCES sales_invoices(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, delivery_line_id) REFERENCES delivery_lines(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, variant_id) REFERENCES product_variants(tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, tax_code_id) REFERENCES tax_codes(tenant_id, company_id, id),
  CHECK (gross = net + tax)
);
CREATE INDEX sales_invoice_lines_delivery_line ON sales_invoice_lines (tenant_id, delivery_line_id);

CREATE TABLE sales_returns (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  number text NOT NULL CHECK (number ~ '^SRT-[0-9]{6,}$'),
  customer_id uuid NOT NULL,
  return_date date NOT NULL,
  reason text NOT NULL CHECK (length(reason) BETWEEN 3 AND 300),
  net_total numeric(20,4) NOT NULL,      -- credit note (invoiced part only)
  tax_total numeric(20,4) NOT NULL,
  gross_total numeric(20,4) NOT NULL,
  idempotency_key text CHECK (length(idempotency_key) BETWEEN 8 AND 100),
  posting_id uuid,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, company_id, number),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES parties(tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, posting_id) REFERENCES business_postings(tenant_id, company_id, id),
  CHECK (gross_total = net_total + tax_total)
);
CREATE UNIQUE INDEX sales_returns_idempotency ON sales_returns (tenant_id, company_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE TABLE sales_return_lines (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  return_id uuid NOT NULL,
  line_no int NOT NULL CHECK (line_no BETWEEN 1 AND 200),
  delivery_line_id uuid NOT NULL,
  variant_id uuid NOT NULL,
  quantity numeric(20,6) NOT NULL CHECK (quantity > 0),
  credited_quantity numeric(20,6) NOT NULL CHECK (credited_quantity >= 0 AND credited_quantity <= quantity),  -- invoiced part
  unit_price numeric(20,4) NOT NULL CHECK (unit_price >= 0),
  tax_rate numeric(9,4) NOT NULL DEFAULT 0 CHECK (tax_rate >= 0 AND tax_rate <= 100),
  net numeric(20,4) NOT NULL,
  tax numeric(20,4) NOT NULL,
  gross numeric(20,4) NOT NULL,
  posting_line_id uuid,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, return_id, line_no),
  FOREIGN KEY (tenant_id, company_id, return_id) REFERENCES sales_returns(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, delivery_line_id) REFERENCES delivery_lines(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, variant_id) REFERENCES product_variants(tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, posting_line_id) REFERENCES business_posting_lines(tenant_id, company_id, id),
  CHECK (gross = net + tax)
);
CREATE INDEX sales_return_lines_delivery_line ON sales_return_lines (tenant_id, delivery_line_id);

-- ---------------------------------------------------------------------------------------------
-- Live quantities: a document counts unless its business posting was reversed. A document without a
-- posting exists only inside the transaction that creates and posts it, so it counts too.
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION trade_live(p_posting uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path = app, pg_temp AS $$
  SELECT p_posting IS NULL OR EXISTS (SELECT 1 FROM business_postings WHERE id = p_posting AND state = 'posted')
$$;

CREATE FUNCTION po_line_received(p_line uuid) RETURNS numeric LANGUAGE sql STABLE SET search_path = app, pg_temp AS $$
  SELECT coalesce(sum(l.quantity), 0) FROM goods_receipt_lines l JOIN goods_receipts r ON r.tenant_id = l.tenant_id AND r.id = l.receipt_id
   WHERE l.order_line_id = p_line AND trade_live(r.posting_id)
$$;
CREATE FUNCTION grn_line_billed(p_line uuid) RETURNS numeric LANGUAGE sql STABLE SET search_path = app, pg_temp AS $$
  SELECT coalesce(sum(l.quantity), 0) FROM supplier_bill_lines l JOIN supplier_bills b ON b.tenant_id = l.tenant_id AND b.id = l.bill_id
   WHERE l.receipt_line_id = p_line AND trade_live(b.posting_id)
$$;
CREATE FUNCTION grn_line_returned(p_line uuid, OUT returned numeric, OUT credited numeric) LANGUAGE sql STABLE SET search_path = app, pg_temp AS $$
  SELECT coalesce(sum(l.quantity), 0), coalesce(sum(l.credited_quantity), 0)
    FROM purchase_return_lines l JOIN purchase_returns r ON r.tenant_id = l.tenant_id AND r.id = l.return_id
   WHERE l.receipt_line_id = p_line AND trade_live(r.posting_id)
$$;
CREATE FUNCTION so_line_shipped(p_line uuid) RETURNS numeric LANGUAGE sql STABLE SET search_path = app, pg_temp AS $$
  SELECT coalesce(sum(l.quantity), 0) FROM delivery_lines l JOIN deliveries d ON d.tenant_id = l.tenant_id AND d.id = l.delivery_id
   WHERE l.order_line_id = p_line AND trade_live(d.posting_id)
$$;
CREATE FUNCTION dlv_line_invoiced(p_line uuid) RETURNS numeric LANGUAGE sql STABLE SET search_path = app, pg_temp AS $$
  SELECT coalesce(sum(l.quantity), 0) FROM sales_invoice_lines l JOIN sales_invoices i ON i.tenant_id = l.tenant_id AND i.id = l.invoice_id
   WHERE l.delivery_line_id = p_line AND trade_live(i.posting_id)
$$;
CREATE FUNCTION dlv_line_returned(p_line uuid, OUT returned numeric, OUT credited numeric) LANGUAGE sql STABLE SET search_path = app, pg_temp AS $$
  SELECT coalesce(sum(l.quantity), 0), coalesce(sum(l.credited_quantity), 0)
    FROM sales_return_lines l JOIN sales_returns r ON r.tenant_id = l.tenant_id AND r.id = l.return_id
   WHERE l.delivery_line_id = p_line AND trade_live(r.posting_id)
$$;

-- ---------------------------------------------------------------------------------------------
-- Order guards: drafts only are editable; afterwards only the allowed transitions
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION trade_order_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
DECLARE fixed text[] := ARRAY['tenant_id', 'company_id', 'id', 'number', 'created_by', 'created_at'];
  frozen text[] := ARRAY['state', 'approved_by', 'approved_at', 'closed_by', 'closed_at', 'close_reason', 'version', 'credit_limit', 'credit_exposure'];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'draft' OR NEW.approved_by IS NOT NULL OR NEW.closed_at IS NOT NULL THEN RAISE EXCEPTION 'TRADE_ORDER_NOT_DRAFT' USING ERRCODE = '42501'; END IF;
    IF NEW.created_by IS DISTINCT FROM current_app_user() THEN RAISE EXCEPTION 'TRADE_ORDER_MAKER' USING ERRCODE = '42501'; END IF;
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    IF OLD.state <> 'draft' THEN RAISE EXCEPTION 'TRADE_ORDER_LOCKED' USING ERRCODE = '42501'; END IF;
    RETURN OLD;
  END IF;
  IF (to_jsonb(NEW) - 'version') - frozen - fixed <> (to_jsonb(OLD) - 'version') - frozen - fixed AND OLD.state <> 'draft' THEN
    RAISE EXCEPTION 'TRADE_ORDER_LOCKED' USING ERRCODE = '42501';
  END IF;
  IF jsonb_build_array(NEW.tenant_id, NEW.company_id, NEW.id, NEW.number, NEW.created_by, NEW.created_at)
     <> jsonb_build_array(OLD.tenant_id, OLD.company_id, OLD.id, OLD.number, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'TRADE_ORDER_LOCKED' USING ERRCODE = '42501';
  END IF;
  IF NEW.state <> OLD.state THEN
    IF NOT ((OLD.state = 'draft' AND NEW.state IN ('approved', 'cancelled')) OR (OLD.state = 'approved' AND NEW.state IN ('closed', 'cancelled'))) THEN
      RAISE EXCEPTION 'TRADE_ORDER_TRANSITION % -> %', OLD.state, NEW.state USING ERRCODE = '55000';
    END IF;
    IF NEW.state = 'approved' AND (NEW.approved_by IS DISTINCT FROM current_app_user() OR NEW.approved_by = NEW.created_by) THEN
      RAISE EXCEPTION 'SELF_APPROVAL' USING ERRCODE = '42501';
    END IF;
    IF NEW.state IN ('closed', 'cancelled') AND NEW.closed_by IS DISTINCT FROM current_app_user() THEN RAISE EXCEPTION 'TRADE_ORDER_LOCKED' USING ERRCODE = '42501'; END IF;
  ELSIF (NEW.approved_by, NEW.approved_at, NEW.closed_by, NEW.closed_at, NEW.close_reason) IS DISTINCT FROM (OLD.approved_by, OLD.approved_at, OLD.closed_by, OLD.closed_at, OLD.close_reason) THEN
    RAISE EXCEPTION 'TRADE_ORDER_LOCKED' USING ERRCODE = '42501';
  END IF;
  NEW.version := OLD.version + 1;
  RETURN NEW;
END$$;
CREATE TRIGGER trade_order_guard BEFORE INSERT OR UPDATE OR DELETE ON purchase_orders FOR EACH ROW EXECUTE FUNCTION trade_order_guard();
CREATE TRIGGER trade_order_guard BEFORE INSERT OR UPDATE OR DELETE ON sales_orders FOR EACH ROW EXECUTE FUNCTION trade_order_guard();

CREATE FUNCTION trade_order_line_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
DECLARE st text; oid uuid := coalesce(NEW.order_id, OLD.order_id); tid uuid := coalesce(NEW.tenant_id, OLD.tenant_id);
BEGIN
  IF TG_TABLE_NAME = 'purchase_order_lines' THEN
    SELECT state INTO st FROM purchase_orders WHERE tenant_id = tid AND id = oid;
  ELSE
    SELECT state INTO st FROM sales_orders WHERE tenant_id = tid AND id = oid;
  END IF;
  IF st IS DISTINCT FROM 'draft' THEN RAISE EXCEPTION 'TRADE_ORDER_LOCKED' USING ERRCODE = '42501'; END IF;
  IF TG_OP = 'UPDATE' AND NEW.order_id <> OLD.order_id THEN RAISE EXCEPTION 'TRADE_ORDER_LOCKED' USING ERRCODE = '42501'; END IF;
  RETURN coalesce(NEW, OLD);
END$$;
CREATE TRIGGER trade_order_line_guard BEFORE INSERT OR UPDATE OR DELETE ON purchase_order_lines FOR EACH ROW EXECUTE FUNCTION trade_order_line_guard();
CREATE TRIGGER trade_order_line_guard BEFORE INSERT OR UPDATE OR DELETE ON sales_order_lines FOR EACH ROW EXECUTE FUNCTION trade_order_line_guard();

-- ---------------------------------------------------------------------------------------------
-- Posted document guards: immutable; the posting is linked once
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION trade_doc_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'TRADE_DOCUMENT_LOCKED' USING ERRCODE = '42501'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.posting_id IS NOT NULL THEN RAISE EXCEPTION 'TRADE_DOCUMENT_LOCKED' USING ERRCODE = '42501'; END IF;
    IF NEW.created_by IS DISTINCT FROM current_app_user() THEN RAISE EXCEPTION 'TRADE_ORDER_MAKER' USING ERRCODE = '42501'; END IF;
    RETURN NEW;
  END IF;
  IF OLD.posting_id IS NOT NULL OR NEW.posting_id IS NULL OR (to_jsonb(NEW) - 'posting_id') <> (to_jsonb(OLD) - 'posting_id') THEN
    RAISE EXCEPTION 'TRADE_DOCUMENT_LOCKED' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM business_postings p WHERE p.id = NEW.posting_id AND p.company_id = NEW.company_id
                   AND p.source_type = TG_ARGV[0] AND p.source_ref = NEW.number) THEN
    RAISE EXCEPTION 'TRADE_POSTING_MISMATCH' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END$$;
CREATE TRIGGER trade_doc_guard BEFORE INSERT OR UPDATE OR DELETE ON goods_receipts FOR EACH ROW EXECUTE FUNCTION trade_doc_guard('purchase_grn');
CREATE TRIGGER trade_doc_guard BEFORE INSERT OR UPDATE OR DELETE ON supplier_bills FOR EACH ROW EXECUTE FUNCTION trade_doc_guard('purchase_bill');
CREATE TRIGGER trade_doc_guard BEFORE INSERT OR UPDATE OR DELETE ON purchase_returns FOR EACH ROW EXECUTE FUNCTION trade_doc_guard('purchase_return');
CREATE TRIGGER trade_doc_guard BEFORE INSERT OR UPDATE OR DELETE ON deliveries FOR EACH ROW EXECUTE FUNCTION trade_doc_guard('sales_shipment');
CREATE TRIGGER trade_doc_guard BEFORE INSERT OR UPDATE OR DELETE ON sales_invoices FOR EACH ROW EXECUTE FUNCTION trade_doc_guard('sales_invoice');
CREATE TRIGGER trade_doc_guard BEFORE INSERT OR UPDATE OR DELETE ON sales_returns FOR EACH ROW EXECUTE FUNCTION trade_doc_guard('sales_return');

/**
 * Lines of posted documents: inserted only while the header is not yet posted, then immutable except the link
 * to the posting line; and the quantity rules of procure-to-pay and order-to-cash, with the parent line locked.
 */
CREATE FUNCTION trade_line_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
DECLARE hdr record; parent record; done numeric; ret record; billed numeric; inv numeric; credit numeric;
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'TRADE_DOCUMENT_LOCKED' USING ERRCODE = '42501'; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF TG_TABLE_NAME IN ('supplier_bill_lines', 'sales_invoice_lines') OR to_jsonb(OLD) ->> 'posting_line_id' IS NOT NULL OR to_jsonb(NEW) ->> 'posting_line_id' IS NULL
       OR (to_jsonb(NEW) - 'posting_line_id') <> (to_jsonb(OLD) - 'posting_line_id') THEN
      RAISE EXCEPTION 'TRADE_DOCUMENT_LOCKED' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF to_jsonb(NEW) ->> 'posting_line_id' IS NOT NULL THEN
    RAISE EXCEPTION 'TRADE_DOCUMENT_LOCKED' USING ERRCODE = '42501';
  END IF;

  IF TG_TABLE_NAME = 'goods_receipt_lines' THEN
    SELECT * INTO hdr FROM goods_receipts WHERE tenant_id = NEW.tenant_id AND id = NEW.receipt_id;
    IF hdr.posting_id IS NOT NULL THEN RAISE EXCEPTION 'TRADE_DOCUMENT_LOCKED' USING ERRCODE = '42501'; END IF;
    SELECT l.*, o.state AS order_state, o.id AS oid FROM purchase_order_lines l JOIN purchase_orders o ON o.tenant_id = l.tenant_id AND o.id = l.order_id
      INTO parent WHERE l.tenant_id = NEW.tenant_id AND l.id = NEW.order_line_id FOR UPDATE OF l;
    IF parent.oid IS DISTINCT FROM hdr.order_id OR parent.variant_id <> NEW.variant_id THEN RAISE EXCEPTION 'TRADE_LINE_MISMATCH' USING ERRCODE = '23514'; END IF;
    IF parent.order_state <> 'approved' THEN RAISE EXCEPTION 'PURCHASE_ORDER_NOT_OPEN' USING ERRCODE = '55000'; END IF;
    IF NEW.unit_cost <> parent.unit_price THEN RAISE EXCEPTION 'TRADE_LINE_MISMATCH' USING ERRCODE = '23514'; END IF;
    done := po_line_received(parent.id);
    IF done + NEW.quantity > parent.quantity THEN
      RAISE EXCEPTION 'PURCHASE_OVER_RECEIPT line % ordered %, received %, now %', parent.line_no, trim_scale(parent.quantity), trim_scale(done), trim_scale(NEW.quantity) USING ERRCODE = '23514';
    END IF;

  ELSIF TG_TABLE_NAME = 'supplier_bill_lines' THEN
    SELECT * INTO hdr FROM supplier_bills WHERE tenant_id = NEW.tenant_id AND id = NEW.bill_id;
    IF hdr.posting_id IS NOT NULL THEN RAISE EXCEPTION 'TRADE_DOCUMENT_LOCKED' USING ERRCODE = '42501'; END IF;
    SELECT l.*, r.supplier_id, r.posting_id AS rposting INTO parent FROM goods_receipt_lines l JOIN goods_receipts r ON r.tenant_id = l.tenant_id AND r.id = l.receipt_id
     WHERE l.tenant_id = NEW.tenant_id AND l.id = NEW.receipt_line_id FOR UPDATE OF l;
    IF parent.supplier_id <> hdr.supplier_id OR parent.variant_id <> NEW.variant_id OR NOT trade_live(parent.rposting) THEN
      RAISE EXCEPTION 'TRADE_LINE_MISMATCH' USING ERRCODE = '23514';
    END IF;
    -- 3-way match: PO price (= receipt cost) and received, not yet billed, not returned unbilled quantity
    IF NEW.unit_price <> parent.unit_cost THEN
      RAISE EXCEPTION 'THREE_WAY_MATCH_PRICE line % PO price %, billed %', NEW.line_no, trim_scale(parent.unit_cost), trim_scale(NEW.unit_price) USING ERRCODE = '23514';
    END IF;
    billed := grn_line_billed(parent.id);
    ret := grn_line_returned(parent.id);
    IF billed + NEW.quantity > parent.quantity - (ret.returned - ret.credited) THEN
      RAISE EXCEPTION 'THREE_WAY_MATCH_QUANTITY line % received %, billed %, returned unbilled %, now %', NEW.line_no, trim_scale(parent.quantity), trim_scale(billed),
        trim_scale(ret.returned - ret.credited), trim_scale(NEW.quantity) USING ERRCODE = '23514';
    END IF;

  ELSIF TG_TABLE_NAME = 'purchase_return_lines' THEN
    SELECT * INTO hdr FROM purchase_returns WHERE tenant_id = NEW.tenant_id AND id = NEW.return_id;
    IF hdr.posting_id IS NOT NULL THEN RAISE EXCEPTION 'TRADE_DOCUMENT_LOCKED' USING ERRCODE = '42501'; END IF;
    SELECT l.*, r.supplier_id, r.posting_id AS rposting INTO parent FROM goods_receipt_lines l JOIN goods_receipts r ON r.tenant_id = l.tenant_id AND r.id = l.receipt_id
     WHERE l.tenant_id = NEW.tenant_id AND l.id = NEW.receipt_line_id FOR UPDATE OF l;
    IF parent.supplier_id <> hdr.supplier_id OR parent.variant_id <> NEW.variant_id OR NOT trade_live(parent.rposting) OR NEW.unit_price <> parent.unit_cost THEN
      RAISE EXCEPTION 'TRADE_LINE_MISMATCH' USING ERRCODE = '23514';
    END IF;
    ret := grn_line_returned(parent.id);
    IF ret.returned + NEW.quantity > parent.quantity THEN
      RAISE EXCEPTION 'PURCHASE_RETURN_EXCEEDS_RECEIPT line % received %, returned %, now %', NEW.line_no, trim_scale(parent.quantity), trim_scale(ret.returned), trim_scale(NEW.quantity) USING ERRCODE = '23514';
    END IF;
    billed := grn_line_billed(parent.id);
    credit := least(NEW.quantity, greatest(billed - ret.credited, 0));
    IF NEW.credited_quantity <> credit THEN RAISE EXCEPTION 'TRADE_CREDIT_SPLIT expected %', trim_scale(credit) USING ERRCODE = '23514'; END IF;

  ELSIF TG_TABLE_NAME = 'delivery_lines' THEN
    SELECT * INTO hdr FROM deliveries WHERE tenant_id = NEW.tenant_id AND id = NEW.delivery_id;
    IF hdr.posting_id IS NOT NULL THEN RAISE EXCEPTION 'TRADE_DOCUMENT_LOCKED' USING ERRCODE = '42501'; END IF;
    SELECT l.*, o.state AS order_state, o.id AS oid FROM sales_order_lines l JOIN sales_orders o ON o.tenant_id = l.tenant_id AND o.id = l.order_id
      INTO parent WHERE l.tenant_id = NEW.tenant_id AND l.id = NEW.order_line_id FOR UPDATE OF l;
    IF parent.oid IS DISTINCT FROM hdr.order_id OR parent.variant_id <> NEW.variant_id THEN RAISE EXCEPTION 'TRADE_LINE_MISMATCH' USING ERRCODE = '23514'; END IF;
    IF parent.order_state <> 'approved' THEN RAISE EXCEPTION 'SALES_ORDER_NOT_OPEN' USING ERRCODE = '55000'; END IF;
    done := so_line_shipped(parent.id);
    IF done + NEW.quantity > parent.quantity THEN
      RAISE EXCEPTION 'SALES_OVER_SHIPMENT line % ordered %, delivered %, now %', parent.line_no, trim_scale(parent.quantity), trim_scale(done), trim_scale(NEW.quantity) USING ERRCODE = '23514';
    END IF;

  ELSIF TG_TABLE_NAME = 'sales_invoice_lines' THEN
    SELECT * INTO hdr FROM sales_invoices WHERE tenant_id = NEW.tenant_id AND id = NEW.invoice_id;
    IF hdr.posting_id IS NOT NULL THEN RAISE EXCEPTION 'TRADE_DOCUMENT_LOCKED' USING ERRCODE = '42501'; END IF;
    SELECT l.*, d.customer_id, d.posting_id AS dposting, ol.unit_price AS order_price INTO parent
      FROM delivery_lines l JOIN deliveries d ON d.tenant_id = l.tenant_id AND d.id = l.delivery_id
      JOIN sales_order_lines ol ON ol.tenant_id = l.tenant_id AND ol.id = l.order_line_id
     WHERE l.tenant_id = NEW.tenant_id AND l.id = NEW.delivery_line_id FOR UPDATE OF l;
    IF parent.customer_id <> hdr.customer_id OR parent.variant_id <> NEW.variant_id OR NOT trade_live(parent.dposting) OR NEW.unit_price <> parent.order_price THEN
      RAISE EXCEPTION 'TRADE_LINE_MISMATCH' USING ERRCODE = '23514';
    END IF;
    inv := dlv_line_invoiced(parent.id);
    ret := dlv_line_returned(parent.id);
    IF inv + NEW.quantity > parent.quantity - (ret.returned - ret.credited) THEN
      RAISE EXCEPTION 'SALES_OVER_INVOICE line % delivered %, invoiced %, returned uninvoiced %, now %', NEW.line_no, trim_scale(parent.quantity), trim_scale(inv),
        trim_scale(ret.returned - ret.credited), trim_scale(NEW.quantity) USING ERRCODE = '23514';
    END IF;

  ELSIF TG_TABLE_NAME = 'sales_return_lines' THEN
    SELECT * INTO hdr FROM sales_returns WHERE tenant_id = NEW.tenant_id AND id = NEW.return_id;
    IF hdr.posting_id IS NOT NULL THEN RAISE EXCEPTION 'TRADE_DOCUMENT_LOCKED' USING ERRCODE = '42501'; END IF;
    SELECT l.*, d.customer_id, d.posting_id AS dposting, ol.unit_price AS order_price INTO parent
      FROM delivery_lines l JOIN deliveries d ON d.tenant_id = l.tenant_id AND d.id = l.delivery_id
      JOIN sales_order_lines ol ON ol.tenant_id = l.tenant_id AND ol.id = l.order_line_id
     WHERE l.tenant_id = NEW.tenant_id AND l.id = NEW.delivery_line_id FOR UPDATE OF l;
    IF parent.customer_id <> hdr.customer_id OR parent.variant_id <> NEW.variant_id OR NOT trade_live(parent.dposting) OR NEW.unit_price <> parent.order_price THEN
      RAISE EXCEPTION 'TRADE_LINE_MISMATCH' USING ERRCODE = '23514';
    END IF;
    ret := dlv_line_returned(parent.id);
    IF ret.returned + NEW.quantity > parent.quantity THEN
      RAISE EXCEPTION 'SALES_RETURN_EXCEEDS_DELIVERY line % delivered %, returned %, now %', NEW.line_no, trim_scale(parent.quantity), trim_scale(ret.returned), trim_scale(NEW.quantity) USING ERRCODE = '23514';
    END IF;
    inv := dlv_line_invoiced(parent.id);
    credit := least(NEW.quantity, greatest(inv - ret.credited, 0));
    IF NEW.credited_quantity <> credit THEN RAISE EXCEPTION 'TRADE_CREDIT_SPLIT expected %', trim_scale(credit) USING ERRCODE = '23514'; END IF;
  END IF;
  RETURN NEW;
END$$;
CREATE TRIGGER trade_line_guard BEFORE INSERT OR UPDATE OR DELETE ON goods_receipt_lines FOR EACH ROW EXECUTE FUNCTION trade_line_guard();
CREATE TRIGGER trade_line_guard BEFORE INSERT OR UPDATE OR DELETE ON supplier_bill_lines FOR EACH ROW EXECUTE FUNCTION trade_line_guard();
CREATE TRIGGER trade_line_guard BEFORE INSERT OR UPDATE OR DELETE ON purchase_return_lines FOR EACH ROW EXECUTE FUNCTION trade_line_guard();
CREATE TRIGGER trade_line_guard BEFORE INSERT OR UPDATE OR DELETE ON delivery_lines FOR EACH ROW EXECUTE FUNCTION trade_line_guard();
CREATE TRIGGER trade_line_guard BEFORE INSERT OR UPDATE OR DELETE ON sales_invoice_lines FOR EACH ROW EXECUTE FUNCTION trade_line_guard();
CREATE TRIGGER trade_line_guard BEFORE INSERT OR UPDATE OR DELETE ON sales_return_lines FOR EACH ROW EXECUTE FUNCTION trade_line_guard();

-- ---------------------------------------------------------------------------------------------
-- RLS and grants
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['trade_settings', 'trade_doc_series', 'purchase_orders', 'purchase_order_lines', 'goods_receipts', 'goods_receipt_lines',
    'supplier_bills', 'supplier_bill_lines', 'purchase_returns', 'purchase_return_lines', 'sales_orders', 'sales_order_lines', 'deliveries',
    'delivery_lines', 'sales_invoices', 'sales_invoice_lines', 'sales_returns', 'sales_return_lines'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY; ALTER TABLE %I FORCE ROW LEVEL SECURITY', t, t);
    EXECUTE format('CREATE POLICY company_scope ON %I USING (tenant_id = current_tenant() AND in_company(company_id)) WITH CHECK (tenant_id = current_tenant() AND in_company(company_id))', t);
    EXECUTE format('GRANT SELECT, INSERT ON %I TO rar_app', t);
  END LOOP;
END$$;
GRANT UPDATE (grni_account_id, input_tax_account_id, output_tax_account_id, purchase_variance_account_id, version) ON trade_settings TO rar_app;
GRANT UPDATE (next_number) ON trade_doc_series TO rar_app;
GRANT UPDATE (supplier_id, warehouse_id, order_date, expected_date, narration, net_total, tax_total, gross_total, state, approved_by, approved_at,
  closed_by, closed_at, close_reason, version) ON purchase_orders TO rar_app;
GRANT UPDATE (customer_id, warehouse_id, order_date, narration, price_list_id, net_total, tax_total, gross_total, state, approved_by, approved_at,
  closed_by, closed_at, close_reason, version, credit_limit, credit_exposure) ON sales_orders TO rar_app;
GRANT DELETE ON purchase_orders, purchase_order_lines, sales_orders, sales_order_lines TO rar_app;
GRANT UPDATE (posting_id) ON goods_receipts, supplier_bills, purchase_returns, deliveries, sales_invoices, sales_returns TO rar_app;
GRANT UPDATE (posting_line_id) ON goods_receipt_lines, purchase_return_lines, delivery_lines, sales_return_lines TO rar_app;
-- FOR UPDATE of a parent line in the quantity guard needs an UPDATE grant on some column; the line guards refuse any real change
GRANT UPDATE (line_no) ON purchase_order_lines, sales_order_lines TO rar_app;

REVOKE ALL ON FUNCTION trade_next_number(text), trade_live(uuid), po_line_received(uuid), grn_line_billed(uuid), grn_line_returned(uuid),
  so_line_shipped(uuid), dlv_line_invoiced(uuid), dlv_line_returned(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION trade_next_number(text), trade_live(uuid), po_line_received(uuid), grn_line_billed(uuid), grn_line_returned(uuid),
  so_line_shipped(uuid), dlv_line_invoiced(uuid), dlv_line_returned(uuid) TO rar_app;

-- ---------------------------------------------------------------------------------------------
-- Existing companies: default account mapping from the bd-trading chart; existing tenants: roles
-- ---------------------------------------------------------------------------------------------
INSERT INTO trade_settings (tenant_id, company_id, grni_account_id, input_tax_account_id, output_tax_account_id, purchase_variance_account_id)
SELECT c.tenant_id, c.id,
       (SELECT id FROM accounts a WHERE a.company_id = c.id AND a.code = '2150' AND a.state = 'active'),
       (SELECT id FROM accounts a WHERE a.company_id = c.id AND a.code = '1150' AND a.state = 'active'),
       (SELECT id FROM accounts a WHERE a.company_id = c.id AND a.code = '2120' AND a.state = 'active'),
       (SELECT id FROM accounts a WHERE a.company_id = c.id AND a.code = '5200' AND a.state = 'active')
  FROM companies c WHERE EXISTS (SELECT 1 FROM accounts a WHERE a.company_id = c.id);

DO $$
DECLARE t record; rid uuid; p text;
BEGIN
  FOR t IN SELECT id FROM tenants LOOP
    -- purchasing and sales staff prepare documents; approval is by someone else (owner or a manager role)
    INSERT INTO roles (tenant_id, code, name, is_privileged) VALUES (t.id, 'purchaser', 'Purchase officer', false)
      ON CONFLICT (tenant_id, code) DO NOTHING;
    SELECT id INTO rid FROM roles WHERE tenant_id = t.id AND code = 'purchaser';
    FOREACH p IN ARRAY ARRAY['command-center.executive-overview.read', 'command-center.approvals-inbox.read', 'purchase.suppliers.read',
      'purchase.purchase-orders.read', 'purchase.purchase-orders.manage', 'purchase.goods-receipts.read', 'purchase.supplier-bills.read',
      'purchase.purchase-returns.read', 'purchase.purchase-returns.manage', 'purchase.three-way-matching.read', 'catalog.products.read',
      'organization.parties.read', 'inventory.availability.read', 'inventory.warehouses.read'] LOOP
      INSERT INTO role_permissions (tenant_id, role_id, permission) VALUES (t.id, rid, p) ON CONFLICT DO NOTHING;
    END LOOP;
    INSERT INTO roles (tenant_id, code, name, is_privileged) VALUES (t.id, 'sales_officer', 'Sales officer', false)
      ON CONFLICT (tenant_id, code) DO NOTHING;
    SELECT id INTO rid FROM roles WHERE tenant_id = t.id AND code = 'sales_officer';
    FOREACH p IN ARRAY ARRAY['command-center.executive-overview.read', 'command-center.approvals-inbox.read', 'sales.sales-orders.read',
      'sales.sales-orders.manage', 'sales.delivery-orders.read', 'sales.returns.read', 'sales.returns.manage', 'invoicing.sales-invoices.read',
      'catalog.products.read', 'catalog.price-lists.read', 'organization.parties.read', 'inventory.availability.read', 'inventory.warehouses.read'] LOOP
      INSERT INTO role_permissions (tenant_id, role_id, permission) VALUES (t.id, rid, p) ON CONFLICT DO NOTHING;
    END LOOP;
    -- storekeepers receive and deliver goods; accountants book bills and invoices
    SELECT id INTO rid FROM roles WHERE tenant_id = t.id AND code = 'storekeeper';
    IF rid IS NOT NULL THEN
      FOREACH p IN ARRAY ARRAY['purchase.purchase-orders.read', 'purchase.goods-receipts.read', 'purchase.goods-receipts.manage',
        'sales.sales-orders.read', 'sales.delivery-orders.read', 'sales.delivery-orders.manage'] LOOP
        INSERT INTO role_permissions (tenant_id, role_id, permission) VALUES (t.id, rid, p) ON CONFLICT DO NOTHING;
      END LOOP;
    END IF;
    SELECT id INTO rid FROM roles WHERE tenant_id = t.id AND code = 'accountant';
    IF rid IS NOT NULL THEN
      FOREACH p IN ARRAY ARRAY['purchase.purchase-orders.read', 'purchase.goods-receipts.read', 'purchase.supplier-bills.read',
        'purchase.supplier-bills.manage', 'purchase.three-way-matching.read', 'purchase.purchase-returns.read', 'sales.sales-orders.read',
        'sales.delivery-orders.read', 'sales.returns.read'] LOOP
        INSERT INTO role_permissions (tenant_id, role_id, permission) VALUES (t.id, rid, p) ON CONFLICT DO NOTHING;
      END LOOP;
    END IF;
  END LOOP;
END$$;
