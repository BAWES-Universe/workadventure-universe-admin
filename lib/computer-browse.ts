/**
 * A Brick's computer's files for the person who holds it: browse them by folder, download one, or a folder as a zip (item 55, the pictures of
 * 11 Nov, approved 23 Dec).
 *
 * **Everything here reads the last saved copy** of the home folder (our own encrypted bucket: taken before every rest, when Computer is turned off,
 * and when it is packed away), never the computer. So looking and downloading never turns a computer on, never wakes a resting one and uses none of
 * the month.
 *
 * **What is in it is decided once per copy**, by reading the whole copy: which paths are plain files that may be shown (lib/computer-file-secrets:
 * hidden files are left out, and so are the sign-ins and keys it recognises). Only what is on that list can be listed or downloaded. What someone
 * asks for is only ever compared with the list: no path of theirs, and no name out of the copy, touches a file system of ours. Links are not
 * followed or listed.
 *
 * **Reading a copy and sending from it are heavy**, so only so many happen at once, for each person and on each server (`Gate`); the rest are told
 * it is being prepared.
 */
import { Leftovers } from '@/lib/computer-leftovers';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { PassThrough, Readable, Transform, pipeline } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { prisma } from '@/lib/db';
import { derivedKey } from '@/lib/encryption';
import { openSealedStream, savedCopyKey, sealedInfo } from '@/lib/agent37/saved-copies';
import { contentHoldsSecret, profileFolderOf, shownPath } from '@/lib/computer-file-secrets';
import { readTar } from '@/lib/tar-reader';
import { ZipStream } from '@/lib/zip-stream';
import { reportFailure } from '@/lib/report-failure';

/** A copy to read: `version` names exactly these bytes. */
export interface Copy {
  key: string;
  version: string;
  savedAt: Date;
}

export interface CopySource {
  /** The newest saved copy of this Brick's home folder, or null when none is saved. */
  latest(botId: string, signal?: AbortSignal): Promise<Copy | null>;
  /** Its tar.gz, decrypted, and the version of what was opened. `signal` gives the request up. */
  open(key: string, signal?: AbortSignal): Promise<{ stream: Readable; version: string }>;
}

/** The plain copy (saved before a rest) or a pack-away's, whichever is newer. */
const bucketSource: CopySource = {
  async latest(botId, signal) {
    const [plain, packed] = await Promise.all([
      sealedInfo(savedCopyKey(botId), signal),
      prisma.computerArchive.findFirst({ where: { botId, state: { in: ['verified', 'stored'] } }, orderBy: { generation: 'desc' }, select: { id: true, objectKey: true, createdAt: true } }),
    ]);
    if (packed && (!plain || packed.createdAt > plain.savedAt)) return { key: packed.objectKey, version: packed.id, savedAt: packed.createdAt };
    if (!plain) return null;
    return { key: savedCopyKey(botId), version: plain.version ?? String(plain.savedAt.getTime()), savedAt: plain.savedAt };
  },
  async open(key, signal) {
    const opened = await openSealedStream(key, signal);
    // A pack-away's object is written once under its own name, so its row's id is its version
    const packed = key.startsWith('computer-cold/') ? /\.([0-9a-f-]{36})\.ubc$/.exec(key)?.[1] : undefined;
    return { stream: opened.stream, version: packed ?? opened.version ?? '' };
  },
};

let source: CopySource = bucketSource;
/** For tests: read copies from somewhere else (null puts the bucket back). */
export function setCopySourceForTests(replacement: CopySource | null): void {
  source = replacement ?? bucketSource;
  indexes.clear();
}

export interface IndexedFile {
  path: string;
  size: number;
  /** Seconds since 1970. */
  mtime: number;
  /** Which entry of the archive holds its bytes. */
  entry: number;
}

export interface CopyIndex {
  files: Map<string, IndexedFile>;
  /** There were more files than a list holds: the rest are neither listed nor downloadable. */
  cut: boolean;
  /** Bytes of what Clear would take off the computer (lib/computer-leftovers.ts). */
  leftovers: number;
}

