/**
 * One test group per CodeRabbit finding on #1097 in its second pass (review on d88bc2bd), so each is shown fixed by a test that fails on the code before.
 */
import { combineSlotVerdicts } from '@/lib/decisions/outcome';
import type { SlotRecord, Verdict } from '@/lib/decisions/types';
import { makeWorld, subjectOf, type World } from '../../helpers/decisions-world';

const TEXT = 'A word search game about animals.';

async function live(options?: Parameters<typeof makeWorld>[0]): Promise<World> {
  const world = makeWorld(options);
  world.gate.put(subjectOf('v1', TEXT));
  await world.goLive('discover-check', 'prov-a', 'model-a');
  return world;
}
const candidateB = async (world: World) => {
  const next = await world.config.save('discover-check', { providerId: 'prov-b', protocol: 'structured-chat', model: 'model-b', policyVersion: 'p2' }, 'a');
  await world.config.validate('discover-check', next.id, 'a');
  await world.config.watch('discover-check', next.id, 'a');
  return next;
};
const eligible = (shelf: string | null = null): Verdict => ({ kind: 'eligible', reasonCode: 'clean', severity: null, shelf, retry: false });
const refused: Verdict = { kind: 'not_listed', reasonCode: 'flag', severity: 'flag', shelf: null, retry: false };
const waiting: Verdict = { kind: 'wait', reasonCode: 'x', severity: null, shelf: null, retry: true };
const stale: Verdict = { kind: 'stale', reasonCode: 'x', severity: null, shelf: null, retry: false };

describe('CR2: the settings view notices a change that was undone between its two reads', () => {
  it('a Candidate replaced and then made the Candidate again leaves the pointers as they were, and the view still reads again', async () => {
    const world = await live();
    const x = await candidateB(world);
    const y = await world.config.save('discover-check', { providerId: 'prov-a', protocol: 'structured-chat', model: 'model-y', policyVersion: 'p3' }, 'a');
    const original = world.store.listRevisions.bind(world.store);
    let once = true;
    world.store.listRevisions = async (slot) => {
      if (!once) return original(slot);
      once = false;
      await world.config.validate(slot, y.id, 'a'); // Y replaces X as the Candidate (X goes back to Saved)
      const rows = await original(slot); // the states are read in the middle of the two changes
      await world.config.validate(slot, x.id, 'a'); // and X is the Candidate again: the pointers are what they were
      return rows;
    };
    const before = await world.store.getSlot('discover-check');
    const view = await world.config.view('discover-check');
    expect((await world.store.getSlot('discover-check')).generation).toBeGreaterThan(before.generation);
    expect(view.candidate?.id).toBe(x.id);
    expect(view.candidate?.label).toBe('Candidate · Watching only');
    expect(view.revisions.find((revision) => revision.id === x.id)?.state).toBe('candidate');
  });
});

