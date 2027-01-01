/** What a Test writes down: only a call that worked with the key counts as the key being seen working. */
import { recordCheck, storedResult } from '@/lib/mcp/record-check';
import { noteToolWorked, reportToolSignIn } from '@/lib/tool-signin';
import type { CheckedResult } from '@/lib/mcp/check-app';

import { prisma } from '@/lib/db';
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@/lib/db', () => ({ prisma: {} }));
jest.mock('@/lib/tool-signin', () => ({ noteToolWorked: jest.fn(), reportToolSignIn: jest.fn() }));

const at = new Date('2026-12-25T10:00:00Z');
const match = { server: { id: 's1', botId: 'b1', authConfig: 'encrypted:first' }, connectionId: null, connection: {} };
const result = (check: CheckedResult['check'], proof?: CheckedResult['proof']) => ({ success: true, toolCount: 1, toolNames: ['a'], check, proof }) as CheckedResult;

beforeEach(() => jest.clearAllMocks());

it('writes a call that worked as the key working', async () => {
  await recordCheck('b1', 's1', result('accepted', 'call'), at, match);
  expect(noteToolWorked).toHaveBeenCalledWith('b1', 's1', at, undefined, true, match);
  expect(reportToolSignIn).not.toHaveBeenCalled();
});

it('writes a list that needed the key as no more than a list', async () => {
  await recordCheck('b1', 's1', result('accepted', 'list'), at, match);
  expect(noteToolWorked).not.toHaveBeenCalled();
  expect(reportToolSignIn).toHaveBeenCalledWith('b1', 's1', { state: 'ok', at, acceptedTest: true, match });
});

it('ends "didn’t answer" when the app answered with an error of its own, and not when it was only down', async () => {
  const updateMany = jest.fn();
  Object.assign(prisma, { botMcpServer: { updateMany } });
  const failed = (status: number | undefined, error: string) => ({ success: false, toolCount: 0, toolNames: [], status, error }) as CheckedResult;
  await recordCheck('b1', 's1', failed(400, 'HTTP 400: Bad Request'), at, match);
  expect(updateMany).toHaveBeenCalledWith({ where: { ...match.server, noAnswerAt: { lte: at } }, data: { noAnswerAt: null } });
  updateMany.mockClear();
  await recordCheck('b1', 's1', failed(503, 'HTTP 503: Service Unavailable'), at, match);
  await recordCheck('b1', 's1', failed(undefined, 'Connection failed'), at, match);
  expect(updateMany).not.toHaveBeenCalled();
});

it('clears silence only for the tested connection revision', async () => {
  const updateMany = jest.fn();
  Object.assign(prisma, { appConnection: { updateMany } });
  const connection = { id: 'c1', authConfig: 'encrypted:original' };
  await recordCheck('b1', 's1', result('unchecked'), at, { ...match, connectionId: 'c1', connection });
  expect(updateMany).toHaveBeenCalledWith({ where: { ...connection, noAnswerAt: { lte: at } }, data: { noAnswerAt: null } });
  expect(reportToolSignIn).not.toHaveBeenCalled();
  expect(noteToolWorked).not.toHaveBeenCalled();
});

it('keeps what was judged of a busy answer, a "no" included', () => {
  const answer = { success: false, toolCount: 0, toolNames: [], status: 503, error: 'HTTP 503' } as CheckedResult;
  expect(storedResult({ ...answer, downOnly: false })).toHaveProperty('downOnly', false);
  expect(storedResult({ ...answer, downOnly: true })).toHaveProperty('downOnly', true);
  expect(storedResult(answer)).not.toHaveProperty('downOnly');
});