/** The most files of one copy that are listed: what one server keeps in memory for one person. Far past a project folder once dependencies are left out. */
export const INDEX_MAX = 200_000;
/** The most files kept in memory across all copies; the oldest copy's list is dropped first, and is read again when asked. */
const KEPT_MAX = 600_000;
/** One page of a folder, as the list of a computer's files already holds (lib/computer-files FILES_LIST_MAX). */
export const PAGE = 200;

/** `work`, given up on when `signal` fires whether or not it listens to it; what it brings after that goes to `late`. */
function unless<T>(signal: AbortSignal, work: Promise<T>, late?: (value: T) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const give = () => reject(signal.reason);
    if (signal.aborted) give();
    else signal.addEventListener('abort', give, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', give);
        if (signal.aborted) late?.(value);
        else resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', give);
        reject(error);
      },
    );
  });
}

/** Opens a copy under `signal`: when it fires, the request is given up, and the stream (if it got that far) is closed. */
async function openUnder(key: string, signal: AbortSignal) {
  const opened = await unless(signal, source.open(key, signal), (late) => late.stream.destroy());
  opened.stream.on('error', () => undefined);
  signal.addEventListener('abort', () => opened.stream.destroy(signal.reason as Error), { once: true });
  return opened;
}

/** The newest copy, or a failure when the bucket does not say within the time a download may move nothing. */
async function newestOf(botId: string): Promise<Copy | null> {
  const give = new AbortController();
  const late = setTimeout(() => give.abort(new Error('Looking the copy up took too long')), STALL_MS);
  late.unref?.();
  try {
    return await unless(give.signal, source.latest(botId, give.signal));
  } finally {
    clearTimeout(late);
  }
}

/** Reads a copy's tar.gz: its entries, in order. `stop` lets go of the stream (the reader may stop early). `moved` is told as its bytes arrive. */
function entriesOf(stream: Readable, moved?: () => void) {
  const gunzip = createGunzip();
  const arriving = new Transform({
    transform(piece, _encoding, next) {
      moved?.();
      next(null, piece);
    },
  });
  pipeline(stream, arriving, gunzip, () => undefined);
  return {
    entries: readTar(gunzip),
    stop: () => {
      stream.destroy();
      gunzip.destroy();
    },
  };
}

/** How the copy's names start: the home folder's contents, or the path to the home folder itself. The same rule a restore reads them by (`prefix_for`). */
function prefixOf(first: string): string {
  const relative = first.startsWith('./');
  const clean = relative ? first.slice(2) : first;
  if (clean === 'home/node' || clean.startsWith('home/node/')) return 'home/node/';
  // `./node/...` is a folder called node inside the home folder, in an archive made from there
  if (!relative && clean.split('/')[0] === 'node') return 'node/';
  return '';
}

/** A name of the archive as a path from the home folder; null for the home folder itself and for anything outside it. */
function fromHome(name: string, prefix: string): string | null {
  let path = name;
  while (path.startsWith('./')) path = path.slice(2);
  if (prefix) {
    if (!path.startsWith(prefix)) return null;
    path = path.slice(prefix.length);
  }
  path = path.replace(/\/+$/, '');
  return path === '' || path === '.' ? null : path;
}

