import { execFileSync } from 'node:child_process';
import path from 'node:path';

test('a copy keeps its origin on a move, a late fingerprint propagates it and an unrelated owner is unchanged', () => {
  const output = execFileSync(process.execPath, [path.join(__dirname, '../helpers/run-file-preview-migration.mjs')], { encoding: 'utf8', timeout: 60000 });
  expect(JSON.parse(output)).toEqual([
    { id: 'a', from_encrypted_chat: true },
    { id: 'before', from_encrypted_chat: true },
    { id: 'copy', from_encrypted_chat: true },
    { id: 'different', from_encrypted_chat: false },
    { id: 'later', from_encrypted_chat: true },
    { id: 'new', from_encrypted_chat: true },
  ]);
}, 65000);
