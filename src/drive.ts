import { concatBytes, utf8Decode, utf8Encode } from './bytes.js';

/*
 * A small client for the Google Drive app data folder (the `appDataFolder`
 * space, OAuth scope `drive.appdata`). Files there are hidden from the user's
 * Drive and from other apps, and count against the user's own storage. The
 * client talks to the Drive v3 REST API with the caller's `fetch` and access
 * tokens; it never signs anyone in.
 */

/** The OAuth scope the app data folder needs. */
export const DRIVE_APPDATA_SCOPE = 'https://www.googleapis.com/auth/drive.appdata';

/** Uploads up to this size go in one multipart request; larger ones use a resumable session. */
export const MULTIPART_MAX = 5 * 1024 * 1024;

const FILES = 'https://www.googleapis.com/drive/v3/files';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
const FIELDS = 'id,name,size,modifiedTime,mimeType,appProperties';
const RATE_REASONS = ['rateLimitExceeded', 'userRateLimitExceeded'];
const SERVER_ERRORS = [500, 502, 503, 504];

/** A file in the app data folder. */
export interface DriveFile {
  id: string;
  name: string;
  /** Bytes. */
  size: number;
  /** When Drive last changed it, in ms since 1970. */
  modifiedAt: number;
  mimeType: string;
  /** The app's own key/value marks on the file. */
  appProperties: Record<string, string>;
}

/** A Drive call that failed. `status` 0 means no connection; `reason` is Google's, such as `storageQuotaExceeded`. */
export class DriveError extends Error {
  constructor(
    /** The HTTP status, or 0 when Drive couldn't be reached. */
    readonly status: number,
    /** Google's reason, such as `storageQuotaExceeded` or `notFound`; `network` with no connection, `http` when Drive gave none. */
    readonly reason: string,
    message: string,
  ) {
    super(message);
    this.name = 'DriveError';
  }
}

/** Options for `createDriveClient`. */
export interface DriveClientOptions {
  /** An access token with the `drive.appdata` scope. Called before every request. */
  getToken: () => Promise<string>;
  /** Drive refused this token (401): forget it, so the next `getToken` gives a fresh one. The request is tried once more. */
  onStaleToken?: (token: string) => Promise<void> | void;
  /** Default: the global `fetch`. */
  fetch?: typeof fetch;
  /** Waits between retries. Default: `setTimeout`. */
  wait?: (ms: number) => Promise<void>;
  /** How many times to retry when Drive asks to slow down, waiting about 1, 2, 4, ... seconds. Default 3. */
  retries?: number;
}

/** Which files `list` returns, and how. */
export interface ListQuery {
  /** Only files with exactly this name. */
  name?: string;
  /** Only files with all of these marks. */
  appProperties?: Record<string, string>;
  /** Drive's sort order, such as `modifiedTime desc` for newest first. Default: Drive's own. */
  orderBy?: string;
  /** Files per request, up to 1000. Default 1000. */
  pageSize?: number;
  /** Stop after this many pages. Default 100. With `pageSize: 20, maxPages: 1`, at most 20 files. */
  maxPages?: number;
}

/** A file for `upload`. */
export interface UploadInput {
  /** The file's name. Names need not be unique in Drive. */
  name: string;
  /** Bytes, or text sent as UTF-8. */
  data: Uint8Array | string;
  /** Default: `text/plain` for text, `application/octet-stream` for bytes. */
  mimeType?: string;
  /** Key/value marks to find the file by later. */
  appProperties?: Record<string, string>;
  /**
   * Send through a resumable session (two requests) whatever the size.
   * Default: one multipart request up to `MULTIPART_MAX`, a resumable session
   * past it. The stored file is the same either way.
   */
  resumable?: boolean;
}

