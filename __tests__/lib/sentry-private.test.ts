/**
 * The address of a private artifact's file holds its pass (game #1994). Nothing about a request for one is traced, and
 * an error that happens while serving one is reported without the pass.
 */
import { isPrivateFileTrace, scrubKeyRequest, scrubPrivateAddress, tracesSamplerAt, withoutPass } from '@/lib/sentry-private';

const PASS = 'q3J8mZ0kV1xY2wT4uS6rP8oN0lK2jH4gF6dS8aQ0zX1';
const ORIGIN = 'https://orbit.example.test';
const ADDRESS = `${ORIGIN}/af/${PASS}/2/index.html`;

describe('traces', () => {
  it('knows a private file’s request by its name, its address or any attribute that holds it', () => {
    expect(isPrivateFileTrace({ name: `GET /af/${PASS}/2/index.html` })).toBe(true);
    expect(isPrivateFileTrace({ name: 'GET /af/[token]/[number]/[name]' })).toBe(true);
    expect(isPrivateFileTrace({ normalizedRequest: { url: ADDRESS } })).toBe(true);
    expect(isPrivateFileTrace({ name: 'GET', attributes: { 'http.target': `/af/${PASS}/2/song.mp3`, 'http.status_code': 200 } })).toBe(true);
  });

  it('leaves every other request alone', () => {
    expect(isPrivateFileTrace({ name: 'GET /api/artifacts/[id]/open' })).toBe(false);
    expect(isPrivateFileTrace({ name: 'GET /afternoon', attributes: { 'http.target': '/staff/list', count: 3 } })).toBe(false);
    expect(isPrivateFileTrace({})).toBe(false);
  });

  it('never samples a private file’s request, and samples the rest at the usual rate', () => {
    const sampler = tracesSamplerAt(0.25);
    const inheritOrSampleWith = jest.fn((fallback: number) => fallback);
    expect(sampler({ name: `GET /af/${PASS}/2/index.html`, inheritOrSampleWith })).toBe(0);
    expect(inheritOrSampleWith).not.toHaveBeenCalled();
    expect(sampler({ name: 'GET /api/bots', inheritOrSampleWith })).toBe(0.25);
    expect(inheritOrSampleWith).toHaveBeenCalledWith(0.25);
  });
});

describe('a decision model’s key', () => {
  it('is in no trace of the requests it is typed into, and in no event about them', () => {
    const sampler = tracesSamplerAt(1);
    const inheritOrSampleWith = (fallback: number) => fallback;
    for (const path of ['/api/admin/decisions', '/api/admin/decisions/connections', '/api/admin/decisions/voice-check']) {
      expect(sampler({ name: 'POST ' + path, inheritOrSampleWith })).toBe(0);
      expect(sampler({ normalizedRequest: { url: 'https://orbit.example' + path }, inheritOrSampleWith })).toBe(0);
      const event = scrubKeyRequest({ request: { url: 'https://orbit.example' + path, data: '{"key":"SECRET"}', headers: { a: 'b' } } });
      expect(JSON.stringify(event)).not.toContain('SECRET');
    }
  });
});

