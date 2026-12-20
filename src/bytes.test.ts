import { afterEach, describe, expect, it, vi } from 'vitest';
import { concatBytes, fromBase64, toBase64, utf8Decode, utf8Encode } from './bytes.js';

const random = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 131 + 7 * (i >> 3)) & 255);

describe('base64', () => {
  afterEach(() => vi.unstubAllGlobals());

  const lengths = [0, 1, 2, 3, 4, 5, 100, 3 * 4096 - 1, 3 * 4096, 3 * 4096 + 1, 3 * 8192 + 2, 70000];

  it('matches the standard encoding at every length near a slice edge', () => {
    for (const n of lengths) {
      const bytes = random(n);
      const b64 = toBase64(bytes);
      expect(b64).toBe(Buffer.from(bytes).toString('base64'));
      expect(fromBase64(b64)).toEqual(bytes);
    }
  });

  it('gives the same text and bytes without btoa and atob', () => {
    const native = lengths.map((n) => toBase64(random(n)));
    vi.stubGlobal('btoa', undefined);
    vi.stubGlobal('atob', undefined);
    lengths.forEach((n, i) => {
      expect(toBase64(random(n))).toBe(native[i]);
      expect(fromBase64(native[i])).toEqual(random(n));
    });
    expect(fromBase64('aGVs\nbG8=')).toEqual(utf8Encode('hello'));
    expect(() => fromBase64('ab=c')).toThrow(TypeError);
  });

  it('uses btoa and atob when they are there', () => {
    const btoaSpy = vi.fn(btoa);
    const atobSpy = vi.fn(atob);
    vi.stubGlobal('btoa', btoaSpy);
    vi.stubGlobal('atob', atobSpy);
    const bytes = random(3 * 4096 * 2 + 1);
    expect(fromBase64(toBase64(bytes))).toEqual(bytes);
    expect(btoaSpy).toHaveBeenCalledTimes(3);
    expect(atobSpy).toHaveBeenCalledTimes(3);
  });

  it('ignores whitespace and refuses what is not base64', () => {
    expect(fromBase64('aGVs\nbG8=')).toEqual(utf8Encode('hello'));
    for (const bad of ['a', 'abc', 'ab=c', 'a===', '!!!!', 'aGVsbG8']) expect(() => fromBase64(bad)).toThrow(TypeError);
  });
});

describe('UTF-8', () => {
  afterEach(() => vi.unstubAllGlobals());

  const samples = ['', 'plain', 'café', '日本語', 'emoji 🎉 and 👍🏽', '\u0000\u007f\u0080߿ࠀ￿'];

  it('round-trips text', () => {
    for (const s of samples) expect(utf8Decode(utf8Encode(s))).toBe(s);
  });

  it('gives the same bytes and text without TextEncoder and TextDecoder', () => {
    const native = samples.map((s) => utf8Encode(s));
    vi.stubGlobal('TextEncoder', undefined);
    vi.stubGlobal('TextDecoder', undefined);
    samples.forEach((s, i) => {
      expect(utf8Encode(s)).toEqual(native[i]);
      expect(utf8Decode(native[i])).toBe(s);
    });
    expect(utf8Encode('a\ud800b')).toEqual(Uint8Array.from([0x61, 0xef, 0xbf, 0xbd, 0x62]));
  });

  it('refuses bytes that are not UTF-8, with or without TextDecoder', () => {
    const bad = [[0xff], [0xc0, 0x80], [0xe2, 0x82], [0xed, 0xa0, 0x80], [0x80], [0xf4, 0x90, 0x80, 0x80]].map((b) => Uint8Array.from(b));
    for (const b of bad) expect(() => utf8Decode(b)).toThrow(TypeError);
    vi.stubGlobal('TextDecoder', undefined);
    for (const b of bad) expect(() => utf8Decode(b)).toThrow(TypeError);
  });

  it('decodes without a TextDecoder that can refuse bad bytes', () => {
    class NoFatal {
      constructor(_label?: string, options?: { fatal?: boolean }) {
        if (options?.fatal) throw new RangeError('fatal is not supported');
      }
      decode(): string {
        return 'wrong';
      }
    }
    vi.stubGlobal('TextDecoder', NoFatal);
    samples.forEach((s) => expect(utf8Decode(utf8Encode(s))).toBe(s));
    expect(() => utf8Decode(Uint8Array.of(0xff))).toThrow(TypeError);
    const long = 'é'.repeat(20000);
    expect(utf8Decode(utf8Encode(long))).toBe(long);
  });
});

describe('concatBytes', () => {
  it('joins arrays in order', () => {
    expect(concatBytes([Uint8Array.of(1, 2), new Uint8Array(0), Uint8Array.of(3)])).toEqual(Uint8Array.of(1, 2, 3));
  });
});
