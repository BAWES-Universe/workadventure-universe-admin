import { prisma } from '@/lib/db';
import { encryptApiKey } from '@/lib/encryption';
import { createConnection } from '@/lib/app-connections';
import { getManagedConnection } from '@/lib/app-team-access';
import { actionSchema, addressAction, addressRepairs } from '@/lib/mcp/address-actions';
import { addressAccess, assertApprovedAddress, verifyIssuerReply, type AddressApproval } from '@/lib/mcp/address-consent';
import { callbackFor, checkAddress, httpsAddress, plainAddress } from '@/lib/mcp/address-metadata';
import { applyRefreshResult } from '@/lib/mcp/oauth-token';
import { checkOutboundUrl, pinnedFetch } from '@/lib/mcp/outbound-guard';

jest.mock('@/lib/db', () => ({
  prisma: {
    $queryRaw: jest.fn(), $executeRaw: jest.fn(), $transaction: jest.fn(),
    appConnection: { findMany: jest.fn(), updateMany: jest.fn() },
    botMcpServer: { findMany: jest.fn() },
  },
}));
jest.mock('@/lib/app-connections', () => ({ createConnection: jest.fn() }));
jest.mock('@/lib/app-team-access', () => ({ getManagedConnection: jest.fn() }));
jest.mock('@/lib/bot-actions', () => ({ endApprovalsForServers: jest.fn() }));
jest.mock('@/lib/tool-signin', () => ({ markToolReconnected: jest.fn() }));
jest.mock('@/lib/mcp/outbound-guard', () => ({
  ...jest.requireActual('@/lib/mcp/outbound-guard'),
  checkOutboundUrl: jest.fn(), pinnedFetch: jest.fn(),
}));

const resource = 'https://app.example.com/mcp';
const issuer = 'https://login.example.com/tenant';
const authorization = {
  issuer,
  authorization_endpoint: issuer + '/authorize',
  token_endpoint: issuer + '/token',
  revocation_endpoint: issuer + '/revoke',
  registration_endpoint: issuer + '/clients',
  authorization_response_iss_parameter_supported: true,
  scopes_supported: ['read', 'write'],
};
const actor = 'owner';
const input = { name: 'Example', address: resource, authType: 'oauth', typed: {} } as const;
const publicRequest = pinnedFetch as jest.Mock;
const outbound = checkOutboundUrl as jest.Mock;
const reserve = prisma.$executeRaw as jest.Mock;
const original = { ...process.env };
const reply = (value: unknown) => new Response(JSON.stringify(value));
const publicInfo = (url: string) => {
  if (url === resource) return new Response(null, { status: 401 });
  if (url === 'https://app.example.com/.well-known/oauth-protected-resource/mcp') {
    return reply({ resource: resource + '/', authorization_servers: [issuer] });
  }
  if (url === 'https://login.example.com/.well-known/oauth-authorization-server/tenant') return reply(authorization);
  if (url === authorization.registration_endpoint) return reply({ client_id: 'client', client_secret: 'secret' });
  throw new Error('Unexpected network request');
};

beforeEach(() => {
  process.env.ADMIN_API_URL = 'https://orbit.example.com';
  process.env.ENCRYPTION_KEY = 'a'.repeat(64);
  jest.resetAllMocks();
  publicRequest.mockImplementation(publicInfo);
  outbound.mockResolvedValue({ allowed: true });
  reserve.mockResolvedValue(1);
  (prisma.$transaction as jest.Mock).mockImplementation(fn => fn(prisma));
  (createConnection as jest.Mock).mockResolvedValue({ id: 'made' });
});
afterAll(() => { process.env = original; });

async function check() {
  const result = await addressAction(actor, { action: 'check', input });
  if (!('ticket' in result) || !result.ticket) throw new Error('Expected a check ticket');
  return result;
}

it('does not contact an App for a preview or accept credentials at Check', async () => {
  expect(await addressAction(actor, { action: 'preview', target: {} })).toEqual({});
  expect(actionSchema.safeParse({ action: 'check', input: { ...input, secret: 'secret' } }).success).toBe(false);
  expect(actionSchema.safeParse({ action: 'check', input, headers: { Authorization: 'secret' } }).success).toBe(false);
  expect(publicRequest).not.toHaveBeenCalled();
  expect(outbound).not.toHaveBeenCalled();
});

