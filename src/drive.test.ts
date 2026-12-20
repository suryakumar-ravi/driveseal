import { describe, expect, it } from 'vitest';
import { utf8Decode, utf8Encode } from './bytes.js';
import { createDriveClient, DriveError, listQuery, MULTIPART_MAX, quoteQuery, type DriveClientOptions } from './drive.js';

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const driveError = (status: number, reason: string, message = 'nope') => json(status, { error: { message, errors: [{ reason }] } });

/** A fake Drive: answers come off a queue, and every request is kept. */
function fakeDrive(answers: (Response | Error)[], extra: Partial<DriveClientOptions> = {}) {
  const calls: Call[] = [];
  const waits: number[] = [];
  const stale: string[] = [];
  let tokens = 0;
  const client = createDriveClient({
    getToken: async () => `token-${++tokens}`,
    onStaleToken: (t) => {
      stale.push(t);
    },
    fetch: async (input, init = {}) => {
      calls.push({ url: String(input), method: init.method ?? 'GET', headers: init.headers as Record<string, string>, body: init.body });
      const next = answers.shift();
      if (!next) throw new Error('no answer left');
      if (next instanceof Error) throw next;
      return next;
    },
    wait: async (ms) => {
      waits.push(ms);
    },
    ...extra,
  });
  return { client, calls, waits, stale };
}

const fileJson = { id: 'f1', name: 'backup', size: '12', modifiedTime: '2026-01-02T03:04:05.000Z', mimeType: 'text/plain', appProperties: { kind: 'main' } };

describe('queries', () => {
  it('quotes values and joins the parts', () => {
    expect(quoteQuery("it's a \\ test")).toBe("'it\\'s a \\\\ test'");
    expect(listQuery({})).toBe('trashed = false');
    expect(listQuery({ name: 'backup', appProperties: { kind: 'item', v: '1' } })).toBe(
      "name = 'backup' and appProperties has { key='kind' and value='item' } and appProperties has { key='v' and value='1' } and trashed = false",
    );
  });
});

describe('list', () => {
  it('asks the app data folder for every page and maps the files', async () => {
    const { client, calls } = fakeDrive([
      json(200, { files: [fileJson], nextPageToken: 'p2' }),
      json(200, { files: [{ id: 'f2' }] }),
    ]);
    const files = await client.list({ name: 'backup', orderBy: 'modifiedTime desc', pageSize: 50 });
    expect(files[0]).toEqual({ id: 'f1', name: 'backup', size: 12, modifiedAt: Date.parse(fileJson.modifiedTime), mimeType: 'text/plain', appProperties: { kind: 'main' } });
    expect(files[1]).toMatchObject({ id: 'f2', name: '', size: 0, appProperties: {} });
    const first = new URL(calls[0].url);
    expect(first.origin + first.pathname).toBe('https://www.googleapis.com/drive/v3/files');
    expect(first.searchParams.get('spaces')).toBe('appDataFolder');
    expect(first.searchParams.get('q')).toBe("name = 'backup' and trashed = false");
    expect(first.searchParams.get('orderBy')).toBe('modifiedTime desc');
    expect(first.searchParams.get('pageSize')).toBe('50');
    expect(first.searchParams.get('pageToken')).toBeNull();
    expect(new URL(calls[1].url).searchParams.get('pageToken')).toBe('p2');
    expect(calls[0].headers.Authorization).toBe('Bearer token-1');
  });

  it('lists one page of the newest files, or files by their marks', async () => {
    const { client, calls } = fakeDrive([json(200, { files: [{ id: 'n' }], nextPageToken: 'more' }), json(200, { files: [] })]);
    expect(await client.list({ name: 'backup', orderBy: 'modifiedTime desc', pageSize: 20, maxPages: 1 })).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect(new URL(calls[0].url).searchParams.get('pageSize')).toBe('20');
    await client.list({ appProperties: { kind: 'item' } });
    expect(new URL(calls[1].url).searchParams.get('q')).toBe("appProperties has { key='kind' and value='item' } and trashed = false");
  });

  it('stops after maxPages', async () => {
    const { client, calls } = fakeDrive([json(200, { files: [], nextPageToken: 'a' }), json(200, { files: [], nextPageToken: 'b' })]);
    await client.list({ maxPages: 2 });
    expect(calls).toHaveLength(2);
  });
});

