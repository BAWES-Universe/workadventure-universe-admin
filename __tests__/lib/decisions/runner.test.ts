import { register } from '@/instrumentation';
import { prisma } from '@/lib/db';
import { listChecking, listOnDiscover, recheckListing } from '@/lib/discover';
import { pendingCollections, recheckCollections } from '@/lib/decisions/collections';
import { BACKOFF_BASE_MS, GATE_TIMEOUT_MS } from '@/lib/decisions/engine';
import { consumeFailures, createDecisionPass, startDecisionRunner, stopDecisionRunner } from '@/lib/decisions/runner';
import { failSubject } from '@/lib/decisions/receipt';
import { makeWorld, subjectOf } from '../../helpers/decisions-world';

jest.mock('@sentry/nextjs', () => ({ captureRequestError: jest.fn() }));
jest.mock('@/sentry.server.config', () => ({}));
jest.mock('@/lib/funding/instant-funds', () => ({ wireInstantFunds: jest.fn() }));
jest.mock('@/lib/provider-apps/connect-kind', () => ({ freezeConnectKinds: jest.fn(async () => {}) }));
jest.mock('@/lib/workbench/timer', () => ({ startCodeJobSweep: jest.fn() }));
jest.mock('@/lib/discover-sweep', () => ({ startDiscoverSweep: jest.fn() }));
jest.mock('@/lib/db', () => ({ prisma: {
  decisionSlot: { findMany: jest.fn() }, decisionJob: { findMany: jest.fn() },
  discoverListing: { findMany: jest.fn() }, $transaction: jest.fn(),
} }));
jest.mock('@/lib/discover', () => ({ listChecking: jest.fn(), listOnDiscover: jest.fn(), recheckListing: jest.fn() }));
jest.mock('@/lib/decisions', () => ({ decisionEngine: {}, discoverGate: {} }));
jest.mock('@/lib/decisions/content', () => ({ listingFingerprint: (id: string) => 'fp-l:' + id + '-1' }));
jest.mock('@/lib/decisions/collections', () => ({ pendingCollections: jest.fn(), recheckCollections: jest.fn() }));
jest.mock('@/lib/decisions/receipt', () => ({ failSubject: jest.fn() }));

const slots = prisma.decisionSlot.findMany as jest.Mock;
const failed = prisma.decisionJob.findMany as jest.Mock;
const retry = prisma.discoverListing.findMany as jest.Mock;
const checking = listChecking as jest.Mock;
const listed = listOnDiscover as jest.Mock;
const collections = pendingCollections as jest.Mock;
const automatic = { automatic: true };
const live = { slot: 'discover-check', liveRevisionId: 'current' };
const watching = { slot: 'discover-check', candidateRevisionId: 'observer' };
const due = (listingId: string) => ({ listingId, queuedAt: new Date(100), version: 1, epoch: 1, shownTitle: 'Fictional' });
const page = Array.from({ length: 25 }, (_, i) => due(String(i)));

function fixtures() {
  const { engine, gate } = makeWorld();
  const enqueue = jest.spyOn(engine, 'enqueue').mockResolvedValue({ status: 'refused', reason: 'queue_full' });
  const run = jest.spyOn(engine, 'runDue').mockResolvedValue([]);
  const pass = createDecisionPass(engine, gate);
  return { engine, gate, enqueue, run, pass };
}

