import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

/** The start script with stand-ins for the host's commands. Each one writes down what it was asked. */
function start(env: Record<string, string>) {
  const dir = mkdtempSync(path.join(tmpdir(), 'preview-up-'));
  const log = path.join(dir, 'log');
  const command = (name: string, body = '') => {
    writeFileSync(path.join(dir, name), `#!/bin/sh\necho "${name} $*" >> "${log}"\n${body}\n`);
    chmodSync(path.join(dir, name), 0o755);
  };
  for (const name of ['modprobe', 'sysctl', 'iptables', 'ip6tables']) command(name);
  command(
    'docker',
    `case "$*" in
  "rm "*) exit "\${RM:-0}";;
  "ps "*) [ -z "$PS_FAILS" ] || exit 1; echo "$STAYS";;
  *IPAM*) echo 172.30.98.0/24;;
  *bridge.name*) echo br-clips;;
esac`,
  );
  const { status } = spawnSync('sh', [path.join(process.cwd(), 'services/preview-host/preview-up'), 'artifact-clips'], {
    env: { PATH: `${dir}:${process.env.PATH}`, ...env } as unknown as NodeJS.ProcessEnv,
  });
  const asked = existsSync(log) ? readFileSync(log, 'utf8') : '';
  rmSync(dir, { recursive: true });
  return { status, asked };
}
const ADDRESS = { PUBLIC_IPV4: '192.0.2.1' };

it('starts the worker once its rules are complete', () => {
  const { status, asked } = start({ ...ADDRESS, RM: '1' });
  expect(status).toBe(0);
  expect(asked).toContain('iptables -A CLIPS -d 192.0.2.1 -j DROP');
  expect(asked).toContain('-v /usr/local/lib/preview-resolv.conf:/etc/resolv.conf:ro');
  expect(asked.lastIndexOf('iptables')).toBeLessThan(asked.indexOf('docker run'));
});

it.each([
  ['the old worker is still there', { ...ADDRESS, RM: '1', STAYS: 'abc123' }],
  ['Docker cannot say whether it is', { ...ADDRESS, PS_FAILS: 'yes' }],
  ['the host’s own addresses are not set', {}],
])('touches no rule and starts nothing when %s', (_, env) => {
  const { status, asked } = start(env as Record<string, string>);
  expect(status).not.toBe(0);
  expect(asked).not.toMatch(/iptables|docker run/);
});
