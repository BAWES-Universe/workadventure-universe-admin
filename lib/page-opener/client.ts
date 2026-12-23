import { request } from 'node:http';

/**
 * Orbit's side of the page opener (tools/page-opener), a container of its own with no network, reached over a unix socket in a
 * folder the two share. Whatever comes back was made by a box that just ran a stranger's page, so it is checked here again:
 * shape, sizes, counts, and that each picture really is a JPEG of a size a decision model reads. Nothing of it is ever logged.
 */

export const openerSocket = () => process.env.PAGE_OPENER_SOCKET || '/run/page-opener/opener.sock';

export type OpenerFailure =
  /** Not there, or its browser cannot start: nothing is counted against the page. */
  | 'opener_down' | 'no_sandbox' | 'opener_busy'
  /** It was there and this page did not get through. */
  | 'too_big' | 'opener_refused' | 'opener_failed' | 'opener_bad_answer';

export class OpenerError extends Error {
  constructor(public readonly code: OpenerFailure) {
    super(code);
  }
}

export interface OpenFile { name: string; type: string; data: Buffer }
export interface OpenRequest {
  entry: string;
  /** The folder viewers get the version from: the box serves it under the same address. */
  base?: string;
  files: OpenFile[];
  extra: Array<{ type: string; data: Buffer }>;
  limits: { loadSeconds: number; laterSeconds: number; maxPictures: number; maxWords: number };
}

/** The five every page is pictured in, then what was scrolled to and the sheets of its pictures. */
export const PAGE_VIEWS = ['load', 'later', 'after-tap', 'after-keys', 'phone'] as const;
export const VIEWS = [...PAGE_VIEWS, 'scrolled', 'files'] as const;
/** What the box could not look at. */
export const GAPS = ['scroll', 'frames', '3d', 'webrtc'] as const;
export type Gap = (typeof GAPS)[number];
export type View = (typeof VIEWS)[number];
export interface OpenAnswer {
  status: 'loaded' | 'blank' | 'crashed' | 'slow';
  pictures: Array<{ view: View; data: Buffer }>;
  words: string;
  wordsCut: boolean;
  outside: number;
  left: boolean;
  imagesGiven: number;
  imagesShown: number;
  refused: { popups: number; dialogs: number; downloads: number };
  errors: number;
  gaps: Gap[];
}
export type OpenPage = (page: OpenRequest) => Promise<OpenAnswer>;

/** One picture as the box makes it is well under this. */
const MAX_PICTURE_BYTES = 2 * 1024 * 1024;
/** The sides a decision model reads (OpenRouter's multimodal decisions guide). */
const MIN_SIDE = 256;
const MAX_SIDE = 1568;
const MAX_ANSWER_BYTES = 32 * 1024 * 1024;
/** On top of the two waits: the box's own allowance for taps and pictures, the sheets, and sending the page. */
const EXTRA_MS = 150_000;

/** Width and height from a JPEG's frame header, without decoding it. Null: not a JPEG. */
export function jpegSize(data: Buffer): { width: number; height: number } | null {
  if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8 || data[2] !== 0xff) return null;
  let at = 2;
  while (at + 9 < data.length) {
    if (data[at] !== 0xff) return null;
    const marker = data[at + 1];
    if (marker === 0xff) { at += 1; continue; }
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: data.readUInt16BE(at + 5), width: data.readUInt16BE(at + 7) };
    }
    const length = data.readUInt16BE(at + 2);
    if (length < 2) return null;
    at += 2 + length;
  }
  return null;
}

const bad = () => new OpenerError('opener_bad_answer');
const count = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 1_000_000) throw bad();
  return value;
};
const flag = (value: unknown): boolean => {
  if (typeof value !== 'boolean') throw bad();
  return value;
};

