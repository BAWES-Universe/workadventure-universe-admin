import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { adapterIsOn } from '@/lib/app-adapter';
import { readReadyMadeApps, readyMadeSettingsSchema, saveReadyMadeApps } from '@/lib/app-adapter/settings';
import { auditSetup } from '@/lib/provider-apps/setup';

export const runtime = 'nodejs';

async function superAdmin(request: NextRequest) {
  const user = await getSessionUser(request);
  return user && isSuperAdmin(user.email) ? user : null;
}
const refused = () => NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });
const off = () => NextResponse.json({ error: 'Not found' }, { status: 404 });

/** GET /api/admin/ready-made-apps - the Apps a super admin changed or added (name, off, sign-in setup id); every other App is on the provider's list (lib/provider-apps). 404 while the adapter is off. */
export async function GET(request: NextRequest) {
  const user = await superAdmin(request);
  if (!user) return refused();
  if (!adapterIsOn()) return off();
  return NextResponse.json({ apps: await readReadyMadeApps() });
}

/** PUT /api/admin/ready-made-apps { apps: { [key]: { name?, authConfigId? (null clears it), enabled? } | null } } - changes what is set by hand (only the fields named change) (add, rename, turn off, own sign-in setup); never required. 404 while the adapter is off. */
export async function PUT(request: NextRequest) {
  const user = await superAdmin(request);
  if (!user) return refused();
  if (!adapterIsOn()) return off();
  const parsed = readyMadeSettingsSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'Invalid input data', details: z.treeifyError(parsed.error) }, { status: 400 });
  try {
    const apps = await saveReadyMadeApps(parsed.data, user.id);
    // A sign-in setup put in place, changed or cleared by hand: who did it is written down (the id of the setup is never a secret, and is not written either)
    for (const [key, app] of Object.entries(parsed.data.apps)) if (app === null || app.authConfigId !== undefined) await auditSetup(key, user.id, 'setup_changed');
    return NextResponse.json({ apps });
  } catch (error) {
    console.error('[ReadyMade] Could not save:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
