import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';

/**
 * Connections that recorded no kind (connect_kind NULL) are given one, once, by the rule the migrations used for those made before the kind
 * was kept: one with no account was made with no sign-in ('none', the managed rate, whatever setup is saved for the App: a stale one never
 * applies to a no-sign-in App); any other was connected by signing in, through a super admin's own setup ('setup') while one stood for the App
 * (app_settings 'ready-made-apps', apps.<key>.authConfigId), else 'signIn'. Never 'key', so no such connection leaves the monthly ceilings.
 * The release before this one writes connections with no kind while both run, so the same rule is run again when this release starts, and
 * on the first priced use of a connection it missed: its price tier is frozen when it is first seen and never follows a setup added or
 * removed later. One statement, so the setup read and the write are of one moment.
 */
const freeze = (only: Prisma.Sql) => prisma.$executeRaw`
  UPDATE "app_connections" c SET "connect_kind" = CASE
      WHEN c."provider_account_id" IS NULL THEN 'none'
      WHEN NULLIF((SELECT s."value" -> 'apps' -> c."provider_toolkit" ->> 'authConfigId' FROM "app_settings" s WHERE s."key" = 'ready-made-apps'), '') IS NOT NULL THEN 'setup'
      ELSE 'signIn'
    END
  WHERE c."source" = 'ready_made' AND c."provider_toolkit" IS NOT NULL AND c."connect_kind" IS NULL ${only}`;

/** Every connection with no kind yet, given one (at start-up; running it again changes nothing). How many were given one. */
export const freezeConnectKinds = (): Promise<number> => freeze(Prisma.empty);

/**
 * How this connection was made, for its price and the monthly ceilings: as recorded, else given now by the rule above (and kept), so the
 * next use, and every one after, is priced the same. Null only for a connection that is not a ready-made App's.
 */
export async function connectKindFor(connection: { id: string; connectKind: string | null }): Promise<string | null> {
  if (connection.connectKind) return connection.connectKind;
  await freeze(Prisma.sql`AND c."id" = ${connection.id}`);
  // Read back: what this call wrote, or what another call or the start-up run wrote first
  return (await prisma.appConnection.findUnique({ where: { id: connection.id }, select: { connectKind: true } }))?.connectKind ?? null;
}
