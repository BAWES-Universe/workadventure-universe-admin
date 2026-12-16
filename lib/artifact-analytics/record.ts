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

export async function recordArtifact(event: ArtifactEvent, userId: string | null, occurredAt: number): Promise<void> {
  captureArtifact(event, userId, occurredAt);
  await recordFact(event, userId, occurredAt);
}
