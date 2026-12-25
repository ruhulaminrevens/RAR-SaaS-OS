// S310 Sales API: sales orders (draft, price list with audited override, maker-checker approval with credit check and
// stock reservation, cancel, short close), deliveries (partial; reservation released, stock out at cost against
// COGS, the rest stays reserved), sales invoices (from delivered lines; Dr AR, Cr revenue + output VAT) and sales
// returns (stock back at the original issue cost; invoiced part as a credit note). Postings go through the S230
// business posting engine in the document's transaction; quantity limits are enforced by migration 0014.
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import type { Core, WorkCtx } from '../../core/core.ts';
import { toUnits } from '../../lib/decimal.ts';
import { domain, forbidden, invalid, notFound, stale } from '../../lib/problem.ts';
import { optStr, str, uuid } from '../../lib/validate.ts';
import { db } from '../ledger/engine.ts';
import { body, date, history, idParam, ifMatch, oneOf, optDate, optUuid, paging, query, search } from '../masterdata/common.ts';
import { postBusinessEvent, registerReversalGuard, reverseOrRequestBusinessPosting, type FinancePostingLine } from '../posting/engine.ts';
import {
  activeWarehouseId, addDays, currencyDecimals, idemKey, isZero, lineAmounts, linkPosting, minQty, need, nextNumber, parseOrderLines, parseRefLines,
  priorByKey, subQty, sumMoney, taxRate, tradeItem, tradeParty, tradeSettings,
} from './common.ts';

const SO_LIST_STATES = ['all', 'draft', 'approved', 'closed', 'cancelled'] as const;
const DOC_STATE = `CASE WHEN bp.state = 'reversed' THEN 'reversed' ELSE 'posted' END`;
const reservationRef = (number: string, lineNo: number) => `${number}#${lineNo}`;

/** Reversal guards for sales postings; registered with the event handlers so the approval executor sees them too. */
export function registerSalesGuards() {
  // An invoice can be reversed (maker-checker at or above the threshold) unless goods were returned against it as
  // a credit note; the check runs again when an approved reversal is executed.
  registerReversalGuard('sales_invoice', async (c, p) => {
    const inv = (await c.query<{ id: string }>('SELECT id FROM sales_invoices WHERE number = $1 AND posting_id = $2', [p.sourceRef, p.id])).rows[0];
    if (!inv) return;   // a posting made directly through the engine keeps the engine's rules
    await c.query('SELECT 1 FROM delivery_lines WHERE id IN (SELECT delivery_line_id FROM sales_invoice_lines WHERE invoice_id = $1) ORDER BY id FOR UPDATE', [inv.id]);
    const credited = (await c.query(
      `SELECT 1 FROM sales_invoice_lines il JOIN sales_return_lines rl ON rl.tenant_id = il.tenant_id AND rl.delivery_line_id = il.delivery_line_id
         JOIN sales_returns r ON r.tenant_id = rl.tenant_id AND r.id = rl.return_id
        WHERE il.invoice_id = $1 AND rl.credited_quantity > 0 AND trade_live(r.posting_id) LIMIT 1`, [inv.id])).rowCount;
    if (credited) throw domain('invoice_has_credit_notes', 'Goods were already returned against this invoice as a credit note; it cannot be reversed');
  });
  for (const [t, table] of [['sales_shipment', 'deliveries'], ['sales_return', 'sales_returns']] as const) {
    registerReversalGuard(t, async (c, p) => {
      if (!(await c.query(`SELECT 1 FROM ${table} WHERE posting_id = $1`, [p.id])).rowCount) return;
      throw domain('trade_reversal_not_supported', 'Deliveries and sales returns are corrected with a new document, not reversed (no cancellation after dispatch)');
    });
  }
}

async function listPrice(c: pg.PoolClient, priceListId: string | null, variantId: string, qty: string, on: string): Promise<string | null> {
  if (!priceListId) return null;
  return (await c.query<{ p: string }>(
    `SELECT i.unit_price::text AS p FROM price_list_items i JOIN product_variants v ON v.tenant_id = i.tenant_id AND v.id = i.variant_id
       JOIN products pr ON pr.tenant_id = v.tenant_id AND pr.id = v.product_id
      WHERE i.price_list_id = $1 AND i.variant_id = $2 AND i.uom_id = pr.base_uom_id AND i.min_qty <= $3::numeric
        AND i.valid_from <= $4::date AND (i.valid_to IS NULL OR i.valid_to > $4::date)
      ORDER BY i.min_qty DESC LIMIT 1`, [priceListId, variantId, qty, on])).rows[0]?.p ?? null;
}

async function parseOrder(w: WorkCtx, b: Record<string, unknown>) {
  const customer = await tradeParty(w.c, uuid(b.customerId, 'customerId'), 'customer', 'customerId');
  const warehouseId = await activeWarehouseId(w.c, uuid(b.warehouseId, 'warehouseId'), 'warehouseId');
  const orderDate = date(b.date, 'date');
  const priceListId = b.priceListId === undefined ? customer.price_list_id : optUuid(b.priceListId, 'priceListId');
  if (priceListId) {
    const pl = (await w.c.query<{ list_type: string; state: string; currency: string; base: string }>(
      'SELECT l.list_type, l.state, l.currency, co.base_currency AS base FROM price_lists l JOIN companies co ON co.id = l.company_id WHERE l.id = $1', [priceListId])).rows[0];
    if (!pl) throw domain('invalid_reference', 'Price list not found', 'priceListId');
    if (pl.list_type !== 'sales' || pl.state !== 'active' || pl.currency !== pl.base) throw domain('invalid_price_list', 'Use an active sales price list in the base currency');
  }
  const decimals = await currencyDecimals(w.c);
  const lines = [];
  for (const [i, l] of parseOrderLines(b.lines).entries()) {
    const item = await tradeItem(w.c, l.variantId, 'sale', `lines[${i}].variantId`);
    const list = await listPrice(w.c, priceListId, l.variantId, l.quantity, orderDate);
    const unitPrice = l.unitPrice ?? list;
    if (unitPrice === null) throw invalid(`lines[${i}].unitPrice is required (no price list price for ${item.sku})`, [{ path: `lines[${i}].unitPrice`, code: 'required', message: 'Enter a price' }]);
    let reason: string | null = null;
    if (list !== null && toUnits(list, 4) !== toUnits(unitPrice, 4)) {
      // a price other than the list price needs its own permission and a reason (both audited)
      if (!w.can('sales.sales-orders.price-override')) throw forbidden(`Changing the list price of ${item.sku} needs the price override permission`);
      if (!l.priceOverrideReason || l.priceOverrideReason.length < 3) {
        throw invalid(`lines[${i}].priceOverrideReason is required`, [{ path: `lines[${i}].priceOverrideReason`, code: 'required', message: 'Say why the price differs from the list' }]);
      }
      reason = l.priceOverrideReason;
    }
    const rate = await taxRate(w.c, item.taxCodeId, orderDate);
    lines.push({ variantId: l.variantId, quantity: l.quantity, unitPrice, listPrice: list, priceOverrideReason: reason, description: l.description,
      taxCodeId: item.taxCodeId, ...lineAmounts(l.quantity, unitPrice, rate, decimals) });
  }
  return { customerId: customer.id, warehouseId, orderDate, priceListId, narration: str(b.narration, 'narration', { max: 500 }), lines,
    totals: { net: sumMoney(lines.map((l) => l.net), decimals), tax: sumMoney(lines.map((l) => l.tax), decimals), gross: sumMoney(lines.map((l) => l.gross), decimals) } };
}
type ParsedOrder = Awaited<ReturnType<typeof parseOrder>>;