beforeEach(() => {
  jest.clearAllMocks();
  slots.mockResolvedValue([live]);
  retry.mockResolvedValue([]);
  failed.mockResolvedValue([]);
  checking.mockResolvedValue([]);
  listed.mockResolvedValue({ items: [], next: null });
  collections.mockResolvedValue([]);
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  stopDecisionRunner();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

it('starts at Node registration, once per process, with no work when both slots are unset', async () => {
  jest.useFakeTimers();
  const initial = process.env;
  try {
    process.env = { ...initial, NEXT_RUNTIME: 'nodejs', POSTHOG_API_KEY: 'fixture' };
    slots.mockResolvedValue([]);
    await register();
    await register();
    expect(slots).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(BACKOFF_BASE_MS);
    expect(slots).toHaveBeenCalledTimes(1);
    expect(checking).not.toHaveBeenCalled();
    expect(collections).not.toHaveBeenCalled();
  } finally {
    process.env = initial;
  }
});

it('never overlaps slow passes, unlocks after an outage, and logs no exception text', async () => {
  jest.useFakeTimers();
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const run = jest.fn().mockReturnValueOnce(blocked).mockRejectedValueOnce(new Error('Private fixture text')).mockResolvedValue(undefined);
  startDecisionRunner(run);
  await jest.advanceTimersByTimeAsync(BACKOFF_BASE_MS * 3);
  expect(run).toHaveBeenCalledTimes(1);
  release();
  await jest.advanceTimersByTimeAsync(BACKOFF_BASE_MS * 2);
  expect(run).toHaveBeenCalledTimes(3);
  expect(console.warn).toHaveBeenCalledWith('[Decisions] runner_failed', { stage: 'pass' });
  expect(JSON.stringify((console.warn as jest.Mock).mock.calls)).not.toContain('Private fixture text');
});

it('a full queued page cannot starve later work, and a failing producer cannot block the drain', async () => {
  const { pass, enqueue, run, gate } = fixtures();
  checking.mockResolvedValueOnce(page).mockResolvedValueOnce([due('last')]).mockRejectedValueOnce(new Error('offline'));
  retry.mockResolvedValueOnce([{ id: 'retry-me', epoch: 4 }]);
  await pass();
  await pass();
  await pass();
  expect(failed).toHaveBeenCalledTimes(3);
  expect(failed.mock.invocationCallOrder[0]).toBeLessThan(checking.mock.invocationCallOrder[0]);
  expect(checking).toHaveBeenNthCalledWith(2, 25, expect.any(Date), { listingId: '24', queuedAt: new Date(100) });
  expect(checking).toHaveBeenNthCalledWith(3, 25, expect.any(Date), undefined);
  expect(enqueue).toHaveBeenCalledTimes(26);
  expect(enqueue).toHaveBeenCalledWith('discover-check', 'l:last', 'fp-l:last-1', 'live', automatic);
  expect(run.mock.calls).toEqual(Array(3).fill([['discover-check', 25], ['picture-check', 25]]).flat());
  expect(gate.loads).toEqual([]);
  expect(retry).toHaveBeenCalledWith(expect.objectContaining({ where: { state: 'cant_verify', reasonCode: 'check_unavailable' }, take: 25 }));
  expect(recheckListing).toHaveBeenCalledWith('retry-me', undefined, { epoch: 4, reason: 'check_unavailable' });
  expect(recheckCollections).toHaveBeenCalledWith(25);
});

it('enqueues the image slot only for present, unchanged image evidence', async () => {
  const { pass, enqueue, gate } = fixtures();
  slots.mockResolvedValue([live, { slot: 'picture-check', liveRevisionId: 'image' }]);
  checking.mockResolvedValue(['image', 'text', 'replaced', 'held', 'off'].map(due));
  gate.put(subjectOf('l:image', 'Paper', { contains: ['image', 'text'] }));
  gate.put(subjectOf('l:text', 'Stone'));
  gate.put(subjectOf('l:replaced', 'Sky', { contains: ['image'], fingerprint: 'newer' }));
  gate.put(subjectOf('l:held', 'Pond', { contains: ['image'], held: true }));
  await pass();
  expect(enqueue.mock.calls.filter(([slot]) => slot === 'picture-check')).toEqual([['picture-check', 'l:image', 'fp-l:image-1', 'live', automatic]]);
});

it('a stuck picture preflight cannot block due jobs', async () => {
  jest.useFakeTimers();
  const { pass, run, gate, enqueue } = fixtures();
  slots.mockResolvedValue([live, { slot: 'picture-check', candidateRevisionId: 'image' }]);
  checking.mockResolvedValue([due('stuck')]);
  jest.spyOn(gate, 'load').mockImplementationOnce(() => new Promise(() => {}));
  const pending = pass();
  await jest.advanceTimersByTimeAsync(GATE_TIMEOUT_MS);
  await pending;
  expect(enqueue).toHaveBeenCalledTimes(1);
  expect(run).toHaveBeenCalledTimes(2);
});

it('a watching-only setting can read current and listed selections but cannot create a live job', async () => {
  const { pass, enqueue, gate } = fixtures();
  slots.mockResolvedValue([watching]);
  checking.mockResolvedValue([due('today')]);
  listed.mockResolvedValue({ items: [{ listingId: 'yesterday' }], next: null });
  gate.put(subjectOf('l:yesterday', 'Guide'));
  gate.put(subjectOf('c:first', 'Map'));
  gate.put(subjectOf('c:old', 'Old map'));
  collections.mockResolvedValueOnce(['first', 'gone']).mockResolvedValueOnce(['old']);
  await pass();
  expect(enqueue.mock.calls).toEqual(['l:today', 'c:first', 'l:yesterday', 'c:old'].map(ref => ['discover-check', ref, 'fp-' + ref + '-1', 'shadow', automatic]));
  expect(gate.rechecks.every(({ purpose }) => purpose === 'shadow')).toBe(true);
  expect(retry).not.toHaveBeenCalled();
  expect(failed).not.toHaveBeenCalled();
});

it('a public row is watched only, and public and pending pages have independent cursors', async () => {
  const { pass, enqueue, gate } = fixtures();
  slots.mockResolvedValue([{ ...live, ...watching }]);
  const next = { listingId: 'visible', listedAt: new Date(400) };
  listed.mockResolvedValueOnce({ items: [next], next });
  gate.put(subjectOf('l:visible', 'Guide'));
  gate.put(subjectOf('c:q0', 'Arcade'));
  gate.put(subjectOf('c:p0', 'Intro'));
  collections.mockResolvedValueOnce(page.map(row => 'q' + row.listingId)).mockResolvedValueOnce(page.map(row => 'p' + row.listingId));
  await pass();
  await pass();
  expect(enqueue.mock.calls.map(([, ref, , mode]) => [ref, mode])).toEqual([['c:q0', 'live'], ['c:q0', 'shadow'], ['l:visible', 'shadow'], ['c:p0', 'shadow']]);
  expect(listed).toHaveBeenNthCalledWith(2, { shelf: 'new', after: next, limit: 25 });
  expect(collections).toHaveBeenNthCalledWith(3, 25, 'q24');
  expect(collections).toHaveBeenNthCalledWith(4, 25, 'p24', 'public');
});

it('only locked, still-failed jobs without an answer reach the failure writer', async () => {
  const { engine, gate, enqueue } = fixtures();
  const row = { id: 'one', claim: 3, slot: 'discover-check', subjectRef: 'l:x', fingerprint: 'fp-l:x-1', verdict: null };
  gate.put(subjectOf('l:x', 'Paper'));
  failed.mockResolvedValue([row, { ...row, id: 'changed' }, { ...row, verdict: { kind: 'eligible' } }, { ...row, verdict: { kind: 'eligible' }, fingerprint: 'old' }]);
  const tx = { $queryRaw: jest.fn().mockResolvedValueOnce([{ revision: 'one', active: 'one' }]).mockResolvedValueOnce([]), decisionLog: { findFirst: jest.fn().mockResolvedValue(null) } };
  (prisma.$transaction as jest.Mock).mockImplementation(async (work) => work(tx));
  await consumeFailures('before', engine, gate);
  expect(failed).toHaveBeenCalledWith(expect.objectContaining({ where: { mode: 'live', status: 'failed', id: { gt: 'before' } }, take: 25 }));
  expect(tx.$queryRaw).toHaveBeenCalledTimes(2);
  expect(failSubject).toHaveBeenCalledTimes(1);
  expect(failSubject).toHaveBeenCalledWith(tx, 'l:x', row.fingerprint, 'check_unavailable');
  expect(enqueue.mock.calls).toEqual([['discover-check', 'l:x', row.fingerprint, 'live', automatic]]);
});

it('an exhausted live attempt cannot be revived by automatic polling until its epoch or revision changes', async () => {
  const world = makeWorld({ maxAttempts: 1 });
  const { engine, routes, gate } = world;
  const subject = subjectOf('l:retry', 'Guide');
  gate.put(subject);
  await world.goLive('discover-check', 'prov-a', 'original');
  routes.set('fake-a', 'original', { mode: 'fail' });
  const ask = () => engine.enqueue('discover-check', subject.subjectRef, subject.fingerprint, 'live', automatic);
  await ask();
  expect((await engine.runNext('discover-check'))?.kind).toBe('failed');
  expect((await ask()).status).toBe('deduplicated');
  await world.goLive('discover-check', 'prov-a', 'replacement');
  expect((await ask()).status).toBe('queued');
});

it.each(['missing_image', 'invalid_image', 'no_image_support', 'partial_coverage', 'coverage_incomplete'])('classifies %s only for this failure and revision', async (code) => {
  const { engine, gate } = fixtures();
  const row = { id: 'one', claim: 2, subjectRef: 'l:x', fingerprint: 'fp-l:x-1', verdict: null };
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([{ revision: 'a', active: 'a' }]),
    decisionLog: { findFirst: jest.fn().mockResolvedValue({ errorCode: null, reasonCode: code }) },
  };
  (prisma.$transaction as jest.Mock).mockImplementation(async (work) => work(tx));
  failed.mockResolvedValue([row]);
  await consumeFailures(undefined, engine, gate);
  expect(tx.decisionLog.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { jobId: row.id, revisionId: 'a' }, orderBy: { createdAt: 'desc' } }));
  expect(failSubject).toHaveBeenCalledWith(tx, row.subjectRef, row.fingerprint, 'coverage_missing');
});

