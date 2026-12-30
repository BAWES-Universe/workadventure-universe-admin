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
jest.mock('@/lib/ai-key-models', () => ({ ...jest.requireActual('@/lib/ai-key-models'), probeModels: jest.fn(), probeChat: jest.fn() }));

import { prisma } from '@/lib/db';
import { memoryStore } from '../helpers/archive-store';
import { setArchiveStoreForTests } from '@/lib/computer-archives';
import { FakeComputerProvider, setComputerProviderForTests } from '@/lib/computer-provider';
import { saveMeterSettings } from '@/lib/meter';
import { createBrick } from '@/lib/brick-create';
import { deleteBrick, undoBrickDelete } from '@/lib/brick-delete';
import { purgeBrick } from '@/lib/brick-purge';
import { checkAndRecord, checkKey, clearBrickRefusals, clearBricksRefusals, readRefusedBricks, recordReply } from '@/lib/ai-key-health';
import { probeChat, probeModels } from '@/lib/ai-key-models';
import { keyVersionOf, lockKeysOfRun } from '@/lib/ai-key-refusals';
import { credentialsForBot } from '@/lib/bot-ai-credentials';
import { askSentModelIfDue, askModelNow, askRefusedModelsIfDue, markModels, modelNoticePrefix, refreshStoppedNotices } from '@/lib/ai-key-model-marks';
import { editSavedKey } from '@/lib/ai-key-edit';
import { lastAnswered, noteAnswered } from '@/lib/ai-key-answered';
import { modelHealthOfKey } from '@/lib/ai-key-model-health';
import { listAiKeys } from '@/lib/ai-keys';
import { resolveUniverseAiProvider } from '@/lib/universe-ai';
import { reportVoiceKeyCall } from '@/lib/voice-key-health';
import { waitUntilBlockedOnLock } from '../helpers/db-blocked';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
import { replaceCheckModelFollowing } from '@/lib/ai-key-refusals';
import { usableVisionKey } from '@/lib/bot-vision';
import { botModels } from '@/lib/ai-key-bot-models';

const tag = randomUUID().slice(0, 8);
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-08T09:00:00Z');
const people: string[] = [];
const universes: string[] = [];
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