it('shows public metadata from the exact issuer path, then registers once only after the owner connects', async () => {
  const card = await check();
  expect(card).toMatchObject({ resource, issuer, authorizeUrl: authorization.authorization_endpoint,
    revocationUrl: authorization.revocation_endpoint, offersRead: true, requireIss: true });
  expect(publicRequest).toHaveBeenCalledTimes(3);
  for (const [, options] of publicRequest.mock.calls) {
    expect(options).toEqual({ signal: expect.anything(), headers: { Accept: expect.any(String) } });
  }
  expect(reserve).not.toHaveBeenCalled();
  const connect = { action: 'connect', ticket: card.ticket, lookOnly: true } as const;
  await expect(addressAction('another-person', connect)).rejects.toThrow();
  expect(publicRequest).toHaveBeenCalledTimes(3);
  const made = await addressAction(actor, connect);
  expect(made).toMatchObject({ connectionId: 'made', oauth: true });
  expect(JSON.stringify(made)).not.toContain('secret');
  const registrations = () => publicRequest.mock.calls.filter(([, init]) => init.method === 'POST');
  expect(registrations()).toHaveLength(1);
  expect(JSON.parse(registrations()[0][1].body)).toMatchObject({ redirect_uris: [card.callback] });
  const config = JSON.parse((createConnection as jest.Mock).mock.calls[0][1].authConfig);
  expect(config).toMatchObject({ resource, issuer, scopes: 'read', clientSecret: 'secret' });
  expect(config.grantedScopes).toBeUndefined();
  const approval: AddressApproval = JSON.parse(reserve.mock.calls[1][1]);
  expect(approval.id).toBe(config.addressId);
  expect(JSON.stringify(approval)).not.toContain('secret');
  reserve.mockResolvedValueOnce(0);
  await expect(addressAction(actor, connect)).rejects.toThrow(/already/);
  expect(registrations()).toHaveLength(1);
  expect(createConnection).toHaveBeenCalledTimes(1);

  (prisma.$queryRaw as jest.Mock).mockResolvedValue([{ approval }]);
  const row = { serverUrl: resource, authType: 'oauth', authConfig: encryptApiKey(JSON.stringify(config)) };
  const target = { connectionId: 'made' };
  await expect(assertApprovedAddress(target, row)).resolves.toEqual(approval);
  await expect(assertApprovedAddress(target, { ...row, serverUrl: resource + '/changed' })).rejects.toThrow();
  const altered = { ...config, tokenUrl: 'https://other.example.com/token' };
  await expect(assertApprovedAddress(target, { ...row, authConfig: encryptApiKey(JSON.stringify(altered)) })).rejects.toThrow();
  publicRequest.mockImplementation(url => url.includes('oauth-authorization-server') ? reply({ ...authorization, issuer: issuer + '/new' }) : publicInfo(url));
  await expect(assertApprovedAddress(target, row)).rejects.toThrow(/issuer/);
});

it.each(['issuer', 'token_endpoint', 'registration_endpoint', 'authorization_endpoint', 'revocation_endpoint'])(
  'stops before registration when %s changes after Check', async field => {
    const card = await check();
    publicRequest.mockImplementation(url => url.includes('oauth-authorization-server') ?
      reply({ ...authorization, [field]: 'https://other.example.com/changed' }) : publicInfo(url));
    await expect(addressAction(actor, { action: 'connect', ticket: card.ticket, lookOnly: true })).rejects.toThrow();
    expect(reserve).not.toHaveBeenCalled();
    expect(createConnection).not.toHaveBeenCalled();
    expect(publicRequest.mock.calls.some(([, init]) => init.method === 'POST')).toBe(false);
  }
);

it('refuses a mismatched resource and a DNS change at a separate token host', async () => {
  publicRequest.mockImplementation(url => url.includes('oauth-protected-resource') ?
    reply({ resource: resource + '2', authorization_servers: [issuer] }) : publicInfo(url));
  await expect(check()).rejects.toThrow(/different resource/);
  publicRequest.mockImplementation(publicInfo);
  outbound.mockImplementation(async url => ({ allowed: url !== authorization.token_endpoint }));
  await expect(check()).rejects.toThrow(/public/);
  expect(reserve).not.toHaveBeenCalled();
});

