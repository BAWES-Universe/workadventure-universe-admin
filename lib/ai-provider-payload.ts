import type { BotsAiProvider } from '@prisma/client';

/**
 * What the bot server is given to talk to a provider: its settings and its key still encrypted (the bot server decrypts
 * it with the shared ENCRYPTION_KEY). One place, so every route that serves a provider serves exactly the same fields.
 */
export function providerPayload(provider: BotsAiProvider) {
  return {
    providerId: provider.providerId,
    name: provider.name,
    type: provider.type,
    enabled: provider.enabled,
    endpoint: provider.endpoint,
    apiKeyEncrypted: provider.apiKeyEncrypted, // Encrypted string or null
    model: provider.model,
    temperature: provider.temperature ? Number(provider.temperature) : null,
    maxTokens: provider.maxTokens,
    supportsStreaming: provider.supportsStreaming,
    supportsVision: provider.supportsVision, // null=auto, true=force vision, false=force text-only
    visionModel: provider.visionModel,
    defaultVision: provider.defaultVision,
    settings: withoutModelFacts(provider.settings),
  };
}

/** What a key keeps about every model it has (#575: facts, names, count, when each answered) is Orbit's to read; the bot server is told about its own model only. */
function withoutModelFacts(settings: BotsAiProvider['settings']) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return settings || {};
  const ofEveryModel = ['modelFacts', 'modelCount', 'modelIds', 'answered'];
  if (!ofEveryModel.some((field) => field in settings)) return settings;
  const rest: Record<string, unknown> = { ...(settings as Record<string, unknown>) };
  for (const field of ofEveryModel) delete rest[field];
  return rest;
}
