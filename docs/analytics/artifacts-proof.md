# Apps measurement verification

The [event dictionary and queries](artifacts.md) cover both Orbit commits. These checks used disposable accounts, local fixtures and simulated PostHog responses. No deployed server or PostHog project was used.

## Tests

| Check | Evidence |
| --- | --- |
| Event contract and transport | [Payload and queue tests](../../__tests__/lib/artifact-analytics.test.ts), [startup](../../__tests__/lib/artifact-analytics-startup.test.ts), [single-App lookup](../../__tests__/api/artifact-analytics-lookup.test.ts) |
| Route behavior with an unreachable host, pending fetch, HTTP 500 or absent key | [Real App handlers](../../__tests__/api/artifacts/measurement.test.ts), [public page](../../__tests__/app/artifact-analytics-public-outages.test.ts). The tests hold the first export open while other requests complete. |
| Previews, speculative loads, owners, guests and Brick reads | [Public request tests](../../__tests__/app/artifact-analytics-public.test.ts), [window tests](../../__tests__/api/artifacts/measurement.test.ts) |
| Host view, visibility, error and retry cases | [Public host tests](../../__tests__/components/public-artifact-render.test.tsx) |
| Account, session, opening, origin, replay and rate checks | [Receipt tests](../../__tests__/api/artifacts/artifact-render.test.ts) |
| Storage, real open and receipt endpoints, distinct people across days, version separation and unknown values | [Assertions](../../__tests__/migrations/artifact-facts.test.ts), [migrated database harness](../../__tests__/helpers/run-artifact-facts.ts) |
| Dev smoke script | [Mocked command tests](../../__tests__/scripts/dev-artifact-measurement.test.js). The actual dev command was never run. |

