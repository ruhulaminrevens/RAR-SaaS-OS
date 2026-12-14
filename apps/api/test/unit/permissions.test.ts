import { describe, expect, it } from 'vitest';
import { can, catalog, navigationFor, type Grant } from '../../src/lib/permissions.ts';
import { canonical, decrypt, encrypt } from '../../src/lib/crypto.ts';
import { base32Decode, base32Encode, hotp, totpNow, verifyTotp } from '../../src/lib/totp.ts';
import { closureErrors, enabledDependents, hasCycle, isEntitled, missingDependencies } from '../../src/modules/organization/entitlements.ts';
import { moduleSpec, templates } from '../../src/lib/permissions.ts';
import { randomBytes } from 'node:crypto';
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

describe('TOTP (RFC 6238 / RFC 4226)', () => {
  it('matches the RFC 4226 test vectors', () => {
    const secret = Buffer.from('12345678901234567890');
    expect([0, 1, 2, 9].map((c) => hotp(secret, c))).toEqual(['755224', '287082', '359152', '520489']);
  });
  it('round-trips base32 and accepts one step of drift only', () => {
    const b = randomBytes(20);
    expect(base32Decode(base32Encode(b)).equals(b)).toBe(true);
    const s = base32Encode(b), t = 1_800_000_000_000;
    expect(verifyTotp(s, totpNow(s, t), t)).toBe(true);
    expect(verifyTotp(s, totpNow(s, t - 30_000), t)).toBe(true);
    expect(verifyTotp(s, totpNow(s, t - 90_000), t)).toBe(false);
    expect(verifyTotp(s, 'abcdef', t)).toBe(false);
  });
});

describe('crypto helpers', () => {
  it('AES-GCM round-trips and detects tampering', () => {
    const k = randomBytes(32);
    const box = encrypt(k, 'secret');
    expect(decrypt(k, box)).toBe('secret');
    const parts = box.split('.'); parts[3] = Buffer.from('xxxxxx').toString('base64url');
    expect(() => decrypt(k, parts.join('.'))).toThrow();
    expect(() => decrypt(randomBytes(32), box)).toThrow();
  });
  it('canonical JSON ignores key order', () => expect(canonical({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe(canonical({ a: [2, { c: 2, d: 1 }], b: 1 })));
});

describe('module dependencies and templates', () => {
  it('dependency graph is acyclic and references known modules', () => {
    expect(hasCycle()).toBe(false);
    expect(hasCycle({ A: ['B'], B: ['A'] })).toBe(true);
    for (const deps of Object.values(moduleSpec.dependencies)) for (const d of deps) expect(d).toMatch(/^M\d{2}$/);
  });
  it('every business template is dependency-complete', () => {
    for (const t of templates) expect([t.id, closureErrors(new Set([...moduleSpec.core, ...t.modules]))]).toEqual([t.id, []]);
  });
  it('reports missing dependencies and enabled dependents', () => {
    expect(missingDependencies('M07', new Set(['M06']))).toEqual(['M11']);
    expect(enabledDependents('M11', new Set(['M07', 'M12', 'M05']))).toEqual(['M07', 'M12']);
  });
  it('entitlement gates module permissions; platform never entitled', () => {
    expect(isEntitled(new Set(['M01']), 'accounting.journals.read')).toBe(false);
    expect(isEntitled(new Set(['M11']), 'accounting.journals.read')).toBe(true);
    expect(isEntitled(new Set(['M30']), 'platform.platform-dashboard.read')).toBe(false);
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
