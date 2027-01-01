import { NextRequest } from 'next/server';
import { json, preflight, serviceRoute } from '@/lib/bot-action-api';
import { reopenShown } from '@/lib/tool-reopen';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return preflight(request);
}

/**
 * POST /api/bots/:id/actions/:actionId/shown
 * The card about an App's closed actions reached the chat, so Orbit no longer owes it. Auth: BOT_SERVICE_TOKEN (the bot server).
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string; actionId: string }> }) {
  return serviceRoute(request, 'recording that the card was shown', async () => {
    const { id, actionId } = await params;
    await reopenShown(id, actionId);
    return json(request, {});
  });
}
