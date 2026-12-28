import { NextRequest } from 'next/server';
import { GET, POST } from '@/app/api/bots/[id]/wake/route';
import { ownerAskingThrough } from '@/lib/brick-make';
import { createWake, wakeApps } from '@/lib/brick-wake';
import { requireServiceToken } from '@/lib/service-tokens';

jest.mock('@/lib/brick-make', () => ({ ownerAskingThrough: jest.fn() }));
jest.mock('@/lib/brick-wake', () => ({
  createWake: jest.fn(),
  wakeApps: jest.fn(),
  // The real shape of a request, so the route is tried with what it would really accept
  newWakeSchema: jest.requireActual('@/lib/brick-wake').newWakeSchema,
}));
jest.mock('@/lib/service-tokens', () => ({ requireServiceToken: jest.fn() }));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

const owner = ownerAskingThrough as jest.Mock;
const params = { params: Promise.resolve({ id: 'b1' }) };
const asked = { serverId: 's1', event: 'GMAIL_NEW_MESSAGE', words: 'refunds', timeZone: 'Asia/Kuwait' };
const list = (query: string) => GET(new NextRequest(`http://localhost/api/bots/b1/wake${query}`), params);
const start = (body: unknown) => POST(new NextRequest('http://localhost/api/bots/b1/wake', { method: 'POST', body: JSON.stringify(body) }), params);

describe('what wakes a Brick, asked from its chat', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (requireServiceToken as jest.Mock).mockImplementation(() => undefined);
    owner.mockResolvedValue('u1');
    (wakeApps as jest.Mock).mockResolvedValue({ ok: true, apps: [], shortestRepeat: 60 });
    (createWake as jest.Mock).mockResolvedValue({ ok: true, item: { id: 'i1' } });
  });

  it("answers for the owner's own Brick, as the owner", async () => {
    expect(await (await list('?userId=sara')).json()).toEqual({ apps: [], shortestRepeat: 60 });
    expect(wakeApps).toHaveBeenCalledWith('u1', 'b1');
    expect(await (await start({ userId: 'sara', ...asked, title: 'Refund emails' })).json()).toEqual({ item: { id: 'i1' } });
    expect(createWake).toHaveBeenCalledWith('u1', 'b1', { ...asked, title: 'Refund emails' });
  });

  it('says why it could not start, as the screens do', async () => {
    (createWake as jest.Mock).mockResolvedValue({ ok: false, status: 422, code: 'no_room', error: 'used up' });
    const answer = await start({ userId: 'sara', ...asked });
    expect([answer.status, await answer.json()]).toEqual([422, { error: 'used up', code: 'no_room' }]);
  });

  it('answers as for no Brick to anyone but its owner, and asks for who is asking', async () => {
    owner.mockResolvedValue(null);
    expect((await list('?userId=other')).status).toBe(404);
    expect((await start({ userId: 'other', ...asked })).status).toBe(404);
    expect((await list('')).status).toBe(400);
    expect((await start(asked)).status).toBe(400);
    expect(wakeApps).not.toHaveBeenCalled();
    expect(createWake).not.toHaveBeenCalled();
  });
});
