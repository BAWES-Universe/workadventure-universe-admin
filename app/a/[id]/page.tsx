import type { Metadata } from 'next';
import { publicArtifactElement, publicArtifactMetadata } from '@/lib/public-artifact-page';

/** Never kept: the moment the owner switches the link off, this address stops showing it. */
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * /a/:id — the page "Anyone with the link" opens (Orbit #650, #711). No sign-in: the latest version filling the window,
 * view only, and the one small floating "Made with Universe" button (components/shared-page-button). Not shared by link, run out, deleted or never there: "This
 * link is not available". A query such as ?v= changes nothing here (a Discover card names its version in the path, see /a/:id/v/:version).
 */
export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  return publicArtifactMetadata((await params).id);
}

export default async function PublicArtifactPage({ params }: { params: Promise<{ id: string }> }) {
  return publicArtifactElement((await params).id);
}
