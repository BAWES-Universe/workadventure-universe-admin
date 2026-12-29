import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { decryptApiKey, encryptApiKey } from '@/lib/encryption';
import { canManageBotMcpServers } from '@/lib/bot-permissions';
import { claimAppSlot } from '@/lib/bot-limits';
import { endApprovalsForServers } from '@/lib/bot-actions';
import { markToolReconnected } from '@/lib/tool-signin';
import { createConnection, markConnectionReconnected } from '@/lib/app-connections';
import { getManagedConnection } from '@/lib/app-team-access';
import { createMcpServerSchema } from './server-input';
import { parseOAuthConfig } from './oauth-token';
import { MCP_REQUEST_TIMEOUT_MS, OAUTH_STATE_SECONDS } from './request-timeout';
import { requestedAccess, matchesDetails, type AddressApproval } from './address-consent';
import { AddressProblem, callbackFor, changed, checkAddress, fingerprint, HOLD, httpsAddress, publicAddress, registerClient, type AddressDetails, type ManualAddresses } from './address-metadata';

const auth = z.enum(['oauth', 'none', 'bearer', 'api-key']);
const field = z.string().trim().min(1).optional();
const manual = z.object({ authorizeUrl: field, tokenUrl: field, registrationUrl: field, revocationUrl: field, clientId: field, scopes: field }).strict();
const target = z.object({ connectionId: field, catalogKey: field, botId: field, serverId: field }).strict();
const input = target.extend({
  name: z.string().trim().min(1).max(255), address: z.string().min(1), authType: auth, typed: manual,
});
export const actionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('preview'), target }).strict(),
  z.object({ action: z.literal('check'), input }).strict(),
  z.object({ action: z.literal('connect'), ticket: z.string().min(1), lookOnly: z.boolean(), secret: field, headers: z.record(z.string(), z.string()).optional() }).strict(),
]);
type Action = z.infer<typeof actionSchema>;
type Target = z.infer<typeof target>;
type Input = z.infer<typeof input>;
type Ticket = {
  purpose: 'app-address'; actor: string; id: string; expires: number;
  input: Input; details: AddressDetails; callback: string | null; version: string;
};

const unavailable = () => new AddressProblem('This App is not available to this account.');
const visibleDetails = (row: { authType: string; authConfig: string | null }): ManualAddresses => {
  if (row.authType !== 'oauth' || !row.authConfig) return {};
  const config = parseOAuthConfig(decryptApiKey(row.authConfig));
  return manual.parse(Object.fromEntries(Object.keys(manual.shape)
    .filter((key) => typeof config?.[key] === 'string' && config[key])
    .map((key) => [key, config?.[key]])));
};

/** Resolve ownership and listed configuration from Orbit on each tap. No calls to the App here. */
async function context(actor: string, ref: Target) {
  if ((ref.botId && (ref.connectionId || ref.catalogKey)) || (ref.serverId && !ref.botId)) throw unavailable();
  if (ref.botId) {
    const bot = await prisma.bot.findUnique({ where: { id: ref.botId }, select: { id: true, createdById: true, ownerId: true, roomId: true, deletedAt: true } });
    const person = await prisma.user.findUnique({ where: { id: actor }, select: { email: true } });
    if (!bot || bot.deletedAt || !person || !await canManageBotMcpServers(actor, person.email, bot)) throw unavailable();
  }
  const server = ref.serverId ? await prisma.botMcpServer.findFirst({ where: { id: ref.serverId, botId: ref.botId, connectionId: null } }) : null;
  if (ref.serverId && !server) throw unavailable();
  const connection = ref.connectionId ? await getManagedConnection(ref.connectionId, actor) : null;
  if (ref.connectionId && (!connection || connection.kind !== 'mcp' || !['listed', 'link'].includes(connection.source))) throw unavailable();
  if (ref.catalogKey && connection && ref.catalogKey !== connection.catalogKey) throw unavailable();
  const key = connection?.catalogKey ?? ref.catalogKey;
  const catalog = key ? await prisma.appCatalogEntry.findFirst({ where: { key, enabled: true } }) : null;
  if (key && !catalog) throw unavailable();
  const listed = catalog && !connection ? await prisma.appConnection.findFirst({ where: { ownerId: actor, catalogKey: key } }) : null;
  const current = server ?? connection ?? listed;
  const row = catalog ?? current;
  const version = fingerprint([current?.id, current?.updatedAt, catalog?.id, catalog?.updatedAt]);
  return { row, current, catalog, server, version };
}

