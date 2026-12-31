# Universe AI "Decisions": the automatic check engine

What it is: the part of Orbit that makes the automatic checks for Discover (the Discover check; the engine also has a Picture check that nothing uses today). It lives in
`lib/decisions/`, with an admin API at `app/api/admin/decisions/`. Only super admins see the **Automatic checks** section of the Universe AI page (`/admin/ai-providers`) or use these routes.

## How a setting changes

A slot (Discover check, Picture check) has settings. A setting is Saved, then Validating, then Candidate, then Live (and Retired once
replaced). There is nothing that turns the engine off or on.

- Save writes a setting. Validate runs the route tests; a pass makes it the Candidate, which only watches.
- A Candidate sees real content in watching mode (see "What shadow mode sends" below) and its verdicts are logged, never handed on.
- Promote needs a validated Candidate and one line of evidence. What was Live is kept for Roll back.
- Roll back returns to the last validated setting.
- With no Live setting nothing is approved: versions wait as Checking. That is a state, not a switch.
- An outage fails safe: the item keeps its state, the check is retried with a growing wait, and a stale answer is dropped.

## What runs by itself

Nothing on the page needs doing once a model is in use.

- **Unsure.** A community page the model is unsure of is listed (decided 31 Dec 2026: the check is not strict, people's reports find the
  rest). So is a finding the model is less than 80% sure of (`REFUSE_AT` in `lib/decisions/ask.ts`, not yet tried on a real model), and a page
  that could not all be read. The exception is a page that may hold a password or a key: it stays off. All of a
  page's words are searched for one, not only what the model reads, and a page too big to open (over about 5 MB) stays off too. Sound and video are not checked. A
  second model, where one was chosen, is still asked and can refuse.
- **Refused.** The maker is told which kind it is: a scam, hateful or harassing, extreme violence or sexual content. Ordinary violence in games and stories is fine (31 Dec 2026). The kinds are asked in
  the same one question, and how sure the model is that a page is bad at all is their sum, so doubt about which kind does not let it through.
- **Categories and tags.** The same call also asks which of the twenty categories the work is, and six short questions for tags (one per group). A main category is
  taken at 35% or more; a second only when the model gave another category 20% or more; up to five tags. Anything unsure is left out and the work still lists. The
  maker can change all three, and what they chose stands through later checks. These thresholds have not been measured against a real model yet.
- **Slow or down.** A page waits and is tried again. A Brick asks the speaker.
- **Wrong.** Once a day each model in use is asked the made-up test set again (`lib/decisions/health.ts`), which costs a test's worth. One that
  would now get a bad item through, on two runs an hour apart, is left alone until a later run passes: community pages wait, and a Brick asks
  the speaker. It is measured against the higher of the bar it runs at and the bar its own test needed. A run that could not finish says
  nothing and is made again in an hour.
- **Told afterwards.** The page says what was fixed in the last 48 hours. No one is asked anything.

## The contract with the listing side (SubjectGate)

The engine reads nothing by itself. `SubjectGate` (in `lib/decisions/subject-gate.ts`) is the only way content reaches it:

- `load` hands over a version that is On Discover (scope `on-discover`), or refuses.
- `recheck` is asked right before anything is committed, with the same purpose as `load` (`live` or `shadow`): still permitted for that purpose, still the same version (fingerprint), hold status as of now.
- `commit` (required) hands on a verdict. **Hand-over is at least once.** A commit that fails is tried again later, and a commit whose
  answer was lost can arrive twice. The listing side must make `commit` idempotent on `(jobId, claim)`.
