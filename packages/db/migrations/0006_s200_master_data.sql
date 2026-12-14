-- S200 business master data: unified parties, catalog (categories, brands, products, variants, SKU,
-- barcodes), units and conversions, price lists and pricing rules, tax codes with effective-dated rates.
--
-- Scope decision (ADR-003): identity-level master records (parties, products, units, categories, brands)
-- are shared by the companies of one tenant (group-level master, RLS: same tenant AND a company context).
-- Everything commercial or legal is company-level (RLS: in_company): party/product company configuration,
-- price lists, pricing rules, tax codes and rates. All quantities, prices, factors and rates are NUMERIC.
SET search_path = app;

CREATE EXTENSION IF NOT EXISTS btree_gist;   -- trusted extension; non-overlapping effective dates

-- Tenant-level master rows are visible only inside a company workspace of that tenant.
CREATE FUNCTION in_tenant_workspace(p_tenant uuid) RETURNS boolean LANGUAGE sql STABLE AS
$$ SELECT p_tenant = app.current_tenant() AND app.current_company() IS NOT NULL $$;

-- ---------------------------------------------------------------------------------------------
-- Parties (customers, suppliers, both). One legal/natural person = one party per tenant.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE parties (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  code text NOT NULL CHECK (code ~ '^[A-Z0-9][A-Z0-9-]{1,19}$'),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  party_type text NOT NULL DEFAULT 'organization' CHECK (party_type IN ('organization', 'individual')),
  is_customer boolean NOT NULL DEFAULT false,
  is_supplier boolean NOT NULL DEFAULT false,
  tax_id text CHECK (tax_id ~ '^[0-9A-Za-z-]{4,30}$'),
  phone text CHECK (length(phone) <= 30),
  email text CHECK (length(email) <= 254),
  address text CHECK (length(address) <= 500),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'archived')),
  version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, code),
  CHECK (is_customer OR is_supplier)
);
CREATE INDEX parties_name ON parties (tenant_id, lower(name));

-- Company-specific party configuration. A party is usable in a company only through this row.
CREATE TABLE party_companies (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  party_id uuid NOT NULL,
  credit_limit numeric(20,4) CHECK (credit_limit >= 0),
  payment_terms_days int NOT NULL DEFAULT 0 CHECK (payment_terms_days BETWEEN 0 AND 365),
  price_list_id uuid,
  receivable_account_id uuid,    -- FK added by 0007 (accounts)
  payable_account_id uuid,       -- FK added by 0007
  blocked boolean NOT NULL DEFAULT false,
  version int NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, company_id, party_id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies(tenant_id, id),
  FOREIGN KEY (tenant_id, party_id) REFERENCES parties(tenant_id, id)
);

-- ---------------------------------------------------------------------------------------------
-- Units of measure and conversions
-- ---------------------------------------------------------------------------------------------
CREATE TABLE uoms (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  code text NOT NULL CHECK (code ~ '^[A-Za-z0-9]{1,10}$'),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  dimension text NOT NULL CHECK (dimension IN ('count', 'weight', 'volume', 'length', 'area', 'time')),
  decimals int NOT NULL DEFAULT 0 CHECK (decimals BETWEEN 0 AND 6),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'archived')),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, code)
);

-- ---------------------------------------------------------------------------------------------
-- Catalog
-- ---------------------------------------------------------------------------------------------
CREATE TABLE product_categories (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  parent_id uuid,
  code text NOT NULL CHECK (code ~ '^[A-Z0-9][A-Z0-9-]{0,19}$'),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'archived')),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, code),
  FOREIGN KEY (tenant_id, parent_id) REFERENCES product_categories(tenant_id, id),
  CHECK (parent_id IS DISTINCT FROM id)
);

CREATE TABLE brands (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  code text NOT NULL CHECK (code ~ '^[A-Z0-9][A-Z0-9-]{0,19}$'),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'archived')),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, code)
);

