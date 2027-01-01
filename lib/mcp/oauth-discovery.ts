/**
 * How an app at an address signs people in (the MCP authorization flow): where its sign-in page and token address are, and, when it lets an
 * app register itself, a client of its own. One place for "Add a custom App" (GET /api/mcp/oauth-discover) and for an App's own sign-in a
 * super admin sets up (lib/app-own-sign-in.ts). The caller says how requests are made, so each keeps its own outbound checks.
 */

import { sameSite } from '@/lib/mcp/sites';

export type DiscoveryFetch = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<Response>;

export interface OAuthMetadata {
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint: string | null;
  scopes_supported: string[] | null;
  /** Where the app takes a sign-in back (RFC 7009), when it says. */
  revocation_endpoint?: string | null;
  revocation_endpoint_auth_methods_supported?: unknown;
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

/** What an address said about its sign-in. */
export interface FoundSignIn {
  authorizeUrl: string;
  tokenUrl: string;
  registrationEndpoint: string | null;
  scopesSupported: string[] | null;
  authMethodsSupported: string[] | null;
  /** The ways to get a token the app lists, when it says. */
  grantTypesSupported: string[] | null;
  /** Only over https: the sign-in and the client secret are sent there. */
  revocationUrl: string | null;
  /** The address that published the sign-in, after redirects. */
  publishedAt?: string;
  revocationAuthMethod?: string;
  /** The app's page for developers, when its metadata names one (RFC 8414 `service_documentation`). Only https. */
  documentationUrl: string | null;
  /** Who the sign-in says it is (RFC 8414 `issuer`), checked against where it was said. The return is checked against it (RFC 9207). */
  issuer: string | null;
  source: 'mcp_401' | 'well_known';
}

/** As many redirects as an address is followed through. */
const MOST_HOPS = 5;

type Init = Parameters<DiscoveryFetch>[1];

/**
 * A request that follows redirects itself, each one checked like the first and never from https down to http, and says which address the
 * answer came from. A caller's `fetcher` that follows none behaves the same as one that does.
 */
async function follow(fetcher: DiscoveryFetch, url: string, init: Init): Promise<{ response: Response; from: string }> {
  let from = url;
  for (let hop = 0; ; hop += 1) {
    const response = await fetcher(from, init);
    const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null;
    if (!location) return { response, from };
    await response.body?.cancel().catch(() => undefined);
    if (hop >= MOST_HOPS) throw new Error('Too many redirects');
    const next = new URL(location, from);
    if (!isExternalUrl(next.toString()) || (from.startsWith('https:') && next.protocol !== 'https:')) throw new Error('Redirect to an address that is not allowed');
    from = next.toString();
  }
}

/** The most read of any one answer about a sign-in. A server that sends more is read no further and its answer counts as none. */
const MOST_BYTES = 512 * 1024;

const TOO_LARGE = 'The answer is larger than a sign-in description';

/** An answer as JSON, read a piece at a time and given up past `MOST_BYTES`, whatever length it claimed or left out. */
async function readJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return response.json();
  const chunks: Uint8Array[] = [];
  let read = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      read += value.byteLength;
      if (read > MOST_BYTES) throw new Error(TOO_LARGE);
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return JSON.parse(new TextDecoder().decode(Buffer.concat(chunks)));
}

/** Lets an answer nobody reads go, so a server that never ends it holds nothing. */
const drop = (response: Response): void => void response.body?.cancel().catch(() => undefined);

/** An answer that stopped while it was being read: not the same as one that arrived and is not what was asked for. */
const cutOff = (error: unknown): boolean => {
  const { name, message } = (error ?? {}) as { name?: unknown; message?: unknown };
  return name !== 'SyntaxError' && message !== TOO_LARGE;
};

