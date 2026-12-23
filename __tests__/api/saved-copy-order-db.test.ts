/**
 * Two saves of one Brick's computer publish to the same object: they take their turn by a lock in the database, and the one asked for earlier never takes the place
 * of one asked for later. Against a real database, with the bucket in memory. Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated THROWAWAY database.
 */
import { randomUUID } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { Readable } from 'node:stream';

const stored = new Map<string, Buffer>();
/** Holds the next copy into place until let go. */
let holdCopy: { begun: () => void; gate: Promise<void> } | null = null;

jest.mock('@/lib/artifact-storage', () => ({
  artifactBucket: () => ({
    bucket: 'b',
    s3: {
      send: async (command: { input: { Key: string; CopySource?: string } }) => {
        const kind = command.constructor.name;
        if (kind === 'CopyObjectCommand') {
          const held = holdCopy;
          holdCopy = null;
          if (held) {
            held.begun();
            await held.gate;
          }
          stored.set(command.input.Key, stored.get((command.input.CopySource as string).replace('b/', '')) as Buffer);
          return {};
        }
        if (kind === 'DeleteObjectCommand') {
          stored.delete(command.input.Key);
          return {};
        }
        const file = stored.get(command.input.Key);
        if (!file) throw Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });
        return { ContentLength: file.length, LastModified: new Date() };
      },
    },
  }),
}));
jest.mock('@aws-sdk/lib-storage', () => ({
  Upload: class {
    constructor(private readonly options: { params: { Key: string; Body: Readable } }) {}
    async done() {
      const chunks: Buffer[] = [];
      for await (const chunk of this.options.params.Body) chunks.push(Buffer.from(chunk));
      stored.set(this.options.params.Key, Buffer.concat(chunks));
    }
    async abort() {}
  },
}));

import { prisma } from '@/lib/db';
import { createBrick } from '@/lib/brick-create';
import { openSavedCopy, savedCopyKey, storeSavedCopy } from '@/lib/agent37/saved-copies';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

const archive = (text: string) => Readable.toWeb(Readable.from([gzipSync(Buffer.from(text))])) as unknown as ReadableStream<Uint8Array>;
const at = (minute: number) => new Date(Date.UTC(2026, 10, 17, 12, minute));

run('two saves of one Brick’s computer', () => {
  let botId: string;
  const saved = () => gunzipSync(openSavedCopy(stored.get(savedCopyKey(botId)) as Buffer)).toString();

  let userId: string;
  beforeAll(async () => {
    process.env.ENCRYPTION_KEY = 'a'.repeat(64);
    const unique = `order-${randomUUID().slice(0, 8)}`;
    userId = (await prisma.user.create({ data: { uuid: unique, email: `${unique}@example.test`, name: 'order' } })).id;
  });
  beforeEach(async () => {
    botId = (await createBrick({ ownerId: userId, name: `Brick ${randomUUID().slice(0, 8)}` })).id;
    stored.clear();
    await prisma.brickComputer.create({ data: { botId } });
  });
  afterEach(async () => {
    await prisma.savedCopyWrite.deleteMany({ where: { botId } });
    await prisma.brickComputer.deleteMany({ where: { botId } });
  });
  afterAll(async () => {
    await prisma.bot.deleteMany({ where: { ownerId: userId } });
    await prisma.user.deleteMany({ where: { id: userId } });
    await prisma.$disconnect();
  });

  it('never publishes the older one after the newer one', async () => {
    let release: () => void = () => undefined;
    let begun: () => void = () => undefined;
    const began = new Promise<void>((resolve) => (begun = resolve));
    holdCopy = { begun: () => begun(), gate: new Promise<void>((resolve) => (release = resolve)) };
    // The older save is in the middle of its copy into place when the newer one comes to publish: the newer waits its turn, so it lands last
    const older = storeSavedCopy(botId, archive('older'), at(1));
    await began;
    let newerDone = false;
    const newer = storeSavedCopy(botId, archive('newer'), at(2)).then(() => (newerDone = true));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(newerDone).toBe(false);
    release();
    await Promise.all([older, newer]);
    expect(saved()).toBe('newer');
  });

  it('refuses an older save that comes to publish when a newer one already has', async () => {
    await storeSavedCopy(botId, archive('newer'), at(2));
    await expect(storeSavedCopy(botId, archive('older'), at(1))).rejects.toThrow('not published');
    expect(saved()).toBe('newer');
    expect((await prisma.brickComputer.findUniqueOrThrow({ where: { botId } })).filesSaveBeganAt).toEqual(at(2));
    // Nothing of the refused one is left in the bucket, and its row is let go
    expect([...stored.keys()]).toEqual([savedCopyKey(botId)]);
    expect(await prisma.savedCopyWrite.count({ where: { botId } })).toBe(0);
  });
});
