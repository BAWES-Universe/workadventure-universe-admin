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

type Reply = { id: string; botId: string; matrixUserId: string; body: string };

/**
 * An answer that can never be delivered keeps the team's words in `body` for good, because the delivery loop skips it and only the item's
 * deletion removes the row. Retire it: clear the words and mark it ended, so the row stays as the proof that this pause was asked once (the unique
 * key and the "asked" flag still see it) and the text does not. What ends a reply for good: the Brick is gone or deleted, is no longer a personal
 * Brick of the owner, the item is deleted or now belongs to someone else, or the owner is a guest or has no chat to be told in.
 * A Brick that is only switched off is NOT retired: it may come back, and the answer is told then.
 */
export async function retireUndeliverableReplies() {
  return prisma.$executeRaw(Prisma.sql`
    UPDATE goal_share_requests q SET body = NULL, told_at = ${new Date()}
    WHERE q.answered_at IS NOT NULL AND q.told_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM brick_items i
        JOIN bots b ON b.id = q.bot_id AND b.owner_id = q.owner_id AND b.room_id IS NULL AND b.deleted_at IS NULL
        JOIN users u ON u.id = q.owner_id AND NOT u.is_guest AND u.matrix_chat_id IS NOT NULL
        WHERE i.id = q.item_id AND i.owner_id = q.owner_id AND i.bot_id = q.bot_id AND i.state <> 'deleted')`);
}

export async function claimReplies() {
  await retireUndeliverableReplies();
  const limits = await getBrickLimits();
  const now = new Date();
  const cutoff = new Date(now.getTime() - limits.longestRun * 60_000);
  return prisma.$queryRaw<Reply[]>(Prisma.sql`
    WITH ready AS (
      SELECT q.id, u.matrix_chat_id ${recipients}
      WHERE q.answered_at IS NOT NULL AND q.told_at IS NULL AND u.matrix_chat_id IS NOT NULL
        AND (q.claimed_at IS NULL OR q.claimed_at <= ${cutoff})
      ORDER BY q.answered_at, q.id LIMIT 50 FOR UPDATE OF q SKIP LOCKED
    )
    UPDATE goal_share_requests q SET claimed_at = ${now} FROM ready WHERE q.id = ready.id
    RETURNING q.id, q.bot_id AS "botId", ready.matrix_chat_id AS "matrixUserId", q.body`);
}

export async function confirmReply(id: string) {
  // Retain the deduplication key, not the team's message.
  await prisma.$executeRaw`
    UPDATE goal_share_requests SET told_at = ${new Date()}, body = NULL
    WHERE id = ${id} AND claimed_at IS NOT NULL AND told_at IS NULL`;
}
