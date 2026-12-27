import { NextRequest } from 'next/server';
import { z } from 'zod';
import { NOT_FOUND } from '@/lib/app-connections';
import { allowAttempt, cleanRepo, dropRepoKey, MAX_REPO_KEYS, saveRepoKey } from '@/lib/github/access';
import { existingGitHub } from '@/lib/github/connection';
import { appsRoute, preflight } from '@/lib/me-apps-route';

export const runtime = 'nodejs';

const METHODS = 'POST, DELETE, OPTIONS';

export async function OPTIONS(request: NextRequest) {
  return preflight(request, METHODS);
}

const saveSchema = z.object({ repo: z.string().trim().min(3).max(140), key: z.string().trim().min(10).max(500) }).strict();
const dropSchema = z.object({ repo: z.string().trim().min(3).max(140), keyId: z.string().regex(/^[a-f0-9]{24}$/).optional() }).strict();

/** What the person reads when a key is not saved, by why. */
const NOT_SAVED: Record<string, { error: string; status: number }> = {
  refused: { error: 'GitHub did not take this key', status: 400 },
  not_this_repo: { error: 'This key does not reach that repository. Pick it under Repository access when you make the key', status: 400 },
  read_only: { error: 'This key can only read that repository. Its account needs to be able to change it', status: 400 },
  not_one_repo_key: { error: 'Paste a fine-grained key (it starts with github_pat_) made for just this repository', status: 400 },
  too_many: { error: `Universe keeps up to ${MAX_REPO_KEYS} keys like this. Remove one under Apps, GitHub first`, status: 409 },
  moved: { error: 'That repository was renamed or moved on GitHub. Use its current owner/name', status: 400 },
  bad_repo: { error: NOT_FOUND, status: 404 },
  gone: { error: NOT_FOUND, status: 404 },
  unavailable: { error: 'GitHub could not be reached just now', status: 502 },
};

/**
 * POST /api/me/apps/github/repo-key { repo, key } - a key for just one repository (the permission card, mock approved 7 Dec 2026): a
 * fine-grained token the person made on GitHub, checked with GitHub (it reads the repository, and its account may change it), then used
 * for that repository instead of the sign-in. Only fine-grained keys (github_pat_). Kept encrypted, never shown again, never given to a
 * Brick. Answers { repo }; 400 with a `code` when GitHub does not take it there (the codes say only what that key itself tells its holder
 * on GitHub). 404 without a GitHub connection; 429 past 10 tries a minute.
 */
const KEY_TRIES_A_MINUTE = 10;

export async function POST(request: NextRequest) {
  return appsRoute(request, METHODS, 'saving a GitHub key for one repository', async (user, respond) => {
    const parsed = saveSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success || !cleanRepo(parsed.data.repo)) return respond({ error: 'Paste the whole key' }, 400);
    if (!allowAttempt('repo_key', user.id, KEY_TRIES_A_MINUTE)) return respond({ error: 'Too many tries. Wait a minute and try again', code: 'too_many_tries' }, 429);
    const connection = await existingGitHub(user.id);
    if (!connection) return respond({ error: NOT_FOUND }, 404);
    const saved = await saveRepoKey(connection.id, parsed.data.repo, parsed.data.key);
    if (saved.status !== 'saved') {
      const why = NOT_SAVED[saved.status];
      return respond({ error: why.error, code: saved.status }, why.status);
    }
    return respond({ repo: saved.repo });
  });
}

/**
 * DELETE /api/me/apps/github/repo-key { repo, keyId? } - Remove: the key for that repository is forgotten (only GitHub can delete the key
 * itself). The card sends the `keyId` its look showed: only that key goes, and 409 `key_changed` when a newer one was saved meanwhile.
 */
export async function DELETE(request: NextRequest) {
  return appsRoute(request, METHODS, 'removing a GitHub key for one repository', async (user, respond) => {
    const parsed = dropSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success || !cleanRepo(parsed.data.repo)) return respond({ error: NOT_FOUND }, 404);
    const connection = await existingGitHub(user.id);
    if (!connection) return respond({ error: NOT_FOUND }, 404);
    // With the card's keyId only that key goes: a newer one saved meanwhile is kept, and the card asks again (409)
    const dropped = await dropRepoKey(connection.id, parsed.data.repo, parsed.data.keyId);
    if (dropped === 'changed') return respond({ error: 'A newer key was saved for this repository. Look again', code: 'key_changed' }, 409);
    return respond({ repo: cleanRepo(parsed.data.repo) });
  });
}
