import type { Prisma } from '@prisma/client';
import { prisma } from './db';

type Db = Prisma.TransactionClient;

/**
 * Writes an account that may be given `address`, told whether another account holds it already, in any capitals. An address is one address
 * however its capitals are written. The look and the
 * write run under one lock on the address, so two sign-ins at once never both find it free.
 */
export async function writeWithAddress<T>(address: string | null, userId: string | undefined, write: (db: Db, held: boolean) => Promise<T>): Promise<T> {
  if (!address) return write(prisma, false);
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('users.email:' || lower(btrim(${address}))))`;
    const others = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "users" WHERE lower(btrim("email")) = lower(btrim(${address})) AND "id" <> ${userId ?? ''} LIMIT 1`;
    return write(tx, others.length > 0);
  });
}

/**
 * The account of a sign-in token a route was handed: the one of its subject. A new account is left without an address another account
 * holds. Null when the token names no subject.
 */
export async function accountForToken(token: { sub?: unknown; email?: unknown; name?: unknown; preferred_username?: unknown }) {
  const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : null);
  const subject = text(token.sub);
  if (!subject) return null;
  const found = await prisma.user.findFirst({ where: { uuid: subject } });
  if (found) return found;
  const email = text(token.email);
  return writeWithAddress(email, undefined, (db, held) =>
    db.user.create({ data: { uuid: subject, email: held ? null : email, name: text(token.name) ?? text(token.preferred_username), isGuest: false } }),
  );
}
