import { prisma } from '@/lib/db';
import { AdapterError, getAdapter, type SetupField } from '@/lib/app-adapter';
import { changeReadyMadeApps, forgetOverrides, readOverrides } from '@/lib/app-adapter/settings';
import { markAsksReady } from '@/lib/provider-apps/asks';
import { providerDetail } from '@/lib/provider-apps/detail';
import { resolveApp } from '@/lib/provider-apps/resolve';
import { reportFailure } from '@/lib/report-failure';

/**
 * A super admin's one-time sign-in setup for an App that has no managed sign-in (an App whose developer page gives a client id and a
 * client secret). The secret is typed once, goes to the provider and nowhere else: it is never saved, returned, logged or put in the audit.
 * What Orbit keeps is only the id of the provider's setup (in the `ready-made-apps` setting) and who did it and when.
 */

export class SetupError extends Error {
  constructor(readonly code: 'not_found' | 'not_possible' | 'invalid' | 'refused' | 'not_working' | 'off' | 'unavailable') {
    super(code);
  }
}

export interface SetupInfo {
  key: string;
  name: string;
  /** The address to register at the App's developer page: the provider's own, read from the provider, never an Orbit address. Null when the provider does not say. */
  callbackUrl: string | null;
  /** The App can be set up here (it signs in with OAuth 2). */
  canSetUp: boolean;
  /** More the provider asks for to make the setup (rare): typed by name beside the client ID and secret. */
  extraFields: SetupField[];
  /** A setup of a super admin's own is already in place. */
  done: boolean;
  guideUrl: string | null;
}

export async function setupInfo(key: string): Promise<SetupInfo | null> {
  const app = await resolveApp(key);
  if (!app) return null;
  const detail = await providerDetail(key);
  return {
    key,
    name: app.name,
    callbackUrl: detail?.oauthCallbackUrl ?? null,
    canSetUp: app.baseConnect !== 'none' && !!detail?.canSetUpOAuth,
    extraFields: detail?.setupFields ?? [],
    done: app.authConfigId !== null,
    guideUrl: detail?.guideUrl ?? null,
  };
}

const FIELD_MAX = 1_000;

/** Writes who did what to which App. Never the secret, and a failure to write it never hides what was done. */
export async function auditSetup(appKey: string, userId: string, action: 'setup_saved' | 'setup_failed' | 'setup_changed'): Promise<void> {
  try {
    await prisma.appSetupAudit.create({ data: { appKey, userId, action } });
  } catch (error) {
    console.error('[AppSetup] Could not write the audit line:', error instanceof Error ? error.message : 'unknown');
    reportFailure('lib/provider-apps/setup', '[AppSetup] Could not write the audit line', error);
  }
}

/**
 * Marks everyone who asked as ready. The setup is saved by now, so a failure here never undoes or hides it: the answer says the asks are
 * still waiting, and they are marked ready the next time the super admin's list of asks is read (lib/provider-apps/asks.ts, `askedReport`),
 * from the setup that is there, without making another one.
 */
async function tellAskers(key: string): Promise<{ readyFor: number; readyPending?: true }> {
  try {
    return { readyFor: await markAsksReady(key) };
  } catch (error) {
    console.error('[AppSetup] The setup is saved, but the people who asked could not be marked ready yet:', error instanceof Error ? error.message : 'unknown');
    reportFailure('lib/provider-apps/setup', '[AppSetup] The setup is saved, but the people who asked could not be marked rea…', error);
    return { readyFor: 0, readyPending: true };
  }
}

/**
 * "Save and test": makes the sign-in setup at the provider from the client id and secret, checks the provider has it on, saves only its id,
 * writes the audit line, and marks everyone who asked for the App as ready. A setup that does not work is removed again and nothing is saved.
 */
