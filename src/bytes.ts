/*
 * Byte helpers with no dependencies: UTF-8 and base64. Each uses the
 * platform's own encoder when there is one (TextEncoder, TextDecoder, btoa,
 * atob), which is much faster on megabytes, and plain code otherwise. Both
 * ways give the same output.
 */

/** Text as UTF-8 bytes. Lone surrogates become U+FFFD. */
export function utf8Encode(text: string): Uint8Array {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text);
  const out: number[] = [];
  for (let i = 0; i < text.length; i++) {
    let c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      const d = text.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00);
        i++;
      } else c = 0xfffd;
    } else if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd;
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  return Uint8Array.from(out);
}

/**
 * A strict platform decoder, or null when there is none: no TextDecoder, or
 * one that can't refuse bad bytes (some polyfills throw on `fatal`).
 */
function strictDecoder(): { decode(bytes: Uint8Array): string } | null {
  if (typeof TextDecoder === 'undefined') return null;
  try {
    return new TextDecoder('utf-8', { fatal: true });
  } catch {
    return null;
  }
}

/** UTF-8 bytes as text. Throws a TypeError on bytes that are not valid UTF-8. */
export function utf8Decode(bytes: Uint8Array): string {
  const decoder = strictDecoder();
  if (decoder) {
    try {
      return decoder.decode(bytes);
    } catch {
      throw new TypeError('not valid UTF-8');
    }
  }
  const parts: string[] = [];
  let out = '';
  for (let i = 0; i < bytes.length; ) {
    const b = bytes[i];
    let c: number;
    let n: number;
    let min: number;
    if (b < 0x80) [c, n, min] = [b, 0, 0];
    else if (b >= 0xc2 && b < 0xe0) [c, n, min] = [b & 31, 1, 0x80];
    else if (b >= 0xe0 && b < 0xf0) [c, n, min] = [b & 15, 2, 0x800];
    else if (b >= 0xf0 && b < 0xf5) [c, n, min] = [b & 7, 3, 0x10000];
    else throw new TypeError('not valid UTF-8');
    if (i + n >= bytes.length + (n ? 0 : 1)) throw new TypeError('not valid UTF-8');
    for (let k = 1; k <= n; k++) {
      const x = bytes[i + k];
      if ((x & 0xc0) !== 0x80) throw new TypeError('not valid UTF-8');
      c = (c << 6) | (x & 63);
    }
    if (c < min || c > 0x10ffff || (c >= 0xd800 && c <= 0xdfff)) throw new TypeError('not valid UTF-8');
    out += String.fromCodePoint(c);
    if (out.length >= 8192) {
      parts.push(out);
      out = '';
    }
    i += n + 1;
  }
  parts.push(out);
  return parts.join('');
}

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const LOOKUP = new Int16Array(128).fill(-1);
for (let i = 0; i < ALPHABET.length; i++) LOOKUP[ALPHABET.charCodeAt(i)] = i;

/**
 * Bytes per slice: a multiple of 3, so slices encode to whole base64 groups
 * and join cleanly, and small enough to spread into `String.fromCharCode`.
 */
const SLICE = 3 * 4096;

/** Bytes as standard base64, with padding. */
export function toBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  if (typeof btoa === 'function') {
    for (let s = 0; s < bytes.length; s += SLICE) parts.push(btoa(String.fromCharCode(...bytes.subarray(s, s + SLICE))));
    return parts.join('');
  }
  for (let s = 0; s < bytes.length; s += SLICE) {
    const end = Math.min(bytes.length, s + SLICE);
    const chars: string[] = [];
    for (let i = s; i < end; i += 3) {
      const a = bytes[i];
      const b = i + 1 < end ? bytes[i + 1] : 0;
      const c = i + 2 < end ? bytes[i + 2] : 0;
      chars.push(
        ALPHABET[a >> 2],
        ALPHABET[((a & 3) << 4) | (b >> 4)],
        i + 1 < end ? ALPHABET[((b & 15) << 2) | (c >> 6)] : '=',
        i + 2 < end ? ALPHABET[c & 63] : '=',
      );
    }
    parts.push(chars.join(''));
  }
  return parts.join('');
}

/** Standard base64 (whitespace ignored) as bytes. Throws a TypeError on anything that is not base64. */
export function fromBase64(text: string): Uint8Array {
  const clean = text.replace(/\s+/g, '');
  if (clean.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) throw new TypeError('not base64');
  const pad = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  const out = new Uint8Array((clean.length / 4) * 3 - pad);
  let at = 0;
  if (typeof atob === 'function') {
    const step = (SLICE / 3) * 4;
    for (let s = 0; s < clean.length; s += step) {
      const bin = atob(clean.slice(s, s + step));
      for (let j = 0; j < bin.length; j++) out[at++] = bin.charCodeAt(j);
    }
    return out;
  }
  for (let i = 0; i < clean.length; i += 4) {
    const a = LOOKUP[clean.charCodeAt(i)];
    const b = LOOKUP[clean.charCodeAt(i + 1)];
    const c = clean[i + 2] === '=' ? 0 : LOOKUP[clean.charCodeAt(i + 2)];
    const d = clean[i + 3] === '=' ? 0 : LOOKUP[clean.charCodeAt(i + 3)];
    const n = (a << 18) | (b << 12) | (c << 6) | d;
    out[at++] = n >> 16;
    if (at < out.length) out[at++] = (n >> 8) & 255;
    if (at < out.length) out[at++] = n & 255;
  }
  return out;
}

/** Byte arrays joined into one. */
export function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
