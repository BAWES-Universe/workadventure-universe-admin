/**
 * The phone page on a Brick's computer (lib/computer-phone-script says how): running its two commands, and seeing that the computer never goes
 * back to Brick as a phone.
 */
import { prisma } from '@/lib/db';
import { underLookLock } from '@/lib/computer-look-lock';
import { getComputerProvider } from '@/lib/computer-provider';
import { readBesideJob } from '@/lib/computer-screen-home';
import { phonePageCommand, readWhereAnswer, readGoAnswer, readPhonePageAnswer, type PhonePageArea, type PhoneSize } from '@/lib/computer-phone-script';

/** The person waits for both: the game gives up on a request at 20 s. */
const ON_MS = 15_000;
const OFF_MS = 8_000;

/** The awake machine of this Brick on this server's provider, or null: a command is never what wakes one. */
async function awakeMachine(botId: string) {
  const row = await prisma.brickComputer.findUnique({ where: { botId }, select: { machine: true, provider: true, providerRef: true, controlState: true, controlEpoch: true } });
  const provider = getComputerProvider();
  if (!row?.providerRef || !provider || row.provider !== provider.kind || row.machine !== 'working') return null;
  return { provider, ref: row.providerRef, state: row.controlState, epoch: row.controlEpoch };
}

type Machine = NonNullable<Awaited<ReturnType<typeof awakeMachine>>>;

/** A rest or fence waits for a look. Read the current machine under that mark, right before sending the command. */
function onAwakeMachine<T>(botId: string, send: (machine: Machine) => Promise<T | null>): Promise<T | null> {
  return readBesideJob(botId, (stillOn) =>
    underLookLock(botId, async (inTime) => {
      const machine = await awakeMachine(botId);
      if (!stillOn() || !inTime() || !machine) return null;
      return send(machine);
    }),
  ).then((sent) => (sent === 'fenced' ? null : sent));
}

/** Navigation and reads belong to the same stretch of owner control. Cleanup can also run during a return. */
function whileHeld<T>(botId: string, held: { ref: string; epoch: number }, send: (machine: Machine) => Promise<T>): Promise<T | null> {
  return onAwakeMachine(botId, async (machine) => {
    if (machine.ref !== held.ref || machine.state !== 'human_ready' || machine.epoch !== held.epoch) return null;
    return send(machine);
  });
}

export async function currentPage(botId: string, ref: string, epoch: number): Promise<{ host: string; secure: boolean } | null> {
  const done = await whileHeld(botId, { ref, epoch }, (now) => now.provider.exec(now.ref, phonePageCommand('where'), { timeoutMs: OFF_MS }));
  return !done || done.truncated ? null : readWhereAnswer(done.exitCode, done.stdout);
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
    const done = await whileHeld(botId, machine, (now) => now.provider.exec(now.ref, phonePageCommand('on', size), { timeoutMs: ON_MS }));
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
    const done = await whileHeld(botId, machine, (now) => now.provider.exec(now.ref, phonePageCommand('go', undefined, undefined, undefined, address), { timeoutMs: OFF_MS }));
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
      const done = await onAwakeMachine(botId, (now) => now.provider.exec(now.ref, phonePageCommand('off'), { timeoutMs: OFF_MS }));
      if (!done || readPhonePageAnswer('off', done.exitCode, done.stdout) !== 'off') return false;
    } catch (error) {
      console.error('[Computer] Could not put the computer layout back:', error instanceof Error ? error.message : 'unknown');
      return false;
    }
  }
  // An `on` that wrote since this was asked may have switched it back: its mark stands, and the next call asks again
  const cleared = await prisma.brickComputer.updateMany({ where: { botId, phonePageSeq: row.phonePageSeq }, data: { phonePageOn: false } });
  return cleared.count === 1;
}