describe('upload', () => {
  it('sends a small file as one multipart request', async () => {
    const { client, calls } = fakeDrive([json(200, { id: 'new', name: 'item-1' })]);
    const bytes = Uint8Array.from([1, 2, 3, 13, 10]);
    const file = await client.upload({ name: 'item-1', data: bytes, appProperties: { kind: 'item' } });
    expect(file).toMatchObject({ id: 'new', name: 'item-1', size: 5 });
    const call = calls[0];
    expect(call.method).toBe('POST');
    expect(new URL(call.url).searchParams.get('uploadType')).toBe('multipart');
    const b = /boundary=(\S+)/.exec(call.headers['Content-Type'])![1];
    const body = call.body as Uint8Array;
    const text = Buffer.from(body).toString('latin1');
    expect(text.startsWith(`--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n`)).toBe(true);
    const meta = JSON.parse(text.split('\r\n')[3]);
    expect(meta).toEqual({ name: 'item-1', parents: ['appDataFolder'], mimeType: 'application/octet-stream', appProperties: { kind: 'item' } });
    expect(text).toContain(`--${b}\r\nContent-Type: application/octet-stream\r\n\r\n\u0001\u0002\u0003\r\n\r\n--${b}--`);
    expect(text.endsWith(`--${b}--`)).toBe(true);
  });

  it('sends text as UTF-8, and a large file through a resumable session', async () => {
    const big = 'x'.repeat(MULTIPART_MAX) + 'é';
    const { client, calls } = fakeDrive([new Response(null, { status: 200, headers: { Location: 'https://upload.example/session' } }), json(200, { id: 'big' })]);
    const file = await client.upload({ name: 'backup', data: big });
    expect(file.size).toBe(MULTIPART_MAX + 2);
    expect(new URL(calls[0].url).searchParams.get('uploadType')).toBe('resumable');
    expect(calls[0].headers['X-Upload-Content-Length']).toBe(String(MULTIPART_MAX + 2));
    expect(calls[0].headers['X-Upload-Content-Type']).toBe('text/plain');
    expect(JSON.parse(calls[0].body as string)).toEqual({ name: 'backup', parents: ['appDataFolder'], mimeType: 'text/plain' });
    expect(calls[1]).toMatchObject({ url: 'https://upload.example/session', method: 'PUT' });
    expect(utf8Decode(calls[1].body as Uint8Array)).toBe(big);
  });

  it('uses a resumable session for a small file when asked', async () => {
    const { client, calls } = fakeDrive([new Response(null, { status: 200, headers: { Location: 'https://upload.example/s2' } }), json(200, { id: 'small', appProperties: { uid: 'u1' } })]);
    const file = await client.upload({ name: 'backup', data: 'abc', appProperties: { uid: 'u1' }, resumable: true });
    expect(new URL(calls[0].url).searchParams.get('uploadType')).toBe('resumable');
    expect(calls[0].headers['X-Upload-Content-Length']).toBe('3');
    expect(JSON.parse(calls[0].body as string)).toEqual({ name: 'backup', parents: ['appDataFolder'], mimeType: 'text/plain', appProperties: { uid: 'u1' } });
    expect(utf8Decode(calls[1].body as Uint8Array)).toBe('abc');
    expect(file).toMatchObject({ id: 'small', size: 3, appProperties: { uid: 'u1' } });
  });

  it('fails clearly when no upload session starts', async () => {
    const { client } = fakeDrive([new Response(null, { status: 200 })]);
    await expect(client.upload({ name: 'b', data: new Uint8Array(MULTIPART_MAX + 1) })).rejects.toMatchObject({ reason: 'no_upload_session' });
  });
});

