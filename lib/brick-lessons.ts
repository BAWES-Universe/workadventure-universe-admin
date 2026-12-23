import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { LESSONS, SCHOOL, lessonById, type Lesson, type LessonUse, type Words } from '@/lib/brick-lessons/catalogue';
import { goalsRoom } from '@/lib/brick-items';
import { UNIVERSE_AI_REF } from '@/lib/universe-ai';
import { ownAiState } from '@/lib/bot-ai-credentials';
import { windowStart } from '@/lib/reply-limits';
import { getUniverseAiReplyLimits } from '@/lib/bot-limits';

/**
 * Brick schools (approved item 43). A lesson is taken only after a yes: the owner presses Learn, or the owner set this Brick to take
 * lessons by itself (the setting starts at ask). The bot server runs the same ten made-up questions without the lesson and with it, on
 * the Brick's own AI, so the test counts as that AI's usage like a goal does. Each answer is saved as it comes, so a test that waits for
 * usage carries on where it stopped. The marker here scores both rounds, and the lesson is kept only when the score went up.
 */

export const LESSONS_BY = ['ask', 'itself'] as const;
export type LessonsBy = (typeof LESSONS_BY)[number];
export type LessonStatus = 'offered' | 'wanted' | 'testing' | 'kept' | 'not_kept' | 'forgotten' | 'failed';

/** A test whose server went away is handed out again after this long with no word from it; each word from it starts the time again. */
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
  /** A lesson that was asked for and waits for its owner's usage for goals and tasks to be back. */
  waiting?: boolean;
  /** A lesson that was asked for and waits for the Brick's AI (its key is down, say): no test is being taken. */
  aiWaiting?: boolean;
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

const open = (status: string) => status === 'wanted' || status === 'testing';

/** The Skills group on the Brick's page. */
export async function lessonsOf(botId: string, now: Date = new Date()): Promise<{ by: LessonsBy; lessons: LessonCard[] }> {
  const [bot, rows] = await Promise.all([
    prisma.bot.findUniqueOrThrow({ where: { id: botId }, select: { lessonsBy: true, ownerId: true, aiProviderRef: true } }),
    prisma.brickLesson.findMany({ where: { botId } }),
  ]);
  const pending = rows.some((row) => open(row.status)) && !!bot.ownerId;
  const aiWaiting = pending && (await ownAiState(botId)) !== 'ready';
  const waiting = pending && !aiWaiting && !(await mayUse(bot, now));
  return {
    by: bot.lessonsBy === 'itself' ? 'itself' : 'ask',
    lessons: LESSONS.map((lesson) => {
      const card = cardOf(lesson, rows.find((row) => row.lessonId === lesson.id));
      if (!open(card.status)) return card;
      return { ...card, ...(waiting ? { waiting } : {}), ...(aiWaiting ? { aiWaiting } : {}) };
    }),
  };
}

/** A lesson the Brick asked for by itself and that is not finished goes back to "can learn next": nothing runs without a yes. */
const UNASKED = { status: 'offered', askedBy: null, lease: null, claimedUntil: null, attempts: 0, results: [] as object[] };

export async function setLessonsBy(botId: string, by: LessonsBy): Promise<void> {
  await prisma.$transaction([
    prisma.bot.update({ where: { id: botId }, data: { lessonsBy: by } }),
    ...(by === 'ask' ? [prisma.brickLesson.updateMany({ where: { botId, askedBy: 'itself', status: { in: ['wanted', 'testing'] } }, data: UNASKED })] : []),
  ]);
}

/** The owner's yes (or the Brick's own, when it is set to learn by itself). A test already running or a lesson already kept is left as it is. */
export async function learn(botId: string, lessonId: string, askedBy: 'owner' | 'itself' = 'owner'): Promise<boolean> {
  if (!lessonById(lessonId)) return false;
  // `createdAt` names this taking of the lesson, so its result is its own message
  const fresh = { status: 'wanted', askedBy, before: null, after: null, attempts: 0, lease: null, claimedUntil: null, toldAt: null, createdAt: new Date() };
  const row = await prisma.brickLesson.upsert({
    where: { botId_lessonId: { botId, lessonId } },
    create: { botId, lessonId, ...fresh },
    update: {},
  });
  // By itself the Brick only asks for what was never taken: a lesson its owner forgot stays forgotten
  if ((askedBy === 'itself' ? ['offered'] : ['offered', 'not_kept', 'forgotten', 'failed']).includes(row.status)) {
    await prisma.brickLesson.updateMany({ where: { botId, lessonId, status: row.status }, data: { ...fresh, results: [] } });
  } else if (askedBy === 'owner' && open(row.status)) {
    // Now it is the owner's own ask: switching back to "Ask me first" does not take it away
    await prisma.brickLesson.update({ where: { botId_lessonId: { botId, lessonId } }, data: { askedBy } });
  }
  return true;
}