describe('CR2: one memory transaction never undoes another', () => {
  it('two promotions at once leave the winner\'s pointer in place', async () => {
    const world = await live();
    const next = await candidateB(world);
    const results = await Promise.allSettled([world.config.promote('discover-check', 'e', 'a1'), world.config.promote('discover-check', 'e', 'a2')]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect((await world.store.getSlot('discover-check')).liveRevisionId).toBe(next.id);
  });

  it('a transaction that fails after another committed puts back only its own changes', async () => {
    const world = makeWorld();
    const failing = world.store.transaction(async (tx) => {
      await tx.setSlot('picture-check', { candidateRevisionId: 'loser' });
      await new Promise((resolve) => setTimeout(resolve, 20));
      throw new Error('stop');
    });
    const winning = world.store.transaction((tx) => tx.setSlot('picture-check', { liveRevisionId: 'winner' }));
    await expect(failing).rejects.toThrow('stop');
    await winning;
    expect(await world.store.getSlot('picture-check')).toMatchObject({ liveRevisionId: 'winner', candidateRevisionId: null });
  });
});

describe('CR2: a revived job is returned as it is stored', () => {
  it('claim, wait and time of the returned job are the stored ones', async () => {
    const world = await live();
    const first = await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    if (first.status === 'refused') throw new Error('refused');
    await world.store.updateJob(first.job.id, { status: 'failed' }, ['queued']); // gave up: the claim counted up to 1
    world.clock.now = new Date(world.clock.now.getTime() + 60_000);
    const again = await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    if (again.status === 'refused') throw new Error('refused');
    expect(again.status).toBe('queued');
    expect(again.job).toEqual(await world.store.getJob(first.job.id));
    expect(again.job.claim).toBe(2);
    expect(again.job.runAfter).toEqual(world.clock.now);
  });
});

describe('CR2: a late repin does not undo a verdict settled on today\'s route', () => {
  it('the job is pinned again only while it is still pinned to the route that was replaced', async () => {
    const world = await live();
    const oldRoute = (await world.store.getSlot('discover-check')).liveRevisionId as string;
    const next = await candidateB(world);
    const enqueued = await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    if (enqueued.status === 'refused') throw new Error('refused');
    const job = (await world.store.claimNext('discover-check', 'live', world.clock.now, 300_000)) as NonNullable<Awaited<ReturnType<typeof world.store.claimNext>>>;
    expect(job.revisionId).toBe(oldRoute);
    // The repin listed the job under the old route, then a worker pinned it to the new route and settled a severe finding there
    const listed = world.store.listPinned.bind(world.store);
    world.store.listPinned = async (slot, revisionId, statuses) => {
      const rows = await listed(slot, revisionId, statuses);
      await world.store.updateJob(job.id, { revisionId: next.id, verdict: { kind: 'not_listed', reasonCode: 'severe', severity: 'severe', shelf: null, retry: false } }, ['running'], job.claim);
      return rows;
    };
    await world.engine.repinAfterChange('discover-check', { replacedLive: oldRoute });
    expect(await world.store.getJob(job.id)).toMatchObject({ status: 'running', revisionId: next.id, verdict: { severity: 'severe' } });
  });

  it('the same for a watching job: it ends only while pinned to the replaced Candidate', async () => {
    const world = await live();
    const x = await candidateB(world);
    const enqueued = await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1', 'shadow');
    if (enqueued.status === 'refused') throw new Error('refused');
    const listed = world.store.listPinned.bind(world.store);
    world.store.listPinned = async (slot, revisionId, statuses) => {
      const rows = await listed(slot, revisionId, statuses);
      await world.store.updateJob(enqueued.job.id, { revisionId: 'another' }, ['queued']);
      return rows;
    };
    await world.engine.repinAfterChange('discover-check', { replacedCandidate: x.id });
    expect(await world.store.getJob(enqueued.job.id)).toMatchObject({ status: 'queued', revisionId: 'another' });
  });
});

describe('CR2: a watching job ends when another Candidate came, and the version is asked again for the new one', () => {
  it('is not retargeted to the new Candidate under the old one\'s identity (no second job logging the same answer)', async () => {
    const world = await live();
    const x = await candidateB(world);
    expect((await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1', 'shadow')).status).toBe('queued');
    // The new Candidate replaces X while the repin that would end X's watching jobs has not run yet
    const repin = jest.spyOn(world.engine, 'repinAfterChange').mockImplementation(async () => undefined);
    const y = await world.config.save('discover-check', { providerId: 'prov-a', protocol: 'structured-chat', model: 'model-y', policyVersion: 'p3' }, 'a');
    await world.config.validate('discover-check', y.id, 'a');
    await world.config.watch('discover-check', y.id, 'a');
    repin.mockRestore();
    expect((await world.store.getSlot('discover-check')).candidateRevisionId).toBe(y.id);
    expect(await world.engine.runNext('discover-check', 'shadow')).toMatchObject({ kind: 'stale', reasonCode: 'revision_replaced' });
    expect(world.store.jobs.find((job) => job.mode === 'shadow')).toMatchObject({ status: 'stale', revisionId: x.id });
    // The same version is asked again for Y: one new job, one answer
    expect((await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1', 'shadow')).status).toBe('queued');
    expect(await world.engine.runNext('discover-check', 'shadow')).toMatchObject({ kind: 'shadow' });
    expect(await world.engine.runNext('discover-check', 'shadow')).toBeNull();
    expect(world.store.logs.filter((entry) => entry.mode === 'shadow' && entry.verdict !== 'stale')).toHaveLength(1);
    expect(world.store.logs.filter((entry) => entry.mode === 'shadow' && entry.verdict !== 'stale')[0]).toMatchObject({ revisionId: y.id });
  });
});

describe('CR2: a watching job on a version that is already listed finishes its check', () => {
  it('recheck is asked with the purpose; a version that is no longer waiting for an answer is stale for a live job and still readable for a watching one', async () => {
    const world = await live();
    await candidateB(world);
    const asked: Array<{ ref: string; purpose: 'live' | 'shadow' }> = [];
    world.gate.recheck = async (ref, purpose) => {
      asked.push({ ref, purpose });
      return { eligible: purpose === 'shadow', fingerprint: 'fp-v1-1', held: false }; // already on_discover: only a watching Candidate may still read it
    };
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1', 'shadow');
    expect(await world.engine.runNext('discover-check', 'shadow')).toMatchObject({ kind: 'shadow', verdict: { kind: 'eligible' } });
    expect(world.store.logs.find((entry) => entry.mode === 'shadow')).toMatchObject({ verdict: 'eligible' });
    await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1', 'live');
    expect(await world.engine.runNext('discover-check', 'live')).toMatchObject({ kind: 'stale', reasonCode: 'no_longer_on_discover' });
    // A watching job asks before the route call and again before it commits; a live job that is no longer waiting never reaches the route
    expect(asked.map((entry) => entry.purpose)).toEqual(['shadow', 'shadow', 'live']);
    expect(world.gate.commits).toHaveLength(0);
  });
});

describe('CR2: a pass that carries the reason "held" is not mistaken for a hold', () => {
  it('a kept eligible verdict whose reason is held is handed over again, never asked again and never "hold released"', async () => {
    const world = await live();
    const enqueued = await world.engine.enqueue('discover-check', 'v1', 'fp-v1-1');
    if (enqueued.status === 'refused') throw new Error('refused');
    await world.store.updateJob(enqueued.job.id, { verdict: { kind: 'eligible', reasonCode: 'held', severity: null, shelf: 'games', retry: false } }, ['queued']);
    expect(await world.engine.runNext('discover-check')).toMatchObject({ kind: 'committed', verdict: { kind: 'eligible', reasonCode: 'held' } });
    expect(world.routes.seen).toHaveLength(0);
    expect(world.gate.commits).toHaveLength(1);
  });
});

describe('CR2: only the slots that apply to the version are combined', () => {
  it('a text-only version is decided by the Discover check alone', () => {
    expect(combineSlotVerdicts(['text'], { 'discover-check': eligible('games'), 'picture-check': refused })).toMatchObject({ kind: 'eligible', shelf: 'games' });
    expect(combineSlotVerdicts(['text'], { 'discover-check': eligible(), 'picture-check': waiting })).toMatchObject({ kind: 'eligible' });
    expect(combineSlotVerdicts(['text'], { 'discover-check': eligible(), 'picture-check': stale })).toMatchObject({ kind: 'eligible' });
  });

  it('a version with images still needs its Picture check, and still stops at a refusal from either', () => {
    expect(combineSlotVerdicts(['text', 'image'], { 'discover-check': eligible() })).toMatchObject({ kind: 'wait', reasonCode: 'picture_check_missing' });
    expect(combineSlotVerdicts(['text', 'image'], { 'discover-check': eligible(), 'picture-check': refused })).toMatchObject({ kind: 'not_listed' });
    expect(combineSlotVerdicts(['text', 'image'], { 'discover-check': refused })).toMatchObject({ kind: 'not_listed' });
    expect(combineSlotVerdicts(['text', 'image'], { 'discover-check': eligible(), 'picture-check': eligible() })).toMatchObject({ kind: 'eligible' });
  });

  it('a slot given as undefined is a missing one and never throws', () => {
    expect(combineSlotVerdicts(['text', 'image'], { 'discover-check': eligible(), 'picture-check': undefined })).toMatchObject({ kind: 'wait', reasonCode: 'picture_check_missing' });
    expect(combineSlotVerdicts(['text'], { 'discover-check': undefined, 'picture-check': refused })).toMatchObject({ kind: 'wait', reasonCode: 'discover_check_missing' });
  });
});

describe('CR2: a promotion is bound to the Candidate the evidence was written for', () => {
  it('refuses when another admin replaced the Candidate after the first one looked', async () => {
    const world = await live();
    const reviewed = await candidateB(world);
    const replacement = await world.config.save('discover-check', { providerId: 'prov-a', protocol: 'structured-chat', model: 'model-c', policyVersion: 'p3' }, 'admin-b');
    await world.config.validate('discover-check', replacement.id, 'admin-b');
    await expect(world.config.promote('discover-check', 'held-out report for B', 'admin-a', reviewed.id)).rejects.toMatchObject({ code: 'candidate_changed', status: 409 });
    const slot = await world.store.getSlot('discover-check');
    expect(slot.candidateRevisionId).toBe(replacement.id);
    expect(slot.liveRevisionId).not.toBe(replacement.id);
    expect((await world.store.listEvents('discover-check', 50)).some((event) => event.action === 'promote' && event.revisionId === replacement.id)).toBe(false);
  });

  it('promotes the reviewed Candidate and records which revision the evidence was for', async () => {
    const world = await live();
    const reviewed = await candidateB(world);
    await world.config.promote('discover-check', 'held-out report for B', 'admin-a', reviewed.id);
    expect((await world.store.getSlot('discover-check')).liveRevisionId).toBe(reviewed.id);
    const event = (await world.store.listEvents('discover-check', 50)).find((item) => item.action === 'promote' && item.revisionId === reviewed.id);
    expect(event?.evidence).toMatchObject({ note: 'held-out report for B', reviewedRevisionId: reviewed.id });
  });
});

describe('Dev desk read of 6d89b7f9: the stale answer and the promote race are held by tests', () => {
  it('a needed slot whose answer is stale never combines to eligible, next to an eligible one', () => {
    expect(combineSlotVerdicts(['image'], { 'discover-check': eligible(), 'picture-check': stale }).kind).toBe('stale');
    expect(combineSlotVerdicts(['image'], { 'discover-check': stale, 'picture-check': eligible() }).kind).toBe('stale');
    expect(combineSlotVerdicts(['text'], { 'discover-check': stale }).kind).toBe('stale');
    // a stale answer of a slot the version does not need is ignored, as before
    expect(combineSlotVerdicts(['text'], { 'discover-check': eligible(), 'picture-check': stale }).kind).toBe('eligible');
  });

  it('a promotion whose Candidate was replaced between the check and the write answers changed (409) and changes nothing', async () => {
    const world = await live();
    const reviewed = await candidateB(world);
    const liveBefore = (await world.store.getSlot('discover-check')).liveRevisionId;
    const read = world.store.getRevision.bind(world.store);
    let moved = false;
    // Another writer commits right after promote read the slot: the pointer it is about to compare and swap is no longer the one it read
    world.store.getRevision = async (id: string) => {
      const found = await read(id);
      if (!moved && id === reviewed.id) {
        moved = true;
        world.store.slots.set('discover-check', { ...(world.store.slots.get('discover-check') as SlotRecord), candidateRevisionId: 'rev-other' });
      }
      return found;
    };
    await expect(world.config.promote('discover-check', 'held-out report for B', 'admin-a', reviewed.id)).rejects.toMatchObject({ code: 'changed', status: 409 });
    expect((await world.store.getSlot('discover-check')).liveRevisionId).toBe(liveBefore);
    expect((await read(reviewed.id))?.state).toBe('candidate');
    expect((await world.store.listEvents('discover-check', 50)).some((event) => event.action === 'promote' && event.revisionId === reviewed.id)).toBe(false);
  });
});