/** The calls `createDriveClient` gives. Each throws `DriveError` when Drive fails. */
export interface DriveClient {
  /** Every matching file in the app data folder, page by page. Trashed files are left out. */
  list(query?: ListQuery): Promise<DriveFile[]>;
  /** Creates a file in the app data folder: multipart up to `MULTIPART_MAX`, resumable past it or when asked. */
  upload(input: UploadInput): Promise<DriveFile>;
  /** A file's bytes. */
  download(id: string): Promise<Uint8Array>;
  /** A file's bytes as UTF-8 text. */
  downloadText(id: string): Promise<string>;
  /** Deletes a file. One that is already gone is fine. */
  remove(id: string): Promise<void>;
}

interface DriveFileJson {
  id: string;
  name?: string;
  size?: string;
  modifiedTime?: string;
  mimeType?: string;
  appProperties?: Record<string, string>;
}

/** A string inside a Drive query, quoted. Internal. */
export function quoteQuery(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

/** The Drive query for `list`. Internal. */
export function listQuery(query: Pick<ListQuery, 'name' | 'appProperties'> = {}): string {
  const parts: string[] = [];
  if (query.name !== undefined) parts.push(`name = ${quoteQuery(query.name)}`);
  for (const [k, v] of Object.entries(query.appProperties ?? {})) {
    parts.push(`appProperties has { key=${quoteQuery(k)} and value=${quoteQuery(v)} }`);
  }
  parts.push('trashed = false');
  return parts.join(' and ');
}

function toFile(f: DriveFileJson, fallbackSize = 0): DriveFile {
  const modified = f.modifiedTime ? Date.parse(f.modifiedTime) : NaN;
  return {
    id: f.id,
    name: f.name ?? '',
    size: f.size !== undefined ? Number(f.size) : fallbackSize,
    modifiedAt: Number.isFinite(modified) ? modified : Date.now(),
    mimeType: f.mimeType ?? '',
    appProperties: f.appProperties ?? {},
  };
}

/** A random multipart boundary: 128 bits, so it can't turn up inside the data by chance. */
function boundary(): string {
  let out = 'driveseal';
  for (let i = 0; i < 4; i++) out += Math.floor(Math.random() * 0x100000000).toString(16).padStart(8, '0');
  return out;
}

async function failure(res: Response): Promise<DriveError> {
  let body: { error?: { message?: string; status?: string; errors?: { reason?: string }[] } } | undefined;
  try {
    body = (await res.json()) as typeof body;
  } catch {
    body = undefined;
  }
  const reason = body?.error?.errors?.[0]?.reason ?? body?.error?.status ?? 'http';
  return new DriveError(res.status, reason, body?.error?.message ?? `Google Drive answered ${res.status}`);
}

/**
 * A client for the app data folder. It never signs anyone in: `getToken`
 * gives it an OAuth access token with the `drive.appdata` scope.
 */
export function createDriveClient(options: DriveClientOptions): DriveClient {
  const fetchFn = options.fetch ?? ((input, init) => fetch(input, init));
  const wait = options.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const retries = options.retries ?? 3;

  /**
   * One request. A 401 gets one more try with a fresh token. Drive asking to
   * slow down (429, or 403 with a rate-limit reason) gets retries further and
   * further apart: it turned the request away, so retrying can't make a second
   * copy. Server errors are retried only for reads and deletes, which are safe
   * to repeat.
   */
  const call = async (url: string, init: RequestInit = {}, fresh = true, tries = 0): Promise<Response> => {
    const token = await options.getToken();
    let res: Response;
    try {
      res = await fetchFn(url, { ...init, headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` } });
    } catch (e) {
      throw new DriveError(0, 'network', e instanceof Error ? e.message : 'Network error');
    }
    if (res.status === 401 && fresh) {
      await options.onStaleToken?.(token);
      return call(url, init, false, tries);
    }
    if (!res.ok) {
      const e = await failure(res);
      const method = (init.method ?? 'GET').toUpperCase();
      const slowDown = res.status === 429 || (res.status === 403 && RATE_REASONS.includes(e.reason));
      const safeAgain = (method === 'GET' || method === 'DELETE') && SERVER_ERRORS.includes(res.status);
      if (tries < retries && (slowDown || safeAgain)) {
        await wait(1000 * 2 ** tries + Math.floor(Math.random() * 500));
        return call(url, init, fresh, tries + 1);
      }
      throw e;
    }
    return res;
  };

  const multipart = async (meta: object, bytes: Uint8Array, mimeType: string, size: number) => {
    const b = boundary();
    const body = concatBytes([
      utf8Encode(`--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n`),
      utf8Encode(`--${b}\r\nContent-Type: ${mimeType}\r\n\r\n`),
      bytes,
      utf8Encode(`\r\n--${b}--`),
    ]);
    const res = await call(`${UPLOAD}?uploadType=multipart&fields=${encodeURIComponent(FIELDS)}`, {
      method: 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${b}` },
      body: body as Uint8Array<ArrayBuffer>,
    });
    return toFile((await res.json()) as DriveFileJson, size);
  };

  const resumable = async (meta: object, bytes: Uint8Array, mimeType: string, size: number) => {
    const start = await call(`${UPLOAD}?uploadType=resumable&fields=${encodeURIComponent(FIELDS)}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': mimeType,
        'X-Upload-Content-Length': String(size),
      },
      body: JSON.stringify(meta),
    });
    const session = start.headers.get('Location');
    if (!session) throw new DriveError(start.status, 'no_upload_session', 'Google Drive did not start the upload');
    const res = await call(session, { method: 'PUT', headers: { 'Content-Type': mimeType }, body: bytes as Uint8Array<ArrayBuffer> });
    return toFile((await res.json()) as DriveFileJson, size);
  };

  return {
    async list(query = {}) {
      const pageSize = Math.min(1000, Math.max(1, query.pageSize ?? 1000));
      const maxPages = query.maxPages ?? 100;
      let base = `spaces=appDataFolder&q=${encodeURIComponent(listQuery(query))}&pageSize=${pageSize}&fields=${encodeURIComponent(`nextPageToken,files(${FIELDS})`)}`;
      if (query.orderBy) base += `&orderBy=${encodeURIComponent(query.orderBy)}`;
      const files: DriveFile[] = [];
      let page: string | undefined;
      for (let n = 0; n < maxPages; n++) {
        const res = await call(`${FILES}?${base}${page ? `&pageToken=${encodeURIComponent(page)}` : ''}`);
        const body = (await res.json()) as { files?: DriveFileJson[]; nextPageToken?: string };
        for (const f of body.files ?? []) files.push(toFile(f));
        page = body.nextPageToken;
        if (!page) break;
      }
      return files;
    },

    async upload(input) {
      const bytes = typeof input.data === 'string' ? utf8Encode(input.data) : input.data;
      const mimeType = input.mimeType ?? (typeof input.data === 'string' ? 'text/plain' : 'application/octet-stream');
      const meta = { name: input.name, parents: ['appDataFolder'], mimeType, ...(input.appProperties ? { appProperties: input.appProperties } : {}) };
      return bytes.length <= MULTIPART_MAX && !input.resumable
        ? multipart(meta, bytes, mimeType, bytes.length)
        : resumable(meta, bytes, mimeType, bytes.length);
    },

    async download(id) {
      const res = await call(`${FILES}/${encodeURIComponent(id)}?alt=media`);
      return new Uint8Array(await res.arrayBuffer());
    },

    async downloadText(id) {
      const res = await call(`${FILES}/${encodeURIComponent(id)}?alt=media`);
      return utf8Decode(new Uint8Array(await res.arrayBuffer()));
    },

    async remove(id) {
      try {
        await call(`${FILES}/${encodeURIComponent(id)}`, { method: 'DELETE' });
      } catch (e) {
        if (!(e instanceof DriveError && e.status === 404)) throw e;
      }
    },
  };
}
