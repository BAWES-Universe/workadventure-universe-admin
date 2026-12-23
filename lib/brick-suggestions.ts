import { randomBytes, createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { decryptApiKey, encryptApiKey } from '@/lib/encryption';
import {
  NOTES_PER_BRICK_PER_DAY,
  NOTE_SELECT,
  SUGGESTION_CODE,
  TAKE_BACK_MS,
  TEXT_MAX,
  TITLE_MAX,
  cleanReportText,
  dayOf,
  emptyNote,
  personHash,
  plainReportText,
  type NoteContext,
  type ReportArea,
  type ReportState,
} from '@/lib/brick-reports';

/**
 * Suggestions (approved item 39): an idea a Brick passes on for someone, which they read before it goes.
 *
 * The bot server asks for a preview: the title, "what would change" and the person's exact words come back cleaned, with a sealed token,
 * and NOTHING is kept. Only when the person presses Send, with the text they see, is a case made of it: one of its own. Their exact words
 * go only when they ticked them. Their account is named only when they ticked "Remember this as mine": it is what lets them hear once when
 * it is live, and they can take it off again at any time. Unticked, the note still holds the Brick it came from and a one-way hash of who
 * was in the chat, as every note does. The team never sees who sent it.
 *
 * The token is the key: whoever holds it (the chat it is written in) can send, read and take back within 24 hours.
 */
export interface SuggestionDraft {
  title: string;
  change: string;
  words: string;
}

interface Sealed {
  t: 'suggestion';
  b: string;
  r: string;
  p: string | null;
  a: ReportArea;
  c: NoteContext | null;
}

const seal = (payload: Sealed) => encryptApiKey(JSON.stringify(payload));
function open(token: string): Sealed | null {
  try {
    const value = JSON.parse(decryptApiKey(token)) as Sealed;
    return value?.t === 'suggestion' && typeof value.b === 'string' && typeof value.r === 'string' ? value : null;
  } catch {
    return null;
  }
}

const cleaned = (draft: { title?: unknown; change?: unknown; words?: unknown }): SuggestionDraft => ({
  title: cleanReportText(draft.title, TITLE_MAX),
  change: cleanReportText(draft.change, TEXT_MAX),
  words: cleanReportText(draft.words, TEXT_MAX),
});

async function liveBrick(botId: string) {
  const bot = await prisma.bot.findUnique({ where: { id: botId }, select: { id: true, ownerId: true, deletedAt: true } });
  return bot?.ownerId && !bot.deletedAt ? bot : null;
}

export type PreviewOutcome = ({ shown: true; token: string } & SuggestionDraft) | { shown: false; reason: 'unknown_brick' | 'empty' | 'limit' };

/** What the person will be shown, cleaned. Keeps nothing. */
export async function previewSuggestion(
  input: { botId: string; ref: string; personKey: string | null; area: ReportArea; title: unknown; change: unknown; words?: unknown; context?: NoteContext | null },
  now: Date = new Date(),
): Promise<PreviewOutcome> {
  if (!(await liveBrick(input.botId))) return { shown: false, reason: 'unknown_brick' };
  const draft = cleaned(input);
  if (!draft.title || !draft.change) return { shown: false, reason: 'empty' };
  if ((await prisma.brickReportNote.count({ where: { botId: input.botId, day: dayOf(now) } })) >= NOTES_PER_BRICK_PER_DAY) return { shown: false, reason: 'limit' };
  const token = seal({ t: 'suggestion', b: input.botId, r: input.ref, p: input.personKey, a: input.area, c: input.context ?? null });
  return { shown: true, token, ...draft };
}

export interface SuggestionStatus {
  state: 'unsent' | 'sent' | 'taken_back' | 'not_found';
  title: string;
  change: string;
  words: string;
  /** Remembered as the asker's own, and then what takes that back. */
  mine: boolean;
  id?: string;
  /** Whether the person asking can be remembered: signed in, and the one the Brick drafted it with. */
  canRemember: boolean;
  canTakeBack: boolean;
  progress: ReportState | null;
}

const EMPTY = { title: '', change: '', words: '', mine: false, canTakeBack: false, progress: null };

const keptNote = (sealed: Sealed) =>
  prisma.brickReportNote.findUnique({
    where: { botId_ref: { botId: sealed.b, ref: sealed.r } },
    select: { ...NOTE_SELECT, suggester: true, problem: { select: { title: true, detail: true, state: true } } },
  });

const isTheirs = (sealed: Sealed, userUuid: string | null) => !!userUuid && sealed.p === `person:${userUuid}`;

export async function suggestionStatus(token: string, userUuid: string | null, now: Date = new Date()): Promise<SuggestionStatus> {
  const sealed = open(token);
  if (!sealed) return { state: 'not_found', canRemember: false, ...EMPTY };
  const canRemember = isTheirs(sealed, userUuid);
  const row = await keptNote(sealed);
  if (!row) return { state: 'unsent', canRemember, ...EMPTY };
  if (row.takenBackAt || !row.problem) return { state: 'taken_back', canRemember, ...EMPTY };
  return {
    state: 'sent',
    title: row.problem.title,
    change: row.problem.detail,
    words: row.words,
    mine: canRemember && row.suggester === userUuid,
    ...(canRemember && row.suggester === userUuid ? { id: row.id } : {}),
    canRemember,
    canTakeBack: now.getTime() - row.createdAt.getTime() <= TAKE_BACK_MS,
    progress: row.problem.state as ReportState,
  };
}

export type SendOutcome =
  | { sent: true }
  | { sent: false; reason: 'not_found' | 'unknown_brick' | 'empty' | 'limit' | 'taken_back' | 'sign_in' }
  /** Cleaning changed what was sent: nothing is kept until they see it and press Send again. */
  | ({ sent: false; reason: 'cleaned' } & SuggestionDraft);

export async function sendSuggestion(
  input: { token: string; title: string; change: string; words?: string; mine?: boolean },
  userUuid: string | null,
  now: Date = new Date(),
): Promise<SendOutcome> {
  const sealed = open(input.token);
  if (!sealed) return { sent: false, reason: 'not_found' };
  if (input.mine && !isTheirs(sealed, userUuid)) return { sent: false, reason: 'sign_in' };
  const bot = await liveBrick(sealed.b);
  if (!bot) return { sent: false, reason: 'unknown_brick' };
  const draft = cleaned(input);
  if (!draft.title || !draft.change) return { sent: false, reason: 'empty' };
  // Only what they see goes: had the cleaning taken something out, they see the result first. Digits of another script written as 0 to 9
  // take nothing out
  if (draft.title !== plainReportText(input.title) || draft.change !== plainReportText(input.change) || draft.words !== plainReportText(input.words)) return { sent: false, reason: 'cleaned', ...draft };
  const day = dayOf(now);
  const code = SUGGESTION_CODE + createHash('sha256').update(`${sealed.b}|${sealed.r}`).digest('hex').slice(0, 32);
  const takeBackKey = randomBytes(24).toString('base64url');
  return prisma.$transaction(async (tx): Promise<SendOutcome> => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`brick-report-bot:${bot.id}`}, 0))`;
    const kept = await tx.brickReportNote.findUnique({ where: { botId_ref: { botId: bot.id, ref: sealed.r } }, select: { takenBackAt: true } });
    if (kept) return kept.takenBackAt ? { sent: false, reason: 'taken_back' } : { sent: true };
    if ((await tx.brickReportNote.count({ where: { botId: bot.id, day } })) >= NOTES_PER_BRICK_PER_DAY) return { sent: false, reason: 'limit' };
    const problem = await tx.brickReportProblem.create({
      data: { code, kind: 'idea', area: sealed.a, operation: 'none', failure: 'idea', title: draft.title, detail: draft.change, firstSeenAt: now, lastSeenAt: now },
      select: { id: true },
    });
    await tx.brickReportNote.create({
      data: {
        problemId: problem.id,
        code,
        botId: bot.id,
        ref: sealed.r,
        personKey: sealed.p ? personHash(sealed.p) : null,
        suggester: input.mine ? userUuid : null,
        kind: 'idea',
        area: sealed.a,
        operation: 'none',
        failure: 'idea',
        title: 'Suggestion',
        words: draft.words,
        wordsAt: draft.words ? now : null,
        effect: 'idea',
        context: sealed.c ? (sealed.c as Prisma.InputJsonValue) : Prisma.JsonNull,
        takeBackHash: createHash('sha256').update(`brick-report-take-back:${takeBackKey}`).digest('hex'),
        takeBackSealed: encryptApiKey(takeBackKey),
        day,
        createdAt: now,
        // They pressed Send on it: there is no receipt to wait for
        deliveredAt: now,
      },
      select: { id: true },
    });
    return { sent: true };
  });
}

export async function takeBackSuggestion(token: string, now: Date = new Date()): Promise<{ takenBack: boolean; reason?: 'not_found' | 'too_late' }> {
  const sealed = open(token);
  const row = sealed ? await keptNote(sealed) : null;
  if (!row) return { takenBack: false, reason: 'not_found' };
  if (row.takenBackAt) return { takenBack: true };
  if (now.getTime() - row.createdAt.getTime() > TAKE_BACK_MS) return { takenBack: false, reason: 'too_late' };
  await emptyNote(row, now);
  return { takenBack: true };
}

export interface MySuggestion {
  id: string;
  title: string;
  progress: ReportState;
  /** The release it is in, once live. */
  release: string | null;
  sentAt: string;
}

/** "What I helped with": only the ones this account asked to be remembered for. */
export async function mySuggestions(userUuid: string): Promise<MySuggestion[]> {
  const rows = await prisma.brickReportNote.findMany({
    where: { suggester: userUuid, takenBackAt: null },
    orderBy: { createdAt: 'desc' },
    take: 100,
    select: { id: true, createdAt: true, problem: { select: { title: true, state: true, release: true, liveAt: true } } },
  });
  return rows.flatMap((row) =>
    row.problem
      ? [{
          id: row.id,
          title: row.problem.title,
          // Fixed shows as live only once the running release has it
          progress: (row.problem.state === 'fixed' && !row.problem.liveAt ? 'working' : row.problem.state) as ReportState,
          release: row.problem.liveAt ? row.problem.release : null,
          sentAt: row.createdAt.toISOString(),
        }]
      : [],
  );
}

/** Take the tick back: it is no longer remembered as theirs and they will not be told. The suggestion itself stays. */
export async function forgetMySuggestion(id: string, userUuid: string): Promise<boolean> {
  const done = await prisma.brickReportNote.updateMany({ where: { id, suggester: userUuid }, data: { suggester: null } });
  return done.count > 0;
}
