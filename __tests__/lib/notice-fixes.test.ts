import { prisma } from '@/lib/db';
import { noticeFixes } from '@/lib/notice-fixes';

jest.mock('@/lib/db', () => ({ prisma: { botsAiProvider: { findMany: jest.fn() }, botMcpServer: { findMany: jest.fn() } } }));

const keys = prisma.botsAiProvider.findMany as jest.Mock;
const servers = prisma.botMcpServer.findMany as jest.Mock;
const since = '2026-12-23T12:40:00.000Z';
const keyNotice = { id: 'n1', kind: 'ai-key-down', dedupeKey: `down:key-1:${since}`, data: null };
const signIn = (kinds: string[]) => ({
  id: 'n2',
  kind: 'tool-signin',
  dedupeKey: 'tool-signin:bot-1',
  data: { botId: 'bot-1', bot: 'Scout', universe: null, servers: kinds.map((kind, i) => ({ id: `s${i}`, name: `App ${i}`, kind, at: since })) },
});

beforeEach(() => {
  jest.resetAllMocks();
  keys.mockResolvedValue([]);
  servers.mockResolvedValue([]);
});

describe('noticeFixes', () => {
  it('says how the key stands now, for its owner only', async () => {
    keys.mockResolvedValue([{ providerId: 'key-1', name: 'My OpenAI', downReason: 'rejected', ifDown: 'stop', downSince: new Date(since) }]);
    expect((await noticeFixes('user-a', [keyNotice])).get('n1')).toEqual({ kind: 'ai-key', id: 'key-1', name: 'My OpenAI', reason: 'rejected', ifDown: 'stop', since });
    expect(keys.mock.calls[0][0].where).toEqual({ providerId: { in: ['key-1'] }, ownerId: 'user-a', downSince: { not: null } });
  });

  it('has nothing for a key that is gone or works again, or for a reason it does not know', async () => {
    expect((await noticeFixes('user-a', [keyNotice])).size).toBe(0);
    keys.mockResolvedValue([{ providerId: 'key-1', name: 'K', downReason: 'comet', ifDown: 'other', downSince: new Date(since) }]);
    expect((await noticeFixes('user-a', [keyNotice])).get('n1')).toMatchObject({ reason: 'stopped', ifDown: 'universe-ai' });
  });

  it('gives a lost sign-in as a Brick’s own card carries it, without the ones that are gone', async () => {
    servers.mockResolvedValue([{ id: 's0', connectionId: 'c0' }, { id: 's1', connectionId: null }, { id: 's2', connectionId: 'c2' }]);
    expect((await noticeFixes('user-a', [signIn(['oauth', 'open', 'direct', 'key'])])).get('n2')).toEqual({
      kind: 'signin',
      botId: 'bot-1',
      bot: 'Scout',
      lost: [
        { serverId: 's0', name: 'App 0', since, kind: 'oauth', connectionId: 'c0' },
        { serverId: 's1', name: 'App 1', since, kind: 'none' },
        { serverId: 's2', name: 'App 2', since, kind: 'key', connectionId: 'c2' },
      ],
    });
  });

  it('asks the database nothing for notices it can not fix', async () => {
    expect((await noticeFixes('user-a', [{ id: 'n3', kind: 'ai-key-moved', dedupeKey: 'moved:key-1:x', data: null }, { ...signIn([]), data: 'broken' }])).size).toBe(0);
    expect(keys).not.toHaveBeenCalled();
    expect(servers).not.toHaveBeenCalled();
  });
});
