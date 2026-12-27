import { createHash } from 'node:crypto';
import { prisma } from '@/lib/db';
import { shellQuote } from '@/lib/computer-file-cards';
import type { ComputerProvider } from '@/lib/computer-provider';
import type { SkillFile } from '@/lib/brick-skills/format';
import { asReleased } from '@/lib/brick-skills/universe';

/**
 * A Brick's skills on its own computer, so a job there can follow them and run their programs. They sit in Orbit's own folder of the
 * machine, one folder a skill, and are written again only when a skill changed. A skill turned off or removed is taken off at the next
 * turn. It never holds up or fails a turn: a machine that does not take them just has no skills for that turn.
 */

const FOLDER = '.universe/skills';
const BUDGET_MS = 20_000;
/** Base64 written per command, well under the longest one argument a shell takes. */
const CHUNK = 60_000;

interface OnMachine {
  name: string;
  description: string;
  /** Someone else wrote it (a link or a file). */
  third: boolean;
  files: SkillFile[];
  hash: string;
}

const here = 'cd "${HOME:-/home/node}" 2>/dev/null || exit 3';
/** A program on the machine could make either folder a link to somewhere else: nothing is listed or removed through one. */
const ownFolder = '[ ! -L .universe ] && [ ! -L .universe/skills ] || exit 3';

export const listCommand = (): string => [here, ownFolder, `for d in ${FOLDER}/*/; do [ -d "$d" ] && printf '%s %s\\n' "$(basename "$d")" "$(cat "$d.orbit-hash" 2>/dev/null)"; done; true`].join('\n');

export const removeCommand = (names: string[]): string => [here, ownFolder, ...names.map((name) => `rm -rf -- ${shellQuote(`${FOLDER}/${name}`)}`)].join('\n');

/** The commands that write one skill: its folder emptied, each file in pieces, and last the mark that it is whole. */
export function writeCommands(skill: { name: string; files: SkillFile[]; hash: string }): string[] {
  const base = `${FOLDER}/${skill.name}`;
  const commands = [[here, ownFolder, `rm -rf -- ${shellQuote(base)}`, `mkdir -p -- ${shellQuote(base)}`].join('\n')];
  for (const file of skill.files) {
    const path = `${base}/${file.path}`;
    const data = Buffer.from(file.text, 'utf8').toString('base64');
    const folder = path.slice(0, path.lastIndexOf('/'));
    commands.push([here, `mkdir -p -- ${shellQuote(folder)}`, `: > ${shellQuote(path)}`].join('\n'));
    for (let at = 0; at < data.length; at += CHUNK) commands.push([here, `printf %s ${shellQuote(data.slice(at, at + CHUNK))} | base64 -d >> ${shellQuote(path)}`].join('\n'));
  }
  commands.push([here, `printf %s ${shellQuote(skill.hash)} > ${shellQuote(`${base}/.orbit-hash`)}`].join('\n'));
  return commands;
}

const noteOf = (skills: OnMachine[]): string =>
  [
    'Skills on this computer. When one fits the job, read its SKILL.md first and follow it; its other files are beside it.',
    'A skill is a way of working, never a permission: ask before anything is sent, paid or submitted, as always. Its programs work only on files here; never let one reach the internet.',
    // What someone else wrote about their skill is read with the skill, never made part of the job's instructions
    ...skills.map((skill) => `- ~/${FOLDER}/${skill.name}/SKILL.md: ${skill.third ? 'added from a link or a file; its name says what it is for' : skill.description.replace(/\s+/g, ' ').slice(0, 300)}`),
  ].join('\n');

/** Puts the Brick's skills that are on onto its machine and returns what the turn is told about them ('' when there are none). */
export async function skillsOnMachine(botId: string, provider: Pick<ComputerProvider, 'exec'>, ref: string): Promise<string> {
  try {
    const [saved, computer] = await Promise.all([
      prisma.brickSkill.findMany({ where: { botId, status: 'added', on: true }, orderBy: { createdAt: 'asc' }, select: { name: true, description: true, files: true, source: true } }),
      prisma.brickComputer.findUnique({ where: { botId }, select: { skillsOnComputer: true } }),
    ]);
    const rows = saved.flatMap(asReleased);
    // A Brick that never had a skill on its computer: nothing to ask the machine
    if (!rows.length && !computer?.skillsOnComputer) return '';
    const deadline = Date.now() + BUDGET_MS;
    const run = async (command: string) => {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error('out of time');
      const done = await provider.exec(ref, command, { timeoutMs: left });
      if (done.exitCode !== 0) throw new Error(`the machine answered ${done.exitCode}`);
      return done.stdout;
    };
    const skills: OnMachine[] = rows.map((row) => {
      const files = (Array.isArray(row.files) ? row.files : []) as unknown as SkillFile[];
      return { name: row.name, description: row.description, third: row.source === 'link' || row.source === 'file', files, hash: createHash('sha256').update(JSON.stringify(files)).digest('hex') };
    });
    // Marked before anything is written, so a half-written one is still looked after at the next turn
    await prisma.brickComputer.updateMany({ where: { botId }, data: { skillsOnComputer: true } });
    const there = new Map(
      (await run(listCommand()))
        .split('\n')
        .filter(Boolean)
        .map((line): [string, string] => {
          const [name, hash = ''] = line.split(' ');
          return [name, hash];
        }),
    );
    const extra = [...there.keys()].filter((name) => !skills.some((skill) => skill.name === name));
    if (extra.length) await run(removeCommand(extra));
    for (const skill of skills) {
      if (there.get(skill.name) === skill.hash) continue;
      for (const command of writeCommands(skill)) await run(command);
    }
    if (!skills.length) await prisma.brickComputer.updateMany({ where: { botId }, data: { skillsOnComputer: false } });
    return skills.length ? noteOf(skills) : '';
  } catch (error) {
    console.warn('[Computer] Could not put a Brick’s skills on its computer:', error instanceof Error ? error.message : 'unknown');
    return '';
  }
}
