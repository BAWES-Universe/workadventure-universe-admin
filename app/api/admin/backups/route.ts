import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { BACKUP_RANGES, checkBackupSettings, getBackupSettings, listBackups, saveBackupSettings, type BackupRun } from '@/lib/backup-status';

export const runtime = 'nodejs';

const refused = () => NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });

/** A program's own error text is kept and sent to Sentry, never shown: pages say the cause in plain words. */
const withoutRawErrors = (run: BackupRun | undefined) => run && { ...run, items: run.items.map((item) => ({ ...item, error: undefined })) };

/**
 * GET /api/admin/backups - each place that is backed up: its last run, its last good one, what failed, whether it has
 * gone quiet, and the settings with the range each can take.
 */
export async function GET(request: NextRequest) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return refused();
  try {
    const [settings, sources] = await Promise.all([getBackupSettings(), listBackups()]);
    return NextResponse.json({ settings, ranges: BACKUP_RANGES, sources: sources.map((source) => ({ ...source, full: withoutRawErrors(source.full), deletions: withoutRawErrors(source.deletions) })) });
  } catch (error) {
    console.error('[Backups] Could not list:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

/**
 * PATCH /api/admin/backups { hourUtc?, keepDaily?, keepWeekly?, keepMonthly?, dropPercent?, minimumDays?, wholeDays?,
 * repackGigabytes?, commandMinutes?, acceptDrops? } - changes only the values it names. `acceptDrops: true` says that what is held really is that small;
 * with `seenAt`, only what had been taken by then.
 */
export async function PATCH(request: NextRequest) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return refused();
  const checked = checkBackupSettings(await request.json().catch(() => null));
  if (!checked.ok) return NextResponse.json({ error: checked.error }, { status: 400 });
  try {
    return NextResponse.json({ settings: await saveBackupSettings(checked.value, user.id) });
  } catch (error) {
    console.error('[Backups] Could not save the settings:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
