import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { pickTemplate } from '@/lib/brick-template-use';

export const runtime = 'nodejs';

/**
 * PUT /api/admin/brick-templates/:id/pick/:version - Universe picks a template for the "a few picks" list (game #2008). Super admin only.
 * `:version` is the version the admin looked at: if a newer one was shared since, nothing is picked (409 changed). A new version waits to be picked again.
 *
 * The version is in the PATH, not in a body, on purpose: an Orbit from before this rule (0.5.7, running beside this one in a rolling deploy, or after a rollback) has no such route and answers 404,
 * where a body would have been ignored by its handler (which picks whatever is shared now). A pick that must be of the version that was reviewed can therefore never reach a server that does not enforce it.
 */
export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string; version: string }> }) {
  try {
    const user = await getSessionUser(request);
    if (!user || !isSuperAdmin(user.email)) return NextResponse.json({ error: 'Unauthorized: Super admin access required' }, { status: 403 });
    const { id, version: text } = await params;
    // Only after we know who is asking
    const version = /^[1-9][0-9]{0,9}$/.test(text) ? Number(text) : NaN;
    if (!Number.isInteger(version) || version > 2147483647) return NextResponse.json({ error: 'Say which version you looked at: /pick/1' }, { status: 400 });
    const answer = await pickTemplate(id, user.id, true, version);
    if (answer === 'not_found') return NextResponse.json({ error: 'Template not found' }, { status: 404 });
    if (answer === 'changed') return NextResponse.json({ error: 'A newer version was shared since you looked. Read it again before you pick it.', code: 'changed' }, { status: 409 });
    if (answer === 'not_for_everyone') return NextResponse.json({ error: 'Only a template shared with everyone can be picked' }, { status: 409 });
    return NextResponse.json({ picked: true });
  } catch (error) {
    Sentry.captureException(error, { tags: { area: 'bricks' } });
    console.error('Error picking a template:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
