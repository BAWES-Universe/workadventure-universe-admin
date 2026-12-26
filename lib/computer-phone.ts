/**
 * The phone page on a Brick's computer (lib/computer-phone-script says how): running its two commands, and seeing that the computer never goes
 * back to Brick as a phone.
 */
import { prisma } from '@/lib/db';
import { getComputerProvider } from '@/lib/computer-provider';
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

/** Switches the running browser to a phone page of this size (asked again, it only keeps it on). Null when it could not be done. */
export async function turnPhonePageOn(botId: string, size: PhoneSize): Promise<PhonePageArea | null> {
  const machine = await awakeMachine(botId);
  if (!machine) return null;
  // Written first: whatever becomes of the command, a return to Brick from now on switches it off
  await prisma.brickComputer.updateMany({ where: { botId }, data: { phonePageOn: true } });
  try {
    const done = await machine.provider.exec(machine.ref, phonePageCommand('on', size), { timeoutMs: ON_MS });
    const area = readPhonePageAnswer('on', done.exitCode, done.stdout);
    return area === 'off' ? null : area;
  } catch (error) {
    console.error('[Computer] Could not show a phone page:', error instanceof Error ? error.message : 'unknown');
    return null;
  }
}

/** Opens an address in the page on the screen of an awake machine; false when it could not. */
export async function openAddress(botId: string, address: string): Promise<boolean> {
  const machine = await awakeMachine(botId);
  if (!machine) return false;
  try {
    const done = await machine.provider.exec(machine.ref, phonePageCommand('go', undefined, undefined, undefined, address), { timeoutMs: OFF_MS });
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
  const row = await prisma.brickComputer.findUnique({ where: { botId }, select: { phonePageOn: true } });
  if (!row?.phonePageOn && !unmarked) return true;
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
  await prisma.brickComputer.updateMany({ where: { botId }, data: { phonePageOn: false } });
  return true;
}
