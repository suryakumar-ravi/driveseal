import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import nacl from 'tweetnacl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fromBase64, toBase64, utf8Encode } from './bytes.js';
import { openItem, sealItem } from './items.js';
import { openJson, sealJson } from './json.js';
import { open, seal } from './seal.js';
import { restoreSnapshot, takeSnapshot, type Snapshot, type SqlDb, type SqlValue } from './snapshot.js';
import { planRestore, planSync } from './sync.js';

// node:sqlite arrived in Node 22.5; on older Node the database tests are skipped.
const sqlite = await import('node:sqlite').catch(() => null);

/*
 * Data sealed by an earlier implementation of the same format, with its own
 * magic and item header field, must keep opening, and sealing the same bytes
 * with the same key and prefix must give the same output, byte for byte.
 */

interface SealCase {
  label: string;
  length: number;
  seed: number;
  prefix: string;
  base64Sha512: string;
  sealedLength: number;
  base64?: string;
}
interface Base64Case {
  length: number;
  seed: number;
  sha512: string;
  base64?: string;
}
interface ItemCase {
  id: string;
  length: number;
  seed: number;
  prefix: string;
  name: string;
  sealedSha512: string;
  sealed?: string;
}
interface Fixture {
  key: string;
  magic: number[];
  itemField: string;
  nameTag: string;
  seal: SealCase[];
  base64: Base64Case[];
  items: ItemCase[];
  json: { schema: string[]; rows: string[]; skipTables: string[]; value: { db: Snapshot } & Record<string, unknown>; prefix: string; text: string };
}

const dir = new URL('../fixtures/', import.meta.url);
const fx = JSON.parse(readFileSync(new URL('sealed-v1.json', dir), 'utf8')) as Fixture;
const fromHex = (h: string) => Uint8Array.from(Buffer.from(h, 'hex'));
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const sha512 = (v: string | Uint8Array) => createHash('sha512').update(v).digest('hex');
const pattern = (n: number, seed: number) => Uint8Array.from({ length: n }, (_, i) => (i * 131 + seed * 7 + 7 * (i >> 3)) & 255);

const key = fromHex(fx.key);
const magic = fx.magic;
const fast = { pause: null };

// The random prefix comes from tweetnacl's source, which an app can set.
let nextPrefix: Uint8Array | null = null;
nacl.setPRNG((out, n) => {
  if (!nextPrefix || n !== nextPrefix.length) throw new Error('no prefix queued');
  out.set(nextPrefix);
  nextPrefix = null;
});

afterEach(() => vi.unstubAllGlobals());

describe('sealed bytes from an earlier implementation', () => {
  it('seal to the same base64 text, with and without btoa', async () => {
    for (const c of fx.seal) {
      nextPrefix = fromHex(c.prefix);
      const sealed = await seal(pattern(c.length, c.seed), key, { magic, ...fast });
      expect(sealed.length, c.label).toBe(c.sealedLength);
      const text = toBase64(sealed);
      expect(sha512(text), c.label).toBe(c.base64Sha512);
      if (c.base64) expect(text, c.label).toBe(c.base64);
      vi.stubGlobal('btoa', undefined);
      expect(sha512(toBase64(sealed)), c.label).toBe(c.base64Sha512);
      vi.unstubAllGlobals();
    }
  });

  it('open from their base64 text, with and without atob', async () => {
    for (const c of fx.seal.filter((c) => c.base64)) {
      expect(await open(fromBase64(c.base64!), key, { magic, ...fast }), c.label).toEqual(pattern(c.length, c.seed));
      vi.stubGlobal('atob', undefined);
      expect(await open(fromBase64(c.base64!), key, { magic, ...fast }), c.label).toEqual(pattern(c.length, c.seed));
      vi.unstubAllGlobals();
    }
  });

  it('open a file of two chunks, only with its magic', async () => {
    const c = fx.seal.find((c) => c.label === 'two-chunks')!;
    const sealed = Uint8Array.from(readFileSync(new URL('two-chunks.bin', dir)));
    expect(sha512(toBase64(sealed))).toBe(c.base64Sha512);
    expect(await open(sealed, key, { magic, ...fast })).toEqual(pattern(c.length, c.seed));
    expect(await open(sealed, key, fast)).toBeNull();
  });
});

describe('base64 from an earlier implementation', () => {
  it('is the same text both ways, and decodes back', () => {
    for (const c of fx.base64) {
      const bytes = pattern(c.length, c.seed);
      expect(sha512(toBase64(bytes)), String(c.length)).toBe(c.sha512);
      if (c.base64) expect(fromBase64(c.base64)).toEqual(bytes);
      vi.stubGlobal('btoa', undefined);
      vi.stubGlobal('atob', undefined);
      expect(sha512(toBase64(bytes)), String(c.length)).toBe(c.sha512);
      if (c.base64) expect(fromBase64(c.base64)).toEqual(bytes);
      vi.unstubAllGlobals();
    }
  });
});

