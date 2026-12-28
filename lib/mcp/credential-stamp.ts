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
