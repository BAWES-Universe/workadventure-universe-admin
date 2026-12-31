import { callFromPreference, isCallFrom } from '@/lib/people-settings';
import { decideFriendCall, type CallPair } from '@/lib/friend-call-policy';

const pair: CallPair = {
  status: null, playerBlock: false, callFrom: 'friends', grantedByTarget: false, grantedByMe: false,
};
const denied = { allowed: false, allowedByMe: false };

describe('Who can call you', () => {
  it('defaults to friends and fails closed for damaged or invite-only values', () => {
    expect(callFromPreference(null)).toBe('friends');
    for (const value of ['friends_and_members', 'everyone', false, 1, null, {}, undefined]) {
      expect(isCallFrom(value)).toBe(false);
      expect(callFromPreference({ value })).toBe('nobody');
    }
    expect(callFromPreference({ value: 'friends' })).toBe('friends');
    expect(callFromPreference({ value: 'nobody' })).toBe('nobody');
  });

  it('allows friends from the start, and removes that right on unfriend', () => {
    expect(decideFriendCall({ ...pair, status: 'accepted' })).toEqual({ allowed: true, isFriend: true, allowedByMe: false });
    expect(decideFriendCall(pair)).toEqual(denied);
    for (const status of ['pending', 'ignored', 'other']) expect(decideFriendCall({ ...pair, status })).toEqual(denied);
  });

  it('honours only the grant made by the recipient, even after a friendship ends', () => {
    expect(decideFriendCall({ ...pair, grantedByTarget: true })).toEqual({ allowed: true, isFriend: false, allowedByMe: false });
    expect(decideFriendCall({ ...pair, grantedByMe: true })).toEqual({ allowed: false, allowedByMe: true });
  });

  it('treats Nobody as an absolute choice even for a grant or friendship', () => {
    expect(decideFriendCall({ ...pair, callFrom: 'nobody', grantedByTarget: true, status: 'accepted' })).toEqual(denied);
  });

  it('lets a running call go on under Nobody, but not past a block or a lost friendship', () => {
    const closed = { ...pair, callFrom: 'nobody' as const };
    expect(decideFriendCall({ ...closed, status: 'accepted' }, true).allowed).toBe(true);
    expect(decideFriendCall({ ...closed, grantedByTarget: true }, true).allowed).toBe(true);
    expect(decideFriendCall(closed, true)).toEqual(denied);
    expect(decideFriendCall({ ...closed, status: 'blocked' }, true)).toEqual(denied);
    expect(decideFriendCall({ ...closed, status: 'accepted', playerBlock: true }, true)).toEqual(denied);
  });

  it('never distinguishes an unknown person, a stranger or either form of block', () => {
    const both = { ...pair, grantedByMe: true, grantedByTarget: true };
    expect(decideFriendCall(null)).toEqual(denied);
    expect(decideFriendCall({ ...both, status: 'blocked' })).toEqual(denied);
    expect(decideFriendCall({ ...both, status: 'accepted', playerBlock: true })).toEqual(denied);
    expect(decideFriendCall(pair)).toEqual(denied);
  });
});