/** The Brick runs on this key (a refusal counts only for the key the Brick is on). */
const putOn = async (providerId: string, ...ids: string[]) => {
  await prisma.bot.updateMany({ where: { id: { in: ids } }, data: { aiProviderRef: providerId } });
};
/** A run of refused replies a key kept for a Brick before the Brick left it (set straight, as the old report left it). */
const stale = async (providerId: string, botId: string, count = 1) => {
  await prisma.$executeRaw`UPDATE "bots_ai_providers" SET "refused_bricks" = "refused_bricks" || jsonb_build_object(${botId}::text, ${count}::int) WHERE "provider_id" = ${providerId}`;
};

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
  await prisma.universe.deleteMany({ where: { id: { in: universes } } });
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
    await putOn(providerId, ...bricks.map((brick) => brick.id));
    for (let round = 0; round < 3; round++) for (const brick of bricks) await recordReply(providerId, { ok: false, status: 400 }, brick.id, 'gpt-x');
    const counts = await runOf(providerId);
    expect(Object.keys(counts)).toHaveLength(25);
    for (const brick of bricks) expect(counts[brick.id]).toBe(3);
    // The key itself is not Down for it
    expect(await prisma.botsAiProvider.findUniqueOrThrow({ where: { providerId } })).toMatchObject({ downSince: null, failedReplies: 0 });
  });

  // The other copy of Orbit is stood in for by what it writes: it clears the run and counts two new refusals while this one's check is out
  it('counts a 403 only into the run it was opened for, never into one started again while the key was checked', async () => {
    const sara = await person('sara');
    const providerId = await keyOf(sara.id);
    const brick = await createBrick({ ownerId: sara.id, name: 'Refused' });
    await putOn(providerId, brick.id);
    await prisma.botsAiProvider.update({ where: { providerId }, data: { settings: { kind: 'lmstudio' }, endpoint: 'https://lm.example.test' } });
    const rejected = { ok: false as const, reason: 'rejected' as const, message: 'no' };
    (probeModels as jest.Mock).mockResolvedValue({ ok: true, models: ['gpt-x'], facts: {} });

    // The check finds the key dead, so the refusal is never counted
    (probeChat as jest.Mock).mockResolvedValueOnce(rejected);
    await recordReply(providerId, { ok: false, status: 403 }, brick.id, 'gpt-x');
    expect(await runOf(providerId)).toEqual({});

    await prisma.botsAiProvider.update({ where: { providerId }, data: { downSince: null, downReason: null, healthCheckedAt: null } });
    (probeChat as jest.Mock).mockImplementationOnce(async () => {
      // Written straight to the database, as another copy's clean-up reaches this one
      await prisma.$executeRaw`UPDATE "bots_ai_providers" SET "refused_bricks" = "refused_bricks" - ARRAY[${brick.id}, ${`run:${brick.id}`}]::text[] WHERE "provider_id" = ${providerId}`;
      await recordReply(providerId, { ok: false, status: 400 }, brick.id, 'gpt-x');
      await recordReply(providerId, { ok: false, status: 400 }, brick.id, 'gpt-x');
      return rejected;
    });
    await recordReply(providerId, { ok: false, status: 403 }, brick.id, 'gpt-x');
    expect((await prisma.botsAiProvider.findUniqueOrThrow({ where: { providerId } })).downSince).not.toBeNull();
    expect(await runOf(providerId)).toEqual({ [brick.id]: 2 });
  });

  // Counted on the key's row, so reports served by different copies of Orbit add to one run and a working reply on any of them ends it
  it('takes a key Down on the fifth 402 in a row the check passed, and a reply that works starts the run again', async () => {
    const sara = await person('sara');
    const providerId = await keyOf(sara.id);
    await prisma.botsAiProvider.update({ where: { providerId }, data: { settings: { kind: 'lmstudio' }, endpoint: 'https://lm.example.test' } });
    (probeModels as jest.Mock).mockResolvedValue({ ok: true, models: ['gpt-x'], facts: {} });
    (probeChat as jest.Mock).mockResolvedValue({ ok: true });
    const read = () => prisma.botsAiProvider.findUniqueOrThrow({ where: { providerId } });
    for (let n = 0; n < 4; n++) await recordReply(providerId, { ok: false, status: 402 });
    expect(await read()).toMatchObject({ refusedInARow: 4, downSince: null });
    await recordReply(providerId, { ok: true });
    expect(await read()).toMatchObject({ refusedInARow: 0, downSince: null });
    // Reports landing together are each counted
    await Promise.all(Array.from({ length: 5 }, () => recordReply(providerId, { ok: false, status: 402 })));
    expect(await read()).toMatchObject({ downReason: 'credit', refusedInARow: 0 });
    expect((await read()).downSince).not.toBeNull();
  });

  it('a reply that works while a refusal’s check is out leaves that check nothing to write', async () => {
    const sara = await person('sara');
    const providerId = await keyOf(sara.id);
    await prisma.botsAiProvider.update({ where: { providerId }, data: { settings: { kind: 'lmstudio' }, endpoint: 'https://lm.example.test' } });
    (probeModels as jest.Mock).mockResolvedValue({ ok: true, models: ['gpt-x'], facts: {} });
    const read = () => prisma.botsAiProvider.findUniqueOrThrow({ where: { providerId } });
    (probeChat as jest.Mock).mockImplementationOnce(async () => {
      await recordReply(providerId, { ok: true });
      return { ok: false, reason: 'rejected', message: 'no' };
    });
    await recordReply(providerId, { ok: false, status: 403 });
    expect(await read()).toMatchObject({ downSince: null, checkClaim: null });
    // The next refusal, past the wait, is checked afresh and its answer counts
    await prisma.botsAiProvider.update({ where: { providerId }, data: { healthCheckedAt: null } });
    (probeChat as jest.Mock).mockResolvedValueOnce({ ok: false, reason: 'rejected', message: 'no' });
    await recordReply(providerId, { ok: false, status: 403 });
    expect((await read()).downSince).not.toBeNull();
  });

  it('a check overtaken by a reply that works asks a refused check model again: it stays if it answers, else the tested one takes over', async () => {
    const sara = await person('sara');
    const providerId = await keyOf(sara.id);
    await prisma.botsAiProvider.update({ where: { providerId }, data: { settings: { kind: 'lmstudio' }, endpoint: 'https://lm.example.test', model: 'gpt-x' } });
    (probeModels as jest.Mock).mockResolvedValue({ ok: true, models: ['gpt-y'], facts: {} });
    (probeChat as jest.Mock).mockResolvedValueOnce({ ok: false, reason: 'gone', message: 'gone' }).mockImplementationOnce(async () => {
      await recordReply(providerId, { ok: true });
      return { ok: true };
    }).mockResolvedValueOnce({ ok: true });
    await recordReply(providerId, { ok: false, status: 403 });
    const kept = await prisma.botsAiProvider.findUniqueOrThrow({ where: { providerId } });
    expect(kept).toMatchObject({ model: 'gpt-x', downSince: null, checkClaim: null });
    expect((kept.settings as { refusedModels?: unknown }).refusedModels).toBeUndefined();
    // Still gone when asked again: the model the check tested takes over, so nothing untested is served meanwhile
    await prisma.botsAiProvider.update({ where: { providerId }, data: { healthCheckedAt: null } });
    (probeChat as jest.Mock).mockResolvedValueOnce({ ok: false, reason: 'gone', message: 'gone' }).mockImplementationOnce(async () => {
      await recordReply(providerId, { ok: true });
      return { ok: true };
    }).mockResolvedValueOnce({ ok: false, reason: 'gone', message: 'gone' });
    await recordReply(providerId, { ok: false, status: 403 });
    expect(await prisma.botsAiProvider.findUniqueOrThrow({ where: { providerId } })).toMatchObject({ model: 'gpt-y', downSince: null });
    await prisma.botsAiProvider.update({ where: { providerId }, data: { model: 'gpt-x', settings: { kind: 'lmstudio' } } });
    // A check whose claim stands does replace a model that went
    await prisma.botsAiProvider.update({ where: { providerId }, data: { healthCheckedAt: null } });
    (probeChat as jest.Mock).mockResolvedValueOnce({ ok: false, reason: 'gone', message: 'gone' }).mockResolvedValueOnce({ ok: true });
    await recordReply(providerId, { ok: false, status: 403 });
    expect(await prisma.botsAiProvider.findUniqueOrThrow({ where: { providerId } })).toMatchObject({ model: 'gpt-y', downSince: null });
  });

  it('a reply that works, or a change of model, takes out that Brick alone; a bot that is not the owner\'s own Brick counts nothing', async () => {
    const sara = await person('sara');
    const omar = await person('omar');
    const providerId = await keyOf(sara.id);
    const mine = await createBrick({ ownerId: sara.id, name: 'Mine' });
    const other = await createBrick({ ownerId: sara.id, name: 'Other' });
    const his = await createBrick({ ownerId: omar.id, name: 'His' });
    await putOn(providerId, mine.id, other.id, his.id);
    for (const id of [mine.id, other.id, his.id, mine.id]) await recordReply(providerId, { ok: false, status: 400 }, id, 'gpt-x');
    expect(await runOf(providerId)).toEqual({ [mine.id]: 2, [other.id]: 1 });
    await recordReply(providerId, { ok: true }, mine.id, 'gpt-x');
    expect(await runOf(providerId)).toEqual({ [other.id]: 1 });
    await clearBrickRefusals(other.id);
    expect(await runOf(providerId)).toEqual({});
  });

  it('a check that replaces the key\'s model takes out the runs of the Bricks that follow it, and keeps those on a model of their own and those of a check that changes nothing', async () => {
    const sara = await person('sara');
    const providerId = await keyOf(sara.id);
    const follower = await createBrick({ ownerId: sara.id, name: 'Follows' });
    const explicit = await createBrick({ ownerId: sara.id, name: 'Own model' });
    await putOn(providerId, follower.id, explicit.id);
    await prisma.bot.update({ where: { id: explicit.id }, data: { aiModel: 'gpt-y' } });
    await prisma.botsAiProvider.update({ where: { providerId }, data: { settings: { kind: 'lmstudio' }, endpoint: 'https://lm.example.test' } });
    await stale(providerId, follower.id, 2);
    await stale(providerId, explicit.id, 2);
    const keyRow = async () => prisma.botsAiProvider.findUniqueOrThrow({ where: { providerId } });
    const asRow = async () => ({ ...(await keyRow()), apiKeyEncrypted: null });
    // The model stays (the check passes): nothing is cleared
    (probeModels as jest.Mock).mockResolvedValue({ ok: true, models: ['gpt-x'], facts: {} });
    await checkAndRecord(await asRow());
    expect(await runOf(providerId)).toEqual({ [follower.id]: 2, [explicit.id]: 2 });
    // The check model is gone and another one answers: the follower's run goes, the other Brick's stays
    (probeModels as jest.Mock).mockResolvedValue({ ok: true, models: ['gpt-z'], facts: {} });
    (probeChat as jest.Mock).mockResolvedValueOnce({ ok: false, reason: 'gone', message: 'gone' }).mockResolvedValueOnce({ ok: true });
    await checkAndRecord(await asRow());
    // The model the owner chose for another Brick is asked ahead of the ones merely listed
    expect((await keyRow()).model).toBe('gpt-y');
    expect(await runOf(providerId)).toEqual({ [explicit.id]: 2 });
  });

  it('several Bricks go in one statement (a key\'s model changed and its Bricks moved), from every key, and an empty list does nothing', async () => {
    const sara = await person('sara');
    const one = await keyOf(sara.id);
    const two = await keyOf(sara.id);
    const bricks = [];
    for (let i = 0; i < 4; i++) bricks.push(await createBrick({ ownerId: sara.id, name: `Moved ${i}` }));
    for (const providerId of [one, two]) for (const brick of bricks) await stale(providerId, brick.id);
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
    for (const providerId of [one, two]) await stale(providerId, brick.id);
    await clearBricksRefusals([brick.id], prisma, { onlyKey: one });
    expect(await runOf(one)).toEqual({});
    expect(await runOf(two)).toEqual({ [brick.id]: 1 });
    await clearBricksRefusals([brick.id]);
    expect(await runOf(two)).toEqual({});
  });

  it('a check that replaces the key\'s model moves the followers\' assignment number in the same step, so a late report of the old model is dropped, and the explicit Brick\'s number stays', async () => {
    const sara = await person('sara');
    const providerId = await keyOf(sara.id);
    const follower = await createBrick({ ownerId: sara.id, name: 'Follows too' });
    const explicit = await createBrick({ ownerId: sara.id, name: 'Explicit' });
    await putOn(providerId, follower.id, explicit.id);
    await prisma.bot.update({ where: { id: explicit.id }, data: { aiModel: 'gpt-y' } });
    await prisma.botsAiProvider.update({ where: { providerId }, data: { settings: { kind: 'lmstudio' }, endpoint: 'https://lm.example.test' } });
    const revOf = async (id: string) => (await prisma.bot.findUniqueOrThrow({ where: { id } })).aiAssignmentRev;
    const before = { follower: await revOf(follower.id), explicit: await revOf(explicit.id) };
    (probeModels as jest.Mock).mockResolvedValue({ ok: true, models: ['gpt-z'], facts: {} });
    (probeChat as jest.Mock).mockResolvedValueOnce({ ok: false, reason: 'gone', message: 'gone' }).mockResolvedValueOnce({ ok: true });
    await checkAndRecord({ ...(await prisma.botsAiProvider.findUniqueOrThrow({ where: { providerId } })), apiKeyEncrypted: null });
    expect(await revOf(follower.id)).toBe(before.follower + 1);
    expect(await revOf(explicit.id)).toBe(before.explicit);
    // The follower was refused on the old model before the check; the report reaches Orbit after it, naming the number it went out on
    await recordReply(providerId, { ok: false, status: 400 }, follower.id, 'gpt-z', before.follower);
    expect(await runOf(providerId)).toEqual({});
    await recordReply(providerId, { ok: false, status: 400 }, follower.id, 'gpt-y', before.follower + 1);
    expect(await runOf(providerId)).toEqual({ [follower.id]: 1 });
  });

  it('a refusal while the key is Down is not counted (the key is already the problem), and a report naming an older assignment number is dropped, a matching one counted', async () => {
    const sara = await person('sara');
    const key = await keyOf(sara.id);
    const brick = await createBrick({ ownerId: sara.id, name: 'Numbered' });
    await putOn(key, brick.id);
    const rev = (await prisma.bot.findUniqueOrThrow({ where: { id: brick.id } })).aiAssignmentRev;
    await prisma.botsAiProvider.update({ where: { providerId: key }, data: { downSince: NOW, downReason: 'stopped' } });
    await recordReply(key, { ok: false, status: 400 }, brick.id, 'gpt-x', rev);
    expect(await runOf(key)).toEqual({});
    await prisma.botsAiProvider.update({ where: { providerId: key }, data: { downSince: null, downReason: null } });
    await recordReply(key, { ok: false, status: 400 }, brick.id, 'gpt-x', rev + 7);
    expect(await runOf(key)).toEqual({});
    await recordReply(key, { ok: false, status: 400 }, brick.id, 'gpt-x', rev);
    expect(await runOf(key)).toEqual({ [brick.id]: 1 });
    // A working reply for an older number clears nothing of the run the Brick has now; the right number does
    await recordReply(key, { ok: true }, brick.id, 'gpt-x', rev + 7);
    expect(await runOf(key)).toEqual({ [brick.id]: 1 });
    await recordReply(key, { ok: true }, brick.id, 'gpt-x', rev);
    expect(await runOf(key)).toEqual({});
  });

  it('a refusal that was read while the key was Working but lands after it was marked Down changes nothing (decided in the statement, under the key\'s row)', async () => {
    const sara = await person('sara');
    const key = await keyOf(sara.id);
    const brick = await createBrick({ ownerId: sara.id, name: 'Late' });
    await putOn(key, brick.id);
    let keyHeld!: () => void;
    const held = new Promise<void>((resolve) => { keyHeld = resolve; });
    let finish!: () => void;
    const mayFinish = new Promise<void>((resolve) => { finish = resolve; });
    const marking = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "bots_ai_providers" WHERE "provider_id" = ${key} FOR UPDATE`;
      keyHeld();
      await mayFinish;
      await tx.botsAiProvider.update({ where: { providerId: key }, data: { downSince: NOW, downReason: 'stopped' } });
    });
    await held;
    // The report reads the key (still Working) and then waits for the key's row
    const late = recordReply(key, { ok: false, status: 400 }, brick.id, 'gpt-x');
    await waitUntilBlockedOnLock();
    finish();
    await Promise.all([marking, late]);
    expect(await runOf(key)).toEqual({});
  });

  it('a working reply takes the key\'s row first, so one that arrives while the key\'s model is being saved waits for the save and sees the new model', async () => {
    const sara = await person('sara');
    const key = await keyOf(sara.id);
    const brick = await createBrick({ ownerId: sara.id, name: 'Succeeds' });
    await putOn(key, brick.id);
    await stale(key, brick.id, 2);
    let keyHeld!: () => void;
    const held = new Promise<void>((resolve) => { keyHeld = resolve; });
    let finishSave!: () => void;
    const mayFinish = new Promise<void>((resolve) => { finishSave = resolve; });
    // The save of a new model: the key's row held, the Brick moved to the model, committed last
    const save = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "bots_ai_providers" WHERE "provider_id" = ${key} FOR UPDATE`;
      await tx.bot.update({ where: { id: brick.id }, data: { aiModel: 'gpt-new' } });
      keyHeld();
      await mayFinish;
    });
    await held;
    // The old model answered fine just now: its report must wait, and then find it is not the Brick's model any more
    const late = recordReply(key, { ok: true }, brick.id, 'gpt-x');
    await waitUntilBlockedOnLock();
    finishSave();
    await Promise.all([save, late]);
    expect(await runOf(key)).toEqual({ [brick.id]: 2 });
  });

  it('deleting a Brick that has no run still takes its key\'s row, so a refusal in flight cannot slip in after the delete', async () => {
    const sara = await person('sara');
    const key = await keyOf(sara.id);
    const brick = await createBrick({ ownerId: sara.id, name: 'Quiet' });
    await putOn(key, brick.id);
    let keyHeld!: () => void;
    const held = new Promise<void>((resolve) => { keyHeld = resolve; });
    let release!: () => void;
    const mayRelease = new Promise<void>((resolve) => { release = resolve; });
    const refusing = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "bots_ai_providers" WHERE "provider_id" = ${key} FOR UPDATE`;
      keyHeld();
      await mayRelease;
    });
    await held;
    // The delete finds no run anywhere, yet it must wait for whoever holds the key it runs on
    const deleting = deleteBrick(brick.id, sara.id, NOW);
    await waitUntilBlockedOnLock();
    release();
    await Promise.all([refusing, deleting]);
    expect(await prisma.bot.findUniqueOrThrow({ where: { id: brick.id } })).toMatchObject({ deletedAt: expect.any(Date) });
  });

  it('a save of the Brick and an edit of its key at the same moment never deadlock: the save takes the key rows before the Brick\'s row, as the edit takes its key and then its Bricks', async () => {
    const sara = await person('sara');
    const key = await keyOf(sara.id);
    const brick = await createBrick({ ownerId: sara.id, name: 'Raced' });
    await putOn(key, brick.id);
    await recordReply(key, { ok: false, status: 400 }, brick.id, 'gpt-x');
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

  it('takes the key a model was checked on too, so an edit of it that is already running makes the save wait', async () => {
    const sara = await person('sara');
    const current = await keyOf(sara.id);
    const checked = await keyOf(sara.id);
    const brick = await createBrick({ ownerId: sara.id, name: 'Moving' });
    let release!: () => void;
    const mayRelease = new Promise<void>((resolve) => { release = resolve; });
    let held!: () => void;
    const isHeld = new Promise<void>((resolve) => { held = resolve; });
    const edit = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "bots_ai_providers" WHERE "provider_id" = ${checked} FOR UPDATE`;
      held();
      await mayRelease;
    });
    await isHeld;
    const save = prisma.$transaction(async (tx) => { await lockKeysOfRun(brick.id, tx, current, sara.id, checked); });
    await waitUntilBlockedOnLock();
    release();
    await expect(Promise.all([edit, save])).resolves.toBeDefined();
  });

  it('is taken out with the Brick when it is deleted, so Undo gives it back to a key that has not refused it since', async () => {
    const sara = await person('sara');
    const key = await keyOf(sara.id);
    const brick = await createBrick({ ownerId: sara.id, name: 'Undone' });
    const other = await createBrick({ ownerId: sara.id, name: 'Stays' });
    await putOn(key, brick.id, other.id);
    for (const id of [brick.id, other.id]) for (let i = 0; i < 3; i++) await recordReply(key, { ok: false, status: 400 }, id, 'gpt-x');
    expect(await runOf(key)).toEqual({ [brick.id]: 3, [other.id]: 3 });
    await deleteBrick(brick.id, sara.id, NOW);
    expect(await runOf(key)).toEqual({ [other.id]: 3 });
    await undoBrickDelete(brick.id, sara.id, NOW);
    expect(await runOf(key)).toEqual({ [other.id]: 3 });
  });

  it('counts a refusal only for the key and model the Brick is on: a late report for what it left is dropped', async () => {
    const sara = await person('sara');
    const one = await keyOf(sara.id);
    const two = await keyOf(sara.id);
    const brick = await createBrick({ ownerId: sara.id, name: 'Moves' });
    await prisma.bot.update({ where: { id: brick.id }, data: { aiProviderRef: one, aiModel: 'gpt-own' } });
    // Sent on the model it is on: counted. Sent on another model (it changed since): dropped
    await recordReply(one, { ok: false, status: 400 }, brick.id, 'gpt-own');
    await recordReply(one, { ok: false, status: 400 }, brick.id, 'gpt-old');
    expect(await runOf(one)).toEqual({ [brick.id]: 1 });
    // With no model of its own it follows the key's model
    await prisma.bot.update({ where: { id: brick.id }, data: { aiModel: null } });
    await recordReply(one, { ok: false, status: 400 }, brick.id, 'gpt-x');
    expect(await runOf(one)).toEqual({ [brick.id]: 2 });
    // Moved to the other key: a late report for the first is dropped, for either key
    await prisma.bot.update({ where: { id: brick.id }, data: { aiProviderRef: two } });
    await recordReply(one, { ok: false, status: 400 }, brick.id, 'gpt-x');
    expect(await runOf(one)).toEqual({ [brick.id]: 2 });
    expect(await runOf(two)).toEqual({});
  });

  it('a refusal that arrives while its Brick is being moved waits for the move and is then dropped, never added to the new choice', async () => {
    const sara = await person('sara');
    const key = await keyOf(sara.id);
    const brick = await createBrick({ ownerId: sara.id, name: 'Racing' });
    await prisma.bot.update({ where: { id: brick.id }, data: { aiProviderRef: key, aiModel: 'gpt-old' } });
    let keyHeld!: () => void;
    const held = new Promise<void>((resolve) => { keyHeld = resolve; });
    let finishMove!: () => void;
    const mayFinish = new Promise<void>((resolve) => { finishMove = resolve; });
    // The move, as a model change saves it: the key's row held, the model changed, the run cleared, committed last
    const move = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "bots_ai_providers" WHERE "provider_id" = ${key} FOR UPDATE`;
      await tx.bot.update({ where: { id: brick.id }, data: { aiModel: 'gpt-new' } });
      await clearBrickRefusals(brick.id, tx);
      keyHeld();
      await mayFinish;
    });
    await held;
    // The old model's refusal reaches Orbit now: it must wait for the key's row, then see the new model
    const late = recordReply(key, { ok: false, status: 400 }, brick.id, 'gpt-old');
    await waitUntilBlockedOnLock();
    finishMove();
    await Promise.all([move, late]);
    expect(await runOf(key)).toEqual({});
  });

  it('a refusal that arrives while the Brick is being deleted waits for the delete and is dropped, so Undo never brings back a count for it', async () => {
    const sara = await person('sara');
    const key = await keyOf(sara.id);
    const brick = await createBrick({ ownerId: sara.id, name: 'Deleting' });
    await putOn(key, brick.id);
    let marked!: () => void;
    const isMarked = new Promise<void>((resolve) => { marked = resolve; });
    let finish!: () => void;
    const mayFinish = new Promise<void>((resolve) => { finish = resolve; });
    // The delete, as deleteBrick runs it: no run on any key yet, so it holds the Brick's row and no key's
    const deleting = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`UPDATE "bots" SET "deleted_at" = ${NOW}, "gone_at" = ${new Date(NOW.getTime() + DAY)}, "enabled_before_delete" = "enabled", "enabled" = false WHERE "id" = ${brick.id}`;
      marked();
      await mayFinish;
      await clearBrickRefusals(brick.id, tx);
    });
    await isMarked;
    const late = recordReply(key, { ok: false, status: 400 }, brick.id, 'gpt-x');
    await waitUntilBlockedOnLock();
    finish();
    await Promise.all([deleting, late]);
    expect(await runOf(key)).toEqual({});
    await prisma.bot.update({ where: { id: brick.id }, data: { deletedAt: null, goneAt: null, enabled: true, enabledBeforeDelete: null } });
    expect(await runOf(key)).toEqual({});
  });

  it('a report with no model changes no run, either way: it is for the key\'s health only', async () => {
    const sara = await person('sara');
    const key = await keyOf(sara.id);
    const brick = await createBrick({ ownerId: sara.id, name: 'Modelless' });
    await putOn(key, brick.id);
    await recordReply(key, { ok: false, status: 400 }, brick.id);
    expect(await runOf(key)).toEqual({});
    await stale(key, brick.id, 2);
    await recordReply(key, { ok: true }, brick.id);
    expect(await runOf(key)).toEqual({ [brick.id]: 2 });
  });

  it('a late working reply from a model the Brick has left clears nothing of the run it has now', async () => {
    const sara = await person('sara');
    const key = await keyOf(sara.id);
    const brick = await createBrick({ ownerId: sara.id, name: 'Model' });
    await putOn(key, brick.id);
    await prisma.bot.update({ where: { id: brick.id }, data: { aiModel: 'gpt-new' } });
    await stale(key, brick.id, 2);
    await recordReply(key, { ok: true }, brick.id, 'gpt-old');
    expect(await runOf(key)).toEqual({ [brick.id]: 2 });
    await recordReply(key, { ok: true }, brick.id, 'gpt-new');
    expect(await runOf(key)).toEqual({});
  });

  it('is taken out with the Brick when the Brick is purged', async () => {
    const sara = await person('sara');
    const providerId = await keyOf(sara.id);
    const gone = await createBrick({ ownerId: sara.id, name: 'Gone' });
    const stays = await createBrick({ ownerId: sara.id, name: 'Stays' });
    await putOn(providerId, gone.id, stays.id);
    for (const id of [gone.id, stays.id]) await recordReply(providerId, { ok: false, status: 400 }, id, 'gpt-x');
    await deleteBrick(gone.id, sara.id, NOW);
    expect(await purgeBrick(gone.id, new Date(NOW.getTime() + 8 * DAY))).toBe('purged');
    expect(await runOf(providerId)).toEqual({ [stays.id]: 1 });
  });

  it('marks a key tested only by a reply sent on the key as it is now', async () => {
    const maker = await person('tested');
    const providerId = await keyOf(maker.id);
    await prisma.botsAiProvider.update({ where: { providerId }, data: { tested: false } });
    const brick = await createBrick({ ownerId: maker.id, name: 'Tester' });
    await putOn(providerId, brick.id);
    const { aiAssignmentRev: rev } = await prisma.bot.findUniqueOrThrow({ where: { id: brick.id } });
    const tested = async () => (await prisma.botsAiProvider.findUniqueOrThrow({ where: { providerId } })).tested;
    // Sent before the key's address changed (an older choice number), on another model, or naming neither: no proof
    await recordReply(providerId, { ok: true }, brick.id, 'gpt-x', rev - 1);
    await recordReply(providerId, { ok: true }, brick.id, 'gpt-old', rev);
    await recordReply(providerId, { ok: true }, brick.id);
    expect(await tested()).toBe(false);
    await recordReply(providerId, { ok: true }, brick.id, 'gpt-x', rev);
    expect(await tested()).toBe(true);
  });

  it('keeps health for each model: a refused one is marked beside the other settings, however many checks land at once, and clears when it answers', async () => {
    const sara = await person('sara');
    const providerId = await keyOf(sara.id);
    await prisma.botsAiProvider.update({ where: { providerId }, data: { settings: { kind: 'lmstudio', label: 'mine' }, endpoint: 'https://lm.example.test' } });
    const key = await prisma.botsAiProvider.findUniqueOrThrow({ where: { providerId } });
    await Promise.all(['a', 'b', 'c', 'd'].map((model) => markModels(key, { refused: [model] })));
    const settings = async () => (await prisma.botsAiProvider.findUniqueOrThrow({ where: { providerId } })).settings as { label: string; refusedModels?: Record<string, string> };
    expect(Object.keys((await settings()).refusedModels ?? {}).sort()).toEqual(['a', 'b', 'c', 'd']);
    expect((await settings()).label).toBe('mine');
    expect(await prisma.userNotice.count({ where: { userId: sara.id, dedupeKey: { startsWith: `model:${providerId}:` }, dismissedAt: null } })).toBe(4);
    await markModels(key, { answered: ['a', 'b', 'c', 'd'] });
    expect(await settings()).toEqual({ kind: 'lmstudio', label: 'mine' });
    expect(await prisma.userNotice.count({ where: { userId: sara.id, dedupeKey: { startsWith: `model:${providerId}:` }, dismissedAt: null } })).toBe(0);
  });

  it('a refusal on a model the provider refuses is taken back from the Brick’s run, though the key stays Working', async () => {
    const sara = await person('sara');
    const providerId = await keyOf(sara.id);
    await prisma.botsAiProvider.update({ where: { providerId }, data: { settings: { kind: 'lmstudio' }, endpoint: 'https://lm.example.test' } });
    const brick = await createBrick({ ownerId: sara.id, name: 'Mine' });
    await prisma.bot.update({ where: { id: brick.id }, data: { aiProviderRef: providerId, aiModel: 'gpt-y' } });
    (probeModels as jest.Mock).mockResolvedValue({ ok: true, models: ['gpt-x', 'gpt-y'], facts: {} });
    (probeChat as jest.Mock).mockImplementation(async ({ model }: { model: string }) => (model === 'gpt-y' ? { ok: false, reason: 'rejected', status: 403, message: 'no' } : { ok: true }));
    await recordReply(providerId, { ok: false, status: 403 }, brick.id, 'gpt-y');
    expect(await runOf(providerId)).toEqual({});
    expect(await prisma.botsAiProvider.findUniqueOrThrow({ where: { providerId } })).toMatchObject({ downSince: null, settings: { refusedModels: { 'gpt-y': expect.any(String) } } });
  });

  /** A key on a typed address with these listed models; `answer` says what each tiny request gets now. */
  async function listedKey(name: string, models: string[], answer: (model: string) => unknown) {
    const owner = await person(name);
    const providerId = await keyOf(owner.id);
    await prisma.botsAiProvider.update({ where: { providerId }, data: { settings: { kind: 'lmstudio' }, endpoint: 'https://lm.example.test' } });
    (probeModels as jest.Mock).mockResolvedValue({ ok: true, models, facts: {} });
    (probeChat as jest.Mock).mockImplementation(async ({ model }: { model: string }) => answer(model));
    const read = () => prisma.botsAiProvider.findUniqueOrThrow({ where: { providerId } });
    const marks = async () => Object.keys(((await read()).settings as { refusedModels?: Record<string, string> }).refusedModels ?? {}).sort();
    return { providerId, read, marks };
  }
  const ok = { ok: true };
  const busy = { ok: false, reason: 'busy', message: 'busy' };
  const broke = { ok: false, reason: 'credit', status: 402, message: 'no credit' };

  it('a change of model keeps a mark set while the new model was being asked', async () => {
    const key = await listedKey('sara', ['gpt-x', 'c'], () => ok);
    await markModels(await key.read(), { refused: ['c'] });
    const before = await key.read();
    (probeChat as jest.Mock).mockImplementation(async () => {
      // Refused again after this ask was sent: newer word than its reply
      await new Promise((resolve) => setTimeout(resolve, 5));
      await markModels(before, { refused: ['c'] });
      return ok;
    });
    await expect(editSavedKey(before.ownerId!, key.providerId, { model: 'c' })).resolves.toMatchObject({ ok: true });
    expect(await key.marks()).toEqual(['c']);
    expect(await prisma.userNotice.count({ where: { dismissedAt: null, dedupeKey: { startsWith: modelNoticePrefix(key.providerId, 'c') } } })).toBeGreaterThan(0);
  });

  it.each([
    ['is left Working when another run has its count by the time the models answer', 'another', null],
    ['goes Down when the run that was asked about still stands', null, expect.any(Date)],
  ])('a key with two failed replies %s', async (_name, renamed, downSince) => {
    const key = await listedKey('sara', ['gpt-x', 'b'], () => busy);
    await recordReply(key.providerId, { ok: false, status: 503 }, undefined, undefined, undefined, { sentModel: 'gpt-x' });
    const first = (await key.read()).failedRun;
    expect(first).toEqual(expect.any(String));
    (probeChat as jest.Mock).mockImplementation(async () => {
      // A reply worked and two more failed while this was asked: the same count, another run
      if (renamed) await prisma.botsAiProvider.update({ where: { providerId: key.providerId }, data: { failedRun: renamed, failedReplies: 2 } });
      return busy;
    });
    await recordReply(key.providerId, { ok: false, status: 503 }, undefined, undefined, undefined, { sentModel: 'gpt-x' });
    expect((await key.read()).downSince).toEqual(downSince);
  });

  it('a run of refusals for credit that ended while the models were asked takes nothing Down', async () => {
    const key = await listedKey('sara', ['gpt-x', 'b'], () => busy);
    const refuse = () => recordReply(key.providerId, { ok: false, status: 402 }, undefined, undefined, undefined, { sentModel: 'gpt-x' });
    // Four counted, one short of the fifth that asks
    await prisma.botsAiProvider.update({ where: { providerId: key.providerId }, data: { refusedInARow: 4, checkClaim: 'first', healthCheckedAt: new Date() } });
    (probeChat as jest.Mock).mockImplementation(async () => {
      // A reply worked and five more were refused while this was asked: enough again, but another run
      await prisma.botsAiProvider.update({ where: { providerId: key.providerId }, data: { refusedInARow: 5, checkClaim: 'another' } });
      return broke;
    });
    await refuse();
    expect((await key.read()).downSince).toBeNull();
  });

  it('an edit to an address another edit has saved since keeps the marks made there', async () => {
    const key = await listedKey('sara', ['gpt-x', 'b'], () => ok);
    const before = await key.read();
    (probeChat as jest.Mock).mockImplementation(async () => {
      // The other edit lands while this one is being checked, and a model is refused at the new address
      await prisma.botsAiProvider.update({ where: { providerId: key.providerId }, data: { endpoint: 'https://moved.example.test' } });
      await markModels(await key.read(), { refused: ['b'] });
      return ok;
    });
    await expect(editSavedKey(before.ownerId!, key.providerId, { address: 'https://moved.example.test' })).resolves.toMatchObject({ ok: true });
    expect(await key.marks()).toEqual(['b']);
  });

  it('a change of model checked at an address the key has since left is not saved', async () => {
    const key = await listedKey('sara', ['gpt-x', 'b'], () => ok);
    const before = await key.read();
    (probeChat as jest.Mock).mockImplementation(async () => {
      await prisma.botsAiProvider.update({ where: { providerId: key.providerId }, data: { endpoint: 'https://moved.example.test' } });
      return ok;
    });
    await expect(editSavedKey(before.ownerId!, key.providerId, { model: 'b' })).resolves.toMatchObject({ ok: false, status: 409 });
    expect(await key.read()).toMatchObject({ endpoint: 'https://moved.example.test', model: 'gpt-x' });
  });

  it('a check that marks a model leaves the refusals of a run begun while it was asking', async () => {
    const key = await listedKey('sara', ['gpt-x', 'b'], () => ok);
    const maker = (await key.read()).ownerId!;
    const brick = await createBrick({ ownerId: maker, name: 'Runner' });
    await putOn(key.providerId, brick.id);
    (probeChat as jest.Mock).mockImplementation(async ({ model }: { model: string }) => {
      if (model !== 'gpt-x') return ok;
      // A reply worked and three more were refused while this was asked: another run
      await prisma.botsAiProvider.update({ where: { providerId: key.providerId }, data: { refusedInARow: 3, checkClaim: 'another' } });
      return { ok: false, reason: 'gone', message: 'gone' };
    });
    await recordReply(key.providerId, { ok: false, status: 402 }, brick.id, undefined, undefined, { sentModel: 'gpt-x' });
    expect(await key.marks()).toEqual(['gpt-x']);
    expect((await key.read()).refusedInARow).toBe(3);
  });

  it('a reply that works just after a check looked at its claim is heard before the model is marked', async () => {
    const key = await listedKey('sara', ['gpt-x', 'b'], () => ok);
    const maker = (await key.read()).ownerId!;
    const brick = await createBrick({ ownerId: maker, name: 'Racer' });
    await putOn(key.providerId, brick.id);
    let spy: jest.SpyInstance | undefined;
    let asked = 0;
    (probeChat as jest.Mock).mockImplementation(async ({ model }: { model: string }) => {
      if (model !== 'gpt-x' || (asked += 1) > 1) return ok;
      // The next transaction is the write of the marks: the reply that works lands just before it
      const real = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
      spy = jest.spyOn(prisma, '$transaction').mockImplementationOnce((async (...args: unknown[]) => {
        await prisma.botsAiProvider.update({ where: { providerId: key.providerId }, data: { checkClaim: null, refusedInARow: 0 } });
        return await real(...args);
      }) as never);
      return { ok: false, reason: 'gone', message: 'gone' };
    });
    await recordReply(key.providerId, { ok: false, status: 402 }, brick.id, undefined, undefined, { sentModel: 'gpt-x' });
    spy?.mockRestore();
    expect(asked).toBe(2);
    expect(await key.marks()).toEqual([]);
    expect((await key.read()).model).toBe('gpt-x');
  });

  it('does not keep as stand-in a model another check has marked meanwhile', async () => {
    const key = await listedKey('sara', ['gpt-x', 'b'], () => ok);
    const before = await key.read();
    await markModels(before, { refused: ['b'] });
    await markModels(before, { refused: ['gpt-x'], standIn: 'b' });
    expect((await key.read()).settings).not.toHaveProperty('standIn');
  });

  it('marking a model for failed replies leaves the count of refusals for credit', async () => {
    const key = await listedKey('sara', ['gpt-x', 'b'], (model) => (model === 'b' ? ok : busy));
    await prisma.botsAiProvider.update({ where: { providerId: key.providerId }, data: { refusedInARow: 3, checkClaim: 'refusals', healthCheckedAt: new Date() } });
    const fail = () => recordReply(key.providerId, { ok: false, status: 503 }, undefined, undefined, undefined, { sentModel: 'gpt-x' });
    await fail();
    await fail();
    expect(await key.marks()).toEqual(['gpt-x']);
    expect(await key.read()).toMatchObject({ failedReplies: 0, refusedInARow: 3 });
  });

  it('gives a run of failed replies a new name once a reply has worked', async () => {
    const key = await listedKey('sara', ['gpt-x'], () => ok);
    const fail = () => recordReply(key.providerId, { ok: false, status: 503 });
    await fail();
    const first = (await key.read()).failedRun;
    await recordReply(key.providerId, { ok: true });
    await fail();
    expect((await key.read()).failedRun).not.toBe(first);
  });

  it('a count left from days ago is started over, not added to', async () => {
    const key = await listedKey('sara', ['gpt-x'], () => ok);
    await prisma.botsAiProvider.update({ where: { providerId: key.providerId }, data: { refusedInARow: 4, checkClaim: 'old', healthCheckedAt: new Date(Date.now() - 2 * DAY) } });
    await recordReply(key.providerId, { ok: false, status: 402 });
    expect(await key.read()).toMatchObject({ refusedInARow: 1, downSince: null });
  });

  it('keeps where the next check starts among the Bricks’ models on the key, so a restart carries on', async () => {
    const owner = await person('sara');
    const providerId = await keyOf(owner.id);
    await prisma.botsAiProvider.update({ where: { providerId }, data: { model: null, settings: { kind: 'lmstudio', modelCount: 5 }, endpoint: 'https://lm.example.test', downSince: new Date(), downReason: 'errors' } });
    const bricks = [];
    for (const model of ['m1', 'm2', 'm3', 'm4', 'm5']) {
      const brick = await createBrick({ ownerId: owner.id, name: `Brick ${model}` });
      await prisma.bot.update({ where: { id: brick.id }, data: { aiProviderRef: providerId, aiModel: model } });
      bricks.push(brick);
    }
    (probeModels as jest.Mock).mockResolvedValue({ ok: true, models: [], facts: {} });
    (probeChat as jest.Mock).mockReset().mockResolvedValue({ ok: false, reason: 'gone', message: 'gone' });
    const read = () => prisma.botsAiProvider.findUniqueOrThrow({ where: { providerId } });
    const asked = () => (probeChat as jest.Mock).mock.calls.map(([call]) => call.model).slice(0, 3);
    await checkKey(await read());
    expect(asked()).toEqual(['m1', 'm2', 'm3']);
    expect((await read()).settings).toMatchObject({ kind: 'lmstudio', modelCount: 5, askedFrom: 3 });
    (probeChat as jest.Mock).mockClear();
    await checkKey(await read());
    expect(asked()).toEqual(['m4', 'm5', 'm1']);
  });

  it('passing failures on the owner’s model never change it', async () => {
    const key = await listedKey('sara', ['gpt-x', 'big'], (model) => (model === 'gpt-x' ? busy : ok));
    for (let i = 0; i < 2; i += 1) await recordReply(key.providerId, { ok: false, status: 503 }, undefined, undefined, undefined, { sentModel: 'gpt-x' });
    expect(await key.read()).toMatchObject({ model: 'gpt-x', downSince: null, failedReplies: 0 });
    expect(await key.marks()).toEqual(['gpt-x']);
  });

  it('a gone check model that found no replacement gets one at the next look', async () => {
    let others: unknown = busy;
    const key = await listedKey('sara', ['gpt-x', 'gpt-y'], (model) => (model === 'gpt-x' ? { ok: false, reason: 'gone', message: 'gone' } : others));
    await markModels(await key.read(), { refused: ['gpt-x'] });
    others = ok;
    const marked = await key.read();
    await askRefusedModelsIfDue(marked, new Date(Date.now() + 6 * 60_000), () => checkAndRecord(marked, { replaceOnly: true }));
    expect(await key.read()).toMatchObject({ model: 'gpt-y', downSince: null });
  });

  const gone = { ok: false, reason: 'gone', status: 404, message: 'gone' };
  /** A Brick of the key's owner on a model of its own. */
  const brickOn = async (providerId: string, model: string) => {
    const { ownerId } = await prisma.botsAiProvider.findUniqueOrThrow({ where: { providerId } });
    const brick = await createBrick({ ownerId: ownerId!, name: `Own ${model}` });
    await prisma.bot.update({ where: { id: brick.id }, data: { aiProviderRef: providerId, aiModel: model } });
    return brick.id;
  };

  it.each([
    ['is used at once when it is back', ok, 'own-key'],
    ['leaves the Brick resting while it is still gone', gone, 'resting'],
  ])('a Stop replying reply with nothing to serve waits for the ask: a model %s', async (_name, says, source) => {
    const key = await listedKey('sara', ['mine'], () => says);
    const botId = await brickOn(key.providerId, 'mine');
    const before = new Date(Date.now() - 6 * 60_000).toISOString();
    await prisma.botsAiProvider.update({ where: { providerId: key.providerId }, data: { model: 'mine', ifDown: 'stop', settings: { kind: 'lmstudio', refusedModels: { mine: before } } } });
    // An answer that takes a moment, so a reply that did not wait would still say resting
    (probeChat as jest.Mock).mockImplementation(async () => new Promise((resolve) => setTimeout(() => resolve(says), 50)));
    expect(await credentialsForBot(botId)).toMatchObject({ status: 200, body: { source } });
  });

  it('the look for a replacement never takes the key Down when none answers', async () => {
    const key = await listedKey('sara', ['gpt-x', 'a', 'b', 'c', 'd'], () => gone);
    await markModels(await key.read(), { refused: ['gpt-x'] });
    const marked = await key.read();
    await askRefusedModelsIfDue(marked, new Date(Date.now() + 6 * 60_000), () => checkAndRecord(marked, { replaceOnly: true }));
    expect(await key.read()).toMatchObject({ model: 'gpt-x', downSince: null });
  });

  it('it asks the models the owner’s Bricks are on first, listed or not', async () => {
    const key = await listedKey('sara', ['gpt-x', 'a', 'b', 'c', 'd'], (model) => (model === 'mine' ? ok : gone));
    await brickOn(key.providerId, 'mine');
    await markModels(await key.read(), { refused: ['gpt-x'] });
    const marked = await key.read();
    (probeChat as jest.Mock).mockClear();
    await checkAndRecord(marked, { replaceOnly: true });
    expect((probeChat as jest.Mock).mock.calls.map(([call]) => call.model)).toEqual(['gpt-x', 'mine']);
    expect(await key.read()).toMatchObject({ model: 'mine', downSince: null });
  });

  it('a model that fails real replies but passes the tiny request is told of once and waits longer each time', async () => {
    const key = await listedKey('sara', ['gpt-x', 'flaky'], () => ok);
    const settings = async () => (await key.read()).settings as { tripped?: Record<string, number>; refusedModels?: Record<string, string> };
    const fail = async () => {
      for (let i = 0; i < 5; i += 1) await recordReply(key.providerId, { ok: false, status: 503 }, undefined, undefined, undefined, { sentModel: 'flaky' });
    };
    await brickOn(key.providerId, 'flaky');
    const ownerId = (await key.read()).ownerId!;
    const notices = () => prisma.userNotice.count({ where: { userId: ownerId, dismissedAt: null, dedupeKey: { startsWith: modelNoticePrefix(key.providerId, 'flaky') } } });
    await fail();
    expect((await settings()).tripped).toEqual({ flaky: 1 });
    expect(await notices()).toBe(1);
    await askRefusedModelsIfDue(await key.read(), new Date(Date.now() + 6 * 60_000));
    expect(await key.marks()).toEqual([]);
    await fail();
    expect((await settings()).tripped).toEqual({ flaky: 2 });
    expect(await notices()).toBe(1);
    // Twice tripped: six minutes is not yet enough
    await askRefusedModelsIfDue(await key.read(), new Date(Date.now() + 6 * 60_000));
    expect(await key.marks()).toEqual(['flaky']);
    await askRefusedModelsIfDue(await key.read(), new Date(Date.now() + 11 * 60_000));
    expect(await key.marks()).toEqual([]);
    // A real reply that works ends it
    await recordReply(key.providerId, { ok: true }, undefined, undefined, undefined, { sentModel: 'flaky' });
    expect((await settings()).tripped).toEqual({});
    expect(await notices()).toBe(0);
  });

  it('the notice for a model with no credit says so', async () => {
    const key = await listedKey('sara', ['gpt-x', 'paid-1'], (model) => (model === 'gpt-x' ? ok : broke));
    await recordReply(key.providerId, { ok: false, status: 402 }, undefined, undefined, undefined, { sentModel: 'paid-1' });
    const notice = await prisma.userNotice.findFirstOrThrow({ where: { dedupeKey: { startsWith: modelNoticePrefix(key.providerId, 'paid-1') } } });
    expect(notice.body).toContain('it says there isn’t enough for this model on your key.');
  });

  /** A room bot on a model of its own, on this key, lent to the universe its room is in. */
  const roomBotOn = async (providerId: string, model: string) => {
    const { ownerId } = await prisma.botsAiProvider.findUniqueOrThrow({ where: { providerId } });
    const n = randomUUID().slice(0, 8);
    const universe = await prisma.universe.create({ data: { slug: `u-${n}`, name: 'Lent', ownerId: ownerId! } });
    const world = await prisma.world.create({ data: { slug: `w-${n}`, name: 'World', universeId: universe.id } });
    const room = await prisma.room.create({ data: { slug: `r-${n}`, name: 'Room', worldId: world.id } });
    await prisma.aiKeyLend.create({ data: { providerId, universeId: universe.id } });
    await prisma.bot.create({ data: { roomId: room.id, name: `Room ${model}`, createdById: ownerId!, aiProviderRef: providerId, aiModel: model } });
    universes.push(universe.id);
  };

  it('a room bot’s model on a lent key is asked before the key is judged Down', async () => {
    const key = await listedKey('sara', ['gpt-x', 'p1', 'p2', 'p3', 'p4'], (model) => (model === 'mine' ? ok : model === 'gpt-x' ? gone : broke));
    await roomBotOn(key.providerId, 'mine');
    await checkAndRecord(await key.read(), { afterReply: true });
    expect(await key.read()).toMatchObject({ model: 'mine', downSince: null });
  });

  it('every model a Brick uses is asked before the key is judged Down, however many there are', async () => {
    const key = await listedKey('sara', ['gpt-x'], (model) => (model === 'd4' ? ok : gone));
    for (const model of ['d1', 'd2', 'd3', 'd4']) await brickOn(key.providerId, model);
    await checkAndRecord(await key.read(), { afterReply: true });
    expect(await key.read()).toMatchObject({ model: 'd4', downSince: null });
  });

  it('a Down key asks a marked model a Brick uses too, and comes back when it answers', async () => {
    const key = await listedKey('sara', ['gpt-x', 'p1', 'p2', 'p3', 'p4'], (model) => (model === 'mine' ? ok : gone));
    await brickOn(key.providerId, 'mine');
    await markModels(await key.read(), { refused: ['mine', 'gpt-x'] });
    await prisma.botsAiProvider.update({ where: { providerId: key.providerId }, data: { downSince: new Date(), downReason: 'credit' } });
    await checkAndRecord(await key.read());
    expect(await key.read()).toMatchObject({ model: 'mine', downSince: null });
    expect(await key.marks()).not.toContain('mine');
  });

  it('failed replies on a gone model leave the key Working while a Brick’s unlisted model answers', async () => {
    const key = await listedKey('sara', ['gpt-x', 'paid-1'], (model) => (model === 'mine' ? ok : broke));
    await brickOn(key.providerId, 'mine');
    for (let i = 0; i < 2; i += 1) await recordReply(key.providerId, { ok: false, status: 503 }, undefined, undefined, undefined, { sentModel: 'paid-1' });
    expect(await key.read()).toMatchObject({ downSince: null });
    expect(await key.marks()).toEqual(['paid-1']);
  });

  it('a check that a working reply overtakes still waits its full turn', async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const key = await listedKey('sara', ['gpt-x'], () => ok);
    (probeChat as jest.Mock).mockImplementation(async () => {
      await held;
      return ok;
    });
    // Calls left over from earlier tests would end the wait below at once, with the check not yet claimed
    (probeChat as jest.Mock).mockClear();
    const refused = recordReply(key.providerId, { ok: false, status: 403 }, undefined, undefined, undefined, { sentModel: 'gpt-x' });
    const until = Date.now() + 3_000;
    while (!(probeChat as jest.Mock).mock.calls.length && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 10));
    // No check sent: let go of the held one before failing, so nothing is left open
    if (!(probeChat as jest.Mock).mock.calls.length) release();
    expect(probeChat).toHaveBeenCalled();
    await recordReply(key.providerId, { ok: true });
    release();
    await refused;
    const { healthCheckedAt } = await key.read();
    expect(Date.now() - healthCheckedAt!.getTime()).toBeLessThan(10_000);
  });

  it('many refusals for credit between working replies ask at most once in the wait', async () => {
    const key = await listedKey('sara', ['gpt-x', 'paid-1'], () => ok);
    (probeModels as jest.Mock).mockClear();
    for (let i = 0; i < 10; i += 1) {
      await recordReply(key.providerId, { ok: false, status: 402 }, undefined, undefined, undefined, { sentModel: 'paid-1' });
      await recordReply(key.providerId, { ok: true }, undefined, undefined, undefined, { sentModel: 'gpt-x' });
    }
    expect((probeModels as jest.Mock).mock.calls.length).toBeLessThanOrEqual(2);
  });

  it('no credit on two paid models marks each alone and leaves the key Working on the free one', async () => {
    const key = await listedKey('sara', ['gpt-x', 'paid-1', 'paid-2'], (model) => (model === 'gpt-x' ? ok : broke));
    await recordReply(key.providerId, { ok: false, status: 402 }, undefined, undefined, undefined, { sentModel: 'paid-1' });
    for (let i = 0; i < 4; i += 1) await recordReply(key.providerId, { ok: false, status: 402 }, undefined, undefined, undefined, { sentModel: 'paid-2' });
    expect(await key.read()).toMatchObject({ model: 'gpt-x', downSince: null, refusedInARow: 0 });
    expect(await key.marks()).toEqual(['paid-1', 'paid-2']);
  });

  it('five refused for credit in a row on a model that passes the tiny request still takes the key Down', async () => {
    const key = await listedKey('sara', ['gpt-x', 'paid-1'], () => ok);
    for (let i = 0; i < 5; i += 1) await recordReply(key.providerId, { ok: false, status: 402 }, undefined, undefined, undefined, { sentModel: 'paid-1' });
    expect(await key.read()).toMatchObject({ downReason: 'credit' });
  });

  /** As `roomBotOn`, with a lend that names which models bots there may use. */
  const lentBotOn = async (providerId: string, model: string, models: string[]) => {
    await roomBotOn(providerId, model);
    await prisma.aiKeyLend.updateMany({ where: { providerId }, data: { models } });
  };

  const stoppedNotice = async (providerId: string, model: string) =>
    (await prisma.userNotice.findFirstOrThrow({ where: { dismissedAt: null, dedupeKey: { startsWith: modelNoticePrefix(providerId, model) } } })).body;

  /** Universe AI needs a server provider; one is put there only for the test that wants it. */
  const withUniverseAi = async () => {
    if (await resolveUniverseAiProvider()) return async () => undefined;
    const providerId = `server-${tag}`;
    await prisma.botsAiProvider.create({ data: { providerId, name: 'Server', type: 'openai', enabled: true, model: 'gpt-x' } });
    return async () => void (await prisma.botsAiProvider.delete({ where: { providerId } }));
  };

  it('tells a Stop replying owner how many Bricks stopped and what to press, and keeps that right as it changes', async () => {
    const done = await withUniverseAi();
    const key = await listedKey('sara', ['mine', 'other', 'spare'], () => ok);
    await prisma.botsAiProvider.update({ where: { providerId: key.providerId }, data: { model: 'other', ifDown: 'stop', settings: { kind: 'lmstudio', modelCount: 3 } } });
    const first = await brickOn(key.providerId, 'mine');
    await brickOn(key.providerId, 'mine');
    const ownerId = (await key.read()).ownerId!;
    await markModels(await key.read(), { refused: ['other'] });
    expect(await stoppedNotice(key.providerId, 'other')).not.toContain('stopped replying');
    await markModels(await key.read(), { refused: ['mine'] });
    expect(await stoppedNotice(key.providerId, 'mine')).toBe(
      '2 Bricks on this key have stopped replying. Pick another model on this key, or choose “Use Universe AI”, where each person uses their own replies. We won’t switch them without your choice.',
    );
    expect(await prisma.userNotice.findFirst({ where: { userId: ownerId, dedupeKey: { startsWith: modelNoticePrefix(key.providerId, 'mine') } }, select: { href: true } })).toEqual({ href: `/admin/you/ai-keys#key-${key.providerId}` });
    // One Brick moved to a model that replies: read again, the notice counts the one still stopped
    await prisma.bot.update({ where: { id: first }, data: { aiModel: 'spare' } });
    await refreshStoppedNotices(ownerId);
    expect(await stoppedNotice(key.providerId, 'mine')).toMatch(/^1 Brick on this key has stopped replying\. .* We won’t switch it without your choice\.$/);
    // Universe AI chosen: nothing is said to have stopped
    await prisma.botsAiProvider.update({ where: { providerId: key.providerId }, data: { ifDown: 'universe-ai' } });
    await refreshStoppedNotices(ownerId);
    expect(await stoppedNotice(key.providerId, 'mine')).toMatch(/^You don’t have to do anything\. LM Studio isn’t answering/);
    await done();
  });

  it('offers only what can be done: no model to pick when every listed one is marked', async () => {
    const done = await withUniverseAi();
    const key = await listedKey('sara', ['mine'], () => ok);
    await prisma.botsAiProvider.update({ where: { providerId: key.providerId }, data: { model: 'mine', ifDown: 'stop', settings: { kind: 'lmstudio', modelCount: 1 } } });
    await brickOn(key.providerId, 'mine');
    await markModels(await key.read(), { refused: ['mine'] }, { stuck: true });
    expect(await stoppedNotice(key.providerId, 'mine')).toBe(
      '1 Brick on this key has stopped replying. Choose “Use Universe AI”, where each person uses their own replies. We won’t switch it without your choice.',
    );
    await done();
  });

  it('says to allow another model when the Bricks that stopped may use only some of the key’s models', async () => {
    const key = await listedKey('sara', ['gpt-x', 'mine', 'free'], () => ok);
    await prisma.botsAiProvider.update({ where: { providerId: key.providerId }, data: { model: 'gpt-x', ifDown: 'stop', settings: { kind: 'lmstudio', modelCount: 3 } } });
    await lentBotOn(key.providerId, 'mine', ['mine']);
    await markModels(await key.read(), { refused: ['mine'] });
    expect(await stoppedNotice(key.providerId, 'mine')).toMatch(/^1 Brick on this key has stopped replying\. Allow another model on this key/);
  });

  it('keeps when each model last answered, once an hour, only for the key’s address and secret as they are', async () => {
    const key = await listedKey('sara', ['mine', 'other'], (model) => (model === 'mine' ? ok : broke));
    const at = async () => lastAnswered(await key.read());
    // A report that names no version of the key may be from before an edit: it is no answer to show
    await recordReply(key.providerId, { ok: true }, undefined, undefined, undefined, { sentModel: 'mine' });
    expect(await at()).toEqual({});
    await recordReply(key.providerId, { ok: true }, undefined, undefined, undefined, { sentModel: 'mine', keyVersion: keyVersionOf(await key.read()) });
    const first = (await at()).mine;
    expect(Date.now() - Date.parse(first)).toBeLessThan(10_000);
    // Within the hour nothing is written; after it, the newer time is kept beside the other models'
    await noteAnswered(await key.read(), 'mine', new Date(Date.parse(first) + 59 * 60_000));
    expect(await at()).toEqual({ mine: first });
    await noteAnswered(await key.read(), 'other', new Date(Date.parse(first) + 61 * 60_000));
    await noteAnswered(await key.read(), 'mine', new Date(Date.parse(first) + 61 * 60_000));
    expect(Object.keys(await at()).sort()).toEqual(['mine', 'other']);
    expect((await at()).mine).not.toBe(first);
    // A failed reply records nothing
    await recordReply(key.providerId, { ok: false, status: 500 }, undefined, undefined, undefined, { sentModel: 'never' });
    expect((await at()).never).toBeUndefined();
    // Another address: the times count for nothing, and the next answer starts over
    await prisma.botsAiProvider.update({ where: { providerId: key.providerId }, data: { endpoint: 'https://elsewhere.example.test' } });
    expect(await at()).toEqual({});
    await recordReply(key.providerId, { ok: true }, undefined, undefined, undefined, { sentModel: 'other', keyVersion: keyVersionOf(await key.read()) });
    expect(Object.keys(await at())).toEqual(['other']);
  });

  it('names every model on a key with what is refused, when each last answered and which looks at pictures', async () => {
    const key = await listedKey('sara', ['mine', 'other', 'eyes'], () => ok);
    const ownerId = (await key.read()).ownerId!;
    const brickId = await brickOn(key.providerId, 'mine');
    await prisma.bot.update({ where: { id: brickId }, data: { behaviorConfig: { vision: { choice: 'another', keyId: key.providerId, model: 'eyes' } } } });
    await noteAnswered(await key.read(), 'mine');
    await markModels(await key.read(), { refused: ['other', 'gone-from-the-list'] });
    const models = (await modelHealthOfKey(ownerId, key.providerId))!;
    expect(models.map((model) => [model.id, model.notWorking, !!model.answeredAt, model.pictures])).toEqual([
      ['mine', false, true, false],
      ['other', true, false, false],
      ['eyes', false, false, true],
      ['gone-from-the-list', true, false, false],
    ]);
    // Someone else's key is not found
    expect(await modelHealthOfKey((await person('other-owner')).id, key.providerId)).toBeNull();
  });

  it('a retired model that is still marked takes nothing off the count, and still leaves the other to allow', async () => {
    const done = await withUniverseAi();
    const key = await listedKey('sara', ['good'], () => ok);
    const ownerId = (await key.read()).ownerId!;
    await prisma.botsAiProvider.update({ where: { providerId: key.providerId }, data: { model: 'good', ifDown: 'stop', settings: { kind: 'lmstudio', modelCount: 1, modelIds: ['good'] } } });
    await lentBotOn(key.providerId, 'retired', ['retired']);
    await markModels(await key.read(), { refused: ['retired'] });
    expect((await listAiKeys(ownerId))[0]).toMatchObject({ modelsFine: 1, notWorking: ['retired'] });
    expect(await stoppedNotice(key.providerId, 'retired')).toMatch(/^1 Brick on this key has stopped replying\. Allow another model on this key/);
    // Said again when they stop again, on the same notice
    await prisma.botsAiProvider.update({ where: { providerId: key.providerId }, data: { ifDown: 'universe-ai' } });
    await refreshStoppedNotices(ownerId);
    expect(await stoppedNotice(key.providerId, 'retired')).not.toContain('stopped replying.');
    await prisma.botsAiProvider.update({ where: { providerId: key.providerId }, data: { ifDown: 'stop' } });
    await refreshStoppedNotices(ownerId);
    expect(await stoppedNotice(key.providerId, 'retired')).toMatch(/^1 Brick on this key has stopped replying\./);
    await done();
  });

  it('counts an owner’s Brick that stopped for other people under a restricted lend, once', async () => {
    const done = await withUniverseAi();
    const key = await listedKey('sara', ['good', 'mine'], () => ok);
    await prisma.botsAiProvider.update({ where: { providerId: key.providerId }, data: { model: 'good', ifDown: 'stop' } });
    await brickOn(key.providerId, 'mine');
    await lentBotOn(key.providerId, 'mine', ['mine']);
    await markModels(await key.read(), { refused: ['mine'] });
    expect(await stoppedNotice(key.providerId, 'mine')).toMatch(/^2 Bricks on this key have stopped replying\./);
    await done();
  });

  it('a deleted Brick’s model is counted on neither the card nor the list, and a picture model stays named with no list to read', async () => {
    const key = await listedKey('sara', ['good'], () => ok);
    const ownerId = (await key.read()).ownerId!;
    await prisma.botsAiProvider.update({ where: { providerId: key.providerId }, data: { model: 'good', settings: { kind: 'lmstudio' } } });
    const gone = await brickOn(key.providerId, 'deleted-only');
    await deleteBrick(gone, ownerId, new Date());
    const seeing = await brickOn(key.providerId, 'good');
    await prisma.bot.update({ where: { id: seeing }, data: { behaviorConfig: { vision: { choice: 'another', keyId: key.providerId, model: 'eyes' } } } });
    expect((await listAiKeys(ownerId))[0].modelsFine).toBe(1);
    (probeModels as jest.Mock).mockResolvedValue({ ok: false, reason: 'unreachable', message: 'no answer' });
    const models = (await modelHealthOfKey(ownerId, key.providerId))!;
    expect(models.map((model) => [model.id, model.pictures])).toEqual([['good', false], ['eyes', true]]);
  });

  it('names the model a text Brick looks at pictures with when nothing was picked', async () => {
    const key = await listedKey('sara', ['deepseek-v4-flash', 'deepseek-v4-flash-vision-exp'], () => ok);
    const ownerId = (await key.read()).ownerId!;
    await prisma.botsAiProvider.update({ where: { providerId: key.providerId }, data: { model: 'deepseek-v4-flash', supportsVision: false, endpoint: null, settings: { kind: 'deepseek' } } });
    await brickOn(key.providerId, 'deepseek-v4-flash');
    const models = (await modelHealthOfKey(ownerId, key.providerId))!;
    expect(models.filter((model) => model.pictures).map((model) => model.id)).toEqual(['deepseek-v4-flash-vision-exp']);
  });

  it('keeps the Use Universe AI words for an owner who chose it', async () => {
    const key = await listedKey('sara', ['mine'], () => ok);
    await prisma.botsAiProvider.update({ where: { providerId: key.providerId }, data: { model: 'mine' } });
    await brickOn(key.providerId, 'mine');
    await markModels(await key.read(), { refused: ['mine'] });
    expect(await stoppedNotice(key.providerId, 'mine')).toMatch(/^You don’t have to do anything\./);
  });

  it('a room bot whose pick doesn’t work has the model its lend serves it asked before the key is judged Down', async () => {
    const listed = ['gpt-x', 'p1', 'p2', 'p3', 'p4'];
    const key = await listedKey('sara', [...listed, 'mine', 'free'], (model) => (model === 'free' ? ok : broke));
    await lentBotOn(key.providerId, 'mine', ['mine', 'free']);
    await markModels(await key.read(), { refused: ['mine'] });
    await checkAndRecord(await key.read(), { afterReply: true });
    expect(await key.read()).toMatchObject({ downSince: null });
  });

  it('a model named only by a lend is asked for a Brick that answers visitors there', async () => {
    const key = await listedKey('sara', ['gpt-x', 'p1', 'p2', 'p3', 'p4'], (model) => (model === 'visitors' ? ok : broke));
    await roomBotOn(key.providerId, 'gpt-x');
    await prisma.aiKeyLend.updateMany({ where: { providerId: key.providerId }, data: { models: ['gpt-x', 'visitors'] } });
    await brickOn(key.providerId, 'gpt-x');
    expect(await botModels(await key.read(), 'lmstudio')).toContain('visitors');
  });

  it('every model in use is asked, past twenty', async () => {
    const models = Array.from({ length: 30 }, (_, i) => `d${String(i).padStart(2, '0')}`);
    const key = await listedKey('sara', ['gpt-x'], (model) => (model === 'd29' ? ok : gone));
    for (const model of models) await brickOn(key.providerId, model);
    await checkAndRecord(await key.read(), { afterReply: true });
    expect(await key.read()).toMatchObject({ model: 'd29', downSince: null });
  });

  it('a busy answer from a later model leaves the key as it is, whatever the earlier ones refused', async () => {
    const key = await listedKey('sara', ['gpt-x', 'p1', 'p2', 'p3', 'p4'], (model) => (model === 'mine' ? busy : broke));
    await brickOn(key.providerId, 'mine');
    await checkAndRecord(await key.read(), { afterReply: true });
    expect(await key.read()).toMatchObject({ downSince: null });
  });

  it('a check a person waits for stops asking when its time is up, and leaves the key as it is', async () => {
    const key = await listedKey('sara', ['gpt-x', 'p1'], () => broke);
    (probeChat as jest.Mock).mockClear();
    await expect(checkAndRecord(await key.read(), { afterReply: true, until: Date.now() - 1 })).resolves.toMatchObject({ ok: false, busy: true });
    expect(probeChat).not.toHaveBeenCalled();
    expect(await key.read()).toMatchObject({ downSince: null });
  });

  it('a Brick’s gone model on a provider with no model list leaves the key Working while another Brick’s answers', async () => {
    const key = await listedKey('sara', ['gpt-x'], (model) => (model === 'mine' ? gone : ok));
    (probeModels as jest.Mock).mockResolvedValue({ ok: false, noList: true, reason: 'other', message: 'no list' });
    const bot = await brickOn(key.providerId, 'mine');
    await brickOn(key.providerId, 'other');
    await recordReply(key.providerId, { ok: false, status: 404 }, bot, undefined, undefined, { sentModel: 'mine' });
    expect(await key.read()).toMatchObject({ downSince: null });
    expect(await key.marks()).toEqual(['mine']);
    await expect(prisma.userNotice.count({ where: { dedupeKey: { startsWith: modelNoticePrefix(key.providerId, 'mine') } } })).resolves.toBe(1);
  });

  const erred = { ok: false, reason: 'unreachable', status: 500, message: 'server error' };

  it('a server error from the only model that may work leaves the key as it is', async () => {
    const key = await listedKey('sara', ['gpt-x', 'p1', 'p2', 'p3', 'p4'], (model) => (model === 'mine' ? erred : broke));
    await brickOn(key.providerId, 'mine');
    await checkAndRecord(await key.read(), { afterReply: true });
    expect(await key.read()).toMatchObject({ downSince: null });
  });

  it('a server error from a model already marked holds nothing up', async () => {
    const key = await listedKey('sara', ['gpt-x', 'p1'], (model) => (model === 'mine' ? erred : broke));
    await brickOn(key.providerId, 'mine');
    await markModels(await key.read(), { refused: ['mine'] });
    await checkAndRecord(await key.read(), { afterReply: true });
    expect(await key.read()).toMatchObject({ downReason: 'credit' });
  });

  it('the fifth 402 in a row leaves the key as it is while another model is only busy', async () => {
    const key = await listedKey('sara', ['gpt-x', 'paid-1'], (model) => (model === 'mine' ? busy : model === 'paid-1' ? broke : ok));
    await brickOn(key.providerId, 'mine');
    await prisma.botsAiProvider.update({ where: { providerId: key.providerId }, data: { refusedInARow: 4 } });
    (probeChat as jest.Mock).mockImplementation(async ({ model }: { model: string }) => (model === 'mine' ? busy : broke));
    await recordReply(key.providerId, { ok: false, status: 402 }, undefined, undefined, undefined, { sentModel: 'paid-1' });
    // It is asked again after five more, not at once, and after fifteen with no reply working the refusals stand on their own
    const another = () => recordReply(key.providerId, { ok: false, status: 402 }, undefined, undefined, undefined, { sentModel: 'paid-1' });
    expect(await key.read()).toMatchObject({ downSince: null, refusedInARow: 5 });
    for (let n = 6; n < 15; n += 1) await another();
    expect(await key.read()).toMatchObject({ downSince: null, refusedInARow: 14 });
    await another();
    expect(await key.read()).toMatchObject({ downReason: 'credit' });
  });

  it('a gone model with no model list leaves the key Working while the other Brick’s model is only busy', async () => {
    const key = await listedKey('sara', ['gpt-x'], (model) => (model === 'mine' ? gone : busy));
    (probeModels as jest.Mock).mockResolvedValue({ ok: false, noList: true, reason: 'other', message: 'no list' });
    const bot = await brickOn(key.providerId, 'mine');
    await brickOn(key.providerId, 'other');
    await recordReply(key.providerId, { ok: false, status: 404 }, bot, undefined, undefined, { sentModel: 'mine' });
    expect(await key.read()).toMatchObject({ downSince: null });
  });

  it('a lend naming very many models adds only a few of those no Brick is on', async () => {
    const key = await listedKey('sara', ['gpt-x'], () => broke);
    await roomBotOn(key.providerId, 'gpt-x');
    await prisma.aiKeyLend.updateMany({ where: { providerId: key.providerId }, data: { models: ['gpt-x', ...Array.from({ length: 200 }, (_, i) => `n${i}`)] } });
    expect((await botModels(await key.read(), 'lmstudio')).length).toBeLessThanOrEqual(21);
  });

  it('an answer takes off only the mark it was asked about, never one set since', async () => {
    const key = await listedKey('sara', ['gpt-x', 'p1'], () => ok);
    await markModels(await key.read(), { refused: ['p1'] });
    const before = await key.read();
    (probeChat as jest.Mock).mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      await markModels(before, { refused: ['p1'] });
      return ok;
    });
    await askModelNow(before, 'p1');
    expect(await key.marks()).toEqual(['p1']);
  });

  it('a mark taken off while a new check model was chosen stays off', async () => {
    const key = await listedKey('sara', ['gpt-x', 'p1'], () => ok);
    await markModels(await key.read(), { refused: ['p1'] });
    const stale = await key.read();
    await markModels(stale, { answered: ['p1'] });
    await replaceCheckModelFollowing(stale, 'p1', { settings: stale.settings as never });
    expect(await key.marks()).toEqual([]);
  });

  it('a replaced check model keeps the saved stand-in, and notes when pictures can no longer be looked at', async () => {
    const key = await listedKey('lina', ['gpt-x', 'p1'], () => ok);
    await prisma.botsAiProvider.update({ where: { providerId: key.providerId }, data: { supportsVision: true } });
    const read = await key.read();
    // Saved after the key was read: the replacement must not drop it
    await markModels(read, { refused: ['gpt-x'], standIn: 'p1' });
    await replaceCheckModelFollowing(read, 'p1', { settings: read.settings as never, supportsVision: false });
    expect((await key.read()).settings).toMatchObject({ standIn: 'p1', lostSight: true });
  });

  it('a replaced check model keeps an answer noted after the key was read', async () => {
    const key = await listedKey('lina', ['gpt-x', 'p1'], () => ok);
    const read = await key.read();
    await noteAnswered(await key.read(), 'p1');
    await replaceCheckModelFollowing(read, 'p1', { settings: read.settings as never });
    expect(Object.keys(lastAnswered(await key.read()))).toEqual(['p1']);
  });

  it('gives each request of a check a person waits for only the time that is left', async () => {
    const key = await listedKey('sara', ['gpt-x'], () => ok);
    (probeChat as jest.Mock).mockClear();
    await checkAndRecord(await key.read(), { afterReply: true, until: Date.now() + 10_000 });
    const [input] = (probeChat as jest.Mock).mock.calls[0] as [{ timeoutMs: number; startedAt: number }];
    expect(input.timeoutMs).toBeLessThanOrEqual(10_000);
    expect(input.startedAt).toBeGreaterThan(Date.now() - 10_000);
  });

  it('takes the mark off a marked model that answers for a key with no check model', async () => {
    const key = await listedKey('sara', ['p1'], () => ok);
    await prisma.botsAiProvider.update({ where: { providerId: key.providerId }, data: { model: null } });
    await brickOn(key.providerId, 'mine');
    await markModels(await key.read(), { refused: ['mine'] });
    await prisma.botsAiProvider.update({ where: { providerId: key.providerId }, data: { downSince: new Date(), downReason: 'stopped' } });
    await checkAndRecord(await key.read());
    expect(await key.marks()).toEqual([]);
  });

  it('asks a refused picture model again when a Brick wants to see with it', async () => {
    const key = await listedKey('sara', ['gpt-x'], () => ok);
    await prisma.botsAiProvider.update({ where: { providerId: key.providerId }, data: { supportsVision: true } });
    const botId = await brickOn(key.providerId, 'gpt-x');
    const read = await key.read();
    await prisma.botsAiProvider.update({ where: { providerId: key.providerId }, data: { settings: { ...(read.settings as object), refusedModels: { 'gpt-x': new Date(Date.now() - 60 * 60_000).toISOString() } } } });
    const bot = await prisma.bot.findUniqueOrThrow({ where: { id: botId }, select: { id: true, createdById: true, roomId: true, ownerId: true, deletedAt: true } });
    await expect(usableVisionKey({ choice: 'another', keyId: key.providerId, model: 'gpt-x' }, bot, { recheck: true })).resolves.toMatchObject({ ok: false, problem: 'no-model' });
    for (let i = 0; i < 100 && (await key.marks()).length > 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await key.marks()).toEqual([]);
  });

  it('asks a key Down for credit at the reply size its Bricks ask for', async () => {
    const key = await listedKey('sara', ['gpt-x'], () => ok);
    const botId = await brickOn(key.providerId, 'gpt-x');
    await prisma.bot.update({ where: { id: botId }, data: { maxReplyTokens: 256 } });
    await prisma.botsAiProvider.update({ where: { providerId: key.providerId }, data: { downSince: new Date(), downReason: 'credit' } });
    (probeChat as jest.Mock).mockClear();
    (probeChat as jest.Mock).mockImplementation(async ({ maxTokens }: { maxTokens?: number }) => ((maxTokens ?? 500) > 256 ? broke : ok));
    await checkAndRecord(await key.read());
    expect(await key.read()).toMatchObject({ downSince: null });
  });

  it('a check never takes off a mark set while it was asking', async () => {
    const key = await listedKey('sara', ['gpt-x', 'p1'], () => ok);
    await markModels(await key.read(), { refused: ['gpt-x'] });
    const before = await key.read();
    (probeChat as jest.Mock).mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      await markModels(before, { refused: ['gpt-x'] });
      return ok;
    });
    await checkAndRecord(before, { afterReply: true });
    expect(await key.marks()).toEqual(['gpt-x']);
  });

  it('a real reply on a marked model takes its failure history and notice with the mark', async () => {
    const key = await listedKey('sara', ['gpt-x', 'flaky'], () => ok);
    await markModels(await key.read(), { refused: ['flaky'] }, { onReplies: true });
    await recordReply(key.providerId, { ok: true }, undefined, undefined, undefined, { sentModel: 'flaky' });
    expect((await key.read()).settings).toMatchObject({ tripped: {} });
    expect(await key.marks()).toEqual([]);
    await expect(prisma.userNotice.count({ where: { dismissedAt: null, dedupeKey: { startsWith: modelNoticePrefix(key.providerId, 'flaky') } } })).resolves.toBe(0);
  });

  it('a change of check model keeps what is known of the other models', async () => {
    const key = await listedKey('sara', ['gpt-x', 'b', 'c'], () => ok);
    await markModels(await key.read(), { refused: ['b', 'c'] });
    const { ownerId } = await key.read();
    await expect(editSavedKey(ownerId!, key.providerId, { model: 'c' })).resolves.toMatchObject({ ok: true });
    expect(await key.marks()).toEqual(['b']);
    const open = (model: string) => prisma.userNotice.count({ where: { dismissedAt: null, dedupeKey: { startsWith: modelNoticePrefix(key.providerId, model) } } });
    await expect(open('b')).resolves.toBe(1);
    await expect(open('c')).resolves.toBe(0);
  });

  it('a 404 on the fallback leaves the Brick on its own pick while that pick is marked', async () => {
    const key = await listedKey('sara', ['gpt-x', 'mine'], (model) => (model === 'gpt-x' ? gone : ok));
    const botId = await brickOn(key.providerId, 'mine');
    await markModels(await key.read(), { refused: ['mine'] });
    await recordReply(key.providerId, { ok: false, status: 404 }, botId, undefined, undefined, { sentModel: 'gpt-x' });
    await expect(prisma.bot.findUniqueOrThrow({ where: { id: botId }, select: { aiModel: true, aiProviderRef: true } })).resolves.toEqual({ aiModel: 'mine', aiProviderRef: key.providerId });
    expect(await key.marks()).toEqual(['gpt-x', 'mine']);
  });

  it('tells the owner of a gone model when no move happens after all', async () => {
    const key = await listedKey('sara', ['gpt-x', 'mine', 'other'], (model) => (model === 'mine' ? gone : busy));
    const botId = await brickOn(key.providerId, 'mine');
    await recordReply(key.providerId, { ok: false, status: 404 }, botId, undefined, undefined, { sentModel: 'mine' });
    await expect(prisma.bot.findUniqueOrThrow({ where: { id: botId }, select: { aiModel: true } })).resolves.toEqual({ aiModel: 'mine' });
    await expect(prisma.userNotice.count({ where: { dismissedAt: null, dedupeKey: { startsWith: modelNoticePrefix(key.providerId, 'mine') } } })).resolves.toBe(1);
  });

  it('a missing model is not called out of credit because another one is', async () => {
    const key = await listedKey('sara', ['gpt-x', 'mine', 'p1', 'p2', 'p3', 'good'], (model) => (model === 'mine' ? gone : model === 'good' ? ok : broke));
    const botId = await brickOn(key.providerId, 'mine');
    await brickOn(key.providerId, 'good');
    await recordReply(key.providerId, { ok: false, status: 404 }, botId, undefined, undefined, { sentModel: 'mine' });
    expect(await key.marks()).toContain('mine');
    const notice = await prisma.userNotice.findFirstOrThrow({ where: { dedupeKey: { startsWith: modelNoticePrefix(key.providerId, 'mine') } } });
    expect(notice.body).not.toContain('credit');
  });

  it.each([
    ['nothing else answers', { mine: gone, other: gone }, false],
    ['another answers', { mine: gone, other: ok }, true],
  ])('a Stop replying owner is told there is nothing to do only while their Bricks can reply (%s)', async (_name, says, nothing) => {
    const key = await listedKey('sara', ['mine', 'other'], (model) => says[model as 'mine' | 'other']);
    await prisma.botsAiProvider.update({ where: { providerId: key.providerId }, data: { model: 'other', ifDown: 'stop' } });
    const botId = await brickOn(key.providerId, 'mine');
    if (nothing) await markModels(await key.read(), { refused: ['mine'] });
    else await recordReply(key.providerId, { ok: false, status: 404 }, botId, undefined, undefined, { sentModel: 'mine' });
    const notice = await prisma.userNotice.findFirstOrThrow({ where: { dedupeKey: { startsWith: modelNoticePrefix(key.providerId, 'mine') } } });
    expect(notice.body.startsWith('You don’t have to do anything.')).toBe(nothing);
  });

  it.each([
    ['the check model is marked too', true, false],
    ['the check model is fine', false, true],
  ])('a refused reply asked about by itself says there is nothing to do only when the check model is not marked (%s)', async (_name, checkMarked, nothing) => {
    const key = await listedKey('sara', ['mine', 'other'], () => gone);
    await prisma.botsAiProvider.update({ where: { providerId: key.providerId }, data: { model: 'other', ifDown: 'stop' } });
    if (checkMarked) await markModels(await key.read(), { refused: ['other'] });
    expect(await askSentModelIfDue(await key.read(), 'mine')).toBe(true);
    const notice = await prisma.userNotice.findFirstOrThrow({ where: { dedupeKey: { startsWith: modelNoticePrefix(key.providerId, 'mine') } } });
    expect(notice.body.startsWith('You don’t have to do anything.')).toBe(nothing);
  });

  it('asks other names of a long lend in the next check period', async () => {
    const key = await listedKey('sara', ['gpt-x'], () => broke);
    await roomBotOn(key.providerId, 'gpt-x');
    await prisma.aiKeyLend.updateMany({ where: { providerId: key.providerId }, data: { models: ['gpt-x', ...Array.from({ length: 50 }, (_, i) => `n${i}`)] } });
    const seen = new Set<string>();
    const start = Date.now();
    const clock = jest.spyOn(Date, 'now');
    for (let period = 0; period < 3; period += 1) {
      clock.mockReturnValue(start + period * 5 * 60_000);
      for (const model of await botModels(await key.read(), 'lmstudio')) seen.add(model);
    }
    clock.mockRestore();
    expect(seen.size).toBe(51);
  });

  it('a busy model list leaves a run of refusals for credit undecided', async () => {
    const key = await listedKey('sara', ['gpt-x', 'paid-1'], () => broke);
    await prisma.botsAiProvider.update({ where: { providerId: key.providerId }, data: { refusedInARow: 4 } });
    (probeModels as jest.Mock).mockResolvedValue({ ok: false, reason: 'busy', message: 'busy' });
    (probeChat as jest.Mock).mockResolvedValue(busy);
    await recordReply(key.providerId, { ok: false, status: 402 }, undefined, undefined, undefined, { sentModel: 'paid-1' });
    expect(await key.read()).toMatchObject({ downSince: null });
  });

  it('a busy check says nothing yet about one model’s credit', async () => {
    const key = await listedKey('sara', ['gpt-x', 'paid-1'], (model) => (model === 'paid-1' ? broke : busy));
    await checkAndRecord(await key.read(), { afterReply: true, sent: 'paid-1' });
    expect(await key.marks()).toEqual([]);
    await expect(prisma.userNotice.count({ where: { dedupeKey: { startsWith: modelNoticePrefix(key.providerId) } } })).resolves.toBe(0);
  });

  it('a reply that works while another model is asked leaves no mark', async () => {
    const key = await listedKey('sara', ['gpt-x', 'paid-1'], () => ok);
    await prisma.botsAiProvider.update({ where: { providerId: key.providerId }, data: { refusedInARow: 4 } });
    (probeChat as jest.Mock).mockImplementation(async ({ model }: { model: string }) => {
      if (model === 'paid-1') return broke;
      await recordReply(key.providerId, { ok: true });
      return ok;
    });
    await recordReply(key.providerId, { ok: false, status: 402 }, undefined, undefined, undefined, { sentModel: 'paid-1' });
    expect(await key.marks()).toEqual([]);
    expect(await key.read()).toMatchObject({ downSince: null, refusedInARow: 0 });
  });

  it('a voice key’s two jobs go Down and come back each by itself', async () => {
    const sara = await person('sara');
    const made = await prisma.voiceProvider.create({ data: { ownerId: sara.id, adapter: 'elevenlabs', name: `Voice ${tag}`, apiKeyEncrypted: 'x', recognition: true, speech: true, models: [] } });
    const state = () => prisma.voiceProvider.findUniqueOrThrow({ where: { id: made.id }, select: { downSince: true, downPart: true, downEachSince: true } });
    await reportVoiceKeyCall(made.id, 'recognition', { ok: false, status: 404 });
    for (let n = 0; n < 2; n += 1) await reportVoiceKeyCall(made.id, 'speech', { ok: false, status: 503 });
    const both = await state();
    expect(both.downPart).toBeNull();
    expect(both.downEachSince).toEqual(both.downSince);
    await Promise.all([reportVoiceKeyCall(made.id, 'recognition', { ok: true }), reportVoiceKeyCall(made.id, 'speech', { ok: true })]);
    expect(await state()).toEqual({ downSince: null, downPart: null, downEachSince: null });
    await prisma.voiceProvider.delete({ where: { id: made.id } });
  });

  it.each([
    ['busy', { ok: false, reason: 'busy', status: 429, message: 'busy' }],
    ['failing on the other route', { ok: false, reason: 'unreachable', status: 503, viaResponses: true, message: 'no' }],
  ])('a marked model that is %s does not undo what the others said about credit', async (_what, answer) => {
    const key = await listedKey('sara', ['gpt-x'], () => broke);
    for (const model of ['a', 'b', 'c', 'd', 'mine']) await brickOn(key.providerId, model);
    await markModels(await key.read(), { refused: ['mine'] });
    (probeChat as jest.Mock).mockImplementation(async ({ model }: { model: string }) => (model === 'mine' ? answer : broke));
    await checkAndRecord(await key.read(), { afterReply: true });
    expect(await key.read()).toMatchObject({ downReason: 'credit' });
  });

  it.each([
    ['said no credit', broke],
    ['said gone again', gone],
  ])('a busy model list leaves a missing model that then %s undecided', async (_what, again) => {
    const key = await listedKey('sara', ['gpt-x'], () => again);
    const botId = await brickOn(key.providerId, 'mine');
    (probeModels as jest.Mock).mockResolvedValue({ ok: false, reason: 'busy', message: 'busy' });
    await recordReply(key.providerId, { ok: false, status: 404 }, botId, undefined, undefined, { sentModel: 'mine' });
    expect(await key.read()).toMatchObject({ downSince: null });
  });

  it('a late timeout from a model already marked says nothing about the key', async () => {
    const key = await listedKey('sara', ['gpt-x', 'mine'], () => ok);
    const botId = await brickOn(key.providerId, 'mine');
    await markModels(await key.read(), { refused: ['mine'] });
    (probeModels as jest.Mock).mockResolvedValue({ ok: false, reason: 'busy', message: 'busy' });
    for (let n = 0; n < 3; n += 1) await recordReply(key.providerId, { ok: false }, botId, undefined, undefined, { sentModel: 'mine' });
    expect(await key.read()).toMatchObject({ downSince: null, failedReplies: 0 });
  });

  it('asks and marks nothing on a report naming a model the Brick can’t be served on the key', async () => {
    const key = await listedKey('sara', ['gpt-x', 'other'], () => gone);
    const botId = await brickOn(key.providerId, 'mine');
    (probeChat as jest.Mock).mockClear();
    for (const status of [402, 403, 404, 503, 503]) await recordReply(key.providerId, { ok: false, status }, botId, undefined, undefined, { sentModel: 'other' });
    expect(probeChat).not.toHaveBeenCalled();
    expect(await key.marks()).toEqual([]);
    expect(await key.read()).toMatchObject({ downSince: null, failedReplies: 0, refusedInARow: 0 });
  });

  it('stops waiting for the model list when the person’s wait is over', async () => {
    const key = await listedKey('sara', ['gpt-x'], () => ok);
    (probeModels as jest.Mock).mockImplementation(() => new Promise(() => undefined));
    expect(await checkKey(await key.read(), { until: Date.now() + 50 })).toMatchObject({ ok: false, busy: true });
    expect(await key.read()).toMatchObject({ downSince: null });
  });

  it('a voice job that stays Down keeps its own reason', async () => {
    const sara = await person('sara');
    const made = await prisma.voiceProvider.create({ data: { ownerId: sara.id, adapter: 'elevenlabs', name: `Voice reasons ${tag}`, apiKeyEncrypted: 'x', recognition: true, speech: true, models: [] } });
    const state = () => prisma.voiceProvider.findUniqueOrThrow({ where: { id: made.id }, select: { downPart: true, downReason: true } });
    await reportVoiceKeyCall(made.id, 'recognition', { ok: false, status: 404 });
    for (let n = 0; n < 5; n += 1) await reportVoiceKeyCall(made.id, 'speech', { ok: false, status: 402 });
    expect(await state()).toEqual({ downPart: null, downReason: 'credit' });
    await reportVoiceKeyCall(made.id, 'speech', { ok: true });
    expect(await state()).toEqual({ downPart: 'recognition', downReason: 'model' });
    await prisma.voiceProvider.delete({ where: { id: made.id } });
  });
});
