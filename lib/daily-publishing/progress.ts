import type { Prisma } from '@prisma/client';
import { z } from 'zod';

export type Rewards = { pointsPerDay?: number; streakFreezes?: number };

// Read the stored Limits row. Unset values stay unset until the owner supplies them.
export async function rewards(tx: Prisma.TransactionClient): Promise<Rewards> {
  const row = await tx.appSetting.findUnique({ where: { key: 'bot-limits' }, select: { value: true } });
  const result = z.object({ dailyPublishing: z.object({
    pointsPerDay: z.int().nonnegative().optional(), streakFreezes: z.int().nonnegative().optional(),
  }) }).safeParse(row?.value);
  return result.success ? result.data.dailyPublishing : {};
}

// Calendar arithmetic is on already-local civil dates. DST cannot shorten or lengthen a day here.
const dayMs = 24 * 60 * 60 * 1000;
export function currentWeek(today: string): string[] {
  const monday = Date.parse(today) - ((new Date(today).getUTCDay() + 6) % 7) * dayMs;
  return Array.from({ length: 7 }, (_, i) => new Date(monday + i * dayMs).toISOString().slice(0, 10));
}

export function progress(dates: string[], today: string, settings: Rewards) {
  const sorted = [...new Set(dates)].sort();
  let streak = 0;
  let spare = settings.streakFreezes;
  let previous: string | undefined;
  // An open day isn't missed yet. A protected gap preserves a run but adds no day or points.
  for (const date of sorted) {
    if (date > today) break;
    if (previous) {
      const gap = (Date.parse(date) - Date.parse(previous)) / dayMs - 1;
      if (gap > 0) {
        if (spare === undefined || gap > spare) {
          streak = 0;
          spare = settings.streakFreezes;
        } else spare -= gap;
      }
    }
    previous = date;
    streak++;
  }
  if (previous && (Date.parse(today) - Date.parse(previous)) / dayMs - 1 > (spare ?? 0)) streak = 0;
  return {
    streak,
    points: settings.pointsPerDay === undefined ? null : sorted.length * settings.pointsPerDay,
  };
}

// Cohort denominator: first-time publishers in this record. Follow the project they first published.
export async function repeatPublishing(tx: Prisma.TransactionClient) {
  const [row] = await tx.$queryRaw<{ firstPublishers: number; returningPublishers: number }[]>`
    WITH first_publish AS (
      SELECT DISTINCT ON (user_id) user_id, artifact_id, local_date, succeeded_at
      FROM daily_publications WHERE personal ORDER BY user_id, succeeded_at, day_earned DESC, request_id
    )
    SELECT count(*)::int AS "firstPublishers", count(*) FILTER (WHERE EXISTS (
      SELECT 1 FROM daily_publications p WHERE p.personal AND p.user_id = f.user_id
        AND p.artifact_id = f.artifact_id AND p.local_date > f.local_date AND p.succeeded_at > f.succeeded_at
    ))::int AS "returningPublishers" FROM first_publish f`;
  return row;
}
