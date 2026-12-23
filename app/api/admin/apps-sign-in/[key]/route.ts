import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { readOwnSignIn, saveOwnSignIn } from '@/lib/app-own-sign-in';
import { isAppKey } from '@/lib/provider-apps/key';

export const runtime = 'nodejs';

const bodySchema = z
  .object({
    on: z.boolean(),
    serverUrl: z.string().trim().max(2000).optional(),
    clientId: z.string().trim().max(1000).optional(),
    clientSecret: z.string().trim().max(4000).optional(),
    acceptInsecure: z.boolean().optional(),
  })
  .strict();

type Params = { params: Promise<{ key: string }> };

const superAdmin = async (request: NextRequest): Promise<boolean> => {
  const user = await getSessionUser(request);
  return !!user && isSuperAdmin(user.email);
};
const refusal = () => NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });
const notFound = () => NextResponse.json({ error: 'Not found' }, { status: 404 });
const failed = (doing: string, error: unknown) => {
  // The message only: what was sent can hold a client secret
  console.error(`[Apps sign-in] Could not ${doing}:`, error instanceof Error ? error.message : 'unknown');
  return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
};

/** GET /api/admin/apps-sign-in/:key - what new sign-ins of an App use. Never the client or its secret. Super admins only. */
export async function GET(request: NextRequest, { params }: Params) {
  if (!(await superAdmin(request))) return refusal();
  const { key } = await params;
  try {
    const view = isAppKey(key) ? await readOwnSignIn(key) : null;
    return view ? NextResponse.json(view) : notFound();
  } catch (error) {
    return failed('read how an App signs in', error);
  }
}

/**
 * PUT /api/admin/apps-sign-in/:key { on, serverUrl?, clientId?, clientSecret?, acceptInsecure? } - use the App's own sign-in for new
 * sign-ins, or stop. 422 { message } when the address can't be used; 409 { code: 'insecure' } for an address that is not https until it
 * is sent again with acceptInsecure. Super admins only.
 */
export async function PUT(request: NextRequest, { params }: Params) {
  if (!(await superAdmin(request))) return refusal();
  const { key } = await params;
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'Invalid input data' }, { status: 400 });
  try {
    if (!isAppKey(key)) return notFound();
    const outcome = await saveOwnSignIn({ key, ...parsed.data });
    if (outcome.status === 'unknown_app') return notFound();
    if (outcome.status === 'insecure') return NextResponse.json({ code: 'insecure' }, { status: 409 });
    if (outcome.status === 'refused') return NextResponse.json({ message: outcome.message }, { status: 422 });
    return NextResponse.json(outcome.view);
  } catch (error) {
    return failed('save how an App signs in', error);
  }
}
