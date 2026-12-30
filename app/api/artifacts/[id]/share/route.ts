import { measuredRoute } from '@/lib/artifact-analytics/routes';
import { shareSchema } from '@/lib/artifact-http';
import { setSharing } from '@/lib/artifact-service';

export const runtime = 'nodejs';

/**
 * PUT /api/artifacts/:id/share
 * The owner says who can open it ("me": just them, "chat": people in the chat it was made in, "link": anyone with the
 * link, "public": anyone with the link, but only the version the owner published, game #2115) and who can ask for
 * changes ("owner": only them, "openers": everyone who can open it, in its chat), and whether the page its link opens
 * names them beside the Brick (nameOnLink; unset until they are offered the choice, and then no name shows). Send any of
 * the three. "me" also moves its files to addresses nobody was given, so the answer takes a little longer (game #1994).
 *
 * Auth: ADMIN_API_TOKEN (the game's server). Body: { viewer: { person, inChat, chat }, openScope?, changeScope?, nameOnLink? }
 * Response: { artifact }. Only the owner: someone else who can open it gets 403, someone who cannot gets 404.
 * 503 old_files_remain: it is "me" now, but the bucket would not remove a file it had before, so an address that was
 * handed out still opens. Not answered as done; sending "me" again tries again.
 */
export const PUT = measuredRoute('share', 'PUT /api/artifacts/:id/share', 'game', shareSchema, (body, params) =>
  setSharing(params.id, body.viewer, body),
);