On the first commit, 631 tests passed. On the combined tree, 717 passed. Each selected run also had two pre-existing skips and thirteen existing todo cases. The command is in the [local proof section](artifacts.md#local-proof-and-the-dev-check). ESLint and targeted TypeScript checks covered changed files and their imports. The whole-project TypeScript process exceeded the local memory limit.

### Database concurrency

The database tests run on PGlite by default and, in the [database tests workflow](../../.github/workflows/db-tests.yml), on the job's real Postgres (`CREDIT_BOOKS_PG`), so the same assertions are checked on both.

In addition to the PGlite test, a disposable PostgreSQL 19 instance applied all 243 migrations. Prisma's schema comparison found no difference. Each race held a table lock until separate database sessions were waiting in `pg_locks`, then released them together. The last time matched the maximum verified time. Repeating the same receipt afterwards never won.

| Scenario | Concurrent operations | Accepted receipts | Verified rows | Anonymous rows | Per-App time rows |
| --- | ---: | ---: | ---: | ---: | ---: |
| Opening recorded first | 8 | 1 | 1 | 0 | 1 |
| Receipt first | 8 | 1 | 1 | 0 | 1 |
| Opening insert racing the receipts | 9 | 1 | 1 | 0 | 1 |
| Guest | 8 | 1 | 0 | 1 | 0 |
| Owner | 8 | 0 | 0 | 0 | 0 |
| Different opening ids (run before the one-per-account-per-hour limit below; today one is accepted) | 8 | 8 | 8 | 0 | 1 |

### Browser and query limits

Chromium 158 on local origins reported HTTP status 200 and 404 for same-origin frames. A visible Markdown document and a successful same-origin frame each reported once. A failed frame, including one sending a readiness message, did not report. A signed reader advanced the database time while a guest wrote only an anonymous receipt. Owners and reviewers did neither.

Cross-origin HTML and SVG frames exposed status 0 for both 200 and 404, including with CORS and Timing-Allow-Origin. Both fired load. Even equal-sized error and success bodies were indistinguishable. These opens remain unverified. No sandbox or network policy changed.

The [HogQL examples](artifacts.md#popular-apps-by-version) were checked with equivalent local SQL on invented repeated, late, unmatched, anonymous and cross-version samples. This checks the grouping and cohort logic. The queries were not run on PostHog.

## Mutation checks

Each change below was applied independently and the named tests failed. Originals were restored and rerun. Line numbers refer to this combined Orbit tree unless marked first commit. A reversed publication pair, a copied source version and an unchanged withdrawal initially had indistinguishable fixtures. Different version numbers and a direct check of the recorded facts made those same mutations fail.

| File | Lines changed in isolation | What the failing test detected |
| --- | --- | --- |
| [events.ts](../../lib/artifact-analytics/events.ts) | 6, 10, 17, 22, 39, 42, 54, 62–63, 73, 76, 78–79, 82, 88–89 | Invalid version, arbitrary opening id, new optional property, arbitrary reason, either raw id, legacy host, client IP, redirects, absent key, unfiltered input, actor identity, reused id, wrong time, GeoIP or profile processing |
| [identity.ts](../../lib/artifact-analytics/identity.ts) | 6 | Wrong derivation label, collisions or unstable hash |
| [transport.ts](../../lib/artifact-analytics/transport.ts) | 16, 18, 26, 28 | Missing deadline, retry, unbounded queue or inline fetch |
| [instrumentation.ts](../../instrumentation.ts) and [lookup](../../app/api/admin/artifact-analytics/lookup/route.ts) | 7 and 10, 23, 30, 36, 44 | Repeated missing-key log, ambiguous input, wrong match, caching, ordinary user access or excess fields |
| [Access checks](../../lib/artifacts.ts) and [observation](../../lib/artifact-analytics/observation.ts) | 351, 365 and 26 | Lost previous state or change actor, destination overwriting source |
| [routes.ts](../../lib/artifact-analytics/routes.ts) | 24, 33, 43–44, 46, 48–49, 54, 57, 62, 66–67, 69, 73, 76, 79, 98 | Lost or misattributed actions, missing or mismatched receipt, pinned draft mix-up, change-only rights, no-ops or lookups counted |
| [record.ts](../../lib/artifact-analytics/record.ts) and [promotion](../../app/api/workbench/outputs/[id]/artifact/route.ts) | 8, 21–22 and 27 | No scheduling, missing export or facts, repeated promotion |
| [Public server](../../lib/artifact-analytics/public.ts) and [page](../../app/a/[id]/page.tsx) | First commit 15, 19, 23, 34–35, 37, 48, 51, 53, 58 and 56. Combined 63–64 and 59 | Preview, preload, actor, session, scheduling, refusal, surface, missing signal or incorrect receipt binding |
| [Public host](../../components/public-artifact-render.tsx) and [mount](../../components/public-artifact.tsx) | 12, 15–16, 25, 29–30, 36, 38, 42, 57–58, 71, 77, 79, 84, 95, 98 and 97 | Visibility, load, layout, matching frame status, session, redirect, speculative navigation, redraw, failure or unmount |
| [render.ts](../../lib/artifact-analytics/render.ts) | 27, 29, 37, 52, 70, 72, 78, 85, 90, 100, 103–105, 109–111, 115 | Changed viewer, App, version, opening, time or session, stripped proof, rate limits, guest, reviewer, owner, Brick and replay |
| [Receipt route](../../app/api/artifacts/[id]/render/route.ts) | 11, 26, 36, 43, 54–55, 57, 67 | Unexpected fields, body bound, media type, service token, origin, auth or failure response |
| [facts.ts](../../lib/artifact-analytics/facts.ts) | 36, 40, 51, 54, 63, 71, 78, 90, 96–99, 101, 106–109, 113, 115 | Overload, failed write, guest separation, early receipt, sharing and publish direction, unknown source, eligible viewer, expiry, binding, duplicate claim or clock regression |
| [Migration](../../prisma/migrations/20261217010000_artifact_facts/migration.sql) | 3, 60 | Missing lock window start or reset |
| [Dev script](../../scripts/dev-artifact-measurement.mjs) | 13, 49, 57, 63, 67–68, 73, 77 | Same account, wrong sample, lookup, omitted publish, wrong page request or result, leaked id or missing cleanup |
| [Queries](artifacts.md) | 44, 47, 51, 78–79 | Local SQL equivalent counted repeat visitors, wrong viewer classes, different versions together or unmatched receipts |
