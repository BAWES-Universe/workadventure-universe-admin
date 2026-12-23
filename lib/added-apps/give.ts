import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { createConnection } from '@/lib/app-connections';
import { addedConnectionAddress } from '@/lib/added-apps/values';

/**
 * An App with Universe's key has nothing to connect: every person's Brick has it, like the research Apps. It is given to a Brick the first
 * time the Brick's Apps are read, as a connection of its owner and a grant, so everything that works per Brick (headings, Asks first,
 * remove) works for it unchanged. Given once: a Brick it was taken from, or a person who disconnected it, is never given it again by
 * Universe (they can still connect it themselves from the list).
 */
export async function giveAddedApps(botId: string): Promise<void> {
  const bot = await prisma.bot.findUnique({ where: { id: botId }, select: { roomId: true, ownerId: true, deletedAt: true } });
  if (!bot?.ownerId || bot.roomId !== null || bot.deletedAt !== null) return;
  const ownerId = bot.ownerId;
  const entries = await prisma.appCatalogEntry.findMany({ where: { access: 'universe', enabled: true }, select: { key: true, name: true } });
  if (entries.length === 0) return;
  const given = new Set((await prisma.addedAppGiven.findMany({ where: { botId }, select: { entryKey: true } })).map((row) => row.entryKey));
  const missing = entries.filter((entry) => !given.has(entry.key));
  if (missing.length === 0) return;
  // A guest has no account and no credit: nothing is given
  const owner = await prisma.user.findUnique({ where: { id: ownerId }, select: { isGuest: true } });
  if (!owner || owner.isGuest) return;
  for (const entry of missing) {
    try {
      await give(botId, ownerId, entry);
    } catch (error) {
      // Given by another read at the same moment, or the App was just removed: the next read sees it as it is
      if (!(error instanceof Prisma.PrismaClientKnownRequestError && (error.code === 'P2002' || error.code === 'P2003'))) throw error;
    }
  }
}

async function give(botId: string, ownerId: string, entry: { key: string; name: string }): Promise<void> {
  await prisma.$transaction(async (tx) => {
    // The entry is held shared while it is given, so removing it at the same moment waits for this or is waited for
    const live = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "app_catalog_entries" WHERE "key" = ${entry.key} AND "access" = 'universe' FOR SHARE`;
    if (live.length === 0) return;
    const connection = await tx.appConnection.findFirst({ where: { ownerId, catalogKey: entry.key }, select: { id: true, source: true } });
    const before = await tx.addedAppGiven.findFirst({ where: { entryKey: entry.key, personId: ownerId }, select: { botId: true } });
    await tx.addedAppGiven.create({ data: { entryKey: entry.key, botId, personId: ownerId } });
    // They had it and disconnected it: their other Bricks don't get it back on their own
    if (!connection && before) return;
    const connectionId =
      connection?.id ??
      (await createConnection(ownerId, { name: entry.name, serverUrl: addedConnectionAddress(entry.key), authType: 'none', authConfig: null, source: 'universe', catalogKey: entry.key }, tx)).id;
    if (connection && connection.source !== 'universe') return;
    await tx.botMcpServer.createMany({ data: [{ botId, connectionId, name: entry.name, serverUrl: '', authType: 'none', connectedById: ownerId }], skipDuplicates: true });
  });
}
