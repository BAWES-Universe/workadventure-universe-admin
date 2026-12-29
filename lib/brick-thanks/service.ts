import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { relation } from '@/lib/brick-page/access';

export const completed = z.object({
  artifactId: z.string().min(1), version: z.number().int().positive(), botId: z.string().min(1),
  chatId: z.string().min(1), roomId: z.string().min(1),
}).strict();

const names = z.object({ brick: z.string(), owner: z.string(), person: z.string() }).strict();
export const choice = z.object({
  id: z.string().min(1), action: z.enum(['thank', 'undo', 'dismiss']), preview: names.optional(),
}).strict();

// The DM bridge vouches for delivery. Verify the conversation and the original request independently,
// including the ambiguous-Matrix-ID case. A later re-post of the card cannot create a second receipt.
export function receipt(input: z.infer<typeof completed>) {
  return Prisma.sql`
    INSERT INTO brick_help(id, bot_id, giver_id, artifact_id, kind)
    SELECT ${randomUUID()}, b.id, u.id, a.id, a.kind
    FROM artifacts a
    JOIN artifact_versions v ON v.artifact_id = a.id AND v.number = ${input.version}
    JOIN users u ON u.id = a.owner_id AND v.asked_by_id = u.id
    JOIN bots b ON a.maker_bot_id = b.id
    WHERE a.id = ${input.artifactId} AND a.chat_kind = 'dm' AND a.chat_ref = ${input.roomId}
      AND a.copied_from_id IS NULL AND (a.expires_at IS NULL OR a.expires_at > CURRENT_TIMESTAMP)
      AND b.id = ${input.botId} AND b.owner_id <> u.id AND b.room_id IS NULL AND b.deleted_at IS NULL
      AND u.matrix_chat_id = ${input.chatId} AND NOT u.is_guest
      AND NOT EXISTS (SELECT 1 FROM users x WHERE x.matrix_chat_id = u.matrix_chat_id AND x.id <> u.id)
      AND NOT EXISTS (SELECT 1 FROM player_blocks pb WHERE
        (pb.blocker_id = u.id AND pb.blocked_id = b.owner_id) OR (pb.blocker_id = b.owner_id AND pb.blocked_id = u.id))
    ON CONFLICT (artifact_id) DO NOTHING`;
}

const offerSelect = {
  id: true, artifactId: true, kind: true, thankedAt: true,
  bot: { select: { name: true, ownerId: true, owner: { select: { name: true } } } },
  giver: { select: { name: true } },
} as const;
type Offer = Prisma.BrickHelpGetPayload<{ select: typeof offerSelect }>;
const preview = (h: Offer) => ({ brick: h.bot.name, owner: h.bot.owner?.name ?? '', person: h.giver.name ?? '' });

export async function offers(viewer: string, botId: string) {
  const rows = await prisma.brickHelp.findMany({
    where: { giverId: viewer, botId, artifactId: { not: null }, revokedAt: null,
      bot: { roomId: null, deletedAt: null, ownerId: { not: viewer } } },
    select: offerSelect, orderBy: { createdAt: 'desc' },
  });
  const owner = rows[0]?.bot.ownerId;
  if (!owner || await relation(viewer, owner) === 'blocked') return [];
  return rows.map(h => ({ id: h.id, artifactId: h.artifactId, kind: h.kind, ...preview(h), thanked: !!h.thankedAt }));
}

export async function decide(viewer: string, input: z.infer<typeof choice>) {
  const { action, id } = input;
  const where = { id, giverId: viewer, revokedAt: null };
  // Withdrawal remains possible even if the recipient has since closed the page.
  if (action !== 'thank') {
    const result = await prisma.brickHelp.updateMany({
      where: { ...where, thankedAt: action === 'undo' ? { not: null } : null }, data: { revokedAt: new Date() },
    });
    return result.count === 1;
  }
  const row = await prisma.brickHelp.findFirst({
    where: { ...where, thankedAt: null, bot: { roomId: null, deletedAt: null },
      OR: [{ artifactId: { not: null } }, { learner: { ownerId: viewer, deletedAt: null, roomId: null } }] },
    select: offerSelect,
  });
  const owner = row?.bot.ownerId;
  if (!row || !owner || owner === viewer || await relation(viewer, owner) === 'blocked') return false;
  const shown = preview(row);
  if (row.artifactId && (!input.preview || shown.brick !== input.preview.brick ||
    shown.owner !== input.preview.owner || shown.person !== input.preview.person)) return false;
  const result = await prisma.brickHelp.updateMany({
    where: { ...where, thankedAt: null, bot: { ownerId: owner, deletedAt: null, name: row.bot.name,
      owner: { name: row.bot.owner?.name ?? null } }, giver: { name: row.giver.name } },
    data: { thankedAt: new Date() },
  });
  return result.count === 1;
}
