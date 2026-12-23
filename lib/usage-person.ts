import { prisma } from '@/lib/db';

/**
 * Who a bot reply was for, as usage rows keep it (Orbit #491, game #1159).
 *
 * The bot server knows a person by their WorkAdventure uuid, or by their email when they signed in through OIDC.
 * A signed-in person is matched to their Orbit account so the bot page can show their name; a guest, or someone
 * Orbit does not know, stays a guest and is only ever counted, never named.
 */
/** `lookupFailed` is set when the account could not be looked up (the database failed): nothing is known, and a caller that writes it down asks again later instead of calling the person a guest. */
export type UsagePerson = { personId: string | null; guest: boolean | null; lookupFailed?: true };

export const USAGE_CHANNELS = ['dm', 'nearby', 'task', 'website'] as const;
export type UsageChannel = (typeof USAGE_CHANNELS)[number];

/**
 * "dm" or "nearby"; the bot server's own word for nearby chat ("world") counts too. "task" is a model call a goal or task made on its
 * owner's behalf (game #2002): usage of the owner like any other, counted in the same window, and the part goals and tasks may use is
 * measured by it. "website" is a reply to a visitor of the owner's site (item 73), counted as the owner's. Anything else is not recorded.
 */
export function readUsageChannel(value: unknown): UsageChannel | null {
  if (value === 'dm') return 'dm';
  if (value === 'nearby' || value === 'world') return 'nearby';
  if (value === 'task') return 'task';
  // A reply to a visitor of the owner's website (item 73): the owner's usage, and no person's own limit on the Brick
  if (value === 'website') return 'website';
  return null;
}

/** `db` is the caller's transaction when it asks while holding a lock, so the lookup never waits for a second connection. */
export async function resolveUsagePerson(talkedUserId: unknown, isGuest: unknown, db: Pick<typeof prisma, 'user'> = prisma): Promise<UsagePerson> {
  // A bot server from before this sends neither, and its rows stay "not told"
  if (typeof talkedUserId !== 'string' || !talkedUserId) {
    return { personId: null, guest: typeof isGuest === 'boolean' ? isGuest : null };
  }
  const isEmail = talkedUserId.includes('@');
  // A guest is never looked up, unless the id is an email, which only a signed-in person has
  if (isGuest === true && !isEmail) return { personId: null, guest: true };
  try {
    const user = await db.user.findUnique({
      where: isEmail ? { email: talkedUserId } : { uuid: talkedUserId },
      select: { id: true, isGuest: true },
    });
    if (user && !user.isGuest) return { personId: user.id, guest: false };
  } catch (err) {
    console.error('Error looking up who talked to a bot:', err);
    // Nothing was learned: the bot server's own word stands, never a guess that they are a guest
    return { personId: null, guest: typeof isGuest === 'boolean' ? isGuest : null, lookupFailed: true };
  }
  return { personId: null, guest: true };
}
