import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { getOAuthCallbackUrl, validateOAuthCallbackUrl } from '@/lib/oauth-callback';
import { resolve4, resolve6 } from 'dns/promises';
import { corsHeaders } from '@/lib/cors';
import { nameFromAddress } from '@/lib/mcp/app-names';
import { reportFailure } from '@/lib/report-failure';

export const runtime = 'nodejs';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface OAuthMetadata {
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint: string | null;
  scopes_supported: string[] | null;
  /** Where the app takes a sign-in back (RFC 7009), when it says. */
  revocation_endpoint?: string | null;
  token_endpoint_auth_methods_supported: string[] | null;
  /** What the app lists as the ways to get a token, when it says. */
  grant_types_supported?: string[] | null;
}

interface RegistrationBody {
  client_name: string;
  redirect_uris: string[];
  grant_types: string[];
  response_types: string[];
  token_endpoint_auth_method?: string;
}

// ---------------------------------------------------------------------------
// CORS
// ---------------------------------------------------------------------------

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

// ---------------------------------------------------------------------------
// SSRF protection helpers
// ---------------------------------------------------------------------------

/** Return true when `ip` belongs to a private / reserved range. */
function isPrivateIp(ip: string): boolean {
  if (/^127\.\d+\.\d+\.\d+$/.test(ip)) return true;
  if (/^0\.0\.0\.0$/.test(ip)) return true;
  if (ip === '::1') return true; // Loopback
  if (/^10\.\d+\.\d+\.\d+$/.test(ip)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(ip)) return true;
  if (/^192\.168\.\d+\.\d+$/.test(ip)) return true;
  if (/^169\.254\.\d+\.\d+$/.test(ip)) return true;
  if (ip === '169.254.169.254') return true;
  if (/^f[cd][0-9a-f]{0,3}:/i.test(ip)) return true;
  if (/^fe[89a-b][0-9a-f]:/i.test(ip)) return true;
  if (/^::$/.test(ip)) return true;
  // IPv6-mapped IPv4 — handle both dot-decimal and hex forms
  // Node.js URL constructor normalizes ::ffff:127.0.0.1 to ::ffff:7f00:1
  if (/^::ffff:/i.test(ip)) {
    const embedded = ip.replace(/^::ffff:/i, '');
    // Dot-decimal: ::ffff:127.0.0.1
    if (/^\d+\.\d+\.\d+\.\d+$/.test(embedded)) return isPrivateIp(embedded);
    // Hex form: ::ffff:7f00:1 — parse back to dotted decimal
    const parts = embedded.split(':');
    if (parts.length === 2) {
      const hexStr = parts.map((p: string) => p.padStart(4, '0')).join('');
      const val = parseInt(hexStr, 16);
      if (!isNaN(val)) {
        const decoded = [
          (val >>> 24) & 0xff,
          (val >>> 16) & 0xff,
          (val >>> 8) & 0xff,
          val & 0xff,
        ].join('.');
        return isPrivateIp(decoded);
      }
    }
  }
  return false;
}

/**
 * Block requests to private / internal networks.
 * Checks literal hostnames/IPs first, then resolves the hostname via DNS
 * and checks every resolved address against private ranges.
 */
function isExternalUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    let hostname = parsed.hostname.toLowerCase();
    if (hostname.startsWith('[') && hostname.endsWith(']')) {
      hostname = hostname.slice(1, -1);
    }
    if (hostname === 'localhost' || hostname === '::1') return false;
    if (/^127\.\d+\.\d+\.\d+$/.test(hostname)) return false;
    if (/^0\.0\.0\.0$/.test(hostname)) return false;
    if (/^::ffff:/i.test(hostname)) {
      if (isPrivateIp(hostname)) return false;
    }
    if (/^10\.\d+\.\d+\.\d+$/.test(hostname)) return false;
    if (/^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(hostname)) return false;
    if (/^192\.168\.\d+\.\d+$/.test(hostname)) return false;
    if (/^169\.254\.\d+\.\d+$/.test(hostname)) return false;
    if (/^f[cd][0-9a-f]{0,3}:/i.test(hostname)) return false;
    if (/^fe[89a-b][0-9a-f]:/i.test(hostname)) return false;
    if (/^::$/.test(hostname)) return false;
    if (hostname === '169.254.169.254') return false;
    if (hostname === 'metadata.google.internal' || hostname === 'metadata.internal') return false;
    if (hostname.endsWith('.internal')) return false;
    if (hostname.endsWith('.local')) return false;
    return true;
  } catch {
    return false;
  }
}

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

