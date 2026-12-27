import { db, fakePrisma } from '../helpers/bot-actions-db';
import { createRequest, readRequest, decide, claim, finishAttempt, sweepWorkActions, type CreateRequestInput } from '@/lib/bot-actions';
import { workCardCommand } from '@/lib/brick-work-cards';
import { privatePeers } from '@/lib/brick-work-access';
import { getBrickLimits } from '@/lib/bot-limits';

jest.mock('@/lib/db', () => ({ prisma: jest.requireActual('../helpers/bot-actions-db').fakePrisma }));
jest.mock('@/lib/brick-work-access', () => ({
  privatePeers: jest.fn(() => true), privateStarter: async () => true,
  workOwner: async () => ({ id: 'owner', uuid: 'test-user', matrixUserId: '@user:test' }),
}));
jest.mock('@/lib/bot-limits', () => ({ getBrickLimits: jest.fn(async () => ({ scheduledCardWait: 10 })) }));
jest.mock('@/lib/reply-limits', () => ({}));
jest.mock('@/lib/brick-items', () => ({}));
jest.mock('@sentry/nextjs', () => ({ captureMessage: jest.fn() }));

const id = 'edf52900-f36f-4020-906d-3916b4a014ca';
const now = new Date('2026-12-10T16:35:00Z');
const later = new Date('2026-12-11T16:35:00Z');
const start = 'starting';
const roomId = '!original:test';
const userId = 'test-user';
const proof = { claim: 'live-proof', roomId, toId: 'asked' };
const args: CreateRequestInput = {
  proposalKey: 'request', conversationKey: `work:${id}`, requesterKey: userId, work: proof, connectionRef: 'notes',
  toolName: 'create_note', heading: 'makesNew', arguments: { title: 'Test note' }, policyRevision: 4, toolFingerprint: 'fp',
};
const propose = (extra: Partial<CreateRequestInput> = {}) => createRequest(start, { ...args, ...extra }, now);
const approve = (action: string) => decide(start, action, { actorKey: userId, decision: 'approve', revision: 1 }, now);
const stop = () => workCardCommand({ op: 'stop', fromId: start, userId, roomId, id });
const take = (action: string) => claim(start, action, {}, now);
function fresh() {
  return { id, fromId: start, toId: proof.toId, userId, roomId, ownerId: 'owner', status: 'claimed',
    claim: proof.claim, leaseUntil: later, attempts: 1, toRoute: { provider: 'test' }, matrixUserId: '@user:test',
    pairKey: 'pair', effects: [] as string[], reason: null };
}
let card = fresh();

beforeEach(() => {
  process.env.ENCRYPTION_KEY = 'cd'.repeat(32);
  db.reset();
  card = fresh();
  jest.mocked(privatePeers).mockResolvedValue({ fromId: start, toId: proof.toId, toName: 'Test' });
  fakePrisma.$queryRaw = async () => card.status === 'waiting' ? [{ id, fromId: start }] : [];
  fakePrisma.user.findUnique = async () => ({ uuid: userId, matrixChatId: card.matrixUserId, isGuest: false });
  fakePrisma.brickWorkCard = {
    findUnique: async ({ where }: { where: { id: string } }) => where.id === id ? { ...card } : null,
    update: async ({ data }: { data: object }) => Object.assign(card, data),
  };
});

