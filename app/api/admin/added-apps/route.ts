import { NextRequest, NextResponse } from 'next/server';
import { addApp, addSchema, listAddedApps } from '@/lib/added-apps/admin';
import { superAdminRoute } from '@/lib/added-apps/route';

export const runtime = 'nodejs';

/** GET /api/admin/added-apps - the Apps added from Orbit. Never a key: only whether there is one. */
export async function GET(request: NextRequest) {
  return superAdminRoute(request, 'listing', async () => NextResponse.json({ apps: await listAddedApps() }));
}

/**
 * POST /api/admin/added-apps { name, company?, blurb, serverUrl, access: signin | own_key | universe, key?, prices?, clientId?, clientSecret? }
 * adds an App for everyone. 422 with `error` in plain words when the address, the key or the prices don't work.
 */
export async function POST(request: NextRequest) {
  return superAdminRoute(request, 'adding', async () => {
    const parsed = addSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Check what you typed and try again.' }, { status: 400 });
    const outcome = await addApp(parsed.data);
    if (outcome.status === 'saved') return NextResponse.json({ app: outcome.app }, { status: 201 });
    return outcome.status === 'gone' ? NextResponse.json({ error: 'App not found' }, { status: 404 }) : NextResponse.json({ error: outcome.message }, { status: outcome.status === 'conflict' ? 409 : 422 });
  });
}
