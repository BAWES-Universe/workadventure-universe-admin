import { brickApps } from '@/lib/instant/asker';
import { prisma } from '@/lib/db';
import { askWhich, choicesForOwner, pickConnection, selectionForBrick } from '@/lib/app-selection';
import { PROVIDER_RETRY_MS, providerAlert, providerPause, reportProviderLimit, resumeProvider } from '@/lib/app-route-events';
import { createComposioAdapter } from '@/lib/app-adapter/composio';

jest.mock('@/lib/db', () => ({
  prisma: {
    appSetting: { findFirst: jest.fn(), create: jest.fn() },
    bot: { findFirst: jest.fn() },
    botMcpServer: { findMany: jest.fn() },
    appRoute: { findMany: jest.fn() },
    $executeRaw: jest.fn(),
    $transaction: jest.fn(),
  },
}));

const events: { key: string; value: unknown; updatedAt: Date }[] = [];
const grant = (id: string, quick = false) => ({
  id, createdAt: new Date(), name: 'Example', connectionId: id + '-connection', enabled: true, policyRevision: 1,
  lookUpSetting: 'rightAway', makeSetting: 'off', changeSetting: 'asksFirst', deleteSendSetting: 'off',
  connection: {
    name: 'Example', serverUrl: 'https://example.test/mcp?secret=private', authType: 'none',
    source: quick ? 'ready_made' : 'link', providerToolkit: quick ? 'example' : null,
    providerAccountId: quick ? 'private-account' : null, providerConfirmedAt: quick ? new Date() : null,
    connectKind: quick ? 'key' : null, signInLostAt: null as Date | null,
  },
});

const own = grant('own');
const quick = grant('quick', true);
const card = async () => (await choicesForOwner('brick', 'owner'))!;
const choice = async (serverId: string) => ({ botId: 'brick', revision: (await card()).revision, serverId });

beforeEach(() => {
  events.length = 0;
  own.connection.signInLostAt = new Date();
  quick.connection.signInLostAt = null;
  quick.policyRevision = 1;
  quick.connection.providerAccountId = 'private-account';
  (prisma.$transaction as jest.Mock).mockImplementation((work) => work(prisma));
  (prisma.appSetting.findFirst as jest.Mock).mockImplementation(({ where }) => events.find((event) => event.key.startsWith(where.key.startsWith)) ?? null);
  (prisma.appSetting.create as jest.Mock).mockImplementation(({ data }) => events.unshift({ ...data, updatedAt: new Date() }));
  (prisma.bot.findFirst as jest.Mock).mockImplementation(({ where }) => where.ownerId === 'stranger' ? null : { ownerId: 'owner', name: 'Helper' });
  (prisma.botMcpServer.findMany as jest.Mock).mockResolvedValue([quick, own]);
  (prisma.appRoute.findMany as jest.Mock).mockResolvedValue([]);
});

it('holds a refusal, shows only safe recovery facts and waits for an explicit owner pick', async () => {
  const before = await card();
  expect(before.choices[1]).toMatchObject({ selected: true, issue: expect.stringContaining('refused') });
  expect(before.choices[0]).toMatchObject({
    selected: false, route: 'Quick connect', account: expect.stringContaining('unresolved'),
    payer: expect.stringContaining('outside your allowance'), access: expect.stringContaining('Delete or send: off'),
  });
  expect(JSON.stringify(before)).not.toMatch(/private|https:/);
  const input = await choice('quick');
  expect(await pickConnection('stranger', input)).toBe(false);
  expect(await pickConnection('owner', { ...input, serverId: 'other' })).toBe(false);
  expect(await pickConnection('owner', await choice('own'))).toBe(false);
  expect(events).toHaveLength(0);
  expect(await pickConnection('owner', input)).toBe(true);
  expect(await pickConnection('owner', input)).toBe(false);
  expect(events).toHaveLength(1);
  expect(JSON.stringify(events)).not.toMatch(/private|https:/);
  own.connection.signInLostAt = null;
  expect((await card()).choices.map((one) => one.selected)).toEqual([true, false]);
  expect((await choicesForOwner('other-brick', 'owner'))!.choices.map((one) => one.selected)).toEqual([false, true]);
  // Changing what the Brick may do, or signing in again, keeps the pick. Another account behind it does not
  quick.policyRevision++;
  expect((await card()).choices[0].issue).toBeNull();
  quick.connection.providerAccountId = 'another-account';
  expect((await card()).choices[0].issue).toMatch(/changed/);
});

