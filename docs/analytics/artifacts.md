# How people make, open and share Apps

An **open** means Orbit served a version to a window, a public page or a Brick reader. A **render** means a host saw that version load successfully and appear on screen. Neither measures play or engagement. Compare versions separately. A missing time or an absent result is unknown.

## Event dictionary

Each row lists all product properties. **App** means `artifact_hash` (HMAC-SHA256 in hex) and `version` (the positive integer actually shown or changed). **Opening** adds `opening_id` (a random UUID for this opening only), `surface` (`game` or `public`) and `viewer` (`owner`, `person` for another account, `guest` or `brick`). All routes below are relative to `/api/artifacts` unless an absolute path is shown.

| Event | Product properties | Where and when |
| --- | --- | --- |
| `artifact_made` | App, `kind`, `made_by`, `scope` | POST to the collection for a Brick, `/api/workbench/outputs/:id/artifact` for a person turning a result into an App, or the new App created by a copy. Reopening a converted result emits nothing. |
| `artifact_version` | App | `:id/change` on the same App, or `:id/restore` when the new version is saved. Listing versions creates none. |
| `artifact_opened` | Opening | `:id/open` for a game window, `:id/read` for a Brick in the game, or the public page `/a/:id`. Use the served version even if a newer draft exists. |
| `artifact_preview` | App | A recognized link crawler on `/a/:id`. Metadata generation itself emits nothing. |
| `artifact_open_refused` | `reason` only | A refused window or Brick read, or an unavailable public page. Only `not_found`, `kept_private`, `version_not_found` or `other`. |
| `artifact_sharing_changed` | App, `from_scope`, `to_scope`, `from_change`, `to_change`, `by_owner` | Successful `:id/share` with an actual change. Opening rights and editing rights are separate. The access check supplies the prior values on the successful attempt. |
| `artifact_published` | App | `:id/publish`, for the version published, including an explicit republish. |
| `artifact_unpublished` | App | `:id/unpublish`, for the version withdrawn. Repeating the request with nothing live emits nothing. |
| `artifact_copy_completed` | App, `source_hash`, `source_version` when known | `:id/copy` or a change by a different Brick that created its own copy. App refers to the destination. The source version may be pinned. |
| `artifact_restored` | App, `from_version` | `:id/restore`. The new version also has its own `artifact_version` event. |
| `artifact_rendered` | Opening | `:id/render` after a host receipt is accepted once. Only `person` and `guest` can appear. Guest receipts stay separate. |

Kinds are `app`, `page`, `markdown` and `svg`. The maker is `brick`, `person` or `copy`. Opening scope is `me`, `chat`, `link` or `public`. Editing scope is `owner` or `openers`. `by_owner` is a boolean. `source_hash` uses the same keyed digest as `artifact_hash`. Version fields are positive integers.

Only a window open carries `X-Artifact-Intent: window` from the game server. Polls, renewals, preloads, retries, list reads and calls without a known intent cannot prove a window opened. Older game servers therefore produce no window samples. Public page requests normally have no Orbit bearer session and count as guests. An avatar, browser or chat never supplies an account id.

## What leaves Orbit

