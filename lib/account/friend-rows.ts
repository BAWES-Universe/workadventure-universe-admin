import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { orderedPair } from '@/lib/friends';

type Row = Record<string, unknown>;

/**
 * Friend rows as their owner sees them in the app: a file must not say what the app never does. Someone else's Block of them
 * is not in it, their request that got "Not now" still reads as sent, and one held back by a Block reads like any other. Of
 * the Blocks kept beside a pair's row, only the two kinds of Block are Blocks.
 */
export async function friendsAsTheySeeThem(tables: Record<string, Row[]>, userId: string): Promise<Record<string, Row[]>> {
  const rows = (tables.Friendship ?? []).flatMap((row) => {
    if (row.status === 'blocked' && row.requestedById !== userId) return [];
    return [row.status === 'ignored' && row.requestedById === userId ? { ...row, status: 'pending' } : row];
  });
  const held = await prisma.heldFriendRequest.findMany({ where: { fromId: userId }, select: { toId: true, createdAt: true, reason: true } });
  const shown = new Set(rows.flatMap((row) => [row.user1Id, row.user2Id]));
  for (const one of held) {
    if (shown.has(one.toId)) continue;
    rows.push({ id: randomUUID(), ...orderedPair(userId, one.toId), status: 'pending', requestedById: userId, createdAt: one.createdAt, acceptedAt: null, reason: one.reason });
  }
  const blocks = (tables.PlayerBlock ?? []).filter((row) => row.kind === 'requests' || row.kind === 'person');
  const { Friendship: _rows, PlayerBlock: _blocks, ...others } = tables;
  return { ...others, ...(rows.length > 0 ? { Friendship: rows } : {}), ...(blocks.length > 0 ? { PlayerBlock: blocks } : {}) };
}
