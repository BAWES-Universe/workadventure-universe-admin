import type { Prisma, VoiceProvider } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { voiceKeyCompanyInfo } from '@/lib/voice-key-companies';
import { providerReady, readModels, VoiceProviderRefused, type VoiceModel } from '@/lib/voice-providers';
import { talkVoices } from '@/lib/voice-voices';
import { LIVE_CHOICE, readLiveChoice } from '@/lib/voice-live-choice';

/**
 * Universe AI talks live with (item 65): one talking model (game #1910) and voice a super admin may pick, which then listens and
 * speaks for the Bricks on Universe AI's two defaults. It is one setting, applied when a Brick speaks: no Brick's profile and no
 * provider is changed, so stopping it leaves everything as it was. Nothing is picked without its price, which the super admin
 * types from the company's own price list: Universe holds none, and never makes one up.
 */

const PRICES = 'voice.livePrices';

export const liveChoiceSchema = z
  .object({ providerId: z.string().min(1).max(100), model: z.string().min(1).max(255), voiceId: z.string().min(1).max(255), price: z.string().trim().min(1).max(80).optional() })
  .strict();

async function readPrices(): Promise<Record<string, string>> {
  const row = await prisma.appSetting.findUnique({ where: { key: PRICES } });
  const parsed = z.record(z.string(), z.string()).safeParse(row?.value);
  return parsed.success ? parsed.data : {};
}

const priceKey = (adapter: string, model: string) => `${adapter}:${model}`;

async function save(key: string, value: Prisma.InputJsonValue, userId: string) {
  await prisma.appSetting.upsert({ where: { key }, create: { key, value, updatedById: userId }, update: { value, updatedById: userId } });
}

/** Adds one price to those typed before, in one statement, so two typed at the same moment both stay. */
async function savePrice(key: string, price: string, userId: string) {
  const now = new Date();
  await prisma.$executeRaw`
    INSERT INTO "app_settings" ("key", "value", "updated_at", "updated_by_id")
    VALUES (${PRICES}, ${JSON.stringify({ [key]: price })}::jsonb, ${now}, ${userId})
    ON CONFLICT ("key") DO UPDATE SET "value" = "app_settings"."value" || EXCLUDED."value", "updated_at" = EXCLUDED."updated_at", "updated_by_id" = EXCLUDED."updated_by_id"`;
}

export interface LiveOption {
  providerId: string;
  adapter: string;
  name: string;
  /** Why it can't be picked from, or null. */
  problem: string | null;
  models: { id: string; label: string; price: string | null }[];
}

/** The server's providers whose company talks live, each with its talking models and what is known of their price. */
function liveOptions(rows: VoiceProvider[], prices: Record<string, string>): LiveOption[] {
  return rows.flatMap((row) => {
    const talk = voiceKeyCompanyInfo(row.adapter)?.jobs.talk;
    if (!talk) return [];
    const models = new Map<string, VoiceModel>();
    for (const model of [...readModels(row.models).filter((entry) => entry.kind === 'talk'), ...talk.models.map((entry) => ({ ...entry, kind: 'talk' as const }))]) {
      if (!models.has(model.id)) models.set(model.id, model);
    }
    const problem = !row.enabled ? 'Disabled. Enable it to pick it.' : !providerReady(row) ? 'It has no key yet.' : models.size === 0 ? 'It lists no talking model yet.' : null;
    return [{ providerId: row.id, adapter: row.adapter, name: row.name, problem, models: [...models.values()].map((model) => ({ id: model.id, label: model.label ?? model.id, price: prices[priceKey(row.adapter, model.id)] ?? null })) }];
  });
}

/** What the Universe AI page shows for the row and its sheet. */
export async function liveVoiceView() {
  const [choice, prices, rows] = await Promise.all([readLiveChoice(), readPrices(), prisma.voiceProvider.findMany({ where: { ownerId: null }, orderBy: [{ name: 'asc' }, { id: 'asc' }] })]);
  const options = liveOptions(rows, prices);
  const option = choice ? options.find((entry) => entry.providerId === choice.providerId) : undefined;
  const model = option?.models.find((entry) => entry.id === choice!.model);
  const missing = !rows.some((row) => row.defaultRecognition) || !rows.some((row) => row.defaultSpeech);
  return {
    live:
      choice && option
        ? {
            providerId: choice.providerId,
            name: option.name,
            model: choice.model,
            modelName: model?.label ?? choice.model,
            voiceId: choice.voiceId,
            voiceName: choice.voiceName,
            price: model?.price ?? null,
            problem: option.problem ? `${option.name} can’t be used now, so the two above are.` : null,
          }
        : null,
    options,
    // It takes over from the two defaults, so both come first
    needsDefaults: missing,
  };
}

/** Picks the live voice: the company, one of its talking models and one of that model's voices. Refused without a price. */
export async function setLiveVoice(input: z.infer<typeof liveChoiceSchema>, userId: string): Promise<void> {
  const view = await liveVoiceView();
  const option = view.options.find((entry) => entry.providerId === input.providerId);
  if (!option) throw new VoiceProviderRefused('That company doesn’t talk live', 404);
  if (option.problem) throw new VoiceProviderRefused(option.problem, 409);
  if (view.needsDefaults) throw new VoiceProviderRefused('Pick what Universe AI listens and speaks with first.', 409);
  const model = option.models.find((entry) => entry.id === input.model);
  if (!model) throw new VoiceProviderRefused(`${option.name} has no such talking model`);
  const price = input.price ?? model.price;
  if (!price) throw new VoiceProviderRefused('Price not set, so it can’t be picked yet.', 409);
  const voice = (await talkVoices(input.providerId)).find((entry) => entry.voiceId === input.voiceId);
  if (!voice) throw new VoiceProviderRefused(`${option.name} doesn’t list that voice`);
  if (price !== model.price) await savePrice(priceKey(option.adapter, model.id), price, userId);
  await save(LIVE_CHOICE, { providerId: input.providerId, model: input.model, voiceId: voice.voiceId, voiceName: voice.name, languages: voice.languages }, userId);
}

/** Back to the two rows above. */
export async function stopLiveVoice(): Promise<void> {
  await prisma.appSetting.deleteMany({ where: { key: LIVE_CHOICE } });
}
