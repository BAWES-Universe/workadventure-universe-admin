import { NextRequest } from 'next/server';
import { appsRoute, preflight } from '@/lib/me-apps-route';
import { pageSales, readCursor, SALE_FILTERS } from '@/lib/app-direct/sales';
import { NOT_FOUND } from '@/lib/app-connections';

export const runtime = 'nodejs';

const METHODS = 'GET, OPTIONS';

export async function OPTIONS(request: NextRequest) {
  return preflight(request, METHODS);
}

/**
 * GET /api/me/apps/pages/:jobId/sales[?filter=all|tosend|sent|refunded&q=&today=&week=&kind=live|test&before=&all=1] - what one of the
 * caller's pages sold (item 46): live and test apart, newest first, with today's, this week's and the waiting ones counted.
 * { page, live: { orders, next }, test: { orders, next }, refundsReported, stats }. `today` and `week` are when the caller's own day and
 * week began. `all=1` gives everything at once, for an export. Only theirs.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ jobId: string }> }) {
  return appsRoute(request, METHODS, 'listing sales', async (user, respond) => {
    const { jobId } = await params;
    const query = request.nextUrl.searchParams;
    const dateOf = (name: string) => {
      const time = new Date(query.get(name) ?? '');
      return Number.isNaN(time.getTime()) ? undefined : time;
    };
    const cursor = readCursor(query.get('before'));
    const sales = await pageSales(user.id, jobId, {
      before: cursor ? { kind: query.get('kind') === 'test' ? 'test' : 'live', ...cursor } : undefined,
      filter: SALE_FILTERS.find((filter) => filter === query.get('filter')),
      q: query.get('q') ?? undefined,
      today: dateOf('today'),
      week: dateOf('week'),
      all: query.get('all') === '1',
    });
    return sales ? respond(sales) : respond({ error: NOT_FOUND }, 404);
  });
}
