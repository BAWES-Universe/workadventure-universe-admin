import type { NextRequest } from 'next/server';
import { appsRoute, preflight } from '@/lib/me-apps-route';
import { firstChatApps } from '@/lib/app-offerable';

export const runtime = 'nodejs';
const methods = 'GET, OPTIONS';

export async function OPTIONS(request: NextRequest) {
  return preflight(request, methods);
}

/** Same signed-in account and origin checks as the Apps page. Never accept an owner from a query string. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return appsRoute(request, methods, 'reading first chat Apps', async (owner, respond) => {
    const { id } = await params;
    try {
      const offers = await firstChatApps(id, owner.id);
      return offers ? respond(offers) : respond({ error: 'Brick not found' }, 404);
    } catch {
      return respond({ error: 'Apps unavailable' }, 503);
    }
  });
}
