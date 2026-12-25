import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { validateAdminToken } from '@/lib/auth';
import { getSessionUser } from '@/lib/auth-session';
import { reapplyErasures } from '@/lib/account/reapply';
import { sharedThings, type Paused } from '@/lib/account/leaving';
import { fromOrbit, reply } from '@/lib/account/route';

export const runtime = 'nodejs';

async function allowed(request: NextRequest): Promise<boolean> {
  if (validateAdminToken(request)) return true;
  return fromOrbit(request) && (await getSessionUser(request))?.isSuperAdmin === true;
}

/**
 * GET - erasures that are stuck, held or overdue, and what is still failing outside. Ids and reasons only, no names.
 *
 * A held one lists what others use (`inTheWay`). The person can keep the account and hand it on, unless it is `reapply` (erased
 * before a backup was restored): then only an admin can end it, after which the account is erased within a day. A universe is
 * handed over or deleted with PUT or DELETE /api/admin/universes/:id.
 */
export async function GET(request: NextRequest) {
  if (!(await allowed(request))) return reply({ error: 'Unauthorized' }, 401);
  const [rows, cleanups] = await Promise.all([
    prisma.accountDeletion.findMany({ where: { OR: [{ lastError: { not: null } }, { dueAt: { lte: new Date() } }] }, select: { userId: true, dueAt: true, status: true, attempts: true, lastError: true, paused: true }, orderBy: { dueAt: 'asc' }, take: 200 }),
    prisma.accountCleanup.findMany({ where: { doneAt: null, attempts: { gt: 0 } }, select: { id: true, kind: true, attempts: true, nextTryAt: true, lastError: true, createdAt: true }, orderBy: { createdAt: 'asc' }, take: 200 }),
  ]);
  const deletions = [];
  for (const { paused, ...row } of rows) {
    const inTheWay = row.lastError?.startsWith('shared:') ? (await sharedThings(row.userId)).map(({ kind, id, people }) => ({ kind, id, people })) : [];
    deletions.push({ ...row, reapply: (paused as unknown as Paused | null)?.reapply === true, inTheWay });
  }
  return reply({ deletions, cleanups });
}

/** POST - after a backup was restored: erase again every account that had been erased. */
export async function POST(request: NextRequest) {
  if (!(await allowed(request))) return reply({ error: 'Unauthorized' }, 401);
  return reply(await reapplyErasures());
}
