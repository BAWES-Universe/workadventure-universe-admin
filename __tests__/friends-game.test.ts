import { tellGameFriendsChanged } from '@/lib/friends-game';

describe('tellGameFriendsChanged', () => {
  const env = { PLAY_URL: process.env.PLAY_URL, ADMIN_API_TOKEN: process.env.ADMIN_API_TOKEN };
  const fetchSpy = jest.spyOn(global, 'fetch');
  afterAll(() => {
    Object.assign(process.env, env);
    fetchSpy.mockRestore();
  });
  beforeEach(() => {
    fetchSpy.mockReset().mockResolvedValue(new Response('ok'));
    process.env.PLAY_URL = 'https://play.example';
    process.env.ADMIN_API_TOKEN = 'admin-token';
  });

  it("calls the game's admin endpoint with both people", async () => {
    await tellGameFriendsChanged(['u1', 'u2']);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(String(url)).toBe('https://play.example/friends/changed');
    expect(init).toMatchObject({ method: 'POST', headers: { Authorization: 'admin-token' }, body: '{"userUuids":["u1","u2"]}' });
  });

  it('says in the log when the game does not take it', async () => {
    fetchSpy.mockResolvedValue(new Response('no', { status: 404 }));
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    await tellGameFriendsChanged(['u1']);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('404'));
    log.mockRestore();
  });

  it('never fails the send when the game cannot be reached', async () => {
    fetchSpy.mockRejectedValue(new Error('down'));
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(tellGameFriendsChanged(['u1'])).resolves.toBeUndefined();
    log.mockRestore();
  });
});
