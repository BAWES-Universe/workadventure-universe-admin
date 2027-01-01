/**
 * The cards of a tool's lost sign-in against a real database: a card that is made for an instant another person's dismissed card already holds
 * (same key) must not undo the rest of the work. Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest __tests__/api/tool-signin-db.test.ts --runInBand
 */
import { randomUUID } from 'node:crypto';

jest.mock('@/lib/bot-permissions', () => ({
  ...jest.requireActual('@/lib/bot-permissions'),
  canManageBotMcpServers: jest.fn(async () => true),
}));

process.env.ENCRYPTION_KEY = 'ab'.repeat(32);

import { prisma } from '@/lib/db';
import { credentialMatch } from '@/lib/mcp/credential-stamp';
import { ensureDefaultBrick } from '@/lib/brick-default';
import { markToolReconnected, noteToolWorked, reportConnectionSignIn, reportToolSignIn, syncToolSignInNotices, TOOL_SIGNIN_KIND } from '@/lib/tool-signin';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const tag = randomUUID().slice(0, 8);
const people: string[] = [];
let counter = 0;
async function person(name: string) {
  const unique = `${name}-${tag}-${++counter}`;
  const user = await prisma.user.create({ data: { uuid: unique, email: `${unique}@example.test`, name } });
  people.push(user.id);
  const { brick } = await ensureDefaultBrick(user.id);
  return { id: user.id, brickId: brick!.id };
}

