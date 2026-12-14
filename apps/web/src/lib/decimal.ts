// Exact decimal arithmetic for the UI (no floats): totals shown before posting match the server's NUMERIC math.
const RE = /^\d{1,16}(\.\d{1,8})?$/;
export const isDecimal = (s: string) => RE.test(s.trim());
export function toUnits(s: string, scale: number): bigint {
  const t = s.trim(); if (!t) return 0n;
  const neg = t.startsWith('-'); const [i, f = ''] = (neg ? t.slice(1) : t).split('.');
  const u = BigInt((i || '0') + (f + '0'.repeat(scale)).slice(0, scale));
  return neg ? -u : u;
}
export function fromUnits(u: bigint, scale: number): string {
  const neg = u < 0n; const a = (neg ? -u : u).toString().padStart(scale + 1, '0');
  const out = scale === 0 ? a : `${a.slice(0, -scale)}.${a.slice(-scale)}`;
  return neg ? `-${out}` : out;
}
export const sumDec = (xs: string[], scale: number) => fromUnits(xs.reduce((a, x) => a + (isDecimal(x) ? toUnits(x, scale) : 0n), 0n), scale);
/** Thousands separators without converting through Number (keeps every digit). */
export function money(s: string | null | undefined, scale = 2): string {
  if (s === null || s === undefined || s === '') return '—';
  const u = toUnits(s.replace(/^-/, ''), scale); const neg = s.startsWith('-') && u !== 0n;
  const [i, f] = fromUnits(u, scale).split('.');
  return `${neg ? '-' : ''}${i!.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}${f ? `.${f}` : ''}`;
}
