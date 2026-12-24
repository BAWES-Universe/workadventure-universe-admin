import { NextRequest } from 'next/server';
import { listShares } from '@/lib/map-share';
import { sharedAppsRoute } from '@/lib/map-share-route';
import { preflight } from '@/lib/me-apps-route';

export const runtime = 'nodejs';

const METHODS = 'GET, OPTIONS';

export async function OPTIONS(request: NextRequest) {
  return preflight(request, METHODS);
}

/**
 * GET /api/bots/:id/shared-apps - for a map Brick the caller manages: the Apps people let it use (who may use each, and what it may
 * do), the roles that can be named, and the caller's own connected Apps that can still be added. Never a way in.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return sharedAppsRoute(request, METHODS, 'listing a map Brick’s shared apps', async (user, respond) => {
    const { id } = await params;
    return respond(await listShares(id, user.id));
  });
}
