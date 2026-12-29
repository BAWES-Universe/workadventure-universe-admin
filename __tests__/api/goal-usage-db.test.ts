/**
 * What the Usage page says about goals and tasks (universe-ux #71, step 1), against a real database. Runs only with ROLES_DB_TEST=yes and a
 * DATABASE_URL to a migrated THROWAWAY database:
 *
 *   ROLES_DB_TEST=yes DATABASE_URL=postgres://... npx jest -i __tests__/api/goal-usage-db.test.ts
 */
import { randomUUID } from 'node:crypto';

import { prisma } from '@/lib/db';
import { createBrick } from '@/lib/brick-create';
import { saveException } from '@/lib/credit-rules';
import { recordGrant } from '@/lib/meter-grants';
import { goalUsage } from '@/lib/goal-usage';
import { changeItem, claimWork, goalsRoom, NORMAL_LOOK } from '@/lib/brick-items';
import { getBrickLimits, getUniverseAiReplyLimits } from '@/lib/bot-limits';
import { memberUsage } from '@/lib/meter-usage';
import { UNIVERSE_AI_REF } from '@/lib/universe-ai';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;

const tag = randomUUID().slice(0, 8);
const people: string[] = [];
const provider = `goals-${tag}`;
let made = 0;

async function person(name: string) {
  const unique = `${name}-${tag}-${++made}`;
  const user = await prisma.user.create({ data: { uuid: unique, email: `${unique}@example.test`, name } });
  people.push(user.id);
  const brick = await createBrick({ ownerId: user.id, name: `${name}'s Brick` });
  await prisma.bot.update({ where: { id: brick.id }, data: { aiProviderRef: UNIVERSE_AI_REF } });
  return { id: user.id, uuid: user.uuid, brickId: brick.id, brickName: brick.name };
}
type Person = Awaited<ReturnType<typeof person>>;

const openWindow = (who: Person) => prisma.replyWindow.create({ data: { key: `ua:person:${who.id}`, startedAt: new Date(Date.now() - 60 * 60_000) } });

const replies = (who: Person, count: number, extra: object = {}) =>
  prisma.botsAiUsage.createMany({
    data: Array.from({ length: count }, () => ({ botId: who.brickId, providerId: provider, talkedUserId: who.uuid, talkedPersonId: who.id, talkedGuest: false, timestamp: new Date(Date.now() - 30 * 60_000), ...extra })),
  });

const item = (who: Person, data: object = {}) =>
  prisma.brickItem.create({
    data: { ownerId: who.id, botId: who.brickId, kind: 'watch', words: 'Check my inbox', cadence: { type: 'every', minutes: 60 }, timeZone: 'Asia/Kuwait', nextDueAt: new Date(Date.now() + 60 * 60_000), ...data },
  });

const ran = (itemId: string, data: object = {}) =>
  prisma.brickItemRun.create({ data: { itemId, dueAt: new Date(Date.now() - Math.random() * 1_000_000), revision: 1, leaseUntil: new Date(Date.now() - 1000), state: 'done', ...data } });

