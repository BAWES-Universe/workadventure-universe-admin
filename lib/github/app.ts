import crypto from 'crypto';
import { prisma } from '@/lib/db';
import { decryptApiKey, encryptApiKey } from '@/lib/encryption';
import { getOAuthCallbackBase } from '@/lib/oauth-callback';
import { reportFailure } from '@/lib/report-failure';

/**
 * Universe's own GitHub App (game #2041): the door every person signs in to GitHub through. It never acts on its own: a Brick
 * uses the person's own sign-in (a user access token), so everything it does on GitHub is the person's, limited to what they may
 * do and to the places they installed the app on. Nothing here is a setting a person sees.
 *
 * Made once by a super admin pressing Create on GitHub's own page (GET /api/admin/github-app/create sends GitHub the filled-in
 * form, and /api/admin/github-app/created keeps what GitHub gives back). Until then GitHub keeps going through the ready-made apps.
 */

export const GITHUB_WEB = 'https://github.com';
export const GITHUB_API = 'https://api.github.com';
/** The GitHub organization the app is made under. */
export const GITHUB_APP_ORG = 'BAWES-Universe';
export const GITHUB_APP_NAME = 'BAWES Universe';

const SETTING_KEY = 'github-app';
/** Read again at most this often: a new app (or a new secret) is used within a minute on every server. */
const CACHE_MS = 60_000;

export interface GitHubApp {
  appId: number;
  slug: string;
  clientId: string;
  clientSecret: string;
  webhookSecret: string | null;
  /** The app's private key (PEM), for asking GitHub about the app itself (pending requests). */
  pem: string;
  htmlUrl: string;
}

/** What GitHub's conversion of the filled-in form answers (POST /app-manifests/{code}/conversions). */
export interface ManifestConversion {
  id: number;
  slug: string;
  client_id: string;
  client_secret: string;
  webhook_secret?: string | null;
  pem: string;
  html_url: string;
}

let cached: { at: number; app: GitHubApp | null } | null = null;
/** Counts every forgetting, so a read that began before one never writes its (older) answer over it. */
let forgotten = 0;

/** Forget the app read last (tests, right after it is saved, and when another server may have changed it). */
export function forgetGitHubApp(): void {
  forgotten += 1;
  cached = null;
}

/**
 * The app kept and its id, from ONE read of the store (never cached). The id is there whenever a row has one, also when the app's secrets cannot be
 * read (no app comes back then). Whoever needs both (the setup, to say which app it replaces) takes them from here, so they describe the same row:
 * two reads could see no app and then another setup's, and the setup would replace an app it never saw.
 */
export async function readGitHubApp(): Promise<{ app: GitHubApp | null; appId: number | null }> {
  let app: GitHubApp | null = null;
  const row = await prisma.appSetting.findUnique({ where: { key: SETTING_KEY } });
  const value = row?.value as { appId?: unknown; slug?: unknown; clientId?: unknown; htmlUrl?: unknown; secrets?: unknown } | undefined;
  try {
    if (value && typeof value.secrets === 'string' && typeof value.appId === 'number' && typeof value.slug === 'string' && typeof value.clientId === 'string') {
      const secrets = JSON.parse(decryptApiKey(value.secrets)) as { clientSecret?: unknown; webhookSecret?: unknown; pem?: unknown };
      if (typeof secrets.clientSecret === 'string' && typeof secrets.pem === 'string') {
        app = {
          appId: value.appId,
          slug: value.slug,
          clientId: value.clientId,
          clientSecret: secrets.clientSecret,
          webhookSecret: typeof secrets.webhookSecret === 'string' ? secrets.webhookSecret : null,
          pem: secrets.pem,
          htmlUrl: typeof value.htmlUrl === 'string' ? value.htmlUrl : `${GITHUB_WEB}/apps/${value.slug}`,
        };
      }
    }
  } catch (error) {
    console.error('[GitHubApp] Could not read the app:', error instanceof Error ? error.message : 'unknown');
    reportFailure('lib/github/app', '[GitHubApp] Could not read the app', error);
  }
  return { app, appId: typeof value?.appId === 'number' ? value.appId : null };
}

/** The app, or null while it has not been made. Never throws: an unreadable setting is no app (and is logged). */
export async function getGitHubApp(): Promise<GitHubApp | null> {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.app;
  const startedAt = forgotten;
  let app: GitHubApp | null = null;
  try {
    app = (await readGitHubApp()).app;
  } catch (error) {
    console.error('[GitHubApp] Could not read the app:', error instanceof Error ? error.message : 'unknown');
    reportFailure('lib/github/app', '[GitHubApp] Could not read the app (to use it)', error);
  }
  // Forgotten while this was being read: what was read may be older than what was saved, so it answers this call only
  if (forgotten === startedAt) cached = { at: Date.now(), app };
  return app;
}

/** The id of the app kept, also when its secrets cannot be read (then no app comes back, but a row with an id is there). */
export async function keptGitHubAppId(): Promise<number | null> {
  return (await readGitHubApp()).appId;
}

