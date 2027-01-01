/**
 * A confirmed action whose server changes it: new words keep it open, anything else closes it and asks the person who opened it
 * (run with ROLES_DB_TEST=yes, as app-sharing-db). Synthetic rows only.
 */
import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { claim, createRequest, decide } from '@/lib/bot-actions';
import { closeTools, confirmTools, moveTool, readServerTools, saveServerSettings, setToolSetting, syncCatalog } from '@/lib/mcp-tool-policy';
import { hashDefinition } from '@/lib/app-direct/definition';
import { EXAMPLE_GATEWAY } from '../helpers/example-gateway';
import { onlyReworded, REOPEN_CARD_MAX, reopenShown, reopenTools, type ToolBefore } from '@/lib/tool-reopen';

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

  const tool = (more: object = {}) => ({ name: 'publish_song', description: 'Publish a song.', fingerprint: 'f1', does: 'k.d1', inputs: [{ name: 'title', label: 'Title' }], suggestedHeading: 'changesThings' as const, suggestionSource: 'description' as const, ...more });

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
    const saved = await syncCatalog(botId, serverId, { tools: [tool({ fingerprint: 'f2', does: 'k.d2', inputs })] });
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
    const saved = await syncCatalog(botId, serverId, { tools: [tool({ fingerprint: 'f2', does: 'k.d2' })] });
    const { action } = await createRequest(botId, {
      proposalKey: randomUUID(), requesterKey: person.uuid, conversationKey: `reopen:${serverId}`, connectionRef: serverId, toolName: 'universe.reopen',
      heading: 'changesThings', toolFingerprint: 'reopen', policyRevision: saved.policyRevision, arguments: { actions: saved.reopen!.actions },
    });
    await syncCatalog(botId, serverId, { tools: [tool({ fingerprint: 'f3', does: 'k.d3' })] });
    await decide(botId, action.id, { actorKey: person.uuid, revision: action.revision, decision: 'approve' });
    await claim(botId, action.id);
    expect(await reopenTools(botId, action.id)).toEqual({ opened: 0, stayed: 1 });
    expect((await row(serverId)).confirmedAt).toBeNull();
  });

  const askCard = (botId: string, serverId: string, policyRevision: number, actions: object[]) =>
    createRequest(botId, {
      proposalKey: randomUUID(), requesterKey: person.uuid, conversationKey: `reopen:${serverId}`, connectionRef: serverId, toolName: 'universe.reopen',
      heading: 'changesThings', toolFingerprint: 'reopen', policyRevision, arguments: { actions },
    });

  it('keeps a missing summary only for an unchanged version and learns the next version anew', async () => {
    const { botId, serverId } = await opened();
    const withoutSummary = { does: undefined, inputs: undefined };
    await syncCatalog(botId, serverId, { tools: [tool(withoutSummary)] });
    expect(await row(serverId)).toMatchObject({ doesFingerprint: 'k.d1', inputNames: ['title'] });
    await syncCatalog(botId, serverId, { tools: [tool({ ...withoutSummary, fingerprint: 'f2' })] });
    expect(await row(serverId)).toMatchObject({ doesFingerprint: null, inputNames: [], confirmedAt: null });
    await confirmTools(botId, serverId, person.id);
    // The summary of f1 cannot stand in for f2 when another version arrives.
    const next = await syncCatalog(botId, serverId, { tools: [tool({ fingerprint: 'f3' })] });
    expect(next.changed).toEqual(['publish_song']);
    expect((await row(serverId)).confirmedAt).toBeNull();
  });

  it.each(['asksFirst', 'off', null] as const)('uses the action choice %s when the heading is off', async (choice) => {
    const { botId, serverId } = await opened();
    await saveServerSettings(botId, serverId, { changesThings: 'off' });
    await setToolSetting(botId, serverId, (await row(serverId)).id, choice);
    const saved = await syncCatalog(botId, serverId, { tools: [tool({ fingerprint: 'f2', does: 'k.d2' })] });
    const asks = choice === 'asksFirst';
    expect((await row(serverId)).reopenHeading).toBe(asks ? 'changesThings' : null);
    expect(!!saved.reopenOwed).toBe(asks);
    expect(!!saved.reopen).toBe(asks);
    if (!asks) return;
    const { action } = await askCard(botId, serverId, saved.policyRevision, saved.reopen!.actions);
    await decide(botId, action.id, { actorKey: person.uuid, revision: action.revision, decision: 'approve' });
    await claim(botId, action.id);
    expect(await reopenTools(botId, action.id)).toEqual({ opened: 1, stayed: 0 });
    expect(await row(serverId)).toMatchObject({ setting: 'asksFirst', confirmedById: person.id });
  });

  it.each(['move', 'setting', 'managers'] as const)('keeps the later %s choice after a card was shown', async (change) => {
    const { botId, serverId } = await opened();
    const saved = await syncCatalog(botId, serverId, { tools: [tool({ fingerprint: 'f2', does: 'k.d2' })] });
    const { action } = await askCard(botId, serverId, saved.policyRevision, saved.reopen!.actions);
    await reopenShown(botId, action.id);
    await decide(botId, action.id, { actorKey: person.uuid, revision: action.revision, decision: 'approve' });
    await claim(botId, action.id);
    const id = saved.tools[0].id;
    if (change === 'move') await moveTool(botId, serverId, id, 'deletesOrSends', person.id);
    if (change === 'setting') await setToolSetting(botId, serverId, id, 'off');
    if (change === 'managers') await closeTools(botId, serverId, saved.policyRevision);
    const before = await row(serverId);
    expect(await reopenTools(botId, action.id)).toEqual({ opened: 0, stayed: 1 });
    expect(await row(serverId)).toEqual(before);
  });

  it('keeps a new card due when an older one is reported shown', async () => {
    const { botId, serverId } = await opened();
    const saved = await syncCatalog(botId, serverId, { tools: [tool({ fingerprint: 'f2', does: 'k.d2' })] });
    const { action } = await askCard(botId, serverId, saved.policyRevision, saved.reopen!.actions);
    await setToolSetting(botId, serverId, saved.tools[0].id, 'asksFirst');
    await reopenShown(botId, action.id);
    expect((await readServerTools(botId, serverId)).reopenOwed).toBe(true);
  });

  it('keeps a managers-only key App closed through refreshes until each operation is confirmed', async () => {
    const botId = (await prisma.bot.create({ data: { name: 'Brick', roomId: room, createdById: person.id, behaviorConfig: {} } })).id;
    const connection = await prisma.appConnection.create({ data: {
      ownerId: person.id, name: 'Example', serverUrl: EXAMPLE_GATEWAY.origin, source: 'direct', authType: 'none',
      kind: 'direct', keyCipher: 'example', definition: EXAMPLE_GATEWAY, definitionHash: hashDefinition(EXAMPLE_GATEWAY),
    } });
    const serverId = (await prisma.botMcpServer.create({ data: { botId, name: 'Example', serverUrl: '', connectionId: connection.id, audience: 'everyone' } })).id;
    const initial = await readServerTools(botId, serverId);
    expect(initial.tools.map((each) => each.state)).toEqual(['confirmed', 'confirmed']);
    const closed = await closeTools(botId, serverId, initial.policyRevision);
    const read = await readServerTools(botId, serverId);
    expect(read.policyRevision).toBe(closed.policyRevision);
    expect(read.tools.map((each) => each.state)).toEqual(['notConfirmedYet', 'notConfirmedYet']);
    // Simulate a definition refresh of one operation, with its sibling unchanged.
    await prisma.botMcpTool.update({ where: { id: read.tools[0].id }, data: { fingerprint: 'previous' } });
    const refreshed = await readServerTools(botId, serverId);
    expect(refreshed.tools[0].fingerprint).toBe(initial.tools[0].fingerprint);
    expect(refreshed.tools.map((each) => each.state)).toEqual(['notConfirmedYet', 'notConfirmedYet']);
    await confirmTools(botId, serverId, person.id, [read.tools[0].id], refreshed.policyRevision);
    expect((await readServerTools(botId, serverId)).tools.map((each) => each.state)).toEqual(['confirmed', 'notConfirmedYet']);
  });

  it('owes the card until it is shown, through a read that could not make it', async () => {
    const { botId, serverId } = await opened();
    // The small model did not answer: nothing to say what it does now
    const first = await syncCatalog(botId, serverId, { tools: [tool({ fingerprint: 'f2', does: 'k.d2', suggestedHeading: undefined, suggestionSource: undefined })] });
    expect(first.reopen).toBeUndefined();
    expect(first.reopenOwed).toBeUndefined();
    const second = await syncCatalog(botId, serverId, { tools: [tool({ fingerprint: 'f2', does: 'k.d2' })] });
    expect(second.reopen?.actions).toHaveLength(1);
    expect((await readServerTools(botId, serverId)).reopenOwed).toBe(true);
    // The chat did not take it: the next read makes it again
    const third = await syncCatalog(botId, serverId, { tools: [tool({ fingerprint: 'f2', does: 'k.d2' })] });
    expect(third.reopen?.actions).toEqual(second.reopen?.actions);
    const { action } = await askCard(botId, serverId, third.policyRevision, third.reopen!.actions);
    expect((await askCard(botId, serverId, third.policyRevision, third.reopen!.actions)).created).toBe(false);
    await reopenShown(botId, action.id);
    expect((await readServerTools(botId, serverId)).reopenOwed).toBeUndefined();
    expect((await syncCatalog(botId, serverId, { tools: [tool({ fingerprint: 'f2', does: 'k.d2' })] })).reopen).toBeUndefined();
  });

  it('says it is another key when the sign-in part alone differs', async () => {
    const { botId, serverId } = await opened();
    await syncCatalog(botId, serverId, { tools: [tool({ fingerprint: 'f1', does: 'key1.d1' })] });
    const saved = await syncCatalog(botId, serverId, { tools: [tool({ fingerprint: 'f2', does: 'key2.d1' })] });
    expect((await row(serverId)).confirmedAt).toBeNull();
    expect(saved.reopen?.actions[0].line).toBe('It uses another key now');
  });

  it('closes a lent App and a universe’s own App aloud too, and not one only its sharer uses', async () => {
    const connection = async (data: object) =>
      (await prisma.appConnection.create({ data: { name: 'Shared', serverUrl: `https://shared.example.org/${randomUUID()}`, source: 'link', ...data } })).id;
    for (const [data, audience, asked] of [
      [{ universeId: universe }, null, true],
      [{ ownerId: person.id }, null, true],
      [{ ownerId: person.id }, 'everyone', true],
      [{ ownerId: person.id }, 'onlyMe', false],
    ] as const) {
      const botId = (await prisma.bot.create({ data: { name: 'Greeter', roomId: room, createdById: person.id, behaviorConfig: {} } })).id;
      const connectionId = await connection(data);
      // Its owner's App reaches a room Brick without a share only as a lend
      if ('ownerId' in data && audience === null) await prisma.appLend.create({ data: { connectionId, universeId: universe, lentById: person.id } });
      const serverId = (await prisma.botMcpServer.create({ data: { botId, name: 'Shared', serverUrl: 'https://shared.example.org/mcp', connectionId, audience } })).id;
      await syncCatalog(botId, serverId, { tools: [tool()] });
      await confirmTools(botId, serverId, person.id);
      const saved = await syncCatalog(botId, serverId, { tools: [tool({ fingerprint: 'f2', does: 'k.d2' })] });
      expect(!!saved.reopen).toBe(asked);
    }
  });

  it('keeps a person’s own Ask on an action under a row on Always', async () => {
    const { botId, serverId } = await opened();
    await prisma.botMcpServer.update({ where: { id: serverId }, data: { changeSetting: 'rightAway' } });
    await setToolSetting(botId, serverId, (await row(serverId)).id, 'asksFirst');
    const saved = await syncCatalog(botId, serverId, { tools: [tool({ fingerprint: 'f2', does: 'k.d2' })] });
    const { action } = await askCard(botId, serverId, saved.policyRevision, saved.reopen!.actions);
    await decide(botId, action.id, { actorKey: person.uuid, revision: action.revision, decision: 'approve' });
    await claim(botId, action.id);
    await reopenTools(botId, action.id);
    expect(await row(serverId)).toMatchObject({ setting: 'asksFirst', settingByPerson: true, confirmedById: person.id });
    // An own Always is for the action as it was
    await setToolSetting(botId, serverId, (await row(serverId)).id, 'rightAway');
    await syncCatalog(botId, serverId, { tools: [tool({ fingerprint: 'f3', does: 'k.d3' })] });
    expect((await row(serverId)).setting).toBeNull();
  });

  // One tap opens what the card names and nothing else: a card carries no more than it can name, the rest get the next one
  it.each([18, 19, 40])('opens only what each card names, with %i actions owed', async (count) => {
    const botId = (await prisma.bot.create({ data: { name: 'Greeter', roomId: room, createdById: person.id, behaviorConfig: {} } })).id;
    const serverId = (await prisma.botMcpServer.create({ data: { botId, name: 'Dune Music', serverUrl: 'https://dune.example.org/mcp' } })).id;
    const many = (more: object) => Array.from({ length: count }, (_, i) => tool({ name: `publish_song_${String(i).padStart(2, '0')}`, ...more }));
    await syncCatalog(botId, serverId, { tools: many({}) });
    await confirmTools(botId, serverId, person.id);
    const changed = { tools: many({ fingerprint: 'f2', does: 'k.d2' }) };
    const openIds = async () => (await prisma.botMcpTool.findMany({ where: { serverId, confirmedAt: { not: null } }, select: { id: true } })).map((each) => each.id).sort();

    const named: string[] = [];
    let saved = await syncCatalog(botId, serverId, changed);
    const cards = Math.ceil(count / REOPEN_CARD_MAX);
    for (let card = 0; card < cards; card++) {
      const actions = saved.reopen!.actions;
      expect(actions).toHaveLength(Math.min(REOPEN_CARD_MAX, count - named.length));
      expect(actions.some((action) => named.includes(action.id))).toBe(false);
      // Two bot servers at once make one card
      const both = await Promise.all([askCard(botId, serverId, saved.policyRevision, actions), askCard(botId, serverId, saved.policyRevision, actions)]);
      expect(both.map((each) => each.created).sort()).toEqual([false, true]);
      const { action } = both.find((each) => each.created)!;
      await reopenShown(botId, action.id);
      await decide(botId, action.id, { actorKey: person.uuid, revision: action.revision, decision: 'approve' });
      await claim(botId, action.id);
      expect(await reopenTools(botId, action.id)).toEqual({ opened: actions.length, stayed: 0 });
      named.push(...actions.map((each) => each.id));
      expect(await openIds()).toEqual([...named].sort());
      // The next read asks about the rest, though the App did not change again
      expect((await readServerTools(botId, serverId)).reopenOwed).toBe(card < cards - 1 ? true : undefined);
      saved = await syncCatalog(botId, serverId, changed);
    }
    expect(named).toHaveLength(count);
    expect(saved.reopen).toBeUndefined();
  });

  it('refuses a request that carries more than a card can name', async () => {
    const { botId, serverId } = await opened();
    const actions = Array.from({ length: REOPEN_CARD_MAX + 1 }, (_, i) => ({ id: `action-${i}`, fingerprint: 'f1', heading: 'changesThings' }));
    const { action } = await askCard(botId, serverId, 1, actions);
    await expect(reopenShown(botId, action.id)).rejects.toMatchObject({ code: 'not_a_reopen' });
    await decide(botId, action.id, { actorKey: person.uuid, revision: action.revision, decision: 'approve' });
    await claim(botId, action.id);
    await expect(reopenTools(botId, action.id)).rejects.toMatchObject({ code: 'not_a_reopen' });
  });

  it('keeps an App to the people who manage the Brick again, with nothing owed', async () => {
    const { botId, serverId } = await opened();
    const read = await readServerTools(botId, serverId);
    await expect(closeTools(botId, serverId, read.policyRevision - 1)).rejects.toMatchObject({ status: 409 });
    const closed = await closeTools(botId, serverId, read.policyRevision);
    expect(closed.tools.map((each) => each.state)).toEqual(['notConfirmedYet']);
    expect(closed.reopenOwed).toBeUndefined();
    expect(await row(serverId)).toMatchObject({ heading: 'changesThings', confirmedAt: null });
    expect((await confirmTools(botId, serverId, person.id)).tools[0].state).toBe('confirmed');
  });
});
