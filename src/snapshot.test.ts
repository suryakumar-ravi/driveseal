import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { isSnapshot, restoreSnapshot, SnapshotMismatch, takeSnapshot, type Snapshot, type SqlDb, type SqlValue } from './snapshot.js';

// node:sqlite arrived in Node 22.5; on older Node the database tests are skipped.
const sqlite = await import('node:sqlite').catch(() => null);

/** The SqlDb calls over Node's own SQLite. */
function sqlDb(db: DatabaseSync): SqlDb & { db: DatabaseSync; sql: string[] } {
  const sql: string[] = [];
  const args = (params: SqlValue[]) => params as SQLInputValue[];
  const out: SqlDb & { db: DatabaseSync; sql: string[] } = {
    db,
    sql,
    async runAsync(q, params) {
      sql.push(q);
      return db.prepare(q).run(...args(params));
    },
    async getAllAsync<T>(q: string, params: SqlValue[]) {
      return db.prepare(q).all(...args(params)) as T[];
    },
    async getFirstAsync<T>(q: string, params: SqlValue[]) {
      return (db.prepare(q).get(...args(params)) ?? null) as T | null;
    },
    async withTransactionAsync(task) {
      db.exec('BEGIN');
      try {
        await task(out);
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
  };
  return out;
}

const SCHEMA = `
  CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT NOT NULL, body TEXT, score REAL, pic BLOB);
  CREATE TABLE "odd ""name""" ("a b" TEXT);
  CREATE TABLE cache (k TEXT);
  PRAGMA user_version = 3;
`;

function fresh() {
  const db = new sqlite!.DatabaseSync(':memory:');
  db.exec(SCHEMA);
  return sqlDb(db);
}

function filled() {
  const s = fresh();
  const insert = s.db.prepare('INSERT INTO notes (id, title, body, score, pic) VALUES (?, ?, ?, ?, ?)');
  insert.run(1, 'first', 'héllo 🎉', 1.5, Uint8Array.of(0, 1, 255));
  insert.run(2, 'second', null, null, null);
  s.db.prepare('INSERT INTO "odd ""name""" ("a b") VALUES (?)').run('x');
  s.db.prepare('INSERT INTO cache (k) VALUES (?)').run('skip me');
  return s;
}

describe.skipIf(!sqlite)('takeSnapshot', () => {
  it('reads every table, its columns and rows, and the schema version', async () => {
    const snap = await takeSnapshot(filled());
    expect(snap.schema).toBe(3);
    expect(Object.keys(snap.tables).sort()).toEqual(['cache', 'notes', 'odd "name"']);
    expect(snap.tables.notes).toEqual({
      columns: ['id', 'title', 'body', 'score', 'pic'],
      rows: [
        [1, 'first', 'héllo 🎉', 1.5, { b64: 'AAH/' }],
        [2, 'second', null, null, null],
      ],
    });
    expect(snap.tables['odd "name"']).toEqual({ columns: ['a b'], rows: [['x']] });
    expect(JSON.parse(JSON.stringify(snap))).toEqual(snap);
  });

  it('leaves out the tables asked', async () => {
    const snap = await takeSnapshot(filled(), { skipTables: ['cache'] });
    expect(Object.keys(snap.tables).sort()).toEqual(['notes', 'odd "name"']);
  });
});

describe.skipIf(!sqlite)('restoreSnapshot', () => {
  it('puts every row back into an empty database', async () => {
    const snap = JSON.parse(JSON.stringify(await takeSnapshot(filled()))) as Snapshot;
    const target = fresh();
    await restoreSnapshot(target, snap);
    expect(await takeSnapshot(target)).toEqual(snap);
    const pic = target.db.prepare('SELECT pic FROM notes WHERE id = 1').get() as { pic: Uint8Array };
    expect(new Uint8Array(pic.pic)).toEqual(Uint8Array.of(0, 1, 255));
  });

  it('inserts many rows in batches under the parameter limit', async () => {
    const source = fresh();
    const insert = source.db.prepare('INSERT INTO notes (id, title) VALUES (?, ?)');
    for (let i = 1; i <= 450; i++) insert.run(i, `n${i}`);
    const target = fresh();
    await restoreSnapshot(target, await takeSnapshot(source));
    expect((target.db.prepare('SELECT COUNT(*) AS n FROM notes').get() as { n: number }).n).toBe(450);
    expect(target.sql.filter((q) => q.startsWith('INSERT INTO "notes"'))).toHaveLength(3);
  });

  it('skips tables asked, even when the snapshot has them', async () => {
    const target = fresh();
    await restoreSnapshot(target, await takeSnapshot(filled()), { skipTables: ['cache'] });
    expect((target.db.prepare('SELECT COUNT(*) AS n FROM cache').get() as { n: number }).n).toBe(0);
  });

  it('refuses tables and columns the database does not have, and changes nothing', async () => {
    const snap = await takeSnapshot(filled());
    const target = fresh();
    await expect(restoreSnapshot(target, { ...snap, tables: { ...snap.tables, other: { columns: ['a'], rows: [] } } })).rejects.toThrow(SnapshotMismatch);
    await expect(restoreSnapshot(target, { schema: 3, tables: { notes: { columns: ['id', 'nope'], rows: [[1, 2]] } } })).rejects.toThrow(/No column notes.nope/);
    const bad: Snapshot = { schema: 3, tables: { cache: { columns: ['k'], rows: [['ok'], ['x; DROP TABLE notes']] }, notes: { columns: ['id', 'title'], rows: [[1]] } } };
    await expect(restoreSnapshot(target, bad)).rejects.toThrow(/wrong number of values/);
    expect((target.db.prepare('SELECT COUNT(*) AS n FROM cache').get() as { n: number }).n).toBe(0);
  });

  it('refuses values of the wrong kind and broken bytes', async () => {
    const target = fresh();
    await expect(restoreSnapshot(target, { schema: 3, tables: { cache: { columns: ['k'], rows: [[true as never]] } } })).rejects.toThrow(/holds a boolean/);
    await expect(restoreSnapshot(target, { schema: 3, tables: { cache: { columns: ['k'], rows: [[{ b64: '!!' }]] } } })).rejects.toThrow(/not base64/);
    await expect(restoreSnapshot(target, { nope: 1 } as never)).rejects.toThrow(SnapshotMismatch);
  });
});

describe.skipIf(!sqlite)('a binding whose transactions give no handle', () => {
  it('takes and restores on the database itself', async () => {
    const plain = (s: ReturnType<typeof fresh>): SqlDb => ({ ...s, withTransactionAsync: (task) => s.withTransactionAsync(() => task()) });
    const snap = await takeSnapshot(plain(filled()), { skipTables: ['cache'] });
    expect(snap.tables.notes.rows).toHaveLength(2);
    const target = fresh();
    await restoreSnapshot(plain(target), snap);
    expect(target.db.prepare('SELECT count(*) AS n FROM notes').get()).toEqual({ n: 2 });
  });
});

describe('isSnapshot', () => {
  it('checks the shape', () => {
    expect(isSnapshot({ schema: 0, tables: {} })).toBe(true);
    expect(isSnapshot({ schema: 2, tables: { t: { columns: ['a'], rows: [] } } })).toBe(true);
    for (const bad of [null, 1, { schema: -1, tables: {} }, { schema: 1.5, tables: {} }, { schema: 1, tables: [] }, { schema: 1, tables: { t: { columns: [1], rows: [] } } }, { schema: 1, tables: { t: null } }]) {
      expect(isSnapshot(bad)).toBe(false);
    }
  });
});
