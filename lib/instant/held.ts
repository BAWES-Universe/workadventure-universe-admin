import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { getInstantLimits } from '@/lib/instant/state';
import { instantCatalog } from '@/lib/instant/values';

/**
 * A tool whose run cost more than its top price is not offered again while that price is still below what was charged: the price
 * list the service publishes may not have moved, so a clean read of it proves nothing about this tool. The rest of Instant comes
 * back as usual. It is offered again once our price covers the charge, or after the time a stop is forgotten (Limits), when one
 * more run shows what it costs now.
 */

const KEY = 'instant-held-tools';

export interface HeldTool {
  chargedMicros: number;
  at: string;
}

type SettingsDb = Pick<typeof prisma, 'appSetting'>;

function parse(value: unknown): Record<string, HeldTool> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value as Record<string, Partial<HeldTool>>).filter(([, held]) => typeof held?.chargedMicros === 'number' && typeof held.at === 'string'),
  ) as Record<string, HeldTool>;
}

/** Keeps what a run of this tool cost. Inside the transaction that stops Instant for it, which holds the state lock. */
export async function holdInstantTool(tx: Prisma.TransactionClient, tool: string, chargedMicros: number, at: Date = new Date()): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('instant:state'))`;
  const saved = parse((await tx.appSetting.findUnique({ where: { key: KEY } }))?.value);
  const before = saved[tool];
  const value = { ...saved, [tool]: { chargedMicros: Math.max(chargedMicros, before?.chargedMicros ?? 0), at: at.toISOString() } } as unknown as Prisma.InputJsonValue;
  await tx.appSetting.upsert({ where: { key: KEY }, create: { key: KEY, value }, update: { value } });
}

/** The tools held now. A read that fails throws: a held tool is never offered on a guess. */
export async function heldInstantTools(now: Date = new Date(), db: SettingsDb = prisma): Promise<Record<string, HeldTool>> {
  const saved = parse((await db.appSetting.findUnique({ where: { key: KEY } }))?.value);
  if (Object.keys(saved).length === 0) return saved;
  const forgetAfter = (await getInstantLimits(db)).forgetStopsMinutes * 60_000;
  // Every tool is priced as one unit, so its top price is the catalog's
  const tops = new Map(instantCatalog().map((row) => [row.tool, row.fromMicros]));
  return Object.fromEntries(Object.entries(saved).filter(([tool, held]) => (tops.get(tool) ?? 0) < held.chargedMicros && tops.has(tool) && now.getTime() - Date.parse(held.at) < forgetAfter));
}
