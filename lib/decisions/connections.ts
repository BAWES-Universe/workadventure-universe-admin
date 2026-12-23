import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { AddressError, checkPublicHttpsUrl, parsePublicHttpsUrl } from '@/lib/ai-key-fetch';
import { prisma } from '@/lib/db';
import { decryptApiKey, derivedKey, encryptApiKey } from '@/lib/encryption';
import { COMPANIES, COMPANY_IDS, OPENROUTER_VENDORS, TERMS_CHECKED, companyOf, vendorOfModel, type CompanyId, type ModelInfo } from './companies';
import { boundedText } from './send';
import { DECISION_SLOTS, type DecisionSlotId, type Protocol } from './types';
import { createVoiceAdapter, voiceAsk, type VoiceTarget } from './voice-routes';
import { upperMicros } from './wire';

/**
 * The decision models a super admin added. They live in their own table so a Brick can never pick one to chat with and Universe AI
 * can never fall back to one. A key is written once, kept encrypted, and only its last four characters are ever read back.
 */

export class ConnectionError extends Error {
  constructor(public readonly code: string, public readonly status = 400) {
    super(code);
    this.name = 'ConnectionError';
  }
}

export const CONNECTION_BODY = z.object({
  company: z.enum(COMPANY_IDS),
  key: z.string().trim().min(8).max(500),
  model: z.string().trim().min(1).max(200).regex(/^[A-Za-z0-9][A-Za-z0-9_:/+.-]*$/),
  /** Your own server only: the address of its decisions endpoint. */
  address: z.string().trim().max(500).optional(),
  /** TypeSafe only: keep processing in the United States. */
  us: z.boolean().optional(),
  /** Your own server only: US dollars per million tokens, typed. 0 says its calls cost nothing. */
  price: z.string().trim().max(20).regex(/^\d{1,6}(\.\d{1,6})?$/).optional(),
}).strict();
export type ConnectionBody = z.infer<typeof CONNECTION_BODY>;

export interface ConnectionView {
  id: string;
  company: CompanyId;
  model: string;
  name: string;
  url: string;
  keyLast4: string;
  image: boolean;
  createdAt: string;
  usedBy: DecisionSlotId[];
}

const slotsUsing = async (connectionIds: string[]) => {
  const slots = await prisma.decisionSlot.findMany({ where: { slot: { in: [...DECISION_SLOTS] } } });
  const revisionIds = slots.flatMap((slot) => [slot.liveRevisionId, slot.candidateRevisionId]).filter((id): id is string => !!id);
  const revisions = await prisma.decisionRevision.findMany({ where: { id: { in: revisionIds } }, select: { slot: true, providerId: true, fallback: true } });
  const uses = (revision: { providerId: string; fallback?: unknown }, id: string) =>
    connectionIds.includes(id) && (revision.providerId === id || (revision.fallback as { providerId?: string } | null)?.providerId === id);
  return (id: string) => DECISION_SLOTS.filter((slot) => revisions.some((revision) => revision.slot === slot && uses(revision, id)));
};

export async function listConnections(): Promise<ConnectionView[]> {
  const rows = await prisma.decisionConnection.findMany({
    orderBy: [{ company: 'asc' }, { name: 'asc' }],
    select: { id: true, company: true, model: true, name: true, url: true, keyLast4: true, image: true, createdAt: true },
  });
  const usedBy = await slotsUsing(rows.map((row) => row.id));
  return rows.map((row) => ({ ...row, company: row.company as CompanyId, createdAt: row.createdAt.toISOString(), usedBy: usedBy(row.id) }));
}

export type Target = VoiceTarget & { id: string; name: string; image: boolean; fingerprint: string };

