/**
 * The report of one of our own failures (lib/report-failure.ts): what leaves for Sentry is the place, a code and our own frames,
 * never the error's words or anything the SDK collected around it.
 */
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
import * as Sentry from '@sentry/nextjs';
import { failureCode, keepAllowlisted, reportFailure } from '@/lib/report-failure';

const capture = Sentry.captureException as jest.Mock;
beforeEach(() => capture.mockReset());

const everything = () => {
  const [sent, context] = capture.mock.calls[0];
  return { sent: sent as Error, context, all: `${sent.name} ${sent.message} ${sent.stack} ${JSON.stringify(context)}` };
};

it('sends the place, a code and our frames, and none of the error’s words', () => {
  const error = Object.assign(new Error('key sk-live-123 refused for sara@example.com\n    at home (secret:1:1)'), { code: 'P2002' });
  reportFailure('api/test', 'Could not save', error);
  const { sent, context, all } = everything();
  expect(sent.message).toBe('api/test: Could not save (P2002)');
  expect(context.tags).toEqual({ area: 'api/test', step: 'Could not save', code: 'P2002', report: 'allowlisted' });
  expect(sent.stack).toContain('report-failure.test');
  expect(all).not.toMatch(/sk-live|sara@example|secret:1:1/);
});

it('sends no stack at all when there is none of ours to send', () => {
  reportFailure('api/test', 'Nothing was thrown');
  expect(everything().sent.stack).toBe('OurFailure: api/test: Nothing was thrown (no_error_object)');
});

it('holds repeats back for ten minutes and counts them on the next one', () => {
  const now = jest.spyOn(Date, 'now').mockReturnValue(1_000);
  for (let i = 0; i < 4; i++) reportFailure('api/test', 'Again', new TypeError('x'));
  expect(capture).toHaveBeenCalledTimes(1);
  now.mockReturnValue(1_000 + 10 * 60_000);
  reportFailure('api/test', 'Again', new TypeError('x'));
  expect(capture.mock.calls[1][1].extra).toEqual({ heldSinceLast: 3 });
  now.mockRestore();
});

it('leaves out a sign-in that was turned away', () => {
  reportFailure('api/test', 'Refused', new Error('Unauthorized: Invalid service token'));
  expect(capture).not.toHaveBeenCalled();
});

it('never throws, whatever it is given or however Sentry fails', () => {
  capture.mockImplementation(() => {
    throw new Error('down');
  });
  expect(() => reportFailure('api/test', 'Down', 'a string')).not.toThrow();
  expect(() => reportFailure('api/test', 'Nothing')).not.toThrow();
});

it('takes a code from the error, its status or its class, and nothing that looks like words', () => {
  expect(failureCode({ code: 'ECONNREFUSED' })).toBe('ECONNREFUSED');
  expect(failureCode({ status: 503 })).toBe('http_503');
  expect(failureCode({ code: 'the key was sk-1', name: 'RangeError' })).toBe('RangeError');
  expect(failureCode('boom')).toBe('no_error_object');
});

/** All that a report with these tags leaves with, when it was handed in with nothing else worth keeping. */
const rebuilt = (area = 'unknown', heldSinceLast = 0, contexts = {}) => ({
  level: 'error',
  fingerprint: ['our-failure', area, 'unknown', 'unknown'],
  tags: { area, step: 'unknown', code: 'unknown', report: 'allowlisted' },
  extra: { heldSinceLast },
  contexts,
  exception: { values: [{ type: 'OurFailure', value: `${area}: unknown (unknown)`, mechanism: { type: 'generic', handled: true } }] },
});

it('drops what the SDK collected around one of these reports, and leaves every other event alone', () => {
  const report = { tags: { report: 'allowlisted' }, breadcrumbs: [{ message: 'chat text' }], request: { data: 'a key' }, user: { email: 'a@b.c' }, extra: { heldSinceLast: 2, other: 'x' }, contexts: { runtime: { name: 'node' }, nextjs: { request_path: '/x' } } };
  expect(keepAllowlisted(report)).toEqual(rebuilt('unknown', 2, { runtime: { name: 'node' } }));
  const other = { breadcrumbs: [1], request: { url: '/x' } };
  expect(keepAllowlisted(other)).toEqual({ breadcrumbs: [1], request: { url: '/x' } });
});

