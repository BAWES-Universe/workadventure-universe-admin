/** Run with ROLES_DB_TEST=yes against a migrated throwaway PostgreSQL database. No live provider. */
import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { seedGiveBackLimits, clearGiveBackLimits } from '../helpers/give-back-limits';
import { createBrick } from '@/lib/brick-create';
import { saveMeterSettings } from '@/lib/meter';
import { FakeComputerProvider, setComputerProviderForTests } from '@/lib/computer-provider';
import { homeFleet } from '@/lib/computer-home-replacement';
import { runHomeCommand } from '@/lib/computer-home-command';
import { CONFIRM_FLAG, CONFIRM_PHRASE } from '@/lib/computer-home-confirm';
import { finishJob, giveComputer, startJob, sweepComputers } from '@/lib/computer';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const owners: string[] = [];
const env = process.env.COMPUTER_PROVIDER;

// Template revisions are independent of the launcher setup version. These are synthetic revisions.
class DevelopmentProvider extends FakeComputerProvider {
  readonly images = new Map<string, { botId: string; revision: number | null; page: 'pre_home' | 'home' | 'unknown' }>();
  async homeRevision(botId: string, ref: string) {
    const image = this.images.get(ref);
    if (!image) return 'gone' as const;
    if (image.botId !== botId || image.revision === null) return null;
    return { revision: image.revision, current: 8 };
  }
  async homeLauncher(ref: string) {
    return this.images.get(ref)?.page ?? 'unknown';
  }
  async replacementReady() { return true; }
  async freshHomeOpen(ref: string) {
    return this.images.get(ref)?.page === 'home' && this.readied.includes(ref);
  }
  override async create(botId: string) {
    const info = await super.create(botId);
    this.images.set(info.ref, { botId, revision: 8, page: 'home' });
    return info;
  }
  override async remove(ref: string) {
    await super.remove(ref);
    this.images.delete(ref);
  }
}
let provider: DevelopmentProvider;
async function computer(revision: number | null = 7, page: 'pre_home' | 'home' | 'unknown' = 'pre_home') {
  const personId = randomUUID();
  await prisma.user.create({ data: { id: personId, uuid: personId, email: `${personId}@example.test` } });
  owners.push(personId);
  const { id: botId } = await createBrick({ ownerId: personId, name: 'Fixture' });
  const ref = randomUUID();
  await giveComputer(botId, personId);
  await prisma.brickComputer.update({ where: { botId }, data: { machine: 'resting', providerRef: ref, madeAt: new Date() } });
  provider.images.set(ref, { botId, revision, page });
  return { botId, personId, ref };
}

