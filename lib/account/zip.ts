import { crc32, deflateRawSync } from 'node:zlib';

/**
 * A ZIP archive written as it goes, so a file with everything about a person is never held whole in memory. One entry is in
 * memory at a time. Plain ZIP (no ZIP64): at most 65,535 entries and 4 GB, which is checked rather than written wrong.
 */
export interface ZipEntry {
  name: string;
  bytes: Uint8Array;
}

const MAX_ENTRIES = 0xffff;
const MAX_SIZE = 0xffffffff;
/** File names are UTF-8. */
const UTF8 = 0x0800;

export async function* zip(entries: AsyncIterable<ZipEntry>): AsyncGenerator<Buffer> {
  const central: Buffer[] = [];
  let offset = 0;
  for await (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const packed = deflateRawSync(entry.bytes);
    // Already compressed things (images, sound) are stored as they are
    const deflated = packed.length < entry.bytes.byteLength;
    const data = deflated ? packed : Buffer.from(entry.bytes);
    const sum = crc32(entry.bytes);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(UTF8, 6);
    local.writeUInt16LE(deflated ? 8 : 0, 8);
    local.writeUInt16LE(0x21, 12); // 1 January 1980: the times of things are in data.json
    local.writeUInt32LE(sum, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(entry.bytes.byteLength, 22);
    local.writeUInt16LE(name.length, 26);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(20, 6);
    local.copy(head, 8, 6, 30);
    head.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([head, name]));
    offset += local.length + name.length + data.length;
    if (central.length > MAX_ENTRIES || offset > MAX_SIZE) throw new Error('The file is too large for a ZIP');
    yield local;
    yield name;
    yield data;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length, 8);
  end.writeUInt16LE(central.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  yield directory;
  yield end;
}
