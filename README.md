# driveseal

**Sealed backups in Google Drive's hidden app folder.** Encrypt data on the device with a key the app holds, store it where only the app can see it, and read it back, with nothing readable leaving the device.

- **seal**: chunked authenticated encryption (XSalsa20-Poly1305) that notices chunks reordered, dropped, repeated or cut off, and pauses between chunks so slow devices stay responsive.
- **drive**: a small client for Drive's `appDataFolder` (scope `drive.appdata`): list with paging, upload, download and delete, with retries when Drive asks to slow down. You bring the access token.
- **snapshot** (optional): every table of a SQLite database as JSON, and back, over a four-method interface.

Plain TypeScript with one dependency, [`tweetnacl`](https://github.com/dchest/tweetnacl-js). Runs in browsers, Node 18+ and React Native.

> **Status: 0.1.** The API may change before 1.0. The sealed format is versioned by its first four bytes; data sealed with version 1 will always open.

## Install

```sh
npm install driveseal
```

React Native has no secure random source built in, which `tweetnacl` needs to make nonces. Install a `crypto.getRandomValues` polyfill (such as `react-native-get-random-values`, imported once at app start) or call `nacl.setPRNG` yourself. Browsers and Node need nothing.

## Key management is yours

driveseal seals with a **32-byte key you supply** and never stores, derives, sends or recovers it. Losing the key loses the backup. Where the key lives is the most important security decision, and it is the app's:

- **Held by your server** for the signed-in account: restores on a new device after signing in. Whoever runs the server can open backups they can also download.
- **From a passphrase** through a slow key derivation function (Argon2id, scrypt): only the user can open backups, and a forgotten passphrase loses them.
- **In the platform keystore** (Keychain, Android Keystore): survives app restarts but not a lost device unless the keystore itself syncs.

`generateKey()` makes a random key. Store it, or a way to get it back, before the first backup.

## Quick start

```ts
import { createDriveClient, openJson, sealJson } from 'driveseal';

const drive = createDriveClient({
  // An OAuth access token with the drive.appdata scope, from your sign-in library.
  getToken: () => auth.accessToken(),
  onStaleToken: () => auth.refresh(),
});

// Back up.
const text = await sealJson({ settings, notes }, key);
await drive.upload({ name: 'backup', data: text, appProperties: { kind: 'main' } });

// Restore the newest.
const [latest] = await drive.list({ name: 'backup', orderBy: 'modifiedTime desc' });
const data = latest ? await openJson(await drive.downloadText(latest.id), key) : null;
// null: wrong key, or the file was changed.
```

## seal

```ts
import { open, seal } from 'driveseal';

const sealed = await seal(bytes, key);           // Uint8Array
const plain = await open(sealed, key);           // Uint8Array, or null
```

| Option | Default | |
|---|---|---|
| `chunkSize` | 256 KiB | Plain bytes per chunk. Readers don't need to know it. |
| `pause` | `setTimeout(0)` | Called between chunks to let other work run. `null` for none. |
| `magic` | `DSL` 0x01 | The four bytes that start the data. Both sides must agree. |

`open` returns `null`, never partial data, when the key is wrong, the magic differs, or anything was changed. It throws only on a key that isn't 32 bytes.

### The construction, exactly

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

The random 16-byte prefix gives each sealing its own nonces, so the same key can seal up to about 2^64 items before a nonce is likely to repeat. Sealing does not hide the data's length, to within a chunk's tag.

### Sealed JSON and item files

- `sealJson(value, key)` gives base64 text (JSON, then UTF-8, then `seal`, then base64), and `openJson(text, key)` gives the value back or `null`.
- `sealItem(id, bytes, key)` seals bytes behind a header line `{"id":"<id>"}`, and `openItem(sealed, key, id)` returns `null` if the file holds another item. Use it when each item (a photo, an attachment) is its own file, so files swapped in storage don't open as each other.
- `opaqueName(key, id, { prefix, tag })` names an item's file so only someone with the key can tell which item it holds: the prefix and the first 16 bytes, in hex, of `HMAC-SHA-512(key, UTF-8(tag) || 0x00 || UTF-8(id))`. The same id gives the same name, so each item goes up once.
- `planSync(items, remoteFiles, nameOf)` says which items to upload, which files to keep and which to remove (orphans and second copies). `planRestore` says which files to fetch for items whose bytes are missing. `runInTurns(items, n, task)` runs a task over items `n` at a time and stops at the first failure.

## drive

```ts
const drive = createDriveClient({ getToken, onStaleToken, fetch, wait, retries });
```

| Method | |
|---|---|
| `list({ name, appProperties, orderBy, pageSize, maxPages })` | Every matching file, page by page (1000 a page, at most 100 pages by default). Trashed files are left out. |
| `upload({ name, data, mimeType, appProperties })` | Creates a file. `data` is bytes, or text sent as UTF-8. Up to 5 MiB goes in one multipart request; larger uses a resumable session in one PUT. |
| `download(id)`, `downloadText(id)` | A file's contents. |
| `remove(id)` | Deletes a file; one already gone is fine. |

Files come back as `{ id, name, size, modifiedAt, mimeType, appProperties }`. Failures throw `DriveError` with the HTTP `status` (0 for no connection) and Google's `reason`, such as `storageQuotaExceeded`.

Retries:

- **401**: calls `onStaleToken(token)`, then tries once more with a new `getToken()`.
- **429, or 403 with `rateLimitExceeded` / `userRateLimitExceeded`**: waits about 1, 2, 4 seconds (plus up to 0.5 s of jitter) and tries again, up to `retries` (3) times. Drive refused the request, so retrying can't create a second file.
- **500, 502, 503, 504**: retried the same way for downloads, lists and deletes only. Uploads are not retried on server errors, since the file may already have been created.

The app data folder is private to your OAuth client: the user can't browse it, but can see its total size and delete it in Drive's settings, and it counts against their storage. Your OAuth consent screen must request `https://www.googleapis.com/auth/drive.appdata` (exported as `DRIVE_APPDATA_SCOPE`).

## snapshot

For apps whose data is in SQLite. `takeSnapshot(db)` reads every table in one transaction into `{ schema, tables }`, where `schema` is `PRAGMA user_version` and bytes become `{ b64 }`. `restoreSnapshot(db, snapshot)` inserts the rows into an **empty database at the same schema version**, in one transaction.

```ts
import { restoreSnapshot, sealJson, takeSnapshot } from 'driveseal';

const text = await sealJson(await takeSnapshot(db, { skipTables: ['cache'] }), key);
// ... later, on a fresh database created at snapshot.schema:
await restoreSnapshot(db, snapshot);
// then run your migrations from snapshot.schema to the current version.
```

`db` needs four methods, the shape most async SQLite bindings have: `runAsync`, `getAllAsync`, `getFirstAsync` and `withTransactionAsync`. Table and column names are checked against the database, never taken from the snapshot alone, so a damaged snapshot can't run SQL of its own; a mismatch throws `SnapshotMismatch`. Creating the schema and migrating are the app's job.

## Also included

`toBase64`, `fromBase64`, `utf8Encode`, `utf8Decode` (using `TextEncoder`/`TextDecoder` when present), `concatBytes`, `hmacSha512`, `quoteQuery` and `listQuery`.

## Limits

- A snapshot is built in memory as one JSON value; keep large blobs out of it (`skipTables`) and store them as item files instead.
- A resumable upload sends the whole file in one request and does not resume a broken one; very large files on poor connections may need a client of their own.
- `seal` and `open` hold the whole input and output in memory.
- Signing in and getting tokens are not included.

## License

MIT
