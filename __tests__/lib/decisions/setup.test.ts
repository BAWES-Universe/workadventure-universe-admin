import { addConnection, routeFor, targetOf, testKey } from '@/lib/decisions/connections';
import { decisionConfig } from '@/lib/decisions';
import { addAndTry, ceilingOf, tryConnection, promoteTried } from '@/lib/decisions/setup';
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
const tried = { id: 'rev', validation: { passed: true, tests: [], score: null, measuredUsage: { costMicros: 3 } } };
const passedIn = () => config.validate.mock.calls.map(([slot]) => slot);

beforeEach(() => {
  jest.clearAllMocks();
  (routeFor as jest.Mock).mockResolvedValue({ ...route, lines: 10 });
  (targetOf as jest.Mock).mockImplementation(async (id: string) => target(id));
  (testKey as jest.Mock).mockResolvedValue({ works: true, right: 2, total: 2, problem: 'none', proof: 'p', costMicros: 4 });
  (addConnection as jest.Mock).mockResolvedValue('conn-1');
  config.save.mockResolvedValue({ id: 'rev' });
  config.validate.mockResolvedValue(tried);
});

describe('the most a test can cost', () => {
  it('is nothing to compute for pictures on a model that cannot read them, and more than zero otherwise', () => {
    for (const slot of ['discover-check', 'picture-check', 'voice-check'] as const) expect(ceilingOf(route as never, slot)).toBeGreaterThan(0);
    expect(ceilingOf({ ...route, image: false } as never, 'picture-check')).toBeNull();
  });
});

describe('Add and test', () => {
  it('adds nothing when the two made-up lines are not right, and still books what they cost', async () => {
    (testKey as jest.Mock).mockResolvedValue({ works: false, right: 1, total: 2, problem: 'wrong_answer', proof: null, costMicros: 4 });
    expect(await addAndTry(body, 'admin-1')).toMatchObject({ added: false });
    expect(addConnection).not.toHaveBeenCalled();
    expect(recordMeterEvent).toHaveBeenCalledWith(expect.objectContaining({ costMicros: 4, route: 'decision-model-add' }));
  });

  it('tries both jobs with nothing to type, and no pictures: they are not checked', async () => {
    const result = await addAndTry(body, 'admin-1');
    expect(result).toMatchObject({ added: true, connectionId: 'conn-1' });
    expect(passedIn()).toEqual(['discover-check', 'voice-check']);
    expect(config.promote).not.toHaveBeenCalled();
  });

});

describe('Try and Use', () => {
  it('asks the second model only for community pages', async () => {
    await tryConnection({ connectionId: 'a', secondId: 'b', jobs: ['community', 'voice'] }, 'admin-1');
    expect(config.save.mock.calls.map(([slot, saved]) => [slot, saved.providerId, saved.fallback?.providerId ?? null])).toEqual([
      ['discover-check', 'a', 'b'], ['voice-check', 'a', null],
    ]);
  });

  it('refuses a removed model before anything is saved', async () => {
    (targetOf as jest.Mock).mockResolvedValue(null);
    await expect(tryConnection({ connectionId: 'a', jobs: ['voice'] }, 'admin-1')).rejects.toMatchObject({ code: 'provider_not_allowed' });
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
