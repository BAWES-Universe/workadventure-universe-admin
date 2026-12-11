import { artifactRoute, openSchema } from '@/lib/artifact-http';
import { openArtifact } from '@/lib/artifact-service';

export const runtime = 'nodejs';

/**
 * POST /api/artifacts/:id/open
 * The game opens an artifact for a person: what it is, the version to run (the latest unless one is asked for), where
 * that file is served from, and what this person may do (change, share and restore, make a copy).
 *
 * Auth: ADMIN_API_TOKEN (the game's server). Body: { viewer: { person, inChat, chat }, version? }. `inChat` says the person
 * is in the chat it was made in right now; the game vouches for it.
 * Response: { artifact, version: { number, summary, askedByName, sizeBytes, createdAt, url }, you }. For a "Just you"
 * artifact `url` is an address for this one opening, served by Orbit (GET /af/...), with `urlExpiresAt` beside it (when
 * it stops), and null for a document.
 * Someone who may not open it hears 404, the same as for one that is not there; for a "Just you" artifact asked for from
 * its own chat the code is `kept_private`. Someone who opens a page by its link after its owner published and then unpublished
 * it hears `unpublished` (still a 404); a page that was never published, and any page they may not open, stay the plain not-found.
 */
export const POST = artifactRoute('POST /api/artifacts/:id/open', 'game', openSchema, (body, params) =>
  openArtifact(params.id, body.viewer, body.version),
);
