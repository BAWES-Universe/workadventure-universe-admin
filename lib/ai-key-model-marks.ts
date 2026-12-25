import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { decryptApiKey } from '@/lib/encryption';
import { kindInfo } from '@/lib/ai-key-kinds';
import { cleanModelId, probeChat } from '@/lib/ai-key-models';
import { RECHECK_MS } from '@/lib/key-recheck';
import { refusedModels } from '@/lib/ai-key-model-list';
import { keyConfigWhere } from '@/lib/ai-key-refusals';
import { addNotice, clearNotices } from '@/lib/notices';

/** Writing which of a key's models work, and asking a refused one again (lib/ai-key-model-list.ts says what is kept). */

type MarkedKey = { providerId: string; endpoint: string | null; apiKeyEncrypted: string | null; settings: unknown; name?: string; ownerId?: string | null };

const NOTICE_KIND = 'ai-key-down';
/** Every notice about single models of one key starts with this (with a model: that model's). */
export const modelNoticePrefix = (providerId: string, model?: string) => `model:${providerId}:${model ? `${model}:` : ''}`;

/**
 * Changes the refused models of the key as it was read (one edited since is left alone), with its row held, so changes landing
 * together keep each other's. `change` returns null to write nothing. True when written.
 */
async function changeMarks(key: MarkedKey, change: (marks: Record<string, string>) => Record<string, string> | null): Promise<boolean> {
  const where = { providerId: key.providerId, ownerId: { not: null }, ...keyConfigWhere(key) };
  return await prisma.$transaction(async (tx) => {
    // A write that changes nothing takes the key's row until the transaction ends
    const held = await tx.botsAiProvider.updateMany({ where, data: { refusedInARow: { increment: 0 } } });
    if (held.count === 0) return false;
    const row = await tx.botsAiProvider.findUnique({ where: { providerId: key.providerId }, select: { settings: true } });
    const settings: Record<string, unknown> = { ...((row?.settings as Record<string, unknown> | null) ?? {}) };
    const next = change(refusedModels(settings));
    if (!next) return false;
    if (Object.keys(next).length > 0) settings.refusedModels = next;
    else delete settings.refusedModels;
    await tx.botsAiProvider.updateMany({ where, data: { settings: settings as Prisma.InputJsonValue } });
    return true;
  });
}

/**
 * Records models their provider refused, and takes out ones that answered. The owner is told once when a model stops working,
 * unless `quiet`: the caller tells them itself (a Brick it moved off the model).
 */
export async function markModels(key: MarkedKey, { refused = [], answered = [] }: { refused?: string[]; answered?: string[] }, { quiet = false }: { quiet?: boolean } = {}): Promise<void> {
  if (refused.length === 0 && answered.length === 0) return;
  // Kept under the id the provider is asked with, whichever name the caller holds
  const kind = kindInfo((key.settings as { kind?: unknown } | null)?.kind)?.kind;
  const ids = (models: string[]) => (kind ? models.map((model) => cleanModelId(model, kind)) : models);
  [refused, answered] = [ids(refused), ids(answered)];
  const now = new Date().toISOString();
  let added: string[] = [];
  let back: string[] = [];
  const written = await changeMarks(key, (marks) => {
    added = refused.filter((model) => !marks[model]);
    back = answered.filter((model) => marks[model]);
    if (refused.length === 0 && back.length === 0) return null;
    const next = { ...marks };
    for (const model of back) delete next[model];
    for (const model of refused) next[model] = now;
    return next;
  });
  if (written && key.ownerId) await tellOwner(key.ownerId, key, quiet ? [] : added, back, now);
}

/** A notice that can't be written or cleared changes nothing about what is served. */
async function tellOwner(ownerId: string, key: MarkedKey, added: string[], back: string[], at: string): Promise<void> {
  const label = kindInfo((key.settings as { kind?: unknown } | null)?.kind)?.label ?? 'The provider';
  try {
    for (const model of back) await clearNotices(ownerId, NOTICE_KIND, modelNoticePrefix(key.providerId, model));
    for (const model of added) {
      await addNotice({
        userId: ownerId,
        kind: NOTICE_KIND,
        dedupeKey: `${modelNoticePrefix(key.providerId, model)}${at}`,
        title: `${model} isn’t working on ${key.name ?? 'your key'}`,
        badge: 'Not working',
        body: `${label} refuses this model on your key. Bricks set to it use another model meanwhile, if one is allowed. Universe asks it again, at most every 5 minutes, and switches back when it answers.`,
        href: '/admin/you/ai-keys',
      });
    }
  } catch (error) {
    console.error('[AiKeys] Could not update the model notice:', error instanceof Error ? error.message : 'unknown');
  }
}

/** Whether this model answers one tiny reply now. */
async function answers(key: MarkedKey, model: string): Promise<boolean> {
  const info = kindInfo((key.settings as { kind?: unknown } | null)?.kind);
  if (!info) return false;
  let apiKey: string | undefined;
  try {
    apiKey = key.apiKeyEncrypted ? decryptApiKey(key.apiKeyEncrypted) : undefined;
  } catch {
    return false;
  }
  const chat = await probeChat({ kind: info.kind, address: key.endpoint ?? undefined, apiKey, model, withTool: true });
  return chat.ok || chat.reason === 'request';
}

/**
 * Asks the key's refused models again while a Brick needs the key, each at most once in RECHECK_MS (claimed with the row held, so
 * many requests make one call), the same rhythm a Down key is checked at. A model comes back only by answering itself. Never
 * throws: the Brick is served meanwhile whatever happens here.
 */
export async function askRefusedModelsIfDue(key: MarkedKey, now = new Date()): Promise<void> {
  for (const [model, last] of Object.entries(refusedModels(key.settings))) {
    if (now.getTime() - Date.parse(last) < RECHECK_MS) continue;
    try {
      const claimed = await changeMarks(key, (marks) => (marks[model] === last ? { ...marks, [model]: now.toISOString() } : null));
      if (claimed && (await answers(key, model))) await markModels(key, { answered: [model] });
    } catch (error) {
      console.error('[AiKeys] Could not ask a refused model again:', error instanceof Error ? error.message : 'unknown');
    }
  }
}

/** "Check now" asks every refused model again, not only the check model. */
export async function askRefusedModelsNow(key: MarkedKey): Promise<void> {
  for (const model of Object.keys(refusedModels(key.settings))) {
    if (await answers(key, model)) await markModels(key, { answered: [model] });
  }
}
