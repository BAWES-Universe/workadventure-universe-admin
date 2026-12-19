import { z } from 'zod';

// There is no amount, actor, billing mode or renewal on either endpoint.
// The server owns the starting value, the expiry and the signed-in identity.
const product = z.enum(['apps', 'instant', 'goals']);
const id = z.string().trim().min(1);

export const askInput = z.object({ product, botId: id.optional() }).strict();

const command = z.object({ product, commandId: z.string().uuid() }).strict();
export const decisionInput = z.union([
  command.extend({ requestId: id, action: z.enum(['give', 'everyone', 'later']) }),
  command.extend({ personId: id, action: z.literal('give') }),
  command.extend({ action: z.literal('everyone') }),
]);
