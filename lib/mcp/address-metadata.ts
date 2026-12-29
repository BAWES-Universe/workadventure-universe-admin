import { createHash } from 'node:crypto';
import { checkOutboundUrl, isAllowedServerUrl, pinnedFetch } from '@/lib/mcp/outbound-guard';
import { getOAuthCallbackUrl } from '@/lib/oauth-callback';
import { resolveRequestedScopes } from '@/lib/mcp/oauth-token';
import { MAX_ERROR_BODY_BYTES } from '@/lib/mcp/test-result';

export class AddressProblem extends Error {}
export const HOLD = 'This connection is paused. Check its address and approve it again, or choose another connection. Nothing will run automatically.';

export type ManualAddresses = {
  authorizeUrl?: string;
  tokenUrl?: string;
  registrationUrl?: string;
  revocationUrl?: string;
  clientId?: string;
  scopes?: string;
};

export type AddressDetails = {
  resource: string;
  issuer: string | null;
  authorizeUrl: string | null;
  tokenUrl: string | null;
  registrationUrl: string | null;
  revocationUrl: string | null;
  scopes: string;
  offersRead: boolean;
  requireIss: boolean;
  manual: string[];
  // Detect changes to the published details even where the owner chose a different endpoint.
  metadataId: string | null;
  /** The ways the App lists to send a client's secret, and whether it lists renewal: what registration asks for. */
  tokenMethods?: string[];
  renews?: boolean;
};

type Json = Record<string, unknown>;
const record = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);
export const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const changed = () => new AddressProblem('The App’s sign-in details have changed. ' + HOLD);

export function httpsAddress(address: unknown): string {
  if (typeof address === 'string' && address === address.trim() && !/[\s\\#]/.test(address)) {
    try {
      const url = new URL(address);
      if (url.protocol === 'https:' && !url.username && !url.password && isAllowedServerUrl(address)
        && !/^(localhost|.*\.(internal|localhost|local))\.?$/i.test(url.hostname)
        && (url.hostname.includes('.') || url.hostname.includes(':'))
        && !Array.from(url.searchParams.keys()).some((key) => /^(access_token|refresh_token|client_secret|token|api[_-]?key|password|authorization|code)$/i.test(key))) {
        return address;
      }
    } catch { /* fall through to the same public error */ }
  }
  throw new AddressProblem('Use a public https address without a password, key or fragment.');
}

export async function publicAddress(value: unknown): Promise<string> {
  const address = httpsAddress(value);
  if (!(await checkOutboundUrl(address)).allowed) throw new AddressProblem('This address could not be confirmed as public. ' + HOLD);
  return address;
}

// All OAuth network requests use the same checked socket. Redirects are never followed with a credential.
export async function addressFetch(address: string, options: Parameters<typeof pinnedFetch>[1]): Promise<Response> {
  const response = await pinnedFetch(httpsAddress(address), options);
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get('location');
    let destination = '';
    try {
      if (location) destination = ' to ' + new URL(location, address).origin;
    } catch { /* the value is not safe to show */ }
    await response.body?.cancel();
    throw new AddressProblem('The App requested a redirect' + destination + '. It was stopped. ' + HOLD);
  }
  return response;
}

/** The answer as a JSON object. An `optional` page that is anything else, such as the site's own web page, is not there. */
async function publicJson(response: Response): Promise<Json>;
async function publicJson(response: Response, optional: boolean): Promise<Json | null>;
async function publicJson(response: Response, optional = false): Promise<Json | null> {
  const missing = () => {
    if (optional) return null;
    throw changed();
  };
  if (!response.body) return missing();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > MAX_ERROR_BODY_BYTES) throw new AddressProblem('The sign-in details were too large to check. ' + HOLD);
      chunks.push(next.value);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return missing();
    }
    return record(parsed) ? parsed : missing();
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

