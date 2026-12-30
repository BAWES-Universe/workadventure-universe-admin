/**
 * The phone page on a Brick's computer (lib/computer-phone-script says how): running its two commands, and seeing that the computer never goes
 * back to Brick as a phone.
 */
import { prisma } from '@/lib/db';
import { underLookLock } from '@/lib/computer-look-lock';
import { getComputerProvider } from '@/lib/computer-provider';
import { readBesideJob } from '@/lib/computer-screen-home';
import { phonePageCommand, readGoAnswer, readPhonePageAnswer, type PhonePageArea, type PhoneSize } from '@/lib/computer-phone-script';

/** The person waits for both: the game gives up on a request at 20 s. */
const ON_MS = 15_000;
const OFF_MS = 8_000;

/** The awake machine of this Brick on this server's provider, or null: a command is never what wakes one. */
async function awakeMachine(botId: string) {
  const row = await prisma.brickComputer.findUnique({ where: { botId }, select: { machine: true, provider: true, providerRef: true } });
  const provider = getComputerProvider();
  if (!row?.providerRef || !provider || row.provider !== provider.kind || row.machine !== 'working') return null;
  return { provider, ref: row.providerRef };
}

type Machine = NonNullable<Awaited<ReturnType<typeof awakeMachine>>>;

/**
 * Sends a command to the computer while its owner holds it, admitted as a look is (lib/computer-look): a rest or a hand back waits for it, and the
 * machine and who holds it are read again right before it goes, so a command never wakes a machine that has just gone to rest. Null when it did not go.
 */
function whileHeld<T>(botId: string, ref: string, send: (machine: Machine) => Promise<T>): Promise<T | null> {
  return readBesideJob(botId, (stillOn) =>
    underLookLock(botId, async (inTime) => {
      const [machine, row] = await Promise.all([awakeMachine(botId), prisma.brickComputer.findUnique({ where: { botId }, select: { controlState: true } })]);
      if (!stillOn() || !inTime() || !machine || machine.ref !== ref || row?.controlState !== 'human_ready') return null;
      return send(machine);
    }),
  ).then((sent) => (sent === 'fenced' ? null : sent));
}

/** Marked before and after `on`, each time a new number: an `off` clears the mark only if no `on` has written since it was sent. */
const markPhonePage = (botId: string) => prisma.brickComputer.updateMany({ where: { botId }, data: { phonePageOn: true, phonePageSeq: { increment: 1 } } });

/** Switches the running browser to a phone page of this size (asked again, it only keeps it on). Null when it could not be done. */
export async function turnPhonePageOn(botId: string, size: PhoneSize): Promise<PhonePageArea | null> {
  const machine = await awakeMachine(botId);
  if (!machine) return null;
  // Written first: whatever becomes of the command, a return to Brick from now on switches it off
  await markPhonePage(botId);
  try {
    const done = await whileHeld(botId, machine.ref, (now) => now.provider.exec(now.ref, phonePageCommand('on', size), { timeoutMs: ON_MS }));
    if (!done) return null;
    const area = readPhonePageAnswer('on', done.exitCode, done.stdout);
    return area === 'off' ? null : area;
  } catch (error) {
    console.error('[Computer] Could not show a phone page:', error instanceof Error ? error.message : 'unknown');
    return null;
  } finally {
    await markPhonePage(botId);
  }
}

/** Opens an address in the page on the screen of an awake machine; false when it could not. */
export async function openAddress(botId: string, address: string): Promise<boolean> {
  const machine = await awakeMachine(botId);
  if (!machine) return false;
  try {
    const done = await whileHeld(botId, machine.ref, (now) => now.provider.exec(now.ref, phonePageCommand('go', undefined, undefined, undefined, address), { timeoutMs: OFF_MS }));
    if (!done) return false;
    return readGoAnswer(done.exitCode, done.stdout);
  } catch (error) {
    console.error('[Computer] Could not open an address:', error instanceof Error ? error.message : 'unknown');
    return false;
  }
}

/**
 * Back to the computer's own layout, when a phone page was asked for. A machine that is not working has no browser left to switch. A command
 * that does not get through leaves the mark, so the next call asks again; the program on the computer also leaves on its own.
 *
 * `unmarked`: send it whatever the mark says, for a page that may have been switched on after another caller cleared the mark.
 * False when the browser may still be a phone page.
 */
export async function endPhonePage(botId: string, unmarked = false): Promise<boolean> {
  const row = await prisma.brickComputer.findUnique({ where: { botId }, select: { phonePageOn: true, phonePageSeq: true } });
  if (!row || (!row.phonePageOn && !unmarked)) return true;
  const machine = await awakeMachine(botId);
  if (machine) {
    try {
      const done = await machine.provider.exec(machine.ref, phonePageCommand('off'), { timeoutMs: OFF_MS });
      if (readPhonePageAnswer('off', done.exitCode, done.stdout) !== 'off') return false;
    } catch (error) {
      console.error('[Computer] Could not put the computer layout back:', error instanceof Error ? error.message : 'unknown');
      return false;
    }
  }
  // An `on` that wrote since this was asked may have switched it back: its mark stands, and the next call asks again
  const cleared = await prisma.brickComputer.updateMany({ where: { botId, phonePageSeq: row.phonePageSeq }, data: { phonePageOn: false } });
  return cleared.count === 1;
}
