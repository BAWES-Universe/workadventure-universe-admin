/**
 * OAuth token lifecycle for MCP connections (#187).
 *
 * Pure functions only — no database, no network — so the decisions that decide
 * whether a connection lives or dies (when to refresh, whether a refresh token is
 * even usable, what scope list to ask for, what to persist after a rotation) are
 * unit-testable rather than only observable in production.
 *
 * The gap this closes: nothing redeemed a refresh token. `grant_type=refresh_token`
 * appeared zero times in the codebase. Every OAuth connection therefore died when
 * its access token expired and stayed dead until a human re-ran the sign-in popup,
 * however many valid refresh tokens sat unused in `authConfig`.
 */

export interface McpOAuthConfig {
  clientId?: string | null;
  clientSecret?: string | null;
  scopes?: string | null;
  authorizeUrl?: string | null;
  tokenUrl?: string | null;
  accessToken?: string | null;
  refreshToken?: string | null;
  /** Epoch seconds. Absent when the provider returned no `expires_in`. */
  expiresAt?: number | null;
  /** Snapshot of the authorization server's advertised `scopes_supported`. */
  scopesSupported?: string[] | null;
  /**
   * Set when the connection cannot be renewed automatically and needs a human to
   * re-authorize. Its presence is what stops us re-attempting on every poll.
   */
  reconnectRequired?: { at: string; reason: string } | null;
  /** Set when the App takes the client's secret only as a Basic header. */
  tokenAuthMethod?: string | null;
  /**
   * A changed setup waiting for the person to sign in again. Everything beside it is what the stored tokens came with, and is what renews
   * and takes them back until then.
   */
  next?: McpOAuthConfig | null;
  /** Only inside `next`: the App moved its address, and the connection moves there when this sign-in succeeds. */
  serverUrl?: string;
  /** An App's own sign-in: this connection was signed in once, and a changed setup has since taken its place. */
  signedInBefore?: boolean;
  [key: string]: unknown;
}

export interface ClientCredentials {
  clientId?: string | null;
  clientSecret?: string | null;
  tokenAuthMethod?: string | null;
}

/** What a new sign-in is made with: the setup waiting for it, when there is one. */
export const setupForSignIn = <T extends { next?: unknown }>(config: T): T => (config.next && typeof config.next === 'object' ? (config.next as T) : config);

/** The address a waiting setup moves its connection to. Only `next` says it: a `serverUrl` anywhere else in the settings is not one. */
export const movingTo = (config: { next?: unknown }): string | null => (config.next as { serverUrl?: string } | null | undefined)?.serverUrl ?? null;

/**
 * Says who the client is at a token address: the secret as a Basic header when the App takes only that (RFC 6749 2.3.1), else in the
 * form. Never both. Returns the headers to add.
 */
export function addClientAuth(body: URLSearchParams, client: ClientCredentials): Record<string, string> {
  const { clientId, clientSecret, tokenAuthMethod } = client;
  if (clientId) body.set('client_id', clientId);
  if (!clientSecret) return {};
  if (tokenAuthMethod === 'client_secret_basic' && clientId) {
    return { Authorization: `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString('base64')}` };
  }
  body.set('client_secret', clientSecret);
  return {};
}

/** Refresh this long before the access token actually expires. */
export const REFRESH_SKEW_SECONDS = 300;

export const OFFLINE_ACCESS_SCOPE = 'offline_access';

export interface RefreshTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
}

/** Parse a decrypted `authConfig`. Returns null for anything that is not a JSON object. */
export function parseOAuthConfig(decrypted: string): McpOAuthConfig | null {
  try {
    const parsed: unknown = JSON.parse(decrypted);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as McpOAuthConfig;
  } catch {
    return null;
  }
}

/**
 * True when the access token is missing, expired, or inside the refresh skew.
 * A token with no recorded expiry is treated as usable: we know nothing about when
 * it dies, and refusing to use it would break providers that omit `expires_in`.
 */
export function isAccessTokenStale(
  config: McpOAuthConfig,
  nowMs: number = Date.now(),
  skewSeconds: number = REFRESH_SKEW_SECONDS
): boolean {
  if (!config.accessToken) return true;
  if (typeof config.expiresAt !== 'number' || !Number.isFinite(config.expiresAt)) return false;
  return config.expiresAt - skewSeconds <= Math.floor(nowMs / 1000);
}

/** True when a refresh should be attempted now. */
export function needsRefresh(config: McpOAuthConfig, nowMs: number = Date.now()): boolean {
  if (config.reconnectRequired) return false; // terminal until a human acts
  if (!config.refreshToken) return false; // nothing to redeem; see refreshBlockedReason
  return isAccessTokenStale(config, nowMs);
}

/**
 * Why this connection cannot be renewed automatically, or null when it can be (or
 * does not need to be). Used to turn a bare 401 into an actionable message.
 */
export function refreshBlockedReason(config: McpOAuthConfig, nowMs: number = Date.now()): string | null {
  if (config.reconnectRequired) return config.reconnectRequired.reason;
  if (!config.accessToken) return 'No access token is stored for this connection.';
  if (isAccessTokenStale(config, nowMs, 0) && !config.refreshToken) {
    return 'The provider issued no refresh token, so this connection cannot be renewed automatically.';
  }
  return null;
}

