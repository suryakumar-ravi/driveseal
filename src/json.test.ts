import { describe, expect, it } from 'vitest';
import { fromBase64, toBase64 } from './bytes.js';
import { openJson, sealJson } from './json.js';

const key = new Uint8Array(32).fill(9);

describe('sealed JSON', () => {
  it('round-trips a value through base64 text', async () => {
    const value = { name: 'backup', made: 1700000000000, rows: [[1, 'a', null]], text: 'café 🎉' };
    const text = await sealJson(value, key);
    expect(text).toMatch(/^[A-Za-z0-9+/]+=*$/);
    expect(await openJson(text, key)).toEqual(value);
  });

  it('gives null for the wrong key, damaged text or text that is not base64', async () => {
    const text = await sealJson([1, 2, 3], key);
    expect(await openJson(text, new Uint8Array(32))).toBeNull();
    const bytes = fromBase64(text);
    bytes[30] ^= 1;
    expect(await openJson(toBase64(bytes), key)).toBeNull();
    expect(await openJson('not base64!', key)).toBeNull();
  });

  it('refuses a value with no JSON form, and null', async () => {
    await expect(sealJson(undefined, key)).rejects.toThrow(TypeError);
    await expect(sealJson(null, key)).rejects.toThrow(TypeError);
  });
});
