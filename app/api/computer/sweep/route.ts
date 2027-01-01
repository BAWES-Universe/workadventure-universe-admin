import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { requireServiceToken } from '@/lib/service-tokens';
import { sweepComputers } from '@/lib/computer';
import { sweepPausedSignIns } from '@/lib/computer-browser-profile';
import { tellUniverseAiMonth } from '@/lib/universe-ai-month';
import { checkBudget } from '@/lib/budget/check';

export const runtime = 'nodejs';

/**
 * POST /api/computer/sweep
 * Asked by the bot server now and then (game #2000): a job that stopped renewing its room is stopped safely, room nobody holds a job
 * for is given back, jobs waiting in line are tried again, and paused jobs' browser sign-ins kept too long are removed. Safe to run twice at once. Answers { stopped, released, started }.
 * Every quarter of an hour it also looks at what is running out and tells super admins (lib/budget/check.ts).
 *
 * Auth: service token only.
 */
export async function POST(request: NextRequest) {
  try {
    requireServiceToken(request);
    // The two are isolated: a transient failure of the main sweep (a query that rejects) must not stop the cleanup of sign-ins kept too long on awake machines. The main sweep's failure is still the answer (500)
    let swept: Awaited<ReturnType<typeof sweepComputers>> | null = null;
    let failure: unknown = null;
    try {
      swept = await sweepComputers();
    } catch (error) {
      failure = error;
    }
    // Paused jobs' kept browser sign-ins past the time they are kept are removed from awake machines (never throws, never wakes a machine)
    await sweepPausedSignIns();
    // The budget warnings are looked at on this same schedule, every so often; a failure there never touches the sweep
    try {
      if (await checkBudget()) await tellUniverseAiMonth();
    } catch (error) {
      Sentry.captureException(error, { tags: { area: 'budget' } });
      console.error('[Budget] The warning check failed:', error instanceof Error ? error.message : 'unknown');
    }
    if (failure) throw failure;
    return NextResponse.json(swept);
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized: Invalid service token') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    Sentry.captureException(error, { tags: { area: 'computer' } });
    console.error('[Computer] Sweep failed:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
