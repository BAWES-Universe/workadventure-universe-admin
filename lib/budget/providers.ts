import { createHash, createHmac } from 'crypto';
import { prisma } from '@/lib/db';
import { decryptApiKey, encryptApiKey } from '@/lib/encryption';
import { resolveUniverseAiProvider } from '@/lib/universe-ai';
import { AGENT37_API } from '@/lib/agent37/client';
import type { ItemId, OtherJob, Unit } from './values';
import { listConnections } from '@/lib/decisions/connections';

/**
 * What is left at each paid service Universe really uses, read from the service itself (provider docs read 22 and 23 Dec 2026).
 * Reading a balance costs nothing and changes nothing. A key only ever goes to its own company's address, is never returned to a browser
 * and never written to a log.
 */

export type Source = 'deepseek' | 'agent37' | 'elevenlabs' | 'soniox';

export type Balance =
  | {
      ok: true;
      unit: Unit;
      /** Millionths of a dollar (or yuan), or characters left in a plan. Null when the service gives no figure (billed after use). */
      remaining: number | null;
      /** The plan's size, for a plan. */
      capacity: number | null;
      renewsAt: Date | null;
      /** The service tops itself up or bills after use: nothing here runs out. */
      refills: boolean;
      /** The service is refusing work whatever is left. Kept apart from the figure, so a block is never counted as use. */
      blocked: boolean;
    }
  | { ok: false };

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export const TOP_UP_URLS: Record<Source, string> = {
  deepseek: 'https://platform.deepseek.com/top_up',
  agent37: 'https://www.agent37.com/dashboard/cloud/billing',
  elevenlabs: 'https://elevenlabs.io/app/subscription',
  soniox: 'https://console.soniox.com/',
};

/** One paid service as a row of the page: the job it does, and where its balance comes from (null when nothing can read it). */
export interface Service {
  item: ItemId;
  source: Source | null;
  /** The key to read it with; null when none is saved (Listening asks for one). */
  key: (() => string) | null;
  /** The address to ask, already checked to be the company's own. */
  base: string;
  /** What the row is when nothing is read: our own count, billed after use, a key still to add, or unknown. */
  kind: 'balance' | 'counted' | 'after_use' | 'needs_key' | 'unknown';
  /** Which one, when there is more than one row of the same job. */
  nth?: number;
}

export const SONIOX_KEY_SETTING = 'budget-soniox-key';

/** Which account a reading belongs to: a mark of the key and address, so two accounts' balances are never read as one. Throws when the key cannot be opened. */
export const accountOf = (service: Pick<Service, 'base' | 'key'>): string => createHmac('sha256', 'budget-reading-account').update(`${service.base}|${(service.key as () => string)()}`).digest('hex').slice(0, 16);

const host = (address: string | null | undefined): string => {
  try {
    return address ? new URL(address).hostname.toLowerCase() : '';
  } catch {
    return '';
  }
};

const isDeepSeek = (provider: { endpoint: string | null; settings: unknown }) =>
  host(provider.endpoint) === 'api.deepseek.com' || (!provider.endpoint && (provider.settings as { kind?: unknown } | null)?.kind === 'deepseek');

export async function savedSonioxKey(): Promise<{ encrypted: string; last4: string } | null> {
  const row = await prisma.appSetting.findUnique({ where: { key: SONIOX_KEY_SETTING }, select: { value: true } });
  const value = row?.value as { encrypted?: unknown; last4?: unknown } | null | undefined;
  return value && typeof value.encrypted === 'string' && typeof value.last4 === 'string' ? { encrypted: value.encrypted, last4: value.last4 } : null;
}

export async function saveSonioxKey(apiKey: string | null, userId: string): Promise<void> {
  if (apiKey === null) {
    await prisma.appSetting.deleteMany({ where: { key: SONIOX_KEY_SETTING } });
    return;
  }
  const value = { encrypted: encryptApiKey(apiKey), last4: apiKey.slice(-4) };
  await prisma.appSetting.upsert({ where: { key: SONIOX_KEY_SETTING }, create: { key: SONIOX_KEY_SETTING, value, updatedById: userId }, update: { value, updatedById: userId } });
}

