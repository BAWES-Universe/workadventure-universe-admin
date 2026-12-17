# Universe AI "Decisions": the automatic check engine

What it is: the part of Orbit that makes the automatic checks for Discover (the Discover check and the Picture check). It lives in
`lib/decisions/`, with an admin API at `app/api/admin/decisions/`. It has no screens and no switch of any kind.

## How a setting changes

A slot (Discover check, Picture check) has settings. A setting is Saved, then Validating, then Candidate, then Live (and Retired once
replaced). There is nothing that turns the engine off or on.

- Save writes a setting. Validate runs the route tests; a pass makes it the Candidate, which only watches.
- A Candidate sees real content in watching mode (see "What shadow mode sends" below) and its verdicts are logged, never handed on.
- Promote needs a validated Candidate and one line of evidence. What was Live is kept for Roll back.
- Roll back returns to the last validated setting.
- With no Live setting nothing is approved: versions wait as Checking. That is a state, not a switch.
- An outage fails safe: the item keeps its state, the check is retried with a growing wait, and a stale answer is dropped.

## The contract with the listing side (SubjectGate)

The engine reads nothing by itself. `SubjectGate` (in `lib/decisions/subject-gate.ts`) is the only way content reaches it:

- `load` hands over a version that is On Discover (scope `on-discover`), or refuses.
- `recheck` is asked right before anything is committed: still On Discover, still the same version (fingerprint), hold status as of now.
- `commit` (required) hands on a verdict. **Hand-over is at least once.** A commit that fails is tried again later, and a commit whose
  answer was lost can arrive twice. The listing side must make `commit` idempotent on `(jobId, claim)`.
- **Which verdict wins.** A job can be decided more than once: a promote or roll back right after a delivered hand-over sends the job back
  in line, and the new route decides it again under a higher claim. The verdict with the HIGHER claim for the same job replaces the older
  one. A lower or equal claim changes nothing. This is only enforced once the listing side implements `commit` (see the acceptance tests below).
  The job record ends with the same verdict as the listing only when the new decision actually commits. If the version left Discover in the
  meantime, or the new route keeps failing, the listing keeps the earlier (correct) verdict while the job ends stale or failed with no verdict.
- **Fence at the write.** `commit` must call `engine.verifyHandOver(committed, decisionStoreFor(tx))` inside the SAME Prisma transaction
  (`prisma.$transaction(async (tx) => ...)`) that writes the verdict, and write nothing when it returns false. The store argument is required
  on purpose: a check made outside a transaction takes its locks and gives them back at once. The check requires the job's route to still be the
  slot's live one (so it is false the moment a promote or roll back commits, before any repin) and takes a share lock on the job row and the
  slot row, so a promote, a roll back, a repin or a re-claim cannot commit between the check and the write.
  The payload carries `claim` and `revisionId` for this. The claim counts up on every claim and whenever anyone but the worker moves the job.
- **Inside that transaction, do not:** update `decision_jobs` or `decision_slots`, call `engine.enqueue`, or take locks on listing rows that a
  promote, a repin or another listing writer could need while waiting on this one. Two share-lock holders that both try to write the same row
  would deadlock; keep the transaction to the verify and the listing write, and keep it short.

### Acceptance tests brief 3 must carry (listing side of `commit`)

1. Same `(jobId, claim)` delivered twice: one listing write, no error on the second.
2. A lower or equal claim arriving after a higher one changes nothing; a higher claim replaces the older verdict (including eligible then not_listed and back).
3. Promote or roll back right after a delivered hand-over: the job is decided again under the new route, and the listing ends with the higher-claim verdict.
4. The version leaves Discover (or is replaced by a new version) while the job is being decided again: the listing keeps the earlier correct verdict and the job ends stale, not handed over.
5. The new route keeps failing after a delivered hand-over: the listing keeps the earlier verdict; the job ends failed with no verdict.
6. A listing write in the same transaction as `engine.verifyHandOver(committed, decisionStoreFor(tx))` blocks a concurrent promote until it ends, and a false check writes nothing.

### Which listings the gate accepts, and how the engine's queue relates to the listing core's check fields

Words first, because "On Discover" is used for two things. The **item** setting "On Discover" (`discover_items.on_discover`) is what the
gate's scope `on-discover` means: the maker asked for it and the publication allows it. The **listing** state `on_discover` (in
`lib/discover.ts`, `LISTING_STATES`) is narrower: the version has passed and is shown. A version that needs a check is on the item that is On
Discover, but its listing is in `checking`, and it is not shown until a verdict lands. The gate contract above is about the item setting, so
the states the gate accepts are pinned here:

