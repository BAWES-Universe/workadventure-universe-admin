/** Run with ROLES_DB_TEST=yes against a migrated throwaway PostgreSQL database. No live provider. */
import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { seedGiveBackLimits, clearGiveBackLimits } from '../helpers/give-back-limits';
import { createBrick } from '@/lib/brick-create';
import { saveMeterSettings } from '@/lib/meter';
import { FakeComputerProvider, setComputerProviderForTests } from '@/lib/computer-provider';
import { giveComputer, startJob } from '@/lib/computer';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const owners: string[] = [];
const env = process.env.COMPUTER_PROVIDER;

// Template revisions are independent of the launcher setup version. These are synthetic revisions.
class DevelopmentProvider extends FakeComputerProvider {
  readonly images = new Map<string, { botId: string; revision: number | null; page: 'pre_home' | 'home' | 'unknown' }>();
  async homeRevision(botId: string, ref: string) {
    const image = this.images.get(ref);
    if (image?.botId !== botId || image.revision === null) return null;
    return { revision: image.revision, current: 8 };
  }
  async homeLauncher(ref: string) {
    return this.images.get(ref)?.page ?? 'unknown';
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
    setComputerProviderForTests(provider);
  });
  afterAll(async () => {
    setComputerProviderForTests(null);
    if (env === undefined) delete process.env.COMPUTER_PROVIDER;
    else process.env.COMPUTER_PROVIDER = env;
    await prisma.meterReservation.deleteMany({ where: { personKey: { in: owners.map((id) => `person:${id}`) } } });
    await prisma.meterEvent.deleteMany({ where: { personId: { in: owners } } });
    await prisma.user.deleteMany({ where: { id: { in: owners } } });
    await clearGiveBackLimits();
    await prisma.appSetting.deleteMany({ where: { key: 'meter' } });
  });

  it('starts the next job on Home after a verified stale launch, never on the blank launcher', async () => {
    const { botId, personId, ref } = await computer();
    const start = await startJob({ botId, personId, title: 'Fixture' });
    expect(start.ok && start.job.status).toBe('running');
    const row = await prisma.brickComputer.findUniqueOrThrow({ where: { botId } });
    expect(provider.images.get(row.providerRef!)?.page).toBe('home');
    expect(row.providerRef).not.toBe(ref);
    expect(provider.images.has(ref)).toBe(false);
    expect(provider.readied).not.toContain(ref);
    expect(provider.readied).toContain(row.providerRef);
  });
});
