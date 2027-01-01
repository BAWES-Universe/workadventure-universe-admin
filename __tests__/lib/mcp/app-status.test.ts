/** The one thing a custom App's card says, and the header a key goes under. */
import { appStatus, tokenRanOutAt, withLiveTest, type AppFacts } from '@/lib/mcp/app-status';
import { keyHeaderFor, keyHeaderProblem } from '@/lib/mcp/key-header';
import { readsAsRefusal } from '@/lib/mcp/refusal';

const T1 = '2026-12-25T10:00:00.000Z';
const T2 = '2026-12-25T11:00:00.000Z';
const key: AppFacts = { enabled: true, authType: 'api-key' };
const listed = { success: true, toolCount: 18, toolNames: ['a'] };

describe('appStatus', () => {
  it('never says working for a key app from the list alone', () => {
    expect(appStatus({ ...key, lastTestedAt: T1, lastTestResult: listed }).kind).toBe('unchecked');
    expect(appStatus({ ...key, lastTestedAt: T1, lastTestResult: { ...listed, check: 'unchecked' } })).toMatchObject({ kind: 'unchecked', tested: true });
    expect(appStatus(key)).toMatchObject({ kind: 'unchecked', tested: false });
  });

  it('says one thing when a list was read and a refusal was seen: refused', () => {
    expect(appStatus({ ...key, signInLostAt: T1, lastTestedAt: T2, lastTestResult: listed })).toEqual({ kind: 'refused', at: T1 });
  });

  it('says working after a call that worked, and refused after a later Test that was refused', () => {
    expect(appStatus({ ...key, lastWorkedAt: T1 })).toEqual({ kind: 'working', at: T1 });
    expect(appStatus({ ...key, lastWorkedAt: T1, lastTestedAt: T2, lastTestResult: { success: false, toolCount: 0, toolNames: [], status: 401 } })).toEqual({ kind: 'refused', at: T2 });
    expect(appStatus({ ...key, lastWorkedAt: T2, lastTestedAt: T1, lastTestResult: { success: false, toolCount: 0, toolNames: [], status: 401 } }).kind).toBe('working');
  });

  it('forgets a Test from before the key was made again', () => {
    expect(appStatus({ ...key, lastTestedAt: T1, reconnectedAt: T2, lastTestResult: { success: false, toolCount: 0, toolNames: [], status: 401 } }).kind).toBe('unchecked');
  });

  it('drops a live refusal once the sign-in changes, even without a later reconnect timestamp', () => {
    const app = { enabled: true, authType: 'oauth', oauthConnected: true, testRevision: 'first' };
    const live = { result: { success: false, toolCount: 0, toolNames: [], status: 401, testRevision: 'first' }, testedAt: T2 };
    expect(appStatus(withLiveTest(app, live)).kind).toBe('signin-expired');
    expect(appStatus(withLiveTest({ ...app, testRevision: 'second' }, live)).kind).toBe('signed-in');
    expect(appStatus(withLiveTest({ ...app, reconnectedAt: T2, testRevision: 'second' }, live)).kind).toBe('signed-in');
    expect(appStatus(withLiveTest({ ...app, lastTestedAt: T2, lastTestResult: listed }, live)).kind).toBe('signed-in');
  });

  it('says sign-in only for an app that signs in', () => {
    expect(appStatus({ enabled: true, authType: 'oauth', oauthConnected: true, signInLostAt: T1 }).kind).toBe('signin-expired');
    expect(appStatus({ enabled: true, authType: 'oauth', oauthConnected: false }).kind).toBe('not-signed-in');
    expect(appStatus({ enabled: true, authType: 'oauth', oauthConnected: false, oauthReconnectRequired: true }).kind).toBe('signin-expired');
    expect(appStatus({ enabled: true, authType: 'oauth', oauthConnected: true }).kind).toBe('signed-in');
    expect(appStatus({ enabled: true, authType: 'bearer', signInLostAt: T1 }).kind).toBe('refused');
    expect(appStatus({ enabled: true, authType: 'none', signInLostAt: T1 }).kind).toBe('signin-needed');
  });

  it('keeps off, silence and other failures apart', () => {
    expect(appStatus({ ...key, enabled: false, signInLostAt: T1 }).kind).toBe('off');
    expect(appStatus({ ...key, noAnswerAt: T1, lastWorkedAt: T1 }).kind).toBe('not-answering');
    expect(appStatus({ ...key, lastTestedAt: T1, lastTestResult: { success: false, toolCount: 0, toolNames: [], error: 'Connection timed out after 10 seconds' } }).kind).toBe('not-answering');
    expect(appStatus({ ...key, lastTestedAt: T1, lastTestResult: { success: false, toolCount: 0, toolNames: [], status: 404, error: 'HTTP 404' } }).kind).toBe('failed');
  });

  it('says working for an app that needs no key once a Test answers', () => {
    expect(appStatus({ enabled: true, authType: 'none', lastTestedAt: T1, lastTestResult: { ...listed, check: 'not-needed' } }).kind).toBe('working');
    expect(appStatus({ enabled: true, authType: 'none' }).kind).toBe('not-tested');
  });
});

