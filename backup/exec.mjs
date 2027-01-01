import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { basename } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { cause, Safe } from './errors.mjs';
import { children, onStop } from './lifecycle.mjs';

let limitMs = 180 * 60_000;
export const setTimeLimit = (minutes) => (limitMs = minutes * 60_000);
export const timeLimitMs = () => limitMs;

/** Runs a program without a shell, within the time limit. Resolves with what it printed. */
export function run(command, args, { cwd, env, bare = false, input, stdinFile, stdoutFile, timeoutMs = limitMs } = {}) {
  const program = basename(command);
  return new Promise((resolve, reject) => {
    // `bare`: the program gets `env` and nothing else of this job's
    // In the Linux image, a run owns a process group. A helper can outlive its parent and keep the pipes open.
    const grouped = process.platform !== 'win32';
    const child = spawn(command, args, { cwd, detached: grouped, env: bare ? env : { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    children.add(child);
    let stdout = '';
    let stderr = '';
    let late = false;
    let broken;
    const stop = () => {
      if (grouped && child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
          return;
        } catch {
          // The process may have already exited.
        }
      }
      child.kill('SIGKILL');
    };
    const forget = onStop(stop);
    const timer = setTimeout(() => {
      late = true;
      reject(new Safe(`${program} timed out`));
      stop();
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
    }, timeoutMs);
    const piping = [];
    if (stdoutFile) piping.push(pipeline(child.stdout, createWriteStream(stdoutFile, { mode: 0o600 })).catch((error) => (broken = error)));
    else child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr = (stderr + chunk).slice(-4000)));
    child.stdin.on('error', () => {});
    if (stdinFile) piping.push(pipeline(createReadStream(stdinFile), child.stdin).catch((error) => (broken = error)));
    else child.stdin.end(input);
    const ended = () => {
      clearTimeout(timer);
      forget();
      children.delete(child);
    };
    child.on('error', (error) => {
      ended();
      reject(new Safe(`${program} could not be started (${error.code})`));
    });
    child.on('close', async (code) => {
      ended();
      await Promise.all(piping);
      if (late) return;
      if (code !== 0) return reject(new Safe(`${program} exited ${code ?? 'on a signal'}: ${cause(stderr)}`));
      // A program that ended happily without all of its data, or a file that could not be read or written, is no success
      if (broken) return reject(new Safe(`${program}: the data did not get through (${broken.code ?? broken.name})`));
      resolve(stdout);
    });
  });
}
