/**
 * What happens when an App sends a person back: the return address hands the code to the window that started the sign-in, and
 * that window finishes it with the person's own sign-in. Both steps here, answered as one, so a test reads how it ended.
 */
import { NextRequest, NextResponse } from 'next/server';
import { GET as returnAddress } from '@/app/api/oauth/mcp-callback/route';
import { POST as finish } from '@/app/api/me/apps/sign-in/finish/route';
import { parseStateToken } from '@/lib/mcp/oauth-complete';

/** `signInAs` puts that person's session in place, as the window that started the sign-in holds it. */
export async function returnAndFinish(request: NextRequest, signInAs: (userId: string) => void): Promise<NextResponse> {
  const back = await returnAddress(request);
  const location = back.headers.get('location');
  const page = location ? new URL(location) : null;
  if (page?.searchParams.get('oauth') !== 'finish') return back;
  const state = page.searchParams.get('state')!;
  signInAs(parseStateToken(state)!.personId!);
  const done = await finish(new NextRequest(new URL('/api/me/apps/sign-in/finish', request.url), { method: 'POST', body: JSON.stringify({ state, code: page.searchParams.get('code') }) }));
  const outcome = done.ok ? 'oauth=success' : `oauth=error&message=${((await done.json()) as { code?: string }).code}`;
  // A caller with no window asks by status; one with a window reads where it was sent
  return new NextResponse(null, { status: done.ok ? 307 : done.status, headers: { location: new URL(`/oauth-popup-callback.html?${outcome}`, page).toString() } });
}
