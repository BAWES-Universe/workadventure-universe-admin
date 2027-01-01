import { NextRequest } from 'next/server';
import { handoverSchema, listHandovers, saveHandover } from '@/lib/handovers';
import { factsFailed, factsOptions, factsOwner, factsResponse } from '@/lib/shared-facts-api';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return factsOptions(request);
}

/** GET /api/me/handovers - the caller's saved handover notes (universe-ux #145). */
export async function GET(request: NextRequest) {
  try {
    const owner = await factsOwner(request);
    if (owner.response) return owner.response;
    return factsResponse(request, { handovers: await listHandovers(owner.userId) });
  } catch (error) {
    return factsFailed(request, error);
  }
}

/**
 * POST /api/me/handovers { botId, did, learned, open, goodbye? } - "Save handover": only the lines they ticked, from their own
 * session only. 422 `secret` for something that looks like a password or a key, 404 for a Brick that is not theirs or is gone,
 * 409 `full` when they keep the most.
 */
export async function POST(request: NextRequest) {
  try {
    const owner = await factsOwner(request);
    if (owner.response) return owner.response;
    const parsed = handoverSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return factsResponse(request, { error: 'Invalid input data' }, 400);
    const saved = await saveHandover(owner.userId, parsed.data);
    if ('refused' in saved) return factsResponse(request, { error: saved.refused }, saved.refused === 'secret' ? 422 : saved.refused === 'full' ? 409 : 404);
    return factsResponse(request, saved);
  } catch (error) {
    return factsFailed(request, error);
  }
}
