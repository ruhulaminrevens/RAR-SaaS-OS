// Balance and credit position of the customer or supplier on every voucher entry screen. A crossed credit limit is a
// warning only: nothing here, and nothing on the server, stops the entry (owner decision 2026-12-26).
import { fromUnits, money, toUnits } from '../../lib/decimal.ts';
import { useLoad } from '../../lib/useLoad.ts';

interface Status {
  partyId: string; code: string; name: string; isCustomer: boolean; isSupplier: boolean; currency: string; blocked: boolean; paymentTermsDays: number;
  closingBalance: string; creditLimit: string | null; openOrders: string; creditUsed: string; available: string | null; overLimitBy: string | null;
}
const plus = (a: string, b: string) => fromUnits(toUnits(a, 4) + toUnits(b, 4), 4);
const isZero = (s: string) => toUnits(s, 4) === 0n;
/** Signed balance as accountants read it: Dr = the party owes us, Cr = we owe the party. */
const drCr = (s: string) => (isZero(s) ? money('0') : `${money(s.replace(/^-/, ''))} ${s.startsWith('-') ? 'Cr' : 'Dr'}`);

/**
 * `credit` and `balance` are what this entry adds to the credit used and to the closing balance (negative for money
 * received); leave them out when the entry changes nothing or the amount is not known yet.
 */
export function PartyStatus({ partyId, credit = '0', balance = '0' }: { partyId: string; credit?: string; balance?: string }) {
  // a new party starts empty: figures of the previous one must never stay on screen
  return partyId ? <StatusPanel key={partyId} partyId={partyId} credit={credit} balance={balance} /> : null;
}

function StatusPanel({ partyId, credit, balance }: { partyId: string; credit: string; balance: string }) {
  const { data: s, error } = useLoad<Status>(`/parties/${partyId}/account-status`);
  if (error) return <p className="small muted">Balance and credit limit could not be loaded: {error}</p>;
  if (!s) return <p className="small muted" role="status">Loading balance and credit limit…</p>;
  const usedAfter = plus(s.creditUsed, credit);
  const left = s.creditLimit === null ? null : plus(s.creditLimit, `-${usedAfter}`.replace('--', ''));
  const over = left !== null && left.startsWith('-') && !isZero(left) ? left.slice(1) : null;
  return (
    <div className={over ? 'party-status over' : 'party-status'} role={over ? 'alert' : undefined} aria-label={`Account status ${s.code}`} data-testid="party-status">
      {over && <p><strong>Credit limit crossed by {money(over)} {s.currency}{isZero(credit) ? '' : ' with this entry'}.</strong> This is only a warning; you can continue.</p>}
      <dl>
        <div><dt>Closing balance</dt><dd data-testid="party-balance">{drCr(s.closingBalance)}</dd></div>
        {!isZero(balance) && <div><dt>After this entry</dt><dd>{drCr(plus(s.closingBalance, balance))}</dd></div>}
        {s.isCustomer && <>
          <div><dt>Credit limit</dt><dd>{s.creditLimit === null ? 'No limit' : money(s.creditLimit)}</dd></div>
          <div><dt>Orders not invoiced</dt><dd>{money(s.openOrders)}</dd></div>
          {left !== null && <div><dt>{over ? 'Over the limit' : 'Credit left'}</dt><dd>{money(over ?? left)}</dd></div>}
        </>}
        <div><dt>Payment terms</dt><dd>{s.paymentTermsDays} days</dd></div>
      </dl>
    </div>
  );
}
