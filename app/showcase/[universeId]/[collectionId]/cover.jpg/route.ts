import { showcaseCover } from '@/lib/showcase-cover';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(_request: Request, { params }: { params: Promise<{ universeId: string; collectionId: string }> }) {
  const { universeId, collectionId } = await params;
  return showcaseCover({ showcase: universeId, collectionId });
}
