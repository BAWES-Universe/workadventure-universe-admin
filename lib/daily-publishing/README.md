# Daily publishing · Orbit handoff

## What writes the record

Each of these writes it in its own transaction, so neither lands without the other: publish, unpublish, restoring a version of a page open by link, taking a page off link sharing or putting a published one back, deleting a public page (`lib/artifact-service.ts`), and adding or updating a team copy (`lib/library-service.ts`). Only a publish can earn a day. The Game may send the person's zone in the `X-Time-Zone` header on publish, add and update; one that cannot be used is ignored. A new action that publishes or withdraws a page has to record it the same way.

Old work does not earn again: a restored copy is the same work as the version it copied (`artifact_versions.restored_from`), what a link that showed every change had shown stays shown (`shown_before`), and so does a copy of one's own public page. A copy of someone else's page is a project of the copier's own.

## Calling recordPublish

- In the same transaction as a successful, authorized publication, call `recordPublish(tx, event)` from `./record`. No browser route can award days. The caller must validate the source version and team target under its normal ownership and access rules. Use the signed-in requester's Orbit user ID. Set `trigger` to `person`. Reserve `brick_request` for an explicit human instruction. Never call from a scheduled task, draft, check completion or failed attempt.
- Give the logical action one stable request ID across concurrent submissions and retries. Replaying the same request returns the original receipt. Use the server's success instant and send the Game's IANA zone on the first action, including direct publishing outside Yours. Without an explicit zone the last saved Game zone applies. UTC is the fallback only when neither is known. Past dates never move.
- Pass the artifact ID and source version of the maker's own project. A remix uses its own artifact ID. Capture `previouslyPublished` from the version **before** the write, so older releases cannot be republished for credit. For a Library addition or update use action `publish`, destination `library`, the Universe ID, the independent team copy ID and `teamCopyVersion`, the exact Library revision (`library_item_versions.number`) that the action committed: one source version can have several revisions, and the team calendar opens the recorded one. Use `share`, `relist`, `unpublish` or `restore` for non-earning changes. Preserve restore provenance when a restore creates a new number.
- Use `dayEarned` to celebrate a newly completed day, then refresh `me` for the current local date. A replay can return yesterday’s receipt. `teamDayEarned` is separate. Keep all record fields private to the service. Recheck both membership and item access on opening.

## Reads

Game calls POST under `/api/daily-publishing/` with the server credential. `me`, `team`, `note` and `pin` take the session's person and timeZone. `team` adds teamId. `note` takes date and note (empty clears). `pin` takes artifactId, version and why (null clears). `profile` accepts userId and returns only still-public pinned versions. A historical version is never made public by a pin. Public comparisons need a separate sharing mechanism for older versions.

The read side consumes the existing Limits JSON at `bot-limits.dailyPublishing`, with optional `pointsPerDay` and `streakFreezes` (available missed days in a run). There are no configured rewards in this migration. The Limits editor and its write path need to support and retain those keys before configuration. Points are null until set. Totals and streaks derive from distinct earned days using current settings. The private aggregate `repeatPublishing(tx)` reports first publishers observed in this record and how many returned to the same first project on a later local day.

Run the daily-publishing suites with ROLES_DB_TEST=yes on a throwaway migrated database. The access suite exercises #1099's required columns with temporary tables. After rebasing, run the real Library flow before release. To roll back the code, remove callers first, then revert the routes and service. Retain the additive tables and migration history.

## Text, ids and what a read writes

- **Size of text.** A note is at most 2,200 characters (the Instagram caption limit) and the reason of a pin at most 280 (the X post limit for free accounts), both counted before cleaning; a body is read up to 32 KiB and refused with 413 beyond it. Control characters and the marks that flip text direction are removed; a reason is one line. Orbit returns the text as typed and cleaned, never as markup: the Game must show both fields as plain text (the Svelte screens of Game #2283 do) and must never insert them as HTML.
- **Ids.** `me` returns the signed-in person's Orbit user ID and `profile` takes one: they are internal ids, not public handles. The Game must not put one in a public link or address. A public handle needs a stored column and a way to find a person by it, which no screen asks for yet.
- **What a pin makes findable.** A pin lists a link-only App on a public profile: its id is its link. The owner does this on purpose, one App at a time, and the Game's pin screen says that anyone who sees the profile can open the version.
- **What a read writes.** The first visit of a person makes their `daily_publishers` row (their zone); a later read writes only when the zone they send differs from the saved one. Reads never write notes, pins or publications. A pin or a note takes the person's `daily_publishers` row lock (the same row `recordPublish` takes) before it checks what is published, so a pin cannot land after an unpublish that ran at the same moment.
- **A pin and its publication.** A pin keeps the moment the version was published (`artifacts.published_at`). If the page is withdrawn and published again, even as the same version, that moment is new and the pin is not shown until the owner chooses it again. This holds whichever service published or withdrew the page.
- **Team view.** After reading the activity, the roster is checked again; a member whose access ended meanwhile, or the viewer, is not shown.
