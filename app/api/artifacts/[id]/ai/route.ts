import { z } from 'zod';
import { artifactRoute, viewerSchema } from '@/lib/artifact-http';
import { requireMayOpen } from '@/lib/artifact-service';
import { ArtifactError } from '@/lib/artifacts';
import { findUserByIdentifier } from '@/lib/user-identifier';
import { approvalSchema, approveJob, ownerView, stopJob, runPageAi, visitorKeyOf, visitorView } from '@/lib/page-ai';

export const runtime = 'nodejs';

const schema = z
  .object({
    viewer: viewerSchema,
    /** Where the person comes from, as the game's server saw it: only for counting a guest's uses, kept as a keyed hash. */
    address: z.string().max(100).optional(),
    inputs: z.record(z.string().max(40), z.union([z.string().max(4_000), z.number()])).optional(),
    approve: approvalSchema.optional(),
    stop: z.boolean().optional(),
    /** With `inputs`: the line the person was shown says it goes to the maker's own server. */
    toldMakersServer: z.boolean().optional(),
  })
  .strict();

/**
 * POST /api/artifacts/:id/ai - the game's side of a page with an AI job (item 45). Who may open the page may use it. Auth: ADMIN_API_TOKEN.
 *  - nothing more: { state: none | waiting | on | stopped, usedUp, makerOut, makersServer, owner? }. `owner` is for the page's owner alone: the job,
 *    what it runs on, their numbers, today's uses and the names of their own keys.
 *  - `inputs`: one use. { status: ok, text } | { status: used_up | off | failed | bad_input }.
 *  - `approve` { hash, runsOn, usesPerDay, usesPerVisitor, triesPerVisitor, answerTokens? } and `stop`: the owner only (403). 409 `changed` when the job is not the one they saw.
 */
export const POST = artifactRoute('POST /api/artifacts/:id/ai', 'game', schema, async (body, params) => {
  const { seesLatest } = await requireMayOpen(params.id, body.viewer);
  const person = body.viewer.person;
  const account = person.signedIn && person.identifier ? await findUserByIdentifier(person.identifier) : null;
  const accountId = account && !account.isGuest ? account.id : null;
  const visitorKey = visitorKeyOf({ accountId, address: body.address ?? person.identifier });
  if (body.inputs) return runPageAi({ artifactId: params.id, visitorKey, inputs: body.inputs, seesLatest, toldMakersServer: body.toldMakersServer });
  if (body.approve || body.stop) {
    const mine = accountId ? await ownerView(params.id, accountId) : null;
    if (!accountId || !mine) throw new ArtifactError('not_owner', 403, 'Only its owner can change the AI in this page.');
    if (body.stop) await stopJob(params.id, accountId);
    else {
      const outcome = await approveJob(params.id, accountId, body.approve!);
      if (outcome === 'changed') throw new ArtifactError('changed', 409, 'The job changed. Look at it again.');
      if (outcome === 'no_key') throw new ArtifactError('no_key', 409, 'That key is not there any more.');
      if (outcome === 'not_found') throw new ArtifactError('not_found', 404, 'No such artifact.');
    }
  }
  const view = await visitorView(params.id, visitorKey, new Date(), seesLatest);
  const owner = accountId ? await ownerView(params.id, accountId) : null;
  return { ...view, ...(owner ? { owner } : {}) };
});
