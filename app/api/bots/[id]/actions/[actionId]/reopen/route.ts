import { NextRequest } from 'next/server';
import { json, preflight, serviceRoute } from '@/lib/bot-action-api';
import { reopenTools } from '@/lib/tool-reopen';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return preflight(request);
}

/**
 * POST /api/bots/:id/actions/:actionId/reopen
 * "Open it again" was tapped on the card about an App's changed actions, and the request claimed: confirm what it showed.
 * Auth: BOT_SERVICE_TOKEN (the bot server). Response: { opened, stayed } (stayed: changed again since, still closed).
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string; actionId: string }> }) {
  return serviceRoute(request, 'opening the actions again', async () => {
    const { id, actionId } = await params;
    return json(request, await reopenTools(id, actionId));
  });
}