/** Return true when `ip` belongs to a private / reserved range. */
export function isPrivateIp(ip: string): boolean {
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
export function isExternalUrl(url: string): boolean {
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

// ---------------------------------------------------------------------------
// OAuth metadata extraction & discovery
// ---------------------------------------------------------------------------

/**
 * Extract OAuth metadata from a 401 response body or WWW-Authenticate header.
 * Looks for authorization_endpoint / authorizationUrl, token_endpoint / tokenUrl,
 * registration_endpoint, and scopes_supported.
 */
function extractOAuthMetadata(body: Record<string, unknown>): PublishedMetadata | null {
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
    revocation_endpoint_auth_methods_supported: errorData.revocation_endpoint_auth_methods_supported,
    token_endpoint_auth_methods_supported: (errorData.token_endpoint_auth_methods_supported as string[]) ?? null,
    grant_types_supported: (errorData.grant_types_supported as string[]) ?? null,
    issuer: errorData.issuer,
    service_documentation: errorData.service_documentation,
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

/** Metadata read from a page of its own, and the address of that page. */
type PublishedMetadata = OAuthMetadata & { issuer?: unknown; service_documentation?: unknown; publishedAt?: string };

/**
 * Fetch OAuth authorization server metadata from a URL.
 * Returns the metadata if it contains authorization_endpoint or token_endpoint.
 * If the response is RFC 9728 protected resource metadata (has authorization_servers
 * but no OAuth endpoints), follows the chain to each server's well-known endpoint.
 */
async function fetchOAuthMetadata(url: string, signal: AbortSignal, fetcher: DiscoveryFetch, onCutOff?: () => void): Promise<PublishedMetadata | null> {
  const read = (response: Response) =>
    readJson(response).catch((error: unknown) => {
      if (cutOff(error)) onCutOff?.();
      throw error;
    });
  try {
    const { response, from } = await follow(fetcher, url, { signal });
    if (response.ok) {
      const metadata = await read(response) as Record<string, unknown>;
      // Direct hit: has OAuth authorization server endpoints
      if (metadata.authorization_endpoint || metadata.token_endpoint) {
        return { ...(metadata as unknown as OAuthMetadata), publishedAt: from };
      }
      // RFC 9728 protected resource metadata: follow authorization_servers chain
      if (metadata.authorization_servers && Array.isArray(metadata.authorization_servers)) {
        for (const server of metadata.authorization_servers) {
          if (typeof server !== 'string' || !server.trim()) continue;
          for (const asUrl of serverPages(server)) {
            try {
              if (!isExternalUrl(asUrl)) continue;
              const { response: asResponse, from: asFrom } = await follow(fetcher, asUrl, { signal: AbortSignal.timeout(5000) });
              if (asResponse.ok) {
                const asMetadata = await read(asResponse) as Record<string, unknown>;
                if (asMetadata.authorization_endpoint || asMetadata.token_endpoint) {
                  return { ...(asMetadata as unknown as OAuthMetadata), publishedAt: asFrom };
                }
              } else drop(asResponse);
            } catch {
              // Try the next address
            }
          }
        }
      }
    } else drop(response);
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
function getPreferredAuthMethod(supported: string[] | null): string | null {
  if (supported === null) return 'client_secret_basic';
  if (supported.includes('none')) return 'none';
  if (supported.includes('client_secret_post')) return 'client_secret_post';
  if (supported.includes('client_secret_basic')) return 'client_secret_basic';
  return null;
}

/**
 * Where an authorization server says how it works: RFC 8414 puts the well-known part before the server's path. Appended after the path,
 * as some servers have it, is tried next.
 */
function serverPages(server: string): string[] {
  const bare = server.replace(/\/+$/, '');
  const appended = `${bare}/.well-known/oauth-authorization-server`;
  try {
    const { origin, pathname } = new URL(bare);
    return [...new Set([`${origin}/.well-known/oauth-authorization-server${pathname.replace(/\/+$/, '')}`, appended])];
  } catch {
    return [appended];
  }
}

/**
 * What the issuer's own page (RFC 8414, or OpenID's) says about this token address: it takes codes there ('same'), somewhere else
 * ('other'), there is no such page ('none'), or it could not be asked just now ('unreachable').
 */
export async function issuerTokenAddress(issuer: string, tokenUrl: string, fetcher: DiscoveryFetch): Promise<'same' | 'other' | 'none' | 'unreachable'> {
  const bare = (address: string) => address.replace(/\/+$/, '');
  let pages: string[];
  try {
    const { origin, pathname } = new URL(issuer);
    pages = [`${origin}/.well-known/oauth-authorization-server${bare(pathname)}`, `${bare(issuer)}/.well-known/openid-configuration`];
  } catch {
    return 'none';
  }
  let unreachable = false;
  for (const page of pages) {
    if (!isExternalUrl(page)) continue;
    let response: Response;
    try {
      ({ response } = await follow(fetcher, page, { signal: AbortSignal.timeout(5000) }));
    } catch {
      unreachable = true;
      continue;
    }
    if (!response.ok) {
      drop(response);
      if (response.status >= 500 || response.status === 408 || response.status === 429) unreachable = true;
      continue;
    }
    try {
      const said = (await readJson(response)) as { issuer?: unknown; token_endpoint?: unknown } | null;
      if (typeof said?.issuer === 'string' && bare(said.issuer) === bare(issuer)) return said.token_endpoint === tokenUrl ? 'same' : 'other';
    } catch (error) {
      // Cut off: not reached. One that arrived whole and is not a page of this kind is an answer: try the other one
      if (cutOff(error)) unreachable = true;
    }
  }
  return unreachable ? 'unreachable' : 'none';
}

/** Whether the issuer's own page says it is that issuer and takes codes at this token address. */
export async function namesTokenAddress(issuer: string, tokenUrl: string, fetcher: DiscoveryFetch): Promise<boolean> {
  return (await issuerTokenAddress(issuer, tokenUrl, fetcher)) === 'same';
}

/** Longer than any page for developers has; past it an address is more message than address. */
const LONGEST_PAGE = 300;

/** An https page the app named, in the standard written form of an address and of a sensible length. Null for anything else. */
function webPage(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    return url.href.length <= LONGEST_PAGE && isExternalUrl(url.href) ? url.href : null;
  } catch {
    return null;
  }
}

/** A server that keeps sessions is told this one is over. Never fails, and does not wait long. */
async function endSession(fetcher: DiscoveryFetch, url: string, session: string): Promise<void> {
  try {
    drop(await fetcher(url, { method: 'DELETE', headers: { 'mcp-session-id': session }, signal: AbortSignal.timeout(3000) }));
  } catch {
    // It runs out by itself
  }
}

/**
 * The sign-in of the app at this address, or null when it says nothing about one (or names an internal address). `onUnreachable` is told when
 * something it had to ask did not answer just now, so a null is then "could not be checked", not "has none".
 */
export async function findSignIn(serverUrl: string, fetcher: DiscoveryFetch, options: { challenge?: string | null; onUnreachable?: () => void } = {}): Promise<FoundSignIn | null> {
  const asked: DiscoveryFetch = async (url, init) => {
    try {
      const response = await fetcher(url, init);
      if (response.status >= 500 || response.status === 408 || response.status === 429) options.onUnreachable?.();
      return response;
    } catch (error) {
      options.onUnreachable?.();
      throw error;
    }
  };
  const parsedServerUrl = new URL(serverUrl);
  const baseUrl = `${parsedServerUrl.protocol}//${parsedServerUrl.host}`;

  // Track where metadata was sourced — well-known metadata is self-authenticating
  // and its registration endpoints can be cross-origin from the MCP server
  let metadata: PublishedMetadata | null = null;
  let metadataSource: 'mcp_401' | 'well_known' | null = null;

  // Step 1: Connect to the MCP server with a JSON-RPC initialize request.
  // If the server returns 401, the body or headers may contain OAuth metadata.
  // A challenge the caller got from a later request (a server that answers the first message to anyone) is read first: what this message
  // is answered with can say less
  let wwwAuthenticateHeader: string | null = null;

  try {
    const { response: mcpResponse, from } = await follow(asked, serverUrl, {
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
    const session = mcpResponse.headers.get('Mcp-Session-Id');

    if (mcpResponse.status === 401) {
      // Try to parse the 401 body for OAuth metadata
      try {
        const body = await readJson(mcpResponse).catch((error: unknown) => {
          if (cutOff(error)) options.onUnreachable?.();
          throw error;
        }) as Record<string, unknown>;
        metadata = extractOAuthMetadata(body);
        if (metadata) {
          metadata.publishedAt = from;
          metadataSource = 'mcp_401';
        }
      } catch {
        // Body wasn't JSON — check headers
      }
    } else drop(mcpResponse);
    if (session) await endSession(fetcher, from, session);
  } catch {
    // Server not reachable — try well-known fallback
  }

  // Step 2: If the 401 body had no OAuth metadata, check WWW-Authenticate header.
  // Parse both realm and resource_metadata (RFC 9728) formats.
  for (const header of [options.challenge, wwwAuthenticateHeader]) {
    if (metadata || !header) continue;
    const metadataUrl = parseWwwAuthenticate(header);
    if (metadataUrl && isExternalUrl(metadataUrl)) {
      metadata = await fetchOAuthMetadata(metadataUrl, AbortSignal.timeout(5000), asked, options.onUnreachable);
      if (metadata) metadataSource = 'well_known';
    }
  }

  // Step 3: Fallback — try baseUrl/.well-known/oauth-authorization-server
  if (!metadata) {
    const metadataUrl = `${baseUrl}/.well-known/oauth-authorization-server`;
    metadata = await fetchOAuthMetadata(metadataUrl, AbortSignal.timeout(5000), asked, options.onUnreachable);
    if (metadata) metadataSource = 'well_known';
  }

  if (!metadata) return null;

  const authorizeUrl = metadata.authorization_endpoint || `${baseUrl}/authorize`;
  const tokenUrl = metadata.token_endpoint || `${baseUrl}/token`;
  const registrationEndpoint = metadata.registration_endpoint || null;
  const scopesSupported = metadata.scopes_supported || null;
  const methods = metadata.token_endpoint_auth_methods_supported;
  const authMethodsSupported = methods == null ? null : Array.isArray(methods) ? methods.filter((method) => typeof method === 'string') : [];
  const grantTypesSupported = Array.isArray(metadata.grant_types_supported) ? metadata.grant_types_supported : null;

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
    return null;
  }

  // The issuer is kept only when it is of the site the metadata is published on or of the token address, or when its own page names the
  // same token address: the return is checked against it (app/api/oauth/mcp-callback says what is taken when none is kept).
  // A templated one ("{tenantid}") names no one in particular, so no return could equal it
  const claimed = typeof metadata.issuer === 'string' && metadata.issuer.startsWith('https://') && !metadata.issuer.includes('{') ? metadata.issuer : null;
  let issuer = claimed && (sameSite(claimed, metadata.publishedAt ?? serverUrl) || sameSite(claimed, tokenUrl)) ? claimed : null;
  if (claimed && !issuer) {
    const page = await issuerTokenAddress(claimed, tokenUrl, fetcher);
    if (page === 'same') issuer = claimed;
    // Its own page was not reached: not the same as a page that does not name this token address
    else if (page === 'unreachable') options.onUnreachable?.();
  }

  // Where the app takes a sign-in back (RFC 7009), kept with the sign-in so Disconnect can use it. Only a public address.
  const revocation = (metadata as unknown as { revocation_endpoint?: unknown }).revocation_endpoint;
  const revokeMethods = metadata.revocation_endpoint_auth_methods_supported;
  const revocationAuthMethod = Array.isArray(revokeMethods) ? getPreferredAuthMethod(revokeMethods) : null;
  const revocationUrl = typeof revocation === 'string' && revocation.startsWith('https://') && isExternalUrl(revocation) &&
    new URL(revocation).origin === new URL(tokenUrl).origin && (revokeMethods == null || revocationAuthMethod) ? revocation : null;

  const documentationUrl = webPage(metadata.service_documentation);

  return {
    authorizeUrl, tokenUrl, registrationEndpoint, scopesSupported, authMethodsSupported, grantTypesSupported, revocationUrl,
    ...(revocationUrl && revocationAuthMethod ? { revocationAuthMethod } : {}),
    publishedAt: metadata.publishedAt, documentationUrl, issuer, source: metadataSource!,
  };
}

/**
 * Registers Universe at the app (RFC 7591), when the app says it takes registrations and the address it names may be used. Null when it
 * does not: a person then brings their own client.
 */
export async function registerClient(serverUrl: string, found: FoundSignIn, callbackUrl: string, fetcher: DiscoveryFetch): Promise<{ clientId: string; clientSecret: string | null; authMethod: string } | null> {
  const { registrationEndpoint, authMethodsSupported, grantTypesSupported, source: metadataSource } = found;
  if (!registrationEndpoint) return null;
  const parsedServerUrl = new URL(serverUrl);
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
  // The answer carries the new client's secret, so only over https
  if (!registrationAllowed || new URL(registrationEndpoint).protocol !== 'https:') return null;

  try {
    const preferredAuthMethod = getPreferredAuthMethod(authMethodsSupported);
    if (!preferredAuthMethod) return null;
    // Renewal is asked for when the app lists it: an app that holds a client to what it registered gives no refresh token
    // otherwise, and the person has to sign in again when the first token ends
    const renews = !!grantTypesSupported?.includes('refresh_token');
    const registrationBody: RegistrationBody = {
      client_name: 'Universe',
      redirect_uris: [callbackUrl],
      grant_types: renews ? ['authorization_code', 'refresh_token'] : ['authorization_code'],
      response_types: ['code'],
    };
    // Always said, "none" too: left out, it means client_secret_basic (RFC 7591)
    registrationBody.token_endpoint_auth_method = preferredAuthMethod;

    const response = await fetcher(registrationEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(registrationBody),
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) {
      drop(response);
      return null;
    }
    const registration = (await readJson(response)) as Record<string, unknown>;
    const clientId = registration.client_id;
    if (typeof clientId !== 'string' || !clientId.trim()) return null;
    // The App may give the client another method than the one asked for, and says so
    const given = registration.token_endpoint_auth_method;
    const authMethod = given === undefined ? preferredAuthMethod : given;
    if (authMethod === 'none') return { clientId, clientSecret: null, authMethod };
    if (authMethod !== 'client_secret_post' && authMethod !== 'client_secret_basic') return null;
    const clientSecret = registration.client_secret;
    if (typeof clientSecret !== 'string' || !clientSecret.trim()) return null;
    return { clientId, clientSecret, authMethod };
  } catch {
    // Registration failed: manual credentials required
    return null;
  }
}
