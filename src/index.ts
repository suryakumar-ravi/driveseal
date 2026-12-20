/**
 * driveseal: sealed backups in Google Drive's hidden app data folder.
 *
 * @packageDocumentation
 */
export { fromBase64, toBase64, utf8Decode, utf8Encode } from './bytes.js';
export { DEFAULT_CHUNK_SIZE, DEFAULT_MAGIC, generateKey, KEY_LENGTH, open, seal, type OpenOptions, type SealOptions } from './seal.js';
export { openJson, sealJson } from './json.js';
export { hmacSha512, opaqueName, openItem, sealItem, type NameOptions, type OpenItemOptions, type SealItemOptions } from './items.js';
export { planRestore, planSync, runInTurns, type LocalItem, type NamedFile, type SyncPlan } from './sync.js';
export {
  createDriveClient,
  DRIVE_APPDATA_SCOPE,
  DriveError,
  MULTIPART_MAX,
  type DriveClient,
  type DriveClientOptions,
  type DriveFile,
  type ListQuery,
  type UploadInput,
} from './drive.js';
export {
  isSnapshot,
  restoreSnapshot,
  SnapshotMismatch,
  takeSnapshot,
  type SnapBytes,
  type Snapshot,
  type SnapshotOptions,
  type SnapValue,
  type SqlDb,
  type SqlValue,
  type TableRows,
} from './snapshot.js';
