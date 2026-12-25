import { driveLimitBytes } from '@/lib/drive-limits';
import { driveUsage } from '@/lib/drive-usage';

/** Whether a person's Drive can take this much more. Always, until a super admin typed an amount. */
export async function driveHasRoom(userId: string, bytes: number, now: Date = new Date()): Promise<boolean> {
  const limit = await driveLimitBytes(userId);
  if (limit === null) return true;
  const { used } = await driveUsage(userId, now);
  return used + Math.max(0, bytes) <= limit;
}