run('goals and tasks on the Usage page', () => {
  let total = 0;
  let share = 0;
  beforeAll(async () => {
    await prisma.botsAiProvider.create({ data: { providerId: provider, name: `Goals ${tag}`, type: 'openai', enabled: true, model: 'goal-model' } });
    const [{ signedIn }, { goalsShare }] = await Promise.all([getUniverseAiReplyLimits(), getBrickLimits()]);
    total = signedIn;
    share = Math.max(1, Math.floor((signedIn * goalsShare) / 100));
  });
  afterAll(async () => {
    const bots = await prisma.bot.findMany({ where: { ownerId: { in: people } }, select: { id: true } });
    await prisma.botsAiUsage.deleteMany({ where: { botId: { in: bots.map((bot) => bot.id) } } });
    await prisma.botsAiProvider.deleteMany({ where: { providerId: { in: [provider, `own-${tag}`, `dana-${tag}`, `pinned-${tag}`, `first-${tag}`, `second-${tag}`, `yara-${tag}`] } } });
    await prisma.replyWindow.deleteMany({ where: { key: { in: people.map((id) => `ua:person:${id}`) } } });
    await prisma.user.deleteMany({ where: { id: { in: people } } });
    await prisma.$disconnect();
  });

  it('says nothing is used and nothing waits before anything has run', async () => {
    const sara = await person('sara');
    await item(sara);
    expect(await goalUsage(sara.id)).toMatchObject({ state: 'ok', total, share, split: { chat: 0, tasks: 0, inFlight: 0 }, resumesAt: null, waiting: [], runs: [], runsToday: { used: 0 }, ownKeyBricks: [] });
    expect((await memberUsage(sara.id)).goals).toMatchObject({ state: 'ok' });
  });

  it('says the share is full while chat still works, lists what waits, and adds up: goal steps and chat replies', async () => {
    const omar = await person('omar');
    await openWindow(omar);
    const held = await item(omar, { heldSince: new Date() });
    const finished = await ran(held.id);
    await replies(omar, share, { channel: 'task', brickRunId: finished.id });
    await replies(omar, 2);
    const now = await goalUsage(omar.id);
    expect(now).toMatchObject({ state: 'share_full', split: { chat: 2, tasks: share, inFlight: 0 } });
    expect(now.waiting).toEqual([expect.objectContaining({ itemId: held.id, reason: 'share_full', words: 'Check my inbox', eligibleAt: now.resumesAt })]);
    expect(now.runs).toEqual([expect.objectContaining({ id: finished.id, steps: share, running: false, manual: false, brickName: omar.brickName })]);
    expect(now.runs.reduce((sum, one) => sum + one.steps, 0) + now.split.chat).toBe(now.split.chat + now.split.tasks);
    // The same answer the run check gives
    expect((await goalsRoom(omar.id)).ok).toBe(false);
  });

  it('still counts what the window used under a grant with no limit, so the figures add up with the runs', async () => {
    const huda = await person('huda');
    await openWindow(huda);
    const finished = await ran((await item(huda, {})).id);
    await replies(huda, 1, { channel: 'task', brickRunId: finished.id });
    await replies(huda, 2);
    await recordGrant({ personId: huda.id, settlement: 'gift', startsAt: new Date(Date.now() - 1000), endsAt: new Date(Date.now() + 3_600_000), givenById: huda.id, grantKey: `goalusage-none-${randomUUID()}`, noLimit: true });
    const now = await goalUsage(huda.id);
    expect(now).toMatchObject({ state: 'no_limit', total: 0, share: 0, split: { chat: 2, tasks: 1, inFlight: 0 }, waiting: [] });
    expect(now.runs.map((run) => run.steps)).toEqual([1]);
  });

  it('counts the figures over the runs’ own stretch when no window is running', async () => {
    const rana = await person('rana');
    const finished = await ran((await item(rana, {})).id);
    await replies(rana, 1, { channel: 'task', brickRunId: finished.id });
    await replies(rana, 2);
    await recordGrant({ personId: rana.id, settlement: 'gift', startsAt: new Date(Date.now() - 1000), endsAt: new Date(Date.now() + 3_600_000), givenById: rana.id, grantKey: `goalusage-none-${randomUUID()}`, noLimit: true });
    const now = await goalUsage(rana.id);
    expect(now).toMatchObject({ state: 'no_limit', split: { chat: 2, tasks: 1, inFlight: 0 } });
    expect(now.runs.map((run) => run.steps)).toEqual([1]);
  });

  it('says the window is full when chat used it all', async () => {
    const lina = await person('lina');
    await openWindow(lina);
    await item(lina, { heldSince: new Date() });
    await replies(lina, total);
    const now = await goalUsage(lina.id);
    expect(now.state).toBe('window_full');
    expect(now.waiting.map((one) => one.reason)).toEqual(['window_full']);
  });

  it('gives no time to a person whose number of replies is none', async () => {
    const noor = await person('noor');
    const held = await item(noor, { heldSince: new Date() });
    await saveException({ categoryId: 'universe_ai', schedule: 'none', recipients: { kind: 'people', userIds: [noor.id] } }, { userId: noor.id, superAdmin: true }, new Date(Date.now() - 1000));
    const now = await goalUsage(noor.id);
    expect(now).toMatchObject({ state: 'window_full', noUsage: true, total: 0, resumesAt: null });
    expect(now.waiting).toEqual([expect.objectContaining({ itemId: held.id, reason: 'window_full', eligibleAt: null })]);
  });

  it('says the runs of a day are used up while the window has room, and when one is free again', async () => {
    const kai = await person('kai');
    const { runsPerDay } = await getBrickLimits();
    const done = await item(kai);
    const oldest = new Date(Date.now() - 20 * 60 * 60_000);
    await ran(done.id, { claimedAt: oldest });
    for (let n = 1; n < runsPerDay; n += 1) await ran(done.id, { claimedAt: new Date(Date.now() - 60 * 60_000) });
    const due = await item(kai, { nextDueAt: new Date(Date.now() - 60_000) });
    const now = await goalUsage(kai.id);
    expect(now).toMatchObject({ state: 'ok', runsToday: { used: runsPerDay, max: runsPerDay } });
    expect(now.waiting).toEqual([expect.objectContaining({ itemId: due.id, reason: 'daily_runs', eligibleAt: new Date(oldest.getTime() + 24 * 60 * 60_000).toISOString() })]);
  });

  it('counts nothing of a Brick on the person’s own key, and names it', async () => {
    const noor = await person('noor');
    await openWindow(noor);
    await prisma.botsAiProvider.create({ data: { providerId: `own-${tag}`, name: `Own ${tag}`, type: 'openai', enabled: true, model: 'own-model', ownerId: noor.id } });
    await prisma.bot.update({ where: { id: noor.brickId }, data: { aiProviderRef: `own-${tag}` } });
    // Nothing of theirs was held before the Brick moved, so nothing waits
    await item(noor, { nextDueAt: new Date(Date.now() - 60_000) });
    await replies(noor, total, { keyOwnerId: noor.id });
    const now = await goalUsage(noor.id);
    expect(now).toMatchObject({ state: 'ok', waiting: [], split: { chat: 0, tasks: 0, inFlight: 0 }, ownKeyBricks: [{ id: noor.brickId, name: noor.brickName }] });
  });

  it('keeps a held task in the list while it waits for the person’s word on an account of theirs', async () => {
    const tara = await person('tara');
    await openWindow(tara);
    await replies(tara, total);
    const held = await item(tara, { heldSince: new Date() });
    const account = (id: string, name: string) =>
      prisma.botsAiProvider.create({ data: { providerId: id, name, type: 'openai', enabled: true, model: 'own-model', ownerId: tara.id } });
    await account(`first-${tag}`, `First ${tag}`);
    await account(`second-${tag}`, `Second ${tag}`);
    const move = (ref: string) => prisma.bot.update({ where: { id: tara.brickId }, data: { aiProviderRef: ref } });
    const row = async () => (await goalUsage(tara.id)).waiting;

    // Before the switch it waits for Universe AI usage
    expect(await row()).toEqual([expect.objectContaining({ itemId: held.id, reason: 'window_full' })]);
    expect((await row())[0]).not.toHaveProperty('goOn');

    // After it, it waits for their word, at no time it would run by itself
    await move(`first-${tag}`);
    expect(await row()).toEqual([
      { itemId: held.id, brickId: tara.brickId, brickName: tara.brickName, kind: 'watch', words: 'Check my inbox', reason: 'needs_go_on', eligibleAt: null, goOn: { account: `First ${tag}`, key: `first-${tag}` } },
    ]);

    // A second account is named in its place, and a word for the first one no longer counts
    await move(`second-${tag}`);
    expect((await row())[0].goOn).toEqual({ account: `Second ${tag}`, key: `second-${tag}` });
    const goOn = (onKey: string) => changeItem(tara.brickId, held.id, { action: 'run', userId: tara.uuid, key: randomUUID(), onKey });
    expect(await goOn(`first-${tag}`)).toMatchObject({ ok: false, code: 'account_changed' });
    expect(await row()).toHaveLength(1);

    // After Go on it is no longer listed, and nothing done on their account counts as Universe AI use
    const before = (await goalUsage(tara.id)).split;
    expect(await goOn(`second-${tag}`)).toMatchObject({ ok: true });
    expect(await row()).toEqual([]);
    expect((await goalUsage(tara.id)).split).toEqual(before);
  });

  it('lists what needs the person’s word before what only waits for usage', async () => {
    const yara = await person('yara');
    await openWindow(yara);
    await replies(yara, total);
    const other = await createBrick({ ownerId: yara.id, name: `yara's other Brick` });
    await prisma.bot.update({ where: { id: other.id }, data: { aiProviderRef: UNIVERSE_AI_REF } });
    const waits = await item(yara, { heldSince: new Date(), nextDueAt: new Date(Date.now() - 2 * 60_000) });
    const mine = await item(yara, { botId: other.id, heldSince: new Date() });
    await prisma.botsAiProvider.create({ data: { providerId: `yara-${tag}`, name: `Yara ${tag}`, type: 'openai', enabled: true, model: 'own-model', ownerId: yara.id } });
    await prisma.bot.update({ where: { id: other.id }, data: { aiProviderRef: `yara-${tag}` } });
    expect((await goalUsage(yara.id)).waiting.map((one) => [one.itemId, one.reason])).toEqual([[mine.id, 'needs_go_on'], [waits.id, 'window_full']]);
  });

  it('goes on with what waits when the person says so and the Brick can run it, as the one run that was put off', async () => {
    const dana = await person('dana');
    await openWindow(dana);
    await replies(dana, total);
    const held = await item(dana, { heldSince: new Date() });
    const goOn = () => changeItem(dana.brickId, held.id, { action: 'run', userId: dana.uuid, key: randomUUID() });
    // Still on Universe AI with nothing left: refused, and it keeps waiting as it was
    expect(await goOn()).toMatchObject({ ok: false, code: 'no_room' });
    expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: held.id } })).toMatchObject({ nextDueAt: held.nextDueAt });
    await prisma.botsAiProvider.create({ data: { providerId: `dana-${tag}`, name: `Dana ${tag}`, type: 'openai', enabled: true, model: 'own-model', ownerId: dana.id } });
    await prisma.bot.update({ where: { id: dana.brickId }, data: { aiProviderRef: `dana-${tag}` } });
    // On their own account it never goes on by itself, even once the time it named has passed
    const before = await claimWork(new Date(Date.now() + 7 * 24 * 60 * 60 * 1000), 500);
    expect(before.runs.filter((one) => one.itemId === held.id)).toHaveLength(0);
    expect((await prisma.brickItem.findUniqueOrThrow({ where: { id: held.id } })).heldSince).not.toBeNull();
    expect(await goOn()).toMatchObject({ ok: true });
    expect(await goOn()).toMatchObject({ ok: true });
    expect(await prisma.brickItemRun.count({ where: { itemId: held.id } })).toBe(0);
    const { runs } = await claimWork(new Date(), 500);
    expect(runs.filter((one) => one.itemId === held.id)).toHaveLength(1);
    expect(await prisma.brickItem.findUniqueOrThrow({ where: { id: held.id } })).toMatchObject({ heldSince: null });
  });

  it('does not call a server key the person’s own', async () => {
    const mona = await person('mona');
    await prisma.botsAiProvider.create({ data: { providerId: `pinned-${tag}`, name: `Pinned ${tag}`, type: 'openai', enabled: true, model: 'pinned-model' } });
    await prisma.bot.update({ where: { id: mona.brickId }, data: { aiProviderRef: `pinned-${tag}` } });
    expect((await goalUsage(mona.id)).ownKeyBricks).toEqual([]);
  });

  it('does not show a run whose time is over as running, or hold a place for it', async () => {
    const sami = await person('sami');
    await openWindow(sami);
    const stuck = await item(sami);
    await ran(stuck.id, { state: 'claimed', leaseUntil: new Date(Date.now() - 1000) });
    const now = await goalUsage(sami.id);
    expect(now.split.inFlight).toBe(0);
    expect(now.runs).toEqual([]);
  });

  it('shows the place a going run holds with no limit, before any window has started', async () => {
    const lina = await person('lina');
    await recordGrant({ personId: lina.id, settlement: 'gift', startsAt: new Date(Date.now() - 1000), endsAt: new Date(Date.now() + 3_600_000), givenById: lina.id, grantKey: `goalusage-none-${randomUUID()}`, noLimit: true });
    const going = await item(lina);
    await ran(going.id, { state: 'claimed', leaseUntil: new Date(Date.now() + 60_000) });
    expect((await goalUsage(lina.id)).split).toEqual({ chat: 0, tasks: 0, inFlight: NORMAL_LOOK });
  });

  it('gives the later time when the share and the day’s runs are both used up', async () => {
    const huda = await person('huda');
    await openWindow(huda);
    const { runsPerDay } = await getBrickLimits();
    const done = await item(huda, { heldSince: new Date() });
    const recent = new Date(Date.now() - 60_000);
    let last = '';
    for (let n = 0; n < runsPerDay; n += 1) last = (await ran(done.id, { claimedAt: recent })).id;
    await replies(huda, share, { channel: 'task', brickRunId: last });
    const now = await goalUsage(huda.id);
    expect(now.waiting.map((one) => one.eligibleAt)).toEqual([new Date(recent.getTime() + 24 * 60 * 60_000).toISOString()]);
  });

  it('puts the figures of the card on a held notice', async () => {
    const rami = await person('rami');
    await openWindow(rami);
    const due = await item(rami, { nextDueAt: new Date(Date.now() - 60_000), statusLine: 'Found two of three hotels' });
    await replies(rami, share, { channel: 'task' });
    await replies(rami, 2);
    const { held } = await claimWork(new Date(), 500);
    expect(held.find((one) => one.itemId === due.id)?.facts).toEqual({ reason: 'share_full', used: share, share, held: 0, chatLeft: total - share - 2, eligibleAt: (await goalUsage(rami.id)).resumesAt });
    expect(held.find((one) => one.itemId === due.id)?.status).toBe('Found two of three hotels');
  });

  it('holds a place for a run that is still going, and shows it', async () => {
    const ali = await person('ali');
    await openWindow(ali);
    const going = await item(ali);
    const claimed = await ran(going.id, { state: 'claimed', leaseUntil: new Date(Date.now() + 60_000), manual: true });
    const now = await goalUsage(ali.id);
    expect(now.split).toEqual({ chat: 0, tasks: 0, inFlight: NORMAL_LOOK });
    expect(now.runs).toEqual([expect.objectContaining({ id: claimed.id, running: true, manual: true, steps: 0 })]);
  });

  it('lets a run through under a grant with no limit without reading the figures it only shows', async () => {
    const nur = await person('nur');
    await openWindow(nur);
    await recordGrant({ personId: nur.id, settlement: 'gift', startsAt: new Date(Date.now() - 1000), endsAt: new Date(Date.now() + 3_600_000), givenById: nur.id, grantKey: `goalusage-none-${randomUUID()}`, noLimit: true });
    const window = jest.spyOn(prisma.replyWindow, 'findUnique').mockRejectedValue(new Error('down'));
    const counts = jest.spyOn(prisma, '$queryRaw').mockRejectedValue(new Error('down'));
    try {
      await expect(goalsRoom(nur.id)).resolves.toEqual({ ok: true });
    } finally {
      window.mockRestore();
      counts.mockRestore();
    }
  });

  it('adds up when a step is written while the page is being read', async () => {
    const dana = await person('dana');
    await openWindow(dana);
    const going = await ran((await item(dana)).id, { state: 'claimed', leaseUntil: new Date(Date.now() + 60_000) });
    await replies(dana, 1, { channel: 'task', brickRunId: going.id });
    let written = false;
    // Right after the first counting read, on whichever client the page reads with, another step is committed
    const slipIn = async (rows: unknown) => {
      if (!written) {
        written = true;
        await replies(dana, 1, { channel: 'task', brickRunId: going.id });
      }
      return rows;
    };
    // A transaction's client takes this from the same object, so the spy passes on whichever client it was called on
    const original = prisma.$queryRaw as unknown as (...args: unknown[]) => Promise<unknown>;
    const reads = jest.spyOn(prisma, '$queryRaw').mockImplementation(function (this: unknown, ...args: unknown[]) {
      return original.apply(this, args).then(slipIn);
    } as never);
    try {
      const page = await goalUsage(dana.id);
      expect(written).toBe(true);
      expect(page.runs.reduce((sum, one) => sum + one.steps, 0)).toBe(page.split.tasks);
    } finally {
      reads.mockRestore();
    }
  });

  it('lists a run that counted steps on a server key even when it was not marked as Universe AI, and holds no place for a picked reminder', async () => {
    const noor = await person('noor');
    await openWindow(noor);
    await prisma.bot.update({ where: { id: noor.brickId }, data: { aiProviderRef: provider } });
    const watch = await item(noor, {});
    const counted = await ran(watch.id, { universeAi: false });
    await replies(noor, 1, { channel: 'task', brickRunId: counted.id });
    await ran(watch.id, { state: 'claimed', itemReminder: true, universeAi: false, leaseUntil: new Date(Date.now() + 60_000) });
    const now = await goalUsage(noor.id);
    expect(now).toMatchObject({ split: { chat: 0, tasks: 1, inFlight: 0 }, stepsWithoutRun: 0 });
    expect(now.runs).toEqual([expect.objectContaining({ id: counted.id, steps: 1, running: false })]);
  });

  it('says what the list leaves out: runs past what a page shows, and steps no run can carry', async () => {
    const noor = await person('noor');
    await openWindow(noor);
    await recordGrant({ personId: noor.id, settlement: 'gift', startsAt: new Date(Date.now() - 1000), endsAt: new Date(Date.now() + 3_600_000), givenById: noor.id, grantKey: `goalusage-many-${randomUUID()}`, noLimit: true });
    const watched = await item(noor);
    for (let n = 0; n < 51; n += 1) {
      const one = await ran(watched.id, { claimedAt: new Date(Date.now() - (60 - n) * 1000) });
      await replies(noor, 1, { channel: 'task', brickRunId: one.id });
    }
    await replies(noor, 1, { channel: 'task' });
    const now = await goalUsage(noor.id);
    expect(now.split.tasks).toBe(52);
    expect(now.runs).toHaveLength(50);
    expect(now.moreRuns).toEqual({ runs: 1, steps: 1 });
    expect(now.stepsWithoutRun).toBe(1);
    expect(now.runs.reduce((sum, one) => sum + one.steps, 0) + now.moreRuns.steps + now.stepsWithoutRun).toBe(now.split.tasks);
  });

  it('says it cannot be read, rather than show a made-up bar, and leaves the rest of the page', async () => {
    const zed = await person('zed');
    const broken = jest.spyOn(prisma.brickItemRun, 'count').mockRejectedValueOnce(new Error('down'));
    const page = await memberUsage(zed.id);
    broken.mockRestore();
    expect(page.goals).toEqual({ unavailable: true });
    expect(page.chat.unavailable).toBeUndefined();
  });

  /** A goal check that fell due `hoursAgo`; only these tests make this kind, so they ask for it alone. */
  const dueGoal = (who: Person, hoursAgo: number) => item(who, { kind: 'goal', words: 'Plan the trip', nextDueAt: new Date(Date.now() - hoursAgo * 60 * 60_000) });
  const claimGoals = (limit = 500) => claimWork(new Date(), limit, undefined, ['goal']);
  const stateOf = (itemId: string) => prisma.brickItem.findUniqueOrThrow({ where: { id: itemId }, select: { heldSince: true, nextDueAt: true } });

  it('starts one look where the share has room for one, and neither holds nor mentions the other while the first goes on', async () => {
    const mira = await person('mira');
    await openWindow(mira);
    await replies(mira, share - NORMAL_LOOK - 1, { channel: 'task' });
    const first = await dueGoal(mira, 3);
    const second = await dueGoal(mira, 2);
    const asked = await claimGoals();
    expect(asked.runs.filter((one) => [first.id, second.id].includes(one.itemId)).map((one) => one.itemId)).toEqual([first.id]);
    expect(asked.held.filter((one) => one.itemId === second.id)).toEqual([]);
    expect(await stateOf(second.id)).toEqual({ heldSince: null, nextDueAt: second.nextDueAt });
    const page = await goalUsage(mira.id);
    expect(page).toMatchObject({ state: 'ok', split: { inFlight: NORMAL_LOOK }, waiting: [] });

    // Each step it writes is counted in place of a held one, so together they stay what a look takes
    const going = asked.runs.find((one) => one.itemId === first.id)!;
    await replies(mira, NORMAL_LOOK - 1, { channel: 'task', brickRunId: going.runId });
    expect((await goalUsage(mira.id)).split).toMatchObject({ tasks: share - 2, inFlight: 1 });

    // Over, having used them all: what is counted now leaves too little, so the second is held and said, as for any other
    await replies(mira, 1, { channel: 'task', brickRunId: going.runId });
    await prisma.brickItemRun.update({ where: { id: going.runId }, data: { state: 'done' } });
    const later = await claimGoals();
    expect(later.runs.filter((one) => one.itemId === second.id)).toEqual([]);
    expect(later.held.filter((one) => one.itemId === second.id)).toHaveLength(1);
  });

  it('starts the second at the next ask when the first is over and left room', async () => {
    const tala = await person('tala');
    await openWindow(tala);
    await replies(tala, share - NORMAL_LOOK - 1, { channel: 'task' });
    const first = await dueGoal(tala, 3);
    const second = await dueGoal(tala, 2);
    const going = (await claimGoals()).runs.find((one) => one.itemId === first.id)!;
    await replies(tala, 1, { channel: 'task', brickRunId: going.runId });
    await prisma.brickItemRun.update({ where: { id: going.runId }, data: { state: 'done' } });
    expect((await claimGoals()).runs.map((one) => one.itemId)).toContain(second.id);
  });

  it('keeps a run that was asked for queued behind the look that is going on', async () => {
    const dina = await person('dina');
    await openWindow(dina);
    await replies(dina, share - NORMAL_LOOK - 1, { channel: 'task' });
    const first = await dueGoal(dina, 3);
    const other = await item(dina, { kind: 'goal' });
    const going = (await claimGoals()).runs.find((one) => one.itemId === first.id)!;
    const tap = await changeItem(dina.brickId, other.id, { userId: dina.uuid, action: 'run', key: `tap-${tag}` });
    expect(tap).toMatchObject({ ok: true });
    expect((await claimGoals()).runs.filter((one) => one.itemId === other.id)).toEqual([]);
    expect(await prisma.brickItemRun.findFirstOrThrow({ where: { itemId: other.id }, select: { state: true } })).toEqual({ state: 'queued' });
    await prisma.brickItemRun.update({ where: { id: going.runId }, data: { state: 'done' } });
    expect((await claimGoals()).runs.map((one) => one.itemId)).toContain(other.id);
  });

  it('does not let one person’s looks that cannot start yet fill the batch ahead of everyone else', async () => {
    const busy = await person('busy');
    const next = await person('next');
    await openWindow(busy);
    await replies(busy, share - NORMAL_LOOK - 1, { channel: 'task' });
    // Older than anything another test left due, so they are what a small batch meets first
    const mine = [await dueGoal(busy, 1003), await dueGoal(busy, 1002), await dueGoal(busy, 1001)];
    const theirs = await dueGoal(next, 1000);
    const { runs } = await claimGoals(2);
    expect(runs.map((one) => one.itemId)).toContain(theirs.id);
    expect(runs.filter((one) => mine.some((own) => own.id === one.itemId))).toHaveLength(1);
  });
});
