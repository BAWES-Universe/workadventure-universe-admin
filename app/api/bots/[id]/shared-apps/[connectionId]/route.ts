import { NextRequest } from 'next/server';
import { z } from 'zod';
import { removeShare, setShare, shareSchema } from '@/lib/map-share';
import { sharedAppsRoute } from '@/lib/map-share-route';
import { preflight } from '@/lib/me-apps-route';

export const runtime = 'nodejs';

const METHODS = 'PUT, DELETE, OPTIONS';

export async function OPTIONS(request: NextRequest) {
  return preflight(request, METHODS);
}

type Params = { params: Promise<{ id: string; connectionId: string }> };

/**
 * PUT /api/bots/:id/shared-apps/:connectionId { audience: everyone | roles | onlyMe, roleIds?, settings? } - let a map Brick the
 * caller manages use the caller's OWN connected App, or change who may use it and what it may do. A new one asks for everything.
 */
export async function PUT(request: NextRequest, { params }: Params) {
  return sharedAppsRoute(request, METHODS, 'sharing an app with a map Brick', async (user, respond) => {
    const { id, connectionId } = await params;
    const parsed = shareSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return respond({ error: 'Invalid input data', details: z.treeifyError(parsed.error) }, 400);
    const made = await setShare(id, user.id, connectionId, parsed.data);
    return respond({ serverId: made.serverId }, made.created ? 201 : 200);
  });
}

/** DELETE - take the App off the Brick: anyone who manages the Brick. The App itself stays connected for its owner. */
export async function DELETE(request: NextRequest, { params }: Params) {
  return sharedAppsRoute(request, METHODS, 'taking an app off a map Brick', async (user, respond) => {
    const { id, connectionId } = await params;
    await removeShare(id, user.id, connectionId);
    return respond({ ok: true });
  });
}
