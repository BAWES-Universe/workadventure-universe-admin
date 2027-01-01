import { prisma } from '@/lib/db';
import { encryptApiKey } from '@/lib/encryption';
import { NOT_AN_MCP_SERVER, testMcpConnection } from '@/lib/mcp/test-connection';

/**
 * "Add a custom App" (Advanced): the address a person typed is tried before anything is saved, and when it is not an MCP server the person is
 * told why in plain words. This is the one place "MCP" is said to people. The codes are stable, the game shows the words as they are:
 *   website         the address is a web page
 *   not_reached     nothing answered at the address (no such name, refused, cut off, timed out, or a certificate that does not fit)
 *   not_mcp         the address answered, but not as an MCP server
 *   needs_key       the server wants a key and none was given
 *   key_refused     the server did not accept the key that was given
 *   private_address the address is on a private network, which is never used
 *   not_working     anything else: the server answered with an error
 */
export const LINK_CHECK_CODES = ['website', 'not_reached', 'not_mcp', 'needs_key', 'key_refused', 'private_address', 'not_working'] as const;
export type LinkCheckCode = (typeof LINK_CHECK_CODES)[number];

export const LINK_CHECK_WORDS: Record<LinkCheckCode, string> = {
  website: NOT_AN_MCP_SERVER.website,
  not_reached: NOT_AN_MCP_SERVER.notReached,
  not_mcp: NOT_AN_MCP_SERVER.notMcp,
  needs_key: 'This MCP server needs a key. Add its key and try again.',
  key_refused: 'This MCP server did not accept that key. Check it and try again.',
  private_address: 'That address is on a private network, so it can’t be used.',
  not_working: 'We couldn’t use this MCP server. Check the URL and try again.',
};

/** The plain code for a failed check (the words of the check itself are never passed on: they may hold what the server sent). */
export function linkCheckCode(result: { error?: string; status?: number | null }, hadKey: boolean): LinkCheckCode {
  const error = result.error ?? '';
  if (error === NOT_AN_MCP_SERVER.website) return 'website';
  if (error === NOT_AN_MCP_SERVER.notReached || /^Connection timed out/.test(error)) return 'not_reached';
  if (error === NOT_AN_MCP_SERVER.notMcp) return 'not_mcp';
  if (/internal or private address|resolves to|uses loopback|private IP|link-local|shared or reserved/i.test(error)) return 'private_address';
  if (result.status === 401 || result.status === 403) return hadKey ? 'key_refused' : 'needs_key';
  return 'not_working';
}

/** Tries the address. null when it is an MCP server (or cannot be tried before signing in: an OAuth one), else the code and its words. */
export async function checkLink(input: { serverUrl: string; authType: string; authConfig?: string | null; headers?: Record<string, string> | null }): Promise<{ code: LinkCheckCode; message: string } | null> {
  // A server that signs in through the browser can only be tried after the person signs in
  if (input.authType === 'oauth') return null;
  const result = await testMcpConnection({ serverUrl: input.serverUrl, authType: input.authType, authConfig: input.authConfig ? encryptApiKey(input.authConfig) : null, headers: input.headers ?? null });
  if (result.success) return null;
  const hadKey = !!input.authConfig || Object.keys(input.headers ?? {}).length > 0;
  const code = linkCheckCode(result, hadKey);
  return { code, message: LINK_CHECK_WORDS[code] };
}

export type CheckedKey = { entryId: string; revision: Date; authType: 'bearer' | 'api-key' };

/** Keep the App revision and the way it accepted this person's key together. No key is tried on an App that has no such setup. */
export async function checkListedKey(key: string, secret: string): Promise<CheckedKey | { code: LinkCheckCode; message: string } | null> {
  const entry = await prisma.appCatalogEntry.findFirst({ where: { key, enabled: true, access: 'own_key' }, select: { id: true, updatedAt: true, serverUrl: true, authType: true } });
  if (!entry) return null;
  let authType: CheckedKey['authType'] = entry.authType === 'api-key' ? 'api-key' : 'bearer';
  const check = () => checkLink({ serverUrl: entry.serverUrl, authType, authConfig: secret });
  let failed = await check();
  // A transport error or a non-App response is not a reason to try another header.
  if (failed?.code === 'key_refused') {
    authType = authType === 'bearer' ? 'api-key' : 'bearer';
    failed = await check();
  }
  return failed ?? { entryId: entry.id, revision: entry.updatedAt, authType };
}
