import crypto from 'crypto';
import { Prisma, type VoiceNoteTurn } from '@prisma/client';
import { prisma } from '@/lib/db';
import { recordSpeechHeard } from '@/lib/meter-speech';
import { checkSpeechCap, type SpeechStop } from '@/lib/speech-cap';
import { recordLimitStop } from '@/lib/limit-stops';
import { lockSpeech, speechReserved, SPEECH_LOCK, NOTE_START_MS } from '@/lib/speech-reserved';
import { getVoiceLimits } from '@/lib/voice-limits';
import { VOICE_RANGES, savedVoiceKeyLimits } from '@/lib/voice-limit-values';
import { checkReplyAllowance, closeRepliesAsk, type ReplyAllowance, type ReplySlot } from '@/lib/reply-limits';
import { resolveUsagePerson } from '@/lib/usage-person';
import { placeFor } from '@/lib/guest-brick';
import { botHearing, universeAiHearing, type NoteHearing } from '@/lib/voice-note-hearing';
import { activeMember } from '@/lib/brick-members';
import { lendUniversesFor, lentUniverseFor } from '@/lib/brick-lend';
import { answersNow, chosenKey } from '@/lib/brick-own-key';
import { BotSettingsError } from '@/lib/bot-access-settings';

/**
 * Voice note turns (game: every bot hears voice notes, plan v3 sections 2 to 4). The bot server measures a note's real length for
 * free, then asks here before anything is paid:
 *
 * 1. `reserveVoiceNote`: who pays is fixed (lib/voice-note-hearing.ts), the person's reply is checked when the bot answers on
 *    Universe AI, and the note's seconds are reserved on every pool that applies in one go, under one lock, so two bot servers
 *    never both take the last minute:
 *    - Universe AI hearing: the person's note minutes for the day (a guest's on the Brick for guests, and their universe's), the
 *      minutes Universe AI hears in an hour and the notes it hears at once, for everyone;
 *    - an owner's key: the bot's daily listening (the same minutes group listening counts on), stopped at the day the owner set on
 *      that key. A note Universe AI hears never counts on, or is stopped by, a bot's live listening.
 *    The same turn asked again is the same turn: never reserved twice, and its answer comes back while it is kept.
 * 2. `leaseVoiceNoteStage`: hearing and answering each run under a lease with a generation, so two bot servers never run the same
 *    paid step and a late one is fenced out. An expired lease is not a free retry: a hearing whose provider ids are known is looked
 *    up instead of sent again, anything else is "uncertain" and never sent again.
 * 3. `recordVoiceNote`: what happened. Hearing that was done stays counted when anything after it fails; only a reservation never
 *    used is given back. The words heard and the answer are kept encrypted for 15 minutes, for a reply that got lost, and deleted
 *    once the device has them.
 *
 * Never words or audio anywhere else: the rows hold who, which turn, seconds and cost.
 */

export class VoiceNoteError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 | 503) {
    super(message);
  }
}

/**
 * The second a measured length may run over the longest note (Limits, Voice, "Longest voice note"): ffmpeg stops one second past
 * it, so a note right at the limit is not refused for rounding.
 */
export const MEASURE_SLACK_SECONDS = 1;
/** The most any length can be, whatever the setting: the setting's own top value and the slack. Only checks the number's shape. */
const LENGTH_CEILING = VOICE_RANGES.longestNoteSeconds.max + MEASURE_SLACK_SECONDS;
/** How long a bot server holds a stage before another may look at it. */
export const LEASE_MS = 2 * 60_000;
/** How long the words and answer of a turn are kept for a reply that got lost. */
export const BUFFER_MS = 15 * 60_000;
export const BUFFER_MAX_BYTES = 64 * 1024;
/** A note reserved this long ago and never started is no longer "being heard" for the notes-at-once count. */
const STARTING_MS = NOTE_START_MS;
/** A note that has not become an answer after this long is no longer counted as a reply on its way. */
const ON_THE_WAY_MS = 15 * 60 * 1000;
/** How long after a note is answered its reply may still be missing from the usage rows (the bot server reports the two separately). */
const ANSWER_GAP_MS = 2 * 60 * 1000;
/** What a reservation answers with when the ask has to be made again from the top. */
const AGAIN = Symbol('again');

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const dayOf = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

export type Scope = 'bot' | 'guest-brick';
export type TurnState = 'reserved' | 'hearing' | 'heard' | 'answering' | 'answered' | 'delivered' | 'failed' | 'uncertain';

// ---------------------------------------------------------------------------------------------------------------------
// Keys: one secret, a key for each use (HKDF), never the secret itself
// ---------------------------------------------------------------------------------------------------------------------

function secret(): Buffer {
  const key = process.env.ENCRYPTION_KEY;
  if (!key) throw new Error('ENCRYPTION_KEY environment variable is not set');
  return key.length === 64 ? Buffer.from(key, 'hex') : Buffer.from(key, 'utf8');
}

const derive = (label: string, salt: string) => Buffer.from(crypto.hkdfSync('sha256', secret(), Buffer.from(salt, 'utf8'), Buffer.from(label, 'utf8'), 32));

/** A keyed hash of what a turn holds, so the same turn id with other contents is told apart without keeping the contents. */
export const fingerprintOf = (contentHash: string) => crypto.createHmac('sha256', derive('voice-note-fingerprint', 'v1')).update(contentHash).digest('hex');

interface Buffered {
  transcript: string;
  answer?: string;
}

/** Encrypted with a key for this turn alone: "iv.tag.data", base64url. */
export function sealBuffer(turnId: string, value: Buffered): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', derive('voice-note-buffer', turnId), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), data].map((part) => part.toString('base64url')).join('.');
}

