import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { createBrick } from '@/lib/brick-create';
import { checkFileById, checkFileByNumber } from '@/lib/computer-job-files';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const MiB = 1024 * 1024;

run('saved computer file policy on a disposable database', () => {
  const uuid = randomUUID();
  afterAll(async () => {
    await prisma.appSetting.deleteMany({ where: { key: 'file-limit.computerInputMb' } });
    await prisma.botFile.deleteMany({ where: { fileId: uuid } });
    await prisma.bot.deleteMany({ where: { owner: { uuid } } });
    await prisma.user.deleteMany({ where: { uuid } });
    await prisma.$disconnect();
  });

  it('checks the saved size at offer and start, including the exact boundary; a job already started keeps its file', async () => {
    const user = await prisma.user.create({ data: { uuid, email: uuid + '@example.test', name: 'Test' } });
    const bot = await createBrick({ ownerId: user.id, name: 'Test' });
    const file = await prisma.botFile.create({ data: {
      botId: bot.id, number: 1, ownerId: user.id, source: 'person', kind: 'document', name: 'test.txt',
      mimeType: 'text/plain', sizeBytes: MiB, bucket: 'chat-files', fileId: uuid, chatKind: 'dm', chatRef: uuid,
    } });
    await prisma.appSetting.create({ data: { key: 'file-limit.computerInputMb', value: 1 } });
    expect((await checkFileByNumber(bot.id, user.id, 1)).ok).toBe(true);
    await prisma.botFile.update({ where: { id: file.id }, data: { sizeBytes: MiB + 1 } });
    const rejected = { ok: false, reason: 'file_too_big' };
    expect(await checkFileByNumber(bot.id, user.id, 1)).toEqual(rejected);
    // The copy of a job that began with it: the number lowered since does not stop it, the fixed most a computer takes does
    expect((await checkFileById(bot.id, user.id, file.id)).ok).toBe(true);
    await prisma.botFile.update({ where: { id: file.id }, data: { sizeBytes: 25 * MiB + 1 } });
    expect(await checkFileById(bot.id, user.id, file.id)).toEqual(rejected);
    // A saved number above the maximum reads as the maximum
    await prisma.appSetting.update({ where: { key: 'file-limit.computerInputMb' }, data: { value: 999 } });
    await prisma.botFile.update({ where: { id: file.id }, data: { sizeBytes: 25 * MiB } });
    expect((await checkFileByNumber(bot.id, user.id, 1)).ok).toBe(true);
  });
});