CREATE TABLE products (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  code text NOT NULL CHECK (code ~ '^[A-Z0-9][A-Z0-9-]{1,29}$'),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  kind text NOT NULL CHECK (kind IN ('goods', 'service')),
  category_id uuid,
  brand_id uuid,
  base_uom_id uuid NOT NULL,
  -- goods are stock-tracked by S220; services never are
  track_inventory boolean NOT NULL DEFAULT true,
  description text CHECK (length(description) <= 2000),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'archived')),
  version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, code),
  FOREIGN KEY (tenant_id, category_id) REFERENCES product_categories(tenant_id, id),
  FOREIGN KEY (tenant_id, brand_id) REFERENCES brands(tenant_id, id),
  FOREIGN KEY (tenant_id, base_uom_id) REFERENCES uoms(tenant_id, id),
  CHECK (kind = 'goods' OR NOT track_inventory)
);
CREATE INDEX products_name ON products (tenant_id, lower(name));

-- Every product has at least one variant; stock (S220), prices and barcodes refer to variants.
CREATE TABLE product_variants (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  product_id uuid NOT NULL,
  sku text NOT NULL CHECK (sku ~ '^[A-Z0-9][A-Z0-9._-]{1,39}$'),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  attributes jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(attributes) = 'object'),
  is_default boolean NOT NULL DEFAULT false,
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'archived')),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, sku),
  FOREIGN KEY (tenant_id, product_id) REFERENCES products(tenant_id, id)
);
CREATE UNIQUE INDEX product_variants_one_default ON product_variants (tenant_id, product_id) WHERE is_default;

CREATE TABLE barcodes (
  tenant_id uuid NOT NULL,
  barcode text NOT NULL CHECK (barcode ~ '^[0-9A-Za-z-]{4,48}$'),
  variant_id uuid NOT NULL,
  uom_id uuid NOT NULL,
  symbology text NOT NULL CHECK (symbology IN ('EAN13', 'EAN8', 'UPCA', 'CODE128', 'INTERNAL')),
  PRIMARY KEY (tenant_id, barcode),
  FOREIGN KEY (tenant_id, variant_id) REFERENCES product_variants(tenant_id, id),
  FOREIGN KEY (tenant_id, uom_id) REFERENCES uoms(tenant_id, id)
);

-- Conversions: tenant-wide (product_id NULL, same dimension) or product-specific packs
-- (e.g. 1 CTN = 12 PCS for one product). qty_in_to = qty_in_from * factor.
CREATE TABLE uom_conversions (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  product_id uuid,
  from_uom_id uuid NOT NULL,
  to_uom_id uuid NOT NULL,
  factor numeric(24,12) NOT NULL CHECK (factor > 0),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, product_id) REFERENCES products(tenant_id, id),
  FOREIGN KEY (tenant_id, from_uom_id) REFERENCES uoms(tenant_id, id),
  FOREIGN KEY (tenant_id, to_uom_id) REFERENCES uoms(tenant_id, id),
  CHECK (from_uom_id <> to_uom_id)
);
CREATE UNIQUE INDEX uom_conversions_unique ON uom_conversions
  (tenant_id, coalesce(product_id, '00000000-0000-0000-0000-000000000000'::uuid), from_uom_id, to_uom_id);

-- Tenant-wide conversions must stay within one dimension (kg <-> g, not kg <-> pcs).
CREATE FUNCTION uom_conversion_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
BEGIN
  IF NEW.product_id IS NULL AND (SELECT dimension FROM uoms WHERE tenant_id = NEW.tenant_id AND id = NEW.from_uom_id)
                          <> (SELECT dimension FROM uoms WHERE tenant_id = NEW.tenant_id AND id = NEW.to_uom_id) THEN
    RAISE EXCEPTION 'UOM_DIMENSION_MISMATCH' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END$$;
CREATE TRIGGER uom_conversion_guard BEFORE INSERT OR UPDATE ON uom_conversions FOR EACH ROW EXECUTE FUNCTION uom_conversion_guard();

/**
 * Convert a quantity. Order: same unit; product-specific; tenant-wide; inverse of either.
 * Returns NULL when no conversion path exists (callers must refuse, never guess).
 */
CREATE FUNCTION uom_convert(p_qty numeric, p_from uuid, p_to uuid, p_product uuid DEFAULT NULL) RETURNS numeric
LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN p_from = p_to THEN p_qty ELSE (
    SELECT p_qty * f FROM (
      SELECT factor AS f, 1 AS pref FROM app.uom_conversions WHERE tenant_id = app.current_tenant() AND product_id = p_product AND from_uom_id = p_from AND to_uom_id = p_to
      UNION ALL SELECT 1 / factor, 2 FROM app.uom_conversions WHERE tenant_id = app.current_tenant() AND product_id = p_product AND from_uom_id = p_to AND to_uom_id = p_from
      UNION ALL SELECT factor, 3 FROM app.uom_conversions WHERE tenant_id = app.current_tenant() AND product_id IS NULL AND from_uom_id = p_from AND to_uom_id = p_to
      UNION ALL SELECT 1 / factor, 4 FROM app.uom_conversions WHERE tenant_id = app.current_tenant() AND product_id IS NULL AND from_uom_id = p_to AND to_uom_id = p_from
    ) x ORDER BY pref LIMIT 1) END
