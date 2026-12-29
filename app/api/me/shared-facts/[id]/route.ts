import { NextRequest } from 'next/server';
import { editFact, editFactSchema, forgetFact } from '@/lib/shared-facts';
import { factsFailed, factsOptions, factsOwner, factsResponse } from '@/lib/shared-facts-api';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return factsOptions(request);
}

/** PATCH /api/me/shared-facts/:id { text } - the person changes one of their facts. */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const owner = await factsOwner(request);
    if (owner.response) return owner.response;
    const parsed = editFactSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return factsResponse(request, { error: 'Invalid input data' }, 400);
    const { id } = await params;
    const edited = await editFact(owner.userId, id, parsed.data.text);
    if ('refused' in edited) return factsResponse(request, { error: edited.refused }, { secret: 422, known: 409, gone: 404 }[edited.refused]);
    return factsResponse(request, edited);
  } catch (error) {
    return factsFailed(request, error);
  }
}

/** DELETE /api/me/shared-facts/:id - Forget. Every Brick of theirs stops knowing it at its next reply. */
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const owner = await factsOwner(request);
    if (owner.response) return owner.response;
    const { id } = await params;
    if (!(await forgetFact(owner.userId, id))) return factsResponse(request, { error: 'Not found' }, 404);
    return factsResponse(request, { forgotten: true });
  } catch (error) {
    return factsFailed(request, error);
  }
}
