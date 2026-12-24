/** A person's own App on a map Brick, with who may use it. Synthetic rows only, on the same disposable database as app-sharing-db. */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
const mockUser: { current: { id: string } | null } = { current: null };
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => mockUser.current) }));
import { prisma } from '@/lib/db';
import { checkAppUse } from '@/lib/app-connections';
import { createRequest, decide } from '@/lib/bot-actions';
import { flag } from '@/lib/permissions';
import { GET } from '@/app/api/bots/[id]/shared-apps/route';
import { DELETE, PUT } from '@/app/api/bots/[id]/shared-apps/[connectionId]/route';
import { PUT as PUT_POLICY } from '@/app/api/bots/[id]/mcp-servers/[serverId]/policy/route';
import { PATCH as PATCH_SERVER } from '@/app/api/bots/[id]/mcp-servers/[serverId]/route';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const tag = randomUUID();
const req = (method: string, body?: object) =>
  new NextRequest('https://fixture.invalid/api', { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
const as = (id: string) => {
  mockUser.current = { id };
};

run('Apps a map Brick owner lets it use', () => {
  const people: Record<'owner' | 'manager' | 'sara' | 'visitor' | 'stranger', { id: string; uuid: string }> = {} as never;
  let universe = '';
  let other = '';
  let botId = '';
  let gmail = '';
  let notion = '';
  let staff = '';
  let managers = '';
  let elsewhere = '';

  const put = (connectionId: string, body: object, bot = botId) => PUT(req('PUT', body), { params: Promise.resolve({ id: bot, connectionId }) });
  const list = () => GET(req('GET'), { params: Promise.resolve({ id: botId }) });
  const take = (connectionId: string) => DELETE(req('DELETE'), { params: Promise.resolve({ id: botId, connectionId }) });
  const grant = async (connectionId = gmail) => prisma.botMcpServer.findFirstOrThrow({ where: { botId, connectionId } });
  const use = async (requesterKey?: string) => checkAppUse(botId, (await grant()).id, { requesterKey });

  async function member(universeId: string, userId: string, roleId: string) {
    await prisma.universeMember.create({ data: { universeId, userId, roles: { create: { roleId, allWorlds: true } } } });
  }

  beforeAll(async () => {
    process.env.ENCRYPTION_KEY = 'a'.repeat(64);
    for (const who of ['owner', 'manager', 'sara', 'visitor', 'stranger'] as const) {
      const uuid = `${who}-${tag}`;
      const user = await prisma.user.create({ data: { uuid, email: `${uuid}@example.test`, name: who === 'sara' ? 'Sara' : who, matrixChatId: `@${uuid}:example.test` } });
      people[who] = { id: user.id, uuid };
    }
    universe = (await prisma.universe.create({ data: { ownerId: people.owner.id, slug: tag, name: 'Demo' } })).id;
    const world = await prisma.world.create({ data: { universeId: universe, name: 'Demo', slug: tag } });
    const room = await prisma.room.create({ data: { worldId: world.id, slug: tag, name: 'Headquarters' } });
    botId = (await prisma.bot.create({ data: { name: 'Greeter', roomId: room.id, createdById: people.owner.id, behaviorConfig: {} } })).id;
    const role = (universeId: string, key: string, name: string, permissions = BigInt(0)) =>
      prisma.role.create({ data: { universeId, key, name, permissions, position: 1 } });
    staff = (await role(universe, 'staff', 'Staff')).id;
    managers = (await role(universe, 'managers', 'Managers', flag('MANAGE_BOTS'))).id;
    other = (await prisma.universe.create({ data: { ownerId: people.stranger.id, slug: `o-${tag}`, name: 'Other' } })).id;
    elsewhere = (await role(other, 'staff', 'Staff')).id;
    await member(universe, people.sara.id, staff);
    await member(universe, people.manager.id, managers);
    const app = async (ownerId: string, name: string) =>
      (await prisma.appConnection.create({ data: { ownerId, connectedById: ownerId, name, serverUrl: 'https://sample.example.org/app', source: 'link' } })).id;
    gmail = await app(people.owner.id, 'Gmail');
    notion = await app(people.manager.id, 'Notion');
  });

  afterAll(async () => {
    await prisma.universe.deleteMany({ where: { id: { in: [universe, other] } } });
    await prisma.user.deleteMany({ where: { id: { in: Object.values(people).map((person) => person.id) } } });
    await prisma.$disconnect();
  });

  it('lists the caller’s own Apps and the roles that can be named, and hides the Brick from anyone who does not manage it', async () => {
    as(people.owner.id);
    const body = await (await list()).json();
    expect(body.bot).toEqual({ id: botId, name: 'Greeter', room: 'Headquarters' });
    expect(body.roles.map((role: { name: string }) => role.name)).toEqual(expect.arrayContaining(['Staff', 'Managers']));
    expect(body.mine.map((app: { name: string }) => app.name)).toEqual(['Gmail']);
    expect(body.shares).toEqual([]);
    as(people.visitor.id);
    expect((await list()).status).toBe(404);
    expect((await put(gmail, { audience: 'everyone' })).status).toBe(404);
  });

  it('refuses another person’s App, a role of another universe and no role at all', async () => {
    as(people.owner.id);
    expect((await put(notion, { audience: 'everyone' })).status).toBe(404);
    expect((await put(gmail, { audience: 'roles', roleIds: [elsewhere] })).status).toBe(400);
    expect((await put(gmail, { audience: 'roles', roleIds: [] })).status).toBe(400);
    // The database itself refuses a personal App on a map Brick with no audience chosen
    await expect(prisma.botMcpServer.create({ data: { botId, name: 'Gmail', serverUrl: '', connectionId: gmail } })).rejects.toThrow();
  });

  it('lets only the chosen roles use it, and says who to ask and how to name them', async () => {
    as(people.owner.id);
    expect((await put(gmail, { audience: 'roles', roleIds: [staff] })).status).toBe(201);
    expect(await grant()).toMatchObject({ audience: 'roles', lookUpSetting: 'asksFirst', makeSetting: 'asksFirst', changeSetting: 'asksFirst', deleteSendSetting: 'asksFirst' });
    expect(await use(people.sara.uuid)).toMatchObject({
      allowed: true,
      paidBy: { kind: 'person', personId: people.owner.id },
      askOwner: { ownerUuid: people.owner.uuid, askerLabel: 'Sara (Staff)', place: 'Headquarters', ownerMatrixUserId: `@${people.owner.uuid}:example.test` },
    });
    const own = await use(people.owner.uuid);
    expect(own).toMatchObject({ allowed: true });
    expect(own).not.toHaveProperty('askOwner');
    for (const nobody of [people.visitor.uuid, 'not-an-account', undefined]) {
      expect(await use(nobody)).toMatchObject({ allowed: false, reason: 'not_owner' });
    }
    expect(await checkAppUse(botId, (await grant()).id, { forOwner: true })).toMatchObject({ allowed: false });
  });

  it('keeps it to the owner, or opens it to everyone, and a change ends what was waiting', async () => {
    as(people.owner.id);
    const before = (await grant()).policyRevision;
    expect((await put(gmail, { audience: 'onlyMe' })).status).toBe(200);
    expect((await grant()).policyRevision).toBeGreaterThan(before);
    expect(await use(people.sara.uuid)).toMatchObject({ allowed: false, reason: 'not_owner' });
    expect((await put(gmail, { audience: 'everyone', settings: { lookUp: 'rightAway', make: 'asksFirst', change: 'off', deleteSend: 'off' } })).status).toBe(200);
    expect(await grant()).toMatchObject({ lookUpSetting: 'rightAway', changeSetting: 'off', audienceRoles: null });
    expect(await use(people.visitor.uuid)).toMatchObject({ allowed: true, askOwner: { askerLabel: 'visitor' } });
    expect(await use(undefined)).toMatchObject({ allowed: true, askOwner: { askerLabel: 'Someone' } });
    // Changing only who may use it keeps what was chosen for what it may do
    expect((await put(gmail, { audience: 'roles', roleIds: [staff] })).status).toBe(200);
    expect(await grant()).toMatchObject({ lookUpSetting: 'rightAway', changeSetting: 'off' });
  });

  it('leaves what a shared App may do to its owner: another manager can switch it off and nothing else', async () => {
    const serverId = (await grant()).id;
    const params = { params: Promise.resolve({ id: botId, serverId }) };
    const policy = () => PUT_POLICY(req('PUT', { changesThings: 'rightAway' }), params);
    const turn = (enabled: boolean) => PATCH_SERVER(req('PATCH', { enabled }), params);
    as(people.manager.id);
    const refused = await policy();
    expect(refused.status).toBe(403);
    expect((await refused.json()).error).toBe('Only owner can change what it does');
    expect((await turn(false)).status).toBe(200);
    expect((await turn(true)).status).toBe(403);
    expect(await grant()).toMatchObject({ changeSetting: 'off', enabled: false });
    as(people.owner.id);
    expect((await turn(true)).status).toBe(200);
    expect((await policy()).status).toBe(200);
    expect(await grant()).toMatchObject({ changeSetting: 'rightAway', enabled: true });
  });

  it('stops serving an App whose owner no longer manages the Brick, and another manager can take it off', async () => {
    as(people.manager.id);
    expect((await put(notion, { audience: 'everyone' })).status).toBe(201);
    const row = await grant(notion);
    expect(await checkAppUse(botId, row.id, { requesterKey: people.sara.uuid })).toMatchObject({ allowed: true });
    await prisma.universeMember.deleteMany({ where: { universeId: universe, userId: people.manager.id } });
    expect(await checkAppUse(botId, row.id, { requesterKey: people.sara.uuid })).toMatchObject({ allowed: false, reason: 'gone' });
    as(people.owner.id);
    const body = await (await list()).json();
    expect(body.shares.find((share: { connectionId: string }) => share.connectionId === notion)).toMatchObject({ mine: false, ownerName: 'manager' });
    expect((await take(notion)).status).toBe(200);
    expect(await prisma.botMcpServer.count({ where: { botId, connectionId: notion } })).toBe(0);
    expect(await prisma.appConnection.count({ where: { id: notion } })).toBe(1);
  });

  it('saves a card for the owner to answer, naming who asked, only for someone who may ask', async () => {
    as(people.owner.id);
    expect((await put(gmail, { audience: 'roles', roleIds: [staff], settings: { lookUp: 'asksFirst', make: 'asksFirst', change: 'asksFirst', deleteSend: 'asksFirst' } })).ok).toBe(true);
    const row = await grant();
    const card = (over: Record<string, unknown> = {}) =>
      createRequest(botId, {
        proposalKey: randomUUID(),
        requesterKey: people.owner.uuid,
        conversationKey: `owner:${people.sara.uuid}`,
        connectionRef: row.id,
        toolName: 'send_email',
        heading: 'deletesOrSends',
        toolFingerprint: 'print',
        policyRevision: row.policyRevision,
        arguments: { to: 'supplier@example.com' },
        askedByKey: people.sara.uuid,
        askedIn: 'dm:!room',
        ...over,
      });
    const first = await card();
    expect(first.action).toMatchObject({ requesterKey: people.owner.uuid, asked: { key: people.sara.uuid, in: 'dm:!room', label: 'Sara (Staff)', place: 'Headquarters' } });
    // The same thing asked again joins the card that waits
    expect((await card()).action.id).toBe(first.action.id);
    await expect(card({ askedByKey: people.visitor.uuid, conversationKey: `owner:${people.visitor.uuid}` })).rejects.toMatchObject({ status: 403 });
    await expect(card({ requesterKey: people.sara.uuid })).rejects.toMatchObject({ status: 403 });
    await expect(card({ askedByKey: undefined, askedIn: undefined })).rejects.toMatchObject({ status: 403 });
    // Only the owner's tap counts
    await expect(decide(botId, first.action.id, { actorKey: people.sara.uuid, revision: 1, decision: 'approve' })).rejects.toMatchObject({ status: 403 });
    expect((await decide(botId, first.action.id, { actorKey: people.owner.uuid, revision: 1, decision: 'approve' })).outcome).toBe('decided');
  });
});
