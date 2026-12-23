import { NextRequest, NextResponse } from 'next/server';
import { getBackupSettings } from '@/lib/backup-status';
import { validateBackupToken } from '@/lib/service-tokens';

export const runtime = 'nodejs';

/** GET /api/backups/config - the hour of the nightly run and how long copies are kept, for the backup job. */
export async function GET(request: NextRequest) {
  if (!validateBackupToken(request)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  try {
    return NextResponse.json(await getBackupSettings());
  } catch (error) {
    console.error('[Backups] Could not read the settings:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
