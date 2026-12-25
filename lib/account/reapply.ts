import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { accountCode } from '@/lib/account/ids';
import { accountStore } from '@/lib/account/file-store';
import type { MessageChoice } from '@/lib/account/leaving';

/**
 * A backup restored from before an erasure brings the account back (Orbit #509). This finds every account on the list of
 * erased ones and asks for it to be erased again, at once. Run it after any restore. The list is kept in storage as well as
 * in the database, so an old database does not forget it.
 *
 * It goes through the same checks as the first time: an account with something other people use (the backup may be from
 * before it was handed on) is held and listed for an admin, never erased with them in it.
 */
const BATCH = 1000;

export async function reapplyErasures(now: Date = new Date()): Promise<{ listed: number; found: number }> {
  const [kept, stored] = await Promise.all([
    prisma.erasedAccount.findMany({ select: { code: true, messages: true, erasedAt: true } }),
    accountStore().erased(),
  ]);
  // With the first erasure's own moment, the earliest one kept: what was made since is left alone
  const erased = new Map<string, { messages: MessageChoice; cutoff: number }>();
  for (const row of [...kept.map(({ erasedAt, ...one }) => ({ ...one, cutoff: erasedAt.getTime() })), ...stored]) {
    const before = erased.get(row.code);
    if (!before || row.cutoff < before.cutoff) erased.set(row.code, { messages: row.messages as MessageChoice, cutoff: row.cutoff });
  }
  let found = 0;
  let cursor: string | undefined;
  for (;;) {
    const users = await prisma.user.findMany({ select: { id: true }, orderBy: { id: 'asc' }, take: BATCH, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}) });
    for (const { id } of users) {
      const listed = erased.get(accountCode(id));
      if (!listed) continue;
      const { messages, cutoff } = listed;
      // `reapply`: "Keep my account" cannot take this one back
      const request = { messages, dueAt: now, status: 'waiting', nextTryAt: null, paused: { bricks: [], aiKeys: [], voiceKeys: [], checks: [], pages: [], reapply: true, cutoff } };
      // One the backup caught half done goes on from where it was: who the person is was noted before their rows began to go, and
      // cannot be worked out again from what is left
      const begun = await prisma.accountDeletion.findFirst({ where: { userId: id, status: 'erasing' }, select: { paused: true } });
      if (begun) await prisma.accountDeletion.updateMany({ where: { userId: id, status: 'erasing' }, data: { paused: { ...(begun.paused as Prisma.JsonObject), reapply: true, cutoff } } });
      else await prisma.accountDeletion.upsert({ where: { userId: id }, create: { userId: id, requestedAt: now, ...request }, update: request });
      await prisma.user.update({ where: { id }, data: { sessionsEndedAt: now } });
      found += 1;
    }
    if (users.length < BATCH) break;
    cursor = users[users.length - 1].id;
  }
  return { listed: erased.size, found };
}
