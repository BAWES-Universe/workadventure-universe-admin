import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { getUniverseAiReplyLimits } from '@/lib/bot-limits';
import { getVoiceLimits } from '@/lib/voice-limits';
import { textReserve } from '@/lib/voice-limit-values';
import { resolveUsagePerson } from '@/lib/usage-person';
import { runningExtra } from '@/lib/meter-grants';
import { repliesPerWindowFor } from '@/lib/credit-replies';
import { recordLimitStop } from '@/lib/limit-stops';
import { readExtraFor, extraFor } from '@/lib/limit-extras';
import { activeMember } from '@/lib/brick-members';
import { takesMyKey, answersNow } from '@/lib/brick-own-key';
import { countedSince } from '@/lib/usage-window';
import { SPEECH_LOCK } from '@/lib/speech-reserved';
import { isLive, lockReplies, notesOnTheWay, placesOnTheWay, readReplyId, sweepPlaces } from '@/lib/reply-places';

/**
 * Reply limits (game #1159), decided by Khalid 19 Oct and 26 Oct 2026:
 *   - Universe AI, per person, across every bot on Universe AI in every universe: 30 replies in a 5-hour window when
 *     signed in, 10 for a guest. Bots on their maker's own AI key never count toward it.
 *   - All guests on one bot share 200 Universe AI replies per 5 hours; signed-in people are not affected by it.
 *   - A bot's own limit per person (`dailyReplyCap`, set by whoever manages the bot): that bot only, whatever it runs
 *     on, in a 24-hour window. No limit when it is empty.
 * A window starts at the first reply asked for once the last one has ended, so the end time a person sees is fixed.
 * Replies are counted from usage rows (one per reply, failed ones and greetings left out: a greeting the bot makes on its own
 * is free for the person, the usage of whoever's key the bot runs on), and a reply being made holds its place until its row is
 * written (lib/reply-places.ts). A super admin changes the three Universe AI
 * numbers on the Universe AI page (#666), read through getUniverseAiReplyLimits.
 */
export const BOT_LIMIT_WINDOW_HOURS = 24;

/** Whether any Brick answers this person on a key of their own now: one they hold, or their choice on a shared one. A key that is down, or has no model left to answer with, answers none. */
async function answeredOnOwnKey(userId: string): Promise<boolean> {
  const keys = await prisma.botsAiProvider.findMany({ where: { ownerId: userId, downSince: null }, select: { providerId: true, downSince: true, model: true, settings: true } });
  const mine = keys.filter(answersNow);
  if (mine.length === 0) return false;
  const ids = mine.map((key) => key.providerId);
  if (await prisma.bot.findFirst({ where: { ownerId: userId, deletedAt: null, aiProviderRef: { in: ids } }, select: { id: true } })) return true;
  const chosen = await prisma.brickMember.findMany({ where: { userId, state: 'joined', aiKeyId: { in: ids } }, select: { botId: true, bot: { select: { aiProviderRef: true } } } });
  for (const one of chosen) {
    // A choice on a Brick they have lost their place in, or that no longer takes one, answers nobody
    if (takesMyKey(one.bot.aiProviderRef) && (await activeMember(one.botId, userId))) return true;
  }
  return false;
}

const HOUR = 60 * 60 * 1000;

/** Which limit stopped a reply: a signed-in person's Universe AI replies, a guest's, the bot's guest pool, or the bot's own. */
export type LimitKind = 'universe-ai' | 'guest' | 'guests' | 'bot';

/** Who is asking, so the bot server can show the card's one button that fits them (Ask the maker, Sign in, Use my AI key). */
export type Asker = 'guest' | 'member' | 'maker';

export type ReplyAllowance =
  | { allowed: true }
  // `waiting`: only replies still being made are in the way, so asking again shortly may find room
  | { allowed: false; limit: LimitKind; resetsAt: string; who: Asker; team?: boolean; ownKey?: boolean; waiting?: true };

