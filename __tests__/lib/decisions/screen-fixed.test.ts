/** What the Automatic checks page says Universe fixed by itself, read from the last two days. */
import { decisionScreen } from '@/lib/decisions/screen';

const events = jest.fn();
const lines = jest.fn();
const pages = jest.fn();
jest.mock('@/lib/db', () => ({
  prisma: {
    decisionEvent: { findMany: (query: { where: { slot: string } }) => events(query.where.slot) },
    decisionLog: { count: async () => 0, findMany: () => pages() },
    voiceDecisionLog: { count: async () => 0, findMany: () => lines() },
  },
}));
jest.mock('@/lib/meter', () => ({ getMeterSettings: async () => ({ voiceCallsPerMinute: null }) }));
jest.mock('@/lib/decisions/connections', () => ({ listConnections: async () => [], targetOf: async () => null }));
jest.mock('@/lib/decisions/index', () => ({ decisionConfig: { views: async () => [] } }));
jest.mock('@/lib/decisions/setup', () => ({ ceilingOf: () => null }));

const NOW = new Date('2026-12-25T15:00:00Z');
const at = (time: string) => new Date(`2026-12-25T${time}:00Z`);
/** Voice log rows, newest first, as the query returns them. */
const voice = (...rows: Array<[string, string]>) => rows.map(([time, reason]) => ({ createdAt: at(time), reason })).reverse();

beforeEach(() => {
  events.mockResolvedValue([]);
  lines.mockResolvedValue([]);
  pages.mockResolvedValue([]);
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
