import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { BACKUP_RANGES, getBackupSettings } from '@/lib/backup-status';
import { backupCards } from '@/lib/backup-view';
import { databaseBytes, orbitVersion, workingNow } from '@/lib/server-status';
import type { ServerView } from '@/lib/server-types';

export const runtime = 'nodejs';

/** GET /api/admin/server - what the Server page shows. The backup values are changed with PATCH /api/admin/backups. */
export async function GET(request: NextRequest) {
  const user = await getSessionUser(request);
  if (!user || !isSuperAdmin(user.email)) return NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });
  try {
    const [backups, settings, working, size] = await Promise.all([backupCards(), getBackupSettings(), workingNow(), databaseBytes()]);
    const view: ServerView = { backups, settings, ranges: BACKUP_RANGES, working, databaseBytes: size, version: orbitVersion() };
    return NextResponse.json(view);
  } catch (error) {
    console.error('[Server] Could not load the page:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
