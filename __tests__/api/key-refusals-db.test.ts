/**
 * What a key remembers of refused replies, against a real database: one count for each of its owner's Bricks with NO limit on how many
 * (CodeRabbit on #1088: the 21st Brick's refusals must count like the first's), another Brick's run untouched by a Brick's success, and
 * a Brick's entry gone when the Brick is purged. Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/key-refusals-db.test.ts
 */
import { randomUUID } from 'node:crypto';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn(), captureMessage: jest.fn() }));
jest.mock('@/lib/tool-signin', () => ({ syncToolSignInNotices: jest.fn(async () => undefined) }));

import { prisma } from '@/lib/db';
import { memoryStore } from '../helpers/archive-store';
import { setArchiveStoreForTests } from '@/lib/computer-archives';
import { FakeComputerProvider, setComputerProviderForTests } from '@/lib/computer-provider';
import { saveMeterSettings } from '@/lib/meter';
import { createBrick } from '@/lib/brick-create';
import { deleteBrick } from '@/lib/brick-delete';
import { purgeBrick } from '@/lib/brick-purge';
import { clearBrickRefusals, clearBricksRefusals, readRefusedBricks, recordReply } from '@/lib/ai-key-health';
import { lockKeysOfRun } from '@/lib/ai-key-refusals';
import { waitUntilBlockedOnLock } from '../helpers/db-blocked';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

const tag = randomUUID().slice(0, 8);
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-08T09:00:00Z');
const people: string[] = [];
const keys: string[] = [];
const env = { provider: process.env.COMPUTER_PROVIDER };

async function person(name: string) {
  const unique = `${name}-${tag}-${people.length}`;
  const user = await prisma.user.create({ data: { uuid: unique, email: `${unique}@example.test`, name } });
  people.push(user.id);
  return user;
}

async function keyOf(ownerId: string) {
  const providerId = `key-${tag}-${keys.length}`;
  keys.push(providerId);
  await prisma.botsAiProvider.create({ data: { providerId, name: 'Own key', type: 'openai', enabled: true, ownerId, model: 'gpt-x' } });
  return providerId;
}

const runOf = async (providerId: string) => readRefusedBricks((await prisma.botsAiProvider.findUniqueOrThrow({ where: { providerId } })).refusedBricks);