it('pauses keyed quick connect, preserves independent grants and requires the current alert to resume', async () => {
  own.connection.signInLostAt = null;
  await reportProviderLimit();
  await reportProviderLimit();
  const alert = await providerPause();
  expect(alert).not.toBeNull();
  expect(events).toHaveLength(1);
  const state = await selectionForBrick('brick');
  expect(state?.routes.map((one) => one.failure)).toEqual(['paused', null]);
  expect(await pickConnection('owner', await choice('quick'))).toBe(false);
  (prisma.appRoute.findMany as jest.Mock).mockResolvedValue([{ appKey: 'example' }]);
  expect((await card()).choices[0].issue).toBeNull();
  expect(await resumeProvider('admin', 'old')).toBe(false);
  expect(await resumeProvider('admin', alert!.revision)).toBe(true);
  expect(await providerPause()).toBeNull();
  expect(events).toHaveLength(2);
});

it('lets a call try again by itself after the wait, and holds again if the account is still empty', async () => {
  await reportProviderLimit();
  const first = await providerPause();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.parse(first!.at) + PROVIDER_RETRY_MS);
  try {
    expect(await providerPause()).toBeNull();
    // Admins are still warned until one of them says the balance was added
    expect(await providerAlert()).toMatchObject({ revision: first!.revision, holding: false });
    await reportProviderLimit();
    expect(events).toHaveLength(2);
  } finally {
    clock.mockRestore();
  }
});

it('resolves a direct grant and an unresolved quick account only after an explicit owner choice', async () => {
  const direct = { id: 'direct', name: 'Tavily', connectionId: null, connection: null, createdAt: new Date(), authType: 'none', serverUrl: 'https://tavily.example.test/mcp' };
  const hosted = grant('quick', true);
  hosted.connection.name = 'Tavily';
  hosted.connection.providerToolkit = 'tavily';
  (prisma.botMcpServer.findMany as jest.Mock).mockResolvedValue([hosted, direct]);
  expect((await card()).choices.map((one) => one.account)).toEqual(['Account or workspace unresolved', 'Account or workspace unresolved']);
  expect((await card()).choices.map((one) => one.selected)).toEqual([false, true]);
  expect(await brickApps('brick')).toEqual(new Set(['exa']));
  expect(await pickConnection('owner', await choice('quick'))).toBe(true);
  expect((await card()).choices.map((one) => one.selected)).toEqual([true, false]);
  expect(await brickApps('brick')).toEqual(new Set(['exa']));
  expect(await pickConnection('owner', { ...await choice('direct'), action: 'separate' })).toBe(true);
  expect((await card()).choices.map((one) => one.selected)).toEqual([true, true]);
  hosted.connection.providerAccountId = 'changed';
  expect((await card()).choices.filter((one) => one.selected && !one.issue)).toHaveLength(0);
});

it('offers a switch once for this person and App and limits removal to the previous grant', async () => {
  own.connection.signInLostAt = null;
  expect(await pickConnection('owner', await choice('quick'))).toBe(true);
  const show = { ...await choice('quick'), action: 'showSwitch' as const };
  expect(await pickConnection('owner', show)).toBe(true);
  expect(await pickConnection('owner', show)).toBe(false);
  expect((await card()).choices[0].selected).toBe(true);
  expect(await pickConnection('owner', await choice('own'))).toBe(true);
  expect((await card()).choices[0]).toMatchObject({ selected: false, removeFromBrick: quick.connectionId });
});

it('does not split the same verified provider credential into two accounts', async () => {
  (prisma.botMcpServer.findMany as jest.Mock).mockResolvedValue([quick, grant('duplicate', true)]);
  const choices = (await card()).choices;
  expect(choices.map((one) => one.selected)).toEqual([true, false]);
  expect(choices[1]).toMatchObject({ account: 'Same connected account', canSeparate: false });
  expect(await pickConnection('owner', { ...await choice('duplicate'), action: 'separate' })).toBe(false);
});

