import { prisma } from '@/lib/db';
import { KEY_CHARACTERS, KEY_LOOKS_WRONG } from '@/lib/ai-key-models';
import { signAwsGet } from '@/lib/aws-sign';
import { accountAddress, accountRegion, AWS_KEY, companyJobs, voiceKeyCompanyInfo, type VoiceCompanyJobName, type VoiceKeyCompanyInfo, type VoiceModelListSpec } from '@/lib/voice-key-companies';
import { readModels, type VoiceModel } from '@/lib/voice-providers';

/**
 * "Load models" for a voice key (#749): one free, authenticated call to the company with the pasted key (the `check` of its
 * catalog entry, lib/voice-key-companies.ts), to see that the company accepts it. Nothing is transcribed or spoken, so nothing is
 * billed. The key goes only in that one header to the company's own fixed address, and is never logged or returned. The models
 * shown are the ones the company itself lists for the key where it has a list (the catalog's `modelList`), otherwise the ones the
 * server's own providers for that company list.
 */

/** How long the company has to answer. */
export const CHECK_TIMEOUT_MS = 8_000;

export type VoiceKeyLoad =
  /** `typed`: the company accepted the key, and its model is typed as the person named it (the catalog's `account.typedModel`). */
  | { ok: true; models: VoiceModel[]; typed?: boolean }
  | { ok: false; reason: 'refused' | 'unreachable' | 'bad-request' | 'no-models'; message: string };

/** What the company said about the key: accepted, turned it away, or nothing useful (so "try again"). */
type Verdict = 'accepted' | 'refused' | 'unreachable';

async function ask(company: VoiceKeyCompanyInfo, apiKey: string, address: string | null, region: string | null = null): Promise<Verdict> {
  const { check } = company;
  // The person's own address and region only ever come checked (accountAddress, accountRegion): the company's own
  let url = address ? check.url.replace('{address}', () => address) : check.url;
  url = region ? url.replace('{region}', () => region) : url;
  if (url.includes('{address}') || url.includes('{region}')) return 'unreachable';
  let response: Response | undefined;
  try {
    let auth: Record<string, string>;
    if (check.sign) {
      // Signed with the key (AWS): the ID and a signature go, never the secret
      const split = apiKey.indexOf(':');
      if (!region || split < 0) return 'unreachable';
      auth = signAwsGet(new URL(url), { accessKeyId: apiKey.slice(0, split), secretAccessKey: apiKey.slice(split + 1) }, { region, service: check.sign.service });
    } else {
      auth = { [check.header]: `${check.prefix}${apiKey}` };
    }
    response = await fetch(url, {
      method: check.body ? 'POST' : 'GET',
      headers: { Accept: 'application/json', ...(check.body ? { 'Content-Type': 'application/json' } : {}), ...check.headers, ...auth },
      ...(check.body ? { body: JSON.stringify(check.body) } : {}),
      // A redirect would carry the key somewhere the catalog never named
      redirect: 'manual',
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
      cache: 'no-store',
    });
    if (response.status >= 200 && response.status < 300) {
      if (!check.refusedWhen) return 'accepted';
      // The company says inside a 200 whether it took the key
      let body: unknown = null;
      // Read whole: a code can come after a long list (MiniMax puts base_resp after its voice catalog, past 100 kB), and a
      // body cut short isn't JSON. The cap only guards against an answer that never ends
      try {
        body = JSON.parse((await response.text().catch(() => '')).slice(0, 5_000_000));
      } catch {
        body = null;
      }
      const code = check.refusedWhen.field.split('.').reduce<unknown>((value, field) => (typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[field] : undefined), body);
      if (typeof code === 'number' && check.refusedWhen.codes.includes(code)) return 'refused';
      // Only a code that says success takes the key: anything else can't be read as a yes
      return typeof code === 'number' && check.refusedWhen.ok.includes(code) ? 'accepted' : 'unreachable';
    }
    if (check.alsoAccepted && response.status === check.alsoAccepted.status) {
      const wanted = check.alsoAccepted.includes;
      if (wanted === undefined) return 'accepted';
      const text = (await response.text().catch(() => '')).slice(0, 2000);
      if (text.includes(wanted)) return 'accepted';
    }
    if (check.alsoRefused && response.status === check.alsoRefused.status) {
      const text = (await response.text().catch(() => '')).slice(0, 2000);
      if (text.includes(check.alsoRefused.includes)) return 'refused';
    }
    return response.status === 401 || response.status === 403 ? 'refused' : 'unreachable';
  } catch {
    // Nothing from the error is kept: it could carry the address with the key's header
    return 'unreachable';
  } finally {
    // A body nobody read holds the connection: let it go (a body already read has nothing left to cancel)
    await response?.body?.cancel().catch(() => undefined);
  }
}

