import { NextRequest } from 'next/server';
import { overnightOf, stopOvernight } from '@/lib/overnight';
import { factsFailed, factsOptions, factsOwner, factsResponse } from '@/lib/shared-facts-api';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return factsOptions(request);
}

/**
 * GET /api/me/overnight?botId=...     { on, notes, notesAt }: what a Brick's page shows under "While you were away" (universe-ux #135)
 * DELETE /api/me/overnight?botId=...  { on: false }: Stop
 *
 * Only the caller's own: another person's Brick answers as one with nothing.
 */
export async function GET(request: NextRequest) {
  try {
    const owner = await factsOwner(request);
    if (owner.response) return owner.response;
    const botId = request.nextUrl.searchParams.get('botId')?.trim();
    if (!botId) return factsResponse(request, { error: 'botId is required' }, 400);
    return factsResponse(request, await overnightOf(owner.userId, botId));
  } catch (error) {
    return factsFailed(request, error);
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const owner = await factsOwner(request);
    if (owner.response) return owner.response;
    const botId = request.nextUrl.searchParams.get('botId')?.trim();
    if (!botId) return factsResponse(request, { error: 'botId is required' }, 400);
    await stopOvernight(owner.userId, botId);
    return factsResponse(request, { on: false });
  } catch (error) {
    return factsFailed(request, error);
  }
}
