import { prisma } from '@/lib/db';
import type { ComputerProvider } from '@/lib/computer-provider';

/**
 * Removes a computer's building leftovers when its owner asked for it in their Drive while it was off: run once it is on
 * again, before anything else is done on it. Never in the way: a failure is logged and it is tried at the next start.
 */
export async function clearLeftoversIfAsked(botId: string, ref: string, provider: ComputerProvider): Promise<void> {
  try {
    const row = await prisma.brickComputer.findUnique({ where: { botId }, select: { clearLeftoversAt: true } });
    if (!row?.clearLeftoversAt || !provider.clearLeftovers) return;
    await provider.clearLeftovers(ref);
    await prisma.brickComputer.updateMany({ where: { botId, clearLeftoversAt: row.clearLeftoversAt }, data: { clearLeftoversAt: null } });
  } catch (error) {
    console.error('[Computer] Could not clear leftovers:', error instanceof Error ? error.message : 'unknown');
  }
}