/** The paid services in use on this server, in the jobs' names. A service Universe does not use has no row. */
export async function servicesInUse(env: NodeJS.ProcessEnv = process.env): Promise<Service[]> {
  const [voices, textProviders, universeAi, sonioxKey] = await Promise.all([
    prisma.voiceProvider.findMany({ where: { ownerId: null, enabled: true }, orderBy: { name: 'asc' } }),
    prisma.botsAiProvider.findMany({ where: { ownerId: null, enabled: true }, orderBy: { name: 'asc' } }),
    resolveUniverseAiProvider(),
    savedSonioxKey(),
  ]);
  const services: Service[] = [];

  const speaker = voices.find((voice) => voice.speech && voice.defaultSpeech) ?? voices.find((voice) => voice.speech);
  const listener = voices.find((voice) => voice.recognition && voice.defaultRecognition) ?? voices.find((voice) => voice.recognition);
  const voiceRow = (item: ItemId, voice: (typeof voices)[number]): Service => {
    const adapter = voice.adapter.toLowerCase();
    if (adapter === 'elevenlabs') {
      // A regional address of the company's own is used; anything else gets the public one, never the key
      const own = host(voice.endpoint);
      const base = voice.endpoint && /(^|\.)elevenlabs\.io$/.test(own) ? `https://${own}` : 'https://api.elevenlabs.io';
      const encrypted = voice.apiKeyEncrypted;
      return { item, source: 'elevenlabs', key: encrypted ? () => decryptApiKey(encrypted) : null, base, kind: encrypted ? 'balance' : 'unknown' };
    }
    if (adapter === 'soniox') {
      return { item, source: 'soniox', key: sonioxKey ? () => decryptApiKey(sonioxKey.encrypted) : null, base: 'https://api.soniox.com', kind: sonioxKey ? 'balance' : 'needs_key' };
    }
    return { item, source: null, key: null, base: '', kind: 'unknown' };
  };
  const both = !!speaker && !!listener && speaker.id === listener.id;
  if (speaker) services.push(voiceRow(both ? 'voice' : 'speaking', speaker));

  const deepSeekRow = (item: ItemId, encrypted: string): Service => ({ item, source: 'deepseek', key: () => decryptApiKey(encrypted), base: 'https://api.deepseek.com', kind: 'balance' });
  const paidDeepSeek = textProviders.filter((provider) => isDeepSeek(provider) && provider.apiKeyEncrypted);
  // The row is the provider Universe AI really runs on; without one, the first paid account takes its place
  const main = universeAi ?? paidDeepSeek[0] ?? null;
  if (main) {
    const own = isDeepSeek(main) ? main.apiKeyEncrypted : null;
    services.push(own ? deepSeekRow('chat_ai', own) : { item: 'chat_ai', source: null, key: null, base: '', kind: 'unknown' });
  }
  const agent37 = env.AGENT37_API_KEY?.trim();
  if (agent37) services.push({ item: 'machines', source: 'agent37', key: () => agent37, base: AGENT37_API, kind: 'balance' });
  if (listener && !both) services.push(voiceRow('listening', listener));
  // Another paid account that is switched on (a Brick may be set to another of the server's voice services) has a row of its own
  const markOf = (row: Service) => {
    try {
      return `${row.source}:${row.key ? accountOf(row) : ''}`;
    } catch {
      return `${row.source}:unreadable:${row.item}`;
    }
  };
  const paid = new Set(services.filter((row) => row.source).map(markOf));
  const counts = new Map<string, number>();
  // The row's identity comes from the provider, not the key, so a key that cannot be read for a while keeps its warning
  const addOther = (job: OtherJob, providerId: string, row: (item: ItemId) => Service) => {
    const made = row(`${job}:${createHash('sha256').update(providerId).digest('hex').slice(0, 12)}`);
    if (!made.source || paid.has(markOf(made))) return;
    paid.add(markOf(made));
    counts.set(job, (counts.get(job) ?? 0) + 1);
    services.push({ ...made, nth: counts.get(job) });
  };
  for (const provider of paidDeepSeek) if (provider.providerId !== main?.providerId) addOther('chat_ai_other', provider.providerId, (item) => deepSeekRow(item, provider.apiKeyEncrypted as string));
  for (const voice of voices) {
    if (voice.id === speaker?.id || voice.id === listener?.id) continue;
    const job: OtherJob = voice.speech && voice.recognition ? 'voice_other' : voice.speech ? 'speaking_other' : 'listening_other';
    addOther(job, voice.id, (item) => voiceRow(item, voice));
  }
  // The decision models the automatic checks run on have keys of their own: one in use with a balance to read is a row too
  const deciding = new Set((await listConnections()).filter((connection) => connection.company === 'deepseek' && connection.usedBy.length).map((connection) => connection.id));
  if (deciding.size) {
    const rows = await prisma.decisionConnection.findMany({ where: { id: { in: [...deciding] } }, select: { id: true, apiKeyEncrypted: true }, orderBy: { createdAt: 'asc' } });
    for (const connection of rows) addOther('checks_other', connection.id, (item) => deepSeekRow(item, connection.apiKeyEncrypted));
  }
  if (env.COMPOSIO_API_KEY?.trim()) services.push({ item: 'apps_service', source: null, key: null, base: '', kind: 'counted' });
  if (env.ARTIFACTS_S3_BUCKET?.trim()) {
    const storage = host(env.ARTIFACTS_S3_ENDPOINT);
    const billedAfter = storage.endsWith('.r2.cloudflarestorage.com') || storage.endsWith('.amazonaws.com');
    services.push({ item: 'files_service', source: null, key: null, base: '', kind: billedAfter ? 'after_use' : 'unknown' });
  }
  return services;
}

const TIMEOUT_MS = 5_000;

