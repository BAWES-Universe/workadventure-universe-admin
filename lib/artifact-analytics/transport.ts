/**
 * One exporter at a time, drop new records once full (including the one being sent).
 * OpenTelemetry log processor, maxQueueSize:
 * https://github.com/open-telemetry/opentelemetry-specification/blob/main/specification/logs/sdk.md#batching-processor
 */
const QUEUE_SIZE = 2048;
// Use PostHog's short remote request budget. No retry on timeout or on any other failure.
// https://github.com/PostHog/posthog-js/blob/main/packages/core/src/posthog-core-stateless.ts#L507-L511
const TIMEOUT_MS = 3000;

const pending: ((signal: AbortSignal) => Promise<void>)[] = [];

async function drain(): Promise<void> {
  while (pending.length) {
    try {
      await pending[0](AbortSignal.timeout(TIMEOUT_MS));
    } catch {
      // No error body or request details in logs. A lost sample never holds up the next one.
    }
    pending.shift();
  }
}

/** Call with a closed-over, already filtered payload. Never keep a request or an App's content in the queue. */
export function enqueueExport(send: (signal: AbortSignal) => Promise<void>): void {
  if (pending.length >= QUEUE_SIZE) return;
  pending.push(send);
  if (pending.length === 1) setImmediate(() => void drain());
}
