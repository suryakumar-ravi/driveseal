import { fromBase64, toBase64, utf8Decode, utf8Encode } from './bytes.js';
import { open, seal, type OpenOptions, type SealOptions } from './seal.js';

/**
 * A JSON value sealed into base64 text, ready to store as a text file:
 * JSON, then UTF-8, then `seal`, then base64. Throws a TypeError for `null`
 * (`openJson` uses null to say the text didn't open) and for values with no
 * JSON form.
 */
export async function sealJson(value: unknown, key: Uint8Array, options: SealOptions = {}): Promise<string> {
  if (value === null) throw new TypeError('null has no sealed form');
  const json = JSON.stringify(value);
  if (json === undefined) throw new TypeError('the value has no JSON form');
  return toBase64(await seal(utf8Encode(json), key, options));
}

/**
 * The value `sealJson` sealed, or null when the text isn't base64, won't open
 * with the key, or isn't JSON. Check the value's shape before using it.
 */
export async function openJson(text: string, key: Uint8Array, options: OpenOptions = {}): Promise<unknown> {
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
