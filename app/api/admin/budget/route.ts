import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { prisma } from '@/lib/db';
import { WARN_SETTING, checkBudget } from '@/lib/budget/check';
import { readBalance, saveSonioxKey } from '@/lib/budget/providers';
import { budgetReport } from '@/lib/budget/report';
import { takeReadings } from '@/lib/budget/state';
import { checkWarnSettings } from '@/lib/budget/values';

export const runtime = 'nodejs';

const refused = () => NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });
const failed = (what: string, error: unknown) => {
  Sentry.captureException(error, { tags: { area: 'budget' } });
  console.error(`[Budget] Could not ${what}:`, error instanceof Error ? error.message : 'unknown');
  return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
};

async function superAdmin(request: NextRequest) {
  const user = await getSessionUser(request);
  return user && isSuperAdmin(user.email) ? user : null;
}

/** The warnings follow a change at once; the change is saved either way. */
async function lookAgain() {
  try {
    await checkBudget({ force: true });
  } catch (error) {
    console.error('[Budget] The warning check failed:', error instanceof Error ? error.message : 'unknown');
  }
}

/** GET /api/admin/budget - what runs out soon, this month, what is left at each paid service, and who changed a limit. Super admins only. */
export async function GET(request: NextRequest) {
  const user = await superAdmin(request);
  if (!user) return refused();
  try {
    return NextResponse.json(await budgetReport({ viewerId: user.id }));
  } catch (error) {
    return failed('read the page', error);
  }
}

/** PATCH /api/admin/budget { warnDays, urgentDays } - when to warn. */
export async function PATCH(request: NextRequest) {
  const user = await superAdmin(request);
  if (!user) return refused();
  const checked = checkWarnSettings(await request.json().catch(() => null));
  if (!checked.ok) return NextResponse.json({ error: checked.error }, { status: 400 });
  try {
    const value = { ...checked.value };
    await prisma.appSetting.upsert({ where: { key: WARN_SETTING }, create: { key: WARN_SETTING, value, updatedById: user.id }, update: { value, updatedById: user.id } });
    await lookAgain();
    return NextResponse.json(await budgetReport({ viewerId: user.id }));
  } catch (error) {
    return failed('save when to warn', error);
  }
}

const keySchema = z.object({ listeningKey: z.string().trim().min(8).max(500).nullable() }).strict();

/**
 * PUT /api/admin/budget { listeningKey } - the organization key the Listening balance is read with (null removes it). It is stored
 * encrypted like the other provider keys, never sent back and never logged.
 */
export async function PUT(request: NextRequest) {
  const user = await superAdmin(request);
  if (!user) return refused();
  const body = keySchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return NextResponse.json({ error: 'Paste the whole key.' }, { status: 400 });
  try {
    const key = body.data.listeningKey;
    if (key !== null) {
      const answer = await readBalance('soniox', 'https://api.soniox.com', key);
      if (!answer.ok && answer.refused) return NextResponse.json({ error: 'That key was refused. It needs to be an organization key.' }, { status: 400 });
      // A key nobody could check is not saved: the one already there stays, and "Saved" always means it was read
      if (!answer.ok) return NextResponse.json({ error: 'The service did not answer, so the key was not saved. Try again.' }, { status: 502 });
    }
    await saveSonioxKey(key, user.id);
    if (key !== null) await takeReadings([{ item: 'listening', source: 'soniox', key: () => key, base: 'https://api.soniox.com', kind: 'balance' }], new Date(), undefined, 'soniox');
    await lookAgain();
    return NextResponse.json(await budgetReport({ viewerId: user.id }));
  } catch (error) {
    return failed('save the key', error);
  }
}
