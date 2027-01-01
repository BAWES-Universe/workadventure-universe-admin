import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { ownOrigin, requestOrigin } from '@/lib/origin-policy';

export const PRIVATE = { 'Cache-Control': 'private, no-store' };

/** The super admin behind a change to the decision models, with the JSON they sent; or the refusal to answer with. */
export async function decisionChange(request: NextRequest): Promise<{ actorId: string; json: unknown } | NextResponse> {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });
  if (request.headers.has('origin') && requestOrigin(request) !== ownOrigin(request)) return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return NextResponse.json({ error: 'Invalid content type' }, { status: 415 });
  try {
    return { actorId: user.id, json: await request.json() };
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }
}
