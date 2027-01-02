import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { monthOf } from '@/lib/meter-values';
import { tellPerson, type TellButton } from '@/lib/brick-tell';
import { appUseIsOff } from '@/lib/app-use-cap';
import type { AskedFor } from '@/lib/meter-requests';

/**
 * "Request assistance": one tap sends the team what stopped, never a chat. It waits on the People page beside the asks for more; an
 * admin writes an answer, the person's Brick says it in their chat, and they can write back. A request is one thing that stopped (or
 * one bill they question): asking again about it finds the same one.
 */

export const ABOUT = ['apps', 'replies', 'computer', 'instant', 'bill'] as const;
export type About = (typeof ABOUT)[number];

/** What a conversation can be about: also the asks for more that have no "Request assistance" of their own. */
export type Subject = About | 'storage' | 'tasks';

const ASK_SUBJECT: Record<AskedFor, Subject> = { replies: 'replies', apps: 'instant', computer: 'computer', storage: 'storage', tasks: 'tasks' };

/** The longest message either side writes: with the heading above an answer it still fits in one chat message. */
export const MESSAGE_MOST = 900;
/** Messages one person may send in a day: far above real use, low enough that a stuck button or a script can't flood the list. */
export const MESSAGES_A_DAY = 20;
/** Unanswered this long, the person's card says so and admins are reminded once. */
export const OVERDUE_MS = 3 * 24 * 60 * 60_000;
/** An answered request stays on the People page this long, showing who answered. */
export const SHOWN_DAYS = 7;

const DAY = 24 * 60 * 60_000;

export interface AskInput {
  about: About;
  /** What the person wrote, when they wrote something: for a bill, the one message saying it isn't right. */
  note?: string;
  /** Which bill: extra usage given to be billed, or a billed gift of credit from the Grants page. */
  grantKey?: string;
  lotId?: string;
  /** The Brick chat they asked in. */
  botId?: string;
  /** The App that stopped, when the notice knows it. */
  app?: string;
  timeZone?: string;
}

export type AskResult = { status: 'sent'; created: boolean; id: string; askedAt: string } | { status: 'no_such_bill' } | { status: 'too_many' };

export function knownTimeZone(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value || value.length > 64) return undefined;
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return value;
  } catch {
    return undefined;
  }
}

const monthName = (at: Date) => new Intl.DateTimeFormat('en', { month: 'long', timeZone: 'UTC' }).format(at);
export const dayAndMonth = (at: Date) => new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' }).format(at);

/** The Brick a chat is with, when that Brick is still there. */
export async function chatBrick(botId: string | undefined): Promise<{ id: string; name: string } | null> {
  if (!botId) return null;
  return prisma.bot.findFirst({ where: { id: botId, deletedAt: null }, select: { id: true, name: true } });
}

/** What stopped, in Orbit's own words, and which one of those it is; null for a bill that isn't theirs or isn't billed. */
async function whatStopped(personId: string, input: AskInput, brick: string | undefined, app: string | undefined, now: Date): Promise<{ ref: string; title: string; line: string | null } | null> {
  const month = monthOf(now);
  const ref = month.start.toISOString().slice(0, 7);
  const back = dayAndMonth(month.end);
  switch (input.about) {
    case 'apps': {
      // Off by a Limit of nothing: nothing was used up, and next month brings none back, so no day is named
      if (await appUseIsOff(personId, now)) {
        return { ref, title: 'Apps that Universe pays for are off right now', line: app ? (brick ? `${brick} can’t use ${app}` : `${app} can’t be used`) : null };
      }
      const line = app ? (brick ? `${brick} can’t use ${app} until ${back}` : `${app} can’t be used until ${back}`) : `Apps can’t be used until ${back}`;
      return { ref, title: `App use for ${monthName(month.start)} is used up`, line };
    }
    case 'computer':
      return { ref, title: `Computer time for ${monthName(month.start)} is used up`, line: `Back on ${back}` };
    case 'instant':
      return { ref, title: 'Instant Apps credit is used up', line: null };
    case 'replies':
      return { ref: now.toISOString().slice(0, 10), title: 'Universe AI replies are used up', line: null };
    case 'bill': {
      if (input.grantKey) {
        const grant = await prisma.meterGrant.findFirst({ where: { grantKey: input.grantKey, personId, settlement: 'to_bill', cancelledAt: null }, select: { grantKey: true, endsAt: true } });
        return grant ? { ref: grant.grantKey, title: 'A question about a bill', line: `Extra until ${dayAndMonth(grant.endsAt)} · Billed` } : null;
      }
      if (input.lotId) {
        const lot = await prisma.creditLot.findFirst({ where: { id: input.lotId, personId, settlement: 'to_bill' }, select: { id: true, expiresAt: true } });
        return lot ? { ref: `lot:${lot.id}`, title: 'A question about a bill', line: lot.expiresAt ? `Extra until ${dayAndMonth(lot.expiresAt)} · Billed` : 'Extra credit · Billed' } : null;
      }
      return null;
    }
  }
}

