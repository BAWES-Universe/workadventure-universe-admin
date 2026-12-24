/** What the server's and the edge's Sentry let out: no trace of a device request, and clean ones for the rest. */
const mockInit = jest.fn();
jest.mock('@sentry/nextjs', () => ({ init: (...args: unknown[]) => mockInit(...args) }));

type Options = {
  tracesSampler: (context: Record<string, unknown>) => number;
  beforeSendTransaction: (event: Record<string, unknown>) => unknown;
};

const optionsOf = (file: string): Options => {
  mockInit.mockReset();
  jest.isolateModules(() => {
    jest.requireActual(file);
  });
  return mockInit.mock.calls[0][0] as Options;
};

const sampled = (context: Record<string, unknown>, options: Options) => options.tracesSampler({ inheritOrSampleWith: () => 1, ...context });

describe.each(['../../sentry.server.config', '../../sentry.edge.config'])('%s', (file) => {
  it.each(['/api/devices/gateway/start', '/api/devices/gateway/confirm', '/api/me/devices', '/api/me/devices/pairing/digits', '/api/devices/turns/redeem', '/api/devices/turns/live', '/api/devices/turns/speak', '/api/devices/turns/spoken'])('takes no trace of %s', (path) => {
    const options = optionsOf(file);
    expect(sampled({ name: `POST ${path}` }, options)).toBe(0);
    expect(sampled({ name: 'middleware POST', normalizedRequest: { url: `https://orbit.test${path}` } }, options)).toBe(0);
    expect(sampled({ name: 'GET', attributes: { 'http.target': `${path}?x=1` } }, options)).toBe(0);
  });

  it('still traces other requests', () => {
    expect(sampled({ name: 'GET /api/me/devicesx' }, optionsOf(file))).toBe(1);
  });

  it('cleans a trace of a device request that got through all the same', () => {
    const event = {
      type: 'transaction',
      transaction: 'POST /api/devices/gateway/start',
      request: { url: 'https://orbit.test/api/devices/gateway/start', headers: { authorization: 'Bearer SECRET' }, cookies: { c: 'SECRET' }, data: 'SECRET' },
      contexts: { trace: { data: { 'http.request.header.authorization': 'SECRET', 'http.request.header.cookie.c': 'SECRET', 'http.route': '/api/devices/gateway/start' } } },
      spans: [{ data: { 'http.request.header.authorization': 'SECRET', 'http.request.body.data': 'SECRET' } }],
    };
    expect(JSON.stringify(optionsOf(file).beforeSendTransaction(event))).not.toContain('SECRET');
  });

  it.each(['transaction', undefined])('sends nothing of a turn’s ticket or the service key (%s)', (type) => {
    const url = 'https://orbit.test/api/devices/turns/redeem';
    const event = {
      ...(type ? { type, transaction: 'POST /api/devices/turns/redeem' } : {}),
      request: { url, headers: { authorization: 'Bearer SECRET' }, data: '{"ticket":"SECRET"}' },
      contexts: { trace: { data: { 'http.request.header.authorization': 'SECRET', 'http.target': '/api/devices/turns/redeem' } } },
      spans: [{ data: { 'http.request.header.authorization': 'SECRET' } }],
      breadcrumbs: [{ data: { url, request_body: 'SECRET' } }],
    };
    const options = optionsOf(file) as unknown as Record<string, (e: Record<string, unknown>) => unknown>;
    expect(JSON.stringify((type ? options.beforeSendTransaction : options.beforeSend)(event))).not.toContain('SECRET');
  });

  it('takes a private file’s pass out of a trace', () => {
    const clean = optionsOf(file).beforeSendTransaction({ type: 'transaction', transaction: 'GET /af/PASS123/x' });
    expect(JSON.stringify(clean)).not.toContain('PASS123');
  });
});