/**
 * The models a company's key may be used with: the union of what the server's own providers for that adapter that are on list,
 * one entry per kind and id (the first listing's label wins), kept to what each provider does. A job the server has none listed
 * for gives the catalog's own starting models for that job, so a company is never without a job it does.
 */
export async function serverVoiceModels(adapter: string): Promise<VoiceModel[]> {
  const rows = await prisma.voiceProvider.findMany({
    where: { enabled: true, ownerId: null, adapter },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
    select: { recognition: true, speech: true, models: true },
  });
  const company = voiceKeyCompanyInfo(adapter);
  const seen = new Map<string, VoiceModel>();
  for (const row of rows) {
    for (const model of readModels(row.models)) {
      if (model.kind === 'talk' ? !(row.recognition && row.speech) : !row[model.kind]) continue;
      // What the company's own list leaves out (Flux, which the game doesn't call yet) stays out of a key's list, whoever listed it
      if (company?.jobs[model.kind]?.modelList?.leaveOut?.some((start) => model.id.startsWith(start))) continue;
      const id = `${model.kind}:${model.id}`;
      if (!seen.has(id)) seen.set(id, model);
    }
  }
  // A job the server has no provider for gives the catalog's own starting models for that job, so a key is never without a job its
  // company does (a server that only speaks with a company still lets a person's key of it listen)
  const jobsListed = new Set([...seen.values()].map((model) => model.kind));
  for (const model of company?.models ?? []) {
    const id = `${model.kind}:${model.id}`;
    if (!jobsListed.has(model.kind) && !seen.has(id)) seen.set(id, { ...model });
  }
  return [...seen.values()];
}

/**
 * Checks a pasted key with its company and, when the company accepts it, answers with the models to list. `enabled` is the
 * adapters the caller may add (lib/voice-keys.ts, voiceKeyCompanies): every company in the catalog.
 */
export async function loadVoiceKeyModels(adapter: unknown, apiKey: unknown, enabled: string[], typedAddress?: unknown, pickedRegion?: unknown): Promise<VoiceKeyLoad> {
  const accepted = await askCompany(adapter, apiKey, enabled, typedAddress, pickedRegion);
  if (!accepted.ok) return accepted;
  const { company, key } = accepted;
  // Its model is typed as the person named it, once the company accepted the key
  if (company.account?.typedModel) return { ok: true, models: [], typed: true };
  const models = await keyVoiceModels(company, key);
  if (models.length === 0) return { ok: false, reason: 'no-models', message: `${company.label} has no models set up here yet.` };
  return { ok: true, models };
}

/** The company and the key, once the company has said it knows the key (the one free call), or why not. */
async function askCompany(
  adapter: unknown,
  apiKey: unknown,
  enabled: string[],
  typedAddress?: unknown,
  pickedRegion?: unknown,
): Promise<{ ok: true; company: VoiceKeyCompanyInfo; key: string } | Extract<VoiceKeyLoad, { ok: false }>> {
  const company = voiceKeyCompanyInfo(adapter);
  if (!company || !enabled.includes(company.adapter)) return { ok: false, reason: 'bad-request', message: 'Pick a speech company from the list.' };
  const address = company.account?.address ? accountAddress(company, typedAddress) : null;
  if (company.account?.address && !address) {
    return { ok: false, reason: 'bad-request', message: `Paste your ${company.account.address.label.toLowerCase()} as it is, like ${company.account.address.example}.` };
  }
  const region = company.account?.regions ? accountRegion(company, pickedRegion) : null;
  if (company.account?.regions && !region) return { ok: false, reason: 'bad-request', message: 'Pick the region first.' };
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!key) return { ok: false, reason: 'bad-request', message: `Paste your ${company.label} key first.` };
  if (!KEY_CHARACTERS.test(key) || (company.account?.keyId && !AWS_KEY.test(key))) return { ok: false, reason: 'bad-request', message: KEY_LOOKS_WRONG };
  const verdict = await ask(company, key, address, region);
  if (verdict === 'refused') return { ok: false, reason: 'refused', message: `${company.label} didn’t accept that key. Check it and paste it again.` };
  if (verdict === 'unreachable') return { ok: false, reason: 'unreachable', message: `Couldn’t reach ${company.label}. Try again in a moment.` };
  return { ok: true, company, key };
}