export function readAnswer(value: unknown, limits: OpenRequest['limits']): OpenAnswer {
  if (!value || typeof value !== 'object') throw bad();
  const body = value as Record<string, unknown>;
  const { status, pictures, words } = body;
  if (status !== 'loaded' && status !== 'blank' && status !== 'crashed' && status !== 'slow') throw bad();
  if (!Array.isArray(pictures) || pictures.length > limits.maxPictures) throw bad();
  if (typeof words !== 'string' || words.length > limits.maxWords) throw bad();
  const refused = body.refused as Record<string, unknown> | undefined;
  const { gaps } = body;
  if (!Array.isArray(gaps) || gaps.length > GAPS.length || !gaps.every((gap) => GAPS.includes(gap as Gap))) throw bad();
  return {
    status,
    pictures: pictures.map((picture: unknown) => {
      const { view, type, data } = (picture ?? {}) as Record<string, unknown>;
      if (!VIEWS.includes(view as View) || type !== 'image/jpeg' || typeof data !== 'string' || data.length > (MAX_PICTURE_BYTES * 4) / 3 + 4) throw bad();
      const bytes = Buffer.from(data, 'base64');
      const size = jpegSize(bytes);
      if (bytes.toString('base64') !== data || bytes.length > MAX_PICTURE_BYTES || !size ||
          Math.min(size.width, size.height) < MIN_SIDE || Math.max(size.width, size.height) > MAX_SIDE) throw bad();
      return { view: view as View, data: bytes };
    }),
    // Half of a split character, or a NUL, cannot be stored: replaced here, so no page can make the write fail
    words: Buffer.from(words, 'utf8').toString('utf8').replaceAll(String.fromCharCode(0), ''),
    wordsCut: flag(body.wordsCut),
    outside: count(body.outside),
    left: flag(body.left),
    imagesGiven: count(body.imagesGiven),
    imagesShown: count(body.imagesShown),
    refused: { popups: count(refused?.popups), dialogs: count(refused?.dialogs), downloads: count(refused?.downloads) },
    errors: count(body.errors),
    gaps: gaps as Gap[],
  };
}

const failureFor = (status: number, body: string): OpenerFailure => {
  if (status === 429) return 'opener_busy';
  if (status === 503) return body.includes('no_sandbox') ? 'no_sandbox' : 'opener_down';
  if (status === 413) return 'too_big';
  if (status === 400) return 'opener_refused';
  return 'opener_failed';
};

export function openOverSocket(socketPath: string = openerSocket()): OpenPage {
  return (page) => new Promise((resolve, reject) => {
    const file = ({ data, ...rest }: { data: Buffer; type: string; name?: string }) => ({ ...rest, data: data.toString('base64') });
    const payload = Buffer.from(JSON.stringify({ entry: page.entry, base: page.base, files: page.files.map(file), extra: page.extra.map(file), limits: page.limits }));
    let connected = false;
    let settled = false;
    const fail = (code: OpenerFailure) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      call.destroy();
      reject(new OpenerError(code));
    };
    const call = request({ socketPath, path: '/open', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': payload.length } }, (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_ANSWER_BYTES) return fail('opener_bad_answer');
        chunks.push(chunk);
      });
      response.on('error', () => fail('opener_failed'));
      response.on('end', () => {
        if (settled) return;
        const text = Buffer.concat(chunks).toString('utf8');
        if (response.statusCode !== 200) return fail(failureFor(response.statusCode ?? 0, text));
        try {
          const answer = readAnswer(JSON.parse(text), page.limits);
          settled = true;
          clearTimeout(timer);
          resolve(answer);
        } catch {
          fail('opener_bad_answer');
        }
      });
    });
    const timer = setTimeout(() => fail('opener_failed'), (page.limits.loadSeconds + page.limits.laterSeconds) * 1000 + EXTRA_MS);
    call.on('socket', (socket) => socket.once('connect', () => { connected = true; }));
    // Never the error itself: it can quote what was sent
    call.on('error', () => fail(connected ? 'opener_failed' : 'opener_down'));
    call.end(payload);
  });
}
