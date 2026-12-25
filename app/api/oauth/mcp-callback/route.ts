import { managesConnection } from '@/lib/app-team-access';
import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { decryptApiKey, encryptApiKey } from '@/lib/encryption';
import { normalizeExpiresIn } from '@/lib/mcp/oauth-token';
import { addressFetch } from '@/lib/mcp/address-metadata';
import { assertApprovedAddress, verifyIssuerReply, HOLD } from '@/lib/mcp/address-consent';
import { getOAuthCallbackBase } from '@/lib/oauth-callback';
import { markToolReconnected } from '@/lib/tool-signin';
import { markConnectionReconnected, takeSignInNonce } from '@/lib/app-connections';

export const runtime = 'nodejs';

/** OAuth provider config stored in the MCP server's authConfig. */
interface OAuthConfig {
  addressId?: string;
  clientId: string;
  clientSecret?: string;
  authorizeUrl?: string;
  tokenUrl: string;
  scopes?: string;
  grantedScopes?: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
  /** Advertised scopes recorded at connection time (#187). */
  scopesSupported?: string[] | null;
  /** Set by the refresh path when a human must re-authorize (#187). */
  reconnectRequired?: { at: string; reason: string } | null;
  /** Where the app takes a sign-in back (RFC 7009), kept so Disconnect can use it (game #2001). */
  revocationUrl?: string;
}

