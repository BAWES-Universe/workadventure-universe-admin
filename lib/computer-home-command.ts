import type { ComputerProvider } from '@/lib/computer-provider';
import { homeFleet } from '@/lib/computer-home-replacement';
import { CONFIRM_FLAG, LOSS_STATEMENT, confirmed } from '@/lib/computer-home-confirm';

/**
 * The owner's one command (scripts/computer-home.ts). No arguments: counts only. `replace-pre-home`: says what is lost, and removes
 * nothing until the owner types the phrase or passes the flag.
 */
export async function runHomeCommand(args: string[], provider: ComputerProvider, ask: (prompt: string) => Promise<string>, say: (line: string) => void): Promise<void> {
  if (args.length === 0) {
    say(JSON.stringify({ revisions: await homeFleet(provider, 'count') }));
    return;
  }
  if (args[0] !== 'replace-pre-home' || args.length > 2 || (args[1] !== undefined && args[1] !== CONFIRM_FLAG)) throw new Error('invalid_command');
  say(LOSS_STATEMENT);
  if (!(await confirmed(args.slice(1), ask))) {
    say(JSON.stringify({ replaced: false, reason: 'not_confirmed' }));
    return;
  }
  const before = await homeFleet(provider, 'count');
  say(JSON.stringify({ before }));
  const outcomes = {};
  await homeFleet(provider, 'repair', outcomes);
  say(JSON.stringify({ outcomes, after: await homeFleet(provider, 'count') }));
}
