import { MAX_FILE_BYTES, MAX_FILES, MAX_TOTAL_BYTES, isJunk, type Checked, type RawFile } from '@/lib/brick-skills/format';

/**
 * A skill's files from a public GitHub repository. Only GitHub's own two addresses are ever asked, built from the parts of the link,
 * so a pasted link never makes Orbit reach anywhere else.
 */

const API = 'https://api.github.com';
const RAW = 'https://raw.githubusercontent.com';
const TIMEOUT_MS = 15_000;
const PART = /^[A-Za-z0-9._-]{1,100}$/;

export interface GitHubLink {
  owner: string;
  repo: string;
  ref: string;
  /** The folder of the skill in the repository; '' is the top. */
  path: string;
}

/** `github.com/o/r`, `…/tree/branch/folder`, `…/blob/branch/folder/SKILL.md`, a raw SKILL.md, or the short `github.com/o/r/folder`. */
export function parseGitHubLink(link: string): GitHubLink | null {
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(link.trim()) ? link.trim() : `https://${link.trim()}`);
  } catch {
    return null;
  }
  const raw = url.hostname === 'raw.githubusercontent.com';
  if (url.hostname !== 'github.com' && url.hostname !== 'www.github.com' && !raw) return null;
  let parts: string[];
  try {
    parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  } catch {
    return null;
  }
  const [owner, repo, ...rest] = parts;
  if (!owner || !repo) return null;
  let ref = 'HEAD';
  let folder = rest;
  if (raw) [ref = '', ...folder] = rest;
  else if (rest[0] === 'tree' || rest[0] === 'blob') [, ref = '', ...folder] = rest;
  if (folder.length && /^SKILL\.md$/i.test(folder[folder.length - 1])) folder = folder.slice(0, -1);
  const name = repo.replace(/\.git$/, '');
  if (![owner, name, ref, ...folder].every((part) => PART.test(part) && part !== '..' && part !== '.')) return null;
  return { owner, repo: name, ref, path: folder.join('/') };
}

interface TreeEntry {
  path: string;
  type: string;
  size?: number;
}

async function ask(url: string, fetcher: typeof fetch): Promise<Response> {
  return fetcher(url, { headers: { 'User-Agent': 'universe-orbit', Accept: 'application/vnd.github+json' }, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
}

export async function fetchFromGitHub(link: GitHubLink, fetcher: typeof fetch = fetch): Promise<Checked<RawFile[]>> {
  const repo = `${encodeURIComponent(link.owner)}/${encodeURIComponent(link.repo)}`;
  try {
    const listed = await ask(`${API}/repos/${repo}/git/trees/${encodeURIComponent(link.ref)}?recursive=1`, fetcher);
    if (listed.status === 403 || listed.status === 429) return { ok: false, problem: 'link_busy' };
    if (!listed.ok) return { ok: false, problem: 'not_found' };
    const answer = (await listed.json()) as { tree?: TreeEntry[] };
    const blobs = (answer.tree ?? []).filter((entry) => entry.type === 'blob' && !isJunk(entry.path));
    // The short form, as people write it: `anthropics/skills/pdf` for the folder `skills/pdf`
    const folder = [link.path, link.path ? `skills/${link.path}` : ''].find((path, at) => (at === 0 || path) && blobs.some((entry) => entry.path === (path ? `${path}/SKILL.md` : 'SKILL.md')));
    if (folder === undefined) return { ok: false, problem: 'no_skill_md' };
    const prefix = folder ? `${folder}/` : '';
    const inside = blobs.filter((entry) => entry.path.startsWith(prefix));
    if (inside.length > MAX_FILES) return { ok: false, problem: 'too_many' };
    if (inside.some((entry) => (entry.size ?? 0) > MAX_FILE_BYTES) || inside.reduce((sum, entry) => sum + (entry.size ?? 0), 0) > MAX_TOTAL_BYTES)
      return { ok: false, problem: 'too_big' };
    const files: RawFile[] = [];
    for (let at = 0; at < inside.length; at += 8) {
      const read = await Promise.all(
        inside.slice(at, at + 8).map(async (entry) => {
          const got = await ask(`${RAW}/${repo}/${encodeURIComponent(link.ref)}/${entry.path.split('/').map(encodeURIComponent).join('/')}`, fetcher);
          if (!got.ok) throw new Error(`GitHub answered ${got.status}`);
          return { path: entry.path.slice(prefix.length), bytes: new Uint8Array(await got.arrayBuffer()) };
        }),
      );
      files.push(...read);
    }
    return { ok: true, value: files };
  } catch (error) {
    console.warn('[Skills] Could not read a skill from GitHub:', error instanceof Error ? error.message : 'unknown');
    return { ok: false, problem: 'link_busy' };
  }
}
