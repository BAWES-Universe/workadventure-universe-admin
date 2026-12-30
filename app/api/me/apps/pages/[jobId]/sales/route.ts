import { NextRequest } from 'next/server';
import { appsRoute, preflight } from '@/lib/me-apps-route';
import { pageSales } from '@/lib/app-direct/sales';
import { NOT_FOUND } from '@/lib/app-connections';

export const runtime = 'nodejs';

const METHODS = 'GET, OPTIONS';

export async function OPTIONS(request: NextRequest) {
  return preflight(request, METHODS);
}

/**
 * GET /api/me/apps/pages/:jobId/sales[?kind=live|test&before=] - what one of the caller's pages sold (item 46): live and test apart, newest
 * first. { page, live: { orders, next }, test: { orders, next }, refundsReported }. Only theirs.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ jobId: string }> }) {
  return appsRoute(request, METHODS, 'listing sales', async (user, respond) => {
    const { jobId } = await params;
    const kind = request.nextUrl.searchParams.get('kind') === 'test' ? 'test' : 'live';
    const time = new Date(request.nextUrl.searchParams.get('before') ?? '');
    const sales = await pageSales(user.id, jobId, Number.isNaN(time.getTime()) ? undefined : { kind, time });
    return sales ? respond(sales) : respond({ error: NOT_FOUND }, 404);
  });
}
