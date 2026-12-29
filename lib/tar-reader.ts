/**
 * Reads a tar as it streams (ustar, GNU long names, pax headers), one entry at a time, holding only what is being read. Nothing here touches a
 * file system: names are handed on as text, and it is the caller's job to decide what a name may be.
 */

export type TarKind = 'file' | 'directory' | 'symlink' | 'hardlink' | 'other';

export interface TarEntry {
  /** As written in the archive. */
  name: string;
  kind: TarKind;
  /** The bytes of its content (0 for anything that is not a file). */
  size: number;
  /** Seconds since 1970. */
  mtime: number;
  /** What a link points at. */
  linkName: string;
  /** Its content. Read once, before the next entry is asked for; whatever is not read is skipped. */
  content(): AsyncGenerator<Buffer>;
}

const BLOCK = 512;
/** The most a long name or a pax header may take: far past any real path. */
const HEADER_MAX = 1024 * 1024;

export class TarBroken extends Error {
  constructor(why: string) {
    super(`The archive cannot be read: ${why}`);
    this.name = 'TarBroken';
  }
}

class Source {
  private readonly pieces: AsyncIterator<Buffer>;
  private buffer: Buffer = Buffer.alloc(0);
  constructor(input: AsyncIterable<Buffer | Uint8Array>) {
    this.pieces = input[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  }

  private async more(): Promise<boolean> {
    const next = await this.pieces.next();
    if (next.done) return false;
    const piece = Buffer.from(next.value);
    this.buffer = this.buffer.length === 0 ? piece : Buffer.concat([this.buffer, piece]);
    return true;
  }

  /** Exactly `length` bytes; null when the archive ends before the first of them. */
  async take(length: number): Promise<Buffer | null> {
    while (this.buffer.length < length) {
      if (!(await this.more())) {
        if (this.buffer.length === 0) return null;
        throw new TarBroken('it ends in the middle');
      }
    }
    const out = this.buffer.subarray(0, length);
    this.buffer = this.buffer.subarray(length);
    return out;
  }

  /** Some bytes, at most `max`. */
  async some(max: number): Promise<Buffer> {
    if (this.buffer.length === 0 && !(await this.more())) throw new TarBroken('it ends in the middle of a file');
    const out = this.buffer.subarray(0, max);
    this.buffer = this.buffer.subarray(out.length);
    return out;
  }

  /** Reads to the very end, so a stream that checks itself at its end does so. */
  async drain(): Promise<void> {
    this.buffer = Buffer.alloc(0);
    while (await this.more()) this.buffer = Buffer.alloc(0);
  }
}

const text = (block: Buffer, from: number, length: number): string => {
  const slice = block.subarray(from, from + length);
  const end = slice.indexOf(0);
  return slice.toString('utf8', 0, end < 0 ? slice.length : end);
};

/** An octal number, or the base-256 form GNU uses for a big one. A negative one (GNU, a leading 0xff) reads as -1: only dates can be. */
function number(block: Buffer, from: number, length: number): number {
  if (block[from] === 0xff) return -1;
  if (block[from] & 0x80) {
    let value = block[from] & 0x7f;
    for (let at = from + 1; at < from + length; at++) value = value * 256 + block[at];
    if (!Number.isSafeInteger(value)) throw new TarBroken('a number too big');
    return value;
  }
  const digits = text(block, from, length).trim();
  if (!digits) return 0;
  if (!/^[0-7]+$/.test(digits)) throw new TarBroken('a number that is not one');
  return parseInt(digits, 8);
}

function checked(block: Buffer): boolean {
  const said = number(block, 148, 8);
  let sum = 0;
  for (let at = 0; at < BLOCK; at++) sum += at >= 148 && at < 156 ? 32 : block[at];
  return sum === said;
}

/** Whether a file's first block is a tar header: its checksum adds up (ustar, GNU and the older form without their mark). */
export function looksLikeTar(head: Buffer): boolean {
  if (head.length < BLOCK || head[0] === 0) return false;
  try {
    return checked(head);
  } catch {
    return false;
  }
}

/** The last second of the year 9999: past it a date cannot be written out. */
const DATE_MAX = 253402300799;

/** A file's date in seconds since 1970; 0 for one before that, too far ahead or not a number at all. A bad date never stops the reading. */
function dateOf(said: string | undefined, header: Buffer): number {
  let seconds = 0;
  try {
    seconds = said === undefined ? number(header, 136, 12) : Number(said);
  } catch {
    // Not a number: no date
  }
  return seconds > 0 && seconds <= DATE_MAX ? Math.floor(seconds) : 0;
}

/** pax records: "<length> <key>=<value>\n". */
function pax(data: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  let at = 0;
  while (at < data.length) {
    const space = data.indexOf(32, at);
    if (space < 0) break;
    const length = Number(data.toString('utf8', at, space));
    if (!Number.isInteger(length) || length <= 0 || at + length > data.length) throw new TarBroken('a bad extended header');
    const record = data.toString('utf8', space + 1, at + length - 1);
    const equals = record.indexOf('=');
    if (equals > 0) out.set(record.slice(0, equals), record.slice(equals + 1));
    at += length;
  }
  return out;
}

const KINDS: Record<string, TarKind> = { '0': 'file', '\0': 'file', '7': 'file', '5': 'directory', '2': 'symlink', '1': 'hardlink' };

export async function* readTar(input: AsyncIterable<Buffer | Uint8Array>): AsyncGenerator<TarEntry> {
  const source = new Source(input);
  let longName: string | null = null;
  let longLink: string | null = null;
  let extended = new Map<string, string>();
  // A global extended header holds for every file after it, until another one changes it
  const forAll = new Map<string, string>();
  const body = async (size: number): Promise<Buffer> => {
    if (size > HEADER_MAX) throw new TarBroken('a header too long');
    const data = await source.take(Math.ceil(size / BLOCK) * BLOCK);
    if (!data && size > 0) throw new TarBroken('it ends in a header');
    return data ? data.subarray(0, size) : Buffer.alloc(0);
  };
  for (;;) {
    const header = await source.take(BLOCK);
    // Two empty blocks end an archive; a stream that simply ends is taken as ended too (the gzip around it says whether it was whole)
    if (!header || header.every((byte) => byte === 0)) break;
    if (!checked(header)) throw new TarBroken('a header does not add up');
    const type = String.fromCharCode(header[156]);
    let size = number(header, 124, 12);
    if (size < 0) throw new TarBroken('a bad size');
    if (type === 'L') {
      longName = (await body(size)).toString('utf8').replace(/\0+$/, '');
      continue;
    }
    if (type === 'K') {
      longLink = (await body(size)).toString('utf8').replace(/\0+$/, '');
      continue;
    }
    if (type === 'x') {
      extended = pax(await body(size));
      continue;
    }
    if (type === 'g') {
      for (const [key, value] of pax(await body(size))) {
        if (value) forAll.set(key, value);
        else forAll.delete(key);
      }
      continue;
    }
    // A GNU sparse file's extra headers sit between its header and its data
    if (type === 'S') {
      let flag = header[482];
      while (flag) {
        const extra = await source.take(BLOCK);
        if (!extra) throw new TarBroken('it ends in a sparse header');
        flag = extra[504];
      }
    }
    // What this file's own header says stands over what holds for all
    const records = new Map([...forAll, ...extended]);
    const prefix = header.toString('latin1', 257, 262) === 'ustar' && header[262] === 0 ? text(header, 345, 155) : '';
    const short = text(header, 0, 100);
    const name = records.get('path') ?? longName ?? (prefix ? `${prefix}/${short}` : short);
    const paxSize = records.get('size');
    if (paxSize !== undefined) {
      size = Number(paxSize);
      if (!Number.isSafeInteger(size) || size < 0) throw new TarBroken('a bad size');
    }
    // A sparse file's stored bytes are not its content: it is skipped, never handed out as something it is not
    const sparse = type === 'S' || [...records.keys()].some((key) => key.startsWith('GNU.sparse'));
    let kind: TarKind = sparse ? 'other' : KINDS[type] ?? 'other';
    // Old archives mark a folder only by the slash at the end of its name
    if (kind === 'file' && name.endsWith('/')) kind = 'directory';
    const mtime = dateOf(records.get('mtime'), header);
    const linkName = records.get('linkpath') ?? longLink ?? text(header, 157, 100);
    longName = null;
    longLink = null;
    extended = new Map();

    // Links and folders carry no data, whatever their size field says
    const stored = kind === 'directory' || kind === 'symlink' || kind === 'hardlink' ? 0 : size;
    let left = stored;
    let taken = false;
    yield {
      name,
      kind,
      size: kind === 'file' ? size : 0,
      mtime,
      linkName,
      content: async function* () {
        if (taken) throw new TarBroken('a file was read twice');
        taken = true;
        while (left > 0) {
          const piece = await source.some(left);
          left -= piece.length;
          yield piece;
        }
      },
    };
    while (left > 0) left -= (await source.some(left)).length;
    const padding = (BLOCK - (stored % BLOCK)) % BLOCK;
    if (padding && !(await source.take(padding))) throw new TarBroken('it ends before a file is over');
  }
  await source.drain();
}
