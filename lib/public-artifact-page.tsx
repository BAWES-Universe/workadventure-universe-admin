import type { Metadata } from 'next';
import { cache } from 'react';
import * as Sentry from '@sentry/nextjs';
import { LinkNotAvailable, PublicArtifact } from '@/components/public-artifact';
import { measurePublicPage } from '@/lib/artifact-analytics/public';
import { artifactCredit, artifactKindName } from '@/lib/artifact-labels';
import { seenProof } from '@/lib/artifact-seen';
import { ArtifactError } from '@/lib/artifacts';
import { openByLink, type PublicView } from '@/lib/artifact-service';
import { configuredOrigin, getPlayOrigin } from '@/lib/origin-policy';

const PRIVATE: Pick<Metadata, 'robots' | 'referrer'> = { robots: { index: false, follow: false }, referrer: 'no-referrer' };

/**
 * /a/:id/v/3 asks for version 3 (what a Discover card was approved at). The version is part of the PATH, not a query: an Orbit from before it
 * has no such route and answers "not found", where a query it does not know it would ignore and open whichever version the link shows. 0 when
 * no version is asked for, -1 when what is there is not a plain version number.
 */
export function askedVersion(raw: string | undefined): number {
  if (raw === undefined) return 0;
  return /^[1-9][0-9]{0,8}$/.test(raw) ? Number(raw) : -1;
}

/** Never kept: the moment the owner switches the link off, this address stops showing it. Not shared by link, run out, deleted, never there, or not at that version: "This link is not available". */
const load = cache(async (id: string, version: number): Promise<PublicView | 'gone' | 'broken'> => {
  if (version < 0) return 'gone';
  try {
    return await (version === 0 ? openByLink(id) : openByLink(id, undefined, version));
  } catch (error) {
    if (error instanceof ArtifactError && error.code === 'not_found') return 'gone';
    // Never the content: only that it broke
    Sentry.captureException(error, { tags: { area: 'artifacts', route: 'GET /a/:id' } });
    console.error('Error in GET /a/:id:', error instanceof Error ? error.message : 'unknown');
    return 'broken';
  }
});

/**
 * What a pasted link previews as (Orbit #712): the artifact's name, "Page by Laura with Brick" and its plain cover, never its content. Only an
 * artifact shared by link gets them, which is what anyone with the address sees anyway; every other link keeps the plain
 * "Universe", so a preview never tells that an artifact is there.
 */
export async function publicArtifactMetadata(id: string, version?: string): Promise<Metadata> {
  const found = await load(id, askedVersion(version));
  if (typeof found !== 'object') return { title: 'Universe', ...PRIVATE };
  const description = `${artifactKindName(found.kind)} by ${artifactCredit(found)}`;
  // The same cover the Discover card has, for the version this address shows
  const picture = `${configuredOrigin() ?? ''}/a/${encodeURIComponent(id)}/cover.png${version === undefined ? '' : `?v=${encodeURIComponent(version)}`}`;
  return {
    title: found.title,
    description,
    openGraph: { title: found.title, description, siteName: 'Universe', images: [{ url: picture, width: 1200, height: 630, alt: found.title }] },
    twitter: { card: 'summary_large_image', title: found.title, description, images: [picture] },
    ...PRIVATE,
  };
}

/** The page's element (a function the page calls, so the page itself returns what it shows). */
export async function publicArtifactElement(id: string, version?: string) {
  const universeUrl = getPlayOrigin();
  const found = await load(id, askedVersion(version));
  const opening = await measurePublicPage(id, typeof found === 'object' ? found.version : found);
  if (found === 'gone') return <LinkNotAvailable universeUrl={universeUrl} artifactId={id} />;
  if (found === 'broken') return <LinkNotAvailable universeUrl={universeUrl} tryAgain />;
  return <PublicArtifact view={found} universeUrl={universeUrl} artifactId={id} opening={opening} seenProof={seenProof(id)} />;
}