export function openBuffer(turnId: string, sealed: string): Buffered | null {
  try {
    const [iv, tag, data] = sealed.split('.').map((part) => Buffer.from(part, 'base64url'));
    const decipher = crypto.createDecipheriv('aes-256-gcm', derive('voice-note-buffer', turnId), iv);
    decipher.setAuthTag(tag);
    const value = JSON.parse(Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8')) as Buffered;
    return typeof value.transcript === 'string' ? value : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Reading what the bot server sends
// ---------------------------------------------------------------------------------------------------------------------

const idOf = (value: unknown, name: string, max = 255): string => {
  if (typeof value !== 'string' || !value.trim()) throw new VoiceNoteError(`${name} is required`, 400);
  return value.trim().slice(0, max);
};

const wholeOf = (value: unknown, name: string, min: number, max: number): number => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) throw new VoiceNoteError(`${name} must be a whole number from ${min} to ${max}`, 400);
  return value;
};

const readAdapterList = (value: unknown): Set<string> => {
  if (!Array.isArray(value) || value.length > 20) throw new VoiceNoteError('adapters must be a list of the providers the Brick server can send a file to', 400);
  // Read the way the discovery list is (lib/voice-note-hearing.ts): trimmed and lower-case, then checked
  return new Set(value.filter((name): name is string => typeof name === 'string').map((name) => name.trim().toLowerCase()).filter((name) => /^[a-z0-9][a-z0-9-]{0,48}$/.test(name)));
};

// ---------------------------------------------------------------------------------------------------------------------
// Reserving
// ---------------------------------------------------------------------------------------------------------------------

/** What the bot server sees of a turn. The words and answer only while they are kept. */
export interface TurnView {
  id: string;
  state: TurnState;
  payer: 'owner' | 'universe-ai';
  seconds: number;
}

export type Reservation =
  /** `answer` comes back for a turn already answered, while it is kept: send it, never run it again. */
  | { ok: true; turn: TurnView; replay: boolean; answer?: Buffered }
  /** The person's reply allowance is used up: the usual limit card, and nothing is heard. */
  | { ok: false; reason: 'reply-limit'; allowance: Extract<ReplyAllowance, { allowed: false }> }
  /**
   * Note minutes for the day are used up. `person`: the person's own (a guest's on the Brick for guests), the limit card.
   * `universe`: the universe's guests together on the Brick for guests. `bot`: the day the owner set on the key that hears it.
   */
  | { ok: false; reason: 'note-minutes'; limit: 'person' | 'universe' | 'bot'; resetsAt: string }
  /** Too many notes for everyone right now: "Couldn't listen to this note right now. Type it instead." */
  | { ok: false; reason: 'busy' }
  /** Nothing can hear this note: the mic should not have been there. */
  | { ok: false; reason: 'no-hearing' }
  /** The answer of this turn is no longer kept: "This answer is no longer available. Send it again." */
  | { ok: false; reason: 'expired' }
  /** Longer than the longest voice note (Limits, Voice), in seconds: "This note is over 5 minutes. Send a shorter one." */
  | { ok: false; reason: 'too-long'; longestSeconds: number };

const view = (turn: VoiceNoteTurn): TurnView => ({ id: turn.id, state: turn.state as TurnState, payer: turn.payer as TurnView['payer'], seconds: turn.seconds });

/** The same turn asked again: what it is now, with its answer while it is kept. Never reserved or paid again. */
function replay(turn: VoiceNoteTurn, now: Date): Reservation {
  if (turn.state === 'answered') {
    const kept = turn.buffer && turn.bufferUntil && turn.bufferUntil > now ? openBuffer(turn.id, turn.buffer) : null;
    // An answer that is the empty text is still an answer that is kept: only one that is gone or unreadable is expired
    if (!kept || typeof kept.answer !== 'string') return { ok: false, reason: 'expired' };
    return { ok: true, turn: view(turn), replay: true, answer: kept };
  }
  return { ok: true, turn: view(turn), replay: true };
}

/**
 * The daily listening limit a note counts on, in seconds, or null when none applies. Only the owner's own key that hears it, with
 * the limit the owner set on that key: the owner's money and the owner's limit. A note Universe AI hears is never stopped by a
 * bot's live listening ("Listening a day" is for live voice, and "Never" there must not stop notes): the person's note minutes,
 * the hour's minutes and the notes heard at once bound it instead, and it leaves the bot's live listening day alone.
 */
async function ownerKeyDayLimitSeconds(hearing: NoteHearing): Promise<number | null> {
  if (hearing.payer !== 'owner' || !hearing.provider) return null;
  const row = await prisma.voiceProvider.findUnique({ where: { id: hearing.provider.id }, select: { voiceLimits: true } });
  const minutes = savedVoiceKeyLimits(row?.voiceLimits).listenMinutesPerDay;
  return minutes === undefined || minutes === null ? null : Math.max(0, Math.round(minutes * 60));
}

/** Whether a turn's seconds are on its bot's listening day: notes an owner's key hears. */
const onBotDay = (turn: Pick<VoiceNoteTurn, 'botId' | 'payer'>) => Boolean(turn.botId) && turn.payer === 'owner';

/**
 * The replies still to come from notes already reserved, for one limit, counted under the reservations' lock (their usage rows do not exist yet):
 * - a note not yet heard counts for the time it is expected to take;
 * - a note heard counts for as long as its words are kept (the answer stage can still run from them), not for a time from when it was reserved;
 * - a note whose answer is being made counts while its lease is live, however long ago it was reserved (a heard note takes its answer lease up to as
 *   long as its words are kept after it was heard), and not when its reply was already reported: that reply is a usage row
 *   (counted by the caller), made after the answer stage began. Each such row is matched to one note, the earliest started first, so two notes being
 *   answered with one reply reported leave one on the way.
 */
async function notesOnTheWay(tx: Prisma.TransactionClient, slot: ReplySlot, now: Date): Promise<number> {
  const mine: Prisma.VoiceNoteTurnWhereInput = {
    scope: 'bot',
    released: false,
    personKey: slot.pending.guestsOnly ? { startsWith: 'guest:' } : slot.pending.personKey,
    ...(slot.pending.botId ? { botId: slot.pending.botId } : {}),
    ...(slot.pending.notOwnKey ? { replySource: { in: ['universe-ai', 'provider'] } } : {}),
  };
  const recently = { gt: new Date(now.getTime() - ON_THE_WAY_MS) };
  const waiting = await tx.voiceNoteTurn.count({
    where: {
      ...mine,
      OR: [
        { state: { in: ['reserved', 'hearing'] }, createdAt: recently },
        { state: 'heard', bufferUntil: { gt: now } },
        // A heard note with no time kept for its words (made before they were kept): counted for as long as a note on its way is
        { state: 'heard', bufferUntil: null, createdAt: recently },
        // A note answered a moment ago: its reply's usage row is reported separately and may land after the answer, so for a short while
        // it is counted here as well (twice at worst, with the row, never missed). Only that short while: its answer is kept for much longer
        { state: { in: ['answered', 'delivered'] }, bufferUntil: { gt: new Date(now.getTime() + BUFFER_MS - ANSWER_GAP_MS) } },
      ],
    },
  });
  const answering = await tx.voiceNoteTurn.findMany({
    where: { ...mine, state: 'answering', leaseUntil: { gt: now } },
    select: { updatedAt: true },
    orderBy: { updatedAt: 'asc' },
  });
  if (answering.length === 0) return waiting;
  const reported = await tx.botsAiUsage.findMany({ where: { AND: [slot.usage, { timestamp: { gte: answering[0].updatedAt } }] }, select: { timestamp: true }, orderBy: { timestamp: 'asc' } });
  let next = 0;
  let unreported = 0;
  for (const turn of answering) {
    while (next < reported.length && reported[next].timestamp < turn.updatedAt) next += 1;
    if (next < reported.length) next += 1;
    else unreported += 1;
  }
  return waiting + unreported;
}

/**
 * Reserves one voice note before anything is paid. `seconds` is the length the bot server measured from the audio itself (never the
 * header or the device's number). `contentHash` is the bot server's hash of what the turn holds (the note's file and version, the
 * text, the history it was sent with): the same `clientTurnId` with another hash is refused.
 */
export async function reserveVoiceNote(
  input: {
    scope?: unknown;
    botId?: unknown;
    roomUrl?: unknown;
    userId?: unknown;
    isGuest?: unknown;
    clientTurnId?: unknown;
    contentHash?: unknown;
    seconds?: unknown;
    adapters?: unknown;
    source?: unknown;
    /** A turn spoken on a linked device (device link contract v2.2, part 8): that device's id. */
    deviceId?: unknown;
  },
  now: Date = new Date(),
  // Set only by the call that repeats itself once, when the person turned out to have an account (see below)
  repeated = false
): Promise<Reservation> {
  const scope = input.scope;
  if (scope !== 'bot' && scope !== 'guest-brick') throw new VoiceNoteError('scope must be bot or guest-brick', 400);
  const userId = idOf(input.userId, 'userId');
  const clientTurnId = idOf(input.clientTurnId, 'clientTurnId');
  const contentHash = idOf(input.contentHash, 'contentHash', 128);
  const seconds = wholeOf(input.seconds, 'seconds', 1, LENGTH_CEILING);
  const adapters = readAdapterList(input.adapters);
  const fingerprint = fingerprintOf(contentHash);
  const deviceId = input.deviceId === undefined || input.deviceId === null ? null : idOf(input.deviceId, 'deviceId', 64);
  if (deviceId && (scope !== 'bot' || !clientTurnId.startsWith(`dev:${deviceId}:`))) throw new VoiceNoteError('A device turn is a bot turn whose id names the device', 400);

  let personKey: string;
  let target: string;
  let botId: string | null = null;
  let universeKey: string | null = null;
  // An email is only ever a signed-in person's (lib/usage-person.ts), whatever the bot server said
  const signedIn = input.isGuest !== true || userId.includes('@');
  if (scope === 'bot') {
    botId = idOf(input.botId, 'botId', 64);
    const person = await resolveUsagePerson(userId, signedIn ? false : true);
    // A signed-in person Orbit could not look up just now is never filed as a guest: asked again once the lookup works, the same
    // note would be a second turn under another key, and be heard twice
    if (!person.personId && person.guest !== true) throw new VoiceNoteError('Who sent this note can\'t be looked up now', 503);
    personKey = person.personId ? `person:${person.personId}` : `guest:${userId}`;
    target = botId;
  } else {
    universeKey = (await placeFor(input.roomUrl)).universeKey;
    personKey = `guest:${userId}`;
    target = `gb:${universeKey}`;
  }
  // The same note from a signed-in person Orbit had no account for yet was filed under their guest key: it is still that turn
  const askedFor = (key: string): Prisma.VoiceNoteTurnWhereInput => ({ scope, target, clientTurnId, personKey: { in: key.startsWith('person:') ? [key, `guest:${userId}`] : [key] } });
  let asked = askedFor(personKey);
  const same = (turn: VoiceNoteTurn) => {
    if (turn.fingerprint !== fingerprint) throw new VoiceNoteError('This turn id was used for something else', 409);
    return replay(turn, now);
  };

  const earlier = await prisma.voiceNoteTurn.findFirst({ where: asked, orderBy: { createdAt: 'asc' } });
  if (earlier) return same(earlier);

  // Read now, so a change on the Limits page counts from the next note
  const { limits } = await getVoiceLimits();
  if (seconds > limits.longestNoteSeconds + MEASURE_SLACK_SECONDS) return { ok: false, reason: 'too-long', longestSeconds: limits.longestNoteSeconds };

  // Who pays is fixed here, for this attempt. Throws BotSettingsError(404) for a bot that isn't there
  // A turn spoken on a device is heard only by what the owner chose: no Universe AI standing in for their key
  // A teammate on a shared Brick is heard on the holder's voice key only where it is lent for them (lib/brick-lend.ts);
  // anyone else is heard as they always were. A note said nearby names its room, a direct message names none
  const teammate = scope === 'bot' ? await teammateOf(botId!, personKey) : null;
  const where = { roomUrl: typeof input.roomUrl === 'string' ? input.roomUrl : null, nearby: typeof input.roomUrl === 'string' && !!input.roomUrl };
  const others = teammate ? { universeIds: await lendUniversesFor(botId!, teammate, where) } : undefined;
  const hearing = scope === 'bot' ? await botHearing(botId!, adapters, { noStandIn: !!deviceId, ...(others ? { others } : {}) }) : await universeAiHearing(adapters);
  // Kept with the turn, so it is heard later on the same lend or not on the holder's key at all
  if (scope === 'bot' && hearing.lentIn) universeKey = hearing.lentIn;
  if (hearing.route === 'none' || !hearing.payer) return { ok: false, reason: 'no-hearing' };

  // The note and its answer are one reply, checked before anything is heard: the bot's own daily cap whatever it answers on, and
  // Universe AI's windows when it answers there (lib/reply-limits.ts skips those for a person's own key)
  // The limits the reply was allowed under, counted again under the reservation lock below (with the notes already on their way)
  const slots: ReplySlot[] = [];
  let replySource: 'universe-ai' | 'provider' | 'own-key' | null = null;
  if (scope === 'bot') {
    if (input.source !== 'universe-ai' && input.source !== 'provider' && input.source !== 'own-key') throw new VoiceNoteError('source must be universe-ai, provider or own-key', 400);
    // The bot server says what the Brick answers on for its holder. A teammate is answered on the holder's key only where it is
    // lent for them (lib/bot-ai-credentials.ts), and on their own allowance otherwise, so their note is checked and counted that way
    let source: 'universe-ai' | 'provider' | 'own-key' = input.source;
    const mine = teammate ? await chosenKey(botId!, teammate) : null;
    if (mine) {
      // On a key of their own, unless it is gone, or down and set to let Universe AI stand in. One set to stop rests: nothing
      // of the reply is Universe AI's, so it is never counted there or met with "Ask for more"
      const key = await prisma.botsAiProvider.findFirst({ where: { providerId: mine.keyId, ownerId: mine.ownerId }, select: { downSince: true, ifDown: true, model: true, settings: true } });
      source = key && (answersNow(key) || key.ifDown === 'stop') ? 'own-key' : 'universe-ai';
    } else if (teammate) {
      const bot = input.source === 'own-key' ? await prisma.bot.findUnique({ where: { id: botId! }, select: { id: true, ownerId: true, aiProviderRef: true } }) : null;
      source = bot && (await lentUniverseFor(bot, teammate, where)) ? 'own-key' : 'universe-ai';
    }
    replySource = source;
    const allowance = await checkReplyAllowance(botId!, { userId, isGuest: input.isGuest, source }, now, slots);
    if (!allowance.allowed) return { ok: false, reason: 'reply-limit', allowance };
  }

  const ownerDayLimit = scope === 'bot' ? await ownerKeyDayLimitSeconds(hearing) : null;
  const day = dayOf(now);
  const tomorrow = new Date(day.getTime() + DAY).toISOString();
  const universeAi = hearing.payer === 'universe-ai';

  let capped = null as SpeechStop | null;
  let outOfReplies = null as string | null;
  const reserved = await prisma.$transaction(async (tx): Promise<Reservation | typeof AGAIN> => {
    // One lock for every reservation: they are short and few, and nothing can take the last minute twice
    await lockSpeech(tx);
    if (scope === 'bot' && personKey.startsWith('guest:') && signedIn) {
      // A signed-in person Orbit had no account for a moment ago: looked up again under the lock, so an ask that found the account
      // in the meantime and reserved this note under it is found here, and the note is never two turns
      const again = await resolveUsagePerson(userId, false, tx);
      if (!again.personId && again.guest !== true) throw new VoiceNoteError('Who sent this note can\'t be looked up now', 503);
      if (again.personId) {
        // The reply slots above were worked out for the guest this person was filed as: the whole ask is made again once, now that the
        // account is there, so they are the account's (limits, windows and the notes on their way all follow the new key)
        if (!repeated) return AGAIN;
        personKey = `person:${again.personId}`;
        asked = askedFor(personKey);
      }
    }
    const raced = await tx.voiceNoteTurn.findFirst({ where: asked, orderBy: { createdAt: 'asc' } });
    if (raced) return same(raced);

    // The reply slot is taken under the lock: two notes at the same instant never both see the last reply free. What is counted is the
    // replies already used plus the notes reserved and not yet answered (they have no usage row yet), from the same limits the check above read
    for (const slot of slots) {
      // The notes on their way are read first, then the replies used: a note answered in between is then counted twice at worst (as on its
      // way and as used), never missed
      const onTheWay = await notesOnTheWay(tx, slot, now);
      const used = await tx.botsAiUsage.count({ where: slot.usage });
      if (used + onTheWay >= slot.limit) {
        await tx.botReplyLimitHit.createMany({ data: [slot.hit], skipDuplicates: true });
        outOfReplies = slot.personId;
        return { ok: false, reason: 'reply-limit', allowance: { allowed: false, limit: slot.kind, resetsAt: slot.resetsAt, who: slot.who, ...(slot.team ? { team: true, ...(slot.ownKey ? { ownKey: true } : {}) } : {}) } };
      }
    }

    const counted = { released: false };
    const sum = async (where: Prisma.VoiceNoteTurnWhereInput) => (await tx.voiceNoteTurn.aggregate({ _sum: { seconds: true }, where: { ...counted, ...where } }))._sum.seconds ?? 0;
    const fits = (used: number, minutes: number) => used + seconds <= minutes * 60;

    if (universeAi) {
      // The month's spending stop on speech Universe AI pays for (lib/speech-cap.ts): a note is held back whole, before it is heard. What
      // notes and replies already let through may still take, and have not written to the books yet, is added (lib/speech-reserved.ts): read
      // under this lock, where a note's event is written too, so each use is counted once and the last minutes of a Limit are never given twice
      const inFlight = await speechReserved(tx, { personKey, replySeconds: limits.replySeconds, now });
      const stop = await checkSpeechCap({ personId: personKey.startsWith('person:') ? personKey.slice('person:'.length) : null, seconds, inFlight }, now, tx);
      if (stop) {
        capped = stop;
        return { ok: false, reason: 'note-minutes', limit: stop.stopped === 'person' ? 'person' : 'universe', resetsAt: stop.resetsAt };
      }
      if (scope === 'bot') {
        if (!fits(await sum({ scope: 'bot', personKey, payer: 'universe-ai', createdAt: { gte: day } }), limits.noteMinutesPerPerson)) return { ok: false, reason: 'note-minutes', limit: 'person', resetsAt: tomorrow };
      } else {
        if (!fits(await sum({ scope: 'guest-brick', personKey, createdAt: { gte: day } }), limits.guestNoteMinutesPerGuest)) return { ok: false, reason: 'note-minutes', limit: 'person', resetsAt: tomorrow };
        if (!fits(await sum({ scope: 'guest-brick', universeKey, createdAt: { gte: day } }), limits.guestNoteMinutesPerUniverse)) return { ok: false, reason: 'note-minutes', limit: 'universe', resetsAt: tomorrow };
      }
      if (!fits(await sum({ payer: 'universe-ai', createdAt: { gte: new Date(now.getTime() - HOUR) } }), limits.noteMinutesPerHour)) return { ok: false, reason: 'busy' };
      const atOnce = await tx.voiceNoteTurn.count({
        where: {
          payer: 'universe-ai',
          OR: [
            { state: 'reserved', createdAt: { gt: new Date(now.getTime() - STARTING_MS) } },
            { state: 'hearing', leaseUntil: { gt: now } },
          ],
        },
      });
      if (atOnce >= limits.notesAtOnce) return { ok: false, reason: 'busy' };
    }

    if (scope === 'bot' && !universeAi) {
      // The owner's key: the same day its group listening counts on (lib/voice-listening.ts), so a note counts there too. Only a
      // note that fits whole is taken, as on every other pool: the length is known before anything is paid. The limit is checked in
      // the same statement that adds to the day, so live listening reported at that moment (which takes no lock) is counted too
      const where = { botId_day: { botId: botId!, day } };
      if (ownerDayLimit === null) {
        await tx.voiceListenUse.upsert({ where, create: { botId: botId!, day, seconds }, update: { seconds: { increment: seconds } } });
      } else {
        await tx.voiceListenUse.upsert({ where, create: { botId: botId!, day, seconds: 0 }, update: {} });
        const added = await tx.voiceListenUse.updateMany({ where: { botId: botId!, day, seconds: { lte: ownerDayLimit - seconds } }, data: { seconds: { increment: seconds } } });
        if (added.count === 0) return { ok: false, reason: 'note-minutes', limit: 'bot', resetsAt: tomorrow };
      }
    }

    const turn = await tx.voiceNoteTurn.create({
      data: { scope, personKey, target, botId, universeKey, clientTurnId, deviceId, fingerprint, payer: hearing.payer!, providerId: hearing.provider?.id ?? null, seconds, state: 'reserved', replySource, createdAt: now },
    });
    return { ok: true, turn: view(turn), replay: false };
  }, SPEECH_LOCK);
  // Written once the speech lock is let go
  if (outOfReplies) await recordLimitStop({ product: 'replies', personId: outOfReplies, botId, reason: 'person' }, now);
  if (capped) await recordLimitStop({ product: 'speech', personId: personKey.startsWith('person:') ? personKey.slice('person:'.length) : null, botId, reason: capped.stopped }, now);
  if (reserved === AGAIN) return reserveVoiceNote(input, now, true);
  // Only a note that got its reply slot shows they are being answered again
  if (reserved.ok && replySource !== null && replySource !== 'own-key' && personKey.startsWith('person:')) await closeRepliesAsk(personKey.slice('person:'.length), now);
  return reserved;
}

/** Gives back a reservation that was never used: its seconds stop counting, on the bot's day too. */
async function release(turn: VoiceNoteTurn, db: Prisma.TransactionClient | typeof prisma = prisma) {
  if (onBotDay(turn)) {
    await db.$executeRaw(
      Prisma.sql`UPDATE "voice_listen_uses" SET "seconds" = GREATEST("seconds" - ${turn.seconds}, 0), "updated_at" = NOW() WHERE "bot_id" = ${turn.botId} AND "day" = ${dayOf(turn.createdAt).toISOString().slice(0, 10)}::date`
    );
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Leases
// ---------------------------------------------------------------------------------------------------------------------

export type Lease =
  /**
   * `hearing` names the key to hear with (checked again now, so a key pulled since the reservation is never used). `reconcile`:
   * the provider ids of a hearing a bot server started and lost; look it up, never send the note again. `transcript`: the words
   * heard, for the answer stage.
   */
  | { granted: true; generation: number; leaseUntil: string; hearing?: NoteHearing; reconcile?: unknown; transcript?: string }
  /** `held`: another bot server has it now. Anything else is the turn's state: nothing more to run. */
  | { granted: false; reason: 'held' | 'no-hearing' | 'expired' | TurnState };

async function findTurn(id: string): Promise<VoiceNoteTurn> {
  const turn = await prisma.voiceNoteTurn.findUnique({ where: { id: idOf(id, 'id', 64) } });
  if (!turn) throw new VoiceNoteError('Turn not found', 404);
  return turn;
}

/** Moves a turn on only if nobody else did first: the state and generation it was read with. */
const moveOn = (turn: VoiceNoteTurn, data: Prisma.VoiceNoteTurnUpdateManyMutationInput, onLease = false) =>
  // `onLease`: a recovery that took the turn over because its lease had run out only does so while the lease is still the one it read:
  // a bot server that reported its progress in the meantime renewed it (without a new generation), and is still the one holding it
  prisma.voiceNoteTurn.updateMany({ where: { id: turn.id, state: turn.state, generation: turn.generation, ...(onLease ? { leaseUntil: turn.leaseUntil } : {}) }, data });

/** Marks a turn failed and gives back its reservation, once. */
async function failUnused(turn: VoiceNoteTurn) {
  await prisma.$transaction(async (tx) => {
    const done = await tx.voiceNoteTurn.updateMany({ where: { id: turn.id, state: turn.state, generation: turn.generation, released: false }, data: { state: 'failed', released: true, leaseUntil: null } });
    if (done.count > 0) await release(turn, tx);
  });
}

/** Whether the sender is one of the Brick's team, not its holder (lib/brick-members.ts). */
async function isTeammate(botId: string, personKey: string): Promise<boolean> {
  return personKey.startsWith('person:') && !!(await activeMember(botId, personKey.slice('person:'.length)));
}

/** The sender's Orbit id when they are one of the Brick's team, else null. */
async function teammateOf(botId: string, personKey: string): Promise<string | null> {
  return (await isTeammate(botId, personKey)) ? personKey.slice('person:'.length) : null;
}

/** A turn's hearing again. A teammate's, only on the lend it was reserved on: a note on their own allowance stays there. */
async function turnHearing(turn: VoiceNoteTurn, adapters: Set<string>): Promise<NoteHearing> {
  if (!(await isTeammate(turn.botId!, turn.personKey))) return botHearing(turn.botId!, adapters, { noStandIn: !!turn.deviceId });
  const universeIds = turn.payer === 'owner' && turn.universeKey ? [turn.universeKey] : [];
  return botHearing(turn.botId!, adapters, { others: { universeIds } });
}

/**
 * The hearing for a turn now: the same payer and the same provider it was reserved with, or nothing. A key swapped since was never
 * checked against its own day, and a hearing being looked up is only ever looked up at the provider that took the note.
 */
async function hearingFor(turn: VoiceNoteTurn, adapters: Set<string>): Promise<NoteHearing | null> {
  // Only a bot that is gone has no hearing; anything else (the database away a moment) is thrown, and the turn stays as it is to
  // be asked again, never given up on
  const now =
    turn.scope === 'bot'
      ? await turnHearing(turn, adapters).catch((error: unknown) => {
          if (error instanceof BotSettingsError && error.status === 404) return null;
          throw error;
        })
      : await universeAiHearing(adapters);
  return now && now.route !== 'none' && now.payer === turn.payer && (now.provider?.id ?? null) === turn.providerId ? now : null;
}

/** Asks to run a stage of a turn: "hearing" (send the note to the provider) or "answer" (run the model on the words). */
export async function leaseVoiceNoteStage(id: string, input: { stage?: unknown; adapters?: unknown }, now: Date = new Date()): Promise<Lease> {
  const entered = Date.now();
  const stage = input.stage;
  if (stage !== 'hearing' && stage !== 'answer') throw new VoiceNoteError('stage must be hearing or answer', 400);
  const turn = await findTurn(id);
  const generation = turn.generation + 1;
  const leaseUntil = new Date(now.getTime() + LEASE_MS);
  const granted = { granted: true as const, generation, leaseUntil: leaseUntil.toISOString() };
  const live = turn.leaseUntil !== null && turn.leaseUntil > now;

  if (stage === 'hearing') {
    if (turn.state === 'hearing' && live) return { granted: false, reason: 'held' };
    if (turn.state === 'hearing' && !turn.providerRefs) {
      // The bot server that held it is gone, and nobody knows whether the provider got the note: never sent again
      const done = await moveOn(turn, { state: 'uncertain', leaseUntil: null }, true);
      return { granted: false, reason: done.count > 0 ? 'uncertain' : 'held' };
    }
    if (turn.state !== 'reserved' && turn.state !== 'hearing') return { granted: false, reason: turn.state as TurnState };
    if (turn.state === 'reserved' && turn.createdAt.getTime() <= now.getTime() - STARTING_MS) {
      // Too late to start: it stopped counting as one being heard (the notes-at-once count) and is given back, so it never starts
      // past that count. A new send is a new turn
      await failUnused(turn);
      return { granted: false, reason: 'expired' };
    }
    const hearing = await hearingFor(turn, readAdapterList(input.adapters));
    if (!hearing) {
      // The key it was reserved with can't be used now. A hearing that was started stays counted
      if (turn.state === 'reserved') await failUnused(turn);
      else await moveOn(turn, { state: 'uncertain', leaseUntil: null }, true);
      return { granted: false, reason: 'no-hearing' };
    }
    if (turn.state === 'reserved') {
      // Started under the reservations' lock, still young enough at that moment (the clock moved on while the hearing was looked
      // up): a reservation counts as being heard until it is too old, then never starts, so nothing passes the notes at once.
      // Nothing is looked up while the lock is held: the look-up reads on its own connections, so every lease waiting here with one
      // connection taken and asking for another could use up the pool and stop all of them until a time-out. The hearing is looked
      // up again once the lock is let go instead, and a lend the owner took back while this waited for the lock gives the note back
      // before anything was sent (the bot server has not been told it may start yet)
      const adapters = readAdapterList(input.adapters);
      const started = await prisma.$transaction(async (tx) => {
        await lockSpeech(tx);
        const at = now.getTime() + (Date.now() - entered);
        const moved = await tx.voiceNoteTurn.updateMany({
          where: { id: turn.id, state: 'reserved', generation: turn.generation, createdAt: { gt: new Date(at - STARTING_MS) } },
          data: { state: 'hearing', generation, leaseUntil },
        });
        return { count: moved.count };
      }, SPEECH_LOCK);
      if (started.count === 0) {
        const after = await findTurn(turn.id);
        if (after.state !== 'reserved') return { granted: false, reason: 'held' };
        await failUnused(after);
        return { granted: false, reason: 'expired' };
      }
      let current: NoteHearing | null;
      try {
        current = await hearingFor(turn, adapters);
      } catch (error) {
        // The hearing can't be read just now: it was not started, so it is put back as it was, to be asked again
        await prisma.voiceNoteTurn.updateMany({ where: { id: turn.id, state: 'hearing', generation }, data: { state: 'reserved', generation: turn.generation, leaseUntil: null } });
        throw error;
      }
      if (!current) {
        await failUnused({ ...turn, state: 'hearing', generation });
        return { granted: false, reason: 'no-hearing' };
      }
      return { ...granted, hearing: current };
    }
    const done = await moveOn(turn, { state: 'hearing', generation, leaseUntil }, true);
    if (done.count === 0) return { granted: false, reason: 'held' };
    return { ...granted, hearing, reconcile: turn.providerRefs };
  }

  if (turn.state === 'answering' && live) return { granted: false, reason: 'held' };
  if (turn.state === 'answering') {
    // The model may have run: not run again on its own
    const done = await moveOn(turn, { state: 'uncertain', leaseUntil: null });
    return { granted: false, reason: done.count > 0 ? 'uncertain' : 'held' };
  }
  if (turn.state !== 'heard') return { granted: false, reason: turn.state as TurnState };
  const kept = turn.buffer && turn.bufferUntil && turn.bufferUntil > now ? openBuffer(turn.id, turn.buffer) : null;
  if (!kept) {
    await moveOn(turn, { state: 'failed', buffer: null, bufferUntil: null });
    return { granted: false, reason: 'expired' };
  }
  const done = await moveOn(turn, { state: 'answering', generation, leaseUntil });
  if (done.count === 0) return { granted: false, reason: 'held' };
  return { ...granted, transcript: kept.transcript };
}

// ---------------------------------------------------------------------------------------------------------------------
// What happened
// ---------------------------------------------------------------------------------------------------------------------

/**
 * What the bot server holding a stage says happened, with the generation it was given (a late one is refused, 409):
 * - submitted { refs }: the provider took the note; its ids, so a lost hearing is looked up instead of sent again;
 * - heard { transcript, seconds?, costMicros? }: the words, kept encrypted for the answer stage;
 * - hearing-failed { charged: "no" | "yes" | "unknown" }: only "no" gives the reservation back. A timeout is "unknown", never "no".
 *   "yes" goes into the books with the note's seconds, as a heard note does;
 * - answered { answer }: kept encrypted until the device has it, 15 minutes at most;
 * - answer-failed: the words stay, so the answer can be tried again without hearing the note again;
 * - delivered (no generation): the device has the answer; it is deleted.
 */
export async function recordVoiceNote(id: string, input: Record<string, unknown>, now: Date = new Date()): Promise<{ id: string; state: TurnState }> {
  const turn = await findTurn(id);
  const event = input.event;
  const ok = (state: TurnState) => ({ id: turn.id, state });

  if (event === 'delivered') {
    if (turn.state === 'delivered') return ok('delivered');
    if (turn.state !== 'answered') throw new VoiceNoteError(`A ${turn.state} turn has no answer to deliver`, 409);
    await prisma.voiceNoteTurn.updateMany({ where: { id: turn.id, state: 'answered' },
      // The answer is gone, but its time is kept: a note delivered a moment after it was answered is still counted as on its way for the short
      // while its reply row may take to land (the clause in reserveVoiceNote); the sweep clears the time once it has passed
      data: { state: 'delivered', buffer: null } });
    return ok('delivered');
  }

  const generation = wholeOf(input.generation, 'generation', 1, 1_000_000);
  const holding = (state: TurnState) => {
    if (turn.generation !== generation || turn.state !== state) throw new VoiceNoteError('Another Brick server has this turn now', 409);
  };
  const fenced = (count: number) => {
    if (count === 0) throw new VoiceNoteError('Another Brick server has this turn now', 409);
  };

  switch (event) {
    case 'submitted': {
      holding('hearing');
      const refs = input.refs;
      if (typeof refs !== 'object' || refs === null || JSON.stringify(refs).length > 2_000) throw new VoiceNoteError('refs must be an object of the provider\'s ids', 400);
      fenced((await moveOn(turn, { providerRefs: refs as Prisma.InputJsonValue, leaseUntil: new Date(now.getTime() + LEASE_MS) })).count);
      return ok('hearing');
    }
    case 'heard': {
      holding('hearing');
      if (typeof input.transcript !== 'string') throw new VoiceNoteError('transcript is required', 400);
      const heardSeconds = input.seconds === undefined ? turn.seconds : Math.min(turn.seconds, wholeOf(input.seconds, 'seconds', 0, LENGTH_CEILING));
      const costMicros = input.costMicros === undefined ? null : wholeOf(input.costMicros, 'costMicros', 0, 2_000_000_000);
      // Half of what a kept turn can hold is left for the answer, in bytes (a long note in a language with three bytes to a letter would
      // otherwise fill the buffer and the answer could never be stored, after both providers were already paid)
      let transcript = input.transcript.slice(0, 20_000);
      while (Buffer.byteLength(transcript) > BUFFER_MAX_BYTES / 2) transcript = transcript.slice(0, Math.floor(transcript.length * 0.9));
      const buffer = sealBuffer(turn.id, { transcript });
      // The note moves to heard and its event goes into the books in one transaction, under the lock every speech reservation reads under
      // (lib/speech-reserved.ts): a reservation sees the note as waiting (no event) or as spent (the event), never both and never neither.
      // If the books can't be written nothing moved, the note is still being heard, and the same report can be sent again. What was heard
      // is in the books once (the turn's id is the event's), whoever pays; hearing that was done stays counted
      await prisma.$transaction(async (tx) => {
        await lockSpeech(tx);
        const done = await tx.voiceNoteTurn.updateMany({
          where: { id: turn.id, state: 'hearing', generation },
          data: { state: 'heard', heardSeconds, costMicros, buffer, bufferUntil: new Date(now.getTime() + BUFFER_MS), leaseUntil: null },
        });
        fenced(done.count);
        await recordSpeechHeard(turn, heardSeconds, costMicros, now, tx);
      }, SPEECH_LOCK);
      return ok('heard');
    }
    case 'hearing-failed': {
      holding('hearing');
      const charged = input.charged;
      if (charged !== 'no' && charged !== 'yes' && charged !== 'unknown') throw new VoiceNoteError('charged must be no, yes or unknown', 400);
      if (charged === 'no') {
        await prisma.$transaction(async (tx) => {
          const done = await tx.voiceNoteTurn.updateMany({ where: { id: turn.id, state: 'hearing', generation, released: false }, data: { state: 'failed', released: true, leaseUntil: null } });
          fenced(done.count);
          await release(turn, tx);
        });
      } else if (charged === 'yes') {
        // The provider did the work, words or not: the note's seconds move from waiting into the books in one step under the speech
        // lock, as when it is heard (lib/speech-reserved.ts)
        await prisma.$transaction(async (tx) => {
          await lockSpeech(tx);
          const done = await tx.voiceNoteTurn.updateMany({ where: { id: turn.id, state: 'hearing', generation }, data: { state: 'failed', heardSeconds: turn.seconds, leaseUntil: null } });
          fenced(done.count);
          await recordSpeechHeard(turn, turn.seconds, null, now, tx);
        }, SPEECH_LOCK);
      } else {
        fenced((await moveOn(turn, { state: 'failed', leaseUntil: null })).count);
      }
      return ok('failed');
    }
    case 'answered': {
      holding('answering');
      if (typeof input.answer !== 'string') throw new VoiceNoteError('answer is required', 400);
      const kept = turn.buffer ? openBuffer(turn.id, turn.buffer) : null;
      // A device turn's words have done their work once there is an answer: they are not kept beside it
      const value = { transcript: turn.deviceId ? '' : (kept?.transcript ?? ''), answer: input.answer };
      if (Buffer.byteLength(JSON.stringify(value)) > BUFFER_MAX_BYTES) throw new VoiceNoteError(`The answer and its words are over ${BUFFER_MAX_BYTES / 1024} KB`, 400);
      const buffer = sealBuffer(turn.id, value);
      // Under the lock every reservation counts under (as is the reply's usage row, app/api/bots/ai-usage/route.ts): a reservation reads the notes
      // on their way and then the replies used inside one hold of it, so a note is never answered between those two reads
      const answered = await prisma.$transaction(async (tx) => {
        await lockSpeech(tx);
        return tx.voiceNoteTurn.updateMany({ where: { id: turn.id, state: turn.state, generation: turn.generation }, data: { state: 'answered', buffer, bufferUntil: new Date(now.getTime() + BUFFER_MS), leaseUntil: null } });
      }, SPEECH_LOCK);
      fenced(answered.count);
      return ok('answered');
    }
    case 'answer-failed': {
      holding('answering');
      fenced((await moveOn(turn, { state: 'heard', leaseUntil: null })).count);
      return ok('heard');
    }
    default:
      throw new VoiceNoteError('event must be submitted, heard, hearing-failed, answered, answer-failed or delivered', 400);
  }
}

/** Deletes every kept answer whose 15 minutes are over. */
export async function sweepVoiceNoteBuffers(now: Date = new Date()): Promise<number> {
  const done = await prisma.voiceNoteTurn.updateMany({ where: { bufferUntil: { lt: now } }, data: { buffer: null, bufferUntil: null } });
  return done.count;
}

/**
 * Gives back reservations that were never started: a bot server that crashed or lost its connection between reserving and
 * leasing leaves a turn "reserved" that would keep counting on the person's minutes, the hour's minutes and the owner key's day
 * until midnight. Each is marked failed and given back once, guarded on its state, so a lease that comes in at the same moment
 * is never given back twice. The same turn asked again then answers as failed: a new send is a new turn.
 */
export async function sweepStaleReservations(now: Date = new Date(), limit = 200): Promise<number> {
  const stale = await prisma.voiceNoteTurn.findMany({
    where: { state: 'reserved', released: false, createdAt: { lt: new Date(now.getTime() - STARTING_MS) } },
    orderBy: { createdAt: 'asc' },
    take: limit,
  });
  let released = 0;
  for (const turn of stale) {
    // One at a time, each in its own transaction: few, and each must be given back exactly once
    released += await prisma.$transaction(async (tx) => {
      const done = await tx.voiceNoteTurn.updateMany({ where: { id: turn.id, state: 'reserved', released: false }, data: { state: 'failed', released: true, leaseUntil: null } });
      if (done.count !== 1) return 0;
      await release(turn, tx);
      return 1;
    });
  }
  return released;
}