/** Reads the whole copy and decides what of it may be shown. */
export async function indexCopy(stream: Readable): Promise<CopyIndex> {
  const files = new Map<string, IndexedFile>();
  const refused = new Set<string>();
  const profiles = new Set<string>();
  const links: [string, string][] = [];
  let prefix: string | null = null;
  let entry = -1;
  let cut = false;
  const leftovers = new Leftovers();
  const read = entriesOf(stream);
  try {
    for await (const one of read.entries) {
      entry++;
      if (prefix === null && one.name !== '.' && one.name !== './') prefix = prefixOf(one.name);
      const path = fromHome(one.name, prefix ?? '');
      if (path === null) continue;
      const profile = profileFolderOf(path);
      if (profile) profiles.add(profile);
      if (one.kind === 'hardlink') {
        // Two names of one file: if either may not be shown, neither may
        const target = fromHome(one.linkName, prefix ?? '') ?? '';
        links.push([path, target]);
        const held = files.get(target);
        if (held && shownPath(path)) {
          // Another name is another line of the list, so it counts towards the most the list holds
          if (files.size >= INDEX_MAX && !files.has(path)) cut = true;
          else files.set(path, { ...held, path });
        }
        continue;
      }
      // A later entry of the same name takes its place, as unpacking would
      files.delete(path);
      if (one.kind === 'file') leftovers.see(path, one.size);
      if (one.kind !== 'file' || !shownPath(path)) continue;
      if (files.size >= INDEX_MAX) {
        cut = true;
        continue;
      }
      if (await contentHoldsSecret(path, one.content())) refused.add(path);
      else files.set(path, { path, size: one.size, mtime: one.mtime, entry });
    }
  } finally {
    read.stop();
  }
  /** Whether this path is inside a browser profile. */
  const inProfile = (path: string) => {
    for (let at = path.lastIndexOf('/'); at > 0; at = path.lastIndexOf('/', at - 1)) if (profiles.has(path.slice(0, at))) return true;
    return false;
  };
  // What one name of a file may not show, no other name of it shows (in either order, through chains)
  const hidden = (path: string) => refused.has(path) || !shownPath(path) || inProfile(path);
  for (let changed = true; changed; ) {
    changed = false;
    for (const [a, b] of links) {
      if (hidden(a) === hidden(b)) continue;
      refused.add(hidden(a) ? b : a);
      changed = true;
    }
  }
  for (const path of files.keys()) if (refused.has(path) || inProfile(path)) files.delete(path);
  return { files, cut, leftovers: leftovers.bytes() };
}

/**
 * How much heavy work runs at once. For one person: 2, what HTTP/1.1 asks of a single-user client towards one server (RFC 2616, 8.1.4). For one
 * server: 4, the size of libuv's thread pool (docs.libuv.org, "Thread pool work scheduling"), which is what unpacks the copies.
 */
export const PER_PERSON = 2;
export const PER_SERVER = 4;

export class Gate {
  private readonly held = new Map<string, number>();
  private all = 0;
  private readonly waiting: { who: string; go: (done: () => void) => void }[] = [];

  free(who: string): boolean {
    return this.all < PER_SERVER && (this.held.get(who) ?? 0) < PER_PERSON;
  }

  /** A place now: what gives it back, or null when there is none. */
  take(who: string): (() => void) | null {
    if (!this.free(who)) return null;
    this.all++;
    this.held.set(who, (this.held.get(who) ?? 0) + 1);
    let back = false;
    return () => {
      if (back) return;
      back = true;
      this.all--;
      const left = (this.held.get(who) ?? 1) - 1;
      if (left > 0) this.held.set(who, left);
      else this.held.delete(who);
      // The longest waiting of those who may go now
      const next = this.waiting.findIndex((one) => this.free(one.who));
      if (next < 0) return;
      const [one] = this.waiting.splice(next, 1);
      one.go(this.take(one.who)!);
    };
  }

  /** A place in turn. */
  wait(who: string): Promise<() => void> {
    const now = this.take(who);
    if (now) return Promise.resolve(now);
    return new Promise((go) => this.waiting.push({ who, go }));
  }
}

/** Copies being read for their list, and downloads being sent. */
export const readings = new Gate();
export const downloads = new Gate();

const indexes = new Map<string, { botId: string; index: Promise<CopyIndex>; count: number }>();

