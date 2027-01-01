import { Prisma } from '@prisma/client';
import type { ServerRow } from '@/lib/app-connections';
import { createHash } from 'crypto';
import { decryptApiKey } from '@/lib/encryption';
import { parseOAuthConfig } from '@/lib/mcp/oauth-token';

/**
 * A name for the address and the key or sign-in a bot server was handed. It says it back with each report, so what a call with an earlier one
 * met is not taken as news of the one saved now. A token that renews by itself is the same sign-in, so a sign-in is named by
 * when it was made. Null when there is nothing to name it by (signed in before this was kept): the report is then taken as it comes.
 */
export function credentialStamp(server: { serverUrl: string; authType: string; authConfig?: string | null; headers?: unknown; keyHeader?: string | null }): string | null {
  let secret: unknown = server.authConfig ?? null;
  if (server.authType === 'oauth') {
    try {
      secret = server.authConfig ? parseOAuthConfig(decryptApiKey(server.authConfig))?.signedInAt : null;
    } catch {
      return null;
    }
    if (typeof secret !== 'number') return null;
  }
  const address = URL.canParse(server.serverUrl) ? new URL(server.serverUrl).href : server.serverUrl;
  return createHash('sha256').update(JSON.stringify([address, server.authType, secret, server.headers ?? null, server.keyHeader ?? null])).digest('hex').slice(0, 24);
}

/**
 * The page compares this opaque revision across a Test and a list refresh. Include the grant and the identity of adapter sign-ins.
 * For old OAuth accounts without a sign-in time, any change of the encrypted configuration invalidates the Test.
 */
export function testRevision(server: ServerRow): string {
  const connection = server.connection;
  const revision = [
    server.id, server.botId, server.connectionId, connection?.source, connection?.kind,
    connection?.keyVersion, connection?.providerAccountId, connection?.signInGeneration,
    credentialStamp(server) ?? [server.serverUrl, server.authType, server.authConfig, server.headers, server.keyHeader],
  ];
  return createHash('sha256').update(JSON.stringify(revision)).digest('hex').slice(0, 24);
}

/** Conditions checked by the database at the write, including when a report arrives without an observation time.
 * Never send these fields to the caller: they include the encrypted configuration.
 */
export interface CredentialMatch {
  server: Prisma.BotMcpServerWhereInput;
  connectionId: string | null;
  connection: Prisma.AppConnectionWhereInput;
}

export function credentialMatch(row: ServerRow): CredentialMatch {
  const grant = { id: row.id, botId: row.botId };
  const connectionId = row.connectionId ?? null;
  const current = row.connection ?? row;
  const fields = {
    serverUrl: current.serverUrl,
    authType: current.authType,
    authConfig: current.authConfig,
    headers: { equals: current.headers ?? Prisma.AnyNull },
  };
  if (!connectionId) return { connectionId, server: { ...grant, connectionId, ...fields, keyHeader: row.keyHeader }, connection: {} };
  const connection = row.connection;
  if (!connection) throw new Error('Missing App connection');
  const identity = {
    ...fields,
    id: connectionId,
    kind: connection.kind,
    keyVersion: connection.keyVersion,
    source: connection.source,
    providerAccountId: connection.providerAccountId,
    signInGeneration: connection.signInGeneration,
  };
  return {
    connectionId,
    server: { ...grant, connectionId, connection: { is: identity } },
    connection: { ...identity, grants: { some: grant } },
  };
}
