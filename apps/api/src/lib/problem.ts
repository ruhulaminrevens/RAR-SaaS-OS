/** RFC 9457 style problem error (docs/API_CONTRACTS.md). */
export class Problem extends Error {
  readonly status: number;
  readonly code: string;
  readonly detail?: string;
  readonly errors?: { path: string; code: string; message: string }[];
  /** When set, the denial is written to the audit trail in its own transaction. */
  audit?: { action: string; target: string | null };
  constructor(status: number, code: string, title: string, detail?: string, errors?: Problem['errors']) {
    super(title);
    this.status = status;
    this.code = code;
    this.detail = detail;
    this.errors = errors;
  }
}
export const unauthenticated = () => new Problem(401, 'unauthenticated', 'Sign in required');
export const forbidden = (detail?: string) => new Problem(403, 'forbidden', 'Not allowed', detail);
export const notFound = () => new Problem(404, 'not_found', 'Not found');
export const invalid = (detail: string, errors?: Problem['errors']) => new Problem(400, 'invalid', 'Invalid request', detail, errors);
export const noContext = () => new Problem(409, 'no_context', 'Select a company workspace first');
export const conflict = (code: string, title: string, detail?: string) => new Problem(409, code, title, detail);
export const domain = (code: string, title: string, detail?: string) => new Problem(422, code, title, detail);
export const tooMany = () => new Problem(429, 'rate_limited', 'Too many attempts, try again later');
export const stale = () => new Problem(412, 'stale_version', 'This record changed since you opened it. Reload and try again.');
export const deniedWithAudit = (action: string, target: string | null = null, detail?: string) => {
  const p = forbidden(detail);
  p.audit = { action, target };
  return p;
};

/** Maps database errors raised by our SQL functions/triggers to API problems. */
export function fromDb(e: unknown): Problem | undefined {
  const msg = (e as { message?: string }).message ?? '';
  const map: Record<string, Problem> = {
    SELF_APPROVAL: new Problem(403, 'self_approval', 'You cannot approve your own request'),
    APPROVAL_CLOSED: conflict('approval_closed', 'This request is already decided'),
    APPROVAL_EXPIRED: conflict('approval_expired', 'This request has expired'),
    INVITATION_INVALID: new Problem(400, 'invitation_invalid', 'This invitation link is invalid or expired'),
    INVITATION_EMAIL_MISMATCH: new Problem(403, 'invitation_email_mismatch', 'This invitation was sent to a different email address'),
    USER_EXISTS: conflict('user_exists', 'An account with this email already exists. Sign in to accept.'),
    NOT_A_MEMBER: forbidden('Not a member of this workspace'),
  };
  for (const [k, p] of Object.entries(map)) if (msg.startsWith(k)) return p;
  // S200/S210 engine and guard errors: longest matching prefix wins, the database message is the detail.
  const hit = LEDGER_ERRORS.filter(([k]) => msg === k || msg.startsWith(`${k} `)).sort((a, b) => b[0].length - a[0].length)[0];
  if (hit) return new Problem(hit[1], hit[0].toLowerCase(), hit[2], msg);
  const code = (e as { code?: string }).code;
  if (code === '23505') return conflict('duplicate', 'Already exists');
  if (code === '23P01') return conflict('overlap', 'The dates overlap an existing entry');
  if (code === '23503') return domain('invalid_reference', 'A referenced record does not exist in this company');
  if (code === '23514') return invalid('A value is outside the allowed range');
  return undefined;
}