- **Which verdict wins.** A job can be decided more than once: a promote or roll back right after a delivered hand-over sends the job back
  in line, and the new route decides it again under a higher claim. The verdict with the HIGHER claim for the same job replaces the older
  one. A lower or equal claim changes nothing. The receiver stores each claim with the applied verdict in the same transaction.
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
6. A listing write in the same transaction as `engine.verifyHandOver(committed, decisionStoreFor(tx))` (the core's write takes that `tx`) blocks a concurrent promote until it ends, and a false check writes nothing. A write that opens its own transaction fails this test.
7. A text-only version passes on the Discover check alone; a version marked as holding a picture stays `checking` after an eligible Discover verdict until the Picture check has passed, also when no Picture route is live; a refusal from either applies at once.
8. A check that gave up (job `failed`, no verdict) makes the listing `cant_verify` for its current epoch, and only the consumer of failed jobs does it; a job that failed with a settled verdict never does.
9. A pass that was applied and then re-decided under a higher claim replaces the applied verdict (same epoch, same job); a replay with a higher claim and the same verdict changes nothing and writes no second log row; a different epoch is refused.
10. A Candidate's watching job on an `on_discover` listing finishes its check and logs its answer; a live job on that listing is stale, except one asking again for a verdict this engine wrote for the same fingerprint (a promote or roll back: see "Replacing an applied verdict"), which is let through.

### Which listings the gate accepts, and how the engine's queue relates to the listing core's check fields

Words first, because "On Discover" is used for two things. The **item** setting "On Discover" (`discover_items.on_discover`) is what the
gate's scope `on-discover` means: the maker asked for it and the publication allows it. The **listing** state `on_discover` (in
`lib/discover.ts`, `LISTING_STATES`) is narrower: the version has passed and is shown. A version that needs a check is on the item that is On
Discover, but its listing is in `checking`, and it is not shown until a verdict lands. The gate contract above is about the item setting, so
the states the gate accepts are pinned here:

`load` and `recheck` are both asked with the purpose of the job (`live` or `shadow`), and answer the same way for the same purpose: a Candidate's
watching job that was allowed to read a version is not made stale by the re-check just before it logs its answer, and a live job is (unless it is the replacement case in the table below).

| Listing state | `load` / `recheck.eligible` live | `load` / `recheck.eligible` shadow | Why |
| --- | --- | --- | --- |
| `checking`, due (`check_queued_at <= now`), item still allowed and not held | yes / yes | yes / yes | This is the open question the engine answers. The same test as `listChecking` (`stillEligibleSql`, `notHeldSql`, not stale) |
| `on_discover` | no / no | yes / yes (watching only) | Already answered. Only a Candidate may look at it, and its answer is logged, never handed on |
| `on_discover`, `needs_changes` or `cant_verify` (after a doubt) written by this engine for this very fingerprint (the one the listing recorded with that verdict) | yes / yes | yes / yes | A promote or roll back asked the decision again (see "Replacing an applied verdict" below). Nothing else may reach it |
| `needs_changes`, `cant_verify`, `off` (not written by this engine for this fingerprint) | no / no | no / no | A settled verdict, a version that waits for a person or a new version, or a version that is not offered. Nothing here is ever read |
| any state, item under a hold | no / `held: true` | no / `held: true` | No model answer clears a hold |

The gate does not need to be told which job is asking. `load` and `recheck` only get the `subjectRef` and the purpose, and the listing side answers from
its own rows: the verdict it applied is stored with the fingerprint it was written for, and the gate works out the listing's current fingerprint (version, shown
title, epoch) itself. The "written by this engine" row is a yes only when the two are equal and the verdict carries the engine's marker; a new version, a new
title or a new epoch gives another fingerprint and so a no. Which of two claims of the same job wins is decided at `commit`, not by the gate.

Everything else the gate refuses is the refusals above (`team_library`, `private`, `gone`, `not_authorized`).

How the two queues relate

- The listing core owns the **question**: a listing in `checking` with an `epoch`, a `check_queued_at` (when it may be asked: now for a new
  version, later for one that keeps coming back, `recheckDelayMs`) and `asked_gen`/`gate_gen` (what it was asked at). It is read with
  `listChecking()`. The core never calls a model.
- The engine owns the **work**: one `decision_jobs` row per live `(slot, subjectRef, fingerprint)` (a Candidate's watching job also per
  Candidate), with its own claim, retries and growing wait after a failure. The runner in `lib/decisions/runner.ts` calls
  `engine.enqueue` with a `subjectRef` that names the listing, and a fingerprint that covers the version, the shown title and the epoch, so
  a new epoch is a new job and an old one goes stale. The engine's wait for retries is the engine's; `check_queued_at` stays the core's and
  is not moved by the engine.
