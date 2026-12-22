import type { Prisma } from '@prisma/client';
import { recordPublish, validZone } from './record';

/**
 * What the owner's own actions on an artifact write to the daily publishing record. Each is called in the transaction that
 * makes the change, so a change that does not land records nothing. Only a signed-in person's own action is recorded: there
 * is no bot route for any of them, and a guest has no calendar.
 */

export interface Maker {
  userId: string;
  artifactId: string;
  now: Date;
  /** The person's IANA zone, as the game sent it: the day counts where they are. */
  timeZone?: string;
}

// A zone nobody knows is left out, so it can never stop a publish: the saved one applies.
const zoneOf = ({ timeZone }: Maker) => (timeZone && validZone(timeZone) ? timeZone : undefined);

/**
 * Has this version been out before? Its own publish time says so, and so does the one a restore brought it back from
 * ("Restored version N", the summary restoreVersion writes): restoring an old release and publishing it again is not new work.
 */
export async function wasPublished(tx: Prisma.TransactionClient, artifactId: string, number: number): Promise<boolean> {
  let at = number;
  for (;;) {
    const row = await tx.artifactVersion.findUnique({ where: { artifactId_number: { artifactId, number: at } }, select: { publishedAt: true, summary: true } });
    if (!row) return false;
    if (row.publishedAt) return true;
    const from = Number(/^Restored version (\d+)$/.exec(row.summary ?? '')?.[1]);
    // Only ever further back, so the walk ends
    if (!Number.isSafeInteger(from) || from <= 0 || from >= at) return false;
    at = from;
  }
}

/** Publish, unpublish, a restore, or sharing that takes a link away. `previouslyPublished` is read before the write. */
export async function recordLinkEvent(
  tx: Prisma.TransactionClient,
  maker: Maker,
  event: { action: 'publish' | 'unpublish' | 'restore' | 'share'; version: number; previouslyPublished?: boolean },
): Promise<void> {
  await recordPublish(tx, {
    userId: maker.userId,
    artifactId: maker.artifactId,
    version: event.version,
    // One per write that landed: a second publish of the same version is its own event, and can never earn again
    requestId: `${event.action}:${maker.artifactId}:${event.version}:${maker.now.toISOString()}`,
    action: event.action,
    destination: 'link',
    trigger: 'person',
    previouslyPublished: event.previouslyPublished ?? false,
    succeededAt: maker.now,
    timeZone: zoneOf(maker),
  });
}

/** A team copy added or updated: a publish to that team. Says whether it completed the person's day, and which day. */
export async function recordTeamCopy(
  tx: Prisma.TransactionClient,
  maker: Maker,
  copy: { teamId: string; teamCopyId: string; teamCopyVersion: number; sourceVersion: number },
): Promise<{ dayEarned: boolean; localDate: string }> {
  const recorded = await recordPublish(tx, {
    userId: maker.userId,
    artifactId: maker.artifactId,
    version: copy.sourceVersion,
    requestId: `library:${copy.teamCopyId}:${copy.teamCopyVersion}`,
    action: 'publish',
    destination: 'library',
    teamId: copy.teamId,
    teamCopyId: copy.teamCopyId,
    teamCopyVersion: copy.teamCopyVersion,
    trigger: 'person',
    previouslyPublished: await wasPublished(tx, maker.artifactId, copy.sourceVersion),
    succeededAt: maker.now,
    timeZone: zoneOf(maker),
  });
  return { dayEarned: recorded.dayEarned, localDate: recorded.localDate };
}