/** The list of one copy, read once and kept in memory; asked again while it is being read, the same reading is waited for. */
function indexOf(botId: string, copy: Pick<Copy, 'key' | 'version'>, who: string): Promise<CopyIndex> {
  const name = `${copy.key}@${copy.version}`;
  const held = indexes.get(name);
  if (held) {
    // The newest asked for is dropped last
    indexes.delete(name);
    indexes.set(name, held);
    return held.index;
  }
  // An older copy of this Brick is of no more use
  for (const [key, value] of indexes) if (value.botId === botId) indexes.delete(key);
  const made = { botId, count: 0, index: Promise.resolve(null as unknown as CopyIndex) };
  made.index = (async () => {
    const done = await readings.wait(who);
    let index: CopyIndex;
    // A reading that never ends would keep its place for good: from asking the bucket to the last byte it is given as long as a download waits
    const give = new AbortController();
    const late = setTimeout(() => give.abort(new Error('Reading the copy took too long')), READ_MAX_MS);
    late.unref?.();
    try {
      const opened = await openUnder(copy.key, give.signal);
      if (opened.version !== copy.version) {
        opened.stream.destroy();
        throw new CopyChanged();
      }
      index = await indexCopy(opened.stream);
    } finally {
      clearTimeout(late);
      done();
    }
    made.count = index.files.size;
    let kept = 0;
    for (const value of indexes.values()) kept += value.count;
    for (const [key, value] of indexes) {
      if (kept <= KEPT_MAX) break;
      if (value === made) continue;
      kept -= value.count;
      indexes.delete(key);
    }
    return index;
  })();
  indexes.set(name, made);
  made.index.catch(() => {
    if (indexes.get(name) === made) indexes.delete(name);
  });
  return made.index;
}

/** The longest one reading of a copy takes, and the longest a download waits for one. */
export const READ_MAX_MS = 10 * 60_000;

/** The copy was replaced between being looked up and being opened: looked up again. */
class CopyChanged extends Error {}

export type Read = { state: 'none' } | { state: 'preparing'; savedAt: Date } | { state: 'ready'; copy: Copy; index: CopyIndex };

/** How long an answer waits for a copy to be read before it says "preparing" (well inside the 60 s a proxy commonly allows a request, nginx `proxy_read_timeout`). */
export const WAIT_MS = 15_000;

/** The newest copy of this Brick's files and what may be shown of it, read for `who` (their turn is waited for). */
export async function readCopy(botId: string, waitMs: number = WAIT_MS, who: string = botId): Promise<Read> {
  for (let attempt = 0; ; attempt++) {
    const copy = await newestOf(botId);
    if (!copy) return { state: 'none' };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), waitMs);
      timer.unref?.();
    });
    try {
      const index = await Promise.race([indexOf(botId, copy, who), late]);
      return index ? { state: 'ready', copy, index } : { state: 'preparing', savedAt: copy.savedAt };
    } catch (error) {
      if (!(error instanceof CopyChanged) || attempt >= 2) throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}

export interface ShownFolder {
  name: string;
  path: string;
  files: number;
  changedAt: string;
  /** The newest file in it, by name. */
  newest: string;
}

export interface ShownFile {
  name: string;
  path: string;
  bytes: number;
  modifiedAt: string;
}

export interface Folder {
  folders: ShownFolder[];
  files: ShownFile[];
  /** Folders and files in this folder, however many pages. */
  total: number;
  nextCursor: string | null;
}

/** A folder asked for, from home ("" is home itself): null for anything that is not a plain path to somewhere that could be shown. */
export function folderAsked(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return '';
  if (typeof value !== 'string' || !shownPath(value) || value.includes('\\')) return null;
  return value;
}

const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** One folder of the list: its folders (the last changed first), then its files (the newest first). Null when there is no such folder. */
export function folderOf(index: CopyIndex, folder: string, cursor: string | null = null): Folder | null {
  const prefix = folder ? `${folder}/` : '';
  const folders = new Map<string, { files: number; mtime: number; newest: string }>();
  const files: IndexedFile[] = [];
  for (const file of index.files.values()) {
    if (!file.path.startsWith(prefix)) continue;
    const rest = file.path.slice(prefix.length);
    const slash = rest.indexOf('/');
    if (slash < 0) {
      files.push(file);
      continue;
    }
    const name = rest.slice(0, slash);
    const held = folders.get(name) ?? { files: 0, mtime: -1, newest: '' };
    held.files++;
    const own = baseName(rest);
    if (file.mtime > held.mtime || (file.mtime === held.mtime && byName(own, held.newest) < 0)) {
      held.mtime = file.mtime;
      held.newest = own;
    }
    folders.set(name, held);
  }
  if (folder && files.length === 0 && folders.size === 0) return null;
  const all: ({ folder: ShownFolder } | { file: ShownFile })[] = [
    ...[...folders]
      .sort((a, b) => b[1].mtime - a[1].mtime || byName(a[0], b[0]))
      .map(([name, held]) => ({ folder: { name, path: `${prefix}${name}`, files: held.files, changedAt: iso(held.mtime), newest: held.newest } })),
    ...files.sort((a, b) => b.mtime - a.mtime || byName(a.path, b.path)).map((file) => ({ file: { name: baseName(file.path), path: file.path, bytes: file.size, modifiedAt: iso(file.mtime) } })),
  ];
  const from = cursor && /^\d{1,9}$/.test(cursor) ? Number(cursor) : 0;
  const page = all.slice(from, from + PAGE);
  return {
    folders: page.flatMap((one) => ('folder' in one ? [one.folder] : [])),
    files: page.flatMap((one) => ('file' in one ? [one.file] : [])),
    total: all.length,
    nextCursor: from + PAGE < all.length ? String(from + PAGE) : null,
  };
}

