import { createHash } from 'node:crypto';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { decryptApiKey } from '@/lib/encryption';
import { checkPublicHttpsUrl, parsePublicHttpsUrl, safeRequest } from '@/lib/ai-key-fetch';
import { AdapterError, CHECK_TIMEOUT_MS, MODEL_MAX, PROVIDER_MAX, registerAdapter, type AdapterContext } from './adapters';
import { PROTOCOLS, type DecisionAdapter, type DecisionInput, type ValidationReport } from './types';
import { providerRequest, readProviderAnswer } from './provider-wire';

/**
 * The super admin's Universe AI provider settings carry the verified route facts.
 * maxCostMicros is the provider's guaranteed upper bound for ONE validation call
 * including input, image, protocol overhead and the provider's maxTokens output.
 * An estimate, a chat price or an unknown value cannot authorize a probe.
 */
const identifier = (max: number) => z.string().min(1).max(max).regex(/^[a-zA-Z0-9][a-zA-Z0-9_:/+.@ -]*$/);
const routeSchema = z.object({
  protocol: z.enum(PROTOCOLS),
  model: identifier(MODEL_MAX),
  provider: identifier(PROVIDER_MAX),
  upstreamModel: identifier(MODEL_MAX).optional(),
  image: z.boolean().optional(),
  maxCostMicros: z.number().int().positive().nullish(),
}).strict();
const metadata = { providerId: true, name: true, endpoint: true, maxTokens: true, settings: true } as const;
const platform = { ownerId: null, enabled: true } as const;

function routes(settings: unknown) {
  const result = z.object({ decisionRoutes: z.array(routeSchema) }).safeParse(settings);
  if (!result.success) return [];
  const all = result.data.decisionRoutes;
  return all.filter((row) => all.filter((other) => other.model === row.model && other.protocol === row.protocol).length === 1);
}

export async function listDecisionProviders() {
  const rows = await prisma.botsAiProvider.findMany({ where: platform, select: metadata, orderBy: { name: 'asc' } });
  return rows.flatMap((row) => {
    const choices = routes(row.settings).map(({ model, protocol, maxCostMicros }) => ({ model, protocol, maxCostMicros: maxCostMicros ?? null }));
    return choices.length && row.endpoint && row.maxTokens && row.maxTokens > 0 ? [{ id: row.providerId, name: row.name, routes: choices }] : [];
  });
}

function resolveRoute(row: { settings: unknown; endpoint: string | null; maxTokens: number | null } | null, context: AdapterContext) {
  const match = routes(row?.settings).find((item) => item.model === context.model && item.protocol === context.protocol);
  if (!match || !row?.endpoint || !row.maxTokens || row.maxTokens < 1) throw new AdapterError('route_unavailable', true);
  const url = parsePublicHttpsUrl(row.endpoint);
  if (url.search || url.hash) throw new AdapterError('route_unavailable', false);
  if (match.protocol === 'structured-chat' && !url.pathname.endsWith('/chat/completions')) {
    url.pathname = url.pathname.replace(/\/+$/, '') + '/chat/completions';
  }
  const route = {
    url: url.href,
    providerId: context.provider.id,
    protocol: context.protocol,
    model: context.model,
    provider: match.provider,
    upstreamModel: match.upstreamModel ?? context.model,
    image: match.image === true,
    maxTokens: row.maxTokens,
    maxCostMicros: match.maxCostMicros ?? null,
  };
  return { ...route, fingerprint: createHash('sha256').update(JSON.stringify(route)).digest('base64url') };
}

export type ProviderRoute = ReturnType<typeof resolveRoute>;
type Prepared = Pick<ProviderRoute, 'provider' | 'model' | 'maxCostMicros' | 'fingerprint'>;

interface ProviderAdapter extends DecisionAdapter {
  prepare(): Promise<Prepared>;
}

export function isProviderAdapter(adapter: DecisionAdapter): adapter is ProviderAdapter {
  return 'prepare' in adapter && typeof adapter.prepare === 'function';
}

export function verifiedProviderRoute(validation: ValidationReport | null | undefined, fingerprint: string, fallback = false): boolean {
  const marker = fallback ? 'fallback_route_identity' : 'route_identity';
  return validation?.passed === true && validation.tests.some((t) => t.ok && t.name === marker && t.code === fingerprint);
}

function providerAdapter(context: AdapterContext): ProviderAdapter {
  const where = { ...platform, providerId: context.provider.id };
  const capabilities = { text: true, image: false };
  let prepared: Prepared | undefined;
  return {
    protocol: context.protocol,
    capabilities,
    async prepare() {
      const route = resolveRoute(await prisma.botsAiProvider.findFirst({ where, select: metadata }), context);
      capabilities.image = route.image;
      prepared = { provider: route.provider, model: route.upstreamModel, maxCostMicros: route.maxCostMicros, fingerprint: route.fingerprint };
      return prepared;
    },
    async decide(input: DecisionInput, { signal, maxCostMicros }: { signal: AbortSignal; maxCostMicros?: number }) {
      const probe = context.validation === undefined;
      if (probe && (!prepared || input.subjectRef !== 'probe' || input.fingerprint !== 'probe' || !prepared.maxCostMicros || maxCostMicros !== prepared.maxCostMicros)) {
        throw new AdapterError('probe_not_reserved', false);
      }
      // Re-read the enabled server provider for this exact id, even after a successful preview.
      const row = await prisma.botsAiProvider.findFirst({ where, select: { ...metadata, apiKeyEncrypted: true } });
      const route = resolveRoute(row, context);
      const verified = probe ? prepared?.fingerprint === route.fingerprint : verifiedProviderRoute(context.validation, route.fingerprint, context.fallback);
      if (!verified) throw new AdapterError('route_changed', true);
      capabilities.image = route.image;
      const body = providerRequest(route, input, probe);
      const checked = await checkPublicHttpsUrl(route.url);
      if (!row?.apiKeyEncrypted) throw new AdapterError('provider_unavailable', true);
      if (signal.aborted) throw new AdapterError('timeout', true);
      // A checked HTTPS address pins its DNS answers, caps the response and never follows redirects.
      const response = await safeRequest(checked, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + decryptApiKey(row.apiKeyEncrypted) },
        body,
        timeoutMs: CHECK_TIMEOUT_MS,
      });
      if (!response.ok) throw new AdapterError(response.reason, true);
      if (response.status < 200 || response.status >= 300) throw new AdapterError('provider_http_' + response.status, true);
      return readProviderAnswer(route, input.slot, response.body, maxCostMicros);
    },
  };
}

export function registerProviderAdapters(): void {
  for (const protocol of PROTOCOLS) registerAdapter(protocol, providerAdapter);
}