run('a tool sign-in card that is a duplicate, in a real database', () => {
  afterAll(async () => {
    await prisma.userNotice.deleteMany({ where: { userId: { in: people } } });
    await prisma.bot.deleteMany({ where: { createdById: { in: people } } }).catch(() => undefined);
    await prisma.user.deleteMany({ where: { id: { in: people } } });
  });

  it('keeps the other person’s updated card, and says it finished, when the new card for another person is one that was already made and dismissed', async () => {
    const owner = await person('owner');
    const other = await person('other');
    const early = new Date('2026-11-05T09:54:00.000Z');
    const late = new Date('2026-11-05T09:58:00.000Z');
    const connection = (name: string, connectedById: string, signInLostAt: Date) =>
      prisma.botMcpServer.create({ data: { botId: owner.brickId, name, serverUrl: `https://${name}.example.test/mcp`, authType: 'oauth', signInLostAt, connectedById } });
    await connection('First', owner.id, early);
    const second = await connection('Second', other.id, late);
    const dedupeKey = `${TOOL_SIGNIN_KIND}:${owner.brickId}:${late.toISOString()}`;
    // The owner has a card up for an earlier outage; the other person dismissed their card for this very instant
    const open = await prisma.userNotice.create({ data: { userId: owner.id, kind: TOOL_SIGNIN_KIND, dedupeKey: `${TOOL_SIGNIN_KIND}:${owner.brickId}:old`, title: 'old title', body: 'old body' } });
    await prisma.userNotice.create({ data: { userId: other.id, kind: TOOL_SIGNIN_KIND, dedupeKey, title: 't', body: 'b', dismissedAt: new Date() } });

    await expect(syncToolSignInNotices(owner.brickId, { serverId: second.id, at: late })).resolves.toBe(true);

    // The owner's card was brought up to date in the same transaction: a duplicate for the other person did not roll it back
    expect((await prisma.userNotice.findUniqueOrThrow({ where: { id: open.id } })).title).not.toBe('old title');
    // The dismissed card is still dismissed, and no second one was made
    const others = await prisma.userNotice.findMany({ where: { userId: other.id, kind: TOOL_SIGNIN_KIND } });
    expect(others).toHaveLength(1);
    expect(others[0].dismissedAt).not.toBeNull();
  });

  const at = (minute: number) => new Date(Date.UTC(2026, 10, 5, 10, minute));
  const keyApp = async (name: string, data: object) => {
    const owner = await person(name);
    const row = await prisma.botMcpServer.create({ data: { botId: owner.brickId, name, serverUrl: `https://${name}.example.test/mcp`, authType: 'api-key', ...data } });
    return { botId: owner.brickId, id: row.id, read: () => prisma.botMcpServer.findUniqueOrThrow({ where: { id: row.id } }) };
  };

  it('ignores success, refusal and silence when the key changes after the report was checked', async () => {
    const app = await keyApp('stale', { authConfig: 'first' });
    const match = credentialMatch(await app.read());
    await prisma.botMcpServer.update({ where: { id: app.id }, data: { authConfig: 'second' } });
    await reportToolSignIn(app.botId, app.id, { state: 'expired', onCall: true, match });
    await reportToolSignIn(app.botId, app.id, { state: 'no-answer', match });
    await reportToolSignIn(app.botId, app.id, { state: 'ok', match });
    await noteToolWorked(app.botId, app.id, undefined, undefined, true, match);
    expect(await app.read()).toMatchObject({ signInLostAt: null, noAnswerAt: null, lastWorkedAt: null, listOpenedAt: null, reconnectedAt: null });

    await prisma.botMcpServer.update({ where: { id: app.id }, data: { signInLostAt: at(1) } });
    await noteToolWorked(app.botId, app.id, undefined, undefined, true, match);
    expect((await app.read()).signInLostAt).toEqual(at(1));
    await noteToolWorked(app.botId, app.id, undefined, undefined, true, credentialMatch(await app.read()));
    expect((await app.read()).signInLostAt).toBeNull();
  });

  it('checks the current connection headers on a grant even for reports without a clock', async () => {
    const owner = await person('grant');
    const connection = await prisma.appConnection.create({
      data: { ownerId: owner.id, name: 'Test', serverUrl: 'https://grant.example.test/mcp', authType: 'api-key', authConfig: 'v1', headers: { 'X-Team': 'abc' } },
    });
    const row = await prisma.botMcpServer.create({
      data: { botId: owner.brickId, connectionId: connection.id, name: 'Test', serverUrl: '', authType: 'none' },
      include: { connection: true },
    });
    const read = () => prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } });
    const match = credentialMatch(row);
    const current = await prisma.appConnection.update({ where: { id: connection.id }, data: { headers: { 'X-Team': 'changed' } } });
    await reportToolSignIn(row.botId, row.id, { state: 'expired', onCall: true, match });
    await reportToolSignIn(row.botId, row.id, { state: 'no-answer', match });
    await reportToolSignIn(row.botId, row.id, { state: 'ok', match });
    await noteToolWorked(row.botId, row.id, undefined, undefined, true, match);
    expect(await read()).toMatchObject({ signInLostAt: null, noAnswerAt: null, lastWorkedAt: null, listOpenedAt: null, reconnectedAt: null });

    await reportToolSignIn(row.botId, row.id, { state: 'expired', onCall: true, match: credentialMatch({ ...row, connection: current }) });
    expect((await read()).signInLostAt).not.toBeNull();
    await noteToolWorked(row.botId, row.id, undefined, undefined, true, match);
    expect((await read()).signInLostAt).not.toBeNull();
  });

  it('lets a successful ready-made connection clear a refused sign-in with authType none', async () => {
    const owner = await person('ready');
    const connection = await prisma.appConnection.create({
      data: { ownerId: owner.id, name: 'Ready', serverUrl: 'https://ready.example.test/mcp', source: 'ready_made', authType: 'none', signInLostAt: at(1), signInLostStatus: 401, signInLostOnCall: true },
    });
    expect(await reportConnectionSignIn(connection.id, { state: 'ok' }, at(3))).toEqual({ changed: true });
    expect(await prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } })).toMatchObject({ signInLostAt: null, signInLostStatus: null });
  });

  it('holds a refused key after a late use and a list until an accepted Test', async () => {
    const app = await keyApp('listed', { signInLostAt: at(1), signInLostOnCall: true });
    await reportToolSignIn(app.botId, app.id, { state: 'ok', at: at(5) });
    expect((await app.read()).signInLostAt).toEqual(at(1));
    await noteToolWorked(app.botId, app.id, at(3));
    expect(await app.read()).toMatchObject({ signInLostAt: at(1), lastWorkedAt: at(3) });
    await noteToolWorked(app.botId, app.id, at(3), undefined, true);
    expect(await app.read()).toMatchObject({ signInLostAt: null, lastWorkedAt: at(3) });
  });

  it('keeps a use recorded since the new key was saved', async () => {
    const app = await keyApp('newer', { lastWorkedAt: at(5) });
    await markToolReconnected(app.id, null, at(4));
    expect((await app.read()).lastWorkedAt).toEqual(at(5));
  });

  it('does not let a list clear a call refused with a key sent in an extra header, on a connection', async () => {
    const owner = await person('header');
    const connection = await prisma.appConnection.create({ data: { ownerId: owner.id, name: 'Headed', serverUrl: 'https://headed.example.test/mcp', authType: 'none', headers: { 'X-Custom-Key': 'k' }, signInLostAt: at(1), signInLostOnCall: true } });
    await reportConnectionSignIn(connection.id, { state: 'ok' }, at(5));
    expect(await prisma.appConnection.findUniqueOrThrow({ where: { id: connection.id } })).toMatchObject({ signInLostAt: at(1), reconnectedAt: null });
  });

  it('keeps a refusal met when the app was opened from coming back after its list opened, and lets one met on a call through', async () => {
    const app = await keyApp('reopened', { signInLostAt: at(1) });
    await reportToolSignIn(app.botId, app.id, { state: 'ok', at: at(5) });
    expect(await app.read()).toMatchObject({ signInLostAt: at(1), listOpenedAt: at(5) });
    await reportToolSignIn(app.botId, app.id, { state: 'ok', at: at(5), acceptedTest: true });
    expect(await app.read()).toMatchObject({ signInLostAt: null, reconnectedAt: null, listOpenedAt: at(5) });
    await reportToolSignIn(app.botId, app.id, { state: 'expired', at: at(2) });
    expect((await app.read()).signInLostAt).toBeNull();
    await reportToolSignIn(app.botId, app.id, { state: 'expired', at: at(3), onCall: true });
    expect((await app.read()).signInLostAt).toEqual(at(3));
  });

  it('leaves what a newer key met alone when an older save finishes late', async () => {
    const app = await keyApp('slow', { reconnectedAt: at(5), signInLostAt: at(6) });
    await markToolReconnected(app.id, null, at(4));
    expect(await app.read()).toMatchObject({ reconnectedAt: at(5), signInLostAt: at(6) });
  });
});
