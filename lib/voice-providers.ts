import { Prisma, type VoiceProvider } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { decryptApiKey, encryptApiKey } from '@/lib/encryption';
import { modelChange } from '@/lib/voice-hidden-models';
import { fixedVoiceModel, voicesTiedToModels } from '@/lib/voice-key-companies';
import { checkOwnSpeechEndpoint, isOwnSpeechAdapter, movedOwnSpeechAddress, ownSpeechEndpoint, ownSpeechKey } from '@/lib/voice-own-server';

/**
 * Voice providers (#740): the speech companies a super admin sets up for the whole server. Each can listen (recognition),
 * speak (speech) or both, and has the models it can be used with. Which adapter runs one is the bot server's business: Orbit
 * keeps what to call it, where to reach it and with which key. The key is encrypted, never sent to a browser, and never
 * tested here (nothing paid is called from Orbit).
 *
 * One of them may be a speech server the super admin runs (adapter `openai-compatible`, lib/voice-own-server.ts): its
 * address is held to the same rule as a person's own (https, public, checked on every change), and its key is optional.
 *
 * At most one provider is the default for listening and one for speaking. A bot on Universe AI follows them.
 */

const NAME = /^[a-z0-9][a-z0-9-]{0,48}$/;

const modelSchema = z.object({
  id: z.string().trim().min(1, 'A model needs an id').max(255),
  label: z.string().trim().max(255).optional(),
  // talk: a talking model, which listens and speaks in one (game #1910)
  kind: z.enum(['recognition', 'speech', 'talk']),
});

export type VoiceModel = z.infer<typeof modelSchema>;

const fields = {
  adapter: z.string().trim().regex(NAME, 'adapter must be lowercase letters, numbers and dashes'),
  name: z.string().trim().min(1, 'name is required').max(255),
  recognition: z.boolean(),
  speech: z.boolean(),
  enabled: z.boolean(),
  // https:// for every company; wss:// too, for one that only listens (Soniox and Deepgram listen on a websocket address)
  endpoint: z
    .string()
    .trim()
    .url('endpoint must be a web address')
    .refine((value) => /^(https|wss):\/\//i.test(value), 'endpoint must start with https:// (or wss:// for a provider that only listens)')
    .max(2000)
    .nullable(),
  region: z.string().trim().min(1).max(50).nullable(),
  // A new key replaces the saved one; null takes it away. A company's is at least 8 characters (companyKeyProblem); an own server's may be short
  apiKey: z.string().trim().min(1, 'apiKey looks too short').max(2000).nullable(),
  models: z.array(modelSchema).max(200, 'A provider can list up to 200 models'),
  defaultRecognition: z.boolean(),
  defaultSpeech: z.boolean(),
  // The voice Universe AI speaks with when this is the default speaking provider (game #1668); null takes it away
  defaultVoiceId: z.string().trim().min(1, 'defaultVoiceId can’t be empty').max(255).nullable(),
  defaultVoiceName: z.string().trim().min(1, 'defaultVoiceName can’t be empty').max(255).nullable(),
};

export const createVoiceProviderSchema = z
  .object({ adapter: fields.adapter, name: fields.name, recognition: fields.recognition.default(false), speech: fields.speech.default(false) })
  .extend({
    enabled: fields.enabled.default(false),
    endpoint: fields.endpoint.optional(),
    region: fields.region.optional(),
    apiKey: fields.apiKey.optional(),
    models: fields.models.default([]),
    // The listed models left unticked when it was added ("kind:id"): the company's list fills in the rest on its own, never these
    hiddenModels: z.array(z.string().min(1).max(300)).max(1000).optional(),
  })
  .strict();

export const updateVoiceProviderSchema = z
  .object({
    adapter: fields.adapter,
    name: fields.name,
    recognition: fields.recognition,
    speech: fields.speech,
    enabled: fields.enabled,
    endpoint: fields.endpoint,
    region: fields.region,
    apiKey: fields.apiKey,
    models: fields.models,
    // The models taken off by hand in this change ("kind:id"): kept off when the company's list is read again
    takenOff: z.array(z.string().min(1).max(300)).max(1000),
    defaultRecognition: fields.defaultRecognition,
    defaultSpeech: fields.defaultSpeech,
    defaultVoiceId: fields.defaultVoiceId,
    defaultVoiceName: fields.defaultVoiceName,
    // With enabled: false, the voices picked for its Bricks while it is off (lib/voice-match.ts); not kept on the provider
    voiceMatches: z.object({ toProviderId: z.string().min(1).max(100), voices: z.record(z.string().max(100), z.string().min(1).max(255).nullable()) }).strict(),
  })
  .partial()
  .strict();

/** A provider that can't be saved as asked, with the line that says why (shown as it is). */
export class VoiceProviderRefused extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 = 400) {
    super(message);
  }
}