/** A dollar figure as the services write it ("110.00"), in millionths; null when it is not a number. */
function micros(value: unknown): number | null {
  const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  return Number.isFinite(number) ? Math.round(number * 1_000_000) : null;
}

const whole = (value: unknown): number | null => (typeof value === 'number' && Number.isSafeInteger(value) ? value : null);

async function ask(url: string, headers: Record<string, string>, fetchImpl: FetchLike): Promise<{ status: number; body: unknown }> {
  // A redirect is refused: the key goes to the company's own address and nowhere it points to
  const response = await fetchImpl(url, { method: 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
  return { status: response.status, body: response.ok ? await response.json() : null };
}

/** The company's answer read into one shape. Anything missing or odd is "could not be read", never a zero. */
export function balanceFrom(source: Source, body: unknown): Balance {
  const data = body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
  if (!data) return { ok: false };
  if (source === 'deepseek') {
    const infos = Array.isArray(data.balance_infos) ? (data.balance_infos as Record<string, unknown>[]) : [];
    const entries = infos.flatMap((entry) => {
      const total = micros(entry?.total_balance);
      return (entry?.currency === 'USD' || entry?.currency === 'CNY') && total !== null ? [{ currency: entry.currency, total }] : [];
    });
    const funded = entries.filter((entry) => entry.total > 0);
    // Money in two currencies: which one is spent is not said, so neither is shown as what is left
    if (!entries.length || funded.length > 1) return { ok: false };
    // Nothing in any currency while the company says it is available: the two contradict each other
    if (!funded.length && data.is_available === true) return { ok: false };
    const info = funded[0] ?? entries.find((entry) => entry.currency === 'USD') ?? entries[0];
    // "not available" is the company saying the balance no longer covers a call, whatever small figure is left
    return { ok: true, unit: info.currency === 'CNY' ? 'cny' : 'usd', remaining: info.total, capacity: null, renewsAt: null, refills: false, blocked: data.is_available === false };
  }
  if (source === 'agent37') {
    const balance = micros(data.balance_usd);
    if (balance === null) return { ok: false };
    const auto = data.auto_top_up as { enabled?: unknown } | null | undefined;
    const blocked = data.past_due === true;
    return { ok: true, unit: 'usd', remaining: balance, capacity: null, renewsAt: null, refills: !blocked && auto?.enabled === true, blocked };
  }
  if (source === 'elevenlabs') {
    const used = whole(data.character_count);
    const limit = whole(data.character_limit);
    if (used === null || limit === null || limit <= 0) return { ok: false };
    const reset = whole(data.next_character_count_reset_unix);
    const extension = data.max_credit_limit_extension;
    // Usage-based billing past the plan: a number is how far past it goes and counts as room; only "unlimited" never runs out
    const allowance = limit + (typeof extension === 'number' && Number.isSafeInteger(extension) && extension > 0 ? extension : 0);
    return { ok: true, unit: 'characters', remaining: Math.max(0, allowance - used), capacity: allowance, renewsAt: reset ? new Date(reset * 1000) : null, refills: extension === 'unlimited', blocked: false };
  }
  const available = micros(data.available_balance_usd);
  const invoiced = data.invoice_billing_enabled === true;
  const exhausted = data.balance_exhausted === true;
  if (available === null && !invoiced && !exhausted) return { ok: false };
  // Exhausted wins over anything that would otherwise top it up
  const refills = !exhausted && (invoiced || (data.autopay_enabled === true && data.has_payment_method === true && data.has_payment_error !== true));
  // Billed by invoice, use is not drawn from the balance field (which is still sent): no figure is what is true
  return { ok: true, unit: 'usd', remaining: invoiced ? null : available, capacity: null, renewsAt: null, refills, blocked: exhausted };
}

const PATHS: Record<Source, string> = {
  deepseek: '/user/balance',
  agent37: '/v1/billing',
  elevenlabs: '/v1/user/subscription',
  soniox: '/v1/organization/balance',
};

/** Reads one service. `refused` says the company turned the key away (the Add key sheet says so). Never throws, never logs a key. */
export async function readBalance(source: Source, base: string, key: string, fetchImpl: FetchLike = (url, init) => fetch(url, init)): Promise<Balance & { refused?: boolean }> {
  try {
    const headers: Record<string, string> = source === 'elevenlabs' ? { 'xi-api-key': key } : { Authorization: `Bearer ${key}` };
    const answer = await ask(`${base}${PATHS[source]}`, headers, fetchImpl);
    if (answer.status === 401 || answer.status === 403) return { ok: false, refused: true };
    if (answer.status < 200 || answer.status >= 300) {
      console.warn(`[Budget] The ${source} balance could not be read: HTTP ${answer.status}`);
      return { ok: false };
    }
    return balanceFrom(source, answer.body);
  } catch (error) {
    console.warn(`[Budget] The ${source} balance could not be read: ${error instanceof Error ? error.name : 'unknown'}`);
    return { ok: false };
  }
}
