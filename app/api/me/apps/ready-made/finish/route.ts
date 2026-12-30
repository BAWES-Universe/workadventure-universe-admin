import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { NOT_FOUND } from '@/lib/app-connections';
import { getAdapter, AdapterError } from '@/lib/app-adapter';
import { confirmReadyMade } from '@/lib/app-adapter/confirm';
import { appsRoute, preflight } from '@/lib/me-apps-route';

export const runtime = 'nodejs';

const METHODS = 'POST, OPTIONS';

export async function OPTIONS(request: NextRequest) {
  return preflight(request, METHODS);
}

/**
 * POST /api/me/apps/ready-made/finish { sessionUri } - finishes a ready-made App's sign-in that the provider holds until we say
 * who is signed in. The person is the one whose session this is, never one named in the request. 404 for a sign-in that is not this person's, used or run out, or one with no
 * connection here (every sign-in is started by Connect, which saves its connection): that account is removed at the provider.
 */
export async function POST(request: NextRequest) {
  return appsRoute(request, METHODS, 'finishing a ready-made sign-in', async (user, respond) => {
    const adapter = getAdapter();
    if (!adapter?.completeAuth) return respond({ error: NOT_FOUND }, 404);
    const body = (await request.json().catch(() => null)) as { sessionUri?: unknown } | null;
    const sessionUri = body?.sessionUri;
    if (typeof sessionUri !== 'string' || !sessionUri || sessionUri.length > 2_000) return respond({ error: 'Invalid input data' }, 400);
    let providerAccountId: string | null;
    try {
      ({ providerAccountId } = await adapter.completeAuth({ person: user.id, sessionUri }));
    } catch (error) {
      // The provider turned it down: not this person's sign-in, or no longer there. Anything else is a failure of ours or its own
      if (error instanceof AdapterError && (error.status === 400 || error.status === 404)) return respond({ error: NOT_FOUND }, 404);
      throw error;
    }
    const connection = providerAccountId ? await prisma.appConnection.findFirst({ where: { ownerId: user.id, providerAccountId } }) : null;
    if (!connection) {
      // Started some other way, or replaced by a newer sign-in: nothing here would ever use the account, so it is not left there
      if (providerAccountId) await adapter.dropConnectedAccount?.(providerAccountId);
      return respond({ error: NOT_FOUND }, 404);
    }
    await confirmReadyMade(connection);
    return respond({ id: connection.id });
  });
}
