import { NextRequest } from 'next/server';
import { z } from 'zod';
import { getClientIp } from '@/lib/utils';
import { asVisitor, parsed } from '@/lib/website-http';
import { startVisitor } from '@/lib/website-visitors';

export const runtime = 'nodejs';

/** POST /api/website/:key/visitors { site, lang } - "Start chatting". Nothing is kept about a visitor before this. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  return asVisitor(async () => {
    const body = await parsed(request, z.object({ site: z.string().max(300), lang: z.string().max(20).optional() }).strict());
    return startVisitor({ siteKey: key, site: body.site, lang: body.lang, ip: getClientIp(request) });
  });
}
