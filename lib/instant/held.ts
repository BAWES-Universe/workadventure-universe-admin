import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { getInstantLimits } from '@/lib/instant/state';
import { INSTANT_PRICE_VERSION, instantCallFeeMicros, instantCatalog } from '@/lib/instant/values';

/**
 * A tool whose run cost more than its top price is not offered again while that price is still below what was charged: the price
 * list the service publishes may not have moved, so a clean read of it proves nothing about this tool. The rest of Instant comes
 * back as usual. It is offered again once our price covers the charge, or after the time a stop is forgotten (Limits), when one
 * more run shows what it costs now.
 */

const KEY = 'instant-held-tools';

export interface HeldTool {
  chargedMicros: number;
  /** How many priced units that run could cost at most (pages of an Exa read; one for a search). */
  units: number;
  at: string;
}

type SettingsDb = Pick<typeof prisma, 'appSetting'>;

/** What a run of the tool is priced at now: each unit, and the call fee on top. Null for a tool no longer in the table. */
function priceOf(tool: string): { unit: number; fee: number } | null {
  const row = instantCatalog().find((one) => one.tool === tool);
  return row ? { unit: row.fromMicros - instantCallFeeMicros(), fee: instantCallFeeMicros() } : null;
}

function parse(value: unknown): Record<string, HeldTool> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value as Record<string, Partial<HeldTool>>).filter(([, held]) => typeof held?.chargedMicros === 'number' && typeof held.units === 'number' && typeof held.at === 'string'),
  ) as Record<string, HeldTool>;
}

/** Whether a hold is still within the time a stop is remembered. */
const remembered = (held: HeldTool, now: Date, forgetAfterMs: number): boolean => now.getTime() - Date.parse(held.at) < forgetAfterMs;

/**
 * Keeps what a run of this tool cost, and for how many units. Inside the transaction that stops Instant for it, which holds the
 * state lock. Whether it holds is decided against today's price for as many units. A run saved before units were kept has them
 * worked out from its top price, which only today's table can do.
 */
export async function holdInstantTool(tx: Prisma.TransactionClient, run: { toolSlug: string; topMicros: bigint | number; priceVersion: string; units: number | null }, chargedMicros: number, at: Date = new Date()): Promise<void> {
  const price = priceOf(run.toolSlug);
  if (!price) return;
  const units = run.units ?? (run.priceVersion === INSTANT_PRICE_VERSION ? Math.max(1, Math.round((Number(run.topMicros) - price.fee) / price.unit)) : null);
  if (units === null) return;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('instant:state'))`;
  const saved = parse((await tx.appSetting.findUnique({ where: { key: KEY } }))?.value);
  const next: HeldTool = { chargedMicros, units, at: at.toISOString() };
  // Of two charges still remembered, the dearer one per unit is the one our price has to cover
  const before = saved[run.toolSlug];
  const perUnit = (held: HeldTool): number => (held.chargedMicros - price.fee) / held.units;
  const kept = before && remembered(before, at, (await getInstantLimits(tx)).forgetStopsMinutes * 60_000) && perUnit(before) > perUnit(next) ? { ...before, at: next.at } : next;
  const value = { ...saved, [run.toolSlug]: kept } as unknown as Prisma.InputJsonValue;
  await tx.appSetting.upsert({ where: { key: KEY }, create: { key: KEY, value }, update: { value } });
}

/** The tools held now. A read that fails throws: a held tool is never offered on a guess. */
export async function heldInstantTools(now: Date = new Date(), db: SettingsDb = prisma): Promise<Record<string, HeldTool>> {
  const saved = parse((await db.appSetting.findUnique({ where: { key: KEY } }))?.value);
  if (Object.keys(saved).length === 0) return saved;
  const forgetAfter = (await getInstantLimits(db)).forgetStopsMinutes * 60_000;
  return Object.fromEntries(
    Object.entries(saved).filter(([tool, held]) => {
      // Like with like: what today's price gives a run of as many units, against what that run was charged
      const price = priceOf(tool);
      return !!price && price.unit * held.units + price.fee < held.chargedMicros && remembered(held, now, forgetAfter);
    }),
  );
}
