import { timingSafeEqual } from 'node:crypto';
import { type NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { viewerSchema } from '@/lib/artifact-http';
import { DiscoverError } from '@/lib/discover-shelves';
import { findUserByIdentifier } from '@/lib/user-identifier';

export { viewerSchema };
export const notFound = () => new DiscoverError('not_found', 404, 'No such artifact.');

// Match the game server token and streamed byte limit in app/api/artifacts/[id]/render.
// The browser never supplies an account id. A guest identifier must not turn into a member.
function fromGame(request: NextRequest): boolean {
  const expected = Buffer.from(process.env.ADMIN_API_TOKEN ?? '');
  const token = Buffer.from(
    request.headers
      .get('authorization')
      ?.replace(/^Bearer\s+/i, '')
      .trim() ?? '',
  );
  return expected.length > 0 && token.length === expected.length && timingSafeEqual(expected, token);
}

const MAX_BYTES = 64 * 1024;
async function read(request: NextRequest): Promise<unknown> {
  if (!request.body || Number(request.headers.get('content-length')) > MAX_BYTES) return null;
  const chunks: Uint8Array[] = [];
  const reader = request.body.getReader();
  let length = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > MAX_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return null;
  }
}

type Params = Record<string, string>;
type Body = { viewer: z.infer<typeof viewerSchema> };
type Handler<B, U> = (body: B, userId: U, params: Params, request: NextRequest) => Promise<unknown>;
type Route = (request: NextRequest, context?: { params?: Promise<Params> }) => Promise<NextResponse>;
const reply = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

/** All routes, including public reads, require the game server's token. Member routes additionally require a real account. */
export function discoverRoute<B extends Body>(schema: z.ZodType<B>, handler: Handler<B, string>, access: 'member'): Route;
export function discoverRoute<B extends Body>(schema: z.ZodType<B>, handler: Handler<B, string | null>): Route;
export function discoverRoute<B extends Body>(schema: z.ZodType<B>, handler: Handler<B, string> | Handler<B, string | null>, access?: 'member'): Route {
  return async (request, context) => {
    try {
      if (!fromGame(request)) return reply({ error: 'Unauthorized' }, 401);
      const parsed = schema.safeParse(await read(request));
      if (!parsed.success) return reply({ error: 'Invalid request data' }, 400);
      const person = parsed.data.viewer.person;
      const user = person.signedIn && person.identifier ? await findUserByIdentifier(person.identifier) : null;
      const id = user && !user.isGuest ? user.id : null;
      if (access === 'member' && !id) return reply({ error: 'sign_in_required' }, 403);
      // A built app passes `params: undefined` for an address with no [id] in it
      const params = (await context?.params) ?? {};
      return reply(await (handler as Handler<B, string | null>)(parsed.data, id, params, request));
    } catch (error) {
      if (error instanceof DiscoverError) return reply({ error: error.code, message: error.message }, error.status);
      // An exception, invalid input or a database driver message can include private search and report text.
      return reply({ error: 'Internal server error' }, 500);
    }
  };
}

// Existing request id bound from artifact-http. Cursor id includes the kind prefix
// when two kinds of saves need a tie-breaker at one millisecond.
export const discoverId = z
  .string()
  .min(1)
  .max(255)
  .refine((id) => !id.includes('\0'));
export const targetFields = { kind: z.enum(['artifact', 'brick_template']), subjectId: discoverId };
export const pageFields = {
  limit: z.number().int().min(1).max(100).optional(),
  after: z
    .object({
      listedAt: z.iso.datetime().transform((value) => new Date(value)),
      listingId: z
        .string()
        .min(1)
        .max(255 + 'brick_template:'.length)
        .refine((id) => !id.includes('\0')),
    })
    .strict()
    .nullish(),
};
