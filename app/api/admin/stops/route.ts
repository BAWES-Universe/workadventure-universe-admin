import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { prisma } from '@/lib/db';
import { tellPerson } from '@/lib/brick-tell';
import { getCapabilityPause, resumeCapability } from '@/lib/capability-pause';
import { isWindingDown, liftWindDown } from '@/lib/computer';
import { restartInstant } from '@/lib/instant/recover';
import { getInstantPause } from '@/lib/instant/state';
import { localizeStop, readOverview, readStops, type Stop } from '@/lib/stops';
import { stopWords } from '@/lib/stops/announce';
import { getCodeJobPause, resumeCodeJobs } from '@/lib/workbench/state';

export const runtime = 'nodejs';

/**
 * What has stopped, and the one thing to do about each. Super admins only.
 *
 *   GET  -> { checkedAt, stops: [...], working: [...], checked: [...], missing: [...], lastFullAt }. ?today=<ISO> is where the viewer's day began; without it the counts are the last 24 hours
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

const arabic = (request: NextRequest) => request.nextUrl.searchParams.get('lang') === 'ar-SA';
const refused = (ar: boolean) => NextResponse.json({ error: ar ? 'يتطلب هذا الإجراء صلاحيات المشرف العام.' : 'Unauthorized: Super admin access required' }, { status: 403 });

async function answer(request: NextRequest, said: string | null = null) {
  const now = new Date();
  const today = new Date(request.nextUrl.searchParams.get('today') ?? '');
  return NextResponse.json({ checkedAt: now.toISOString(), ...(await readOverview(now, Number.isNaN(today.getTime()) ? null : today, arabic(request))), said }, noStore);
}

function failed(what: string, error: unknown, ar: boolean) {
  Sentry.captureException(error, { tags: { area: 'stops' } });
  console.error(`[Stops] ${what}:`, error instanceof Error ? error.message : 'unknown');
  return NextResponse.json({ error: ar ? 'حدث خطأ في الخادم.' : 'Internal server error' }, { status: 500 });
}

export async function GET(request: NextRequest) {
  try {
    if (!(await superAdmin(request))) return refused(arabic(request));
    return await answer(request);
  } catch (error) {
    return failed('Could not read what has stopped', error, arabic(request));
  }
}

async function explain(userId: string, stop: Stop, ar: boolean): Promise<string> {
  const [user, brick] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { matrixChatId: true } }),
    prisma.bot.findFirst({ where: { ownerId: userId, roomId: null, deletedAt: null, enabled: true }, select: { id: true } }),
  ]);
  if (!user?.matrixChatId || !brick) return ar ? 'تحتاج إلى Brick سبق أن تحدّثت معه ليشرح لك ما حدث.' : 'You need a Brick you have chatted with before it can tell you.';
  const { text, buttons } = stopWords(localizeStop(stop, ar), ar);
  await tellPerson({ userId, key: `explain:${stop.key}:${new Date().toISOString().slice(0, 16)}`, text, card: { buttons }, expiresAt: new Date(Date.now() + 60 * 60_000) });
  return ar ? 'سيشرح لك Brick ما حدث في محادثتكما.' : 'Your Brick is telling you in your chat.';
}

export async function POST(request: NextRequest) {
  const ar = arabic(request);
  try {
    const by = await superAdmin(request);
    if (!by) return refused(ar);
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: ar ? 'البيانات غير صالحة.' : 'Invalid input data' }, { status: 400 });
    const { key, action } = parsed.data;

    if (action === 'explain') {
      const stop = (await readStops()).find((one) => one.key === key);
      return await answer(request, stop ? await explain(by.id, stop, ar) : ar ? 'لم يعد هذا التوقف قائمًا.' : 'It is no longer stopped.');
    }

    const manual = action === 'start-again';
    const started = manual
      ? ar ? 'أُعيد التشغيل.' : 'Started again.'
      : ar ? 'بدأ التشغيل. سيتوقف من جديد إذا استمرت المشكلة.' : 'Started. It stops again if the fault is still there.';
    const blocked = ar ? 'ما زال التشغيل متعذرًا.' : 'It still can’t start.';
    if (key === 'instant' || key === 'code-jobs') {
      const pause = key === 'instant' ? await getInstantPause() : await getCodeJobPause();
      if (!pause.paused || pause.reason === 'unreadable' || (pause.reason === 'manual') !== manual) return await answer(request);
      const after = key === 'instant' ? await restartInstant(by.id, pause) : await resumeCodeJobs(by.id, pause);
      if (after.paused && key === 'instant' && manual && after.reason === 'manual') {
        return await answer(request, ar ? 'تعذّر التحقق من أحد الأسعار، وسيبقى التشغيل متوقفًا حتى يتأكد السعر.' : 'A price does not check out, so it stays stopped until it does.');
      }
      return await answer(request, after.paused ? blocked : started);
    }

    // Only legacy manual stops can be lifted here. An automatic computer-route stop follows its existing failure window.
    if (manual && (key === 'apps' || key === 'computers')) {
      const pause = await getCapabilityPause(key);
      if (pause.reason === 'unreadable') return await answer(request, blocked);
      const winding = key === 'computers' && (await isWindingDown());
      if (pause.paused && (await resumeCapability(key, by.id)).paused) return await answer(request, blocked);
      if (winding) await liftWindDown(by.email);
      if (pause.paused || winding) return await answer(request, started);
    }
    return await answer(request);
  } catch (error) {
    return failed('The action failed', error, ar);
  }
}
