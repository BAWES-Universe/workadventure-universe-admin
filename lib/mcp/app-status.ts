import type { McpTestResult } from '@/lib/mcp/test-result';
import type { AppCheck } from '@/lib/mcp/check-app';
import { saysOnlyDown } from '@/lib/mcp/refusal';

/**
 * The one thing a custom App's card says about it. Pure: the card only draws it.
 *
 * There is one answer, from the strongest and latest evidence. A refusal or silence the bot server or a Test saw comes first, then a
 * real call that worked. A list of tools on its own never makes a key App "working": some apps show their list to anyone.
 */

export type AppStatusKind =
  | 'off'
  | 'working'
  | 'refused'
  | 'signin-expired'
  | 'signin-needed'
  | 'not-signed-in'
  | 'signed-in'
  | 'unchecked'
  | 'not-answering'
  | 'failed'
  | 'not-tested';

export interface AppStatus {
  kind: AppStatusKind;
  /** When it was seen, for the states that say since when. */
  at: string | null;
  /** For `unchecked`: a Test ran and could not tell (otherwise none has checked it yet). */
  tested?: boolean;
}

export type CardTestResult = McpTestResult & {
  check?: AppCheck;
  testRevision?: string;
  /** For a "busy" or server error: whether the whole answer only said so. Not kept on older results. */
  downOnly?: boolean;
};

export interface AppFacts {
  enabled: boolean;
  authType: string;
  hasHeaders?: boolean;
  /** An extra header is sent in the saved key's or sign-in's place */
  headerStandsIn?: boolean;
  oauthConnected?: boolean;
  oauthReconnectRequired?: boolean;
  oauthExpiresAt?: string | null;
  signInLostAt?: string | null;
  noAnswerAt?: string | null;
  lastWorkedAt?: string | null;
  reconnectedAt?: string | null;
  testRevision?: string;
  lastTestedAt?: string | null;
  lastTestResult?: CardTestResult | null;
}

const time = (iso: string | null | undefined): number => (iso ? Date.parse(iso) || 0 : 0);

export type LiveTest = { result: CardTestResult; testedAt: string };

/** Keep a Test that could not be stored only for the revision shown when it was started. */
export function withLiveTest<T extends AppFacts>(server: T, live?: LiveTest): T {
  if (!live || !server.testRevision || live.result.testRevision !== server.testRevision) return server;
  const at = time(live.testedAt);
  if (time(server.lastTestedAt) >= at || time(server.reconnectedAt) > at) return server;
  return { ...server, lastTestResult: live.result, lastTestedAt: live.testedAt };
}

/**
 * When the sign-in token of a signed-in app ran out, if nothing has used or checked it since. It is renewed on the next use, so
 * this is a line beside the status, not a status: when it cannot be renewed the app says so as lost or as needing a sign-in.
 */
export function tokenRanOutAt(app: AppFacts, now: Date = new Date()): string | null {
  if (!app.enabled || app.authType !== 'oauth' || !app.oauthConnected || app.oauthReconnectRequired || app.signInLostAt) return null;
  const expired = time(app.oauthExpiresAt);
  if (!expired || expired > now.getTime() || time(app.lastWorkedAt) > expired || time(app.lastTestedAt) > expired) return null;
  return app.oauthExpiresAt ?? null;
}

export function appStatus(app: AppFacts): AppStatus {
  const signsIn = app.authType === 'oauth';
  const sendsNothing = app.authType === 'none' && !app.hasHeaders;
  const lost = (at: string | null): AppStatus => ({ kind: app.headerStandsIn ? 'refused' : signsIn ? 'signin-expired' : sendsNothing ? 'signin-needed' : 'refused', at });

  if (!app.enabled) return { kind: 'off', at: null };
  if (app.signInLostAt) return lost(app.signInLostAt);
  if (app.noAnswerAt) return { kind: 'not-answering', at: app.noAnswerAt };
  if (signsIn && !app.oauthConnected) return { kind: app.oauthReconnectRequired ? 'signin-expired' : 'not-signed-in', at: null };

  // A Test from before the key or sign-in was last made again says nothing about this one
  const testedAt = time(app.lastTestedAt);
  const test = app.lastTestResult && !(time(app.reconnectedAt) > testedAt) ? app.lastTestResult : null;
  const workedAt = time(app.lastWorkedAt);

  if (test && !test.success && testedAt >= workedAt) {
    if (test.check === 'refused' || test.status === 401 || test.status === 403) return lost(app.lastTestedAt ?? null);
    // "Too many requests" or a server error with nothing about the caller is a moment to wait out. One that says something about
    // the caller is not an outage
    const down = (test.status === 429 || (test.status ?? 0) >= 500) && (test.downOnly ?? saysOnlyDown(test.error ?? '', test.errorBody ?? ''));
    const silent = down || /timed out|couldn’t reach/i.test(test.error ?? '');
    return { kind: silent ? 'not-answering' : 'failed', at: app.lastTestedAt ?? null };
  }
  if (app.lastWorkedAt) return { kind: 'working', at: app.lastWorkedAt };
  if (test?.success) {
    if (test.check === 'accepted' || sendsNothing) return { kind: 'working', at: app.lastTestedAt ?? null };
    if (signsIn) return { kind: 'signed-in', at: null };
    return { kind: 'unchecked', at: null, tested: test.check === 'unchecked' };
  }
  if (signsIn) return { kind: 'signed-in', at: null };
  if (sendsNothing) return { kind: 'not-tested', at: null };
  return { kind: 'unchecked', at: null, tested: false };
}
