import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { getAdapter } from '@/lib/app-adapter';
import { endApprovalsForSignIn, hasApprovalsFor } from '@/lib/bot-actions';
import { inOneWrite } from '@/lib/in-one-write';

/**
 * A ready-made app is connected when the provider says the person finished signing in, not when the sign-in was started: a person
 * who closes the provider's page, or lets it expire, has nothing connected. Asks the provider once, for a connection not yet
 * confirmed, and remembers the answer. Null while it is not confirmed, the adapter is off or the provider cannot be reached (it
 * is then asked again next time; nothing is ever shown as connected on a guess).
 */
export async function confirmReadyMade(
  connection: { id: string; source: string; providerAccountId: string | null; providerConfirmedAt: Date | null },
  db: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<Date | null> {
  if (connection.source !== 'ready_made') return null;
  if (connection.providerConfirmedAt) return connection.providerConfirmedAt;
  const adapter = getAdapter();
  if (!adapter || !connection.providerAccountId) return null;
  try {
    if ((await adapter.connectionStatus({ providerAccountId: connection.providerAccountId })) !== 'active') return null;
  } catch {
    return null;
  }
  const now = new Date();
  // Only the sign-in this answer is about: a newer start in the meantime replaced the account id, and its answer is not this one
  const confirm = (client: Prisma.TransactionClient | typeof prisma) =>
    client.appConnection.updateMany({
      where: { id: connection.id, providerAccountId: connection.providerAccountId, providerConfirmedAt: null },
      data: { providerConfirmedAt: now },
    });
  // The new sign-in is the one in use from here: what was asked while it was still open at the provider ends (lib/bot-actions.ts)
  const marked = !(await hasApprovalsFor(db, connection.id))
    ? await confirm(db)
    : await inOneWrite(db, async (tx) => {
        const written = await confirm(tx);
        if (written.count > 0) await endApprovalsForSignIn(tx, { connectionId: connection.id });
        return written;
      });
  if (marked.count > 0) return now;
  // Nothing changed: an overlapping call may have confirmed this same sign-in a moment ago, which is as good as having done it
  const again = await db.appConnection.findUnique({ where: { id: connection.id }, select: { providerAccountId: true, providerConfirmedAt: true } });
  return again && again.providerAccountId === connection.providerAccountId ? again.providerConfirmedAt : null;
}
