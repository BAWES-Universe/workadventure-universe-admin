import { z } from 'zod';
import { BrickPeopleError } from '@/lib/brick-members';
import { inTeam, teamView, type TeamActor } from '@/lib/brick-team-access';

// Preserve exact preview bytes, including line breaks and spaces. PostgreSQL cannot store NUL or lone surrogates.
const words = z.string().max(4000).refine((text) => text.trim().length > 0 && !/[\u0000\uD800-\uDFFF]/u.test(text));
const decision = z.union([
  z.object({ action: z.enum(['save', 'suggest']), text: words, confirmed: z.literal(true) }).strict(),
  z.object({ action: z.enum(['accept', 'decline']), id: z.string().min(1).max(100), text: words }).strict(),
]);

/** No private thread, memory, attachment or prompt ever goes in this table. A suggestion becomes the same row on acceptance. */
export function teamNotes(botId: string, actor: TeamActor, body?: unknown) {
  return inTeam(botId, actor, async (tx, ctx) => {
    const { userId, part } = ctx;
    if (body !== undefined) {
      const input = decision.parse(body);
      if ('confirmed' in input) {
        if ((input.action === 'save') !== (part === 'runs')) throw new BrickPeopleError('not_allowed');
        const now = new Date();
        await tx.brickTeamNote.create({
          data: { botId, text: input.text, authorId: userId, createdAt: now, ...(part === 'runs' && { saverId: userId, savedAt: now }) },
        });
      } else {
        if (part !== 'runs') throw new BrickPeopleError('not_allowed');
        const where = { botId, id: input.id, text: input.text, savedAt: null };
        const result = input.action === 'accept'
          ? await tx.brickTeamNote.updateMany({ where, data: { saverId: userId, savedAt: new Date() } })
          : await tx.brickTeamNote.deleteMany({ where });
        if (!result.count) throw new BrickPeopleError('changed');
      }
    }
    const rows = await tx.brickTeamNote.findMany({
      where: {
        botId,
        // A team turn only gets saved context. Pending words belong to the proposer and reviewers.
        ...(actor.roomId ? { savedAt: { not: null } } : part === 'uses' ? { OR: [{ savedAt: { not: null } }, { authorId: userId }] } : {}),
      },
      select: { id: true, text: true, createdAt: true, savedAt: true, author: { select: { name: true } }, saver: { select: { name: true } } },
      orderBy: [{ savedAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
    });
    const list = rows.map((row) => ({
      id: row.id, text: row.text, by: row.author?.name ?? '', at: row.createdAt.toISOString(),
      savedBy: row.saver?.name ?? null, savedAt: row.savedAt?.toISOString() ?? null,
    }));
    return { ...teamView(ctx), notes: list.filter((row) => row.savedAt !== null), suggestions: list.filter((row) => row.savedAt === null) };
  });
}
