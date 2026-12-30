# Restoring Home on pre-launch computers

The maintenance command uses Orbit's existing database and server-side computer provider. A revision is a provider template revision. It is independent of the launcher's setup version. An unreadable machine, an unexpected owner or a build that cannot be verified is never proof of an obsolete image.

## Operator workflow

Run from the Orbit root in the intended environment, with the built image ready and the migration applied. The first command reads metadata only. Keep only aggregate counts.

```sh
node --require tsx/cjs scripts/computer-home.ts
```

The following operation is **irreversible**. The owner runs it in production only after the development checks and independent review. It can wake computers, remove obsolete machines and provision their replacements. Local home folders, browser sign-ins, unsaved work and machine-local software disappear. Existing stored results and separate saved copies are untouched. This operation does not restore those copies into the new machine. **Before anything is removed, the Brick's saved copy is kept apart** under the old machine's own name (`computer-saves/<brick>.before-<id>.ubc`), because the first ordinary save from the fresh disk replaces the Brick's own saved copy. The kept copy is never replaced by a later save and stays until the Brick is deleted (deleting a Brick deletes everything under its name). If it cannot be kept, nothing is removed and the run reports `deferred`; run it again. One extra copy per repaired Brick is the storage cost.

```sh
node --require tsx/cjs scripts/computer-home.ts replace-pre-home
```

The command prints this loss statement first and removes nothing until the owner types the phrase `replace pre-home computers`, or passes `--confirm-loss` for a run with no keyboard. Anything else, or no answer, ends it with `not_confirmed` and no computer touched. With no command word it only counts.

**Only this command replaces a computer.** Starting a job and the regular sweep never do: a job starts on the machine it has, however old. A pending or failed repair never holds a job back; only a machine in the middle of the owner's own run does (see below).

The output gives before and after counts by verified revision and closed outcomes. A revision behind the current one only qualifies a computer for inspection. Replacement requires the root-owned pre-Home launcher that starts Chromium blank and lacks the Home file and policy. A newer launcher's ordinary build update continues through the existing path.

- `current` includes older revisions already equipped with Home.
- `replaced` means the old reference was confirmed gone and a different current machine passed the launcher and browser Home checks.
- `deferred` includes running, waiting or paused jobs (a paused job keeps its sign-ins on the machine, so it counts like a running one), pending handovers, unavailable control and interrupted replacements. Nothing retries these by itself: run the same command again when the jobs are done, and recount.
- `unknown` includes incomplete image evidence. Inspect provider health and build readiness and rerun the count. Never force deletion from these counts.

The same database row lock guards replacement and job admission. The durable request pins the original owner and provider reference. When an inspection or replacement needs to put a computer to sleep, the transaction records a power operation before it releases the lock. The provider call runs after commit. A new job waits in line until that operation settles, including the usual allowance for a late response if the call failed. After a lost acknowledgement the command checks removal again on its next run. An interrupted creation uses the existing provider's adoption path.

## An interrupted run, and rolling the code back

A machine is `renewing` between the moment its old computer is claimed for removal and the moment the new one is proved. While it is, a job started on that Brick waits in line (the person sees the computer as waking) and nothing else touches the machine. **If a run stops half way, run the command again** until `deferred` shows no `renewing` machine; it finishes the removal check and the creation. The owner's Turn off does not change a `renewing` machine (its state and the request stay); the repair waits while the computer is off and finishes on the next run after it is turned on. Check with the query below.

An Orbit from before `20261218150000_computer_home_replacement` does not know the state `renewing` or the table. **Mixed deploy rule: do not run `replace-pre-home` until every Orbit container serving job starts runs this code.** An older worker can claim a job against a `renewing` machine (it refuses the unknown state, but its failure handler can then write `broken` over it). This code never does; the older one does. If it happened: the machine is `broken` and its request row is still there at step `removing` or `creating`; set `machine = 'renewing'` again on that `brick_computers` row (the old computer is already claimed for removal) and run the command again.

**Before rolling the code back, finish or clear the requests that went past `pending`.** A row at step `pending` has changed nothing on the machine and does not block a rollback; the command drops one itself when its machine is gone or the Brick has another owner or machine. Check with:

```sql
SELECT bot_id, step FROM computer_home_replacements WHERE step <> 'pending';
```

Run the command until that returns no rows. If a request cannot finish (the provider is down for good), a row at step `creating` means the old computer is already confirmed gone: set `machine = 'none'` and `provider_ref = NULL` on that Brick's `brick_computers` row and delete its request row, and the old code makes a new computer at the next job. A row at step `removing` is never cleared by hand: the old computer may still exist, so finish it with the command. The table and the wider `machine` check stay (they are additive).
