import { prisma } from '@/lib/db';
import { getServerLimits } from '@/lib/bot-limits';

/**
 * How much room a person's Drive has (approved item 28): the amount a super admin typed for this person, or else the one for
 * everyone. Null when neither was typed: nothing shows a limit and nothing is refused.
 */

export const GB = 1024 ** 3;

export async function driveLimitBytes(userId: string): Promise<number | null> {
  const [person, limits] = await Promise.all([prisma.user.findUnique({ where: { id: userId }, select: { driveGb: true } }), getServerLimits()]);
  const gb = person?.driveGb ?? limits.files.drive;
  return gb > 0 ? gb * GB : null;
}
