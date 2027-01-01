/**
 * Writes a zip as it goes (PKWARE APPNOTE 6.3: deflate, data descriptors, UTF-8 names, Zip64 where a size or place passes 4 GB), so a whole
 * folder is sent without being held. Names are the caller's: they must be plain relative ones.
 */
import { once } from 'node:events';
import type { Writable } from 'node:stream';
import { crc32, createDeflateRaw } from 'node:zlib';

const MAX32 = 0xffffffff;
const MAX16 = 0xffff;
/** A file this big or bigger gets Zip64 sizes: deflate can make it a little longer than it was. */
const BIG = 0xf0000000;
/** Bit 3: sizes follow the data. Bit 11: the name is UTF-8. */
const FLAGS = 0x0808;

interface Kept {
  name: Buffer;
  crc: number;
  packed: number;
  size: number;
  at: number;
  time: number;
  date: number;
  big: boolean;
}

/** MS-DOS date and time, which is what a zip holds: from 1980 to 2107. */
function dosTime(seconds: number): { time: number; date: number } {
  const at = new Date(Math.min(Math.max(seconds * 1000, Date.UTC(1980, 0, 1)), Date.UTC(2107, 11, 31, 23, 59, 58)));
  return {
    time: (at.getUTCHours() << 11) | (at.getUTCMinutes() << 5) | (at.getUTCSeconds() >> 1),
    date: ((at.getUTCFullYear() - 1980) << 9) | ((at.getUTCMonth() + 1) << 5) | at.getUTCDate(),
  };
}

export class ZipStream {
  private offset = 0;
  private readonly entries: Kept[] = [];
  constructor(private readonly out: Writable) {}

  private async write(data: Buffer): Promise<void> {
    if (this.out.destroyed) throw new Error('The download was stopped');
    this.offset += data.length;
    if (this.out.write(data)) return;
    const stop = new AbortController();
    try {
      await Promise.race([once(this.out, 'drain', { signal: stop.signal }), once(this.out, 'close', { signal: stop.signal }).then(() => Promise.reject(new Error('The download was stopped')))]);
    } finally {
      stop.abort();
    }
  }

  async add(path: string, size: number, mtimeSeconds: number, content: AsyncIterable<Buffer>): Promise<void> {
    const name = Buffer.from(path, 'utf8');
    const { time, date } = dosTime(mtimeSeconds);
    const entry: Kept = { name, crc: 0, packed: 0, size: 0, at: this.offset, time, date, big: size >= BIG };
    const extra = Buffer.alloc(entry.big ? 20 : 0);
    if (entry.big) {
      extra.writeUInt16LE(1, 0);
      extra.writeUInt16LE(16, 2);
    }
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(entry.big ? 45 : 20, 4);
    head.writeUInt16LE(FLAGS, 6);
    head.writeUInt16LE(8, 8);
    head.writeUInt16LE(time, 10);
    head.writeUInt16LE(date, 12);
    head.writeUInt32LE(entry.big ? MAX32 : 0, 18);
    head.writeUInt32LE(entry.big ? MAX32 : 0, 22);
    head.writeUInt16LE(name.length, 26);
    head.writeUInt16LE(extra.length, 28);
    await this.write(Buffer.concat([head, name, extra]));

    const deflate = createDeflateRaw({ level: 1 });
    const sent = (async () => {
      for await (const piece of deflate) {
        entry.packed += (piece as Buffer).length;
        await this.write(piece as Buffer);
      }
    })();
    const fed = (async () => {
      for await (const piece of content) {
        entry.crc = crc32(piece, entry.crc);
        entry.size += piece.length;
        if (!deflate.write(piece)) await once(deflate, 'drain');
      }
      deflate.end();
    })();
    try {
      await Promise.all([fed, sent]);
    } catch (error) {
      deflate.destroy();
      throw error;
    }

    const descriptor = Buffer.alloc(entry.big ? 24 : 16);
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(entry.crc, 4);
    if (entry.big) {
      descriptor.writeBigUInt64LE(BigInt(entry.packed), 8);
      descriptor.writeBigUInt64LE(BigInt(entry.size), 16);
    } else {
      descriptor.writeUInt32LE(entry.packed, 8);
      descriptor.writeUInt32LE(entry.size, 12);
    }
    await this.write(descriptor);
    this.entries.push(entry);
  }

  /** The directory at the end, without which a zip does not open: called only when every file went in whole. */
  async finish(): Promise<void> {
    const start = this.offset;
    for (const entry of this.entries) {
      const over = [entry.size, entry.packed, entry.at].map((value, index) => (index < 2 ? entry.big : value >= MAX32));
      const values = [entry.size, entry.packed, entry.at].filter((_, index) => over[index]);
      const extra = Buffer.alloc(values.length ? 4 + values.length * 8 : 0);
      if (values.length) {
        extra.writeUInt16LE(1, 0);
        extra.writeUInt16LE(values.length * 8, 2);
        values.forEach((value, index) => extra.writeBigUInt64LE(BigInt(value), 4 + index * 8));
      }
      const head = Buffer.alloc(46);
      head.writeUInt32LE(0x02014b50, 0);
      head.writeUInt16LE(45, 4);
      head.writeUInt16LE(values.length ? 45 : 20, 6);
      head.writeUInt16LE(FLAGS, 8);
      head.writeUInt16LE(8, 10);
      head.writeUInt16LE(entry.time, 12);
      head.writeUInt16LE(entry.date, 14);
      head.writeUInt32LE(entry.crc, 16);
      head.writeUInt32LE(over[1] ? MAX32 : entry.packed, 20);
      head.writeUInt32LE(over[0] ? MAX32 : entry.size, 24);
      head.writeUInt16LE(entry.name.length, 28);
      head.writeUInt16LE(extra.length, 30);
      head.writeUInt32LE(over[2] ? MAX32 : entry.at, 42);
      await this.write(Buffer.concat([head, entry.name, extra]));
    }
    const length = this.offset - start;
    const count = this.entries.length;
    if (count >= MAX16 || start >= MAX32 || length >= MAX32) {
      const record = Buffer.alloc(56);
      record.writeUInt32LE(0x06064b50, 0);
      record.writeBigUInt64LE(BigInt(44), 4);
      record.writeUInt16LE(45, 12);
      record.writeUInt16LE(45, 14);
      record.writeBigUInt64LE(BigInt(count), 24);
      record.writeBigUInt64LE(BigInt(count), 32);
      record.writeBigUInt64LE(BigInt(length), 40);
      record.writeBigUInt64LE(BigInt(start), 48);
      const locator = Buffer.alloc(20);
      locator.writeUInt32LE(0x07064b50, 0);
      locator.writeBigUInt64LE(BigInt(this.offset), 8);
      locator.writeUInt32LE(1, 16);
      await this.write(Buffer.concat([record, locator]));
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(Math.min(count, MAX16), 8);
    end.writeUInt16LE(Math.min(count, MAX16), 10);
    end.writeUInt32LE(Math.min(length, MAX32), 12);
    end.writeUInt32LE(Math.min(start, MAX32), 16);
    await this.write(end);
    this.out.end();
  }
}
