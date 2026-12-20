import nacl from 'tweetnacl';

import { utf8Decode, utf8Encode } from './bytes.js';
import { open, seal, type OpenOptions, type SealOptions } from './seal.js';

/*
 * Items stored one file each, such as photos or attachments. Each is sealed
 * with a line of JSON naming the item before its bytes, so a file swapped for
 * another item's file in storage doesn't open as it. Each file's name is a
 * keyed hash of the item's id: the same every time, so an item goes up once,
 * and it says which item it holds only to someone with the key.
 */

const NEWLINE = 0x0a;
/** The longest header line accepted, in bytes. */
const MAX_HEAD = 1024;
const BLOCK = 128;

/** Options for `sealItem`. */
export interface SealItemOptions extends SealOptions {
  /** The header's field name. Default `id`. Both sides must use the same. */
  field?: string;
}

/** Options for `openItem`. */
export interface OpenItemOptions extends OpenOptions {
  /** The header's field name. Default `id`. Both sides must use the same. */
  field?: string;
}

/**
 * Seals an item's bytes behind a header line `{"<field>":"<id>"}` and a
 * newline. Throws a RangeError when the header line is over 1024 bytes.
 */
export async function sealItem(id: string, bytes: Uint8Array, key: Uint8Array, options: SealItemOptions = {}): Promise<Uint8Array> {
  const head = utf8Encode(JSON.stringify({ [options.field ?? 'id']: id }));
  if (head.length > MAX_HEAD) throw new RangeError('the id is too long');
  const plain = new Uint8Array(head.length + 1 + bytes.length);
  plain.set(head);
  plain[head.length] = NEWLINE;
  plain.set(bytes, head.length + 1);
  return seal(plain, key, options);
}

/** Item `id`'s bytes, or null if the file won't open with the key or holds another item. */
export async function openItem(sealed: Uint8Array, key: Uint8Array, id: string, options: OpenItemOptions = {}): Promise<Uint8Array | null> {
  const plain = await open(sealed, key, options);
  if (!plain) return null;
  const end = plain.indexOf(NEWLINE);
  if (end < 0 || end > MAX_HEAD) return null;
  try {
    const head = JSON.parse(utf8Decode(plain.subarray(0, end))) as Record<string, unknown> | null;
    if (head?.[options.field ?? 'id'] !== id) return null;
  } catch {
    return null;
  }
  return plain.slice(end + 1);
}

/** HMAC-SHA-512 (RFC 2104) with tweetnacl's SHA-512: 64 bytes. */
export function hmacSha512(key: Uint8Array, message: Uint8Array): Uint8Array {
  const k = new Uint8Array(BLOCK);
  k.set(key.length > BLOCK ? nacl.hash(key) : key);
  const inner = new Uint8Array(BLOCK + message.length);
  const outer = new Uint8Array(BLOCK + 64);
  for (let i = 0; i < BLOCK; i++) {
    inner[i] = k[i] ^ 0x36;
    outer[i] = k[i] ^ 0x5c;
  }
  inner.set(message, BLOCK);
  outer.set(nacl.hash(inner), BLOCK);
  return nacl.hash(outer);
}

/** Options for `opaqueName`. */
export interface NameOptions {
  /** Text before the hash, such as `item-`. Default none. */
  prefix?: string;
  /** Separates names made for different uses with the same key. Default `driveseal-name`. */
  tag?: string;
}

/**
 * A file name for item `id` that only someone with the key can link to it:
 * the prefix and the first 16 bytes, in hex, of
 * HMAC-SHA-512(key, UTF-8(tag) || 0x00 || UTF-8(id)).
 *
 * Files already stored under names made another way keep them: pass your own
 * naming function as `nameOf` to `planSync` and `planRestore` instead.
 */
export function opaqueName(key: Uint8Array, id: string, options: NameOptions = {}): string {
  const tag = utf8Encode(options.tag ?? 'driveseal-name');
  const id8 = utf8Encode(id);
  const message = new Uint8Array(tag.length + 1 + id8.length);
  message.set(tag);
  message.set(id8, tag.length + 1);
  let hex = '';
  for (const b of hmacSha512(key, message).subarray(0, 16)) hex += b.toString(16).padStart(2, '0');
  return (options.prefix ?? '') + hex;
}
