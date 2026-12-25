import { prisma } from '@/lib/db';
import { allowedFileValue, FILE_CEILINGS, FILE_DEFAULTS, FILE_KEYS, type FileLimit, type FileValues } from './file-limit-values';

const setting = (key: FileLimit) => 'file-limit.' + key;

// A saved number above today's maximum (the maximum was lowered since it was saved) reads as the maximum, so it never takes
// the other numbers down with it and the panel can still save over it.
const capped = (key: FileLimit, value: unknown) => (typeof value === 'number' && value > FILE_CEILINGS[key] ? FILE_CEILINGS[key] : value);

// A missing row means the original default. A failed read or invalid stored value must
// never masquerade as a reset. No user, audit or unrelated settings leave this module.
export async function fileValues(): Promise<FileValues> {
  const rows = await prisma.appSetting.findMany({
    where: { key: { in: FILE_KEYS.map(setting) } }, select: { key: true, value: true },
  });
  const values = { ...FILE_DEFAULTS };
  for (const row of rows) {
    const key = FILE_KEYS.find(k => setting(k) === row.key);
    const value = key && capped(key, row.value);
    if (!key || !allowedFileValue(key, value)) throw new Error('FILE_LIMIT_INVALID');
    values[key] = value;
  }
  return values;
}

/** How long the public read answers from what it just read. */
const RECENT_MS = 5_000;
let recent: { until: number; values: Promise<FileValues> } | null = null;

/** The numbers for the public read, which anyone may ask for as often as they like: one look at the database every few seconds. */
export function recentFileValues(): Promise<FileValues> {
  if (!recent || recent.until <= Date.now()) {
    const values = fileValues();
    recent = { until: Date.now() + RECENT_MS, values };
    // A read that failed is not kept
    values.catch(() => { if (recent?.values === values) recent = null; });
  }
  return recent.values;
}

export function forgetRecentFileValues() {
  recent = null;
}

// Separate keys avoid clobbering another field when two settings panels are open.
export async function saveFileValue(field: FileLimit, value: number, updatedById: string) {
  if (!allowedFileValue(field, value)) throw new Error('FILE_LIMIT_INVALID');
  const key = setting(field);
  await prisma.appSetting.upsert({
    where: { key }, create: { key, value, updatedById }, update: { value, updatedById },
  });
  forgetRecentFileValues();
}

export async function computerInputBytes() {
  const row = await prisma.appSetting.findUnique({
    where: { key: setting('computerInputMb') }, select: { value: true },
  });
  const mb = row ? capped('computerInputMb', row.value) : FILE_DEFAULTS.computerInputMb;
  if (!allowedFileValue('computerInputMb', mb)) throw new Error('FILE_LIMIT_INVALID');
  return mb * 1024 * 1024;
}
