import { prisma } from '@/lib/db';
import { LESSONS, SCHOOL, lessonById, type Lesson, type LessonUse, type Words } from '@/lib/brick-lessons/catalogue';
import { goalsRoom } from '@/lib/brick-items';
import { UNIVERSE_AI_REF } from '@/lib/universe-ai';

/**
 * Brick schools (approved item 43). A lesson is taken only after a yes: the owner presses Learn, or the owner set this Brick to take
 * lessons by itself (the setting starts at ask). The bot server runs the same ten made-up questions without the lesson and with it, on
 * the Brick's own AI, so the test counts as that AI's usage like a goal does. The marker here scores both, and the lesson is kept only
 * when the score went up.
 */

export const LESSONS_BY = ['ask', 'itself'] as const;
export type LessonsBy = (typeof LESSONS_BY)[number];
export type LessonStatus = 'offered' | 'wanted' | 'testing' | 'kept' | 'not_kept' | 'forgotten' | 'failed';

/** A test is run again from the start when its server went away; after this long with no answer it is handed out again. */
const LEASE_MS = 20 * 60_000;
/** Before a test that could not run (its AI is resting, or no usage is left) is tried again. */
const WAIT_MS = 30 * 60_000;
/** A message that could not be said is offered again after this. */
const TELL_AGAIN_MS = 5 * 60_000;
/** How many times a test that breaks is started again. */
const MAX_TRIES = 3;
const ANSWER_CHARS = 600;

export interface LessonCard {
  id: string;
  title: Words;
  school: Words;
  status: LessonStatus | 'new';
  before: number | null;
  after: number | null;
  total: number;
}

const cardOf = (lesson: Lesson, row?: { status: string; before: number | null; after: number | null }): LessonCard => ({
  id: lesson.id,
  title: lesson.title,
  school: SCHOOL,
  status: (row?.status as LessonStatus | undefined) ?? 'new',
  before: row?.before ?? null,
  after: row?.after ?? null,
  total: lesson.questions.length,
});

/** The Skills group on the Brick's page. */
export async function lessonsOf(botId: string): Promise<{ by: LessonsBy; lessons: LessonCard[] }> {
  const [bot, rows] = await Promise.all([
    prisma.bot.findUniqueOrThrow({ where: { id: botId }, select: { lessonsBy: true } }),
    prisma.brickLesson.findMany({ where: { botId } }),
  ]);
  return {
    by: bot.lessonsBy === 'itself' ? 'itself' : 'ask',
    lessons: LESSONS.map((lesson) => cardOf(lesson, rows.find((row) => row.lessonId === lesson.id))),
  };
}

export async function setLessonsBy(botId: string, by: LessonsBy): Promise<void> {
  await prisma.bot.update({ where: { id: botId }, data: { lessonsBy: by } });
}

/** The owner's yes. A test already running or a lesson already kept is left as it is. */
export async function learn(botId: string, lessonId: string): Promise<boolean> {
  if (!lessonById(lessonId)) return false;
  // `createdAt` names this taking of the lesson, so its result is its own message
  const fresh = { status: 'wanted', before: null, after: null, attempts: 0, claimedUntil: null, toldAt: null, createdAt: new Date() };
  const row = await prisma.brickLesson.upsert({
    where: { botId_lessonId: { botId, lessonId } },
    create: { botId, lessonId, ...fresh },
    update: {},
  });
  if (['offered', 'not_kept', 'forgotten', 'failed'].includes(row.status)) {
    await prisma.brickLesson.update({ where: { botId_lessonId: { botId, lessonId } }, data: { ...fresh, results: [] } });
  }
  return true;
}

/** Forget it: the Brick is no longer told the lesson, and its test answers go. The row stays, so it is not taken again by itself. */
export async function forget(botId: string, lessonId: string): Promise<boolean> {
  const { count } = await prisma.brickLesson.updateMany({
    where: { botId, lessonId },
    data: { status: 'forgotten', before: null, after: null, results: [], claimedUntil: null },
  });
  return count > 0;
}

export interface TestQuestion {
  id: number;
  ask: string;
  before: { right: boolean; answer: string };
  after: { right: boolean; answer: string };
}

/** "The test": every question with what was answered before and after. Misses are shown too. */
export async function testOf(botId: string, lessonId: string): Promise<{ lesson: LessonCard; questions: TestQuestion[] } | null> {
  const lesson = lessonById(lessonId);
  const row = lesson ? await prisma.brickLesson.findUnique({ where: { botId_lessonId: { botId, lessonId } } }) : null;
  if (!lesson || !row || (row.status !== 'kept' && row.status !== 'not_kept')) return null;
  return { lesson: cardOf(lesson, row), questions: (Array.isArray(row.results) ? row.results : []) as unknown as TestQuestion[] };
}

export interface KeptLesson {
  id: string;
  school: Words;
  use: LessonUse;
  text: string;
}