it('never retries a replaced, withdrawn or previously covered version on a route change', async () => {
  const { engine, gate } = fixtures();
  const row = { id: 'one', claim: 2, subjectRef: 'l:x', fingerprint: 'fp-l:x-1', verdict: null };
  const waiting = { id: 'x', state: 'cant_verify', reasonCode: 'coverage_missing', epoch: 7 };
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([{ revision: 'a', active: 'b' }]),
    decisionLog: { findFirst: jest.fn().mockResolvedValue({ errorCode: 'invalid_image', reasonCode: 'other' }) },
    discoverListing: { findUnique: jest.fn().mockResolvedValueOnce({ ...waiting, epoch: 6 }).mockResolvedValueOnce({ ...waiting, state: 'off' })
      .mockResolvedValueOnce({ ...waiting, reasonCode: 'too_large' }).mockResolvedValueOnce(waiting) },
  };
  (prisma.$transaction as jest.Mock).mockImplementation(async (work) => work(tx));
  failed.mockResolvedValue([{ ...row, fingerprint: 'old' }, row, row, row]);
  await consumeFailures(undefined, engine, gate);
  expect(failSubject).not.toHaveBeenCalled();
  expect(recheckListing).toHaveBeenCalledTimes(1);
  expect(recheckListing).toHaveBeenCalledWith('x', undefined, { epoch: 7, reason: 'coverage_missing' });
});
