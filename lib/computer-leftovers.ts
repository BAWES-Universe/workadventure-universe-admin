/**
 * Building leftovers (the Drive's "Free up space"): what a computer makes again by itself when it needs it. A project's
 * installed packages (a `node_modules` beside its `package.json`), Python's `__pycache__`, and the download caches of the
 * package tools. Nothing inside a hidden folder is touched except those caches, so the computer's own tools stay.
 * The same rules decide what is counted (from the saved copy) and what is removed (on the computer).
 */

/** Download caches, from the home folder. */
export const CACHE_DIRS = ['.cache/pip', '.cache/yarn', '.npm/_cacache'];

/** Counts, over the files of a saved copy, what clearing would take away. */
export class Leftovers {
  private cached = 0;
  private pycache = 0;
  /** Bytes under each node_modules, by the folder that holds it. */
  private modules = new Map<string, number>();
  private packages = new Set<string>();

  see(path: string, size: number): void {
    if (CACHE_DIRS.some((dir) => path.startsWith(`${dir}/`))) {
      this.cached += size;
      return;
    }
    const parts = path.split('/');
    const name = parts[parts.length - 1];
    const folders = parts.slice(0, -1);
    // The outermost folder that is removed whole, with whatever is inside it, hidden or not. A hidden folder above it keeps it
    const at = folders.findIndex((part) => part === 'node_modules' || part === '__pycache__');
    if (folders.slice(0, at < 0 ? folders.length : at).some((part) => part.startsWith('.'))) return;
    if (at < 0) {
      if (name === 'package.json') this.packages.add(folders.join('/'));
    } else if (folders[at] === 'node_modules') {
      const project = folders.slice(0, at).join('/');
      this.modules.set(project, (this.modules.get(project) ?? 0) + size);
    } else {
      this.pycache += size;
    }
  }

  bytes(): number {
    let all = this.cached + this.pycache;
    for (const [project, size] of this.modules) if (this.packages.has(project)) all += size;
    return all;
  }
}

/**
 * The command that removes them, run in the home folder by the computer's own user. Each step ends itself, so nothing is still
 * removing once the two minutes Orbit waits are over and a job may start. Every step counts: if any one fails or runs out of
 * time, the command says so. A folder the computer's user cannot open is passed by, so one of them never fails the rest.
 */
export const CLEAR_LEFTOVERS_COMMAND = [
  'cd "$HOME" || exit 1',
  'failed=0',
  `timeout 50 find . -mindepth 1 -name '.*' -prune -o -type d \\( ! -readable -o ! -executable \\) -prune -o -type d -name node_modules -prune -exec sh -c 'bad=0; for dir; do if [ -f "\${dir%/node_modules}/package.json" ]; then rm -rf -- "$dir" || bad=1; fi; done; exit $bad' sh {} + || failed=1`,
  "timeout 30 find . -mindepth 1 -name '.*' -prune -o -type d \\( ! -readable -o ! -executable \\) -prune -o -type d -name __pycache__ -prune -exec rm -rf -- {} + || failed=1",
  // A cache folder reached through a link (`~/.cache` pointing into a project) is left: removing through it would take the person's files
  `timeout 30 sh -c 'bad=0; for dir; do [ -L "\${dir%/*}" ] && continue; rm -rf -- "$dir" || bad=1; done; exit $bad' sh ${CACHE_DIRS.join(' ')} || failed=1`,
  'exit $failed',
].join('\n');
