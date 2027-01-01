import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { gunzipSync, gzipSync } from 'node:zlib';
import { Readable } from 'node:stream';

const stored = new Map<string, Buffer>();
// When the bucket says an object was written, where a test sets it
const writtenAt = new Map<string, Date>();
// The database's clock, where a test holds it apart from this server's
let databaseNow: number | null = null;
// The signal each copy into place was sent with (a copy that is not bounded could land after the row that names it was taken)
const copySignals: Array<AbortSignal | undefined> = [];
const deleteSignals: Array<AbortSignal | undefined> = [];
const getSignals: Array<AbortSignal | undefined> = [];
const listSignals: Array<AbortSignal | undefined> = [];
const headSignals: Array<AbortSignal | undefined> = [];
// Bodies a test hands out for a key to read (a download that is still coming)
const openBodies = new Map<string, Readable>();
let abortCalled = false;
let failUpload = false;
let failCopy = false;

let purged = false;
const writes = new Map<string, { botId: string; expiresAt: Date }>();
let failDeletes = false;
// What else reaches the bucket while a delete is on its way, where a test sets it
let whileDeleting: ((key: string) => void) | null = null;
let copyTimesOut = false;
let failGet: false | 'unavailable' | 'bucket' = false;
jest.mock('@/lib/db', () => ({
  prisma: {
    $queryRaw: async () => [{ ms: databaseNow ?? Date.now() }],
    brickPurge: { count: async () => (purged ? 1 : 0) },
    savedCopyWrite: {
      create: async ({ data }: { data: { botId: string; expiresAt: Date } }) => {
        const id = `w${writes.size + 1}-${data.botId}`;
        writes.set(id, data);
        return { id };
      },
      deleteMany: async ({ where }: { where: { id: string } }) => ({ count: writes.delete(where.id) ? 1 : 0 }),
      count: async ({ where }: { where: { id: string } }) => (writes.has(where.id) ? 1 : 0),
    },
  },
}));
jest.mock('@/lib/artifact-storage', () => ({
  artifactBucket: () => ({
    bucket: 'b',
    s3: {
      send: async (command: { input: { Key: string; CopySource?: string } }, options?: { abortSignal?: AbortSignal }) => {
        const kind = command.constructor.name;
        if (kind === 'GetObjectCommand') getSignals.push(options?.abortSignal);
        if (kind === 'HeadObjectCommand') headSignals.push(options?.abortSignal);
        if (kind === 'CopyObjectCommand') {
          if (failCopy) throw new Error('bucket could not copy');
          copySignals.push(options?.abortSignal);
          if (copyTimesOut) throw Object.assign(new Error('The operation was aborted'), { name: 'TimeoutError' });
          stored.set(command.input.Key, stored.get((command.input.CopySource as string).replace('b/', '')) as Buffer);
          return {};
        }
        if (kind === 'ListObjectsV2Command') {
          listSignals.push(options?.abortSignal);
          const input = command.input as unknown as { Prefix: string; ContinuationToken?: string; StartAfter?: string };
          // As a real bucket: the token is the last key read, so deleting while listing never skips one. Two to a page.
          const keys = [...stored.keys()].filter((key) => key.startsWith(input.Prefix) && (!input.ContinuationToken || key > input.ContinuationToken) && (!input.StartAfter || key > input.StartAfter)).sort();
          const page = keys.slice(0, 2);
          return { Contents: page.map((Key) => ({ Key, LastModified: new Date('2026-11-14T12:00:00Z') })), IsTruncated: keys.length > 2, NextContinuationToken: page[page.length - 1] };
        }
        if (kind === 'GetObjectCommand' && failGet === 'bucket') throw Object.assign(new Error('The specified bucket does not exist'), { name: 'NoSuchBucket', $metadata: { httpStatusCode: 404 } });
        if (kind === 'GetObjectCommand' && failGet) throw Object.assign(new Error('Service Unavailable'), { name: 'ServiceUnavailable', $metadata: { httpStatusCode: 503 } });
        if (kind === 'GetObjectCommand' && openBodies.has(command.input.Key)) {
          return { Body: openBodies.get(command.input.Key), ContentLength: 1000 };
        }
        if (kind === 'DeleteObjectCommand') {
          deleteSignals.push(options?.abortSignal);
          if (failDeletes) throw new Error('bucket would not delete');
          whileDeleting?.(command.input.Key);
          stored.delete(command.input.Key);
          return {};
        }
        const file = stored.get(command.input.Key);
        if (!file) throw Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });
        return { ContentLength: file.length, LastModified: writtenAt.get(command.input.Key) ?? new Date('2026-11-14T12:00:00Z') };
      },
    },
  }),
}));

