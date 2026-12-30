import { NextRequest, NextResponse } from 'next/server';
import { ownOrigin, requestOrigin } from '@/lib/origin-policy';

/** The account's own routes answer Orbit's own pages only, never cached. */
export function fromOrbit(request: NextRequest): boolean {
  return !request.headers.get('origin') || requestOrigin(request) === ownOrigin(request);
}

export function reply(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

export async function readBody(request: NextRequest): Promise<Record<string, unknown>> {
  const body: unknown = await request.json().catch(() => null);
  return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}

/** The person has to sign in again for this step, and has not (or did so too long ago). */
export const SIGN_IN_AGAIN = { error: 'Sign in again first.', code: 'sign_in_again' };
