import type { LinkAnswer } from '@/lib/app-adapter/types';
import { linkJson } from '@/lib/app-adapter/link-json';
import { BATCH_TOOL, CODE_JOB_TOOLS } from '@/lib/workbench/values';
import type { ActionJudge, ActionVerdict } from '@/lib/app-actions/grant';

/**
 * The second guard on a ready-made App's link (the bot server's gate is the first): an action that is Off for this Brick never runs, and
 * the App's own lookups (its search and its schemas) never show one to the Brick. Uses a day, lends, a team's pause and the month's
 * spending stop are checked as before, on every use; this adds to them and replaces none.
 */

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** How deep a batch inside a batch is looked into (the same bound as the sandbox check). */
const BATCH_DEPTH = 8;

/**
 * The link's own tools that run no App action: its search, its schemas and its connection steps. Only these, by name: any other tool
 * of the link is judged as an action (one the App's list does not have is judged strictly), so a new tool of the link is never let
 * through unseen. Universe's code job tools run no App action either.
 */
const NO_ACTION_TOOLS = new Set(['COMPOSIO_SEARCH_TOOLS', 'COMPOSIO_GET_TOOL_SCHEMAS', 'COMPOSIO_MANAGE_CONNECTIONS', 'COMPOSIO_WAIT_FOR_CONNECTIONS']);
const runsNoAction = (name: string): boolean => {
  const tool = name.trim().toUpperCase();
  return NO_ACTION_TOOLS.has(tool) || tool.startsWith('UNIVERSE_');
};

/**
 * Every tool a call names: the call's own name, or every tool inside a batch, at any depth, the link's own tools included. A batch nested
 * past the bound, or one whose list cannot be read (not a list, an entry without a tool's name), counts as the batch itself.
 */
export function toolsOfCall(name: string, args: unknown, depth = 0): string[] {
  const tool = name.trim();
  if (tool.toUpperCase() !== BATCH_TOOL) return [tool];
  if (depth >= BATCH_DEPTH) return [tool];
  const list = isObject(args) ? args.tools : undefined;
  if (!Array.isArray(list)) return [tool];
  return list.flatMap((entry) => (isObject(entry) && typeof entry.tool_slug === 'string' ? toolsOfCall(entry.tool_slug, entry.arguments ?? entry.parameters, depth + 1) : [tool]));
}

/**
 * The App actions a call runs: the call's own name when it is an action, or every action inside a batch, at any depth (the link's own
 * tools, which run no App action, left out). A batch nested past the bound, or one whose list cannot be read, counts as the batch itself
 * and is judged as an action the App's list does not have: never trusted as empty.
 */
export function actionsOfCall(name: string, args: unknown, depth = 0): string[] {
  return toolsOfCall(name, args, depth).filter((tool) => !runsNoAction(tool));
}

/** The actions of a call that are Off for this Brick, each once, in the order they were asked. */
export function offActions(judge: ActionJudge, slugs: readonly string[]): ActionVerdict[] {
  const seen = new Set<string>();
  const off: ActionVerdict[] = [];
  for (const slug of slugs) {
    const key = slug.trim().toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const verdict = judge.judge(slug);
    if (verdict.setting === 'off') off.push(verdict);
  }
  return off;
}

/** The words a Brick reads when a call holds an action that is Off: what is off, that nothing ran, and that it may offer the rest. */
export function offWords(off: readonly ActionVerdict[], brick: string, app: string): string {
  const names = off.map((verdict) => verdict.title);
  const listed = names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  return `${listed} ${names.length === 1 ? 'is' : 'are'} off for ${brick} in ${app}. Nothing in this request was done. Tell the person, and offer what you may still do; do not ask for ${names.length === 1 ? 'it' : 'them'} again.`;
}

/** A tool result the link would send, saying the call did not run (an error the Brick reads). */
export function refusalAnswer(id: unknown, text: string): LinkAnswer {
  const body = { jsonrpc: '2.0', id: typeof id === 'number' || typeof id === 'string' ? id : null, result: { content: [{ type: 'text', text }], isError: true } };
  return { status: 200, contentType: 'application/json', sessionId: null, body: JSON.stringify(body) };
}

