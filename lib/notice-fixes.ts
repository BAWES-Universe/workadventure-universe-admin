import { prisma } from '@/lib/db';
import type { DownReason, IfDown } from '@/lib/ai-key-health';
import type { ToolSignInNoticeData } from '@/lib/tool-signin-words';

/**
 * What the game needs to fix a notice where the person is, read as it stands now: Orbit's own words for it are in one
 * language, and written when it happened. A notice whose key or App is gone has nothing to fix.
 */
export type NoticeFix =
  | { kind: 'ai-key'; id: string; name: string; reason: DownReason; ifDown: IfDown; since: string }
  | {
      kind: 'signin';
      botId: string;
      bot: string;
      /** As a Brick's own card carries it (the game's BotToolSignIn). */
      lost: { serverId: string; name: string; since: string; kind: 'oauth' | 'key' | 'none'; connectionId?: string }[];
    };

interface Noticed {
  id: string;
  kind: string;
  dedupeKey: string;
  data: unknown;
}

/** The key a notice is about: "down:<key>:<since>" (ai-key-health.ts). */
const keyOf = (notice: Noticed) => (notice.kind === 'ai-key-down' ? /^down:([^:]+):/.exec(notice.dedupeKey)?.[1] : undefined);

function signInOf(notice: Noticed): ToolSignInNoticeData | undefined {
  const data = notice.data as Partial<ToolSignInNoticeData> | null;
  return notice.kind === 'tool-signin' && data && typeof data.botId === 'string' && Array.isArray(data.servers) ? (data as ToolSignInNoticeData) : undefined;
}

const REASONS: readonly DownReason[] = ['stopped', 'rejected', 'errors', 'credit', 'model'];

export async function noticeFixes(userId: string, notices: readonly Noticed[]): Promise<Map<string, NoticeFix>> {
  const keyIds = notices.map(keyOf).filter((id) => id !== undefined);
  const serverIds = notices.flatMap((notice) => signInOf(notice)?.servers.map((server) => server.id) ?? []);
  const [keys, servers] = await Promise.all([
    keyIds.length === 0
      ? []
      : prisma.botsAiProvider.findMany({
          where: { providerId: { in: keyIds }, ownerId: userId, downSince: { not: null } },
          select: { providerId: true, name: true, downReason: true, ifDown: true, downSince: true },
        }),
    serverIds.length === 0 ? [] : prisma.botMcpServer.findMany({ where: { id: { in: serverIds } }, select: { id: true, connectionId: true } }),
  ]);
  const connections = new Map(servers.map((server) => [server.id, server.connectionId]));

  const fixes = new Map<string, NoticeFix>();
  for (const notice of notices) {
    const key = keys.find(({ providerId }) => providerId === keyOf(notice));
    if (key?.downSince) {
      fixes.set(notice.id, {
        kind: 'ai-key',
        id: key.providerId,
        name: key.name,
        reason: REASONS.find((reason) => reason === key.downReason) ?? 'stopped',
        ifDown: key.ifDown === 'stop' ? 'stop' : 'universe-ai',
        since: key.downSince.toISOString(),
      });
    }
    const signIn = signInOf(notice);
    const lost = (signIn?.servers ?? [])
      .filter((server) => connections.has(server.id))
      .map((server) => {
        const connectionId = connections.get(server.id);
        const kind = server.kind === 'oauth' ? ('oauth' as const) : server.kind === 'open' ? ('none' as const) : ('key' as const);
        return { serverId: server.id, name: server.name, since: server.at, kind, ...(connectionId ? { connectionId } : {}) };
      });
    if (signIn && lost.length > 0) fixes.set(notice.id, { kind: 'signin', botId: signIn.botId, bot: signIn.bot, lost });
  }
  return fixes;
}