it.each(['http://app.example.com', 'https://127.0.0.1', 'https://user:pass@app.example.com',
  'https://app.example.com/#fragment', 'https://app.example.com/?token=private', 'https://[::1]'])(
  'refuses %s without a request', address => {
    expect(() => httpsAddress(address)).toThrow();
    expect(publicRequest).not.toHaveBeenCalled();
  }
);

it('shows the destination site of a blocked redirect without following it or displaying its query', async () => {
  publicRequest.mockResolvedValue(new Response(null, { status: 307, headers: { location: 'https://other.example.com/?code=private' } }));
  await expect(check()).rejects.toThrow(/redirect to https:\/\/other.example.com\. It was stopped/);
  expect(publicRequest).toHaveBeenCalledTimes(1);
});

it('allows explicitly entered endpoints when there is no metadata, without inventing an issuer', async () => {
  publicRequest.mockImplementation(() => new Response(null, { status: 404 }));
  const typed = { authorizeUrl: authorization.authorization_endpoint, tokenUrl: authorization.token_endpoint,
    registrationUrl: authorization.registration_endpoint };
  const details = await checkAddress(resource, true, typed, new AbortController().signal);
  expect(details).toMatchObject({ issuer: null, manual: ['authorizeUrl', 'tokenUrl', 'registrationUrl'], offersRead: false });
  await expect(checkAddress(resource, true, { ...typed, tokenUrl: 'http://example.com' }, new AbortController().signal)).rejects.toThrow();
});

it('requires the approved client callback, exact issuer and exact resource even with a valid code', () => {
  const details = { ...plainAddress(resource), issuer, requireIss: true };
  const callback = callbackFor(details, 'client', 'id');
  const approval: AddressApproval = { ...details, id: 'id', authType: 'oauth', typed: {}, callback, client: 'hash', lookOnly: true };
  const state = { addressId: 'id', redirectUri: callback, resource };
  const replyAt = (address: string, proof = issuer) => new URL(address + '?code=c&state=s&iss=' + encodeURIComponent(proof));
  expect(() => verifyIssuerReply(replyAt(callback), approval, state)).not.toThrow();
  expect(() => verifyIssuerReply(replyAt(callback, issuer + '/'), approval, state)).toThrow();
  expect(() => verifyIssuerReply(replyAt(callbackFor(details, 'other', 'id')), approval, state)).toThrow();
  expect(() => verifyIssuerReply(replyAt(callback), approval, { ...state, resource: resource + '/' })).toThrow();
  const bare = new URL(callback + '?state=s&code=c');
  expect(() => verifyIssuerReply(bare, approval, state)).toThrow();
  expect(() => verifyIssuerReply(bare, { ...approval, requireIss: false }, state)).not.toThrow();
  const duplicate = replyAt(callback);
  duplicate.searchParams.append('iss', issuer);
  expect(() => verifyIssuerReply(duplicate, approval, state)).toThrow();
});

it('only reports read access at the App for the exact read grant delivered with the current token', () => {
  const approval: AddressApproval = { ...plainAddress(resource), issuer, offersRead: true,
    id: 'id', authType: 'oauth', typed: {}, callback: 'https://orbit.example.com', client: 'hash', lookOnly: true };
  const granted = { addressId: 'id', resource, scopes: 'read', accessToken: 'current', grantedScopes: 'read' };
  const row = (config: unknown) => ({ serverUrl: resource, authType: 'oauth', authConfig: encryptApiKey(JSON.stringify(config)) });
  expect(addressAccess(approval, row(granted))).toBe('app');
  for (const grantedScopes of [undefined, 'read write', 'project', 'files:read', 'READ']) {
    expect(addressAccess(approval, row({ ...granted, grantedScopes }))).toBe('universe');
  }
  expect(addressAccess({ ...approval, offersRead: false }, row(granted))).toBe('universe');
  expect(addressAccess({ ...approval, lookOnly: false }, row(granted))).toBe('off');
  const rotated = applyRefreshResult(granted, { access_token: 'replacement' });
  expect(addressAccess(approval, row(rotated))).toBe('universe');
});