/**
 * GET /api/oauth/mcp-callback
 *
 * OAuth 2.0 callback endpoint for MCP server connections.
 * Receives the authorization code from the provider, exchanges it for tokens
 * using the provider's token endpoint stored in the server's authConfig,
 * and saves the encrypted tokens.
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
      console.error('[OAuthCallback] Sign-in declined');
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
        message: 'sign_in_declined',
      });
    }

    if (!code || !state) {
      return new NextResponse('Missing code or state parameter', { status: 400 });
    }

    // Decrypt state to get botId, serverId, redirectUrl, codeVerifier
    const stateData = parseStateToken(state);
    if (!stateData) {
      return new NextResponse('Invalid state token', { status: 400 });
    }

    const { botId, serverId, redirectUrl, codeVerifier, redirectUri, resource, personId, connectionId, nonce } = stateData;
    // Which sign-in this is: the one that began last is the only one that may store its tokens (a state from before this has none, and is generation 0)
    const generation = typeof stateData.generation === 'number' ? stateData.generation : 0;
    const openerBase = getOpenerBase(redirectUrl);

    // Load the config that holds the OAuth provider settings: a person's connection (game #2001), or a bot's own server
    let server: { id: string; authType: string; authConfig: string | null; serverUrl: string; signInGeneration: number } | null;
    if (connectionId) {
      const connection = await prisma.appConnection.findUnique({
        where: { id: connectionId },
        select: { id: true, ownerId: true, universeId: true, authType: true, authConfig: true, serverUrl: true, signInGeneration: true },
      });
      // Only the person who owns it can sign it in, and a connection that is gone has nothing to sign in
      server = connection && connection.authType === 'oauth' && !!personId && (await managesConnection(personId, connection)) ? connection : null;
      // One ticket per sign-in: a replayed return, or the return of a sign-in that a newer one replaced, is refused before
      // the code is spent (check 38)
      if (server && !(await takeSignInNonce(server.id, nonce))) {
        console.error('[OAuthCallback] Stale or replayed sign-in return for a connection');
        if (redirectUrl) return popupRedirect(openerBase, { oauth: 'error', message: 'sign_in_expired' });
        return new NextResponse('This sign-in was already used or replaced. Start it again.', { status: 409 });
      }
    } else {
      const row = await prisma.botMcpServer.findUnique({
        where: { id: serverId },
        select: { id: true, botId: true, authType: true, authConfig: true, serverUrl: true, connectionId: true, signInGeneration: true },
      });
      // A grant never signs in on its own: its connection does (the start route sends it there)
      server = row && row.botId === botId && !row.connectionId ? row : null;
    }

    if (!server || server.authType !== 'oauth') {
      console.error('[OAuthCallback] Server not found or not OAuth type');
      if (redirectUrl) {
        return popupRedirect(openerBase, { oauth: 'error', message: 'server_not_found' });
      }
      return new NextResponse('Server configuration not found', { status: 404 });
    }

    // A newer sign-in began after this one: this return is stale, and its code is not spent
    if (server.signInGeneration !== generation) {
      console.error('[OAuthCallback] A newer sign-in began after this one');
      if (redirectUrl) return popupRedirect(openerBase, { oauth: 'error', message: 'sign_in_expired' });
      return new NextResponse('A newer sign-in was started after this one. Use that one.', { status: 409 });
    }

    // The resource for the token request comes from the state token, not from the row.
    // RFC 8707 requires the authorization request and the token request to name the same
    // resource, and the row's serverUrl is editable while the state lives (ten minutes):
    // re-reading it here is what let the two requests disagree (#188 review).
    //
    // When they disagree the authorization is no longer coherent: exchanging it would
    // store a token bound to the URL the flow was started for against a row that now
    // names a different server, i.e. a connection that reports success and then 401s.
    // Refuse it and ask for a fresh authorization instead.
    const tokenResource = resource;
    if (resource && resource !== server.serverUrl) {
      console.error('[OAuthCallback] serverUrl changed while the authorization was in flight');
      if (redirectUrl) {
        return popupRedirect(openerBase, { oauth: 'error', message: 'server_url_changed' });
      }
      return new NextResponse(
        'The MCP server URL changed while this authorization was in progress. Start the connection again.',
        { status: 409 }
      );
    }

    // Decrypt OAuth config to get client credentials and token endpoint
    let oauthConfig: OAuthConfig;
    try {
      const decrypted = decryptApiKey(server.authConfig!);
      oauthConfig = JSON.parse(decrypted) as OAuthConfig;
    } catch {
      console.error('[OAuthCallback] Failed to decrypt OAuth config');
      if (redirectUrl) {
        return popupRedirect(openerBase, { oauth: 'error', message: 'config_decrypt_failed' });
      }
      return new NextResponse('Failed to decrypt OAuth configuration', { status: 500 });
    }

    if (!oauthConfig.clientId || !oauthConfig.tokenUrl) {
      console.error('[OAuthCallback] Missing required OAuth config fields');
      if (redirectUrl) {
        return popupRedirect(openerBase, { oauth: 'error', message: 'missing_oauth_config' });
      }
      return new NextResponse('OAuth configuration missing required fields (clientId, tokenUrl)', { status: 400 });
    }

    try {
      const approval = await assertApprovedAddress(connectionId ? { connectionId } : { serverId }, server, { signingIn: true });
      verifyIssuerReply(new URL(request.url), approval, stateData);
    } catch {
      return redirectUrl ? popupRedirect(openerBase, { oauth: 'error', message: 'check_connection' }) : new NextResponse(HOLD, { status: 409 });
    }

    const tokenResponse = await exchangeCodeForTokens(
      oauthConfig.tokenUrl,
      code,
      oauthConfig.clientId,
      oauthConfig.clientSecret ?? null,
      redirectUri!,
      codeVerifier,
      tokenResource
    );

    if (!tokenResponse) {
      console.error('[OAuthCallback] Token exchange failed');
      if (redirectUrl) {
        return popupRedirect(openerBase, { oauth: 'error', message: 'token_exchange_failed' });
      }
      return new NextResponse('Token exchange failed', { status: 502 });
    }

    // Build updated OAuth config with tokens (preserve provider endpoints)
    const updatedOAuthConfig: OAuthConfig = {
      ...oauthConfig,
      clientId: oauthConfig.clientId,
      clientSecret: oauthConfig.clientSecret,
      scopes: oauthConfig.scopes || '',
      authorizeUrl: oauthConfig.authorizeUrl,
      tokenUrl: oauthConfig.tokenUrl,
      accessToken: tokenResponse.access_token,
      grantedScopes: tokenResponse.scope,
      refreshToken: tokenResponse.refresh_token || undefined,
      expiresAt: tokenResponse.expires_in ? Math.floor(Date.now() / 1000) + tokenResponse.expires_in : undefined,
      scopesSupported: oauthConfig.scopesSupported ?? undefined,
      revocationUrl: oauthConfig.revocationUrl,
      // A fresh authorization clears any previous reconnect-required verdict.
      reconnectRequired: undefined,
    };

    // Save only onto the connection this authorization was started for. The exchange
    // takes seconds, and in that window the row can change (#193 review):
    // - a token refresh or a settings save (scopes, say) that keeps the same server and
    //   authorization server: the new tokens are carried onto what the row holds now;
    // - the server URL, an endpoint or the client changed: these tokens are not that
    //   connection's, so nothing is written and the login reports the change.
    const stored = await storeAuthorizedTokens(!!connectionId, server.id, server.serverUrl, server.authConfig!, updatedOAuthConfig, generation);
    if (stored === 'busy') {
      // Every attempt lost to another write that kept this connection's settings: nothing
      // changed that invalidates the login, the row was just being written at the time.
      console.error('[OAuthCallback] Connection was being written concurrently; tokens not stored');
      if (redirectUrl) {
        return popupRedirect(openerBase, { oauth: 'error', message: 'connection_busy_try_again' });
      }
      return new NextResponse('This connection was being updated at the same time. Connect again.', {
        status: 409,
      });
    }
    if (stored === 'superseded') {
      // A newer sign-in began while this one was being exchanged: its tokens are the older ones and are not stored
      console.error('[OAuthCallback] A newer sign-in began while this one was in flight; tokens not stored');
      if (redirectUrl) return popupRedirect(openerBase, { oauth: 'error', message: 'sign_in_expired' });
      return new NextResponse('A newer sign-in was started after this one. Use that one.', { status: 409 });
    }
    if (stored === 'changed') {
      console.error('[OAuthCallback] Connection changed while the authorization was in flight');
      if (redirectUrl) {
        return popupRedirect(openerBase, { oauth: 'error', message: 'connection_changed' });
      }
      return new NextResponse(
        'This connection was changed while the authorization was in progress. Start the connection again.',
        { status: 409 }
      );
    }

    console.log(`[OAuthCallback] Tokens stored for ${connectionId ? `connection ${connectionId}` : `server ${serverId} (bot ${botId})`}`);

    // A fresh sign-in: remember who made it and clear a lost one at once (game #1819). A connection's clears for every Brick.
    if (connectionId) await markConnectionReconnected(connectionId, personId ?? null);
    else await markToolReconnected(serverId, personId ?? null);

    // Redirect to the popup callback page on the opener's origin.
    // This ensures the popup navigates to the same origin as the page that
    // opened it (universe.bawes.net or orbit.bawes.net), so postMessage
    // and window.close() work reliably.
    // NOTE: The callback route at /oauth-popup-callback is served by the
    // Express server in the workadventure-universe repo (for play-domain
    // origins) and by this Next.js route handler (for admin-domain origins).
    // Both routes MUST be deployed together.
    return popupRedirect(openerBase, { oauth: 'success' });
  } catch (error) {
    console.error('[OAuthCallback] Error:', error);
    return new NextResponse('Internal server error', { status: 500 });
  }
}

const STORE_ATTEMPTS = 3;

/**
 * Write a fresh authorization's tokens, guarded on the row still being the connection
 * the authorization was started for. `changed` when it no longer is; `busy` when every
 * attempt lost to writes that kept it the same connection, so connecting again works.
 */
