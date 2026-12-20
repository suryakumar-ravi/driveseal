# Changelog

## 1.0.0 (unreleased)

The API is frozen: every export has its final name and documentation. The sealed format is unchanged; data sealed by 0.1 opens with 1.0, and with the same key and random prefix both seal to the same bytes.

### Breaking changes from 0.1

- Needs Node 20 or later (Node 18 is past its end of life). Tested on Node 20, 22 and 24.
- **`tweetnacl` is a peer dependency**, no longer a dependency, so the app and driveseal share one copy and a random source set with `nacl.setPRNG` reaches driveseal.
  *Migration:* npm 7 and later install it for you. With other package managers, add it: `npm install tweetnacl`.
- **`concatBytes`, `listQuery` and `quoteQuery` are no longer exported.** They were internal helpers.
  *Migration:* join byte arrays with `Uint8Array.prototype.set`; filter `list` with its `name` and `appProperties` options.
- **`ItemOptions` is renamed `SealItemOptions`**, and `openItem` takes the new `OpenItemOptions` (`OpenOptions` plus `field`).
  *Migration:* rename the type in your imports.
- **`sealJson(null)` throws a `TypeError`**, so `null` from `openJson` always means the text didn't open. `openJson` is now typed `Promise<unknown>`.
  *Migration:* wrap a value that may be null, such as `{ value }`.
- **`SqlDb.withTransactionAsync`'s task takes an optional handle** (`(tx?: SqlDb) => Promise<void>`).
  *Migration:* none for callers; custom `SqlDb` types written against the old signature still fit.

### Added

- `upload({ resumable: true })` sends a file of any size through a resumable session.
- The `magic` option also takes a `Uint8Array`.
- A `default` export condition, for resolvers that match neither `import` nor `require`.

### Changed

- `toBase64` and `fromBase64` use `btoa` and `atob` when present (much faster on Hermes), with the same output as before.
- `utf8Decode` falls back to plain code when `TextDecoder` is missing or can't be strict, and always throws a `TypeError` on bad UTF-8.
- `takeSnapshot` and `restoreSnapshot` run on the database itself when its transaction call passes no handle, as `expo-sqlite`'s `withTransactionAsync` does.

### Tests

- Fixtures sealed by an earlier implementation of the format, with their own magic, item header field and hash-based file names, open and re-seal byte for byte.

## 0.1.0 (2026-12-20)

First release.

- `seal` and `open`: chunked XSalsa20-Poly1305 with each chunk's index and a last-chunk flag in its nonce, so reordered, dropped, repeated or cut-off chunks fail to open. Pauses between chunks; configurable chunk size and magic. `generateKey`.
- `sealJson` and `openJson`: a JSON value as sealed base64 text.
- Item files: `sealItem` and `openItem` bind bytes to an id; `opaqueName` makes keyed HMAC-SHA-512 file names; `planSync`, `planRestore` and `runInTurns` plan and run uploads, removals and fetches.
- `createDriveClient`: list (paged), upload (multipart, or resumable past 5 MiB), download and delete in Drive's `appDataFolder`, with a fresh token after a 401 and backed-off retries when Drive asks to slow down.
- `takeSnapshot` and `restoreSnapshot`: a SQLite database as JSON and back, over a minimal `SqlDb` interface, with `skipTables`.
- Base64 and UTF-8 helpers with no dependencies.
