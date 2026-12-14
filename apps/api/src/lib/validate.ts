import { invalid } from './problem.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function str(v: unknown, path: string, o: { max: number; min?: number; pattern?: RegExp } ): string {
  if (typeof v !== 'string') throw invalid(`${path} is required`, [{ path, code: 'required', message: `${path} is required` }]);
  const t = v.trim();
  if (t.length < (o.min ?? 1) || t.length > o.max || (o.pattern && !o.pattern.test(t))) {
    throw invalid(`${path} is not valid`, [{ path, code: 'invalid', message: `${path} is not valid` }]);
  }
  return t;
}
export const optStr = (v: unknown, path: string, o: { max: number; pattern?: RegExp }) =>
  v === undefined || v === null || v === '' ? null : str(v, path, o);
export const uuid = (v: unknown, path: string) => str(v, path, { max: 36, pattern: UUID });
export const email = (v: unknown, path = 'email') => str(v, path, { max: 254, pattern: /^[^@\s]+@[^@\s]+\.[^@\s]+$/ }).toLowerCase();
export function password(v: unknown, path = 'password'): string {
  if (typeof v !== 'string' || v.length < 10 || v.length > 256) {
    throw invalid('Password must be 10 to 256 characters', [{ path, code: 'weak_password', message: 'Use at least 10 characters' }]);
  }
  return v;
}
export function uuidList(v: unknown, path: string, max = 50): string[] {
  if (!Array.isArray(v) || v.length === 0 || v.length > max) throw invalid(`${path} must be a non-empty list`);
  return [...new Set(v.map((x, i) => uuid(x, `${path}[${i}]`)))];
}
export function int(v: unknown, path: string, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw invalid(`${path} must be a whole number from ${min} to ${max}`);
  return v;
}
