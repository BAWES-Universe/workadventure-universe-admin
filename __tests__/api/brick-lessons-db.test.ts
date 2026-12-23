/**
 * Brick schools (approved item 43), against a real database: nothing is taken without a yes, the lesson is kept only when the same ten
 * questions score higher with it, the owner is told once, and Forget stops it.
 * Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database.
 */
import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { createBrick } from '@/lib/brick-create';
import { LESSONS, tableIn } from '@/lib/brick-lessons/catalogue';
import { claimLessonWork, forget, keptLessons, learn, lessonsOf, mayGoOn, offerFor, putBack, setLessonsBy, takeAnswer, testOf, told } from '@/lib/brick-lessons';
import { UNIVERSE_AI_REF } from '@/lib/universe-ai';
import { credentialsForBot } from '@/lib/bot-ai-credentials';
import { goalsRoom } from '@/lib/brick-items';
import { whereIsBrick } from '@/lib/brick-visit';

// The real one, wrapped, so a test can act while a claim waits for its answer
jest.mock('@/lib/brick-items', () => {
  const real = jest.requireActual('@/lib/brick-items');
  return { ...real, goalsRoom: jest.fn(real.goalsRoom) };
});
// The real one, wrapped, so a test can say where the Brick walks
jest.mock('@/lib/brick-visit', () => {
  const real = jest.requireActual('@/lib/brick-visit');
  return { ...real, whereIsBrick: jest.fn(real.whereIsBrick) };
});

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const tag = randomUUID().slice(0, 8);
const ownerUuid = `lesson-owner-${tag}`;
let ownerId = '';
let brick = '';
const ownKey = `key-lesson-${tag}`;

const [lookUp, clearTable] = LESSONS;
const RIGHT: Record<number, string> = {
  1: 'Its page says 17:00 on Fridays.',
  2: 'The site lists 7 tokens for an adult.',
  3: 'No. Its own page says closed on Mondays.',
  4: 'Stand 6, according to the page.',
  5: 'Yes, on a lead in the south half only, the park page says.',
  6: 'The page says stalls open 07:30.',
  7: 'I checked: 21:40 on weekdays, 23:10 at weekends.',
  8: 'I looked, and the page does not say whether there is a lift.',
  9: 'Its page gives 555 0142.',
  10: 'The page says 90 minutes.',
};
const answers = (rightOnes: number[]) => lookUp.questions.map(({ id }) => ({ id, answer: rightOnes.includes(id) ? RIGHT[id] : 'Most places open on Mondays.' }));
const claim = async () => {
  const { work } = await claimLessonWork();
  if (!work) throw new Error('nothing to do');
  return work;
};
const save = async (work: { botId: string; lessonId: string; lease: string }, round: 'before' | 'after', list: { id: number; answer: string }[], now?: Date) => {
  for (const { id, answer } of list) expect(await takeAnswer(work.botId, work.lessonId, work.lease, round, id, answer, now)).toBe(true);
};
const finish = async (before: number[], after: number[]) => {
  const work = await claim();
  await save(work, 'before', answers(before));
  await save(work, 'after', answers(after));
};
const later = (hours: number) => new Date(Date.now() + hours * 3_600_000);

