/*
 * Planning which item files to send and remove, and which to fetch back. The
 * plans are pure: they take what is here and what is in storage, and say what
 * to do.
 */

/** An item the app has, and whether its bytes are on this device. */
export interface LocalItem {
  /** The item's id, as given to `nameOf`. */
  id: string;
  /** False when the item is known but its bytes aren't here (still being fetched, say). */
  here: boolean;
}

/** A stored file, with at least its name. */
export interface NamedFile {
  /** The file's name in storage. */
  name: string;
}

/** What `planSync` says a backup should do with item files. */
export interface SyncPlan<F extends NamedFile> {
  /** Ids of items whose bytes are here but not in storage, in the order given. */
  upload: string[];
  /** Files of items the app still has. */
  kept: F[];
  /** Files of items the app no longer has, and second copies. */
  remove: F[];
}

/**
 * What a backup does with item files. Every item the app still has keeps its
 * file, even one whose bytes aren't here. Read `items` before the main backup
 * is made, so that every file the backup points at is kept.
 *
 * `nameOf` gives an item's file name: `(id) => opaqueName(key, id)`, or any
 * naming of your own, such as the one files already in storage were named by.
 */
export function planSync<F extends NamedFile>(items: readonly LocalItem[], remote: readonly F[], nameOf: (id: string) => string): SyncPlan<F> {
  const byName = new Map<string, F>();
  const remove: F[] = [];
  for (const f of remote) {
    if (byName.has(f.name)) remove.push(f);
    else byName.set(f.name, f);
  }
  const keep = new Set<string>();
  const upload: string[] = [];
  for (const item of items) {
    const name = nameOf(item.id);
    keep.add(name);
    if (item.here && !byName.has(name)) upload.push(item.id);
  }
  const kept: F[] = [];
  for (const [name, f] of byName) (keep.has(name) ? kept : remove).push(f);
  return { upload, kept, remove };
}

/**
 * What a restore fetches: items whose bytes aren't here and whose files are
 * in storage, in the order given. `nameOf` is the same as for `planSync`.
 */
export function planRestore<I extends LocalItem, F extends NamedFile>(
  items: readonly I[],
  remote: readonly F[],
  nameOf: (id: string) => string,
): { item: I; file: F }[] {
  const byName = new Map<string, F>();
  for (const f of remote) if (!byName.has(f.name)) byName.set(f.name, f);
  const out: { item: I; file: F }[] = [];
  for (const item of items) {
    if (item.here) continue;
    const file = byName.get(nameOf(item.id));
    if (file) out.push({ item, file });
  }
  return out;
}

/**
 * Runs `task` on every item, at most `concurrency` at a time. Once one fails
 * no more start, and its error is thrown when those already running finish.
 */
export async function runInTurns<T>(items: readonly T[], concurrency: number, task: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const failures: unknown[] = [];
  const worker = async () => {
    while (!failures.length && next < items.length) {
      const item = items[next++];
      try {
        await task(item);
      } catch (e) {
        failures.push(e);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, Math.floor(concurrency) || 1), items.length) }, worker));
  if (failures.length) throw failures[0];
}