run('pre-Home computer replacement', () => {
  beforeAll(async () => {
    process.env.COMPUTER_PROVIDER = 'fake';
    await seedGiveBackLimits();
    await saveMeterSettings({ memberAllowanceMicros: 1_000_000, poolCeilingMicros: 100_000_000, reserveMicros: 0, storageMicrosPerGbMonth: 0, atOnceMember: 100, atOnceAll: 100, renewMinutes: 10 }, 'admin');
  });
  beforeEach(() => {
    provider = new DevelopmentProvider();
    const initial = provider.execAnswer;
    provider.execAnswer = (command) => command === 'universe-clean' ? { stdout: 'cleaned=1\n' } : initial(command);
    setComputerProviderForTests(provider);
  });
  afterEach(async () => {
    setComputerProviderForTests(null);
    await prisma.meterReservation.deleteMany({ where: { personKey: { in: owners.map((id) => `person:${id}`) } } });
    await prisma.meterEvent.deleteMany({ where: { personId: { in: owners } } });
    await prisma.user.deleteMany({ where: { id: { in: owners } } });
    owners.length = 0;
  });
  afterAll(async () => {
    if (env === undefined) delete process.env.COMPUTER_PROVIDER;
    else process.env.COMPUTER_PROVIDER = env;
    await clearGiveBackLimits();
    await prisma.appSetting.deleteMany({ where: { key: 'meter' } });
  });

  it('never replaces a machine because a job starts or the sweep runs: only the owner command does', async () => {
    const { botId, personId, ref } = await computer();
    const start = await startJob({ botId, personId, title: 'Fixture' });
    expect(start.ok && start.job.status).toBe('running');
    await finishJob(start.ok ? start.job.id : '', 'done');
    await sweepComputers(new Date(Date.now() + 3_600_000));
    const row = await prisma.brickComputer.findUniqueOrThrow({ where: { botId } });
    expect(row.providerRef).toBe(ref);
    expect(provider.images.has(ref)).toBe(true);
    expect(provider.calls.some((call) => call.name === 'remove')).toBe(false);
    expect(provider.made).toHaveLength(0);
    expect(await prisma.$queryRaw`SELECT 1 FROM computer_home_replacements WHERE bot_id = ${botId}`).toHaveLength(0);
  });

  it('counts only, repairs verified pre-Home computers and leaves unknown, current and older Home revisions alone', async () => {
    const old = await computer();
    await computer(8, 'home');
    await computer(null);
    await computer(7, 'home');
    await computer(7, 'unknown');
    const busy = await computer(8, 'home');
    const started = await startJob({ botId: busy.botId, personId: busy.personId, title: 'Test' });
    if (!started.ok) throw new Error('fixture_start_failed');
    provider.images.set(busy.ref, { botId: busy.botId, revision: 7, page: 'pre_home' });
    const before = { '7': 4, '8': 1, unknown: 1 };
    expect(await homeFleet(provider, 'count')).toEqual(before);
    expect(provider.calls.filter((item) => item.name === 'remove')).toHaveLength(0);
    const outcomes = {};
    expect(await homeFleet(provider, 'repair', outcomes)).toEqual(before);
    expect(outcomes).toEqual({ replaced: 1, current: 2, unknown: 2, deferred: 1 });
    expect(provider.calls.filter((item) => item.name === 'remove').map((call) => call.ref)).toEqual([old.ref]);
    expect(await homeFleet(provider, 'count')).toEqual({ '7': 3, '8': 2, unknown: 1 });
    expect((await prisma.computerJob.findUniqueOrThrow({ where: { id: started.job.id } })).status).toBe('running');
    await finishJob(started.job.id, 'done');
    await homeFleet(provider, 'repair');
    expect(provider.images.has(busy.ref)).toBe(false);
    const after = { '7': 2, '8': 3, unknown: 1 };
    expect(await homeFleet(provider, 'count')).toEqual(after);
    expect(await homeFleet(provider, 'repair')).toEqual(after);
    expect(provider.calls.filter((item) => item.name === 'remove')).toHaveLength(2);
    expect([...provider.images.values()].filter((image) => image.page === 'pre_home' && image.revision !== null)).toHaveLength(0);
  });

  it('never replaces a machine while its job is running', async () => {
    const { botId, personId, ref } = await computer(8, 'home');
    const start = await startJob({ botId, personId, title: 'Test' });
    if (!start.ok) throw new Error('fixture_start_failed');
    provider.images.set(ref, { botId, revision: 7, page: 'pre_home' });
    await homeFleet(provider, 'repair');
    await homeFleet(provider, 'repair');
    expect(provider.images.has(ref)).toBe(true);
    expect(provider.calls.some((call) => call.name === 'remove')).toBe(false);
  });

  it('never touches a machine while its job is waiting, or after its owner changes', async () => {
    const { botId, personId, ref } = await computer(8, 'home');
    const start = await startJob({ botId, personId, title: 'Test' });
    if (!start.ok) throw new Error('fixture_start_failed');
    provider.images.set(ref, { botId, revision: 7, page: 'pre_home' });
    await prisma.computerJob.update({ where: { id: start.job.id }, data: { status: 'waiting' } });
    await homeFleet(provider, 'repair');
    expect(provider.images.has(ref)).toBe(true);
    const other = await computer(8, 'home');
    await prisma.computerJob.update({ where: { id: start.job.id }, data: { status: 'running' } });
    await finishJob(start.job.id, 'done');
    await prisma.bot.update({ where: { id: botId }, data: { ownerId: other.personId } });
    await homeFleet(provider, 'repair');
    expect(provider.images.has(ref)).toBe(true);
    expect(provider.calls.some((call) => call.name === 'remove')).toBe(false);
  });

  it('serializes concurrent workers and retries an unconfirmed deletion before making anything', async () => {
    const { ref, botId } = await computer();
    provider.stillThere = 1;
    await homeFleet(provider, 'repair');
    expect(provider.images.has(ref)).toBe(false);
    expect(provider.made).toHaveLength(0);
    expect((await prisma.brickComputer.findUniqueOrThrow({ where: { botId } })).machine).toBe('renewing');
    await Promise.all([homeFleet(provider, 'repair'), homeFleet(provider, 'repair')]);
    expect(provider.made).toEqual([botId]);
    expect(provider.calls.filter((item) => item.name === 'remove')).toHaveLength(1);
    expect(await homeFleet(provider, 'count')).toEqual({ '8': 1 });
  });

  it('rechecks eligibility after inspection and never removes a different reference or a matching revision', async () => {
    const { ref, botId } = await computer();
    jest.spyOn(provider, 'replacementReady').mockImplementationOnce(async () => {
      provider.images.set(ref, { botId, revision: 8, page: 'home' });
      return true;
    });
    await homeFleet(provider, 'repair');
    await homeFleet(provider, 'repair');
    expect(provider.images.has(ref)).toBe(true);
    expect(provider.calls.some((call) => call.name === 'remove')).toBe(false);
  });

  it('keeps a job queued while a machine is being renewed, and checks the new Home before release', async () => {
    const { botId, personId, ref } = await computer();
    provider.failRemove = true;
    await homeFleet(provider, 'repair');
    expect(provider.images.has(ref)).toBe(true);
    provider.failRemove = false;
    jest.spyOn(provider, 'freshHomeOpen').mockResolvedValueOnce(false);
    await homeFleet(provider, 'repair');
    expect((await prisma.brickComputer.findUniqueOrThrow({ where: { botId } })).machine).toBe('renewing');
    const start = await startJob({ botId, personId, title: 'Test' });
    expect(start.ok && start.job.status).toBe('queued');
    expect(provider.readied.filter((item) => item === ref)).toHaveLength(0);
    await homeFleet(provider, 'repair');
    expect((await prisma.brickComputer.findUniqueOrThrow({ where: { botId } })).machine).toBe('resting');
  });

  it.each([
    ['paused', { status: 'queued', queuedFor: 'paused', pauses: 1 }],
    ['paused after more than one pause', { status: 'queued', queuedFor: 'turn', pauses: 2 }],
  ])('never replaces a machine while its job is %s', async (_name, data) => {
    const { botId, personId, ref } = await computer(8, 'home');
    const start = await startJob({ botId, personId, title: 'Test' });
    if (!start.ok) throw new Error('fixture_start_failed');
    provider.images.set(ref, { botId, revision: 7, page: 'pre_home' });
    await prisma.computerJob.update({ where: { id: start.job.id }, data });
    const outcomes: Record<string, number> = {};
    await homeFleet(provider, 'repair', outcomes);
    expect(outcomes).toEqual({ deferred: 1 });
    expect(provider.images.has(ref)).toBe(true);
    expect(provider.calls.some((call) => call.name === 'remove')).toBe(false);
  });

  it('never replaces a machine that keeps a paused job\'s sign-ins', async () => {
    const { botId, personId, ref } = await computer(8, 'home');
    const start = await startJob({ botId, personId, title: 'Test' });
    if (!start.ok) throw new Error('fixture_start_failed');
    provider.images.set(ref, { botId, revision: 7, page: 'pre_home' });
    await prisma.computerJob.update({ where: { id: start.job.id }, data: { status: 'queued', queuedFor: 'turn', pauses: 0 } });
    await prisma.computerJobPause.create({ data: { jobId: start.job.id, n: 1, signInsKept: true, why: 'person', at: new Date() } });
    await homeFleet(provider, 'repair');
    expect(provider.images.has(ref)).toBe(true);
    expect(provider.calls.some((call) => call.name === 'remove')).toBe(false);
  });

  it('removes nothing until the owner types the phrase or passes the flag, and says what is lost first', async () => {
    const { ref } = await computer();
    const said: string[] = [];
    for (const [args, answer] of [[['replace-pre-home'], 'yes'], [['replace-pre-home'], ''], [['replace-pre-home', '--yes'], CONFIRM_PHRASE]] as Array<[string[], string]>) {
      const rejected = args.includes('--yes');
      const run = runHomeCommand(args, provider, async () => answer, (line) => said.push(line));
      if (rejected) await expect(run).rejects.toThrow('invalid_command');
      else await run;
      expect(provider.calls.some((call) => call.name === 'remove')).toBe(false);
    }
    expect(said.join('\n')).toContain('This cannot be undone');
    expect(said.join('\n')).toContain('not_confirmed');
    await runHomeCommand(['replace-pre-home'], provider, async () => ' ' + CONFIRM_PHRASE + ' ', () => undefined);
    expect(provider.images.has(ref)).toBe(false);
    const again = await computer();
    await runHomeCommand(['replace-pre-home', CONFIRM_FLAG], provider, async () => 'no', () => undefined);
    expect(provider.images.has(again.ref)).toBe(false);
  });

  it('counts only when no command word is given', async () => {
    const { ref } = await computer();
    await runHomeCommand([], provider, async () => CONFIRM_PHRASE, () => undefined);
    expect(provider.images.has(ref)).toBe(true);
    expect(provider.calls.some((call) => call.name === 'remove')).toBe(false);
  });
});
