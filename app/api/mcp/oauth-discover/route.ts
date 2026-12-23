import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { getOAuthCallbackUrl, validateOAuthCallbackUrl } from '@/lib/oauth-callback';
import { resolve4, resolve6 } from 'dns/promises';
import { corsHeaders } from '@/lib/cors';
import { nameFromAddress } from '@/lib/mcp/app-names';
import { findSignIn, isExternalUrl, isPrivateIp, registerClient } from '@/lib/mcp/oauth-discovery';

export const runtime = 'nodejs';

// ---------------------------------------------------------------------------
// CORS
// ---------------------------------------------------------------------------

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

// ---------------------------------------------------------------------------
// SSRF protection helpers
// ---------------------------------------------------------------------------

/**
 * Resolve a hostname via DNS and validate that none of the resolved addresses
 * are private / internal.  Returns true when safe (all resolved IPs are
 * external).  Returns true immediately for literal IPs (already checked by
 * caller).
 */
async function resolveIsExternal(hostname: string): Promise<boolean> {
  // Skip DNS for literal IP addresses — already validated by isExternalUrl.
  if (/^[\d.]+$/.test(hostname) || (/^[0-9a-f:]+$/i.test(hostname) && hostname.includes(':')) || hostname.startsWith('[')) {
    return true;
  }
  let safe = true;
  // Check IPv4
  try {
    const v4 = await resolve4(hostname);
    if (v4.some(isPrivateIp)) safe = false;
  } catch {
    // No A record — not a problem
  }
  // Check IPv6
  try {
    const v6 = await resolve6(hostname);
    if (v6.some(isPrivateIp)) safe = false;
  } catch {
    // No AAAA record — not a problem
  }
  return safe;
}

/**
 * Fetch a URL with SSRF protection:
 * 1. DNS-resolve the target hostname and reject private IPs.
 * 2. Use `redirect: 'manual'` so we can validate each redirect target.
 * 3. Follow redirects manually (max depth = 5) with per-hop validation.
 */
async function safeFetch(
  url: string,
  options: RequestInit = {},
  depth = 0,
): Promise<Response> {
  const MAX_REDIRECT_DEPTH = 5;
  if (depth > MAX_REDIRECT_DEPTH) {
    throw new Error(`SSRF blocked: too many redirects (depth > ${MAX_REDIRECT_DEPTH})`);
  }

  // 1. Check literal URL is external
  if (!isExternalUrl(url)) {
    throw new Error('SSRF blocked: URL points to a private/internal address');
  }

  // 2. DNS-resolve the hostname and check for private IPs
  const parsed = new URL(url);
  const hostnameSafe = await resolveIsExternal(parsed.hostname);
  if (!hostnameSafe) {
    throw new Error(
      `SSRF blocked: '${parsed.hostname}' resolves to a private/internal IP address`,
    );
  }

  // 3. Fetch with redirect: 'manual'
  const response = await fetch(url, { ...options, redirect: 'manual' });

  // 4. Handle redirects manually
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get('location');
    if (!location) {
      return response;
    }

    const redirectUrl = new URL(location, url).toString();

    // Validate the redirect target
    if (!isExternalUrl(redirectUrl)) {
      throw new Error('SSRF blocked: redirect target points to a private/internal address');
    }
    const redirectParsed = new URL(redirectUrl);
    const redirectSafe = await resolveIsExternal(redirectParsed.hostname);
    if (!redirectSafe) {
      throw new Error(
        `SSRF blocked: redirect target '${redirectParsed.hostname}' resolves to a private/internal IP`,
      );
    }

    // Follow the redirect with incremented depth
    return safeFetch(redirectUrl, options, depth + 1);
  }

  return response;
}

