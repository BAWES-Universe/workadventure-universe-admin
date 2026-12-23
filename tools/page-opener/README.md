# Page opener

Opens one published page in a throwaway browser, takes pictures of it and reads the words it shows, so the decision models have
something to check for pages that draw things (games, apps, drawings). Orbit calls it over a unix socket. It is **not** part of
Orbit's image and never runs inside Orbit or the game server.

## What it is given and what it gives back

Given: the files of one version (the page and its own media), the address viewers get it from (so it is served under the same
one; nothing is fetched from it), pictures written inside the code, and limits (seconds to load,
seconds before the second picture, how many pictures, how many characters of words). Nothing else: no database, key, session or
address of anything.

Given back: `loaded`, `blank`, `crashed` or `slow`; five pictures of the page (on load, a moment later, after taps, after keys, at
phone size), then every further windowful a viewer can scroll to (two wide ones or four phone ones to a picture, each at full
size), and pictures of its image files and of the pictures written into its code; the words it showed
(closed parts included); what it tried to do (requests to anything outside its own files, pop-ups, dialogs, downloads); and
`gaps`, what could not be looked at (`scroll`: too long to picture, `frames`, `3d`, `webrtc`). Orbit treats all of it as untrusted and checks it again (`lib/page-opener/client.ts`).

A few pictures do not show everything a page can do. A page that waits for longer input, a date or chance can show something else
later, and a determined page can still tell it is being looked at. Reports and holds stay the safety net.

The box draws no 3D: a page's shader code would be compiled in Chromium's graphics process, which Chromium's own sandbox does
not cover in a container like this (only the container's limits do). A page that asks for 3D waits.

## How it is locked down (all of it is needed)

| Where | What |
| --- | --- |
| `docker-compose.yml` | `network_mode: none`, no root, read-only disk, all capabilities dropped, no new privileges, memory, processor and process limits |
| `seccomp_profile.json` | Playwright's published profile for v1.63.0, plus `chroot` (with every capability dropped, Chromium's sandbox needs it allowed by the filter) |
| `open.js` | Chromium's sandbox stays on around the page, no 3D, a new browser per page, only the version's files are served, every other request is counted and refused, a proxy that answers nothing catches the rest, and the script rules a viewer gets |
| `server.js` | A unix socket only, request and count ceilings, logs codes and durations and nothing about a page |

If the browser cannot start with its sandbox, `/health` and `/open` answer `503 no_sandbox` and nothing is opened. There is no
setting that turns the sandbox off. On a host whose kernel restricts unprivileged user namespaces (Ubuntu 23.10 and later with
AppArmor's `apparmor_restrict_unprivileged_userns`), the host has to allow them for this container.

## Test it

In the box, with the same limits it runs under (real browser, hostile pages):

```sh
docker build -t page-opener .
docker run --rm --network none --user pwuser --read-only --cap-drop ALL --security-opt no-new-privileges \
  --security-opt seccomp=./seccomp_profile.json --memory 2g --memory-swap 2g --cpus 2 --pids-limit 512 \
  --tmpfs /tmp:size=512m,mode=1777 --shm-size 512m -v "$PWD/test:/app/test:ro" page-opener \
  node --test --test-concurrency=1 test/open.check.js
```

The request checks need no browser: `node --test test/server.check.js`. Orbit's side and the two together are tested in the
repository's own tests (`__tests__/lib/page-opener.test.ts`, `__tests__/api/page-openings-db.test.ts`).

## Put it on a server (not done yet; needs Khalid's yes)

1. Deploy this folder as its own Compose application on the same machine as Orbit, with `docker-compose.yml` as it is. Start it
   **before** Orbit mounts the volume, so the volume is created owned by the box's user.
2. Give the Orbit application the same volume, `page-opener-socket`, at `/run/page-opener`. Nothing else: no port, no network, no
   environment variable. (`PAGE_OPENER_SOCKET` exists on both sides if the path has to differ.)
3. Check `docker inspect` shows the page opener healthy, then open Universe AI, Decision models, Community pages, More.

Until it runs, pages that have to be opened stay **Checking** and that screen says the opener is not answering. Nothing is paid
for or passed meanwhile.
