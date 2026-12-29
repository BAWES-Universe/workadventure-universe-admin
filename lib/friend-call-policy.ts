import type { CallFrom } from './people-settings';

/** Only persisted facts read by Orbit. The game does not get to assert any of them. */
export type CallPair = {
  status: string | null;
  playerBlock: boolean;
  callFrom: CallFrom;
  grantedByTarget: boolean;
  grantedByMe: boolean;
};

export function callBlocked(pair: Pick<CallPair, 'status' | 'playerBlock'>): boolean {
  return pair.status === 'blocked' || pair.playerBlock;
}

/**
 * The actor's own grant is theirs to see and remove. Give no reason for a refusal.
 * Nobody suspends, but never silently deletes, the recipient's explicit grants. It closes the door to new
 * calls only: a call already running goes on while nothing else (a block, the friendship or the grant) ends it.
 */
export function decideFriendCall(pair: CallPair | null, running = false) {
  if (!pair || callBlocked(pair)) return { allowed: false, allowedByMe: false } as const;
  const isFriend = pair.status === 'accepted';
  if ((running || pair.callFrom === 'friends') && (isFriend || pair.grantedByTarget)) {
    return { allowed: true, allowedByMe: pair.grantedByMe, isFriend } as const;
  }
  return { allowed: false, allowedByMe: pair.grantedByMe } as const;
}
