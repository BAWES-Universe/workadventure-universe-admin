import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { requireServiceToken } from '@/lib/service-tokens';
import { corsHeaders } from '@/lib/cors';
import { whileNotPurged } from '@/lib/brick-purge-lock';
import { reportFailure } from '@/lib/report-failure';

export const runtime = 'nodejs';

/**
 * OPTIONS /api/bots/test/results
 * Handle CORS preflight
 */
export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request) });
}

/**
 * POST /api/bots/test/results
 * Store test results for regression testing
 * 
 * Auth: BOT_SERVICE_TOKEN
 */
export async function POST(request: NextRequest) {
  try {
    requireServiceToken(request);

    const body = await request.json();

    const {
      testId,
      botId,
      testSuite,
      results,
      passed,
    } = body;

    if (!testId || !results || passed === undefined) {
      return NextResponse.json(
        { error: 'testId, results, and passed are required' },
        { status: 400, headers: corsHeaders(request) }
      );
    }

    // Upsert test result (update if exists). One that names a Brick is written under the lock a purge takes, after looking for its marker
    // again, so a purge cannot leave it behind; a Brick that was purged keeps nothing (answered as stored, so the bot server does not retry)
    const write = (db: Pick<typeof prisma, 'botsTestResult'>) =>
      db.botsTestResult.upsert({
        where: { testId },
        update: {
          botId: botId || null,
          testSuite: testSuite || null,
          results,
          passed,
        },
        create: {
          testId,
          botId: botId || null,
          testSuite: testSuite || null,
          results,
          passed,
        },
      });
    if (botId) await whileNotPurged(botId, (tx) => write(tx));
    else await write(prisma);

    return NextResponse.json(
      { status: 'stored' },
      { headers: corsHeaders(request) }
    );
  } catch (error: any) {
    if (error.message === 'Unauthorized: Invalid service token') {
      return NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401, headers: corsHeaders(request) }
      );
    }

    console.error('Error storing test result:', error);
    reportFailure('api/bots/test/results', 'Error storing test result', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500, headers: corsHeaders(request) }
    );
  }
}
