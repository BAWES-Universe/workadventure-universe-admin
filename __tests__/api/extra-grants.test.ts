import { NextRequest } from 'next/server';
import { GET, POST as decide } from '@/app/api/admin/grants/more/route';
import { OPTIONS, POST as ask } from '@/app/api/me/apps/more/route';
import { getSessionUser } from '@/lib/auth-session';
import { prisma } from '@/lib/db';
import { decideExtra, ExtraGiftError, pendingExtraRequests, requestExtra } from '@/lib/extra-gifts';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@/lib/super-admin', () => ({ isSuperAdmin: (email: string) => email === 'admin@example.com' }));
jest.mock('@/lib/db', () => ({ prisma: {
  user: { findUnique: jest.fn(), findMany: jest.fn() },
  bot: { findFirst: jest.fn() },
} }));
jest.mock('@/lib/cors', () => ({ allowedOrigins: () => ['https://orbit.example.com', 'https://game.example.com'] }));
jest.mock('@/lib/app-connections', () => ({ AppConnectionError: class extends Error {} }));
jest.mock('@/lib/woka-avatar', () => ({ wokaLayersForMany: async () => new Map([['person', ['hat']]]) }));
jest.mock('@/lib/extra-gifts', () => ({
  requestExtra: jest.fn(), pendingExtraRequests: jest.fn(), decideExtra: jest.fn(),
  ExtraGiftError: class extends Error {},
}));

const commandId = 'cd1f0ca2-f284-4a95-9a93-5c2dfeb315cc';
const origin = 'https://orbit.example.com';
const request = (body?: unknown, from = origin) => new NextRequest(origin + '/api/admin/grants/more', {
  method: body === undefined ? 'GET' : 'POST',
  headers: { origin: from, 'content-type': 'application/json' },
  body: JSON.stringify(body),
});
const session = getSessionUser as jest.Mock;
const people = prisma.user.findMany as jest.Mock;
const findAccount = prisma.user.findUnique as jest.Mock;
const bot = prisma.bot.findFirst as jest.Mock;
const original = { ...process.env };

beforeEach(() => {
  jest.resetAllMocks();
  process.env.NEXT_PUBLIC_API_URL = origin;
  session.mockResolvedValue({ id: 'person', email: 'name@example.com' });
  findAccount.mockResolvedValue({ isGuest: false });
  bot.mockResolvedValue({ id: 'brick' });
});
afterAll(() => { process.env = original; });

describe('Ask for more', () => {
  it.each(['apps', 'instant', 'goals'])('accepts one %s request or its repeat, with no grant or personal details', async product => {
    (requestExtra as jest.Mock).mockResolvedValueOnce({ id: 'item', created: true }).mockResolvedValueOnce({ id: 'item', created: false });
    for (let i = 0; i < 2; i++) {
      const response = await ask(request({ product, botId: 'brick' }, 'https://game.example.com'));
      expect(response.status).toBe(200);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://game.example.com');
      expect(await response.json()).toEqual({ sent: true });
    }
    expect(bot).toHaveBeenCalledWith(expect.objectContaining({
      where: { ownerId: 'person', id: 'brick', roomId: null, deletedAt: null },
    }));
    expect(requestExtra).toHaveBeenCalledWith({ personId: 'person', product, botId: 'brick' });
    expect(decideExtra).not.toHaveBeenCalled();
  });

  it('allows an ask without a chat destination', async () => {
    expect((await ask(request({ product: 'apps' }))).status).toBe(200);
    expect(bot).not.toHaveBeenCalled();
    expect(requestExtra).toHaveBeenCalledWith({ personId: 'person', product: 'apps' });
  });

  it('refuses requests from disallowed origins, strangers, guests and for another Brick', async () => {
    const body = { product: 'instant', botId: 'brick' };
    expect((await OPTIONS(request(body, 'https://other.example.com'))).status).toBe(403);
    expect((await OPTIONS(request(body, 'https://game.example.com'))).status).toBe(204);
    expect((await ask(request(body, 'https://other.example.com'))).status).toBe(403);
    session.mockResolvedValueOnce(null);
    expect((await ask(request(body))).status).toBe(401);
    findAccount.mockResolvedValueOnce({ isGuest: true });
    expect((await ask(request(body))).status).toBe(403);
    bot.mockResolvedValueOnce(null);
    expect((await ask(request(body))).status).toBe(404);
    expect(requestExtra).not.toHaveBeenCalled();
  });

  it('never trusts the sender to choose the account, amount, or action', async () => {
    for (const extra of [{ personId: 'someone' }, { amount: 5 }, { action: 'give' }, { product: 'other' }, { botId: '' }]) {
      expect((await ask(request({ product: 'apps', ...extra }))).status).toBe(400);
    }
    expect(requestExtra).not.toHaveBeenCalled();
  });
});

