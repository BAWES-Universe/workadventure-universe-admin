/** What the Automatic checks page says is resting now, and what Universe fixed by itself in the last two days. */
import { decisionScreen } from '@/lib/decisions/screen';

const events = jest.fn();
const lines = jest.fn();
const pages = jest.fn();
const views = jest.fn();
const selfTest = jest.fn();
const overcharged = jest.fn();
type Query = { take?: number; where: { revisionId?: string; createdAt?: unknown; reason?: { in: string[] } } };
const asked: Query[] = [];
jest.mock('@/lib/db', () => ({
  prisma: {
    decisionEvent: { findMany: (query: { where: { slot: string } }) => events(query.where.slot) },
    decisionLog: { count: async () => 0, findMany: async (query: Query) => { asked.push(query); return (await pages()).slice(0, query.take); } },
    voiceDecisionLog: {
      count: async () => 0,
      findMany: async (query: Query) => {
        asked.push(query);
        const rows: Array<{ reason: string }> = await lines();
        return rows.filter((row) => !query.where.reason || query.where.reason.in.includes(row.reason)).slice(0, query.take);
      },
    },
  },
}));
jest.mock('@/lib/meter', () => ({ getMeterSettings: async () => ({ voiceCallsPerMinute: null }) }));
jest.mock('@/lib/decisions/connections', () => ({ listConnections: async () => [], targetOf: async () => null }));
jest.mock('@/lib/decisions/index', () => ({ decisionConfig: { views: () => views() } }));
jest.mock('@/lib/decisions/store-prisma', () => ({ prismaDecisionStore: { isOvercharged: (id: string) => overcharged(id), lastSelfTest: (slot: string) => selfTest(slot) } }));
jest.mock('@/lib/decisions/setup', () => ({ ceilingOf: () => null }));

const NOW = new Date('2026-12-25T15:00:00Z');
const at = (time: string) => new Date(`2026-12-25T${time}:00Z`);
/** Voice log rows, newest first, as the query returns them. */
const voice = (...rows: Array<[string, string]>) => rows.map(([time, reason]) => ({ createdAt: at(time), reason })).reverse();

beforeEach(() => {
  events.mockResolvedValue([]);
  lines.mockResolvedValue([]);
  pages.mockResolvedValue([]);
  views.mockResolvedValue(['discover-check', 'voice-check'].map((slot) => ({ slot, live: { id: `${slot}-live`, providerId: 'conn' } })));
  selfTest.mockResolvedValue(null);
  overcharged.mockResolvedValue(false);
  asked.length = 0;
});

const fixed = async () => (await decisionScreen(NOW)).fixed;

it('says nothing when nothing went wrong, and nothing about one lost line', async () => {
  lines.mockResolvedValue(voice(['09:00', 'addressed'], ['09:01', 'timeout'], ['09:02', 'timeout'], ['09:03', 'not_addressed']));
  expect(await fixed()).toEqual([]);
});

it('tells when pages waited for a model that was not answering, and when it was back', async () => {
  const page = (time: string, errorCode: string | null) => ({ provider: 'fake-a', errorCode, createdAt: at(time) });
  // Newest first, as the query returns them. Universe's own holds say nothing about the model
  pages.mockResolvedValue([page('10:31', null), page('10:21', 'spending_unavailable'), page('10:20', 'timeout'), page('10:10', 'timeout'), page('10:00', 'timeout'), page('09:00', null)]);
  expect(await fixed()).toEqual([{ job: 'community', why: 'slow', from: at('10:00').toISOString(), back: at('10:31').toISOString() }]);
});

it('tells when a voice model stopped answering, and that it is not back yet', async () => {
  lines.mockResolvedValue(voice(['09:00', 'addressed'], ['09:01', 'no_answer'], ['09:02', 'timeout'], ['09:03', 'provider_error'], ['09:04', 'model_stopped']));
  expect(await fixed()).toEqual([{ job: 'voice', why: 'down', from: at('09:01').toISOString(), back: null }]);
});

it('tells when a model got its test wrong, until a later run passed', async () => {
  events.mockImplementation(async (slot) => (slot === 'voice-check'
    ? [{ evidence: { passed: null }, createdAt: at('08:00') }, { evidence: { passed: false }, createdAt: at('08:02') }, { evidence: { passed: true }, createdAt: at('12:00') }]
    : []));
  expect(await fixed()).toEqual([{ job: 'voice', why: 'wrong', from: at('08:02').toISOString(), back: at('12:00').toISOString() }]);
});

const resting = async () => (await decisionScreen(NOW)).resting;
const failures = (reason: string) => voice(['09:00', 'addressed'], ['09:01', reason], ['09:02', reason], ['09:03', reason]);

it('is resting after three lines in a row got no answer, and asks nothing of anyone', async () => {
  lines.mockResolvedValue(failures('timeout'));
  expect(await resting()).toEqual({ voice: { problem: null } });
  // Read for the model in use, however long ago it was last asked
  const last = asked.find((query) => query.where.revisionId === 'voice-check-live')!;
  expect(last.where.createdAt).toBeUndefined();
});

it('is not resting once it answers again, or after it got its test right since', async () => {
  lines.mockResolvedValue(voice(['09:01', 'timeout'], ['09:02', 'timeout'], ['09:03', 'timeout'], ['09:04', 'not_addressed']));
  expect(await resting()).toEqual({});
  lines.mockResolvedValue(failures('timeout'));
  selfTest.mockImplementation(async (slot) => (slot === 'voice-check' ? { passed: true, finished: true, doubt: false, at: at('10:00') } : null));
  const after = await decisionScreen(NOW);
  expect(after.resting).toEqual({});
  // Nothing says it is being fixed when it is not resting
  expect(after.fixed).toEqual([]);
});

it('names what only the super admin can put right, and does not say it is being fixed by itself', async () => {
  lines.mockResolvedValue(failures('key_refused'));
  const page = (time: string) => ({ provider: 'fake-a', errorCode: 'provider_http_402', createdAt: at(time) });
  pages.mockResolvedValue([page('09:03'), page('09:02'), page('09:01')]);
  const screen = await decisionScreen(NOW);
  expect(screen.resting).toEqual({ community: { problem: 'provider_http_402' }, voice: { problem: 'key_refused' } });
  expect(screen.fixed).toEqual([]);
});

it('is resting while its made-up test is wrong, and while the model is left alone for charging too much', async () => {
  selfTest.mockImplementation(async (slot) => (slot === 'discover-check' ? { passed: false, finished: true, doubt: false, at: at('10:00') } : null));
  expect(await resting()).toEqual({ community: { problem: null } });
  overcharged.mockResolvedValue(true);
  expect(await resting()).toEqual({ community: { problem: 'overcharged' }, voice: { problem: 'overcharged' } });
});

it('says nothing is resting before a model is in use', async () => {
  views.mockResolvedValue([]);
  lines.mockResolvedValue(failures('timeout'));
  expect(await resting()).toEqual({});
});
