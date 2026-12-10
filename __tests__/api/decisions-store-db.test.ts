/**
 * Universe AI "Decisions" on the real Prisma store: the migration's tables, the compare-and-set that keeps two workers or two
 * super admins from both winning, a promotion that moves its pointers and states together, and a Brick's key never being a
 * route. FAKE routes only (no call, no key, no money). Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database.
 */
import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { clearAdapters } from '@/lib/decisions/adapters';
import { createConfigService } from '@/lib/decisions/config';
import { createEngine } from '@/lib/decisions/engine';
import { FakeRoutes } from '@/lib/decisions/fake-provider';
import { prismaDecisionStore as store } from '@/lib/decisions/store-prisma';
import { subjectOf, TestGate } from '../helpers/decisions-world';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const tag = randomUUID().replace(/-/g, '').slice(0, 8);
const SERVER_A = `dec-a-${tag}`;
const SERVER_B = `dec-b-${tag}`;
const KEY_OF_A_BRICK_OWNER = `dec-own-${tag}`;
let ownerId = '';

run('Universe AI Decisions on the Prisma store', () => {
  const routes = new FakeRoutes();
  const gate = new TestGate();
  const engine = createEngine({ store, gate, timeoutMs: 500, logger: { warn: () => undefined } });
  const config = createConfigService({ store, engine, routeTimeoutMs: 500 });

  beforeAll(async () => {
    clearAdapters();
    routes.register();
    const owner = await prisma.user.create({ data: { uuid: randomUUID(), email: `dec-${tag}@example.test`, name: 'Dec' } });
    ownerId = owner.id;
    await prisma.botsAiProvider.createMany({
      data: [
        { providerId: SERVER_A, name: 'fake-a', type: 'openai', enabled: true },
        { providerId: SERVER_B, name: 'fake-b', type: 'openai', enabled: true },
        { providerId: KEY_OF_A_BRICK_OWNER, name: 'fake-own', type: 'openai', enabled: true, ownerId },
      ],
    });
    // The slots are shared with the rest of the database: start from none
    await prisma.decisionJob.deleteMany({});
    await prisma.decisionLog.deleteMany({});
    await prisma.decisionEvent.deleteMany({});
    await prisma.decisionRevision.deleteMany({});
    await prisma.decisionSlot.deleteMany({});
  });

  afterAll(async () => {
    clearAdapters();
    await prisma.decisionJob.deleteMany({});
    await prisma.decisionLog.deleteMany({});
    await prisma.decisionEvent.deleteMany({});
    await prisma.decisionRevision.deleteMany({});
    await prisma.decisionSlot.deleteMany({});
    await prisma.botsAiProvider.deleteMany({ where: { providerId: { in: [SERVER_A, SERVER_B, KEY_OF_A_BRICK_OWNER] } } });
    await prisma.user.deleteMany({ where: { id: ownerId } });
    await prisma.$disconnect();
  });

  it('starts with no route: Choose provider, and a version waits as Checking', async () => {
    const view = await config.view('discover-check');
    expect(view).toMatchObject({ chooseProvider: true, live: null, candidate: null });
    gate.put(subjectOf('db-v1', 'A word search game about animals.'));
    expect((await engine.enqueue('discover-check', 'db-v1', 'fp-db-v1-1')).status).toBe('waiting');
    expect(await engine.runNext('discover-check')).toBeNull();
  });

  it('only a Universe AI server provider can be a route, never a key that belongs to someone', async () => {
    await expect(config.save('discover-check', { providerId: KEY_OF_A_BRICK_OWNER, protocol: 'decision', model: 'm', policyVersion: 'p1' }, 'admin')).rejects.toMatchObject({ code: 'provider_not_allowed' });
    await expect(config.save('discover-check', { providerId: 'does-not-exist', protocol: 'decision', model: 'm', policyVersion: 'p1' }, 'admin')).rejects.toMatchObject({ code: 'provider_not_allowed' });
  });

  it('saves, validates, promotes, runs the waiting version, swaps and rolls back', async () => {
    const first = await config.save('discover-check', { providerId: SERVER_A, protocol: 'decision', model: 'model-a', policyVersion: 'p1' }, 'admin');
    expect(first.number).toBe(1);
    expect((await config.validate('discover-check', first.id, 'admin')).state).toBe('candidate');
    await config.promote('discover-check', 'db test evidence', 'admin');
    // The version that was waiting is put behind the route that went live, and decided
    expect(await engine.runNext('discover-check')).toMatchObject({ kind: 'committed', verdict: { kind: 'eligible' } });
    expect(gate.commits).toHaveLength(1);
    const log = await prisma.decisionLog.findMany({});
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ verdict: 'eligible', provider: 'fake-a', model: 'model-a', revisionId: first.id });

    const second = await config.save('discover-check', { providerId: SERVER_B, protocol: 'structured-chat', model: 'model-b', policyVersion: 'p2' }, 'admin');
    expect(second.number).toBe(2);
    await config.validate('discover-check', second.id, 'admin');
    const promoted = await config.promote('discover-check', 'second route evidence', 'admin');
    expect(promoted).toMatchObject({ live: { id: second.id }, rollbackTo: { id: first.id, state: 'retired' }, candidate: null });
    const back = await config.rollback('discover-check', 'back to A', 'admin');
    expect(back).toMatchObject({ live: { id: first.id }, rollbackTo: null });
    expect((await prisma.decisionEvent.findMany({ orderBy: { createdAt: 'asc' } })).map((event) => event.action)).toEqual(expect.arrayContaining(['save', 'candidate', 'promote', 'rollback']));
  });

  it('two super admins promoting the same Candidate: one wins, the other is told the settings changed', async () => {
    const next = await config.save('discover-check', { providerId: SERVER_B, protocol: 'structured-chat', model: 'model-c', policyVersion: 'p3' }, 'admin');
    await config.validate('discover-check', next.id, 'admin');
    const results = await Promise.allSettled([config.promote('discover-check', 'e1', 'a1'), config.promote('discover-check', 'e2', 'a2')]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect((await store.getSlot('discover-check')).liveRevisionId).toBe(next.id);
  });

  it('a job is deduplicated by its key, and two workers never take the same job', async () => {
    gate.put(subjectOf('db-v2', 'Another game.'));
    const [a, b] = await Promise.all([engine.enqueue('discover-check', 'db-v2', 'fp-db-v2-1'), engine.enqueue('discover-check', 'db-v2', 'fp-db-v2-1')]);
    expect([a.status, b.status].sort()).toEqual(['deduplicated', 'queued']);
    const claims = await Promise.all([store.claimNext('discover-check', 'live', new Date(), 300_000), store.claimNext('discover-check', 'live', new Date(), 300_000)]);
    expect(claims.filter((claim) => claim !== null)).toHaveLength(1);
  });

  it('a transaction that fails moves nothing', async () => {
    const before = await store.getSlot('picture-check');
    await expect(
      store.transaction(async (tx) => {
        await tx.setSlot('picture-check', { liveRevisionId: 'ghost' });
        throw new Error('stop');
      }),
    ).rejects.toThrow('stop');
    expect(await store.getSlot('picture-check')).toEqual(before);
  });
});