// ---------------------------------------------------------------------------
// OAuth metadata extraction & discovery
// ---------------------------------------------------------------------------

/**
 * Extract OAuth metadata from a 401 response body or WWW-Authenticate header.
 * Looks for authorization_endpoint / authorizationUrl, token_endpoint / tokenUrl,
 * registration_endpoint, and scopes_supported.
 */
function extractOAuthMetadata(body: Record<string, unknown>): OAuthMetadata | null {
  if (!body || typeof body !== 'object') return null;

  // JSON-RPC error format: { error: { code, message, data: { authorizationUrl, ... } } }
  const errorData = (body.error as Record<string, unknown>)?.data as Record<string, unknown>
    ?? body.error as Record<string, unknown>
    ?? body;

  const authorizeUrl =
    (errorData.authorization_endpoint as string) ??
    (errorData.authorizationUrl as string) ??
    (errorData.authorization_url as string) ??
    (errorData.authorizeUrl as string) ??
    (errorData.authorize_url as string) ??
    null;

  const tokenUrl =
    (errorData.token_endpoint as string) ??
    (errorData.tokenUrl as string) ??
    (errorData.token_url as string) ??
    null;

  if (!authorizeUrl || !tokenUrl) return null;

  return {
    authorization_endpoint: authorizeUrl,
    token_endpoint: tokenUrl,
    registration_endpoint: (errorData.registration_endpoint as string) ?? (errorData.registrationEndpoint as string) ?? null,
    scopes_supported: (errorData.scopes_supported as string[]) ?? null,
    revocation_endpoint: (errorData.revocation_endpoint as string) ?? null,
    token_endpoint_auth_methods_supported: (errorData.token_endpoint_auth_methods_supported as string[]) ?? null,
    grant_types_supported: (errorData.grant_types_supported as string[]) ?? null,
  };
}

/**
 * Parse a WWW-Authenticate header to extract OAuth metadata URLs.
 * Handles both `realm` and `resource_metadata` (RFC 9728) parameter formats.
 * Returns the URL to fetch for OAuth authorization server metadata, or null.
 */
function parseWwwAuthenticate(header: string): string | null {
  // Try resource_metadata first (RFC 9728 — protected resource metadata).
  // Anchor with (?:^|[\\s,]) to avoid matching inside another param value
  // (e.g. `realm="resource_metadata=..."`) or a differently-named param.
  // Allow optional whitespace around `=` and match case-insensitively
  // (HTTP header names are case-insensitive per RFC 7230).
  let resourceMatch = header.match(/(?:^|[\s,])resource_metadata\s*=\s*"([^"]+)"/i);
  if (resourceMatch) {
    return resourceMatch[1];
  }

  // Some MCP servers omit quotes around the URL.
  // Use [^\s,] to stop at whitespace or comma (RFC param separator),
  // avoiding capture of subsequent params like `, realm="api"`.
  resourceMatch = header.match(/(?:^|[\s,])resource_metadata\s*=\s*([^\s,]+)/i);
  if (resourceMatch) {
    return resourceMatch[1];
  }

  // Fallback to realm (traditional OAuth)
  const realmMatch = header.match(/realm="([^"]+)"/);
  if (realmMatch) {
    const realm = realmMatch[1].replace(/\/$/, '');
    return `${realm}/.well-known/oauth-authorization-server`;
  }

  return null;
}

/**
 * Fetch OAuth authorization server metadata from a URL.
 * Returns the metadata if it contains authorization_endpoint or token_endpoint.
 * If the response is RFC 9728 protected resource metadata (has authorization_servers
 * but no OAuth endpoints), follows the chain to each server's well-known endpoint.
 */