function openTicket(actor: string, ticket: string): Ticket {
  let data: Ticket;
  try { data = JSON.parse(decryptApiKey(ticket)); } catch { throw changed(); }
  if (!data || data.purpose !== 'app-address' || data.actor !== actor || !(data.expires > Date.now())) throw changed();
  return data;
}

export async function addressAction(actor: string, action: Action) {
  if (action.action === 'preview') {
    const { row, catalog } = await context(actor, action.target);
    if (!row) return {};
    return {
      address: row.serverUrl, name: row.name, authType: row.authType, typed: visibleDetails(row),
      listed: !!catalog, hasHeaders: !!row.headers,
    };
  }
  if (action.action === 'check') {
    const request = action.input;
    const { catalog, version } = await context(actor, request);
    // A listed client's secret may only be used with its own administrator-configured addresses.
    if (catalog) {
      if (request.address !== catalog.serverUrl || request.authType !== catalog.authType) throw changed();
      request.typed = visibleDetails(catalog);
      request.name = catalog.name;
    }
    const oauth = request.authType === 'oauth';
    const details = await checkAddress(request.address, oauth, request.typed, AbortSignal.timeout(MCP_REQUEST_TIMEOUT_MS));
    const id = randomUUID();
    const callback = oauth ? callbackFor(details, request.typed.clientId, id) : null;
    if (callback) await publicAddress(callback);
    const receipt: Ticket = {
      purpose: 'app-address', actor, id, expires: Date.now() + OAUTH_STATE_SECONDS * 1000,
      input: request, details, callback, version,
    };
    return {
      ...details, callback, ticket: encryptApiKey(JSON.stringify(receipt)), listed: !!catalog,
      clientId: request.typed.clientId, needsClient: oauth && !details.registrationUrl && !request.typed.clientId,
    };
  }

  const ticket = openTicket(actor, action.ticket);
  const { input: request, details, id, callback } = ticket;
  const { current, catalog, server, version } = await context(actor, request);
  if (version !== ticket.version) throw changed();
  const oauth = request.authType === 'oauth';
  const signal = AbortSignal.timeout(MCP_REQUEST_TIMEOUT_MS);
  const now = await checkAddress(request.address, oauth, request.typed, signal);
  if (!matchesDetails(details, now)) throw changed();
  const clientId = request.typed.clientId;
  if (oauth && (!callback || callbackFor(details, clientId, id) !== callback || (!clientId && !details.registrationUrl))) throw changed();
  if (callback) await publicAddress(callback);
  const credential = request.authType === 'api-key' || request.authType === 'bearer';
  if (credential && !action.secret) throw new AddressProblem('Enter the App key to connect.');
  if (catalog && (action.secret || action.headers)) throw changed();
  // Reserving the receipt before registration makes double taps and concurrent submissions one use.
  const reserved = await prisma.$executeRaw`
    INSERT INTO app_address_approvals (id, approved_by) VALUES (${id}, ${actor}) ON CONFLICT DO NOTHING`;
  if (!reserved) throw new AddressProblem('This check has already been used. Return to Apps or check the connection again.');
  let config: string | null = credential ? action.secret! : null;
  let client: string | null = null;
  if (oauth && callback) {
    const fixed = catalog?.authConfig ? parseOAuthConfig(decryptApiKey(catalog.authConfig)) : null;
    const identity = clientId
      ? { clientId, clientSecret: catalog ? fixed?.clientSecret : action.secret }
      : await registerClient(details, callback, signal);
    client = fingerprint(identity.clientId);
    config = JSON.stringify({
      ...identity, authorizeUrl: details.authorizeUrl, tokenUrl: details.tokenUrl,
      registrationUrl: details.registrationUrl, revocationUrl: details.revocationUrl,
      issuer: details.issuer, scopes: requestedAccess(details, action.lookOnly), resource: details.resource, addressId: id,
    });
  }
  const headers = catalog ? (catalog.headers as Record<string, string> | null) ?? undefined : action.headers;
  const data = createMcpServerSchema.safeParse({ name: request.name, serverUrl: details.resource, authType: request.authType, authConfig: config, headers });
  if (!data.success) throw new AddressProblem('Check the App name, key and extra headers. ' + HOLD);
  const approval: AddressApproval = {
    ...details, authType: request.authType, id, client, callback, lookOnly: action.lookOnly,
    typed: { ...request.typed, clientId: undefined },
  };
  const result = await prisma.$transaction(async (tx) => {
    if (catalog) {
      const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM app_catalog_entries
        WHERE id = ${catalog.id} AND enabled AND updated_at = ${catalog.updatedAt} FOR SHARE`;
      if (!rows.length) throw changed();
    }
    const values = {
      name: request.name, serverUrl: details.resource, authType: request.authType,
      authConfig: config ? encryptApiKey(config) : null, headers: headers ?? Prisma.DbNull,
      connectedById: actor,
    };
    let connectionId: string | null = null;
    let serverId: string | null = null;
    if (current) {
      const where = { id: current.id, updatedAt: current.updatedAt };
      const replacement = { ...values, signInGeneration: { increment: 1 } };
      if (server) {
        const saved = await tx.botMcpServer.updateMany({
          where: { ...where, botId: request.botId, connectionId: null },
          data: { ...replacement, policyRevision: { increment: 1 }, legacyText: false, lastTestedAt: null, lastTestResult: Prisma.DbNull },
        });
        if (!saved.count) throw changed();
        serverId = current.id;
      } else {
        const saved = await tx.appConnection.updateMany({ where, data: { ...replacement, signInNonce: null } });
        if (!saved.count) throw changed();
        connectionId = current.id;
        await tx.botMcpServer.updateMany({
          where: { connectionId },
          data: { policyRevision: { increment: 1 }, legacyText: false, lastTestedAt: null, lastTestResult: Prisma.DbNull },
        });
      }
      // Never carry an approval or a tool confirmation to the replacement endpoint.
      const servers = server ? [server] : await tx.botMcpServer.findMany({ where: { connectionId }, select: { id: true } });
      const ids = servers.map(row => row.id);
      await endApprovalsForServers(tx, ids);
      await tx.botMcpTool.deleteMany({ where: { serverId: { in: ids } } });
    } else if (request.botId) {
      await claimAppSlot(tx, request.botId);
      const made = await tx.botMcpServer.create({ data: { ...values, botId: request.botId } });
      serverId = made.id;
    } else {
      const made = await createConnection(actor, {
        ...data.data, source: catalog ? 'listed' : 'link', catalogKey: catalog?.key,
      }, tx);
      connectionId = made.id;
    }
    const stored = await tx.$executeRaw`UPDATE app_address_approvals
      SET approval = ${JSON.stringify(approval)}::jsonb, connection_id = ${connectionId}, server_id = ${serverId}, approved_at = clock_timestamp()
      WHERE id = ${id} AND approved_by = ${actor} AND approved_at IS NULL`;
    if (!stored) throw changed();
    return { connectionId, serverId, botId: request.botId, oauth };
  }).catch((error: unknown) => {
    // Two connects of the same listed App at once: the database keeps one, and the other is told so
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw new AddressProblem('This App is already connected. Return to Apps to see it.');
    throw error;
  });
  if (!oauth && current) {
    if (result.connectionId) await markConnectionReconnected(result.connectionId, actor);
    if (result.serverId) await markToolReconnected(result.serverId, actor);
  }
  return result;
}

/** Offline inventory for the signed-in person. No names or addresses are tested against an external site. */
export async function addressRepairs(actor: string) {
  const connections = await prisma.appConnection.findMany({
    where: { ownerId: actor, kind: 'mcp', source: { in: ['listed', 'link'] } },
    select: { id: true, name: true, serverUrl: true, authType: true },
  });
  const servers = await prisma.botMcpServer.findMany({
    where: { connectionId: null, bot: { OR: [{ ownerId: actor }, { createdById: actor }], deletedAt: null } },
    select: { id: true, botId: true, name: true, serverUrl: true, authType: true },
  });
  const result: { name: string; reason: string; target: Target }[] = [];
  for (const row of [...connections, ...servers]) {
    const ref: Target = 'botId' in row && typeof row.botId === 'string' ? { botId: row.botId, serverId: row.id } : { connectionId: row.id };
    let reason = '';
    try { httpsAddress(row.serverUrl); } catch { reason = 'Choose a public https address.'; }
    if (!reason && row.authType === 'oauth') {
      const count = await prisma.$queryRaw<{ id: string }[]>`SELECT id FROM app_address_approvals
        WHERE (connection_id = ${'connectionId' in ref ? row.id : null} OR server_id = ${'serverId' in ref ? row.id : null})
        AND approved_at IS NOT NULL LIMIT 1`;
      if (!count.length) reason = 'Check the sign-in issuer and register the new return address before signing in again.';
    }
    if (reason) result.push({ name: row.name, reason, target: ref });
  }
  return result;
}
