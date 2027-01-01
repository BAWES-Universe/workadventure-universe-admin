import { findSignIn, type DiscoveryFetch, type FoundSignIn } from '@/lib/mcp/oauth-discovery';
import { testMcpConnection } from '@/lib/mcp/test-connection';

/**
 * The sign-in of the app at this address. Some servers answer the first message to anyone and name their sign-in only when they refuse the
 * next one, so when the first look finds nothing, the challenge of that refusal is looked at too. `onUnreachable` is told when something did
 * not answer just now.
 */
export async function signInOf(serverUrl: string, fetcher: DiscoveryFetch, options: { onUnreachable?: () => void } = {}): Promise<FoundSignIn | null> {
  const found = await findSignIn(serverUrl, fetcher, options);
  if (found) return found;
  // The challenge as the app sent it: the one in the result is cut short for showing, and an address in it would arrive incomplete
  let challenge: string | null = null;
  const tried = await testMcpConnection(
    { serverUrl, authType: 'none', authConfig: null },
    { onChallenge: (sent) => (challenge = sent), onUnreachable: options.onUnreachable },
  ).catch(() => null);
  const status = tried?.status ?? 0;
  if (!tried || status >= 500 || status === 408 || status === 429) options.onUnreachable?.();
  if (!challenge || (tried?.status !== 401 && tried?.status !== 403)) return null;
  return findSignIn(serverUrl, fetcher, { challenge, ...options });
}