/**
 * What the company itself lists now for a saved key, job by job, for "Load models" on a saved key: the same check and the same free
 * GET per listed job (of `jobs`, the ones the key does) as a pasted key, and nothing else. `lists` holds the jobs whose list was read and has models the key can use;
 * `unread` the jobs whose list couldn't be read right now. A list that was read and has no model Universe can run is in neither:
 * there is nothing to add from it. No server provider is asked and no fallback model is made up: only what the company said.
 */
export async function loadVoiceKeyLists(
  adapter: unknown,
  apiKey: unknown,
  jobs: readonly VoiceModel['kind'][],
  typedAddress?: unknown,
  pickedRegion?: unknown,
): Promise<{ ok: true; lists: Map<VoiceModel['kind'], VoiceModel[]>; unread: VoiceModel['kind'][] } | Extract<VoiceKeyLoad, { ok: false }>> {
  const info = voiceKeyCompanyInfo(adapter);
  const accepted = await askCompany(adapter, apiKey, info ? [info.adapter] : [], typedAddress, pickedRegion);
  if (!accepted.ok) return accepted;
  const { company, key } = accepted;
  // Only the jobs asked for (the ones the key does) that the company has a list for
  const listedJobs = companyJobs(company).filter((job) => jobs.includes(job) && company.jobs[job]?.modelList);
  const read = await Promise.all(listedJobs.map((job) => readCompanyList(company, key, job)));
  const lists = new Map<VoiceModel['kind'], VoiceModel[]>();
  const unread: VoiceModel['kind'][] = [];
  listedJobs.forEach((job, index) => {
    const answer = read[index];
    if (!answer.read) unread.push(job);
    else if (answer.models.length > 0) lists.set(job, answer.models.map(({ id, label, kind }) => ({ id, ...(label ? { label } : {}), kind })));
  });
  return { ok: true, lists, unread };
}

/**
 * The models a person's own key lists: for each job the company lists models for (its catalog `modelList`), the ones the company
 * itself lists for this key, read with the same key (one free GET per job, nothing heard or spoken). A job with no list, or a list
 * that can't be read right now, gives what the server's own providers list for that job, or the catalog's starting models.
 */
async function keyVoiceModels(company: VoiceKeyCompanyInfo, key: string): Promise<VoiceModel[]> {
  const listedJobs = companyJobs(company).filter((job) => company.jobs[job]?.modelList);
  // The server's own list is read at the same time as the company's, and a failure there (the database) must not take the company's lists with it
  const [read, listed] = await Promise.all([
    serverVoiceModels(company.adapter).then(
      (models) => ({ models }),
      (error: unknown) => ({ error }),
    ),
    Promise.all(listedJobs.map((job) => listCompanyModels(company, key, job))),
  ]);
  const fromCompany = new Map<VoiceModel['kind'], VoiceModel[]>();
  listedJobs.forEach((job, index) => {
    const models = listed[index];
    // The short line about each model is for an operator choosing; a key's list keeps the id, label and job
    if (models) fromCompany.set(job, models.map(({ id, label, kind }) => ({ id, ...(label ? { label } : {}), kind })));
  });
  // Without the server's list, a job the company listed nothing for gives the catalog's starting models; with nothing read at all it fails as it did
  if ('error' in read && fromCompany.size === 0) throw read.error;
  const server = 'models' in read ? read.models : (company.models ?? []).filter((model) => !fromCompany.has(model.kind)).map((model) => ({ ...model }));
  if (fromCompany.size === 0) return server;
  // The server's list keeps its order, with each listed job's models swapped for the company's own where that job first comes up
  const models: VoiceModel[] = [];
  const placed = new Set<VoiceModel['kind']>();
  for (const model of server) {
    const own = fromCompany.get(model.kind);
    if (!own) models.push(model);
    else if (!placed.has(model.kind)) {
      placed.add(model.kind);
      models.push(...own);
    }
  }
  for (const [kind, own] of fromCompany) if (!placed.has(kind)) models.push(...own);
  return models;
}

