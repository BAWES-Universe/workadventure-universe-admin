import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { redact } from './config.mjs';

/** Runs a program without a shell. Resolves with what it printed; rejects with the end of what it complained about. */
export function run(command, args, { env, stdinFile, stdoutFile } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const piping = [];
    if (stdoutFile) piping.push(pipeline(child.stdout, createWriteStream(stdoutFile, { mode: 0o600 })));
    else child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr = (stderr + chunk).slice(-4000)));
    child.stdin.on('error', () => {});
    if (stdinFile) piping.push(pipeline(createReadStream(stdinFile), child.stdin).catch(() => {}));
    else child.stdin.end();
    child.on('error', reject);
    child.on('close', async (code) => {
      try {
        await Promise.all(piping);
      } catch (error) {
        return reject(error);
      }
      if (code === 0) resolve(stdout);
      else reject(new Error(redact(`${command} exited ${code}: ${stderr.trim().slice(-1500)}`)));
    });
  });
}
