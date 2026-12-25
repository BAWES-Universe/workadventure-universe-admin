import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { prisma } from '@/lib/db';
import { tellPerson } from '@/lib/brick-tell';
import { getCapabilityPause, resumeCapability } from '@/lib/capability-pause';
import { liftWindDown } from '@/lib/computer';
import { instantPauseNow, startHeldInstant } from '@/lib/instant/recover';
import { getInstantPause } from '@/lib/instant/state';
import { readStops, readWorking, type Stop } from '@/lib/stops';
import { stopWords } from '@/lib/stops/announce';
import { getCodeJobPause, resumeCodeJobs } from '@/lib/workbench/state';

export const runtime = 'nodejs';

/**
 * What has stopped, and the one thing to do about each. Super admins only.
 *
 *   GET  -> { checkedAt, stops: [...], working: [...] }. ?today=<ISO> is where the viewer's day began; without it the counts are the last 24 hours
 *   POST { key, action } answers as GET does, with `said` for what came of it:
 *     try-again    it stopped itself: try now (a price stop is lifted only if the prices check out)
 *     start-again  a person stopped it, before the buttons were removed: start it
 *     explain      have my own Brick tell me about it in our chat
 * Nothing here can stop anything that is running: there is no switch.
 */
const bodySchema = z.object({ key: z.enum(['instant', 'instant-price', 'code-jobs', 'computer-route', 'apps', 'computers']), action: z.enum(['try-again', 'start-again', 'explain']) }).strict();

const noStore = { headers: { 'Cache-Control': 'no-store' } };

async function superAdmin(request: NextRequest): Promise<{ id: string; email: string } | null> {
  const user = await getSessionUser(request);
  return user && isSuperAdmin(user.email) ? { id: user.id, email: user.email as string } : null;
}

const refused = () => NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });

async function answer(request: NextRequest, said: string | null = null) {
  const now = new Date();
  const stops = await readStops(now);
  const today = new Date(request.nextUrl.searchParams.get('today') ?? '');
  return NextResponse.json({ checkedAt: now.toISOString(), stops, working: await readWorking(stops, now, Number.isNaN(today.getTime()) ? null : today), said }, noStore);
}

function failed(what: string, error: unknown) {
  Sentry.captureException(error, { tags: { area: 'stops' } });
  console.error(`[Stops] ${what}:`, error instanceof Error ? error.message : 'unknown');
  return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
}

export async function GET(request: NextRequest) {
  try {
    if (!(await superAdmin(request))) return refused();
    return await answer(request);
  } catch (error) {
    return failed('Could not read what has stopped', error);
  }
}

async function explain(userId: string, stop: Stop): Promise<string> {
  const [user, brick] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { matrixChatId: true } }),
    prisma.bot.findFirst({ where: { ownerId: userId, roomId: null, deletedAt: null, enabled: true }, select: { id: true } }),
  ]);
  if (!user?.matrixChatId || !brick) return 'You need a Brick you have chatted with before it can tell you.';
  const { text, buttons } = stopWords(stop);
  await tellPerson({ userId, key: `explain:${stop.key}:${new Date().toISOString().slice(0, 16)}`, text, card: { buttons }, expiresAt: new Date(Date.now() + 60 * 60_000) });
  return 'Your Brick is telling you in your chat.';
}

export async function POST(request: NextRequest) {
  try {
    const by = await superAdmin(request);
    if (!by) return refused();
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Invalid input data' }, { status: 400 });
    const { key, action } = parsed.data;

    if (action === 'explain') {
      const stop = (await readStops()).find((one) => one.key === key);
      return await answer(request, stop ? await explain(by.id, stop) : 'It is working again.');
    }
    if (action === 'try-again') {
      if (key === 'instant') {
        const pause = await getInstantPause();
        if (pause.paused && pause.reason !== 'manual') {
          const after = await instantPauseNow(new Date(), undefined, true);
          return await answer(request, after.paused ? 'It still can’t start.' : 'Started. It stops again if the fault is still there.');
        }
      }
      if (key === 'code-jobs') {
        const pause = await getCodeJobPause();
        if (pause.paused && pause.reason !== 'manual') {
          await resumeCodeJobs(by.id, pause);
          return await answer(request, 'Started. It stops again if the fault is still there.');
        }
      }
      return await answer(request);
    }
    // start-again: only what a person stopped
    if (key === 'instant') {
      const after = await startHeldInstant(by.id);
      if (after.paused) return await answer(request, 'A price does not check out, so it stays stopped until it does.');
    }
    if (key === 'code-jobs') {
      const pause = await getCodeJobPause();
      if (pause.paused && pause.reason === 'manual') await resumeCodeJobs(by.id, pause);
    }
    if (key === 'apps' && (await getCapabilityPause('apps')).paused) await resumeCapability('apps', by.id);
    if (key === 'computers') {
      await resumeCapability('computers', by.id);
      await liftWindDown(by.email);
    }
    return await answer(request, 'Started again.');
  } catch (error) {
    return failed('The action failed', error);
  }
}
