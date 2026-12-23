import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { OfferError, acceptOffer } from '@/lib/ownership-offer';
import { reportFailure } from '@/lib/report-failure';

// POST /api/memberships/ownership-offers/[id]/accept - Accept the universe offered to you
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const sessionUser = await getSessionUser(request);
    if (!sessionUser) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const { id } = await params;
    const result = await acceptOffer({ offerId: id, userId: sessionUser.id });
    return NextResponse.json({ success: true, universe: { id: result.universeId, name: result.universeName }, previousOwnerName: result.previousOwnerName });
  } catch (error) {
    if (error instanceof OfferError) return NextResponse.json({ error: error.message }, { status: error.status });
    console.error('Error: accept the offer', error);
    reportFailure('api/memberships/ownership-offers/[id]/accept', 'Error: accept the offer', error);
    return NextResponse.json({ error: 'Failed to accept the offer' }, { status: 500 });
  }
}
