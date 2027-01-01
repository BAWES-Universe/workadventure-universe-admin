import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { requireServiceToken } from '@/lib/service-tokens';
import { recentlyRemovedBricks, removeGoneBricks } from '@/lib/brick-delete';
import { endStaleVisits } from '@/lib/brick-visit';
import { dropHomesWithoutAccess } from '@/lib/brick-home';
import { tidyDeviceRows } from '@/lib/brick-device/devices';

export const runtime = 'nodejs';

/**
 * POST /api/bricks/sweep
 * Removes for good every deleted Brick whose days are over (game #1996), with its saved chats and what it remembers.
 * Asked by the bot server now and then; a person's own are also cleared when they open their Bricks page. Answers
 * { removed: [bot ids] }, so the bot server can close those chats: every Brick removed in the last days, by this sweep or by a person opening
 * their Bricks page, so an id is told until it has been, and told again (closing a chat twice is harmless). Nothing depends on when this runs: a Brick whose days
 * are over is in no list and cannot be brought back, swept or not. It also clears visiting Bricks nobody has seen for
 * the time a super admin gave (game #2005), which are ended whether or not this has run.
 *
 * Auth: service token only.
 */
export async function POST(request: NextRequest) {
  try {
    requireServiceToken(request);
    // Each removal is written down by the very statement that deletes the Brick, so one that fails halfway still tells the bot server about the ones already gone
    try {
      await removeGoneBricks();
    } catch (error) {
      Sentry.captureException(error, { tags: { area: 'bricks' } });
      console.error('[Bricks] Removing gone Bricks failed part way:', error instanceof Error ? error.message : 'unknown');
    }
    const removed = await recentlyRemovedBricks();
    // Visits nobody has seen for too long have ended (game #2005), and Bricks whose owner can no longer manage bots in their
    // room leave it (nothing of theirs is deleted); a visit that ran out is ignored whether or not this has run.
    // Failing here must not lose the ids just removed above: the bot server needs them to close those chats.
    for (const [what, clear] of [['Ending stale visits', endStaleVisits], ['Taking Bricks out of rooms', dropHomesWithoutAccess], ['Tidying device rows', tidyDeviceRows]] as const) {
      try {
        await clear();
      } catch (error) {
        Sentry.captureException(error, { tags: { area: 'bricks' } });
        console.error(`[Bricks] ${what} failed:`, error instanceof Error ? error.message : 'unknown');
      }
    }
    return NextResponse.json({ removed });
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized: Invalid service token') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    Sentry.captureException(error, { tags: { area: 'bricks' } });
    console.error('[Bricks] Sweep failed:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