/** The most models one company's list may give: more is not a list a person can tick through. */
export const MAX_LISTED_MODELS = 100;

/** A model a company lists, with a short line from what the company says about it, to help choose (never saved). */
export type ListedVoiceModel = VoiceModel & { note?: string };

/** The language codes a model says it covers: plain codes, or `{ code }` / `{ language_id }` objects. */
function languagesOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => (typeof entry === 'string' ? entry : typeof entry === 'object' && entry !== null ? ((entry as Record<string, unknown>).code ?? (entry as Record<string, unknown>).language_id) : null))
    .filter((code): code is string => typeof code === 'string' && code.trim() !== '')
    .map((code) => code.trim());
}

/** One line about a model from the company's own fields: what it always points to, its languages, its own description. */
function noteOf(spec: VoiceModelListSpec, fields: Record<string, unknown>, languages: string[]): string | undefined {
  const parts: string[] = [];
  const alias = spec.aliasOf && typeof fields[spec.aliasOf] === 'string' ? (fields[spec.aliasOf] as string).trim() : '';
  if (alias) parts.push(`Always the same as ${alias}`);
  if (languages.length === 1) parts.push(`1 language (${languages[0]})`);
  else if (languages.length > 1) parts.push(`${languages.length} languages`);
  const about = spec.about && typeof fields[spec.about] === 'string' ? (fields[spec.about] as string).replace(/\s+/g, ' ').trim() : '';
  if (about) parts.push(about.length > 160 ? `${about.slice(0, 157).trimEnd()}…` : about);
  return parts.length > 0 ? parts.join(' · ').slice(0, 300) : undefined;
}

/**
 * The models a company lists for a key, kept to the ones Universe can run for the company's job (Orbit #840: an operator ticks them
 * instead of typing ids), each with a short line from what the company says about it (what it points to, its languages, its
 * own description) so a person can choose. One free GET to the company's own fixed address with the same key header as the check:
 * nothing is heard or spoken. Null when the company has no list for the job (`modelList` absent from it in the catalog entry), or the list can't be
 * read: then the models are typed, as before. Each id once, in the company's order; a model listed once per language has its
 * languages added up.
 */
export async function listCompanyModels(company: VoiceKeyCompanyInfo, apiKey: string, job?: VoiceCompanyJobName): Promise<ListedVoiceModel[] | null> {
  const answer = await readCompanyList(company, apiKey, job);
  return answer.read && answer.models.length > 0 ? answer.models : null;
}

/**
 * The same read as listCompanyModels, saying which it was: `read: true` the list came and was understood (its `models` may be none,
 * when it has no model Universe can run), `read: false` it couldn't be read right now, or the company has no list for the job.
 */