it('removes what a request put on the event: its address, who asked and their room', () => {
  const event = { tags: { report: 'allowlisted', area: 'a', userUuid: 'sara@example.com' }, transaction: 'GET /user/sara@example.com', server_name: 'host' };
  expect(keepAllowlisted(event)).toEqual(rebuilt('a'));
});

it('takes no frame from a message changed after the stack was read, and no key as a code', () => {
  const error = new Error('refused\n    at sara@example.com (secret.js:1:1)\n    at /home/sara@example.com/secret.js:1:1');
  expect(error.stack).toContain('secret.js:1:1');
  error.message = 'refused';
  reportFailure('api/test', 'Frames', error);
  expect(everything().sent.stack).not.toMatch(/secret|sara/);
  expect(failureCode({ code: 'sk-live-abc123', name: 'Error' })).toBe('Error');
  expect(failureCode({ code: 'ERR_BAD_REQUEST', response: { status: 404 } })).toBe('http_404');
  expect(failureCode({ name: 'Agent37Unreached' })).toBe('Agent37Unreached');
  expect(failureCode({ code: '42P01' })).toBe('42P01');
  expect(failureCode({ code: 'hunter', name: 'Error' })).toBe('Error');
  expect(failureCode({ code: 'forbidden' })).toBe('forbidden');
  expect(failureCode({ code: 'not_found' })).toBe('not_found');
});

it('keeps the place of a frame and nothing else, and no frame of a dependency', () => {
  const error = new Error('x');
  error.stack = [
    'Error: x',
    `    at Object.sara@example.com [as run] (${process.cwd()}/.next/server/chunks/[root-of-the-server]__0a~1._.js:3:14)`,
    `    at handler (${process.cwd()}/node_modules/next/dist/server.js:1:1)`,
    '    at /chat/sara-lives-at-12-main-street-0551234567.js:1:1',
    '    at node:internal/process/task_queues:95:5',
    '    at node:sara-lives-at-12-main-street-0551234567:1:1',
  ].join('\n');
  reportFailure('api/test', 'Places', error);
  expect(everything().sent.stack).toBe(
    `OurFailure: api/test: Places (Error)\n    at ${process.cwd()}/.next/server/chunks/[root-of-the-server]__0a~1._.js:3:14`,
  );
});

it('reports an address this server refused to use, though it starts like a sign-in refusal', () => {
  reportFailure('api/test', 'Address', new Error('Unauthorized Resource URL'));
  expect(capture).toHaveBeenCalledTimes(1);
});

it('sends no trace ids', () => {
  const report = { tags: { report: 'allowlisted' }, contexts: { trace: { trace_id: 'a', span_id: 'b' }, os: { name: 'linux' } } };
  expect(keepAllowlisted(report).contexts).toEqual({ os: { name: 'linux' } });
});

it('makes room one window at a time when the list is full: the open ones and their counts stay', () => {
  const now = jest.spyOn(Date, 'now').mockReturnValue(5_000_000_000);
  for (let i = 0; i < 1_000; i++) reportFailure('api/full', `Step ${i}`);
  reportFailure('api/full', 'Step 999');
  reportFailure('api/full', 'One more'); // full: only the oldest goes
  capture.mockReset();
  reportFailure('api/full', 'Step 999');
  reportFailure('api/full', 'Step 1');
  expect(capture).not.toHaveBeenCalled();
  reportFailure('api/full', 'Step 0');
  expect(capture).toHaveBeenCalledTimes(1);
  now.mockReturnValue(5_000_000_000 + 10 * 60_000);
  reportFailure('api/full', 'Step 999');
  expect(capture.mock.calls[1][1].extra).toEqual({ heldSinceLast: 2 });
  now.mockRestore();
});