/** What a super admin sees of a provider: everything but the key. */
export function voiceProviderView(row: VoiceProvider) {
  return {
    id: row.id,
    adapter: row.adapter,
    name: row.name,
    recognition: row.recognition,
    speech: row.speech,
    enabled: row.enabled,
    endpoint: row.endpoint,
    region: row.region,
    hasKey: Boolean(row.apiKeyEncrypted),
    apiKeyLast4: row.apiKeyLast4,
    models: readModels(row.models),
    defaultRecognition: row.defaultRecognition,
    defaultSpeech: row.defaultSpeech,
    defaultVoiceId: row.defaultVoiceId,
    defaultVoiceName: row.defaultVoiceName,
    updatedAt: row.updatedAt,
  };
}

export function readModels(value: unknown): VoiceModel[] {
  const parsed = z.array(modelSchema).safeParse(value);
  return parsed.success ? parsed.data : [];
}

/** Whether a provider holds what it needs to be called: its key, or none for a speech server that asks for none. */
export const providerReady = (row: Pick<VoiceProvider, 'adapter' | 'apiKeyEncrypted'>) => Boolean(row.apiKeyEncrypted) || isOwnSpeechAdapter(row.adapter);

/** Why a pasted key can't be saved for this adapter, or null. */
function keyProblem(adapter: string, key: string): string | null {
  if (!isOwnSpeechAdapter(adapter)) return key.length < 8 ? 'apiKey looks too short' : null;
  const checked = ownSpeechKey(key);
  return checked.ok ? null : checked.message;
}

/** An own server's address as it is saved (`<origin>/v1`), looked up and checked public. Private addresses are refused. */
async function ownServerAddress(address: string | null | undefined): Promise<string> {
  const typed = ownSpeechEndpoint(address);
  if (!typed.ok) throw new VoiceProviderRefused(typed.message);
  const target = await checkOwnSpeechEndpoint(typed.endpoint);
  if (!target.ok) throw new VoiceProviderRefused(target.message);
  return typed.endpoint;
}

type Draft = Pick<VoiceProvider, 'recognition' | 'speech' | 'enabled' | 'defaultRecognition' | 'defaultSpeech'> & {
  adapter?: string;
  models: VoiceModel[];
  hasKey: boolean;
  endpoint?: string | null;
  defaultVoiceId?: string | null;
  defaultVoiceName?: string | null;
};