export type DownloadKind = 'file' | 'folder';

/** The files a download would hold: the one file, or every shown file under the folder. Empty when there is nothing there to give. */
export function filesFor(index: CopyIndex, kind: DownloadKind, path: string): IndexedFile[] {
  if (kind === 'file') {
    const file = index.files.get(path);
    return file ? [file] : [];
  }
  const prefix = path ? `${path}/` : '';
  return [...index.files.values()].filter((file) => file.path.startsWith(prefix));
}

/** A name a download may be saved under: no folders, no control characters, not too long. */
export function downloadName(name: string): string {
  const clean = name.replace(/[\u0000-\u001f\u007f\\/:*?"<>|]+/g, '-').replace(/^\.+/, '').trim();
  return Array.from(clean).slice(0, 120).join('') || 'file';
}

/** What a download asks of the bucket is given up when its stream closes, however it ends. */
function untilClosed(out: Readable): AbortSignal {
  const give = new AbortController();
  out.once('close', () => give.abort(new Error('The download was stopped')));
  return give.signal;
}

/** One file's bytes, out of the same copy its list was read from. */
export function fileStream(botId: string, copy: Copy, file: IndexedFile): Readable {
  const out = new PassThrough();
  const closed = untilClosed(out);
  void (async () => {
    const opened = await openUnder(copy.key, closed);
    const read = entriesOf(opened.stream, () => out.emit('moved'));
    try {
      // Another copy took its place since the list was read: nothing is taken from it on the old list's word
      if (opened.version !== copy.version) throw new Error('The saved copy changed');
      let entry = -1;
      for await (const one of read.entries) {
        if (++entry !== file.entry) continue;
        if (one.kind !== 'file' || one.size !== file.size) throw new Error('The saved copy changed');
        for await (const piece of one.content()) if (!out.write(piece)) await once(out, 'drain', { signal: closed });
        out.end();
        return;
      }
      throw new Error('The file is not in the saved copy');
    } finally {
      read.stop();
    }
  })().catch((error) => out.destroy(error instanceof Error ? error : new Error('failed')));
  return out;
}

/** A folder's shown files as a zip, sent as it is made. The folder keeps its own name inside it; home's files are at the top. */
export function zipStream(copy: Copy, files: IndexedFile[], folder: string): Readable {
  const out = new PassThrough();
  const closed = untilClosed(out);
  const zip = new ZipStream(out);
  const top = folder ? folder.slice(0, folder.lastIndexOf('/') + 1).length : 0;
  const taken = new Set<string>();
  /** A backslash is a folder to some unzip tools, and a colon names a drive on Windows: neither is let through as one. */
  const inside = (path: string): string => {
    const plain = path.slice(top).replace(/[\\:]/g, '_');
    let name = plain;
    for (let times = 2; taken.has(name); times++) name = `${plain} (${times})`;
    taken.add(name);
    return name;
  };
  void (async () => {
    // Two names of one file share their bytes, and a stream is read once: the second name is taken on another pass
    let left = [...files];
    while (left.length > 0) {
      const wanted = new Map<number, IndexedFile>();
      const later: IndexedFile[] = [];
      for (const file of left) {
        if (wanted.has(file.entry)) later.push(file);
        else wanted.set(file.entry, file);
      }
      // A download that was stopped gives up the request and the reading too
      const opened = await openUnder(copy.key, closed);
      const read = entriesOf(opened.stream, () => out.emit('moved'));
      try {
        if (opened.version !== copy.version) throw new Error('The saved copy changed');
        let entry = -1;
        for await (const one of read.entries) {
          const file = wanted.get(++entry);
          if (!file) continue;
          if (one.kind !== 'file' || one.size !== file.size) throw new Error('The saved copy changed');
          await zip.add(inside(file.path), file.size, file.mtime, one.content());
          wanted.delete(entry);
          if (wanted.size === 0) break;
        }
        if (wanted.size > 0) throw new Error('A file is not in the saved copy');
      } finally {
        read.stop();
      }
      left = later;
    }
    await zip.finish();
  })().catch((error) => {
    console.error('[Computer] A folder could not be sent:', error instanceof Error ? error.message : 'unknown');
    reportFailure('lib/computer-browse', '[Computer] A folder could not be sent', error);
    // A zip that stops here has no directory at its end: it does not open, and the download shows as failed
    out.destroy(error instanceof Error ? error : new Error('failed'));
  });
  return out;
}

/** How long a download may move nothing before it is stopped: nginx's default between two writes to a client (`proxy_send_timeout`). */
export const STALL_MS = 60_000;

/**
 * A download's bytes for the response, stopped (and its place given back) when nothing moves for `stallMs`: none of it taken, and none of the copy
 * arriving from the bucket (finding a file far into a copy sends nothing for a while).
 */
export function untilStalled(stream: Readable, stallMs: number = STALL_MS): ReadableStream<Uint8Array> {
  const timer = setTimeout(() => stream.destroy(new Error('The download stopped moving')), stallMs);
  timer.unref?.();
  stream.once('close', () => clearTimeout(timer));
  stream.on('moved', () => timer.refresh());
  return (Readable.toWeb(stream) as ReadableStream<Uint8Array>).pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(piece, out) {
        timer.refresh();
        out.enqueue(piece);
      },
    }),
  );
}