/**
 * GET /api/mcp/oauth-discover?serverUrl=<encoded>
 *
 * Discovers OAuth endpoints for an MCP server using the standard
 * MCP OAuth authorization flow.
 *
 * The callback URL is always derived from ADMIN_API_URL — the frontend
 * does not and should not supply it as a query parameter.
 *
 * Flow:
 *   1. POST to the MCP server with a JSON-RPC initialize request.
 *      On 401, parse the response body for OAuth metadata.
 *   2. If the 401 body has no OAuth metadata, check WWW-Authenticate header
 *      and try .well-known fallback.
 *   3. If registration endpoint found, dynamically register to get
 *      client credentials (supports cross-origin registration endpoints
 *      from well-known metadata).
 *   4. Return discovery results with registrationStatus flag.
 */
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const serverUrl = searchParams.get('serverUrl');

    if (!serverUrl) {
      return NextResponse.json(
        { error: 'serverUrl query parameter is required' },
        { status: 400, headers: corsHeaders(request) }
      );
    }

    // Parse server URL
    try {
      new URL(serverUrl);
    } catch {
      return NextResponse.json(
        { error: 'Invalid serverUrl — must be a valid URL' },
        { status: 400, headers: corsHeaders(request) }
      );
    }

    // Authenticate: require a valid session user or admin API token.
    // Do this BEFORE SSRF checks to prevent unauthenticated users from
    // probing internal vs external URLs via response status codes.
    const sessionUser = await getSessionUser(request);
    let isAuthenticated = false;

    if (sessionUser) {
      isAuthenticated = true;
    } else {
      // Check for admin API token (Bearer header)
      const authHeader = request.headers.get('authorization');
      if (authHeader && authHeader.startsWith('Bearer ')) {
        const token = authHeader.replace('Bearer ', '').trim();
        if (token === process.env.ADMIN_API_TOKEN) {
          isAuthenticated = true;
        }
      }
    }

    if (!isAuthenticated) {
      return NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401, headers: corsHeaders(request) }
      );
    }

    // SSRF protection
    if (!isExternalUrl(serverUrl)) {
      return NextResponse.json(
        { error: 'Server URL must point to a public, external address' },
        { status: 400, headers: corsHeaders(request) }
      );
    }

    const found = await findSignIn(serverUrl, safeFetch);
    if (!found) {
      return NextResponse.json({ discovered: false }, { headers: corsHeaders(request) });
    }
    const { authorizeUrl, tokenUrl, scopesSupported, revocationUrl } = found;

    // Resolve callback URL from ADMIN_API_URL only.
    // The frontend no longer sends a callbackUrl param — the admin API's own
    // URL is always the correct callback target for OAuth redirects.
    const resolvedCallbackUrl = getOAuthCallbackUrl();
    const callbackValidation = resolvedCallbackUrl ? validateOAuthCallbackUrl(resolvedCallbackUrl) : null;

    if (!resolvedCallbackUrl) {
      return NextResponse.json({
        error: 'ADMIN_API_URL environment variable is not configured — OAuth flow cannot proceed',
      }, { status: 500, headers: corsHeaders(request) });
    }

    if (callbackValidation) {
      return NextResponse.json({
        error: callbackValidation,
      }, { status: 500, headers: corsHeaders(request) });
    }

    // Step 4: Try dynamic client registration
    const client = await registerClient(serverUrl, found, resolvedCallbackUrl, safeFetch);

    return NextResponse.json({
      discovered: true,
      // "Signs in with Zapier", and the name field filled from the app (game #2001, Add your own app): from the addresses alone
      name: nameFromAddress(serverUrl),
      signsInWith: nameFromAddress(authorizeUrl),
      revocationUrl,
      authorizeUrl,
      tokenUrl,
      scopesSupported,
      clientId: client?.clientId ?? null,
      clientSecret: client?.clientSecret ?? null,
      registrationStatus: client ? 'auto' : 'manual',
      // Indicate whether the registered client has a secret (for UX — hide client_secret field if "none")
      registeredAuthMethod: client?.authMethod ?? null,
    }, { headers: corsHeaders(request) });
  } catch (error) {
    console.error('[OAuthDiscover] Error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500, headers: corsHeaders(request) });
  }
}
