# Changelog

## 0.1.0 (unreleased)

First release.

- `seal` and `open`: chunked XSalsa20-Poly1305 with each chunk's index and a last-chunk flag in its nonce, so reordered, dropped, repeated or cut-off chunks fail to open. Pauses between chunks; configurable chunk size and magic. `generateKey`.
- `sealJson` and `openJson`: a JSON value as sealed base64 text.
- Item files: `sealItem` and `openItem` bind bytes to an id; `opaqueName` makes keyed HMAC-SHA-512 file names; `planSync`, `planRestore` and `runInTurns` plan and run uploads, removals and fetches.
- `createDriveClient`: list (paged), upload (multipart, or resumable past 5 MiB), download and delete in Drive's `appDataFolder`, with a fresh token after a 401 and backed-off retries when Drive asks to slow down.
- `takeSnapshot` and `restoreSnapshot`: a SQLite database as JSON and back, over a minimal `SqlDb` interface, with `skipTables`.
- Base64 and UTF-8 helpers with no dependencies.
