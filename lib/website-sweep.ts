import { sweepWebsiteChats } from '@/lib/website-visitors';

const EVERY_MS = 60 * 60 * 1000;
const slot = globalThis as unknown as Record<symbol, ReturnType<typeof setInterval> | undefined>;
const KEY = Symbol.for('orbit.website-sweep');

export function startWebsiteSweep(run: () => Promise<unknown> = sweepWebsiteChats, everyMs: number = EVERY_MS): void {
  if (slot[KEY]) return;
  const timer = setInterval(() => {
    void run().catch((error) => console.error('[WebsiteBrick] Could not sweep old chats:', error instanceof Error ? error.message : 'unknown'));
  }, everyMs);
  timer.unref?.();
  slot[KEY] = timer;
}
