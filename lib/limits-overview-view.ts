/**
 * The short Limits page's words and shapes, with no database in them: the page and its route read the same ones.
 * Money is kept in millionths of a dollar and shown in dollars. Nothing here has a built-in amount: a row shows what is saved.
 */

import type { MoneyDefaultView } from '@/lib/grants-view';
import { usd } from '@/lib/grants-view';

/** The shared limits, in the order the page lists them. */
export type SharedKey = 'apps' | 'computers' | 'voice' | 'gifts';

export interface SharedLimit {
  key: SharedKey;
  /** As saved: millionths of a dollar, or seconds for voice. Null when nobody has set one. */
  limit: number | null;
  used: number;
  /** No room for one more use, though the sum may say a little is left. */
  full?: boolean;
}

/** How many ran out of what each person gets, and how much most people used. */
export interface RanOut {
  ranOut: number;
  /** People who used any of it; null when only those turned away are known. */
  of: number | null;
  period: 'last month' | 'this month';
  /** The middle person's share of the limit, 0 to 1; null when not known. */
  middleShare: number | null;
}

export interface LimitsOverview {
  each: {
    aiReplies: { signedIn: number; guest: number; windowHours: number };
    computers: MoneyDefaultView;
    instant: MoneyDefaultView;
    /** Bytes of result files one person may keep. */
    files: number | null;
    appUses: number | null;
  };
  together: SharedLimit[];
  stats: { aiReplies?: RanOut; computers?: RanOut; appUses?: RanOut };
}

export const SHARED_NAME: Record<SharedKey, string> = { apps: 'Apps', computers: 'Computers', voice: 'Voice', gifts: 'Gifts and extra' };

/** "61% used", "Not set", or "Stopped" for a limit of 0. Never says 100% while something is left. */
export function sharedState(row: SharedLimit): { words: string; share: number | null } {
  if (row.limit === null) return { words: 'Not set', share: null };
  if (row.limit === 0) return { words: 'Set to 0', share: null };
  const share = row.full ? 1 : Math.min(1, Math.max(0, row.used / row.limit));
  // Rounded down, so it never says 50% before the 50% warning does
  const percent = share >= 1 ? 100 : Math.min(99, Math.floor(share * 100));
  return { words: `${percent}% used`, share };
}

export function moneyEachWords(view: MoneyDefaultView): string {
  if (!view.set) return 'Not set';
  if (view.interval === 'none' || view.amountMicros === null) return 'None';
  const who = view.recipients && view.recipients.kind !== 'all' ? ', for some people' : '';
  return `${usd(view.amountMicros)} ${view.interval === 'monthly' ? 'a month' : 'once'}${who}`;
}

export function bytesWords(bytes: number | null): string {
  if (bytes === null) return 'Not set';
  if (bytes >= 1024 ** 3) return `${+(bytes / 1024 ** 3).toFixed(1)} GB`;
  return `${+(bytes / 1024 ** 2).toFixed(1)} MB`;
}

/** "2 of 140 people ran out last month." and, when known, how much most used. */
export function ranOutWords(stat: RanOut): string {
  const people = stat.of === null ? `${stat.ranOut.toLocaleString('en')} ${stat.ranOut === 1 ? 'person' : 'people'}` : `${stat.ranOut.toLocaleString('en')} of ${stat.of.toLocaleString('en')} people`;
  const first = `${people} ran out ${stat.period}.`;
  if (stat.middleShare === null) return first;
  const most = stat.middleShare < 1 / 3 ? 'Most used less than a third.' : stat.middleShare < 1 / 2 ? 'Most used less than half.' : stat.middleShare < 1 ? 'Most used more than half.' : 'Most used all of it.';
  return `${first} ${most}`;
}
