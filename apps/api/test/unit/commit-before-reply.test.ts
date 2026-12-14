// Regression guard: a workspace route must not send its response from inside the transaction
// callback (reply.code(n).send(...)), or the client can see success before COMMIT and read stale
// data on its next request. Return the body instead; Fastify sends it after inWorkspace resolves.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const modules = fileURLToPath(new URL('../../src/modules/', import.meta.url));
const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : [join(dir, f)]));

describe('workspace routes reply after commit', () => {
  it('no reply.code(...).send(...) inside inWorkspace callbacks', () => {
    const offenders: string[] = [];
    for (const f of files(modules).filter((x) => x.endsWith('.ts'))) {
      const src = readFileSync(f, 'utf8');
      for (const block of src.split('core.inWorkspace(').slice(1)) {
        const body = block.split(/\n {2}(app\.|\}\)\);)/)[0] ?? '';
        if (/reply\.code\(\d+\)\.send\(/.test(body)) offenders.push(f.slice(modules.length));
      }
    }
    expect(offenders).toEqual([]);
  });
});