[The event schema](../../lib/artifact-analytics/events.ts) validates each event and discards unknown fields before serialization. Every [capture request](https://github.com/PostHog/posthog.com/blob/master/contents/docs/api/capture.mdx#single-event) contains the project key, event name, UTC timestamp, top-level `distinct_id` and properties. The only added properties are `$geoip_disable = true` and `$process_person_profile = false`. No client IP or forwarding headers are sent. For a real account `distinct_id` is a keyed digest of its Orbit User UUID (HMAC-SHA256, key derived from `ENCRYPTION_KEY` under `artifact-analytics-user/v1`), never the UUID itself, so PostHog data cannot be joined to Orbit's database without Orbit's key. Anonymous activity, Brick reads, link previews and refusals use the literal `guest`. Do not count that label as a person. A request that carries `DNT: 1` or `Sec-GPC: 1` sends nothing to PostHog at all, and neither does a server's call that does not say it checked them (see Do Not Track). Rotating `ENCRYPTION_KEY` also changes every person digest.

Never send titles, content, prompts, summaries, files, page or file addresses, request bodies, chat or room ids, search terms, viewer names, emails, provider identifiers, session credentials, receipts or raw App ids. A link can grant access. Even the source of a copy uses HMAC-SHA256 with a key derived from Orbit's existing `ENCRYPTION_KEY` under `artifact-analytics/v1`. A missing derivation key drops an export requiring a hash. Rotation changes the mapping.

A super admin with an Orbit bearer session can POST a JSON object containing exactly one `id` or `hash` to `/api/admin/artifact-analytics/lookup`. It returns only that current App's id and hash with caching disabled. Reverse lookup compares digests in bounded pages inside Orbit. Its work grows with the number of Apps. Deleted Apps and digests from a different key cannot be resolved. Keep the result inside Orbit.

Use `POSTHOG_API_KEY` and `POSTHOG_HOST` (legacy `POSTHOG_URL`, then the EU ingestion host). Only an `https:` address is used: the key and the person digest travel in the request body, so any other address sends nothing. No key produces one startup notice and no network traffic. Next schedules work after deciding the answer. The exporter processes one request at a time and drops new samples at capacity. It never retries or follows redirects. Its bound follows [OpenTelemetry's log queue](https://github.com/open-telemetry/opentelemetry-specification/blob/main/specification/logs/sdk.md#batching-processor). Its timeout uses [PostHog's short remote request budget](https://github.com/PostHog/posthog-js/blob/main/packages/core/src/posthog-core-stateless.ts#L507-L511). A crash, a full queue or an unavailable service can lose a sample. Opening, sharing and publishing do not wait for delivery.

## Limits on what a page load can write

Anyone can load `/a/:id` and be handed a receipt, so the numbers behind guests can be inflated by a script. Guest counts show that a client followed the protocol, not that a person looked, and nothing that ranks should rest on them: count distinct accounts. Orbit bounds what a script can store, in the database, so every process shares the one budget (constants in [facts.ts](../../lib/artifact-analytics/facts.ts)): A signed-in viewer's receipt is self-reported in the same way: the page issues it before the browser checks the frame, and Orbit verifies the receipt and the account, not that the frame was drawn. What stands between a script and the numbers is the account (a real, non-guest one is needed) and the one-per-hour limit below.

- At most 120 rows of each kind per App version in each clock minute (the UTC minute the row happened in: 12:00:00 to 12:00:59). The kinds are counted separately, each with its own 120: page openings (`open`, written by a page load or by a receipt for an opening that was never stored; a receipt for a stored opening only updates it), Discover impressions (`impression`, `template_impression`), Discover openings (`discover_open`, `template_open`) and saves (`star`, `template_star`). A flood of one kind therefore never takes the room of another, and the most one App version can store in a minute is 120 times the number of kinds. The surplus is not stored. PostHog still counts a surplus page opening, impression or Discover opening (they are exported before the database decides), but NOT a surplus save: a save is exported only when it is a new fact (the first save of that App version by that member, inside the minute's budget), so a repeat or an over-budget save is never exported. The minute is a bucket on the clock, not a window that slides back from the new row, on purpose: a write that was held up and commits after later ones still lands in its own minute and cannot make a 121st row there, which a sliding window cannot promise when rows arrive out of order. The cost, stated here so nobody relies on the older wording: across a minute boundary the same App version can store up to 240 rows of one kind in a short interval (120 at the end of one minute, 120 at the start of the next); each bucket is still bounded and writes are still serialized per App version. This does not bypass the verification of a render.
- At most 60 verified guest renders per App version in any one minute.
- One verified render per account per App version per hour, even from new openings. A second render by the same account adds nothing to "how many different people saw this", and each one would move the App's last verified render time.
- An opening that never rendered is deleted after 30 days (an hourly, bounded sweep run by whichever process writes). It can no longer become evidence, because its receipt lives 10 minutes. Rendered openings, shares, publications and copies are the record and stay.
- The receipt budget (512 per 5 seconds per process) keeps 256 of them for game receipts, whose Orbit service token has been checked. Every public receipt, with a session id or without, is unauthenticated until Orbit looks the session up, so it shares the other 256 and gets 32 per App. A script minting public receipts, or inventing sessions, can use up only the public share of one App.

`eraseFactsOfPerson(userId)` deletes every fact that names an Orbit account. Account deletion must call it, and ask PostHog to delete the person whose `distinct_id` is `HMAC(userId)` (see `personHash`). Orbit has no account deletion today, so nothing calls it yet.

The limits are enforced in the database. Each write that spends a limit runs in one transaction that first takes a transaction-level advisory lock for its App version (`pg_advisory_xact_lock`), so two Orbit workers cannot both read a budget as unspent before either has written. A single statement is not enough at PostgreSQL's default isolation level.

## Do Not Track

A request that carries `DNT: 1` or `Sec-GPC: 1` sends nothing to PostHog: the public page, the receipt and every route that sees the browser's own headers. The facts above are Orbit's own first-party records (they decide whether a render counts), so they are still kept. A call a server makes on someone's behalf does not carry the browser's headers, so **it exports nothing unless it says it checked them**: `X-Artifact-Privacy: allowed`, sent only when the browser's own request had neither `DNT: 1` nor `Sec-GPC: 1`. This covers every `/api/artifacts` route the game and bot servers call, the game's render receipt, and Discover's impressions, opens and saves. A Brick making, changing or reading a page has no browser to check, so the bot server does not send the header and none of those is exported: no `artifact_made` with `made_by: brick`, and nothing for a Brick's change, read or refused read. A caller that does send `allowed` for a Brick's make, as the dev check below does, gets that event. Older game servers send nothing and so export nothing; Orbit's own facts are the same either way.

## Popular Apps by version

These are read-only HogQL examples for internal use. Replace the two illustrative UTC dates with the start and exclusive end of the period. Count each account once across the entire period for one App version, even if it opened on several days or surfaces. This query counts each version on its own; Discover's public numbers instead keep a creation's history across versions (below). This query describes the versions people saw and does not determine whether an App may be listed.

```sql
SELECT properties.artifact_hash AS app_hash,
       properties.version AS app_version,
       uniqExact(distinct_id) AS people
FROM events
WHERE event = 'artifact_rendered'
  AND properties.viewer = 'person'
  AND distinct_id != 'guest'
  AND timestamp >= toDateTime('2026-12-01 00:00:00', 'UTC')
  AND timestamp <  toDateTime('2026-12-08 00:00:00', 'UTC')
GROUP BY properties.artifact_hash, properties.version
ORDER BY people DESC, app_hash, app_version
```

## Render coverage

This is a diagnostic ratio of matched openings. It counts individual opening ids, with separate rows for people and guests. Guest traffic cannot identify distinct people. A receipt without its original opening in the export cannot raise coverage. The inner query selects the cohort by **open time**, so a matching render just after the period still counts. Wait for in-flight reports before interpreting the last period. An unmatched opening can mean missing evidence or missing telemetry.

```sql
SELECT app_hash, app_version, surface_name, viewer_class,
       count() AS openings,
       sum(render_seen) AS matched_openings,
       sum(render_seen) / nullIf(count(), 0) AS coverage
FROM (
    SELECT properties.artifact_hash AS app_hash,
           properties.version AS app_version,
           properties.surface AS surface_name,
           properties.viewer AS viewer_class,
           properties.opening_id AS opening_key,
           distinct_id,
           max(if(event = 'artifact_rendered', 1, 0)) AS render_seen
    FROM events
    WHERE event IN ('artifact_opened', 'artifact_rendered')
      AND properties.viewer IN ('person', 'guest')
      AND properties.opening_id IS NOT NULL
      AND timestamp >= toDateTime('2026-12-01 00:00:00', 'UTC')
    GROUP BY properties.artifact_hash, properties.version, properties.surface,
             properties.viewer, properties.opening_id, distinct_id
    HAVING countIf(event = 'artifact_opened'
                   AND timestamp < toDateTime('2026-12-08 00:00:00', 'UTC')) > 0
) AS pairs
GROUP BY app_hash, app_version, surface_name, viewer_class
ORDER BY app_hash, app_version, surface_name, viewer_class
```

## Local proof and the dev check

Run `npx jest --runInBand --testPathPatterns='artifact|owned-results|release-manifest|shared-page-policy'` locally. Tests use invented names and local doubles. The HTTP smoke script, `node scripts/dev-artifact-measurement.mjs`, is for an authorized dev run only. It expects the existing test accounts `apps-owner@example.test` and `apps-reader@example.test`, a test Brick that `apps-owner@example.test` owns (nearby chat access is not enough: creating through a room-less Brick is refused with HTTP 403 for anyone else), and the dev credentials `DEV_ADMIN_API_TOKEN` and `DEV_ARTIFACT_BOT_ID`. It creates one sample, opens it for the other person, makes it public, publishes it, visits the public link anonymously and removes its own sample. It prints the expected event names. It never simulates a render or reads PostHog.

## What Orbit keeps

`artifact_facts` stores successful opens, sharing transitions, publications, withdrawals and completed copies with their own occurrence times, Orbit ids and versions. On opens, the primary key is the opening UUID. On copies the destination and source versions are independent. These are historical observations. A lookup still checks for a live App. Orbit keeps no guest identifier. Recording runs even when PostHog is unconfigured. The write queue uses a separate serial database pool with the [OpenTelemetry queue bound](https://github.com/open-telemetry/opentelemetry-specification/blob/main/specification/logs/sdk.md#batching-processor) and [OTLP export deadline](https://github.com/open-telemetry/opentelemetry-specification/blob/main/specification/protocol/exporter.md#configuration-options). Database failures and overload drop work without retrying on the request pool.

A host keeps the signed receipt outside the sandbox. Orbit checks its surface, App, version, opening UUID, time and viewer. Game also binds the original account to prevent a changed identifier from switching accounts. Public navigation with an authenticated session needs that same live session. Only the trusted game server can vouch for a game viewer. The public host posts back to the same origin. The box keeps its existing sandbox and `connect-src 'none'`. No App message can redeem a receipt.

The receipt lifetime follows the [OAuth single-use code guidance](https://github.com/oauth-wg/oauth-v2-1/blob/main/draft-ietf-oauth-v2-1.md#L1819-L1824). The report body uses the [Fetch keepalive byte budget](https://github.com/whatwg/fetch/blob/main/fetch.bs#L6207). Before a database lookup, Orbit admits one report per viewer, App and version per interval, and at most one batch per process in that interval. The interval and batch size come from [OpenTelemetry's batch processor](https://github.com/open-telemetry/opentelemetry-specification/blob/main/specification/trace/sdk.md#L1167-L1174). Public guests have only an opening id. The rate bound is local to a process. The database rejects duplicate receipts across processes.

A single statement handles either arrival order. A verified receipt may reach Orbit before the background open write. Only an accepted signed-in non-owner sets `verified_rendered_at` and can advance `artifact_renders.last_verified_non_owner_render_at`. Owners, review accounts (Discover super admins), Bricks, missing or expired versions, retries, preloads and failed loads cannot advance that time. Anonymous receipts fill only `anonymous_rendered_at`. An absent row or null timestamp means unknown. Use the per-version facts for comparisons. The per-App time alone cannot indicate a version's popularity.

### Coverage limits

The parent checks a visible draw and positive evidence of it. A public Markdown document uses its existing policy-pinned layout measurement. A frame's load callback alone fires on errors too, and Chromium hides the status of a file on another origin, so for a URL frame only the page itself can say it was drawn: it posts `universe-artifact-drawn` to the page around it, and only a message from that frame's own window counts. The public page asks again when its frame loads, forgets what was said before that, and reports nothing after a second load. The game counts the first such message of an opening, or for a picture the decoded image from the address that was asked for. A page served without the line, and a public drawing shown as a file, stay opens with unknown render status. The message is the App's own word: a running App could send it itself. Do not interpret an unmatched opening as a failed page or compare formats without checking coverage.

[The database tests](../../__tests__/migrations/artifact-facts.test.ts) run the migrations on disposable PGlite and check both write orders, ownership, missing evidence and distinct people across multiple days. The [endpoint tests](../../__tests__/api/artifacts/artifact-render.test.ts) and [public host tests](../../__tests__/components/public-artifact-render.test.tsx) cover the trust boundary and exclusions.

## Public numbers in Discover

[lib/discover-counts.ts](../../lib/discover-counts.ts) holds the rules and [lib/discover-rank.ts](../../lib/discover-rank.ts) the ordering. A star is public only when the person's game said so (`counted_at`); every earlier save stays private. "People who opened it" are different accounts, one each across versions, from verified renders of openings with `public_open`: the page was on Discover and the window was not opened from a chat. Guests, the maker and accounts under a week old never count. No number below five leaves Orbit, only what is on Discover now has numbers, and nobody is ever named. Rows and places are worked out over whole UTC days.