| Listing state | `load` live | `load` shadow | `recheck.eligible` | Why |
| --- | --- | --- | --- | --- |
| `checking`, due (`check_queued_at <= now`), item still allowed and not held | yes | yes | yes | This is the open question the engine answers. The same test as `listChecking` (`stillEligibleSql`, `notHeldSql`, not stale) |
| `on_discover` | no | yes (watching only) | no | Already answered. Only a Candidate may look at it, and its answer is logged, never handed on |
| `needs_changes`, `cant_verify`, `off` | no | no | no | A settled verdict, a version that waits for a person or a new version, or a version that is not offered. Nothing here is ever read |
| any state, item under a hold | no | no | `held: true` | No model answer clears a hold |

Everything else the gate refuses is the refusals above (`team_library`, `private`, `gone`, `not_authorized`).

How the two queues relate (nothing here is wired yet, `denyAllGate` still is):

- The listing core owns the **question**: a listing in `checking` with an `epoch`, a `check_queued_at` (when it may be asked: now for a new
  version, later for one that keeps coming back, `recheckDelayMs`) and `asked_gen`/`gate_gen` (what it was asked at). It is read with
  `listChecking()`. The core never calls a model.
- The engine owns the **work**: one `decision_jobs` row per live `(slot, subjectRef, fingerprint)` (a Candidate's watching job also per
  Candidate), with its own claim, retries and growing wait after a failure. Whatever drains `listChecking()` (the next piece) calls
  `engine.enqueue` with a `subjectRef` that names the listing, and a fingerprint that covers the version, the shown title and the epoch, so
  a new epoch is a new job and an old one goes stale. The engine's wait for retries is the engine's; `check_queued_at` stays the core's and
  is not moved by the engine.
- The answer goes back through the core only: `commit` maps the verdict to `acceptCheckResult({ listingId, epoch, outcome })` (eligible to a
  `pass`, not_listed to `needs_changes` with a fixed reason, and "could not verify" to `cant_verify`, which `recheckListing` later asks
  again under a new epoch). The core accepts it only for the open question (same epoch, still `checking`, still allowed) and drops anything
  else as stale. So the engine's claim makes a hand-over idempotent and ordered, and the core's epoch decides whether the answer still
  belongs to a question that is open; both must hold.
- A job whose listing left `checking` (unpublished, a new version, a hold, a new epoch) is stale: its fingerprint no longer matches on
  `recheck`, and nothing is written.

In production `denyAllGate` is wired, so the engine reads nothing (and its hand-over refuses) until the listing work (brief 3) replaces it.

## What the engine will not do

- A finding that a version breaks the guidelines is final for that version: a second model is never asked to clear it, and no model answer
  releases a hold. A released hold does not clear a finding that was settled with it (a refusal that was about the hold alone is checked
  again). This engine has no way to dismiss a finding for the same version; a new version (a new fingerprint) is checked from the start,
  and clearing a finding is a person's route (the restricted-hold piece).
- A Candidate's watching jobs belong to that Candidate: a replacement Candidate checks the same version again.
- A job whose route was replaced while a worker was checking goes back in line under today's route; it is never left ended.
- A version with pictures needs a passed Picture check; without one it waits.
- What was not handed to a route was not read: text cut at the bound, media past the bound, audio or video not handed over all count as
  partly read, and a partly read version is never a pass.
- The decision log keeps codes only (verdict, reason, provider, model, usage, latency, error code). No content is stored or logged.

## Consent and data record

**Shadow mode sends real content to a route that has not been promoted.** A Candidate in watching mode is asked about real On Discover
content, the same content a Live route sees, but its answer is only logged. A route is therefore reached with real content before it
has been promoted. Only Universe AI platform credentials are used (never a Brick's or a person's key); the content is the same kind a
Live route would see. This entry stays in the consent and data record until a person decides otherwise.

## Merge order

This PR carries a migration (`20261217060000_decisions_check_engine`). Merge it last among the Orbit PRs for the release, or regenerate
`prisma/migration-manifest.json` and `docs/RELEASE-0.5.0-MIGRATIONS.md` with `node scripts/migration-manifest.mjs --write` after the
others.

## Tests

`__tests__/lib/decisions/`, `__tests__/api/admin/decisions.test.ts`, and the real-database suite
`__tests__/api/decisions-store-db.test.ts` (run with `ROLES_DB_TEST=yes`). The labelled sets are in `__tests__/fixtures/decisions/`;
the pass bars were committed before any run.
