/** The doors of device linking: the gateway's own credential, the fresh sign-in before an approval, and what reports keep. */
const mockOwner = jest.fn();
const mockSession = jest.fn();
const mockApprove = jest.fn();
const mockOpen = jest.fn();
jest.mock('@/lib/db', () => ({ prisma: { user: { findUnique: jest.fn(async () => ({ email: 'a@example.test' })) } } }));
jest.mock('@/lib/brick-api', () => ({ brickOwner: (...args: unknown[]) => mockOwner(...args) }));
jest.mock('@/lib/auth-token', () => ({ getSessionId: () => 'session', getSessionData: (...args: unknown[]) => mockSession(...args) }));
jest.mock('@/lib/brick-device/pairing', () => ({
  approvePairing: (...args: unknown[]) => mockApprove(...args),
  openPairing: (...args: unknown[]) => mockOpen(...args),
}));

import { NextRequest } from 'next/server';
import { fromGateway, gatewayRoute, answer } from '@/lib/brick-device/http';
import { mayLinkDevice } from '@/lib/brick-device/allowed';
import { POST as approve } from '@/app/api/me/devices/pairing/approve/route';
import { POST as open } from '@/app/api/me/devices/pairing/open/route';
import { scrubBrowserEvent } from '@/lib/sentry-browser';
import { scrubKeyRequest } from '@/lib/sentry-private';

const request = (headers: Record<string, string> = {}, body: unknown = {}) =>
  new NextRequest('http://orbit.test/api', { method: 'POST', headers, body: JSON.stringify(body) });

const env = { ...process.env };
beforeEach(() => {
  process.env.BRICK_DEVICE_GATEWAY_TOKEN = 'gateway-secret';
  process.env.ADMIN_API_TOKEN = 'admin-secret';
  process.env.BOT_SERVICE_TOKEN = 'bot-secret';
  mockOwner.mockResolvedValue({ userId: 'user-1' });
  mockApprove.mockReset().mockResolvedValue({ ok: true, state: 'approved' });
  mockOpen.mockReset().mockResolvedValue({ ok: true, state: 'open' });
});
afterAll(() => {
  process.env = env;
});

describe('the device side', () => {
  it('opens to the gateway’s credential and no other', async () => {
    expect(fromGateway(request({ authorization: 'Bearer gateway-secret' }))).toBe(true);
    for (const header of ['Bearer admin-secret', 'Bearer bot-secret', 'Bearer nope', 'gateway-secret']) expect(fromGateway(request({ authorization: header }))).toBe(false);
    const refused = await gatewayRoute(request(), 'x', async () => answer({ reached: true }));
    // Not the device's refusal: a gateway with a wrong setting must never make a device forget its link
    expect(refused.status).toBe(403);
  });

  it('is closed when the credential is not set, or is one of the general tokens', () => {
    process.env.BRICK_DEVICE_GATEWAY_TOKEN = '';
    expect(fromGateway(request({ authorization: 'Bearer ' }))).toBe(false);
    process.env.BRICK_DEVICE_GATEWAY_TOKEN = 'admin-secret';
    expect(fromGateway(request({ authorization: 'Bearer admin-secret' }))).toBe(false);
  });

  it('says on every answer that it knows session keys, a refusal included', async () => {
    const ask = () => request({ authorization: 'Bearer gateway-secret' }, { token: 't' });
    for (const [status, body] of [[200, { open: true }], [401, { error: 'Refused' }]] as const) {
      const response = await gatewayRoute(ask(), 'x', async () => answer(body, status));
      expect(response.status).toBe(status);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({ ...body, sessions: true });
    }
  });

  it('reports a failure without anything that was sent', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const failed = await gatewayRoute(request({ authorization: 'Bearer gateway-secret' }, { token: 'bdt_very-secret' }), 'x', async () => {
      throw new Error('Invalid value bdt_very-secret');
    });
    expect(failed.status).toBe(500);
    expect(JSON.stringify(log.mock.calls)).not.toContain('very-secret');
    log.mockRestore();
  });
});

