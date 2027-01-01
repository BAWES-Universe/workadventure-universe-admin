import { managesConnection } from '@/lib/app-team-access';
import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { decryptApiKey, encryptApiKey } from '@/lib/encryption';
import { addClientAuth, movingTo, normalizeExpiresIn, setupForSignIn } from '@/lib/mcp/oauth-token';
import { movedSignInAddress } from '@/lib/app-own-sign-in';
import { checkOutboundUrl, pinnedFetch } from '@/lib/mcp/outbound-guard';
import { issuerTokenAddress } from '@/lib/mcp/oauth-discovery';
import { getOAuthCallbackBase } from '@/lib/oauth-callback';
import { markToolReconnected } from '@/lib/tool-signin';
import { markConnectionReconnected, takeSignInNonce } from '@/lib/app-connections';
import { tellCodesEnded } from '@/lib/app-codes-ended';
import { sameSite } from '@/lib/mcp/sites';
import { postToTokenEndpoint } from '@/lib/mcp/token-request';

export const runtime = 'nodejs';

/** OAuth provider config stored in the MCP server's authConfig. */
interface OAuthConfig {
  clientId: string;
  clientSecret?: string;
  authorizeUrl?: string;
  tokenUrl: string;
  scopes?: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
  /** Advertised scopes recorded at connection time (#187). */
  scopesSupported?: string[] | null;
  /** Set by the refresh path when a human must re-authorize (#187). */
  reconnectRequired?: { at: string; reason: string } | null;
  /** Where the app takes a sign-in back (RFC 7009), kept so Disconnect can use it (game #2001). */
  revocationUrl?: string;
  revocationAuthMethod?: string;
  /** Who the sign-in said it is when it was looked up (RFC 8414). */
  issuer?: string | null;
  /** Set when the App takes the client's secret only as a Basic header. */
  tokenAuthMethod?: string | null;
  /** A changed setup this sign-in is made with, while the tokens stored beside it belong to the one around it (lib/app-own-sign-in.ts). */
  next?: unknown;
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
    let server: { id: string; authType: string; authConfig: string | null; serverUrl: string; signInGeneration: number; catalogKey?: string | null } | null;
    if (connectionId) {
      const connection = await prisma.appConnection.findUnique({
        where: { id: connectionId },
        select: { id: true, ownerId: true, universeId: true, authType: true, authConfig: true, serverUrl: true, signInGeneration: true, catalogKey: true },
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
    // re-reading it here is what let the two requests disagree (#188 review). An absent
    // resource means a state token minted before it was stored, where the row is still
    // the only value available.
    //
    // When they disagree the authorization is no longer coherent: exchanging it would
    // store a token bound to the URL the flow was started for against a row that now
    // names a different server, i.e. a connection that reports success and then 401s.
    // Refuse it and ask for a fresh authorization instead.
    // An App that moved its address: the sign-in was made for the new one, and the row moves there with its tokens
    const movedTo = await movedSignInAddress(server);
    const signInServer = movedTo ?? server.serverUrl;
    const tokenResource = resource ?? signInServer ?? undefined;
    if (resource && resource !== signInServer) {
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
      oauthConfig = setupForSignIn(JSON.parse(decrypted) as OAuthConfig);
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

    // RFC 9207: a return that names its issuer must name exactly the one kept for this sign-in. With none kept (typed in by hand, or set
    // up before it was), the named one is taken when it is of the token address's site, or its own page names that address, or it has no
    // page and is of the site the person was sent to.
    const from = searchParams.get('iss');
    const belongs = async (issuer: string): Promise<boolean> => {
      if (sameSite(issuer, oauthConfig.tokenUrl)) return true;
      if (!issuer.startsWith('https://')) return false;
      const page = await issuerTokenAddress(issuer, oauthConfig.tokenUrl, (url, init) => pinnedFetch(url, init));
      return page === 'same' || (page === 'none' && !!oauthConfig.authorizeUrl && sameSite(issuer, oauthConfig.authorizeUrl));
    };
    if (from && (oauthConfig.issuer ? from !== oauthConfig.issuer : !(await belongs(from)))) {
      console.error('[OAuthCallback] The return came from another sign-in than the one set up');
      if (redirectUrl) return popupRedirect(openerBase, { oauth: 'error', message: 'sign_in_mismatch' });
      return new NextResponse('This sign-in did not match its setup, so it was not completed.', { status: 400 });
    }

    // Validate tokenUrl is a proper, absolute URL
    let parsedTokenUrl: URL;
    try {
      parsedTokenUrl = new URL(oauthConfig.tokenUrl);
    } catch {
      console.error('[OAuthCallback] Invalid tokenUrl in authConfig:', oauthConfig.tokenUrl);
      if (redirectUrl) {
        return popupRedirect(openerBase, { oauth: 'error', message: 'invalid_token_url' });
      }
      return new NextResponse('Invalid tokenUrl in authConfig — must be a valid, absolute URL', { status: 400 });
    }

    // SSRF protection: reject tokenUrl pointing to internal/private hosts
    if (!isExternalUrl(parsedTokenUrl)) {
      console.error('[OAuthCallback] SSRF blocked — tokenUrl resolves to an internal/private address:', oauthConfig.tokenUrl);
      if (redirectUrl) {
        return popupRedirect(openerBase, { oauth: 'error', message: 'ssrf_blocked' });
      }
      return new NextResponse('Token exchange target is an internal/private address — SSRF blocked', { status: 400 });
    }

    // Same destination check as the connection test, including DNS resolution: the
    // hostname check above cannot see a public name that resolves to a private address,
    // and this request carries the authorization code and the client secret.
    const tokenDestination = await checkOutboundUrl(oauthConfig.tokenUrl);
    if (!tokenDestination.allowed) {
      console.error('[OAuthCallback] SSRF blocked — tokenUrl failed the destination check:', tokenDestination.error);
      if (redirectUrl) {
        return popupRedirect(openerBase, { oauth: 'error', message: 'ssrf_blocked' });
      }
      return new NextResponse('Token exchange target is an internal/private address — SSRF blocked', { status: 400 });
    }

    // Exchange authorization code for tokens at the provider's token endpoint.
    // Use the redirectUri from the state token — it matches the one used in the
    // authorization request, which is required by RFC 6749 §4.1.3.
    // with state tokens created before redirectUri was stored.
    const tokenExchangeRedirectUri = redirectUri || `${adminBase}/api/oauth/mcp-callback`;
    const tokenResponse = await exchangeCodeForTokens(
      oauthConfig.tokenUrl,
      code,
      oauthConfig.clientId,
      oauthConfig.clientSecret ?? null,
      tokenExchangeRedirectUri,
      codeVerifier,
      tokenResource,
      oauthConfig.tokenAuthMethod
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
      clientId: oauthConfig.clientId,
      clientSecret: oauthConfig.clientSecret,
      tokenAuthMethod: oauthConfig.tokenAuthMethod,
      scopes: oauthConfig.scopes || '',
      authorizeUrl: oauthConfig.authorizeUrl,
      tokenUrl: oauthConfig.tokenUrl,
      accessToken: tokenResponse.access_token,
      refreshToken: tokenResponse.refresh_token || undefined,
      expiresAt: tokenResponse.expires_in ? Math.floor(Date.now() / 1000) + tokenResponse.expires_in : undefined,
      scopesSupported: oauthConfig.scopesSupported ?? undefined,
      revocationUrl: oauthConfig.revocationUrl,
      revocationAuthMethod: oauthConfig.revocationAuthMethod,
      // Kept, so that the next sign-in on this connection is checked too
      issuer: oauthConfig.issuer,
      // A fresh authorization clears any previous reconnect-required verdict.
      reconnectRequired: undefined,
    };

    // Save only onto the connection this authorization was started for. The exchange
    // takes seconds, and in that window the row can change (#193 review):
    // - a token refresh or a settings save (scopes, say) that keeps the same server and
    //   authorization server: the new tokens are carried onto what the row holds now;
    // - the server URL, an endpoint or the client changed: these tokens are not that
    //   connection's, so nothing is written and the login reports the change.
    const stored = await storeAuthorizedTokens(!!connectionId, server.id, server.serverUrl, server.authConfig!, updatedOAuthConfig, generation, movedTo);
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
  generation: number,
  movedTo: string | null
): Promise<'stored' | 'changed' | 'busy' | 'superseded'> {
  let expected = expectedAuthConfig;
  let toStore = authorized;
  for (let attempt = 0; attempt < STORE_ATTEMPTS; attempt += 1) {
    // Only while this is still the newest sign-in: the generation is part of the guard
    const where = { id: serverId, serverUrl, authConfig: expected, signInGeneration: generation };
    const data = { authConfig: encryptApiKey(JSON.stringify(toStore)), ...(movedTo ? { serverUrl: movedTo } : {}) };
    const result = onConnection ? await prisma.appConnection.updateMany({ where, data }) : await prisma.botMcpServer.updateMany({ where, data });
    if (result.count === 1) return 'stored';

    const select = { authType: true, authConfig: true, serverUrl: true, signInGeneration: true } as const;
    const row = onConnection
      ? await prisma.appConnection.findUnique({ where: { id: serverId }, select })
      : await prisma.botMcpServer.findUnique({ where: { id: serverId }, select });
    if (!row || row.authType !== 'oauth' || !row.authConfig || row.serverUrl !== serverUrl) return 'changed';
    // A newer sign-in began: this one's tokens are the older ones, whatever else the row holds
    if (row.signInGeneration !== generation) return 'superseded';
    let kept: OAuthConfig & { next?: unknown };
    let current: OAuthConfig;
    try {
      kept = JSON.parse(decryptApiKey(row.authConfig)) as OAuthConfig;
      current = setupForSignIn(kept);
    } catch {
      return 'changed';
    }
    const sameIssuer =
      (current.issuer ?? null) === (authorized.issuer ?? null) &&
      (current.tokenUrl ?? null) === (authorized.tokenUrl ?? null) &&
      (current.authorizeUrl ?? null) === (authorized.authorizeUrl ?? null) &&
      (current.clientId ?? null) === (authorized.clientId ?? null) &&
      movingTo(kept) === movedTo;
    if (!sameIssuer) return 'changed';
    // Said by the row from here on, not by its settings
    if (movedTo) delete (current as { serverUrl?: string }).serverUrl;

    expected = row.authConfig;
    toStore = {
      ...current,
      accessToken: authorized.accessToken,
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
function parseStateToken(state: string | null): { botId: string; serverId: string; redirectUrl: string; codeVerifier?: string; redirectUri?: string; resource?: string; personId?: string; connectionId?: string; nonce?: string; generation?: number } | null {
  if (!state) return null;
  try {
    const decrypted = decryptApiKey(state);
    const parsed = JSON.parse(decrypted);
    // Enforce state token freshness — reject if expired
    if (parsed.exp && Date.now() > parsed.exp * 1000) {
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
  resource?: string,
  tokenAuthMethod?: string | null
): Promise<{ access_token: string; refresh_token?: string; expires_in?: number } | null> {
  try {
    const body = new URLSearchParams();
    body.set('grant_type', 'authorization_code');
    body.set('code', code);
    // clientSecret is optional — public OAuth clients (PKCE) have no secret
    // Only send it if present; omitting it signals a public client per RFC 6749 §2.1
    const clientHeaders = addClientAuth(body, { clientId, clientSecret, tokenAuthMethod });
    body.set('redirect_uri', redirectUri);
    if (codeVerifier) {
      body.set('code_verifier', codeVerifier);
    }
    if (resource) {
      body.set('resource', resource);
    }

    const response = await postToTokenEndpoint(tokenEndpoint, body, {
      headers: clientHeaders,
      // A redirect would carry the code and client secret to a destination the
      // destination check never saw (a 307/308 re-sends the body), so it fails the
      // exchange instead (#193 review).
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      console.error(`[OAuthCallback] Token exchange HTTP ${response.status}: ${errorText}`);
      // The App no longer accepts the client itself: for codes a super admin typed in, they are told (once)
      if (/"error"\s*:\s*"invalid_client"/.test(errorText)) await tellCodesEnded({ clientId, clientSecret, tokenUrl: tokenEndpoint });
      return null;
    }

    const data = await response.json();

    if (data.error) {
      console.error(`[OAuthCallback] Token exchange error: ${data.error} — ${data.error_description || ''}`);
      return null;
    }

    if (!data.access_token) {
      console.error('[OAuthCallback] Token exchange response missing access_token');
      return null;
    }

    return {
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      // Normalized here, at the boundary: a numeric string would otherwise be concatenated
      // onto the epoch second below and store a nonsense expiry (#190 review).
      expires_in: normalizeExpiresIn(data.expires_in),
    };
  } catch (error) {
    console.error('[OAuthCallback] Token exchange fetch failed:', error);
    return null;
  }
}

/**
 * SSRF protection: check that a URL host is an external (public) hostname,
 * not an internal/private/reserved address.
 *
 * This performs a string/hostname-based check only — no DNS resolution is
 * required. It blocks:
 *   - Private IPv4 ranges (10.x.x.x, 172.16-31.x.x, 192.168.x.x)
 *   - Localhost / loopback (127.x.x.x, ::1, 'localhost', '127.0.0.1')
 *   - Link-local / APIPA (169.254.x.x)
 *   - Cloud metadata IP (169.254.169.254)
 *   - Hostnames without a dot (e.g. 'http://internal/')
 *   - IPv6 link-local and unique-local addresses
 *
 * Returns true if the host is safe to call (external), false if it looks internal.
 */
function isExternalUrl(url: URL): boolean {
  const hostname = url.hostname.toLowerCase();

  // Block bare hostnames (no dots) — likely internal service names
  // e.g. http://internal-service/, http://metadata/, http://localhost/
  // Exception: allow 'localhost' explicitly handled below by IP checks
  if (!hostname.includes('.')) {
    // Allow single-label hostnames that are IP addresses (they'll be caught below)
    const isIpLike = /^[0-9a-f:.]+$/.test(hostname);
    if (!isIpLike) {
      return false;
    }
  }

  // Block localhost and loopback
  if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1') {
    return false;
  }

  // Block IPv4 private and reserved ranges
  const ipv4Match = hostname.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (ipv4Match) {
    const parts = ipv4Match.slice(1).map(Number);
    // 10.x.x.x
    if (parts[0] === 10) return false;
    // 172.16.0.0 – 172.31.255.255
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return false;
    // 192.168.x.x
    if (parts[0] === 192 && parts[1] === 168) return false;
    // 127.x.x.x (loopback)
    if (parts[0] === 127) return false;
    // 169.254.x.x (link-local / APIPA, includes metadata IP 169.254.169.254)
    if (parts[0] === 169 && parts[1] === 254) return false;
    // 0.x.x.x
    if (parts[0] === 0) return false;
  }

  // Block IPv6 loopback and unique-local (fc00::/7, fd00::/7)
  if (hostname.startsWith('fc') || hostname.startsWith('fd')) {
    return false;
  }
  if (hostname === '::1' || hostname === '0:0:0:0:0:0:0:1') {
    return false;
  }

  return true;
}
