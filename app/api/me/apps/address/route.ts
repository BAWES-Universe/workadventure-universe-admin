import { NextRequest } from 'next/server';
import { appsRoute, preflight } from '@/lib/me-apps-route';
import { actionSchema, addressAction, addressRepairs } from '@/lib/mcp/address-actions';
import { AddressProblem, HOLD } from '@/lib/mcp/address-consent';
import { AppsFull } from '@/lib/bot-limits';
import { ownOrigin } from '@/lib/origin-policy';

export const runtime = 'nodejs';
const METHODS = 'GET, POST, OPTIONS';

export const OPTIONS = (request: NextRequest) => preflight(request, METHODS);

export async function GET(request: NextRequest) {
  return appsRoute(request, METHODS, 'listing App address checks', async ({ id }, respond) => {
    const game = new URL(request.url).searchParams.get('gameOrigin');
    const allowed = [ownOrigin(request), ...(process.env.CORS_ALLOWED_ORIGINS ?? '').split(',').filter(Boolean)];
    return respond({ repairs: await addressRepairs(id), gameOrigin: game && allowed.includes(game) ? game : null });
  });
}

export async function POST(request: NextRequest) {
  return appsRoute(request, METHODS, 'checking an App address', async ({ id }, respond) => {
    if (request.headers.get('origin') !== ownOrigin(request) || !request.headers.get('content-type')?.startsWith('application/json')) {
      return respond({ error: 'Open the connection card in Apps.' }, 403);
    }
    const parsed = actionSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return respond({ error: 'Check the name, address and sign-in details.' }, 400);
    try {
      return respond(await addressAction(id, parsed.data));
    } catch (error) {
      return respond({ error: error instanceof AddressProblem || error instanceof AppsFull ? error.message : HOLD }, 409);
    }
  });
}
