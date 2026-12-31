import { z } from 'zod';

// Internal bot service protocol. The only producer of origin, route, file contents
// and claim credentials is the platform. No chat endpoint accepts these bodies.
//
// Trust: Orbit does not see the chat. As for approval cards and usage, it takes the
// bot service's word that the named person asked, so the service token is the
// boundary. What it can start with it is limited here on every command: work
// between that person's own private Bricks, inside their AI allowance.
const value = z.string().trim().min(1);
const id = z.string().uuid();
const roomId = z.string().regex(/^![^\s:]+:.+$/);
const eventId = z.string().regex(/^\$\S+$/);
const origin = { fromId: id, userId: value, roomId };
const proof = { id, claim: id, toId: id };
const route = z.strictObject({
  provider: value, account: value, model: value, source: z.enum(['universe-ai', 'provider', 'own-key']),
});
const file = z.strictObject({ id: value, name: value, text: z.string() });
const files = z.array(file).refine((rows) => new Set(rows.map(f => f.id)).size === rows.length);
const reason = z.enum(['second_hop', 'scope', 'no_answer', 'provider_down', 'access', 'dead_run']);

export const workCommand = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('ask'), ...origin, toName: value, ask: value, route, files, eventId }),
  z.strictObject({ op: z.literal('list'), ...origin }),
  z.strictObject({ op: z.literal('stop'), ...origin, id }),
  // The chat the work began in is gone: the owner cleared it, or it is no longer the two of them.
  z.strictObject({ op: z.literal('cleared'), fromId: id, roomId }),
  z.strictObject({ op: z.literal('claim') }),
  z.strictObject({ op: z.literal('check'), ...proof, action: z.enum(['model', 'answer', 'file', 'app']), fileId: value.optional(), route: route.optional() }),
  z.strictObject({ op: z.literal('finish'), ...proof, answer: value, route }),
  z.strictObject({ op: z.literal('end'), ...proof, reason }),
  z.strictObject({ op: z.literal('retry'), ...proof }),
  z.strictObject({ op: z.literal('deliver'), id, claim: id }),
  z.strictObject({ op: z.literal('delivered'), id, claim: id, eventId }),
]).refine(input => input.op !== 'check' ||
  ((input.action === 'file') === !!input.fileId && (input.action === 'model') === !!input.route));
export type WorkCommand = z.infer<typeof workCommand>;
export type WorkRoute = z.infer<typeof route>;
export type WorkFile = z.infer<typeof file>;
export type WorkRun = {
  /** `attempt` numbers every run for accounting; `tries` is this one's place among the tries allowed. */
  id: string; claim: string; attempt: number; tries: number; fromId: string; toId: string; userId: string;
  matrixUserId: string; roomId: string; ask: string; files: WorkFile[]; effects: string[];
};
export type WorkNotice = {
  id: string; claim: string; fromId: string; roomId: string; matrixUserId: string;
  userId: string; toName: string; ask: string;
  status: 'answered' | 'ended' | 'stopped'; answer: string | null; reason: string | null; effects: string[];
  /** The person was forgotten since they asked: the bot server says the outcome but does not keep it in memory. */
  forgotten?: true;
};
export { route as workRouteSchema };