async function fetchOAuthMetadata(url: string, signal: AbortSignal): Promise<OAuthMetadata | null> {
  try {
    const response = await safeFetch(url, { signal });
    if (response.ok) {
      const metadata = await response.json() as Record<string, unknown>;
      // Direct hit: has OAuth authorization server endpoints
      if (metadata.authorization_endpoint || metadata.token_endpoint) {
        return metadata as unknown as OAuthMetadata;
      }
      // RFC 9728 protected resource metadata: follow authorization_servers chain
      if (metadata.authorization_servers && Array.isArray(metadata.authorization_servers)) {
        for (const server of metadata.authorization_servers as string[]) {
          try {
            const asUrl = `${server.replace(/\/$/, '')}/.well-known/oauth-authorization-server`;
            if (!isExternalUrl(asUrl)) continue;
            const asResponse = await safeFetch(asUrl, { signal: AbortSignal.timeout(5000) });
            if (asResponse.ok) {
              const asMetadata = await asResponse.json() as Record<string, unknown>;
              if (asMetadata.authorization_endpoint || asMetadata.token_endpoint) {
                return asMetadata as unknown as OAuthMetadata;
              }
            }
          } catch {
            // Try next authorization server
          }
        }
      }
    }
  } catch {
    // Not available
  }
  return null;
}

/**
 * Map token_endpoint_auth_method to the value used in the registration request body.
 * The spec says supported methods include: none, client_secret_basic, client_secret_post,
 * private_key_jwt, etc.
 */
