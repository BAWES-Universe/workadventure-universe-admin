import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { pickTemplate } from '@/lib/brick-template-use';

export const runtime = 'nodejs';

async function superAdmin(request: NextRequest) {
  const user = await getSessionUser(request);
  return user && isSuperAdmin(user.email) ? user : null;
}
const refused = () => NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });

/**
 * PUT /api/admin/brick-templates/:id/pick - answers 400 and picks NOTHING, with or without a body. A pick names the version the admin looked at, and says so in the path (PUT .../pick/:version, its own route):
 * an Orbit from before that rule has no such route (404) where this very path would have its body ignored and the template that is shared now picked, so the versioned pick is never sent here.
 */
export async function PUT(request: NextRequest) {
  const user = await superAdmin(request);
  if (!user) return refused();
  return NextResponse.json({ error: 'Say which version you looked at in the path: PUT /api/admin/brick-templates/:id/pick/:version', code: 'version_in_path' }, { status: 400 });
}

/** DELETE /api/admin/brick-templates/:id/pick - takes it off the picks. Super admin only. */
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await superAdmin(request);
    if (!user) return refused();
    const { id } = await params;
    const answer = await pickTemplate(id, user.id, false);
    if (answer === 'not_found') return NextResponse.json({ error: 'Template not found' }, { status: 404 });
    return NextResponse.json({ picked: false });
  } catch (error) {
    Sentry.captureException(error, { tags: { area: 'bricks' } });
    console.error('Error picking a template:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
