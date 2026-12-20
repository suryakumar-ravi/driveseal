import nacl from 'tweetnacl';
import { describe, expect, it } from 'vitest';
import { DEFAULT_MAGIC, generateKey, KEY_LENGTH, open, seal } from './seal.js';

const key = Uint8Array.from({ length: 32 }, (_, i) => i);
const bytes = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + 3) & 255);
const fast = { pause: null };

/** The chunks of a sealed array: [start, end) of each, length field included. */
function chunks(sealed: Uint8Array): [number, number][] {
  const view = new DataView(sealed.buffer, sealed.byteOffset, sealed.byteLength);
  const out: [number, number][] = [];
  for (let at = 20; at < sealed.length; ) {
    const end = at + 4 + view.getUint32(at);
    out.push([at, end]);
    at = end;
  }
  return out;
}

function rebuild(sealed: Uint8Array, order: number[]): Uint8Array {
  const parts = chunks(sealed);
  const head = sealed.subarray(0, 20);
  const pieces = order.map((i) => sealed.subarray(parts[i][0], parts[i][1]));
  const out = new Uint8Array(head.length + pieces.reduce((n, p) => n + p.length, 0));
  out.set(head);
  let at = head.length;
  for (const p of pieces) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

describe('seal and open', () => {
  it('round-trips any length, in chunks', async () => {
    for (const n of [0, 1, 99, 100, 101, 250, 1000]) {
      const plain = bytes(n);
      const sealed = await seal(plain, key, { chunkSize: 100, ...fast });
      expect(chunks(sealed)).toHaveLength(Math.max(1, Math.ceil(n / 100)));
      expect(sealed.length).toBe(20 + n + chunks(sealed).length * (4 + 16));
      expect(await open(sealed, key, fast)).toEqual(plain);
    }
  });

  it('opens with the default chunk size and pause', async () => {
    const plain = bytes(600_000);
    const sealed = await seal(plain, key);
    expect(chunks(sealed)).toHaveLength(3);
    expect(await open(sealed, key)).toEqual(plain);
  });

  it('starts with the magic and a fresh random prefix each time', async () => {
    const a = await seal(bytes(10), key, fast);
    const b = await seal(bytes(10), key, fast);
    expect([...a.subarray(0, 4)]).toEqual([...DEFAULT_MAGIC]);
    expect(a.subarray(4, 20)).not.toEqual(b.subarray(4, 20));
    expect(a).not.toEqual(b);
  });

  it('uses the documented nonce: prefix, chunk index, last flag', async () => {
    const plain = bytes(150);
    const sealed = await seal(plain, key, { chunkSize: 100, ...fast });
    const [[s0, e0], [s1, e1]] = chunks(sealed);
    const nonce = (i: number, last: number) => {
      const n = new Uint8Array(24);
      n.set(sealed.subarray(4, 20));
      new DataView(n.buffer).setUint32(16, i);
      new DataView(n.buffer).setUint32(20, last);
      return n;
    };
    expect(nacl.secretbox.open(sealed.subarray(s0 + 4, e0), nonce(0, 0), key)).toEqual(plain.subarray(0, 100));
    expect(nacl.secretbox.open(sealed.subarray(s1 + 4, e1), nonce(1, 1), key)).toEqual(plain.subarray(100));
  });

  it('pauses between chunks only', async () => {
    let pauses = 0;
    const pause = async () => {
      pauses++;
    };
    const sealed = await seal(bytes(350), key, { chunkSize: 100, pause });
    expect(pauses).toBe(3);
    await open(sealed, key, { pause });
    expect(pauses).toBe(6);
  });

  it('works with another magic, and only with it', async () => {
    const magic = [1, 2, 3, 4];
    const sealed = await seal(bytes(10), key, { magic, ...fast });
    expect(await open(sealed, key, { magic, ...fast })).toEqual(bytes(10));
    expect(await open(sealed, key, fast)).toBeNull();
    expect(await open(sealed, key, { magic: Uint8Array.of(1, 2, 3, 4), ...fast })).toEqual(bytes(10));
    await expect(seal(bytes(1), key, { magic: [1, 2, 3] })).rejects.toThrow(TypeError);
    await expect(seal(bytes(1), key, { magic: [1, 2, 3, 256] })).rejects.toThrow(TypeError);
  });

  it('refuses keys that are not 32 bytes and bad chunk sizes', async () => {
    await expect(seal(bytes(1), new Uint8Array(31))).rejects.toThrow(TypeError);
    await expect(open(new Uint8Array(40), new Uint8Array(33))).rejects.toThrow(TypeError);
    await expect(seal(bytes(1), key, { chunkSize: 0 })).rejects.toThrow(RangeError);
    await expect(seal(bytes(1), key, { chunkSize: 1.5 })).rejects.toThrow(RangeError);
  });

  it('makes random keys of the right length', () => {
    const a = generateKey();
    expect(a).toHaveLength(KEY_LENGTH);
    expect(a).not.toEqual(generateKey());
  });
});

describe('tampering', () => {
  const plain = bytes(450);
  const sealedP = seal(plain, key, { chunkSize: 100, ...fast });

  it('fails with the wrong key', async () => {
    const wrong = key.slice();
    wrong[0] ^= 1;
    expect(await open(await sealedP, wrong, fast)).toBeNull();
  });

  it('fails when chunks are reordered', async () => {
    expect(await open(rebuild(await sealedP, [1, 0, 2, 3, 4]), key, fast)).toBeNull();
    expect(await open(rebuild(await sealedP, [0, 1, 2, 4, 3]), key, fast)).toBeNull();
  });

  it('fails when a chunk is dropped or repeated', async () => {
    expect(await open(rebuild(await sealedP, [0, 2, 3, 4]), key, fast)).toBeNull();
    expect(await open(rebuild(await sealedP, [0, 1, 2, 3]), key, fast)).toBeNull();
    expect(await open(rebuild(await sealedP, [0, 1, 1, 2, 3, 4]), key, fast)).toBeNull();
    expect(await open(rebuild(await sealedP, [0, 1, 2, 3, 4, 4]), key, fast)).toBeNull();
  });

  it('fails when cut off anywhere, or with bytes added', async () => {
    const sealed = await sealedP;
    for (let n = 0; n < sealed.length; n += 7) expect(await open(sealed.subarray(0, n), key, fast)).toBeNull();
    expect(await open(sealed.subarray(0, sealed.length - 1), key, fast)).toBeNull();
    const longer = new Uint8Array(sealed.length + 1);
    longer.set(sealed);
    expect(await open(longer, key, fast)).toBeNull();
  });

  it('fails when any byte is flipped', async () => {
    const sealed = await sealedP;
    for (let i = 0; i < sealed.length; i += 3) {
      const bad = sealed.slice();
      bad[i] ^= 0x40;
      expect(await open(bad, key, fast)).toBeNull();
    }
  });

  it('opens a sealed array that is a view into a larger buffer', async () => {
    const sealed = await sealedP;
    const big = new Uint8Array(sealed.length + 10);
    big.set(sealed, 5);
    expect(await open(big.subarray(5, 5 + sealed.length), key, fast)).toEqual(plain);
  });
});
