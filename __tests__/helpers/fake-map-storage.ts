/**
 * A disposable stand-in for the map-storage service (made-up data only), kept in memory so a test can see exactly what
 * Orbit wrote. It answers what Orbit asks of it: the maps list, HEAD and GET of a file, PUT (whole file) and PATCH of a
 * .wam file with JSON Patch (the real service applies a patch to the file as it is at that moment, one write at a time).
 *
 * `beforeRequest` runs just before each request is handled: a test uses it to play an editor who placed something in
 * the room while Orbit was saving.
 */
export type StorageCall = { method: string; path: string; body?: unknown };

/** What a test reads back from a stored overlay. */
export type StoredWam = { mapUrl: string; entities: Record<string, unknown>; areas: unknown[]; [key: string]: unknown };

export const STORAGE_URL = 'https://storage.example.test';

export function fakeMapStorage(
  initial: Record<string, unknown> = {},
  /** false: an older map-storage that does not know "If-None-Match: *" and replaces the file anyway. */
  options: { honoursCreateOnly?: boolean } = {}
) {
  const honoursCreateOnly = options.honoursCreateOnly ?? true;
  /** Paths of the PUTs that asked to create only (If-None-Match: *), in order. */
  const createOnlyPuts: string[] = [];
  /** Paths of the PUTs that were refused with 412 because the file was there. */
  const refused: string[] = [];
  const files = new Map<string, string>(Object.entries(initial).map(([path, wam]) => [path, JSON.stringify(wam)]));
  const calls: StorageCall[] = [];
  /** Whether each request carried a time limit (an abort signal), in the order the requests came. */
  const hadTimeLimit: boolean[] = [];
  const limitedMethods: string[] = [];
  const hooks: {
    beforeRequest?: (call: StorageCall) => void;
    /** Storage is slow to finish this request: the write lands (or not) only after this resolves. */
    slow?: (call: StorageCall) => Promise<void> | undefined;
  } = {};
  /** The order in which writes landed, to show that one finished before another began. */
  const landed: string[] = [];

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  const handler = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    // Storage takes a moment to answer, so requests of two saves running together really interleave.
    await new Promise((resolve) => setImmediate(resolve));
    hadTimeLimit.push(init?.signal instanceof AbortSignal);
    // (a PUT is recorded with the others below; tests read which requests carried a limit through `limitedMethods`)
    limitedMethods.push(`${(init?.method ?? 'GET').toUpperCase()}:${init?.signal instanceof AbortSignal}`);
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.origin !== STORAGE_URL) throw new Error(`Unexpected outside request in a test: ${url.href}`);
    const method = (init?.method ?? 'GET').toUpperCase();
    const path = decodeURIComponent(url.pathname.replace(/^\//, ''));
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    const call: StorageCall = { method, path, ...(body !== undefined ? { body } : {}) };
    calls.push(call);
    hooks.beforeRequest?.(call);

    if (method === 'GET' && path === 'maps') {
      return json({ version: '1', maps: Object.fromEntries([...files.keys()].map((key) => [key, {}])) });
    }
    if (method === 'HEAD') return new Response(null, { status: files.has(path) ? 200 : 404 });
    if (method === 'GET') {
      const text = files.get(path);
      return text === undefined ? new Response('Not found', { status: 404 }) : new Response(text, { status: 200 });
    }
    if (method === 'PUT') {
      await hooks.slow?.(call);
      const asksCreateOnly = new Headers(init?.headers).get('If-None-Match') === '*';
      if (asksCreateOnly) createOnlyPuts.push(path);
      if (asksCreateOnly && honoursCreateOnly && files.has(path)) {
        refused.push(path);
        return new Response('File already exists.', { status: 412 });
      }
      landed.push(`PUT ${path}`);
      files.set(path, JSON.stringify(body));
      return new Response('File successfully uploaded.', { status: 200 });
    }
    if (method === 'PATCH') {
      const text = files.get(path);
      if (text === undefined) return new Response('Not found', { status: 404 });
      const doc = JSON.parse(text) as Record<string, unknown>;
      // Like the real service: the whole patch applies to the file as it is now, or none of it does (a failed test).
      for (const op of body as Array<{ op: string; path: string; value?: unknown }>) {
        if (!/^\/[A-Za-z]+$/.test(op.path)) throw new Error(`Test fixture only knows top-level paths, got ${JSON.stringify(op)}`);
        const key = op.path.slice(1);
        if (op.op === 'test') {
          if (JSON.stringify(doc[key]) !== JSON.stringify(op.value)) return new Response('Test failed', { status: 409 });
        } else if (op.op === 'replace') {
          if (!(key in doc)) return new Response('Replace on a missing member', { status: 409 }); // like JSON Patch
          doc[key] = op.value;
        } else if (op.op === 'add') {
          doc[key] = op.value; // JSON Patch: adds the member or replaces it
        } else {
          throw new Error(`Test fixture does not know patch op ${op.op}`);
        }
      }
      files.set(path, JSON.stringify(doc));
      return new Response('Patched.', { status: 200 });
    }
    throw new Error(`Test fixture does not know ${method} ${path}`);
  };

  return {
    handler,
    calls,
    hadTimeLimit,
    limitedMethods,
    landed,
    createOnlyPuts,
    refused,
    hooks,
    read: (path: string) => (files.has(path) ? (JSON.parse(files.get(path) as string) as StoredWam) : undefined),
    /** Another save creates a file, outside of the request being tested. */
    seed: (path: string, wam: unknown) => {
      files.set(path, JSON.stringify(wam));
    },
    /** The editor places something: changes the file the way the map editor does, outside of Orbit. */
    editorEdit: (path: string, change: (wam: StoredWam) => void) => {
      const wam = JSON.parse(files.get(path) as string);
      change(wam);
      files.set(path, JSON.stringify(wam));
    },
    writes: () => calls.filter((call) => call.method === 'PUT' || call.method === 'PATCH' || call.method === 'DELETE'),
  };
}
