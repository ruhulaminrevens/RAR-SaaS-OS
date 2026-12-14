// Exact decimal handling for money and quantities. Amounts travel as strings ("1234.5600"), never as
// JavaScript floats; arithmetic uses BigInt on a fixed scale. PostgreSQL NUMERIC stays the source of truth.
import { invalid } from './problem.ts';

const RE = /^-?\d{1,16}(\.\d{1,8})?$/;

/** Validates a decimal input. Numbers are accepted only when they are safe integers (no float rounding). */
export function dec(v: unknown, path: string, o: { scale: number; min?: string; allowNegative?: boolean; positive?: boolean } ): string {
  let s: string;
  if (typeof v === 'number' && Number.isSafeInteger(v)) s = String(v);
  else if (typeof v === 'string') s = v.trim();
  else throw invalid(`${path} must be a decimal string`, [{ path, code: 'invalid', message: `${path} must be a decimal string such as "1250.50"` }]);
  if (!RE.test(s)) throw invalid(`${path} is not a valid decimal`, [{ path, code: 'invalid', message: `${path} is not a valid decimal` }]);
  const frac = s.split('.')[1] ?? '';
  if (frac.replace(/0+$/, '').length > o.scale) {
    throw invalid(`${path} has more than ${o.scale} decimal places`, [{ path, code: 'precision', message: `At most ${o.scale} decimal places` }]);
  }
  if (!o.allowNegative && s.startsWith('-')) throw invalid(`${path} must not be negative`, [{ path, code: 'negative', message: `${path} must not be negative` }]);
  if (o.positive && toUnits(s, o.scale) <= 0n) throw invalid(`${path} must be greater than zero`, [{ path, code: 'not_positive', message: `${path} must be greater than zero` }]);
  return normalize(s, o.scale);
}
export const optDec = (v: unknown, path: string, o: Parameters<typeof dec>[2]) => (v === undefined || v === null || v === '' ? null : dec(v, path, o));

/** "12.5" at scale 4 -> 125000n */
export function toUnits(s: string, scale: number): bigint {
  const neg = s.startsWith('-');
  const [i, f = ''] = (neg ? s.slice(1) : s).split('.');
  const units = BigInt(i! + (f + '0'.repeat(scale)).slice(0, scale));
  return neg ? -units : units;
}
export function fromUnits(u: bigint, scale: number): string {
  const neg = u < 0n;
  const abs = (neg ? -u : u).toString().padStart(scale + 1, '0');
  const out = scale === 0 ? abs : `${abs.slice(0, -scale)}.${abs.slice(-scale)}`;
  return neg ? `-${out}` : out;
}
export const normalize = (s: string, scale: number) => fromUnits(toUnits(s, scale), scale);
export const sum = (xs: string[], scale: number) => fromUnits(xs.reduce((a, x) => a + toUnits(x, scale), 0n), scale);
export const cmp = (a: string, b: string, scale = 8) => { const d = toUnits(a, scale) - toUnits(b, scale); return d === 0n ? 0 : d > 0n ? 1 : -1; };
