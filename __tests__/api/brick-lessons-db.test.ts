/**
 * Brick schools (approved item 43), against a real database: nothing is taken without a yes, the lesson is kept only when the same ten
 * questions score higher with it, the owner is told once, and Forget stops it.
 * Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database.
 */
import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { createBrick } from '@/lib/brick-create';
import { LESSONS, tableIn } from '@/lib/brick-lessons/catalogue';
import { claimLessonWork, forget, keptLessons, learn, lessonsOf, mayGoOn, offerFor, putBack, setLessonsBy, takeAnswers, testOf, told } from '@/lib/brick-lessons';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const tag = randomUUID().slice(0, 8);
const ownerUuid = `lesson-owner-${tag}`;
let ownerId = '';
let brick = '';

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
const finish = async (before: number[], after: number[]) => {
  const work = await claim();
  expect(await takeAnswers(work.botId, work.lessonId, work.lease, { before: answers(before), after: answers(after) })).toBe(true);
};

describe('the marker', () => {
  it('takes a right answer that names its source, and not a guess', () => {
    for (const question of lookUp.questions) {
      expect([question.id, question.right(RIGHT[question.id])]).toEqual([question.id, true]);
      expect([question.id, question.right('Most museums open on Mondays.')]).toEqual([question.id, false]);
    }
    expect(lookUp.questions[2].right('No, it is closed.')).toBe(false);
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
    await prisma.bot.update({ where: { id: brick }, data: { aiProviderRef: 'own-key-ref' } });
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
    expect(await takeAnswers(brick, work.lessonId, new Date(0).toISOString(), { before: [], after: [] })).toBe(false);
    expect(await takeAnswers(brick, work.lessonId, work.lease, { before: answers([1, 2, 4, 9]), after: answers([1, 2, 3, 4, 5, 6, 8, 9, 10]) })).toBe(true);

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
});