export async function saveSetup(input: { key: string; clientId: unknown; clientSecret: unknown; extra?: unknown; userId: string }): Promise<{ readyFor: number; readyPending?: true }> {
  const adapter = getAdapter();
  if (!adapter?.makeOAuthConfig || !adapter.authConfigIsOn) throw new SetupError('off');
  const clientId = typeof input.clientId === 'string' ? input.clientId.trim() : '';
  const clientSecret = typeof input.clientSecret === 'string' ? input.clientSecret.trim() : '';
  if (!clientId || !clientSecret || clientId.length > FIELD_MAX || clientSecret.length > FIELD_MAX) throw new SetupError('invalid');
  const app = await resolveApp(input.key);
  if (!app) throw new SetupError('not_found');
  // An App that needs no sign-in has nothing to set up
  if (app.baseConnect === 'none') throw new SetupError('not_possible');
  const detail = await providerDetail(input.key);
  if (!detail) throw new SetupError('unavailable');
  if (!detail.canSetUpOAuth) throw new SetupError('not_possible');
  // Each thing the provider also requires, by its name, filled in; a name the provider did not ask for is refused
  const given = input.extra && typeof input.extra === 'object' && !Array.isArray(input.extra) ? (input.extra as Record<string, unknown>) : {};
  const extra: Record<string, string> = {};
  for (const field of detail.setupFields) {
    const value = typeof given[field.name] === 'string' ? (given[field.name] as string).trim() : '';
    if (!value || value.length > FIELD_MAX) throw new SetupError('invalid');
    extra[field.name] = value;
  }
  if (Object.keys(given).some((name) => !detail.setupFields.some((field) => field.name === name))) throw new SetupError('invalid');

  // What the setting held when this was asked for, read from the database now (what is kept in memory can be a few seconds old, and another
  // Orbit server may have saved since); read again under the lock, once any other save of this App has finished
  forgetOverrides();
  const heldBefore = (await readOverrides()).get(input.key)?.authConfigId ?? null;
  // One save at a time for one App (a lock held for the transaction, which is long enough for the provider's answers): two taps of "Save and
  // test" at once would each make a setup at the provider, and the one saved over would stay there with its client secret.
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`app-setup:${input.key}`}, 0))`;
      forgetOverrides();
      const heldNow = (await readOverrides()).get(input.key)?.authConfigId ?? null;
      let authConfigId: string;
      try {
        authConfigId = (await adapter.makeOAuthConfig!({ toolkit: input.key, clientId, clientSecret, extra })).authConfigId;
      } catch (error) {
        await auditSetup(input.key, input.userId, 'setup_failed');
        // The provider could not do it just now (busy, too many requests, payment needed on Orbit's side, no answer) is not the secret being turned down
        const status = error instanceof AdapterError ? error.status : undefined;
        throw new SetupError(status === undefined || status === 402 || status === 408 || status === 429 || status >= 500 ? 'unavailable' : 'refused');
      }
      let working = false;
      try {
        working = await adapter.authConfigIsOn!(authConfigId);
      } catch {
        working = false;
      }
      if (!working) {
        await adapter.dropAuthConfig?.(authConfigId);
        await auditSetup(input.key, input.userId, 'setup_failed');
        throw new SetupError('not_working');
      }
      // Another save of this App finished while this one waited: that one stands. This setup is not the saved one, so it is removed again (it
      // holds the client secret and nothing uses it).
      if (heldNow !== heldBefore && heldNow !== null) {
        console.error(`[AppSetup] Another save of ${input.key} finished first and stands: this setup is removed again`);
        await adapter.dropAuthConfig?.(authConfigId);
        return await tellAskers(input.key);
      }
      // Only the write is guarded: once it has committed, the setup is the App's, and nothing after it may remove it at the provider
      try {
        await changeReadyMadeApps({ apps: { [input.key]: { authConfigId } } }, input.userId);
      } catch (error) {
        // An answer of "failed" does not prove nothing was committed (a commit can time out after it went through): the setting is looked at
        // again, and a setup it names is the App's now, whatever the answer said. Only a setup it does not name is removed.
        forgetOverrides();
        const stored = await readOverrides().then((all) => all.get(input.key)?.authConfigId ?? null, () => undefined);
        if (stored !== authConfigId) {
          // Not read back (undefined) is not proof either way: the config is kept, never removed on a guess
          if (stored !== undefined) await adapter.dropAuthConfig?.(authConfigId);
          await auditSetup(input.key, input.userId, 'setup_failed');
          throw error;
        }
      }
      // A deliberate change of a setup already in place: the earlier setup is NOT removed at the provider. People's connections to this App were
      // made through it, and Orbit does not record which setup a connection used (app_connections holds only the provider's account id), so none can
      // be shown to be unused. It is written as a change, not a first save.
      await auditSetup(input.key, input.userId, heldNow !== null && heldNow !== authConfigId ? 'setup_changed' : 'setup_saved');
      return await tellAskers(input.key);
    },
    { maxWait: 15_000, timeout: 120_000 },
  );
}
