import type { Prisma } from '@prisma/client';

// A Library action names the team copy and the exact revision of it that the action committed (library_item_versions.number):
// the same source version can have more than one revision, and the calendar must open the one that was recorded.
type Target =
  | { destination: 'library'; teamId: string; teamCopyId: string; teamCopyVersion: number }
  | { destination: 'link' | 'discover'; teamId?: never; teamCopyId?: never; teamCopyVersion?: never };

export type PublishEvent = Target & {
  userId: string;
  requestId: string;
  artifactId: string;
  version: number;
  trigger: 'person' | 'brick_request';
  action: 'publish' | 'restore' | 'relist' | 'share' | 'unpublish';
  // The existing version's publishedAt BEFORE the successful write, including pre-ledger history.
  previouslyPublished: boolean;
  succeededAt: Date;
  timeZone?: string;
};

export function validZone(zone: string): boolean {
  if (!zone.trim() || zone.startsWith('+') || zone.startsWith('-')) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

export function localDay(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
}

// Written by restoreVersion (lib/artifact-service.ts) on the version it makes from an older one
const RESTORED = /^Restored version ([1-9]\d*)$/;
type Version = { number: number; publishedAt: Date | null; summary: string | null };

/**
 * Whether this version, or one it was restored from, has been published. A restore copies an older version under a new number,
 * and publishing that copy is not new work. Read BEFORE the write that publishes.
 */
export async function publishedBefore(db: Pick<Prisma.TransactionClient, 'artifactVersion'>, artifactId: string, version: Version): Promise<boolean> {
  let current: Version | null = version;
  while (current) {
    if (current.publishedAt) return true;
    const from: number = Number(RESTORED.exec(current.summary ?? '')?.[1]);
    // Always an older number, so the walk ends
    if (!(from < current.number)) return false;
    current = await db.artifactVersion.findUnique({ where: { artifactId_number: { artifactId, number: from } } });
  }
  return false;
}

/** The zone a Game sends with an action: one it cannot mean is dropped, never a reason to refuse the action. */
export const zoneOf = (zone: string | undefined): string | undefined => (zone !== undefined && validZone(zone) ? zone : undefined);

/**
 * Internal only. Call in the transaction of a successful authorized action, never from a browser,
 * a scheduled job or an asynchronous listing check. A Library addition or update is a publish.
 * The caller supplies a stable request id and the version of the maker's artifact (not its team copy).
 */
export async function recordPublish(tx: Prisma.TransactionClient, event: PublishEvent) {
  const { userId, requestId, artifactId, version, action, destination, succeededAt, trigger } = event;
  if (!requestId || !artifactId || !Number.isSafeInteger(version) || version <= 0 ||
      (trigger !== 'person' && trigger !== 'brick_request') ||
      (event.timeZone !== undefined && !validZone(event.timeZone)) ||
      (destination === 'library' && (!event.teamId || !event.teamCopyId || !Number.isSafeInteger(event.teamCopyVersion) || event.teamCopyVersion! <= 0))) {
    throw new Error('Invalid daily publication');
  }

  // Upsert acquires the same row lock even across different requests/destinations. Subsequent
  // reads see the winning commit at the normal PostgreSQL READ COMMITTED isolation level.
  const [account] = await tx.$queryRaw<{ timeZone: string }[]>`
    INSERT INTO daily_publishers(user_id,time_zone) VALUES (${userId},${event.timeZone ?? 'UTC'})
    ON CONFLICT (user_id) DO UPDATE SET user_id = EXCLUDED.user_id
    RETURNING time_zone AS "timeZone"`;
  const original = await tx.dailyPublication.findUnique({ where: { userId_requestId: { userId, requestId } } });
  if (original) {
    if (original.artifactId !== artifactId || original.version !== version || original.destination !== destination ||
        original.teamId !== (event.teamId ?? null) || original.teamCopyId !== (event.teamCopyId ?? null) ||
        original.teamCopyVersion !== (event.teamCopyVersion ?? null) ||
        original.action !== action || original.trigger !== trigger) {
      throw new Error('Publication request id already used');
    }
    return original;
  }
  // Learn the current zone on a direct publish as well as a visit to Yours.
  // Never let a delayed replay overwrite a newer preference.
  if (event.timeZone && event.timeZone !== account.timeZone) {
    await tx.dailyPublisher.update({ where: { userId }, data: { timeZone: event.timeZone } });
  }
  const timeZone = event.timeZone ?? account.timeZone;
  const localDate = localDay(succeededAt, timeZone);
  const teamId = event.teamId ?? null;
  const creditable = action === 'publish';
  const history = creditable ? await tx.dailyPublication.findMany({
    where: { userId, artifactId, version, action: 'publish' },
    select: { teamId: true },
  }) : [];
  const personal = creditable && !event.previouslyPublished && !history.length;
  const team = creditable && teamId !== null && !history.some(row => row.teamId === teamId);
  const dayEarned = personal && !(await tx.dailyPublication.findFirst({
    where: { userId, localDate, dayEarned: true }, select: { userId: true },
  }));
  const teamDayEarned = team && !(await tx.dailyPublication.findFirst({
    where: { userId, localDate, teamId, teamDayEarned: true }, select: { userId: true },
  }));
  // A pin belongs to the selected version. It must not quietly return if a withdrawn
  // link later becomes public again. Team changes never change personal pins.
  if (destination !== 'library') {
    if (action === 'unpublish' || action === 'share') {
      await tx.dailyProfilePin.deleteMany({ where: { userId, artifactId } });
    } else if (action === 'publish') {
      await tx.dailyProfilePin.deleteMany({ where: { userId, artifactId, version: { not: version } } });
    }
  }
  return tx.dailyPublication.create({ data: {
    userId, requestId, artifactId, version, trigger, action, destination, teamId, teamCopyId: event.teamCopyId ?? null, teamCopyVersion: event.teamCopyVersion ?? null,
    timeZone, localDate, succeededAt, personal, team, dayEarned, teamDayEarned,
  } });
}