describe('errors', () => {
  it('takes the pass out of a text, every time it appears, and keeps the rest', () => {
    expect(withoutPass(ADDRESS)).toBe('https://orbit.example.test/af/[pass]/2/index.html');
    expect(withoutPass(`GET /af/${PASS}/2/song.mp3 after /af/${PASS}/2/index.html`)).toBe('GET /af/[pass]/2/song.mp3 after /af/[pass]/2/index.html');
    expect(withoutPass(`/af/${PASS}`)).toBe('/af/[pass]');
    expect(withoutPass('/api/artifacts/abc/open?x=1')).toBe('/api/artifacts/abc/open?x=1');
    // The route's own name is no pass
    expect(withoutPass('GET /af/[token]/[number]/[name]')).toBe('GET /af/[token]/[number]/[name]');
  });

  it('sends an event without the pass in its address or its name', () => {
    const event = scrubPrivateAddress({ request: { url: `${ADDRESS}?x=1` }, transaction: `GET /af/${PASS}/2/index.html`, message: 'kept' });
    expect(event).toEqual({ request: { url: 'https://orbit.example.test/af/[pass]/2/index.html?x=1' }, transaction: 'GET /af/[pass]/2/index.html', message: 'kept' });
    expect(JSON.stringify(event)).not.toContain(PASS);
  });

  it('takes it out of the path Next.js reports a failed request with, as the SDK writes it', () => {
    // What Sentry.captureRequestError (instrumentation.ts) sets, in @sentry/nextjs 10.56
    const event = scrubPrivateAddress({
      contexts: { nextjs: { request_path: `/af/${PASS}/2/index.html`, router_kind: 'App Router', router_path: '/af/[token]/[number]/[name]', route_type: 'route' } },
      transaction: 'GET /af/[token]/[number]/[name]',
    });
    expect(event.contexts.nextjs).toEqual({ request_path: '/af/[pass]/2/index.html', router_kind: 'App Router', router_path: '/af/[token]/[number]/[name]', route_type: 'route' });
    expect(event.transaction).toBe('GET /af/[token]/[number]/[name]');
    expect(JSON.stringify(event)).not.toContain(PASS);
  });

  it('takes it out wherever else an event writes it: a header, the error’s own text, a breadcrumb', () => {
    const event = scrubPrivateAddress({
      request: { url: `${ORIGIN}/af/${PASS}/2/song.mp3`, headers: { referer: ADDRESS, accept: 'audio/*' } },
      exception: { values: [{ type: 'Error', value: `could not read /af/${PASS}/2/song.mp3`, stacktrace: { frames: [{ filename: 'app/af/[token]/[number]/[name]/route.ts', lineno: 12 }] } }] },
      breadcrumbs: [{ category: 'http', data: { url: ADDRESS, status_code: 500 } }, { message: 'kept' }],
      extra: { tried: [ADDRESS, 3, null] },
    });
    expect(JSON.stringify(event)).not.toContain(PASS);
    expect(event.request.headers).toEqual({ referer: 'https://orbit.example.test/af/[pass]/2/index.html', accept: 'audio/*' });
    expect(event.exception.values[0]).toMatchObject({ value: 'could not read /af/[pass]/2/song.mp3', stacktrace: { frames: [{ filename: 'app/af/[token]/[number]/[name]/route.ts', lineno: 12 }] } });
    expect(event.breadcrumbs).toEqual([{ category: 'http', data: { url: 'https://orbit.example.test/af/[pass]/2/index.html', status_code: 500 } }, { message: 'kept' }]);
    expect(event.extra.tried).toEqual(['https://orbit.example.test/af/[pass]/2/index.html', 3, null]);
  });

  it('sends nothing it could not read: a value nested past the depth read is dropped, not sent with a pass in it', () => {
    let deep: Record<string, unknown> = { url: ADDRESS };
    for (let level = 0; level < 20; level++) deep = { next: deep };
    const event = scrubPrivateAddress({ message: 'boom', request: { data: deep } });
    expect(JSON.stringify(event)).not.toContain(PASS);
    expect(JSON.stringify(event)).toContain('[too deep to read]');
  });

  it('reads an event that holds itself only once', () => {
    const event: { message: string; self?: unknown; request: { url: string } } = { message: 'boom', request: { url: ADDRESS } };
    event.self = event;
    expect(scrubPrivateAddress(event).request.url).toBe('https://orbit.example.test/af/[pass]/2/index.html');
  });

  it('passes an event with no address through as it is', () => {
    const event: { request?: { url?: string }; message: string } = { message: 'boom' };
    expect(scrubPrivateAddress(event)).toBe(event);
    expect(scrubPrivateAddress({ request: {}, transaction: '' })).toEqual({ request: {}, transaction: '' });
  });
});

describe('signing in again before linking a device', () => {
  it('sends an error without the sign-in service’s answer in the address', () => {
    const event = { request: { url: 'https://orbit.example.test/api/me/devices/confirm/callback?code=abc&state=def', query_string: 'code=abc&state=def' } };
    expect(JSON.stringify(scrubKeyRequest(event))).not.toContain('abc');
  });
});

describe('a Brick’s look at its computer (file names and searched words are in the body)', () => {
  const url = 'https://orbit.example.test/api/bots/abc/computer-look';

  it('is never traced', () => {
    const inheritOrSampleWith = jest.fn(() => 1);
    for (const context of [{ name: 'POST /api/bots/[id]/computer-look' }, { normalizedRequest: { url } }, { attributes: { 'http.target': '/api/bots/abc/computer-look' } }]) {
      expect(tracesSamplerAt(1)({ ...context, inheritOrSampleWith })).toBe(0);
    }
    expect(inheritOrSampleWith).not.toHaveBeenCalled();
  });

  it('an error about it, and a breadcrumb of a call to it, carry no body', () => {
    const event = scrubKeyRequest({
      request: { url, data: '{"query":"my password"}', query_string: 'x', headers: {}, cookies: {} },
      breadcrumbs: [{ data: { url, request_body: '{"path":"taxes.pdf"}' } }],
    });
    expect(JSON.stringify(event)).not.toMatch(/password|taxes/);
  });
});
