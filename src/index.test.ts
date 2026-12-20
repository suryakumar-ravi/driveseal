import type { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import * as ds from './index.js';

// node:sqlite arrived in Node 22.5; on older Node the database tests are skipped.
const sqlite = await import('node:sqlite').catch(() => null);

describe('driveseal', () => {
  it('exports exactly its public API', () => {
    expect(Object.keys(ds).sort()).toEqual([
      'DEFAULT_CHUNK_SIZE',
      'DEFAULT_MAGIC',
      'DRIVE_APPDATA_SCOPE',
      'DriveError',
      'KEY_LENGTH',
      'MULTIPART_MAX',
      'SnapshotMismatch',
      'createDriveClient',
      'fromBase64',
      'generateKey',
      'hmacSha512',
      'isSnapshot',
      'opaqueName',
      'open',
      'openItem',
      'openJson',
      'planRestore',
      'planSync',
      'restoreSnapshot',
      'runInTurns',
      'seal',
      'sealItem',
      'sealJson',
      'takeSnapshot',
      'toBase64',
      'utf8Decode',
      'utf8Encode',
    ]);
  });

  it.skipIf(!sqlite)('backs a database up to a stand-in Drive and restores it', async () => {
    const files = new Map<string, Uint8Array>();
    const fakeFetch: typeof fetch = async (input, init = {}) => {
      const url = new URL(String(input));
      if (init.method === 'POST') {
        const body = init.body as Uint8Array;
        const text = Buffer.from(body).toString('latin1');
        const b = /boundary=(\S+)/.exec((init.headers as Record<string, string>)['Content-Type'])![1];
        const start = text.indexOf('\r\n\r\n', text.indexOf(`--${b}`, 10)) + 4;
        const end = text.lastIndexOf(`\r\n--${b}--`);
        files.set('f1', body.slice(start, end));
        return new Response(JSON.stringify({ id: 'f1', name: 'backup' }));
      }
      return new Response(files.get(url.pathname.split('/').pop()!)! as Uint8Array<ArrayBuffer>);
    };
    const drive = ds.createDriveClient({ getToken: async () => 't', fetch: fakeFetch });
    const key = ds.generateKey();

    const source = new sqlite!.DatabaseSync(':memory:');
    source.exec("CREATE TABLE t (a TEXT, b BLOB); INSERT INTO t VALUES ('one', x'00ff'); PRAGMA user_version = 1;");
    const db = (d: DatabaseSync): ds.SqlDb => ({
      runAsync: async (q, p) => d.prepare(q).run(...(p as never[])),
      getAllAsync: async (q, p) => d.prepare(q).all(...(p as never[])) as never,
      getFirstAsync: async (q, p) => (d.prepare(q).get(...(p as never[])) ?? null) as never,
      withTransactionAsync: async (task) => task(db(d)),
    });

    const snap = await ds.takeSnapshot(db(source));
    const uploaded = await drive.upload({ name: 'backup', data: await ds.sealJson(snap, key), appProperties: { kind: 'main' } });
    const back = await ds.openJson(await drive.downloadText(uploaded.id), key);
    expect(ds.isSnapshot(back)).toBe(true);

    const target = new sqlite!.DatabaseSync(':memory:');
    target.exec('CREATE TABLE t (a TEXT, b BLOB); PRAGMA user_version = 1;');
    await ds.restoreSnapshot(db(target), back as ds.Snapshot);
    const row = target.prepare('SELECT a, b FROM t').get() as { a: string; b: Uint8Array };
    expect([row.a, [...row.b]]).toEqual(['one', [0, 255]]);
  });
});
