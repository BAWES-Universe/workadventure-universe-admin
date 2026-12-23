import { NextRequest } from 'next/server';
import { OPTIONS, POST } from '@/app/api/me/push/live/route';
import { getSessionUser } from '@/lib/auth-session';
import { friendWentLive, inBackground } from '@/lib/push-friends';

jest.mock('@/lib/auth-session', () => ({ getSessionUser: jest.fn() }));
jest.mock('@/lib/push-friends', () => ({ friendWentLive: jest.fn(async () => undefined), inBackground: jest.fn() }));

const post = (body: unknown, origin?: string) =>
  new NextRequest('http://localhost:3333/api/me/push/live', {
    method: 'POST',
    headers: origin ? { origin } : {},
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

describe('POST /api/me/push/live', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (getSessionUser as jest.Mock).mockResolvedValue({ id: 'u1' });
  });

  it('passes the room on for the signed-in person', async () => {
    const response = await POST(post({ playUri: 'https://play.example/@/bawes/main/caf%C3%A9' }));
    expect(response.status).toBe(200);
    expect(friendWentLive).toHaveBeenCalledWith('u1', { universe: 'bawes', world: 'main', room: 'café', domain: 'play.example' });
    // Sent on in the background: the answer never waits for the friends to be told.
    expect(inBackground).toHaveBeenCalledWith((friendWentLive as jest.Mock).mock.results[0].value);
  });

  it('takes a link of up to 2000 characters', async () => {
    const start = 'https://play.example/@/bawes/main/lobby?q=';
    const link = (length: number) => start + 'x'.repeat(length - start.length);
    expect((await POST(post({ playUri: link(2000) }))).status).toBe(200);
    expect((await POST(post({ playUri: link(2001) }))).status).toBe(400);
    expect(friendWentLive).toHaveBeenCalledTimes(1);
  });

  it('needs a sign-in and an allowed origin', async () => {
    expect((await POST(post({}, 'https://evil.example'))).status).toBe(403);
    expect((await OPTIONS(post('', 'https://evil.example'))).status).toBe(403);
    (getSessionUser as jest.Mock).mockResolvedValue(null);
    expect((await POST(post({ playUri: 'https://play.example/@/a/b/c' }))).status).toBe(401);
    expect(friendWentLive).not.toHaveBeenCalled();
  });

  it.each(['not json', {}, { playUri: 3 }, { playUri: 'https://play.example/_/global/map.tmj' }])('refuses %p', async (body) => {
    expect((await POST(post(body))).status).toBe(400);
    expect(friendWentLive).not.toHaveBeenCalled();
  });
});
