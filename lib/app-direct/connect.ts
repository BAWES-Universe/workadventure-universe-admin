import { domainToUnicode } from 'node:url';
import type { AppConnection, Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { getBrickLimits } from '@/lib/bot-limits';
import { decryptApiKey, encryptApiKey } from '@/lib/encryption';
import { catalogDefinition } from '@/lib/app-direct/catalog';
import { getDomain } from 'tldts';
import { finishConnectionNotices } from '@/lib/tool-signin';
import { definitionSchema, hashDefinition, hashFormDefinition, isCheckRefusal, isNoAnswerAboutTheKey, keyMode, normalizeOrigin, type Definition } from '@/lib/app-direct/definition';
import { GuardError, guardedRequest, type GuardDeps } from '@/lib/app-direct/guard';
import { buildRequest, RequestError } from '@/lib/app-direct/request';
import { lastFour, scrubSecret } from '@/lib/app-direct/scrub';
import { grantKeyAppToBricks } from '@/lib/app-direct/grants';

/**
 * Connecting a key app (game #2044): the safe form's two halves. A request is opened for ONE person, ONE service definition and
 * ONE moment (it ends after "How long the safe form stays open" and after a number of tries, both Limits settings). The key is
 * typed into the form, goes straight here, is checked with the definition's own non-changing request, and is stored encrypted.
 * It is never read back, never logged, never copied to a Brick's row, and never sent anywhere but the origin the form showed.
 *
 * Nobody reviews a connection. The owner decides; the code bounds what the key can do after (the origin, the operations).
 */

export class KeyFormError extends Error {
  constructor(
    readonly status: number,
    readonly code: 'not_found' | 'expired' | 'used' | 'too_many' | 'check_in_progress' | 'invalid_key' | 'rejected' | 'unreachable' | 'mode_change' | 'unknown_service' | 'invalid_definition' | 'not_yours',
    message: string,
    readonly extra?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export interface KeyFormView {
  id: string;
  /** `prefilled`: a service we ship, with its copy. `custom`: a draft a Brick made from the service's docs, which says where it came from. */
  mode: 'prefilled' | 'custom';
  name: string;
  short: string;
  /** The label of the one field: "Example key". */
  keyLabel: string;
  keyHint: string | null;
  helpUrl: string | null;
  /** Where the key will be sent: the host as written for browsers (ASCII), and as people read it when that differs (an internationalized name). */
  host: string;
  hostReadable: string | null;
  /** Custom only: the site the setup was read from. */
  source: string | null;
  /** Custom only: true when that site and the destination are different sites. A match is never shown as a trust badge. */
  differentSite: boolean;
  /** What the form will do to prove the key ("Looks up one payment"), or null when nothing is checked. */
  check: string | null;
  /**
   * A setup a Brick wrote with a check of its own: the exact request the form would send to prove the key, shown so the owner can choose to send it.
   * It is sent only when the owner taps for it (`submitKey` with `checkNow`); Save alone sends nothing. Built by the form from the setup's data, never
   * the Brick's own description of it, and it never holds the key (a placeholder stands where the key goes). Null for a shipped service (always checked) and for a setup with no check.
   */
  tapCheck: { method: string; url: string; keyIn: { in: 'header' | 'query'; name: string }; headers: { name: string; value: string }[]; body: string | null } | null;
  /**
   * Set when the service can take a payment for a page: where buyers are sent to pay, and the answers of the service that count as
   * paid. Shown for every setup, shipped or a Brick's draft, because confirming the form is what lets pages of this person take payments.
   */
  payments: { checkoutHosts: string[]; paidWhen: string[]; testAndLive: boolean } | null;
  /** When it replaces the key of an app the person already has: how that one ends, and its mode. */
  replacing: { keyLast4: string | null; mode: string | null } | null;
  triesLeft: number;
  /** A check of a key is under way and takes the last room: a second key is refused until it ends, which is a wait ("A check is in progress"), not "Too many tries". */
  checkInProgress: boolean;
  expiresAt: Date;
}

const PLAIN_KEY = /^[\x21-\x7e]{8,500}$/;

/** Is this something the form can take as a key: 8 to 500 visible characters, no spaces or line breaks. Never says what is wrong with it. */
export const looksLikeAKey = (value: unknown): value is string => typeof value === 'string' && PLAIN_KEY.test(value);

/** A draft the Brick made from a service's docs, as data: forced to be a custom service whose every operation is unverified. */
export function parseDraft(raw: unknown): Definition {
  const object = raw && typeof raw === 'object' ? { ...(raw as Record<string, unknown>) } : {};
  object.service = 'custom';
  if (Array.isArray(object.operations)) object.operations = object.operations.map((operation) => (operation && typeof operation === 'object' ? { ...(operation as object), verified: false } : operation));
  const parsed = definitionSchema.safeParse(object);
  if (!parsed.success) throw new KeyFormError(400, 'invalid_definition', 'The setup is not valid', { issues: parsed.error.issues.slice(0, 5).map((issue) => `${issue.path.join('.')}: ${issue.message}`) });
  refuseReservedPlacement(parsed.data);
  return parsed.data;
}

/**
 * The transport sets some headers itself (and drops what a request says for them), so a key placed there would never be sent: such a setup is refused, so what the form shows
 * and what is sent agree. It is read for a setup a Brick wrote wherever one is opened or used (a draft, a replacement of a stored one, a save), so a setup stored before this rule
 * existed cannot be saved without a check and then never send its key.
 */
function refuseReservedPlacement(definition: Definition): void {
  if (definition.service === 'custom' && definition.placement.in === 'header' && TRANSPORT_HEADERS.includes(definition.placement.name.toLowerCase())) {
    throw new KeyFormError(400, 'invalid_definition', 'The setup is not valid', { issues: ['placement.name: The transport sets this header, so it cannot carry the key'] });
  }
}

/**
 * A "where do I find it" link a Brick wrote is shown for its setup only when it is a secure link on the site the key is sent to: a link elsewhere
 * is the Brick's word, and the person reading the form takes it for the form's own. "Site" is the registrable domain from the public suffix list
 * with its private part (github.io, s3.amazonaws.com, blogspot.com, ...), so one tenant of a shared host is never the site of another.
 */
function helpLinkOnTheSite(helpUrl: string | undefined, host: string): string | null {
  if (!helpUrl || !host) return null;
  try {
    const url = new URL(helpUrl);
    const there = url.hostname.toLowerCase();
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    if (there === host) return helpUrl;
    const site = getDomain(host, { allowPrivateDomains: true });
    return site && getDomain(there, { allowPrivateDomains: true }) === site ? helpUrl : null;
  } catch {
    return null;
  }
}

export interface OpenKeyForm {
  ownerId: string;
  /** A service from the shipped list... */
  service?: string;
  /** ...or a draft a Brick made (with the address of the docs it read), or the app whose key is being replaced. */
  draft?: unknown;
  source?: string | null;
  botId?: string | null;
  connectionId?: string | null;
}

/** A person's open key forms for a Brick go with them when they hand it on: a form is this file's record. */
export async function forgetKeyForms(tx: Prisma.TransactionClient, botId: string, ownerId: string): Promise<void> {
  await tx.appKeyRequest.deleteMany({ where: { botId, ownerId } });
}

/** Opens a safe form. For a service the person already has, it replaces that app's key. */
export async function openKeyForm(input: OpenKeyForm): Promise<{ id: string; replacing: boolean }> {
  let definition: Definition;
  let connectionId = input.connectionId ?? null;
  let source: string | null = null;
  if (connectionId) {
    const existing = await prisma.appConnection.findFirst({ where: { id: connectionId, ownerId: input.ownerId, kind: 'direct' } });
    // Someone else's app looks exactly like one that does not exist
    if (!existing || !existing.definition) throw new KeyFormError(404, 'not_found', 'App not found');
    definition = definitionSchema.parse(existing.definition);
    const fresh = definition.service === 'custom' ? null : catalogDefinition(definition.service);
    if (fresh) definition = fresh;
    refuseReservedPlacement(definition);
  } else if (input.service) {
    const shipped = catalogDefinition(input.service);
    if (!shipped) throw new KeyFormError(404, 'unknown_service', 'App not found');
    definition = shipped;
    const have = await findExisting(input.ownerId, definition);
    connectionId = have?.id ?? null;
  } else if (input.draft !== undefined) {
    definition = parseDraft(input.draft);
    source = input.source ? input.source.slice(0, 255) : null;
    const have = await findExisting(input.ownerId, definition);
    connectionId = have?.id ?? null;
  } else {
    throw new KeyFormError(400, 'unknown_service', 'Say which app');
  }
  const limits = await getBrickLimits();
  const row = await prisma.appKeyRequest.create({
    data: {
      ownerId: input.ownerId,
      botId: input.botId ?? null,
      connectionId,
      definition: definition as object,
      definitionHash: hashFormDefinition(definition),
      source,
      expiresAt: new Date(Date.now() + limits.keyFormMinutes * 60_000),
    },
  });
  return { id: row.id, replacing: connectionId !== null };
}

/** How a shipped key service is kept in `catalogKey`: apart from the super admin's list of app links, which never has a key like this. */
const directKey = (service: string): string => `direct:${service}`;

/** The person's own key app for this service (a shipped one by its key, a custom one by its origin), or null. */
async function findExisting(ownerId: string, definition: Definition, db: Pick<typeof prisma, 'appConnection'> = prisma): Promise<AppConnection | null> {
  if (definition.service !== 'custom') return db.appConnection.findFirst({ where: { ownerId, kind: 'direct', catalogKey: directKey(definition.service) } });
  return db.appConnection.findFirst({ where: { ownerId, kind: 'direct', catalogKey: null, serverUrl: definition.origin } });
}

function readDefinition(row: { definition: unknown; definitionHash: string }): Definition {
  const parsed = definitionSchema.safeParse(row.definition);
  // A form of a setup a Brick wrote carries its own hash (`hashFormDefinition`), and only that one is read: a form opened before it existed (which a version that
  // still runs a check on Save could take, and which this version would show without that check) is no longer valid, so what is shown and what Save does are
  // never from two versions. The owner opens the form again
  if (!parsed.success || hashFormDefinition(parsed.data) !== row.definitionHash) throw new KeyFormError(410, 'expired', 'This form is no longer valid');
  refuseReservedPlacement(parsed.data);
  return parsed.data;
}

/** A reserved try lapses this long after the longest a call can take (the form's call limit), if it was never released. */
const RESERVATION_GRACE_SECONDS = 30;

/**
 * The tries a form has used. A try reserved for a call whose outcome was never written (the database failed at that moment, or the
 * process stopped) is used once it lapses: nobody can tell whether the service refused the key, so it is counted, never given back.
 * That is kept in the row itself, so every instance sees it and a restart loses nothing; a failed write can never give a key a free guess.
 * The worst case is one try lost for a call that the service did not refuse AND whose write failed.
 */
function usedTries(row: { tries: number; reservedTries: number; reservedAt: Date | null }, cutoff: Date): number {
  return row.tries + (row.reservedTries > 0 && (!row.reservedAt || row.reservedAt <= cutoff) ? row.reservedTries : 0);
}
const lapseCutoff = (callSeconds: number) => new Date(Date.now() - (callSeconds + RESERVATION_GRACE_SECONDS) * 1000);

/**
 * A check of a key is under way and takes the last room: a second key sent now would be refused, but only until that check ends (it gives its try back unless the
 * service refuses the key). That is a wait, not "Too many tries": the form says "A check is in progress" for it.
 */
function checkIsRunning(row: { tries: number; reservedTries: number; reservedAt: Date | null }, keyTries: number, cutoff: Date): boolean {
  return row.reservedTries > 0 && !!row.reservedAt && row.reservedAt > cutoff && row.tries + row.reservedTries >= keyTries && row.tries < keyTries;
}

/** What the form shows. Only the person it was opened for can read it; anyone else gets "not found". */
export async function readKeyForm(requestId: string, ownerId: string): Promise<KeyFormView> {
  const row = await prisma.appKeyRequest.findFirst({ where: { id: requestId, ownerId } });
  if (!row) throw new KeyFormError(404, 'not_found', 'Form not found');
  if (row.usedAt) throw new KeyFormError(410, 'used', 'This form was already used');
  if (row.expiresAt.getTime() <= Date.now()) throw new KeyFormError(410, 'expired', 'This form has closed');
  const definition = readDefinition(row);
  const limits = await getBrickLimits();
  const origin = normalizeOrigin(definition.origin);
  const host = origin.ok ? origin.host : '';
  const readable = domainToUnicode(host);
  const custom = definition.service === 'custom';
  // A setup a Brick wrote from docs is not checked on Save unless the owner taps for it (see submitKey), so the form does not describe a check for it in the Brick's words:
  // it shows the exact request instead (`tapCheck`)
  const checkOperation = definition.check && !custom ? definition.operations.find((operation) => operation.id === definition.check?.operation) : null;
  const replacing = row.connectionId ? await prisma.appConnection.findFirst({ where: { id: row.connectionId, ownerId }, select: { keyLast4: true, keyMode: true } }) : null;
  return {
    id: row.id,
    mode: custom ? 'custom' : 'prefilled',
    name: definition.name,
    short: definition.short,
    keyLabel: `${definition.short} key`,
    // What a Brick wrote as a hint or a link is not the form's own word, so a setup a Brick wrote shows no hint, and a link only on the site the key goes to
    keyHint: custom ? null : (definition.keyHint ?? null),
    helpUrl: custom ? helpLinkOnTheSite(definition.helpUrl, host) : (definition.helpUrl ?? null),
    host,
    hostReadable: readable && readable !== host ? readable : null,
    // The address a Brick names as its source is the Brick's own words: nothing here records that the page was read, so it is not shown as fact.
    // The form shows where the key will be sent instead (the part the owner can rely on).
    source: null,
    differentSite: false,
    check: checkOperation ? checkOperation.label : null,
    tapCheck: custom ? tapCheckOf(definition) : null,
    // Where buyers pay and what counts as paid are the Brick's claim for a setup it wrote; the form does not state them as fact
    payments: definition.payment && !custom ? { checkoutHosts: definition.payment.checkoutHosts, paidWhen: definition.payment.lookup.successStates, testAndLive: !!definition.modes } : null,
    replacing: replacing ? { keyLast4: replacing.keyLast4, mode: replacing.keyMode } : null,
    triesLeft: Math.max(0, limits.keyTries - usedTries(row, lapseCutoff(limits.keyCallSeconds))),
    checkInProgress: checkIsRunning(row, limits.keyTries, lapseCutoff(limits.keyCallSeconds)),
    expiresAt: row.expiresAt,
  };
}

const KEY_STAND_IN = 'YOUR-KEY';
const TRANSPORT_HEADERS = ['host', 'content-length', 'transfer-encoding'];
const KEY_SHOWN = '‹your key›';

/** The exact request of a setup's own check, with a stand-in where the key goes; null when it has no check or the check cannot be built. */
function tapCheckOf(definition: Definition): KeyFormView['tapCheck'] {
  if (!definition.check) return null;
  try {
    const built = buildRequest(definition, definition.check.operation, definition.check.arguments, KEY_STAND_IN);
    const url = new URL(built.url);
    // Where the key goes is said as data (the form words it), and the key's stand-in is taken out of the address shown
    if (definition.placement.in === 'query') url.searchParams.delete(definition.placement.name);
    // Every header the request carries, as it is sent (the fixed ones too), with the key's own line saying how the key is written (never its value)
    const keyHeader = definition.placement.in === 'header' ? definition.placement.name.toLowerCase() : null;
    const scheme = definition.placement.in === 'header' ? definition.placement.scheme : 'none';
    const headers = Object.entries(built.headers).map(([name, value]) => ({
      name,
      value: name === keyHeader ? (scheme === 'Bearer' ? `Bearer ${KEY_SHOWN}` : scheme === 'Basic' ? `Basic ${KEY_SHOWN} (encoded)` : KEY_SHOWN) : value,
    }));
    return { method: built.method, url: url.toString(), keyIn: { in: definition.placement.in, name: definition.placement.name }, headers, body: built.body ?? null };
  } catch {
    return null;
  }
}

export interface KeyConnected {
  id: string;
  name: string;
  created: boolean;
}

/**
 * The key is typed. For a shipped service it is checked with the service's own tested look-up (never a charge or a send), then stored encrypted. For
 * a setup a Brick wrote nothing is sent on Save unless the owner taps for the check the form showed (`checkNow`): otherwise the key is stored as typed, and Save success says only that it was stored (a service that refuses it
 * is found on its first use, `runKeyApp`). Replacing is atomic: a shipped service's new key is checked first, and the old one stops being used in the
 * same step the new one starts. Switching between a test and a real key asks first (`mode_change`, sent again with `confirmChange`).
 */
export async function submitKey(input: { requestId: string; ownerId: string; key: unknown; confirmChange?: boolean; checkNow?: boolean }, deps: GuardDeps = {}): Promise<KeyConnected> {
  const row = await prisma.appKeyRequest.findFirst({ where: { id: input.requestId, ownerId: input.ownerId } });
  if (!row) throw new KeyFormError(404, 'not_found', 'Form not found');
  if (row.usedAt) throw new KeyFormError(410, 'used', 'This form was already used');
  if (row.expiresAt.getTime() <= Date.now()) throw new KeyFormError(410, 'expired', 'This form has closed');
  const limits = await getBrickLimits();
  if (usedTries(row, lapseCutoff(limits.keyCallSeconds)) >= limits.keyTries) throw new KeyFormError(429, 'too_many', 'Too many tries');
  // What is wrong with the key is never said: only that it is not one this form can take
  // A pasted key often carries a trailing space or line break; that is never part of it
  const typed = typeof input.key === 'string' ? input.key.trim() : input.key;
  if (!looksLikeAKey(typed)) throw new KeyFormError(400, 'invalid_key', 'That does not look like a key');
  const key = typed;
  const definition = readDefinition(row);
  const mode = keyMode(definition, key);

  // What the replaced key is (a test or a real one) is settled BEFORE anything is sent: a key whose kind cannot be told, for an app that told the two apart, is refused, and a switch between
  // a test key and a real one is asked, so confirming it never sends the check a second time. The same tests are made again under the lock below (that answer is the one that counts);
  // this read only spares the owner a request they have not agreed to
  const earlier = row.connectionId
    ? await prisma.appConnection.findFirst({ where: { id: row.connectionId, ownerId: input.ownerId, kind: 'direct' }, select: { keyMode: true } })
    : await findExisting(input.ownerId, definition);
  if (earlier?.keyMode && !mode) throw new KeyFormError(400, 'invalid_key', 'This key does not start like a test key or a real key for this app');
  if (earlier?.keyMode && mode && earlier.keyMode !== mode && !input.confirmChange) {
    throw new KeyFormError(409, 'mode_change', earlier.keyMode === 'test' ? 'This switches from a test key to a real one' : 'This switches from a real key to a test one', { from: earlier.keyMode, to: mode });
  }

  // Prove the key with the definition's own non-changing request. A key the service refuses costs a try.
  // Always for a shipped service, whose check we tested ourselves. A setup a Brick wrote describes its own check, so nothing is sent on Save for it unless the
  // owner taps for the check (`checkNow`), after the form showed the exact request (`tapCheck`): its operations still wait for the owner's confirmation before they run (policy.ts).
  if (definition.check && (definition.service !== 'custom' || input.checkNow === true)) {
    // A try is reserved BEFORE the service is asked, in one step that also holds the limit: keys sent at the same moment cannot all pass
    // a count that none of them has added to yet. It becomes a used try only when the service refuses the key, and is given back when it
    // does not. A reservation that is never released (the database failed at that moment, or the process stopped) is a try whose outcome
    // is unknown: once it lapses it is counted as used, in this same row, so it is never a free guess and every instance sees it.
    const now = new Date();
    const cutoff = lapseCutoff(limits.keyCallSeconds);
    // The run of reservations this one joined (`reserved_epoch`) comes back with it: when the reserved tries of a form lapse they are folded
    // into `tries` and the run moves on, so a call still in flight from the earlier run neither takes a try from the new run nor counts twice
    const reserved = await prisma.$queryRaw<{ epoch: number }[]>`
      UPDATE "app_key_requests"
      SET "reserved_epoch" = CASE WHEN "reserved_at" > ${cutoff} THEN "reserved_epoch" ELSE "reserved_epoch" + 1 END,
          "tries" = CASE WHEN "reserved_at" > ${cutoff} THEN "tries" ELSE "tries" + "reserved_tries" END,
          "reserved_tries" = CASE WHEN "reserved_at" > ${cutoff} THEN "reserved_tries" + 1 ELSE 1 END, "reserved_at" = ${now}
      WHERE "id" = ${row.id} AND "used_at" IS NULL
        AND "tries" + "reserved_tries" < ${limits.keyTries}
      RETURNING "reserved_epoch" AS epoch`;
    if (reserved.length !== 1) {
      // Refused for the room a check under way holds (it may give it back) or because the form really has no tries left: the person is told which
      const now_ = await prisma.appKeyRequest.findUnique({ where: { id: row.id }, select: { tries: true, reservedTries: true, reservedAt: true, usedAt: true } });
      if (now_ && !now_.usedAt && checkIsRunning(now_, limits.keyTries, cutoff)) throw new KeyFormError(429, 'check_in_progress', 'A check is in progress');
      throw new KeyFormError(429, 'too_many', 'Too many tries');
    }
    const epoch = reserved[0].epoch;
    const release = async (refused: boolean) => {
      try {
        // Only a call of the run now held releases or counts anything: a call from an earlier run was already counted as used when it lapsed
        await prisma.$executeRaw`
          UPDATE "app_key_requests"
          SET "reserved_tries" = CASE WHEN "reserved_epoch" = ${epoch} THEN GREATEST("reserved_tries" - 1, 0) ELSE "reserved_tries" END,
              "tries" = "tries" + (CASE WHEN "reserved_epoch" = ${epoch} THEN ${refused ? 1 : 0}::int ELSE 0 END)
          WHERE "id" = ${row.id}`;
      } catch (error) {
        // Nothing is kept in memory: the reservation stays in the row and counts as used once it lapses
        console.error('[AppDirect] Could not release a form try:', error instanceof Error ? error.message : 'unknown');
      }
    };
    let status: number;
    try {
      const request = buildRequest(definition, definition.check.operation, definition.check.arguments, key);
      const answer = await guardedRequest({ ...request, timeoutMs: limits.keyCallSeconds * 1000, maxBytes: 4096 }, deps);
      // A redirect is never followed with a key; it is not an answer about the key either
      if (answer.redirected) throw new KeyFormError(502, 'unreachable', 'The service did not answer as expected');
      status = answer.status;
    } catch (error) {
      await release(false);
      if (error instanceof KeyFormError) throw error;
      if (error instanceof GuardError || error instanceof RequestError) throw new KeyFormError(502, 'unreachable', 'The service could not be reached');
      throw error;
    }
    // No answer about the key comes first: an outage or a busy service stores nothing and uses no try, so it can be tried again
    if (isNoAnswerAboutTheKey(status)) {
      await release(false);
      throw new KeyFormError(502, 'unreachable', 'The service could not be reached');
    }
    // The service refused it: that is what the try was for
    if (isCheckRefusal(definition.check, status)) {
      await release(true);
      throw new KeyFormError(422, 'rejected', "The service didn't accept this key");
    }
    await release(false);
  }

  const encrypted = encryptApiKey(key);
  const tail = lastFour(key);

  let replaced = false;
  const connected = await prisma.$transaction(async (tx) => {
    replaced = false;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`direct-key:${input.ownerId}:${definition.service}:${definition.origin}`}, 0))`;
    // One use of the form, whatever happens next: a second submit at the same moment finds it used
    const taken = await tx.appKeyRequest.updateMany({ where: { id: row.id, usedAt: null, expiresAt: { gt: new Date() } }, data: { usedAt: new Date() } });
    if (taken.count !== 1) throw new KeyFormError(410, 'used', 'This form was already used');
    const existing = row.connectionId
      ? await tx.appConnection.findFirst({ where: { id: row.connectionId, ownerId: input.ownerId, kind: 'direct' } })
      : await findExisting(input.ownerId, definition, tx);
    if (existing) {
      // An app that told a test key from a real one must keep being able to: a replacement it cannot tell would quietly stop its payments
      if (existing.keyMode && !mode) throw new KeyFormError(400, 'invalid_key', 'This key does not start like a test key or a real key for this app');
      if (existing.keyMode && mode && existing.keyMode !== mode && !input.confirmChange) {
        // Nothing is changed and the form stays open for the answer: the use above is undone by the throw
        throw new KeyFormError(409, 'mode_change', existing.keyMode === 'test' ? 'This switches from a test key to a real one' : 'This switches from a real key to a test one', { from: existing.keyMode, to: mode });
      }
      const updated = await tx.appConnection.update({
        where: { id: existing.id },
        data: {
          name: definition.name,
          serverUrl: definition.origin,
          definition: definition as object,
          definitionHash: hashDefinition(definition),
          keyCipher: encrypted,
          keyLast4: tail,
          keyMode: mode,
          keyVersion: { increment: 1 },
          // A new key ends "Key stopped working" for every Brick at once, so that it is offered again and can be used. A setup a Brick wrote is not tried on
          // Save: a key its service refuses on first use marks the App again, as a shipped one does
          signInLostAt: null,
          signInLostStatus: null,
          noAnswerAt: null,
          // The cards of a stopped key are finished below, for every replacement: a refusal that was written after this was read (a call made with the old key)
          // may have made one, and what was read before the update says nothing about it
          noticesPendingAt: new Date(),
          reconnectedAt: new Date(),
          // The new key has not worked yet: what the old one did says nothing about it
          lastWorkedAt: null,
        },
      });
      replaced = true;
      return { id: updated.id, name: updated.name, created: false };
    }
    const created = await tx.appConnection.create({
      data: {
        ownerId: input.ownerId,
        connectedById: input.ownerId,
        name: definition.name,
        serverUrl: definition.origin,
        authType: 'none',
        source: 'direct',
        kind: 'direct',
        catalogKey: definition.service === 'custom' ? null : directKey(definition.service),
        definition: definition as object,
        definitionHash: hashDefinition(definition),
        keyCipher: encrypted,
        keyLast4: tail,
        keyMode: mode,
      },
    });
    return { id: created.id, name: created.name, created: true };
  }, { maxWait: 10_000, timeout: 30_000 });
  // Available to all the owner's Bricks as soon as it is connected (default access); a replaced key changes nobody's grants
  if (connected.created) await grantKeyAppToBricks(input.ownerId, { id: connected.id, name: connected.name });
  // A new key ends "Key stopped working": the cards of every Brick that uses the App follow. One that cannot be finished now is finished by the next report
  if (replaced) await finishConnectionNotices(connected.id).catch(() => undefined);
  return connected;
}

/** The key of a key app, for the call route only. Throws for anything that is not a key app; never logged, never returned to a person. */
export function readKey(connection: Pick<AppConnection, 'kind' | 'keyCipher'>): string {
  if (connection.kind !== 'direct' || !connection.keyCipher) throw new Error('Not a key app');
  return decryptApiKey(connection.keyCipher);
}

/** A message about a failure with any key taken out, for the rare place that has to write one down. */
export const safeMessage = (message: string, key: string): string => scrubSecret(message, key);