/** [database error prefix, HTTP status, title] for the ledger and master-data engines (0006/0007). */
const LEDGER_ERRORS: [string, number, string][] = [
  ['JOURNAL_NOT_FOUND', 404, 'Journal not found'],
  ['PERIOD_NOT_FOUND', 404, 'Period not found'],
  ['PERIOD_CLOSED', 422, 'The accounting period for this date is closed'],
  ['NO_OPEN_PERIOD', 422, 'No accounting period covers this date'],
  ['JOURNAL_ALREADY_POSTED', 409, 'This journal is already posted'],
  ['JOURNAL_POSTED_IMMUTABLE', 409, 'Posted journals cannot be changed or deleted. Reverse it instead.'],
  ['JOURNAL_ENGINE_ONLY', 403, 'Only the posting engine may do this'],
  ['JOURNAL_LOCKED_FOR_APPROVAL', 409, 'This journal is waiting for approval and cannot be edited'],
  ['JOURNAL_NOT_DRAFT', 409, 'Only a draft journal can be submitted'],
  ['JOURNAL_UNBALANCED', 422, 'Total debit must equal total credit'],
  ['JOURNAL_UNBALANCED_BASE', 422, 'Base currency amounts do not balance'],
  ['JOURNAL_INCOMPLETE', 422, 'The journal is incomplete'],
  ['JOURNAL_NEEDS_TWO_LINES', 422, 'A journal needs at least two lines'],
  ['ACCOUNT_ARCHIVED', 422, 'An account on this journal is archived'],
  ['ACCOUNT_CURRENCY', 422, 'An account on this journal only accepts another currency'],
  ['COST_CENTER_REQUIRED', 422, 'An account on this journal requires a cost center'],
  ['COST_CENTER_ARCHIVED', 422, 'A cost center on this journal is archived'],
  ['PARTY_REQUIRED', 422, 'Receivable and payable lines need a customer or supplier'],
  ['INVENTORY_ACCOUNT_ENGINE_ONLY', 422, 'Inventory accounts are posted only by stock movements'],
  ['MANUAL_POSTING_NOT_ALLOWED', 422, 'An account on this journal does not accept manual entries'],
  ['AMOUNT_PRECISION', 422, 'An amount has more decimals than the currency allows'],
  ['BASE_RATE_MUST_BE_ONE', 422, 'A base currency journal must use exchange rate 1'],
  ['FX_ROUNDING_ACCOUNT_MISSING', 422, 'Set up an FX rounding account first'],
  ['JOURNAL_ALREADY_REVERSED', 409, 'This journal is already reversed'],
  ['JOURNAL_NOT_POSTED', 409, 'Only a posted journal can be reversed'],
  ['REVERSAL_OF_REVERSAL', 409, 'A reversal cannot be reversed. Post a new journal instead.'],
  ['REASON_REQUIRED', 400, 'A reason is required'],
  ['PERIOD_ALREADY_CLOSED', 409, 'This period is already closed'],
  ['PERIOD_ALREADY_OPEN', 409, 'This period is already open'],
  ['PERIOD_HAS_PENDING_APPROVALS', 409, 'Journals in this period are still waiting for approval'],
  ['FISCAL_YEAR_CLOSED', 409, 'The fiscal year is closed'],
  ['FISCAL_YEAR_NOT_OPEN', 409, 'The fiscal year is not open'],
  ['FISCAL_YEAR_HAS_OPEN_PERIODS', 409, 'Close every period of the year first'],
  ['BASE_CURRENCY_LOCKED', 409, 'The base currency cannot change after journals are posted'],
  ['VALUATION_METHOD_LOCKED', 409, 'The valuation method cannot change after stock is booked'],
  ['UOM_DIMENSION_MISMATCH', 422, 'Units of different kinds need a product-specific conversion'],
  ['CHART_NOT_EMPTY', 409, 'This company already has a chart of accounts'],
  // S220 stock engine (0008)
  ['STOCK_INSUFFICIENT', 422, 'Not enough stock available'],
  ['STOCK_ITEM_NOT_FOUND', 422, 'Item not found'],
  ['STOCK_ITEM_NOT_TRACKED', 422, 'This item is not stock-tracked'],
  ['STOCK_ITEM_NOT_CONFIGURED', 422, 'Set the inventory account of this product for this company first'],
  ['STOCK_DOCUMENT_NOT_FOUND', 404, 'Stock document not found'],
  ['STOCK_DOCUMENT_EMPTY', 422, 'Add at least one line'],
  ['STOCK_DOCUMENT_LOCKED', 409, 'Posted stock documents cannot be changed or deleted. Reverse it instead.'],
  ['STOCK_LOCKED_FOR_APPROVAL', 409, 'This document is waiting for approval and cannot be edited'],
  ['STOCK_ENGINE_ONLY', 403, 'Only the stock engine may do this'],
  ['STOCK_ALREADY_POSTED', 409, 'This document is already posted'],
  ['STOCK_ALREADY_REVERSED', 409, 'This adjustment is already reversed'],
  ['STOCK_ALREADY_RECEIVED', 409, 'This transfer is already received'],
  ['STOCK_NOT_POSTED', 409, 'Only a posted adjustment can be reversed'],
  ['STOCK_NOT_DISPATCHED', 409, 'Dispatch the transfer before receiving it'],
  ['STOCK_NOT_DRAFT', 409, 'Only a draft can be submitted'],
  ['STOCK_LAYER_CONSUMED', 409, 'Stock from this receipt has already been used; reverse later documents first or post a new adjustment'],
  ['STOCK_REVERSAL_VALUE', 409, 'The remaining stock value would not be valid after this reversal; post a new adjustment instead'],
  ['STOCK_OFFSET_ACCOUNT_MISSING', 422, 'Set the stock adjustment account in inventory settings first'],
  ['STOCK_JOURNAL_INVALID', 422, 'The journal does not belong to this stock document'],
  ['STOCK_QUANTITY_INVALID', 400, 'Enter a quantity greater than zero'],
  ['OPENING_STOCK_IN_ONLY', 422, 'Opening stock can only add quantities'],
  ['WAREHOUSE_ARCHIVED', 422, 'A warehouse on this document is archived'],
  ['RECEIVE_BEFORE_DISPATCH', 422, 'The receipt date cannot be before the dispatch date'],
  ['REVERSAL_BEFORE_ORIGINAL', 422, 'The reversal date cannot be before the original date'],
  ['RESERVATION_EXISTS', 409, 'This source already holds an active reservation'],
  ['RESERVATION_EXPIRY_PAST', 422, 'The expiry must be in the future'],
  ['RESERVATION_NOT_FOUND', 404, 'Reservation not found'],
  ['RESERVATION_NOT_ACTIVE', 409, 'This reservation is no longer active'],
  // S230 business postings
  ['POSTING_SOURCE_CONFLICT', 409, 'This source document was already posted with different content'],
  ['POSTING_NOT_FOUND', 404, 'Posting not found'],
  ['POSTING_ALREADY_REVERSED', 409, 'This posting is already reversed'],
  ['POSTING_HAS_RETURNS', 409, 'Reverse the returns against this posting first'],
  ['POSTING_LINES_INVALID', 400, 'The posting lines are invalid'],
  ['POSTING_OFFSET_ACCOUNT_INVALID', 422, 'The offset account must be an active, non-inventory account of this company'],
  ['POSTING_UNIT_COST_REQUIRED', 400, 'A receipt needs a unit cost'],
  ['POSTING_RETURN_INVALID', 422, 'A return must name a live issue line of the same item'],
  ['POSTING_RETURN_EXCEEDS_ISSUE', 422, 'More would be returned than was issued'],
  ['POSTING_JOURNAL_INVALID', 422, 'The journal does not belong to this posting'],
  // S290 finance controls (0011)
  ['ENGINE_JOURNAL_UNVERIFIED', 403, 'Inventory and posting journals are created and reversed only by their engines'],
  ['ENGINE_JOURNAL_MISSING', 409, 'A posted stock or business document must carry its journal'],
  ['ENGINE_REVERSAL_INCOMPLETE', 409, 'A reversed document must carry its reversal journal'],
  ['STOCK_BACKDATED', 422, 'Later stock movements already exist for this item and warehouse; backdating needs a recost workflow that does not exist yet'],
  ['REVERSAL_NEEDS_APPROVAL', 403, 'This reversal is at or above the approval threshold and needs an independent approver'],
  ['THRESHOLD_CHANGE_NOT_APPROVED', 403, 'Approval thresholds change only through an approved request'],
  ['THRESHOLD_CHANGED', 409, 'The threshold changed after this request was made; file a new request'],
  ['THRESHOLD_INVALID', 400, 'Enter a threshold of zero or more'],
];
