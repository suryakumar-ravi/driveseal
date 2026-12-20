import nacl from 'tweetnacl';

import { concatBytes } from './bytes.js';

/*
 * Sealed bytes, version 1.
 *
 *   magic (4 bytes) | prefix (16 random bytes) | chunk | chunk | ...
 *   chunk = length (4 bytes, big-endian) | secretbox(plain piece, nonce, key)
 *   nonce = prefix (16) | chunk index (4, big-endian) | last flag (4: 1 for the last chunk, else 0)
 *
 * Each chunk is a secretbox (XSalsa20-Poly1305) of up to `chunkSize` bytes of
 * the plain text. The nonce binds each chunk to its place and says whether it
 * is the last, so chunks that are reordered, dropped, repeated or cut off,
 * and bytes added at the end, all fail to open. The random prefix makes every
 * sealing of the same bytes different and keeps nonces from repeating.
 */

/** The key length: 32 bytes. */
export const KEY_LENGTH = nacl.secretbox.keyLength;
/** The default magic: "DSL" and version 1. */
export const DEFAULT_MAGIC: readonly number[] = [0x44, 0x53, 0x4c, 0x01];
/** The default plain bytes per chunk: 256 KiB. */
export const DEFAULT_CHUNK_SIZE = 256 * 1024;

const PREFIX = 16;
const LENGTH = 4;

/** Options for `open`. */
export interface OpenOptions {
  /**
   * Called between chunks, to let other work run on a slow device. Default:
   * yields to the event loop with `setTimeout(0)`. Pass `null` not to pause.
   */
  pause?: (() => Promise<void>) | null;
  /**
   * Four bytes at the start that mark the format. Default: `DEFAULT_MAGIC`.
   * Data sealed with one magic opens only with the same magic.
   */
  magic?: ArrayLike<number>;
}

/** Options for `seal`. */
export interface SealOptions extends OpenOptions {
  /** Plain bytes per chunk. Default: `DEFAULT_CHUNK_SIZE`. Readers don't need to know it. */
  chunkSize?: number;
}

const yieldToLoop = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function checkKey(key: Uint8Array): void {
  if (!(key instanceof Uint8Array) || key.length !== KEY_LENGTH) throw new TypeError(`the key must be ${KEY_LENGTH} bytes`);
}

function checkMagic(magic: ArrayLike<number>): Uint8Array {
  const bytes = Array.from(magic);
  if (bytes.length !== 4 || bytes.some((b) => !Number.isInteger(b) || b < 0 || b > 255)) throw new TypeError('magic must be 4 bytes');
  return Uint8Array.from(bytes);
}

function nonceFor(prefix: Uint8Array, index: number, last: boolean): Uint8Array {
  const nonce = new Uint8Array(nacl.secretbox.nonceLength);
  nonce.set(prefix);
  const view = new DataView(nonce.buffer);
  view.setUint32(PREFIX, index);
  view.setUint32(PREFIX + 4, last ? 1 : 0);
  return nonce;
}

/**
 * A new random 32-byte key, from tweetnacl's random source
 * (`crypto.getRandomValues`, or whatever was given to `nacl.setPRNG`).
 */
export function generateKey(): Uint8Array {
  return nacl.randomBytes(KEY_LENGTH);
}

/**
 * Seals bytes with a 32-byte key: chunked XSalsa20-Poly1305 whose nonces carry
 * each chunk's index and a last-chunk flag. Empty input seals to one empty
 * chunk. Throws a TypeError on a key that isn't 32 bytes or a bad magic.
 */
export async function seal(plain: Uint8Array, key: Uint8Array, options: SealOptions = {}): Promise<Uint8Array> {
  checkKey(key);
  const magic = checkMagic(options.magic ?? DEFAULT_MAGIC);
  const chunkSize = options.chunkSize ?? DEFAULT_CHUNK_SIZE;
  if (!Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > 0x7fffffff) throw new RangeError('chunkSize must be a positive whole number');
  const pause = options.pause === undefined ? yieldToLoop : options.pause;
  const prefix = nacl.randomBytes(PREFIX);
  const count = Math.max(1, Math.ceil(plain.length / chunkSize));
  const parts: Uint8Array[] = [magic, prefix];
  for (let i = 0; i < count; i++) {
    if (i && pause) await pause();
    const box = nacl.secretbox(plain.subarray(i * chunkSize, (i + 1) * chunkSize), nonceFor(prefix, i, i === count - 1), key);
    const length = new Uint8Array(LENGTH);
    new DataView(length.buffer).setUint32(0, box.length);
    parts.push(length, box);
  }
  return concatBytes(parts);
}

/**
 * The original bytes, or null if the key is wrong, the magic differs, or
 * anything was changed. Never returns part of the data. Throws a TypeError
 * only on a key that isn't 32 bytes or a bad magic.
 */
export async function open(sealed: Uint8Array, key: Uint8Array, options: OpenOptions = {}): Promise<Uint8Array | null> {
  checkKey(key);
  const magic = checkMagic(options.magic ?? DEFAULT_MAGIC);
  const pause = options.pause === undefined ? yieldToLoop : options.pause;
  if (sealed.length < magic.length + PREFIX || magic.some((b, i) => sealed[i] !== b)) return null;
  const prefix = sealed.subarray(magic.length, magic.length + PREFIX);
  const view = new DataView(sealed.buffer, sealed.byteOffset, sealed.byteLength);
  const parts: Uint8Array[] = [];
  let at = magic.length + PREFIX;
  for (let i = 0; at < sealed.length; i++) {
    if (i && pause) await pause();
    if (at + LENGTH > sealed.length) return null;
    const end = at + LENGTH + view.getUint32(at);
    if (end > sealed.length) return null;
    const plain = nacl.secretbox.open(sealed.subarray(at + LENGTH, end), nonceFor(prefix, i, end === sealed.length), key);
    if (!plain) return null;
    parts.push(plain);
    at = end;
  }
  return parts.length ? concatBytes(parts) : null;
}