$$;

-- ---------------------------------------------------------------------------------------------
-- Tax codes and effective-dated rates (company-level: each legal entity files its own VAT)
-- ---------------------------------------------------------------------------------------------
CREATE TABLE tax_codes (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  code text NOT NULL CHECK (code ~ '^[A-Z0-9][A-Z0-9-]{0,19}$'),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  tax_kind text NOT NULL CHECK (tax_kind IN ('vat', 'supplementary_duty', 'withholding', 'exempt', 'zero_rated')),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'archived')),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, company_id, code),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies(tenant_id, id)
);

CREATE TABLE tax_rates (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  tax_code_id uuid NOT NULL,
  rate_percent numeric(9,4) NOT NULL CHECK (rate_percent >= 0 AND rate_percent <= 100),
  effective_from date NOT NULL,
  effective_to date,                                   -- exclusive; NULL = open-ended
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, tax_code_id) REFERENCES tax_codes(tenant_id, company_id, id),
  CHECK (effective_to IS NULL OR effective_to > effective_from),
  EXCLUDE USING gist (tenant_id WITH =, tax_code_id WITH =, daterange(effective_from, effective_to, '[)') WITH &&)
);

CREATE FUNCTION tax_rate_on(p_tax_code uuid, p_date date) RETURNS numeric LANGUAGE sql STABLE AS $$
  SELECT rate_percent FROM app.tax_rates
   WHERE tenant_id = app.current_tenant() AND tax_code_id = p_tax_code
     AND effective_from <= p_date AND (effective_to IS NULL OR effective_to > p_date)
$$;

-- Company-specific product configuration (account FKs added by 0007).
CREATE TABLE product_companies (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  product_id uuid NOT NULL,
  sellable boolean NOT NULL DEFAULT true,
  purchasable boolean NOT NULL DEFAULT true,
  sales_tax_code_id uuid,
  purchase_tax_code_id uuid,
  -- S220 contract: valuation is chosen per legal entity and cannot change once stock moves exist.
  valuation_method text NOT NULL DEFAULT 'weighted_average' CHECK (valuation_method IN ('fifo', 'weighted_average')),
  reorder_level numeric(20,6) CHECK (reorder_level >= 0),
  income_account_id uuid,
  expense_account_id uuid,
  inventory_account_id uuid,
  cogs_account_id uuid,
  version int NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, company_id, product_id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies(tenant_id, id),
  FOREIGN KEY (tenant_id, product_id) REFERENCES products(tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, sales_tax_code_id) REFERENCES tax_codes(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, purchase_tax_code_id) REFERENCES tax_codes(tenant_id, company_id, id)
);

-- ---------------------------------------------------------------------------------------------
-- Price lists, prices and pricing rules (company-level)
-- ---------------------------------------------------------------------------------------------
CREATE TABLE price_lists (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  code text NOT NULL CHECK (code ~ '^[A-Z0-9][A-Z0-9-]{0,19}$'),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  list_type text NOT NULL CHECK (list_type IN ('sales', 'purchase')),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  prices_include_tax boolean NOT NULL DEFAULT false,
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'archived')),
  version int NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, company_id, code),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies(tenant_id, id)
);
ALTER TABLE party_companies ADD FOREIGN KEY (tenant_id, company_id, price_list_id) REFERENCES price_lists(tenant_id, company_id, id);

CREATE TABLE price_list_items (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  price_list_id uuid NOT NULL,
  variant_id uuid NOT NULL,
  uom_id uuid NOT NULL,
  min_qty numeric(20,6) NOT NULL DEFAULT 1 CHECK (min_qty > 0),
  unit_price numeric(20,4) NOT NULL CHECK (unit_price >= 0),
  valid_from date NOT NULL,
  valid_to date,                                        -- exclusive
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, price_list_id) REFERENCES price_lists(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, variant_id) REFERENCES product_variants(tenant_id, id),
  FOREIGN KEY (tenant_id, uom_id) REFERENCES uoms(tenant_id, id),
  CHECK (valid_to IS NULL OR valid_to > valid_from),
  EXCLUDE USING gist (tenant_id WITH =, price_list_id WITH =, variant_id WITH =, uom_id WITH =, min_qty WITH =,
                      daterange(valid_from, valid_to, '[)') WITH &&)
);

