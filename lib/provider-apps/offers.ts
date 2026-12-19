import { topApps } from '@/lib/provider-apps/directory';
import { readOverrides } from '@/lib/app-adapter/settings';
import { resolveApp } from '@/lib/provider-apps/resolve';

/** The most Apps offered in chat that the person did not connect themselves (their own are always there). */
export const OFFER_MAX = 20;

/**
 * Which ready-made Apps a Brick may offer: the ones the person already has, the ones a super admin added by hand (a short list), and the
 * most connected in Universe (or the first matches of what they are looking for), never the whole list of two thousand.
 */
export async function readyMadeToOffer(ownKeys: readonly string[], q?: string): Promise<{ key: string; name: string; enabled: boolean; keyed: boolean }[]> {
  const byHand = [...(await readOverrides())].filter(([, override]) => override.name).map(([key]) => key);
  const [own, added, top] = await Promise.all([Promise.all(ownKeys.map((key) => resolveApp(key))), Promise.all(byHand.map((key) => resolveApp(key))), topApps(q ?? '', OFFER_MAX)]);
  const found = new Map<string, { key: string; name: string; enabled: boolean; keyed: boolean }>();
  for (const app of own) if (app) found.set(app.key, { key: app.key, name: app.name, enabled: app.enabled, keyed: app.connect === 'key' });
  // An App the provider does not list, added by a super admin, is offered with the rest
  for (const app of added) if (app && !app.fromProvider && app.enabled && !found.has(app.key)) found.set(app.key, { key: app.key, name: app.name, enabled: true, keyed: app.connect === 'key' });
  for (const app of top) if (!found.has(app.key)) found.set(app.key, { key: app.key, name: app.name, enabled: true, keyed: app.keyed });
  return [...found.values()];
}
