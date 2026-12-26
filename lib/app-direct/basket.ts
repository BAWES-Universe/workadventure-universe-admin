import { z } from 'zod';
import { CONTACT_CHARS, ITEMS_MOST, NOTE_CHARS, QTY_MOST } from '@/lib/app-direct/items';

/** What a host sends to buy from a page with items. The prices are never here: `total` and `currency` are only what the buyer was shown. */
export const basketSchema = z
  .object({
    items: z
      .array(z.object({ id: z.string().max(10), qty: z.number().int().min(1).max(QTY_MOST) }).strict())
      .min(1)
      .max(ITEMS_MOST),
    total: z.number().int().positive(),
    currency: z.string().length(3),
    note: z.string().max(NOTE_CHARS).optional(),
    contact: z.string().max(CONTACT_CHARS).optional(),
  })
  .strict();
