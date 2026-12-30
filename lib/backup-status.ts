/**
 * What the nightly backup job (backup/) reports, and the few values it reads before each run. Both live in the app's own
 * settings table: one row of settings, and one row of results for each place that is backed up.
 */
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';

export interface BackupSettings {
  /** The hour of the nightly run, UTC. */
  hourUtc: number;
  keepDaily: number;
  keepWeekly: number;
  keepMonthly: number;
  /** A source that has this much less than at its last good copy, in percent, is held. */
  dropPercent: number;
  /** No copy is removed before it is this old. A week at least: a table emptied inside a large database goes unnoticed. */
  minimumDays: number;
  /** How long a whole copy, the kind a storage lock protects, is kept. The newest of each is never removed. */
  wholeDays: number;
  /** The most one night rewrites to clear removed data out of shared storage files, in gigabytes. */
  repackGigabytes: number;
  /** The longest any one step of a run may take. */
  commandMinutes: number;
}

/** Up to when an admin has accepted that what was held really is that small now. */
export type SavedBackupSettings = BackupSettings & { dropsAcceptedAt?: string };

export const BACKUP_DEFAULTS: BackupSettings = { hourUtc: 23, keepDaily: 7, keepWeekly: 4, keepMonthly: 6, dropPercent: 50, minimumDays: 7, wholeDays: 31, repackGigabytes: 20, commandMinutes: 180 };
export const BACKUP_RANGES: Record<keyof BackupSettings, [number, number]> = {
  hourUtc: [0, 23],
  keepDaily: [1, 365],
  keepWeekly: [0, 520],
  keepMonthly: [0, 120],
  dropPercent: [10, 99],
  minimumDays: [7, 90],
  wholeDays: [7, 365],
  repackGigabytes: [1, 1000],
  commandMinutes: [10, 1440],
};

const SETTINGS_KEY = 'backup-settings';
const STATUS_PREFIX = 'backup-status:';
const SOURCE = /^[a-z0-9-]{1,40}$/;
const HOUR = 3_600_000;
/** Overdue when two nightly runs have passed with no good one, or three hourly lists. */
const FULL_OVERDUE = 48 * HOUR;
const LIST_OVERDUE = 3 * HOUR;

export interface BackupItem {
  kind: string;
  name: string;
  ok: boolean;
  bytes?: number;
  files?: number;
  rows?: number;
  tablesRestored?: number;
  /** For a list: what it is a list of. */
  of?: string;
  /** The source suddenly has far less than before. Its older copies are kept until it recovers or is accepted. */
  held?: boolean;
  /** For a held item: when the held copy or list was taken. A later report that carries it on keeps the same time. */
  at?: string;
  /** Carried on from an earlier run by one that only tried again what had failed. */
  carried?: boolean;
  error?: string;
}

export interface BackupRun {
  startedAt: string;
  finishedAt: string;
  ok: boolean;
  items: BackupItem[];
}

export interface BackupReport extends BackupRun {
  source: string;
  type: 'full' | 'deletions';
}

interface Stored {
  full?: BackupRun;
  deletions?: BackupRun;
  lastGoodFullAt?: string;
  lastGoodDeletionsAt?: string;
}

