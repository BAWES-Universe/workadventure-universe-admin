import { z } from 'zod';
import { prisma } from '@/lib/db';
import { pageAccess } from './access';
import { forViewer } from './read';

const id = z.string().min(1);
export const edit = z.union([
  z.object({ id, visibility: z.enum(['visible', 'friends', 'onlyMe']) }).strict(),
  z.object({ id, lineId: id, hidden: z.boolean() }).strict(),
]);

export async function change(viewer: string, input: z.infer<typeof edit>) {
  const botId = input.id;
  const grant = await pageAccess(botId, viewer);
  if (!grant?.own) return false;
  if ('visibility' in input) {
    const visibility = input.visibility;
    await prisma.brickPageSettings.upsert({
      where: { botId }, create: { botId, visibility }, update: { visibility },
    });
    return true;
  }
  const { lineId, hidden } = input;
  if (lineId.startsWith('taught:') || lineId.startsWith('learned:')) {
    const { skills } = await forViewer(viewer).history(grant);
    if (!skills.some(s => s.id === lineId)) return false;
    await prisma.$executeRaw`
      INSERT INTO brick_page_settings (bot_id, hidden_skills)
        VALUES (${botId}, CASE WHEN ${hidden} THEN ARRAY[${lineId}]::text[] ELSE '{}'::text[] END)
      ON CONFLICT (bot_id) DO UPDATE SET hidden_skills =
        array_remove(brick_page_settings.hidden_skills, ${lineId}) || EXCLUDED.hidden_skills`;
    return true;
  }
  const result = await prisma.brickHelp.updateMany({
    where: { id: lineId, botId, thankedAt: { not: null }, revokedAt: null, bot: { ownerId: viewer, deletedAt: null } },
    data: { hidden },
  });
  return result.count === 1;
}
