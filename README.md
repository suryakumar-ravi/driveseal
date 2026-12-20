# driveseal

[![npm](https://img.shields.io/npm/v/driveseal.svg)](https://www.npmjs.com/package/driveseal) [![CI](https://github.com/suryakumar-ravi/driveseal/actions/workflows/ci.yml/badge.svg)](https://github.com/suryakumar-ravi/driveseal/actions/workflows/ci.yml)

On npm: **[driveseal](https://www.npmjs.com/package/driveseal)**

**End-to-end encrypted backups to Google Drive's hidden app data folder, for React Native / Expo, browsers and Node.** Encrypt on the device with a key the app holds, upload to the `appDataFolder` the user can't browse, and restore on a new device. Includes SQLite backup and restore.

## What it solves

An app that keeps its data on the device needs a backup that survives a lost or replaced phone, without running storage of its own and without anyone else being able to read it. Google Drive's app data folder is free to the app, private to it, and counts against the user's own storage; driveseal adds what is missing around it: authenticated encryption that holds up for multi-megabyte data (chunks can't be reordered, dropped or cut off unnoticed), a small Drive REST client with the retries Drive needs, per-item files for photos and other large blobs, and a SQLite snapshot you can seal and put back.

**Use this when you need:**

- an encrypted backup of app data in the user's Google Drive, hidden from their file list (`drive.appdata` scope);
- client-side, end-to-end encryption where Google never sees plain data;
- backup and restore of an Expo / React Native app's SQLite database (`expo-sqlite` or any async binding with the same four calls);
- photos, voice clips or other large items backed up as files of their own, uploaded once, with names that don't reveal which item they hold;
- to keep opening data an earlier version of your app sealed (custom magic bytes, header field and file names are options);
- a dependency-light library: plain TypeScript, one peer dependency (`tweetnacl`), no native code.

**When not to use it:**

- you need files the user can see and open in Drive (use the `drive.file` scope and Drive's own API);
- you need sync between devices in real time, or merging of edits: this is backup and restore;
- you can't keep a key safe somewhere (see [Key management](#key-management-is-yours)): without the key, nothing opens;
- your data is many hundreds of megabytes in one piece: sealing holds it in memory.

## Install

```sh
npm install driveseal tweetnacl
```

`tweetnacl` is a peer dependency, so your app and driveseal share one copy (npm 7+ installs it for you).

Browsers and Node 20+ need nothing else. **React Native / Expo** needs a secure random source for keys and nonces: see [React Native and Expo](#react-native-and-expo).

## Quick start

```ts
import { createDriveClient, generateKey, openJson, sealJson } from 'driveseal';

// Your sign-in library's way to get an OAuth access token with the drive.appdata scope.
declare function getAccessToken(): Promise<string>;

const drive = createDriveClient({ getToken: getAccessToken });

// A 32-byte key. Store it somewhere that survives a new device (see Key management).
const key = generateKey();

// Back up any JSON value.
const text = await sealJson({ settings: { theme: 'dark' }, notes: ['first'] }, key);
await drive.upload({ name: 'backup', data: text });

// Restore the newest backup.
const [latest] = await drive.list({ name: 'backup', orderBy: 'modifiedTime desc', pageSize: 1, maxPages: 1 });
const restored = latest ? await openJson(await drive.downloadText(latest.id), key) : null;
// null: no backup, the wrong key, or the file was changed.
```

## Key management is yours

driveseal seals with a **32-byte key you supply** and never stores, derives, sends or recovers it. Losing the key loses the backup. Where the key lives is the most important security decision, and it is the app's:

- **Held by your server** for the signed-in account: restores on a new device after signing in. Whoever runs the server can open backups they can also download.
- **From a passphrase** through a slow key derivation function (Argon2id, scrypt): only the user can open backups, and a forgotten passphrase loses them.
- **In the platform keystore** (Keychain, Android Keystore): survives app restarts but not a lost device unless the keystore itself syncs.

`generateKey()` makes a random key. Store it, or a way to get it back, before the first backup.

## API

### seal

```ts
import { open, seal } from 'driveseal';

const sealed = await seal(bytes, key);           // Uint8Array
const plain = await open(sealed, key);           // Uint8Array, or null
```

| Option | Default | |
|---|---|---|
| `chunkSize` | 256 KiB (`DEFAULT_CHUNK_SIZE`) | Plain bytes per chunk (`seal` only). Readers don't need to know it. |
| `pause` | `setTimeout(0)` | Called between chunks to let other work run. `null` for none. |
| `magic` | `DSL` 0x01 (`DEFAULT_MAGIC`) | The four bytes that start the data, as numbers or a `Uint8Array`. Both sides must agree. |

`open` returns `null`, never partial data, when the key is wrong, the magic differs, or anything was changed. Both throw a `TypeError` only for a key that isn't 32 bytes (`KEY_LENGTH`) or a magic that isn't 4 bytes.

#### The construction, exactly

```
sealed = magic (4 bytes) || prefix (16 random bytes) || chunk_0 || chunk_1 || ... || chunk_{n-1}
chunk_i = len_i (4 bytes, big-endian) || box_i
box_i  = XSalsa20-Poly1305 secretbox(piece_i, nonce_i, key)      (tweetnacl's nacl.secretbox)
nonce_i = prefix (16 bytes) || i (4 bytes, big-endian) || last_i (4 bytes, big-endian: 1 if i = n-1, else 0)
```

The plain text is split into pieces of `chunkSize` bytes (the last may be shorter); empty input is one empty piece, so `n ≥ 1`. `len_i` is the length of `box_i`, which is the piece's length plus a 16-byte Poly1305 tag.

To open, a reader walks the chunks from byte 20. For chunk `i` it opens `box_i` with `nonce_i`, setting `last_i` to 1 exactly when that chunk ends at the end of the data. So:

- **Reordered, dropped or repeated chunks** fail, because each chunk opens only at its own index.
- **Cut off** after any whole chunk fails, because the chunk now at the end was sealed as not last. Cut inside a chunk fails its length or tag.
- **Bytes added** at the end fail, because the real last chunk is no longer at the end.
- **Any changed byte** fails a tag, a length or the magic.

The random 16-byte prefix gives each sealing its own nonces, so the same key can seal up to about 2^64 items before a nonce is likely to repeat. Sealing does not hide the data's length, to within a chunk's tag. The format is fixed for 1.x: data sealed by any 1.x release opens with every later one.

### Sealed JSON

`sealJson(value, key, options?)` gives base64 text: JSON, then UTF-8, then `seal`, then base64. `openJson(text, key, options?)` gives the value back, or `null` when the text isn't base64, won't open, or isn't JSON. `null` itself can't be sealed (it throws), so a `null` result always means "didn't open". Options are those of `seal` and `open`.

### Item files

For items that are files of their own (photos, voice clips, attachments), so a backup never holds them all in memory and each goes up once.

- `sealItem(id, bytes, key, { field })` seals bytes behind a header line `{"<field>":"<id>"}` (field `id` by default). `openItem(sealed, key, id, { field })` returns `null` if the file holds another item, so files swapped in storage don't open as each other.
- `opaqueName(key, id, { prefix, tag })` names an item's file so only someone with the key can tell which item it holds: the prefix and the first 16 bytes, in hex, of `HMAC-SHA-512(key, UTF-8(tag) || 0x00 || UTF-8(id))`. The same id gives the same name.
- `planSync(items, remoteFiles, nameOf)` says which items to upload, which files to keep and which to remove (orphans and second copies). `planRestore(items, remoteFiles, nameOf)` says which files to fetch for items whose bytes are missing. Items are `{ id, here }`; files need a `name`.
- `nameOf` is any function from an id to a file name: `(id) => opaqueName(key, id)` for new apps, or **the naming your files already have in storage**. Never rename files people already have; pass the old naming function instead.
- `runInTurns(items, n, task)` runs a task over items `n` at a time and stops at the first failure.

```ts
import { opaqueName, planSync, runInTurns, sealItem } from 'driveseal';

const nameOf = (id: string) => opaqueName(key, id, { prefix: 'item-' });
const remote = await drive.list({ appProperties: { kind: 'item' } });
const plan = planSync(itemsOnDevice, remote, nameOf);
await runInTurns(plan.upload, 3, async (id) => {
  const data = await sealItem(id, await readItem(id), key);
  await drive.upload({ name: nameOf(id), data, appProperties: { kind: 'item' } });
});
// After the main backup is in:
await runInTurns(plan.remove, 3, (f) => drive.remove(f.id));
```

### drive

```ts
const drive = createDriveClient({ getToken, onStaleToken, fetch, wait, retries });
```

| Method | |
|---|---|
| `list({ name, appProperties, orderBy, pageSize, maxPages })` | Every matching file, page by page (1000 a page, at most 100 pages by default). Trashed files are left out. `{ orderBy: 'modifiedTime desc', pageSize: 20, maxPages: 1 }` gives the 20 newest. |
| `upload({ name, data, mimeType, appProperties, resumable })` | Creates a file. `data` is bytes, or text sent as UTF-8. Up to 5 MiB (`MULTIPART_MAX`) goes in one multipart request; larger, or any size with `resumable: true`, uses a resumable session in one PUT. |
| `download(id)`, `downloadText(id)` | A file's contents. |
| `remove(id)` | Deletes a file; one already gone is fine. |

Files come back as `DriveFile`: `{ id, name, size, modifiedAt, mimeType, appProperties }`. Use `appProperties` to mark files (an account id, a kind) and to find them again. Failures throw `DriveError` with the HTTP `status` (0 for no connection) and Google's `reason`, such as `storageQuotaExceeded`.

Retries:

- **401**: calls `onStaleToken(token)` (forget the token, so the next `getToken()` is fresh), then tries once more.
- **429, or 403 with `rateLimitExceeded` / `userRateLimitExceeded`**: waits about 1, 2, 4 seconds (plus up to 0.5 s of jitter) and tries again, up to `retries` (3) times. Drive refused the request, so retrying can't create a second file.
- **500, 502, 503, 504**: retried the same way for downloads, lists and deletes only. Uploads are not retried on server errors, since the file may already have been created.

The app data folder is private to your OAuth client: the user can't browse it, but can see its total size and delete it in Drive's settings, and it counts against their storage. Your OAuth consent screen must request `https://www.googleapis.com/auth/drive.appdata` (exported as `DRIVE_APPDATA_SCOPE`).

### snapshot

For apps whose data is in SQLite. `takeSnapshot(db, { skipTables })` reads every table in one transaction into `{ schema, tables }`, where `schema` is `PRAGMA user_version` and bytes become `{ b64 }`. `restoreSnapshot(db, snapshot, { skipTables })` inserts the rows into an **empty database at the same schema version**, in one transaction; skipped tables are left alone.

```ts
import { isSnapshot, openJson, restoreSnapshot, sealJson, takeSnapshot } from 'driveseal';

const text = await sealJson(await takeSnapshot(db, { skipTables: ['cache'] }), key);
// ... later, on a fresh database created at the snapshot's schema version:
const snapshot = await openJson(text, key);
if (isSnapshot(snapshot)) await restoreSnapshot(db, snapshot);
// then run your migrations from snapshot.schema to the current version.
```

`db` needs four methods, the shape of `expo-sqlite`'s `SQLiteDatabase` and most async SQLite bindings: `runAsync`, `getAllAsync`, `getFirstAsync` and `withTransactionAsync`. When the transaction call passes no handle to its task, statements run on `db` itself. Table and column names are checked against the database, never taken from the snapshot alone, so a damaged snapshot can't run SQL of its own; a mismatch throws `SnapshotMismatch`. Creating the schema and migrating are the app's job.

### Helpers

`toBase64` and `fromBase64` (standard base64 with padding; `btoa`/`atob` when present, plain code otherwise, same output), `utf8Encode` and `utf8Decode` (`TextEncoder`/`TextDecoder` when present; decoding throws on bad UTF-8 either way), and `hmacSha512`.

## React Native and Expo

- **Random source.** tweetnacl needs `crypto.getRandomValues` for `generateKey` and each seal's prefix, and Hermes doesn't have it. Either import [`react-native-get-random-values`](https://github.com/LinusU/react-native-get-random-values) once at the top of your entry file, or give tweetnacl a source yourself before any sealing, for example with `expo-crypto`:

  ```ts
  import { getRandomBytes } from 'expo-crypto';
  import nacl from 'tweetnacl';

  nacl.setPRNG((out, n) => {
    for (let at = 0; at < n; at += 1024) out.set(getRandomBytes(Math.min(1024, n - at)), at);
  });
  ```

  Because `tweetnacl` is a peer dependency, the copy you set is the one driveseal uses. Without a source, `seal` and `generateKey` throw `no PRNG`; `open` needs none.
- **Speed.** Base64 goes through Hermes's `btoa`/`atob` and UTF-8 through `TextEncoder`/`TextDecoder` when present, with plain-code fallbacks. Sealing pauses between 256 KiB chunks so the UI keeps drawing; pass `pause: null` in background tasks.
- **Metro.** driveseal is ESM with an `exports` map (`types`, `import`, `default`); Metro 0.82+ resolves it with package exports on, the default since then.
- **SQLite.** `expo-sqlite`'s database object fits `SqlDb` as it is. To keep other queries out of the snapshot's transaction, give it an exclusive one:

  ```ts
  import type { SqlDb, SqlValue } from 'driveseal';

  const snapshotDb: SqlDb = {
    runAsync: (sql, params) => db.runAsync(sql, params),
    getAllAsync: <T,>(sql: string, params: SqlValue[]) => db.getAllAsync<T>(sql, params),
    getFirstAsync: <T,>(sql: string, params: SqlValue[]) => db.getFirstAsync<T>(sql, params),
    withTransactionAsync: (task) => db.withExclusiveTransactionAsync((txn) => task(txn)),
  };
  ```

## Limits

- A snapshot is built in memory as one JSON value; keep large blobs out of it (`skipTables`) and store them as item files instead.
- A resumable upload sends the whole file in one request and does not resume a broken one; very large files on poor connections may need a client of their own.
- `seal` and `open` hold the whole input and output in memory.
- Signing in and getting tokens are not included.

## License

MIT
