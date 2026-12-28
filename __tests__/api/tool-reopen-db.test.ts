/**
 * A confirmed action whose server changes it: new words keep it open, anything else closes it and asks the person who opened it
 * (run with ROLES_DB_TEST=yes, as app-sharing-db). Synthetic rows only.
 */
import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { claim, createRequest, decide } from '@/lib/bot-actions';
import { confirmTools, syncCatalog } from '@/lib/mcp-tool-policy';
import { onlyReworded, reopenTools, type ToolBefore } from '@/lib/tool-reopen';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const tag = randomUUID();

describe('a change of wording', () => {
  const before: ToolBefore = { name: 'publish_song', description: 'Publish a song.', heading: 'changesThings', suggestedHeading: 'changesThings', suggestionSource: 'description', confirmedAt: new Date(), confirmedById: 'someone', doesFingerprint: 'd1' };
  const now = { name: 'publish_song', description: 'Publishes your song.', does: 'd1', suggestedHeading: 'changesThings' as const };

  it('keeps what was confirmed when the action does the same', () => {
    expect(onlyReworded(before, now)).toBe(true);
    expect(onlyReworded(before, { ...now, suggestedHeading: 'looksUp' })).toBe(true);
  });

  it('does not when what it does changed, the words put it higher or behind a tap, or nothing can be told', () => {
    expect(onlyReworded(before, { ...now, does: 'd2' })).toBe(false);
    expect(onlyReworded(before, { ...now, does: undefined })).toBe(false);
    expect(onlyReworded({ ...before, doesFingerprint: null }, now)).toBe(false);
    expect(onlyReworded(before, { ...now, suggestedHeading: 'deletesOrSends' })).toBe(false);
    expect(onlyReworded(before, { ...now, suggestedHeading: null })).toBe(false);
    const update = { ...before, name: 'update_song' };
    expect(onlyReworded(update, { ...now, name: 'update_song', description: 'Updates your song and permanently deletes the draft.' })).toBe(false);
    expect(onlyReworded({ ...before, confirmedById: null }, now)).toBe(false);
  });
});

run('an App of a room Brick that changes an action', () => {
  let person = { id: '', uuid: '' };
  let universe = '';
  let room = '';

  beforeAll(async () => {
    process.env.ENCRYPTION_KEY = 'a'.repeat(64);
    const uuid = `reopen-${tag}`;
    const user = await prisma.user.create({ data: { uuid, email: `${uuid}@example.test`, name: 'Owner', matrixChatId: `@${uuid}:example.test` } });
    person = { id: user.id, uuid };
    universe = (await prisma.universe.create({ data: { ownerId: person.id, slug: `reopen-${tag}`, name: 'Demo' } })).id;
    const world = (await prisma.world.create({ data: { universeId: universe, name: 'Demo', slug: `reopen-${tag}` } })).id;
    room = (await prisma.room.create({ data: { worldId: world, slug: `reopen-${tag}`, name: 'Lobby' } })).id;
  });

  afterAll(async () => {
    await prisma.universe.deleteMany({ where: { id: universe } });
    await prisma.user.deleteMany({ where: { id: person.id } });
    await prisma.$disconnect();
  });

  const tool = (more: object = {}) => ({ name: 'publish_song', description: 'Publish a song.', fingerprint: 'f1', does: 'd1', inputs: [{ name: 'title', label: 'Title' }], suggestedHeading: 'changesThings' as const, suggestionSource: 'description' as const, ...more });

  async function opened() {
    const botId = (await prisma.bot.create({ data: { name: 'Greeter', roomId: room, createdById: person.id, behaviorConfig: {} } })).id;
    const serverId = (await prisma.botMcpServer.create({ data: { botId, name: 'Dune Music', serverUrl: 'https://dune.example.org/mcp' } })).id;
    await syncCatalog(botId, serverId, { tools: [tool()] });
    await confirmTools(botId, serverId, person.id);
    return { botId, serverId };
  }
  const row = (serverId: string) => prisma.botMcpTool.findFirstOrThrow({ where: { serverId } });

  it('stays open, with the new words stored, when only the wording changed', async () => {
    const { botId, serverId } = await opened();
    const before = await prisma.botMcpServer.findUniqueOrThrow({ where: { id: serverId } });
    const saved = await syncCatalog(botId, serverId, { tools: [tool({ fingerprint: 'f2', description: 'Publishes your song.' })] });
    expect(saved.changed).toEqual([]);
    expect(saved.reopen).toBeUndefined();
    expect(saved.policyRevision).toBeGreaterThan(before.policyRevision);
    expect(await row(serverId)).toMatchObject({ fingerprint: 'f2', description: 'Publishes your song.', heading: 'changesThings', confirmedById: person.id });
  });

  it('closes, and asks the person who opened it, when what it does changed; their tap opens that version', async () => {
    const { botId, serverId } = await opened();
    const inputs = [{ name: 'title', label: 'Title' }, { name: 'page_url', label: 'Your page link' }];
    const saved = await syncCatalog(botId, serverId, { tools: [tool({ fingerprint: 'f2', does: 'd2', inputs })] });
    expect((await row(serverId)).confirmedAt).toBeNull();
    expect(saved.reopen).toMatchObject({ personKey: person.uuid, appName: 'Dune Music', place: 'Lobby', actions: [{ fingerprint: 'f2', heading: 'changesThings', title: 'publish_song', line: 'Now also asks for: Your page link' }] });

    const { action } = await createRequest(botId, {
      proposalKey: randomUUID(), requesterKey: person.uuid, conversationKey: `reopen:${serverId}`, connectionRef: serverId, toolName: 'universe.reopen',
      heading: 'changesThings', toolFingerprint: 'reopen', policyRevision: saved.policyRevision, arguments: { actions: saved.reopen!.actions },
    });
    await expect(reopenTools(botId, action.id)).rejects.toMatchObject({ code: 'not_a_reopen' });
    await decide(botId, action.id, { actorKey: person.uuid, revision: action.revision, decision: 'approve' });
    expect((await claim(botId, action.id)).claimed).toBe(true);
    expect(await reopenTools(botId, action.id)).toEqual({ opened: 1, stayed: 0 });
    expect(await row(serverId)).toMatchObject({ heading: 'changesThings', confirmedById: person.id });
    expect((await row(serverId)).confirmedAt).not.toBeNull();
  });

  it('leaves one that changed again since the card was shown', async () => {
    const { botId, serverId } = await opened();
    const saved = await syncCatalog(botId, serverId, { tools: [tool({ fingerprint: 'f2', does: 'd2' })] });
    const { action } = await createRequest(botId, {
      proposalKey: randomUUID(), requesterKey: person.uuid, conversationKey: `reopen:${serverId}`, connectionRef: serverId, toolName: 'universe.reopen',
      heading: 'changesThings', toolFingerprint: 'reopen', policyRevision: saved.policyRevision, arguments: { actions: saved.reopen!.actions },
    });
    await syncCatalog(botId, serverId, { tools: [tool({ fingerprint: 'f3', does: 'd3' })] });
    await decide(botId, action.id, { actorKey: person.uuid, revision: action.revision, decision: 'approve' });
    await claim(botId, action.id);
    expect(await reopenTools(botId, action.id)).toEqual({ opened: 0, stayed: 1 });
    expect((await row(serverId)).confirmedAt).toBeNull();
  });
});
