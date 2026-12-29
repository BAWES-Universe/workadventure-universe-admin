import { createHash } from 'node:crypto';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { decryptApiKey } from '@/lib/encryption';
import { effectiveServer, type ServerRow } from '@/lib/app-connections';
import { selectionForBrick } from '@/lib/app-selection';
import { addressAccess, assertApprovedAddress, readAddressApproval } from './address-consent';
import { ensureFreshOAuthConfig } from './oauth-refresh';
import { headerProblem } from './header-text';
import { pinnedFetch } from './outbound-guard';
import { readBodyWithLimit } from './test-result';
import { MAX_STREAM_BYTES, MCP_REQUEST_TIMEOUT_MS } from './request-timeout';

export const linkInput = z.object({
  botId: z.string().min(1), serverId: z.string().min(1), authRevision: z.string().min(1),
  callId: z.string().trim().min(1).max(200).optional(),
  requesterKey: z.string().max(400).optional(), forOwner: z.boolean().optional(),
  sessionId: z.string().regex(/^[\x21-\x7e]+$/).max(500).optional(),
  message: z.object({ jsonrpc:z.literal('2.0'), method:z.enum(['initialize','notifications/initialized','tools/list','tools/call']),
    id:z.union([z.string(),z.number().int()]).optional(), params:z.record(z.string(),z.unknown()).optional() }).strict(),
}).strict();

type Tool = { name:string; confirmedAt:Date|null; heading:string|null; fingerprint:string };
type Row = ServerRow & { tools?: Tool[] };
const digest = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const target = (row: ServerRow) => row.connectionId ? { connectionId:row.connectionId } : { serverId:row.id };
export const usesOrbit = (row: ServerRow) => !row.connectionId ||
  (row.connection?.kind === 'mcp' && ['listed','link'].includes(row.connection.source));

export function readableTools(tools: Tool[], unchecked: boolean) {
  return unchecked ? [] : tools.filter(t => t.confirmedAt && t.heading === 'looksUp' && t.fingerprint).map(t => t.name);
}

export async function orbitPolicy(row: Row) {
  if (!usesOrbit(row)) return {};
  const binding = await readAddressApproval(target(row));
  // Confirming or refreshing a tool changes policyRevision, not the account.
  // Fingerprints use this revision, so it must survive a policy-only change.
  const authRevision = digest([row.id, row.connectionId, row.connection?.signInGeneration ?? row.signInGeneration,
    row.authType, binding?.id ?? null]);
  const lookOnly = binding ? addressAccess(binding,effectiveServer(row)) : 'universe';
  return { orbitLink:true, authRevision, lookOnly, readTools: readableTools(row.tools ?? [], row.legacyText || row.lookUpSetting === 'off') };
}

export async function policyFor(botId: string, serverId: string) {
  const row = await prisma.botMcpServer.findFirst({ where: { botId,id:serverId }, include:{connection:true,tools:true} });
  return row ? orbitPolicy(effectiveServer(row)) : {};
}

async function ownHeaders(row: Row, session?: string) {
  const extra = row.headers && typeof row.headers === 'object' && !Array.isArray(row.headers) ? row.headers : {};
  const headers: Record<string,string> = { 'Content-Type':'application/json', Accept:'application/json, text/event-stream' };
  for (const [k,v] of Object.entries(extra)) {
    if (typeof v !== 'string' || /^(?:host|cookie|authorization|x-api-key|connection|content-length|transfer-encoding|mcp-session-id|proxy-.*)$/i.test(k)) throw new Error('Check App headers');
    headers[k] = v;
  }
  let value: string | null | undefined;
  if (row.authType === 'oauth') {
    const fresh = await ensureFreshOAuthConfig({ serverId:row.id, connectionId:row.connectionId, authConfig:row.authConfig, serverUrl:row.serverUrl });
    if (fresh.status !== 'fresh' && fresh.status !== 'refreshed') throw new Error('Connect again');
    value = fresh.config?.accessToken;
  } else if (row.authType === 'bearer' || row.authType === 'api-key') {
    if (row.authConfig) value = decryptApiKey(row.authConfig);
  } else if (row.authType !== 'none') throw new Error('Check App access');
  if (row.authType !== 'none' && !value) throw new Error('Connect again');
  if (headerProblem({authType:row.authType, authValue:value, headers:extra})) throw new Error('Check App headers');
  if (value) {
    if (row.authType === 'api-key') headers['X-API-Key'] = value;
    else headers.Authorization = 'Bearer ' + value;
  }
  if (session) headers['Mcp-Session-Id'] = session;
  return {headers, secrets:[value,...Object.values(extra)].filter((s):s is string => typeof s === 'string' && s.length > 0)};
}