/**
 * A value that names one of this App's actions: one the App's list (or the grant) holds, or one written the way its lists write them
 * (GMAIL_FETCH_EMAILS for Gmail, GOOGLE_CALENDAR_... for google_calendar), in any case. Only such a value is ever taken out.
 */
const slugOfApp = (judge: ActionJudge) => {
  const upper = judge.toolkit.toUpperCase();
  const prefixes = [...new Set([`${upper.replace(/[^A-Z0-9]/g, '')}_`, `${upper.replace(/[^A-Z0-9]+/g, '_')}_`])];
  return (value: string): boolean => {
    const text = value.trim();
    if (text.length === 0 || text.length > 255) return false;
    if (judge.knows(text)) return true;
    const key = text.toUpperCase();
    return prefixes.some((prefix) => key.startsWith(prefix)) && /^[A-Z0-9]+(_[A-Z0-9]+)+$/.test(key);
  };
};

const NAME_KEYS = ['tool_slug', 'slug', 'name', 'tool', 'toolSlug'];

/** Takes every mention of an Off action out of a value: list entries that are it or name it, and keys that are it. */
function scrub(value: unknown, isOff: (slug: string) => boolean, looksLikeSlug: (value: string) => boolean, depth = 0): { value: unknown; changed: boolean } {
  if (depth > 32) return { value, changed: false };
  if (Array.isArray(value)) {
    let changed = false;
    const kept: unknown[] = [];
    for (const item of value) {
      if (typeof item === 'string' && looksLikeSlug(item) && isOff(item)) {
        changed = true;
        continue;
      }
      if (isObject(item) && NAME_KEYS.some((key) => typeof item[key] === 'string' && looksLikeSlug(item[key] as string) && isOff(item[key] as string))) {
        changed = true;
        continue;
      }
      const inner = scrub(item, isOff, looksLikeSlug, depth + 1);
      changed ||= inner.changed;
      kept.push(inner.value);
    }
    return { value: kept, changed };
  }
  if (isObject(value)) {
    let changed = false;
    const kept: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (looksLikeSlug(key) && isOff(key)) {
        changed = true;
        continue;
      }
      const inner = scrub(item, isOff, looksLikeSlug, depth + 1);
      changed ||= inner.changed;
      kept[key] = inner.value;
    }
    return { value: kept, changed };
  }
  return { value, changed: false };
}

/**
 * An answer of the App's link with every Off action taken out: its list of tools, and what its search and schema lookups say (their
 * text is JSON, read and written back). An answer that is an error, or that names no Off action, is passed on exactly as it came.
 */
export function withoutOffActions(answer: LinkAnswer, id: unknown, judge: ActionJudge): LinkAnswer {
  if (answer.status >= 400) return answer;
  const parsed = linkJson(answer.body, typeof id === 'number' || typeof id === 'string' ? id : undefined);
  if (!parsed || !isObject(parsed.result)) return answer;
  const isOff = (slug: string) => judge.judge(slug).setting === 'off';
  const looksLikeSlug = slugOfApp(judge);
  const result = { ...parsed.result };
  let changed = false;
  if (Array.isArray(result.tools)) {
    const tools = scrub(result.tools, isOff, looksLikeSlug);
    result.tools = tools.value;
    changed ||= tools.changed;
  }
  if (Array.isArray(result.content)) {
    result.content = result.content.map((part) => {
      if (!isObject(part) || part.type !== 'text' || typeof part.text !== 'string') return part;
      let inner: unknown;
      try {
        inner = JSON.parse(part.text);
      } catch {
        return part;
      }
      const cleaned = scrub(inner, isOff, looksLikeSlug);
      if (!cleaned.changed) return part;
      changed = true;
      return { ...part, text: JSON.stringify(cleaned.value) };
    });
  }
  if (isObject(result.structuredContent)) {
    const cleaned = scrub(result.structuredContent, isOff, looksLikeSlug);
    result.structuredContent = cleaned.value;
    changed ||= cleaned.changed;
  }
  if (!changed) return answer;
  return { ...answer, contentType: 'application/json', body: JSON.stringify({ ...parsed, result }) };
}

