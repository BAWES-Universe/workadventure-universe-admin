import { NextRequest } from 'next/server';
import { asWebsiteBotServer, parsed } from '@/lib/website-http';
import { askForPerson, handoffSchema } from '@/lib/website-visitors';

export const runtime = 'nodejs';

/**
 * POST /api/website-brick/handoffs - "Talk to a person" (item 73): records the request once under its id and answers what to
 * put in the team's chat ({ state: "deliver" }), or where it already stands. The same id again never sends twice.
 */
export async function POST(request: NextRequest) {
  return asWebsiteBotServer(request, async () => askForPerson(await parsed(request, handoffSchema)));
}
