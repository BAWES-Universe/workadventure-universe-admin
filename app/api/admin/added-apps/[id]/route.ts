import { NextRequest, NextResponse } from 'next/server';
import { changeApp, changeSchema, removeApp } from '@/lib/added-apps/admin';
import { superAdminRoute } from '@/lib/added-apps/route';

export const runtime = 'nodejs';

const gone = () => NextResponse.json({ error: 'App not found' }, { status: 404 });

/** PATCH /api/admin/added-apps/:id - changes an App. A higher price makes every Brick ask again. */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return superAdminRoute(request, 'changing', async () => {
    const parsed = changeSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Check what you typed and try again.' }, { status: 400 });
    const outcome = await changeApp((await params).id, parsed.data);
    if (outcome.status === 'saved') return NextResponse.json({ app: outcome.app });
    return outcome.status === 'gone' ? gone() : NextResponse.json({ error: outcome.message }, { status: outcome.status === 'conflict' ? 409 : 422 });
  });
}

/** DELETE /api/admin/added-apps/:id - removes an App from the list (a paid one also from everyone who connected it). */
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return superAdminRoute(request, 'removing', async () => ((await removeApp((await params).id)) ? new NextResponse(null, { status: 204 }) : gone()));
}
