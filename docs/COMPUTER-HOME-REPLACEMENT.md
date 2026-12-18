# Restoring Home on pre-launch computers

The maintenance command uses Orbit's existing database and server-side computer provider. A revision is a provider template revision. It is independent of the launcher's setup version. An unreadable machine, an unexpected owner or a build that cannot be verified is never proof of an obsolete image.

## Operator workflow

Run from the Orbit root in the intended environment, with the built image ready and the migration applied. The first command reads metadata only. Keep only aggregate counts.

```sh
node --require tsx/cjs scripts/computer-home.ts
```

The following operation is **irreversible**. The owner runs it in production only after the development checks and independent review. It can wake computers, remove obsolete machines and provision their replacements. Local home folders, browser sign-ins, unsaved work and machine-local software disappear. Existing stored results and separate saved copies are untouched. This operation does not restore those copies into the new machine.

```sh
node --require tsx/cjs scripts/computer-home.ts replace-pre-home
```

The output gives before and after counts by verified revision and closed outcomes. A revision behind the current one only qualifies a computer for inspection. Replacement requires the root-owned pre-Home launcher that starts Chromium blank and lacks the Home file and policy. A newer launcher's ordinary build update continues through the existing path.

- `current` includes older revisions already equipped with Home.
- `replaced` means the old reference was confirmed gone and a different current machine passed the launcher and browser Home checks.
- `deferred` includes active or waiting jobs, pending handovers, unavailable control and interrupted replacements. The existing sweep retries after job completion. Recount after it runs.
- `unknown` includes incomplete image evidence. Inspect provider health and build readiness and rerun the count. Never force deletion from these counts.

A normal job start checks the machine before claiming it. The same database row lock guards replacement and job admission. The durable request pins the original owner and provider reference. After a lost acknowledgement the worker checks removal again. An interrupted creation uses the existing provider's adoption path. A failed Home check leaves the job queued. No action falls on the person using the Brick.