export async function forwardOwnLink(input: z.infer<typeof linkInput>) {
  const { botId,serverId,message,callId } = input;
  const grant = await prisma.botMcpServer.findFirst({ where:{ id:serverId,botId,enabled:true,bot:{ deletedAt:null } },
    include:{ connection:true,tools:true,bot:{ select:{ roomId:true } } } });
  if (!grant || !usesOrbit(grant)) return null;
  const row = effectiveServer(grant);
  const policy = await orbitPolicy(row);
  if (!policy.authRevision || input.authRevision !== policy.authRevision) return null;
  const tool = message.params?.name;
  const execution = message.method === 'tools/call';
  if (grant.bot.roomId === null) {
    const selected = await selectionForBrick(botId);
    // An App that once gave no answer is still looked at: that is how it is seen working again. Nothing is run on it meanwhile.
    if (!selected?.routes.some(r => r.serverId === serverId && r.selected && (!r.failure || (!execution && r.failure === 'offline')))) return null;
  }
  if (execution && (!callId || typeof tool !== 'string' || message.id === undefined
      || (policy.lookOnly !== 'off' && !policy.readTools?.includes(tool)))) return null;
  const approved = await assertApprovedAddress(target(row),row);
  const {headers,secrets} = await ownHeaders(row,input.sessionId);
  if (execution) {
    // An admitted call can be dispatched only once. Reserve the dispatch
    // before I/O. Delivery of reports uses the existing independent path.
    const allowed = await prisma.$transaction(async tx => {
      const eventId = 'app:' + botId + ':' + callId;
      const event = await tx.meterEvent.findUnique({where:{eventId}});
      const facts = event?.detail as { serverId?:string; connectionId?:string|null; tool?:string } | null;
      if (event?.route !== 'own-app' || event.botId !== botId || facts?.serverId !== serverId
        || facts.connectionId !== row.connectionId || facts.tool !== tool) return false;
      if (await tx.appUseOutcome.findUnique({where:{eventId}})) return false;
      const current = await tx.botMcpServer.findUnique({where:{id:serverId}});
      if (!current?.enabled || current.connectionId !== row.connectionId || current.policyRevision !== row.policyRevision) return false;
      const claim = await tx.appSetting.createMany({data:[{key:'apps.dispatch.' + digest([eventId]), value:{ at:new Date().toISOString() }}],skipDuplicates:true});
      return claim.count === 1;
    });
    if (!allowed) return null;
  }
  const response = await pinnedFetch(approved.resource,{ method:'POST',headers,body:JSON.stringify(message),signal:AbortSignal.timeout(MCP_REQUEST_TIMEOUT_MS) });
  if (response.status >= 300 && response.status < 400) throw new Error('Check the connection again');
  const body = await readBodyWithLimit(response,MAX_STREAM_BYTES + 1);
  const sessionId = response.headers.get('mcp-session-id');
  const contentType = response.headers.get('content-type')?.split(';')[0] ?? null;
  if (Buffer.byteLength(body) > MAX_STREAM_BYTES || secrets.some(secret => body.includes(secret) || sessionId?.includes(secret) || contentType?.includes(secret))) throw new Error('Incomplete App reply');
  return { status:response.status,contentType,body,sessionId };
}
