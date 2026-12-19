import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { sharedPagePolicy } from '@/lib/shared-page-policy';
import { isMobileOrigin } from '@/app/api/auth/redirect-uri';

/** Admin pages are a non-sensitive client shell. Authentication is enforced by
 * every data API with an opaque Authorization credential. This is intentional:
 * third-party cookies are unavailable in several supported iframe browsers. */
export function middleware(request: NextRequest) {
  const response = NextResponse.next();
  response.headers.set('Referrer-Policy', 'no-referrer');
  response.headers.set('X-Content-Type-Options', 'nosniff');
  // The shared page's policy names the artifacts' address, which only the running server knows (see sharedPagePolicy)
  if (request.nextUrl.pathname.startsWith('/a/')) {
    response.headers.set('Content-Security-Policy', sharedPagePolicy());
  }

  const origin = request.headers.get('origin')?.trim();
  const userAgent = request.headers.get('user-agent');
  const isMobileAuthExchangeRoute =
    request.nextUrl.pathname === '/api/auth/login' ||
    request.nextUrl.pathname === '/api/auth/session';
  if (origin && isMobileOrigin(origin, userAgent) && isMobileAuthExchangeRoute) {
    response.headers.set('Access-Control-Allow-Origin', origin);
    response.headers.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
    response.headers.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    response.headers.set('Vary', 'Origin');
  }

  // Never let old credential-bearing URLs become valid again.
  if (request.nextUrl.pathname.startsWith('/admin') &&
      (request.nextUrl.searchParams.has('_token') || request.nextUrl.searchParams.has('_session') || request.nextUrl.searchParams.has('accessToken'))) {
    const cleanUrl = request.nextUrl.clone();
    cleanUrl.searchParams.delete('_token');
    cleanUrl.searchParams.delete('_session');
    cleanUrl.searchParams.delete('accessToken');
    return NextResponse.redirect(cleanUrl);
  }
  return response;
}

export const config = {
  // Not the artifact routes: they are called by servers, never a browser, and a song or video sent to them (#1510) is
  // larger than the body Next lets through a middleware (10 MB, cut off past that). Not a private artifact's files
  // either (/af, game #1994): that route sets every header itself, and its address is kept out of everything it can be.
  // Nor the git relay (/api/git, game #2041): git sends a push of up to 200 MB to it, and only git calls it.
  matcher: ['/((?!_next/static|_next/image|favicon.ico|api/artifacts(?:/|$)|api/git(?:/|$)|af/|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)'],
};