jest.mock('@aws-sdk/lib-storage', () => ({
  Upload: class {
    constructor(private readonly options: { params: { Key: string; Body: Readable } }) {}
    async done() {
      if (failUpload) {
        // A bucket that stops reading and then fails, while the archive is still coming
        await new Promise((resolve) => setTimeout(resolve, 5));
        throw new Error('bucket refused the upload');
      }
      const chunks: Buffer[] = [];
      for await (const chunk of this.options.params.Body) chunks.push(Buffer.from(chunk));
      stored.set(this.options.params.Key, Buffer.concat(chunks));
    }
    async abort() {
      abortCalled = true;
    }
  },
}));

import { COPY_OVERHEAD, CopyOutcomeUnknown, SavedCopyMissing, deleteSavedCopy, listSealed, openSavedCopy, openSealedStream, legacyCopyKey, latestSavedCopy, restoreLegacySavedCopies, savedCopyOf, sealedInfo, storeSavedCopy } from '@/lib/agent37/saved-copies';

/** The names of a Brick's published copies, oldest first, and the newest of them. */
const published = (botId: string) => [...stored.keys()].filter((key) => key.startsWith(`computer-saves/${botId}.v`)).sort();
const saved = (botId: string) => published(botId).pop() as string;

const webStream = (...parts: Buffer[]) => Readable.toWeb(Readable.from(parts)) as unknown as ReadableStream<Uint8Array>;

beforeAll(() => {
  process.env.ENCRYPTION_KEY = 'a'.repeat(64);
});
beforeEach(() => {
  stored.clear();
  writtenAt.clear();
  databaseNow = null;
  copySignals.length = 0;
  deleteSignals.length = 0;
  getSignals.length = 0;
  headSignals.length = 0;
  listSignals.length = 0;
  abortCalled = false;
  failUpload = false;
  failCopy = false;
  purged = false;
  writes.clear();
  failDeletes = false;
  whileDeleting = null;
  copyTimesOut = false;
  failGet = false;
});