describe('work approvals', () => {
  it.each([
    { work: undefined }, { work: { ...proof, claim: 'old' } }, { work: { ...proof, roomId: '!other:test' } },
    { work: { ...proof, toId: 'other' } }, { requesterKey: 'visitor' }, { conversationKey: 'dm:other' },
    { rememberScope: { fixed: {}, varies: [] } }, { connectionRef: null },
  ])('rejects an unbound or reusable grant before saving %#', async (extra) => {
    await expect(propose(extra)).rejects.toMatchObject({ status: 404 });
    expect(db.requests).toHaveLength(0);
    expect(card.status).toBe('claimed');
  });

  it('binds the original Brick and disallows another effect after resuming', async () => {
    await expect(createRequest('other', args, now)).rejects.toMatchObject({ status: 404 });
    card.effects = ['done'];
    await expect(propose()).rejects.toMatchObject({ status: 404 });
  });

  it('gives the saved card again when the answer to saving it was lost, and no second one for other content', async () => {
    const { action } = await propose();
    const again = await propose({ proposalKey: 'sent-again' });
    expect(again).toMatchObject({ created: false, action: { id: action.id, work: action.work } });
    await expect(propose({ arguments: { title: 'Another note' } })).rejects.toMatchObject({ status: 409 });
    await expect(propose({ toolName: 'delete_note' })).rejects.toMatchObject({ status: 409 });
    await expect(createRequest('other', args, now)).rejects.toMatchObject({ status: 404 });
    expect(db.requests).toHaveLength(1);
    expect(card.status).toBe('waiting');
  });

  it('goes on after a step that was confirmed afterwards', async () => {
    const { action } = await propose();
    await approve(action.id);
    db.requests[0].status = 'done';
    await sweepWorkActions(fakePrisma, now);
    expect(card).toMatchObject({ status: 'queued', effects: ['done'] });
  });

  it('saves no card for a run whose time ran out while the request was being checked', async () => {
    jest.useFakeTimers().setSystemTime(now);
    card.leaseUntil = new Date(now.getTime() + 1000);
    jest.mocked(getBrickLimits).mockImplementationOnce(async () => {
      jest.setSystemTime(now.getTime() + 2000);
      return { scheduledCardWait: 10 } as Awaited<ReturnType<typeof getBrickLimits>>;
    });
    try {
      await expect(createRequest(start, args)).rejects.toMatchObject({ status: 404 });
    } finally {
      jest.useRealTimers();
    }
    expect(db.requests).toHaveLength(0);
    expect(card).toMatchObject({ status: 'ended', reason: 'dead_run' });
  });

  it.each(['tap', 'claim', 'finish', 'read'])('counts a deadline that passed while the %s waited for the job', async (step) => {
    jest.useFakeTimers().setSystemTime(now);
    try {
      const { action } = await propose();
      let attemptId = '';
      if (step === 'claim' || step === 'finish') await approve(action.id);
      if (step === 'finish') {
        const taken = await take(action.id);
        if (!taken.claimed) throw Error('No claim');
        attemptId = taken.attemptId;
      }
      // The lock is held by someone else until after every deadline
      jest.mocked(privatePeers).mockImplementationOnce(async () => {
        jest.setSystemTime(later);
        return { fromId: start, toId: proof.toId, toName: 'Test' };
      });
      if (step === 'tap') {
        expect((await decide(start, action.id, { actorKey: userId, decision: 'approve', revision: 1 })).outcome).toBe('expired');
      }
      if (step === 'claim') expect(await claim(start, action.id)).toMatchObject({ claimed: false, reason: 'stale' });
      if (step === 'finish') {
        await finishAttempt(start, action.id, { attemptId, outcome: 'succeeded' });
        expect(db.requests[0].status).toBe('running');
      }
      if (step === 'read') expect((await readRequest(start, action.id)).status).toBe('closed');
    } finally {
      jest.useRealTimers();
    }
  });

  it('parks the run, never grants more, allows one dispatcher and resumes once after the saved action', async () => {
    const { action } = await propose();
    expect(action.work).toEqual({ roomId, toId: proof.toId, matrixUserId: card.matrixUserId });
    expect(card.status).toBe('waiting');
    expect(JSON.stringify(db.requests)).not.toContain(proof.claim);
    await expect(decide(start, action.id, { actorKey: userId, revision: 1, decision: 'approveAndRemember' }, now)).rejects.toMatchObject({ status: 400 });
    expect(db.grants).toHaveLength(0);
    await approve(action.id);
    const results = await Promise.all([take(action.id), take(action.id)]);
    expect(results.filter(result => result.claimed)).toHaveLength(1);
    const first = results.find(result => result.claimed)!;
    expect((await readRequest(start, action.id, now)).work).toEqual(action.work);
    const finish = () => finishAttempt(start, action.id, { attemptId: first.attemptId, outcome: 'succeeded' }, now);
    await finish();
    await expect(finish()).rejects.toMatchObject({ status: 409 });
    expect(card).toMatchObject({ status: 'queued', effects: ['done'] });
    expect((await take(action.id)).claimed).toBe(false);
  });

  it.each(['before', 'after'])('Stop %s permission cancels the approval and blocks replay', async when => {
    const { action } = await propose();
    if (when === 'after') await approve(action.id);
    await stop();
    expect(card.status).toBe('stopped');
    expect(db.requests[0].status).toBe('closed');
    expect((await approve(action.id)).outcome).toBe('already_decided');
    expect((await take(action.id)).claimed).toBe(false);
    await expect(readRequest(start, action.id, now)).rejects.toMatchObject({ status: 404 });
  });

  it.each(['tap', 'claim', 'dispatch'])('revalidates both private Bricks at %s', async when => {
    const { action } = await propose();
    if (when !== 'tap') await approve(action.id);
    if (when === 'dispatch') await take(action.id);
    jest.mocked(privatePeers).mockResolvedValue(null);
    if (when === 'tap') expect((await approve(action.id)).outcome).toBe('already_decided');
    if (when === 'claim') expect((await take(action.id)).claimed).toBe(false);
    if (when === 'dispatch') await expect(readRequest(start, action.id, now)).rejects.toMatchObject({ status: 404 });
    expect(card).toMatchObject({ status: 'ended', reason: 'access' });
  });

  it('keeps the in-flight warning on Stop and does not resume on late delivery', async () => {
    const { action } = await propose();
    await approve(action.id);
    const claimed = await take(action.id);
    if (!claimed.claimed) throw Error('No claim');
    await stop();
    await finishAttempt(start, action.id, { attemptId: claimed.attemptId, outcome: 'succeeded' }, now);
    expect(card).toMatchObject({ status: 'stopped', effects: ['uncertain'] });
    expect(db.requests[0].status).not.toBe('done');
  });

  it.each(['waiting', 'approved', 'running'])('settles a stranded %s action, never tries it again', async stage => {
    const { action } = await propose();
    if (stage !== 'waiting') await approve(action.id);
    if (stage === 'running') await take(action.id);
    await sweepWorkActions(fakePrisma, now);
    expect(card.status).toBe('waiting');
    await sweepWorkActions(fakePrisma, later);
    expect(card).toMatchObject({ status: 'ended', reason: stage === 'running' ? 'uncertain' : 'failed' });
    expect((await take(action.id)).claimed).toBe(false);
  });
});
