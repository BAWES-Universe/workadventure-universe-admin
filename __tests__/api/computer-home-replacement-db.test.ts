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
import { finishJob, giveComputer, startJob, sweepComputers, turnOffComputer } from '@/lib/computer';
import { openPowerOpOf, setPowerTimingForTests, setRowLockWaitForTests } from '@/lib/computer-power';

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
    setRowLockWaitForTests(null);
    setPowerTimingForTests(null);
    jest.restoreAllMocks();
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
    // The old request is dropped, never followed: the machine is not touched in that run either, and a new run decides afresh for the new owner
    await homeFleet(provider, 'repair');
    expect(provider.images.has(ref)).toBe(false);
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
  it('keeps the old computer\'s saved copy apart before anything is removed, and removes nothing when it could not be kept', async () => {
    const { ref, botId } = await computer();
    provider.failKeepCopy = true;
    const outcomes: Record<string, number> = {};
    await homeFleet(provider, 'repair', outcomes);
    expect(outcomes).toEqual({ deferred: 1 });
    expect(provider.calls.some((call) => call.name === 'remove')).toBe(false);
    expect(provider.images.has(ref)).toBe(true);
    expect((await prisma.brickComputer.findUniqueOrThrow({ where: { botId } })).machine).toBe('resting');
    provider.failKeepCopy = false;
    await homeFleet(provider, 'repair');
    const names = provider.calls.map((call) => call.name);
    expect(provider.calls.filter((call) => call.name === 'keepPredecessorCopy').map((call) => call.ref)).toEqual([`${botId}:${ref}`, `${botId}:${ref}`]);
    expect(names.indexOf('keepPredecessorCopy')).toBeLessThan(names.indexOf('remove'));
  });

  it('lets a machine whose creation was interrupted come up to the current revision while it becomes ready', async () => {
    const { botId } = await computer();
    const make = provider.create.bind(provider);
    jest.spyOn(provider, 'create').mockImplementation(async (id: string) => {
      const info = await make(id);
      provider.images.set(info.ref, { botId, revision: 7, page: 'home' });
      return info;
    });
    jest.spyOn(provider, 'ready').mockImplementationOnce(async (ref: string) => {
      provider.images.set(ref, { botId, revision: 8, page: 'home' });
      provider.readied.push(ref);
    });
    const outcomes: Record<string, number> = {};
    await homeFleet(provider, 'repair', outcomes);
    expect(outcomes).toEqual({ replaced: 1 });
    expect((await prisma.brickComputer.findUniqueOrThrow({ where: { botId } })).machine).toBe('resting');
  });

  it('does not commit a machine that is still behind the current revision once it is ready', async () => {
    const { botId } = await computer();
    const make = provider.create.bind(provider);
    jest.spyOn(provider, 'create').mockImplementation(async (id: string) => {
      const info = await make(id);
      provider.images.set(info.ref, { botId, revision: 7, page: 'home' });
      return info;
    });
    const outcomes: Record<string, number> = {};
    await homeFleet(provider, 'repair', outcomes);
    expect(outcomes).toEqual({ deferred: 1 });
    expect((await prisma.brickComputer.findUniqueOrThrow({ where: { botId } })).machine).toBe('renewing');
  });

  it('keeps the renewing state when the owner turns the computer off, and finishes once it is on again', async () => {
    const { ref, botId, personId } = await computer();
    provider.failRemove = true;
    await homeFleet(provider, 'repair');
    provider.failRemove = false;
    jest.spyOn(provider, 'freshHomeOpen').mockResolvedValueOnce(false);
    await homeFleet(provider, 'repair');
    expect((await prisma.brickComputer.findUniqueOrThrow({ where: { botId } })).machine).toBe('renewing');
    const before = provider.calls.length;
    await turnOffComputer(botId, personId);
    const row = await prisma.brickComputer.findUniqueOrThrow({ where: { botId } });
    expect(row.machine).toBe('renewing');
    expect(row.enabled).toBe(false);
    expect(provider.calls.slice(before).filter((call) => call.ref === ref && ['saveFiles', 'stop'].includes(call.name))).toEqual([]);
    await prisma.brickComputer.update({ where: { botId }, data: { enabled: true } });
    const outcomes: Record<string, number> = {};
    await homeFleet(provider, 'repair', outcomes);
    expect(outcomes).toEqual({ replaced: 1 });
  });

  it('does not rewrite a renewing machine as broken when a start that began earlier fails', async () => {
    const { botId, personId } = await computer(8, 'home');
    jest.spyOn(provider, 'wake').mockImplementationOnce(async () => {
      await prisma.brickComputer.update({ where: { botId }, data: { machine: 'renewing' } });
      throw new Error('The pretend machine would not wake');
    });
    await startJob({ botId, personId, title: 'Test' });
    expect((await prisma.brickComputer.findUniqueOrThrow({ where: { botId } })).machine).toBe('renewing');
  });

  it('puts nothing to rest once its transaction ran out of time', async () => {
    const { ref } = await computer();
    setRowLockWaitForTests(-29_000);
    const wake = provider.wake.bind(provider);
    jest.spyOn(provider, 'wake').mockImplementationOnce(async (target, ...rest) => {
      await wake(target, ...rest);
      await new Promise((resolve) => setTimeout(resolve, 1_800));
    });
    jest.spyOn(provider, 'homeLauncher').mockResolvedValueOnce('home');
    const outcomes: Record<string, number> = {};
    await homeFleet(provider, 'repair', outcomes);
    expect(outcomes).toEqual({ deferred: 1 });
    expect(provider.calls.filter((call) => call.name === 'rest' && call.ref === ref)).toEqual([]);
  });

  it.each(['inspected', 'replacement'])('holds admission while the %s machine sleeps past the transaction budget', async (which) => {
    const { botId, personId, ref } = await computer(7, which === 'inspected' ? 'home' : 'pre_home');
    const rest = provider.rest.bind(provider);
    let release!: () => void;
    let entered!: (target: string) => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const sleeping = new Promise<string>((resolve) => { entered = resolve; });
    jest.spyOn(provider, 'rest').mockImplementation(async (target) => {
      if ((target === ref) === (which === 'inspected')) {
        entered(target);
        await hold;
      }
      await rest(target);
    });
    // Leave enough time for the database work even under load, then keep the provider busy
    // longer than a whole transaction, measured from the moment sleep actually starts.
    const budget = 3_000;
    setRowLockWaitForTests(budget - 30_000);
    const repair = homeFleet(provider, 'repair');
    const target = await Promise.race([sleeping, repair.then(() => { throw new Error('repair ended without resting'); })]);
    try {
      await new Promise((resolve) => setTimeout(resolve, budget + 250));
      const start = await startJob({ botId, personId, title: 'During sleep' });
      expect(start.ok && start.job.status).toBe('queued');
      expect(await openPowerOpOf(prisma, target)).toMatchObject({ kind: 'rest', live: true });
      expect(await prisma.computerJob.count({ where: { botId, status: 'running' } })).toBe(0);
    } finally {
      release();
      await repair;
    }
    expect(await openPowerOpOf(prisma, target)).toBeNull();
    await sweepComputers(new Date(Date.now() + 60_000));
    expect(await prisma.computerJob.count({ where: { botId, status: 'running' } })).toBe(1);
    expect(await provider.awake(target)).toBe(true);
  }, 30_000);

  it('keeps a disputed sleep open through the provider margin and defers a second inspection', async () => {
    const { botId, personId, ref } = await computer(7, 'home');
    setPowerTimingForTests({ marginMs: 1_500, beatMs: 100 });
    jest.spyOn(provider, 'rest').mockRejectedValueOnce(new Error('Lost response'));
    const outcomes = {};
    await homeFleet(provider, 'repair', outcomes);
    expect(outcomes).toEqual({ deferred: 1 });
    expect(await openPowerOpOf(prisma, ref, 'home')).toMatchObject({ kind: 'rest' });
    const start = await startJob({ botId, personId, title: 'Waiting for a late sleep' });
    expect(start.ok && start.job.status).toBe('queued');
    await homeFleet(provider, 'repair');
    expect(provider.rest).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setTimeout(resolve, 1_600));
    expect(await openPowerOpOf(prisma, ref)).toBeNull();
  });

  it('puts a machine to rest after inspecting it while its transaction is still good', async () => {
    const { ref } = await computer();
    jest.spyOn(provider, 'homeLauncher').mockResolvedValueOnce('home');
    await homeFleet(provider, 'repair');
    expect(provider.calls.filter((call) => call.name === 'rest' && call.ref === ref)).toHaveLength(1);
  });

  it('clears a waiting request whose machine is gone or whose Brick has another machine, in code', async () => {
    const waiting = async () => {
      const made = await computer(8, 'home');
      const start = await startJob({ botId: made.botId, personId: made.personId, title: 'Test' });
      if (!start.ok) throw new Error('fixture_start_failed');
      provider.images.set(made.ref, { botId: made.botId, revision: 7, page: 'pre_home' });
      await homeFleet(provider, 'repair');
      const rows = () => prisma.$queryRaw<Array<{ step: string }>>`SELECT step FROM computer_home_replacements WHERE bot_id = ${made.botId}`;
      expect(await rows()).toEqual([{ step: 'pending' }]);
      return { ...made, rows };
    };
    const gone = await waiting();
    provider.images.delete(gone.ref);
    await homeFleet(provider, 'repair');
    expect(await gone.rows()).toEqual([]);
    const changed = await waiting();
    await prisma.brickComputer.update({ where: { botId: changed.botId }, data: { providerRef: null, machine: 'none' } });
    await homeFleet(provider, 'repair');
    expect(await changed.rows()).toEqual([]);
  });
});
