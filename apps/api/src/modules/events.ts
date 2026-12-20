// Event handlers run by the job engine (topic "x" arrives as job kind "event:x").
import type { Core } from '../core/core.ts';
import { registerJob } from './jobs/engine.ts';
import { executeApproved } from './approvals/engine.ts';
import { registerLedgerExecutor } from './ledger/engine.ts';
import { registerInventoryExecutor } from './inventory/engine.ts';
import { registerPostingExecutor } from './posting/engine.ts';
import { registerPurchaseGuards } from './trade/purchase.ts';
import { registerSalesGuards } from './trade/sales.ts';

export function registerEventHandlers(core: Core) {
  registerLedgerExecutor(core);
  registerInventoryExecutor(core);
  registerPostingExecutor(core);
  registerPurchaseGuards();
  registerSalesGuards();
  registerJob('event:approval.approved', (c, job) => executeApproved(core, c, String(job.payload.requestId)));
  registerJob('event:invitation.accepted', async (c, job) => {
    const r = await c.query<{ invited_by: string; email: string }>(
      `SELECT invited_by, email FROM invitations WHERE accepted_by = $1 ORDER BY accepted_at DESC LIMIT 1`, [job.payload.userId]);
    const inv = r.rows[0];
    if (inv) await core.notify(c, inv.invited_by, { kind: 'invitation.accepted', title: 'Invitation accepted', body: `${inv.email} joined`, link: '/access/users' });
  });
  // Informational topics: nothing to do yet, but they must not dead-letter.
  for (const t of ['company.settings.updated', 'company.template.applied', 'module.enabled', 'module.disabled',
    'ledger.journal.posted', 'ledger.journal.reversed', 'ledger.period.closed', 'ledger.period.reopened',
    'inventory.adjustment.posted', 'inventory.adjustment.reversed', 'inventory.reserved', 'inventory.released',
    'inventory.transfer.dispatched', 'inventory.transfer.received', 'posting.booked', 'posting.reversed',
    'purchase.order.approved', 'purchase.received', 'purchase.returned', 'invoice.posted', 'sales.order.approved', 'sales.fulfilled', 'sales.returned']) registerJob(`event:${t}`, async () => {});
}