/** Forget it: the Brick is no longer told the lesson, and its test answers go. The row stays, so it is not taken again by itself. */
export async function forget(botId: string, lessonId: string): Promise<boolean> {
  const { count } = await prisma.brickLesson.updateMany({
    where: { botId, lessonId },
    data: { status: 'forgotten', before: null, after: null, results: [], lease: null, claimedUntil: null },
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
  /** The questions of each round already answered and saved: they are not asked again. */
  done: Record<Round, number[]>;
}

export type Round = 'before' | 'after';

/** What `results` holds while a test is unfinished: the answers so far, the AI that gave them and the number of that choice of AI and model. */
interface SoFar {
  ai: string;
  rev: number;
  before: { id: number; answer: string }[];
  after: { id: number; answer: string }[];
}

/** The answers saved so far. Answers from another AI or model are not carried over: both rounds are compared on the same one. */
function soFar(results: unknown, ai: string, rev: number): SoFar {
  const saved = results as Partial<SoFar> | null;
  return saved && saved.ai === ai && saved.rev === rev && Array.isArray(saved.before) && Array.isArray(saved.after) ? (saved as SoFar) : { ai, rev, before: [], after: [] };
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
  if (bot && next) await learn(bot.id, next.id, 'itself');
}

/** Whether this Brick's AI may be used now: one on Universe AI keeps to the share of usage goals and tasks have. */
async function mayUse(bot: { ownerId: string | null; aiProviderRef: string | null }, now: Date): Promise<boolean> {
  if (!bot.ownerId || !bot.aiProviderRef) return false;
  return bot.aiProviderRef !== UNIVERSE_AI_REF || (await goalsRoom(bot.ownerId, now)).ok;
}

/**
 * A test on Universe AI is use of the owner's usage window like a goal: it starts the window when none is running, so every call is
 * counted in it and held against the share for goals and tasks.
 */
async function countFrom(bot: { ownerId: string | null; aiProviderRef: string | null }, now: Date): Promise<void> {
  if (bot.aiProviderRef === UNIVERSE_AI_REF) await windowStart(`ua:person:${bot.ownerId}`, (await getUniverseAiReplyLimits()).windowHours, now);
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
    include: { bot: { select: { ownerId: true, aiProviderRef: true, aiAssignmentRev: true, lessonsBy: true, owner: { select: { uuid: true } } } } },
  });
  for (const row of due) {
    // Every write here finds the row as it was read, so a Forget or a switch to "Ask me first" made meanwhile stands
    const asRead = { botId: row.botId, lessonId: row.lessonId, status: row.status, claimedUntil: row.claimedUntil };
    const lesson = lessonById(row.lessonId);
    // Asked for by the Brick as its owner switched back to "Ask me first": it does not run
    if (row.askedBy === 'itself' && row.bot.lessonsBy !== 'itself') {
      await prisma.brickLesson.updateMany({ where: { botId: row.botId, lessonId: row.lessonId, askedBy: 'itself', status: row.status }, data: UNASKED });
      continue;
    }
    if (!lesson || row.attempts >= MAX_TRIES) {
      await prisma.brickLesson.updateMany({ where: asRead, data: { status: 'failed', lease: null, claimedUntil: null, toldAt: null } });
      continue;
    }
    // Nor while its own AI is not what would answer, or its usage has no room: the test waits. An AI that waiting does not
    // bring back counts as a try each time, so after the usual ones the test fails and its owner is told
    const ai = await ownAiState(row.botId);
    if (ai !== 'ready' || !(await mayUse(row.bot, now))) {
      await prisma.brickLesson.updateMany({ where: asRead, data: { status: 'wanted', claimedUntil: new Date(now.getTime() + WAIT_MS), ...(ai === 'gone' ? { attempts: { increment: 1 } } : {}) } });
      continue;
    }
    const lease = randomUUID();
    const saved = soFar(row.results, row.bot.aiProviderRef!, row.bot.aiAssignmentRev);
    // Two servers asking at once: only one takes it
    const { count } = await prisma.brickLesson.updateMany({
      where: asRead,
      data: { status: 'testing', lease, claimedUntil: new Date(now.getTime() + LEASE_MS), attempts: { increment: 1 }, results: saved as unknown as object },
    });
    if (!count) continue;
    await countFrom(row.bot, now);
    return {
      botId: row.botId,
      lessonId: row.lessonId,
      lease,
      userId: row.bot.owner!.uuid,
      text: lesson.text,
      questions: lesson.questions.map(({ id, ask, page }) => ({ id, ask, ...(page ? { page } : {}) })),
      done: { before: saved.before.map((one) => one.id), after: saved.after.map((one) => one.id) },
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

const held = (botId: string, lessonId: string, lease: string) => ({ botId, lessonId, status: 'testing', lease });

/**
 * Asked before each model call: a test whose lesson was forgotten, whose Brick was switched off or given another AI or model, whose
 * AI cannot answer its owner (its key is down, say) or whose usage ran out stops. Both rounds are asked on one AI and model: another
 * one starts the test again, and a key that is down is waited for. A yes
 * holds the test for this server a while longer. A question already `begun` is finished without asking about usage again: stopping
 * in its middle would pay for calls and keep no answer (a question takes three calls at most).
 */
export async function mayGoOn(botId: string, lessonId: string, lease: string, begun = false, now: Date = new Date()): Promise<boolean> {
  const row = await prisma.brickLesson.findFirst({
    where: { ...held(botId, lessonId, lease), bot: LIVE_BRICK },
    select: { results: true, bot: { select: { ownerId: true, aiProviderRef: true, aiAssignmentRev: true } } },
  });
  const saved = row?.results as unknown as SoFar | undefined;
  if (!row || !saved || saved.ai !== row.bot.aiProviderRef || saved.rev !== row.bot.aiAssignmentRev) return false;
  if ((await ownAiState(botId)) !== 'ready' || !(begun || (await mayUse(row.bot, now)))) return false;
  const { count } = await prisma.brickLesson.updateMany({ where: held(botId, lessonId, lease), data: { claimedUntil: new Date(now.getTime() + LEASE_MS) } });
  if (count) await countFrom(row.bot, now);
  return count > 0;
}

/** A test that did not finish: it waits, and carries on from the answers saved. */
export async function putBack(botId: string, lessonId: string, lease: string, broke: boolean, now: Date = new Date()): Promise<void> {
  await prisma.brickLesson.updateMany({
    where: held(botId, lessonId, lease),
    // Only a test that broke counts as a try: an AI that is resting or out of usage is waited for
    data: { status: 'wanted', lease: null, claimedUntil: new Date(now.getTime() + WAIT_MS), ...(broke ? {} : { attempts: { decrement: 1 } }) },
  });
}

/** Saves one answer. With the last one, marks both rounds and keeps the lesson only if the score went up. */
export async function takeAnswer(
  botId: string,
  lessonId: string,
  lease: string,
  round: Round,
  id: number,
  answer: string,
  now: Date = new Date(),
): Promise<boolean> {
  const lesson = lessonById(lessonId);
  const row = lesson?.questions.some((question) => question.id === id)
    ? await prisma.brickLesson.findFirst({ where: held(botId, lessonId, lease), select: { results: true } })
    : null;
  if (!lesson || !row) return false;
  // Kept under the AI and choice the test was handed out on, which `mayGoOn` holds every call to
  const { ai, rev } = row.results as unknown as SoFar;
  const saved = soFar(row.results, ai, rev);
  saved[round] = [...saved[round].filter((one) => one.id !== id), { id, answer: answer.slice(0, ANSWER_CHARS) }];
  const complete = lesson.questions.every((question) => (['before', 'after'] as const).every((name) => saved[name].some((one) => one.id === question.id)));
  if (!complete) {
    const { count } = await prisma.brickLesson.updateMany({
      where: held(botId, lessonId, lease),
      // A saved answer is progress: only tests that break one after another, with nothing saved, run out of tries
      data: { results: saved as unknown as object, attempts: 1, claimedUntil: new Date(now.getTime() + LEASE_MS) },
    });
    return count > 0;
  }
  const mark = (name: Round, question: Lesson['questions'][number]) => {
    const said = saved[name].find((one) => one.id === question.id)!.answer;
    return { right: question.right(said), answer: said };
  };
  const questions: TestQuestion[] = lesson.questions.map((question) => ({
    id: question.id,
    ask: question.ask,
    before: mark('before', question),
    after: mark('after', question),
  }));
  const before = questions.filter((one) => one.before.right).length;
  const after = questions.filter((one) => one.after.right).length;
  const { count } = await prisma.brickLesson.updateMany({
    where: held(botId, lessonId, lease),
    data: { status: after > before ? 'kept' : 'not_kept', before, after, results: questions as unknown as object[], lease: null, claimedUntil: null, toldAt: null },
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
