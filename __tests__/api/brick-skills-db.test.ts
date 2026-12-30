/**
 * A Brick's skills against a real database: one from a file is added only after the check, on its owner's own AI; a harmful one never;
 * one taught in chat or taken from Universe is added at once; what is off is not told to the Brick or put on its computer.
 * Runs only with ROLES_DB_TEST=yes and a DATABASE_URL to a migrated throwaway database.
 */
import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { createBrick } from '@/lib/brick-create';
import {
  addSkill,
  MAX_SKILLS,
  addUniverseSkill,
  cancelDraft,
  claimCheck,
  enabledSkills,
  lookAt,
  nameFor,
  putBackCheck,
  readSkillFile,
  removeSkill,
  setSkillOn,
  skillOf,
  skillsOf,
  stillWanted,
  takeVerdict,
  teachSkill,
} from '@/lib/brick-skills';
import { skillMd } from '@/lib/brick-skills/format';
import { FakeComputerProvider } from '@/lib/computer-provider';
import { skillsOnMachine } from '@/lib/brick-skills/computer';

const run = process.env.ROLES_DB_TEST === 'yes' ? describe : describe.skip;
const tag = randomUUID().slice(0, 8);
const ownerUuid = `skill-owner-${tag}`;
const ownKey = `key-skill-${tag}`;
let ownerId = '';
let brick = '';

const pdf = { files: [{ path: 'SKILL.md', text: skillMd('pdf', 'Fill in PDF forms.', '# PDF forms\n\nFill it.') }] };
const later = (minutes: number) => new Date(Date.now() + minutes * 60_000);

async function look(from: Parameters<typeof lookAt>[1] = pdf): Promise<string> {
  const looked = await lookAt(brick, from);
  if (!looked.ok) throw new Error(looked.problem);
  return looked.value.id;
}

async function claim() {
  const check = await claimCheck();
  if (!check) throw new Error('nothing to check');
  return check;
}

