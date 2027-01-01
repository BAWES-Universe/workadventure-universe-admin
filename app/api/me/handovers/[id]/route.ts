import { NextRequest } from 'next/server';
import { deleteHandover } from '@/lib/handovers';
import { factsFailed, factsOptions, factsOwner, factsResponse } from '@/lib/shared-facts-api';

export const runtime = 'nodejs';

export async function OPTIONS(request: NextRequest) {
  return factsOptions(request);
}

/** DELETE /api/me/handovers/:id - the note goes for good. Another person's note answers as one that does not exist. */
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const owner = await factsOwner(request);
    if (owner.response) return owner.response;
    const { id } = await params;
    return (await deleteHandover(owner.userId, id)) ? factsResponse(request, { deleted: true }) : factsResponse(request, { error: 'Not found' }, 404);
  } catch (error) {
    return factsFailed(request, error);
  }
}