/** Why a provider can't be saved like this, or null. A default must be enabled, hold its key and do its job. */
export function voiceProviderProblem(draft: Draft): string | null {
  if (!draft.recognition && !draft.speech) return 'A provider must listen, speak, or both';
  // A talking model listens and speaks in one, so it is listed only for a provider that does both
  if (draft.models.some((model) => (model.kind === 'talk' ? !(draft.recognition && draft.speech) : !draft[model.kind]))) return 'A model can only be listed for what the provider does';
  if (draft.defaultVoiceId && !draft.speech) return 'Only a provider that speaks can have a default voice';
  if (draft.defaultVoiceName && !draft.defaultVoiceId) return 'A default voice name needs the default voice';
  // A speaking call and the list of voices go to the address over https, so a websocket address is for a provider that only listens
  if (draft.endpoint && /^wss:\/\//i.test(draft.endpoint) && draft.speech) return 'A provider that speaks needs an https:// address';
  const ids = draft.models.map((model) => `${model.kind}:${model.id}`);
  if (new Set(ids).size !== ids.length) return 'A model is listed twice';
  for (const [isDefault, can, job] of [
    [draft.defaultRecognition, draft.recognition, 'listening'],
    [draft.defaultSpeech, draft.speech, 'speaking'],
  ] as const) {
    if (!isDefault) continue;
    if (!can) return `Only a provider that does ${job} can be the default for it`;
    if (!draft.enabled) return `The default for ${job} must be on`;
    if (!draft.hasKey && !isOwnSpeechAdapter(draft.adapter)) return `The default for ${job} needs its key`;
  }
  return null;
}

/** The server's own providers only: a key a person added (#749) is theirs, never a super admin's to list, change or default. */
export const listVoiceProviders = () => prisma.voiceProvider.findMany({ where: { ownerId: null }, orderBy: [{ name: 'asc' }, { id: 'asc' }] });

export async function createVoiceProvider(input: z.infer<typeof createVoiceProviderSchema>, userId: string): Promise<VoiceProvider> {
  const problem = voiceProviderProblem({ ...input, endpoint: input.endpoint ?? null, defaultRecognition: false, defaultSpeech: false, hasKey: Boolean(input.apiKey) });
  if (problem) throw new VoiceProviderRefused(problem);
  const badKey = input.apiKey ? keyProblem(input.adapter, input.apiKey) : null;
  if (badKey) throw new VoiceProviderRefused(badKey);
  const own = isOwnSpeechAdapter(input.adapter);
  const endpoint = own ? await ownServerAddress(input.endpoint) : (input.endpoint ?? null);
  return prisma.voiceProvider.create({
    data: {
      adapter: input.adapter,
      name: input.name,
      recognition: input.recognition,
      speech: input.speech,
      enabled: input.enabled,
      endpoint,
      region: input.region ?? null,
      // An own server's key may be a few characters, so none of it is kept to show
      ...(input.apiKey ? { apiKeyEncrypted: encryptApiKey(input.apiKey), apiKeyLast4: own ? null : input.apiKey.slice(-4) } : {}),
      models: input.models as Prisma.InputJsonValue,
      ...(input.hiddenModels?.length ? { hiddenModels: input.hiddenModels as Prisma.InputJsonValue } : {}),
      createdById: userId,
    },
  });
}

/**
 * Changes only what is named. Making one the default takes it from the one that had it, in one transaction. `alongside` saves
 * what goes with the change in that same transaction, while the provider is held.
 */
export async function updateVoiceProvider(
  id: string,
  input: z.infer<typeof updateVoiceProviderSchema>,
  alongside?: (tx: Prisma.TransactionClient) => Promise<void>,
): Promise<VoiceProvider> {
  // An own server's new address is checked outside the save: a slow server never holds the database
  const endpoint = input.endpoint !== undefined || input.adapter !== undefined ? await changedOwnAddress(id, input) : undefined;
  return prisma.$transaction(async (tx) => {
    // The row is held until this is saved, as model discovery holds it: one waits for the other, so neither saves over the other's models
    await tx.$queryRaw`SELECT 1 FROM "voice_providers" WHERE "id" = ${id} FOR UPDATE`;
    const row = await tx.voiceProvider.findUnique({ where: { id } });
    if (!row || row.ownerId !== null) throw new VoiceProviderRefused('Voice provider not found', 404);
    const changesCompany = input.adapter !== undefined && input.adapter !== row.adapter;
    // A model the company's list added while the page was open is kept, not taken off with the ones named
    const changed = input.models !== undefined ? modelChange(readModels(row.models), input.models, input.takenOff, row.hiddenModels) : null;
    // A company that ties each voice to the models it speaks (Rime's field, Smallest AI's page per model, Together's model
    // groups, Groq's and Sarvam's fixed voices) had the starting voice picked for the starting model, the first speaking one,
    // which is the model Universe AI lends it with (borrowUniverseAi): a new starting model drops the voice unless a new one
    // comes with the change, so a voice is never lent with a model it doesn't speak, and a kept fixed voice never pulls the
    // starting model back to its own
    const startingModel = (models: VoiceModel[]) => models.find((entry) => entry.kind === 'speech')?.id;
    const changesStartingModel =
      input.models !== undefined &&
      voicesTiedToModels(input.adapter ?? row.adapter) &&
      startingModel(changed?.models ?? input.models) !== startingModel(readModels(row.models));
    const dropsVoice = changesCompany || changesStartingModel;
    // A key and an address belong to what they were typed for: moving to or from an own server keeps neither
    const leaves = changesCompany && movesOwnServer(row.adapter, input.adapter!);
    const apiKey = input.apiKey === undefined && leaves ? null : input.apiKey;
    const typedEndpoint = input.endpoint === undefined && leaves ? null : input.endpoint;
    const next = {
      recognition: input.recognition ?? row.recognition,
      speech: input.speech ?? row.speech,
      enabled: input.enabled ?? row.enabled,
      defaultRecognition: input.defaultRecognition ?? row.defaultRecognition,
      defaultSpeech: input.defaultSpeech ?? row.defaultSpeech,
      models: changed?.models ?? readModels(row.models),
      endpoint: endpoint !== undefined ? endpoint : typedEndpoint === undefined ? row.endpoint : typedEndpoint,
      // The name goes with its voice: a new voice id without a name drops the old name, and no voice has no name
      // A voice belongs to its company: a provider moved to another adapter loses it unless a new one comes with the change
      defaultVoiceId: input.defaultVoiceId === undefined ? (dropsVoice ? null : row.defaultVoiceId) : input.defaultVoiceId,
      defaultVoiceName:
        input.defaultVoiceName !== undefined
          ? input.defaultVoiceName
          : (input.defaultVoiceId !== undefined && input.defaultVoiceId !== row.defaultVoiceId) || (input.defaultVoiceId === undefined && dropsVoice)
            ? null
            : row.defaultVoiceName,
      hasKey: apiKey === undefined ? Boolean(row.apiKeyEncrypted) : apiKey !== null,
      adapter: input.adapter ?? row.adapter,
    };
    const badKey = apiKey ? keyProblem(next.adapter, apiKey) : null;
    if (badKey) throw new VoiceProviderRefused(badKey);
    const problem = voiceProviderProblem(next);
    if (problem) throw new VoiceProviderRefused(problem, row.defaultRecognition || row.defaultSpeech ? 409 : 400);
    if (next.defaultRecognition && !row.defaultRecognition) await tx.voiceProvider.updateMany({ where: { defaultRecognition: true }, data: { defaultRecognition: false } });
    if (next.defaultSpeech && !row.defaultSpeech) await tx.voiceProvider.updateMany({ where: { defaultSpeech: true }, data: { defaultSpeech: false } });
    const saved = await tx.voiceProvider.update({
      where: { id },
      data: {
        ...(input.adapter !== undefined ? { adapter: input.adapter } : {}),
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(typedEndpoint !== undefined || endpoint !== undefined ? { endpoint: next.endpoint } : {}),
        ...(input.region !== undefined ? { region: input.region } : {}),
        ...(apiKey === undefined ? {} : apiKey === null ? { apiKeyEncrypted: null, apiKeyLast4: null } : { apiKeyEncrypted: encryptApiKey(apiKey), apiKeyLast4: isOwnSpeechAdapter(next.adapter) ? null : apiKey.slice(-4) }),
        // A model taken off by hand stays off when the company's list is read again; one added back by hand comes back
        ...(changed ? { models: changed.models as Prisma.InputJsonValue, hiddenModels: (changed.hidden ?? Prisma.DbNull) as Prisma.InputJsonValue } : {}),
        recognition: next.recognition,
        speech: next.speech,
        enabled: next.enabled,
        defaultRecognition: next.defaultRecognition,
        defaultSpeech: next.defaultSpeech,
        ...(input.defaultVoiceId !== undefined || input.defaultVoiceName !== undefined || (dropsVoice && row.defaultVoiceId)
          ? { defaultVoiceId: next.defaultVoiceId, defaultVoiceName: next.defaultVoiceId ? next.defaultVoiceName : null }
          : {}),
      },
    });
    await alongside?.(tx);
    return saved;
  });
}

/** Whether a change of type is to or from a speech server the super admin runs. */
const movesOwnServer = (from: string, to: string) => from !== to && (isOwnSpeechAdapter(from) || isOwnSpeechAdapter(to));

/**
 * The address to save when a change makes or moves an own speech server, or undefined when it does neither. A server already
 * saved must answer at the new address and have the models it had (movedOwnSpeechAddress); one only becoming an own server
 * is checked public.
 */
async function changedOwnAddress(id: string, input: z.infer<typeof updateVoiceProviderSchema>): Promise<string | undefined> {
  const row = await prisma.voiceProvider.findUnique({ where: { id } });
  if (!row || row.ownerId !== null || !isOwnSpeechAdapter(input.adapter ?? row.adapter)) return undefined;
  // A company's address is never taken for the server's
  const kept = movesOwnServer(row.adapter, input.adapter ?? row.adapter) ? null : row.endpoint;
  const address = input.endpoint === undefined ? kept : input.endpoint;
  if (!address) throw new VoiceProviderRefused('Paste the https address of your server.');
  if (!isOwnSpeechAdapter(row.adapter) || address === row.endpoint) return ownServerAddress(address);
  let key = input.apiKey ?? '';
  if (input.apiKey === undefined && row.apiKeyEncrypted) key = decryptApiKey(row.apiKeyEncrypted);
  const moved = await movedOwnSpeechAddress(address, key, readModels(row.models).map((model) => model.id));
  if (!moved.ok) throw new VoiceProviderRefused(moved.message.replace('add it as a new key', 'add it as a new provider'), moved.unreachable ? 409 : 400);
  return moved.endpoint;
}

/**
 * How many bots use each server provider, for the Universe AI page: a bot counts for a job when it has voice on and the profile it
 * speaks with names the provider for that job, and once in `total` however many jobs it uses the provider for. Bots on a person's own
 * key are not counted here.
 */
export type VoiceProviderBotCount = { recognition: number; speech: number; total: number };

export async function voiceProviderBotCounts(): Promise<Map<string, VoiceProviderBotCount>> {
  const rows = await prisma.$queryRaw<{ profile: unknown }[]>`
    SELECT r.profile AS profile
    FROM bots b
    JOIN bot_voice_revisions r ON r.bot_id = b.id AND r.number = b.voice_revision
    WHERE b.voice_enabled = true`;
  const counts = new Map<string, VoiceProviderBotCount>();
  for (const { profile } of rows) {
    const saved = typeof profile === 'object' && profile !== null ? (profile as { recognition?: { providerId?: unknown }; speech?: { providerId?: unknown } }) : {};
    const ids = new Set<string>();
    for (const job of ['recognition', 'speech'] as const) {
      const id = saved[job]?.providerId;
      if (typeof id !== 'string') continue;
      const entry = counts.get(id) ?? { recognition: 0, speech: 0, total: 0 };
      entry[job] += 1;
      // A bot that listens and speaks with one provider is one bot there, not two
      if (!ids.has(id)) entry.total += 1;
      ids.add(id);
      counts.set(id, entry);
    }
  }
  return counts;
}

/** A default can't be deleted: another is made the default first. */
export async function deleteVoiceProvider(id: string): Promise<void> {
  const row = await prisma.voiceProvider.findUnique({ where: { id } });
  if (!row || row.ownerId !== null) throw new VoiceProviderRefused('Voice provider not found', 404);
  if (row.defaultRecognition || row.defaultSpeech) throw new VoiceProviderRefused('Make another provider the default for what this one does first', 409);
  await prisma.voiceProvider.delete({ where: { id } });
}

/** What the bot server reads: the providers that are on, without their keys, and which are the defaults. */
export async function servedVoiceProviders() {
  const rows = await prisma.voiceProvider.findMany({ where: { enabled: true, ownerId: null }, orderBy: [{ name: 'asc' }, { id: 'asc' }] });
  const view = (row: VoiceProvider) => {
    const { id, adapter, name, recognition, speech, endpoint, region, models } = voiceProviderView(row);
    return { id, adapter, name, recognition, speech, endpoint, region, models, hasKey: Boolean(row.apiKeyEncrypted) };
  };
  return {
    providers: rows.map(view),
    defaults: {
      recognition: rows.find((row) => row.defaultRecognition)?.id ?? null,
      speech: rows.find((row) => row.defaultSpeech)?.id ?? null,
    },
  };
}

/**
 * Universe AI as the bot page needs it (game #1668): for listening and for speaking, the server's default provider with the model
 * to start from (the first one it lists for that job) and, for speaking, the voice a super admin set as the default (null when
 * none was set: the page then takes the first voice the provider lists). A job is null when the server has no usable default for
 * it, which the page reads as "Universe AI's voice is off" / "not on this server yet". Never the key.
 */
export async function universeAiDefaults() {
  const rows = await prisma.voiceProvider.findMany({ where: { enabled: true, ownerId: null }, orderBy: [{ name: 'asc' }, { id: 'asc' }] });
  const part = (kind: 'recognition' | 'speech') => {
    const row = rows.find((candidate) => (kind === 'recognition' ? candidate.defaultRecognition : candidate.defaultSpeech));
    if (!row || !providerReady(row)) return null;
    const models = readModels(row.models).filter((model) => model.kind === kind);
    if (models.length === 0) return null;
    return {
      providerId: row.id,
      adapter: row.adapter,
      name: row.name,
      model: models[0].id,
      models: models.map((model) => ({ id: model.id, label: model.label ?? null })),
    };
  };
  const speech = part('speech');
  const speechRow = speech ? rows.find((row) => row.id === speech.providerId) : undefined;
  // A starting voice that names its own model (Groq's Orpheus) starts on that model, as borrowUniverseAi lends it; when the
  // provider no longer lists that model, there is no starting voice rather than one paired with a model it can't speak
  const tied = speech && speechRow?.defaultVoiceId ? fixedVoiceModel(speechRow.adapter, speechRow.defaultVoiceId) : undefined;
  const voiceFits = !tied || !!speech?.models.some((model) => model.id === tied);
  return {
    recognition: part('recognition'),
    speech: speech && {
      ...speech,
      ...(tied && voiceFits ? { model: tied } : {}),
      defaultVoice: speechRow?.defaultVoiceId && voiceFits ? { voiceId: speechRow.defaultVoiceId, voiceName: speechRow.defaultVoiceName } : null,
    },
  };
}