async function writeOrderLines(c: pg.PoolClient, id: string, o: ParsedOrder) {
  for (const [i, l] of o.lines.entries()) {
    await db(() => c.query(
      `INSERT INTO sales_order_lines (tenant_id, company_id, order_id, line_no, variant_id, quantity, unit_price, list_price, price_override_reason, tax_code_id, net, description)
       VALUES (current_tenant(), current_company(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [id, i + 1, l.variantId, l.quantity, l.unitPrice, l.listPrice, l.priceOverrideReason, l.taxCodeId, l.net, l.description]));
  }
}

/**
 * Credit exposure of a customer in base currency: receivable balance in the GL + the not yet invoiced part of other
 * approved, open orders (at their gross/net ratio) + `extra`.
 */
async function creditExposure(c: pg.PoolClient, customerId: string, exceptOrder: string | null, extra: string) {
  return (await c.query<{ ar: string; open_orders: string; exposure: string }>(
    `WITH ar AS (
       SELECT coalesce(sum(l.debit_base - l.credit_base), 0) AS v FROM journal_lines l
         JOIN journals j ON j.tenant_id = l.tenant_id AND j.id = l.journal_id JOIN accounts a ON a.tenant_id = l.tenant_id AND a.id = l.account_id
        WHERE j.state IN ('posted', 'reversed') AND a.control_kind = 'receivable' AND l.company_id = current_company() AND l.party_id = $1),
     open AS (
       SELECT coalesce(sum(round(greatest(ol.quantity - coalesce(inv.q, 0), 0) * ol.unit_price
                * CASE WHEN o.net_total > 0 THEN o.gross_total / o.net_total ELSE 1 END, 2)), 0) AS v
         FROM sales_orders o JOIN sales_order_lines ol ON ol.tenant_id = o.tenant_id AND ol.order_id = o.id
         LEFT JOIN LATERAL (SELECT sum(dlv_line_invoiced(dl.id)) AS q FROM delivery_lines dl WHERE dl.tenant_id = ol.tenant_id AND dl.order_line_id = ol.id) inv ON true
        WHERE o.customer_id = $1 AND o.state = 'approved' AND ($2::uuid IS NULL OR o.id <> $2))
     SELECT ar.v::text AS ar, open.v::text AS open_orders, (ar.v + open.v + $3::numeric)::text AS exposure FROM ar, open`,
    [customerId, exceptOrder, extra])).rows[0]!;
}

async function releaseReservation(c: pg.PoolClient, ref: string, reason: string) {
  const r = (await c.query<{ id: string }>("SELECT id FROM stock_reservations WHERE source_type = 'sales_order' AND source_ref = $1 AND state = 'active'", [ref])).rows[0];
  if (r) await db(() => c.query('SELECT stock_release($1, $2)', [r.id, reason]));
  return Boolean(r);
}

const SO_LINES = `SELECT l.id, l.line_no AS "lineNo", l.variant_id AS "variantId", v.sku, v.name, trim_scale(l.quantity)::text AS quantity,
    l.unit_price::text AS "unitPrice", l.list_price::text AS "listPrice", l.price_override_reason AS "priceOverrideReason", l.net::text AS net, tc.code AS "taxCode",
    trim_scale(so_line_shipped(l.id))::text AS delivered, trim_scale(l.quantity - so_line_shipped(l.id))::text AS "openQuantity",
    (SELECT trim_scale(r.quantity)::text FROM stock_reservations r WHERE r.tenant_id = l.tenant_id AND r.company_id = l.company_id AND r.source_type = 'sales_order'
       AND r.source_ref = o.number || '#' || l.line_no AND r.state = 'active') AS reserved
  FROM sales_order_lines l JOIN sales_orders o ON o.tenant_id = l.tenant_id AND o.id = l.order_id
  JOIN product_variants v ON v.tenant_id = l.tenant_id AND v.id = l.variant_id
  LEFT JOIN tax_codes tc ON tc.tenant_id = l.tenant_id AND tc.id = l.tax_code_id WHERE l.order_id = $1 ORDER BY l.line_no`;

const DLV_LINES = `SELECT l.id, l.line_no AS "lineNo", l.order_line_id AS "orderLineId", l.variant_id AS "variantId", v.sku, v.name, trim_scale(l.quantity)::text AS quantity,
    ol.unit_price::text AS "unitPrice", bl.value::text AS cost, trim_scale(dlv_line_invoiced(l.id))::text AS invoiced,
    trim_scale((dlv_line_returned(l.id)).returned)::text AS returned,
    trim_scale(l.quantity - dlv_line_invoiced(l.id) - ((dlv_line_returned(l.id)).returned - (dlv_line_returned(l.id)).credited))::text AS "openToInvoice"
  FROM delivery_lines l JOIN sales_order_lines ol ON ol.tenant_id = l.tenant_id AND ol.id = l.order_line_id
  JOIN product_variants v ON v.tenant_id = l.tenant_id AND v.id = l.variant_id
  LEFT JOIN business_posting_lines bl ON bl.tenant_id = l.tenant_id AND bl.id = l.posting_line_id WHERE l.delivery_id = $1 ORDER BY l.line_no`;

export async function salesModule(app: FastifyInstance, { core }: { core: Core }) {
  // ---- lookups --------------------------------------------------------------------------------------
  app.get('/api/v1/sales/customers', async (req) => core.inWorkspace(req, async (w) => {
    w.require('sales.sales-orders.read');
    const items = (await w.c.query(
      `SELECT p.id, p.code, p.name, pc.credit_limit::text AS "creditLimit", pc.payment_terms_days AS "paymentTermsDays", pc.price_list_id AS "priceListId", pc.blocked
         FROM parties p JOIN party_companies pc ON pc.tenant_id = p.tenant_id AND pc.company_id = current_company() AND pc.party_id = p.id
        WHERE p.is_customer AND p.state = 'active' AND ($1::text IS NULL OR p.code ILIKE $1 OR p.name ILIKE $1) ORDER BY p.code LIMIT 100`, [search(query(req))])).rows;
    return { items };
  }));

  app.get('/api/v1/sales/customers/:id/credit', async (req) => core.inWorkspace(req, async (w) => {
    w.require('sales.sales-orders.read');
    const p = await tradeParty(w.c, idParam(req), 'customer', 'id');
    const e = await creditExposure(w.c, p.id, null, '0');
    return { customerId: p.id, code: p.code, creditLimit: p.credit_limit, receivable: e.ar, openOrders: e.open_orders, exposure: e.exposure,
      available: p.credit_limit === null ? null : (Number(p.credit_limit) - Number(e.exposure)).toFixed(4) };
  }));

  // ---- sales orders ---------------------------------------------------------------------------------
  app.get('/api/v1/sales/orders', async (req) => core.inWorkspace(req, async (w) => {
    w.require('sales.sales-orders.read');
    const q = query(req);
    const { limit, offset } = paging(q);
    const rows = (await w.c.query(
      `SELECT o.id, o.number, o.order_date AS date, o.state, p.code AS "customerCode", p.name AS "customerName", wh.code AS "warehouseCode",
              o.net_total::text AS "netTotal", o.tax_total::text AS "taxTotal", o.gross_total::text AS "grossTotal",
              (SELECT CASE WHEN sum(so_line_shipped(l.id)) = 0 THEN 'none' WHEN bool_and(so_line_shipped(l.id) >= l.quantity) THEN 'full' ELSE 'partial' END
                 FROM sales_order_lines l WHERE l.tenant_id = o.tenant_id AND l.order_id = o.id) AS delivered,
              u.display_name AS "createdBy", count(*) OVER () AS total
         FROM sales_orders o JOIN parties p ON p.tenant_id = o.tenant_id AND p.id = o.customer_id
         JOIN warehouses wh ON wh.tenant_id = o.tenant_id AND wh.id = o.warehouse_id LEFT JOIN users u ON u.id = o.created_by
        WHERE ($1 = 'all' OR o.state = $1) AND ($2::text IS NULL OR o.number ILIKE $2 OR p.name ILIKE $2 OR o.narration ILIKE $2)
        ORDER BY o.order_date DESC, o.number DESC LIMIT $3 OFFSET $4`,
      [oneOf(q.state, SO_LIST_STATES, 'state', 'all'), search(q), limit, offset])).rows;
    return { items: rows.map(({ total: _t, ...r }) => r), total: Number(rows[0]?.total ?? 0), limit, offset,
      can: { create: w.can('sales.sales-orders.manage'), overridePrice: w.can('sales.sales-orders.price-override') } };
  }));

  app.get('/api/v1/sales/orders/:id', async (req) => core.inWorkspace(req, async (w) => {
    w.require('sales.sales-orders.read');
    const id = idParam(req);
    const o = (await w.c.query(
      `SELECT o.id, o.number, o.customer_id AS "customerId", p.code AS "customerCode", p.name AS "customerName", o.warehouse_id AS "warehouseId", wh.code AS "warehouseCode",
              o.order_date AS date, o.narration, o.price_list_id AS "priceListId", pl.code AS "priceListCode", o.state, o.net_total::text AS "netTotal",
              o.tax_total::text AS "taxTotal", o.gross_total::text AS "grossTotal", o.credit_limit::text AS "creditLimit", o.credit_exposure::text AS "creditExposure",
              cu.display_name AS "createdBy", o.created_at AS "createdAt", au.display_name AS "approvedBy", o.approved_at AS "approvedAt",
              o.close_reason AS "closeReason", o.closed_at AS "closedAt", o.version, o.created_by = current_app_user() AS mine
         FROM sales_orders o JOIN parties p ON p.tenant_id = o.tenant_id AND p.id = o.customer_id JOIN warehouses wh ON wh.tenant_id = o.tenant_id AND wh.id = o.warehouse_id
         LEFT JOIN price_lists pl ON pl.tenant_id = o.tenant_id AND pl.id = o.price_list_id
         LEFT JOIN users cu ON cu.id = o.created_by LEFT JOIN users au ON au.id = o.approved_by WHERE o.id = $1`, [id])).rows[0];
    if (!o) throw notFound();
    const lines = (await w.c.query(SO_LINES, [id])).rows;
    const deliveries = (await w.c.query(
      `SELECT d.id, d.number, d.delivery_date AS date, ${DOC_STATE} AS state, bp.stock_value::text AS cost
         FROM deliveries d JOIN business_postings bp ON bp.tenant_id = d.tenant_id AND bp.id = d.posting_id WHERE d.order_id = $1 ORDER BY d.number`, [id])).rows;
    const anyDelivered = lines.some((l) => !isZero(String(l.delivered)));
    const { mine, ...rest } = o;
    return {
      ...rest, lines, deliveries, history: await history(w, `sales-order:${id}`),
      can: {
        edit: o.state === 'draft' && w.can('sales.sales-orders.manage'),
        approve: o.state === 'draft' && !mine && w.can('sales.sales-orders.approve'),
        cancel: (o.state === 'draft' || (o.state === 'approved' && !anyDelivered)) && w.can('sales.sales-orders.manage'),
        close: o.state === 'approved' && anyDelivered && w.can('sales.sales-orders.manage'),
        deliver: o.state === 'approved' && lines.some((l) => !isZero(String(l.openQuantity))) && w.can('sales.delivery-orders.manage'),
      },
    };
  }));

  app.post('/api/v1/sales/orders', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('sales.sales-orders.manage');
    const o = await parseOrder(w, body(req));
    const number = await nextNumber(w.c, 'SO');
    const r = (await db(() => w.c.query<{ id: string }>(
      `INSERT INTO sales_orders (tenant_id, company_id, number, customer_id, warehouse_id, order_date, narration, price_list_id, net_total, tax_total, gross_total, created_by)
       VALUES (current_tenant(), current_company(), $1, $2, $3, $4, $5, $6, $7, $8, $9, current_app_user()) RETURNING id`,
      [number, o.customerId, o.warehouseId, o.orderDate, o.narration, o.priceListId, o.totals.net, o.totals.tax, o.totals.gross]))).rows[0]!;
    await writeOrderLines(w.c, r.id, o);
    const overrides = o.lines.filter((l) => l.priceOverrideReason).map((l) => ({ variantId: l.variantId, listPrice: l.listPrice, unitPrice: l.unitPrice, reason: l.priceOverrideReason }));
    await core.audit(w.c, req, 'sales-order.create', `sales-order:${r.id}`, { number, lines: o.lines.length, gross: o.totals.gross, priceOverrides: overrides });
    reply.code(201);
    return { id: r.id, number, state: 'draft', totals: o.totals, lines: o.lines.map((l, i) => ({ lineNo: i + 1, unitPrice: l.unitPrice, listPrice: l.listPrice, net: l.net, tax: l.tax })) };
  }));

  app.put('/api/v1/sales/orders/:id', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('sales.sales-orders.manage');
    const id = idParam(req); const version = ifMatch(req);
    const o = await parseOrder(w, body(req));
    const r = await db(() => w.c.query<{ version: number }>(
      `UPDATE sales_orders SET customer_id = $3, warehouse_id = $4, order_date = $5, narration = $6, price_list_id = $7, net_total = $8, tax_total = $9, gross_total = $10
        WHERE id = $1 AND version = $2 RETURNING version`,
      [id, version, o.customerId, o.warehouseId, o.orderDate, o.narration, o.priceListId, o.totals.net, o.totals.tax, o.totals.gross]));
    if (!r.rowCount) {
      if (!(await w.c.query('SELECT 1 FROM sales_orders WHERE id = $1', [id])).rowCount) throw notFound();
      throw stale();
    }
    await db(() => w.c.query('DELETE FROM sales_order_lines WHERE order_id = $1', [id]));
    await writeOrderLines(w.c, id, o);
    await core.audit(w.c, req, 'sales-order.update', `sales-order:${id}`, { lines: o.lines.length, gross: o.totals.gross });
    reply.header('etag', `"${r.rows[0]!.version}"`);
    return { id, version: r.rows[0]!.version, totals: o.totals };
  }));

  app.delete('/api/v1/sales/orders/:id', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('sales.sales-orders.manage');
    const id = idParam(req);
    if (!(await w.c.query('SELECT 1 FROM sales_orders WHERE id = $1', [id])).rowCount) throw notFound();
    await db(() => w.c.query('DELETE FROM sales_order_lines WHERE order_id = $1', [id]));
    await db(() => w.c.query('DELETE FROM sales_orders WHERE id = $1', [id]));
    await core.audit(w.c, req, 'sales-order.delete', `sales-order:${id}`);
    reply.code(204);
  }));

  app.post('/api/v1/sales/orders/:id/actions/approve', async (req) => core.inWorkspace(req, async (w) => {
    w.require('sales.sales-orders.approve');
    const id = idParam(req);
    const o = (await w.c.query<{ state: string; created_by: string; customer_id: string; warehouse_id: string; number: string; gross_total: string }>(
      'SELECT state, created_by, customer_id, warehouse_id, number, gross_total::text FROM sales_orders WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!o) throw notFound();
    if (o.state !== 'draft') throw domain('order_not_draft', 'Only a draft order can be approved');
    if (o.created_by === w.scope.userId) throw domain('self_approval', 'You cannot approve an order you created');
    // credit check, serialized per customer: concurrent approvals for one customer cannot both use the same headroom
    await w.c.query('SELECT 1 FROM party_companies WHERE company_id = current_company() AND party_id = $1 FOR UPDATE', [o.customer_id]);
    const customer = await tradeParty(w.c, o.customer_id, 'customer', 'customerId');
    const e = await creditExposure(w.c, customer.id, id, o.gross_total);
    if (customer.credit_limit !== null && toUnits(e.exposure, 4) > toUnits(customer.credit_limit, 4)) {
      // recorded after the rollback, in its own transaction
      const refused = domain('credit_limit_exceeded', `Credit limit ${customer.credit_limit} would be exceeded`,
        `receivable ${e.ar} + open orders ${e.open_orders} + this order ${o.gross_total} = ${e.exposure}`);
      refused.audit = { action: 'sales-order.credit-refused', target: `sales-order:${id}`, outcome: 'failure',
        detail: { number: o.number, creditLimit: customer.credit_limit, exposure: e.exposure } };
      throw refused;
    }
    // reserve every line in the order's warehouse; one shortage refuses the approval (nothing is reserved)
    const lines = (await w.c.query<{ line_no: number; variant_id: string; quantity: string }>(
      'SELECT line_no, variant_id, quantity::text FROM sales_order_lines WHERE order_id = $1 ORDER BY line_no', [id])).rows;
    const reservations = [];
    for (const l of lines) {
      const rid = (await db(() => w.c.query<{ id: string }>('SELECT stock_reserve($1, $2, $3, $4, $5, NULL, $6) AS id',
        [o.warehouse_id, l.variant_id, l.quantity, 'sales_order', reservationRef(o.number, l.line_no), `Sales order ${o.number}`]))).rows[0]!.id;
      reservations.push(rid);
    }
    await db(() => w.c.query(
      "UPDATE sales_orders SET state = 'approved', approved_by = current_app_user(), approved_at = now(), credit_limit = $2, credit_exposure = $3 WHERE id = $1",
      [id, customer.credit_limit, customer.credit_limit === null ? null : e.exposure]));
    await core.audit(w.c, req, 'sales-order.approve', `sales-order:${id}`, { number: o.number, gross: o.gross_total, creditLimit: customer.credit_limit, exposure: e.exposure, reservations });
    await core.emit(w.c, 'sales.order.approved', { orderId: id, number: o.number });
    return { id, state: 'approved', creditLimit: customer.credit_limit, exposure: e.exposure, reservations: reservations.length };
  }));

  for (const action of ['cancel', 'close'] as const) {
    app.post(`/api/v1/sales/orders/:id/actions/${action}`, async (req) => core.inWorkspace(req, async (w) => {
      w.require('sales.sales-orders.manage');
      const id = idParam(req);
      const reason = str(body(req).reason, 'reason', { min: 3, max: 300 });
      const o = (await w.c.query<{ state: string; number: string }>('SELECT state, number FROM sales_orders WHERE id = $1 FOR UPDATE', [id])).rows[0];
      if (!o) throw notFound();
      const lines = (await w.c.query<{ line_no: number; shipped: string }>(
        'SELECT line_no, so_line_shipped(id)::text AS shipped FROM (SELECT id, line_no FROM sales_order_lines WHERE order_id = $1 ORDER BY line_no FOR UPDATE) l', [id])).rows;
      const shipped = lines.some((l) => !isZero(l.shipped));
      if (action === 'cancel' && !(o.state === 'draft' || (o.state === 'approved' && !shipped))) {
        throw domain('order_not_cancellable', shipped ? 'Goods were delivered on this order; close it instead' : 'This order is already closed or cancelled');
      }
      if (action === 'close' && !(o.state === 'approved' && shipped)) throw domain('order_not_closable', 'Only an approved order with deliveries can be closed; cancel it otherwise');
      let released = 0;
      for (const l of lines) if (await releaseReservation(w.c, reservationRef(o.number, l.line_no), `Order ${action === 'cancel' ? 'cancelled' : 'closed'}: ${reason}`.slice(0, 300))) released++;
      const state = action === 'cancel' ? 'cancelled' : 'closed';
      await db(() => w.c.query('UPDATE sales_orders SET state = $2, closed_by = current_app_user(), closed_at = now(), close_reason = $3 WHERE id = $1', [id, state, reason]));
      await core.audit(w.c, req, `sales-order.${action}`, `sales-order:${id}`, { number: o.number, reason, releasedReservations: released });
      return { id, state, releasedReservations: released };
    }));
  }

  // ---- deliveries -----------------------------------------------------------------------------------
  app.post('/api/v1/sales/orders/:id/actions/deliver', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('sales.delivery-orders.manage');
    const orderId = idParam(req);
    const key = idemKey(req.headers['idempotency-key']);
    const prior = await priorByKey(w.c, 'deliveries', key);
    if (prior) { reply.code(200); return { ...prior, replay: true }; }
    const b = body(req);
    const o = (await w.c.query<{ state: string; customer_id: string; warehouse_id: string; number: string }>(
      'SELECT state, customer_id, warehouse_id, number FROM sales_orders WHERE id = $1 FOR SHARE', [orderId])).rows[0];
    if (!o) throw notFound();
    if (o.state !== 'approved') throw domain('sales_order_not_open', 'Goods can be delivered only against an approved, open sales order');
    const on = date(b.date, 'date');
    const lines = [];
    for (const [i, l] of parseRefLines(b.lines, 'orderLineId').entries()) {
      const ol = (await w.c.query<{ variant_id: string; order_id: string; line_no: number }>('SELECT variant_id, order_id, line_no FROM sales_order_lines WHERE id = $1', [l.ref])).rows[0];
      if (!ol || ol.order_id !== orderId) throw domain('invalid_reference', 'Order line not found on this order', `lines[${i}].orderLineId`);
      const item = await tradeItem(w.c, ol.variant_id, 'sale', `lines[${i}]`);
      if (!item.cogsAccount) throw domain('cogs_account_missing', `Set the cost of goods sold account of ${item.sku} for this company first`);
      lines.push({ orderLineId: l.ref, lineNo: ol.line_no, variantId: ol.variant_id, quantity: l.quantity, cogs: item.cogsAccount });
    }
    const number = await nextNumber(w.c, 'DLV');
    const narration = optStr(b.narration, 'narration', { max: 500 }) ?? `Delivery on ${o.number}`;
    const r = (await db(() => w.c.query<{ id: string }>(
      `INSERT INTO deliveries (tenant_id, company_id, number, order_id, customer_id, warehouse_id, delivery_date, narration, idempotency_key, created_by)
       VALUES (current_tenant(), current_company(), $1, $2, $3, $4, $5, $6, $7, current_app_user()) RETURNING id`,
      [number, orderId, o.customer_id, o.warehouse_id, on, narration, key]))).rows[0]!;
    for (const [i, l] of lines.entries()) {
      await db(() => w.c.query(
        `INSERT INTO delivery_lines (tenant_id, company_id, delivery_id, line_no, order_line_id, variant_id, quantity)
         VALUES (current_tenant(), current_company(), $1, $2, $3, $4, $5)`, [r.id, i + 1, l.orderLineId, l.variantId, l.quantity]));
    }
    // reserved stock cannot be issued: release the line's reservation, issue, then reserve what is still open
    for (const l of lines) await releaseReservation(w.c, reservationRef(o.number, l.lineNo), `Delivered on ${number}`);
    const posted = await postBusinessEvent(core, w.c, req, {
      sourceType: 'sales_shipment', sourceRef: number, date: on, narration, voucherType: 'IV', finance: [],
      stock: lines.map((l) => ({ warehouseId: o.warehouse_id, variantId: l.variantId, quantity: `-${l.quantity}`, unitCost: null, returnsLineId: null, offsetAccountId: l.cogs })),
    });
    for (const l of lines) {
      const open = (await w.c.query<{ q: string }>('SELECT (quantity - so_line_shipped(id))::text AS q FROM sales_order_lines WHERE id = $1', [l.orderLineId])).rows[0]!.q;
      if (toUnits(open, 6) > 0n) {
        await db(() => w.c.query('SELECT stock_reserve($1, $2, $3, $4, $5, NULL, $6)',
          [o.warehouse_id, l.variantId, open, 'sales_order', reservationRef(o.number, l.lineNo), `Sales order ${o.number} (open after ${number})`]));
      }
    }
    await linkPosting(w.c, 'deliveries', r.id, posted.postingId, 'delivery_lines', 'delivery_id', posted.lines);
    await core.audit(w.c, req, 'delivery.post', `delivery:${r.id}`, { number, orderId, cost: posted.stockValue, voucherNo: posted.voucherNo });
    await core.emit(w.c, 'sales.fulfilled', { deliveryId: r.id, number, orderId, postingId: posted.postingId });
    reply.code(201);
    return { id: r.id, number, replay: false, postingId: posted.postingId, journalId: posted.journalId, voucherNo: posted.voucherNo, cost: posted.stockValue };
  }));

  app.get('/api/v1/sales/deliveries', async (req) => core.inWorkspace(req, async (w) => {
    w.require('sales.delivery-orders.read');
    const q = query(req);
    const { limit, offset } = paging(q);
    const rows = (await w.c.query(
      `SELECT d.id, d.number, d.delivery_date AS date, o.number AS "orderNumber", p.code AS "customerCode", p.name AS "customerName", wh.code AS "warehouseCode",
              ${DOC_STATE} AS state, bp.stock_value::text AS cost, j.voucher_no AS "voucherNo", count(*) OVER () AS total
         FROM deliveries d JOIN sales_orders o ON o.tenant_id = d.tenant_id AND o.id = d.order_id
         JOIN parties p ON p.tenant_id = d.tenant_id AND p.id = d.customer_id JOIN warehouses wh ON wh.tenant_id = d.tenant_id AND wh.id = d.warehouse_id
         JOIN business_postings bp ON bp.tenant_id = d.tenant_id AND bp.id = d.posting_id LEFT JOIN journals j ON j.tenant_id = bp.tenant_id AND j.id = bp.journal_id
        WHERE ($1::uuid IS NULL OR d.customer_id = $1) AND ($2::text IS NULL OR d.number ILIKE $2 OR o.number ILIKE $2 OR p.name ILIKE $2)
        ORDER BY d.delivery_date DESC, d.number DESC LIMIT $3 OFFSET $4`, [optUuid(q.customerId, 'customerId'), search(q), limit, offset])).rows;
    return { items: rows.map(({ total: _t, ...r }) => r), total: Number(rows[0]?.total ?? 0), limit, offset };
  }));

  app.get('/api/v1/sales/deliveries/:id', async (req) => core.inWorkspace(req, async (w) => {
    w.require('sales.delivery-orders.read');
    const id = idParam(req);
    const d = (await w.c.query(
      `SELECT d.id, d.number, d.order_id AS "orderId", o.number AS "orderNumber", d.customer_id AS "customerId", p.code AS "customerCode", p.name AS "customerName",
              wh.code AS "warehouseCode", d.delivery_date AS date, d.narration, ${DOC_STATE} AS state, bp.stock_value::text AS cost, bp.journal_id AS "journalId",
              j.voucher_no AS "voucherNo", u.display_name AS "createdBy", d.created_at AS "createdAt"
         FROM deliveries d JOIN sales_orders o ON o.tenant_id = d.tenant_id AND o.id = d.order_id
         JOIN parties p ON p.tenant_id = d.tenant_id AND p.id = d.customer_id JOIN warehouses wh ON wh.tenant_id = d.tenant_id AND wh.id = d.warehouse_id
         JOIN business_postings bp ON bp.tenant_id = d.tenant_id AND bp.id = d.posting_id LEFT JOIN journals j ON j.tenant_id = bp.tenant_id AND j.id = bp.journal_id
         LEFT JOIN users u ON u.id = d.created_by WHERE d.id = $1`, [id])).rows[0];
    if (!d) throw notFound();
    return { ...d, lines: (await w.c.query(DLV_LINES, [id])).rows,
      can: { invoice: w.can('invoicing.sales-invoices.manage'), return: w.can('sales.returns.manage') } };
  }));

  /** Delivered lines that can still be invoiced (for the invoice form). */
  app.get('/api/v1/sales/invoiceable', async (req) => core.inWorkspace(req, async (w) => {
    if (!w.can('invoicing.sales-invoices.manage') && !w.can('sales.returns.manage')) w.require('invoicing.sales-invoices.read');
    const q = query(req);
    const rows = (await w.c.query(
      `SELECT dl.id AS "deliveryLineId", d.number AS "deliveryNumber", d.delivery_date AS date, o.number AS "orderNumber", p.id AS "customerId", p.code AS "customerCode",
              v.sku, v.name, trim_scale(dl.quantity)::text AS delivered, ol.unit_price::text AS "unitPrice", trim_scale(dlv_line_invoiced(dl.id))::text AS invoiced,
              trim_scale((dlv_line_returned(dl.id)).returned)::text AS returned,
              trim_scale(dl.quantity - dlv_line_invoiced(dl.id) - ((dlv_line_returned(dl.id)).returned - (dlv_line_returned(dl.id)).credited))::text AS "openToInvoice"
         FROM delivery_lines dl JOIN deliveries d ON d.tenant_id = dl.tenant_id AND d.id = dl.delivery_id
         JOIN business_postings bp ON bp.tenant_id = d.tenant_id AND bp.id = d.posting_id AND bp.state = 'posted'
         JOIN sales_order_lines ol ON ol.tenant_id = dl.tenant_id AND ol.id = dl.order_line_id JOIN sales_orders o ON o.tenant_id = ol.tenant_id AND o.id = ol.order_id
         JOIN parties p ON p.tenant_id = d.tenant_id AND p.id = d.customer_id JOIN product_variants v ON v.tenant_id = dl.tenant_id AND v.id = dl.variant_id
        WHERE ($1::uuid IS NULL OR d.customer_id = $1)
          AND ($2 = 'all' OR dl.quantity - dlv_line_invoiced(dl.id) - ((dlv_line_returned(dl.id)).returned - (dlv_line_returned(dl.id)).credited) > 0)
        ORDER BY d.delivery_date, d.number, dl.line_no LIMIT 500`,
      [optUuid(q.customerId, 'customerId'), oneOf(q.show, ['open', 'all'], 'show', 'open')])).rows;
    return { items: rows };
  }));

  // ---- sales invoices -------------------------------------------------------------------------------
  app.post('/api/v1/sales/invoices', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('invoicing.sales-invoices.manage');
    const key = idemKey(req.headers['idempotency-key']);
    const prior = await priorByKey(w.c, 'sales_invoices', key);
    if (prior) { reply.code(200); return { ...prior, replay: true }; }
    const b = body(req);
    const customer = await tradeParty(w.c, uuid(b.customerId, 'customerId'), 'customer', 'customerId');
    const on = date(b.date, 'date');
    const s = await tradeSettings(w.c);
    const decimals = await currencyDecimals(w.c);
    const refs = parseRefLines(b.lines, 'deliveryLineId');
    await w.c.query('SELECT 1 FROM delivery_lines WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [refs.map((r) => r.ref)]);
    const lines = [];
    for (const [i, l] of refs.entries()) {
      const dl = (await w.c.query<{ variant_id: string; unit_price: string }>(
        `SELECT dl.variant_id, ol.unit_price::text FROM delivery_lines dl JOIN sales_order_lines ol ON ol.tenant_id = dl.tenant_id AND ol.id = dl.order_line_id WHERE dl.id = $1`,
        [l.ref])).rows[0];
      if (!dl) throw domain('invalid_reference', 'Delivery line not found', `lines[${i}].deliveryLineId`);
      const item = await tradeItem(w.c, dl.variant_id, 'sale', `lines[${i}]`);
      if (!item.incomeAccount) throw domain('income_account_missing', `Set the income account of ${item.sku} for this company first`);
      const rate = await taxRate(w.c, item.taxCodeId, on);
      lines.push({ deliveryLineId: l.ref, variantId: dl.variant_id, sku: item.sku, income: item.incomeAccount, quantity: l.quantity, unitPrice: dl.unit_price,
        taxCodeId: item.taxCodeId, rate, ...lineAmounts(l.quantity, dl.unit_price, rate, decimals) });
    }
    const totals = { net: sumMoney(lines.map((l) => l.net), decimals), tax: sumMoney(lines.map((l) => l.tax), decimals), gross: sumMoney(lines.map((l) => l.gross), decimals) };
    if (toUnits(totals.gross, decimals) === 0n) throw domain('zero_invoice', 'An invoice must have a value');
    const number = await nextNumber(w.c, 'INV');
    const narration = optStr(b.narration, 'narration', { max: 500 }) ?? `Invoice to ${customer.code}`;
    const dueDate = addDays(on, customer.payment_terms_days);
    const r = (await db(() => w.c.query<{ id: string }>(
      `INSERT INTO sales_invoices (tenant_id, company_id, number, customer_id, invoice_date, due_date, narration, net_total, tax_total, gross_total, idempotency_key, created_by)
       VALUES (current_tenant(), current_company(), $1, $2, $3, $4, $5, $6, $7, $8, $9, current_app_user()) RETURNING id`,
      [number, customer.id, on, dueDate, narration, totals.net, totals.tax, totals.gross, key]))).rows[0]!;
    for (const [i, l] of lines.entries()) {
      await db(() => w.c.query(
        `INSERT INTO sales_invoice_lines (tenant_id, company_id, invoice_id, line_no, delivery_line_id, variant_id, quantity, unit_price, tax_code_id, tax_rate, net, tax, gross)
         VALUES (current_tenant(), current_company(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [r.id, i + 1, l.deliveryLineId, l.variantId, l.quantity, l.unitPrice, l.taxCodeId, l.rate, l.net, l.tax, l.gross]));
    }
    const finance: FinancePostingLine[] = [{ accountId: customer.controlAccount, partyId: customer.id, debit: totals.gross, credit: '0', description: `${number} ${customer.code}` }];
    for (const [i, l] of lines.entries()) {
      if (toUnits(l.net, decimals) !== 0n) finance.push({ accountId: l.income, partyId: null, debit: '0', credit: l.net, description: `${number} line ${i + 1} ${l.sku}` });
    }
    if (toUnits(totals.tax, decimals) !== 0n) finance.push({ accountId: need(s.outputTax, 'output VAT'), partyId: null, debit: '0', credit: totals.tax, description: `${number} output VAT` });
    const posted = await postBusinessEvent(core, w.c, req, { sourceType: 'sales_invoice', sourceRef: number, date: on, narration, voucherType: 'SI', stock: [], finance });
    await linkPosting(w.c, 'sales_invoices', r.id, posted.postingId, null, 'invoice_id', []);
    await core.audit(w.c, req, 'sales-invoice.post', `sales-invoice:${r.id}`, { number, gross: totals.gross, voucherNo: posted.voucherNo });
    await core.emit(w.c, 'invoice.posted', { kind: 'sales_invoice', invoiceId: r.id, number, journalId: posted.journalId, total: totals.gross });
    reply.code(201);
    return { id: r.id, number, replay: false, dueDate, totals, postingId: posted.postingId, journalId: posted.journalId, voucherNo: posted.voucherNo };
  }));

  app.get('/api/v1/sales/invoices', async (req) => core.inWorkspace(req, async (w) => {
    w.require('invoicing.sales-invoices.read');
    const q = query(req);
    const { limit, offset } = paging(q);
    const rows = (await w.c.query(
      `SELECT i.id, i.number, i.invoice_date AS date, i.due_date AS "dueDate", p.code AS "customerCode", p.name AS "customerName",
              i.net_total::text AS "netTotal", i.tax_total::text AS "taxTotal", i.gross_total::text AS "grossTotal", ${DOC_STATE} AS state, j.voucher_no AS "voucherNo",
              count(*) OVER () AS total
         FROM sales_invoices i JOIN parties p ON p.tenant_id = i.tenant_id AND p.id = i.customer_id
         JOIN business_postings bp ON bp.tenant_id = i.tenant_id AND bp.id = i.posting_id LEFT JOIN journals j ON j.tenant_id = bp.tenant_id AND j.id = bp.journal_id
        WHERE ($1::text IS NULL OR i.number ILIKE $1 OR p.name ILIKE $1)
        ORDER BY i.invoice_date DESC, i.number DESC LIMIT $2 OFFSET $3`, [search(q), limit, offset])).rows;
    return { items: rows.map(({ total: _t, ...r }) => r), total: Number(rows[0]?.total ?? 0), limit, offset, can: { create: w.can('invoicing.sales-invoices.manage') } };
  }));

  app.get('/api/v1/sales/invoices/:id', async (req) => core.inWorkspace(req, async (w) => {
    w.require('invoicing.sales-invoices.read');
    const id = idParam(req);
    const i = (await w.c.query(
      `SELECT i.id, i.number, i.customer_id AS "customerId", p.code AS "customerCode", p.name AS "customerName", i.invoice_date AS date, i.due_date AS "dueDate", i.narration,
              i.net_total::text AS "netTotal", i.tax_total::text AS "taxTotal", i.gross_total::text AS "grossTotal", ${DOC_STATE} AS state, bp.id AS "postingId",
              bp.journal_id AS "journalId", j.voucher_no AS "voucherNo", bp.reversal_journal_id AS "reversalJournalId", rj.voucher_no AS "reversalVoucherNo",
              bp.reversal_reason AS "reversalReason", u.display_name AS "createdBy", i.created_at AS "createdAt"
         FROM sales_invoices i JOIN parties p ON p.tenant_id = i.tenant_id AND p.id = i.customer_id
         JOIN business_postings bp ON bp.tenant_id = i.tenant_id AND bp.id = i.posting_id LEFT JOIN journals j ON j.tenant_id = bp.tenant_id AND j.id = bp.journal_id
         LEFT JOIN journals rj ON rj.tenant_id = bp.tenant_id AND rj.id = bp.reversal_journal_id LEFT JOIN users u ON u.id = i.created_by WHERE i.id = $1`, [id])).rows[0];
    if (!i) throw notFound();
    const lines = (await w.c.query(
      `SELECT l.line_no AS "lineNo", l.delivery_line_id AS "deliveryLineId", d.number AS "deliveryNumber", o.number AS "orderNumber", v.sku, v.name,
              trim_scale(l.quantity)::text AS quantity, l.unit_price::text AS "unitPrice", trim_scale(l.tax_rate)::text AS "taxRate", l.net::text AS net, l.tax::text AS tax, l.gross::text AS gross
         FROM sales_invoice_lines l JOIN delivery_lines dl ON dl.tenant_id = l.tenant_id AND dl.id = l.delivery_line_id
         JOIN deliveries d ON d.tenant_id = dl.tenant_id AND d.id = dl.delivery_id JOIN sales_orders o ON o.tenant_id = d.tenant_id AND o.id = d.order_id
         JOIN product_variants v ON v.tenant_id = l.tenant_id AND v.id = l.variant_id WHERE l.invoice_id = $1 ORDER BY l.line_no`, [id])).rows;
    return { ...i, lines, history: await history(w, `sales-invoice:${id}`), can: { reverse: i.state === 'posted' && w.can('invoicing.sales-invoices.reverse') } };
  }));

  app.post('/api/v1/sales/invoices/:id/actions/reverse', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('invoicing.sales-invoices.reverse');
    const id = idParam(req);
    const b = body(req);
    const reason = str(b.reason, 'reason', { min: 3, max: 300 });
    const on = optDate(b.date, 'date');
    const inv = (await w.c.query<{ posting_id: string; number: string }>('SELECT posting_id, number FROM sales_invoices WHERE id = $1', [id])).rows[0];
    if (!inv) throw notFound();
    const r = await reverseOrRequestBusinessPosting(core, w.c, req, inv.posting_id, on, reason);
    await core.audit(w.c, req, r.state === 'reversed' ? 'sales-invoice.reverse' : 'sales-invoice.reverse-requested', `sales-invoice:${id}`, { number: inv.number, reason });
    if (r.state === 'pending_approval') reply.code(202);
    return { id, ...r };
  }));

  // ---- sales returns --------------------------------------------------------------------------------
  app.post('/api/v1/sales/returns', async (req, reply) => core.inWorkspace(req, async (w) => {
    w.require('sales.returns.manage');
    const key = idemKey(req.headers['idempotency-key']);
    const prior = await priorByKey(w.c, 'sales_returns', key);
    if (prior) { reply.code(200); return { ...prior, replay: true }; }
    const b = body(req);
    const customer = await tradeParty(w.c, uuid(b.customerId, 'customerId'), 'customer', 'customerId');
    const on = date(b.date, 'date');
    const reason = str(b.reason, 'reason', { min: 3, max: 300 });
    const s = await tradeSettings(w.c);
    const decimals = await currencyDecimals(w.c);
    const refs = parseRefLines(b.lines, 'deliveryLineId');
    // lock the delivery lines in id order (the same order the invoice reversal guard uses)
    await w.c.query('SELECT 1 FROM delivery_lines WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [refs.map((r) => r.ref)]);
    const lines = [];
    for (const [i, l] of refs.entries()) {
      const dl = (await w.c.query<{ variant_id: string; unit_price: string; warehouse_id: string; posting_line_id: string; offset: string; invoiced: string; credited: string; last_rate: string | null }>(
        `SELECT dl.variant_id, ol.unit_price::text, d.warehouse_id, dl.posting_line_id, bl.offset_account_id AS offset,
                dlv_line_invoiced(dl.id)::text AS invoiced, (dlv_line_returned(dl.id)).credited::text AS credited,
                (SELECT il.tax_rate::text FROM sales_invoice_lines il JOIN sales_invoices si ON si.tenant_id = il.tenant_id AND si.id = il.invoice_id
                  WHERE il.delivery_line_id = dl.id AND trade_live(si.posting_id) ORDER BY si.invoice_date DESC, si.number DESC LIMIT 1) AS last_rate
           FROM delivery_lines dl JOIN deliveries d ON d.tenant_id = dl.tenant_id AND d.id = dl.delivery_id
           JOIN sales_order_lines ol ON ol.tenant_id = dl.tenant_id AND ol.id = dl.order_line_id
           JOIN business_posting_lines bl ON bl.tenant_id = dl.tenant_id AND bl.id = dl.posting_line_id WHERE dl.id = $1`, [l.ref])).rows[0];
      if (!dl) throw domain('invalid_reference', 'Delivery line not found', `lines[${i}].deliveryLineId`);
      const item = await tradeItem(w.c, dl.variant_id, 'sale', `lines[${i}]`);
      const open = subQty(dl.invoiced, dl.credited);
      const credited = toUnits(open, 6) > 0n ? minQty(l.quantity, open) : '0';
      if (!isZero(credited) && !item.incomeAccount) throw domain('income_account_missing', `Set the income account of ${item.sku} for this company first`);
      const rate = dl.last_rate ?? '0';
      lines.push({ deliveryLineId: l.ref, variantId: dl.variant_id, sku: item.sku, income: item.incomeAccount, warehouseId: dl.warehouse_id, issueLine: dl.posting_line_id,
        offset: dl.offset, quantity: l.quantity, credited, unitPrice: dl.unit_price, rate, ...lineAmounts(credited, dl.unit_price, rate, decimals) });
    }
    const totals = { net: sumMoney(lines.map((l) => l.net), decimals), tax: sumMoney(lines.map((l) => l.tax), decimals), gross: sumMoney(lines.map((l) => l.gross), decimals) };
    const number = await nextNumber(w.c, 'SRT');
    const r = (await db(() => w.c.query<{ id: string }>(
      `INSERT INTO sales_returns (tenant_id, company_id, number, customer_id, return_date, reason, net_total, tax_total, gross_total, idempotency_key, created_by)
       VALUES (current_tenant(), current_company(), $1, $2, $3, $4, $5, $6, $7, $8, current_app_user()) RETURNING id`,
      [number, customer.id, on, reason, totals.net, totals.tax, totals.gross, key]))).rows[0]!;
    for (const [i, l] of lines.entries()) {
      await db(() => w.c.query(
        `INSERT INTO sales_return_lines (tenant_id, company_id, return_id, line_no, delivery_line_id, variant_id, quantity, credited_quantity, unit_price, tax_rate, net, tax, gross)
         VALUES (current_tenant(), current_company(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [r.id, i + 1, l.deliveryLineId, l.variantId, l.quantity, l.credited, l.unitPrice, l.rate, l.net, l.tax, l.gross]));
    }
    const finance: FinancePostingLine[] = [];
    if (toUnits(totals.gross, decimals) !== 0n) {
      for (const [i, l] of lines.entries()) {
        if (toUnits(l.net, decimals) !== 0n) finance.push({ accountId: l.income!, partyId: null, debit: l.net, credit: '0', description: `${number} line ${i + 1} ${l.sku}` });
      }
      if (toUnits(totals.tax, decimals) !== 0n) finance.push({ accountId: need(s.outputTax, 'output VAT'), partyId: null, debit: totals.tax, credit: '0', description: `${number} output VAT` });
      finance.push({ accountId: customer.controlAccount, partyId: customer.id, debit: '0', credit: totals.gross, description: `${number} credit note` });
    }
    // accepted goods come back at the cost of the delivery they return (never more than delivered)
    const posted = await postBusinessEvent(core, w.c, req, {
      sourceType: 'sales_return', sourceRef: number, date: on, narration: `Return from ${customer.code}: ${reason}`.slice(0, 500), voucherType: 'SI', finance,
      stock: lines.map((l) => ({ warehouseId: l.warehouseId, variantId: l.variantId, quantity: l.quantity, unitCost: null, returnsLineId: l.issueLine, offsetAccountId: l.offset })),
    });
    await linkPosting(w.c, 'sales_returns', r.id, posted.postingId, 'sales_return_lines', 'return_id', posted.lines);
    await core.audit(w.c, req, 'sales-return.post', `sales-return:${r.id}`, { number, creditNote: totals.gross, stockValue: posted.stockValue, voucherNo: posted.voucherNo });
    await core.emit(w.c, 'sales.returned', { returnId: r.id, number, postingId: posted.postingId });
    reply.code(201);
    return { id: r.id, number, replay: false, creditNote: totals, stockValue: posted.stockValue, postingId: posted.postingId, journalId: posted.journalId, voucherNo: posted.voucherNo };
  }));

  app.get('/api/v1/sales/returns', async (req) => core.inWorkspace(req, async (w) => {
    w.require('sales.returns.read');
    const q = query(req);
    const { limit, offset } = paging(q);
    const rows = (await w.c.query(
      `SELECT r.id, r.number, r.return_date AS date, r.reason, p.code AS "customerCode", p.name AS "customerName", r.gross_total::text AS "creditNote",
              bp.stock_value::text AS "stockValue", ${DOC_STATE} AS state, j.voucher_no AS "voucherNo", count(*) OVER () AS total
         FROM sales_returns r JOIN parties p ON p.tenant_id = r.tenant_id AND p.id = r.customer_id
         JOIN business_postings bp ON bp.tenant_id = r.tenant_id AND bp.id = r.posting_id LEFT JOIN journals j ON j.tenant_id = bp.tenant_id AND j.id = bp.journal_id
        WHERE ($1::text IS NULL OR r.number ILIKE $1 OR p.name ILIKE $1 OR r.reason ILIKE $1)
        ORDER BY r.return_date DESC, r.number DESC LIMIT $2 OFFSET $3`, [search(q), limit, offset])).rows;
    return { items: rows.map(({ total: _t, ...r }) => r), total: Number(rows[0]?.total ?? 0), limit, offset, can: { create: w.can('sales.returns.manage') } };
  }));

  app.get('/api/v1/sales/returns/:id', async (req) => core.inWorkspace(req, async (w) => {
    w.require('sales.returns.read');
    const id = idParam(req);
    const r = (await w.c.query(
      `SELECT r.id, r.number, r.return_date AS date, r.reason, r.customer_id AS "customerId", p.code AS "customerCode", p.name AS "customerName",
              r.net_total::text AS "netTotal", r.tax_total::text AS "taxTotal", r.gross_total::text AS "grossTotal", bp.stock_value::text AS "stockValue",
              ${DOC_STATE} AS state, bp.journal_id AS "journalId", j.voucher_no AS "voucherNo", u.display_name AS "createdBy", r.created_at AS "createdAt"
         FROM sales_returns r JOIN parties p ON p.tenant_id = r.tenant_id AND p.id = r.customer_id
         JOIN business_postings bp ON bp.tenant_id = r.tenant_id AND bp.id = r.posting_id LEFT JOIN journals j ON j.tenant_id = bp.tenant_id AND j.id = bp.journal_id
         LEFT JOIN users u ON u.id = r.created_by WHERE r.id = $1`, [id])).rows[0];
    if (!r) throw notFound();
    const lines = (await w.c.query(
      `SELECT l.line_no AS "lineNo", d.number AS "deliveryNumber", v.sku, v.name, trim_scale(l.quantity)::text AS quantity, trim_scale(l.credited_quantity)::text AS "creditedQuantity",
              l.unit_price::text AS "unitPrice", l.net::text AS net, l.tax::text AS tax, l.gross::text AS gross, bl.value::text AS "stockValue"
         FROM sales_return_lines l JOIN delivery_lines dl ON dl.tenant_id = l.tenant_id AND dl.id = l.delivery_line_id
         JOIN deliveries d ON d.tenant_id = dl.tenant_id AND d.id = dl.delivery_id JOIN product_variants v ON v.tenant_id = l.tenant_id AND v.id = l.variant_id
         LEFT JOIN business_posting_lines bl ON bl.tenant_id = l.tenant_id AND bl.id = l.posting_line_id WHERE l.return_id = $1 ORDER BY l.line_no`, [id])).rows;
    return { ...r, lines };
  }));

  app.get('/api/v1/sales/orders/:id/history', async (req) => core.inWorkspace(req, async (w) => {
    w.require('sales.sales-orders.read');
    return { items: await history(w, `sales-order:${idParam(req)}`) };
  }));
}
