/**
 * The owner's own sign-ins, made with "Open browser" on the Brick page, carried to the jobs that come after (lib/computer-owner-signins-script says what is kept and where).
 * The row only says WHOSE are kept (`signins_kept_for`): the cookies never leave the Brick's machine. They are put back only for a job of that same person, and kept until
 * that person forgets them. Once thrown away they are never put back, whether or not the machine could delete them yet (`signins_delete_due`): while a delete is due, nothing
 * is kept or put back. The machine's delete runs under the claim every park and restore of a browser runs under, so it never runs in the middle of one.
 */
import { prisma } from '@/lib/db';
import { getComputerProvider } from '@/lib/computer-provider';
import { withClaim } from '@/lib/computer-browser-profile';
import { isSafePersonId, ownerSignInsCommand, OWNER_SIGNINS_PLACES, readOwnerSignInsAnswer, type OwnerSignInsAction } from '@/lib/computer-owner-signins-script';

/** How long each command may take. A save is read while the person waits for their "Hand back" to be answered (the game gives up at 20 s), so it is given less. */
const COMMAND_MS: Record<OwnerSignInsAction, number> = { keep: 12_000, load: 45_000, drop: 45_000, forget: 45_000 };
const KEEP_ANSWER_WAIT_S = 5;
/** How many times (a quarter second apart) a delete looks for the machine's claim before it is left due: the person who said "forget" is waiting. */
const CLAIM_LOOKS = 20;

/** `file`: the kept cookies are to be deleted. `all`: the person forgot them, so the running browser and the parked ones too. */
export type SignInsToDelete = 'file' | 'all';

/** The awake machine of this Brick on this server's provider, or null: a command is never what wakes one. */
async function awakeMachine(botId: string) {
  const row = await prisma.brickComputer.findUnique({ where: { botId }, select: { machine: true, provider: true, providerRef: true, updatedAt: true, signInsKeptFor: true, signInsForgottenAt: true, signInsDeleteDue: true } });
  const provider = getComputerProvider();
  if (!row?.providerRef || !provider || row.provider !== provider.kind || row.machine !== 'working') return null;
  return { provider, ref: row.providerRef, updatedAt: row.updatedAt, keptFor: row.signInsKeptFor, forgottenAt: row.signInsForgottenAt, due: row.signInsDeleteDue as SignInsToDelete | null };
}

async function run(machine: NonNullable<Awaited<ReturnType<typeof awakeMachine>>>, action: OwnerSignInsAction, personId: string): Promise<ReturnType<typeof readOwnerSignInsAnswer>> {
  try {
    const places = action === 'keep' ? { ...OWNER_SIGNINS_PLACES, answerWait: KEEP_ANSWER_WAIT_S } : OWNER_SIGNINS_PLACES;
    const done = await machine.provider.exec(machine.ref, ownerSignInsCommand(action, personId, places), { user: 'root', timeoutMs: COMMAND_MS[action] });
    return readOwnerSignInsAnswer(done.exitCode, done.stdout);
  } catch (error) {
    console.error(`[Computer] Could not ${action} an owner’s browser sign-ins:`, error instanceof Error ? error.message : 'unknown');
    return null;
  }
}

/** Throws the kept sign-ins away: from this write on they are put back for nobody, and the machine's copy is due for deletion (`deleteDueSignIns`). */
export async function discardSignIns(botId: string, what: SignInsToDelete): Promise<void> {
  await prisma.$transaction([
    prisma.brickComputer.updateMany({ where: { botId }, data: { signInsKeptFor: null, signInsForgottenAt: new Date() } }),
    // A forget that is still due is never narrowed to the file alone
    prisma.brickComputer.updateMany({ where: { botId, ...(what === 'file' ? { signInsDeleteDue: null } : {}) }, data: { signInsDeleteDue: what } }),
  ]);
}

/**
 * Deletes what is due, on a machine that is awake (or that is gone, its copy with it). True when nothing is left to delete. It runs under the machine's claim: a browser that is
 * being put away or brought back is never read as "no browser" and left holding what was to be deleted. A claim that cannot be had leaves it due.
 */
export async function deleteDueSignIns(botId: string): Promise<boolean> {
  const row = await prisma.brickComputer.findUnique({ where: { botId }, select: { providerRef: true, signInsForgottenAt: true, signInsDeleteDue: true } });
  if (!row?.signInsDeleteDue) return true;
  // Only the discard that was read: one made meanwhile is still due
  const settled = async (forgottenAt: Date | null) => (await prisma.brickComputer.updateMany({ where: { botId, signInsForgottenAt: forgottenAt }, data: { signInsDeleteDue: null } })).count === 1;
  if (!row.providerRef) return settled(row.signInsForgottenAt);
  const done = await withClaim(
    botId,
    async () => {
      const machine = await awakeMachine(botId);
      if (!machine) return false;
      if (!machine.due) return true;
      // The id in the command only has to be a safe one: both actions delete whatever files are there
      return (await run(machine, machine.due === 'all' ? 'forget' : 'drop', 'owner')) !== null && settled(machine.forgottenAt);
    },
    CLAIM_LOOKS,
  );
  return done === true;
}

/** Puts this person's kept sign-ins into the running browser. True when there were none to put back or they are in; false when they are kept and could not be put back. */
export async function loadOwnerSignIns(botId: string, personId: string): Promise<boolean> {
  if (!isSafePersonId(personId)) return true;
  const machine = await awakeMachine(botId);
  if (machine?.due) return false;
  if (!machine || machine.keptFor !== personId) return true;
  const loaded = await run(machine, 'load', personId);
  // Forgotten while they were being put back: they are taken out again
  const now = await prisma.brickComputer.findUnique({ where: { botId }, select: { signInsForgottenAt: true } });
  if (now?.signInsForgottenAt?.getTime() !== machine.forgottenAt?.getTime()) {
    await discardSignIns(botId, 'all');
    return deleteDueSignIns(botId);
  }
  // An empty or absent saved copy has nothing left to offer. A later save, even for this same owner, wins.
  if (loaded?.cookies === 0 && !loaded.replayed) {
    await prisma.brickComputer.updateMany({
      where: { botId, providerRef: machine.ref, updatedAt: machine.updatedAt, signInsKeptFor: personId, signInsForgottenAt: machine.forgottenAt, signInsDeleteDue: null },
      data: { signInsKeptFor: null },
    });
  }
  return loaded !== null;
}

/**
 * Keeps what the browser holds now as this person's sign-ins (the end of their own session). A save that did not reach the machine keeps nothing, and the older copy the
 * machine may still hold (with sign-ins the person has since signed out of) is thrown away. Nothing is read while a delete is due: the browser may still hold what it is to
 * delete. Only the save and the database's discard are done here, because the person is waiting; the caller deletes the machine's copy afterwards (`deleteDueSignIns`).
 */
export async function keepOwnerSignIns(botId: string, personId: string): Promise<void> {
  if (!isSafePersonId(personId)) return;
  const machine = await awakeMachine(botId);
  if (machine?.due) return;
  const kept = machine ? await run(machine, 'keep', personId) : null;
  if (machine && kept) {
    const { count } = await prisma.brickComputer.updateMany({ where: { botId, signInsForgottenAt: machine.forgottenAt, signInsDeleteDue: null }, data: { signInsKeptFor: kept.cookies > 0 ? personId : null } });
    if (count === 1) return;
  }
  // Not reached, or forgotten while they were being saved
  await discardSignIns(botId, 'file');
}
