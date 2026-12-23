import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { checkContactLimits } from '@/lib/contact-limit-values';
import { getContactLimits, saveContactLimits } from '@/lib/contact-limits';
import { isSuperAdmin } from '@/lib/super-admin';

export const runtime = 'nodejs';

const refused = () => NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });

/** GET /api/admin/contact-limits - the limits on writing to people you don't know, as they stand. */
export async function GET(request: NextRequest) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return refused();
  return NextResponse.json({ limits: await getContactLimits() });
}

/**
 * PATCH /api/admin/contact-limits { bigUniverse?, requestsWaiting?, asksPerPerson?, requestCharacters? } - changes only the
 * values it names. `bigUniverse: null` takes the size away. Answers with all of them as saved, or 400 with the line that
 * says why not.
 */
export async function PATCH(request: NextRequest) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return refused();
  const checked = checkContactLimits(await request.json().catch(() => undefined));
  if (!checked.ok) return NextResponse.json({ error: checked.error }, { status: 400 });
  try {
    return NextResponse.json({ limits: await saveContactLimits(checked.value, user.id) });
  } catch (error) {
    console.error('[ContactLimits] Could not save the limits:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
