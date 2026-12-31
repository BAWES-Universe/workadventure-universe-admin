import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { kindInfo } from '@/lib/ai-key-kinds';
import { cleanModelId } from '@/lib/ai-key-models';
import { keyConfigWhere, keyVersionOf } from '@/lib/ai-key-refusals';
import { reportFailure } from '@/lib/report-failure';

/**
 * When each of a key's models last really answered, to a Brick's reply or to Universe's own check. Kept in the key's
 * settings as `answered: { version, at: { model: time } }`, for the address and secret it was asked with: once either is
 * edited the times count for nothing. Written at most once an hour for one model, so it is good to the hour, not the minute.
 */
type AnsweredKey = { providerId: string; endpoint: string | null; apiKeyEncrypted: string | null; settings?: unknown };

export const ANSWERED_EVERY_MS = 60 * 60_000;
/** More models than this on one key and the ones quiet the longest are dropped. */
const KEPT = 200;

/** { model: ISO time } for the key as it is now; empty when nothing has answered on it. */
export function lastAnswered(key: Omit<AnsweredKey, 'providerId'>): Record<string, string> {
  const saved = (key.settings as { answered?: { version?: unknown; at?: unknown } } | null | undefined)?.answered;
  if (!saved || saved.version !== keyVersionOf(key) || !saved.at || typeof saved.at !== 'object') return {};
  return { ...(saved.at as Record<string, string>) };
}

/** Records that this model answered. `key` is the key as it was asked. Never throws: nothing that is served waits on it. */
export async function noteAnswered(key: AnsweredKey, model: string, now = new Date()): Promise<void> {
  try {
    const kind = kindInfo((key.settings as { kind?: unknown } | null | undefined)?.kind)?.kind;
    const id = kind ? cleanModelId(model, kind) : model;
    const recent = (at: string | undefined) => !!at && now.getTime() - Date.parse(at) < ANSWERED_EVERY_MS;
    // The row as read spares most replies a write
    if (!id || recent(lastAnswered(key)[id])) return;
    const where = { providerId: key.providerId, ownerId: { not: null }, ...keyConfigWhere(key) };
    await prisma.$transaction(async (tx) => {
      // Held while the settings are read and written back, like the marks on single models
      const held = await tx.botsAiProvider.updateMany({ where, data: { refusedInARow: { increment: 0 } } });
      if (held.count === 0) return;
      const row = await tx.botsAiProvider.findUnique({ where: { providerId: key.providerId }, select: { settings: true } });
      const settings: Record<string, unknown> = { ...((row?.settings as Record<string, unknown> | null) ?? {}) };
      const at = lastAnswered({ ...key, settings });
      if (recent(at[id])) return;
      at[id] = now.toISOString();
      const newest = Object.entries(at).sort(([, a], [, b]) => b.localeCompare(a)).slice(0, KEPT);
      settings.answered = { version: keyVersionOf(key), at: Object.fromEntries(newest) };
      await tx.botsAiProvider.updateMany({ where, data: { settings: settings as Prisma.InputJsonValue } });
    });
  } catch (error) {
    console.error('[AiKeys] Could not keep when a model answered:', error instanceof Error ? error.message : 'unknown');
    reportFailure('lib/ai-key-answered', '[AiKeys] Could not keep when a model answered', error);
  }
}
