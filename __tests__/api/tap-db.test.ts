/**
 * The App page's Send or post and Pay or delete for good rows, and who may tap, against a real database (run with ROLES_DB_TEST=yes, as
 * app-sharing-db). Synthetic rows only.
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
const mockUser: { current: { id: string } | null } = { current: null };
jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn(async () => mockUser.current) }));
import { prisma } from '@/lib/db';
import { checkAppUse } from '@/lib/app-connections';
import { mayTap } from '@/lib/app-actions/may-tap';
import { createRequest } from '@/lib/bot-actions';
import { confirmTools, readServerTools, saveServerSettings, setToolSetting } from '@/lib/mcp-tool-policy';
import { GET } from '@/app/api/bots/[id]/shared-apps/route';
import { PUT } from '@/app/api/bots/[id]/shared-apps/[connectionId]/route';
import { GET as LIST } from '@/app/api/bots/[id]/mcp-servers/route';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const tag = randomUUID();
const req = (method: string, body?: object) =>
  new NextRequest('https://fixture.invalid/api', { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });

run('paying and deleting for good', () => {
  const people: Record<'owner' | 'visitor', { id: string; uuid: string }> = {} as never;
  let universe = '';
  let world = '';
  let room = '';

  beforeAll(async () => {
    process.env.ENCRYPTION_KEY = 'a'.repeat(64);
    for (const who of ['owner', 'visitor'] as const) {
      const uuid = `tap-${who}-${tag}`;
      const user = await prisma.user.create({ data: { uuid, email: `${uuid}@example.test`, name: who } });
      people[who] = { id: user.id, uuid };
    }
    universe = (await prisma.universe.create({ data: { ownerId: people.owner.id, slug: `tap-${tag}`, name: 'Demo' } })).id;
    world = (await prisma.world.create({ data: { universeId: universe, name: 'Demo', slug: `tap-${tag}` } })).id;
    room = (await prisma.room.create({ data: { worldId: world, slug: `tap-${tag}`, name: 'Lobby' } })).id;
  });

  afterAll(async () => {
    await prisma.universe.deleteMany({ where: { id: universe } });
    await prisma.user.deleteMany({ where: { id: { in: Object.values(people).map((person) => person.id) } } });
    await prisma.$disconnect();
  });

  const app = async (name: string) =>
    (await prisma.appConnection.create({ data: { ownerId: people.owner.id, connectedById: people.owner.id, name, serverUrl: `https://sample.example.org/${name}-${randomUUID()}`, source: 'link' } })).id;
  const roomBot = async () => (await prisma.bot.create({ data: { name: 'Greeter', roomId: room, createdById: people.owner.id, behaviorConfig: {} } })).id;

  const TOOLS = { send_email: 'deletesOrSends', delete_file: 'deletesOrSends', trash_message: 'deletesOrSends', create_charge: 'changesThings', update_page: 'changesThings' } as const;

  /** A grant as it was before the split: these choices, these tools, confirmed. */
  async function oldGrant(settings: { changeSetting?: string; deleteSendSetting?: string }) {
    const botId = (await prisma.bot.create({ data: { name: 'Mine', ownerId: people.owner.id, createdById: people.owner.id, behaviorConfig: {} } })).id;
    const serverId = (await prisma.botMcpServer.create({ data: { botId, name: 'Mine', serverUrl: 'https://mine.example.org/mcp', ...settings } })).id;
    for (const [name, heading] of Object.entries(TOOLS)) await prisma.botMcpTool.create({ data: { serverId, name, fingerprint: `f-${name}`, heading, confirmedAt: new Date() } });
    return { botId, serverId };
  }

  const views = async (botId: string, serverId: string) => {
    const read = await readServerTools(botId, serverId);
    return Object.fromEntries(read.tools.map((tool) => [tool.name, { row: tool.row, heading: tool.heading, does: tool.setting ?? read.settings[tool.heading!] }]));
  };

  it('tells every reader a delete or a charge is under Deletes or sends, on a tap, where it ran right away before', async () => {
    const { botId, serverId } = await oldGrant({ changeSetting: 'rightAway', deleteSendSetting: 'rightAway' });
    expect(await views(botId, serverId)).toEqual({
      send_email: { row: 'sendOrPost', heading: 'deletesOrSends', does: 'rightAway' },
      trash_message: { row: 'changesThings', heading: 'deletesOrSends', does: 'rightAway' },
      update_page: { row: 'changesThings', heading: 'changesThings', does: 'rightAway' },
      delete_file: { row: 'payOrDelete', heading: 'deletesOrSends', does: 'asksFirst' },
      create_charge: { row: 'payOrDelete', heading: 'deletesOrSends', does: 'asksFirst' },
    });
    // Nothing stored moved
    expect((await prisma.botMcpTool.findMany({ where: { serverId }, orderBy: { name: 'asc' }, select: { name: true, heading: true, setting: true } })).every((tool) => tool.setting === null && tool.heading === TOOLS[tool.name as keyof typeof TOOLS])).toBe(true);
  });

  it('keeps each row apart on the App page: a choice on one moves no other', async () => {
    const { botId, serverId } = await oldGrant({ changeSetting: 'off', deleteSendSetting: 'asksFirst' });
    // The charge was off with Change things and stays off; the delete asked and stays a tap
    expect((await views(botId, serverId)).create_charge.does).toBe('off');
    await saveServerSettings(botId, serverId, { changesThings: 'rightAway' }, { rows: true });
    let now = await views(botId, serverId);
    expect(now.update_page.does).toBe('rightAway');
    expect(now.create_charge.does).toBe('off');
    expect(now.delete_file.does).toBe('asksFirst');
    await saveServerSettings(botId, serverId, { deletesOrSends: 'off' }, { rows: true });
    now = await views(botId, serverId);
    expect(now.send_email.does).toBe('off');
    expect(now.delete_file.does).toBe('asksFirst');
    // The trash asked before and was not the Change things row's: it stays as it was
    expect(now.trash_message.does).toBe('asksFirst');
    await saveServerSettings(botId, serverId, { payDelete: 'off' });
    now = await views(botId, serverId);
    expect(now.delete_file.does).toBe('off');
    expect(now.send_email.does).toBe('off');
  });

  it('moves the trash with Change things when they said the same', async () => {
    const { botId, serverId } = await oldGrant({ changeSetting: 'asksFirst', deleteSendSetting: 'asksFirst' });
    await saveServerSettings(botId, serverId, { changesThings: 'off' }, { rows: true });
    const now = await views(botId, serverId);
    expect(now.trash_message.does).toBe('off');
    expect(now.send_email.does).toBe('asksFirst');
    expect(now.delete_file.does).toBe('asksFirst');
    // The charge sat under Change things before and is in its own row now: it did not move with it
    expect(now.create_charge.does).toBe('asksFirst');
  });

  it('follows repeated row changes until the person chooses Never for the individual action', async () => {
    const { botId, serverId } = await oldGrant({ changeSetting: 'asksFirst', deleteSendSetting: 'asksFirst' });
    const change = (changesThings: 'off' | 'rightAway') => saveServerSettings(botId, serverId, { changesThings }, { rows: true });
    await change('off');
    await change('rightAway');
    expect((await views(botId, serverId)).trash_message.does).toBe('rightAway');
    await change('off');
    const trash = await prisma.botMcpTool.findFirstOrThrow({ where: { serverId, name: 'trash_message' } });
    await setToolSetting(botId, serverId, trash.id, 'off');
    await change('rightAway');
    const now = await views(botId, serverId);
    expect(now.update_page.does).toBe('rightAway');
    expect(now.trash_message.does).toBe('off');
  });

  it('lets an older page’s one Never turn paying and deleting off, and never turns it back on', async () => {
    const { botId, serverId } = await oldGrant({});
    await saveServerSettings(botId, serverId, { payDelete: 'asksFirst' });
    await saveServerSettings(botId, serverId, { deletesOrSends: 'off' });
    expect((await views(botId, serverId)).delete_file.does).toBe('off');
    await saveServerSettings(botId, serverId, { deletesOrSends: 'rightAway' });
    const now = await views(botId, serverId);
    expect(now.send_email.does).toBe('rightAway');
    expect(now.delete_file.does).toBe('off');
  });

  it('never saves Right away on a delete', async () => {
    const { botId, serverId } = await oldGrant({});
    const tool = await prisma.botMcpTool.findFirstOrThrow({ where: { serverId, name: 'delete_file' } });
    await setToolSetting(botId, serverId, tool.id, 'rightAway');
    expect((await prisma.botMcpTool.findUniqueOrThrow({ where: { id: tool.id } })).setting).toBe('asksFirst');
    const send = await prisma.botMcpTool.findFirstOrThrow({ where: { serverId, name: 'send_email' } });
    await setToolSetting(botId, serverId, send.id, 'rightAway');
    expect((await prisma.botMcpTool.findUniqueOrThrow({ where: { id: send.id } })).setting).toBe('rightAway');
  });

  it('keeps a shared App’s choices on a room Brick, and an older sheet’s save keeps paying off', async () => {
    const botId = await roomBot();
    const connectionId = await app('Shared');
    mockUser.current = { id: people.owner.id };
    const put = (body: object) => PUT(req('PUT', body), { params: Promise.resolve({ id: botId, connectionId }) });
    const listed = async () => (await (await GET(req('GET'), { params: Promise.resolve({ id: botId }) })).json()).shares[0].settings;
    expect((await put({ audience: 'everyone' })).status).toBe(201);
    expect(await listed()).toEqual({ lookUp: 'asksFirst', make: 'asksFirst', change: 'asksFirst', deleteSend: 'asksFirst', payDelete: 'asksFirst' });
    const old = { lookUp: 'asksFirst', make: 'asksFirst', change: 'asksFirst', deleteSend: 'asksFirst' } as const;
    expect((await put({ audience: 'everyone', settings: { ...old, payDelete: 'off' } })).status).toBe(200);
    expect((await put({ audience: 'onlyMe' })).status).toBe(200);
    expect((await listed()).payDelete).toBe('off');
    expect((await put({ audience: 'onlyMe', settings: old })).status).toBe(200);
    expect((await listed()).payDelete).toBe('off');
    expect((await put({ audience: 'onlyMe', settings: { ...old, deleteSend: 'rightAway', payDelete: 'asksFirst' } })).status).toBe(200);
    expect(await listed()).toMatchObject({ deleteSend: 'rightAway', payDelete: 'asksFirst' });
  });

  it('checks an older list on its first choice without giving voice anything it could not do', async () => {
    const { botId, serverId } = await oldGrant({ changeSetting: 'asksFirst', deleteSendSetting: 'off' });
    await prisma.botMcpServer.update({ where: { id: serverId }, data: { legacyText: true } });
    await prisma.botMcpTool.updateMany({ where: { serverId }, data: { confirmedAt: null, suggestedHeading: 'changesThings', suggestionSource: 'description' } });
    const shown = await readServerTools(botId, serverId);
    const kept = await confirmTools(botId, serverId, people.owner.id, undefined, shown.policyRevision, true);

    expect(kept.state).toBe('confirmed');
    // What ran in text runs as it did, and a Never on deleting stays one
    expect(kept.settings).toEqual({ looksUp: 'rightAway', makesNew: 'rightAway', changesThings: 'rightAway', deletesOrSends: 'rightAway' });
    expect(kept.payDelete).toBe('off');
    const held = () => readServerTools(botId, serverId).then((read) => read.tools.filter((tool) => tool.notByVoice).map((tool) => tool.name).sort());
    expect(await held()).toEqual(['send_email', 'trash_message', 'update_page']);

    // Choosing a row, even as it already is, is deciding about voice too; the other row stays held
    await saveServerSettings(botId, serverId, { changesThings: 'rightAway' }, { rows: true });
    expect(await held()).toEqual(['send_email']);
    await saveServerSettings(botId, serverId, { deletesOrSends: 'asksFirst' }, { rows: true });
    expect(await held()).toEqual([]);
  });

  it('lets only the person who lent an App tap for it, and counts no use when only asked', async () => {
    const botId = await roomBot();
    const connectionId = await app('Lent');
    await prisma.appLend.create({ data: { connectionId, universeId: universe, lentById: people.owner.id, usesPerDay: 2 } });
    const serverId = (await prisma.botMcpServer.create({ data: { botId, connectionId, name: 'Lent', serverUrl: '' } })).id;
    expect(await mayTap(botId, serverId, people.owner.uuid)).toBe(true);
    expect(await mayTap(botId, serverId, people.visitor.uuid)).toBe(false);
    expect(await mayTap(botId, serverId, undefined)).toBe(false);
    expect(await checkAppUse(botId, serverId, { tapCheck: true, requesterKey: people.visitor.uuid })).toMatchObject({ allowed: false, reason: 'not_owner' });
    expect(await checkAppUse(botId, serverId, { tapCheck: true, requesterKey: people.owner.uuid })).toMatchObject({ allowed: true });
    const use = (requesterKey: string, tool: string, heading: 'lookUp' | 'deleteSend', callId = randomUUID()) => checkAppUse(botId, serverId, { requesterKey, tool, heading, callId });
    // A visitor's delete is refused before anything is counted, even by an older bot server that never asked
    expect(await use(people.visitor.uuid, 'delete_file', 'deleteSend')).toMatchObject({ allowed: false, reason: 'not_owner' });
    expect(await use(people.visitor.uuid, 'send_email', 'deleteSend')).toMatchObject({ allowed: true });
    expect(await use(people.owner.uuid, 'delete_file', 'deleteSend')).toMatchObject({ allowed: true });
  });

  it('says who the App works for and whose tap pays, where that is not whoever is reading', async () => {
    const botId = await roomBot();
    const lent = (await prisma.appConnection.create({ data: { ownerId: people.visitor.id, connectedById: people.visitor.id, name: 'Theirs', serverUrl: `https://sample.example.org/theirs-${randomUUID()}`, source: 'link' } })).id;
    await prisma.appLend.create({ data: { connectionId: lent, universeId: universe, lentById: people.visitor.id } });
    await prisma.botMcpServer.create({ data: { botId, connectionId: lent, name: 'Theirs', serverUrl: '' } });
    const signedIn = (await prisma.appConnection.create({ data: { source: 'map', mapBotId: botId, connectedById: people.owner.id, name: 'Signed', authType: 'oauth', serverUrl: `https://sample.example.org/signed-${randomUUID()}` } })).id;
    await prisma.botMcpServer.create({ data: { botId, connectionId: signedIn, name: 'Signed', serverUrl: '' } });
    await prisma.botMcpServer.create({ data: { botId, name: 'Own', serverUrl: 'https://own.example.org/mcp' } });

    mockUser.current = { id: people.owner.id };
    const listed = (await (await LIST(req('GET'), { params: Promise.resolve({ id: botId }) })).json()) as { name: string }[];
    const by = Object.fromEntries(listed.map((row) => [row.name, row]));
    expect(by.Theirs).toMatchObject({ tapBy: 'owner', tapName: 'visitor' });
    expect(by.Theirs).not.toHaveProperty('onlyFor');
    expect(by.Signed).toMatchObject({ onlyFor: { you: true } });
    expect(by.Signed).not.toHaveProperty('tapBy');
    expect(by.Own).not.toHaveProperty('tapBy'); // Reading as the Universe owner.
  });

  it('marks a key App’s untried request on a person’s own Brick as theirs to allow', async () => {
    const botId = (await prisma.bot.create({ data: { name: 'Mine', ownerId: people.owner.id, createdById: people.owner.id, behaviorConfig: {} } })).id;
    const connectionId = (await prisma.appConnection.create({ data: { ownerId: people.owner.id, connectedById: people.owner.id, name: 'Keyed', kind: 'direct', keyCipher: 'x', definition: {}, definitionHash: 'h', authType: 'none', serverUrl: '', source: 'direct' } })).id;
    const serverId = (await prisma.botMcpServer.create({ data: { botId, connectionId, name: 'Keyed', serverUrl: '' } })).id;
    await prisma.botMcpTool.create({ data: { serverId, name: 'make_note', fingerprint: 'f', suggestedHeading: 'makesNew', suggestionSource: 'builtIn' } });
    await prisma.botMcpTool.create({ data: { serverId, name: 'delete_note', fingerprint: 'g', suggestedHeading: 'deletesOrSends', suggestionSource: 'builtIn' } });
    const read = await readServerTools(botId, serverId);
    expect(read.tools.map((tool) => [tool.name, tool.ownerConfirms ?? false])).toEqual([['delete_note', false], ['make_note', true]]);
  });

  it('sends a visitor’s pay or delete on a lent App to the lender, counting nothing until it runs', async () => {
    const botId = await roomBot();
    const connectionId = await app('Asked');
    await prisma.appLend.create({ data: { connectionId, universeId: universe, lentById: people.owner.id, usesPerDay: 1 } });
    const serverId = (await prisma.botMcpServer.create({ data: { botId, connectionId, name: 'Asked', serverUrl: '' } })).id;
    const ask = (requesterKey: string) => checkAppUse(botId, serverId, { requesterKey, heading: 'deleteSend', callId: randomUUID(), askLender: true });
    expect(await ask(people.visitor.uuid)).toMatchObject({ allowed: true, askOwner: { ownerUuid: people.owner.uuid, askerLabel: 'visitor', place: 'Lobby' } });
    // The lender is nobody's to ask
    expect(await ask(people.owner.uuid)).toMatchObject({ allowed: false });
    expect(await prisma.appUse.count({ where: { connectionId } })).toBe(0);
    // Without asking, a visitor's delete is still refused
    expect(await checkAppUse(botId, serverId, { requesterKey: people.visitor.uuid, tool: 'delete_file', heading: 'deleteSend', callId: randomUUID() })).toMatchObject({ allowed: false, reason: 'not_owner' });

    const card = (requesterKey: string) =>
      createRequest(botId, {
        proposalKey: randomUUID(),
        requesterKey,
        askedByKey: people.visitor.uuid,
        askedIn: 'dm:!room:example.test',
        conversationKey: `owner:${people.visitor.uuid}`,
        connectionRef: serverId,
        toolName: 'delete_file',
        heading: 'deletesOrSends',
        toolFingerprint: 'f',
        policyRevision: 1,
        arguments: { id: '1' },
      });
    expect((await card(people.owner.uuid)).action).toMatchObject({ status: 'waiting' });
    // Only the lender can be the one asked
    await expect(card(people.visitor.uuid)).rejects.toMatchObject({ code: 'not_shared_owner' });
    // Sending and deleting not lent: nobody is asked
    await prisma.appLend.updateMany({ where: { connectionId }, data: { things: ['lookUp'] } });
    expect(await ask(people.visitor.uuid)).toMatchObject({ allowed: false });
  });

  it('requires the Universe owner for a room Brick’s own server, including on an older use call', async () => {
    const botId = await roomBot();
    const serverId = (await prisma.botMcpServer.create({ data: { botId, name: 'Own', serverUrl: 'https://own.example.org/mcp' } })).id;
    expect(await mayTap(botId, serverId, people.visitor.uuid)).toBe(false);
    expect(await mayTap(botId, serverId, undefined)).toBe(false);
    expect(await mayTap(botId, serverId, people.owner.uuid)).toBe(true);
    const payment = { heading: 'deleteSend' as const, tool: 'delete_file' };
    expect(await checkAppUse(botId, serverId, { ...payment, requesterKey: people.visitor.uuid })).toMatchObject({ allowed: false, reason: 'not_owner' });
    expect(await checkAppUse(botId, serverId, { ...payment, requesterKey: people.owner.uuid })).toMatchObject({ allowed: true });
    expect(await checkAppUse(botId, serverId, { heading: 'lookUp', tool: 'read_file', requesterKey: people.visitor.uuid })).toMatchObject({ allowed: true });
  });

  it('uses the current Universe owner for an App owned by the Universe, even if another person added it', async () => {
    const botId = await roomBot();
    const connection = await prisma.appConnection.create({ data: { universeId: universe, connectedById: people.visitor.id, name: 'Room', serverUrl: 'https://room.example.org/mcp' } });
    const serverId = (await prisma.botMcpServer.create({ data: { botId, connectionId: connection.id, name: 'Room', serverUrl: '' } })).id;
    expect(await mayTap(botId, serverId, people.owner.uuid)).toBe(true);
    expect(await mayTap(botId, serverId, people.visitor.uuid)).toBe(false);
    expect(await checkAppUse(botId, serverId, { heading: 'deleteSend', tool: 'delete_file', requesterKey: people.visitor.uuid, callId: randomUUID() })).toMatchObject({ allowed: false, reason: 'not_owner' });
  });

  it('reserves a personal Brick’s own server for its owner when the action needs a tap', async () => {
    const botId = (await prisma.bot.create({ data: { name: 'Brick', ownerId: people.owner.id, createdById: people.owner.id, behaviorConfig: {} } })).id;
    const serverId = (await prisma.botMcpServer.create({ data: { botId, name: 'Own', serverUrl: 'https://own.example.org/mcp' } })).id;
    expect(await mayTap(botId, serverId, people.owner.uuid)).toBe(true);
    expect(await mayTap(botId, serverId, people.visitor.uuid)).toBe(false);
    expect(await mayTap(botId, serverId, undefined)).toBe(false);
  });
});