it('prepares the first release image with the legacy destination and the two-name reader, and rejects unexpected source', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'saved-copy-build-'));
  const file = 'lib/agent37/saved-copies.ts';
  const prepare = () => execFileSync(process.execPath, [resolve('scripts/prepare-saved-copy-readers.mjs')], { cwd, stdio: 'pipe' });
  try {
    mkdirSync(join(cwd, 'lib/agent37'), { recursive: true });
    const original = readFileSync(file, 'utf8');
    writeFileSync(join(cwd, file), original);
    prepare();
    const prepared = readFileSync(join(cwd, file), 'utf8');
    expect(prepared).toContain('const key = legacyCopyKey(botId);');
    expect(prepared).toContain('export async function latestSavedCopy(');
    expect(prepared).not.toContain('const key = copyKey(botId,');
    expect(prepare).toThrow();
    expect(readFileSync(file, 'utf8')).toBe(original);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

describe('opening a stored copy', () => {
  it('says the copy is missing only when the bucket says the object is not there; any other failure is thrown as it is', async () => {
    await expect(openSealedStream('computer-cold/bot-1/none')).rejects.toBeInstanceOf(SavedCopyMissing);
    failGet = 'unavailable';
    const error = await openSealedStream('computer-cold/bot-1/none').catch((caught) => caught);
    expect(error).not.toBeInstanceOf(SavedCopyMissing);
    expect(error).toMatchObject({ name: 'ServiceUnavailable' });
  });

  it('does not take a missing bucket for a missing copy: the bucket answers 404 for both, and an older copy would not be there either', async () => {
    failGet = 'bucket';
    const error = await openSealedStream('computer-cold/bot-1/none').catch((caught) => caught);
    expect(error).not.toBeInstanceOf(SavedCopyMissing);
    expect(error).toMatchObject({ name: 'NoSuchBucket' });
  });
});

describe('opening a stored copy: the request and the response are let go', () => {
  it('sends the signal it was given with the request, so a caller that gives up on the answer ends the request (and its socket)', async () => {
    const give = new AbortController();
    await openSealedStream('computer-cold/bot-1/none', give.signal).catch(() => undefined);
    expect(getSignals).toEqual([give.signal]);
    await openSealedStream('computer-cold/bot-1/none').catch(() => undefined);
    expect(getSignals[1]).toBeUndefined();
  });

  it('sends the signal with the request for what is known of a copy, so that wait can be given up too', async () => {
    const give = new AbortController();
    await sealedInfo('computer-saves/none.ubc', give.signal).catch(() => undefined);
    expect(headSignals).toEqual([give.signal]);
  });

  it('lets go of the response when the bucket answered but the copy cannot be opened (no key to open it with)', async () => {
    const body = new Readable({ read() {} });
    openBodies.set('computer-cold/bot-1/x', body);
    const key = process.env.ENCRYPTION_KEY;
    delete process.env.ENCRYPTION_KEY;
    try {
      await expect(openSealedStream('computer-cold/bot-1/x')).rejects.toThrow('ENCRYPTION_KEY');
    } finally {
      process.env.ENCRYPTION_KEY = key;
      openBodies.delete('computer-cold/bot-1/x');
    }
    expect(body.destroyed).toBe(true);
  });
});

describe('the saved copy of a Brick computer’s files', () => {
  const archive = gzipSync(Buffer.from('home folder '.repeat(5000)));

  it('stores the folder encrypted, so the bucket never holds anything readable, and reads back whole', async () => {
    const info = await storeSavedCopy('bot-1', webStream(archive.subarray(0, 100), archive.subarray(100)));
    const file = stored.get(saved('bot-1')) as Buffer;
    expect(file.includes(archive.subarray(20, 60))).toBe(false);
    expect(file.length).toBe(archive.length + COPY_OVERHEAD);
    expect(info.bytes).toBe(archive.length);
    expect(openSavedCopy(file).equals(archive)).toBe(true);
  });

  it('bounds the copy into place: it is sent with a signal that gives the request up after a few minutes, so it cannot land long after its row was taken', async () => {
    await storeSavedCopy('bot-1', webStream(archive));
    expect(copySignals).toHaveLength(1);
    expect(copySignals[0]).toBeInstanceOf(AbortSignal);
    expect(copySignals[0]?.aborted).toBe(false);
  });

  it('bounds every delete too, the staging one after a failed copy included, so a bucket that stops answering cannot hold the report of the outcome', async () => {
    failCopy = true;
    await expect(storeSavedCopy('bot-1', webStream(archive))).rejects.toThrow('bucket could not copy');
    expect(deleteSignals.length).toBeGreaterThan(0);
    for (const signal of deleteSignals) expect(signal).toBeInstanceOf(AbortSignal);
    failCopy = false;
    await storeSavedCopy('bot-1', webStream(archive));
    deleteSignals.length = 0;
    await deleteSavedCopy('bot-1');
    expect(deleteSignals.length).toBeGreaterThan(0);
    for (const signal of deleteSignals) expect(signal).toBeInstanceOf(AbortSignal);
  });

  it('says the outcome is not known when the copy into place is given up on by its signal (it may still finish at the bucket), and a plain failure is not that', async () => {
    copyTimesOut = true;
    await expect(storeSavedCopy('bot-1', webStream(archive))).rejects.toBeInstanceOf(CopyOutcomeUnknown);
  });

  it('does not leave a copy behind for a Brick that was purged while its save was running: the purge marker is there by the time the copy lands', async () => {
    // The purge wrote its marker and deleted the bucket's keys for the Brick before this save's copy landed
    purged = true;
    await expect(storeSavedCopy('bot-gone', webStream(archive))).rejects.toThrow('deleted while its files were being saved');
    expect(await savedCopyOf('bot-gone')).toBeNull();
    expect([...stored.keys()]).toEqual([]);
  });

  it('writes the save down before it starts and lets go of it once the copy is checked, so a purge can always tell a save is under way', async () => {
    let seenDuring = 0;
    const slow = Readable.from(
      (async function* () {
        seenDuring = writes.size;
        yield archive;
      })(),
    );
    await storeSavedCopy('bot-1', Readable.toWeb(slow) as unknown as ReadableStream<Uint8Array>);
    expect(seenDuring).toBe(1);
    expect(writes.size).toBe(0);
  });

  it('refuses to start for a Brick already purged, leaving nothing in the bucket and no row behind', async () => {
    purged = true;
    await expect(storeSavedCopy('bot-gone', webStream(archive))).rejects.toThrow('deleted while its files were being saved');
    expect(stored.size).toBe(0);
    expect(writes.size).toBe(0);
  });

  it('takes a copy back that landed after the purge, and lets go of its row only then', async () => {
    const stream = Readable.from(
      (async function* () {
        yield archive;
        purged = true;
      })(),
    );
    await expect(storeSavedCopy('bot-late', Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>)).rejects.toThrow('deleted while its files were being saved');
    expect(published('bot-late')).toEqual([]);
    expect(writes.size).toBe(0);
  });

  it('publishes nothing once its write was settled by the purge (the row is gone) or its window is over: the upload is taken out again and the copy is not saved', async () => {
    // A purge settled this write (deleted its row) while the upload was still running
    const settledStream = Readable.from(
      (async function* () {
        yield archive;
        writes.clear();
      })(),
    );
    await expect(storeSavedCopy('bot-slow', Readable.toWeb(settledStream) as unknown as ReadableStream<Uint8Array>)).rejects.toThrow('no longer allowed');
    expect(published('bot-slow')).toEqual([]);
    expect([...stored.keys()].filter((key) => key.includes('bot-slow'))).toEqual([]);
    // Its window ran out while it was uploading
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    try {
      const slowStream = Readable.from(
        (async function* () {
          yield archive;
          jest.setSystemTime(Date.now() + 3 * 60 * 60_000);
        })(),
      );
      await expect(storeSavedCopy('bot-slow', Readable.toWeb(slowStream) as unknown as ReadableStream<Uint8Array>)).rejects.toThrow('no longer allowed');
      expect(published('bot-slow')).toEqual([]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps its row when a copy that landed after the purge could not be taken away again, so the purge still finds it', async () => {
    // The copy lands, the marker is seen, and the bucket will not delete: the copy may still be there, so the row stays for the purge to settle
    const real = purged;
    expect(real).toBe(false);
    const stream = Readable.from(
      (async function* () {
        yield archive;
        purged = true;
        failDeletes = true;
      })(),
    );
    await expect(storeSavedCopy('bot-late', Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>)).rejects.toThrow();
    expect(writes.size).toBe(1);
    expect(published('bot-late')).toHaveLength(1);
  });

  it('refuses a copy that was changed', async () => {
    await storeSavedCopy('bot-1', webStream(archive));
    const file = Buffer.from(stored.get(saved('bot-1')) as Buffer);
    file[30] ^= 1;
    expect(() => openSavedCopy(file)).toThrow();
  });

  it('a stream that ends before the gzip does is not saved, and the earlier copy stays', async () => {
    await storeSavedCopy('bot-1', webStream(archive));
    const name = saved('bot-1');
    const before = Buffer.from(stored.get(name) as Buffer);
    await expect(storeSavedCopy('bot-1', webStream(archive.subarray(0, archive.length - 40)))).rejects.toThrow();
    expect(abortCalled).toBe(true);
    expect([...stored.keys()]).toEqual([name]);
    expect((stored.get(name) as Buffer).equals(before)).toBe(true);
  });

  it('a copy step that throws leaves no staging object behind, the earlier copy stays, and its row is kept for the purge to settle', async () => {
    await storeSavedCopy('bot-1', webStream(archive));
    const name = saved('bot-1');
    const before = Buffer.from(stored.get(name) as Buffer);
    failCopy = true;
    await expect(storeSavedCopy('bot-1', webStream(archive))).rejects.toThrow('bucket could not copy');
    expect([...stored.keys()]).toEqual([name]);
    expect((stored.get(name) as Buffer).equals(before)).toBe(true);
    // The save's row stays: a reset connection after the request went out may still let the copy land, so only the purge may settle the row once it is stale
    expect(writes.size).toBe(1);
  });

  it('a bucket that fails while a big archive is still coming ends the save with an error instead of hanging', async () => {
    failUpload = true;
    // 40 MB of a valid gzip that nobody reads: without the clean-up the stream stops on backpressure and never settles
    const big = gzipSync(randomBytes(40 * 1024 * 1024));
    const endless = Readable.toWeb(
      Readable.from(
        (function* () {
          for (let at = 0; at < big.length; at += 64 * 1024) yield big.subarray(at, at + 64 * 1024);
        })(),
      ),
    ) as unknown as ReadableStream<Uint8Array>;
    await expect(storeSavedCopy('bot-1', endless)).rejects.toThrow('bucket refused');
  }, 10_000);

  const at = (minute: number) => new Date(Date.UTC(2026, 10, 14, 12, minute));
  const savedText = (botId: string) => gunzipSync(openSavedCopy(stored.get(saved(botId)) as Buffer)).toString();

  it('never lets a save asked for earlier take the place of a newer one, however late it finishes', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const slow = Readable.from(
      (async function* () {
        await gate;
        yield gzipSync(Buffer.from('older'));
      })(),
    );
    const older = storeSavedCopy('bot-1', Readable.toWeb(slow) as unknown as ReadableStream<Uint8Array>, at(1));
    await storeSavedCopy('bot-1', webStream(gzipSync(Buffer.from('newer'))), at(2));
    release();
    await older;
    expect(published('bot-1')).toHaveLength(1);
    expect(savedText('bot-1')).toBe('newer');
  });

  it('does not take a copy that lands late at the bucket, under an older name, for the saved one; the next save takes it away', async () => {
    await storeSavedCopy('bot-1', webStream(gzipSync(Buffer.from('newer'))), at(2));
    const name = saved('bot-1');
    stored.set('computer-saves/bot-1.v000000000000001.late.ubc', Buffer.alloc(COPY_OVERHEAD + 1));
    expect((await savedCopyOf('bot-1'))?.bytes).toBe((stored.get(name) as Buffer).length - COPY_OVERHEAD);
    await storeSavedCopy('bot-1', webStream(gzipSync(Buffer.from('newest'))), at(3));
    expect(published('bot-1')).toHaveLength(1);
    expect(savedText('bot-1')).toBe('newest');
  });

  it('returns the exact object to open and the request time even when the upload finishes late', async () => {
    const key = `computer-saves/bot-1.v${String(at(1).getTime()).padStart(15, '0')}.second.ubc`;
    stored.set(key, Buffer.alloc(COPY_OVERHEAD + 14));
    stored.set('computer-saves/bot-1.vpending.ubc.new', Buffer.alloc(COPY_OVERHEAD + 3));
    writtenAt.set(key, at(9));
    const { signal } = new AbortController();
    const copy = await latestSavedCopy('bot-1', signal);
    expect(copy?.key).toBe(key);
    expect(copy?.info.savedAt).toEqual(at(1));
    expect(copy?.info.uploadedAt).toEqual(at(9));
    expect(listSignals).toEqual([signal]);
    expect(headSignals).toEqual([signal, signal]);
    expect(await savedCopyOf('bot-1')).toEqual(copy?.info);
    stored.set(legacyCopyKey('bot-1'), Buffer.alloc(COPY_OVERHEAD + 7));
    writtenAt.set(legacyCopyKey('bot-1'), at(3));
    expect((await latestSavedCopy('bot-1'))?.key).toBe(legacyCopyKey('bot-1'));
    expect((await savedCopyOf('bot-1'))?.bytes).toBe(7);
  });

  it('still reads a copy kept under the one older name, and reads the newer one once it is published', async () => {
    stored.set(legacyCopyKey('bot-1'), Buffer.alloc(COPY_OVERHEAD + 7));
    stored.set(legacyCopyKey('bot-10'), Buffer.from('another Brick whose id starts the same'));
    expect((await savedCopyOf('bot-1'))?.bytes).toBe(7);
    await storeSavedCopy('bot-1', webStream(archive));
    expect(stored.has(legacyCopyKey('bot-10'))).toBe(true);
    expect((await savedCopyOf('bot-1'))?.bytes).toBe(archive.length);
  });

  /** As a server from before each save had its own name writes its copy. */
  const saveUnderTheOldName = (botId: string, bytes: number, when: Date) => {
    stored.set(legacyCopyKey(botId), Buffer.alloc(COPY_OVERHEAD + bytes));
    writtenAt.set(legacyCopyKey(botId), when);
  };

  it('restores the newest generation for older readers, leaving newer legacy saves, staged files and other objects alone', async () => {
    await storeSavedCopy('bot-1', webStream(archive), at(1));
    await storeSavedCopy('bot-2', webStream(archive), at(1));
    await storeSavedCopy('bot-3', webStream(archive), at(1));
    saveUnderTheOldName('bot-2', 7, at(3));
    stored.set('computer-saves/bot-1.v000000000000001.old.ubc', Buffer.alloc(10));
    stored.set('computer-saves/bot-4.staged.ubc.new', Buffer.alloc(10));
    expect(await restoreLegacySavedCopies()).toBe(2);
    for (const id of ['bot-1', 'bot-3']) {
      expect(openSavedCopy(stored.get(legacyCopyKey(id))!)).toEqual(archive);
      expect(stored.has(saved(id))).toBe(true);
    }
    expect(stored.get(legacyCopyKey('bot-2'))!.length).toBe(COPY_OVERHEAD + 7);
    expect(stored.has(legacyCopyKey('bot-4'))).toBe(false);
    expect(stored.has('computer-saves/bot-4.staged.ubc.new')).toBe(true);
  });

  it('stops rollback if copying failed and never restores a removed Brick', async () => {
    await storeSavedCopy('bot-1', webStream(archive), at(1));
    failCopy = true;
    await expect(restoreLegacySavedCopies()).rejects.toThrow('bucket could not copy');
    expect(stored.has(saved('bot-1'))).toBe(true);
    failCopy = false;
    purged = true;
    expect(await restoreLegacySavedCopies()).toBe(0);
    expect(stored.has(legacyCopyKey('bot-1'))).toBe(false);
  });

  it('keeps a copy an older server saved while this save was running, and reads it as the saved one', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const slow = Readable.from(
      (async function* () {
        await gate;
        yield archive;
      })(),
    );
    const mine = storeSavedCopy('bot-1', Readable.toWeb(slow) as unknown as ReadableStream<Uint8Array>, at(1));
    saveUnderTheOldName('bot-1', 7, at(2));
    release();
    expect((await mine).bytes).toBe(7);
    expect(stored.has(legacyCopyKey('bot-1'))).toBe(true);
    expect((await savedCopyOf('bot-1'))?.bytes).toBe(7);
  });

  it('reads a copy saved under the old name after a roll back, until a newer save outranks it', async () => {
    await storeSavedCopy('bot-1', webStream(archive), at(1));
    saveUnderTheOldName('bot-1', 7, at(3));
    expect((await savedCopyOf('bot-1'))?.bytes).toBe(7);
    await storeSavedCopy('bot-1', webStream(archive), at(4));
    expect((await savedCopyOf('bot-1'))?.bytes).toBe(archive.length);
  });

  it('keeps a copy an older server saves while the earlier ones are being taken away', async () => {
    saveUnderTheOldName('bot-1', 3, at(0));
    await storeSavedCopy('bot-1', webStream(archive), at(1));
    whileDeleting = (key) => {
      if (!key.startsWith('computer-saves/bot-1.v')) return;
      whileDeleting = null;
      saveUnderTheOldName('bot-1', 7, at(3));
    };
    await storeSavedCopy('bot-1', webStream(archive), at(2));
    expect(whileDeleting).toBeNull();
    expect(published('bot-1')).toHaveLength(1);
    expect((await savedCopyOf('bot-1'))?.bytes).toBe(7);
  });

  it('tells the names by the database’s clock, so a server whose own runs ahead does not beat the saves made after it', async () => {
    const real = Date.now();
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    try {
      // This server is ten minutes ahead of the database
      jest.setSystemTime(real + 10 * 60_000);
      databaseNow = real;
      await storeSavedCopy('bot-1', webStream(gzipSync(Buffer.from('older'))));
      // A minute later, from a server whose clock agrees with the database
      jest.setSystemTime(real + 60_000);
      databaseNow = real + 60_000;
      await storeSavedCopy('bot-1', webStream(gzipSync(Buffer.from('newer'))));
      expect(savedText('bot-1')).toBe('newer');
    } finally {
      jest.useRealTimers();
    }
  });

  it('says nothing is saved for a Brick that has no copy', async () => {
    expect(await savedCopyOf('nobody')).toBeNull();
  });

  it('deletes everything kept of a Brick for good: the saved copy and every staged object, across pages, and nobody else\'s', async () => {
    stored.set(legacyCopyKey('bot-1'), Buffer.from('saved'));
    stored.set('computer-saves/bot-1.v000000000000001.old.ubc', Buffer.from('a published copy'));
    stored.set('computer-saves/bot-1.attempt-a.ubc.new', Buffer.from('staged a'));
    stored.set('computer-saves/bot-1.attempt-b.ubc.new', Buffer.from('staged b'));
    stored.set('computer-saves/bot-1.attempt-c.ubc.new', Buffer.from('staged c'));
    stored.set(legacyCopyKey('bot-10'), Buffer.from('another Brick whose id starts the same'));
    stored.set(legacyCopyKey('bot-2'), Buffer.from('another Brick'));
    await deleteSavedCopy('bot-1');
    expect([...stored.keys()].sort()).toEqual([legacyCopyKey('bot-10'), legacyCopyKey('bot-2')].sort());
    expect(await savedCopyOf('bot-1')).toBeNull();
    // Asked for a Brick with nothing kept it is the same answer
    await expect(deleteSavedCopy('bot-1')).resolves.toBeUndefined();
  });

  it('lists the objects under a prefix with the time each was written, across pages, up to the limit asked for', async () => {
    for (const name of ['a', 'b', 'c', 'd', 'e']) stored.set(`computer-cold/bot-1/${name}`, Buffer.from(name));
    stored.set('computer-cold-other/x', Buffer.from('not under the prefix'));
    const all = await listSealed('computer-cold/', 100);
    expect(all.map((object) => object.key)).toEqual(['a', 'b', 'c', 'd', 'e'].map((name) => `computer-cold/bot-1/${name}`));
    expect(all[0].modifiedAt.toISOString()).toBe('2026-11-14T12:00:00.000Z');
    expect(await listSealed('computer-cold/', 3)).toHaveLength(3);
    // Starting after a key: the pass before stopped there
    expect((await listSealed('computer-cold/', 100, 'computer-cold/bot-1/c')).map((object) => object.key)).toEqual(['d', 'e'].map((name) => `computer-cold/bot-1/${name}`));
  });

  it('lets go of the response from the bucket when a download is cancelled half way, so its connection is not left checked out', async () => {
    const body = new Readable({ read() {} });
    body.push(Buffer.alloc(10));
    openBodies.set('computer-cold/bot-1/x', body);
    try {
      const { stream } = await openSealedStream('computer-cold/bot-1/x');
      expect(body.destroyed).toBe(false);
      // The client goes away: the decrypted stream is destroyed
      stream.on('error', () => undefined);
      stream.destroy();
      await new Promise((resolve) => setImmediate(resolve));
      expect(body.destroyed).toBe(true);
    } finally {
      openBodies.delete('computer-cold/bot-1/x');
    }
  });
});
