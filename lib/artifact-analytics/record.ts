import { recordFact, recordSave } from './facts';
import { after } from 'next/server';
import { captureArtifact, type ArtifactEvent } from './events';

/** Next runs these only after returning the answer. Never retain a request, a response or an App's text here. */
export function afterAction(work: () => Promise<void>): void {
  try {
    after(async () => {
      try {
        await work();
      } catch {
        // No action depends on measurement. Don't log inputs, failed requests or errors containing them.
      }
    });
  } catch {
    // A runtime without a request lifetime must still return the same answer.
  }
}

/** The browser's own request not to be tracked: Do Not Track, or Global Privacy Control. Both are honoured by sending nothing to PostHog. */
export function optedOut(request: Pick<Headers, 'get'>): boolean {
  return request.get('dnt')?.trim() === '1' || request.get('sec-gpc')?.trim() === '1';
}

/** What a server sends once it has looked at the browser's own request and found neither choice set. */
export const PRIVACY_HEADER = 'x-artifact-privacy';

/**
 * The same choice, for a call a server makes on someone's behalf: the browser's DNT and Sec-GPC do not reach Orbit on their own, so
 * nothing goes to PostHog unless the caller says it checked them. A caller that says nothing (an older game server, a Brick's own
 * make or change) is treated as opted out.
 */
export function serverOptedOut(request: Pick<Headers, 'get'>): boolean {
  return request.get(PRIVACY_HEADER)?.trim().toLowerCase() !== 'allowed' || optedOut(request);
}

/**
 * Do Not Track keeps the event out of PostHog. Orbit's own facts (what the verified render needs) are first-party and stay.
 * A member's save can be undone and done again, so it is exported only when it is a NEW fact (the first save of that version by that member,
 * inside the minute's budget): the database decides what a save counts for, and PostHog hears the same.
 */
export async function recordArtifact(event: ArtifactEvent, userId: string | null, occurredAt: number, doNotTrack = false, fromChat = false, listed?: boolean): Promise<void> {
  if (event.name === 'discover_activity' && event.action === 'star') {
    if (userId && (await recordSave(event, userId, occurredAt))) captureArtifact(event, userId, occurredAt, doNotTrack);
    return;
  }
  captureArtifact(event, userId, occurredAt, doNotTrack);
  if (listed !== undefined) await recordFact(event, userId, occurredAt, undefined, fromChat, listed);
  else if (fromChat) await recordFact(event, userId, occurredAt, undefined, true);
  else await recordFact(event, userId, occurredAt);
}
