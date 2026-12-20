import { fromBase64, toBase64, utf8Decode, utf8Encode } from './bytes.js';
import { open, seal, type OpenOptions, type SealOptions } from './seal.js';

/**
 * A JSON value sealed into base64 text, ready to store as a text file:
 * JSON, then UTF-8, then `seal`, then base64.
 */
export async function sealJson(value: unknown, key: Uint8Array, options: SealOptions = {}): Promise<string> {
  const json = JSON.stringify(value);
  if (json === undefined) throw new TypeError('the value has no JSON form');
  return toBase64(await seal(utf8Encode(json), key, options));
}

/** The value `sealJson` sealed, or null when the text won't open with the key or isn't JSON. */
export async function openJson(text: string, key: Uint8Array, options: OpenOptions = {}): Promise<unknown | null> {
  let sealed: Uint8Array;
  try {
    sealed = fromBase64(text);
  } catch {
    return null;
  }
  const plain = await open(sealed, key, options);
  if (!plain) return null;
  try {
    return JSON.parse(utf8Decode(plain)) as unknown;
  } catch {
    return null;
  }
}
