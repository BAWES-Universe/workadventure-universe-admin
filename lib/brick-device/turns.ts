/**
 * A turn spoken on a linked device (device link contract v2.2, parts 6 and 8; checks C, E, G). Orbit decides who is
 * speaking to which Brick. The gateway gets a ticket and never an owner's or a Brick's id. The bot server takes the
 * ticket once. Before anything is sent back to the device, the gateway asks whether the link is still the one the turn
 * began with. No words and no sound are kept here: who pays and how much is the voice note turn's, as for a voice note.
 */
import { prisma } from '@/lib/db';
import { getVoiceLimits } from '@/lib/voice-limits';
import { VOICE_RANGES } from '@/lib/voice-limit-values';
import { MEASURE_SLACK_SECONDS } from '@/lib/voice-note-turns';
import { universeAiDefaults } from '@/lib/voice-providers';
import { digestOf, isDigest, randomSecret } from './crypto';
import { badRequest, deviceRefused, type Refusal } from './errors';
import { lockDevice } from './seats';
import { botOnSeat, holdByToken } from './tokens';
import { TICKET_LIFE_MS } from './values';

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
    // One change to a device at a time, so two asks for one turn make one record
    await lockDevice(tx, held.deviceId);
    const botId = await botOnSeat(tx, held, seat);
    if (!botId) return { ok: true, reason: 'no-brick', longestSeconds };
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
      create: { deviceId: held.deviceId, turn, seatId: seat, botId, linkNumber: held.linkNumber, contentHash, seconds, createdAt: now, ...issued },
      update: issued,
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
    if (!device || device.revokedAt || device.linkNumber !== row.linkNumber) return null;
    if ((await botOnSeat(tx, { deviceId: device.id, ownerId: device.ownerId }, row.seatId)) !== row.botId) return null;
    return { row, owner: device.owner };
  });
  if (!found) return null;
  const { row, owner } = found;
  const speech = (await universeAiDefaults()).speech;
  return {
    ok: true,
    person: { uuid: owner.uuid, name: owner.name ?? '', matrixUserId: owner.matrixChatId ?? null },
    botId: row.botId,
    deviceId: row.deviceId,
    turnId: turnIdOf(row.deviceId, row.seatId, row.turn),
    contentHash: row.contentHash,
    seconds: row.seconds,
    defaultVoice: speech?.defaultVoice ? { providerId: speech.providerId, adapter: speech.adapter, model: speech.model, voiceId: speech.defaultVoice.voiceId } : null,
  };
}
