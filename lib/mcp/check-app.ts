import { NOT_AN_MCP_SERVER, testMcpConnection } from '@/lib/mcp/test-connection';
import { keyHeaderFor, withoutHeader } from '@/lib/mcp/key-header';
import { refusedAtTheDoor, turnsCallerAway } from '@/lib/mcp/refusal';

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
export type CheckedResult = Awaited<ReturnType<typeof testMcpConnection>> & { check?: AppCheck; proof?: 'call' | 'list' };

// Too many requests, or a gateway (Cloudflare's own codes included) saying the app behind it is down
const DOWN = new Set([429, 502, 503, 504, 520, 521, 522, 523, 524]);

// What such an answer says when it is only about being down or busy
const OUTAGE =
  /(service|server|temporarily|currently)[ _-]+(is )?(temporarily )?unavailable|\bunavailable$|bad gateway|gateway time-?out|tim(e|ed)[ -]?out|too many requests|rate[ _-]?limit|quota|overloaded|maintenance|upstream|try again later|slow down|no available server|error code:? ?(5\d\d|1015)|web server|<title>[^<]*\b5\d\d\b/i;
// Anything about the caller. With one of these, words about being down are not the whole of it
const ABOUT_CALLER =
  /(?<![a-z])(sign(ed)?[ _-]?in|log(ged)?[ _-]?in|permission|access|key|token|credentials?|session|subscription|expired|account|suspended|blocked|banned|denied|not allowed)(?![a-z])/i;
// Joined words ("invalidToken") are read as the words they are made of
const aboutCaller = (words: string): boolean =>
  turnsCallerAway(words) || ABOUT_CALLER.test(words) || ABOUT_CALLER.test(words.replace(/([a-z])([A-Z])/g, '$1 $2'));
// A web page is read the same way as any other body: it has to say that it is about being down
const saysOnlyThat = (body: string): boolean => !body.trim() || OUTAGE.test(body.trim());

/**
 * Whether nothing was said about the key: the app timed out, was not reached, or something in front of it says it is down or
 * busy (no words, or words about being down with nothing about the caller). Any other failure is an answer with an error,
 * which says nothing good about a key that was just given.
 */
export function didNotAnswer(result: CheckedResult): boolean {
  if (result.success) return false;
  if (result.status) {
    const body = result.errorBody ?? '';
    return DOWN.has(result.status) && ![result.error ?? '', body].some(aboutCaller) && saysOnlyThat(body);
  }
  return result.error === 'Connection timed out after 10 seconds' || result.error === NOT_AN_MCP_SERVER.notReached;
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
    // Some say a key is wrong in words only: with another status (400, 500), or inside an answer that is otherwise fine (200)
    const nothingThere = [404, 405, 410].includes(result.status ?? 0);
    const turnedAway = result.status === 401 || result.status === 403 || (!nothingThere && [result.error, result.errorBody].some((words) => refusedAtTheDoor(words ?? '', result.status)));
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
  // Turned away without the key. That alone is as far as an app with nothing safe to call can be checked
  const closed = !anyone.success && (anyone.status === 401 || anyone.status === 403);
  const atTheDoor = closed ? ({ ...result, check: 'accepted', proof: 'list' } as const) : ({ ...result, check: 'unchecked' } as const);
  if (!result.probe) return atTheDoor;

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
  if (mine?.result !== 'ok') return atTheDoor;
  if (closed) return { ...result, check: 'accepted', proof: 'call' };
  const theirs = (await testMcpConnection(anonymous, { call: result.probe })).called;
  return theirs?.result === 'refused' ? { ...result, check: 'accepted', proof: 'call' } : { ...result, check: 'unchecked' };
}