/**
 * Keeps what GitHub gave back for the app it made. The secrets are stored encrypted, never shown again. `replaces` is the app the
 * setup was started to replace (null: the first app): the save lands only while that is still the app kept, so an older setup
 * page finished later never replaces the app another one made (null comes back, and nothing is changed).
 */
export async function saveGitHubApp(conversion: ManifestConversion, userId: string | null, replaces: number | null): Promise<GitHubApp | null> {
  const secrets = encryptApiKey(JSON.stringify({ clientSecret: conversion.client_secret, webhookSecret: conversion.webhook_secret ?? null, pem: conversion.pem }));
  const value = { appId: conversion.id, slug: conversion.slug, clientId: conversion.client_id, htmlUrl: conversion.html_url, secrets, createdAt: new Date().toISOString() };
  let saved: boolean;
  if (replaces === null) {
    // The first app: made only when there is none yet (the key is unique, so two at once cannot both land)
    saved = await prisma.appSetting.create({ data: { key: SETTING_KEY, value, updatedById: userId } }).then(
      () => true,
      (error: unknown) => {
        if ((error as { code?: unknown })?.code === 'P2002') return false;
        throw error;
      },
    );
  } else {
    const written = await prisma.appSetting.updateMany({ where: { key: SETTING_KEY, value: { path: ['appId'], equals: replaces } }, data: { value, updatedById: userId } });
    saved = written.count === 1;
  }
  forgetGitHubApp();
  if (!saved) return null;
  return {
    appId: conversion.id,
    slug: conversion.slug,
    clientId: conversion.client_id,
    clientSecret: conversion.client_secret,
    webhookSecret: conversion.webhook_secret ?? null,
    pem: conversion.pem,
    htmlUrl: conversion.html_url,
  };
}

/** Orbit's own public address (ADMIN_API_URL), where GitHub sends people back. */
export function orbitBase(): string | null {
  return getOAuthCallbackBase();
}

export const GITHUB_CALLBACK_PATH = '/api/github/callback';
export const GITHUB_SETUP_PATH = '/api/github/installed';
export const GITHUB_CREATED_PATH = '/api/admin/github-app/created';
export const GITHUB_WEBHOOK_PATH = '/api/github/webhook';

/**
 * The form GitHub's "Create GitHub App" page is filled in with (a GitHub App manifest). The app asks for what a Brick needs to work
 * on code as its owner: read and write code, pull requests, issues, workflows and CI, and make repositories. It never acts alone:
 * these are the most it can do, and each person's sign-in is still limited to what that person may do.
 */
export function buildManifest(base: string) {
  return {
    name: GITHUB_APP_NAME,
    url: base,
    description: 'Lets your Bricks in Universe work on GitHub as you: code, pull requests, issues and CI.',
    public: true,
    redirect_url: `${base}${GITHUB_CREATED_PATH}`,
    callback_urls: [`${base}${GITHUB_CALLBACK_PATH}`],
    setup_url: `${base}${GITHUB_SETUP_PATH}`,
    setup_on_update: true,
    request_oauth_on_install: false,
    hook_attributes: { url: `${base}${GITHUB_WEBHOOK_PATH}`, active: true },
    default_permissions: {
      contents: 'write',
      pull_requests: 'write',
      issues: 'write',
      workflows: 'write',
      actions: 'write',
      administration: 'write',
      checks: 'read',
      statuses: 'read',
      metadata: 'read',
    },
    default_events: [],
  };
}

/** A short-lived token that speaks for the app itself (RS256, ten minutes at most), used only to read the app's pending requests. */
export function appJwt(app: Pick<GitHubApp, 'appId' | 'pem'>, nowMs = Date.now()): string {
  const now = Math.floor(nowMs / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  // Issued a minute in the past, so a clock a little ahead of GitHub's is not refused
  const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iat: now - 60, exp: now + 9 * 60, iss: String(app.appId) })}`;
  const signature = crypto.createSign('RSA-SHA256').update(unsigned).sign(app.pem).toString('base64url');
  return `${unsigned}.${signature}`;
}

/** Where a person installs the app (picks accounts and repos). `state` comes back to the setup address. */
export function installUrl(app: Pick<GitHubApp, 'slug'>, state?: string): string {
  const url = new URL(`${GITHUB_WEB}/apps/${app.slug}/installations/new`);
  if (state) url.searchParams.set('state', state);
  return url.toString();
}

/** "Add a place or change repos": GitHub's own page for picking an account to install on or change. */
export function selectTargetUrl(app: Pick<GitHubApp, 'slug'>): string {
  return `${GITHUB_WEB}/apps/${app.slug}/installations/select_target`;
}

/** A classic token page filled in with what a Brick needs, for "Use my own GitHub key instead". */
export const OWN_KEY_PAGE = `${GITHUB_WEB}/settings/tokens/new?scopes=repo,workflow,read:org&description=Universe`;
