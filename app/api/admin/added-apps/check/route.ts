import { NextRequest, NextResponse } from 'next/server';
import { checkApp, checkSchema } from '@/lib/added-apps/admin';
import { superAdminRoute } from '@/lib/added-apps/route';

export const runtime = 'nodejs';

/**
 * POST /api/admin/added-apps/check { serverUrl, access, key?, id? } - what is at an address, before anything is saved: the things it can do,
 * or that people sign in on its page or need their own key. `id` is the App being edited, whose saved key stands when none is typed.
 */
export async function POST(request: NextRequest) {
  return superAdminRoute(request, 'checking', async () => {
    const parsed = checkSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Check the address and try again.' }, { status: 400 });
    const outcome = await checkApp(parsed.data);
    if (outcome.status === 'refused') return NextResponse.json({ error: outcome.message }, { status: 422 });
    return NextResponse.json(outcome);
  });
}
