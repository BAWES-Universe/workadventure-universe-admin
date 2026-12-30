import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HOME_LAUNCHER_CHECK } from '@/lib/agent37/home-launcher';
import { HOME_PAGE_PATH } from '@/lib/agent37/home-page';
import { UNIVERSE_UP } from '@/lib/agent37/image-files';
import { imageContext } from '@/lib/agent37/image';
import type { Agent37Client } from '@/lib/agent37/client';
import { Agent37ComputerProvider } from '@/lib/agent37/provider';

const python = spawnSync('python3', ['--version']).status === 0 ? it : it.skip;
python('distinguishes the pre-Home launcher from the current image, inconclusive reads and an ordinary future rebuild', () => {
  const dir = mkdtempSync(join(tmpdir(), 'launcher-'));
  try {
    // Only fixture paths and their Unix owner differ. No launcher is executed.
    const script = HOME_LAUNCHER_CHECK
      .replace("Path('/usr/local/bin/universe-up')", `Path('${dir}/up')`)
      .replace(`Path('${HOME_PAGE_PATH}')`, `Path('${dir}/home')`)
      .replace("Path('/etc/chromium/policies/managed/universe.json')", `Path('${dir}/policy')`)
      .replace('info.st_uid != 0', `info.st_uid != ${process.getuid!()}`);
    const check = (text: string, mode = 0o755) => {
      writeFileSync(join(dir, 'up'), text);
      chmodSync(join(dir, 'up'), mode);
      const result = spawnSync('sh', ['-c', script], { encoding: 'utf8' });
      expect(result.status).toBe(0);
      return result.stdout.trim();
    };
    // The decisive lines from 2385bed4, lib/agent37/image-files.ts.
    const blank = 'VERSION="4"\n    about:blank >>"$LOGS/chromium.log" 2>&1 </dev/null &\n';
    expect(check(blank)).toBe('pre_home');
    expect(check(blank, 0o777)).toBe('unknown');
    expect(check(blank.replace('"4"', '"6"'))).toBe('unknown');
    expect(check('VERSION="4"')).toBe('unknown');
    expect(check(UNIVERSE_UP)).toBe('unknown');
    writeFileSync(join(dir, 'home'), '');
    writeFileSync(join(dir, 'policy'), '');
    expect(check(UNIVERSE_UP)).toBe('home');
    expect(check(blank)).toBe('unknown');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('accepts only the expected machine and Brick on a verified build with a known template revision', async () => {
  const image = { hash: imageContext().hash, revision: 8, state: 'ready' as const, buildId: 'test', startedAt: '', failures: 0, error: null };
  const instance = { id: 'm', template_revision: 7 as number | null, metadata: { creation_id: 'brick:b' }, status: 'stopped' };
  const getInstance = jest.fn(async () => instance);
  const provider = new Agent37ComputerProvider({
    client: { getInstance } as unknown as Agent37Client,
    image: async () => image, outstandingReserveMicros: async () => 0,
  });
  await expect(provider.homeRevision('b', 'm')).resolves.toEqual({ revision: 7, current: 8 });
  await expect(provider.homeRevision('b', 'other')).resolves.toBeNull();
  await expect(provider.homeRevision('other', 'm')).resolves.toBeNull();
  instance.template_revision = null;
  await expect(provider.homeRevision('b', 'm')).resolves.toBeNull();
  instance.template_revision = 7;
  image.hash = 'different-build';
  await expect(provider.homeRevision('b', 'm')).resolves.toBeNull();
});
