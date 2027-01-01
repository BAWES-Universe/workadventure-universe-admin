import { NextRequest } from 'next/server';
import { appsRoute, preflight } from '@/lib/me-apps-route';
import { allSales, checkRefunds, readCursor, salesSummary, SALE_FILTERS } from '@/lib/app-direct/sales';

export const runtime = 'nodejs';

const METHODS = 'GET, POST, OPTIONS';

export async function OPTIONS(request: NextRequest) {
  return preflight(request, METHODS);
}

/**
 * GET /api/me/apps/sales?summary=1 - whether the caller has the "Sales" row, and how many orders are still to send: { sells, toSend }.
 * GET /api/me/apps/sales[?filter=&q=&today=&week=&kind=live|test&before=&all=1] - everything the caller sold, from all their pages, as
 * one page's sales are given (pages/:jobId/sales) without a `page`: each order names its `page` and says whether its refunds are `reported`.
 */
export async function GET(request: NextRequest) {
  return appsRoute(request, METHODS, 'listing sales', async (user, respond) => {
    const query = request.nextUrl.searchParams;
    if (query.get('summary') === '1') return respond(await salesSummary(user.id));
    const dateOf = (name: string) => {
      const time = new Date(query.get(name) ?? '');
      return Number.isNaN(time.getTime()) ? undefined : time;
    };
    const cursor = readCursor(query.get('before'));
    return respond(
      await allSales(user.id, {
        before: cursor ? { kind: query.get('kind') === 'test' ? 'test' : 'live', ...cursor } : undefined,
        filter: SALE_FILTERS.find((filter) => filter === query.get('filter')),
        q: query.get('q') ?? undefined,
        today: dateOf('today'),
        week: dateOf('week'),
        all: query.get('all') === '1',
      })
    );
  });
}

/** POST /api/me/apps/sales - the caller's paid orders, from all pages, are looked at for refunds: { refunded, unread? }. */
export async function POST(request: NextRequest) {
  return appsRoute(request, METHODS, 'looking for refunds', async (user, respond) => respond(await checkRefunds(user.id, null)));
}