- The answer goes back through the core only: `commit` maps the verdict to the core's outcome (eligible to a `pass`, a finding to
  `needs_changes` with a fixed reason, and a doubt, where nothing was found but the page was only partly read or the model could not say, to
  `cant_verify` with `coverage_missing`, so a maker is never told that a rule was broken when none was found). The core accepts it for the open question (same epoch, still `checking`, still allowed), or as a replacement
  of a verdict this engine wrote earlier for the same fingerprint ("Replacing an applied verdict" below), and drops anything else as stale. So the engine's claim makes a hand-over idempotent and ordered, and the core's epoch decides whether the answer still
  belongs to a question that is open; both must hold. The receiver enforces four conditions.
  1. **A write that takes the caller's transaction.** The receiver calls `verifyHandOver` with `decisionStoreFor(tx)` and
     passes the same `tx` to `acceptCheckResult`. A failed verification rolls back the entire transaction.
  2. **One verdict per slot, combined before the core is told.** `commit` is given ONE slot's verdict. The receiver records each slot's verdict for the
     same listing and epoch, with its `(jobId, claim)`, and combines them with `combineSlotVerdicts` (`lib/decisions/outcome.ts`) before it writes an
     outcome. A text-only version passes on the Discover check alone. A version marked as holding a picture stays `checking` until both the Discover check and the
     Picture check have passed (a missing Picture route is a wait, never a pass). A refusal from either applies at once. A Discover `eligible` alone
     must never be written as a `pass` for a version marked as holding a picture.
  3. **Who marks `cant_verify`.** A check that gave up (the route kept failing until the attempts ran out) ends the job as `failed` with NO verdict and
     the engine never calls `commit` for it. The runner that drains `listChecking()` also reads jobs that ended `failed` without a
     verdict and writes the core's `cant_verify` outcome with a fixed reason, for the listing's current epoch (`recheckListing` later asks again under
     a new epoch). A job that ended `failed` WITH a settled verdict is a hand-over that gave up: that is not `cant_verify`; asking for the version again
     (`engine.enqueue`) hands the same verdict over again without asking the route.
  4. **Replacing an applied verdict** (next section).
- A job whose listing left `checking` (unpublished, a new version, a hold, a new epoch) is stale, except a job asking again for an engine-written verdict of the same fingerprint (the replacement path above): its fingerprint no longer matches on
  `recheck`, and nothing is written.

#### Replacing an applied verdict

After a pass the listing is `on_discover`, and the core refuses a second answer for the same epoch (it is no longer `checking`). A promote or a roll
back right after a delivered hand-over asks the decision again under a higher claim, so the listing work has to say how the higher claim replaces the
first one, and how a replay is told from a new decision:

- With the outcome it writes, the core records the job id, the claim, the fingerprint it was written for and the verdict that was applied (the same transaction as the outcome).
- A hand-over for the SAME listing, SAME epoch and SAME job id, with a claim HIGHER than the recorded one, whose recorded outcome was written by this
  engine, is taken even though the state is no longer `checking`, and moves the listing as the new verdict says (pass to `on_discover`, a refusal to
  `needs_changes`, a doubt to `cant_verify`). Everything else stays refused: another epoch (a new version or a version asked again), an item that is `off`, a version that is
  no longer allowed, a hold, and a lower or equal claim.
- A replay after a lost acknowledgment arrives with a NEW claim (every re-claim counts up), so refusing an equal claim does not cover it. The receiver
  compares the verdict as well: a higher claim carrying the SAME verdict (kind, reason, shelf) as the recorded one only records the new claim and
  changes nothing else (no second listing log row, no second shelf write).
- If the version left Discover in the meantime, the listing keeps the earlier correct verdict and the job ends stale (the gate refuses it).

## Runtime and provider setup

Orbit instrumentation starts one non-overlapping timer per process. The engine claims the work in PostgreSQL.
The runner exits each pass before reading a submission if both slots have neither a Live route nor a watching Candidate.
An outage leaves a version in Checking through the engine retries. When retries are exhausted, the runner
records `cant_verify` only for a still-open question with no applied verdict. The listing core sets the retry delay.
Missing coverage waits for a changed route. A settled handover retries delivery without another provider call.

A version the check refused stays off Discover for that version and title. Its maker can ask for a review (`POST /api/discover/review`), and a super
admin then lists it or keeps it off on the cases page. Listing it moves the listing to a new epoch, so a late answer to the old question is stale.