/**
 * True when the connection is in a state only a human can fix.
 *
 * Deliberately tests *real* expiry (skew 0), not the refresh threshold: the two
 * questions differ. `REFRESH_SKEW_SECONDS` answers "should we refresh soon", which is
 * right for `needsRefresh`; this answers "is it beyond automatic recovery". Judging a
 * connection terminal at the refresh threshold would destroy a still-valid access
 * token with minutes of life left — it is routed into markReconnectRequired, which
 * clears the tokens, so the bot would lose its tools early and the panel would demand
 * a human while a working token sat in the row.
 */
export function isReconnectRequired(config: McpOAuthConfig, nowMs: number = Date.now()): boolean {
  if (config.reconnectRequired) return true;
  return isAccessTokenStale(config, nowMs, 0) && !config.refreshToken;
}

/**
 * `expires_in` as a duration in seconds, whatever shape the provider sent it in.
 *
 * RFC 6749 defines it as a JSON number, but providers also send numeric strings. A
 * dropped value is not neutral: both the authorization exchange and the refresh path
 * treat a missing duration as "no expiry recorded" (#190 review).
 */
export function normalizeExpiresIn(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/**
 * Fold a successful refresh into the stored config.
 *
 * The rotated refresh token MUST be persisted: providers that rotate invalidate the
 * presented token on use, so keeping the old one means the next refresh fails and the
 * connection becomes unrecoverable — the exact failure this code exists to prevent.
 */
export function applyRefreshResult(
  config: McpOAuthConfig,
  token: RefreshTokenResponse,
  nowMs: number = Date.now()
): McpOAuthConfig {
  if (!token.access_token) {
    throw new Error('Refresh response carried no access_token');
  }
  const expiresIn = normalizeExpiresIn(token.expires_in);
  const next: McpOAuthConfig = {
    ...config,
    accessToken: token.access_token,
    refreshToken: token.refresh_token || config.refreshToken,
    // A response with no duration records no expiry, rather than inheriting the old one.
    // This only runs once `needsRefresh` said yes, so the previous expiry is already past
    // or inside the skew: keeping it would mark the brand-new token stale on arrival, send
    // every later call back to the token endpoint, and make a live pair another writer
    // stored look unusable in `holdsUsablePair`. The contract here is that a token with no
    // recorded expiry is usable (#190 review).
    expiresAt: expiresIn === undefined ? null : Math.floor(nowMs / 1000) + expiresIn,
  };
  delete next.reconnectRequired;
  return next;
}

/**
 * Record that this connection needs a human.
 *
 * The stored credentials are dead or unusable, so they are cleared: that makes the
 * panel report the connection as not connected (with a Reconnect action) instead of
 * showing a token that can never work.
 */
export function markReconnectRequired(
  config: McpOAuthConfig,
  reason: string,
  nowMs: number = Date.now()
): McpOAuthConfig {
  const next: McpOAuthConfig = {
    ...config,
    reconnectRequired: { at: new Date(nowMs).toISOString(), reason },
  };
  delete next.accessToken;
  delete next.refreshToken;
  delete next.expiresAt;
  return next;
}

/**
 * Work out the scope string to send on the authorization request.
 *
 * Nothing configured means no scope parameter at all, exactly as before: the provider then
 * applies its own defaults. That is how most connections here are made — paste the URL, log
 * in — and it stays that way. Requesting everything in the authorization server's
 * `scopes_supported` instead asks for more than this MCP server needs, and a provider may
 * refuse the extra grants or hand over more access than intended. Requesting
 * `offline_access` alone, which is what the empty case used to produce, asks for the refresh
 * scope and drops every functional one (#190 review).
 *
 * `offline_access` is the scope that asks a provider for a refresh token, and it must only
 * ever be requested from a server that advertises it — asking for an unpublished scope is a
 * request the provider is entitled to reject. Configured scopes are otherwise sent exactly as
 * the operator wrote them, and when we know nothing about the server's published scopes they
 * are sent unchanged: guessing either way is worse than passing through what a human
 * configured.
 */
export function resolveRequestedScopes(
  storedScopes: string | null | undefined,
  advertised: string[] | null | undefined
): string | null {
  const stored = (storedScopes ?? '')
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (stored.length === 0) {
    return null;
  }

  if (!advertised || advertised.length === 0) {
    return stored.join(' ');
  }

  const advertisedSet = new Set(advertised.map((s) => s.trim()).filter(Boolean));
  const requested = stored.filter((s) => s !== OFFLINE_ACCESS_SCOPE);
  if (advertisedSet.has(OFFLINE_ACCESS_SCOPE)) {
    requested.push(OFFLINE_ACCESS_SCOPE);
  }

  const deduped = Array.from(new Set(requested));
  return deduped.length > 0 ? deduped.join(' ') : null;
}

/** Only the pair of endpoints returned together belongs to the discovered issuer. */
export function issuerForEndpoints(
  discovery: { issuer: string | null; authorizeUrl: string; tokenUrl: string },
  authorizeUrl?: string,
  tokenUrl?: string,
): string | undefined {
  return discovery.issuer && discovery.authorizeUrl && discovery.tokenUrl &&
    authorizeUrl?.trim() === discovery.authorizeUrl && tokenUrl?.trim() === discovery.tokenUrl
    ? discovery.issuer : undefined;
}
