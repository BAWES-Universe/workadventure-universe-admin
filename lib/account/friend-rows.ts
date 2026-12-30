import { prisma } from '@/lib/db';
import { orderedPair } from '@/lib/friends';

type Row = Record<string, unknown>;

/**
 * Friend rows as their owner sees them in the app: a file must not say what the app never does. Someone else's Block of them
 * is not in it, their request that got "Not now" still reads as sent, and one held back by a Block reads like any other: no
 * row has an id, which a held one would not keep from one file to the next, and they go by date. Of the Blocks kept beside a
 * pair's row, the everyday one is given as it is. One from the People list is kept there only where the other person blocked
 * first, so it reads like every other People list Block.
 */
export async function friendsAsTheySeeThem(tables: Record<string, Row[]>, userId: string): Promise<Record<string, Row[]>> {
  const kept = tables.PlayerBlock ?? [];
  const alsoBlocked = kept.filter((row) => row.kind === 'person');
  const rows = (tables.Friendship ?? []).flatMap(({ id: _id, ...row }) => {
    if (row.status === 'blocked' && row.requestedById !== userId) return [];
    return [row.status === 'ignored' && row.requestedById === userId ? { ...row, status: 'pending' } : row];
  });
  const shown = new Set(rows.flatMap((row) => [row.user1Id, row.user2Id]));
  const add = (otherId: string, row: Row) => {
    if (shown.has(otherId)) return;
    shown.add(otherId);
    rows.push({ ...orderedPair(userId, otherId), requestedById: userId, acceptedAt: null, ...row });
  };
  for (const one of alsoBlocked) add(one.blockedId as string, { status: 'blocked', createdAt: one.createdAt, reason: null });
  const held = await prisma.heldFriendRequest.findMany({ where: { fromId: userId }, select: { toId: true, createdAt: true, reason: true } });
  for (const one of held) add(one.toId, { status: 'pending', createdAt: one.createdAt, reason: one.reason });
  rows.sort((a, b) => Number(a.createdAt) - Number(b.createdAt));
  const blocks = kept.filter((row) => row.kind === 'requests');
  const { Friendship: _rows, PlayerBlock: _blocks, ...others } = tables;
  return { ...others, ...(rows.length > 0 ? { Friendship: rows } : {}), ...(blocks.length > 0 ? { PlayerBlock: blocks } : {}) };
}
