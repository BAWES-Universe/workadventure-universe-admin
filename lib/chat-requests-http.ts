import { NextRequest } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { findAccount, FriendsError, type Account } from '@/lib/friends';
import { meOriginAllowed, meRespond } from '@/lib/me-route';

/** What the two routes about messages that ask to chat share: who may call, and how a refusal is told. */
export function chatRequestsRoute(methods: string) {
  return async (request: NextRequest, run: (me: Account) => Promise<unknown>) => {
    const respond = (body: unknown, status = 200) => meRespond(request, body, status, methods);
    if (!meOriginAllowed(request)) return respond({ error: 'Origin not allowed' }, 403);
    try {
      const user = await getSessionUser(request);
      if (!user) return respond({ error: 'Unauthorized' }, 401);
      // Someone without an account can't be answered.
      const me = await findAccount(user.uuid);
      if (!me) return respond({ error: 'Sign in to chat', code: 'sign_in_required' }, 403);
      return respond(await run(me));
    } catch (error) {
      if (error instanceof FriendsError) return respond({ error: error.code, code: error.code }, error.status);
      console.error('[Chat requests] Could not answer:', error);
      return respond({ error: 'Internal server error' }, 500);
    }
  };
}

export const chatRequestsPreflight = (request: NextRequest, methods: string) =>
  meRespond(request, {}, request.headers.get('origin') && meOriginAllowed(request) ? 204 : 403, methods);
