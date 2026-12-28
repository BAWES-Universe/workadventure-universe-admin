import { randomUUID } from 'node:crypto';
import { runReadyMade } from '@/lib/app-adapter/ready-made';

/**
 * How much arrives in a watched App, counted by ids only: nothing that was sent is read or kept. Only Apps whose search we
 * know can be counted; for the others the answer is null and no screen says a number.
 */

/** How many ids one count asks for, and the most pages it follows: past that it is "more than" this many. */
const PAGE = 500;
const PAGES = 5;

const COUNTERS: Record<string, { tool: string; args: (query: string, page: string | null) => Record<string, unknown> }> = {
  gmail: {
    tool: 'GMAIL_FETCH_EMAILS',
    args: (query, page) => ({ query, label_ids: ['INBOX'], ids_only: true, include_payload: false, max_results: PAGE, ...(page ? { page_token: page } : {}) }),
  },
};

export const countable = (toolkit: string): boolean => Object.hasOwn(COUNTERS, toolkit);

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

export interface Arrivals {
  ids: string[];
  /** There were more than the pages followed. */
  more: boolean;
}

/**
 * What arrived in the last `days` days, only what `search` finds when there is one. Null when it could not be counted: the App
 * can't be, a limit or the person's own choice for the App stops it, or the App did not answer.
 */
export async function arrivals(input: { botId: string; connectionId: string; ownerId: string; toolkit: string; search: string | null; days: number }): Promise<Arrivals | null> {
  if (!countable(input.toolkit)) return null;
  const counter = COUNTERS[input.toolkit];
  const query = `newer_than:${input.days}d${input.search ? ` (${input.search})` : ''}`;
  const ids: string[] = [];
  let page: string | null = null;
  try {
    for (let at = 0; at < PAGES; at += 1) {
      const answer = await runReadyMade({ botId: input.botId, connectionId: input.connectionId, ownerId: input.ownerId, tool: counter.tool, arguments: counter.args(query, page), callId: `count:${randomUUID()}`, uncounted: true });
      if (answer.status !== 'done' || !answer.ok) return null;
      const data: unknown = answer.data;
      const found = isObject(data) && Array.isArray(data.messages) ? data.messages : null;
      if (!found) return null;
      for (const one of found) {
        const id = isObject(one) ? (one.messageId ?? one.id) : null;
        if (typeof id === 'string') ids.push(id);
      }
      const next = isObject(data) ? data.nextPageToken : null;
      if (typeof next !== 'string' || !next) return { ids, more: false };
      page = next;
    }
  } catch (error) {
    console.error('[BrickWake] Could not count what arrived:', error instanceof Error ? error.message : 'unknown');
    return null;
  }
  return { ids, more: true };
}