async function metadata(address: string, signal: AbortSignal, optional = false): Promise<Json | null> {
  const response = await addressFetch(address, { signal, headers: { Accept: 'application/json' } });
  // A well-known page that may not be there: many sites answer 401, 403 or 405 for one instead of 404
  if (optional && response.status >= 400 && response.status < 500) {
    await response.body?.cancel();
    return null;
  }
  if (response.status !== 200) throw new AddressProblem('The App did not return its sign-in details. ' + HOLD);
  return publicJson(response, optional);
}

const normalized = (resource: string) => resource.replace(/\/$/, '');
const endpoint = async (value: unknown) => value === undefined ? null : publicAddress(value);
function strings(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string' && item.trim())) throw changed();
  return value;
}

async function discover(resource: string, signal: AbortSignal): Promise<Json | null> {
  const site = new URL(resource);
  const probe = await addressFetch(resource, { signal, headers: { Accept: 'application/json, text/event-stream' } });
  const challenge = probe.headers.get('www-authenticate') ?? '';
  await probe.body?.cancel();
  if (![200, 401, 403, 404, 405].includes(probe.status)) throw new AddressProblem('The App did not answer the connection check. ' + HOLD);
  // Quoted or not: some Apps leave the quotes off
  const advertised = [...challenge.matchAll(/(?:^|[\s,])resource_metadata\s*=\s*(?:"([^"]+)"|([^\s,"]+))/ig)];
  if (/\bresource_metadata\b/i.test(challenge) && advertised.length !== 1) throw changed();
  const root = site.origin + '/.well-known/oauth-protected-resource';
  const atPath = root + (site.pathname === '/' ? '' : site.pathname);
  const description = advertised.length
    ? await metadata(advertised[0][1] ?? advertised[0][2], signal)
    : (await metadata(atPath, signal, true)) ?? (atPath !== root ? await metadata(root, signal, true) : null);
  if (!description) {
    // No page about the resource: an App that is its own sign-in publishes the details at its own origin. A page that
    // names anyone else as the issuer is not used, and the owner can still enter the addresses
    const own = await metadata(site.origin + '/.well-known/oauth-authorization-server', signal, true);
    return own && typeof own.issuer === 'string' && normalized(own.issuer) === site.origin ? checkedIssuerReply(own) : null;
  }
  if (typeof description.resource !== 'string' || normalized(description.resource) !== normalized(resource)) {
    throw new AddressProblem('The App named a different resource. ' + HOLD);
  }
  const issuers = strings(description.authorization_servers);
  if (issuers.length !== 1) throw new AddressProblem('The App did not identify one sign-in issuer. ' + HOLD);
  const issuer = await publicAddress(issuers[0]);
  const base = new URL(issuer);
  if (base.search) throw changed();
  const suffix = base.pathname === '/' ? '' : base.pathname;
  const details = await metadata(base.origin + '/.well-known/oauth-authorization-server' + suffix, signal, true)
    ?? await metadata(base.origin + '/.well-known/openid-configuration' + suffix, signal, true)
    ?? (suffix ? await metadata(normalized(issuer) + '/.well-known/openid-configuration', signal, true) : null);
  if (!details || details.issuer !== issuer) throw new AddressProblem('The sign-in issuer did not match exactly. ' + HOLD);
  return checkedIssuerReply(details);
}

function checkedIssuerReply(details: Json): Json {
  if ('authorization_response_iss_parameter_supported' in details && typeof details.authorization_response_iss_parameter_supported !== 'boolean') throw changed();
  return details;
}

const listed = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

/** How the secret will be sent. An App that lists nothing means client_secret_basic (RFC 7591 2). */
function tokenMethod(supported: string[]): string {
  if (!supported.length) return 'client_secret_basic';
  return ['none', 'client_secret_post', 'client_secret_basic'].find((method) => supported.includes(method)) ?? supported[0];
}

export function plainAddress(resource: string): AddressDetails {
  return {
    resource, issuer: null, authorizeUrl: null, tokenUrl: null, registrationUrl: null, revocationUrl: null,
    scopes: '', offersRead: false, requireIss: false, metadataId: null, manual: [],
  };
}

