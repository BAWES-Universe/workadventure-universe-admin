import { prisma } from '@/lib/db';
import { allowedFileValue, FILE_DEFAULTS, FILE_KEYS, type FileLimit, type FileValues } from './file-limit-values';

const setting = (key: FileLimit) => 'file-limit.' + key;

// A missing row means the original default. A failed read or invalid stored value must
// never masquerade as a reset. No user, audit or unrelated settings leave this module.
export async function fileValues(): Promise<FileValues> {
  const rows = await prisma.appSetting.findMany({
    where: { key: { in: FILE_KEYS.map(setting) } }, select: { key: true, value: true },
  });
  const values = { ...FILE_DEFAULTS };
  for (const row of rows) {
    const key = FILE_KEYS.find(k => setting(k) === row.key);
    if (!key || !allowedFileValue(key, row.value)) throw new Error('FILE_LIMIT_INVALID');
    values[key] = row.value;
  }
  return values;
}

// Separate keys avoid clobbering another field when two settings panels are open.
export async function saveFileValue(field: FileLimit, value: number, updatedById: string) {
  if (!allowedFileValue(field, value)) throw new Error('FILE_LIMIT_INVALID');
  const key = setting(field);
  await prisma.appSetting.upsert({
    where: { key }, create: { key, value, updatedById }, update: { value, updatedById },
  });
}

export async function computerInputBytes() {
  const row = await prisma.appSetting.findUnique({
    where: { key: setting('computerInputMb') }, select: { value: true },
  });
  const mb = row ? row.value : FILE_DEFAULTS.computerInputMb;
  if (!allowedFileValue('computerInputMb', mb)) throw new Error('FILE_LIMIT_INVALID');
  return mb * 1024 * 1024;
}
