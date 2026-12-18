/** Owner operation for #1118. No public route. Defaults to a read-only count of template revisions. */
import { getComputerProvider } from '@/lib/computer-provider';
import { homeFleet } from '@/lib/computer-home-replacement';
import { prisma } from '@/lib/db';

async function main() {
  const provider = getComputerProvider();
  if (!provider) throw new Error('provider_unavailable');
  const command = process.argv.slice(2);
  if (command.length === 0) {
    console.log(JSON.stringify({ revisions: await homeFleet(provider, 'count') }));
    return;
  }
  if (command.length !== 1 || command[0] !== 'replace-pre-home') throw new Error('invalid_command');
  const before = await homeFleet(provider, 'count');
  console.log(JSON.stringify({ before }));
  const outcomes = {};
  await homeFleet(provider, 'repair', outcomes);
  console.log(JSON.stringify({ outcomes, after: await homeFleet(provider, 'count') }));
}

main().catch(() => {
  console.error('home_operation_failed');
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