/** Where the reply would run, as the bot's AI credentials said: anything but the maker's own key is Universe AI. */
export type ReplySource = 'universe-ai' | 'provider' | 'own-key';

export class ReplyAllowanceError extends Error {
  constructor(message: string, readonly status: 400 | 404) {
    super(message);
  }
}

/**
 * When the window under `key` started, starting a new one now when there is none or the last has ended. One statement,
 * so two replies asked for at the same moment agree on the same start. `db` is the caller's transaction when it has one, so the start
 * commits or rolls back with it.
 */
export async function windowStart(key: string, hours: number, now: Date, db: Pick<typeof prisma, '$queryRaw'> = prisma): Promise<Date> {
  const endedBefore = new Date(now.getTime() - hours * HOUR);
  const rows = await db.$queryRaw<{ started_at: Date }[]>(Prisma.sql`
    INSERT INTO "reply_windows" ("key", "started_at") VALUES (${key}, ${now})
    ON CONFLICT ("key") DO UPDATE SET "started_at" =
      CASE WHEN "reply_windows"."started_at" <= ${endedBefore} THEN EXCLUDED."started_at" ELSE "reply_windows"."started_at" END
    RETURNING "started_at"`);
  return rows[0]?.started_at ?? now;
}

type Check = {
  kind: LimitKind;
  key: string;
  hours: number;
  limit: number;
  where: (since: Date) => Prisma.BotsAiUsageWhereInput;
  /** Which voice notes still on their way to a reply count against this limit too (see `ReplySlot`). */
  pending: PendingNotes;
};

/** The voice notes reserved but not yet answered that would use up a reply of one limit. */
export interface PendingNotes {
  /** The person the limit counts: their key (a signed-in person's account, or a guest's id). */
  personKey: string;
  /** Only notes for this bot (a limit about one bot), or any bot when empty. */
  botId?: string;
  /** Only guests' notes (the pool every guest on a bot shares). */
  guestsOnly?: boolean;
  /** Notes that run on the maker's own key never count against a Universe AI limit. */
  notOwnKey: boolean;
}

/**
 * One limit a reply was allowed under, as data: kept so a reservation can count the same limit again under its own lock, and count the
 * notes already on their way (which have no usage row yet), instead of trusting a reading taken before the lock.
 */
export interface ReplySlot {
  kind: LimitKind;
  limit: number;
  resetsAt: string;
  /** When the window the limit is counted in began. */
  since: Date;
  who: Asker;
  team?: boolean;
  /** With `team`: some Brick answers this person on a key of their own, so the card may say those still do. */
  ownKey?: boolean;
  usage: Prisma.BotsAiUsageWhereInput;
  pending: PendingNotes;
  /** The signed-in person whose own Universe AI replies these are, so a slot found full is on record as their limit turning them away. */
  personId: string | null;
  /** What to write down when the slot is found full, as when the first check finds a limit reached. */
  hit: { botId: string; kind: LimitKind; talkedUserId: string; windowEndsAt: Date };
}

/**
 * Whether a signed-in person's window has room for a reply now, read inside the caller's own save, so it counts what that save
 * is giving them. The same sum the check below makes; no window is started.
 */
export async function replyRoomNow(db: Prisma.TransactionClient, personId: string, limits: { signedIn: number; windowHours: number }, now: Date): Promise<boolean> {
  const extra = await runningExtra(personId, now, db);
  if (extra?.noLimit) return true;
  const total = (await repliesPerWindowFor(personId, limits.signedIn, now, db)) * (extra?.multiplier ?? 1) + (await readExtraFor(personId, 'replies', now, db));
  const window = await db.replyWindow.findUnique({ where: { key: `ua:person:${personId}` }, select: { startedAt: true } });
  if (!window || window.startedAt.getTime() + limits.windowHours * HOUR <= now.getTime()) return total > 0;
  const used = await db.botsAiUsage.count({ where: { talkedPersonId: personId, keyOwnerId: null, error: false, greeting: false, imageRead: false, ...countedSince(window.startedAt) } });
  return used < total;
}

