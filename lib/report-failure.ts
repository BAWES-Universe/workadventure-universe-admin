/**
 * Our own failures that would otherwise reach only the server log, sent to Sentry with a fixed set of fields.
 *
 * Call it beside the log line: `reportFailure('api/bots', 'Error saving a rule', error)`. `area` and `step` are words written in the code,
 * never data. From the error only its code (or class) and the places in our code it passed through are taken: never its message, which can
 * quote what a person typed, a key or a provider's answer. The server's Sentry setup then drops everything else it would attach
 * (`keepAllowlisted`). Sending never throws and never holds anything up.
 */
import * as Sentry from '@sentry/nextjs';

/** One report for a place and code in this long; what was held back in between is counted on the next one. */
const EVERY_MS = 10 * 60_000;
const MOST_KEPT = 1_000;
const seen = new Map<string, { at: number; held: number }>();

const WORD = /^[A-Za-z0-9_.-]{1,40}$/;

/** A sign-in that was turned away is not our failure. */
function isExpected(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === 'AbortError' || /^(Unauthorized|Forbidden)\b/.test(error.message);
}

export function failureCode(error: unknown): string {
  if (!error || typeof error !== 'object') return 'no_error_object';
  const { code, status, name } = error as { code?: unknown; status?: unknown; name?: unknown };
  if (typeof code === 'string' && WORD.test(code)) return code;
  if (typeof status === 'number' && Number.isInteger(status) && status >= 100 && status < 600) return `http_${status}`;
  return typeof name === 'string' && WORD.test(name) ? name : 'unnamed';
}

/** The "at ..." lines of a stack, with the message taken out first so that nothing quoted in it can pass for one. */
function framesOf(error: unknown): string[] {
  if (!(error instanceof Error) || typeof error.stack !== 'string') return [];
  const rest = error.message ? error.stack.split(error.message).join('') : error.stack;
  return rest.split('\n').filter((line) => /^\s+at (?:.+ \()?[^()\s]+:\d+:\d+\)?$/.test(line));
}

export function reportFailure(area: string, step: string, error?: unknown): void {
  try {
    if (isExpected(error)) return;
    const code = failureCode(error);
    const key = `${area}|${step}|${code}`;
    const now = Date.now();
    const last = seen.get(key);
    if (last && now - last.at < EVERY_MS) {
      last.held += 1;
      return;
    }
    if (seen.size >= MOST_KEPT) seen.clear();
    seen.set(key, { at: now, held: 0 });
    const safe = new Error(`${area}: ${step} (${code})`);
    safe.name = 'OurFailure';
    const frames = framesOf(error);
    if (frames.length) safe.stack = [`${safe.name}: ${safe.message}`, ...frames].join('\n');
    Sentry.captureException(safe, {
      level: 'error',
      fingerprint: ['our-failure', area, step, code],
      tags: { area, step, code, report: 'allowlisted' },
      extra: { heldSinceLast: last?.held ?? 0 },
    });
  } catch {
    // Telling Sentry never makes a failure worse
  }
}

interface SentEvent {
  tags?: Record<string, unknown>;
  breadcrumbs?: unknown;
  request?: unknown;
  user?: unknown;
  extra?: Record<string, unknown>;
  contexts?: Record<string, unknown>;
}

/** For Sentry's beforeSend: a report made here leaves with its own fields and nothing the SDK collected around it. */
export function keepAllowlisted<E extends object>(event: E): E {
  const sent = event as SentEvent;
  if (sent.tags?.report !== 'allowlisted') return event;
  delete sent.breadcrumbs;
  delete sent.request;
  delete sent.user;
  sent.extra = { heldSinceLast: sent.extra?.heldSinceLast ?? 0 };
  const { runtime, os, trace } = sent.contexts ?? {};
  sent.contexts = { ...(runtime ? { runtime } : {}), ...(os ? { os } : {}), ...(trace ? { trace } : {}) };
  return event;
}
