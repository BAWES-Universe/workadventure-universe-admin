/** Owner operation for #1118. No public route. Defaults to a read-only count of template revisions. */
import { createInterface } from 'node:readline/promises';
import { getComputerProvider } from '@/lib/computer-provider';
import { runHomeCommand } from '@/lib/computer-home-command';
import { prisma } from '@/lib/db';

async function main() {
  const provider = getComputerProvider();
  if (!provider) throw new Error('provider_unavailable');
  await runHomeCommand(process.argv.slice(2), provider, async (prompt) => {
    const line = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return await line.question(prompt);
    } finally {
      line.close();
    }
  }, (text) => console.log(text));
}

main().catch(() => {
  console.error('home_operation_failed');
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
