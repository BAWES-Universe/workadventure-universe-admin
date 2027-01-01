import { createHash } from 'node:crypto';
import { workRouteSchema } from '@/lib/brick-work-contract';
import { prisma } from '@/lib/db';

/**
 * A goal or task call the bot server names is the same report every time it is sent: the Brick, the run and which call of
 * the run, as its event in the books is named. It never starts with "w", which marks the calls of a teamwork job.
 */
export function taskReportKey(botId: string, runKey: string, callId: string): string {
  return `t-${createHash('sha256').update(JSON.stringify([botId, runKey, callId])).digest('base64url')}`.slice(0, 36);
}

// The service sends the run id and attempt.round that runBrickTask actually used. Only a route
// admitted on this card can identify a call. A late bill still belongs to the original owner
// after Stop, deletion of the conversation or another claim. It never reopens or changes a card.
export async function workUsage(input: {
  runId: string;
  eventId: unknown;
  botId: string;
  providerId: string;
  keyOwnerId: string | null;
}) {
  const id = input.runId.slice('work:'.length);
  const event = typeof input.eventId === 'string' && /^([1-9]\d*)\.([1-9]\d*)$/.exec(input.eventId);
  if (!event || !Number.isSafeInteger(Number(event[1])) || !Number.isSafeInteger(Number(event[2]))) return null;
  const card = await prisma.brickWorkCard.findUnique({
    where: { id },
    select: { ownerId: true, toId: true, admitted: true },
  });
  if (!card || card.toId !== input.botId || !card.admitted || typeof card.admitted !== 'object' || Array.isArray(card.admitted)) return null;
  const accepted = workRouteSchema.safeParse(card.admitted[event[1]]);
  if (!accepted.success || accepted.data.provider !== input.providerId) return null;
  const ownKey = accepted.data.source === 'own-key';
  if (ownKey ? input.keyOwnerId !== card.ownerId || accepted.data.account !== card.ownerId : input.keyOwnerId !== null) return null;

  // report_key is unique and fits 36 characters. The prefix also lets goalsRoom recognise the
  // first counted call of this attempt without an older attempt releasing its reservation.
  const digest = createHash('sha256').update(JSON.stringify([id, card.toId, input.eventId])).digest('base64url');
  const reportKey = `w${event[1]}-${digest}`.slice(0, 36);
  // When this try was let in (lib/brick-work-cards.ts): its calls count in that window
  const at = (card.admitted as Record<string, unknown>)[`at:${event[1]}`];
  return { id, ownerId: card.ownerId, source: accepted.data.source, reportKey, countedAt: typeof at === 'string' ? new Date(at) : null };
}