export interface BackupSource extends Stored {
  source: string;
  overdue: boolean;
  deletionListOverdue: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isTime = (value: unknown): value is string => typeof value === 'string' && value.length <= 40 && !Number.isNaN(Date.parse(value));
const within = (key: keyof BackupSettings, value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= BACKUP_RANGES[key][0] && (value as number) <= BACKUP_RANGES[key][1];

function readSettings(value: unknown): SavedBackupSettings {
  const saved = isRecord(value) ? value : {};
  const settings: SavedBackupSettings = { ...BACKUP_DEFAULTS };
  for (const key of Object.keys(BACKUP_RANGES) as (keyof BackupSettings)[]) {
    const own = saved[key];
    if (within(key, own)) settings[key] = own;
  }
  if (isTime(saved.dropsAcceptedAt)) settings.dropsAcceptedAt = saved.dropsAcceptedAt;
  return settings;
}

/**
 * The saved values. A read that fails is thrown, never answered with the recommended values: the job then keeps the last
 * answer it had, so a database hiccup cannot shorten how long copies are kept.
 */
export async function getBackupSettings(): Promise<SavedBackupSettings> {
  const row = await prisma.appSetting.findUnique({ where: { key: SETTINGS_KEY } });
  return readSettings(row?.value);
}

export function checkBackupSettings(body: unknown, now = new Date()): { ok: true; value: Partial<SavedBackupSettings> } | { ok: false; error: string } {
  if (!isRecord(body) || Object.keys(body).length === 0) return { ok: false, error: 'Nothing to change' };
  const { seenAt, ...changes } = body;
  if (seenAt !== undefined && (changes.acceptDrops !== true || !isTime(seenAt))) return { ok: false, error: 'seenAt is a time, sent with acceptDrops' };
  const value: Partial<SavedBackupSettings> = {};
  for (const [name, own] of Object.entries(changes)) {
    if (name === 'acceptDrops') {
      if (own !== true) return { ok: false, error: 'acceptDrops can only be true' };
      // Only what the person had seen: never later than now
      const seen = isTime(seenAt) ? Math.min(Date.parse(seenAt), now.getTime()) : now.getTime();
      value.dropsAcceptedAt = new Date(seen).toISOString();
      continue;
    }
    if (!Object.hasOwn(BACKUP_RANGES, name)) return { ok: false, error: `Unknown value: ${name}` };
    const key = name as keyof BackupSettings;
    if (!within(key, own)) return { ok: false, error: `${key} must be a whole number from ${BACKUP_RANGES[key][0]} to ${BACKUP_RANGES[key][1]}` };
    value[key] = own;
  }
  return { ok: true, value };
}

export async function saveBackupSettings(change: Partial<SavedBackupSettings>, userId: string): Promise<SavedBackupSettings> {
  return prisma.$transaction(async (tx) => {
    const row = await tx.appSetting.findUnique({ where: { key: SETTINGS_KEY } });
    const saved = readSettings(row?.value);
    const next = { ...saved, ...change };
    // An accept is never taken back by a page that had seen less
    if (saved.dropsAcceptedAt && change.dropsAcceptedAt && Date.parse(saved.dropsAcceptedAt) > Date.parse(change.dropsAcceptedAt)) next.dropsAcceptedAt = saved.dropsAcceptedAt;
    const value = next as unknown as Prisma.InputJsonValue;
    await tx.appSetting.upsert({ where: { key: SETTINGS_KEY }, create: { key: SETTINGS_KEY, value, updatedById: userId }, update: { value, updatedById: userId } });
    return next;
  });
}

function readItem(value: unknown): BackupItem | null {
  if (!isRecord(value) || typeof value.kind !== 'string' || typeof value.name !== 'string' || typeof value.ok !== 'boolean') return null;
  const item: BackupItem = { kind: value.kind.slice(0, 20), name: value.name.slice(0, 60), ok: value.ok };
  for (const key of ['bytes', 'files', 'rows', 'tablesRestored'] as const) {
    const number = value[key];
    if (typeof number === 'number' && Number.isFinite(number) && number >= 0) item[key] = number;
  }
  if (typeof value.of === 'string') item.of = value.of.slice(0, 20);
  if (value.held === true) item.held = true;
  if (isTime(value.at)) item.at = value.at;
  if (value.carried === true) item.carried = true;
  if (typeof value.error === 'string') item.error = value.error.slice(0, 500);
  return item;
}

/** A report from the job, or null when it is not one. */
export function readReport(body: unknown): BackupReport | null {
  if (!isRecord(body)) return null;
  const { source, type, startedAt, finishedAt, ok, items } = body;
  if (typeof source !== 'string' || !SOURCE.test(source)) return null;
  if (type !== 'full' && type !== 'deletions') return null;
  if (!isTime(startedAt) || !isTime(finishedAt) || typeof ok !== 'boolean' || !Array.isArray(items) || items.length > 200) return null;
  const read = items.map(readItem);
  if (read.some((item) => item === null)) return null;
  const all = read as BackupItem[];
  return { source, type, startedAt, finishedAt, ok: ok && all.every((item) => item.ok), items: all };
}

export async function saveReport({ source, type, ...run }: BackupReport): Promise<void> {
  const key = `${STATUS_PREFIX}${source}`;
  await prisma.$transaction(async (tx) => {
    const row = await tx.appSetting.findUnique({ where: { key } });
    const next: Stored = { ...(isRecord(row?.value) ? (row.value as Stored) : {}), [type]: run };
    if (type === 'full' && run.ok) next.lastGoodFullAt = run.finishedAt;
    // A full run takes the lists too. A list carried on from an earlier run is as old as that run
    const lists = run.items.filter((item) => item.kind === 'deletions');
    if (type === 'deletions' ? run.ok : lists.length > 0 && lists.every((item) => item.ok && !item.carried)) next.lastGoodDeletionsAt = run.finishedAt;
    const value = next as unknown as Prisma.InputJsonValue;
    await tx.appSetting.upsert({ where: { key }, create: { key, value }, update: { value } });
  });
}

/** Every place that has ever reported, with whether it has gone quiet. */
export async function listBackups(now = new Date()): Promise<BackupSource[]> {
  const rows = await prisma.appSetting.findMany({ where: { key: { startsWith: STATUS_PREFIX } }, orderBy: { key: 'asc' } });
  const late = (at: string | undefined, limit: number) => !at || now.getTime() - Date.parse(at) > limit;
  return rows.map((row) => {
    const stored = (isRecord(row.value) ? row.value : {}) as Stored;
    return {
      ...stored,
      source: row.key.slice(STATUS_PREFIX.length),
      overdue: late(stored.lastGoodFullAt, FULL_OVERDUE),
      deletionListOverdue: late(stored.lastGoodDeletionsAt, LIST_OVERDUE),
    };
  });
}
