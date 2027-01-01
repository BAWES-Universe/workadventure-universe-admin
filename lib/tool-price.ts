import { prisma } from '@/lib/db';
import { getInstantLimits } from '@/lib/instant/state';
import { admitInstantTool, holdFor, instantAppOf } from '@/lib/instant/values';
import { offeredName, readActions } from '@/lib/added-apps/values';

/**
 * What one use of a paid action costs the person, for every App Universe pays for: the research Apps of the table and the Apps a super
 * admin added with Universe's key. The one place that answers it, so a card, a standing yes and a charge never disagree.
 *
 * `ceilingMicros` is the most one use may take from their credit, after any markup. `version` changes whenever that could go up, so a
 * yes given for an older price is asked again. Null: nobody has a price for it (not paid by Universe, or never run at a price).
 */
export interface ToolPrice {
  ceilingMicros: number;
  /** Who makes the App, as people know them. */
  company: string;
  version: string;
}

export type PricedAction =
  /** An action of an App a super admin added: the App's list key (`catalogKey` of the person's connection) and the name the Brick knows the action by. */
  | { kind: 'added'; entryKey: string; tool: string }
  /** A research tool of the table: what it costs depends on what is asked of it. */
  | { kind: 'instant'; tool: string; args: unknown };

export async function toolPrice(action: PricedAction): Promise<ToolPrice | null> {
  if (action.kind === 'instant') {
    const admitted = admitInstantTool(action.tool, action.args);
    if (!admitted.ok) return null;
    const { markupBps } = await getInstantLimits();
    return {
      ceilingMicros: holdFor(admitted.topMicros, markupBps),
      company: instantAppOf(admitted.toolkit)?.name ?? admitted.toolkit,
      version: `${admitted.priceVersion}:${markupBps ?? 0}`,
    };
  }
  const entry = await prisma.appCatalogEntry.findFirst({ where: { key: action.entryKey, access: 'universe', enabled: true }, select: { name: true, company: true, actions: true } });
  const matches = readActions(entry?.actions).filter((one) => offeredName(action.entryKey, one.name, one.nameVersion) === action.tool);
  const found = matches[0];
  if (!entry || matches.length !== 1 || found.priceMicros === 0) return null;
  // The price is its own version: any change of it is a new one
  return { ceilingMicros: found.priceMicros, company: entry.company || entry.name, version: String(found.priceMicros) };
}
