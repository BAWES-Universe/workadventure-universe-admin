import type { Prisma } from '@prisma/client';
import { applyDue, appMeterKeys, type AppVersion } from './app-limit-values';
import type { MeterSettings } from './meter-values';

export const APP_LIMIT_PREFIX = 'apps.limit.';
type Reader = Pick<Prisma.TransactionClient, 'appSetting'>;
export async function lastAppVersion(db: Reader, now: Date) {
  const row = await db.appSetting.findFirst({ where: { key: { startsWith: APP_LIMIT_PREFIX } }, orderBy: { key: 'desc' } });
  return row ? applyDue(row.value as unknown as AppVersion, now) : null;
}

// Unrelated meter settings remain on their existing path. Only a value approved
// for this particular field overrides legacy data.
export async function withAppLimits(db: Reader, settings: MeterSettings): Promise<MeterSettings> {
  if (!db.appSetting.findFirst) return settings;
  const version = await lastAppVersion(db, new Date());
  if (!version) return settings;
  for (const key of appMeterKeys) {
    if (key !== 'rolloutBudgetMicros' || !version.accountBudget) settings[key] = version.active[key];
  }
  return settings;
}