const sentToday = (tx: Prisma.TransactionClient, personId: string, now: Date) =>
  tx.assistanceMessage.count({ where: { fromTeam: false, authorId: personId, createdAt: { gt: new Date(now.getTime() - DAY) } } });

/** One person's requests change one at a time: two taps at once are one request, and a day's messages are counted truly. */
const inTurn = <T>(personId: string, work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> =>
  prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`assistance:${personId}`}))`;
    return work(tx);
  });

export async function requestAssistance(personId: string, input: AskInput, now: Date = new Date()): Promise<AskResult> {
  const brick = await chatBrick(input.botId);
  const app = input.app?.trim().slice(0, 60) || undefined;
  const stopped = await whatStopped(personId, input, brick?.name, app, now);
  if (!stopped) return { status: 'no_such_bill' };
  const note = input.note?.trim().slice(0, MESSAGE_MOST) || undefined;
  return inTurn(personId, async (tx): Promise<AskResult> => {
    const key = { personId, about: input.about, ref: stopped.ref };
    const held = await tx.assistanceRequest.findUnique({ where: { personId_about_ref: key } });
    // Already waiting, and nothing new to say: the same request
    if (held?.waitingSince && !note) return { status: 'sent', created: false, id: held.id, askedAt: held.waitingSince.toISOString() };
    if (note && (await sentToday(tx, personId, now)) >= MESSAGES_A_DAY) return { status: 'too_many' };
    const waitingSince = held?.waitingSince ?? now;
    const request = held
      ? await tx.assistanceRequest.update({ where: { id: held.id }, data: { waitingSince, ...(held.waitingSince ? {} : { remindedAt: null, title: stopped.title, line: stopped.line }), ...(brick ? { botId: brick.id } : {}) } })
      : await tx.assistanceRequest.create({ data: { ...key, title: stopped.title, line: stopped.line, app: app ?? null, botId: brick?.id ?? null, timeZone: knownTimeZone(input.timeZone) ?? null, createdAt: now, waitingSince } });
    if (note) await tx.assistanceMessage.create({ data: { requestId: request.id, fromTeam: false, authorId: personId, text: note, createdAt: now } });
    return { status: 'sent', created: !held?.waitingSince, id: request.id, askedAt: waitingSince.toISOString() };
  });
}

/** "Write back" under an answer. */
export async function writeBack(personId: string, requestId: string, note: string, now: Date = new Date()): Promise<AskResult | { status: 'not_found' }> {
  const text = note.trim().slice(0, MESSAGE_MOST);
  return inTurn(personId, async (tx) => {
    const held = await tx.assistanceRequest.findFirst({ where: { id: requestId, personId } });
    if (!held) return { status: 'not_found' as const };
    // Sent again because the first answer was lost: the same words still waiting are one message, not two
    const last = await tx.assistanceMessage.findFirst({ where: { requestId: held.id }, orderBy: { createdAt: 'desc' } });
    if (held.waitingSince && last && !last.fromTeam && last.text === text) {
      return { status: 'sent' as const, created: false, id: held.id, askedAt: held.waitingSince.toISOString() };
    }
    if ((await sentToday(tx, personId, now)) >= MESSAGES_A_DAY) return { status: 'too_many' as const };
    const waitingSince = held.waitingSince ?? now;
    await tx.assistanceRequest.update({ where: { id: held.id }, data: { waitingSince, ...(held.waitingSince ? {} : { remindedAt: null }) } });
    await tx.assistanceMessage.create({ data: { requestId: held.id, fromTeam: false, authorId: personId, text, createdAt: now } });
    return { status: 'sent' as const, created: !held.waitingSince, id: held.id, askedAt: waitingSince.toISOString() };
  });
}

export interface MyRequest {
  id: string;
  about: Subject;
  ref: string;
  /** When they asked and nobody has answered yet; null once answered. */
  waitingSince: string | null;
  answeredAt: string | null;
  /** Nobody has answered for some days. */
  overdue: boolean;
}

/** The person's own requests, for the card to say when they asked. */
export async function myRequests(personId: string, now: Date = new Date()): Promise<MyRequest[]> {
  const rows = await prisma.assistanceRequest.findMany({ where: { personId }, orderBy: { createdAt: 'desc' }, take: 20 });
  return rows.map((row) => ({
    id: row.id,
    about: row.about as Subject,
    ref: row.ref,
    waitingSince: row.waitingSince?.toISOString() ?? null,
    answeredAt: row.answeredAt?.toISOString() ?? null,
    overdue: !!row.waitingSince && now.getTime() - row.waitingSince.getTime() >= OVERDUE_MS,
  }));
}

/** Orbit's own https address for a button in chat, or nothing where it has none. */
export function orbitButton(label: string, path: string): TellButton[] {
  const origin = (process.env.NEXT_PUBLIC_API_URL || process.env.ADMIN_API_URL || '').trim().replace(/\/+$/, '');
  return origin.startsWith('https://') ? [{ label, href: `${origin}${path}` }] : [];
}

/** The answer, said by their Brick in their chat, with "Write back" under it. */
async function tellAnswer(request: { id: string; personId: string; botId: string | null }, messageId: string, text: string, tx: Prisma.TransactionClient): Promise<void> {
  await tellPerson({
    userId: request.personId,
    key: `answer:${messageId}`,
    text: `**The Universe team answered:**\n\n${text}`,
    card: { buttons: [{ label: 'Write back', href: `#reply=${request.id}` }] },
    botId: request.botId ?? undefined,
  }, tx);
}