run('a key\'s refused replies, in a real database', () => {
  beforeAll(() => {
    process.env.COMPUTER_PROVIDER = 'fake';
  });
  beforeEach(async () => {
    setArchiveStoreForTests(memoryStore().store);
    setComputerProviderForTests(new FakeComputerProvider());
    await prisma.appSetting.deleteMany({ where: { key: { in: ['meter', 'bot-limits'] } } });
    await saveMeterSettings({ memberAllowanceMicros: 1_000_000, poolCeilingMicros: 100_000_000, reserveMicros: 0, storageMicrosPerGbMonth: 0, atOnceMember: 100, atOnceAll: 100, renewMinutes: 10 }, 'admin');
  });
  afterAll(async () => {
    setArchiveStoreForTests(null);
    setComputerProviderForTests(null);
    process.env.COMPUTER_PROVIDER = env.provider;
    await prisma.botsAiProvider.deleteMany({ where: { providerId: { in: keys } } });
    await prisma.brickPurge.deleteMany({ where: { ownerId: { in: people } } });
    await prisma.meterEvent.deleteMany({ where: { personId: { in: people } } });
    await prisma.user.deleteMany({ where: { id: { in: people } } });
    await prisma.$disconnect();
  });

  it('counts every Brick of the owner, past twenty, each on its own', async () => {
    const sara = await person('sara');
    const providerId = await keyOf(sara.id);
    const bricks = [];
    for (let i = 0; i < 25; i++) bricks.push(await createBrick({ ownerId: sara.id, name: `Brick ${i}` }));
    for (let round = 0; round < 3; round++) for (const brick of bricks) await recordReply(providerId, { ok: false, status: 400 }, brick.id);
    const counts = await runOf(providerId);
    expect(Object.keys(counts)).toHaveLength(25);
    for (const brick of bricks) expect(counts[brick.id]).toBe(3);
    // The key itself is not Down for it
    expect(await prisma.botsAiProvider.findUniqueOrThrow({ where: { providerId } })).toMatchObject({ downSince: null, failedReplies: 0 });
  });

  it('a reply that works, or a change of model, takes out that Brick alone; a bot that is not the owner\'s own Brick counts nothing', async () => {
    const sara = await person('sara');
    const omar = await person('omar');
    const providerId = await keyOf(sara.id);
    const mine = await createBrick({ ownerId: sara.id, name: 'Mine' });
    const other = await createBrick({ ownerId: sara.id, name: 'Other' });
    const his = await createBrick({ ownerId: omar.id, name: 'His' });
    for (const id of [mine.id, other.id, his.id, mine.id]) await recordReply(providerId, { ok: false, status: 400 }, id);
    expect(await runOf(providerId)).toEqual({ [mine.id]: 2, [other.id]: 1 });
    await recordReply(providerId, { ok: true }, mine.id);
    expect(await runOf(providerId)).toEqual({ [other.id]: 1 });
    await clearBrickRefusals(other.id);
    expect(await runOf(providerId)).toEqual({});
  });

  it('several Bricks go in one statement (a key\'s model changed and its Bricks moved), from every key, and an empty list does nothing', async () => {
    const sara = await person('sara');
    const one = await keyOf(sara.id);
    const two = await keyOf(sara.id);
    const bricks = [];
    for (let i = 0; i < 4; i++) bricks.push(await createBrick({ ownerId: sara.id, name: `Moved ${i}` }));
    for (const providerId of [one, two]) for (const brick of bricks) await recordReply(providerId, { ok: false, status: 400 }, brick.id);
    await clearBricksRefusals([]);
    expect(Object.keys(await runOf(one))).toHaveLength(4);
    await clearBricksRefusals([bricks[0].id, bricks[1].id, 'not-a-brick']);
    expect(Object.keys(await runOf(one)).sort()).toEqual([bricks[2].id, bricks[3].id].sort());
    expect(Object.keys(await runOf(two)).sort()).toEqual([bricks[2].id, bricks[3].id].sort());
  });

  it('with one key named it touches that key\'s row alone, and a stale run on another key is cleared by the call without one', async () => {
    const sara = await person('sara');
    const one = await keyOf(sara.id);
    const two = await keyOf(sara.id);
    const brick = await createBrick({ ownerId: sara.id, name: 'Switched' });
    for (const providerId of [one, two]) await recordReply(providerId, { ok: false, status: 400 }, brick.id);
    await clearBricksRefusals([brick.id], prisma, { onlyKey: one });
    expect(await runOf(one)).toEqual({});
    expect(await runOf(two)).toEqual({ [brick.id]: 1 });
    await clearBricksRefusals([brick.id]);
    expect(await runOf(two)).toEqual({});
  });

  it('with one key excepted it clears every other key and leaves that key\'s row untouched (the key the move already cleared)', async () => {
    const sara = await person('sara');
    const one = await keyOf(sara.id);
    const two = await keyOf(sara.id);
    const brick = await createBrick({ ownerId: sara.id, name: 'Excepted' });
    for (const providerId of [one, two]) await recordReply(providerId, { ok: false, status: 400 }, brick.id);
    await clearBricksRefusals([brick.id], prisma, { exceptKey: one });
    expect(await runOf(one)).toEqual({ [brick.id]: 1 });
    expect(await runOf(two)).toEqual({});
  });

  it('a save of the Brick and an edit of its key at the same moment never deadlock: the save takes the key rows before the Brick\'s row, as the edit takes its key and then its Bricks', async () => {
    const sara = await person('sara');
    const key = await keyOf(sara.id);
    const brick = await createBrick({ ownerId: sara.id, name: 'Raced' });
    await recordReply(key, { ok: false, status: 400 }, brick.id);
    let keyHeld!: () => void;
    const keyIsHeld = new Promise<void>((resolve) => { keyHeld = resolve; });
    let letEditGo!: () => void;
    const editMayGo = new Promise<void>((resolve) => { letEditGo = resolve; });
    // The key edit: its key's row first, then (once the save is waiting) the Brick's row it moves
    const edit = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "bots_ai_providers" WHERE "provider_id" = ${key} FOR UPDATE`;
      keyHeld();
      await editMayGo;
      await tx.bot.updateMany({ where: { id: brick.id }, data: { aiModel: 'gpt-y' } });
    });
    await keyIsHeld;
    // The save of the Brick: the key rows first, so it waits there, holding nothing the edit needs
    const save = prisma.$transaction(async (tx) => {
      await lockKeysOfRun(brick.id, tx, key);
      await tx.$queryRaw`SELECT 1 FROM "bots" WHERE "id" = ${brick.id} FOR UPDATE`;
      await tx.bot.update({ where: { id: brick.id }, data: { aiModel: 'gpt-z' } });
      await clearBrickRefusals(brick.id, tx);
    });
    await waitUntilBlockedOnLock();
    letEditGo();
    await expect(Promise.all([edit, save])).resolves.toBeDefined();
    expect(await runOf(key)).toEqual({});
  });

  it('takes the key the Brick runs on only when it is the owner\'s own, never a key that is someone else\'s', async () => {
    const sara = await person('sara');
    const other = await person('other');
    const mine = await keyOf(sara.id);
    const theirs = await keyOf(other.id);
    const brick = await createBrick({ ownerId: sara.id, name: 'Locked' });
    // A key that is not Sara's is never held for her save, even when the Brick's row names it
    const held = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "bots_ai_providers" WHERE "provider_id" = ${theirs} FOR UPDATE`;
      await lockKeysOfRun(brick.id, prisma as never, theirs, sara.id);
    });
    await expect(held).resolves.toBeUndefined();
    await lockKeysOfRun(brick.id, prisma, mine, sara.id);
  });

  it('is taken out with the Brick when the Brick is purged', async () => {
    const sara = await person('sara');
    const providerId = await keyOf(sara.id);
    const gone = await createBrick({ ownerId: sara.id, name: 'Gone' });
    const stays = await createBrick({ ownerId: sara.id, name: 'Stays' });
    for (const id of [gone.id, stays.id]) await recordReply(providerId, { ok: false, status: 400 }, id);
    await deleteBrick(gone.id, sara.id, NOW);
    expect(await purgeBrick(gone.id, new Date(NOW.getTime() + 8 * DAY))).toBe('purged');
    expect(await runOf(providerId)).toEqual({ [stays.id]: 1 });
  });
});
