import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { BACKUP_RANGES, checkBackupSettings, getBackupSettings, listBackups, saveBackupSettings } from '@/lib/backup-status';

export const runtime = 'nodejs';

const refused = () => NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });

/**
 * GET /api/admin/backups - each place that is backed up: its last run, its last good one, what failed and why, whether it
 * has gone quiet, and the settings with the range each can take.
 */
export async function GET(request: NextRequest) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return refused();
  try {
    const [settings, sources] = await Promise.all([getBackupSettings(), listBackups()]);
    return NextResponse.json({ settings, ranges: BACKUP_RANGES, sources });
  } catch (error) {
    console.error('[Backups] Could not list:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

/** PATCH /api/admin/backups { hourUtc?, keepDaily?, keepWeekly?, keepMonthly? } - changes only the values it names. */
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
