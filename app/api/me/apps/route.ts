import { NextRequest } from 'next/server';
import { z } from 'zod';
import { unsendableIssueMessage } from '@/lib/mcp/server-input';
import { addLinkSchema, listConnections, madeByRequestKey, ownBricks, NOT_FOUND } from '@/lib/app-connections';
import { connectFromCatalog } from '@/lib/app-catalog';
import { GITHUB_ROW_KEY } from '@/lib/github/connection';
import { appsRoute, preflight } from '@/lib/me-apps-route';

export const runtime = 'nodejs';

const METHODS = 'GET, POST, OPTIONS';

export async function OPTIONS(request: NextRequest) {
  return preflight(request, METHODS);
}

/**
 * GET /api/me/apps - the apps the caller connected (game #2001), each with the Bricks of theirs that use it and what each may
 * do, and the Bricks they have. Never the link's way in (a key, a token), only whether it still works. Only theirs.
 */
export async function GET(request: NextRequest) {
  return appsRoute(request, METHODS, 'listing apps', async (user, respond) => {
    const [apps, bricks] = await Promise.all([listConnections(user.id), ownBricks(user.id)]);
    return respond({ apps, bricks });
  });
}

/** Existing clients can find a previous result. New custom and listed connections use the owner's review card. */
export async function POST(request: NextRequest) {
  return appsRoute(request, METHODS, 'adding an app', async (user, respond) => {
    const body = await request.json().catch(() => null);
    // "Connect" on an app of the list (GET /api/me/apps/catalog): { catalogKey }; the link and sign-in are the list's, never sent
    if (body && typeof body === 'object' && 'catalogKey' in body) {
      const key = (body as { catalogKey: unknown }).catalogKey;
      if (typeof key !== 'string' || !key) return respond({ error: 'Invalid input data' }, 400);
      if (key !== GITHUB_ROW_KEY) return respond({ error: 'Check this connection first.', check: '/apps/check#catalogKey=' + encodeURIComponent(key) }, 409);
      const made = await connectFromCatalog(user.id, key);
      if (!made) return respond({ error: NOT_FOUND }, 404);
      return respond({ id: made.id }, made.created ? 201 : 200);
    }
    const parsed = addLinkSchema.safeParse(body);
    if (!parsed.success) return respond({ error: unsendableIssueMessage(parsed.error.issues) ?? 'Invalid input data', details: z.treeifyError(parsed.error) }, 400);
    const { requestKey, ...input } = parsed.data;
    // A repeat of a request that already made the App answers with it at once: the link is not tried again (it may not answer the second time)
    const earlier = requestKey ? await madeByRequestKey(user.id, input, requestKey) : null;
    if (earlier) return respond({ id: earlier.id, name: earlier.name }, 200);
    return respond({ error: 'Check this connection first.', check: '/apps/check' }, 409);
  });
}
