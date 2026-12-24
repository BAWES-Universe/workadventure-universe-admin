import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { adapterIsOn } from '@/lib/app-adapter';
import { isAppKey } from '@/lib/provider-apps/key';
import { SetupError, saveSetup, setupInfo } from '@/lib/provider-apps/setup';
import { reportFailure } from '@/lib/report-failure';

export const runtime = 'nodejs';

type Params = { params: Promise<{ key: string }> };

async function superAdmin(request: NextRequest) {
  const user = await getSessionUser(request);
  return user && isSuperAdmin(user.email) ? user : null;
}
const refused = () => NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });
const off = () => NextResponse.json({ error: 'Not found' }, { status: 404 });
const quiet = (response: NextResponse) => {
  response.headers.set('Cache-Control', 'no-store');
  return response;
};

/**
 * GET /api/admin/provider-apps/:key/setup - what the setup needs: the App's name, the address to register at its developer page (the
 * provider's own, never an Orbit address; null when it does not say), whether it can be set up here, and whether it already is.
 */
export async function GET(request: NextRequest, { params }: Params) {
  if (!(await superAdmin(request))) return refused();
  if (!adapterIsOn()) return off();
  const { key } = await params;
  const info = isAppKey(key) ? await setupInfo(key) : null;
  return quiet(info ? NextResponse.json(info) : off());
}

/**
 * POST /api/admin/provider-apps/:key/setup { clientId, clientSecret, extra? } (`extra`: { [name]: value } for what `extraFields` of the GET lists) - "Save and test". The secret goes to the provider and nowhere else: it
 * is never saved, returned, logged or written to the audit. Answers { ok: true, readyFor } (how many people who asked are now told; `readyPending: true` when the setup is saved but they could not be marked yet: they are marked when the asks are next read).
 */
export async function POST(request: NextRequest, { params }: Params) {
  const user = await superAdmin(request);
  if (!user) return refused();
  if (!adapterIsOn()) return off();
  const { key } = await params;
  if (!isAppKey(key)) return off();
  const body = (await request.json().catch(() => null)) as { clientId?: unknown; clientSecret?: unknown; extra?: unknown } | null;
  if (!body || typeof body !== 'object') return quiet(NextResponse.json({ error: 'Invalid input data' }, { status: 400 }));
  try {
    const done = await saveSetup({ key, clientId: body.clientId, clientSecret: body.clientSecret, extra: body.extra, userId: user.id });
    return quiet(NextResponse.json({ ok: true, readyFor: done.readyFor, ...(done.readyPending ? { readyPending: true } : {}) }));
  } catch (error) {
    if (error instanceof SetupError) {
      const words: Record<SetupError['code'], [number, string]> = {
        not_found: [404, 'Not found'],
        invalid: [400, 'Fill in everything this App asks for.'],
        not_possible: [409, 'This App cannot be set up here.'],
        refused: [422, 'The App’s sign-in did not accept those. Check the client ID and secret and try again.'],
        not_working: [422, 'The setup was made but did not turn on, so it was removed. Try again.'],
        unavailable: [503, 'Could not reach the App’s provider right now. Try again in a moment.'],
        off: [404, 'Not found'],
      };
      const [status, message] = words[error.code];
      return quiet(NextResponse.json({ error: error.code, message }, { status }));
    }
    console.error('[AppSetup] Could not save the setup:', error instanceof Error ? error.message : 'unknown');
    reportFailure('api/admin/provider-apps/[key]/setup', '[AppSetup] Could not save the setup', error);
    return quiet(NextResponse.json({ error: 'Internal server error' }, { status: 500 }));
  }
}
