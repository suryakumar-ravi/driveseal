import { describe, expect, it } from 'vitest';
import { utf8Encode } from './bytes.js';
import { hmacSha512, opaqueName, openItem, sealItem } from './items.js';

const key = new Uint8Array(32).fill(3);
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

describe('item files', () => {
  it('round-trips an item and its bytes', async () => {
    const bytes = Uint8Array.from([0, 10, 255, 10, 1]);
    const sealed = await sealItem('photo-1', bytes, key, { pause: null });
    expect(await openItem(sealed, key, 'photo-1')).toEqual(bytes);
  });

  it('refuses a file that holds another item', async () => {
    const sealed = await sealItem('photo-1', Uint8Array.of(1), key);
    expect(await openItem(sealed, key, 'photo-2')).toBeNull();
    expect(await openItem(sealed, new Uint8Array(32), 'photo-1')).toBeNull();
  });

  it('uses its own header field when asked', async () => {
    const sealed = await sealItem('a', Uint8Array.of(7), key, { field: 'item' });
    expect(await openItem(sealed, key, 'a')).toBeNull();
    expect(await openItem(sealed, key, 'a', { field: 'item' })).toEqual(Uint8Array.of(7));
  });

  it('refuses ids too long for a header line', async () => {
    await expect(sealItem('x'.repeat(2000), Uint8Array.of(1), key)).rejects.toThrow(RangeError);
  });
});

describe('HMAC-SHA-512', () => {
  it('matches RFC 4231 test cases 1 and 6', () => {
    expect(hex(hmacSha512(new Uint8Array(20).fill(0x0b), utf8Encode('Hi There')))).toBe(
      '87aa7cdea5ef619d4ff0b4241a1d6cb02379f4e2ce4ec2787ad0b30545e17cdedaa833b7d6b8a702038b274eaea3f4e4be9d914eeb61f1702e696c203a126854',
    );
    expect(hex(hmacSha512(new Uint8Array(131).fill(0xaa), utf8Encode('Test Using Larger Than Block-Size Key - Hash Key First')))).toBe(
      '80b24263c7c1a3ebb71493c1dd7be8b49b46d1f41b4aeec1121b013783f8f3526b56d037e05f2598bd0fd2215d6a1e5295e64f73f63f0aec8b915a985d786598',
    );
  });
});

describe('opaqueName', () => {
  it('is the prefix and 32 hex digits, the same each time', () => {
    const name = opaqueName(key, 'photo-1', { prefix: 'item-' });
    expect(name).toMatch(/^item-[0-9a-f]{32}$/);
    expect(opaqueName(key, 'photo-1', { prefix: 'item-' })).toBe(name);
  });

  it('follows the documented construction', () => {
    const message = Uint8Array.from([...utf8Encode('driveseal-name'), 0, ...utf8Encode('photo-1')]);
    expect(opaqueName(key, 'photo-1')).toBe(hex(hmacSha512(key, message).subarray(0, 16)));
  });

  it('differs by id, key and tag', () => {
    const base = opaqueName(key, 'a');
    expect(opaqueName(key, 'b')).not.toBe(base);
    expect(opaqueName(new Uint8Array(32), 'a')).not.toBe(base);
    expect(opaqueName(key, 'a', { tag: 'other' })).not.toBe(base);
  });
});
