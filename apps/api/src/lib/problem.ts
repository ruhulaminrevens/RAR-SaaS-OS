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
  if ((e as { code?: string }).code === '23505') return conflict('duplicate', 'Already exists');
  return undefined;
}