/** What the bot server tells a Brick: the lessons it kept. */
export async function keptLessons(botIds: string[]): Promise<Map<string, KeptLesson[]>> {
  const rows = botIds.length
    ? await prisma.brickLesson.findMany({ where: { botId: { in: botIds }, status: 'kept' }, orderBy: { createdAt: 'asc' } })
    : [];
  const byBot = new Map<string, KeptLesson[]>();
  for (const row of rows) {
    const lesson = lessonById(row.lessonId);
    if (lesson) byBot.set(row.botId, [...(byBot.get(row.botId) ?? []), { id: lesson.id, school: SCHOOL, use: lesson.use, text: lesson.text }]);
  }
  return byBot;
}

/** A person's own Brick that is on: the only kind that takes a lesson. */
const LIVE_BRICK = { roomId: null, deletedAt: null, enabled: true, ownerId: { not: null } } as const;

export interface LessonWork {
  botId: string;
  lessonId: string;
  /** Names this hand-out: an answer for an older one is refused. */
  lease: string;
  userId: string;
  text: string;
  questions: { id: number; ask: string; page?: string }[];
}

export interface LessonTell {
  botId: string;
  lessonId: string;
  matrixUserId: string;
  /** Names this taking of the lesson, so the same result is never said twice and a new one always is. */
  key: number;
  title: Words;
  school: Words;
  status: 'kept' | 'not_kept' | 'failed';
  before: number | null;
  after: number | null;
  total: number;
}

/** Bricks set to take lessons by themselves get their next one asked for, one at a time. */
async function askForOwnAccord(): Promise<void> {
  const bot = await prisma.bot.findFirst({
    where: {
      ...LIVE_BRICK,
      lessonsBy: 'itself',
      brickLessons: { none: { status: { in: ['wanted', 'testing'] } } },
      OR: LESSONS.map((lesson) => ({ brickLessons: { none: { lessonId: lesson.id, status: { not: 'offered' } } } })),
    },
    select: { id: true, brickLessons: { select: { lessonId: true, status: true } } },
  });
  const next = bot && LESSONS.find((lesson) => !bot.brickLessons.some((row) => row.lessonId === lesson.id && row.status !== 'offered'));
  if (bot && next) await learn(bot.id, next.id);
}

/** Whether this Brick's AI may be used now: one on Universe AI keeps to the share of usage goals and tasks have. */
async function mayUse(bot: { ownerId: string | null; aiProviderRef: string | null }, now: Date): Promise<boolean> {
  if (!bot.ownerId || !bot.aiProviderRef) return false;
  return bot.aiProviderRef !== UNIVERSE_AI_REF || (await goalsRoom(bot.ownerId, now)).ok;
}

async function claimTest(now: Date): Promise<LessonWork | null> {
  const due = await prisma.brickLesson.findMany({
    where: {
      status: { in: ['wanted', 'testing'] },
      OR: [{ claimedUntil: null }, { claimedUntil: { lte: now } }],
      bot: LIVE_BRICK,
    },
    orderBy: { updatedAt: 'asc' },
    take: 10,
    include: { bot: { select: { ownerId: true, aiProviderRef: true, owner: { select: { uuid: true } } } } },
  });
  for (const row of due) {
    const key = { botId_lessonId: { botId: row.botId, lessonId: row.lessonId } };
    const lesson = lessonById(row.lessonId);
    if (!lesson || row.attempts >= MAX_TRIES) {
      await prisma.brickLesson.update({ where: key, data: { status: 'failed', claimedUntil: null, toldAt: null } });
      continue;
    }
    if (!(await mayUse(row.bot, now))) {
      await prisma.brickLesson.update({ where: key, data: { status: 'wanted', claimedUntil: new Date(now.getTime() + WAIT_MS) } });
      continue;
    }
    const lease = new Date(now.getTime() + LEASE_MS);
    // Two servers asking at once: only the one whose write finds the row as it was read takes it
    const { count } = await prisma.brickLesson.updateMany({
      where: { botId: row.botId, lessonId: row.lessonId, status: row.status, claimedUntil: row.claimedUntil },
      data: { status: 'testing', claimedUntil: lease, attempts: { increment: 1 } },
    });
    if (!count) continue;
    return {
      botId: row.botId,
      lessonId: row.lessonId,
      lease: lease.toISOString(),
      userId: row.bot.owner!.uuid,
      text: lesson.text,
      questions: lesson.questions.map(({ id, ask, page }) => ({ id, ask, ...(page ? { page } : {}) })),
    };
  }
  return null;
}

