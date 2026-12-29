/**
 * A turn spoken on a linked device (device link contract v2.2, parts 6 and 8; checks C, E, G). Orbit decides who is
 * speaking to which Brick. The gateway gets a ticket and never an owner's or a Brick's id. The bot server takes the
 * ticket once. Before anything is sent back to the device, the gateway asks whether the link is still the one the turn
 * began with. No words and no sound are kept here: who pays and how much is the voice note turn's, as for a voice note.
 */
import type { BrickDeviceTurn, Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { recordMeterEvent } from '@/lib/meter';
import { personKeyOf } from '@/lib/meter-values';
import { lockSpeech, SPEECH_LOCK } from '@/lib/speech-reserved';
import { getVoiceLimits } from '@/lib/voice-limits';
import { VOICE_RANGES } from '@/lib/voice-limit-values';
import { MEASURE_SLACK_SECONDS } from '@/lib/voice-note-turns';
import { universeAiDefaults } from '@/lib/voice-providers';
import { digestOf, isDigest, randomSecret } from './crypto';
import { badRequest, deviceRefused, type Refusal } from './errors';
import { botOnSeat, holdByToken } from './tokens';
import { ACT_CONSENT, SPEECH_CONSENT, TICKET_LIFE_MS } from './values';

/** The board's own name for a turn: 16 random bytes in base64url. */
const TURN = /^dev:[A-Za-z0-9_-]{22}$/;
/** Ticket prefix, so that one is never mistaken for another kind of key. */
const TICKET = 'bdu_';

/** The one name a turn goes by outside this file: the device and the seat in front of the board's own (part 8). */
export const turnIdOf = (deviceId: string, seatId: string, turn: string) => `dev:${deviceId}:${seatId}:${turn.slice('dev:'.length)}`;

export type TurnTicket =
  | { ok: true; ticket: string; expiresAt: Date; longestSeconds: number }
  /** The turn can't start. `no-brick`: the seat's Brick can't be spoken to now. `failed`: this turn id was used for other sound. */
  | { ok: true; reason: 'no-brick' | 'too-long' | 'failed'; longestSeconds: number }
  | Refusal;

/** Whether this link's owner was told that the device can talk, and what that uses. */
const mayTalk = async (tx: Prisma.TransactionClient, deviceId: string): Promise<boolean> =>
  (await tx.brickDevice.count({ where: { id: deviceId, speechVersion: { gte: SPEECH_CONSENT } } })) > 0;

/**
 * A ticket for one turn. Asked again for the same turn and the same bytes (the link dropped, or the ticket ran out) it
 * gives a new ticket for the same turn, never a second turn.
 */
export async function startTurn(input: { token: unknown; seat: unknown; turn: unknown; contentHash: unknown; seconds: unknown }, now: Date = new Date()): Promise<TurnTicket> {
  const { token, seat, turn, contentHash, seconds } = input;
  if (typeof seat !== 'string' || !seat || seat.length > 64 || typeof turn !== 'string' || !TURN.test(turn) || !isDigest(contentHash)) return badRequest;
  if (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds < 1 || seconds > VOICE_RANGES.longestNoteSeconds.max + MEASURE_SLACK_SECONDS) return badRequest;
  const { limits } = await getVoiceLimits();
  const longestSeconds = limits.longestNoteSeconds;

  return prisma.$transaction(async (tx): Promise<TurnTicket> => {
    const held = await holdByToken(tx, token, now);
    if (!held) return deviceRefused;
    // `holdByToken` holds the device (its lock, then its row) to the end of this transaction, so two asks for one turn make one record
    const botId = await botOnSeat(tx, held, seat);
    if (!botId || !(await mayTalk(tx, held.deviceId))) return { ok: true, reason: 'no-brick', longestSeconds };
    if (seconds > longestSeconds + MEASURE_SLACK_SECONDS) return { ok: true, reason: 'too-long', longestSeconds };

    const where = { deviceId_turn: { deviceId: held.deviceId, turn } };
    const earlier = await tx.brickDeviceTurn.findUnique({ where });
    // The same turn id with other bytes, another seat or another link is refused: it is never a second turn
    if (earlier && (earlier.contentHash !== contentHash || earlier.seatId !== seat || earlier.botId !== botId || earlier.linkNumber !== held.linkNumber)) {
      return { ok: true, reason: 'failed', longestSeconds };
    }
    const ticket = `${TICKET}${randomSecret()}`;
    const expiresAt = new Date(now.getTime() + TICKET_LIFE_MS);
    const issued = { ticketDigest: digestOf(ticket), ticketExpiresAt: expiresAt };
    await tx.brickDeviceTurn.upsert({
      where,
      create: { deviceId: held.deviceId, ownerId: held.ownerId, turn, seatId: seat, botId, linkNumber: held.linkNumber, contentHash, seconds, createdAt: now, ...issued },
      // Asked again, it is kept from now: a sweep never removes a turn whose ticket is still good or was just taken
      update: { ...issued, createdAt: now },
    });
    return { ok: true, ticket, expiresAt, longestSeconds };
  });
}

/**
 * Whether this turn may still be told to the device: the token is good, the link number is the one the turn began
 * with, and the seat still holds that Brick, still the owner's and on. Asked before every caption, sound and state.
 */
export async function turnLive(input: { token: unknown; turn: unknown }, now: Date = new Date()): Promise<{ ok: true; live: boolean } | Refusal> {
  const { token, turn } = input;
  if (typeof turn !== 'string' || !TURN.test(turn)) return badRequest;
  return prisma.$transaction(async (tx) => {
    const held = await holdByToken(tx, token, now);
    if (!held) return deviceRefused;
    const row = await tx.brickDeviceTurn.findUnique({ where: { deviceId_turn: { deviceId: held.deviceId, turn } } });
    const live = !!row && row.linkNumber === held.linkNumber && (await botOnSeat(tx, held, row.seatId)) === row.botId;
    return { ok: true as const, live };
  });
}

export interface RedeemedTurn {
  /** Whose turn it is. `matrixUserId` is their chat account, null when they have none yet. */
  person: { uuid: string; name: string; matrixUserId: string | null };
  botId: string;
  deviceId: string;
  turnId: string;
  contentHash: string;
  seconds: number;
  /** Whether this link's owner was told that the device can have the Brick do things: without it a turn is talk only. */
  canAct: boolean;
  /** Goes up each time the device is linked again, so that a yes asked for under one link never counts under another. */
  linkNumber: number;
  /** Universe AI's own speaking voice, for a Brick with no voice of its own turned on. Null when there is none. */
  defaultVoice: { providerId: string; adapter: string; model: string; voiceId: string } | null;
}

/** Takes a ticket, once. Every other case (unknown, used, run out, the link or the Brick changed) is the same refusal. */
export async function redeemTicket(ticket: unknown, now: Date = new Date()): Promise<({ ok: true } & RedeemedTurn) | null> {
  if (typeof ticket !== 'string' || !ticket.startsWith(TICKET) || ticket.length > 200) return null;
  const ticketDigest = digestOf(ticket);
  const found = await prisma.$transaction(async (tx) => {
    const row = await tx.brickDeviceTurn.findUnique({ where: { ticketDigest } });
    if (!row) return null;
    // Used in one statement: of two asks with one ticket, one gets it
    const { count } = await tx.brickDeviceTurn.updateMany({ where: { id: row.id, ticketDigest, ticketExpiresAt: { gt: now } }, data: { ticketDigest: null, ticketExpiresAt: null } });
    if (count !== 1) return null;
    const device = await tx.brickDevice.findUnique({ where: { id: row.deviceId }, include: { owner: { select: { uuid: true, name: true, matrixChatId: true } } } });
    if (!device || device.revokedAt || device.linkNumber !== row.linkNumber || device.speechVersion < SPEECH_CONSENT) return null;
    if ((await botOnSeat(tx, { deviceId: device.id, ownerId: device.ownerId }, row.seatId)) !== row.botId) return null;
    return { row, owner: device.owner, canAct: device.speechVersion >= ACT_CONSENT };
  });
  if (!found) return null;
  const { row, owner, canAct } = found;
  const speech = (await universeAiDefaults()).speech;
  return {
    ok: true,
    person: { uuid: owner.uuid, name: owner.name ?? '', matrixUserId: owner.matrixChatId ?? null },
    botId: row.botId,
    deviceId: row.deviceId,
    turnId: turnIdOf(row.deviceId, row.seatId, row.turn),
    contentHash: row.contentHash,
    seconds: row.seconds,
    canAct,
    linkNumber: row.linkNumber,
    defaultVoice: speech?.defaultVoice ? { providerId: speech.providerId, adapter: speech.adapter, model: speech.model, voiceId: speech.defaultVoice.voiceId } : null,
  };
}

/* ------------------------------------ what the bot server asks while it works ------------------------------------ */

const TURN_ID = /^dev:([0-9a-f-]{36}):([^:]{1,64}):([A-Za-z0-9_-]{22})$/;

/** The turn behind a bot server's name for it, when it may still be worked on: the link and the Brick are as they were. */
async function workable(db: Prisma.TransactionClient, turnId: unknown) {
  const named = typeof turnId === 'string' ? TURN_ID.exec(turnId) : null;
  if (!named) return null;
  const [, deviceId, seatId, random] = named;
  const row = await db.brickDeviceTurn.findUnique({ where: { deviceId_turn: { deviceId, turn: `dev:${random}` } } });
  const device = row ? await db.brickDevice.findUnique({ where: { id: deviceId } }) : null;
  if (!row || !device || row.seatId !== seatId || device.revokedAt || device.linkNumber !== row.linkNumber || device.speechVersion < SPEECH_CONSENT) return null;
  if ((await botOnSeat(db, { deviceId, ownerId: device.ownerId }, seatId)) !== row.botId) return null;
  return row;
}

/** Asked before every step that costs something or leaves something behind. A disconnect stops the work, not only the board. */
export async function turnStillOn(turnId: unknown): Promise<boolean> {
  return prisma.$transaction(async (tx) => !!(await workable(tx, turnId)));
}

/** The bot server's own name for a claim: random, made for one turn. */
const CLAIM = /^[A-Za-z0-9_-]{16,64}$/;

/**
 * The one time a turn's answer may be made into sound. A second claim, also after a bot server restart, is no; the same
 * claim asked again (its answer was lost) is yes while nothing was said about it. It is kept with the longest the sound may
 * take and whose key makes it, so it is counted even if the bot server never says what it took.
 */
export async function claimSpeech(input: { turnId: unknown; claim: unknown; seconds: unknown; payer: unknown }, now: Date = new Date()): Promise<boolean> {
  const { turnId, claim, seconds, payer } = input;
  if (typeof claim !== 'string' || !CLAIM.test(claim)) return false;
  if (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds < 1 || seconds > VOICE_RANGES.replySeconds.max) return false;
  if (payer !== 'universe-ai' && payer !== 'owner') return false;
  return prisma.$transaction(async (tx) => {
    const row = await workable(tx, turnId);
    if (!row) return false;
    const { count } = await tx.brickDeviceTurn.updateMany({ where: { id: row.id, speechAt: null }, data: { speechAt: now, speechClaim: claim, speechMaxSeconds: seconds, speechPayer: payer } });
    if (count === 1) return true;
    return (await tx.brickDeviceTurn.count({ where: { id: row.id, speechClaim: claim, spokenSeconds: null } })) === 1;
  });
}

/** The voice reply a turn took from its person, if it took one: what keeps its place in their count and its hold on the month. */
const voiceReplyOf = (row: BrickDeviceTurn) => ({ botId: row.botId, turnId: turnIdOf(row.deviceId, row.seatId, row.turn) });

/** The seconds of one claimed turn, into the books once. Call it under `lockSpeech`, in the same transaction. */
async function book(tx: Prisma.TransactionClient, row: BrickDeviceTurn, seconds: number, payer: 'universe-ai' | 'owner', occurredAt: Date): Promise<void> {
  const { count } = await tx.brickDeviceTurn.updateMany({ where: { id: row.id, spokenSeconds: null }, data: { spokenSeconds: seconds } });
  // Reported already
  if (count !== 1) return;
  // Nothing was made: nothing is put in the books
  if (seconds > 0) {
    // An account that is gone keeps its seconds in everyone's total, under nobody's name
    const personId = (await tx.user.findUnique({ where: { id: row.ownerId }, select: { id: true } }))?.id ?? null;
    const paidByOwner = payer === 'owner';
    await recordMeterEvent(
      {
        eventId: `speech:device:${row.id}`,
        kind: 'speech',
        pool: 'chat',
        occurredAt,
        personKey: personKeyOf({ personId }),
        personId,
        botId: row.botId,
        brick: true,
        payerKind: paidByOwner ? 'person' : 'universe',
        payerPersonId: paidByOwner ? personId : null,
        route: paidByOwner ? 'own-key' : 'universe-ai',
        jobId: null,
        quantity: seconds,
        unit: 'second',
        costMicros: null,
        basis: paidByOwner ? 'paid_by_other' : 'unknown',
        sourceRef: `brick_device_turns:${row.id}`,
        detail: { part: 'speaking', scope: 'device' },
      },
      tx,
    );
  }
  // Made: the seconds are in the books now, so the hold ends and the reply stays counted. Nothing made: the reply is theirs
  // again, also when the bot server never heard that it was taken
  if (seconds > 0) await tx.voiceReplyUse.updateMany({ where: voiceReplyOf(row), data: { seconds: 0 } });
  else await tx.voiceReplyUse.deleteMany({ where: voiceReplyOf(row) });
}

/**
 * What a turn's sound took, into the books once, whoever's key made it. Taken also after a disconnect: the sound was
 * made. The hold its voice reply kept on the month's speech ends here, as the seconds are now in the books. 0 means nothing was
 * made, and the voice reply is given back.
 *
 * 0 also takes a claim back: a bot server that never heard whether its claim was taken makes no sound and says so. Should
 * the claim itself arrive after that, it finds the turn spent and nothing is ever booked for it.
 */
export async function recordSpoken(input: { turnId: unknown; claim: unknown; seconds: unknown; payer: unknown }, now: Date = new Date()): Promise<boolean> {
  const named = typeof input.turnId === 'string' ? TURN_ID.exec(input.turnId) : null;
  const { claim, seconds, payer } = input;
  if (!named || typeof claim !== 'string' || !CLAIM.test(claim)) return false;
  if (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds < 0 || seconds > VOICE_RANGES.replySeconds.max) return false;
  if (payer !== 'universe-ai' && payer !== 'owner') return false;
  const [, deviceId, seatId, random] = named;
  const where = { deviceId_turn: { deviceId, turn: `dev:${random}` } };
  return prisma.$transaction(async (tx) => {
    await lockSpeech(tx);
    let row = await tx.brickDeviceTurn.findUnique({ where });
    if (!row || row.seatId !== seatId) return false;
    if (!row.speechAt) {
      if (seconds !== 0) return false;
      const { count } = await tx.brickDeviceTurn.updateMany({ where: { id: row.id, speechAt: null }, data: { speechAt: now, speechClaim: claim, spokenSeconds: 0 } });
      if (count === 1) {
        await tx.voiceReplyUse.deleteMany({ where: voiceReplyOf(row) });
        return true;
      }
      // The claim got there in between
      row = await tx.brickDeviceTurn.findUnique({ where });
    }
    if (!row || row.speechClaim !== claim) return false;
    await book(tx, row, seconds, payer, now);
    return true;
  }, SPEECH_LOCK);
}

/**
 * Sound that was claimed and never reported (the bot server stopped, or could not reach Orbit): counted as the longest it
 * may have been, on the day it was claimed. A report that comes later changes nothing.
 */
export async function settleSpeech(where: Prisma.BrickDeviceTurnWhereInput, now: Date = new Date()): Promise<void> {
  const open = await prisma.brickDeviceTurn.findMany({ where: { AND: [where, { speechAt: { not: null }, spokenSeconds: null }] }, select: { id: true } });
  for (const { id } of open) {
    await prisma.$transaction(async (tx) => {
      await lockSpeech(tx);
      const row = await tx.brickDeviceTurn.findUnique({ where: { id } });
      if (!row?.speechAt) return;
      await book(tx, row, row.speechMaxSeconds ?? VOICE_RANGES.replySeconds.max, row.speechPayer === 'owner' ? 'owner' : 'universe-ai', row.speechAt ?? now);
    }, SPEECH_LOCK);
  }
}
