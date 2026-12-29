import { prisma } from '@/lib/db';
import { decryptApiKey } from '@/lib/encryption';
import { parseOAuthConfig } from '@/lib/mcp/oauth-token';
import { AddressProblem, changed, checkAddress, fingerprint, HOLD, plainAddress, publicAddress, type AddressDetails, type ManualAddresses } from './address-metadata';
import { MCP_REQUEST_TIMEOUT_MS } from './request-timeout';

export { AddressProblem, HOLD };
export type AddressTarget = { connectionId: string } | { serverId: string };
export type ConnectionSecrets = { serverUrl: string; authType: string; authConfig: string | null };
export type AddressApproval = AddressDetails & {
  id: string;
  authType: string;
  client: string | null;
  callback: string | null;
  typed: ManualAddresses;
  lookOnly: boolean;
  /** Written once by the migration for an App connected before addresses were approved. Never by Connect. */
  legacy?: boolean;
};

export async function readAddressApproval(target: AddressTarget): Promise<AddressApproval | null> {
  const connection = 'connectionId' in target ? target.connectionId : null;
  const server = 'serverId' in target ? target.serverId : null;
  const rows = await prisma.$queryRaw<{ approval: AddressApproval }[]>`
    SELECT approval FROM app_address_approvals
    WHERE (connection_id = ${connection} OR server_id = ${server}) AND approved_at IS NOT NULL
    ORDER BY approved_at DESC LIMIT 1`;
  return rows[0]?.approval ?? null;
}

export function matchesDetails(a: AddressDetails, b: AddressDetails): boolean {
  return a.resource === b.resource && a.issuer === b.issuer && a.authorizeUrl === b.authorizeUrl
    && a.tokenUrl === b.tokenUrl && a.registrationUrl === b.registrationUrl && a.revocationUrl === b.revocationUrl
    && a.offersRead === b.offersRead && a.scopes === b.scopes && a.requireIss === b.requireIss && a.metadataId === b.metadataId;
}

export function requestedAccess(details: AddressDetails, lookOnly: boolean): string {
  return lookOnly && details.offersRead ? 'read' : details.scopes;
}

// A request, a project limit or a missing scope response does not prove what the App granted.
export function addressAccess(approval: AddressApproval, row: ConnectionSecrets): 'app' | 'universe' | 'off' {
  if (!approval.lookOnly) return 'off';
  if (!approval.offersRead || row.authType !== 'oauth' || !row.authConfig) return 'universe';
  const config = parseOAuthConfig(decryptApiKey(row.authConfig));
  return config?.addressId === approval.id && config.accessToken && config.scopes === 'read'
    && config.grantedScopes === 'read' && config.resource === approval.resource && row.serverUrl === approval.resource
    ? 'app' : 'universe';
}

/**
 * The approval that lets this connection be used. `signingIn` is a new sign-in on the App's page, which always needs an approval the
 * person gave on the check screen. An App connected before that screen existed keeps working and renewing at the address it had then
 * (a refresh inside an existing grant needs no tap); signing in again, or another address, goes through Connect.
 */
export async function assertApprovedAddress(target: AddressTarget, row: ConnectionSecrets, { signingIn = false } = {}): Promise<AddressApproval> {
  const binding = await readAddressApproval(target);
  if (binding?.legacy) {
    if (signingIn) throw new AddressProblem('This App needs a new return address. ' + HOLD);
    if (binding.resource !== row.serverUrl || binding.authType !== row.authType) throw changed();
    await publicAddress(row.serverUrl);
    return binding;
  }
  if (!binding) {
    // Existing fixed-address links without browser sign-in keep using the original address only.
    // New links and any change to an address must go through Connect.
    if (row.authType === 'oauth') throw new AddressProblem('This App needs a new return address. ' + HOLD);
    const details = plainAddress(await publicAddress(row.serverUrl));
    return { ...details, id: 'legacy', authType: row.authType, client: null, typed: {}, callback: null, lookOnly: true };
  }
  if (binding.resource !== row.serverUrl || binding.authType !== row.authType) throw changed();
  if (row.authType === 'oauth') {
    const config = row.authConfig ? parseOAuthConfig(decryptApiKey(row.authConfig)) : null;
    if (!config || !binding.callback || (config.registrationUrl ?? null) !== binding.registrationUrl || config.addressId !== binding.id || config.resource !== binding.resource
      || config.issuer !== binding.issuer || !config.clientId || fingerprint(config.clientId) !== binding.client
      || config.tokenUrl !== binding.tokenUrl || config.authorizeUrl !== binding.authorizeUrl
      || (config.revocationUrl ?? null) !== binding.revocationUrl || (config.scopes ?? '') !== requestedAccess(binding, binding.lookOnly)) throw changed();
    await publicAddress(binding.callback);
    const current = await checkAddress(row.serverUrl, true, binding.typed, AbortSignal.timeout(MCP_REQUEST_TIMEOUT_MS));
    if (!matchesDetails(binding, current)) throw changed();
  } else {
    await publicAddress(row.serverUrl);
  }
  return binding;
}

/** Only the callback registered for this client and issuer may return its state. An advertised iss is mandatory. */
export function verifyIssuerReply(url: URL, approval: AddressApproval, state: { addressId?: string; redirectUri?: string; resource?: string }) {
  if (!approval.callback || approval.id !== state.addressId || approval.resource !== state.resource || state.redirectUri !== approval.callback) throw changed();
  const values = url.searchParams.getAll('iss');
  const sameIssuer = values.length === 1 && !!approval.issuer && values[0] === approval.issuer;
  const exactCallback = new URL(approval.callback).pathname === url.pathname;
  if (!exactCallback || ((approval.requireIss || values.length) && !sameIssuer)
    || url.searchParams.getAll('code').length !== 1 || url.searchParams.getAll('state').length !== 1) throw changed();
}
