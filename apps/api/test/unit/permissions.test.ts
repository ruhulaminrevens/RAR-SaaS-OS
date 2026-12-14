import { describe, expect, it } from 'vitest';
import { can, catalog, navigationFor, type Grant } from '../../src/lib/permissions.ts';
import { createLimiter } from '../../src/lib/rateLimit.ts';
import { hashPassword, verifyPassword, DUMMY_HASH } from '@rar/db';

const allow = (permission: string): Grant => ({ permission, effect: 'allow' });
const deny = (permission: string): Grant => ({ permission, effect: 'deny' });

describe('permission matcher', () => {
  it('denies by default', () => expect(can([], 'command-center.executive-overview.read')).toBe(false));
  it('matches exact codes and module wildcards', () => {
    expect(can([allow('accounting.*')], 'accounting.journals.read')).toBe(true);
    expect(can([allow('accounting.*')], 'treasury.cash-book.read')).toBe(false);
    expect(can([allow('accounting.journals.read')], 'accounting.journals.read')).toBe(true);
  });
  it('lets explicit deny win over allow', () => {
    expect(can([allow('*'), deny('payroll.*')], 'payroll.payslips.read')).toBe(false);
    expect(can([deny('payroll.payslips.read'), allow('payroll.*')], 'payroll.payslips.read')).toBe(false);
  });
  it('never gives platform permissions to tenant "*"', () => {
    expect(can([allow('*')], 'platform.platform-dashboard.read')).toBe(false);
    expect(can([allow('*')], 'organization.tenants-platform-only.read')).toBe(false);
  });
});

describe('navigation', () => {
  it('catalog has 30 modules and 311 leaves', () => {
    expect(catalog).toHaveLength(30);
    expect(catalog.reduce((n, m) => n + m.submenus.length, 0)).toBe(311);
  });
  it('only returns leaves the caller can read', () => {
    const nav = navigationFor([allow('command-center.executive-overview.read')]);
    expect(nav).toHaveLength(1);
    expect(nav[0]!.items.map((i) => i.route)).toEqual(['/command-center/executive-overview']);
    expect(nav[0]!.items[0]!.available).toBe(true);
  });
  it('hides the platform module from tenant owners', () => {
    expect(navigationFor([allow('*')]).some((m) => m.id === 'M30')).toBe(false);
  });
});

describe('login rate limiter', () => {
  it('blocks after the limit until the window resets', () => {
    let t = 0;
    const l = createLimiter(2, 1000, () => t);
    expect([l.hit('k'), l.hit('k'), l.hit('k')]).toEqual([true, true, false]);
    t = 1001;
    expect(l.hit('k')).toBe(true);
  });
});

describe('password hashing', () => {
  it('verifies the right password only', async () => {
    const h = await hashPassword('correct horse battery');
    expect(h.startsWith('scrypt$')).toBe(true);
    expect(await verifyPassword('correct horse battery', h)).toBe(true);
    expect(await verifyPassword('wrong horse battery', h)).toBe(false);
    expect(await verifyPassword('anything at all', DUMMY_HASH)).toBe(false);
  });
  it('rejects short passwords', async () => expect(hashPassword('short')).rejects.toThrow());
});
