import { decryptApiKey, encryptApiKey } from '@/lib/encryption';
import { getOAuthCallbackBase, getOAuthCallbackUrl } from '@/lib/oauth-callback';
import { resolveApp } from '@/lib/provider-apps/resolve';
import { connectWords } from '@/lib/app-demand-words';

/**
 * "Start with {Brick}" for an App that wants Universe registered there first. The button opens the game with a sealed token in the
 * address; the game gives it back here for the words to put in the chat, unsent. The words are written by Orbit alone: nothing typed
 * into an address can become part of what a Brick is asked to do.
 */

const PURPOSE = 'register-help';
const GOOD_FOR = 7 * 24 * 60 * 60 * 1000;

/** What an App is given when Universe is registered there. */
export function universeToRegister(): { name: string; logo: string | null; returnAddress: string | null } {
  const base = getOAuthCallbackBase();
  return { name: 'Universe', logo: base ? `${base}/assets/icon-512x512.png` : null, returnAddress: getOAuthCallbackUrl() };
}

export function sealRegisterHelp(key: string, developerUrl: string | null, now: number = Date.now()): string {
  return Buffer.from(encryptApiKey(JSON.stringify({ for: PURPOSE, key, developerUrl, until: now + GOOD_FOR }))).toString('base64url');
}

function open(token: string, now: number): { key: string; developerUrl: string | null } | null {
  try {
    const said = JSON.parse(decryptApiKey(Buffer.from(token, 'base64url').toString('utf8'))) as { for?: unknown; key?: unknown; developerUrl?: unknown; until?: unknown };
    if (said.for !== PURPOSE || typeof said.key !== 'string' || typeof said.until !== 'number' || said.until < now) return null;
    return { key: said.key, developerUrl: typeof said.developerUrl === 'string' ? said.developerUrl : null };
  } catch {
    return null;
  }
}

/** The words for the chat, or null for a token Orbit did not make or that is too old. */
export async function registerHelpWords(token: string, now: number = Date.now()): Promise<string | null> {
  const said = open(token, now);
  if (!said) return null;
  const app = await resolveApp(said.key);
  if (!app) return null;
  const base = getOAuthCallbackBase();
  return connectWords.askBrick({
    app: app.name,
    developerUrl: said.developerUrl,
    ...universeToRegister(),
    page: base ? `${base}/admin/ai-providers/apps/${encodeURIComponent(said.key)}` : null,
  });
}
