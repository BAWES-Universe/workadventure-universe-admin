import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { getBrickLimits } from '@/lib/bot-limits';
import { ownerBody } from '@/lib/brick-usage';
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
    const [item] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM brick_items WHERE id = ${input.itemId} AND owner_id = ${ownerId} AND bot_id = ${botId}
        AND state = 'on' AND kind <> 'reminder' AND held_since = ${heldSince} AND next_due_at > ${new Date()}
      FOR UPDATE`;
    if (!item) return { status: 'not_held' };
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

export function pendingRequests() {
  return prisma.$queryRaw<{ id: string; personId: string; name: string | null; createdAt: Date }[]>(Prisma.sql`
    SELECT q.id, u.uuid AS "personId", u.name, q.created_at AS "createdAt" ${recipients}
    WHERE q.answered_at IS NULL ORDER BY q.created_at, q.id`);
}

export async function answerRequest(id: string, body: string) {
  return (await prisma.$executeRaw(Prisma.sql`
    UPDATE goal_share_requests SET body = ${body}, answered_at = ${new Date()}
    WHERE id = ${id} AND answered_at IS NULL AND EXISTS (SELECT 1 ${recipients} WHERE q.id = ${id})`)) === 1;
}

/**
 * An answer that can never be delivered keeps the team's words in `body` for good, because the delivery loop skips it and only the item's
 * deletion removes the row. Retire it: clear the words and mark it ended, so the row stays as the proof that this pause was asked once (the unique
 * key and the "asked" flag still see it) and the text does not. What ends a reply for good: the Brick is gone or deleted, is no longer a personal
 * Brick of the owner, the item is deleted or now belongs to someone else, or the owner is a guest or gone.
 * An owner with NO chat link right now is NOT retired: the person can link again (the chat-link operation clears and sets it), and the
 * answer is told then. Until then the claim skips it, so it is never sent through a missing or stale link. A Brick that is only
 * switched off is not retired either: it may come back.
 */
export async function retireUndeliverableReplies() {
  return prisma.$executeRaw(Prisma.sql`
    UPDATE goal_share_requests q SET body = NULL, told_at = ${new Date()}
    WHERE q.answered_at IS NOT NULL AND q.told_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM brick_items i
        JOIN bots b ON b.id = q.bot_id AND b.owner_id = q.owner_id AND b.room_id IS NULL AND b.deleted_at IS NULL
        JOIN users u ON u.id = q.owner_id AND NOT u.is_guest
        WHERE i.id = q.item_id AND i.owner_id = q.owner_id AND i.bot_id = q.bot_id AND i.state <> 'deleted')`);
}

/** What Game is handed to deliver. It sends to `matrixUserId` only, checks it again right before sending, and confirms with the same four fields. */
type Reply = { id: string; botId: string; ownerId: string; matrixUserId: string; body: string; lease: string };
/** The destination a reply was claimed for. `lease` is the time of the claim: a second claim (after the lease runs out) has another one. */
export type Delivery = { id: string; ownerId: string; matrixUserId: string; lease: string };

export async function claimReplies() {
  await retireUndeliverableReplies();
  const limits = await getBrickLimits();
  const now = new Date();
  const cutoff = new Date(now.getTime() - limits.longestRun * 60_000);
  const claimed = await prisma.$queryRaw<(Omit<Reply, 'lease'> & { lease: Date })[]>(Prisma.sql`
    WITH ready AS (
      SELECT q.id, u.matrix_chat_id ${recipients}
      WHERE q.answered_at IS NOT NULL AND q.told_at IS NULL AND u.matrix_chat_id IS NOT NULL
        AND (q.claimed_at IS NULL OR q.claimed_at <= ${cutoff})
      ORDER BY q.answered_at, q.id LIMIT 50 FOR UPDATE OF q SKIP LOCKED
    )
    UPDATE goal_share_requests q SET claimed_at = ${now} FROM ready WHERE q.id = ready.id
    RETURNING q.id, q.bot_id AS "botId", q.owner_id AS "ownerId", ready.matrix_chat_id AS "matrixUserId", q.body, q.claimed_at AS lease`);
  return claimed.map((reply): Reply => ({ ...reply, lease: reply.lease.toISOString() }));
}

/**
 * Right before Game sends: is this still the claim it holds, for the person it was claimed for, at the chat link it was claimed with?
 * False when the link moved to another account or was cleared, the owner or Brick changed, or the claim ran out and was handed out again.
 * Game must not send on false. (A link can still move in the moments between this answer and the send; confirm refuses that case after it.)
 */
export async function replyStillDeliverable(delivery: Delivery) {
  const rows = await prisma.$queryRaw<{ ok: number }[]>(Prisma.sql`
    SELECT 1 AS ok ${recipients}
    WHERE q.id = ${delivery.id} AND q.owner_id = ${delivery.ownerId} AND q.answered_at IS NOT NULL AND q.told_at IS NULL AND q.body IS NOT NULL
      AND q.claimed_at = ${new Date(delivery.lease)} AND u.matrix_chat_id = ${delivery.matrixUserId}`);
  return rows.length === 1;
}

/**
 * Game says it sent. Recorded only for the claim and destination it was handed (same owner, same lease, the owner's link is still that Matrix id);
 * otherwise nothing changes and the reply stays claimed, so it goes to the owner's current link once the claim runs out. Already told is told.
 */
export async function confirmReply(delivery: Delivery): Promise<'told' | 'refused'> {
  // Retain the deduplication key, not the team's message.
  const changed = await prisma.$executeRaw(Prisma.sql`
    UPDATE goal_share_requests q SET told_at = ${new Date()}, body = NULL
    FROM users u
    WHERE q.id = ${delivery.id} AND q.owner_id = ${delivery.ownerId} AND q.claimed_at = ${new Date(delivery.lease)} AND q.told_at IS NULL
      AND u.id = q.owner_id AND u.matrix_chat_id = ${delivery.matrixUserId}`);
  if (changed === 1) return 'told';
  const [row] = await prisma.$queryRaw<{ told: boolean }[]>`
    SELECT told_at IS NOT NULL AS told FROM goal_share_requests WHERE id = ${delivery.id} AND owner_id = ${delivery.ownerId}`;
  return row?.told ? 'told' : 'refused';
}