async function storeAuthorizedTokens(
  onConnection: boolean,
  serverId: string,
  serverUrl: string,
  expectedAuthConfig: string,
  authorized: OAuthConfig,
  generation: number
): Promise<'stored' | 'changed' | 'busy' | 'superseded'> {
  let expected = expectedAuthConfig;
  let toStore = authorized;
  for (let attempt = 0; attempt < STORE_ATTEMPTS; attempt += 1) {
    // Only while this is still the newest sign-in: the generation is part of the guard
    const where = { id: serverId, serverUrl, authConfig: expected, signInGeneration: generation };
    const data = { authConfig: encryptApiKey(JSON.stringify(toStore)) };
    const result = onConnection ? await prisma.appConnection.updateMany({ where, data }) : await prisma.botMcpServer.updateMany({ where, data });
    if (result.count === 1) return 'stored';

    const select = { authType: true, authConfig: true, serverUrl: true, signInGeneration: true } as const;
    const row = onConnection
      ? await prisma.appConnection.findUnique({ where: { id: serverId }, select })
      : await prisma.botMcpServer.findUnique({ where: { id: serverId }, select });
    if (!row || row.authType !== 'oauth' || !row.authConfig || row.serverUrl !== serverUrl) return 'changed';
    // A newer sign-in began: this one's tokens are the older ones, whatever else the row holds
    if (row.signInGeneration !== generation) return 'superseded';
    let current: OAuthConfig;
    try {
      current = JSON.parse(decryptApiKey(row.authConfig)) as OAuthConfig;
    } catch {
      return 'changed';
    }
    const sameIssuer =
      current.addressId === authorized.addressId &&
      (current.tokenUrl ?? null) === (authorized.tokenUrl ?? null) &&
      (current.authorizeUrl ?? null) === (authorized.authorizeUrl ?? null) &&
      (current.clientId ?? null) === (authorized.clientId ?? null);
    if (!sameIssuer) return 'changed';

    expected = row.authConfig;
    toStore = {
      ...current,
      accessToken: authorized.accessToken,
      grantedScopes: authorized.grantedScopes,
      refreshToken: authorized.refreshToken,
      expiresAt: authorized.expiresAt,
      reconnectRequired: undefined,
    };
  }
  return 'busy';
}