describe('item files from an earlier implementation', () => {
  const field = fx.itemField;

  it('seal to the same bytes', async () => {
    for (const c of fx.items) {
      nextPrefix = fromHex(c.prefix);
      const sealed = await sealItem(c.id, pattern(c.length, c.seed), key, { field, magic, ...fast });
      expect(sha512(sealed), c.id).toBe(c.sealedSha512);
    }
  });

  it('open with their header field, and only as their own item', async () => {
    for (const c of fx.items.filter((c) => c.sealed)) {
      const sealed = fromBase64(c.sealed!);
      expect(await openItem(sealed, key, c.id, { field, magic, ...fast }), c.id).toEqual(pattern(c.length, c.seed));
      expect(await openItem(sealed, key, `${c.id}x`, { field, magic, ...fast })).toBeNull();
      expect(await openItem(sealed, key, c.id, { magic, ...fast })).toBeNull();
    }
  });

  it('keep their stored names through a caller-supplied nameOf', () => {
    const tag = fromHex(fx.nameTag);
    // A plain hash name: SHA-512(tag || key || id), first 16 bytes in hex.
    const nameOf = (id: string) => {
      const id8 = utf8Encode(id);
      const input = new Uint8Array(tag.length + key.length + id8.length);
      input.set(tag);
      input.set(key, tag.length);
      input.set(id8, tag.length + key.length);
      return hex(nacl.hash(input).subarray(0, 16));
    };
    for (const c of fx.items) expect(nameOf(c.id), c.id).toBe(c.name);

    const remote = fx.items.map((c) => ({ name: c.name, fileId: `f-${c.id}` }));
    const backup = planSync(
      fx.items.map((c) => ({ id: c.id, here: true })),
      remote,
      nameOf,
    );
    expect(backup).toEqual({ upload: [], kept: remote, remove: [] });
    const restore = planRestore(
      fx.items.map((c) => ({ id: c.id, here: false })),
      remote,
      nameOf,
    );
    expect(restore.map((r) => r.file)).toEqual(remote);
  });
});

describe('sealed JSON from an earlier implementation', () => {
  function database(statements: string[]): SqlDb & { db: DatabaseSync } {
    const db = new sqlite!.DatabaseSync(':memory:');
    for (const s of statements) db.exec(s);
    const args = (p: SqlValue[]) => p as SQLInputValue[];
    const out: SqlDb & { db: DatabaseSync } = {
      db,
      runAsync: async (q, p) => db.prepare(q).run(...args(p)),
      getAllAsync: async <T>(q: string, p: SqlValue[]) => db.prepare(q).all(...args(p)) as T[],
      getFirstAsync: async <T>(q: string, p: SqlValue[]) => (db.prepare(q).get(...args(p)) ?? null) as T | null,
      withTransactionAsync: async (task) => task(out),
    };
    return out;
  }

  it('opens to the same value', async () => {
    expect(await openJson(fx.json.text, key, { magic, ...fast })).toEqual(fx.json.value);
    expect(await openJson(fx.json.text, key, fast)).toBeNull();
  });

  it.skipIf(!sqlite)('holds the same snapshot of the same database, and seals to the same text', async () => {
    const source = database([...fx.json.schema, ...fx.json.rows]);
    const snapshot = await takeSnapshot(source, { skipTables: fx.json.skipTables });
    expect(snapshot).toEqual(fx.json.value.db);
    nextPrefix = fromHex(fx.json.prefix);
    expect(await sealJson({ ...fx.json.value, db: snapshot }, key, { magic, ...fast })).toBe(fx.json.text);
  });

  it.skipIf(!sqlite)('restores its snapshot into an empty database', async () => {
    const value = (await openJson(fx.json.text, key, { magic, ...fast })) as { db: Snapshot };
    const target = database(fx.json.schema);
    await restoreSnapshot(target, value.db, { skipTables: fx.json.skipTables });
    const source = database([...fx.json.schema, ...fx.json.rows]);
    for (const table of Object.keys(value.db.tables)) {
      const q = `SELECT * FROM "${table.replace(/"/g, '""')}" ORDER BY rowid`;
      expect(target.db.prepare(q).all(), table).toEqual(source.db.prepare(q).all());
    }
    expect(target.db.prepare(`SELECT count(*) AS n FROM ${fx.json.skipTables[0]}`).get()).toEqual({ n: 0 });
  });
});