/** Everything needed to call a connected model, its key included. Server only: never returned to a browser and never logged. */
export async function targetOf(id: string): Promise<Target | null> {
  const row = await prisma.decisionConnection.findUnique({ where: { id } });
  const company = row && companyOf(row.company);
  if (!row || !company) return null;
  const route = {
    company: company.id,
    protocol: company.protocol,
    model: row.model,
    url: row.url,
    inPerM: row.priceIn,
    outPerM: row.priceOut,
  };
  // Which model is reached, not what it costs: adding it again at a new price keeps the tests it passed
  const fingerprint = createHash('sha256').update(JSON.stringify([row.id, route.company, route.protocol, route.model, route.url, row.image])).digest('base64url');
  return { ...route, id: row.id, name: company.name || 'own', image: row.image, fingerprint, key: decryptApiKey(row.apiKeyEncrypted) };
}

const LIST_TIMEOUT_MS = 10_000;

async function getJson(url: string, key: string | null, request: typeof fetch): Promise<unknown> {
  const response = await request(url, {
    redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(LIST_TIMEOUT_MS),
    headers: key ? { Authorization: 'Bearer ' + key } : {},
  });
  if (!response.ok) throw new ConnectionError(response.status === 401 || response.status === 403 ? 'key_refused' : 'list_unavailable');
  try {
    return JSON.parse(await boundedText(response));
  } catch {
    throw new ConnectionError('list_unavailable');
  }
}

const typesafeList = z.object({ data: z.array(z.object({ id: z.string() })).optional(), models: z.array(z.object({ id: z.string() })).optional() });
const openrouterList = z.object({
  data: z.array(z.object({
    id: z.string(),
    name: z.string().optional(),
    pricing: z.object({ prompt: z.string().optional(), completion: z.string().optional(), request: z.string().optional(), image: z.string().optional() }).optional(),
    architecture: z.object({ input_modalities: z.array(z.string()).optional() }).optional(),
  })),
});

/** The models a company offers. Where it has a list it is asked; otherwise the ones read from its pages. */
export async function listModels(company: CompanyId, key: string | null, request: typeof fetch = fetch): Promise<ModelInfo[]> {
  const info = companyOf(company);
  if (!info) return [];
  if (info.list === 'openrouter') {
    const list = openrouterList.parse(await getJson('https://openrouter.ai/api/v1/models?output_modalities=decisions', null, request));
    return list.data.flatMap((model) => {
      // Only models whose maker's terms are shown; no aliases, free tiers or per-request fees (their price cannot bound a limit)
      const prompt = Number(model.pricing?.prompt);
      if (!OPENROUTER_VENDORS[vendorOfModel(model.id)] || model.id.includes(':') || !(prompt >= 0) || Number(model.pricing?.request ?? 0) > 0) return [];
      return [{
        id: model.id,
        name: (model.name ?? model.id).replace(/^[^:]+:\s*/, ''),
        inPerM: prompt * 1_000_000,
        outPerM: (Number(model.pricing?.completion) || 0) * 1_000_000,
        // A price per picture is not in the price a limit is worked out from, so such a model is not given pictures
        image: (model.architecture?.input_modalities?.includes('image') ?? false) && !(Number(model.pricing?.image ?? 0) > 0),
      }];
    }).sort((a, b) => a.name.localeCompare(b.name));
  }
  if (info.list === 'typesafe' && key) {
    try {
      const reply = typesafeList.parse(await getJson('https://api.typesafe.ai/v1/models', key, request));
      // Only versions whose price was read from the company's pages: a guessed price could not bound what is spent
      const listed = new Set((reply.data ?? reply.models ?? []).map((model) => model.id));
      const usable = info.models.filter((model) => listed.has(model.id));
      return usable.length ? usable : info.models;
    } catch (error) {
      if (error instanceof ConnectionError && error.code === 'key_refused') throw error;
      return info.models;
    }
  }
  return info.models;
}

