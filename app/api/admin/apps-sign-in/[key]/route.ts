import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { adapterIsOn } from '@/lib/app-adapter';
import { saveOwnSignIn } from '@/lib/app-own-sign-in';
import { checkConnectAddress, readConnectPage } from '@/lib/app-connect-page';
import { sealRegisterHelp } from '@/lib/app-register-help';
import { isAppKey } from '@/lib/provider-apps/key';
import { listBricks } from '@/lib/brick-default';
import { getPlayOrigin } from '@/lib/origin-policy';

export const runtime = 'nodejs';

const bodySchema = z
  .object({
    on: z.boolean(),
    serverUrl: z.string().trim().max(2000).optional(),
    clientId: z.string().trim().max(1000).optional(),
    clientSecret: z.string().trim().max(4000).optional(),
    tokenHost: z.string().trim().max(300).optional(),
    acceptInsecure: z.boolean().optional(),
  })
  .strict();

type Params = { params: Promise<{ key: string }> };

const superAdminOf = async (request: NextRequest): Promise<{ id: string } | null> => {
  const user = await getSessionUser(request);
  return user && isSuperAdmin(user.email) ? { id: user.id } : null;
};
const superAdmin = async (request: NextRequest): Promise<boolean> => !!(await superAdminOf(request));
const refusal = () => NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });
const notFound = () => NextResponse.json({ error: 'Not found' }, { status: 404 });
const failed = (doing: string, error: unknown) => {
  // The message only: what was sent can hold a client secret
  console.error(`[Apps sign-in] Could not ${doing}:`, error instanceof Error ? error.message : 'unknown');
  return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
};

/**
 * GET /api/admin/apps-sign-in/:key - the page of how one App's accounts connect. Never the client or its secret. Super admins only. 404 while
 * the adapter is off, as is all of this: there is no list of Apps then, so nothing here could be connected.
 */
export async function GET(request: NextRequest, { params }: Params) {
  const admin = await superAdminOf(request);
  if (!admin) return refusal();
  if (!adapterIsOn()) return notFound();
  const { key } = await params;
  try {
    const view = isAppKey(key) ? await readConnectPage(key) : null;
    if (!view) return notFound();
    // Their own Brick can help with an App that wants Universe registered first: it opens in the game with the request ready to send
    const brick = (await listBricks(admin.id))[0];
    return NextResponse.json({ ...view, brick: brick ? { name: brick.name, playUrl: getPlayOrigin() } : null });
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
  if (!adapterIsOn()) return notFound();
  const { key } = await params;
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'Invalid input data' }, { status: 400 });
  try {
    if (!isAppKey(key)) return notFound();
    const outcome = await saveOwnSignIn({ key, ...parsed.data });
    if (outcome.status === 'unknown_app') return notFound();
    if (outcome.status === 'insecure') return NextResponse.json({ code: 'insecure' }, { status: 409 });
    // With what the steps need: an App that offers registration and then refuses it still checks as working, so the page cannot find out by checking
    if (outcome.status === 'register') {
      return NextResponse.json({ code: 'register', developerUrl: outcome.developerUrl, help: sealRegisterHelp(key, outcome.developerUrl), message: outcome.message }, { status: 422 });
    }
    if (outcome.status === 'changed') return NextResponse.json({ code: 'changed', reason: outcome.reason, message: outcome.message }, { status: 422 });
    if (outcome.status === 'refused') return NextResponse.json({ reason: outcome.reason, message: outcome.message }, { status: 422 });
    return NextResponse.json(outcome.view);
  } catch (error) {
    return failed('save how an App signs in', error);
  }
}

const checkSchema = z.object({ address: z.string().trim().min(1).max(2000) }).strict();

/**
 * POST /api/admin/apps-sign-in/:key { address } - checks a website or MCP link for the App. Saves and registers nothing. 503 when the address
 * could not be asked just now. Super admins only.
 */
export async function POST(request: NextRequest, { params }: Params) {
  if (!(await superAdmin(request))) return refusal();
  if (!adapterIsOn()) return notFound();
  const { key } = await params;
  const parsed = checkSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'Invalid input data' }, { status: 400 });
  try {
    const result = isAppKey(key) ? await checkConnectAddress(key, parsed.data.address) : null;
    if (result === 'unavailable') return NextResponse.json({ error: 'Could not check the address' }, { status: 503 });
    return result ? NextResponse.json(result) : notFound();
  } catch (error) {
    return failed('check an App’s address', error);
  }
}
