import { recordFact } from './facts';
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

/** Do Not Track keeps the event out of PostHog. Orbit's own facts (what the verified render needs) are first-party and stay. */
export async function recordArtifact(event: ArtifactEvent, userId: string | null, occurredAt: number, doNotTrack = false): Promise<void> {
  captureArtifact(event, userId, occurredAt, doNotTrack);
  await recordFact(event, userId, occurredAt);
}