it('preserves a newer sign-in when a credentials update races with Connect', async () => {
  const row = { id: 'made', source: 'link', kind: 'mcp', updatedAt: new Date(), authType: 'bearer', serverUrl: resource };
  (getManagedConnection as jest.Mock).mockResolvedValue(row);
  const card = await addressAction(actor, { action: 'check', input: { ...input, connectionId: row.id, authType: 'bearer' } });
  if (!('ticket' in card) || !card.ticket) throw new Error('Expected ticket');
  const update = prisma.appConnection.updateMany as jest.Mock;
  update.mockResolvedValue({ count: 0 });
  await expect(addressAction(actor, { action: 'connect', ticket: card.ticket, lookOnly: true, secret: 'new-key' })).rejects.toThrow();
  expect(update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: row.id, updatedAt: row.updatedAt } }));
  expect(update.mock.calls[0][0].data.authConfig).not.toContain('new-key');
});

it('lists old addresses and unbound OAuth before rollout without contacting Apps or returning credentials', async () => {
  (prisma.appConnection.findMany as jest.Mock).mockResolvedValue([{ id: 'mine', name: 'Sheets', authType: 'oauth', serverUrl: resource }]);
  (prisma.botMcpServer.findMany as jest.Mock).mockResolvedValue([{ id: 'old', botId: 'b', name: 'Files', authType: 'none', serverUrl: 'http://old.example.com' }]);
  (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);
  expect(await addressRepairs(actor)).toEqual([
    { name: 'Sheets', target: { connectionId: 'mine' }, reason: expect.stringContaining('issuer') },
    { name: 'Files', target: { serverId: 'old', botId: 'b' }, reason: expect.stringContaining('https') },
  ]);
  expect(publicRequest).not.toHaveBeenCalled();
});

const signal = () => new AbortController().signal;
const ownOrigin = 'https://app.example.com';
const ownDetails = { issuer: ownOrigin, authorization_endpoint: ownOrigin + '/authorize', token_endpoint: ownOrigin + '/token', registration_endpoint: ownOrigin + '/clients' };

it.each([404, 401, 403, 405])('uses the sign-in page at the App’s own origin when it has no resource page (%s)', async status => {
  publicRequest.mockImplementation((url: string) => url === ownOrigin + '/.well-known/oauth-authorization-server'
    ? reply(ownDetails) : new Response(null, { status: url === resource ? 401 : status }));
  expect(await checkAddress(resource, true, {}, signal())).toMatchObject({
    issuer: ownOrigin, authorizeUrl: ownDetails.authorization_endpoint, tokenUrl: ownDetails.token_endpoint, manual: [],
  });
});

it('does not use an origin page that names another issuer', async () => {
  publicRequest.mockImplementation((url: string) => url === ownOrigin + '/.well-known/oauth-authorization-server'
    ? reply({ ...ownDetails, issuer }) : new Response(null, { status: url === resource ? 401 : 404 }));
  await expect(checkAddress(resource, true, {}, signal())).rejects.toThrow(/Enter the sign-in and token addresses/);
});

it('still stops when a well-known page fails on the App’s side', async () => {
  publicRequest.mockImplementation((url: string) => new Response(null, { status: url === resource ? 401 : 500 }));
  await expect(checkAddress(resource, true, {}, signal())).rejects.toThrow(/did not return/);
});

it('reads a resource page named without quotes', async () => {
  const named = 'https://app.example.com/metadata';
  publicRequest.mockImplementation((url: string) => {
    if (url === resource) return new Response(null, { status: 401, headers: { 'www-authenticate': `Bearer resource_metadata=${named}, error="invalid_token"` } });
    if (url === named) return reply({ resource, authorization_servers: [issuer] });
    return publicInfo(url);
  });
  expect(await checkAddress(resource, true, {}, signal())).toMatchObject({ issuer });
});


it('takes a site’s own web page for a well-known path as no page, but not for the page the App named', async () => {
  const web = () => new Response('<!doctype html><title>Home</title>', { status: 200 });
  publicRequest.mockImplementation((url: string) => url === resource ? new Response(null, { status: 401 }) : web());
  const typed = { authorizeUrl: authorization.authorization_endpoint, tokenUrl: authorization.token_endpoint };
  expect(await checkAddress(resource, true, typed, signal())).toMatchObject({ issuer: null, manual: ['authorizeUrl', 'tokenUrl'] });
  publicRequest.mockImplementation((url: string) => url === resource
    ? new Response(null, { status: 401, headers: { 'www-authenticate': `Bearer resource_metadata="${ownOrigin}/metadata"` } }) : web());
  await expect(checkAddress(resource, true, typed, signal())).rejects.toThrow(/details have changed/);
});