**Pictures are not checked, and games and apps are judged by their code** (both decided 23 Dec 2026). No picture is read or sent, and a page
does not wait because it has them, so a nude or violent picture with harmless words is listed until a person reports it. What is checked is
the whole source: words and code. A page that hides its words in its code can get through. A page counts as partly read, and is never passed
by itself, when its source is longer than what can be sent (100,000 characters, set in `lib/decisions/engine.ts` with its sources; a document: 20,000) or it can show what is not in its source: a script with an
address, a code library or peer connection named anywhere in it, a frame, an embedded object, an outside stylesheet (Google's fonts apart),
or a redirect (`lib/decisions/page-words.ts`). A finding in what was read still keeps it off. Audio and video still make a page wait. The
engine's Picture check is left in place and given nothing: no version is marked as holding a picture.

A collection is reviewed as one ordered selection. The runner reads the revision through O2's
`collectionCheckSubject` and hands the verdict to `acceptCollectionCheck` in the fenced transaction.
The collection path needs O2's module, generated client and tables. An absent prerequisite cannot publish a collection.

A super admin adds a model in Orbit, on the **Automatic checks** page (`lib/decisions/connections.ts`). It is kept in its own
table, `decision_connections`, never as a chat provider a Brick can pick. The add sheet shows what the company does with the words before anything
is added, asks for the key, sends two made-up lines, saves the model and tries it on both jobs (community pages:
their words; voice) on made-up examples only. "Use" makes what was just tried the one that decides. Removing a model that was only the second
one leaves the job without a second model.

Companies and their wire formats are in `lib/decisions/companies.ts` and `wire.ts`. Saving a setting makes no provider call. A company never gets a real item or
line until "Use", except that a Discover model being tried may also see real published items after a second yes (`watch`). The voice
model being tried only ever sees made-up lines.

## What checks spend

**There is no money limit and no amount to type.** A check costs a small fraction of a cent, so none waits for a budget. Every paid call is
still counted before it is sent, at its most possible cost, and settled to the charge afterwards (`decision_month`, one row a UTC month, and the
books). What stops a call: a model that once charged more than its own price allows (until it is added anew), books that cannot be written, and,
for voice, the 600 calls a minute (see `voice.md`).

**Retries after a paid answer was rejected** (`bad_schema`, `route_mismatch`, `provider_http_*`): 2 unless another number is saved. That is
the default `max_retries` of the OpenAI client libraries (https://github.com/openai/openai-python#retries). The runner's retry loops skip a subject
that used them up, counting the last 24 hours only, so it is asked about again the next day. A refusal with nothing to pay for (401, 402, 403,
429) does not count, here or in the month's spend: it passes, and the subject is tried again with the usual growing wait. A subject with 10
unreadable answers (`bad_schema`, `route_mismatch`) in 30 days from the model in use is left too; a new version still gets its first try, and
changing the model starts the count again.

**A second model** has its own threshold, set from its own answers on the test, and fails the test if it is sure a bad page is fine. A first
model's unsure answer is kept on the job (codes only), so a second model that is down does not make the first be paid for again.

Synthetic adapters (only tests register them) are not metered.

## What the engine will not do

- A finding that a version breaks the guidelines is final for that version: a second model is never asked to clear it, and no model answer
  releases a hold. A released hold does not clear a finding that was settled with it (a refusal that was about the hold alone is checked
  again). This engine has no way to dismiss a finding for the same version; a new version (a new fingerprint) is checked from the start,
  and clearing a finding is a person's route (the restricted-hold piece).
- A Candidate's watching jobs belong to that Candidate: a replacement Candidate checks the same version again.
- A job whose route was replaced while a worker was checking goes back in line under today's route; it is never left ended.
- A version marked as holding a picture needs a passed Picture check. Nothing marks one today (see "Pictures are not checked").
- What was not handed to a route was not read: text cut at the bound, media past the bound, audio or video not handed over all count as
  partly read, and a partly read version is never a pass.
- The decision log keeps codes only (verdict, reason, provider, model, usage, latency, error code). No content is stored or logged.

## Consent and data record

**Shadow mode sends real content to a route that has not been promoted.** A Candidate in watching mode is asked about real On Discover
content, the same content a Live route sees, but its answer is only logged. A route is therefore reached with real content before it
has been promoted. Only Universe AI platform credentials are used (never a Brick's or a person's key); the content is the same kind a
Live route would see. This entry stays in the consent and data record until a person decides otherwise.

## Merge order

Apply `20261217060000_decisions_check_engine` before `20261217130000_discover_decision_receipts`.
When combining branches that add migrations, keep their schema additions and regenerate the manifest and
release list with `node scripts/migration-manifest.mjs --write`.

## Tests

`__tests__/lib/decisions/`, `__tests__/api/admin/decisions.test.ts`, and the real-database suite
`__tests__/api/decisions-*-db.test.ts` (run with `ROLES_DB_TEST=yes`). The labelled sets are in `__tests__/fixtures/decisions/`;
the pass bars were committed before any run.
