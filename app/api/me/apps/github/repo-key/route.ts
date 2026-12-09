import { NextRequest } from 'next/server';
import { z } from 'zod';
import { NOT_FOUND } from '@/lib/app-connections';
import { cleanRepo, dropRepoKey, saveRepoKey } from '@/lib/github/access';
import { existingGitHub } from '@/lib/github/connection';
import { appsRoute, preflight } from '@/lib/me-apps-route';

export const runtime = 'nodejs';

const METHODS = 'POST, DELETE, OPTIONS';

export async function OPTIONS(request: NextRequest) {
  return preflight(request, METHODS);
}

const saveSchema = z.object({ repo: z.string().trim().min(3).max(140), key: z.string().trim().min(10).max(500) }).strict();
const dropSchema = z.object({ repo: z.string().trim().min(3).max(140) }).strict();

/** What the person reads when a key is not saved, by why. */
const NOT_SAVED: Record<string, { error: string; status: number }> = {
  refused: { error: 'GitHub did not take this key', status: 400 },
  not_this_repo: { error: 'This key does not reach that repository. Pick it under Repository access when you make the key', status: 400 },
  read_only: { error: 'This key can only read that repository. Its account needs to be able to change it', status: 400 },
  bad_repo: { error: NOT_FOUND, status: 404 },
  unavailable: { error: 'GitHub could not be reached just now', status: 502 },
};

/**
 * POST /api/me/apps/github/repo-key { repo, key } - a key for just one repository (the permission card, mock approved 7 Dec 2026): a
 * fine-grained token the person made on GitHub, checked with GitHub (it reads the repository, and its account may change it), then used
 * for that repository instead of the sign-in. Kept encrypted, never shown again, never given to a Brick. Answers { repo, login }; 400
 * with a `code` when GitHub does not take it there. 404 without a GitHub connection.
 */
export async function POST(request: NextRequest) {
  return appsRoute(request, METHODS, 'saving a GitHub key for one repository', async (user, respond) => {
    const parsed = saveSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success || !cleanRepo(parsed.data.repo)) return respond({ error: 'Paste the whole key' }, 400);
    const connection = await existingGitHub(user.id);
    if (!connection) return respond({ error: NOT_FOUND }, 404);
    const saved = await saveRepoKey(connection.id, parsed.data.repo, parsed.data.key);
    if (saved.status !== 'saved') {
      const why = NOT_SAVED[saved.status];
      return respond({ error: why.error, code: saved.status }, why.status);
    }
    return respond({ repo: saved.repo, login: saved.login });
  });
}

/** DELETE /api/me/apps/github/repo-key { repo } - Remove: the key for that repository is forgotten (only GitHub can delete the key itself). */
export async function DELETE(request: NextRequest) {
  return appsRoute(request, METHODS, 'removing a GitHub key for one repository', async (user, respond) => {
    const parsed = dropSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success || !cleanRepo(parsed.data.repo)) return respond({ error: NOT_FOUND }, 404);
    const connection = await existingGitHub(user.id);
    if (!connection) return respond({ error: NOT_FOUND }, 404);
    await dropRepoKey(connection.id, parsed.data.repo);
    return respond({ repo: cleanRepo(parsed.data.repo) });
  });
}
