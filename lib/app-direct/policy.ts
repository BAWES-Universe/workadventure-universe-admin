import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { lockGrant } from '@/lib/app-actions/grant';
import { definitionSchema, hashDefinition, toolNameStart, type Definition } from '@/lib/app-direct/definition';
import { headingOf } from '@/lib/app-direct/describe';

/**
 * A key app's operations as the tools of its grant (game #2044), so everything already built for tools works for it unchanged: the
 * bot server's gate (Right away, Asks first, Off per heading), the card that asks first, what a person confirmed and what they
 * remember, the review screen and the limit on how many a request may make.
 *
 *  - An operation we tested (`verified`) is confirmed under the heading it was classified under.
 *  - A custom operation waits to be confirmed. Until its owner confirms it, it asks first every time and nothing is remembered; once
 *    confirmed it follows its heading's setting.
 *  - The fingerprint holds the definition's version: when a definition changes, an operation's approval is gone and it waits again
 *    (a tested one is confirmed again by us, since we wrote it).
 */

/** The name the model calls an operation by: unique among a Brick's tools (a custom service says which of them with a few letters of its id). */
export function toolNameOf(definition: Pick<Definition, 'service' | 'short'>, operationId: string, connectionId: string): string {
  const parts = [toolNameStart(definition.short, operationId)];
  if (definition.service === 'custom') parts.push(connectionId.replace(/[^a-z0-9]/gi, '').slice(0, 4).toLowerCase());
  return parts.join('_').slice(0, 64);
}

export const fingerprintOf = (definitionHash: string, operationId: string): string => createHash('sha256').update(`${definitionHash}:${operationId}`).digest('hex');

/** A tool row changed between the read and the write of the same call: the whole call is read again. */
class StaleTools extends Error {}

/** Makes the grant's tools match the definition it uses. Cheap when nothing changed. Returns true when something did. */
export async function ensureKeyAppTools(serverId: string, attempt = 0): Promise<boolean> {
  const server = await prisma.botMcpServer.findUnique({ where: { id: serverId }, include: { connection: true, tools: { select: { id: true, name: true, fingerprint: true, heading: true, confirmedAt: true } } } });
  const connection = server?.connection;
  if (!server || !connection || connection.kind !== 'direct' || !connection.definition) return false;
  const parsed = definitionSchema.safeParse(connection.definition);
  if (!parsed.success || hashDefinition(parsed.data) !== connection.definitionHash) return false;
  const definition = parsed.data;
  const hash = connection.definitionHash as string;
  const wanted = definition.operations.map((operation) => ({ operation, name: toolNameOf(definition, operation.id, connection.id), fingerprint: fingerprintOf(hash, operation.id) }));
  const byName = new Map(server.tools.map((tool) => [tool.name, tool]));
  // closeTools keeps the confirmed heading while the action waits for a person to reopen it.
  // A new operation awaiting initial classification has no heading yet.
  const waiting = new Set(server.tools.filter((tool) => !tool.confirmedAt && tool.heading !== null).map((tool) => tool.name));
  const upToDate = wanted.length === server.tools.length && wanted.every((entry) => {
    const before = byName.get(entry.name);
    return before?.fingerprint === entry.fingerprint && (!entry.operation.verified || before.confirmedAt || waiting.has(entry.name));
  });
  if (upToDate) return false;

  try {
  await prisma.$transaction(async (tx) => {
    await lockGrant(tx, serverId);
    const now = new Date();
    for (const entry of wanted) {
      const heading = headingOf(entry.operation);
      const shown = { title: entry.operation.label.slice(0, 255), description: entry.operation.label.slice(0, 2000), suggestedHeading: heading, suggestionSource: 'builtIn' };
      // What we tested is confirmed by us, under the heading we classified it under; anything else waits for its owner
      const decided = {
        heading: entry.operation.verified || waiting.has(entry.name) ? heading : null,
        confirmedAt: entry.operation.verified && !waiting.has(entry.name) ? now : null,
        confirmedById: null,
        movedById: null,
      };
      const before = byName.get(entry.name);
      if (!before) await tx.botMcpTool.create({ data: { serverId, name: entry.name, fingerprint: entry.fingerprint, ...shown, ...decided } });
      // A row is written only while it still holds what was read: another call that already brought it up to date, or an owner who
      // decided on it since, is never overwritten by this older read (the call looks again instead)
      else if (before.fingerprint !== entry.fingerprint) {
        const written = await tx.botMcpTool.updateMany({ where: { id: before.id, fingerprint: before.fingerprint, confirmedAt: before.confirmedAt, heading: before.heading }, data: { fingerprint: entry.fingerprint, ...shown, ...decided } });
        if (written.count !== 1) throw new StaleTools();
      } else if (entry.operation.verified && !before.confirmedAt && !waiting.has(entry.name)) {
        const written = await tx.botMcpTool.updateMany({ where: { id: before.id, fingerprint: before.fingerprint, confirmedAt: null, heading: null }, data: { ...shown, ...decided } });
        if (written.count !== 1) throw new StaleTools();
      }
    }
    const names = new Set(wanted.map((entry) => entry.name));
    const gone = server.tools.filter((tool) => !names.has(tool.name));
    if (gone.length > 0) await tx.botMcpTool.deleteMany({ where: { id: { in: gone.map((tool) => tool.id) } } });
    await tx.botMcpServer.update({ where: { id: serverId }, data: { legacyText: false, policyRevision: { increment: 1 } } });
  });
  } catch (error) {
    // Two calls made the same tools at once and the other one won: look again at what is there now and make only what is still missing
    if (attempt < 3 && (error instanceof StaleTools || (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002'))) return ensureKeyAppTools(serverId, attempt + 1);
    throw error;
  }
  return true;
}
