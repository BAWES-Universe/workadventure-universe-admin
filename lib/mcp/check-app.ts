import { NOT_AN_MCP_SERVER, testMcpConnection } from '@/lib/mcp/test-connection';
import { keyHeaderFor, withoutHeader } from '@/lib/mcp/key-header';
import { DOWN, refusedAtTheDoor, saysOnlyDown } from '@/lib/mcp/refusal';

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
/**
 * `proof` says how an `accepted` was seen: `call` is a tool that worked with the key, `list` is only that the list is refused without it.
 * A list says nothing about a refusal met on a real call: some apps check at the door only that something was sent.
 */
export type CheckedResult = Awaited<ReturnType<typeof testMcpConnection>> & {
  check?: AppCheck;
  proof?: 'call' | 'list';
  /** A refusal met on a real call, which a list that opens later does not clear. */
  onCall?: boolean;
};

/**
 * Whether nothing was said about the key: the app timed out, was not reached, or something in front of it says it is down or
 * busy (no words, or words about being down with nothing about the caller). Any other failure is an answer with an error,
 * which says nothing good about a key that was just given.
 */
export function didNotAnswer(result: CheckedResult): boolean {
  if (result.success) return false;
  if (result.status) {
    // Judged on the whole answer as it arrived; what is kept of the body is only its beginning
    return DOWN.has(result.status) && (result.downOnly ?? saysOnlyDown(result.error ?? '', result.errorBody ?? ''));
  }
  return result.error === 'Connection timed out after 10 seconds' || result.error === NOT_AN_MCP_SERVER.notReached;
}

// Some say a key is wrong in words only: with another status (400, 500), or inside an answer that is otherwise fine (200)
function turnedAway(result: CheckedResult): boolean {
  if (result.status === 401 || result.status === 403) return true;
  const nothingThere = [404, 405, 410].includes(result.status ?? 0);
  return !nothingThere && (!!result.refusedAtDoor || [result.error, result.errorBody].some((words) => refusedAtTheDoor(words ?? '', result.status)));
}

/**
 * Asks an app's link whether it accepts what this App sends. A list of tools proves nothing when the app shows it to anyone (some do),
 * so it is also asked for without the sign-in, and when it answers the same, one tool that only reads and needs nothing typed in is
 * called. Nothing that could change anything is ever called.
 */
export async function checkMcpApp(server: Server): Promise<CheckedResult> {
  const sends = (server.authType !== 'none' && !!server.authConfig) || Object.keys(server.headers ?? {}).length > 0;
  const result = await testMcpConnection(server);
  if (!result.success) {
    return sends && turnedAway(result) ? { ...result, check: 'refused' } : result;
  }
  if (!sends) return { ...result, check: 'not-needed' };

  // The same request from someone without the key: the other extra headers stay (a version or a tenant is not who is asking). With no
  // sign-in set, the extra headers are all there is to leave out.
  const keyed = server.authType !== 'none' && !!server.authConfig;
  const anonymous: Server = {
    serverUrl: server.serverUrl,
    authType: 'none',
    authConfig: null,
    headers: keyed
      ? withoutHeader(server.headers, server.authType === 'api-key' ? keyHeaderFor(server.serverUrl, server.keyHeader) : 'Authorization')
      : null,
  };
  const anyone = await testMcpConnection(anonymous);
  // Turned away without the key. That alone is as far as an app with nothing safe to call can be checked
  const closed = !anyone.success && turnedAway(anyone);
  const atTheDoor = closed ? ({ ...result, check: 'accepted', proof: 'list' } as const) : ({ ...result, check: 'unchecked' } as const);
  if (!result.probe) return atTheDoor;

  // The call opens the app again, and it can be turned away there before anything is called
  const probed = await testMcpConnection(server, { call: result.probe });
  const mine: typeof probed.called = !probed.success && turnedAway(probed) ? { result: 'refused', status: probed.status ?? null, errorBody: probed.errorBody ?? null } : probed.called;
  if (mine?.result === 'refused') {
    return {
      ...result,
      success: false,
      check: 'refused',
      // Turned away while opening again, nothing was called
      onCall: probed.called?.result === 'refused',
      error: server.authType === 'oauth' ? 'The app refused the sign-in' : 'The app refused the key',
      status: mine.status ?? null,
      errorBody: mine.errorBody ?? null,
    };
  }
  if (mine?.result !== 'ok') return atTheDoor;
  if (closed) return { ...result, check: 'accepted', proof: 'call' };
  // Without the key it can be turned away while opening too, and that is a refusal as much as one of the call
  const theirs = await testMcpConnection(anonymous, { call: result.probe });
  const refused = (!theirs.success && turnedAway(theirs)) || theirs.called?.result === 'refused';
  return refused ? { ...result, check: 'accepted', proof: 'call' } : { ...result, check: 'unchecked' };
}
