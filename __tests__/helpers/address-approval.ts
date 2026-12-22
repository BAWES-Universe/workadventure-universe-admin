import { prisma } from '@/lib/db';
import { decryptApiKey } from '@/lib/encryption';
import { addressAction } from '@/lib/mcp/address-actions';
import * as guard from '@/lib/mcp/outbound-guard';

/*
 * The three ways a test gets a connection the address rules let through. The App publishes no sign-in details here (the list's own,
 * or the typed ones, are used), so no request leaves the test. The test file mocks `@/lib/mcp/outbound-guard`, which lets
 * `pinnedFetch` be replaced for the time of a check.
 */

let checks = 0;
let putBack: () => void = () => undefined;
async function withSilentApp<T>(run: () => Promise<T>): Promise<T> {
  // Two checks at once share one replacement; the last one out puts back whatever answered before
  if (checks++ === 0) {
    const silent = async (url: string) => new Response(null, { status: url.includes('/.well-known/') ? 404 : 405 });
    if (jest.isMockFunction(guard.pinnedFetch)) {
      const mock = guard.pinnedFetch as jest.MockedFunction<typeof guard.pinnedFetch>;
      const before = mock.getMockImplementation();
      mock.mockImplementation(silent);
      putBack = () => void mock.mockImplementation(before!);
    } else {
      const spy = jest.spyOn(guard, 'pinnedFetch').mockImplementation(silent);
      putBack = () => spy.mockRestore();
    }
  }
  try {
    return await run();
  } finally {
    if (--checks === 0) putBack();
  }
}

/** Connect an app of the list the way a person does: check its address, then approve it. */
export function connectListed(userId: string, catalogKey: string): Promise<string> {
  return withSilentApp(async () => {
    const entry = await prisma.appCatalogEntry.findFirst({ where: { key: catalogKey } });
    const card = await addressAction(userId, {
      action: 'check',
      input: { catalogKey, name: entry?.name ?? catalogKey, address: entry?.serverUrl ?? 'https://unlisted.example.com/mcp', authType: (entry?.authType ?? 'oauth') as 'oauth', typed: {} },
    });
    const made = await addressAction(userId, { action: 'connect', ticket: (card as { ticket: string }).ticket, lookOnly: false });
    return (made as { connectionId: string }).connectionId;
  });
}

/** Add an app by its link with a key, the way a person does: check the address, then approve it. */
export function connectLink(userId: string, name: string, address: string, secret: string): Promise<string> {
  return withSilentApp(async () => {
    const card = await addressAction(userId, { action: 'check', input: { name, address, authType: 'bearer', typed: {} } });
    const made = await addressAction(userId, { action: 'connect', ticket: (card as { ticket: string }).ticket, secret, lookOnly: false });
    return (made as { connectionId: string }).connectionId;
  });
}

/** Add an app to one Brick by its link, the way its manager does: check the address, then approve it. */
export function connectBotServer(userId: string, botId: string, name: string, address: string): Promise<string> {
  return withSilentApp(async () => {
    const card = await addressAction(userId, { action: 'check', input: { botId, name, address, authType: 'none', typed: {} } });
    const made = await addressAction(userId, { action: 'connect', ticket: (card as { ticket: string }).ticket, lookOnly: false });
    return (made as { serverId: string }).serverId;
  });
}

/** A person checking and approving a connection they already have, with the sign-in addresses it has now. */
export function approveAgain(userId: string, connectionId: string): Promise<void> {
  return withSilentApp(async () => {
    const row = await prisma.appConnection.findUniqueOrThrow({ where: { id: connectionId } });
    const { clientId, authorizeUrl, tokenUrl } = JSON.parse(decryptApiKey(row.authConfig!)) as Record<string, string>;
    const card = await addressAction(userId, {
      action: 'check', input: { connectionId, name: row.name, address: row.serverUrl, authType: 'oauth', typed: { clientId, authorizeUrl, tokenUrl } },
    });
    await addressAction(userId, { action: 'connect', ticket: (card as { ticket: string }).ticket, lookOnly: false });
  });
}

/** What the migration wrote for a connection made before addresses were approved. */
export async function connectedBefore(connectionId: string): Promise<void> {
  const row = await prisma.appConnection.findUniqueOrThrow({ where: { id: connectionId } });
  const approval = JSON.stringify({ legacy: true, id: 'before', resource: row.serverUrl, authType: row.authType, lookOnly: false });
  await prisma.$executeRaw`
    INSERT INTO app_address_approvals (id, connection_id, approval, approved_at) VALUES (${'before:' + connectionId}, ${connectionId}, ${approval}::jsonb, now())`;
}
