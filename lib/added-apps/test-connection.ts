import { prisma } from '@/lib/db';
import { offeredName, readActions } from '@/lib/added-apps/values';

/**
 * "Test" on a Brick's App that Universe pays for (lib/added-apps): the person's connection holds no way in, so there is nothing of theirs
 * to try. It answers with what the App is set up to do; a super admin checks the address itself on the Apps page.
 */
export async function testAddedApp(catalogKey: string | null) {
  const entry = catalogKey ? await prisma.appCatalogEntry.findFirst({ where: { key: catalogKey, access: 'universe', enabled: true }, select: { actions: true } }) : null;
  const toolNames = entry && catalogKey ? readActions(entry.actions).map((action) => offeredName(catalogKey, action.name, action.nameVersion)) : [];
  return {
    checkKind: 'catalog' as const,
    success: !!entry,
    toolCount: toolNames.length,
    toolNames,
    error: entry ? undefined : 'This App is no longer offered.',
    incomplete: undefined as boolean | undefined,
    note: undefined as string | undefined,
    status: null,
    statusText: null,
    errorCode: null,
    wwwAuthenticate: null,
    errorBody: null,
  };
}
