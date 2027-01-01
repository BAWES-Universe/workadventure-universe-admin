import type { Metadata } from 'next';
import { publicArtifactElement, publicArtifactMetadata } from '@/lib/public-artifact-page';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type Params = Promise<{ id: string; version: string }>;

/**
 * /a/:id/v/:version — what a Discover card opens: that version of what the link shows, or "This link is not available" when the link shows
 * another version now (or none). It never opens a version the link does not show, and an Orbit from before this route answers 404 for it.
 */
export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { id, version } = await params;
  return publicArtifactMetadata(id, version);
}

export default async function PublicArtifactVersionPage({ params }: { params: Params }) {
  const { id, version } = await params;
  return publicArtifactElement(id, version);
}
