import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { mayReadRoomBots } from '@/lib/bot-room-access';
import { linkFollowsLatest } from '@/lib/artifacts';
import { whereIsBrick } from '@/lib/brick-visit';
import { bansCoveringWorld } from '@/lib/moderation';

/**
 * What a visiting Brick's card shows beyond its one line: a first thing to try, and up to three pieces of its best work.
 * Its owner picks both on the Brick's page; nothing picked is the card as it was. Only work the owner already published
 * (anyone with its link, or public) can be picked, and a piece that is unpublished later leaves the card by itself.
 */

export const CARD_TRY_MAX = 200;
export const CARD_WORK_MAX = 3;
/** The pieces offered to pick from: the newest ones. */
const PIECES_MAX = 50;

export interface CardChoice {
  tryFirst: string | null;
  work: string[];
}

/** How each picked piece was shared when it was picked. */
type PickedAs = Record<string, 'public' | 'link'>;

export interface CardPiece {
  id: string;
  title: string;
  kind: string;
  /** `public`: anyone may find it. `link`: published, for people who have its link. `private`: not published, so it cannot be picked. */
  shared: 'public' | 'link' | 'private';
}

/** What is saved in the Brick's behavior config under `card`, read defensively. */
export function readCardChoice(behaviorConfig: unknown): CardChoice & { pickedAs: PickedAs } {
  const card = (behaviorConfig as { card?: unknown } | null)?.card as { tryFirst?: unknown; work?: unknown; pickedAs?: unknown } | undefined;
  const pickedAs = card?.pickedAs && typeof card.pickedAs === 'object' && !Array.isArray(card.pickedAs) ? card.pickedAs : {};
  return {
    tryFirst: typeof card?.tryFirst === 'string' && card.tryFirst.trim() ? card.tryFirst.trim().slice(0, CARD_TRY_MAX) : null,
    work: Array.isArray(card?.work) ? card.work.filter((id): id is string => typeof id === 'string').slice(0, CARD_WORK_MAX) : [],
    pickedAs: pickedAs as PickedAs,
  };
}

/** Whether a picked piece may still be on the card: published, and not narrowed from Public to "anyone with the link" since it was picked. */
const stillShown = (piece: CardPiece, pickedAs: PickedAs): boolean => piece.shared !== 'private' && !(piece.shared === 'link' && pickedAs[piece.id] === 'public');