/** An ask for more replies is over once they are answered again, whether their window reset or their number was raised. */
export async function closeRepliesAsk(personId: string, now: Date): Promise<void> {
  await prisma.meterRequest
    .updateMany({ where: { personId, what: 'replies', answeredAt: null, createdAt: { lte: now } }, data: { answeredAt: now } })
    .catch((error) => console.error('Error closing an answered ask for more replies:', error));
}

/**
 * May this person get one more reply from this bot now? Asked by the bot server before each reply, after it knows what
 * the reply would run on. A person the bot can't name yet (no id) is never stopped: there is nobody to count.
 * When a limit is reached it is remembered once per person and window, for the bot page's "people ran out" count.
 */
export async function checkReplyAllowance(
  botId: string,
  input: { userId?: unknown; isGuest?: unknown; source?: unknown; greeting?: unknown; replyId?: unknown },
  now: Date = new Date(),
  /** Given by a caller that will count again under its own lock: filled with every limit the reply was allowed under. */
  collect?: ReplySlot[],
): Promise<ReplyAllowance> {
  const source = input.source;
  if (source !== 'universe-ai' && source !== 'provider' && source !== 'own-key') {
    throw new ReplyAllowanceError('source must be universe-ai, provider or own-key', 400);
  }
  const bot = await prisma.bot.findUnique({ where: { id: botId }, select: { id: true, dailyReplyCap: true, createdById: true, roomId: true, ownerId: true } });
  if (!bot) throw new ReplyAllowanceError('Brick not found', 404);

  const userId = typeof input.userId === 'string' && input.userId ? input.userId.slice(0, 255) : null;
  if (!userId) return { allowed: true };

  const person = await resolveUsagePerson(userId, input.isGuest);
  const guest = !person.personId;
  // A Brick's "maker" is whoever holds it now: handing it on moves the holder, not who first made it
  const holderId = bot.roomId === null && bot.ownerId ? bot.ownerId : bot.createdById;
  const who: Asker = guest ? 'guest' : person.personId === holderId ? 'maker' : 'member';
  // Someone in a Brick a team shares: where no key of the holder's is lent for them they are on their own allowance, and when
  // that runs out the card offers them another way on
  const team = who === 'member' && bot.roomId === null && !!(await activeMember(botId, person.personId));
  const ownKey = team && (await answeredOnOwnKey(person.personId!));
  // A signed-in person is counted by their account, so it is the same pool on every device; a guest by their id
  const personKey = person.personId ? `person:${person.personId}` : `guest:${userId}`;
  const personRows: Prisma.BotsAiUsageWhereInput = person.personId
    ? { talkedPersonId: person.personId }
    : { talkedUserId: userId, talkedGuest: true };

  // A greeting a voice bot makes on its own (game #1669) stops once only the replies kept for text are left: they are for
  // what the person asks, not for a greeting nobody asked for
  const greeting = input.greeting === true;
  const kept = greeting && source !== 'own-key' ? (await getVoiceLimits()).limits.textReserveShare : 0;

  const checks: Check[] = [];
  if (source !== 'own-key') {
    const limits = await getUniverseAiReplyLimits();
    const room = (window: number) => (greeting ? window - textReserve(window, kept) : window);
    // Extra usage a super admin gave (game #1999) raises a signed-in person's window while it runs: a multiple of the usual,
    // or no limit. It ends by itself, and a guest never has it
    const extra = guest || !person.personId ? null : await runningExtra(person.personId, now);
    // A super admin's exception can change how many replies a signed-in person has in a window (or give none); otherwise it is Limits' number
    const signedIn = guest || !person.personId ? limits.signedIn : await repliesPerWindowFor(person.personId, limits.signedIn, now);
    if (extra?.noLimit) {
      // Nothing is counted, but the person's window keeps running: when the grant ends, the replies it covered are in the window they were
      // given in and count like any other, not as if the window had only just opened
      await windowStart(`ua:${personKey}`, limits.windowHours, now);
    } else {
      // Extra replies given for the People page's "Give extra": more in each window while it runs
      const more = guest || !person.personId ? 0 : await extraFor(person.personId, 'replies', now);
      checks.push({
        kind: guest ? 'guest' : 'universe-ai',
        key: `ua:${personKey}`,
        hours: limits.windowHours,
        // The replies kept for text grow with the window: they are taken off the window the person really has, after its multiple
        limit: room((guest ? limits.guest : signedIn) * (extra?.multiplier ?? 1) + more),
        // Every Universe AI reply this person got, from any bot: a reply no personal key paid for
        where: (since) => ({ ...personRows, keyOwnerId: null, error: false, greeting: false, imageRead: false, ...countedSince(since) }),
        pending: { personKey, notOwnKey: true },
      });
    }
    if (guest) {
      checks.push({
        kind: 'guests',
        key: `ua:guests:${bot.id}`,
        hours: limits.windowHours,
        limit: limits.guestPool,
        where: (since) => ({ botId: bot.id, talkedGuest: true, keyOwnerId: null, error: false, greeting: false, imageRead: false, ...countedSince(since) }),
        pending: { personKey, botId: bot.id, guestsOnly: true, notOwnKey: true },
      });
    }
  }
  if (bot.dailyReplyCap) {
    checks.push({
      kind: 'bot',
      key: `bot:${bot.id}:${personKey}`,
      hours: BOT_LIMIT_WINDOW_HOURS,
      limit: bot.dailyReplyCap,
      where: (since) => ({ ...personRows, botId: bot.id, error: false, greeting: false, imageRead: false, ...countedSince(since) }),
      pending: { personKey, botId: bot.id, notOwnKey: false },
    });
  }

  const asker = { who, ...(team ? { team: true, ...(ownKey ? { ownKey } : {}) } : {}) };
  /** What is written down when a limit turns a reply away. A greeting that is not made is not a person running out: nobody asked for it. */
  const turnedAway = async (check: Check, resetsAt: Date) => {
    if (greeting) return;
    await prisma.botReplyLimitHit
      .createMany({ data: [{ botId: bot.id, kind: check.kind, talkedUserId: userId, windowEndsAt: resetsAt }], skipDuplicates: true })
      .catch((error) => console.error('Error remembering a reached reply limit:', error));
    // The People page lists who ran out of their Universe AI replies
    if (check.kind === 'universe-ai' && person.personId) await recordLimitStop({ product: 'replies', personId: person.personId, botId: bot.id, reason: 'person' }, now);
  };

  const replyId = greeting ? null : readReplyId(input.replyId);
  if (replyId && !collect) {
    const full = await holdPlace({ botId: bot.id, replyId, personKey, guest, source, checks }, now);
    if (full) {
      // Someone who may still get this reply has not run out, so nothing is written down
      if (!full.waiting) await turnedAway(full.check, full.resetsAt);
      return { allowed: false, limit: full.check.kind, resetsAt: full.resetsAt.toISOString(), ...asker, ...(full.waiting ? { waiting: true as const } : {}) };
    }
    if (source !== 'own-key' && person.personId) await closeRepliesAsk(person.personId, now);
    return { allowed: true };
  }

  for (const check of checks) {
    const since = await windowStart(check.key, check.hours, now);
    const used = await prisma.botsAiUsage.count({ where: check.where(since) });
    if (used < check.limit) {
      const endsAt = new Date(since.getTime() + check.hours * HOUR);
      collect?.push({ personId: check.kind === 'universe-ai' ? person.personId : null, kind: check.kind, limit: check.limit, resetsAt: endsAt.toISOString(), since, ...asker, usage: check.where(since), pending: check.pending, hit: { botId: bot.id, kind: check.kind, talkedUserId: userId, windowEndsAt: endsAt } });
      continue;
    }
    const resetsAt = new Date(since.getTime() + check.hours * HOUR);
    await turnedAway(check, resetsAt);
    return { allowed: false, limit: check.kind, resetsAt: resetsAt.toISOString(), ...asker };
  }
  // A caller that counts again under its own lock (`collect`) closes the ask itself, once the reply is really theirs
  if (!collect && source !== 'own-key' && person.personId) await closeRepliesAsk(person.personId, now);
  return { allowed: true };
}

