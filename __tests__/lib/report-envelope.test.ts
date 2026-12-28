/**
 * What one of our failure reports is on the wire: the real Sentry setups (server, edge, browser), a real SDK client for each, and a
 * transport that keeps the envelope instead of sending it. Made-up markers are put everywhere an event can hold something.
 */
jest.mock('@sentry/nextjs', () => ({
  init: jest.fn(),
  captureException: (...given: unknown[]) => jest.requireActual('@sentry/core').captureException(...given),
}));
import * as Sentry from '@sentry/nextjs';
import { captureException, createStackParser, getCurrentScope, nodeStackLineParser, serializeEnvelope } from '@sentry/core';
import { reportFailure } from '@/lib/report-failure';

const MARK = 'MARKER-not-for-sentry';
const init = Sentry.init as jest.Mock;

type Made = { init(): void; flush(ms: number): PromiseLike<boolean> };
type Kind = new (options: never) => Made;
const RUNTIMES: [string, string, () => Kind][] = [
  ['server', '../../sentry.server.config', () => jest.requireActual('@sentry/node').NodeClient],
  ['edge', '../../sentry.edge.config', () => jest.requireActual('@sentry/vercel-edge').VercelEdgeClient],
  ['browser', '../../instrumentation-client', () => jest.requireActual('@sentry/browser').BrowserClient],
];

/** Puts a marker on every part of an event, at the top and nested, as an integration or a later SDK could. */
function fill() {
  const scope = getCurrentScope();
  scope.clear();
  scope.setUser({ id: MARK, email: MARK, ip_address: MARK });
  scope.setTag('userUuid', MARK);
  scope.setExtra('anything', MARK);
  scope.setContext('custom', { inside: MARK });
  scope.setContext('runtime', { name: 'node', version: '1.0', nested: { inside: MARK } });
  scope.setContext('os', { name: 'linux', hostname: MARK });
  scope.addBreadcrumb({ message: MARK });
  scope.addEventProcessor((event) => {
    const thrown = event.exception?.values?.[0];
    if (thrown) {
      Object.assign(thrown, { module: MARK, thread_id: MARK, mechanism: { type: 'generic', handled: true, data: { inside: MARK } } });
      for (const frame of thrown.stacktrace?.frames ?? []) {
        Object.assign(frame, { function: MARK, module: MARK, context_line: MARK, pre_context: [MARK], vars: { x: MARK }, module_metadata: { inside: MARK } });
      }
    }
    return {
      ...event,
      message: MARK,
      transaction: MARK,
      server_name: MARK,
      modules: { [MARK]: '1' },
      request: { url: `https://orbit.example.test/${MARK}`, data: MARK, headers: { cookie: MARK } },
      sdkProcessingMetadata: { dynamicSamplingContext: { trace_id: 'a'.repeat(32), public_key: 'public', transaction: MARK } },
      contexts: { ...event.contexts, trace: { trace_id: 'a'.repeat(32), span_id: 'b'.repeat(16), data: { inside: MARK } } },
    };
  });
}

it.each(RUNTIMES)('through the %s setup, a report is only its allowed fields', async (runtime, config, kind) => {
  init.mockClear();
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- each runtime's own setup file
    require(config);
  });
  const options = init.mock.calls[0][0];
  const sent: string[] = [];
  const Client = kind();
  const client = new Client({
    ...options,
    dsn: 'https://public@sentry.example.test/1',
    integrations: [],
    // Each SDK reads a stack its own way; under jest the stacks are Node's
    stackParser: createStackParser(nodeStackLineParser()),
    transport: () => ({
      send: async (envelope: Parameters<typeof serializeEnvelope>[0]) => {
        const bytes = serializeEnvelope(envelope);
        sent.push(typeof bytes === 'string' ? bytes : new TextDecoder().decode(bytes));
        return {};
      },
      flush: async () => true,
    }),
  } as never);
  getCurrentScope().setClient(client as never);
  client.init();
  fill();

  reportFailure('api/test', `Envelope ${runtime}`, Object.assign(new Error(MARK), { code: 'P2002' }));
  await client.flush(2_000);

  const all = sent.join('\n');
  const envelope = sent.find((one) => one.includes('"our-failure"'));
  expect(envelope).toBeDefined();
  expect(all).not.toContain(MARK);
  const [header, item, event] = envelope!.split('\n').map((line) => JSON.parse(line));
  expect(Object.keys(header).filter((key) => !['event_id', 'sent_at', 'sdk'].includes(key))).toEqual([]);
  expect(item.type).toBe('event');
  const allowed = ['event_id', 'timestamp', 'platform', 'level', 'release', 'environment', 'dist', 'fingerprint', 'tags', 'extra', 'contexts', 'exception', 'debug_meta', 'sdk'];
  expect(Object.keys(event).filter((key) => !allowed.includes(key))).toEqual([]);
  expect(event.tags).toEqual({ area: 'api/test', step: `Envelope ${runtime}`, code: 'P2002', report: 'allowlisted' });
  expect(event.fingerprint).toEqual(['our-failure', 'api/test', `Envelope ${runtime}`, 'P2002']);
  expect(event.extra).toEqual({ heldSinceLast: 0 });
  // The SDK says which runtime it is; of that and of the system only the name and version go
  expect(Object.keys(event.contexts).sort()).toEqual(['os', 'runtime']);
  for (const context of Object.values(event.contexts)) {
    expect(Object.keys(context as object).filter((key) => !['name', 'version'].includes(key))).toEqual([]);
  }
  expect(event.exception.values).toHaveLength(1);
  const [thrown] = event.exception.values;
  expect(thrown).toMatchObject({ type: 'OurFailure', value: `api/test: Envelope ${runtime} (P2002)`, mechanism: { type: 'generic', handled: true } });
  expect(thrown.stacktrace.frames.length).toBeGreaterThan(0);
  for (const frame of thrown.stacktrace.frames) {
    expect(Object.keys(frame).filter((key) => !['filename', 'abs_path', 'lineno', 'colno', 'in_app'].includes(key))).toEqual([]);
  }
  // A browser's report still tells Sentry not to work out the address it came from
  if (runtime === 'browser') expect(event.sdk.settings.infer_ip).toBe('never');

  // Any other error goes as it did before
  sent.length = 0;
  getCurrentScope().clear();
  getCurrentScope().setTag('kept', 'yes');
  captureException(new Error('an ordinary error'));
  await client.flush(2_000);
  expect(sent.join('\n')).toContain('"kept":"yes"');
  expect(sent.join('\n')).toContain('an ordinary error');
});