run('a Brick’s skills', () => {
  beforeAll(async () => {
    ownerId = (await prisma.user.create({ data: { uuid: ownerUuid, email: `${ownerUuid}@example.test`, name: ownerUuid } })).id;
    brick = (await createBrick({ ownerId, name: 'Moss' })).id;
    await prisma.botsAiProvider.create({ data: { providerId: ownKey, name: 'My key', type: 'openai', enabled: true, ownerId, model: 'model-a', settings: { kind: 'openai' } } });
    await prisma.bot.update({ where: { id: brick }, data: { aiProviderRef: ownKey } });
  });
  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: ownerId } });
    await prisma.botsAiProvider.deleteMany({ where: { providerId: ownKey } });
    await prisma.$disconnect();
  });
  beforeEach(async () => {
    await prisma.brickSkill.deleteMany({ where: { botId: brick } });
  });

  it('adds one from a file only after the check passed, and hands the check to one server', async () => {
    const id = await look();
    expect(await skillOf(brick, id)).toMatchObject({ status: 'checking', source: 'file', title: 'PDF forms', programs: 0, files: [{ path: 'SKILL.md' }] });
    expect(await addSkill(brick, id)).toBe('not_checked');
    expect((await skillsOf(brick)).skills).toEqual([]);

    const check = await claim();
    expect(check).toMatchObject({ id, botId: brick, userId: ownerUuid, title: 'PDF forms' });
    expect(await claimCheck()).toBeNull();
    expect(await takeVerdict(id, randomUUID(), true, '')).toBe(false);
    expect(await takeVerdict(id, check.lease, true, '')).toBe(true);
    expect(await skillOf(brick, id)).toMatchObject({ status: 'checked' });
    expect((await enabledSkills([brick])).get(brick)).toBeUndefined();

    expect(await addSkill(brick, id)).toBe('added');
    expect((await skillsOf(brick)).skills).toMatchObject([{ id, title: 'PDF forms', on: true, source: 'file' }]);
    expect((await enabledSkills([brick])).get(brick)).toEqual([{ name: 'pdf', title: 'PDF forms', description: 'Fill in PDF forms.', third: true }]);
    expect(await readSkillFile(brick, 'pdf')).toMatchObject({ files: ['SKILL.md'] });
    expect(await readSkillFile(brick, 'pdf', 'other.md')).toBeNull();
  });

  it('says what a draft would replace, who wrote a file as it is read, and whether a check is still wanted', async () => {
    await teachSkill(brick, 'pdf', 'Fill it with my address.');
    const id = await look();
    expect(await skillOf(brick, id)).toMatchObject({ replaces: { title: 'pdf', source: 'taught' } });
    expect(await readSkillFile(brick, 'pdf')).toMatchObject({ third: false });

    const check = await claim();
    expect(await stillWanted(id, check.lease)).toBe(true);
    expect(await stillWanted(id, randomUUID())).toBe(false);
    await takeVerdict(id, check.lease, true, '');
    await addSkill(brick, id);
    expect(await readSkillFile(brick, 'pdf')).toMatchObject({ third: true });

    // Steps taught under the same name do not take the file's place unseen: it stays, under the next name, and its writer's words stay out of the job's instructions
    await teachSkill(brick, 'pdf', 'Fill it my way.');
    expect(await readSkillFile(brick, 'pdf')).toMatchObject({ third: false });
    expect(await readSkillFile(brick, 'pdf-2')).toMatchObject({ third: true });
    const note = await skillsOnMachine(brick, new FakeComputerProvider(), 'm1');
    expect(note).toContain('pdf-2/SKILL.md: added from a link or a file; its name says what it is for');

    const next = await look();
    const again = await claim();
    await cancelDraft(brick, next);
    expect(await stillWanted(next, again.lease)).toBe(false);
  });

  it('leaves the added one in place when a Cancel of its replacement gets there first', async () => {
    await teachSkill(brick, 'pdf', 'Fill it with my address.');
    const id = await look();
    const check = await claim();
    await takeVerdict(id, check.lease, true, '');
    const before = (await skillsOf(brick)).skills;

    // The Cancel has deleted the draft but not yet committed when Add reads it
    let adding: ReturnType<typeof addSkill> | undefined;
    await prisma.$transaction(async (tx) => {
      await tx.brickSkill.deleteMany({ where: { id, botId: brick } });
      adding = addSkill(brick, id);
      // Add is waiting on the draft's row by now
      for (let tries = 0; tries < 200; tries++) {
        const [{ waiting }] = await prisma.$queryRaw<Array<{ waiting: bigint }>>`SELECT count(*) AS waiting FROM pg_locks WHERE NOT granted`;
        if (waiting > 0) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error('Add never waited');
    });

    expect(await adding).toBe('not_checked');
    expect((await skillsOf(brick)).skills).toEqual(before);
  });

  it('never adds a harmful one, and drops its files', async () => {
    const id = await look();
    const check = await claim();
    await takeVerdict(id, check.lease, false, 'It tells the Brick to send your files away.');
    expect(await skillOf(brick, id)).toMatchObject({ status: 'refused', reason: 'It tells the Brick to send your files away.', files: [] });
    expect(await addSkill(brick, id)).toBe('not_checked');
  });

  it('keeps one draft at a time, lets it be cancelled, and refuses a bad link at once', async () => {
    const first = await look();
    const second = await look();
    expect(await skillOf(brick, first)).toBeNull();
    await cancelDraft(brick, second);
    expect(await claimCheck()).toBeNull();
    expect(await lookAt(brick, { link: 'https://example.com/x/y' })).toEqual({ ok: false, problem: 'bad_link' });
  });

  it('waits for an AI that is not there, and gives up after the usual tries', async () => {
    await prisma.bot.update({ where: { id: brick }, data: { aiProviderRef: null } });
    try {
      const id = await look();
      expect(await skillOf(brick, id)).toMatchObject({ status: 'checking', waiting: 'ai' });
      for (let tries = 1; tries <= 3; tries += 1) expect(await claimCheck(later(tries * 2))).toBeNull();
      expect(await claimCheck(later(20))).toBeNull();
      expect(await skillOf(brick, id)).toMatchObject({ status: 'refused', reason: 'check_failed' });
    } finally {
      await prisma.bot.update({ where: { id: brick }, data: { aiProviderRef: ownKey } });
    }
  });

  it('tries a check that broke again, and does not count one that only waited', async () => {
    const id = await look();
    const one = await claim();
    await putBackCheck(id, one.lease, true);
    const two = await claim();
    await putBackCheck(id, two.lease, false);
    expect(await claimCheck()).toBeNull();
    expect(await claimCheck(later(2))).toMatchObject({ id });
    expect((await prisma.brickSkill.findUniqueOrThrow({ where: { id } })).attempts).toBe(2);
  });

  it('saves a taught one as shown and takes a Universe one at once; a same name takes its place', async () => {
    expect(await teachSkill(brick, 'Check supplier invoices', 'Add up the lines. List anything odd.')).toBe('added');
    expect(await teachSkill(brick, 'Check supplier invoices', 'Add up the lines again.')).toBe('added');
    expect(await addUniverseSkill(brick, 'make-a-clear-table', 'ar')).toBe('added');
    expect(await addUniverseSkill(brick, 'nope')).toBe('unknown');
    const { skills, universe } = await skillsOf(brick);
    expect(skills.map((skill) => [skill.title, skill.source])).toEqual([
      ['إعداد جدول واضح', 'universe'],
      ['Check supplier invoices', 'taught'],
    ]);
    expect(universe.find((skill) => skill.name === 'make-a-clear-table')?.added).toBe(true);
    expect((await readSkillFile(brick, 'check-supplier-invoices'))?.text).toContain('Add up the lines again.');
    // Neither is someone else's writing
    expect((await enabledSkills([brick])).get(brick)?.map((skill) => skill.third)).toEqual([undefined, undefined]);
    expect(nameFor('فحص الفواتير')).toMatch(/^skill-[a-z0-9]+$/);
    expect(nameFor('فحص الفواتير')).toBe(nameFor('فحص الفواتير'));
  });

  it('reads a Universe skill as this release has it, not as it was copied, and leaves out one we withdrew', async () => {
    await addUniverseSkill(brick, 'make-a-clear-table', 'ar');
    const current = (await readSkillFile(brick, 'make-a-clear-table'))!.text;
    // What an earlier release copied
    const old = { title: 'إعداد جدول', description: 'Old words.', files: [{ path: 'SKILL.md', text: 'Old steps.' }] };
    await prisma.brickSkill.updateMany({ where: { botId: brick }, data: old });
    await prisma.brickSkill.create({ data: { botId: brick, name: 'gone-from-universe', source: 'universe', status: 'added', ...old } });

    const { skills } = await skillsOf(brick);
    expect(skills.map((skill) => skill.title)).toEqual(['إعداد جدول واضح']);
    expect((await skillOf(brick, skills[0].id))?.files[0].text).toBe(current);
    expect((await readSkillFile(brick, 'make-a-clear-table'))?.text).toBe(current);
    expect(await readSkillFile(brick, 'gone-from-universe')).toBeNull();
    expect((await enabledSkills([brick])).get(brick)?.map((skill) => [skill.name, skill.description])).toEqual([['make-a-clear-table', expect.stringContaining('clear table')]]);
  });

  it('keeps one copy of a Universe skill when steps are taught under its title', async () => {
    await addUniverseSkill(brick, 'make-a-clear-table');
    expect(await teachSkill(brick, 'Make a clear table', 'My own way.')).toBe('added');
    expect((await skillsOf(brick)).universe.find((skill) => skill.name === 'make-a-clear-table')?.added).toBe(true);
    expect((await readSkillFile(brick, 'make-a-clear-table-2'))?.text).toContain('My own way.');

    // Adding it again, and teaching the same job again, each replace their own
    expect(await addUniverseSkill(brick, 'make-a-clear-table')).toBe('added');
    expect(await teachSkill(brick, 'Make a clear table', 'My newer way.')).toBe('added');
    const rows = await prisma.brickSkill.findMany({ where: { botId: brick }, orderBy: { name: 'asc' }, select: { name: true, source: true } });
    expect(rows).toEqual([
      { name: 'make-a-clear-table', source: 'universe' },
      { name: 'make-a-clear-table-2', source: 'taught' },
    ]);
  });

  it('gives a withdrawn Universe skill no place in a full list and no hold on its name', async () => {
    const gone = () => prisma.brickSkill.create({ data: { botId: brick, name: 'pdf', title: 'Gone', description: 'x', source: 'universe', files: [], status: 'added' } });
    await prisma.brickSkill.createMany({ data: Array.from({ length: MAX_SKILLS - 1 }, (_, at) => ({ botId: brick, name: `other-${at}`, title: `Other ${at}`, description: 'x', source: 'link', files: [], status: 'added' })) });
    await gone();
    expect(await teachSkill(brick, 'pdf', 'Fill it.')).toBe('added');
    expect(await prisma.brickSkill.findMany({ where: { botId: brick, title: { in: ['Gone', 'pdf'] } }, select: { name: true, title: true } })).toEqual([{ name: 'pdf', title: 'pdf' }]);

    // The same for one added from a file
    await prisma.brickSkill.deleteMany({ where: { botId: brick, title: 'pdf' } });
    await gone();
    await prisma.brickSkill.updateMany({ where: { botId: brick, title: 'Gone' }, data: { name: 'withdrawn' } });
    const id = await look();
    await takeVerdict(id, (await claim()).lease, true, '');
    expect(await addSkill(brick, id)).toBe('added');
    expect(await prisma.brickSkill.count({ where: { botId: brick, title: 'Gone' } })).toBe(0);
  });

  it('teaching the same job again replaces it wherever its name went, and a full list is left as it was', async () => {
    await teachSkill(brick, 'pdf', 'First way.');
    await prisma.brickSkill.updateMany({ where: { botId: brick }, data: { name: 'pdf-2' } });
    expect(await teachSkill(brick, 'pdf', 'Second way.')).toBe('added');
    expect((await skillsOf(brick)).skills.map((skill) => skill.title)).toEqual(['pdf']);
    expect((await readSkillFile(brick, 'pdf-2'))?.text).toContain('Second way.');

    await prisma.brickSkill.updateMany({ where: { botId: brick }, data: { name: 'make-a-clear-table', source: 'link', title: 'From a link' } });
    await prisma.brickSkill.createMany({ data: Array.from({ length: MAX_SKILLS - 1 }, (_, at) => ({ botId: brick, name: `other-${at}`, title: `Other ${at}`, description: 'x', source: 'link', files: [], status: 'added' })) });
    expect(await addUniverseSkill(brick, 'make-a-clear-table')).toBe('full');
    expect(await prisma.brickSkill.count({ where: { botId: brick, name: 'make-a-clear-table' } })).toBe(1);
  });

  it('keeps taught jobs whose names come out alike, and replaces one only by its own title', async () => {
    const titles = ['ملخص PDF', 'ترجمة PDF', 'تعبئة PDF'];
    for (const title of titles) expect(await teachSkill(brick, title, `Do: ${title}.`)).toBe('added');
    expect(new Set(titles.map(nameFor))).toEqual(new Set(['pdf']));
    expect(await teachSkill(brick, titles[0], 'The new way.')).toBe('added');
    const skills = (await skillsOf(brick)).skills;
    expect(skills.map((skill) => skill.title).sort()).toEqual([...titles].sort());
    const rows = await prisma.brickSkill.findMany({ where: { botId: brick } });
    expect(new Set(rows.map((row) => row.name)).size).toBe(3);
  });

  it('tells the Brick nothing of one that is off or removed', async () => {
    await teachSkill(brick, 'Write our posts', 'Short and warm.');
    const [{ id }] = (await skillsOf(brick)).skills;
    expect(await setSkillOn(brick, id, false)).toBe(true);
    expect((await enabledSkills([brick])).get(brick)).toBeUndefined();
    expect(await readSkillFile(brick, 'write-our-posts')).toBeNull();
    expect(await setSkillOn('someone-elses', id, true)).toBe(false);
    expect(await removeSkill(brick, id)).toBe(true);
    expect((await skillsOf(brick)).skills).toEqual([]);
  });

  it('puts what is on onto the computer once, and takes off what no longer is', async () => {
    await prisma.brickComputer.upsert({ where: { botId: brick }, create: { botId: brick }, update: { skillsOnComputer: false } });
    const machine = new Map<string, string>();
    const commands: string[] = [];
    const provider = {
      exec: async (_ref: string, command: string) => {
        commands.push(command);
        const hash = /printf %s '([a-f0-9]{64})' > '\.universe\/skills\/([^/]+)\//.exec(command);
        if (hash) machine.set(hash[2], hash[1]);
        if (command.includes('for d in')) return { exitCode: 0, stdout: [...machine].map(([name, mark]) => `${name} ${mark}\n`).join(''), stderr: '', truncated: false };
        for (const removed of command.matchAll(/rm -rf -- '\.universe\/skills\/([^'/]+)'$/gm)) if (!command.includes('mkdir')) machine.delete(removed[1]);
        return { exitCode: 0, stdout: '', stderr: '', truncated: false };
      },
    };
    expect(await skillsOnMachine(brick, provider, 'm1')).toBe('');
    expect(commands).toEqual([]);

    await teachSkill(brick, 'Write our posts', 'Short and warm.');
    const note = await skillsOnMachine(brick, provider, 'm1');
    expect(note).toContain('~/.universe/skills/write-our-posts/SKILL.md');
    expect([...machine.keys()]).toEqual(['write-our-posts']);
    commands.length = 0;
    await skillsOnMachine(brick, provider, 'm1');
    expect(commands).toHaveLength(1);

    await removeSkill(brick, (await skillsOf(brick)).skills[0].id);
    expect(await skillsOnMachine(brick, provider, 'm1')).toBe('');
    expect([...machine.keys()]).toEqual([]);
    // A machine that does not answer holds nothing up
    await teachSkill(brick, 'Write our posts', 'Short and warm.');
    expect(await skillsOnMachine(brick, { exec: async () => Promise.reject(new Error('asleep')) }, 'm1')).toBe('');
  });
});