/**
 * How long a download's ticket can be used: five minutes, as long as GitHub's own download links for a repository's archive
 * (docs.github.com, "Download a repository archive": the redirect URL expires after five minutes).
 */
export const TICKET_LIFE_MS = 5 * 60 * 1000;
const PURPOSE = 'universe-computer-file-download';

export interface Ticket {
  botId: string;
  userId: string;
  kind: DownloadKind;
  path: string;
}

const sign = (body: string) => createHmac('sha256', derivedKey(PURPOSE)).update(body).digest('base64url');

/**
 * A ticket for one download of one person: the browser hands it back to fetch the bytes itself, without their sign-in in an address. A server
 * takes each ticket once (`spendTicket`); it keeps that in memory, so another server would take it once too, within the same five minutes.
 */
export function mintTicket(ticket: Ticket, now: number = Date.now()): string {
  // The last part makes two tickets for the same thing two tickets
  const body = Buffer.from(JSON.stringify([ticket.botId, ticket.userId, ticket.kind, ticket.path, now + TICKET_LIFE_MS, randomBytes(9).toString('base64url')])).toString('base64url');
  return `${body}.${sign(body)}`;
}

export function readTicket(value: unknown, now: number = Date.now()): Ticket | null {
  if (typeof value !== 'string' || value.length > 8000) return null;
  const [body, mac, more] = value.split('.');
  if (!body || !mac || more !== undefined) return null;
  const wanted = Buffer.from(sign(body));
  const given = Buffer.from(mac);
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) return null;
  const [botId, userId, kind, path, expires] = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as [string, string, DownloadKind, string, number];
  if (expires < now || (kind !== 'file' && kind !== 'folder')) return null;
  return { botId, userId, kind, path };
}

/** Tickets already used here, and when each runs out (they are added in about that order). */
const spent = new Map<string, number>();

/** Uses a ticket that `readTicket` accepted: false when this server has used it already. */
export function spendTicket(value: string, now: number = Date.now()): boolean {
  for (const [ticket, until] of spent) {
    if (until >= now) break;
    spent.delete(ticket);
  }
  if (spent.has(value)) return false;
  spent.set(value, now + TICKET_LIFE_MS);
  return true;
}
