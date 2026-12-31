import { showcaseCover } from '@/lib/showcase-cover';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(_request: Request, { params }: { params: Promise<{ universeId: string }> }) {
  return showcaseCover({ showcase: (await params).universeId });
}