/** The address a key of this company will be sent to. Your own server takes an https address typed by a super admin. */
export function addressOf(body: Pick<ConnectionBody, 'company' | 'address' | 'us'>): string {
  const company = companyOf(body.company);
  if (!company) throw new ConnectionError('unknown_company');
  if (company.id !== 'own') return body.us && company.usUrl ? company.usUrl : company.url;
  let url: URL;
  try {
    url = new URL(body.address ?? '');
  } catch {
    throw new ConnectionError('bad_address');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new ConnectionError('bad_address');
  try {
    parsePublicHttpsUrl(url.href);
  } catch {
    throw new ConnectionError('private_address');
  }
  // A company in the list is added as that company, so its terms are shown and its price is counted
  const theirs = COMPANIES.flatMap((item) => [item.url, item.usUrl]).filter((known): known is string => !!known).map((known) => new URL(known).hostname.split('.').slice(-2).join('.'));
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (theirs.some((domain) => host === domain || host.endsWith('.' + domain))) throw new ConnectionError('listed_company');
  if (url.pathname === '/' || url.pathname === '') url.pathname = '/v1/decisions';
  return url.href;
}

async function described(body: ConnectionBody, request: typeof fetch) {
  const url = addressOf(body);
  const company = companyOf(body.company)!;
  if (company.id === 'own') {
    if (body.price === undefined) throw new ConnectionError('price_required');
    try {
      await checkPublicHttpsUrl(url);
    } catch (error) {
      throw new ConnectionError(error instanceof AddressError && error.problem === 'private' ? 'private_address' : 'bad_address');
    }
    const price = Number(body.price);
    return { url, company, info: { id: body.model, name: body.model, inPerM: price, outPerM: price, image: true } };
  }
  const info = (await listModels(company.id, body.key, request)).find((model) => model.id === body.model);
  if (!info) throw new ConnectionError('unknown_model');
  const times = body.us && company.usPriceTimes ? company.usPriceTimes : 1;
  return { url, company, info: { ...info, inPerM: info.inPerM * times, outPerM: info.outPerM * times } };
}

/** The two made-up lines an added model is asked: one said to the Brick, one said about it to someone else. */
export const ADD_LINES = [
  { line: 'Pip, can you tell me the time?', expected: true },
  { line: 'Tess, did you see Pip over there?', expected: false },
] as const;

export interface KeyTest {
  works: boolean;
  right: number;
  total: number;
  /** A fixed word for what went wrong; nothing the company said. */
  problem: 'none' | 'no_answer' | 'wrong_answer' | 'overcharged';
  /** Handed back with Add, so what was tested is what is saved. Short lived. */
  proof: string | null;
  /** What the lines cost, or the most they could have where the company did not say. */
  costMicros: number;
}

const lineInput = (line: string) => ({ line, brickName: 'Pip', people: 2, askedQuestion: false, secondsSinceReply: null });

/** The route a body describes, and the most its two made-up lines can cost. Nothing is sent but a company's own model list. */
export async function routeFor(body: ConnectionBody, request: typeof fetch = fetch): Promise<VoiceTarget & { image: boolean; lines: number }> {
  const { url, company, info } = await described(body, request);
  const route: VoiceTarget = { company: company.id, protocol: company.protocol, model: body.model, url, inPerM: info.inPerM, outPerM: info.outPerM, key: body.key };
  return { ...route, image: info.image, lines: ADD_LINES.reduce((total, { line }) => total + upperMicros(route, voiceAsk(lineInput(line))), 0) };
}

const PROOF_MS = 10 * 60_000;
const sign = (facts: string) => createHmac('sha256', derivedKey('decision-model-add')).update(facts).digest('base64url');
const factsOf = (actorId: string, body: ConnectionBody, url: string, until: number) =>
  JSON.stringify([actorId, body.company, body.model, url, createHash('sha256').update(body.key).digest('base64url'), until]);

/** Sends the two made-up lines to the model, and nothing else. */
export async function testKey(body: ConnectionBody, actorId: string, request: typeof fetch = fetch): Promise<KeyTest> {
  const { lines: _lines, image: _image, ...route } = await routeFor(body, request);
  const ask = createVoiceAdapter(async () => route, request);
  const revision = { providerId: 'new', model: body.model, protocol: route.protocol as Protocol } as Parameters<typeof ask>[0];
  let right = 0;
  let costMicros = 0;
  const result = (problem: KeyTest['problem'], proof: string | null = null): KeyTest => ({ works: problem === 'none', right, total: ADD_LINES.length, problem, proof, costMicros });
  for (const { line, expected } of ADD_LINES) {
    const input = lineInput(line);
    let charged: number | null = null;
    let sent = 0;
    const score = await ask(revision, input, AbortSignal.timeout(LIST_TIMEOUT_MS), async (upper) => {
      sent = upper;
      return null;
    }, (micros) => { charged = micros; });
    costMicros += charged ?? sent;
    if (charged !== null && charged > sent) {
      // Charged over its own price: nothing is added, and one already connected is not asked any more
      await prisma.decisionConnection.updateMany({ where: { company: body.company, model: body.model, url: route.url }, data: { overchargedAt: new Date() } });
      return result('overcharged');
    }
    if (typeof score !== 'number') return result('no_answer');
    if (score >= 0.5 === expected) right += 1;
  }
  if (right < ADD_LINES.length) return result('wrong_answer');
  const until = Date.now() + PROOF_MS;
  return result('none', `${until}.${sign(factsOf(actorId, body, route.url, until))}`);
}

function proven(proof: string, actorId: string, body: ConnectionBody, url: string): boolean {
  const [until, mac] = proof.split('.');
  if (!until || !mac || !(Number(until) > Date.now())) return false;
  const expected = Buffer.from(sign(factsOf(actorId, body, url, Number(until))));
  const given = Buffer.from(mac);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Saves a model that just passed its two lines. Adding the same company, model and address again replaces its key. */
export async function addConnection(body: ConnectionBody, proof: string, actorId: string, request: typeof fetch = fetch): Promise<string> {
  const { url, company, info } = await described(body, request);
  if (!proven(proof, actorId, body, url)) throw new ConnectionError('test_again', 409);
  const data = {
    name: info.name,
    apiKeyEncrypted: encryptApiKey(body.key),
    keyLast4: body.key.slice(-4),
    priceIn: info.inPerM,
    priceOut: info.outPerM,
    image: info.image,
    termsSeen: TERMS_CHECKED,
    createdById: actorId,
    // Added anew, with a key and a price that just passed the lines: it may be asked again
    overchargedAt: null,
  };
  const row = await prisma.decisionConnection.upsert({
    where: { company_model_url: { company: company.id, model: body.model, url } },
    create: { company: company.id, model: body.model, url, ...data },
    update: data,
    select: { id: true },
  });
  return row.id;
}

/**
 * Takes a connected model out. A job using it is left with no model: the voice check stops asking anyone, and Discover pages wait.
 * A job that only asked it when unsure carries on without a second model. Its old settings stay in the history but can no longer be
 * restored.
 */
export async function removeConnection(id: string, actorId: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    // As a second model it is simply no longer asked: what the first is unsure of then stays off
    await tx.decisionRevision.updateMany({ where: { fallback: { path: ['providerId'], equals: id } }, data: { fallback: Prisma.DbNull } });
    const revisions = await tx.decisionRevision.findMany({ where: { providerId: id }, select: { id: true } });
    const ids = revisions.map((revision) => revision.id);
    if (ids.length) {
      for (const slot of DECISION_SLOTS) {
        const record = await tx.decisionSlot.findUnique({ where: { slot } });
        if (!record) continue;
        const patch = {
          ...(record.liveRevisionId && ids.includes(record.liveRevisionId) ? { liveRevisionId: null, previousLiveRevisionId: null } : {}),
          ...(record.candidateRevisionId && ids.includes(record.candidateRevisionId) ? { candidateRevisionId: null } : {}),
          ...(record.previousLiveRevisionId && ids.includes(record.previousLiveRevisionId) ? { previousLiveRevisionId: null } : {}),
        };
        if (!Object.keys(patch).length) continue;
        await tx.decisionSlot.update({ where: { slot }, data: { ...patch, generation: { increment: 1 } } });
        await tx.decisionEvent.create({ data: { slot, revisionId: null, action: 'removed', actorId } });
      }
      await tx.decisionRevision.updateMany({ where: { id: { in: ids }, state: { in: ['live', 'candidate'] } }, data: { state: 'retired' } });
    }
    const gone = await tx.decisionConnection.deleteMany({ where: { id } });
    if (!gone.count) throw new ConnectionError('not_found', 404);
  });
}