async function piecesOf(brickId: string, ownerId: string, ids?: string[]): Promise<CardPiece[]> {
  if (ids && ids.length === 0) return [];
  const rows = await prisma.artifact.findMany({
    where: { makerBotId: brickId, ownerId, ...(ids ? { id: { in: ids } } : {}), OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
    orderBy: { updatedAt: 'desc' },
    take: PIECES_MAX,
    select: { id: true, title: true, publishedTitle: true, kind: true, openScope: true, publishedVersion: true, followsLatest: true },
  });
  return rows.map((row) => {
    const byLink = row.openScope === 'link' || row.openScope === 'public';
    const published = byLink && (row.publishedVersion !== null || linkFollowsLatest(row));
    return {
      id: row.id,
      title: (published ? row.publishedTitle : null) ?? row.title,
      kind: row.kind,
      shared: !published ? ('private' as const) : row.openScope === 'public' ? ('public' as const) : ('link' as const),
    };
  });
}

/** The picked pieces that can be shown now, in the order they were picked. */
async function shownWork(brickId: string, ownerId: string, picked: string[], pickedAs: PickedAs = {}): Promise<CardPiece[]> {
  const pieces = new Map((await piecesOf(brickId, ownerId, picked)).map((piece) => [piece.id, piece]));
  return picked.flatMap((id) => {
    const piece = pieces.get(id);
    return piece && stillShown(piece, pickedAs) ? [piece] : [];
  });
}

/** The owner's page "On its card": what is picked, and the Brick's own pieces to pick from. */
export async function ownerCard(brickId: string, ownerId: string, behaviorConfig: unknown) {
  const choice = readCardChoice(behaviorConfig);
  const pieces = await piecesOf(brickId, ownerId);
  // A picked piece older than the newest ones is still listed, so it can be seen and taken off
  const missing = choice.work.filter((id) => !pieces.some((piece) => piece.id === id));
  pieces.push(...(await piecesOf(brickId, ownerId, missing)));
  return { tryFirst: choice.tryFirst, work: choice.work.filter((id) => pieces.some((piece) => piece.id === id && stillShown(piece, choice.pickedAs))), pieces };
}

export type SaveCard = { ok: true } | { ok: false; status: 404 | 422; error: string };

/**
 * The owner saves it. A piece must be this Brick's own, the owner's, and published. `seenPublic` names the picks their page
 * showed as Public: one narrowed to link only since then is not saved until they have seen that.
 */
export async function saveCard(brickId: string, ownerId: string, choice: CardChoice & { seenPublic?: string[] }): Promise<SaveCard> {
  const work = [...new Set(choice.work)];
  const picked = await shownWork(brickId, ownerId, work);
  if (picked.length !== work.length) return { ok: false, status: 422, error: 'Only work you published can go on its card.' };
  if (picked.some((piece) => piece.shared === 'link' && choice.seenPublic?.includes(piece.id))) return { ok: false, status: 422, error: 'A piece is now shared by link only. Look again before saving.' };
  const pickedAs: PickedAs = Object.fromEntries(picked.map((piece) => [piece.id, piece.shared === 'public' ? 'public' : 'link']));
  return prisma.$transaction(async (tx) => {
    // Read and written under the Brick's row lock, so nothing else saved in its config is replaced
    const held = await tx.$queryRaw<{ behavior_config: unknown }[]>(
      Prisma.sql`SELECT "behavior_config" FROM "bots" WHERE "id" = ${brickId} AND "owner_id" = ${ownerId} AND "deleted_at" IS NULL AND "room_id" IS NULL FOR UPDATE`,
    );
    if (held.length === 0) return { ok: false, status: 404, error: 'Brick not found' } as const;
    const current = held[0].behavior_config;
    const config = current && typeof current === 'object' && !Array.isArray(current) ? (current as Record<string, unknown>) : {};
    await tx.bot.update({ where: { id: brickId }, data: { behaviorConfig: { ...config, card: { tryFirst: choice.tryFirst?.trim() || null, work, pickedAs } } as Prisma.InputJsonValue } });
    return { ok: true } as const;
  });
}

/**
 * The card as someone else sees it. Only while the Brick is visiting a room they may see (or for its owner); otherwise
 * null, the same as for a Brick that does not exist.
 */
export async function visitorCard(brickId: string, viewerId: string, now: Date = new Date()) {
  const brick = await prisma.bot.findFirst({
    where: { id: brickId, enabled: true, deletedAt: null, roomId: null, ownerId: { not: null } },
    select: { ownerId: true, name: true, description: true, behaviorConfig: true },
  });
  if (!brick?.ownerId) return null;
  if (brick.ownerId !== viewerId) {
    // The same answer as everywhere else for where the Brick is visiting (the visit not run out, the universe takes visits, its owner may
    // still open the room), and then what this person may see there
    const here = await whereIsBrick(brickId, null, now, 'visiting');
    if (!here || !(await mayReadRoomBots(here.place.room, viewerId))) return null;
    const banned = await prisma.ban.findFirst({ where: { AND: [bansCoveringWorld(here.place.room.world), { userId: { in: [viewerId, brick.ownerId] } }] }, select: { id: true } });
    if (banned) return null;
  }
  const choice = readCardChoice(brick.behaviorConfig);
  const work = await shownWork(brickId, brick.ownerId, choice.work, choice.pickedAs);
  return { description: brick.description, tryFirst: choice.tryFirst, work: work.map(({ id, title, kind }) => ({ id, title, kind })) };
}