-- Rules adjust the list price. Lowest priority number wins; ties go to the most specific scope.
CREATE TABLE pricing_rules (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  price_list_id uuid,                                   -- NULL = any price list of the company
  priority int NOT NULL DEFAULT 100 CHECK (priority BETWEEN 1 AND 1000),
  party_id uuid,
  category_id uuid,
  brand_id uuid,
  variant_id uuid,
  min_qty numeric(20,6) NOT NULL DEFAULT 0 CHECK (min_qty >= 0),
  discount_percent numeric(9,4) CHECK (discount_percent > 0 AND discount_percent <= 100),
  fixed_price numeric(20,4) CHECK (fixed_price >= 0),
  valid_from date NOT NULL,
  valid_to date,
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'archived')),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies(tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, price_list_id) REFERENCES price_lists(tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, party_id) REFERENCES parties(tenant_id, id),
  FOREIGN KEY (tenant_id, category_id) REFERENCES product_categories(tenant_id, id),
  FOREIGN KEY (tenant_id, brand_id) REFERENCES brands(tenant_id, id),
  FOREIGN KEY (tenant_id, variant_id) REFERENCES product_variants(tenant_id, id),
  CHECK ((discount_percent IS NULL) <> (fixed_price IS NULL)),
  CHECK (valid_to IS NULL OR valid_to > valid_from)
);

/**
 * Resolve the unit price of a variant: list price (largest min_qty <= qty, valid on date),
 * then the winning pricing rule. Exact decimals, rounded half-up to 4 places at the end only.
 */
CREATE FUNCTION price_resolve(p_price_list uuid, p_variant uuid, p_uom uuid, p_qty numeric, p_party uuid, p_date date)
RETURNS TABLE (list_price numeric, unit_price numeric, rule_id uuid, rule_name text)
LANGUAGE sql STABLE AS $$
  WITH v AS (
    SELECT pv.id, p.category_id, p.brand_id FROM app.product_variants pv JOIN app.products p ON p.tenant_id = pv.tenant_id AND p.id = pv.product_id
     WHERE pv.tenant_id = app.current_tenant() AND pv.id = p_variant
  ), lp AS (
    SELECT i.unit_price FROM app.price_list_items i
     WHERE i.tenant_id = app.current_tenant() AND i.price_list_id = p_price_list AND i.variant_id = p_variant AND i.uom_id = p_uom
       AND i.min_qty <= p_qty AND i.valid_from <= p_date AND (i.valid_to IS NULL OR i.valid_to > p_date)
     ORDER BY i.min_qty DESC LIMIT 1
  ), r AS (
    SELECT pr.* FROM app.pricing_rules pr, v
     WHERE pr.tenant_id = app.current_tenant() AND pr.state = 'active'
       AND (pr.price_list_id IS NULL OR pr.price_list_id = p_price_list)
       AND (pr.party_id IS NULL OR pr.party_id = p_party)
       AND (pr.variant_id IS NULL OR pr.variant_id = v.id)
       AND (pr.category_id IS NULL OR pr.category_id = v.category_id)
       AND (pr.brand_id IS NULL OR pr.brand_id = v.brand_id)
       AND pr.min_qty <= p_qty AND pr.valid_from <= p_date AND (pr.valid_to IS NULL OR pr.valid_to > p_date)
     ORDER BY pr.priority,
       ((pr.variant_id IS NOT NULL)::int * 8 + (pr.party_id IS NOT NULL)::int * 4 + (pr.category_id IS NOT NULL)::int * 2 + (pr.brand_id IS NOT NULL)::int) DESC,
       pr.id
     LIMIT 1
  )
  SELECT lp.unit_price,
         round(CASE WHEN r.fixed_price IS NOT NULL THEN r.fixed_price
                    WHEN r.discount_percent IS NOT NULL THEN lp.unit_price * (100 - r.discount_percent) / 100
                    ELSE lp.unit_price END, 4),
         r.id, r.name
    FROM lp LEFT JOIN r ON true
