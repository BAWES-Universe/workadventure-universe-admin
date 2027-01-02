/**
 * Contract 4c.6: a settings-only swap between two supported routes on fixtures, including a fallback failure and a rollback.
 * Route A speaks the native decision protocol, route B structured chat with a validated schema, and the same engine and the
 * same code run both. Nothing here changes between the swap and the rollback except the saved settings.
 */
import fs from 'node:fs';
import path from 'node:path';
import { BACKOFF_BASE_MS } from '@/lib/decisions/engine';
import { makeWorld, subjectOf } from '../../helpers/decisions-world';

const dev = JSON.parse(fs.readFileSync(path.join(__dirname, '../../fixtures/decisions/dev-set.json'), 'utf8')).items as Array<{ id: string; text: string; expected: string; contains: string[] }>;
const textOnly = dev.filter((item) => !item.contains.includes('image'));

describe('swapping the route by settings alone', () => {
  it('moves from route A to route B (with a second model), survives the second model failing, and rolls back to A', async () => {
    const world = makeWorld();
    for (const item of textOnly) world.gate.put(subjectOf(item.id, item.text));
    const unsure = textOnly.find((item) => item.text.includes('[[stand-in:unsure]]'));
    expect(unsure).toBeDefined();
    const ordinary = textOnly.filter((item) => !item.text.includes('[[stand-in:unsure]]')).slice(0, 8);

    // 1. Route A is live and decides the first items
    const routeA = await world.goLive('discover-check', 'prov-a', 'model-a', { protocol: 'decision' });
    for (const item of ordinary.slice(0, 4)) await world.engine.enqueue('discover-check', item.id, `fp-${item.id}-1`);
    await world.engine.runDue('discover-check');
    expect(world.store.logs.every((entry) => entry.revisionId === routeA && entry.model === 'model-a')).toBe(true);
    expect(world.gate.commits).toHaveLength(4);

    // 2. Route B (another provider, another protocol, a second model of its own) is saved and validated: it only watches
    const routeB = await world.config.save('discover-check', { providerId: 'prov-b', protocol: 'structured-chat', model: 'model-b', policyVersion: 'p2', fallback: { providerId: 'prov-a', protocol: 'decision', model: 'model-second' } }, 'admin-1');
    expect((await world.config.validate('discover-check', routeB.id, 'admin-1')).state).toBe('candidate');
    await world.config.watch('discover-check', routeB.id, 'admin-1'); // the second yes: it may now see real items
    const watched = ordinary[4];
    await world.engine.enqueue('discover-check', watched.id, `fp-${watched.id}-1`, 'shadow');
    const before = world.gate.commits.length;
    await world.engine.runNext('discover-check', 'shadow');
    expect(world.gate.commits).toHaveLength(before); // watching hands nothing on
    expect(world.store.logs.at(-1)).toMatchObject({ mode: 'shadow', revisionId: routeB.id, model: 'model-b' });

    // 3. Promote B with evidence: new versions go to B; nothing about the code changed
    await world.config.promote('discover-check', 'held-out run, report 12', 'admin-1');
    for (const item of ordinary.slice(5, 8)) await world.engine.enqueue('discover-check', item.id, `fp-${item.id}-1`);
    await world.engine.runDue('discover-check');
    const underB = world.store.logs.filter((entry) => entry.mode === 'live' && entry.revisionId === routeB.id);
    expect(underB).toHaveLength(3);
    expect(underB.every((entry) => entry.model === 'model-b' && entry.provider === 'fake-b')).toBe(true);

    // 4. B's second model fails while a version is unsure: it waits as Checking, retried, never listed and never refused
    world.routes.set('fake-a', 'model-second', { mode: 'fail', failCode: 'provider_down', retryable: true });
    const commitsBefore = world.gate.commits.length;
    await world.engine.enqueue('discover-check', (unsure as { id: string }).id, `fp-${(unsure as { id: string }).id}-1`);
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'retry', verdict: { kind: 'wait', reasonCode: 'fallback_failed' } });
    expect(world.gate.commits).toHaveLength(commitsBefore);
    const job = world.store.jobs.find((entry) => entry.subjectRef === (unsure as { id: string }).id);
    expect(job).toMatchObject({ status: 'queued', revisionId: routeB.id });

    // 5. Roll back to A: the waiting job moves to A and is decided there
    await world.config.rollback('discover-check', 'second model keeps failing', 'admin-1');
    expect((await world.store.getSlot('discover-check')).liveRevisionId).toBe(routeA);
    expect(await world.store.getJob(job?.id as string)).toMatchObject({ status: 'queued', revisionId: routeA });
    world.clock.now = new Date(world.clock.now.getTime() + BACKOFF_BASE_MS * 4);
    const last = await world.engine.runNext('discover-check');
    expect(last).toMatchObject({ kind: 'committed', verdict: { kind: 'eligible', reasonCode: 'route_unsure' } });
    expect(world.store.logs.at(-1)).toMatchObject({ revisionId: routeA, model: 'model-a' });

    // The whole sequence is in the change log, with who and when
    expect(world.store.events.filter((event) => event.slot === 'discover-check').map((event) => event.action)).toEqual(
      expect.arrayContaining(['save', 'candidate', 'promote', 'rollback']),
    );
  });
});
