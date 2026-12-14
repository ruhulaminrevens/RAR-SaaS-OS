/** RFC 9457 style problem error (docs/API_CONTRACTS.md). */
export class Problem extends Error {
  readonly status: number;
  readonly code: string;
  readonly detail?: string;
  /** When set, the denial is written to the audit trail in its own transaction. */
  audit?: { action: string; target: string | null };
  constructor(status: number, code: string, title: string, detail?: string) {
    super(title);
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}
export const unauthenticated = () => new Problem(401, 'unauthenticated', 'Sign in required');
export const forbidden = (detail?: string) => new Problem(403, 'forbidden', 'Not allowed', detail);
export const invalid = (detail: string) => new Problem(400, 'invalid', 'Invalid request', detail);
export const noContext = () => new Problem(409, 'no_context', 'Select a company workspace first');
export const tooMany = () => new Problem(429, 'rate_limited', 'Too many attempts, try again later');
