/** What the Automatic checks page says Universe fixed by itself, read from the last two days. */
import { decisionScreen } from '@/lib/decisions/screen';

const events = jest.fn();
const lines = jest.fn();
const answered = jest.fn();
jest.mock('@/lib/db', () => ({
  prisma: {
    decisionEvent: { findMany: (query: { where: { slot: string } }) => events(query.where.slot) },
    decisionLog: { count: async () => 0, findFirst: () => answered() },
    voiceDecisionLog: { count: async () => 0, findMany: () => lines() },
  },
}));
jest.mock('@/lib/meter', () => ({ getMeterSettings: async () => ({ voiceCallsPerMinute: null }) }));
jest.mock('@/lib/universe-ai', () => ({ resolveUniverseAiProvider: async () => ({ model: 'm', name: 'Main', type: 'openai', endpoint: 'https://api.deepseek.com' }) }));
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
  answered.mockResolvedValue(null);
});

const fixed = async () => (await decisionScreen(NOW)).fixed;

it('names who Universe AI really sends to, not only the label typed for it', async () => {
  expect((await decisionScreen(NOW)).standIn).toBe('Main (api.deepseek.com)');
});

it('says nothing when nothing went wrong, and nothing about one lost line', async () => {
  lines.mockResolvedValue(voice(['09:00', 'addressed'], ['09:01', 'timeout'], ['09:02', 'timeout'], ['09:03', 'not_addressed']));
  expect(await fixed()).toEqual([]);
});

it('tells when pages went to the other AI and when the model was back', async () => {
  events.mockImplementation(async (slot) => (slot === 'discover-check'
    ? [{ action: 'stood_in', evidence: { why: 'slow' }, createdAt: at('10:00') }, { action: 'stood_in', evidence: { why: 'slow' }, createdAt: at('10:20') }]
    : []));
  answered.mockResolvedValue({ createdAt: at('10:31') });
  expect(await fixed()).toEqual([{ job: 'community', why: 'slow', from: at('10:00').toISOString(), back: at('10:31').toISOString(), moved: true }]);
});

it('tells when a voice model stopped answering, and that it is not back yet', async () => {
  lines.mockResolvedValue(voice(['09:00', 'addressed'], ['09:01', 'no_answer'], ['09:02', 'timeout'], ['09:03', 'provider_error'], ['09:04', 'model_stopped']));
  expect(await fixed()).toEqual([{ job: 'voice', why: 'down', from: at('09:01').toISOString(), back: null, moved: false }]);
});

it('tells when a model got its test wrong, until a later run passed', async () => {
  events.mockImplementation(async (slot) => (slot === 'voice-check'
    ? [{ evidence: { passed: null }, createdAt: at('08:00') }, { evidence: { passed: false }, createdAt: at('08:02') }, { evidence: { passed: true }, createdAt: at('12:00') }]
    : []));
  expect(await fixed()).toEqual([{ job: 'voice', why: 'wrong', from: at('08:02').toISOString(), back: at('12:00').toISOString(), moved: false }]);
});