describe('the header a key goes under', () => {
  it('is the one Google reads for Google’s addresses, X-API-Key elsewhere, and the chosen one when there is one', () => {
    expect(keyHeaderFor('https://stitch.googleapis.com/mcp')).toBe('X-Goog-Api-Key');
    expect(keyHeaderFor('https://googleapis.com.evil.example/mcp')).toBe('X-API-Key');
    expect(keyHeaderFor('https://app.example.com/mcp')).toBe('X-API-Key');
    expect(keyHeaderFor('https://stitch.googleapis.com/mcp', 'X-Custom')).toBe('X-Custom');
  });

  it('refuses a name that is not a header name, or one the request itself uses', () => {
    expect(keyHeaderProblem('X-Goog-Api-Key')).toBeNull();
    expect(keyHeaderProblem('Authorization')).toBeNull();
    for (const bad of ['', 'two words', 'a:b', '__proto__', 'Cookie', 'host', 'Content-Length', 'mcp-session-id', 'x\r\ny', 'é']) expect(keyHeaderProblem(bad)).not.toBeNull();
  });
});

describe('words that read as a refusal', () => {
  it('are about who asked, not about what they may do', () => {
    for (const words of ['API keys are not supported by this API', 'Request is missing required authentication credential', 'invalid_token', 'Invalid API key', 'Unauthorized']) expect(readsAsRefusal(words)).toBe(true);
    for (const words of ['PERMISSION_DENIED: you cannot delete this project', 'Invalid page token', 'Project not found', 'Rate limit exceeded']) expect(readsAsRefusal(words)).toBe(false);
  });

  it('takes a plain "too many requests" as a moment to wait out, not one about the caller', () => {
    const busy = (errorBody: string) => appStatus({ ...key, lastTestedAt: T1, lastTestResult: { success: false, toolCount: 0, toolNames: [], status: 429, error: 'HTTP 429: Too Many Requests', errorBody } }).kind;
    expect(busy('')).toBe('not-answering');
    expect(busy('Your plan does not include this')).toBe('failed');
  });
});

describe('a sign-in token that ran out', () => {
  const signedIn: AppFacts = { enabled: true, authType: 'oauth', oauthConnected: true, oauthExpiresAt: T1 };
  const after = new Date('2026-12-25T12:00:00.000Z');

  it('is said beside the status while nothing has used the app since', () => {
    expect(tokenRanOutAt(signedIn, after)).toBe(T1);
  });

  it('is not said once a use or a Test came after, before it runs out, or when a sign-in is what is needed', () => {
    expect(tokenRanOutAt({ ...signedIn, lastWorkedAt: T2 }, after)).toBeNull();
    expect(tokenRanOutAt({ ...signedIn, lastTestedAt: T2 }, after)).toBeNull();
    expect(tokenRanOutAt(signedIn, new Date('2026-12-25T09:00:00.000Z'))).toBeNull();
    expect(tokenRanOutAt({ ...signedIn, oauthReconnectRequired: true }, after)).toBeNull();
    expect(tokenRanOutAt({ ...signedIn, signInLostAt: T2 }, after)).toBeNull();
    expect(tokenRanOutAt({ ...signedIn, authType: 'api-key' }, after)).toBeNull();
  });
});

describe('a server error that says something about who asked', () => {
  const answered = (errorBody: string) => appStatus({ ...key, lastTestedAt: T1, lastTestResult: { success: false, toolCount: 0, toolNames: [], status: 503, error: 'HTTP 503: Service Unavailable', errorBody } }).kind;

  it('is not called an outage', () => {
    expect(answered('Service unavailable')).toBe('not-answering');
    expect(answered('Your subscription does not include this feature')).toBe('failed');
  });

  it('goes by what was judged on the whole answer, when that was kept', () => {
    const judged = (downOnly: boolean, errorBody: string) => appStatus({ ...key, lastTestedAt: T1, lastTestResult: { success: false, toolCount: 0, toolNames: [], status: 503, error: 'HTTP 503: Service Unavailable', errorBody, downOnly } }).kind;
    // Only the beginning is kept, and the words about the caller were past it
    expect(judged(false, 'Service unavailable')).toBe('failed');
    expect(judged(true, 'Service unavailable')).toBe('not-answering');
  });
});