describe('approving a link', () => {
  const body = { secret: 's'.repeat(43), botIds: ['brick-1'], name: '' };

  it.each([
    ['says nothing about when', {}],
    ['is more than a day old', { authTime: Math.floor(Date.now() / 1000) - 25 * 3600 }],
  ])('asks to sign in again when the sign-in %s', async (_name, session) => {
    mockSession.mockResolvedValue(session);
    const response = await approve(request({}, body));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'sign_in_again' });
    expect(mockApprove).not.toHaveBeenCalled();
  });

  it('goes on with a recent sign-in, and names an unnamed device', async () => {
    mockSession.mockResolvedValue({ authTime: Math.floor(Date.now() / 1000) - 60 });
    const response = await approve(request({}, body));
    expect(response.status).toBe(200);
    expect(mockApprove).toHaveBeenCalledWith(expect.objectContaining({ id: 'user-1' }), body.secret, ['brick-1'], 'Pocket Brick');
  });
});

describe('opening a link', () => {
  const body = { secret: 's'.repeat(43) };
  const stale = { authTime: Math.floor(Date.now() / 1000) - 25 * 3600 };

  it('asks an old sign-in to sign in again before anything is typed', async () => {
    process.env.BRICK_DEVICE_TEST_ACCOUNTS = 'a@example.test';
    mockSession.mockResolvedValue(stale);
    const response = await open(request({}, body));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'sign_in_again' });
    expect(mockOpen).not.toHaveBeenCalled();
  });

  it('opens with a recent one', async () => {
    process.env.BRICK_DEVICE_TEST_ACCOUNTS = 'a@example.test';
    mockSession.mockResolvedValue({ authTime: Math.floor(Date.now() / 1000) - 60 });
    expect((await open(request({}, body))).status).toBe(200);
    expect(mockOpen).toHaveBeenCalled();
  });

  it('does not send someone who may not link off to sign in', async () => {
    process.env.BRICK_DEVICE_TEST_ACCOUNTS = '';
    mockSession.mockResolvedValue(stale);
    await open(request({}, body));
    expect(mockOpen).toHaveBeenCalled();
  });
});

describe('who may link', () => {
  it('is nobody unless listed, by email or account id', () => {
    delete process.env.BRICK_DEVICE_TEST_ACCOUNTS;
    expect(mayLinkDevice({ id: 'u1', email: 'a@example.test' })).toBe(false);
    process.env.BRICK_DEVICE_TEST_ACCOUNTS = ' A@Example.test , u2 ';
    expect(mayLinkDevice({ id: 'u1', email: 'a@example.test' })).toBe(true);
    expect(mayLinkDevice({ id: 'u2', email: null })).toBe(true);
    expect(mayLinkDevice({ id: 'u3', email: 'b@example.test' })).toBe(false);
  });
});

describe('error reports', () => {
  const secret = 'Zm9vYmFyYmF6cXV4cXV1eHF1dXpxdXV4eHl6enk';

  it('keeps nothing of a device request', () => {
    const event = scrubKeyRequest({ request: { url: 'https://orbit.test/api/me/devices/pairing/digits', data: { code: '123456' }, headers: { authorization: 'x' } } });
    expect(JSON.stringify(event)).not.toContain('123456');
  });

  it('takes the link’s secret out of any address in the browser', () => {
    const event = scrubBrowserEvent({
      message: `could not open /admin/devices/link#device=${secret}`,
      request: { url: `https://orbit.test/admin/devices/link#device=${secret}` },
      breadcrumbs: [{ data: { from: `/admin/login?redirect=x#device=${secret}`, to: `#device=${secret}` } }],
    });
    expect(JSON.stringify(event)).not.toContain(secret);
    expect(event.request.url).toBe('https://orbit.test/admin/devices/link');
  });
});
