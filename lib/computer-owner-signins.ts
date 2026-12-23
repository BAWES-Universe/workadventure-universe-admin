/**
 * The owner's own sign-ins, made with "Open browser" on the Brick page, carried to the jobs that come after (lib/computer-owner-signins-script says what is kept and where).
 * The row only says WHOSE are kept (`signins_kept_for`): the cookies never leave the Brick's machine. They are put back only for a job of that same person.
 */
import { prisma } from '@/lib/db';
import { getComputerProvider } from '@/lib/computer-provider';
import { isSafePersonId, ownerSignInsCommand, readOwnerSignInsAnswer, type OwnerSignInsAction } from '@/lib/computer-owner-signins-script';

const COMMAND_MS = 45_000;

/** The awake machine of this Brick on this server's provider, or null: a command is never what wakes one. */
async function awakeMachine(botId: string) {
  const row = await prisma.brickComputer.findUnique({ where: { botId }, select: { machine: true, provider: true, providerRef: true, signInsKeptFor: true } });
  const provider = getComputerProvider();
  if (!row?.providerRef || !provider || row.provider !== provider.kind || row.machine !== 'working') return null;
  return { provider, ref: row.providerRef, keptFor: row.signInsKeptFor };
}

async function run(machine: NonNullable<Awaited<ReturnType<typeof awakeMachine>>>, action: OwnerSignInsAction, personId: string): Promise<{ cookies: number } | null> {
  try {
    const done = await machine.provider.exec(machine.ref, ownerSignInsCommand(action, personId), { user: 'root', timeoutMs: COMMAND_MS });
    return readOwnerSignInsAnswer(done.exitCode, done.stdout);
  } catch (error) {
    console.error(`[Computer] Could not ${action} an owner’s browser sign-ins:`, error instanceof Error ? error.message : 'unknown');
    return null;
  }
}

/** Puts this person's kept sign-ins into the running browser. True when there were none to put back or they are in; false when they are kept and could not be put back. */
export async function loadOwnerSignIns(botId: string, personId: string): Promise<boolean> {
  if (!isSafePersonId(personId)) return true;
  const machine = await awakeMachine(botId);
  if (!machine || machine.keptFor !== personId) return true;
  return (await run(machine, 'load', personId)) !== null;
}

/** Keeps what the browser holds now as this person's sign-ins (the end of their own session). Never throws: a machine that cannot be read keeps nothing. */
export async function keepOwnerSignIns(botId: string, personId: string): Promise<void> {
  if (!isSafePersonId(personId)) return;
  const machine = await awakeMachine(botId);
  if (!machine) return;
  const kept = await run(machine, 'keep', personId);
  await prisma.brickComputer.updateMany({ where: { botId }, data: { signInsKeptFor: kept && kept.cookies > 0 ? personId : null } });
}
