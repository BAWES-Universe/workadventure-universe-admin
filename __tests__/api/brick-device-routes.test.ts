/** The doors of device linking: the gateway's own credential, the fresh sign-in before an approval, and what reports keep. */
const mockOwner = jest.fn();
const mockSession = jest.fn();
const mockApprove = jest.fn();
const mockOpen = jest.fn();
const mockWork = jest.fn<Promise<boolean>, unknown[]>(async () => true);
const mockRedeem = jest.fn();
const mockPairing = jest.fn();
const mockStartSignIn = jest.fn();
jest.mock('@/lib/db', () => ({
  prisma: {
    user: { findUnique: jest.fn(async () => ({ email: 'a@example.test' })) },
    brickDevicePairing: { findUnique: (...args: unknown[]) => mockPairing(...args) },
  },
}));
jest.mock('@/lib/brick-device/limits', () => ({ withinLimits: jest.fn(async () => true) }));
jest.mock('@/lib/brick-device/fresh-sign-in', () => ({ startSignIn: (...args: unknown[]) => mockStartSignIn(...args) }));
jest.mock('@/lib/brick-api', () => ({ brickOwner: (...args: unknown[]) => mockOwner(...args) }));
jest.mock('@/lib/auth-token', () => ({ getSessionId: () => 'session', getSessionData: (...args: unknown[]) => mockSession(...args) }));
jest.mock('@/lib/brick-device/pairing', () => ({
  approvePairing: (...args: unknown[]) => mockApprove(...args),
  openPairing: (...args: unknown[]) => mockOpen(...args),
}));

jest.mock('@/lib/brick-device/turns', () => ({
  redeemTicket: (...args: unknown[]) => mockRedeem(...args),
  turnStillOn: (...args: unknown[]) => mockWork(...args),
  claimSpeech: (...args: unknown[]) => mockWork(...args),
  recordSpoken: (...args: unknown[]) => mockWork(...args),
}));

import { NextRequest } from 'next/server';
import { fromGateway, gatewayRoute, answer } from '@/lib/brick-device/http';
import { mayLinkDevice } from '@/lib/brick-device/allowed';
import { digestOf } from '@/lib/brick-device/crypto';
import { POST as signInStart } from '@/app/api/me/devices/confirm/route';
import { POST as approve } from '@/app/api/me/devices/pairing/approve/route';
import { POST as open } from '@/app/api/me/devices/pairing/open/route';
import { POST as redeem } from '@/app/api/devices/turns/redeem/route';
import { POST as live } from '@/app/api/devices/turns/live/route';
import { POST as speak } from '@/app/api/devices/turns/speak/route';
import { POST as spoken } from '@/app/api/devices/turns/spoken/route';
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
    expect(mockApprove).toHaveBeenCalledWith(expect.objectContaining({ id: 'user-1' }), body.secret, ['brick-1'], 'Pocket Brick', 0);
  });

  it('passes on which warning the screen showed, that the device can talk or can also do things, and nothing else', async () => {
    mockSession.mockResolvedValue({ authTime: Math.floor(Date.now() / 1000) - 60 });
    expect((await approve(request({}, { ...body, speech: 1 }))).status).toBe(200);
    expect(mockApprove).toHaveBeenLastCalledWith(expect.anything(), body.secret, ['brick-1'], 'Pocket Brick', 1);
    expect((await approve(request({}, { ...body, speech: 2 }))).status).toBe(200);
    expect(mockApprove).toHaveBeenLastCalledWith(expect.anything(), body.secret, ['brick-1'], 'Pocket Brick', 2);
    mockApprove.mockClear();
    expect((await approve(request({}, { ...body, speech: 3 }))).status).toBe(400);
    expect(mockApprove).not.toHaveBeenCalled();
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

describe('an account that isn’t a test account', () => {
  const body = { secret: 's'.repeat(43) };
  const stale = { authTime: Math.floor(Date.now() / 1000) - 25 * 3600 };
  const device = { publicKey: 'a sealed device’s key', algorithm: 'PS256' };

  beforeEach(() => {
    process.env.BRICK_DEVICE_TEST_ACCOUNTS = '';
    mockSession.mockResolvedValue(stale);
    mockPairing.mockReset().mockResolvedValue(device);
    mockStartSignIn.mockReset().mockResolvedValue('https://sign-in.example.test');
  });

  it('is not sent to sign in while its device’s key is not listed', async () => {
    process.env.BRICK_DEVICE_SEALED_KEYS = digestOf('another key');
    const response = await signInStart(request({}, body));
    expect(response.status).toBe(403);
    expect(mockStartSignIn).not.toHaveBeenCalled();
    await open(request({}, body));
    expect(mockOpen).toHaveBeenCalled();
  });

  it('signs in again for a listed key', async () => {
    process.env.BRICK_DEVICE_SEALED_KEYS = digestOf(device.publicKey);
    const response = await signInStart(request({}, body));
    expect(await response.json()).toEqual({ url: 'https://sign-in.example.test' });
    expect(mockPairing).toHaveBeenCalledWith(expect.objectContaining({ where: { secretDigest: digestOf(body.secret) } }));
    const opened = await open(request({}, body));
    expect(await opened.json()).toMatchObject({ code: 'sign_in_again' });
    expect(mockOpen).not.toHaveBeenCalled();
  });

  it('is refused the sign-in without the link’s secret', async () => {
    process.env.BRICK_DEVICE_SEALED_KEYS = digestOf(device.publicKey);
    expect((await signInStart(request({}, {}))).status).toBe(403);
    expect(mockPairing).not.toHaveBeenCalled();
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

describe('a turn’s ticket', () => {
  const ask = (authorization: string) => redeem(request({ authorization }, { ticket: 'bdu_one' }));

  it('is taken by the bot server’s own token and no other, so the gateway can never learn whose turn it is', async () => {
    mockRedeem.mockReset().mockResolvedValue({ ok: true, botId: 'bot-1' });
    for (const header of ['Bearer gateway-secret', 'Bearer admin-secret', 'Bearer nope']) expect((await ask(header)).status).toBe(401);
    expect(mockRedeem).not.toHaveBeenCalled();
    const answer = await ask('Bearer bot-secret');
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ botId: 'bot-1' });
    expect(answer.headers.get('cache-control')).toBe('no-store');
  });

  it('says only Refused when the ticket is no good', async () => {
    mockRedeem.mockReset().mockResolvedValue(null);
    const answer = await ask('Bearer bot-secret');
    expect(answer.status).toBe(404);
    expect(await answer.json()).toEqual({ error: 'Refused' });
  });
});

describe('what the bot server asks while it works on a turn', () => {
  const routes = [['live', live], ['speak', speak], ['recorded', spoken]] as const;

  it.each(routes)('answers %s to the service token only', async (name, route) => {
    process.env.BOT_SERVICE_TOKEN = 'service-secret';
    for (const authorization of ['', 'Bearer nope', `Bearer ${process.env.BRICK_DEVICE_GATEWAY_TOKEN}`]) {
      expect((await route(request({ authorization }, { turnId: 'dev:one' }))).status).toBe(401);
    }
    expect(mockWork).not.toHaveBeenCalled();
    const response = await route(request({ authorization: 'Bearer service-secret' }, { turnId: 'dev:one' }));
    expect(await response.json()).toEqual({ [name]: true });
    mockWork.mockClear();
  });
});
