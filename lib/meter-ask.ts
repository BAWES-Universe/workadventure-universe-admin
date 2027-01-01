import { prisma } from '@/lib/db';
import { askForMore, type AskedFor } from '@/lib/meter-requests';
import { memberUsage } from '@/lib/meter-usage';

/** The public request names replies for either the whole window or its goals share. Drive space is asked for from Drive itself. */
type RunsOut = Exclude<AskedFor, 'storage' | 'tasks'>;
type Standing = RunsOut | 'tasks' | 'not_used_up' | 'unreadable';

function standing(usage: Awaited<ReturnType<typeof memberUsage>>, category: RunsOut): Standing {
  const part = category === 'replies' ? usage.chat : usage[category];
  if (part?.unavailable) return 'unreadable';
  if (category === 'replies' && usage.chat.words !== 'out' && usage.goals) {
    // A reply to chat must not close a request for the share that only goals and tasks have used up.
    if ('unavailable' in usage.goals) return 'unreadable';
    if (usage.goals.state === 'share_full') return 'tasks';
  }
  return part?.canAskForMore === true ? category : 'not_used_up';
}

/** One decision for an owner's own tap and their Brick's request. Never return any part of the usage report. */
export async function requestExtraUsage(personId: string, category: RunsOut, viaBrickId: string | null = null) {
  const before = standing(await memberUsage(personId), category);
  if (before === 'not_used_up' || before === 'unreadable') return { status: before } as const;
  const { request: open, created } = await askForMore(personId, new Date(), before, viaBrickId);
  // Extra usage landed during this insert. Never erase another request, an answered request, or one whose new standing is unknown.
  if (created) {
    const after = standing(await memberUsage(personId), category);
    if (after === 'not_used_up') {
      await prisma.meterRequest.deleteMany({ where: { id: open.id, answeredAt: null } });
      return { status: 'not_used_up' } as const;
    }
    if (after !== 'unreadable' && after !== before) {
      // Only retry our own still-open insert. The normal ask path rechecks the Brick and reuses
      // an existing ask in the new category if a second tap got there first.
      const removed = await prisma.meterRequest.deleteMany({ where: { id: open.id, answeredAt: null } });
      if (removed.count) {
        const retry = await askForMore(personId, new Date(), after, viaBrickId);
        return { status: 'asked', created: retry.created, askedAt: retry.request.createdAt.toISOString() } as const;
      }
    }
  }
  return { status: 'asked', created, askedAt: open.createdAt.toISOString() } as const;
}
