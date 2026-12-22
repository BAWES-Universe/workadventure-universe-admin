import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { adapterIsOn, getAdapter } from '@/lib/app-adapter';
import { readReadyMadeApps, readyMadeSettingsSchema, saveReadyMadeApps } from '@/lib/app-adapter/settings';
import { auditSetup } from '@/lib/provider-apps/setup';
import { markAsksReady } from '@/lib/provider-apps/asks';
import { reportFailure } from '@/lib/report-failure';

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
  // A sign-in setup for an App that needs no sign-in would make connecting it fail: refused, in plain words, before anything is saved
  const setting = Object.entries(parsed.data.apps).filter(([, app]) => app && typeof app.authConfigId === 'string' && app.authConfigId).map(([key]) => key);
  if (setting.length > 0) {
    const none = await prisma.providerApp.findMany({ where: { key: { in: setting }, connect: 'none' }, select: { key: true } });
    if (none.length > 0) return NextResponse.json({ error: 'no_setup_needed', message: 'This App needs no sign-in, so there is nothing to set up for it.', apps: none.map((row) => row.key) }, { status: 400 });
  }
  try {
    const apps = await saveReadyMadeApps(parsed.data, user.id);
    // A sign-in setup put in place, changed or cleared by hand: who did it is written down (the id of the setup is never a secret, and is not written either)
    for (const [key, app] of Object.entries(parsed.data.apps)) if (app === null || app.authConfigId !== undefined) await auditSetup(key, user.id, 'setup_changed');
    // A setup put in place by hand makes the App ready for everyone who asked for it, as "Save and test" does. Clearing one tells no one. The save
    // is done by now: a failure here never turns it into an error (the asks are marked when they are next read, lib/provider-apps/asks.ts).
    for (const [key, app] of Object.entries(parsed.data.apps)) {
      // Only a setup the provider says is on: an id typed wrong tells no one
      const on = app && typeof app.authConfigId === 'string' && app.authConfigId ? await getAdapter()?.authConfigIsOn?.(app.authConfigId).catch(() => false) : false;
      if (on) await markAsksReady(key).catch((error) => { console.error('[ReadyMade] Could not mark the asks ready:', error instanceof Error ? error.message : 'unknown'); reportFailure('api/admin/ready-made-apps', '[ReadyMade] Could not mark the asks ready', error); });
    }
    return NextResponse.json({ apps });
  } catch (error) {
    console.error('[ReadyMade] Could not save:', error);
    reportFailure('api/admin/ready-made-apps', '[ReadyMade] Could not save', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