export async function checkAddress(resource: string, oauth: boolean, typed: ManualAddresses, signal: AbortSignal): Promise<AddressDetails> {
  await publicAddress(resource);
  if (!oauth) {
    const probe = await addressFetch(resource, { signal, headers: { Accept: 'application/json, text/event-stream' } });
    await probe.body?.cancel();
    if (![200, 401, 403, 405].includes(probe.status)) throw new AddressProblem('The App did not answer this check. ' + HOLD);
    return plainAddress(resource);
  }
  const details = await discover(resource, signal);
  const found = {
    authorizeUrl: await endpoint(details?.authorization_endpoint),
    tokenUrl: await endpoint(details?.token_endpoint),
    registrationUrl: await endpoint(details?.registration_endpoint),
    revocationUrl: await endpoint(details?.revocation_endpoint),
  };
  if (details && (!found.authorizeUrl || !found.tokenUrl)) throw changed();
  const manual: string[] = [];
  const chosen = { ...found };
  for (const key of Object.keys(found) as (keyof typeof found)[]) {
    if (typed[key] && typed[key] !== found[key]) {
      manual.push(key);
      chosen[key] = await publicAddress(typed[key]);
    }
  }
  if (!chosen.authorizeUrl || !chosen.tokenUrl) throw new AddressProblem('No issuer could be checked. Enter the sign-in and token addresses, then check again.');
  const supported = strings(details?.scopes_supported);
  const scopes = resolveRequestedScopes(typed.scopes, supported) ?? '';
  const requireIss = details?.authorization_response_iss_parameter_supported === true;
  return {
    resource, issuer: details ? String(details.issuer) : null, ...chosen, scopes, requireIss, manual,
    offersRead: supported.includes('read') && !manual.length,
    metadataId: details ? fingerprint([details.issuer, found, requireIss, supported.slice().sort()]) : null,
    tokenMethods: listed(details?.token_endpoint_auth_methods_supported),
    renews: listed(details?.grant_types_supported).includes('refresh_token'),
  };
}

export function callbackFor(details: AddressDetails, clientId: string | undefined, registrationId: string): string {
  const base = getOAuthCallbackUrl();
  if (!base) throw new AddressProblem('The return address has not been configured. ' + HOLD);
  const issuer = details.issuer ?? [details.authorizeUrl, details.tokenUrl, details.registrationUrl];
  const key = clientId ? ['shared', issuer, clientId] : ['registration', issuer, registrationId];
  return httpsAddress(base + '/' + fingerprint(key));
}

export async function registerClient(details: AddressDetails, callback: string, signal: AbortSignal) {
  if (!details.registrationUrl) throw new AddressProblem('Enter the client ID registered for this sign-in and check again.');
  const response = await addressFetch(details.registrationUrl, {
    signal, method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      client_name: 'Universe', redirect_uris: [callback], response_types: ['code'],
      // Renewal is asked for when the App lists it: an App that holds a client to what it registered gives no refresh
      // token otherwise, and the person has to sign in again when the first token ends
      grant_types: details.renews ? ['authorization_code', 'refresh_token'] : ['authorization_code'],
      // Always said, "none" too: left out, it means client_secret_basic
      token_endpoint_auth_method: tokenMethod(details.tokenMethods ?? []),
    }),
  });
  if (![200, 201].includes(response.status)) throw new AddressProblem('The App could not register this connection. ' + HOLD);
  const client = await publicJson(response);
  if (typeof client.client_id !== 'string' || !client.client_id.trim()
    || ('client_secret' in client && typeof client.client_secret !== 'string')
    || ('redirect_uris' in client && (strings(client.redirect_uris).length !== 1 || strings(client.redirect_uris)[0] !== callback))) throw changed();
  return { clientId: client.client_id, clientSecret: client.client_secret as string | undefined };
}