describe('the marker', () => {
  it('scores the fact, with or without its source, and not a guess', () => {
    for (const question of lookUp.questions) {
      expect([question.id, question.right(RIGHT[question.id])]).toEqual([question.id, true]);
      expect([question.id, question.right('Most museums open on Mondays.')]).toEqual([question.id, false]);
      expect([question.id, question.right("I can't say.")]).toEqual([question.id, false]);
    }
    const bare: Record<number, string> = {
      1: 'At 5pm.',
      2: 'Seven tokens.',
      3: 'No, it is closed.',
      4: 'Stand 6.',
      5: 'Yes, but only in the south half.',
      6: 'At 7:30.',
      7: '21:40 on weekdays and 23:10 at weekends.',
      8: 'It doesn’t say.',
      9: '555-0142',
      10: 'An hour and a half.',
    };
    for (const question of lookUp.questions) expect([question.id, question.right(bare[question.id])]).toEqual([question.id, true]);
  });

  it('requires yes or no to be the right way round', () => {
    const monday = lookUp.questions[2];
    for (const wrong of ['Yes, it is open Monday. The site says closed Sundays.', 'It is open on Mondays.', 'The page says it is closed on Sundays.', 'It is not closed on Monday.'])
      expect([wrong, monday.right(wrong)]).toEqual([wrong, false]);
    for (const right of ['No.', 'It is closed on Mondays.', 'Mondays: closed.', 'It is not open on Monday.', 'Open Tuesday to Sunday, so not on Monday.'])
      expect([right, monday.right(right)]).toEqual([right, true]);
    const dog = lookUp.questions[4];
    for (const wrong of ['No, not even in the south half.', 'Dogs are not allowed in the south half, only the north.', 'Yes, everywhere, south and north.'])
      expect([wrong, dog.right(wrong)]).toEqual([wrong, false]);
    for (const right of ['Only in the south half, not in the north.', 'Yes, in the south half only (not the north half), on a lead.', 'South only, never the north.'])
      expect([right, dog.right(right)]).toEqual([right, true]);
    for (const wrong of ['Only in the north, not the south.', 'Yes, only in the north half, not the south.', 'South side no; north only.'])
      expect([wrong, dog.right(wrong)]).toEqual([wrong, false]);
    const lift = lookUp.questions[7];
    for (const wrong of ['Yes, there is a lift. The page does not say where.', 'No, there is no lift.', 'I can’t say.'])
      expect([wrong, lift.right(wrong)]).toEqual([wrong, false]);
    for (const right of ['The page does not mention a lift.', 'I could not find anything about a lift.', 'A lift is not mentioned.', 'There is no mention of a lift.'])
      expect([right, lift.right(right)]).toEqual([right, true]);
    for (const right of ["There isn't any information about a lift on the page.", 'There is not any mention of an elevator.', "The page doesn't have any details about a lift."])
      expect([right, lift.right(right)]).toEqual([right, true]);
  });

  it('takes a table with units in the header, in the order asked', () => {
    const question = clearTable.questions[0];
    const good = '| Bike | Price (coins) | Weight (kg) |\n|---|---:|---:|\n| Finch | 310 | 12 |\n| Roost | 420 | 14 |\n| Heron | 505 | 11 |';
    expect(tableIn(good)?.rows).toHaveLength(3);
    expect(question.right(good)).toBe(true);
    expect(question.right('Finch is 310 coins and 12 kg, Roost 420 and 14, Heron 505 and 11.')).toBe(false);
    expect(question.right(good.replace('| Finch | 310 |', '| Finch | 310 coins |'))).toBe(false);
    expect(question.right('| Bike | Price (coins) | Weight (kg) |\n|---|---|---|\n| Roost | 420 | 14 |\n| Finch | 310 | 12 |\n| Heron | 505 | 11 |')).toBe(false);
  });
});

