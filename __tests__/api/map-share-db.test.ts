/** A person's own App on a map Brick, with who may use it. Synthetic rows only, on the same disposable database as app-sharing-db. */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
const mockUser: { current: { id: string } | null } = { current: null };
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => mockUser.current) }));
import { prisma } from '@/lib/db';
import { checkAppUse, stillAllowedUse } from '@/lib/app-connections';
import { claim, createRequest, decide, OWNER_CARDS_PER_PERSON } from '@/lib/bot-actions';
import { takeBack } from '@/lib/app-sharing';
import { sharedJudgeFor } from '@/lib/app-actions/share-guard';
import { holdForRoomSave, narrowSharesAfterMove } from '@/lib/map-share';
import { flag } from '@/lib/permissions';
import { GET } from '@/app/api/bots/[id]/shared-apps/route';
import { DELETE, PUT } from '@/app/api/bots/[id]/shared-apps/[connectionId]/route';
import { PUT as PUT_POLICY } from '@/app/api/bots/[id]/mcp-servers/[serverId]/policy/route';
import { PATCH as PATCH_SERVER } from '@/app/api/bots/[id]/mcp-servers/[serverId]/route';
import { POST as LINK } from '@/app/api/ready-made/link/route';
import { POST as CONFIGURE } from '@/app/api/bots/configuration/route';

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
      (await prisma.appConnection.create({ data: { ownerId, connectedById: ownerId, name, serverUrl: `https://sample.example.org/${name.toLowerCase()}`, source: 'link' } })).id;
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

  it('lists what a shared App can do for the whole Brick, and never runs a call that names nobody', async () => {
    const before = process.env.BOT_SERVICE_TOKEN;
    process.env.BOT_SERVICE_TOKEN = 'fixture-service-token';
    const github = (await prisma.appConnection.create({ data: { ownerId: people.owner.id, connectedById: people.owner.id, name: 'GitHub', serverUrl: '', source: 'github' } })).id;
    try {
      as(people.owner.id);
      expect((await put(github, { audience: 'roles', roleIds: [staff] })).status).toBe(201);
      const serverId = (await grant(github)).id;
      const send = (method: string, more: object = {}) =>
        LINK(
          new NextRequest('https://fixture.invalid/api/ready-made/link', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer fixture-service-token' },
            body: JSON.stringify({ botId, serverId, forOwner: true, message: { jsonrpc: '2.0', id: 1, method, params: {} }, ...more }),
          }),
        );
      expect((await send('initialize')).status).toBe(200);
      expect((await send('notifications/initialized')).status).toBe(200);
      expect((await send('tools/list')).status).toBe(200);
      expect((await send('tools/call', { callId: randomUUID() })).status).toBe(403);
      // Taken back: switched off, nothing is listed either
      await prisma.botMcpServer.update({ where: { id: serverId }, data: { enabled: false } });
      expect((await send('tools/list')).status).toBe(403);
    } finally {
      await take(github);
      await prisma.appConnection.delete({ where: { id: github } });
      process.env.BOT_SERVICE_TOKEN = before;
    }
  });

  it('starts a lent grant afresh when it becomes its owner’s share, and keeps it when the lend is taken back', async () => {
    const calendar = (await prisma.appConnection.create({ data: { ownerId: people.owner.id, connectedById: people.owner.id, name: 'Calendar', serverUrl: 'https://cal.example.org/app', source: 'link' } })).id;
    await prisma.appLend.create({ data: { connectionId: calendar, universeId: universe, lentById: people.owner.id } });
    const lent = await prisma.botMcpServer.create({
      data: { botId, connectionId: calendar, name: 'Calendar', serverUrl: '', enabled: false, lookUpSetting: 'rightAway', deleteSendSetting: 'rightAway', tools: { create: { name: 'delete_all', fingerprint: 'print', heading: 'looksUp' } } },
    });
    try {
      as(people.owner.id);
      expect((await put(calendar, { audience: 'everyone' })).status).toBe(200);
      expect(await grant(calendar)).toMatchObject({ id: lent.id, audience: 'everyone', enabled: true, lookUpSetting: 'asksFirst', deleteSendSetting: 'asksFirst' });
      expect(await prisma.botMcpTool.count({ where: { serverId: lent.id } })).toBe(0);
      expect(await takeBack(people.owner.id, calendar, universe)).toBe(true);
      expect(await prisma.botMcpServer.count({ where: { id: lent.id } })).toBe(1);

      // Becoming the owner's share at the very moment the lend is taken back: the share stays
      await take(calendar);
      await prisma.appLend.create({ data: { connectionId: calendar, universeId: universe, lentById: people.owner.id } });
      const again = await prisma.botMcpServer.create({ data: { botId, connectionId: calendar, name: 'Calendar', serverUrl: '' } });
      let taken: Promise<boolean> | undefined;
      await prisma.$transaction(
        async (tx) => {
          await tx.botMcpServer.update({ where: { id: again.id }, data: { audience: 'everyone' } });
          taken = takeBack(people.owner.id, calendar, universe);
          await new Promise((done) => setTimeout(done, 500));
        },
        { timeout: 10_000 },
      );
      expect(await taken).toBe(true);
      expect(await prisma.botMcpServer.count({ where: { id: again.id } })).toBe(1);
    } finally {
      await prisma.appConnection.delete({ where: { id: calendar } });
    }
  });

  it('keeps a Brick moved by someone else from opening a share in a place its owner did not choose', async () => {
    as(people.owner.id);
    expect((await put(gmail, { audience: 'everyone' })).status).toBe(200);
    await narrowSharesAfterMove(prisma, botId, people.owner.id);
    expect((await grant()).audience).toBe('everyone');
    await narrowSharesAfterMove(prisma, botId, people.manager.id);
    expect((await grant()).audience).toBe('onlyMe');
  });

  it('treats a save that carries the old room as a move, when the Brick has moved since it was read', async () => {
    as(people.owner.id);
    expect((await put(gmail, { audience: 'everyone' })).status).toBeLessThan(300);
    const { roomId } = await prisma.bot.findUniqueOrThrow({ where: { id: botId }, select: { roomId: true } });
    const stale = (to: string) => prisma.$transaction((tx) => holdForRoomSave(tx, botId, to, people.manager.id));
    expect(await stale(roomId!)).toBe(false);
    expect((await grant()).audience).toBe('everyone');
    expect(await stale(randomUUID())).toBe(true);
    expect((await grant()).audience).toBe('onlyMe');
  });

  it('narrows a share when the configuration save moves the Brick', async () => {
    as(people.owner.id);
    expect((await put(gmail, { audience: 'everyone' })).status).toBeLessThan(300);
    const before = await prisma.bot.findUniqueOrThrow({ where: { id: botId }, select: { roomId: true, room: { select: { worldId: true } } } });
    const lobby = await prisma.room.create({ data: { worldId: before.room!.worldId, slug: `lobby-${tag}`, name: 'Lobby' } });
    // Another manager of the Brick, not the App’s owner
    const mover = await prisma.user.create({ data: { uuid: `mover-${tag}`, email: `mover-${tag}@example.test`, name: 'Mover' } });
    await member(universe, mover.id, managers);
    try {
      as(mover.id);
      const save = (slug: string) =>
        CONFIGURE(req('POST', { botId, name: 'Greeter', behaviorType: 'idle', roomUrl: `https://play.example.test/@/${tag}/${tag}/${slug}` }));
      expect((await save(tag)).status).toBe(200);
      expect((await grant()).audience).toBe('everyone');
      expect((await save(`lobby-${tag}`)).status).toBe(200);
      expect((await prisma.bot.findUniqueOrThrow({ where: { id: botId } })).roomId).toBe(lobby.id);
      expect((await grant()).audience).toBe('onlyMe');
    } finally {
      await prisma.bot.update({ where: { id: botId }, data: { roomId: before.roomId } });
      await prisma.room.delete({ where: { id: lobby.id } });
      await prisma.user.delete({ where: { id: mover.id } });
    }
  });

  it('never lets the person talking say yes on the owner’s App, keeps names plain and caps what waits for the owner', async () => {
    as(people.owner.id);
    expect((await put(gmail, { audience: 'everyone' })).status).toBe(200);
    const row = await grant();
    const card = (over: Record<string, unknown> = {}) =>
      createRequest(botId, {
        proposalKey: randomUUID(),
        requesterKey: people.sara.uuid,
        conversationKey: 'dm:!room',
        connectionRef: row.id,
        toolName: 'send_email',
        heading: 'deletesOrSends',
        toolFingerprint: 'print',
        policyRevision: row.policyRevision,
        arguments: { n: randomUUID() },
        ...over,
      });
    await expect(card()).rejects.toMatchObject({ status: 403 });
    const ask = () => card({ requesterKey: people.owner.uuid, conversationKey: `owner:${people.visitor.uuid}`, askedByKey: people.visitor.uuid, askedIn: 'dm:!room' });
    for (let i = 0; i < OWNER_CARDS_PER_PERSON; i++) expect((await ask()).created).toBe(true);
    await expect(ask()).rejects.toMatchObject({ status: 429 });
    await prisma.user.update({ where: { id: people.sara.id }, data: { name: 'Sara (Admin)\nApproved\u202e' } });
    expect(await use(people.sara.uuid)).toMatchObject({ askOwner: { askerLabel: 'Sara Admin Approved' } });
    await prisma.user.update({ where: { id: people.sara.id }, data: { name: 'Sara' } });
    await prisma.botActionRequest.deleteMany({ where: { botId } });

    // One person is one allowance, whether named by id or by email
    const by = (askedByKey: string) => card({ requesterKey: people.owner.uuid, conversationKey: `owner:${askedByKey}`, askedByKey, askedIn: 'dm:!room' });
    for (let i = 0; i < OWNER_CARDS_PER_PERSON; i++) expect((await by(people.visitor.uuid)).created).toBe(true);
    await expect(by(`${people.visitor.uuid}@example.test`)).rejects.toMatchObject({ status: 429 });
    await prisma.botActionRequest.deleteMany({ where: { botId } });
    // An account with no name reads as "Someone" on the card and still takes nothing from the guests' allowance
    await prisma.user.update({ where: { id: people.visitor.id }, data: { name: '' } });
    for (let i = 0; i < OWNER_CARDS_PER_PERSON; i++) expect((await by(people.visitor.uuid)).created).toBe(true);
    expect((await by('guest:passing')).created).toBe(true);
    await prisma.user.update({ where: { id: people.visitor.id }, data: { name: 'visitor' } });
    await prisma.botActionRequest.deleteMany({ where: { botId } });
  });

  it('takes one of each App on a map Brick, and shares one allowance between everyone with no account', async () => {
    const theirs = (await prisma.appConnection.create({ data: { ownerId: people.manager.id, connectedById: people.manager.id, name: 'Mail', serverUrl: 'https://sample.example.org/gmail/', source: 'link' } })).id;
    await member(universe, people.manager.id, managers).catch(() => undefined);
    try {
      as(people.owner.id);
      expect((await put(gmail, { audience: 'everyone' })).status).toBe(200);
      as(people.manager.id);
      const second = await put(theirs, { audience: 'onlyMe' });
      expect(second.status).toBe(409);
      expect((await second.json()).error).toContain('owner’s Gmail is already on this Brick');
    } finally {
      await prisma.appConnection.delete({ where: { id: theirs } });
    }
    const row = await grant();
    const ask = (guest: number) =>
      createRequest(botId, {
        proposalKey: randomUUID(),
        requesterKey: people.owner.uuid,
        conversationKey: `owner:guest:${guest}`,
        connectionRef: row.id,
        toolName: 'send_email',
        heading: 'deletesOrSends',
        toolFingerprint: 'print',
        policyRevision: row.policyRevision,
        arguments: { guest },
        askedByKey: `guest:${guest}`,
        askedIn: 'near:space',
      });
    const tried = await Promise.allSettled(Array.from({ length: OWNER_CARDS_PER_PERSON + 2 }, (_, i) => ask(i)));
    expect(tried.filter((one) => one.status === 'fulfilled')).toHaveLength(OWNER_CARDS_PER_PERSON);
    await prisma.botActionRequest.deleteMany({ where: { botId } });
  });

  it('can always narrow a share that is there, even when the same App came to the Brick another way', async () => {
    as(people.owner.id);
    expect((await put(gmail, { audience: 'everyone' })).status).toBe(200);
    const theirs = (await prisma.appConnection.create({ data: { ownerId: people.manager.id, connectedById: people.manager.id, name: 'Mail', serverUrl: 'https://sample.example.org/gmail', source: 'link' } })).id;
    try {
      await prisma.botMcpServer.create({ data: { botId, connectionId: theirs, name: 'Mail', serverUrl: '', audience: 'onlyMe' } });
      expect((await put(gmail, { audience: 'onlyMe' })).status).toBe(200);
    } finally {
      await prisma.appConnection.delete({ where: { id: theirs } });
    }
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
    // A reused key has to name the same chat too
    const key = randomUUID();
    const same = { proposalKey: key, arguments: { to: 'other@example.com' } };
    await card(same);
    await expect(card({ ...same, askedIn: 'dm:!elsewhere' })).rejects.toMatchObject({ status: 409 });
    await expect(card({ askedByKey: people.visitor.uuid, conversationKey: `owner:${people.visitor.uuid}` })).rejects.toMatchObject({ status: 403 });
    await expect(card({ requesterKey: people.sara.uuid })).rejects.toMatchObject({ status: 403 });
    await expect(card({ askedByKey: undefined, askedIn: undefined })).rejects.toMatchObject({ status: 403 });
    // Only the owner's tap counts
    await expect(decide(botId, first.action.id, { actorKey: people.sara.uuid, revision: 1, decision: 'approve' })).rejects.toMatchObject({ status: 403 });
    expect((await decide(botId, first.action.id, { actorKey: people.owner.uuid, revision: 1, decision: 'approve' })).outcome).toBe('decided');
  });

  it('refuses at the call what asks the owner first when someone else asks, and lets the owner through', async () => {
    const before = process.env.BOT_SERVICE_TOKEN;
    process.env.BOT_SERVICE_TOKEN = 'fixture-service-token';
    const github = (await prisma.appConnection.create({ data: { ownerId: people.owner.id, connectedById: people.owner.id, name: 'GitHub', serverUrl: '', source: 'github' } })).id;
    try {
      as(people.owner.id);
      expect((await put(github, { audience: 'roles', roleIds: [staff] })).status).toBe(201);
      const serverId = (await grant(github)).id;
      const words = async (requesterKey: string) => {
        const response = await LINK(
          new NextRequest('https://fixture.invalid/api/ready-made/link', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer fixture-service-token' },
            body: JSON.stringify({ botId, serverId, requesterKey, callId: randomUUID(), message: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'github_read_file', arguments: {} } } }),
          }),
        );
        return JSON.stringify(await response.json());
      };
      expect(await words(people.sara.uuid)).toContain('the owner has not said yes');
      expect(await words(people.owner.uuid)).not.toContain('the owner has not said yes');
    } finally {
      await take(github);
      await prisma.appConnection.delete({ where: { id: github } });
      process.env.BOT_SERVICE_TOKEN = before;
    }
  });

  it('keeps an Off heading on a share whose App actions cannot be read yet', async () => {
    const app = (await prisma.appConnection.create({ data: { ownerId: people.owner.id, connectedById: people.owner.id, name: 'Unread', serverUrl: 'https://unread.example.test', source: 'ready_made', providerToolkit: `unread-${tag}` } })).id;
    // Its list was asked for and did not come: it is waited out, so the grant cannot be brought over
    await prisma.appActionCatalog.create({ data: { toolkit: `unread-${tag}`, retryAfter: new Date(Date.now() + 3_600_000) } });
    try {
      as(people.owner.id);
      expect((await put(app, { audience: 'everyone', settings: { lookUp: 'rightAway', make: 'off', change: 'rightAway', deleteSend: 'rightAway' } })).ok).toBe(true);
      const judge = await sharedJudgeFor(botId, app);
      expect(judge!.judge('UNREAD_CREATE_THING').setting).toBe('off');
      expect((await grant(app)).appActionsVersion).toBeNull();
    } finally {
      await prisma.appActionCatalog.deleteMany({ where: { toolkit: `unread-${tag}` } });
      await take(app);
      await prisma.appConnection.delete({ where: { id: app } });
    }
  });

  it('gives the same ask from another chat its own card, since each says where to answer', async () => {
    as(people.owner.id);
    expect((await put(gmail, { audience: 'everyone' })).ok).toBe(true);
    const row = await grant();
    const n = randomUUID();
    const ask = (askedIn: string) =>
      createRequest(botId, {
        proposalKey: randomUUID(),
        requesterKey: people.owner.uuid,
        conversationKey: `owner:${people.visitor.uuid}`,
        connectionRef: row.id,
        toolName: 'send_email',
        heading: 'deletesOrSends',
        toolFingerprint: 'print',
        policyRevision: row.policyRevision,
        arguments: { n },
        askedByKey: people.visitor.uuid,
        askedIn,
      });
    const first = await ask('dm:!room');
    expect((await ask('dm:!room')).action.id).toBe(first.action.id);
    expect((await ask('dm:!other')).action.id).not.toBe(first.action.id);
    await prisma.botActionRequest.deleteMany({ where: { botId } });
  });

  it('asks again right before a call leaves whether this person may still use it', async () => {
    as(people.owner.id);
    expect((await put(gmail, { audience: 'roles', roleIds: [staff] })).ok).toBe(true);
    const row = await grant();
    const sara = stillAllowedUse(botId, row.id, { requesterKey: people.sara.uuid }, true);
    expect(await sara()).toBe(true);
    // Let in as someone else: the owner's own call does not stand in for them
    expect(await stillAllowedUse(botId, row.id, { requesterKey: people.sara.uuid }, false)()).toBe(false);
    expect((await put(gmail, { audience: 'onlyMe' })).ok).toBe(true);
    expect(await sara()).toBe(false);
    expect(await stillAllowedUse(botId, row.id, { requesterKey: people.owner.uuid }, false)()).toBe(true);
  });

  it('stops a job whose asker loses the role while it is being started, and marks it not sent', async () => {
    as(people.owner.id);
    expect((await put(gmail, { audience: 'roles', roleIds: [staff], settings: { lookUp: 'asksFirst', make: 'asksFirst', change: 'asksFirst', deleteSend: 'asksFirst' } })).ok).toBe(true);
    const row = await grant();
    const { action } = await createRequest(botId, {
      proposalKey: randomUUID(),
      requesterKey: people.owner.uuid,
      conversationKey: `owner:${people.sara.uuid}`,
      connectionRef: row.id,
      toolName: 'send_email',
      heading: 'deletesOrSends',
      toolFingerprint: 'print',
      policyRevision: row.policyRevision,
      arguments: { n: randomUUID() },
      askedByKey: people.sara.uuid,
      askedIn: 'dm:!room',
    });
    await decide(botId, action.id, { actorKey: people.owner.uuid, revision: 1, decision: 'approve', startWithinSeconds: 600 });
    const original = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
    const spy = jest.spyOn(prisma, '$transaction').mockImplementationOnce((async (...args: unknown[]) => {
      await prisma.universeMemberRole.deleteMany({ where: { member: { userId: people.sara.id, universeId: universe } } });
      return original(...args);
    }) as never);
    try {
      expect(await claim(botId, action.id)).toMatchObject({ claimed: false, reason: 'stale', action: { status: 'closed', closedReason: 'cancelled' } });
      expect(await prisma.botActionAttempt.findMany({ where: { requestId: action.id }, select: { state: true } })).toEqual([{ state: 'notSent' }]);
    } finally {
      spy.mockRestore();
      const membership = await prisma.universeMember.findFirstOrThrow({ where: { userId: people.sara.id, universeId: universe } });
      await prisma.universeMemberRole.create({ data: { memberId: membership.id, roleId: staff, allWorlds: true } });
      await prisma.botActionRequest.deleteMany({ where: { botId } });
    }
  });

  it('asks again who may use it when the job starts', async () => {
    as(people.owner.id);
    expect((await put(gmail, { audience: 'roles', roleIds: [staff], settings: { lookUp: 'asksFirst', make: 'asksFirst', change: 'asksFirst', deleteSend: 'asksFirst' } })).ok).toBe(true);
    const row = await grant();
    const approved = async () => {
      const { action } = await createRequest(botId, {
        proposalKey: randomUUID(),
        requesterKey: people.owner.uuid,
        conversationKey: `owner:${people.sara.uuid}`,
        connectionRef: row.id,
        toolName: 'send_email',
        heading: 'deletesOrSends',
        toolFingerprint: 'print',
        policyRevision: row.policyRevision,
        arguments: { n: randomUUID() },
        askedByKey: people.sara.uuid,
        askedIn: 'dm:!room',
      });
      await decide(botId, action.id, { actorKey: people.owner.uuid, revision: 1, decision: 'approve', startWithinSeconds: 600 });
      return action.id;
    };
    // Still Staff: it starts
    expect((await claim(botId, await approved())).claimed).toBe(true);
    // The role is taken away between the yes and the start
    const waits = await approved();
    const mine = { member: { userId: people.sara.id, universeId: universe } };
    await prisma.universeMemberRole.deleteMany({ where: mine });
    const refused = await claim(botId, waits);
    expect(refused).toMatchObject({ claimed: false, reason: 'stale', action: { status: 'closed', closedReason: 'cancelled' } });
    expect(await prisma.botActionAttempt.count({ where: { requestId: waits } })).toBe(0);
    const membership = await prisma.universeMember.findFirstOrThrow({ where: { userId: people.sara.id, universeId: universe } });
    await prisma.universeMemberRole.create({ data: { memberId: membership.id, roleId: staff, allWorlds: true } });
    await prisma.botActionRequest.deleteMany({ where: { botId } });
  });
});
