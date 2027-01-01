import { NextRequest } from 'next/server';
import { listMyFacts, saveFact, saveFactSchema } from '@/lib/shared-facts';
import { factsFailed, factsOptions, factsOwner, factsResponse } from '@/lib/shared-facts-api';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return factsOptions(request);
}

/** GET /api/me/shared-facts - what all the caller's Bricks know. */
export async function GET(request: NextRequest) {
  try {
    const owner = await factsOwner(request);
    if (owner.response) return owner.response;
    return factsResponse(request, await listMyFacts(owner.userId));
  } catch (error) {
    return factsFailed(request, error);
  }
}

/**
 * POST /api/me/shared-facts { text, offerId? } - "Save for all my Bricks", from the person's own session only.
 * 422 `secret` for something that looks like a password or a key, 409 `full` when the list is full.
 */
export async function POST(request: NextRequest) {
  try {
    const owner = await factsOwner(request);
    if (owner.response) return owner.response;
    const parsed = saveFactSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return factsResponse(request, { error: 'Invalid input data' }, 400);
    const saved = await saveFact(owner.userId, parsed.data);
    if ('refused' in saved) return factsResponse(request, { error: saved.refused }, saved.refused === 'secret' ? 422 : 409);
    return factsResponse(request, saved);
  } catch (error) {
    return factsFailed(request, error);
  }
}