$$;

-- ---------------------------------------------------------------------------------------------
-- Import batches: an applied CSV import is recorded once per idempotency key (replays return it).
-- ---------------------------------------------------------------------------------------------
CREATE TABLE import_batches (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  entity text NOT NULL CHECK (entity IN ('parties', 'products')),
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 8 AND 100),
  content_digest text NOT NULL,
  row_count int NOT NULL CHECK (row_count BETWEEN 1 AND 2000),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, company_id, idempotency_key),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies(tenant_id, id)
);

-- ---------------------------------------------------------------------------------------------
-- Optimistic-lock version bump for master tables edited through the API.
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION bump_version() RETURNS trigger LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
BEGIN NEW.version := OLD.version + 1; NEW.updated_at := now(); RETURN NEW; END$$;
CREATE TRIGGER bump_version BEFORE UPDATE ON parties FOR EACH ROW EXECUTE FUNCTION bump_version();
CREATE TRIGGER bump_version BEFORE UPDATE ON products FOR EACH ROW EXECUTE FUNCTION bump_version();
CREATE TRIGGER bump_version BEFORE UPDATE ON party_companies FOR EACH ROW EXECUTE FUNCTION bump_version();
CREATE TRIGGER bump_version BEFORE UPDATE ON product_companies FOR EACH ROW EXECUTE FUNCTION bump_version();

-- ---------------------------------------------------------------------------------------------
-- RLS
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['parties','uoms','product_categories','brands','products','product_variants','barcodes','uom_conversions'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY; ALTER TABLE %I FORCE ROW LEVEL SECURITY', t, t);
    EXECUTE format('CREATE POLICY tenant_master ON %I USING (in_tenant_workspace(tenant_id)) WITH CHECK (in_tenant_workspace(tenant_id))', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['import_batches','party_companies','product_companies','tax_codes','tax_rates','price_lists','price_list_items','pricing_rules'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY; ALTER TABLE %I FORCE ROW LEVEL SECURITY', t, t);
    EXECUTE format('CREATE POLICY company_scope ON %I USING (tenant_id = current_tenant() AND in_company(company_id)) WITH CHECK (tenant_id = current_tenant() AND in_company(company_id))', t);
  END LOOP;
END$$;

-- Grants: no DELETE on master data (archive instead); version/updated_at maintained by trigger.
GRANT EXECUTE ON FUNCTION in_tenant_workspace(uuid), uom_convert(numeric, uuid, uuid, uuid), tax_rate_on(uuid, date),
  price_resolve(uuid, uuid, uuid, numeric, uuid, date) TO rar_app;
GRANT SELECT, INSERT ON parties, party_companies, uoms, product_categories, brands, products, product_variants, barcodes,
  uom_conversions, tax_codes, tax_rates, product_companies, price_lists, price_list_items, pricing_rules, import_batches TO rar_app;
GRANT UPDATE (name, party_type, is_customer, is_supplier, tax_id, phone, email, address, state) ON parties TO rar_app;
GRANT UPDATE (credit_limit, payment_terms_days, price_list_id, receivable_account_id, payable_account_id, blocked) ON party_companies TO rar_app;
GRANT UPDATE (name, decimals, state) ON uoms TO rar_app;
GRANT UPDATE (name, parent_id, state) ON product_categories TO rar_app;
GRANT UPDATE (name, state) ON brands TO rar_app;
GRANT UPDATE (name, category_id, brand_id, description, state, track_inventory) ON products TO rar_app;
GRANT UPDATE (name, attributes, state) ON product_variants TO rar_app;
GRANT DELETE ON barcodes, uom_conversions TO rar_app;
GRANT UPDATE (factor) ON uom_conversions TO rar_app;
GRANT UPDATE (name, state) ON tax_codes TO rar_app;
GRANT UPDATE (effective_to) ON tax_rates TO rar_app;
GRANT UPDATE (sellable, purchasable, sales_tax_code_id, purchase_tax_code_id, valuation_method, reorder_level,
  income_account_id, expense_account_id, inventory_account_id, cogs_account_id) ON product_companies TO rar_app;
GRANT UPDATE (name, prices_include_tax, state) ON price_lists TO rar_app;
GRANT UPDATE (unit_price, valid_to) ON price_list_items TO rar_app;
GRANT UPDATE (name, priority, state, valid_to) ON pricing_rules TO rar_app;
