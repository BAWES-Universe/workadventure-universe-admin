import { Prisma } from '@prisma/client';
import { monthOf } from '@/lib/meter-values';

/**
 * What the month's speech Limits (lib/speech-cap.ts) must still hold for speech that is certain to be spent but is not in the books yet,
 * read in the same transaction, under the same lock, as the Limit check, so every use is counted once: as pending here, or as an event in
 * the books, never both and never neither. Two kinds of use:
 *
 * - Voice notes Universe AI hears (`voice_note_turns`): from the moment a note is reserved until its event is written. The event is written
 *   in the same transaction that sets `heard_seconds` (lib/voice-note-turns.ts), so `heard_seconds` being empty is exactly "no event yet".
 *   A hearing that failed with a charge is written the same way.
 *   A note stays reserved after its worker's lease runs out (the lease only says who may run the next step): a late `heard` is still
 *   accepted, so only the note's end frees its seconds: its event takes over, or it is given back (`released`: nothing was charged). A
 *   hearing that may have been charged, or was lost, stays counted here: nothing says it was free.
 * - Spoken replies admitted for a person (`voice_reply_uses`): the longest a reply may be, from admission until the usage of what was said
 *   has had time to arrive (`REPLY_HOLD_MS`), or the reply is given back (its row is deleted).
 * - Sound claimed for a turn spoken on a linked device (`brick_device_turns`) on Universe AI and still not in the books when that time
 *   is over: the longest it may have been, until it is reported or counted (lib/brick-device/turns.ts `settleSpeech`).
 *
 * Every writer that moves seconds between these two states, or admits a new use, takes `lockSpeech` first.
 */
export const SPEECH_LOCK = { maxWait: 5_000, timeout: 15_000 };

/**
 * How long an admitted reply holds its seconds. A reply is spoken within the longest a reply may be, and what was spoken is reported
 * right after; the usage report carries no link to the admission, so the hold ends on time instead (and then the report is in the books).
 */
export const REPLY_HOLD_MS = 10 * 60_000;

/** A note reserved and never started stops counting as one waiting to be heard after this long: it is given back at its next lease or sweep. */
export const NOTE_START_MS = 2 * 60_000;

type Tx = Pick<Prisma.TransactionClient, '$executeRaw' | 'voiceNoteTurn' | 'voiceReplyUse' | 'brickDeviceTurn'>;

/** The one lock every speech reservation and every move of pending speech into the books is made under. Held to the end of the transaction. */
export const lockSpeech = (tx: Pick<Prisma.TransactionClient, '$executeRaw'>) => tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext('voice-note-reserve'))`);

/** A device turn's own name for its voice reply (lib/brick-device/turns.ts `turnIdOf`). */
const DEVICE_REPLY = /^dev:([0-9a-f-]{36}):([^:]{1,64}):([A-Za-z0-9_-]{22})$/;

/**
 * Whether this names a device turn whose sound is already settled, or that is gone. No voice reply is taken for it then: an ask
 * that arrives after "nothing was made" would use up a reply for silence. Call it under `lockSpeech`, before admitting the reply.
 */
export async function deviceTurnSettled(tx: Pick<Prisma.TransactionClient, 'brickDeviceTurn'>, turnId: string): Promise<boolean> {
  const named = DEVICE_REPLY.exec(turnId);
  if (!named) return false;
  const [, deviceId, seatId, random] = named;
  const row = await tx.brickDeviceTurn.findUnique({ where: { deviceId_turn: { deviceId, turn: `dev:${random}` } }, select: { seatId: true, spokenSeconds: true } });
  return !row || row.seatId !== seatId || row.spokenSeconds !== null;
}

/** Notes Universe AI hears whose speech is not in the books yet (and not given back). */
export const pendingNotes = (now: Date): Prisma.VoiceNoteTurnWhereInput => ({
  payer: 'universe-ai',
  released: false,
  heardSeconds: null,
  createdAt: { gte: monthOf(now).start },
  OR: [{ state: 'reserved', createdAt: { gt: new Date(now.getTime() - NOTE_START_MS) } }, { state: { in: ['hearing', 'uncertain', 'failed'] } }],
});

/**
 * Seconds held for everyone (`all`) and for one person (`mine`, by their key). Each admitted reply holds what it was admitted for (its own
 * `seconds`, so changing the setting later changes nothing already admitted); `replySeconds` is only what a row from before that was kept holds.
 * Call it under `lockSpeech`, in the transaction that goes on to check the Limit.
 */
export async function speechReserved(tx: Tx, input: { personKey: string | null; replySeconds: number; now: Date }): Promise<{ all: number; mine: number }> {
  const { now, personKey, replySeconds } = input;
  const notes = pendingNotes(now);
  const replies: Prisma.VoiceReplyUseWhereInput = { createdAt: { gt: new Date(now.getTime() - REPLY_HOLD_MS), gte: monthOf(now).start } };
  const held = async (where: Prisma.VoiceReplyUseWhereInput) => {
    const [kept, unkept] = await Promise.all([tx.voiceReplyUse.aggregate({ _sum: { seconds: true }, where }), tx.voiceReplyUse.count({ where: { ...where, seconds: null } })]);
    return (kept._sum.seconds ?? 0) + unkept * replySeconds;
  };
  // A device's claim counts only once a reply's hold would have ended. The bot server claims first, takes the voice reply right
  // after and makes sound only once it has it, so that reply's hold covers the claim until then; counted sooner, it would be twice.
  const unreported: Prisma.BrickDeviceTurnWhereInput = {
    speechPayer: 'universe-ai',
    spokenSeconds: null,
    speechAt: { lte: new Date(now.getTime() - REPLY_HOLD_MS), gte: monthOf(now).start },
  };
  const ownerId = personKey?.startsWith('person:') ? personKey.slice('person:'.length) : null;
  const [allNotes, myNotes, allReplies, myReplies, allDevice, myDevice] = await Promise.all([
    tx.voiceNoteTurn.aggregate({ _sum: { seconds: true }, where: notes }),
    personKey ? tx.voiceNoteTurn.aggregate({ _sum: { seconds: true }, where: { ...notes, personKey } }) : null,
    held(replies),
    personKey ? held({ ...replies, personKey }) : 0,
    tx.brickDeviceTurn.aggregate({ _sum: { speechMaxSeconds: true }, where: unreported }),
    ownerId ? tx.brickDeviceTurn.aggregate({ _sum: { speechMaxSeconds: true }, where: { ...unreported, ownerId } }) : null,
  ]);
  return {
    all: (allNotes._sum.seconds ?? 0) + allReplies + (allDevice._sum.speechMaxSeconds ?? 0),
    mine: (myNotes?._sum.seconds ?? 0) + myReplies + (myDevice?._sum.speechMaxSeconds ?? 0),
  };
}
