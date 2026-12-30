import type { BrickTeamSignIn } from '@prisma/client';
import { getAdapter } from '@/lib/app-adapter';
import { meterUse, recordOutcome } from '@/lib/app-adapter/ready-made';
import { appCallIsPaused } from '@/lib/capability-pause';
import { resolveOnApp } from '@/lib/provider-apps/resolve';

type Action = 'INSTAGRAM_GET_USER_INFO' | 'INSTAGRAM_POST_IG_USER_MEDIA' | 'INSTAGRAM_POST_IG_USER_MEDIA_PUBLISH';
interface TeamCall {
  botId: string;
  ownerId: string;
  toolkit: string;
  account: BrickTeamSignIn;
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** The provider receives the isolated team identity. Accounting receives the person who asked.
 * No action name, account selector or free-form provider arguments can be supplied by a chat turn. */
export async function runTeamAction(context: TeamCall, callId: string, tool: Action, args: Record<string, unknown>, beforeSend?: () => Promise<boolean>) {
  const adapter = getAdapter();
  const { botId, ownerId, account, toolkit } = context;
  if (!adapter || toolkit !== 'instagram' || await appCallIsPaused(botId, callId)) return null;
  if ((await resolveOnApp(toolkit))?.connect !== 'signIn') return null;
  if (beforeSend && !await beforeSend()) return null;
  const entry = await meterUse({ botId, ownerId, toolkit, tool, arguments: args, callId, connectKind: account.kind, direct: true });
  if (entry.stopped || !entry.recorded) return null;
  let ok = false;
  try {
    const result = await adapter.use({
      person: account.person, providerAccountId: account.providerAccountId,
      toolkit, tool, arguments: args, callId,
    });
    ok = result.ok;
    if (!ok) return null;
    const data = record(result.data);
    const row = data.id ? data : record(data.data);
    const id = typeof row.id === 'string' && /^\d{1,32}$/.test(row.id) ? row.id : null;
    const username = typeof row.username === 'string' && /^[a-zA-Z0-9_.]{1,30}$/.test(row.username) ? row.username : null;
    return id ? { id, username } : null;
  } finally {
    await recordOutcome(entry.eventId, toolkit, entry.provider, ok);
  }
}
