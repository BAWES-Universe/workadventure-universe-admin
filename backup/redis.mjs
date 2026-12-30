// redis-cli takes the password from the environment: an address on the command line would show it to the whole server.
import { Safe } from './errors.mjs';
import { run } from './exec.mjs';

export function redisTarget(address) {
  const url = new URL(address);
  const args = ['-h', url.hostname.replace(/^\[|\]$/g, ''), '-p', url.port || '6379'];
  if (url.protocol === 'rediss:') args.push('--tls');
  if (url.username) args.push('--user', decodeURIComponent(url.username));
  return { args, env: url.password ? { REDISCLI_AUTH: decodeURIComponent(url.password) } : {} };
}

/** Copies the whole server's data to `file`, checks the file reads, and returns how many keys there were. */
export async function redisCopy(address, file) {
  const { args, env } = redisTarget(address);
  const keyspace = await run('redis-cli', [...args, '-e', 'info', 'keyspace'], { env });
  if (!keyspace.includes('# Keyspace')) throw new Safe('redis-cli: sign-in refused');
  const keys = [...keyspace.matchAll(/^db\d+:keys=(\d+)/gm)].reduce((sum, match) => sum + Number(match[1]), 0);
  await run('redis-cli', [...args, '--rdb', file], { env });
  await run('redis-check-rdb', [file]);
  return keys;
}
