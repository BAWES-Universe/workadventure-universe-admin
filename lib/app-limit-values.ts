import { METER_RANGES } from './meter-values';

// Sources are the numbered references in universe-ux, connecting Apps, revision 3.
// They are displayed as references so the controls need no vendor-specific wording.
export const APP_LIMITS_RECOMMENDED = {
  adminWarning: 80, adminFull: 100, personWarning: 80, noticeDays: 30,
  appUseMemberCeilingMicros: 2_000_000, appUseCeilingMicros: 29_000_000,
  appUseMicros: null, instantMonthlyMicros: 2_000_000, rolloutBudgetMicros: null,
  purchaseMinimumMicros: 5_000_000, purchaseSuggestedMicros: 10_000_000,
  surchargePercent: 0, expiryMonths: 12,
};
export type AppKey = keyof typeof APP_LIMITS_RECOMMENDED;
export type AppValues = Record<AppKey, number | null>;
export type AppChange = { key: AppKey; before: number | null; after: number | null; effective: string };
export type AppVersion = { revision: number; at: string; actor: string; active: AppValues; pending: AppChange[]; changes: AppChange[]; funding: string[]; accountBudget: boolean };
export const appKeys = Object.keys(APP_LIMITS_RECOMMENDED) as AppKey[];
export const appMeterKeys = ['appUseMemberCeilingMicros', 'appUseCeilingMicros', 'appUseMicros', 'rolloutBudgetMicros'] as const;
export const appFields: Record<AppKey, [string, string, string]> = {
  adminWarning: ['Admin warning (%)', 'D1 · S3', 'Warn when shared credit reaches this share, including keyed calls and account fees.'],
  adminFull: ['Second admin alert (%)', 'D1 · S3', 'Send another alert at this share of shared credit.'],
  personWarning: ['Personal warning (%)', 'D6 · S3', 'Warn once per month here and again when used up. The second warning always applies.'],
  noticeDays: ['Advance notice (days)', 'D14 · S10', 'Minimum notice before a change to price or payer.'],
  appUseMemberCeilingMicros: ['Monthly allowance per person', 'M1 · S13a', 'Quick connect pauses for that person when used up.'],
  appUseCeilingMicros: ['Monthly quick connect Limit', 'M2 · S13', 'Pauses new reservations only. Existing holds stand.'],
  appUseMicros: ['One price per step', 'M3 · S1', 'Leave empty to use dated list prices.'],
  instantMonthlyMicros: ['Monthly Instant Apps credit', 'M4 · S15–17', 'For each signed-in person. Unused monthly credit expires at renewal.'],
  rolloutBudgetMicros: ['Monthly issuing budget', 'M5 · Grant rules', 'Issued plus still due. A cut pauses new grants only. Replacements still count.'],
  purchaseMinimumMicros: ['Minimum purchase', 'M6 · S18', 'Terms for when buying opens. Buying is unavailable today.'],
  purchaseSuggestedMicros: ['Suggested purchase', 'M6 · S18', 'Shown without selecting it for the buyer.'],
  surchargePercent: ['Card surcharge (%)', 'M6 · S18', 'Universe absorbs processing costs. A change needs separate approval.'],
  expiryMonths: ['Bought credit expiry (months)', 'M6 · S5, S15, S18', 'Measured from the purchase date.'],
};
export const moneyKey = (k: AppKey) => k.endsWith('Micros');

export function validValues(values: AppValues) {
  for (const k of appKeys) {
    const v = values[k];
    if (v === null && (k === 'appUseMicros' || appMeterKeys.some(key => key === k) || k === 'instantMonthlyMicros')) continue;
    const range = METER_RANGES[k as keyof typeof METER_RANGES];
    const max = range?.max ?? (moneyKey(k) ? METER_RANGES.rolloutBudgetMicros.max : k === 'expiryMonths' || k === 'noticeDays' ? 3650 : 100);
    if (v === null || !Number.isSafeInteger(v) || v < (moneyKey(k) || k === 'surchargePercent' ? 0 : 1) || v > max) return false;
  }
  return values.adminWarning! < values.adminFull! && values.personWarning! < 100
    && values.purchaseMinimumMicros! > 0 && values.purchaseMinimumMicros! <= values.purchaseSuggestedMicros!
    && values.surchargePercent === APP_LIMITS_RECOMMENDED.surchargePercent;
}

export function applyDue(v: AppVersion, now: Date) {
  const active = { ...v.active };
  const pending = v.pending.filter(change => {
    if (Date.parse(change.effective) > now.getTime()) return true;
    active[change.key] = change.after;
    return false;
  });
  return { ...v, active, pending };
}

export function effectiveDate(key: AppKey, before: number | null, after: number | null, days: number, now: Date) {
  const renewal = (key === 'instantMonthlyMicros' && (after ?? 0) < (before ?? 0))
    || (key === 'appUseMemberCeilingMicros' && after !== null && (before === null || after < before));
  if (!renewal && key !== 'appUseMicros') return now;
  const date = new Date(now);
  date.setUTCDate(date.getUTCDate() + days);
  if (!renewal) return date;
  const start = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
  return start === date.getTime() ? date : new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1));
}

export function proposeLimits(current: AppVersion, patch: Partial<AppValues>, now: Date): AppVersion {
  const v = applyDue(current, now);
  const changes: AppChange[] = [];
  const funding = new Set<string>();
  for (const [raw, after] of Object.entries(patch)) {
    const key = raw as AppKey;
    if (!appKeys.includes(key) || (after === null && key !== 'appUseMicros')) throw new Error('Invalid setting');
    const before = v.active[key];
    if (before === after && !v.pending.some(p => p.key === key)) continue;
    const effective = effectiveDate(key, before, after, current.active.noticeDays!, now);
    const change = { key, before, after, effective: effective.toISOString() };
    changes.push(change);
    v.pending = v.pending.filter(p => p.key !== key);
    if (effective > now) v.pending.push(change);
    else v.active[key] = after;
    if (key === 'appUseMicros' || ((after ?? 0) > (before ?? 0) && ['appUseMemberCeilingMicros','appUseCeilingMicros','instantMonthlyMicros','rolloutBudgetMicros'].includes(key))) {
      funding.add('Apps');
      if (key === 'rolloutBudgetMicros') funding.add('computers');
    }
  }
  if (!changes.length || !validValues({ ...current.active, ...patch })) throw new Error('Check the values and alert order.');
  return { ...v, revision: v.revision + 1, changes, funding: [...funding], at: now.toISOString() };
}