function getPreferredAuthMethod(supported: string[] | null): string {
  if (!supported || supported.length === 0) return 'client_secret_basic';
  if (supported.includes('none')) return 'none';
  if (supported.includes('client_secret_post')) return 'client_secret_post';
  if (supported.includes('client_secret_basic')) return 'client_secret_basic';
  return supported[0];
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
    let parsedServerUrl: URL;
    try {
      parsedServerUrl = new URL(serverUrl);
    } catch {
      return NextResponse.json(
        { error: 'Invalid serverUrl — must be a valid URL' },
        { status: 400, headers: corsHeaders(request) }
      );
    }

    const baseUrl = `${parsedServerUrl.protocol}//${parsedServerUrl.host}`;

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

    // Track where metadata was sourced — well-known metadata is self-authenticating
    // and its registration endpoints can be cross-origin from the MCP server
    let metadata: OAuthMetadata | null = null;
    let metadataSource: 'mcp_401' | 'well_known' | null = null;

    // Step 1: Connect to the MCP server with a JSON-RPC initialize request.
    // If the server returns 401, the body or headers may contain OAuth metadata.
    let wwwAuthenticateHeader: string | null = null;

    try {
      const mcpResponse = await safeFetch(serverUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json, text/event-stream',
          'MCP-Protocol-Version': '2024-11-05',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'hermes-agent', version: '1.0.0' },
          },
        }),
        signal: AbortSignal.timeout(8000),
      });

      // Save WWW-Authenticate header regardless of how we got here
      wwwAuthenticateHeader = mcpResponse.headers.get('WWW-Authenticate');

      if (mcpResponse.status === 401) {
        // Try to parse the 401 body for OAuth metadata
        try {
          const body = await mcpResponse.json() as Record<string, unknown>;
          metadata = extractOAuthMetadata(body);
          if (metadata) metadataSource = 'mcp_401';
        } catch {
          // Body wasn't JSON — check headers
        }
      }
    } catch {
      // Server not reachable — try well-known fallback
    }

    // Step 2: If the 401 body had no OAuth metadata, check WWW-Authenticate header.
    // Parse both realm and resource_metadata (RFC 9728) formats.
    if (!metadata && wwwAuthenticateHeader) {
      const metadataUrl = parseWwwAuthenticate(wwwAuthenticateHeader);
      if (metadataUrl && isExternalUrl(metadataUrl)) {
        metadata = await fetchOAuthMetadata(metadataUrl, AbortSignal.timeout(5000));
        if (metadata) metadataSource = 'well_known';
      }
    }

    // Step 3: Fallback — try baseUrl/.well-known/oauth-authorization-server
    if (!metadata) {
      const metadataUrl = `${baseUrl}/.well-known/oauth-authorization-server`;
      metadata = await fetchOAuthMetadata(metadataUrl, AbortSignal.timeout(5000));
      if (metadata) metadataSource = 'well_known';
    }

    if (!metadata) {
      return NextResponse.json({ discovered: false }, { headers: corsHeaders(request) });
    }

    const authorizeUrl = metadata.authorization_endpoint || `${baseUrl}/authorize`;
    const tokenUrl = metadata.token_endpoint || `${baseUrl}/token`;
    const registrationEndpoint = metadata.registration_endpoint || null;
    const scopesSupported = metadata.scopes_supported || null;
    const authMethodsSupported = metadata.token_endpoint_auth_methods_supported || null;

    // Validate discovered OAuth URLs are external before returning them.
    // An attacker-controlled OAuth server could return internal URLs, which
    // would later redirect the user's browser to internal services.
    if (
      (metadata.authorization_endpoint && !isExternalUrl(authorizeUrl)) ||
      (metadata.token_endpoint && !isExternalUrl(tokenUrl))
    ) {
      console.warn(
        '[OAuthDiscover] Rejecting discovered OAuth endpoints — ' +
          `authorizeUrl or tokenUrl points to an internal address`
      );
      return NextResponse.json({ discovered: false }, { headers: corsHeaders(request) });
    }

    // Step 4: Try dynamic client registration
    let clientId: string | null = null;
    let clientSecret: string | null = null;
    let registered = false;
    let registeredAuthMethod: string | null = null;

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

    if (registrationEndpoint && resolvedCallbackUrl && !callbackValidation) {
      // SSRF protection for registration endpoint:
      // - Metadata from well-known is self-authenticating (served via HTTPS from the server's domain)
      // - Metadata from 401 body must match the MCP server origin
      let registrationAllowed = false;
      try {
        const parsedRegistration = new URL(registrationEndpoint);
        if (metadataSource === 'well_known') {
          // Trust registration endpoints from well-known metadata, but still
          // validate they point to an external address (SSRF protection).
          // The Authorization Server may be on a different origin than the MCP server
          // (e.g., Attio: MCP at mcp.attio.com, AS at app.attio.com).
          registrationAllowed = isExternalUrl(registrationEndpoint);
        } else {
          // For 401 body metadata, require same origin
          registrationAllowed = parsedRegistration.origin === parsedServerUrl.origin;
        }
      } catch {
        registrationAllowed = false;
      }

      if (registrationAllowed) {
        try {
          const preferredAuthMethod = getPreferredAuthMethod(authMethodsSupported);

          // Renewal is asked for when the app lists it: an app that holds a client to what it registered gives no
          // refresh token otherwise, and the person has to sign in again when the first token ends
          const renews = Array.isArray(metadata.grant_types_supported) && metadata.grant_types_supported.includes('refresh_token');

          const registrationBody: RegistrationBody = {
            client_name: 'Universe',
            redirect_uris: [resolvedCallbackUrl!],
            grant_types: renews ? ['authorization_code', 'refresh_token'] : ['authorization_code'],
            response_types: ['code'],
            // Always said, "none" too: left out, it means client_secret_basic (RFC 7591 2)
            token_endpoint_auth_method: preferredAuthMethod,
          };

          const registrationResponse = await safeFetch(registrationEndpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(registrationBody),
            signal: AbortSignal.timeout(10000),
          });

          if (registrationResponse.ok) {
            const registration = await registrationResponse.json() as Record<string, unknown>;
            clientId = (registration.client_id as string) ?? null;
            clientSecret = (registration.client_secret as string) ?? null;
            registered = !!(clientId);
            registeredAuthMethod = preferredAuthMethod;
          }
        } catch {
          // Registration failed — manual credentials required
        }
      }
    }

    // Where the app takes a sign-in back (RFC 7009), kept with the sign-in so Disconnect can use it. Only a public address.
    const revocation = (metadata as unknown as { revocation_endpoint?: unknown }).revocation_endpoint;
    // Only over https: the sign-in and the client secret are sent there
    const revocationUrl = typeof revocation === 'string' && revocation.startsWith('https://') && isExternalUrl(revocation) ? revocation : null;

    return NextResponse.json({
      discovered: true,
      // "Signs in with Zapier", and the name field filled from the app (game #2001, Add your own app): from the addresses alone
      name: nameFromAddress(serverUrl),
      signsInWith: nameFromAddress(authorizeUrl),
      revocationUrl,
      authorizeUrl,
      tokenUrl,
      scopesSupported,
      clientId,
      clientSecret,
      registrationStatus: registered ? 'auto' : 'manual',
      // Indicate whether the registered client has a secret (for UX — hide client_secret field if "none")
      registeredAuthMethod,
    }, { headers: corsHeaders(request) });
  } catch (error) {
    console.error('[OAuthDiscover] Error:', error);
    reportFailure('api/mcp/oauth-discover', '[OAuthDiscover] Error', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500, headers: corsHeaders(request) });
  }
}
