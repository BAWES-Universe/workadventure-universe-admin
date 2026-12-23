import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { Copy, CopySource } from '@/lib/computer-browse';

/**
 * Saved copies of a computer's home folder for tests: made with the system's own `tar` from a real folder (with real links), or entry by entry
 * for what no honest computer would write (names that climb out, absolute names).
 */

/** Writes these files under `root`: a path to its text or bytes. `mtime` (seconds) is set on each, in the order given. */
export function writeHome(root: string, files: Record<string, string | Buffer>, mtimes: Record<string, number> = {}): void {
  for (const [name, content] of Object.entries(files)) {
    const full = path.join(root, name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    const at = mtimes[name] ?? 1_760_000_000;
    // As dates: a bare negative number would be taken as "now"
    fs.utimesSync(full, new Date(at * 1000), new Date(at * 1000));
  }
}

export const tempDir = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'computer-files-'));

/** `tar -czf -` of a folder: 'relative' names start with ./, 'home' names with home/node/, as a computer's copy may. */
export function tarOf(root: string, layout: 'relative' | 'home' = 'relative', format = 'gnu'): Buffer {
  const rename = layout === 'home' ? ['--transform', 's,^\\./,home/node/,S'] : [];
  const done = spawnSync('tar', [`--format=${format}`, '--sort=name', ...rename, '-czf', '-', '-C', root, '.'], { maxBuffer: 256 * 1024 * 1024 });
  if (done.status !== 0) throw new Error(String(done.stderr));
  return done.stdout;
}

export interface RawEntry {
  name: string;
  data?: string | Buffer;
  /** tar's type flag: '0' file, '1' hard link, '2' symlink, '5' folder. */
  type?: string;
  link?: string;
}

/** A tar.gz written header by header, for names tar itself would not write. */
export function rawTar(entries: RawEntry[]): Buffer {
  const blocks: Buffer[] = [];
  const header = (name: string, size: number, type: string, link: string) => {
    const block = Buffer.alloc(512);
    block.write(name, 0, 100, 'utf8');
    block.write('0000644\0', 100);
    block.write('0000000\0', 108);
    block.write('0000000\0', 116);
    block.write(`${size.toString(8).padStart(11, '0')}\0`, 124);
    block.write(`${(1_760_000_000).toString(8)}\0`, 136);
    block.fill(' ', 148, 156);
    block.write(type, 156);
    block.write(link, 157, 100, 'utf8');
    block.write('ustar\u000000', 257);
    let sum = 0;
    for (const byte of block) sum += byte;
    block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
    return block;
  };
  const padded = (data: Buffer) => Buffer.concat([data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
  for (const entry of entries) {
    const data = Buffer.from(entry.data ?? '');
    // A name too long for the header goes first, the GNU way
    if (Buffer.byteLength(entry.name) > 100) {
      const long = Buffer.from(`${entry.name}\0`);
      blocks.push(header('././@LongLink', long.length, 'L', ''), padded(long));
    }
    blocks.push(header(entry.name.slice(0, 100), data.length, entry.type ?? '0', entry.link ?? ''), padded(data));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

/** Copies held in memory: the newest one of each Brick. */
export function memoryCopies() {
  const objects = new Map<string, { body: Buffer; savedAt: Date }>();
  const opened: string[] = [];
  const versionOf = (body: Buffer) => createHash('sha256').update(body).digest('hex');
  const keyOf = (botId: string) => `computer-saves/${botId}.ubc`;
  const source: CopySource = {
    async latest(botId): Promise<Copy | null> {
      const held = objects.get(keyOf(botId));
      return held ? { key: keyOf(botId), version: versionOf(held.body), savedAt: held.savedAt } : null;
    },
    async open(key) {
      const held = objects.get(key);
      if (!held) throw new Error('nothing there');
      opened.push(key);
      // In small pieces, as a bucket hands them over
      const pieces: Buffer[] = [];
      for (let at = 0; at < held.body.length; at += 777) pieces.push(held.body.subarray(at, at + 777));
      return { stream: Readable.from(pieces, { objectMode: false }), version: versionOf(held.body) };
    },
  };
  return { source, opened, save: (botId: string, body: Buffer, savedAt = new Date()) => objects.set(keyOf(botId), { body, savedAt }) };
}

export async function collect(stream: Readable): Promise<Buffer> {
  const pieces: Buffer[] = [];
  for await (const piece of stream) pieces.push(Buffer.from(piece as Buffer));
  return Buffer.concat(pieces);
}

/** Opens a zip with Python's own reader (which checks every file's CRC): its names, and each one's bytes. */
export function unzip(zip: Buffer): Record<string, string> {
  const script = 'import base64,io,json,sys,zipfile\nz=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))\nassert z.testzip() is None\nprint(json.dumps({n: base64.b64encode(z.read(n)).decode() for n in z.namelist()}))';
  const done = spawnSync('python3', ['-I', '-c', script], { input: zip, maxBuffer: 256 * 1024 * 1024 });
  if (done.status !== 0) throw new Error(String(done.stderr));
  const out = JSON.parse(String(done.stdout)) as Record<string, string>;
  return Object.fromEntries(Object.entries(out).map(([name, data]) => [name, Buffer.from(data, 'base64').toString('utf8')]));
}

/** A real zip made by Python's own writer: names to bytes, deflated or stored. */
export function zipOf(files: Record<string, string | Buffer>, method: 'deflated' | 'stored' = 'deflated'): Buffer {
  const script =
    'import base64,io,json,sys,zipfile\nout=io.BytesIO()\nwith zipfile.ZipFile(out,"w",zipfile.ZIP_STORED if sys.argv[1]=="stored" else zipfile.ZIP_DEFLATED) as z:\n  for n,d in json.load(sys.stdin): z.writestr(n,base64.b64decode(d))\nsys.stdout.buffer.write(out.getvalue())';
  const input = JSON.stringify(Object.entries(files).map(([name, data]) => [name, Buffer.from(data).toString('base64')]));
  const done = spawnSync('python3', ['-I', '-c', script, method], { input, maxBuffer: 512 * 1024 * 1024 });
  if (done.status !== 0) throw new Error(String(done.stderr));
  return done.stdout;
}

/** The same tar, not gzipped. */
export const plainTar = (entries: RawEntry[]): Buffer => gunzipSync(rawTar(entries));
