import { addConnection, routeFor, targetOf, testKey } from '@/lib/decisions/connections';
import { decisionConfig } from '@/lib/decisions';
import { TestTooDear, addAndTry, ceilingOf, tryConnection, promoteTried } from '@/lib/decisions/setup';
import { recordMeterEvent } from '@/lib/meter';

jest.mock('@/lib/meter', () => ({ recordMeterEvent: jest.fn(async () => undefined) }));
jest.mock('@/lib/decisions/connections', () => ({
  ...jest.requireActual('@/lib/decisions/connections'),
  addConnection: jest.fn(), routeFor: jest.fn(), targetOf: jest.fn(), testKey: jest.fn(),
}));
jest.mock('@/lib/decisions', () => ({ decisionConfig: { save: jest.fn(), validate: jest.fn(), promote: jest.fn() } }));
const liveOf: Record<string, string> = {};
jest.mock('@/lib/decisions/store-prisma', () => ({ prismaDecisionStore: { getSlot: jest.fn(async (slot: string) => ({ liveRevisionId: liveOf[slot] ?? null })) } }));

const config = decisionConfig as unknown as Record<'save' | 'validate' | 'promote', jest.Mock>;
const route = { company: 'perplexity', url: 'https://api.perplexity.ai/v1/decisions', model: 'pplx-decider-v1.3', inPerM: 0.02, outPerM: 0, image: true };
const target = (id: string, extra: Record<string, unknown> = {}) => ({ ...route, id, protocol: 'decision', ...extra });
const body = { company: 'perplexity' as const, key: 'pplx-made-up-key', model: 'pplx-decider-v1.3' };
const tried = (costMicros: number | null, passed = true) => ({ id: 'rev', validation: { passed, tests: passed ? [] : [{ ok: false, code: 'wrong_answer' }], score: null, measuredUsage: { costMicros } } });
const passedIn = () => config.validate.mock.calls.map(([slot, , , amount]) => [slot, amount]);

beforeEach(() => {
  jest.clearAllMocks();
  (routeFor as jest.Mock).mockResolvedValue({ ...route, lines: 10 });
  (targetOf as jest.Mock).mockImplementation(async (id: string) => target(id));
  (testKey as jest.Mock).mockResolvedValue({ works: true, right: 2, total: 2, problem: 'none', proof: 'p', costMicros: 4 });
  (addConnection as jest.Mock).mockResolvedValue('conn-1');
  config.save.mockResolvedValue({ id: 'rev' });
  config.validate.mockResolvedValue(tried(3));
});

describe('the most a test can cost', () => {
  it('is nothing to compute for pictures on a model that cannot read them, and more than zero otherwise', () => {
    for (const slot of ['discover-check', 'picture-check', 'voice-check'] as const) expect(ceilingOf(route as never, slot)).toBeGreaterThan(0);
    expect(ceilingOf({ ...route, image: false } as never, 'picture-check')).toBeNull();
  });
});

describe('Add and test', () => {
  it('sends nothing without a typed amount that covers the whole test', async () => {
    await expect(addAndTry(body, '', 'admin-1')).rejects.toMatchObject({ code: 'spending_limit_required' });
    const tooDear = await addAndTry(body, '0.000001', 'admin-1').catch((error) => error);
    expect(tooDear).toBeInstanceOf(TestTooDear);
    expect(tooDear.atMostMicros).toBeGreaterThan(1);
    expect(testKey).not.toHaveBeenCalled();
    expect(addConnection).not.toHaveBeenCalled();
  });

  it('adds nothing when the two made-up lines are not right, and still books what they cost', async () => {
    (testKey as jest.Mock).mockResolvedValue({ works: false, right: 1, total: 2, problem: 'wrong_answer', proof: null, costMicros: 4 });
    expect(await addAndTry(body, '10', 'admin-1')).toMatchObject({ added: false });
    expect(addConnection).not.toHaveBeenCalled();
    expect(recordMeterEvent).toHaveBeenCalledWith(expect.objectContaining({ costMicros: 4, route: 'decision-model-add' }));
  });

  it('tries both jobs within what is left of the one amount', async () => {
    const result = await addAndTry(body, '10', 'admin-1');
    expect(result).toMatchObject({ added: true, connectionId: 'conn-1' });
    expect(passedIn()).toEqual([['discover-check', '9.999996'], ['picture-check', '9.999993'], ['voice-check', '9.999990']]);
    expect(config.promote).not.toHaveBeenCalled();
  });

  it('stops testing when a charge is not known, since it could have been all of it', async () => {
    config.validate.mockResolvedValueOnce(tried(null));
    const result = await addAndTry(body, '10', 'admin-1');
    expect(config.validate).toHaveBeenCalledTimes(1);
    expect(result.added && result.tests.map((test) => test.problem)).toEqual([null, 'spending_limit_reached', 'spending_limit_reached']);
  });

  it('never tries pictures on a model that cannot read them', async () => {
    (routeFor as jest.Mock).mockResolvedValue({ ...route, image: false, lines: 10 });
    (targetOf as jest.Mock).mockResolvedValue(target('conn-1', { image: false }));
    const result = await addAndTry(body, '10', 'admin-1');
    expect(passedIn().map(([slot]) => slot)).toEqual(['discover-check', 'voice-check']);
    expect(result.added && result.tests.find((test) => test.slot === 'picture-check')).toMatchObject({ passed: false, problem: 'no_image_support', revisionId: null });
  });
});

describe('Try and Use', () => {
  it('asks the second model only for community pages', async () => {
    await tryConnection({ connectionId: 'a', secondId: 'b', jobs: ['community', 'voice'], spendingLimit: '10' }, 'admin-1');
    expect(config.save.mock.calls.map(([slot, saved]) => [slot, saved.providerId, saved.fallback?.providerId ?? null])).toEqual([
      ['discover-check', 'a', 'b'], ['picture-check', 'a', 'b'], ['voice-check', 'a', null],
    ]);
  });

  it('refuses a removed model, and an amount too small for both, before anything is saved', async () => {
    await expect(tryConnection({ connectionId: 'a', jobs: ['voice'], spendingLimit: '0.000001' }, 'admin-1')).rejects.toBeInstanceOf(TestTooDear);
    (targetOf as jest.Mock).mockResolvedValue(null);
    await expect(tryConnection({ connectionId: 'a', jobs: ['voice'], spendingLimit: '10' }, 'admin-1')).rejects.toMatchObject({ code: 'provider_not_allowed' });
    expect(config.save).not.toHaveBeenCalled();
  });

  it('promotes exactly the versions the screen showed', async () => {
    await promoteTried({ revisions: [{ slot: 'discover-check', revisionId: 'r1' }, { slot: 'picture-check', revisionId: 'r2' }] }, 'admin-1');
    expect(config.promote.mock.calls).toEqual([['discover-check', '', 'admin-1', 'r1'], ['picture-check', '', 'admin-1', 'r2']]);
  });

  it('can be pressed again after the second of two checks failed: what is already in use is left alone', async () => {
    liveOf['discover-check'] = 'r1';
    await promoteTried({ revisions: [{ slot: 'discover-check', revisionId: 'r1' }, { slot: 'picture-check', revisionId: 'r2' }] }, 'admin-1');
    expect(config.promote.mock.calls).toEqual([['picture-check', '', 'admin-1', 'r2']]);
    delete liveOf['discover-check'];
  });
});
