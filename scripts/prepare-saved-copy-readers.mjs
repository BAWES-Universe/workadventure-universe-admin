#!/usr/bin/env node
// Run in a clean, disposable release checkout. No runtime setting is read by Orbit.
import { readFileSync, writeFileSync } from 'node:fs';

const file = 'lib/agent37/saved-copies.ts';
const source = readFileSync(file, 'utf8');
const generation = 'const key = copyKey(botId, await onTheDatabaseClock(askedAt));';
const legacy = 'const key = legacyCopyKey(botId);';
if (source.split(generation).length !== 2 || !source.includes('export async function latestSavedCopy(')) {
  throw new Error('Unexpected saved-copy source. Stop and verify the reader build.');
}
const readers = source.replace(generation, legacy);
writeFileSync(file, readers);
if (readFileSync(file, 'utf8') !== readers) throw new Error('Reader build preparation failed');
console.log('Prepared saved-copy readers with legacy writes.');
