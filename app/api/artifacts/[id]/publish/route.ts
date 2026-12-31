import { measuredRoute } from '@/lib/artifact-analytics/routes';
import { gameZone, publishSchema } from '@/lib/artifact-http';
import { publishArtifact } from '@/lib/artifact-service';
import { followPublish } from '@/lib/library-follow';

export const runtime = 'nodejs';

/**
 * POST /api/artifacts/:id/publish
 * The owner publishes a version (game #2115): people who open the artifact only by its link ("Anyone with the link" or
 * "Public") then see that version, under the title it has now, until the owner publishes another. The owner and the people
 * in its chat still see the latest. A link that was never published shows the latest, as before; Public with nothing
 * published shows "Not available". Publishing the version that is published already only moves the time.
 *
 * Auth: ADMIN_API_TOKEN (the game's server). Body: { viewer: { person, inChat, chat }, version? }: the version the owner was
 * looking at; the latest when left out. There is no bot route for this: only the owner, in the game, publishes.
 * The Game may send the person's time zone in X-Time-Zone, for the daily record.
 * Response: { artifact, library } with `published: { version, at }`, and `library: { complete, places }`: what became of each
 * team Library that follows it, { itemId, universeId, name, result: updated|current|refused|failed, reason? }. A "failed" one
 * is tried again alone with POST /api/library/items/:id/update. `complete: false` means the Libraries could not all be found
 * out, never that there are none: POST /api/artifacts/:id/panel says what each one holds. Only the owner: someone else who can open it gets 403, someone
 * who cannot gets 404. 409 not_shared: it is "Just you" or only for its chat, so there is nothing to publish to.
 */
export const POST = measuredRoute('publish', 'POST /api/artifacts/:id/publish', 'game', publishSchema, async (body, params, _media, headers) => {
  const published = await publishArtifact(params.id, body.viewer, { version: body.version, timeZone: gameZone(headers) });
  const version = published.artifact.published?.version;
  if (version === undefined) return published;
  // The Libraries that follow it take the same version, each on its own: what happens there never undoes the publish
  const library = await followPublish({ artifactId: params.id, version, person: body.viewer.person, timeZone: gameZone(headers) });
  return { ...published, library };
});
