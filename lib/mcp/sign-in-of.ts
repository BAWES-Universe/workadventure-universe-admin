import { findSignIn, type DiscoveryFetch, type FoundSignIn } from '@/lib/mcp/oauth-discovery';
import { testMcpConnection } from '@/lib/mcp/test-connection';

/**
 * The sign-in of the app at this address. Some servers answer the first message to anyone and name their sign-in only when they refuse the
 * next one, so when the first look finds nothing, the challenge of that refusal is looked at too.
 */
export async function signInOf(serverUrl: string, fetcher: DiscoveryFetch): Promise<FoundSignIn | null> {
  const found = await findSignIn(serverUrl, fetcher);
  if (found) return found;
  // The challenge as the app sent it: the one in the result is cut short for showing, and an address in it would arrive incomplete
  let challenge: string | null = null;
  const tried = await testMcpConnection({ serverUrl, authType: 'none', authConfig: null }, { onChallenge: (sent) => (challenge = sent) }).catch(() => null);
  if (!challenge || (tried?.status !== 401 && tried?.status !== 403)) return null;
  return findSignIn(serverUrl, fetcher, { challenge });
}
