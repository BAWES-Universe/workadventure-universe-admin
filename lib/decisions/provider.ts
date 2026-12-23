import { AdapterError, registerAdapter, type AdapterContext } from './adapters';
import { checkAsk, checkBody } from './ask';
import { targetOf, type Target } from './connections';
import { PROTOCOLS, type CheckCalibration, type DecisionAdapter, type DecisionInput, type RawAnswer, type ValidationReport } from './types';
import { readReply, requestBody, upperMicros } from './wire';

/** The real adapters of the Discover and picture checks: one connected model each, spoken to as its company documents (wire.ts). */

const MAX_REPLY_BYTES = 256 * 1024;

interface Prepared {
  provider: string;
  model: string;
  fingerprint: string;
  /** The most this check of this input can cost. */
  maxCostMicros(input: DecisionInput): number;
}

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

/** The reply as text, never more than a decision can need. */
async function boundedText(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString('utf8');
    size += value.byteLength;
    if (size > MAX_REPLY_BYTES) {
      void reader.cancel().catch(() => {});
      throw new AdapterError('bad_schema', true);
    }
    chunks.push(value);
  }
}

function providerAdapter(context: AdapterContext): ProviderAdapter {
  const capabilities = { text: true, image: false };
  let prepared: Prepared | undefined;

  /** Read again for every use: a model that was removed, or whose key was replaced, is seen at once. */
  async function load(): Promise<Target> {
    const target = await targetOf(context.provider.id);
    if (!target || target.model !== context.model || target.protocol !== context.protocol) throw new AdapterError('route_unavailable', true);
    capabilities.image = target.image;
    return target;
  }

  return {
    protocol: context.protocol,
    capabilities,
    async prepare() {
      const target = await load();
      prepared = {
        provider: target.name,
        model: target.model,
        fingerprint: target.fingerprint,
        maxCostMicros: (input) => upperMicros(target, checkAsk(input, target.image)),
      };
      return prepared;
    },
    async decide(input: DecisionInput, { signal, maxCostMicros }: { signal: AbortSignal; maxCostMicros?: number }): Promise<RawAnswer> {
      // With no validation this is a model being tried: it only ever gets a made-up item whose cost was reserved first
      const trying = context.validation === undefined;
      if (trying && (!prepared || input.subjectRef !== 'probe' || input.fingerprint !== 'probe' || !maxCostMicros)) throw new AdapterError('probe_not_reserved', false);
      const target = await load();
      const verified = trying ? prepared?.fingerprint === target.fingerprint : verifiedProviderRoute(context.validation, target.fingerprint, context.fallback);
      if (!verified) throw new AdapterError('route_changed', true);
      const body = JSON.stringify(requestBody(target, checkAsk(input, target.image)));
      if (signal.aborted) throw new AdapterError('timeout', true);
      // The address is the company's own, or the one a super admin typed for their server; redirects are never followed
      const response = await fetch(target.url, {
        method: 'POST', signal, redirect: 'error', cache: 'no-store',
        headers: { Authorization: 'Bearer ' + target.key, 'Content-Type': 'application/json' },
        body,
      }).catch(() => {
        throw new AdapterError(signal.aborted ? 'timeout' : 'network_error', true);
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new AdapterError('provider_http_' + response.status, true);
      }
      let payload: unknown;
      try {
        payload = JSON.parse(await boundedText(response));
      } catch {
        throw new AdapterError('bad_schema', true);
      }
      const reply = readReply(target, payload);
      if (!reply.ok) throw new AdapterError('bad_schema', true);
      // Only the names we asked for are ever written down: what the company says it is stays out of the log
      const observed = { provider: target.name, model: reply.same ? target.model : 'unknown', usage: reply.usage };
      if (!reply.same) throw new AdapterError('route_mismatch', true, observed);
      if (maxCostMicros !== undefined && reply.usage.costMicros !== null && reply.usage.costMicros > maxCostMicros) throw new AdapterError('charge_outside_ceiling', false, observed);
      const answer = checkBody(target.protocol, input.slot, reply, (context.calibration ?? null) as CheckCalibration | null);
      if (!answer) throw new AdapterError('bad_schema', true, observed);
      return { ...observed, body: answer };
    },
  };
}

export function registerProviderAdapters(): void {
  for (const protocol of PROTOCOLS) registerAdapter(protocol, providerAdapter);
}