/** The link's own tools that act on the sign-in of the account behind it. */
const SIGN_IN_TOOLS = new Set(['COMPOSIO_MANAGE_CONNECTIONS', 'COMPOSIO_WAIT_FOR_CONNECTIONS']);
/** What the link's lookups say about the account behind it, never shown where other people talk to the Brick. */
const ACCOUNT_KEYS = new Set(['current_user_info', 'connection_details']);

/**
 * A tool that is never on a map Brick's link, where other people talk to it: the App's sign-in is its owner's to change, from their
 * own Apps, and a code job reads their account without a card for them to answer.
 */
export function neverOnMapBrick(name: string): boolean {
  const tool = name.trim().toUpperCase();
  return SIGN_IN_TOOLS.has(tool) || CODE_JOB_TOOLS.includes(tool);
}

/** A batch with one of the link's own tools in it: on a map Brick each of those runs only as the whole call, so its answer is read as one. */
export function linkToolInBatch(name: string, args: unknown): boolean {
  if (name.trim().toUpperCase() !== BATCH_TOOL) return false;
  return toolsOfCall(name, args).some((tool) => tool.toUpperCase() !== BATCH_TOOL && runsNoAction(tool));
}

export const NOT_ON_MAP_BRICK_WORDS = 'That is not done with an App shared on this Brick. Nothing was done.';

/** Of what a lookup says about a sign-in, only whether the App can be used. */
const STATUS_LIST = 'toolkit_connection_statuses';
const STATUS_KEYS = new Set(['toolkit', 'description', 'has_active_connection']);
// Each part has the longest an address allows, so a long answer is read in one pass
const EMAIL = /[\p{L}\p{N}._%+-]{1,64}@[\p{L}\p{N}.-]{1,253}\.\p{L}{2,63}/gu;

function withoutAccount(value: unknown, depth = 0): unknown {
  if (depth > 32) return null;
  if (Array.isArray(value)) return value.map((item) => withoutAccount(item, depth + 1));
  if (!isObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !ACCOUNT_KEYS.has(key))
      .map(([key, item]) => [
        key,
        key === STATUS_LIST && Array.isArray(item)
          ? item.map((status) => (isObject(status) ? Object.fromEntries(Object.entries(status).filter(([field]) => STATUS_KEYS.has(field))) : null))
          : withoutAccount(item, depth + 1),
      ]),
  );
}

/** An answer of the link as a map Brick reads it: without the tools that are never on it, and without who the account is. */
export function asMapBrickReads(answer: LinkAnswer, id: unknown): LinkAnswer {
  if (answer.status >= 400) return answer;
  const parsed = linkJson(answer.body, typeof id === 'number' || typeof id === 'string' ? id : undefined);
  if (!parsed || !isObject(parsed.result)) return answer;
  const result = { ...parsed.result };
  if (Array.isArray(result.tools)) result.tools = result.tools.filter((tool) => !isObject(tool) || typeof tool.name !== 'string' || !neverOnMapBrick(tool.name));
  if (Array.isArray(result.content)) {
    result.content = result.content.map((part) => {
      if (!isObject(part) || part.type !== 'text' || typeof part.text !== 'string') return part;
      try {
        return { ...part, text: JSON.stringify(withoutAccount(JSON.parse(part.text))) };
      } catch {
        // Words, not data: an address in them is the account's
        return { ...part, text: part.text.replace(EMAIL, '(address)') };
      }
    });
  }
  if (isObject(result.structuredContent)) result.structuredContent = withoutAccount(result.structuredContent);
  return { ...answer, contentType: 'application/json', body: JSON.stringify({ ...parsed, result }) };
}
