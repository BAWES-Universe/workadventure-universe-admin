import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { brickJson, brickOwner } from '@/lib/brick-api';
import { corsHeaders } from '@/lib/cors';
import { listDriveFiles, type DriveListQuery } from '@/lib/drive-files';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

/**
 * GET /api/bricks/drive/files - one list of every file in the person's Drive (sent, made and computer results), 50 at a
 * time. Filters: `brick`, `type`, `from=sent|made`, `date=today|7d|30d|YYYY-MM` with `tz` (an IANA name), `q` (words in
 * the name), `sort=newest|name|size`, `cursor` (the `nextCursor` of the page before) and `limit`. What it answers is
 * described in lib/drive-files.
 */
export async function GET(request: NextRequest) {
  try {
    const owner = await brickOwner(request);
    if (owner.response) return owner.response;
    const params = new URL(request.url).searchParams;
    const limit = params.get('limit');
    const page = await listDriveFiles(owner.userId, {
      botId: params.get('brick'),
      type: params.get('type') as DriveListQuery['type'],
      from: params.get('from') as DriveListQuery['from'],
      date: params.get('date'),
      timeZone: params.get('tz'),
      sort: params.get('sort') as DriveListQuery['sort'],
      search: params.get('q'),
      cursor: params.get('cursor'),
      limit: limit === null ? null : Number(limit),
    });
    if (!page) return brickJson(request, { error: 'Unknown filter or place in the list' }, 400);
    return brickJson(request, page);
  } catch (error) {
    Sentry.captureException(error, { tags: { area: 'drive', step: 'files' } });
    console.error('[Drive] The list of files failed:', error instanceof Error ? error.message : 'unknown error');
    return brickJson(request, { error: 'Internal server error' }, 500);
  }
}
