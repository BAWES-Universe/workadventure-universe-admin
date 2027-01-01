import { NextRequest } from 'next/server';
import { z } from 'zod';
import { unsendableIssueMessage } from '@/lib/mcp/server-input';
import { addLinkSchema, connectByLink, listConnections, madeByRequestKey, ownBricks, NOT_FOUND } from '@/lib/app-connections';
import { connectFromCatalog } from '@/lib/app-catalog';
import { checkLink, checkListedKey } from '@/lib/app-link-check';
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

/**
 * POST /api/me/apps { name, serverUrl, authType, authConfig?, headers?, requestKey? } - connect an app by its link, or { catalogKey, key? }
 * for one of the list a super admin keeps (`key` for one that takes each person's own: without it 409 `key_needed`). Takes exactly what a bot's own app takes, with the same checks. No Brick uses it until the
 * person lets one (POST /api/me/apps/:id/bricks).
 *
 * `requestKey` (optional, up to 200 characters) makes a repeat safe: the game sends one key per attempt, and the same key from the
 * same person answers the app it first made with 200 instead of making another (201 is the first time). A key that comes back with a
 * different link, name or sign-in kind is refused with 409. Without a key every request makes an app, as before.
 *
 * `check: true` (the game's "Add a custom App", Advanced) tries the address first and saves nothing when it is not an MCP server: 422
 * { error: <code>, message: <plain words> }. Codes (stable): website, not_reached, not_mcp, needs_key, key_refused, private_address,
 * not_working (lib/app-link-check.ts). A sign-in through the browser (authType oauth) cannot be tried before signing in, so it is saved.
 */
export async function POST(request: NextRequest) {
  return appsRoute(request, METHODS, 'adding an app', async (user, respond) => {
    const body = await request.json().catch(() => null);
    // "Connect" on an app of the list (GET /api/me/apps/catalog): { catalogKey }; the link and sign-in are the list's, never sent
    if (body && typeof body === 'object' && 'catalogKey' in body) {
      const key = (body as { catalogKey: unknown }).catalogKey;
      if (typeof key !== 'string' || !key) return respond({ error: 'Invalid input data' }, 400);
      // An App with each person's own key (lib/added-apps): the key is tried at its address before anything is saved
      const secret = (body as { key?: unknown }).key;
      if (secret !== undefined && (typeof secret !== 'string' || !secret.trim() || secret.length > 2_000)) return respond({ error: 'Invalid input data' }, 400);
      const checked = typeof secret === 'string' ? await checkListedKey(key, secret.trim()) : null;
      // 503 when the App could not be asked at all, so the person is not told their key is wrong
      if (checked && 'code' in checked) return respond({ error: checked.code, message: checked.message }, checked.code === 'not_reached' || checked.code === 'not_working' ? 503 : 422);
      const made = await connectFromCatalog(user.id, key, checked && typeof secret === 'string' ? { secret: secret.trim(), checked } : {});
      if (!made) return respond({ error: NOT_FOUND }, 404);
      return respond({ id: made.id }, made.created ? 201 : 200);
    }
    const parsed = addLinkSchema.safeParse(body);
    if (!parsed.success) return respond({ error: unsendableIssueMessage(parsed.error.issues) ?? 'Invalid input data', details: z.treeifyError(parsed.error) }, 400);
    const { requestKey, ...input } = parsed.data;
    // A repeat of a request that already made the App answers with it at once: the link is not tried again (it may not answer the second time)
    const earlier = requestKey ? await madeByRequestKey(user.id, input, requestKey) : null;
    if (earlier) return respond({ id: earlier.id, name: earlier.name }, 200);
    if (body && typeof body === 'object' && (body as { check?: unknown }).check === true) {
      const failed = await checkLink({ serverUrl: input.serverUrl, authType: input.authType, authConfig: input.authConfig, headers: input.headers });
      if (failed) {
        // Another request with the same key may have made the App while this one was trying the address: that one is the answer (a key
        // used for a different App is still refused, 409)
        const made = requestKey ? await madeByRequestKey(user.id, input, requestKey) : null;
        if (made) return respond({ id: made.id, name: made.name }, 200);
        return respond({ error: failed.code, message: failed.message }, 422);
      }
    }
    const made = await connectByLink(user.id, input, requestKey);
    return respond({ id: made.id, name: made.name }, made.created ? 201 : 200);
  });
}