async function claimTells(now: Date): Promise<LessonTell[]> {
  const rows = await prisma.brickLesson.findMany({
    where: {
      status: { in: ['kept', 'not_kept', 'failed'] },
      toldAt: null,
      OR: [{ claimedUntil: null }, { claimedUntil: { lte: now } }],
      bot: LIVE_BRICK,
    },
    orderBy: { updatedAt: 'asc' },
    take: 10,
    include: { bot: { select: { owner: { select: { matrixChatId: true } } } } },
  });
  const tells: LessonTell[] = [];
  for (const row of rows) {
    const lesson = lessonById(row.lessonId);
    const matrixUserId = row.bot.owner?.matrixChatId;
    // Someone with no chat yet hears nothing; the Brick's page shows it
    if (!lesson || !matrixUserId) continue;
    await prisma.brickLesson.update({
      where: { botId_lessonId: { botId: row.botId, lessonId: row.lessonId } },
      data: { claimedUntil: new Date(now.getTime() + TELL_AGAIN_MS) },
    });
    tells.push({ botId: row.botId, lessonId: row.lessonId, matrixUserId, key: row.createdAt.getTime(), title: lesson.title, school: SCHOOL, status: row.status as LessonTell['status'], before: row.before, after: row.after, total: lesson.questions.length });
  }
  return tells;
}

/** What the bot server does now: at most one test to run, and the results still to be said. */
export async function claimLessonWork(now: Date = new Date()): Promise<{ work: LessonWork | null; tell: LessonTell[] }> {
  await askForOwnAccord();
  const work = await claimTest(now);
  return { work, tell: await claimTells(now) };
}

const held = (botId: string, lessonId: string, lease: string) => ({ botId, lessonId, status: 'testing', claimedUntil: new Date(lease) });

/** Asked before each model call: a test whose lesson was forgotten, whose Brick was switched off or whose usage ran out stops. */
export async function mayGoOn(botId: string, lessonId: string, lease: string, now: Date = new Date()): Promise<boolean> {
  const row = await prisma.brickLesson.findFirst({
    where: { ...held(botId, lessonId, lease), bot: LIVE_BRICK },
    select: { bot: { select: { ownerId: true, aiProviderRef: true } } },
  });
  return !!row && (await mayUse(row.bot, now));
}

/** A test that did not finish: it waits, and is started again from the first question. */
export async function putBack(botId: string, lessonId: string, lease: string, broke: boolean, now: Date = new Date()): Promise<void> {
  await prisma.brickLesson.updateMany({
    where: held(botId, lessonId, lease),
    // Only a test that broke counts as a try: an AI that is resting or out of usage is waited for
    data: { status: 'wanted', claimedUntil: new Date(now.getTime() + WAIT_MS), ...(broke ? {} : { attempts: { decrement: 1 } }) },
  });
}

/** Marks both rounds and keeps the lesson only if the score went up. */
export async function takeAnswers(
  botId: string,
  lessonId: string,
  lease: string,
  answers: { before: { id: number; answer: string }[]; after: { id: number; answer: string }[] },
): Promise<boolean> {
  const lesson = lessonById(lessonId);
  if (!lesson) return false;
  const mark = (round: { id: number; answer: string }[], question: Lesson['questions'][number]) => {
    const answer = round.find((one) => one.id === question.id)?.answer ?? '';
    return { right: question.right(answer), answer: answer.slice(0, ANSWER_CHARS) };
  };
  const questions: TestQuestion[] = lesson.questions.map((question) => ({
    id: question.id,
    ask: question.ask,
    before: mark(answers.before, question),
    after: mark(answers.after, question),
  }));
  const before = questions.filter((one) => one.before.right).length;
  const after = questions.filter((one) => one.after.right).length;
  const { count } = await prisma.brickLesson.updateMany({
    where: held(botId, lessonId, lease),
    data: { status: after > before ? 'kept' : 'not_kept', before, after, results: questions as unknown as object[], claimedUntil: null, toldAt: null },
  });
  return count > 0;
}

export async function told(botId: string, lessonId: string): Promise<void> {
  await prisma.brickLesson.updateMany({ where: { botId, lessonId, toldAt: null }, data: { toldAt: new Date(), claimedUntil: null } });
}

/**
 * A reply did something a lesson is about: the one time the Brick offers that lesson in its owner's chat. Only for its owner, only
 * while the Brick is set to ask, and never twice.
 */
export async function offerFor(botId: string, userUuid: string, used: LessonUse[]): Promise<{ id: string; title: Words; school: Words } | null> {
  const bot = await prisma.bot.findFirst({
    where: { id: botId, ...LIVE_BRICK, lessonsBy: 'ask', owner: { uuid: userUuid } },
    select: { brickLessons: { select: { lessonId: true } } },
  });
  const lesson = bot && LESSONS.find((one) => used.includes(one.use) && !bot.brickLessons.some((row) => row.lessonId === one.id));
  if (!lesson) return null;
  const { count } = await prisma.brickLesson.createMany({ data: [{ botId, lessonId: lesson.id, status: 'offered' }], skipDuplicates: true });
  return count ? { id: lesson.id, title: lesson.title, school: SCHOOL } : null;
}
