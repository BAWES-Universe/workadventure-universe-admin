/** @jest-environment jsdom */

import {
  SESSION_EXPIRES_KEY,
  SESSION_STORAGE_KEY,
  SESSION_USER_KEY,
  adoptHandshakeSession,
  belongsToHandshakeUser,
  clearClientSession,
  getClientSessionId,
  getStoredSessionUser,
  storeClientSession,
} from '@/lib/client-auth';
import { claimSeenPages, forgetSeenPages, rememberSeenPage, seenProofOf } from '@/lib/seen-pages';

const SESSION_A = `orb_sess_v2_${'a'.repeat(64)}`;
const SESSION_B = `orb_sess_v2_${'b'.repeat(64)}`;

describe('same-tab account switch', () => {
  const fetchMock = jest.fn(async () => new Response('{}'));

  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
    fetchMock.mockClear();
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  const signIn = (userUuid: string | null) => adoptHandshakeSession({ sessionId: SESSION_B, userUuid });

  it.each([
    ['another known person', 'uuid-a', 'uuid-b', undefined],
    ['the same person', 'uuid-a', 'uuid-a', 'proof'],
    ['nobody known before', null, 'uuid-b', 'proof'],
    ['someone who could not be confirmed', 'uuid-a', null, undefined],
  ])('keeps or forgets the opened shared pages when the handshake follows %s', (_case, before, after, kept) => {
    if (before) signIn(before);
    rememberSeenPage('page', 'proof');
    signIn(after);
    expect(seenProofOf('page')).toBe(kept);
  });

  it.each([
    ['another person', 'uuid-b', undefined],
    ['the same person', 'uuid-a', 'proof'],
  ])('still knows whose pages they were after the session is gone, when %s signs in', (_case, after, kept) => {
    signIn('uuid-a');
    rememberSeenPage('page', 'proof');
    // An expired session, a refused request or a new tab: no stored person is left
    clearClientSession();
    window.sessionStorage.clear();
    signIn(after);
    expect(seenProofOf('page')).toBe(kept);
  });

  describe('with storage that only partly works', () => {
    afterEach(() => {
      jest.restoreAllMocks();
      // A completed sign-out resets the store
      forgetSeenPages();
    });
    const failing = (method: 'getItem' | 'setItem' | 'removeItem', keys: string[]) => {
      const real = Storage.prototype[method] as (this: Storage, key: string, value?: string) => string | null;
      return jest.spyOn(Storage.prototype, method).mockImplementation(function (this: Storage, key: string, value?: string) {
        if (this === window.localStorage && keys.includes(key)) throw new Error('storage unavailable');
        return real.call(this, key, value) as never;
      });
    };

    it('a change of person, list not removable', () => {
      signIn('uuid-a');
      rememberSeenPage('page', 'proof');
      failing('removeItem', ['universe.seenPages']);
      failing('setItem', ['universe.seenPages']);
      signIn('uuid-b');
      expect(seenProofOf('page')).toBeUndefined();
      jest.restoreAllMocks();
      signIn('uuid-b');
      expect(seenProofOf('page')).toBeUndefined();
    });

    it('a sign-out, list not removable', () => {
      rememberSeenPage('page', 'proof');
      failing('removeItem', ['universe.seenPages']);
      failing('setItem', ['universe.seenPages']);
      forgetSeenPages();
      expect(seenProofOf('page')).toBeUndefined();
      jest.restoreAllMocks();
      signIn('uuid-b');
      expect(seenProofOf('page')).toBeUndefined();
    });

    it('a sign-in, owner not writable', () => {
      rememberSeenPage('page', 'proof');
      failing('setItem', ['universe.seenPagesOwner']);
      signIn('uuid-a');
      expect(seenProofOf('page')).toBeUndefined();
      rememberSeenPage('later', 'proof');
      jest.restoreAllMocks();
      expect(seenProofOf('later')).toBeUndefined();
      signIn('uuid-b');
      expect(seenProofOf('page')).toBeUndefined();
      expect(seenProofOf('later')).toBeUndefined();
    });

    it('the same person, nothing writable', () => {
      signIn('uuid-a');
      rememberSeenPage('page', 'proof');
      failing('setItem', ['universe.seenPages', 'universe.seenPagesOwner']);
      claimSeenPages('uuid-a');
      expect(seenProofOf('page')).toBe('proof');
    });

    it('a sign-in, owner not readable', () => {
      signIn('uuid-a');
      rememberSeenPage('page', 'proof');
      failing('getItem', ['universe.seenPagesOwner']);
      signIn('uuid-a');
      expect(seenProofOf('page')).toBeUndefined();
    });
  });

  it.each([
    ['uuid-a', 'uuid-b'],
    [null, 'uuid-b'],
  ])('adds nothing while the person is unconfirmed (after %s, then %s)', (before, after) => {
    if (before) signIn(before);
    signIn(null);
    rememberSeenPage('page', 'proof');
    expect(seenProofOf('page')).toBeUndefined();
    signIn(after);
    expect(seenProofOf('page')).toBeUndefined();
    rememberSeenPage('next', 'proof');
    expect(seenProofOf('next')).toBe('proof');
  });

  it.each([
    ['loaded before another tab changed the list', 1000, undefined],
    ['loaded after it', -1000, 'proof'],
  ])('a page %s', (_case, offset, kept) => {
    window.localStorage.setItem('universe.seenPagesChangedAt', String(window.performance.timeOrigin + offset));
    rememberSeenPage('page', 'proof');
    expect(seenProofOf('page')).toBe(kept);
  });

  it('only keeps account state for a known, identical user', () => {
    expect(belongsToHandshakeUser('uuid-a', 'uuid-a')).toBe(true);
    expect(belongsToHandshakeUser('uuid-a', 'uuid-b')).toBe(false);
    expect(belongsToHandshakeUser(null, 'uuid-a')).toBe(false);
    expect(belongsToHandshakeUser('uuid-a', null)).toBe(false);
    expect(belongsToHandshakeUser(null, null)).toBe(false);
  });

  it('clears the stored session of user A and every cache when the handshake is for user B', () => {
    storeClientSession(SESSION_A, 999, 'uuid-a');
    window.sessionStorage.setItem('orbit_auth_suppressed', 'true');
    window.sessionStorage.setItem('orbit.cache.bootstrap', '{"user":"a"}');
    window.localStorage.setItem('orbit.cache.worlds', '["a-world"]');
    window.localStorage.setItem('admin_session_id', 'legacy-a');
    window.localStorage.setItem('theme', 'dark');

    const result = adoptHandshakeSession({ sessionId: SESSION_B, expiresAt: 1234, userUuid: 'uuid-b' });

    expect(result.accountChanged).toBe(true);
    expect(getClientSessionId()).toBe(SESSION_B);
    expect(getClientSessionId()).not.toBe(SESSION_A);
    expect(getStoredSessionUser()).toBe('uuid-b');
    expect(window.sessionStorage.getItem(SESSION_EXPIRES_KEY)).toBe('1234');
    expect(window.sessionStorage.getItem('orbit_auth_suppressed')).toBeNull();
    expect(window.sessionStorage.getItem('orbit.cache.bootstrap')).toBeNull();
    expect(window.localStorage.getItem('orbit.cache.worlds')).toBeNull();
    expect(window.localStorage.getItem('admin_session_id')).toBeNull();
    // Browser-wide, not per account.
    expect(window.localStorage.getItem('theme')).toBe('dark');
    // A's old session is revoked with A's own credential.
    expect(fetchMock).toHaveBeenCalledWith('/api/auth/logout', expect.objectContaining({
      method: 'POST',
      headers: { Authorization: `Bearer ${SESSION_A}` },
    }));
  });

  it('treats a stored session with no recorded owner as a different account', () => {
    window.sessionStorage.setItem(SESSION_STORAGE_KEY, SESSION_A);
    window.sessionStorage.setItem('orbit.cache.bootstrap', 'old');

    expect(adoptHandshakeSession({ sessionId: SESSION_B, userUuid: 'uuid-b' }).accountChanged).toBe(true);
    expect(getClientSessionId()).toBe(SESSION_B);
    expect(window.sessionStorage.getItem('orbit.cache.bootstrap')).toBeNull();
  });

  it('clears caches when the handshake user cannot be confirmed', () => {
    storeClientSession(SESSION_A, undefined, 'uuid-a');
    window.localStorage.setItem('orbit.cache.worlds', 'old');

    expect(adoptHandshakeSession({ sessionId: SESSION_B, userUuid: null }).accountChanged).toBe(true);
    expect(window.localStorage.getItem('orbit.cache.worlds')).toBeNull();
    expect(window.sessionStorage.getItem(SESSION_USER_KEY)).toBeNull();
  });

  it('keeps caches for the same user but still replaces the stored session', () => {
    storeClientSession(SESSION_A, 1, 'uuid-a');
    window.localStorage.setItem('orbit.cache.worlds', 'kept');

    expect(adoptHandshakeSession({ sessionId: SESSION_B, expiresAt: 2, userUuid: 'uuid-a' }).accountChanged).toBe(false);
    expect(getClientSessionId()).toBe(SESSION_B);
    expect(window.localStorage.getItem('orbit.cache.worlds')).toBe('kept');
    expect(fetchMock).toHaveBeenCalledWith('/api/auth/logout', expect.anything());
  });
});