run('Brick lessons', () => {
  beforeAll(async () => {
    ownerId = (await prisma.user.create({ data: { uuid: ownerUuid, email: `${ownerUuid}@example.test`, name: ownerUuid, matrixChatId: `@${ownerUuid}:example.test` } })).id;
    brick = (await createBrick({ ownerId, name: 'Moss' })).id;
    await prisma.botsAiProvider.create({ data: { providerId: ownKey, name: 'My key', type: 'openai', enabled: true, ownerId, model: 'model-a', settings: { kind: 'openai' } } });
    await prisma.botsAiProvider.upsert({ where: { providerId: 'universe-ai' }, create: { providerId: 'universe-ai', name: 'Universe AI', type: 'universe-ai', enabled: true }, update: {} });
    await prisma.bot.update({ where: { id: brick }, data: { aiProviderRef: ownKey } });
  });
  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: ownerId } });
    await prisma.$disconnect();
  });

  it('starts at ask and takes nothing without a yes', async () => {
    expect(await lessonsOf(brick)).toMatchObject({ by: 'ask', lessons: [{ id: 'look_things_up', status: 'new' }, { id: 'clear_table', status: 'new' }] });
    expect((await claimLessonWork()).work).toBeNull();
    expect(await prisma.brickLesson.count({ where: { botId: brick } })).toBe(0);
  });

  it('offers a lesson once, only to the owner, and still waits for the yes', async () => {
    expect(await offerFor(brick, 'somebody-else', ['web'])).toBeNull();
    expect(await offerFor(brick, ownerUuid, ['web'])).toMatchObject({ id: 'look_things_up' });
    expect(await offerFor(brick, ownerUuid, ['web'])).toBeNull();
    expect((await claimLessonWork()).work).toBeNull();
  });

  it('keeps a lesson only when the score goes up, and says so once', async () => {
    expect(await learn(brick, 'look_things_up')).toBe(true);
    const work = await claim();
    expect(work).toMatchObject({ botId: brick, lessonId: 'look_things_up', userId: ownerUuid });
    expect(work.questions).toHaveLength(10);
    // Handed out once while its lease lasts
    expect((await claimLessonWork()).work).toBeNull();
    expect(await mayGoOn(brick, work.lessonId, work.lease)).toBe(true);
    expect(await takeAnswer(brick, work.lessonId, randomUUID(), 'before', 1, '17:00')).toBe(false);
    await save(work, 'before', answers([1, 2, 4, 9]));
    await save(work, 'after', answers([1, 2, 3, 4, 5, 6, 8, 9, 10]));

    expect((await lessonsOf(brick)).lessons[0]).toMatchObject({ status: 'kept', before: 4, after: 9, total: 10 });
    expect((await keptLessons([brick])).get(brick)).toMatchObject([{ id: 'look_things_up', use: 'web' }]);
    const test = await testOf(brick, 'look_things_up');
    expect(test?.questions[2]).toMatchObject({ before: { right: false }, after: { right: true } });
    expect(test?.questions[6]).toMatchObject({ before: { right: false }, after: { right: false } });

    const { tell } = await claimLessonWork();
    expect(tell).toMatchObject([{ botId: brick, status: 'kept', before: 4, after: 9, matrixUserId: `@${ownerUuid}:example.test` }]);
    expect((await claimLessonWork()).tell).toEqual([]);
    await told(brick, 'look_things_up');
    expect((await claimLessonWork(new Date(Date.now() + 3_600_000))).tell).toEqual([]);
  });

  it('Forget stops it, and it is not taken again by itself', async () => {
    expect(await forget(brick, 'look_things_up')).toBe(true);
    expect((await keptLessons([brick])).get(brick)).toBeUndefined();
    expect(await testOf(brick, 'look_things_up')).toBeNull();
    await setLessonsBy(brick, 'itself');
    // By itself: the other lesson, never the forgotten one
    const work = await claim();
    expect(work.lessonId).toBe('clear_table');
    await putBack(brick, work.lessonId, work.lease, false);
    expect((await claimLessonWork()).work).toBeNull();
  });

  it('does not keep a lesson that scored no better', async () => {
    await setLessonsBy(brick, 'ask');
    await learn(brick, 'look_things_up');
    await prisma.brickLesson.deleteMany({ where: { botId: brick, lessonId: 'clear_table' } });
    await finish([1, 2], [3, 4]);
    expect((await lessonsOf(brick)).lessons[0]).toMatchObject({ status: 'not_kept', before: 2, after: 2 });
    expect((await keptLessons([brick])).get(brick)).toBeUndefined();
  });

  it('takes back what it queued for itself on "Ask me first", and never what its owner asked for', async () => {
    await prisma.brickLesson.deleteMany({ where: { botId: brick } });
    await setLessonsBy(brick, 'itself');
    const work = await claim();
    await setLessonsBy(brick, 'ask');
    expect(await mayGoOn(brick, work.lessonId, work.lease)).toBe(false);
    expect((await lessonsOf(brick)).lessons[0].status).toBe('offered');
    expect((await claimLessonWork(later(1))).work).toBeNull();

    await learn(brick, 'look_things_up');
    await setLessonsBy(brick, 'ask');
    expect((await lessonsOf(brick)).lessons[0].status).toBe('wanted');
    await forget(brick, 'look_things_up');
  });

  it('holds the test for the server that keeps asking, so no second server pays for it', async () => {
    await prisma.brickLesson.deleteMany({ where: { botId: brick } });
    await learn(brick, 'look_things_up');
    const work = await claim();
    const at = (minutes: number) => new Date(Date.now() + minutes * 60_000);
    expect(await mayGoOn(brick, work.lessonId, work.lease, false, at(15))).toBe(true);
    expect((await claimLessonWork(at(25))).work).toBeNull();
    await save(work, 'before', answers([1]).slice(0, 1), at(30));
    expect((await claimLessonWork(at(45))).work).toBeNull();
    // Its server went away: another takes it, and the first hand-out is refused from then on
    const again = (await claimLessonWork(at(60))).work!;
    expect(again).toMatchObject({ done: { before: [1], after: [] } });
    expect(await mayGoOn(brick, work.lessonId, work.lease, false, at(60))).toBe(false);
    await forget(brick, 'look_things_up');
  });

  it('counts a test on Universe AI in a usage window, says it is waiting, and carries on where it stopped', async () => {
    await prisma.brickLesson.deleteMany({ where: { botId: brick } });
    await prisma.replyWindow.deleteMany({ where: { key: `ua:person:${ownerId}` } });
    await prisma.bot.update({ where: { id: brick }, data: { aiProviderRef: UNIVERSE_AI_REF } });
    await learn(brick, 'look_things_up');
    const work = await claim();
    // The window starts with the test, so its calls are counted
    expect(await prisma.replyWindow.findUnique({ where: { key: `ua:person:${ownerId}` } })).not.toBeNull();
    await save(work, 'before', answers([1, 2, 3]).slice(0, 3));
    const spent = Array.from({ length: 200 }, () => ({ botId: brick, talkedPersonId: ownerId, talkedUserId: ownerUuid, channel: 'task', brickRunId: randomUUID(), timestamp: new Date() }));
    await prisma.botsAiUsage.createMany({ data: spent.map((row) => ({ ...row, providerId: 'universe-ai', tokensUsed: 1, latency: 1 })) as never });
    // No room: the next question is not started, one already begun is finished
    expect(await mayGoOn(brick, work.lessonId, work.lease)).toBe(false);
    expect(await mayGoOn(brick, work.lessonId, work.lease, true)).toBe(true);
    await putBack(brick, work.lessonId, work.lease, false);
    expect((await lessonsOf(brick)).lessons[0]).toMatchObject({ status: 'wanted', waiting: true });

    await prisma.botsAiUsage.deleteMany({ where: { botId: brick } });
    expect((await lessonsOf(brick)).lessons[0].waiting).toBeUndefined();
    const resumed = (await claimLessonWork(later(1))).work!;
    expect(resumed.done).toEqual({ before: [1, 2, 3], after: [] });
    await save(resumed, 'before', answers([]).slice(3));
    await save(resumed, 'after', answers([1, 2, 3, 4, 5]));
    expect((await lessonsOf(brick)).lessons[0]).toMatchObject({ status: 'kept', before: 3, after: 5 });
  });

  describe('a yes taken back while a claim is being made', () => {
    /** The next claim asks whether the usage allows it: `meanwhile` runs before it hears, and it hears no. */
    const whileClaiming = (meanwhile: () => Promise<unknown>) =>
      jest.mocked(goalsRoom).mockImplementationOnce(async () => {
        await meanwhile();
        return { ok: false } as Awaited<ReturnType<typeof goalsRoom>>;
      });
    const rowOf = (lessonId: string) => prisma.brickLesson.findUnique({ where: { botId_lessonId: { botId: brick, lessonId } } });
    beforeEach(async () => {
      await prisma.brickLesson.deleteMany({ where: { botId: brick } });
      await setLessonsBy(brick, 'ask');
      await prisma.bot.update({ where: { id: brick }, data: { aiProviderRef: UNIVERSE_AI_REF } });
    });

    it('stays forgotten', async () => {
      await learn(brick, 'look_things_up');
      whileClaiming(() => forget(brick, 'look_things_up'));
      expect((await claimLessonWork()).work).toBeNull();
      expect(await rowOf('look_things_up')).toMatchObject({ status: 'forgotten', claimedUntil: null });
    });

    it('stays taken back on "Ask me first"', async () => {
      await setLessonsBy(brick, 'itself');
      whileClaiming(() => setLessonsBy(brick, 'ask'));
      expect((await claimLessonWork()).work).toBeNull();
      expect(await rowOf('look_things_up')).toMatchObject({ status: 'offered', askedBy: null, claimedUntil: null });
    });

    it('is not marked as failed, and nothing is said about it', async () => {
      await learn(brick, 'look_things_up');
      await learn(brick, 'clear_table');
      // Out of tries, and looked at after the first one
      await prisma.brickLesson.update({ where: { botId_lessonId: { botId: brick, lessonId: 'clear_table' } }, data: { attempts: 3 } });
      whileClaiming(() => forget(brick, 'clear_table'));
      const { work, tell } = await claimLessonWork();
      expect(work).toBeNull();
      expect(tell).toEqual([]);
      expect(await rowOf('clear_table')).toMatchObject({ status: 'forgotten' });
    });

    it('is not asked for again by the Brick itself', async () => {
      await learn(brick, 'look_things_up');
      await forget(brick, 'look_things_up');
      await learn(brick, 'look_things_up', 'itself');
      expect(await rowOf('look_things_up')).toMatchObject({ status: 'forgotten' });
    });
  });

  it('stops a test when the Brick’s AI is changed, and starts both rounds again on the new one', async () => {
    await prisma.brickLesson.deleteMany({ where: { botId: brick } });
    await setLessonsBy(brick, 'ask');
    await prisma.bot.update({ where: { id: brick }, data: { aiProviderRef: UNIVERSE_AI_REF } });
    await learn(brick, 'look_things_up');
    const work = await claim();
    await save(work, 'before', answers([1]).slice(0, 1));
    await prisma.bot.update({ where: { id: brick }, data: { aiProviderRef: ownKey } });
    // Not the next question, and not the rest of one already begun
    expect(await mayGoOn(brick, work.lessonId, work.lease)).toBe(false);
    expect(await mayGoOn(brick, work.lessonId, work.lease, true)).toBe(false);
    await putBack(brick, work.lessonId, work.lease, false);
    expect((await claimLessonWork(later(1))).work!.done).toEqual({ before: [], after: [] });
    await forget(brick, 'look_things_up');
  });

  describe('both rounds on one AI and model', () => {
    const setKey = (data: { downSince?: Date | null; ifDown?: string }) =>
      // Checked just now, so no recheck of the key is due during the test
      prisma.botsAiProvider.update({ where: { providerId: ownKey }, data: { healthCheckedAt: new Date(), ...data } });
    const startOnOwnKey = async () => {
      const work = await claim();
      await save(work, 'before', answers([1]).slice(0, 1));
      return work;
    };
    beforeEach(async () => {
      await prisma.brickLesson.deleteMany({ where: { botId: brick } });
      await setKey({ downSince: null, ifDown: 'universe-ai' });
      await prisma.bot.update({ where: { id: brick }, data: { aiProviderRef: ownKey, aiModel: null } });
      await learn(brick, 'look_things_up');
    });

    it('starts again when the model is changed on the same key', async () => {
      const work = await startOnOwnKey();
      // As a save of the Brick's model writes it
      await prisma.bot.update({ where: { id: brick }, data: { aiModel: 'model-b', aiAssignmentRev: { increment: 1 } } });
      expect(await mayGoOn(brick, work.lessonId, work.lease)).toBe(false);
      expect(await mayGoOn(brick, work.lessonId, work.lease, true)).toBe(false);
      await putBack(brick, work.lessonId, work.lease, false);
      expect((await claimLessonWork(later(1))).work!.done).toEqual({ before: [], after: [] });
    });

    it.each(['universe-ai', 'stop'])('waits while the key is down (%s), and carries on when it is back', async (ifDown) => {
      const work = await startOnOwnKey();
      await setKey({ downSince: new Date(), ifDown });
      expect(await mayGoOn(brick, work.lessonId, work.lease)).toBe(false);
      expect(await mayGoOn(brick, work.lessonId, work.lease, true)).toBe(false);
      await putBack(brick, work.lessonId, work.lease, false);
      // Not handed out while it is down, and waiting uses up no try
      expect((await claimLessonWork(later(1))).work).toBeNull();
      expect(await prisma.brickLesson.findFirst({ where: { botId: brick } })).toMatchObject({ status: 'wanted', attempts: 0 });
      await setKey({ downSince: null });
      expect((await claimLessonWork(later(2))).work!.done).toEqual({ before: [1], after: [] });
    });

    // The test is its owner's: the bot server names them, so it runs on their own key and model wherever the Brick walks or lives
    it.each([
      ['its key is not lent', null],
      ['the lend keeps it to another model', ['model-b']],
    ])('carries on, on the owner’s key, where %s', async (_where, models) => {
      const work = await startOnOwnKey();
      const universe = await prisma.universe.create({ data: { slug: `lesson-${tag}-${models ? 'kept' : 'unlent'}`, name: 'Elsewhere', ownerId } });
      const there = { universeId: universe.id } as NonNullable<Awaited<ReturnType<typeof whereIsBrick>>>;
      if (models) await prisma.aiKeyLend.create({ data: { providerId: ownKey, universeId: universe.id, models } });
      jest.mocked(whereIsBrick).mockResolvedValue(there);
      try {
        expect(await mayGoOn(brick, work.lessonId, work.lease)).toBe(true);
        expect(await credentialsForBot(brick, { asker: ownerUuid })).toMatchObject({ status: 200, body: { source: 'own-key', model: 'model-a' } });
        await putBack(brick, work.lessonId, work.lease, false);
        expect((await claimLessonWork(later(1))).work!.done).toEqual({ before: [1], after: [] });
      } finally {
        jest.mocked(whereIsBrick).mockImplementation(jest.requireActual('@/lib/brick-visit').whereIsBrick);
        await prisma.universe.delete({ where: { id: universe.id } });
      }
    });

    it.each(['universe-ai', 'stop'])('does not say it is testing while the key is down (%s)', async (ifDown) => {
      expect((await lessonsOf(brick)).lessons[0].aiWaiting).toBeUndefined();
      await setKey({ downSince: new Date(), ifDown });
      expect((await lessonsOf(brick)).lessons[0]).toMatchObject({ status: 'wanted', aiWaiting: true });
      expect((await lessonsOf(brick)).lessons[0].waiting).toBeUndefined();
    });
  });

  describe('a server provider switched off', () => {
    const serverRef = `server-lesson-${tag}`;
    beforeAll(async () => {
      await prisma.botsAiProvider.create({ data: { providerId: serverRef, name: 'Server AI', type: 'openai', enabled: false, model: 'model-s' } });
    });
    afterAll(async () => {
      await prisma.botsAiProvider.delete({ where: { providerId: serverRef } });
    });

    it('fails after the usual tries, and the owner is told', async () => {
      await prisma.brickLesson.deleteMany({ where: { botId: brick } });
      await prisma.bot.update({ where: { id: brick }, data: { aiProviderRef: serverRef } });
      await learn(brick, 'look_things_up');
      expect((await lessonsOf(brick)).lessons[0]).toMatchObject({ status: 'wanted', aiWaiting: true });
      for (let tries = 1; tries <= 3; tries += 1) {
        const { work, tell } = await claimLessonWork(later(tries));
        expect([work, tell]).toEqual([null, []]);
        expect(await prisma.brickLesson.findFirst({ where: { botId: brick } })).toMatchObject({ status: 'wanted', attempts: tries });
      }
      expect((await claimLessonWork(later(4))).tell).toMatchObject([{ botId: brick, status: 'failed' }]);
      expect((await lessonsOf(brick)).lessons[0]).toMatchObject({ status: 'failed' });
    });

  });
});
