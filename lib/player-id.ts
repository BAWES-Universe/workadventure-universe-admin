import { createHash } from 'node:crypto';

/** A person's address. A chat id ("@name:server") starts with the "@" and is not one. */
const EMAIL = /^[^@\s]+@[^@\s]+$/;

/** A guest id for someone who sent an account's id without signing in: the same each time, never that account's. */
export function unverifiedGuestId(claimed: string): string {
  return `unverified-${createHash('sha256').update(claimed).digest('hex').slice(0, 32)}`;
}

export const isEmailId = (id: string): boolean => EMAIL.test(id);

/**
 * The id room entry gives a visit whose sign-in could not be checked, made from what it sent. Never the saved id of an address
 * (storedPlayerId), so a Brick does not take such a visit for the person who has it (#408, #505).
 */
export const uncheckedVisitId = (claimed: string): string => unverifiedGuestId(`visit:${claimed}`);

/**
 * The id a player is saved under with a Brick's chats, memory and files: never their email (#505). The game names a signed-in
 * player by their account id; one whose sign-in could not be checked arrives under their email, and is saved under the guest
 * id made from it, the same one the bot server uses (bots/utils/playerId.ts in the game). Look the account up with the id as
 * it arrived, then save this.
 */
export function storedPlayerId(id: string): string {
  return EMAIL.test(id) ? unverifiedGuestId(id) : id;
}

/**
 * Sent by a bot server that matches people by storedPlayerId ("saved"). One from before #505 sends nothing: it knows some
 * people by their email.
 */
export const PLAYER_IDS_HEADER = 'x-player-ids';
export const matchesSavedIds = (request: Request): boolean => request.headers.get(PLAYER_IDS_HEADER) === 'saved';

/** Whether an id is one made from an email, which a bot server from before #505 does not know anybody by. */
export const isMadeFromEmail = (id: string): boolean => id.startsWith('unverified-');

/**
 * Where two memory rows of one person met when email ids were moved (#505), the older one is kept under "earlier-<hash>": history
 * they can still see and forget, never handed to a bot server. What is forgotten for them holds for it too.
 */
export const earlierIdOf = (id: string): string | null => (id.startsWith('unverified-') ? `earlier-${id.slice('unverified-'.length)}` : null);
/**
 * Where the row in the way is ANOTHER account's (two accounts that had one address), it is set aside under
 * "apart-<hash>-<account>", which never serves a second account: its
 * own account still sees and forgets it, it is never handed to a bot server, and nothing forgotten under the saved id reaches
 * it. It takes the Forgets it had with it.
 */
export const apartIdOf = (id: string, account: string): string | null => (id.startsWith('unverified-') ? `apart-${id.slice('unverified-'.length)}-${account}` : null);
/** A row kept beside the one in use, for people only: never handed to a bot server. */
export const isSetAsideId = (id: string): boolean => id.startsWith('earlier-') || id.startsWith('apart-');
// A second history row of one person carries its row number after the hash
export const currentIdOf = (id: string): string => (id.startsWith('earlier-') ? `unverified-${id.slice('earlier-'.length).split('-')[0]}` : id);

/** Who is asking for what to forget: whether it matches saved ids, and the emails it sent in this very request, by saved id. */
export interface BotServerAsker {
  savedIds: boolean;
  emails?: ReadonlyMap<string, string>;
}

/**
 * The name a bot server is told to forget somebody by, or undefined when it cannot be told yet. One that matches saved ids is
 * always told the saved id, also for a Forget written under an email by the release before. One from before #505 reports a
 * Forget as done whether or not it found anybody, and it finds nobody by an id made from their email. It is told about such a
 * person only by the address it sent; without one the Forget waits for a bot server that matches saved ids.
 */
export const nameForBotServer = (userUuid: string, asker: BotServerAsker): string | undefined =>
  asker.savedIds ? storedPlayerId(userUuid) : !isMadeFromEmail(userUuid) ? userUuid : asker.emails?.get(userUuid);
