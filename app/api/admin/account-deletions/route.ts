import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { validateAdminToken } from '@/lib/auth';
import { getSessionUser } from '@/lib/auth-session';
import { reapplyErasures } from '@/lib/account/reapply';
import { fromOrbit, reply } from '@/lib/account/route';

export const runtime = 'nodejs';

async function allowed(request: NextRequest): Promise<boolean> {
  if (validateAdminToken(request)) return true;
  return fromOrbit(request) && (await getSessionUser(request))?.isSuperAdmin === true;
}

/** GET - erasures that are stuck, held or overdue, and what is still failing outside. Ids and reasons only, no names. */
export async function GET(request: NextRequest) {
  if (!(await allowed(request))) return reply({ error: 'Unauthorized' }, 401);
  const [deletions, cleanups] = await Promise.all([
    prisma.accountDeletion.findMany({ where: { OR: [{ lastError: { not: null } }, { dueAt: { lte: new Date() } }] }, select: { userId: true, dueAt: true, status: true, attempts: true, lastError: true }, orderBy: { dueAt: 'asc' }, take: 200 }),
    prisma.accountCleanup.findMany({ where: { doneAt: null, attempts: { gt: 0 } }, select: { id: true, kind: true, attempts: true, nextTryAt: true, lastError: true, createdAt: true }, orderBy: { createdAt: 'asc' }, take: 200 }),
  ]);
  return reply({ deletions, cleanups });
}

/** POST - after a backup was restored: erase again every account that had been erased. */
export async function POST(request: NextRequest) {
  if (!(await allowed(request))) return reply({ error: 'Unauthorized' }, 401);
  return reply(await reapplyErasures());
}
