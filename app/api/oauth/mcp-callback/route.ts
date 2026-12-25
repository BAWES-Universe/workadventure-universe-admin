import { NextRequest, NextResponse } from 'next/server';
import { getOAuthCallbackBase } from '@/lib/oauth-callback';
import { parseStateToken } from '@/lib/mcp/oauth-complete';

export const runtime = 'nodejs';

/**
 * GET /api/oauth/mcp-callback
 *
 * OAuth 2.0 callback endpoint for MCP server connections. The provider sends the person back here with a code.
 *
 * Nothing is exchanged or saved here: the code goes on to the small return page of the window, which hands it to an open
 * page of the same site, and that page finishes it with the person's own session (POST /api/me/apps/sign-in/finish, which
 * takes it only from the person who started the sign-in). See lib/mcp/oauth-complete.ts.
 *
 * This endpoint is fully provider-agnostic — every MCP server config stores
 * its own authorizeUrl, tokenUrl, clientId, and clientSecret.
 *
 * Query params (from OAuth provider):
 *   code  — authorization code
 *   state — encrypted state token containing {botId, serverId, redirectUrl, codeVerifier}
 *   error — optional error from provider
 */
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const code = searchParams.get('code');
    const state = searchParams.get('state');
    const errorParam = searchParams.get('error');

    // Redirect to the popup callback page on the opener's origin.
    // The redirectUrl from the state token is the page that opened the popup
    // (e.g. universe.bawes.net for play, orbit.bawes.net for admin).
    // Using its origin ensures the callback page is same-origin with the opener,
    // so postMessage and window.close() work correctly.
    const callbackBase = getOAuthCallbackBase();
    if (!callbackBase) {
      return new NextResponse('ADMIN_API_URL environment variable is not configured', { status: 500 });
    }
    const adminBase = callbackBase;

    // Helper: build redirect to the OAuth popup callback page on the opener's origin
    const popupRedirect = (base: string, params: Record<string, string>): NextResponse => {
        return NextResponse.redirect(
            new URL('/oauth-popup-callback.html?' + new URLSearchParams(params).toString(), base)
        );
    };

    // Resolve the opener's origin — the page that opened the popup (play or admin domain)
    const getOpenerBase = (rd: string | undefined): string =>
      rd ? new URL(rd).origin : adminBase;

    // Handle provider-level error (user denied, etc.)
    // State token may not be parsed yet at this point, fall back to adminBase.
    if (errorParam) {
      console.error('[OAuthCallback] Provider error:', errorParam);
      let errorBase = adminBase;
      try {
        const partialState = parseStateToken(state);
        if (partialState?.redirectUrl) {
          errorBase = new URL(partialState.redirectUrl).origin;
        }
      } catch {
        // State isn't parseable — use adminBase fallback
      }
      return popupRedirect(errorBase, {
        oauth: 'error',
        message: errorParam,
      });
    }

    if (!code || !state) {
      return new NextResponse('Missing code or state parameter', { status: 400 });
    }

    // Decrypt state to get the redirect address and who started this
    const stateData = parseStateToken(state);
    if (!stateData) {
      return new NextResponse('Invalid state token', { status: 400 });
    }
    const { redirectUrl } = stateData;
    const openerBase = getOpenerBase(redirectUrl);

    // Nothing is exchanged or saved here: the person who started the sign-in finishes it with their own session
    // (lib/sign-in-return-client.ts). A sign-in that names no person can't be finished by anyone, so it is refused.
    if (!stateData.personId) {
      return popupRedirect(openerBase, { oauth: 'error', message: 'This sign-in can’t be finished. Start it again.' });
    }
    // The callback page on the opener's origin. That page is served by the Express server in the workadventure-universe
    // repo (for play-domain origins) and by this Next.js route handler (for admin-domain origins), so both MUST be
    // deployed together, the game first.
    return popupRedirect(openerBase, { oauth: 'finish', code, state });
  } catch (error) {
    console.error('[OAuthCallback] Error:', error);
    return new NextResponse('Internal server error', { status: 500 });
  }
}
