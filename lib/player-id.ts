import { createHash } from 'node:crypto';

/** A person's address. A chat id ("@name:server") starts with the "@" and is not one. */
const EMAIL = /^[^@\s]+@[^@\s]+$/;

/** A guest id for someone who sent an account's id without signing in: the same each time, never that account's. */
export function unverifiedGuestId(claimed: string): string {
  return `unverified-${createHash('sha256').update(claimed).digest('hex').slice(0, 32)}`;
}

/**
 * The id a player is saved under with a Brick's chats, memory and files: never their email (#505). The game names a signed-in
 * player by their account id; one whose sign-in could not be checked arrives under their email, and is saved under the guest
 * id made from it, the same one the bot server uses (bots/utils/playerId.ts in the game). Look the account up with the id as
 * it arrived, then save this.
 */
export function storedPlayerId(id: string): string {
  return EMAIL.test(id) ? unverifiedGuestId(id) : id;
}
