import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { prisma } from '@/lib/db';
import { getServerLimits } from '@/lib/bot-limits';
import { driveUsage } from '@/lib/drive-usage';
import { answerRequests, openRequestFor } from '@/lib/meter-requests';
import { reportFailure } from '@/lib/report-failure';

export const runtime = 'nodejs';

/** The most one person can be given, in GB (the same ceiling as the amount for everyone). */
const MAX_GB = 100_000;

async function asSuperAdmin(request: NextRequest) {
  const user = await getSessionUser(request);
  return user && isSuperAdmin(user.email) ? user : null;
}

const refuse = () => NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });

async function driveOf(id: string) {
  const person = await prisma.user.findUnique({ where: { id }, select: { isGuest: true, driveGb: true } });
  if (!person || person.isGuest) return null;
  const [limits, usage, asked] = await Promise.all([getServerLimits(), driveUsage(id), openRequestFor(id, 'storage')]);
  return { personGb: person.driveGb, serverGb: limits.files.drive || null, usedBytes: usage.used, askedAt: asked?.createdAt.toISOString() ?? null };
}

/** GET /api/admin/users/:id/drive - this person's Drive space, and whether they asked for more. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!(await asSuperAdmin(request))) return refuse();
  const { id } = await params;
  try {
    const drive = await driveOf(id);
    return drive ? NextResponse.json(drive) : NextResponse.json({ error: 'Person not found' }, { status: 404 });
  } catch (error) {
    console.error('[Drive] Could not read a person’s space:', error instanceof Error ? error.message : 'unknown');
    reportFailure('api/admin/users/[id]/drive', '[Drive] Could not read a person’s space', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

/** PUT /api/admin/users/:id/drive { gb: number | null } - gives this person that much (null: the amount for everyone). Answers their ask. */
export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!(await asSuperAdmin(request))) return refuse();
  const { id } = await params;
  const body = (await request.json().catch(() => null)) as { gb?: unknown } | null;
  const gb = body?.gb;
  if (gb !== null && !(typeof gb === 'number' && Number.isInteger(gb) && gb >= 1 && gb <= MAX_GB)) {
    return NextResponse.json({ error: `Type a whole number of GB, from 1 to ${MAX_GB.toLocaleString('en')}` }, { status: 400 });
  }
  try {
    const now = new Date();
    // The amount and the answer to their ask are saved together or not at all
    const found = await prisma.$transaction(async (tx) => {
      const { count } = await tx.user.updateMany({ where: { id, isGuest: false }, data: { driveGb: gb as number | null } });
      if (!count) return false;
      if (gb !== null) await answerRequests(id, `drive:${now.getTime()}`, now, now, 'storage', tx);
      return true;
    });
    if (!found) return NextResponse.json({ error: 'Person not found' }, { status: 404 });
    return NextResponse.json(await driveOf(id));
  } catch (error) {
    console.error('[Drive] Could not give space:', error instanceof Error ? error.message : 'unknown');
    reportFailure('api/admin/users/[id]/drive', '[Drive] Could not give space', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