export class AlreadyAnswered extends Error {
  constructor(by: string) {
    super(`${by} already answered. Nothing was sent.`);
  }
}

async function nameOf(userId: string | null): Promise<string> {
  const user = userId ? await prisma.user.findUnique({ where: { id: userId }, select: { name: true, email: true } }) : null;
  return user?.name?.trim() || user?.email || 'Someone';
}

/** What an admin is looking at when they answer: the wait and the last answer. Every answer changes it. */
export const seenOf = (request: { waitingSince: Date | null; answeredAt: Date | null }) => `${request.waitingSince?.toISOString() ?? ''}|${request.answeredAt?.toISOString() ?? ''}`;

/**
 * An admin's answer. `seen` is `seenOf` the request as they saw it: if someone else answered meanwhile, nothing is sent, so two admins
 * don't both reply. Answers false when there is no such request of that person.
 */
export async function answerAssistance(personId: string, requestId: string, text: string, seen: string, adminId: string, now: Date = new Date()): Promise<boolean> {
  const words = text.trim().slice(0, MESSAGE_MOST);
  const answered = await inTurn(personId, async (tx) => {
    const held = await tx.assistanceRequest.findFirst({ where: { id: requestId, personId } });
    if (!held) return null;
    if (seenOf(held) !== seen) throw new AlreadyAnswered(await nameOf(held.answeredById));
    await tx.assistanceRequest.update({ where: { id: held.id }, data: { waitingSince: null, answeredAt: now, answeredById: adminId } });
    const message = await tx.assistanceMessage.create({ data: { requestId: held.id, fromTeam: true, authorId: adminId, text: words, createdAt: now } });
    // In the same save: an answer marked as sent is one the Brick has to say
    await tellAnswer(held, message.id, words, tx);
    return true;
  });
  return answered === true;
}

/**
 * "Message" on someone's ask for more: the same conversation, started by the team. Their ask stays waiting for "Give extra" or
 * "Say no". Answers false when that ask is not waiting.
 */
export async function messageAboutAsk(personId: string, askId: string, text: string, adminId: string, now: Date = new Date()): Promise<boolean> {
  const words = text.trim().slice(0, MESSAGE_MOST);
  const ask = await prisma.meterRequest.findFirst({ where: { id: askId, personId, answeredAt: null } });
  if (!ask) return false;
  const about = ASK_SUBJECT[ask.what as AskedFor];
  if (!about) return false;
  const brick = await chatBrick(ask.chatBotId ?? ask.askedByBrickId ?? undefined);
  await inTurn(personId, async (tx) => {
    const key = { personId, about, ref: `ask:${ask.id}` };
    const request = await tx.assistanceRequest.upsert({
      where: { personId_about_ref: key },
      create: { ...key, title: 'Asked for more', botId: brick?.id ?? null, timeZone: ask.timeZone, createdAt: now, answeredAt: now, answeredById: adminId },
      // What they wrote back still waits: this form does not say whether it was seen. Only an answer to it ("Write an answer") closes it
      update: { answeredAt: now, answeredById: adminId },
    });
    const message = await tx.assistanceMessage.create({ data: { requestId: request.id, fromTeam: true, authorId: adminId, text: words, createdAt: now } });
    await tellAnswer(request, message.id, words, tx);
  });
  return true;
}

async function superAdminIds(): Promise<string[]> {
  const emails = (process.env.SUPER_ADMINS ?? '').split(',').map((email) => email.trim()).filter(Boolean);
  if (emails.length === 0) return [];
  const users = await prisma.user.findMany({ where: { email: { in: emails, mode: 'insensitive' } }, select: { id: true } });
  return users.map((user) => user.id);
}

/** One reminder to the admins for each wait that has gone unanswered for some days. Looked at when the bot server asks what to say. */
export async function remindUnanswered(now: Date = new Date()): Promise<void> {
  const overdue = await prisma.assistanceRequest.findMany({
    where: { waitingSince: { lte: new Date(now.getTime() - OVERDUE_MS) }, remindedAt: null },
    select: { id: true, personId: true, waitingSince: true },
    take: 50,
  });
  if (overdue.length === 0) return;
  const admins = await superAdminIds();
  if (admins.length === 0) return;
  for (const request of overdue) {
    const name = await nameOf(request.personId);
    for (const userId of admins) {
      await tellPerson({
        userId,
        key: `assist-wait:${request.id}:${(request.waitingSince as Date).toISOString()}`,
        text: `${name} has waited ${Math.round(OVERDUE_MS / DAY)} days for an answer to Request assistance.`,
        card: { buttons: orbitButton('Open People', '/admin/people') },
      });
    }
    await prisma.assistanceRequest.updateMany({ where: { id: request.id, waitingSince: request.waitingSince, remindedAt: null }, data: { remindedAt: now } });
  }
}
