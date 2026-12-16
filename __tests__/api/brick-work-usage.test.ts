import { execFileSync } from 'node:child_process';
import path from 'node:path';

it('records real calls once for the admitted Brick and charges the same key or task share, even on fallback and Stop', () => {
  const output = execFileSync(process.execPath, ['--import', 'tsx', path.resolve('__tests__/helpers/run-brick-work-usage.ts')], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, CREDIT_BOOKS_PG: '' },
  });
  expect(output.trim().split('\n').pop()).toEqual('Work usage passed');
});