describe('Grants decisions', () => {
  const command = { commandId, product: 'goals' };
  const asAdmin = () => session.mockResolvedValue({ id: 'admin', email: 'admin@example.com' });

  it('only a super admin can see requests or issue a gift', async () => {
    expect((await GET(request())).status).toBe(403);
    expect((await decide(request({ ...command, action: 'everyone' }))).status).toBe(403);
    asAdmin();
    expect((await decide(request({ ...command, action: 'everyone' }, 'https://other.example.com'))).status).toBe(403);
    expect(pendingExtraRequests).not.toHaveBeenCalled();
    expect(decideExtra).not.toHaveBeenCalled();
  });

  it('lists dated requests without chat destinations or contact details', async () => {
    asAdmin();
    const row = { id: 'request', personId: 'person', product: 'goals', requestedAt: '2026-12-19T02:00:00Z' };
    (pendingExtraRequests as jest.Mock).mockResolvedValue([{ ...row, botId: 'private' }, { ...row, id: 'old', personId: 'gone' }]);
    people.mockResolvedValue([{ id: 'person', name: 'Sam', email: 'not returned' }]);
    const response = await GET(request());
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual({ requests: [{ ...row, name: 'Sam', woka: ['hat'] }] });
  });

  it.each([
    { action: 'give', requestId: 'pending' },
    { action: 'everyone', requestId: 'pending' },
    { action: 'later', requestId: 'pending' },
    { action: 'give', personId: 'person' },
    { action: 'everyone' },
  ])('binds the signed-in admin and one command to $action', async action => {
    asAdmin();
    (decideExtra as jest.Mock).mockResolvedValue({ duplicate: false, given: 1 });
    const response = await decide(request({ ...command, ...action }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ duplicate: false, given: 1 });
    expect(decideExtra).toHaveBeenCalledWith({ actorId: 'admin', ...command, ...action });
  });

  it('forbids ambiguous recipients, invalid commands, pricing overrides and unsigned actors', async () => {
    asAdmin();
    for (const extras of [
      { action: 'give' }, { action: 'later' }, { action: 'everyone', personId: 'person' },
      { action: 'give', requestId: 'pending', personId: 'other' }, { action: 'everyone', amount: 10 },
      { action: 'everyone', actorId: 'other' }, { action: 'everyone', commandId: 'not-a-uuid' },
    ]) {
      expect((await decide(request({ ...command, ...extras }))).status).toBe(400);
    }
    expect(decideExtra).not.toHaveBeenCalled();
  });

  it('reports a refusal and never acknowledges an uncertain write', async () => {
    asAdmin();
    (decideExtra as jest.Mock).mockRejectedValueOnce(new ExtraGiftError('Budget exhausted.')).mockRejectedValueOnce(new Error('private'));
    const refused = await decide(request({ ...command, action: 'everyone' }));
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: 'Budget exhausted.' });
    const uncertain = await decide(request({ ...command, action: 'everyone' }));
    expect(uncertain.status).toBe(503);
    expect(JSON.stringify(await uncertain.json())).not.toContain('private');
  });
});
