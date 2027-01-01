import * as Sentry from '@sentry/nextjs';
import { NextRequest, NextResponse } from 'next/server';
import { readReport, saveReport } from '@/lib/backup-status';
import { validateBackupToken } from '@/lib/service-tokens';

export const runtime = 'nodejs';

/** POST /api/backups/report - the backup job says what happened. Its own token, which can do nothing else. */
export async function POST(request: NextRequest) {
  if (!validateBackupToken(request)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const report = readReport(await request.json().catch(() => null));
  if (!report) return NextResponse.json({ error: 'Not a backup report' }, { status: 400 });
  if (!report.ok) {
    Sentry.captureMessage('A backup failed', {
      level: 'error',
      fingerprint: ['backup-failed', report.source],
      tags: { area: 'backup', source: report.source, type: report.type },
      extra: { startedAt: report.startedAt, failed: report.items.filter((item) => !item.ok) },
    });
  }
  try {
    await saveReport(report);
    return NextResponse.json({ saved: true });
  } catch (error) {
    console.error('[Backups] Could not save a report:', error);
    Sentry.captureException(error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
