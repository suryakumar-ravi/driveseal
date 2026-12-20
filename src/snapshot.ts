import { fromBase64, toBase64 } from './bytes.js';

/*
 * A SQLite database as plain JSON: every row of every table, and the schema
 * version (`PRAGMA user_version`) it was read at. A restore puts the rows into
 * an empty database at that same version; running the migrations made since
 * is the caller's job, so an older snapshot still restores into a newer app.
 */

/** A value in SQLite: text, a number, null or bytes. */
export type SqlValue = string | number | null | Uint8Array;

/**
 * The few calls the snapshot needs, in the shape of common async SQLite
 * bindings. A transaction's `tx` may be the same object as the database.
 */
export interface SqlDb {
  /** Runs a statement that returns no rows. */
  runAsync(sql: string, params: SqlValue[]): Promise<unknown>;
  /** Every row a query returns, as objects keyed by column name. */
  getAllAsync<T>(sql: string, params: SqlValue[]): Promise<T[]>;
  /** The first row a query returns, or null. */
  getFirstAsync<T>(sql: string, params: SqlValue[]): Promise<T | null>;
  /**
   * Runs `task` in one transaction, committing when it resolves and rolling
   * back when it throws. Pass the transaction's own handle as `tx` if the
   * binding has one; without it, statements run on this object (as with
   * `expo-sqlite`'s `withTransactionAsync`).
   */
  withTransactionAsync(task: (tx?: SqlDb) => Promise<void>): Promise<void>;
}

/** Bytes go into the JSON as base64. */
export interface SnapBytes {
  /** The bytes as standard base64. */
  b64: string;
}

/** A value in a snapshot: as in SQLite, with bytes as `SnapBytes`. */
export type SnapValue = string | number | null | SnapBytes;

/** One table's rows. */
export interface TableRows {
  /** Column names, in the order of each row's values. */
  columns: string[];
  /** One array of values per row. */
  rows: SnapValue[][];
}

/** A database's rows as plain JSON. */
export interface Snapshot {
  /** The schema version (`PRAGMA user_version`) the rows were read at. */
  schema: number;
  tables: Record<string, TableRows>;
}

/** Options for `takeSnapshot` and `restoreSnapshot`. */
export interface SnapshotOptions {
  /** Tables to leave out, such as caches or large blobs stored elsewhere. A restore skips them too. */
  skipTables?: readonly string[];
}

/** Thrown when a snapshot doesn't fit the database it is put into: it is damaged, or from another schema. */
export class SnapshotMismatch extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotMismatch';
  }
}

/** Parameters per INSERT: SQLite's oldest limit, so it is safe everywhere. */
const MAX_PARAMS = 999;

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;

const toSnap = (v: SqlValue | undefined): SnapValue => (v instanceof Uint8Array ? { b64: toBase64(v) } : (v ?? null));

async function tableNames(db: SqlDb, skip: readonly string[]): Promise<string[]> {
  const rows = await db.getAllAsync<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    [],
  );
  return rows.map((r) => r.name).filter((name) => !skip.includes(name));
}

async function columnNames(db: SqlDb, table: string): Promise<string[]> {
  const rows = await db.getAllAsync<{ name: string }>(`PRAGMA table_info(${quote(table)})`, []);
  return rows.map((r) => r.name);
}

/** Reads every table in one transaction, so nothing written meanwhile lands halfway. */
export async function takeSnapshot(db: SqlDb, options: SnapshotOptions = {}): Promise<Snapshot> {
  const skip = options.skipTables ?? [];
  let snapshot: Snapshot | null = null;
  await db.withTransactionAsync(async (handle) => {
    const tx = handle ?? db;
    const version = await tx.getFirstAsync<{ user_version: number }>('PRAGMA user_version', []);
    const tables: Record<string, TableRows> = {};
    for (const table of await tableNames(tx, skip)) {
      const columns = await columnNames(tx, table);
      const rows = await tx.getAllAsync<Record<string, SqlValue>>(`SELECT ${columns.map(quote).join(', ')} FROM ${quote(table)}`, []);
      tables[table] = { columns, rows: rows.map((r) => columns.map((col) => toSnap(r[col]))) };
    }
    snapshot = { schema: version?.user_version ?? 0, tables };
  });
  return snapshot!;
}

/** Whether a value has a snapshot's shape. It may still not fit a database: `restoreSnapshot` checks that. */
export function isSnapshot(v: unknown): v is Snapshot {
  const s = v as Partial<Snapshot> | null;
  if (typeof s !== 'object' || s === null || !Number.isInteger(s.schema) || s.schema! < 0) return false;
  if (typeof s.tables !== 'object' || s.tables === null || Array.isArray(s.tables)) return false;
  return Object.values(s.tables).every(
    (t) => typeof t === 'object' && t !== null && Array.isArray(t.columns) && t.columns.every((c) => typeof c === 'string') && Array.isArray(t.rows),
  );
}

/**
 * Puts a snapshot's rows into an empty database at the snapshot's schema
 * version, in one transaction. Table and column names are checked against the
 * database, never taken from the snapshot alone, so a damaged snapshot can't
 * run SQL of its own. Throws `SnapshotMismatch` when it doesn't fit.
 */
export async function restoreSnapshot(db: SqlDb, snapshot: Snapshot, options: SnapshotOptions = {}): Promise<void> {
  if (!isSnapshot(snapshot)) throw new SnapshotMismatch('Not a snapshot');
  const skip = options.skipTables ?? [];
  const known = new Set(await tableNames(db, skip));
  await db.withTransactionAsync(async (handle) => {
    const tx = handle ?? db;
    for (const [table, { columns, rows }] of Object.entries(snapshot.tables)) {
      if (skip.includes(table)) continue;
      if (!known.has(table)) throw new SnapshotMismatch(`No table ${table} at schema ${snapshot.schema}`);
      const have = new Set(await columnNames(tx, table));
      const missing = columns.find((c) => !have.has(c));
      if (missing !== undefined) throw new SnapshotMismatch(`No column ${table}.${missing} at schema ${snapshot.schema}`);
      if (!rows.length) continue;
      if (!columns.length) throw new SnapshotMismatch(`Rows of ${table} have no columns`);
      const one = `(${columns.map(() => '?').join(', ')})`;
      const perInsert = Math.max(1, Math.floor(MAX_PARAMS / columns.length));
      const head = `INSERT INTO ${quote(table)} (${columns.map(quote).join(', ')}) VALUES `;
      for (let i = 0; i < rows.length; i += perInsert) {
        const batch = rows.slice(i, i + perInsert);
        const params: SqlValue[] = [];
        for (const row of batch) {
          if (!Array.isArray(row) || row.length !== columns.length) throw new SnapshotMismatch(`A row of ${table} has the wrong number of values`);
          for (const v of row) {
            if (v !== null && typeof v === 'object' && typeof (v as Partial<SnapBytes>).b64 === 'string') {
              try {
                params.push(fromBase64((v as SnapBytes).b64));
              } catch {
                throw new SnapshotMismatch(`A row of ${table} holds bytes that are not base64`);
              }
            } else if (v !== null && typeof v !== 'string' && typeof v !== 'number') {
              throw new SnapshotMismatch(`A row of ${table} holds a ${typeof v}`);
            } else params.push(v);
          }
        }
        await tx.runAsync(head + batch.map(() => one).join(', '), params);
      }
    }
  });
}
