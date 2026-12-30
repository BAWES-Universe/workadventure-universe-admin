import * as Sentry from '@sentry/nextjs';
import { prisma } from '@/lib/db';
import type { ComputerProvider } from '@/lib/computer-provider';

/**
 * Removes a computer's building leftovers when its owner asked for it in their Drive while it was off: run once it is on
 * again, before anything else is done on it. The request is cleared after the try, so one cut off part way (this server
 * stopped) is made again at the next start; removing twice does nothing more. A try that fails is cleared too, so it never
 * holds up the starts after it (the person can ask again, the leftovers still show). Nothing is sent by a start that no longer
 * owns the machine.
 */
export async function clearLeftoversIfAsked(botId: string, ref: string, provider: ComputerProvider, stillMine?: () => Promise<boolean>): Promise<void> {
  try {
    const row = await prisma.brickComputer.findUnique({ where: { botId }, select: { clearLeftoversAt: true } });
    if (!row?.clearLeftoversAt || !provider.clearLeftovers) return;
    if (stillMine && !(await stillMine())) return;
    try {
      await provider.clearLeftovers(ref);
    } finally {
      // Only the ask that was carried out: one made meanwhile stays for the next start
      await prisma.brickComputer.updateMany({ where: { botId, clearLeftoversAt: row.clearLeftoversAt }, data: { clearLeftoversAt: null } });
    }
  } catch (error) {
    Sentry.captureException(error, { tags: { area: 'drive', step: 'leftovers' } });
    console.error('[Computer] Could not clear leftovers:', error instanceof Error ? error.message : 'unknown');
  }
}
