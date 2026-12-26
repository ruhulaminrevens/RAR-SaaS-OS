// Balance and credit position of a customer or supplier, shown whenever a voucher is entered for that party.
// Owner decision 2026-12-26: crossing the credit limit is a warning with the figures, never a refusal.
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import type { Core } from '../../core/core.ts';
import { fromUnits, sum, toUnits } from '../../lib/decimal.ts';
import { notFound } from '../../lib/problem.ts';
import { idParam } from '../masterdata/common.ts';

/**
 * Credit used by a customer in base currency: receivable balance in the GL + the not yet invoiced part of other
 * approved, open orders (at their gross/net ratio) + `extra`.
 */
export async function creditExposure(c: pg.PoolClient, customerId: string, exceptOrder: string | null, extra: string) {
  return (await c.query<{ ar: string; open_orders: string; exposure: string }>(
    `WITH ar AS (
       SELECT coalesce(sum(b.debit_base - b.credit_base), 0) AS v FROM party_balances b JOIN accounts a ON a.tenant_id = b.tenant_id AND a.id = b.account_id
        WHERE a.control_kind = 'receivable' AND b.company_id = current_company() AND b.party_id = $1),
     open AS (
       SELECT coalesce(sum(round(greatest(ol.quantity - coalesce(inv.q, 0), 0) * ol.unit_price
                * CASE WHEN o.net_total > 0 THEN o.gross_total / o.net_total ELSE 1 END, 2)), 0) AS v
         FROM sales_orders o JOIN sales_order_lines ol ON ol.tenant_id = o.tenant_id AND ol.order_id = o.id
         LEFT JOIN LATERAL (SELECT sum(dlv_line_invoiced(dl.id)) AS q FROM delivery_lines dl WHERE dl.tenant_id = ol.tenant_id AND dl.order_line_id = ol.id) inv ON true
        WHERE o.company_id = current_company() AND o.customer_id = $1 AND o.state = 'approved' AND ($2::uuid IS NULL OR o.id <> $2))
     SELECT ar.v::text AS ar, open.v::text AS open_orders, (ar.v + open.v + $3::numeric)::text AS exposure FROM ar, open`,
    [customerId, exceptOrder, extra])).rows[0]!;
}

/** What is left of the limit (negative when it is crossed) and by how much it is crossed; null without a limit. */
export function creditRoom(limit: string | null, used: string): { available: string | null; overLimitBy: string | null } {
  if (limit === null) return { available: null, overLimitBy: null };
  const left = toUnits(limit, 4) - toUnits(used, 4);
  return { available: fromUnits(left, 4), overLimitBy: left < 0n ? fromUnits(-left, 4) : null };
}

export async function partyCreditModule(app: FastifyInstance, { core }: { core: Core }) {
  app.get('/api/v1/parties/:id/account-status', async (req) => core.inWorkspace(req, async (w) => {
    // whoever works on vouchers of this party: sales staff for customers, purchase staff for suppliers, accounts for both
    const books = w.can('accounting.journal-vouchers.read');
    const sales = w.can('sales.sales-orders.read');
    const purchase = w.can('purchase.purchase-orders.read');
    if (!books && !sales && !purchase) w.require('accounting.journal-vouchers.read');
    const p = (await w.c.query<{ id: string; code: string; name: string; is_customer: boolean; is_supplier: boolean; credit_limit: string | null; terms: number; blocked: boolean; currency: string }>(
      `SELECT p.id, p.code, p.name, p.is_customer, p.is_supplier, pc.credit_limit::text AS credit_limit, coalesce(pc.payment_terms_days, 0) AS terms,
              coalesce(pc.blocked, false) AS blocked, co.base_currency AS currency
         FROM parties p JOIN companies co ON co.id = current_company()
         LEFT JOIN party_companies pc ON pc.tenant_id = p.tenant_id AND pc.company_id = co.id AND pc.party_id = p.id WHERE p.id = $1`, [idParam(req)])).rows[0];
    if (!p) throw notFound();
    if (!books && !(sales && p.is_customer) && !(purchase && p.is_supplier)) w.require('accounting.journal-vouchers.read');
    const e = await creditExposure(w.c, p.id, null, '0');
    const payable = (await w.c.query<{ v: string }>(
      `SELECT coalesce(sum(b.debit_base - b.credit_base), 0)::text AS v FROM party_balances b JOIN accounts a ON a.tenant_id = b.tenant_id AND a.id = b.account_id
        WHERE a.control_kind = 'payable' AND b.company_id = current_company() AND b.party_id = $1`, [p.id])).rows[0]!.v;
    const limit = p.is_customer ? p.credit_limit : null;
    return {
      partyId: p.id, code: p.code, name: p.name, isCustomer: p.is_customer, isSupplier: p.is_supplier, currency: p.currency, blocked: p.blocked,
      paymentTermsDays: p.terms,
      // debit (+) = the party owes this company, credit (-) = this company owes the party
      closingBalance: sum([e.ar, payable], 4), receivable: sum([e.ar], 4), payable: sum([payable], 4),
      creditLimit: limit, openOrders: sum([e.open_orders], 4), creditUsed: sum([e.exposure], 4), ...creditRoom(limit, e.exposure),
    };
  }));
}
