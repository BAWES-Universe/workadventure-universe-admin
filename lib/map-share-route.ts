import { NextRequest, NextResponse } from 'next/server';
import { appsRoute } from '@/lib/me-apps-route';
import { AppsFull } from '@/lib/bot-limits';
import { ShareError } from '@/lib/map-share';

/** The shell of the map Brick's shared-App routes: the signed-in person, as on `/api/me/apps`, and the answers for a problem. */
export async function sharedAppsRoute(
  request: NextRequest,
  methods: string,
  what: string,
  run: (user: { id: string }, respond: (body: unknown, status?: number) => NextResponse) => Promise<NextResponse>,
): Promise<NextResponse> {
  return appsRoute(request, methods, what, async (user, respond) => {
    try {
      return await run(user, respond);
    } catch (error) {
      if (error instanceof ShareError) return respond({ error: error.message }, error.status);
      if (error instanceof AppsFull) return respond({ error: error.message }, 422);
      throw error;
    }
  });
}
