import { gitHubRequest } from '@/lib/github/api';

describe('who GitHub says is signed in', () => {
  it('is read only up to the size the caller allows, and a longer answer is no answer', async () => {
    const long = JSON.stringify({ login: 'sara-gh', bio: 'x'.repeat(200_000) });
    const fetchImpl = (async () => new Response(long, { status: 200 })) as unknown as typeof fetch;
    expect(await gitHubRequest('t', '/user', { maxBytes: 100_000 }, fetchImpl)).toMatchObject({ ok: false, data: '' });
    expect(await gitHubRequest('t', '/user', {}, fetchImpl)).toMatchObject({ ok: true, data: { login: 'sara-gh' } });
  });
});