/**
 * Parse the encrypted state token.
 * Checks the `exp` claim (epoch seconds) and returns null if expired.
 */
function parseStateToken(state: string | null): { addressId?: string; botId: string; serverId: string; redirectUrl: string; codeVerifier?: string; redirectUri?: string; resource?: string; personId?: string; connectionId?: string; nonce?: string; generation?: number } | null {
  if (!state) return null;
  try {
    const decrypted = decryptApiKey(state);
    const parsed = JSON.parse(decrypted);
    // Enforce state token freshness — reject if expired
    if (!Number.isFinite(parsed.exp) || Date.now() > parsed.exp * 1000) {
      console.error('[OAuthCallback] State token expired');
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Exchange an authorization code for tokens at the provider's token endpoint.
 *
 * `resource` is the RFC 8707 resource indicator (the MCP server's canonical URI,
 * taken verbatim from the stored serverUrl). MCP clients MUST send it on the token
 * request as well as the authorization request; authorization servers that bind
 * the access token's audience to it will otherwise issue a token that the MCP
 * server rejects with 401 invalid_token (#185).
 */
async function exchangeCodeForTokens(
  tokenEndpoint: string,
  code: string,
  clientId: string,
  clientSecret: string | null,
  redirectUri: string,
  codeVerifier?: string,
  resource?: string
): Promise<{ access_token: string; scope?: string; refresh_token?: string; expires_in?: number } | null> {
  try {
    const body = new URLSearchParams();
    body.set('grant_type', 'authorization_code');
    body.set('code', code);
    body.set('client_id', clientId);
    // clientSecret is optional — public OAuth clients (PKCE) have no secret
    // Only send it if present; omitting it signals a public client per RFC 6749 §2.1
    if (clientSecret != null) {
      body.set('client_secret', clientSecret);
    }
    body.set('redirect_uri', redirectUri);
    if (codeVerifier) {
      body.set('code_verifier', codeVerifier);
    }
    if (resource) {
      body.set('resource', resource);
    }

    const response = await addressFetch(tokenEndpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Accept': 'application/json',
      },
      body: body.toString(),
      signal: AbortSignal.timeout(15000),
    });

    if (response.status !== 200) return null;
    const data = await response.json();

    if (data.error || typeof data.access_token !== 'string' || !data.access_token.trim()
      || (data.refresh_token !== undefined && typeof data.refresh_token !== 'string')) {
      console.error('[OAuthCallback] Token exchange response missing access_token');
      return null;
    }

    return {
      access_token: data.access_token,
      scope: typeof data.scope === 'string' ? data.scope : undefined,
      refresh_token: data.refresh_token,
      // Normalized here, at the boundary: a numeric string would otherwise be concatenated
      // onto the epoch second below and store a nonsense expiry (#190 review).
      expires_in: normalizeExpiresIn(data.expires_in),
    };
  } catch {
    console.error('[OAuthCallback] Token exchange did not complete');
    return null;
  }
}
