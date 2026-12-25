import { testMcpConnection } from '@/lib/mcp/test-connection';
import { keyHeaderFor, withoutHeader } from '@/lib/mcp/key-header';
import { readsAsRefusal } from '@/lib/mcp/refusal';

/**
 * What the Test found about the key or sign-in this App sends, not only about its address.
 *
 * - accepted: the app turned away a request without it and took one with it
 * - refused: the app did not accept it
 * - unchecked: the app answers the same to anyone, and nothing could be called that would tell
 * - not-needed: nothing is sent to sign in, so there is nothing to check
 */
export type AppCheck = 'accepted' | 'refused' | 'unchecked' | 'not-needed';

type Server = Parameters<typeof testMcpConnection>[0];
export type CheckedResult = Awaited<ReturnType<typeof testMcpConnection>> & { check?: AppCheck };

/**
 * Asks an app's link whether it accepts what this App sends. A list of tools proves nothing when the app shows it to anyone (some do),
 * so it is also asked for without the sign-in, and when it answers the same, one tool that only reads and needs nothing typed in is
 * called. Nothing that could change anything is ever called.
 */
export async function checkMcpApp(server: Server): Promise<CheckedResult> {
  const sends = (server.authType !== 'none' && !!server.authConfig) || Object.keys(server.headers ?? {}).length > 0;
  const result = await testMcpConnection(server);
  if (!result.success) {
    // Some say a key is wrong with another status (400), in words
    const turnedAway = result.status === 401 || result.status === 403 || (result.status === 400 && readsAsRefusal(result.errorBody ?? ''));
    return sends && turnedAway ? { ...result, check: 'refused' } : result;
  }
  if (!sends) return { ...result, check: 'not-needed' };

  // The same request from someone without the key: the other extra headers stay (a version or a tenant is not who is asking). With no
  // sign-in set, the extra headers are all there is to leave out.
  const keyed = server.authType !== 'none' && !!server.authConfig;
  const anonymous: Server = {
    serverUrl: server.serverUrl,
    authType: 'none',
    authConfig: null,
    headers: keyed ? withoutHeader(server.headers, keyHeaderFor(server.serverUrl, server.keyHeader)) : null,
  };
  const anyone = await testMcpConnection(anonymous);
  if (!anyone.success && (anyone.status === 401 || anyone.status === 403)) return { ...result, check: 'accepted' };
  if (!result.probe) return { ...result, check: 'unchecked' };

  const mine = (await testMcpConnection(server, { call: result.probe })).called;
  if (mine?.result === 'refused') {
    return {
      ...result,
      success: false,
      check: 'refused',
      error: server.authType === 'oauth' ? 'The app refused the sign-in' : 'The app refused the key',
      status: mine.status ?? null,
      errorBody: mine.errorBody ?? null,
    };
  }
  if (mine?.result !== 'ok') return { ...result, check: 'unchecked' };
  const theirs = (await testMcpConnection(anonymous, { call: result.probe })).called;
  return { ...result, check: theirs?.result === 'refused' ? 'accepted' : 'unchecked' };
}