export async function readCompanyList(company: VoiceKeyCompanyInfo, apiKey: string, job?: VoiceCompanyJobName): Promise<{ read: true; models: ListedVoiceModel[] } | { read: false }> {
  // Each job has its own list, kept to models that do that job; with none named, the company's first job
  const kind: VoiceModel['kind'] = job ?? companyJobs(company)[0] ?? 'speech';
  const spec = company.jobs[kind]?.modelList;
  if (!spec) return { read: false };
  let response: Response | undefined;
  try {
    response = await fetch(spec.url, {
      method: 'GET',
      headers: { Accept: 'application/json', ...company.check.headers, [company.check.header]: `${company.check.prefix}${apiKey}` },
      redirect: 'manual',
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
      cache: 'no-store',
    });
    if (response.status < 200 || response.status >= 300) return { read: false };
    const body: unknown = await response.json();
    const list = spec.list ? (body as Record<string, unknown> | null)?.[spec.list] : body;
    if (!Array.isArray(list)) return { read: false };
    const found = new Map<string, { label: string; fields: Record<string, unknown>; languages: Set<string> }>();
    for (const entry of list) {
      if (typeof entry !== 'object' || entry === null) continue;
      const fields = entry as Record<string, unknown>;
      if (spec.where && !Object.entries(spec.where).every(([field, value]) => fields[field] === value)) continue;
      if (spec.whereHas && !Object.entries(spec.whereHas).every(([field, value]) => Array.isArray(fields[field]) && (fields[field] as unknown[]).includes(value))) continue;
      let id = typeof fields[spec.id] === 'string' ? (fields[spec.id] as string).trim() : '';
      if (spec.idAfter && id.startsWith(spec.idAfter)) id = id.slice(spec.idAfter.length);
      if (!id || id.length > 255) continue;
      if (spec.keepStarting && !spec.keepStarting.some((start) => id.startsWith(start))) continue;
      if (spec.leaveOut?.some((start) => id.startsWith(start))) continue;
      const languages = spec.languages ? languagesOf(fields[spec.languages]) : [];
      const seen = found.get(id);
      if (seen) {
        for (const code of languages) seen.languages.add(code);
        continue;
      }
      if (found.size >= MAX_LISTED_MODELS) continue;
      const label = spec.label && typeof fields[spec.label] === 'string' ? (fields[spec.label] as string).trim().slice(0, 255) : '';
      found.set(id, { label, fields, languages: new Set(languages) });
    }
    const models = [...found.entries()].map(([id, { label, fields, languages }]): ListedVoiceModel => {
      const note = noteOf(spec, fields, [...languages]);
      return { id, ...(label && label !== id ? { label } : {}), kind, ...(note ? { note } : {}) };
    });
    return { read: true, models };
  } catch {
    // Nothing from the error is kept: it could carry the address with the key's header
    return { read: false };
  } finally {
    await response?.body?.cancel().catch(() => undefined);
  }
}

/**
 * Asks a company if it knows a key, with the same free call as "Load models" and nothing else: no model list and no check against
 * which companies people may add. For a super admin setting up Universe's own key (#792): nothing is spoken or heard, so nothing is
 * billed. The key is sent only to the company's own fixed address and is never logged or returned.
 */
export async function checkVoiceKeyWithCompany(adapter: unknown, apiKey: unknown, pickedRegion?: unknown, typedAddress?: unknown): Promise<{ ok: true } | { ok: false; reason: 'refused' | 'unreachable' | 'bad-request'; message: string }> {
  const company = voiceKeyCompanyInfo(adapter);
  if (!company) return { ok: false, reason: 'bad-request', message: 'Pick a speech company from the list.' };
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!key) return { ok: false, reason: 'bad-request', message: `Paste the ${company.label} key first.` };
  if (!KEY_CHARACTERS.test(key) || (company.account?.keyId && !AWS_KEY.test(key))) return { ok: false, reason: 'bad-request', message: KEY_LOOKS_WRONG };
  // A company whose keys are made per region (AWS) is asked in the provider's own region; its key is the ID, a colon, the secret
  const region = company.account?.regions ? accountRegion(company, pickedRegion) : null;
  if (company.account?.regions && !region) return { ok: false, reason: 'bad-request', message: 'Pick the region first.' };
  // A company whose keys live at the person's own account (Azure) is asked there; with no address it can't be asked
  const address = company.account?.address ? accountAddress(company, typedAddress) : null;
  const verdict = await ask(company, key, address, region);
  if (verdict === 'refused') return { ok: false, reason: 'refused', message: `${company.label} turned this key away. Check that you copied all of it.` };
  if (verdict === 'unreachable') return { ok: false, reason: 'unreachable', message: `Couldn’t reach ${company.label}. Try again in a moment.` };
  return { ok: true };
}
