import { inflateRawSync } from 'node:zlib';
import { MAX_FILE_BYTES, MAX_FILES, MAX_TOTAL_BYTES, isJunk, type Checked, type RawFile } from '@/lib/brick-skills/format';

/** The most entries looked at, junk included: an archive with more is not a skill. */
const MAX_ENTRIES = MAX_FILES * 3;
const END = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

/**
 * The files of a ZIP, read from its central directory. Only stored and deflated entries, no encryption and no ZIP64 (a skill is far
 * smaller), and each entry is opened with a ceiling so an archive that unpacks to more than it says stops there.
 */
export function unzip(data: Buffer): Checked<RawFile[]> {
  const bad = { ok: false, problem: 'bad_file' } as const;
  let end = -1;
  for (let at = data.length - 22; at >= 0 && at >= data.length - 22 - 65_535; at--) {
    if (data.readUInt32LE(at) === END) {
      end = at;
      break;
    }
  }
  if (end < 0) return bad;
  const count = data.readUInt16LE(end + 10);
  let at = data.readUInt32LE(end + 16);
  if (count > MAX_ENTRIES) return { ok: false, problem: 'too_many' };
  const files: RawFile[] = [];
  let total = 0;
  try {
    for (let i = 0; i < count; i++) {
      if (data.readUInt32LE(at) !== CENTRAL) return bad;
      const flags = data.readUInt16LE(at + 8);
      const method = data.readUInt16LE(at + 10);
      const packed = data.readUInt32LE(at + 20);
      const size = data.readUInt32LE(at + 24);
      const nameLength = data.readUInt16LE(at + 28);
      const extra = data.readUInt16LE(at + 30);
      const comment = data.readUInt16LE(at + 32);
      const local = data.readUInt32LE(at + 42);
      const path = data.toString('utf8', at + 46, at + 46 + nameLength);
      at += 46 + nameLength + extra + comment;
      if (path.endsWith('/') || isJunk(path)) continue;
      if (flags & 1 || (method !== 0 && method !== 8)) return bad;
      if (size > MAX_FILE_BYTES || total + size > MAX_TOTAL_BYTES) return { ok: false, problem: 'too_big' };
      if (data.readUInt32LE(local) !== LOCAL) return bad;
      const start = local + 30 + data.readUInt16LE(local + 26) + data.readUInt16LE(local + 28);
      const body = data.subarray(start, start + packed);
      if (body.length !== packed) return bad;
      const bytes = method === 0 ? body : inflateRawSync(body, { maxOutputLength: MAX_FILE_BYTES });
      if (bytes.length !== size) return bad;
      total += size;
      files.push({ path, bytes });
    }
  } catch {
    return bad;
  }
  return { ok: true, value: files };
}