describe('download and remove', () => {
  it('downloads bytes and text', async () => {
    const { client, calls } = fakeDrive([new Response(Uint8Array.of(9, 8)), new Response(utf8Encode('héllo') as Uint8Array<ArrayBuffer>)]);
    expect(await client.download('a/b')).toEqual(Uint8Array.of(9, 8));
    expect(await client.downloadText('c')).toBe('héllo');
    expect(calls[0].url).toBe('https://www.googleapis.com/drive/v3/files/a%2Fb?alt=media');
  });

  it('deletes, and treats a file already gone as deleted', async () => {
    const { client, calls } = fakeDrive([new Response(null, { status: 204 }), driveError(404, 'notFound')]);
    await client.remove('x');
    await client.remove('y');
    expect(calls.map((c) => c.method)).toEqual(['DELETE', 'DELETE']);
  });
});

describe('retries and errors', () => {
  it('gets a fresh token once after a 401', async () => {
    const { client, calls, stale } = fakeDrive([driveError(401, 'authError'), json(200, { files: [] })]);
    await client.list();
    expect(stale).toEqual(['token-1']);
    expect(calls[1].headers.Authorization).toBe('Bearer token-2');
  });

  it('gives up after a second 401', async () => {
    const { client } = fakeDrive([driveError(401, 'authError'), driveError(401, 'authError')]);
    await expect(client.list()).rejects.toMatchObject({ status: 401 });
  });

  it('waits longer each time Drive asks to slow down, then succeeds', async () => {
    const { client, waits } = fakeDrive([driveError(429, 'rateLimitExceeded'), driveError(403, 'userRateLimitExceeded'), json(200, { id: 'ok' })]);
    expect((await client.upload({ name: 'a', data: 'a' })).id).toBe('ok');
    expect(waits).toHaveLength(2);
    expect(waits[0]).toBeGreaterThanOrEqual(1000);
    expect(waits[0]).toBeLessThan(1500);
    expect(waits[1]).toBeGreaterThanOrEqual(2000);
    expect(waits[1]).toBeLessThan(2500);
  });

  it('stops retrying after the limit', async () => {
    const { client, calls } = fakeDrive([429, 429, 429].map(() => driveError(429, 'rateLimitExceeded')), { retries: 2 });
    await expect(client.list()).rejects.toMatchObject({ status: 429, reason: 'rateLimitExceeded' });
    expect(calls).toHaveLength(3);
  });

  it('retries server errors for reads and deletes, never for uploads', async () => {
    const read = fakeDrive([driveError(503, 'backendError'), new Response(Uint8Array.of(1))]);
    expect(await read.client.download('a')).toEqual(Uint8Array.of(1));
    const write = fakeDrive([driveError(503, 'backendError')]);
    await expect(write.client.upload({ name: 'a', data: 'a' })).rejects.toMatchObject({ status: 503 });
    expect(write.calls).toHaveLength(1);
  });

  it('does not retry other refusals', async () => {
    const { client, calls } = fakeDrive([driveError(403, 'storageQuotaExceeded', 'The user is out of storage')]);
    const e = await client.upload({ name: 'a', data: 'a' }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(DriveError);
    expect(e).toMatchObject({ status: 403, reason: 'storageQuotaExceeded', message: 'The user is out of storage' });
    expect(calls).toHaveLength(1);
  });

  it('reports a lost connection as status 0', async () => {
    const { client } = fakeDrive([new TypeError('Network request failed')]);
    await expect(client.list()).rejects.toMatchObject({ status: 0, reason: 'network', message: 'Network request failed' });
  });

  it('reports a failure without a JSON body', async () => {
    const { client } = fakeDrive([new Response('oops', { status: 400 })]);
    await expect(client.list()).rejects.toMatchObject({ status: 400, reason: 'http' });
  });
});
