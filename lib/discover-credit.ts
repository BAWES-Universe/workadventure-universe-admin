import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { hasMakerTables, makerFields, publicCredit } from '@/lib/discover-browse';
import { ANONYMOUS_MAKER } from '@/lib/discover-maker-name';

/**
 * What someone who is not the owner (and not in the chat a page was made in) is told about who made a page or a template:
 * the maker page name when the maker turned it on, else "A Universe member". As the Brick's name, only the title of a
 * template the same maker has listed from that Brick. Never the account name or a private Brick's name.
 */
export async function publicMakerCredit(ownerId: string, botId: string | null, db: Prisma.TransactionClient = prisma) {
  const profile = makerFields(Prisma.sql`${ownerId}`, await hasMakerTables(db));
  const brick = botId ? publicCredit(Prisma.sql`${botId}`, Prisma.sql`${ownerId}`, new Date()) : Prisma.sql`NULL::text`;
  const [row] = await db.$queryRaw<{ name: string; handle: string | null; brick: string | null }[]>(
    Prisma.sql`SELECT ${profile.name} AS name, ${profile.handle} AS handle, ${brick} AS brick`,
  );
  // With nothing to read, the answer stays the protective one
  const name = row?.name ?? ANONYMOUS_MAKER;
  return { name, brickName: row?.brick ?? name, anonymous: !row?.handle };
}
