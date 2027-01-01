import { NextRequest } from 'next/server';
import { appsRoute, preflight } from '@/lib/me-apps-route';
import { listPageJobs } from '@/lib/app-direct/pay';

export const runtime = 'nodejs';

const METHODS = 'GET, OPTIONS';

export async function OPTIONS(request: NextRequest) {
  return preflight(request, METHODS);
}

/**
 * GET /api/me/apps/pages[?connectionId=][&since=][&cursor=] - the pages of the caller's that take payments, with what each has taken (game #2044). Only theirs.
 * `since` is a time (the caller's own start of day): what was confirmed paid from then on is counted apart. One that cannot be read counts nothing.
 */
export async function GET(request: NextRequest) {
  return appsRoute(request, METHODS, 'listing pages that take payments', async (user, respond) => {
    const connectionId = request.nextUrl.searchParams.get('connectionId') || undefined;
    const asked = new Date(request.nextUrl.searchParams.get('since') ?? '');
    const cursor = request.nextUrl.searchParams.get('cursor') ?? undefined;
    const result = await listPageJobs(user.id, connectionId, Number.isNaN(asked.getTime()) ? undefined : asked, cursor);
    return result ? respond(result) : respond({ error: 'Invalid cursor' }, 400);
  });
}
