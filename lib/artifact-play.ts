import { z } from 'zod';

// Milliseconds and CSS pixels in the 640 × 384 recording window. A long key press must never
// carry a capture past ten seconds. The service validates the same bounds before opening a browser.
const time = z.number().int().min(0).max(9999);
const tap = z.tuple([z.number().min(0).lt(640), z.number().min(0).lt(384)]);
const key = z.string().regex(/^(?:[a-zA-Z0-9]|Space|Enter|Arrow(?:Left|Right|Up|Down))$/);
export const playSchema = z
  .array(z.union([z.strictObject({ t: time, tap }), z.strictObject({ t: time, key, hold: z.number().int().min(1).max(10_000).optional() })]))
  .max(10);

export type PlayStep = z.infer<typeof playSchema>[number];
