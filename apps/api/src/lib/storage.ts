import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';

/**
 * Local object storage (no paid service). Keys are server-generated
 * "<tenant>/<company>/<file uuid>", so the tenant boundary is part of the path and
 * user input never reaches the filesystem path. resolve() + prefix check blocks traversal.
 */
export class LocalStorage {
  private readonly root: string;
  constructor(root: string) { this.root = resolve(root); }
  private path(key: string): string {
    if (!/^[0-9a-f-]{36}\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/.test(key)) throw new Error('invalid storage key');
    const p = resolve(this.root, key);
    if (!p.startsWith(this.root + sep)) throw new Error('invalid storage key');
    return p;
  }
  async put(key: string, data: Buffer) { const p = this.path(key); await mkdir(dirname(p), { recursive: true }); await writeFile(p, data, { flag: 'wx' }); }
  get(key: string) { return readFile(this.path(key)); }
}

/** Allowed upload types, each checked against the file's magic bytes (no trust in the declared type). */
export const ALLOWED_TYPES: Record<string, (b: Buffer) => boolean> = {
  'application/pdf': (b) => b.subarray(0, 5).toString('latin1') === '%PDF-',
  'image/png': (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  'image/jpeg': (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'text/csv': (b) => !b.includes(0) && !/<script|<html/i.test(b.subarray(0, 4096).toString('utf8')),
};
export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
