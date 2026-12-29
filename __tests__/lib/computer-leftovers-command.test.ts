/** @jest-environment node */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CLEAR_LEFTOVERS_COMMAND } from '@/lib/computer-leftovers';

describe('clearing building leftovers on a computer', () => {
  let home: string;
  const put = (path: string) => {
    mkdirSync(dirname(join(home, path)), { recursive: true });
    writeFileSync(join(home, path), 'x');
  };
  const there = (path: string) => existsSync(join(home, path));
  const run = (path = process.env.PATH) => {
    try {
      execFileSync('/bin/sh', ['-c', CLEAR_LEFTOVERS_COMMAND], { env: { HOME: home, PATH: path, NODE_ENV: 'test' }, stdio: 'pipe' });
      return 0;
    } catch (error) {
      return (error as { status: number }).status;
    }
  };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'leftovers-'));
    for (const file of ['site/package.json', 'site/node_modules/a/index.js', 'kept/node_modules/mine.txt', 'py/__pycache__/a.pyc', '.cache/pip/wheel', '.tool/node_modules/b']) put(file);
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it('removes what is rebuilt by itself, keeps the rest and ends well, also when a folder is not a project', () => {
    expect(run()).toBe(0);
    expect([there('site/node_modules'), there('py/__pycache__'), there('.cache/pip')]).toEqual([false, false, false]);
    expect([there('site/package.json'), there('kept/node_modules/mine.txt'), there('.tool/node_modules/b')]).toEqual([true, true, true]);
  });

  it('leaves a cache folder reached through a link: what it points at is the person’s', () => {
    rmSync(join(home, '.cache'), { recursive: true, force: true });
    put('work/pip/notes.txt');
    symlinkSync(join(home, 'work'), join(home, '.cache'));
    expect(run()).toBe(0);
    expect(there('work/pip/notes.txt')).toBe(true);
    expect(there('site/node_modules')).toBe(false);
  });

  it('passes by a folder it cannot open, instead of failing the whole run', () => {
    put('shut/inside');
    chmodSync(join(home, 'shut'), 0o000);
    try {
      expect(run()).toBe(0);
      expect(there('site/node_modules')).toBe(false);
    } finally {
      chmodSync(join(home, 'shut'), 0o755);
    }
  });

  it('tries every step, and says so when any one of them fails', () => {
    const bin = join(home, '.bin');
    mkdirSync(bin);
    // A stand-in `timeout` that runs nothing: it notes the step it was given and fails the chosen one
    const failing = (step: number) => {
      writeFileSync(join(bin, 'timeout'), `#!/bin/sh\necho "$2" >> "$HOME/.steps"\n[ "$(wc -l < "$HOME/.steps")" -eq ${step} ] && exit 124\nexit 0\n`, { mode: 0o755 });
      writeFileSync(join(home, '.steps'), '');
    };
    for (const step of [0, 1, 2, 3]) {
      failing(step);
      expect([step, run(`${bin}:${process.env.PATH}`)]).toEqual([step, step === 0 ? 0 : 1]);
      expect(readFileSync(join(home, '.steps'), 'utf8').trim().split('\n')).toEqual(['find', 'find', 'sh']);
    }
  });
});
