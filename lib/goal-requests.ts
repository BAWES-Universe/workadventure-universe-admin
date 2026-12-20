import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { getBrickLimits } from '@/lib/bot-limits';
import { ownerBody } from '@/lib/brick-usage';
import { chatLinkProofSetup } from '@/lib/chat-link-proof';
import { prisma } from '@/lib/db';
import { isSuperAdmin } from '@/lib/super-admin';

export const goalBody = ownerBody.extend({
  itemId: z.string().trim().min(1).max(255),
  waitId: z.string().datetime(),
  action: z.enum(['read', 'ask']),
});

/** A question for the team, once per pause. Never change a check, its limits, or a grant. */
export function goalRequest(botId: string, ownerId: string, input: z.infer<typeof goalBody>) {
  const heldSince = new Date(input.waitId);
  return prisma.$transaction(async (tx) => {
    // Keep the same lock order as claimWork. The owner and the pause must still match after the DM was sent.
    const [owner] = await tx.$queryRaw<{ email: string | null }[]>(Prisma.sql`
      SELECT u.email FROM bots b JOIN users u ON u.id = b.owner_id
      WHERE b.id = ${botId} AND b.owner_id = ${ownerId} AND b.room_id IS NULL AND b.enabled AND b.deleted_at IS NULL
        AND NOT u.is_guest AND ${input.personId.includes('@') ? Prisma.sql`u.email` : Prisma.sql`u.uuid`} = ${input.personId}
      FOR SHARE OF b, u`);
    if (!owner) return { status: 'not_owner' };
    const [item] = await tx.$queryRaw<{ id: string; next_due_at: Date | null }[]>`
      SELECT id, next_due_at FROM brick_items WHERE id = ${input.itemId} AND owner_id = ${ownerId} AND bot_id = ${botId}
        AND state = 'on' AND kind <> 'reminder' AND held_since = ${heldSince}
      FOR UPDATE`;
    // The clock is read after the lock: a wait for another writer must not leave a due time that passed meanwhile looking like the future.
    if (!item || !item.next_due_at || item.next_due_at <= new Date()) return { status: 'not_held' };
    const canRaiseGoalsShare = isSuperAdmin(owner.email);
    const [prior] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM goal_share_requests WHERE item_id = ${item.id} AND held_since = ${heldSince}
        AND owner_id = ${ownerId} AND bot_id = ${botId}`;
    const created = input.action === 'ask' && !canRaiseGoalsShare && !prior;
    if (created) {
      await tx.$executeRaw`
        INSERT INTO goal_share_requests (id, item_id, held_since, owner_id, bot_id)
        VALUES (${randomUUID()}, ${item.id}, ${heldSince}, ${ownerId}, ${botId})`;
    }
    return { status: 'held', canRaiseGoalsShare, asked: created || !!prior, created };
  });
}

// A reply may come after the pause ends, but never follow an item or Brick to a different owner.
const recipients = Prisma.sql`
  FROM goal_share_requests q
  JOIN brick_items i ON i.id = q.item_id AND i.owner_id = q.owner_id AND i.bot_id = q.bot_id AND i.state <> 'deleted'
  JOIN bots b ON b.id = q.bot_id AND b.owner_id = q.owner_id AND b.room_id IS NULL AND b.enabled AND b.deleted_at IS NULL
  JOIN users u ON u.id = q.owner_id AND NOT u.is_guest`;

/**
 * An answer that can never be delivered keeps the team's words in `body` for good, because the delivery loop skips it and only the item's
 * deletion removes the row. Retire it: clear the words and set `retired_at`, so the row stays as the proof that this pause was asked once (the
 * unique key and the "asked" flag still see it) and the text does not. `told_at` is never set here: it means "Game recorded a send" and nothing else.
 * What ends a reply for good: the Brick row is gone or is no longer a personal Brick of the owner, the item is deleted or now belongs to someone
 * else, or the owner is a guest or gone.
 * A deleted Brick is NOT retired by this, even when its Undo days are over: Undo and the purge sweep race for the Brick's row under the database's
 * own row locks (Undo's update and the purge's delete each re-check their condition after the other commits), and this poll would be a third
 * judge reading a snapshot that can be older than a commit in flight. The reply is kept, never claimed (a deleted Brick is not a recipient), and the
 * purge removes it with the Brick (the foreign keys cascade through the check). If Undo wins, the answer is told after Undo.
 * Also NOT retired, because it can come back: an owner with no verified chat link right now (the person can sign in to the game again, which
 * verifies it) and a Brick that is only switched off. Until then the claim skips the row, so it is never sent through a missing, unchecked or stale link.
 */
export async function retireUndeliverableReplies() {
  return prisma.$executeRaw(Prisma.sql`
    UPDATE goal_share_requests q SET body = NULL, retired_at = ${new Date()}
    WHERE q.answered_at IS NOT NULL AND q.told_at IS NULL AND q.retired_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM brick_items i
        JOIN bots b ON b.id = q.bot_id AND b.owner_id = q.owner_id AND b.room_id IS NULL
        JOIN users u ON u.id = q.owner_id AND NOT u.is_guest
        WHERE i.id = q.item_id AND i.owner_id = q.owner_id AND i.bot_id = q.bot_id AND i.state <> 'deleted')`);
}

/**
 * The owner's stored Matrix id is a private reply address only when it is theirs alone. The game saves the chat id each player's client reports,
 * so two Orbit accounts can hold one (the same refusal as `shared_chat_id` in bot-access). A reply is neither claimed nor sent to such a link: it
 * is kept, as for a missing link, and told once the link is the owner's alone.
 */
const onlyTheirs = Prisma.sql`NOT EXISTS (SELECT 1 FROM users other WHERE other.matrix_chat_id = u.matrix_chat_id AND other.id <> u.id)`;

/**
 * A link Game checked with the Matrix server (see PUT /api/members/:id/chatId, which stamps `matrix_chat_verified_at` each time Game vouches for
 * an id). A link saved before that stamp existed has none, and the migration does not guess one: Orbit cannot tell whether such a link belongs to
 * the person, so a reply is neither claimed nor sent to it. It is kept, and told after the owner next signs in to the game, which verifies the link.
 * The stamp is bound to the address it vouches for (`matrix_chat_verified_id`) and counts only while that is the link now: a stamp that a racing
 * request, or an older Orbit that replaced the id without clearing it, left behind never authorizes a different address.
 */
const verifiedLink = Prisma.sql`u.matrix_chat_id IS NOT NULL AND u.matrix_chat_verified_at IS NOT NULL AND u.matrix_chat_verified_id = u.matrix_chat_id AND ${onlyTheirs}`;

/**
 * Why an answer cannot go out right now, for the admin (a code, never words: there is no screen yet). `brick_undo`: its Brick is deleted and the
 * owner can still Undo. `chat_link`: the owner's link is missing, was never checked by the game, or two accounts hold it (the owner signs in to the
 * game to fix it). `switched_off`: the Brick is off. NULL: nothing stops it, it waits for Game's next delivery poll.
 */
const waitingReason = Prisma.sql`CASE
  WHEN b.deleted_at IS NOT NULL THEN 'brick_undo'
  WHEN NOT (${verifiedLink}) THEN 'chat_link'
  WHEN NOT b.enabled THEN 'switched_off'
  ELSE NULL END`;

export type Waiting = 'brick_undo' | 'chat_link' | 'switched_off' | null;

/** With no valid proof secret on this Orbit nothing is claimed or checked ok, so an answer that would otherwise go out (or wait for a switched-off Brick) waits as `chat_link`. */
const withProofSecret = (waiting: Waiting): Waiting => (waiting === null || waiting === 'switched_off') && chatLinkProofSetup() ? 'chat_link' : waiting;

/** Open questions, and answers not yet told or retired, each with what it waits for. A retired or told row is gone from the list. */
export async function pendingRequests() {
  const now = new Date();
  const rows = await prisma.$queryRaw<{ id: string; personId: string; name: string | null; createdAt: Date; answered: boolean; waiting: Waiting }[]>(Prisma.sql`
    SELECT q.id, u.uuid AS "personId", u.name, q.created_at AS "createdAt", (q.answered_at IS NOT NULL) AS answered, ${waitingReason} AS waiting
    FROM goal_share_requests q
    JOIN brick_items i ON i.id = q.item_id AND i.owner_id = q.owner_id AND i.bot_id = q.bot_id AND i.state <> 'deleted'
    JOIN bots b ON b.id = q.bot_id AND b.owner_id = q.owner_id AND b.room_id IS NULL
    JOIN users u ON u.id = q.owner_id AND NOT u.is_guest
    WHERE q.told_at IS NULL AND q.retired_at IS NULL
      AND ((q.answered_at IS NULL AND b.enabled AND b.deleted_at IS NULL) OR (q.answered_at IS NOT NULL AND (b.deleted_at IS NULL OR b.gone_at > ${now})))
    ORDER BY q.created_at, q.id`);
  return rows.map((row) => ({ ...row, waiting: row.answered ? withProofSecret(row.waiting) : row.waiting }));
}

/** Takes the answer for an open question of a recipient who can still be told, and says what it waits for (null: nothing, Game's next poll). */
export async function answerRequest(id: string, body: string): Promise<{ waiting: Waiting } | null> {
  const taken = await prisma.$executeRaw(Prisma.sql`
    UPDATE goal_share_requests SET body = ${body}, answered_at = ${new Date()}
    WHERE id = ${id} AND answered_at IS NULL AND EXISTS (SELECT 1 ${recipients} WHERE q.id = ${id})`);
  if (taken !== 1) return null;
  const [row] = await prisma.$queryRaw<{ waiting: Waiting }[]>(Prisma.sql`
    SELECT ${waitingReason} AS waiting FROM goal_share_requests q JOIN bots b ON b.id = q.bot_id JOIN users u ON u.id = q.owner_id WHERE q.id = ${id}`);
  return { waiting: withProofSecret(row?.waiting ?? null) };
}

/** What Game is handed to deliver. It sends to `matrixUserId` only, checks it again right before sending, and confirms with the same four fields. */
type Reply = { id: string; botId: string; ownerId: string; matrixUserId: string; body: string; lease: string };
/** The destination a reply was claimed for. `lease` is the time of the claim: a second claim (after the lease runs out) has another one. */
export type Delivery = { id: string; ownerId: string; matrixUserId: string; lease: string };

export async function claimReplies() {
  await retireUndeliverableReplies();
  // Without the proof secret nothing can be verified, so nothing is handed out (answers wait as `chat_link`; the admin's `setup` says why).
  if (chatLinkProofSetup()) return [];
  const limits = await getBrickLimits();
  const now = new Date();
  // The claim's end is fixed here, with the claim, from the length in force now. Later polls compare with this stored end and never with the live
  // setting, so lowering the setting (or failing to read it) cannot end a claim that is already out.
  const expires = new Date(now.getTime() + limits.longestRun * 60_000);
  const claimed = await prisma.$queryRaw<(Omit<Reply, 'lease'> & { lease: Date })[]>(Prisma.sql`
    WITH ready AS (
      SELECT q.id, u.matrix_chat_id ${recipients}
      WHERE q.answered_at IS NOT NULL AND q.told_at IS NULL AND q.retired_at IS NULL AND ${verifiedLink}
        AND (q.claimed_at IS NULL OR q.claim_expires_at IS NULL OR q.claim_expires_at <= ${now})
      ORDER BY q.answered_at, q.id LIMIT 50 FOR UPDATE OF q SKIP LOCKED
    )
    UPDATE goal_share_requests q SET claimed_at = ${now}, claim_expires_at = ${expires}, claimed_matrix_id = ready.matrix_chat_id FROM ready WHERE q.id = ready.id
    RETURNING q.id, q.bot_id AS "botId", q.owner_id AS "ownerId", ready.matrix_chat_id AS "matrixUserId", q.body, q.claimed_at AS lease`);
  return claimed.map((reply): Reply => ({ ...reply, lease: reply.lease.toISOString() }));
}

/**
 * Right before Game sends: is this still the claim it holds, for the person it was claimed for, at the chat link it was claimed with?
 * False when the link moved to another account or was cleared, the owner or Brick changed, or the claim ran out and was handed out again.
 * Game must not send on false. (A link can still move in the moments between this answer and the send; confirm refuses that case after it.)
 */
export async function replyStillDeliverable(delivery: Delivery) {
  // The same rule as the claim: no valid proof secret on this Orbit, no send (a confirmation of a send already made is still recorded).
  if (chatLinkProofSetup()) return false;
  const rows = await prisma.$queryRaw<{ ok: number }[]>(Prisma.sql`
    SELECT 1 AS ok ${recipients}
    WHERE q.id = ${delivery.id} AND q.owner_id = ${delivery.ownerId} AND q.answered_at IS NOT NULL AND q.told_at IS NULL AND q.retired_at IS NULL AND q.body IS NOT NULL
      AND q.claimed_at = ${new Date(delivery.lease)} AND q.claimed_matrix_id = ${delivery.matrixUserId} AND u.matrix_chat_id = ${delivery.matrixUserId} AND ${verifiedLink}`);
  return rows.length === 1;
}

/**
 * Game says it sent, and gives the Matrix event it got back. Recorded for the claim and destination it was handed (same owner, same lease, same
 * Matrix id as the claim stored) and only while the owner still owns the Brick and the check, neither is deleted and the owner is not a guest.
 * The owner's link is NOT compared again here: the claim was made, and the check passed, for a stamped link that was the owner's alone, and the
 * message went to exactly that address. If the owner relinked after Matrix accepted the send, refusing would leave the answer to be claimed again
 * for the new address and told a second time to a different one; the send that really happened is recorded instead (and the answer is not
 * handed out again). A confirmation that names another address than the claim stored is still refused. A Brick that is only switched off, or deleted
 * with Undo still possible, also still confirms: the message went to the right person, and refusing would send it twice when it comes back.
 * Anything refused changes nothing and the reply stays claimed, so it goes to the owner's current link once the claim runs out (or is retired,
 * if the Brick or check is gone for good).
 * 'told': the send is recorded (now, or by an earlier identical confirmation: same reply, owner, lease and event). 'retired': the reply was
 * retired before Game reported, so nothing is recorded as a send. 'refused': anything else.
 */
export async function confirmReply(delivery: Delivery, eventId: string): Promise<'told' | 'retired' | 'refused'> {
  const now = new Date();
  // Retain the deduplication key and the event it went out as, not the team's message.
  const changed = await prisma.$executeRaw(Prisma.sql`
    UPDATE goal_share_requests q SET told_at = ${now}, body = NULL, told_event_id = ${eventId}
    FROM users u, bots b, brick_items i
    WHERE q.id = ${delivery.id} AND q.owner_id = ${delivery.ownerId} AND q.claimed_at = ${new Date(delivery.lease)} AND q.claimed_matrix_id = ${delivery.matrixUserId} AND q.told_at IS NULL AND q.retired_at IS NULL
      AND u.id = q.owner_id AND NOT u.is_guest
      AND b.id = q.bot_id AND b.owner_id = q.owner_id AND b.room_id IS NULL AND (b.deleted_at IS NULL OR b.gone_at > ${now})
      AND i.id = q.item_id AND i.owner_id = q.owner_id AND i.bot_id = q.bot_id AND i.state <> 'deleted'`);
  if (changed === 1) return 'told';
  // Not recorded now. Say "told" only to a repeat of the confirmation that was recorded: the same claim, destination and event. A reply that was
  // retired (no send recorded, no event) is never "told".
  const [row] = await prisma.$queryRaw<{ told: boolean; retired: boolean }[]>(Prisma.sql`
    SELECT (told_at IS NOT NULL AND told_event_id = ${eventId} AND claimed_at = ${new Date(delivery.lease)} AND claimed_matrix_id = ${delivery.matrixUserId}) AS told, retired_at IS NOT NULL AS retired
    FROM goal_share_requests WHERE id = ${delivery.id} AND owner_id = ${delivery.ownerId}`);
  if (row?.told) return 'told';
  return row?.retired ? 'retired' : 'refused';
}