/**
 * Takes a reply's place in every limit it counts against, or says which one is full: finished replies, typed replies being made and voice
 * notes on their way, all counted and the place written under the person's lock, so the last place is never given twice. The same reply
 * asked again keeps the place it has. A note's own reply takes over the place its note holds.
 */
async function holdPlace(
  reply: { botId: string; replyId: string; personKey: string; guest: boolean; source: ReplySource; checks: Check[] },
  now: Date,
): Promise<{ check: Check; resetsAt: Date; waiting?: true } | null> {
  const { botId, replyId, personKey, guest, source, checks } = reply;
  // Nothing limits this reply (their own key on a Brick with no number of its own, or no limit at all): it needs no place
  if (checks.length === 0) return null;
  await sweepPlaces(now).catch((error) => console.error('Error clearing ended reply places:', error));
  return prisma.$transaction(async (tx) => {
    await lockReplies(tx, personKey, checks.some((check) => check.pending.guestsOnly) ? botId : null);
    const name = { botId, replyId };
    const place = await tx.replyPlace.findUnique({ where: { botId_replyId: name } });
    const own = place && place.personKey === personKey && isLive(place, now) ? place : null;
    // One taken for the person's own key does not cover the reply on anything else: asked so, it is checked again below
    if (own && (own.source !== 'own-key' || source === 'own-key')) {
      await tx.replyPlace.update({ where: { botId_replyId: name }, data: { renewedAt: now } });
      return null;
    }
    // Made and counted already (its server stopped before it could send it): there is nothing left to hold
    if (await tx.botsAiUsage.findFirst({ where: { botId, replyId, error: false, greeting: false, imageRead: false }, select: { id: true } })) return null;
    // A note's reply was asked for when the note was reserved
    const note = await tx.voiceNoteTurn.findFirst({ where: { scope: 'bot', botId, clientTurnId: replyId, personKey, released: false }, select: { createdAt: true } });
    // However late it is answered: a note that can no longer be answered never gets here
    const noteAskedAt = note?.createdAt ?? null;
    // A typed reply is never dated before a window it was just checked in: a message asked a moment later may have begun it first.
    // One that holds a place already was asked when that says
    let typedAskedAt = own?.askedAt ?? now;
    // A look that is going on is left out on purpose: a person's own message comes before a Brick's own work
    let onlyOnTheWay: { check: Check; resetsAt: Date; waiting: true } | null = null;
    for (const check of checks) {
      const since = await windowStart(check.key, check.hours, now, tx);
      if (since > typedAskedAt) typedAskedAt = since;
      const usage = check.where(since);
      // What is on its way is read first, then what is used: one finished in between is counted twice at worst, never missed
      const onTheWay = (await notesOnTheWay(tx, { pending: check.pending, usage }, now, since, name)) + (await placesOnTheWay(tx, check.pending, since, now, name));
      const used = await tx.botsAiUsage.count({ where: usage });
      const resetsAt = new Date(since.getTime() + check.hours * HOUR);
      if (used >= check.limit) return { check, resetsAt };
      if (used + onTheWay >= check.limit) onlyOnTheWay ??= { check, resetsAt, waiting: true };
    }
    if (onlyOnTheWay) return onlyOnTheWay;
    const held = { personKey, guest, source, askedAt: noteAskedAt ?? typedAskedAt, renewedAt: now, endedAt: null };
    await tx.replyPlace.upsert({ where: { botId_replyId: name }, create: { ...name, ...held }, update: held });
    return null;
  }, SPEECH_LOCK);
}