it('records a shared account refusal without replaying a tool or treating a temporary 429 as exhaustion', async () => {
  const fetchImpl = jest.fn()
    .mockResolvedValueOnce(new Response('{}', { status: 429 }))
    .mockResolvedValueOnce(new Response('{}', { status: 402 }));
  const adapter = createComposioAdapter({ apiKey: 'placeholder', fetchImpl, authConfigFor: async () => null, onAccountLimit: reportProviderLimit });
  const use = () => adapter.use({ person: 'owner', providerAccountId: 'account', tool: 'lookup', toolkit: 'example', arguments: {}, callId: 'sample' });
  await expect(use()).rejects.toThrow('429');
  expect(await providerPause()).toBeNull();
  await expect(use()).rejects.toThrow('402');
  expect(await providerPause()).not.toBeNull();
  expect(fetchImpl).toHaveBeenCalledTimes(2);
});

it('keeps both accounts of the person’s own in use until they pick one', async () => {
  own.connection.signInLostAt = null;
  (prisma.botMcpServer.findMany as jest.Mock).mockResolvedValue([own, grant('second')]);
  expect((await card()).choices.map((one) => [one.selected, one.canChoose])).toEqual([[true, true], [true, true]]);
  expect(await pickConnection('owner', await choice('second'))).toBe(true);
  expect((await card()).choices.map((one) => one.selected)).toEqual([false, true]);
});

const tool = (heading: string) => ({ heading, suggestedHeading: null, setting: null });
const ask = async (serverId = 'own') => askWhich((await selectionForBrick('brick', 'owner'))!, serverId);

it('suggests the sign-in that can do more, says why, and stops asking once the owner picked', async () => {
  own.connection.signInLostAt = null;
  const writes = { ...own, makeSetting: 'rightAway', tools: [tool('looksUp'), tool('makesNew')] };
  const reads = { ...quick, tools: [tool('looksUp')] };
  (prisma.botMcpServer.findMany as jest.Mock).mockResolvedValue([reads, writes]);
  expect(await ask()).toMatchObject({ serverId: 'own', can: ['reads', 'adds'], why: 'othersOnlyRead', signIn: 'link' });
  expect((await card()).choices.map((one) => [one.best, one.why, one.picked])).toEqual([[false, null, false], [true, 'othersOnlyRead', false]]);
  expect(await pickConnection('owner', await choice('quick'))).toBe(true);
  expect(await ask('quick')).toBeNull();
  // Another account behind the picked one is asked about again
  reads.connection.providerAccountId = 'another-account';
  expect(await ask('quick')).toMatchObject({ serverId: 'own' });
});

it('suggests quick connect only when it can do more, and the own sign-in between equals or when nothing is known', async () => {
  own.connection.signInLostAt = null;
  quick.connection.providerAccountId = 'private-account';
  const can = async (mine: string[], theirs: string[]) => {
    (prisma.botMcpServer.findMany as jest.Mock).mockResolvedValue([
      { ...quick, makeSetting: 'rightAway', tools: theirs.map(tool) },
      { ...own, makeSetting: 'rightAway', tools: mine.map(tool) },
    ]);
    return ask();
  };
  expect(await can(['looksUp'], ['looksUp', 'makesNew'])).toMatchObject({ serverId: 'quick', why: 'othersOnlyRead' });
  expect(await can(['looksUp'], ['looksUp'])).toMatchObject({ serverId: 'own', why: 'own' });
  expect(await can([], ['looksUp', 'makesNew'])).toMatchObject({ serverId: 'own', can: [], why: 'own' });
  // What is switched off is not claimed
  (prisma.botMcpServer.findMany as jest.Mock).mockResolvedValue([{ ...quick, tools: [tool('looksUp')] }, { ...own, tools: [tool('looksUp'), tool('makesNew')] }]);
  expect(await ask()).toMatchObject({ can: ['reads'], why: 'own' });
});

it('asks nothing when there is only one way, or two sign-ins of the person’s own', async () => {
  own.connection.signInLostAt = null;
  (prisma.botMcpServer.findMany as jest.Mock).mockResolvedValue([own]);
  expect(await ask()).toBeNull();
  (prisma.botMcpServer.findMany as jest.Mock).mockResolvedValue([own, grant('second')]);
  expect(await ask()).toBeNull();
});
