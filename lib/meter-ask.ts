import { prisma } from '@/lib/db';
import { askForMore, type AskedFor, type AskedFrom } from '@/lib/meter-requests';
import { memberUsage } from '@/lib/meter-usage';

type Standing = 'ask' | 'not_used_up' | 'unreadable';
/** What runs out over time. Drive space is asked for from the Drive itself (app/api/bricks/drive/more), and the share goals and tasks use from a job's card. */
type RunsOut = Exclude<AskedFor, 'storage' | 'tasks'>;

function standing(usage: Awaited<ReturnType<typeof memberUsage>>, category: RunsOut): Standing {
  const part = category === 'replies' ? usage.chat : usage[category];
  if (part?.unavailable) return 'unreadable';
  return part?.canAskForMore === true ? 'ask' : 'not_used_up';
}

/** One decision for an owner's own tap and their Brick's request. Never return any part of the usage report. */
export async function requestExtraUsage(personId: string, category: RunsOut, viaBrickId: string | null = null, from: AskedFrom = {}) {
  const before = standing(await memberUsage(personId), category);
  if (before !== 'ask') return { status: before } as const;
  // Passed on only when something is known about where they asked
  const where: [] | [AskedFrom] = from.chatBotId || from.timeZone ? [from] : [];
  const { request: open, created } = await askForMore(personId, new Date(), category, viaBrickId, ...where);
  // Extra usage landed during this insert. Never erase another request, an answered request, or one whose new standing is unknown.
  if (created && standing(await memberUsage(personId), category) === 'not_used_up') {
    await prisma.meterRequest.deleteMany({ where: { id: open.id, answeredAt: null } });
    return { status: 'not_used_up' } as const;
  }
  return { status: 'asked', created, askedAt: open.createdAt.toISOString() } as const;
}
