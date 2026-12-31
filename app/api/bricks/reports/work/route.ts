import { NextRequest } from 'next/server';
import { z } from 'zod';
import { json, preflight, readBody, serviceRoute } from '@/lib/bot-action-api';
import { REPORT_EFFECTS, REPORT_FAILURES } from '@/lib/brick-reports';
import { EVENT_KEY, REPORT_TOOLS, VERSION, reasonsFor } from '@/lib/report-codes';
import { acknowledgeDiagnostic, acknowledgeFix, caseBySymptom, claimDiagnostic, claimFixNotice } from '@/lib/report-delivery';

export const runtime = 'nodejs';
export async function OPTIONS(request: NextRequest) {
  return preflight(request);
}

const schema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('claim'), release: z.string().regex(VERSION).optional() }).strict(),
  z.object({ action: z.literal('event'), key: z.string().regex(EVENT_KEY) }).strict(),
  z.object({ action: z.literal('notice'), key: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
  z.object({ action: z.literal('case'), tool: z.string(), code: z.string(), effect: z.enum(REPORT_EFFECTS) }).strict(),
]);

export async function POST(request: NextRequest) {
  return serviceRoute(request, 'Brick report delivery', async () => {
    const body = await readBody(request, schema);
    if (body.response) return body.response;
    // Never hand database errors, which may contain query parameters, to global exception capture.
    try {
      const data = body.data;
      if (data.action === 'case') {
        if (!REPORT_TOOLS.includes(data.tool) || !REPORT_FAILURES.some((f) => reasonsFor(data.tool, f).includes(data.code))) {
          return json(request, { found: null });
        }
        return json(request, { found: await caseBySymptom(data.tool, data.code, data.effect) });
      }
      if (data.action === 'claim') {
        const now = new Date();
        // `states=2`: a game that can say a fix has no version (a setting). A query, so an older Orbit ignores it
        const plain = request.nextUrl.searchParams.get('states') === '2';
        const [diagnostic, notice] = await Promise.all([claimDiagnostic(now), claimFixNotice(data.release, now, plain)]);
        return json(request, { diagnostic, notice });
      }
      if (data.action === 'event') await acknowledgeDiagnostic(data.key);
      else await acknowledgeFix(data.key);
      return json(request, { ok: true });
    } catch {
      return json(request, { error: 'unavailable' }, 503);
    }
  });
}
