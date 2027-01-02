# Orbit 0.5.x: the migrations the current release line ships

`prisma/migration-manifest.json` is the exact list of migration directories that deploy with the current release line: 0.5.0 and every migration added for the releases after it (the file keeps its 0.5.0 name; the newest migrations, for 0.5.9, are at the end of the list). This page explains it. The list below is written from
the directory by `node scripts/migration-manifest.mjs --write`, and `__tests__/migrations/release-manifest.test.ts` fails when the directory, the manifest
or this list drift apart, so what a reviewer reads is what `prisma migrate deploy` runs.

- **The oldest database this list is tested from:** v0.3.44, 77 migrations (`baseline` in the manifest).
- **Before 0.5.9:** `main` carries 242 migrations, the last `20261216150000_computer_files_save_began_at`, so a production database that is level with `main` applies every name after that one in the list at the end of this page (`shipping.count` in the manifest is how many it has once it is done). Check before deploying: `SELECT count(DISTINCT migration_name), max(migration_name) FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL;`. If it does not answer 242 and that name, find out which release the database is on before going on. Prisma applies the ones a database has not run, in name order; production's own list is its recorded migrations.
- `prisma migrate deploy` is the only command used to deploy. It never resets, never drops anything that is not in a migration's own SQL, and stops at the first
  migration that fails (a failed one is recorded and the next deploy refuses until it is looked at).

## Cutover for 0.5.15: in this order

No server has to stop first and there is no new server setting. Deploy Orbit first; the game's release follows it. The 6 new migrations are every name in `prisma/migration-manifest.json` that the live `main` does not have: `20261231102000_discover_reason_causes`, `20261231103000_library_follows`, `20261231105500_maker_words_from_older_orbit`, `20261231110000_discover_maker_pages_always_on`, `20261231132000_profile_pin_order` and `20270101080000_picture_heavy_games_again`.

1. Take a database backup.
2. Deploy Orbit. Its migrations run as it starts. If one gives up (`55P03`), run `prisma migrate resolve --rolled-back <migration name>`, then deploy again.
3. Compare the migration names as in step 3 of "Cutover for 0.5.11". Check that the site answers and that no old Orbit container is still running.
4. At least three minutes after the last old Orbit stopped, put back in line the pictures it may have used up while both ran (production data: the owner approves it first):
   `UPDATE preview_jobs j SET state='waiting',tries=0,lease=NULL,lease_until=NULL,not_before=now() WHERE j.kind='still' AND j.method=3 AND (j.state='rest' OR (j.state IN ('waiting','running') AND j.tries>0 AND (j.lease_until IS NULL OR j.lease_until<=now())) OR (j.state='done' AND (EXISTS(SELECT 1 FROM artifact_versions v JOIN artifacts a ON a.id=v.artifact_id WHERE v.id=j.target AND v.blank AND a.kind='app') OR EXISTS(SELECT 1 FROM library_item_versions l JOIN library_items i ON i.id=l.item_id WHERE l.id=j.target AND i.kind='app'))));`
   A team's copy does not say whether its card is a title, so every finished team app picture is taken again.

Going back to the Orbit before this one, after this one has served:

Before the older Orbit serves, put two guards in the database (production data: the owner approves it first):

```sql
CREATE FUNCTION hold_maker_saves() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'maker pages cannot be saved while Orbit is rolled back'; END $$;
CREATE TRIGGER discover_makers_held BEFORE INSERT OR UPDATE OF bio ON discover_makers FOR EACH ROW EXECUTE FUNCTION hold_maker_saves();
CREATE FUNCTION mark_maker_withdrawal() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.maker_removed_at := NEW.withdrawn_at; NEW.follows_since := NULL; RETURN NEW; END $$;
CREATE TRIGGER library_items_maker_withdrawal BEFORE UPDATE ON library_items FOR EACH ROW WHEN (OLD.withdrawn_at IS NULL AND NEW.withdrawn_at IS NOT NULL AND NEW.withdrawn_by_id = NEW.added_by_id AND NEW.platform_removed_at IS NULL) EXECUTE FUNCTION mark_maker_withdrawal();
```

- The first one: a maker page keeps its own copy of a name and bio, which the older game's form offers even after the profile has changed or removed them, and saving there would publish them. While the guard is in place that form says it could not save, so to take words off a page that is on, hide it. Hiding still works, and so does saving a profile.
- The second one: the older Orbit does not note that a maker took their own item out of a Library. The guard notes it as it happens, so that only the maker can put the item back once this Orbit serves again, and no later publish reaches it.
- Once this Orbit serves again and no container of the older one is running, drop both. Until then this Orbit cannot make a maker page or change an address either:

```sql
DROP TRIGGER discover_makers_held ON discover_makers; DROP FUNCTION hold_maker_saves();
DROP TRIGGER library_items_maker_withdrawal ON library_items; DROP FUNCTION mark_maker_withdrawal();
```

What else differs:

- `20261231110000_discover_maker_pages_always_on` turns off a saved maker name that is the account's own. The older Orbit reads that as "page off", so those maker pages do not show until this Orbit serves again. Nothing is deleted.
- It does not fill the new Library and pin columns; they stay empty for what it writes.
- A team manager on the older Orbit can still bring back an item its maker had taken out. Once this Orbit serves again, go through these with their makers: `SELECT "id", "source_artifact_id" FROM "library_items" WHERE "withdrawn_at" IS NULL AND "maker_removed_at" IS NOT NULL;`

## Cutover for 0.5.14: in this order

No server has to stop first. There is no new migration and no new server setting.

1. Take a database backup.
2. Deploy Orbit. Check that the site answers and that no old Orbit container is still running.
3. Then deploy the game.

Going back to the Orbit before this one is safe: nothing in the database changed.

## Cutover for 0.5.12: in this order

No server has to stop first. The 9 new migrations are every name in `prisma/migration-manifest.json` that the live `main` does not have: `20261226170000_universe_emojis`, `20261230190000_artifact_name_off_carried_over`, `20261230210000_version_previews`, `20261230211000_file_previews`, `20261230212000_bot_files_owner_index`, `20261230213000_file_origin_copies`, `20261231100000_brick_device_longer_keys`, `20261231101000_file_origin_deleted_files` and `20261231105000_own_cover_moves_with_page`. Read each one's note under "The list" for what it locks and what to do after a lock timeout.

1. Take a database backup.
2. Deploy Orbit. Its migrations run as it starts. If one gives up (`55P03`), run `prisma migrate resolve --rolled-back <migration name>`, then deploy again. Do not save roles until the old container has stopped (see `universe_emojis`).
3. Compare the migration names as in step 3 of "Cutover for 0.5.11". Check that the site answers and that no old Orbit container is still running.
4. Only then deploy the game. To take the release back, take the game back first.
5. On the preview host, install the name lookup file for the moving-preview service if that service is installed there: see "Owner installation" in `docs/artifact-clips.md`. Without the service there is nothing to do.

Going back to the Orbit before this one, after this one has served:

- It refuses to make a page "Just you" when the page has an uploaded cover (`own_cover_moves_with_page`): the change fails and nothing is lost. Keep this Orbit serving for that.
- It cannot restore a file from Deleted files that this Orbit put there. The entry stays; restore it once this Orbit serves again. Do not empty Deleted files to go back.
- It reads the old per-page "Show my name" value, so a name turned off here can show on an older page until this Orbit serves again.

No new server setting is required. Leave `BRICK_DEVICE_GATEWAY_TOKEN`, `BRICK_DEVICE_TEST_ACCOUNTS`, `BRICK_DEVICE_HOST` and `BRICK_DEVICE_SEALED_KEYS` unset in production.

## Cutover for 0.5.11: in this order

No server has to stop first. The 25 new migrations are every name in `prisma/migration-manifest.json` that the live `main` does not have, from `20261217120000_discover_collections` to `20261230130000_task_call_counted_once`; they are not one unbroken run of numbers in "The list". They add tables, columns, indexes and triggers. Two also change what was there: `20261223110000_brick_member_key` remakes `bots_ai_usage.provider_id` so that removing an AI key keeps its usage rows, and `20261227150000_brick_report_cases` replaces a unique index on report problems. Read each one's note under "The list" for what it locks.

While the old and new Orbit run side by side, `20261230120000_drive_trash_guard` keeps Deleted files safe: the database refuses the old Orbit handing the bot server a file that waits there, so its removal poll may fail once or twice until it has stopped. `20261230130000_task_call_counted_once` does the same for usage: a report of a goal or task call that the new Orbit has counted is refused when it reaches the old one too, which logs it as an error.

1. Take a database backup.
2. Deploy Orbit. Its migrations run as it starts, and most wait at most 5 s for a lock. If one gives up (`55P03`), run `prisma migrate resolve --rolled-back <migration name>`, then deploy again.
3. Compare the names, not the number: one name too many would hide one that is missing. From the repository root:
   `psql -At "$DATABASE_URL" -c "SELECT DISTINCT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL" | LC_ALL=C sort > applied.txt`, then
   `node -p "require('./prisma/migration-manifest.json').shipping.migrations.join('\n')" | LC_ALL=C sort > expected.txt`, then `diff expected.txt applied.txt`.
   It prints nothing; look into any line it prints before going on. Then `SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NULL AND rolled_back_at IS NULL;` answers nothing. Check that the site answers and that no old Orbit container is still running.
4. Only then deploy the game. To take the release back, take the game back first.
5. Look at one shared page card: it shows its picture. The new Orbit container is on the `coolify` network only.

Leave `BRICK_DEVICE_GATEWAY_TOKEN` and `BRICK_DEVICE_TEST_ACCOUNTS` unset in production: the device gateway is refused and no new device can be linked (a signed-in person can still ask for their own list, which is empty). Add no model for the voice check: no released game asks it yet (`docs/decisions/voice.md`). Going back to an older Orbit after this one has served: read "Rolling Orbit back below `20261227150000_brick_report_cases`" and "Going back to an Orbit from before the Drive" first.

## Cutover for 0.5.9: in this order

Read the whole list before the first step. The details are further down under each migration's name.

**Before the day, or before step 1**

- `UPLOADER_URL` and the two bucket addresses are set on the new Orbit, after the host check (see "Before this Orbit deploys, set `UPLOADER_URL`").
- `BOT_SERVICE_TOKEN` stays the same on Orbit and on the bot servers through the whole deploy: what a stopping bot server could not save is sealed with a key made from it, and another token cannot open it.
- Pick a quiet time. `20261224090000_bot_file_upload_proven` holds `bot_files` locked, reads too, until it has marked the old rows (`SELECT count(*) FROM bot_files;` says how many it reads), and `20261222120000_bot_rows_without_email` holds back writes of Brick memory, Forgets and files while it moves them.
- Write down the answer of the email count under `20261222120000_bot_rows_without_email`.
- The live bot server's container is given 40 s to stop (at least 30; Docker's default is 10), or a new bot server is killed before it has saved.
- The new game's map storage saves open rooms as it stops: give its container at least 90 s. `back` and `map-storage` need the same `SECRET_KEY`, and `back` needs `PUBLIC_MAP_STORAGE_URL`.
- The game is closed from step 2 until step 8. Say so to the people who use it.
- Save the check under step 3 as `cutover-check.ts` on the game's host. Write down the map storage's public address (`PUBLIC_MAP_STORAGE_URL`, as the live Orbit has it) and every host name people open the game at.

**The deploy**

1. Stop every bot server while the old Orbit still serves, so what it saves on the way out arrives, and check that each one has stopped. Do not start an old bot server again at any point after this.
2. Stop the game's `play` and `back` containers and check that they have stopped. **Leave `map-storage` running.** This closes the game, so no new room edit can start. Until the new game is up, upload no map and change no room's map or address.
3. Wait one minute, then prove that the latest room edits are stored. The live map storage saves a room up to 15 s after an edit, does not save when it stops and does not retry a save that failed, so waiting alone proves nothing. The stored files are not a full list of rooms either: the server can still hold a room whose file is gone. So the check also takes Orbit's rooms from Orbit's database, and the rooms edited since the map storage started from its log. Run this as one block (the `&&` stops at the first command that fails, so the check never reads an old or half-written list; `psql` does not take a `?schema=` ending on the URL):

   ```sh
   psql "<Orbit's database URL>" -c "COPY (SELECT u.slug || '/' || w.slug || '/' || r.slug, r.wam_url FROM rooms r JOIN worlds w ON w.id = r.world_id JOIN universes u ON u.id = w.universe_id ORDER BY 1) TO STDOUT" > orbit-rooms.tsv &&
   docker logs <map-storage container> > map-storage.log 2>&1 &&
   sed -n 's/^.*\] saving map //p' map-storage.log > edited-rooms.txt &&
   docker exec -i <map-storage container> sh -c 'cat > /tmp/orbit-rooms.tsv' < orbit-rooms.tsv &&
   docker exec -i <map-storage container> sh -c 'cat > /tmp/edited-rooms.txt' < edited-rooms.txt &&
   docker exec -i <map-storage container> sh -c 'cat > /tmp/cutover-check.ts' < cutover-check.ts &&
   docker exec -w /usr/src/map-storage <map-storage container> npx tsx /tmp/cutover-check.ts save <PUBLIC_MAP_STORAGE_URL> <game host> [more game hosts]
   ```

   It asks the running server for every stored room, every room Orbit lists (at each game host, and at the address Orbit last gave the game) and every room in the log. It writes what the server holds over a stored file that differs or is gone (`RESTORED` names a file that was gone, see below), reads the file back and compares. **Go on only when it ends `N rooms checked, 0 not proven saved` and N is not 0.** A `NOT SAVED` line means that room is not proven: fix the disk or bucket and run it again. `NOT PROVEN` means no room on Orbit's list was found, so the address or a host is wrong. The one exception is an installation that has never held a room file: it ends `0 rooms checked` with `NOT PROVEN`, and you go on only after looking in the bucket or on the disk yourself and finding no `.wam` file.

   **Look at every `RESTORED` line, from every run.** The old server can still hold a room that was deleted or renamed on purpose, and the check writes its file back. Note those, and delete their files again after step 4, when the old map storage is stopped.

   **Do not go on if the block stops before the check ran, or if you cannot name every host the game is opened at**: the check then cannot cover every room. The log only adds rooms to the list (one renamed since the server started, say), as far back as Docker has kept it. Do not stop, restart or redeploy this map storage before the check passes: an edit that is not stored exists only in its memory. If it cannot pass today, leave it running and postpone the release.
4. Stop the old `map-storage`. With it down, the new Orbit cannot change a map, so nothing lands on the old server.
5. Check that no transaction has been open for long: `SELECT pid, now() - xact_start AS open_for, state, left(query, 80) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND now() - xact_start > interval '5 seconds' ORDER BY 2 DESC;` answers no row. Four migrations that lock tables in use set no lock timeout and would wait for one without end while everything else queues behind them: `20261222120500_bot_memory_forgets_done` (Forgets), `20261222170000_friend_request_reason` (friendships), `20261224170000_player_blocks` and `20261226200000_player_block_order` (both `users`, so sign-in and profile writes). The index builds wait for open transactions too.
6. Deploy Orbit. If the new Orbit does not come up, fix forward and redeploy it: do not leave the old one serving.
7. Check that every migration in the list is recorded as finished (the query above answers the manifest's `shipping.count`) and that no old Orbit instance is still running. Until then, do not use a Brick's Forget.
8. Deploy the new game right away: that starts the new bot servers.
9. Editing is back once the new game is up. Open a room that was edited shortly before step 2 and check that the edit is there, then tell people.

`cutover-check.ts`, for step 3:

```ts
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { fileSystem } from "/usr/src/map-storage/src/fileSystem";
import { USE_DOMAIN_NAME_IN_PATH } from "/usr/src/map-storage/src/Enum/EnvironmentVariable";
import { mapPathUsingDomainWithPrefix } from "/usr/src/map-storage/src/Services/PathMapper";

async function main() {
    const args = process.argv.slice(2);
    const save = args[0] === "save";
    const [publicUrl, ...hosts] = save ? args.slice(1) : args;
    if (!publicUrl || hosts.length === 0) throw new Error("give the map storage's public address and every game host");

    // The name the server keeps a room under, worked out from its address the way the server does it.
    const keyOf = (wamUrl: string) => {
        // Orbit can hold an old address with no host in it: read it against the public address, taken as a folder.
        const url = new URL(wamUrl, publicUrl.replace(/\/?$/, "/"));
        return mapPathUsingDomainWithPrefix(url.pathname, url.hostname);
    };
    const rows = await lines("/tmp/orbit-rooms.tsv");
    const listed = new Set<string>();
    for (const row of rows) {
        const [room, wamUrl] = row.split("\t");
        if (room.split("/").length !== 3) throw new Error(`not a line of Orbit's room list: ${row}`);
        for (const host of hosts) listed.add(keyOf(`${publicUrl.replace(/\/$/, "")}/${host}/${room}/map.wam`));
        if (wamUrl && wamUrl !== "\\N") listed.add(keyOf(wamUrl));
    }
    const stored = new Set(await fileSystem.listFiles("", ".wam"));
    const rooms = new Set([...stored, ...listed, ...(await lines("/tmp/edited-rooms.txt"))]);

    let checked = 0;
    let found = 0;
    let bad = 0;
    for (const key of rooms) {
        try {
            const cut = USE_DOMAIN_NAME_IN_PATH ? key.indexOf("/") : -1;
            const headers: Record<string, string> = cut > 0 ? { "x-forwarded-host": key.slice(0, cut) } : {};
            // What the server holds: its own copy for a room edited since it started, else the stored file.
            const path = key.slice(cut + 1).replace(/#/g, "%23").replace(/\?/g, "%3F");
            const answer = await fetch(`http://localhost:3000/${path}`, { headers });
            // The old server answers from its own copy first, file or no file, so 404 means it holds nothing here.
            if (answer.status === 404 && !stored.has(key)) continue;
            checked++;
            if (listed.has(key)) found++;
            if (!answer.ok) throw new Error(`the server answered ${answer.status}`);
            const held = await answer.text();
            if (save && !same(await fileSystem.readFileAsString(key).catch(() => ""), held)) {
                await fileSystem.writeStringAsFile(key, held);
                if (!stored.has(key)) console.log("RESTORED", key);
            }
            if (!same(await fileSystem.readFileAsString(key), held)) throw new Error("storage differs");
        } catch (error) {
            bad++;
            console.log("NOT SAVED", key, String(error));
        }
    }
    console.log(`${checked} rooms checked, ${bad} not proven saved`);
    if (found === 0) console.log("NOT PROVEN: no room on Orbit's list was found");
    process.exit(bad === 0 && found > 0 ? 0 : 1);
}

async function lines(file: string): Promise<string[]> {
    return (await readFile(file, "utf-8")).split("\n").filter(Boolean);
}

function same(stored: string, held: string): boolean {
    try {
        return isDeepStrictEqual(JSON.parse(stored), JSON.parse(held));
    } catch {
        return false;
    }
}

main().catch((error) => {
    console.log("CHECK FAILED", error);
    process.exit(1);
});
```

## Superseded: `20261119135000_app_key_holds` (NOT shipped)

The standalone #1013 branch (commit `13cec427`) added a table `app_key_holds`: one row per try on a key form, expiring by itself. The release does not use it.
Tries on a key form are counted by the form's reserved epoch (`20261119100000_app_key_request_reservation_epoch`, `app_key_requests.reserved_epoch`, money
review O1), and a try that lapses counts as used. So the migration directory is **not** in the shipping tree, no Prisma model reads the table, and no code
writes it.

If an environment ever applied the standalone migration (a developer database or a staging copy; production did not):

1. Look first: `select migration_name, finished_at from _prisma_migrations where migration_name = '20261119135000_app_key_holds';`
2. Deploy as usual. `prisma migrate deploy` ignores a recorded migration that is no longer in the directory and applies what is missing. This is tested
   (`__tests__/migrations/upgrade-from-populated-db.test.ts`: a database that applied the standalone migration, with a key form holding a hold row).
3. What stays behind is the table `app_key_holds` (and its foreign key to `app_key_requests`), unused. `prisma migrate diff` shows exactly that and nothing
   else. It can be dropped by hand once nobody needs the rows: `DROP TABLE "app_key_holds";`. Nothing ships that does it, on purpose: a release migration
   should not delete a table an operator did not choose to delete.

## Migrations that change or delete rows

A v0.3.44 database has none of the tables the first group touches, so there they run against empty tables. They matter for a database that
already ran part of the 0.5.0 work (development, staging): there they run against real rows, and the upgrade test seeds exactly those rows.

| Migration | What it does to rows already there |
|---|---|
| `20261117190000_computer_results_owned` | Fills `owner_id`/`maker_name`/`job_title` of result files from their job, **deletes** result files that have no job to take them from, then makes the three columns required |
| `20261117190000_code_jobs_owned_results` | **Drops** `code_job_outputs` (results are now owned files) |
| `20261117200000_computer_results_shared` | **Drops** the columns `storage_key` and `purged_at` of `computer_job_files` |
| `20261117150000_computer_report_back` | Marks every ended computer job as already told |
| `20261118020000_make_tried_at`, `20261118100000_code_jobs_closure_check` | Mark Brick computers and closed code jobs as already tried / checked |
| `20261119100000_task_receipt_lease` | Gives each running receipt (not a computer's) a fresh 10-minute lease; sets `outcome` from `state` on ended ones |
| `20261119120000_meter_allowance_history` | Writes the allowance saved today into `meter_allowance_changes` (from 1970), and a later-dated one from its day |
| `20261114120000_visiting_bricks_on_by_default` | Sets `allow_visiting_bricks` on every universe |
| `20261120090000_archive_deletion_since` | Marks copies already `superseded` as waiting for deletion from the moment of the migration |
| `20261211100000_discover_listing_core` | Adds `artifacts.copy_ancestors` and, once, **fills it for every copy** (follows `copied_from_id`, at most 101 pages kept); only copies and only that new column are touched, and only while it is empty. Also adds the Discover tables, two indexes on `artifacts`, one on `brick_template_versions`, and the triggers that keep the list on copy and delete |
| `20261216100000_discover_release_clock` | **Drops** `discover_listings.check_requested_at` (the request time of `20261215220000`), adds the release clock; open Discover approvals and checks start at tick 0 and released holds at tick 1, so an item with a released hold in its history is asked once more. **Rolling deploy:** an environment that runs the earlier Discover code (develop at migration 236) fails every Discover query once this commits, until that code is replaced: deploy the code together with this migration there. Production (232 to 237 in one step) never runs the earlier code |
| `20261216110000_discover_gates` | Adds `discover_listings.gate_gen` (every existing listing gets 0, so today's approvals stay valid), the table `discover_gates`, and three row-level triggers (`artifacts`, `brick_templates`, `bots`; each runs only for an update that ends or changes a publication). No column of those three tables changes and nothing is backfilled; `CREATE TRIGGER` waits briefly for writers of its table (5 s limit; on a timeout `prisma migrate resolve --rolled-back 20261216110000_discover_gates` and deploy again) |
| `20261216130000_cold_first_return_guard` | One `BEFORE UPDATE OF machine` trigger on `brick_computers`; no column or row changes (see the paragraph below the table) |
| `20261216140000_discover_retirement_events` | Two statement-level `AFTER DELETE` triggers (on `discover_listings` and `discover_items`) that write the retirement lines of the Discover log; no column or row changes (see the paragraph below the table) |
| `20261216150000_computer_files_save_began_at` | Adds one nullable column `brick_computers.files_save_began_at` (no default, no rewrite, no row changes); a save written by an older Orbit leaves it empty (see the paragraph below the table) |
| `20261226170000_universe_emojis` | Adds the table `universe_emojis` and its trigger, and **sets bit 19 (Add emojis) on every built-in Member and Admin role**. 5 s lock limit; on a timeout `prisma migrate resolve --rolled-back 20261226170000_universe_emojis` and deploy again (see the paragraph below the table about roles saved during a rollout) |
| `20261227200000_brick_work_cards` | Adds the tables `brick_work_cards` (work cards for one Brick asking another Brick of the same owner) and `brick_work_card_leftovers` (a small queue) and one `AFTER DELETE` trigger on `bots`; no existing column or row changes and nothing is backfilled (see the paragraph below the table) |

Three migrations build an index and say so in their own header: `20261119090001` and `20261119090002` use `CREATE INDEX CONCURRENTLY` (one statement each, so
Prisma runs them outside a transaction and checkouts in flight are never blocked), and `20261119230000_ai_usage_report_key` builds a **non-concurrent** unique
index on `bots_ai_usage`, which blocks writes to that table while it builds: check the table's size on production first (the release checklist has it).

`20261211100000_discover_listing_core` builds two **non-concurrent** indexes on `artifacts` (`copied_from_id`, and a GIN on `copy_ancestors`) in the same transaction as the backfill above, so it holds an
exclusive lock on `artifacts` (reads wait too) for the whole migration: about 1.5 s for 300k rows plus about 4-5 s per 100,000 copies (measured on main 232 with 300k artifacts, 100k of them copies: 4.47 s in all, 4.35 s of it blocking `artifacts`). Run
`SELECT count(*), count(copied_from_id) FROM artifacts;` first and deploy in a quiet window; on a timeout, `prisma migrate resolve --rolled-back 20261211100000_discover_listing_core` and deploy again.

`20261216120000_cold_hold_guard` adds one `BEFORE UPDATE OF state` trigger on `computer_archives` (no rows change): an Orbit that does not know about cold-copy holds (0.5.7 and before, in a rolling deploy or after a rollback) takes a copy for deletion with one `UPDATE ... SET state = 'superseded'`, and for a held copy that statement now answers 0 rows and changes nothing. `CREATE TRIGGER` waits briefly for writers of the table (5 s limit; on a timeout `prisma migrate resolve --rolled-back 20261216120000_cold_hold_guard` and deploy again). If the hold key (`coldHoldKey`) is renamed or moved, the trigger must move with it.

`20261216130000_cold_first_return_guard` adds one `BEFORE UPDATE OF machine` trigger on `brick_computers` (no rows change): the step every packer takes first (the row moves to `packing`). Until a computer has come back from cold storage on its newest copy and been made ready (the row `cold-first-proof` in `app_settings`, with the return it belongs to in `returnedAt`), the step goes through only for a deleted Brick's computer and only while no other computer is `packing`, `cold` or `restoring`; for anything else it answers 0 rows and changes nothing, so an Orbit that does not know the rule (0.5.7 and before, beside 0.5.8 or after a rollback) cannot pack idle computers early. After the proof it lets everything through. The guard only tries the advisory lock (the 0.5.8 claim holds it while it updates the row): an older packer that finds it taken gets 0 rows and tries again on its next tick. The proof must carry a `returnedAt` that is a moment. **Before deploying 0.5.8, read**: `SELECT count(*) FROM brick_computers WHERE machine IN ('cold','packing','restoring');` and `SELECT value FROM app_settings WHERE key='cold-first-proof';`. When computers are already cold, packing or restoring and the proof is missing (or has no `returnedAt`), no new packing happens, by 0.5.7 or 0.5.8, until the first proven return: that is the rule working, not a fault. A proof row without `returnedAt` (written by an earlier build of this release, dev only) does not count: the next real return writes it again. `CREATE TRIGGER` waits briefly for writers of the table (5 s limit; on a timeout `prisma migrate resolve --rolled-back 20261216130000_cold_first_return_guard` and deploy again). If the proof row, its key or the lock key (`cold-first-proof`) is renamed, the trigger must move with it.

**Rolling back to 0.5.7 after the first-return guard: idle packing stays closed until a return is proved on 0.5.8 (a limit, with a way out).** The guard of `20261216130000_cold_first_return_guard` reads the proof row `cold-first-proof`, and only 0.5.8 writes it (and the pending proof it comes from, `cold-proof-pending:<botId>`, which 0.5.8's return leaves when it restores a computer from its newest copy and its start or sweep settles). Orbit 0.5.7 cannot be changed: it restores a Brick from its newest copy and marks it working, but it neither writes a pending proof for that return nor settles one 0.5.8 wrote. So after a rollback, with the guard committed and no valid proof, the database goes on refusing every idle computer's move to `packing` (the guard answers 0 rows, no error): idle computers stay as they are (awake or asleep, costing disk, never lost, and nothing is removed from storage), a deleted Brick's computer is still packed one at a time, and Brick files stay reachable. Nothing is lost; the cost is that idle computers are not packed away until the proof exists. Recovering access to a Brick's files does NOT reopen idle packing by itself.
There is no code change that opens it from 0.5.7's side, and none was made on 0.5.8's side: a return that 0.5.7 made leaves no record that it used the newest copy (the row says only that the computer came back), which is what the proof states, and a proof written for a return nobody checked would open a rule that was written to stay closed until one return really worked. The way out, in order:
1. **Roll forward to 0.5.8.** Its cold sweep (`settlePendingProofs`) writes the proof for a pending proof that still matches its Brick's last return (the computer worked after it, and the return used the newest copy). Check: `SELECT value FROM app_settings WHERE key = 'cold-first-proof';` shows a row with `returnedAt`.
2. **No pending proof matches** (the returns that happened were made by 0.5.7): bring one computer back from cold storage on 0.5.8 (the owner opens the Brick, or the Brick's own job starts) and let it start working; that return writes the proof. Any one return on the newest copy is enough.
3. **If an operator must reopen it before either happens**, after checking by hand that a computer really came back from cold storage on its newest copy and is working (its `returned_at` is the moment of that return), write the proof the way 0.5.8 does, once, for that Brick (it never replaces a proof that already has a `returnedAt`):
<!-- reopen-idle-packing:start -->
```sql
INSERT INTO "app_settings" ("key", "value", "updated_at")
SELECT 'cold-first-proof',
       jsonb_build_object('at', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'botId', c."bot_id", 'archive', NULL,
                          'returnedAt', to_char(c."returned_at", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
       now()
FROM "brick_computers" c
WHERE c."bot_id" = '<bot id>' AND c."returned_at" IS NOT NULL
  AND NOT c."older_copy_used"
  AND c."machine" IN ('working', 'resting', 'stopped') AND c."last_worked_at" >= c."returned_at"
ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value", "updated_at" = now() WHERE NOT "cold_first_return_proved"();
```
<!-- reopen-idle-packing:end -->
   It inserts one row (or fixes a row that has no `returnedAt`) and nothing else, whatever the session's time zone (`returned_at` is stored in UTC without a zone, and is written out as it is). It checks what the 0.5.8 sweep checks before it settles a proof: the Brick has a `returned_at`, that return did not use an older copy (`older_copy_used` is false), and the computer worked after it (`last_worked_at` is not before `returned_at`, and it is working, resting or stopped). A Brick that fails any of them writes nothing. What the SQL cannot check is that the return really used the NEWEST copy of a Brick that 0.5.7 returned (a return an older Orbit made on an older copy sets `older_copy_used` only if that Orbit knew to, and nothing else records which copy a return used), so the operator confirms that by hand (the Brick's newest verified copy is the one its files came from) before running it. Run `SELECT "cold_first_return_proved"();` afterwards, it answers `true`. With the proof in place the guard lets every move through, and packing follows the idle-days Limit and the other 0.5.8 rules again.

`20261216140000_discover_retirement_events` adds two `AFTER DELETE` statement triggers (no rows change): when a page is deleted by an Orbit that does not know Discover (0.5.7 and before, beside 0.5.8 in a rolling deploy or after a rollback), the database cascades the item and its listings away, and nothing was written to the Discover log. The triggers write what 0.5.8's own delete writes: an "off, unavailable" line for every listing that was not off, and the "setting deleted" line for an item that has none yet. 0.5.8 itself now sets each listing off before it deletes the item and writes the item's line first, so the triggers find nothing left to say and each line is written once. Rolling forward later can therefore read the end of every listing from the log, whichever Orbit deleted the page. The migration sets a 5 s lock limit before `CREATE TRIGGER` (which waits briefly for writers of the two tables); on a timeout `prisma migrate resolve --rolled-back 20261216140000_discover_retirement_events` and deploy again. Nothing else in the release reads these lines for a decision, so a missing line is an audit gap only, never a listed page.
`20261227200000_brick_work_cards` adds two new tables and one `AFTER DELETE ... FOR EACH ROW` trigger on `bots` that removes the work cards of a Brick that is finally deleted (the existing purge of a deleted Brick, or an owner deletion cascading through their Bricks). The trigger skips a card another transaction holds instead of waiting for it, because that transaction takes the Brick rows after the card and waiting would be a deadlock; the trigger writes the skipped card to `brick_work_card_leftovers` and the Orbit claim poll removes it on its next run (the poll reads only that queue, never every card). `CREATE TRIGGER` takes `SHARE ROW EXCLUSIVE` on `bots`, so for as long as it waits (5 s limit) new writes to `bots` queue behind it; reads are not blocked. Measured on 200,000 Bricks it took 7 ms. On a timeout the migration rolls back and nothing is created: `prisma migrate resolve --rolled-back 20261227200000_brick_work_cards` and deploy again. **Rolling deploy:** an Orbit that does not know the table (0.5.7 and before, beside this one) is fine: its purge of deleted Bricks only deletes Bricks that are already gone, and the trigger removes their cards. A game bot server that reaches such an old Orbit gets 404 from `/api/bricks/work-cards`, so no job starts. **Deploy Orbit completely before the game builds that use work cards:** a usage report that reached an old Orbit in the mixed window would be recorded the old, non-idempotent way. A usage report that arrives after the card was purged (days after the Brick was deleted) is refused with 400 and not billed. **Rollback:** stop the game bot servers first, so that no job, approval tap or usage report is in flight while Orbit is switched, then roll the code back and start them again (an Orbit that does not have work cards answers a late card report as any task's, without waiting for the write). Keep `brick_work_cards`, `brick_work_card_leftovers`, the trigger and the migration history: the older Orbit never reads them, and dropping them would lose accepted jobs and answers not yet delivered. They are picked up again on roll forward. If they must go anyway, first run `SELECT status, count(*) FROM brick_work_cards WHERE pair_key IS NOT NULL OR (delivered_at IS NULL AND status IN ('answered','stopped','ended')) GROUP BY status;` and go on only when it returns no rows, or those owners have been told; then `DROP TRIGGER brick_work_card_purge ON bots; DROP FUNCTION purge_brick_work_cards(); DROP TABLE brick_work_card_leftovers; DROP TABLE brick_work_cards;` and delete the row of `20261227200000_brick_work_cards` from `_prisma_migrations`.

`20261216150000_computer_files_save_began_at` adds one nullable column (`brick_computers.files_save_began_at`, metadata-only on PostgreSQL 11 and later, no rewrite) that holds the moment a files save BEGAN. The cold sweep drops the cold copies a later plain save made redundant by comparing each copy's creation time with that moment, not with the time the save was published (`files_saved_at`): a copy made while the save was still going is not older than the save and is kept. A save written by an older Orbit leaves the column empty, and the sweep drops nothing for a Brick whose column is empty (the safe side: a copy is kept, never lost).

`20261217010000_artifact_facts` creates two new tables (`artifact_facts`, `artifact_renders`) and five indexes on the new, empty `artifact_facts`. No existing table or row is touched, it takes no lock on `artifacts` or `users` (no foreign keys), and it ran in about 1.3 s while both were held `ACCESS EXCLUSIVE`. An Orbit from before it ignores the tables; this Orbit on a database without them drops the facts it cannot write and answers every request as before. **Dropping these tables is not a rollback step:** an older Orbit never reads them, so keep them and the migration history as they are. The table keeps who opened, rendered, shared, published or copied an App by Orbit account: an account's rows are deleted by `eraseFactsOfPerson` (lib/artifact-analytics/facts.ts), which account deletion must call, and openings that never rendered are deleted after 30 days.

**Saving a role while an older Orbit still runs can take Add emojis off it (`20261226170000_universe_emojis`).** A save keeps only the permissions that the code, and the screen it came from, know about, so an older container, or a role screen opened before the upgrade, writes a role without bit 19 (Admin is refused instead, so this reaches Member and custom roles). Finish the rollout before anyone saves roles, and reload role screens that were open. Afterwards this counts the built-in Member roles without the bit: `SELECT count(*) FROM "roles" WHERE "built_in" AND "key" = 'member' AND "permissions" & 524288 = 0;` Right after the upgrade it is 0; later, a universe may have turned it off on purpose.

**The 5 s lock timeout of migrations 233 to 243, 245 to 251 and 253.** Every migration from `20261211100000_discover_listing_core` (233) to `20261217010000_artifact_facts` (243), 234-237 included (`artifacts_copy_needs_source`, `discover_holds_released_at`, `discover_check_requested_at`, `discover_release_clock`), `20261217070000_team_library` (245) and `20261217080000_check_item_actions` (246, which adds the owner's choice columns to `brick_check_records`, `brick_items` and `brick_item_runs` and the `brick_check_actions` table) `20261217090000_daily_publishing` (247, four new tables; its foreign key to `users` takes a SHARE ROW EXCLUSIVE lock on `users` while it is added, so a transaction that holds a user row for 5 s or more fails the deploy) and `20261217100000_brick_usage_requests` (248, two nullable columns: `bots.side_by_side_told_at` and `meter_requests.asked_by_brick_id`, each an `ADD COLUMN` that takes an ACCESS EXCLUSIVE lock on its table for the moment it runs), `20261217110000_discover_browse` (249: new tables `artifact_stars` and `discover_cases` with their indexes and no foreign key, plus two `AFTER DELETE` triggers, one on `users` and one on `artifacts`; creating a trigger takes a SHARE ROW EXCLUSIVE lock on that table for the moment it runs, which blocks writes to it), `20261217111000_discover_facts_actions` (250: one `CHECK` on `artifact_facts` swapped as `NOT VALID`, a catalog change under a short ACCESS EXCLUSIVE lock with no scan) and `20261217112000_discover_facts_actions_validate` (251: `VALIDATE CONSTRAINT`, which scans under SHARE UPDATE EXCLUSIVE so reads and writes go on), and `20261217120000_discover_collections` (253: three new tables `discover_makers`, `discover_collections` and `discover_collection_entries` with no foreign key to an existing table, plus one `AFTER DELETE` trigger on `users` that removes a deleted person's maker page and their own collections; the trigger only touches collections an account owns (see 254); creating a trigger takes a SHARE ROW EXCLUSIVE lock on `users` for the moment it runs, which blocks writes to it), sets `lock_timeout = '5s'` around the statements that take a lock. When one of them cannot get its lock in 5 s (a long transaction on `artifacts`, `brick_computers`, `users`, `universes` or the table it changes; `team_library` locks `users` and `universes` for its foreign keys (and alters no existing table: the shared list of old files, `artifact_retired_files`, gets no column, so an Orbit from before it reads that list as it always did; a team copy's files whose write may not have landed are in the new `library_pending_files`), so without the limit every sign-in and profile write would queue behind the wait), the deploy fails before it changes anything it cannot undo: run `prisma migrate resolve --rolled-back <migration name>`, then deploy again in a quieter moment. `20261217060000_decisions_check_engine` (244) is not in that list on purpose: it only creates five new tables and the indexes on them, with no foreign key to an existing table, so it takes no lock on anything that is in use and needs no timeout. `20261217121000_discover_collections_keep_curated` (254) is not in that list either: it replaces one function (the trigger function on `users`), which changes no table and takes no lock on one. `20261217122000_discover_handle_reservations` (255) is not in it either: it creates one new table (no foreign key, no change to an existing table) and replaces the same function again, so it takes no lock on anything in use.

**The Library screens' migrations (255, 257 and 265 to 267)** each set the same 5 s lock timeout around their statements; if one cannot get its lock the deploy fails before that file changes anything: run `prisma migrate resolve --rolled-back <migration name>`, then deploy again. `20261222160000_library_reports` (261) creates one table, `library_reports`, whose foreign keys take a SHARE ROW EXCLUSIVE lock on `users` and `library_items` while they are added. `20261223120000_library_platform_reports` (268) creates one table, `library_platform_reports`, whose foreign key takes the same lock on `users`. `20261225120000_library_platform_removals` (276) adds three nullable columns to `library_items`; `ADD COLUMN` takes an ACCESS EXCLUSIVE lock on it for the moment it runs. `20261225150000_library_removal_record` (277) creates `library_platform_removals` and adds a `CHECK` to `library_items` as `NOT VALID`, which takes the same lock for a moment and reads no rows. `20261225170000_library_removed_stays_withdrawn_repair` (278) withdraws again any copy marked removed but not withdrawn (row locks only; none on a database that gets 265 to 267 together).

`20261217113000_check_records_remind_index` (252) builds `brick_check_records_remind_at_item_id_idx` `CONCURRENTLY`, alone in its file, so no write waits while the existing records are read (246 used to build it while it held its locks; it was moved out before production ran 246). It has no lock limit: it waits for transactions that are already open, and blocks nothing while it waits. **If it is interrupted** it can leave an invalid index that `IF NOT EXISTS` would then skip: run `DROP INDEX CONCURRENTLY IF EXISTS "brick_check_records_remind_at_item_id_idx";`, then `prisma migrate resolve --rolled-back 20261217113000_check_records_remind_index` and deploy again. To check: `SELECT indisvalid FROM pg_index WHERE indexrelid = 'brick_check_records_remind_at_item_id_idx'::regclass;` answers true.

**Work identity (267 to 269).** 267 only adds columns (`artifact_versions.work_id` and `shown_before`, `daily_publications.work_id`, `personal_waits` and `team_waits`, `library_item_versions.work_id`) and one empty table with its index (`daily_work_ties`): no rewrite, no backfill and no index on an existing table, so the tables are held for a moment. It waits at most 2 s for them, lets everyone behind it through and tries again, 30 times; if they stayed busy it fails having changed nothing: run `prisma migrate resolve --rolled-back 20261224160000_artifact_work_identity` and deploy again. 268 and 269 each build one index `CONCURRENTLY`, alone in its file. **If one is interrupted** it can leave an invalid index that `IF NOT EXISTS` would then skip: drop that index (`DROP INDEX CONCURRENTLY IF EXISTS "daily_publications_user_id_work_id_idx";` or `"artifact_versions_work_id_idx"`), resolve the migration as rolled back and deploy again. To check: `SELECT indexrelid::regclass, indisvalid FROM pg_index WHERE indexrelid::regclass::text LIKE '%work_id_idx';` answers true twice. There is no backfill step: the running Orbit fills these columns a person at a time, before anything asks whether their work is new and before a page is deleted (`lib/daily-publishing/reconcile.ts`), so rows an older Orbit writes during the rollout are filled the same way. One gap, only while both versions run: if the older Orbit deletes a page, or ends a link that shows every change, since the new one last looked at that person, what was seen there is not kept and a copy of it can count as new, and a restore or copy that still needed that page to be compared never is. A restore or copy counts as earlier work only when its file is the same as the one its summary names.

A database that applied the earlier 246 (dev and local ones) keeps working: `migrate deploy` does not run an applied file again, and 252 finds the index there. `migrate dev` on such a local database offers a reset because the file changed; this avoids it: `UPDATE "_prisma_migrations" SET "checksum" = 'ac621af6b735a2d1015e13c37207f74b0e59a68766da63b3a8674d2c4917a801' WHERE "migration_name" = '20261217080000_check_item_actions';`

**Migration 269** (`20261224090000_bot_file_upload_proven`) adds one column with a constant default to `bot_files` (no table rewrite; the ACCESS EXCLUSIVE lock it takes, under the same 5 s lock timeout, is held until the whole file is done, so reads and writes of `bot_files` wait), then sets it for the rows of files people sent in a nearby chat that have a stored file (a bucket and an id; a row that only keeps a link gets no mark); recover as above. It also creates the table `bot_file_removal_queue` (no existing table is touched by that part), with when each removal was first handed to the bot server and when it confirmed it: from the handout on, no new reference to that stored file is taken, also after it is confirmed: that row stays, holding a bucket, a random file id and a Brick id, and nothing about a person. **Running beside an older Orbit, or after a rollback:** an older Orbit hands the bot server every row of `bot_file_removals` at once, so no file removal that may have to wait is written there. This Orbit writes all of its removals to the new table, which an older Orbit does not read, and still hands out and finishes what is left in the old one. While only an older Orbit is running, the removals in the new table wait; they go on after rolling forward. An older Orbit does not set the new column, so a file sent nearby through it while both run is kept when its sender deletes it.

**Start the bot servers only once no older Orbit is running.** Stop them before this Orbit deploys. An older Orbit does not look at the new table, so while it still takes requests it can add a file row or a nearby-list entry for a file this Orbit has handed out, and that entry then opens nothing. While no bot server asks, nothing is handed out; Bricks are away for that time. The same holds after a rollback for a file already removed: an older Orbit can still take an entry for it, which opens nothing. It answers as for any other, so Nearby Shared tells the person it was saved; rolling forward does not bring the file back.

**Before going back to an older Orbit, hand the waiting removals over.** Otherwise they sit in the new table until this Orbit is back, and the files stay stored that long. Stop the bot servers, run this once, then switch Orbit. It moves only what nothing names now; what still waits for a row or a list stays and goes after rolling forward. A moved file that is handed out again later is answered as already gone. Here any link that ends in a file's name holds it, also one on another host: SQL cannot tell every way of writing a host, so the few that this holds wait until this Orbit is back.
<!-- hand-removals-back:start -->
```sql
BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('bot-files-delete', 0));
WITH "named" AS (
  SELECT "file_id" AS "id" FROM "bot_files" WHERE "file_id" IS NOT NULL
  UNION ALL SELECT regexp_replace(split_part(split_part("url", '#', 1), '?', 1), '^.*/', '') FROM "bot_files" WHERE "url" IS NOT NULL
  UNION ALL SELECT "file_id" FROM "drive_trash" WHERE "file_id" IS NOT NULL
  UNION ALL SELECT regexp_replace(split_part(split_part("row"->>'url', '#', 1), '?', 1), '^.*/', '') FROM "drive_trash" WHERE "row"->>'url' IS NOT NULL
), "listed" AS (
  SELECT regexp_replace(replace(split_part(split_part("link", '#', 1), '?', 1), chr(92), '/'), '^.*/', '') AS "id" FROM "nearby_shared_items" WHERE "link" IS NOT NULL
  UNION ALL SELECT regexp_replace("file_id", '^.*/', '') FROM "nearby_shared_items" WHERE "file_id" IS NOT NULL
), "moved" AS (
  UPDATE "bot_file_removal_queue" r SET "handed_at" = COALESCE(r."handed_at", now() AT TIME ZONE 'UTC')
  WHERE r."removed_at" IS NULL
    AND NOT EXISTS (SELECT 1 FROM "named" n WHERE n."id" = r."file_id")
    AND NOT EXISTS (SELECT 1 FROM "listed" l WHERE r."waits_for_lists" AND l."id" = r."file_id")
  RETURNING r."id", r."bot_id", r."bucket", r."file_id", r."created_at"
)
INSERT INTO "bot_file_removals" ("id", "bot_id", "bucket", "file_id", "created_at")
SELECT * FROM "moved" ON CONFLICT DO NOTHING;
COMMIT;
```
<!-- hand-removals-back:end -->

**Before this Orbit deploys, set `UPLOADER_URL` on it** (the uploader's own public address), and `S3_CDN_USER_REFS_PUBLIC_URL` / `S3_CDN_BOT_GENS_PUBLIC_URL` where the uploader's buckets are public, each exactly as the uploader has it. A file kept only as a link is listed for removal only when its link starts with one of these addresses; while none is set, deleting such a file leaves the copy in the uploader and nothing lists it later. The same addresses say which links hold a file from being removed: once `UPLOADER_URL` is set, a link on none of their hosts holds nothing, so set every one the uploader has at the same time. While `UPLOADER_URL` is not set, or one of the three does not read as an address, every link holds.

Check the hosts first with this read (it shows no file and no person). Every host in the answer that is, or was, the uploader's or one of its buckets' has to be one of the three; if one is not, for example an address the uploader had before, leave `UPLOADER_URL` unset and ask first:
```sql
SELECT lower(substring("link" FROM '^[a-zA-Z]+:[/\\]*(?:[^/\\?#]*@)?([^/\\?#]+)')) AS "host", count(*) FROM (
  SELECT "url" AS "link" FROM "bot_files" WHERE "url" IS NOT NULL
  UNION ALL SELECT "link" FROM "nearby_shared_items" WHERE "link" IS NOT NULL
) AS "kept"
WHERE split_part(split_part("link", '#', 1), '?', 1) ~* '[/\\][0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\.[a-z0-9]{1,16})?$'
GROUP BY 1 ORDER BY 2 DESC;
```

**Migration 275, `20261224200000_key_refusal_runs`** adds three columns to `bots_ai_providers` and ten to `voice_providers`, each with a constant default or nullable, so no row is rewritten. Both statements take an ACCESS EXCLUSIVE lock under the same 5 s lock timeout, and the file runs as one transaction, so the lock on `bots_ai_providers` is held until the one on `voice_providers` is done too. If either cannot be taken in 5 s, run `prisma migrate resolve --rolled-back 20261224200000_key_refusal_runs` and deploy again. An Orbit from before it ignores the columns, so a call that works on it does not end a run of refusals this one counted. Once the last old container has stopped, after a rolling deploy as after a rollback and roll-forward, run `UPDATE bots_ai_providers SET refused_in_a_row = 0, check_claim = NULL; UPDATE voice_providers SET refused_recognition = 0, refused_speech = 0, check_claim = NULL;` once. A voice key that is Down for both its jobs reads to an older Orbit as the whole key Down (`down_part` is null; only `down_each_since`, which it does not read, tells them apart), so it holds the key back and needs nothing before a rollback.

**Migrations 294 and 295 (turns spoken on a linked device) set the same 5 s lock timeout.** 294 adds a column to `brick_devices` and to `voice_note_turns` and creates `brick_device_turns` (no foreign keys); 295 adds a column to `brick_device_pairings` and ends approvals still waiting for the press on a device. They are two migrations so that neither holds both link tables: a press on a device takes the pairing and then the device. If one stops on the timeout, run `prisma migrate resolve --rolled-back <migration name>` and deploy again. A link made before 295, or by an Orbit from before it, cannot talk until it is disconnected and linked again. Both also add a trigger that drops the yes to talking when a link ends or an approval is given again, so it holds while an older Orbit runs over the migrated database.

**What covers a copy made while its parent is being deleted (old and new Orbit side by side).** A copy that an older Orbit inserts without a `copy_ancestors` list is refused by the `BEFORE INSERT` trigger `artifacts_copy_needs_source` when its source page is gone (error 23503) and, when the source still exists, locks the source `FOR SHARE`, so a delete of the source waits for it or is waited for. The `AFTER DELETE` trigger `artifacts_keep_copy_ancestors` then repairs the list of every heir that is present. A hold on a page's work follows the copy through that list; when a copy in the middle of a chain has no Discover item of its own, deleting it still passes every hold that reaches it on under its own id (so a copy that is committed later, naming it as its parent, still meets the hold). Limit that remains: a copy that an older Orbit commits **after** its parent AND the whole chain above it is gone (the insert is refused by the first trigger) never exists, so nothing is left to hold; a copy committed before the delete is found by the delete. Nothing else is open.

**A versioned pick and a rollback or rolling deploy.** A Pick names the version the admin looked at, in the path: `PUT /api/admin/brick-templates/:id/pick/:version`. An Orbit from before this rule (0.5.7) has no such route and answers 404; its handler for `PUT .../pick` ignores a body and picks whatever is shared at that moment, so a versioned pick must never be sent to it. 0.5.8 answers `PUT .../pick` with 400 (`version_in_path`) and picks nothing, with or without a body. `DELETE .../pick` (take it off the picks) is unchanged and works against both. Rollout order: Orbit 0.5.8 is fully rolled out (no 0.5.7 container left) before a game client that sends the versioned pick is released; the game must send `PUT .../pick/:version` only. During the rolling window a pick made from a 0.5.8 game against a 0.5.7 Orbit gets a 404 and the admin tries again, never a pick of a different version.

**Rolling back across the cold-copy holds.** 0.5.8 can keep a cold copy that is not one of a Brick's newest two (a hold, row `cold-hold:<botId>` in `app_settings`) and tries it when both newer copies fail to restore; a 0.5.7 restore selects only the newest two. The guard above keeps the held copy's files, but 0.5.7 cannot recover from them. Before rolling back, list the Bricks that have a hold: `SELECT key FROM app_settings WHERE key LIKE 'cold-hold:%'`. Roll forward (or restore those Bricks by hand from the held copy) instead of retrying them on 0.5.7. A pending first-return proof (`cold-proof-pending:<botId>`) left by an interrupted return is harmless on rollback: 0.5.8 counts it only when the Brick's last return is the one it was written with.

**A computer 0.5.7 brings back on an older copy (rolling deploy, or a rollback and roll-forward).** 0.5.7's return sets `older_copy_used` and `restored_from` and writes no hold, so the newer copies it skipped, which hold files the computer lacks, are not in `cold-hold:<botId>`. 0.5.8 does not rely on a hold alone for them. While `older_copy_used` is set, the clean-up after a plain save and the cold sweep leave the copies the return skipped (the verified ones made after the copy it restored from, `restored_from`, and no later than the return, `returned_at`); the sweep does not look for them, so they never fill its batch. The copy the computer was restored from, the ones before it, and any copy made after the return go as always. And before a start clears that flag (the files were saved after the return), 0.5.8 holds the skipped copies, so the clean-up goes on leaving them once the flag is gone. If that hold cannot be written the flag stays, and the next start tries again. The hold is written in one transaction (the hold lock is kept from the look at the copies to the write). A wake from `broken` clears the flag too and holds first the same way (a hold that cannot be written keeps the flag and the older copy's date). The pack-away does the same: its cold write, which clears the flag and the date, holds the skipped copies in the same transaction, because the copy that pack made is of the computer as it was restored and lacks their files; if the hold cannot be written the cold write is not committed (the pack answers busy, the flag and the date stay, and the sweep finishes it). A copy that is held this way stays until a return restores it, which in practice is until the Brick is purged (the existing hold, now applied to 0.5.7's skips too). Only verified copies are protected as skipped ones; a failed copy in the range follows its own clean-up rules. The cold sweep's clean-up of copies a plain save replaced is checked again under the deletion claim: it takes a copy only while the computer's row still says that save is the last one (the save began after the last return and is not older than the cutoff the clean-up was chosen for), so a pack-away that kept the older copy and a return on it since leave the copies alone until a fresh save. A row with the flag set and no `restored_from` protects nothing (the range is unknown), in the clean-up and in the sweep alike; 0.5.7 and 0.5.8 always write both. A copy created in the same millisecond as the one the computer was restored from is not taken for a skipped one. Held copies are let go by the return that restores them, as before. What cannot be undone: a copy that an older Orbit's own clean-up had already deleted before 0.5.8 saw the computer. And an older Orbit (0.5.7) clears the flag itself with no hold, in its own start after a save and in its own pack-away, so while 0.5.7 and 0.5.8 run together, or after a rollback to 0.5.7 and a roll-forward, a computer that 0.5.7 started or packed after the skip has lost the only record of it, and 0.5.8 then deletes the skipped copy like any older copy; 0.5.7 cannot be changed, so the way to keep it is to finish the roll-forward before computers are brought back on an older copy.

**Restoring from cold storage while old and new Orbit run together (the deploy window, about two minutes with one container).** 0.5.8's download route answers 404 for a copy whose object is gone from the bucket, and a return then tries the older copy; the route of 0.5.7 answers 500 for the same thing, and a 500 is otherwise read as "the way to the copy failed" (the newest copy is kept, nothing older is tried). A download that a 0.5.7 container serves to a 0.5.8 return would therefore leave the Brick cold with a usable second copy untried. The return does not trust the number: on a 500 it asks the bucket itself (`archiveObjectGone`, `lib/computer-archives.ts`) whether the object is there, and only the bucket's own "not there" turns the 500 into a failure of the copy, so the older copy is tried. The question is given 10 seconds; no answer in that time counts as "not gone" (the way failed), so a bucket that hangs cannot hold the return's claim; the request itself is ended with an abort signal, so it keeps no socket either. A bucket that cannot be read, or an object that is there, leaves the 500 a failure of the way, so an outage never marks a copy bad. The reverse mix (a 0.5.8 route answering a 0.5.7 return) needs nothing: the older return already treats a 404 as a failure of the copy. A return that finds the bucket unreadable in that window ends as it always did (the Brick stays cold; the next job tries the newest copy again).

`20261217090000_daily_publishing` (247) creates four new tables (`daily_publishers`, `daily_publications`, `daily_learning_notes`, `daily_profile_pins`), three indexes and four foreign keys, one of them to `users` (`daily_publishers.user_id`, `ON DELETE CASCADE`); it changes no existing table and no row. Adding that foreign key takes a SHARE ROW EXCLUSIVE lock on `users`, which waits for any transaction writing a user row, so the migration sets a 5 s lock limit. Measured on a copy of 242 with 200,000 users: 1.4 s when idle; with a writer holding one user row, the deploy failed after about 5 s with error 55P03 and nothing was applied. **If it fails that way**, run `prisma migrate resolve --rolled-back 20261217090000_daily_publishing` and deploy again in a quieter moment. To roll back the code, remove the callers first, then revert the routes under `/api/daily-publishing/`; keep the additive tables and the migration history.

`20261217100000_brick_usage_requests` (248) adds two nullable columns with no default and no index: `bots.side_by_side_told_at` and `meter_requests.asked_by_brick_id`. Both are metadata-only changes in Postgres 16 (no table rewrite, no row touched), and it sets a 5 s lock limit around them. An Orbit from before it never names the columns: its inserts leave them null and Prisma selects columns explicitly, so old and new Orbit can run together during a deploy; the routes that use them exist only on the new Orbit, so the game's usage card needs this Orbit deployed first. **If the deploy fails on the lock limit** (a long transaction on `bots` or `meter_requests`), run `prisma migrate resolve --rolled-back 20261217100000_brick_usage_requests` and deploy again in a quieter moment. To roll back the code, remove the callers first, then revert the routes under `/api/bricks/[id]/usage/`; keep the additive columns and the migration history.

`20261224120000_brick_item_held_no_usage` (270) adds `brick_items.held_no_usage` (`NOT NULL` with a constant default), `brick_item_runs.delivered_more` and `brick_item_runs.universe_attempt` (both nullable), so PostgreSQL rewrites nothing and holds its ACCESS EXCLUSIVE lock on each table only until the migration commits. It sets `lock_timeout = '5s'`: when a long transaction holds the table, the deploy stops before the columns exist; run `prisma migrate resolve --rolled-back 20261224120000_brick_item_held_no_usage`, then deploy again. An older Orbit neither reads nor writes any of the three. An Orbit built from `develop` before this change still reads every saved delivery report, and one with news left is saved as `waiting`, so that Orbit keeps the watch on instead of marking it Done. Orbit 0.5.8's format knows neither `held` nor `complete`, so before rolling back to it let runs in flight finish (one sent but not yet reported would be reported as plain "said"). A gift that an earlier Orbit ended does not offer **End it now** again; if its request should be open, wait until the new Orbit is serving everywhere and then send `PATCH /api/admin/grants/gifts/:id { "action": "end" }` once.

**Curated Discover shelves and a deleted account (254).** Migration 253's trigger deleted every collection owned by a deleted account, curated shelves included. A curated shelf belongs to Universe (the owner column only records who made it), so `20261217121000_discover_collections_keep_curated` replaces the trigger function: a deleted account still takes its own maker page and collections with it, and no longer a curated shelf. Nothing in a table changes (no new column, no backfill, `owner_id` stays required), so an Orbit from before 254 still reads every row in the same shape, in a deploy overlap or after a fall back (the trigger is in the database, so it is the same for both). What does differ is public visibility: an Orbit that only has 253 filters every collection by its owner's account, curated shelves too, so while it serves, a curated shelf **in the public state** whose recorded creator is banned or deleted is hidden from visitors (its drafts, and the admin list, stay readable). Nothing is rewritten by that: the shelf is back as soon as an Orbit with this change serves again. Ordinary publication cannot put a curated shelf in the public state until the checks that approve it are wired, so in a release that does not wire them no shelf is public and nothing can be hidden; if one is, keep the creator's account active (or serve the new code) for as long as an Orbit from before 254 can still answer. The new code ignores the owner of a curated shelf (a ban on its maker's account does not hide it, a second admin may keep it). The migration can be run again and changes nothing the second time. There is no undo step to run: a rollback is the application image only (an Orbit from before 254 works with this function). Do **not** put 253's function body back by hand while any curated shelf exists (`SELECT count(*) FROM discover_collections WHERE curated` must be 0 first): with it, deleting a shelf's recorded creator removes the shelf and all its entries, drafts and public ones alike, and running 254 again stops that for later deletions but cannot bring back what was removed.

**Maker addresses and a handle that was given up (255).** A maker's address (`/makers/<handle>`) is shared, so while a handle stays reserved for its account, its maker address must not show another account (it stays reserved for the five most recent given-up handles, see below; after that the address is free for anyone to claim, as it was before). `20261217122000_discover_handle_reservations` adds `discover_handle_reservations` (handle, the account it was kept for, when). Saving a new handle writes the old one there in the same transaction; deleting an account writes its handle there (the users trigger function is the one of 254 with that write first, nothing else changed); a claim of a handle that is kept for another account is refused (`handle_taken`); the account it is kept for can take it back, which removes the row. An account keeps its latest five given-up handles (`MAX_RESERVED_HANDLES`): renaming over and over cannot hold unlimited names, so the sixth rename frees the oldest again, and so does the deletion of an account (its active handle counts as the newest, then only the latest five stay). The order is explicit, not the clock's: each given-up handle is stamped later than every other one the account kept (under the account's own lock for a rename, in the trigger for a deletion), so a save that began earlier and finished later is never taken for the older one. The table has no foreign key on purpose (a deleted account's row must stay), so nothing in it is removed with an account. During a deploy overlap or after a fall back, an Orbit from before 255 neither writes nor checks these rows, so while it serves a handle can still be freed or claimed as before: deploy this Orbit first and let no older one serve for long (the table and the function stay in the database and keep working). If an older Orbit let another account claim a handle that is still kept for someone else, this Orbit keeps serving the account that holds it and lets it keep editing its page, refuses the account the handle is kept for while the holder holds it, and when the holder gives it up or is deleted the reservation is still the first account's; it never takes a live page away from an account to give it back. To undo it by hand there is nothing to run: leave the table and the function as they are.

**Goals and checks: roll the game back before Orbit.** The game of this release reports two fields an earlier Orbit refuses (`more`, `askAgain`) and asks with `paidBy`, which it ignores. Under an earlier Orbit every goal that finds its outcome is refused: nothing is said and the run is tried again, using AI each time. A watch whose message did not fit is sent and then marked "did not finish in time". So roll forward Orbit first and then the game, and roll back the game first and then Orbit. A game rolled back while runs are in flight needs nothing: Orbit keeps what each delivery said is left.

**Discover browse (249 to 251): recovery and an older Orbit.** The three are separate on purpose, so the ACCESS EXCLUSIVE lock of 250 is never held through the scan; 251's scan itself is not lock-free: it holds SHARE UPDATE EXCLUSIVE on `artifact_facts` while it runs (reads and writes go on, but another schema change or a vacuum on that table waits for it). If 249 cannot get its lock in 5 s, nothing was changed: run `prisma migrate resolve --rolled-back 20261217110000_discover_browse` and deploy again. If 251 (the scan) fails or times out, run `prisma migrate resolve --rolled-back 20261217112000_discover_facts_actions_validate` and deploy again: 250 stays applied, and its constraint is `NOT VALID`, which still checks every new row, so nothing is unsafe in between. 250 only widens the list of actions `artifact_facts` accepts (every existing row already satisfies it), and 249 only adds new tables and two triggers that remove a deleted user's or page's saves, which an older Orbit never reads, so an older Orbit running beside the new one, or after a rollback of the code, is not affected. The database is compatible both ways; the COMMANDS of an admin page are not, and are guarded by their addresses. The case queue's Release of a source hold calls `DELETE /api/admin/discover/listings/:id/hold/:holdGen`, and the queue itself `PATCH /api/admin/discover/cases`: an older Orbit has neither route and answers 404, so a page of the new Orbit that is still open during a rollout or after a rollback can never reach the older `DELETE .../hold`, which lifts whatever hold is there (the item's own and every hold that reaches it from an item that is gone) without reading what the page was shown. Nothing to run: if a moderator sees a 404 from that page in that window, they reload it. Hold and release events are written by both versions, so the hold count the new routes compare stays right when an older Orbit holds or releases in between.

**Paging of private cases needs a Sentry client.** Discover pages a moderator through Orbit's Sentry integration (`Sentry.captureMessage`, then a flush). Reports are always stored and always listed in the queue, but on a server with no Sentry DSN (no client) no page can leave: the alert worker then does **not** record the alert as sent, logs one line per escalation interval (`[Discover] N case(s) are waiting for a page and no alert transport (Sentry) is configured`) and leaves the cases due, so they are paged at once when a client exists. A successful flush shows that Sentry took the message, not that whoever is on call received it: that is the routing rule on the Sentry side, which this release does not check. A Sentry client that was initialised without a DSN counts as no client (it has no transport: capture and flush both succeed and nothing leaves the server). Before the release, confirm that the server has a DSN and that a rule routes `Discover case #` warnings to the moderators; without it the queue is the only place a report is seen.

**Rolling the code back after reports were taken: close the intake, then hand the pending cases over.** The queue (`/admin/discover/cases`), its alert worker and the private report intake (`POST /api/discover/report`, `POST /api/discover/review`) all live in the new Orbit; an older Orbit has no consumer for `discover_cases` and no intake route (it answers 404 to both). The rows are kept (nothing in 249 is dropped), but while the older code runs nobody is paged and no page lists them, so a report would go unseen. The handoff is only complete if no report can arrive after the list it is made from, so the order is fixed:

1. **Decide in the queue what can be decided** (Hold, Release or Close) while the new Orbit still serves, so as little as possible has to be handled by hand afterwards. Cases that arrive during this step are taken in the next ones.
2. **Switch to the older code.** This closes the intake: from the moment the last new instance stops taking requests, a report or a request for review is answered 404 and stores nothing. A rolling deploy that keeps new and older instances side by side is not closed yet; wait for the last new instance to stop.
3. **Drain.** A report that was already inside a new instance when it stopped is committed or gone once that instance has ended. Check that nothing is still writing: `SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND query ILIKE '%discover_cases%';` must answer 0 (run it again after a minute if it does not).
4. **Final inventory, only now.** **Inventory query:** `SELECT c."number", c."listing_id", COALESCE(c."review_listing_id", c."listing_id") AS "appeal_listing_id", COALESCE(la."shown_title", l."shown_title") AS "shown_title", COALESCE(la."version_number", l."version_number") AS "version", CASE WHEN COALESCE(a."owner_id", t."maker_id") <> '<operator user id>' THEN c."reason" END AS "reason", c."review_at" IS NOT NULL AS "appeal", c."created_at" FROM "discover_cases" c LEFT JOIN "discover_listings" l ON l."id" = c."listing_id" LEFT JOIN "discover_listings" la ON la."id" = c."review_listing_id" LEFT JOIN "discover_items" i ON i."id" = c."item_id" LEFT JOIN "artifacts" a ON a."id" = i."artifact_id" LEFT JOIN "brick_templates" t ON t."id" = i."brick_template_id" WHERE c."closed_at" IS NULL ORDER BY c."number";` The operator puts their own user id where the query says `<operator user id>`. It never returns the reporter or the free text, and, like the queue, it hides the reason category of a case on the operator's own listing and of a case whose item is gone (the column is empty there): such a case is handed to a second operator who owns none of it, who runs the same query with their own id. Run it twice, a minute apart, and compare the highest case number: **Count query:** `SELECT max("number") AS "last_case", count(*) FILTER (WHERE "closed_at" IS NULL) AS "open" FROM "discover_cases";` The inventory is final when both runs give the same `last_case` and step 3 answered 0.
5. **Hand the rows over by number and listing.** Use `appeal_listing_id` and `version` of the row: they name the listing the request for a review was made for (a newer version has another listing than the report's, `listing_id`), and that is the listing the older tool's `PUT` must name. The older listing tool (`PUT /api/admin/discover/listings/:id/hold`, `DELETE` on the same address) can hold that listing but cannot show or close the case. **Use it to Hold only, never to Release.** Its `DELETE` lifts whatever hold is there at that moment (a hold that replaced the one under review) and every hold that reaches the listing from a page that is gone, across sibling listings, without reading what was reviewed, and nothing later can undo it. A release waits for the roll-forward, where the queue lifts only the hold the case was opened for. Whoever holds with the older tool should know that a case whose hold was changed that way is refused by the queue afterwards ("Look again"), which is the safe outcome.

The operator runs the inventory query again at every shift until the code is rolled forward, and rolls forward as soon as a release or a case close is needed. Rolling forward restores the queue and the alert worker with every case as it was (a case that is still open, not acknowledged and past its alert time is paged again on the next sweep; a case that was acknowledged, which a Hold from the queue does while it stays open, is not paged again, so list the open cases once more after rolling forward and follow those up by hand), but the time it went unseen is not made up, which is why step 1 comes first.

**Rolling the code back: expire the unrendered measurement rows by hand, until it is verified.** An Orbit from before this release (0.5.8 and earlier) has no `artifact_facts` table in its code and **no sweeper**: nothing expires these rows while it serves. The rows are `open`, `impression`, `template_impression`, `discover_open` and `template_open` (an item, a time and, for a signed-in person, their account id). The new Orbit deletes the unrendered ones after 30 days, only when a qualifying opening or Discover measurement is recorded, so a quiet Orbit may not do it for days (restarting Orbit does not run it either). This duty belongs to the operator and **does not end at the roll-forward**; it ends only when the verification below passes. Account erasure is separate: an account's rows of every kind go with `DELETE FROM "artifact_facts" WHERE "user_id" = '<orbit user id>';`. During the rollback, and then once a day: **Expiry query:** `DELETE FROM "artifact_facts" WHERE "action" IN ('open', 'impression', 'template_impression', 'discover_open', 'template_open') AND "verified_rendered_at" IS NULL AND "anonymous_rendered_at" IS NULL AND "occurred_at" < (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - interval '30 days';` It is the same rule as the new sweeper (rows that rendered are the record and stay). Then run the **Verification query:** `SELECT count(*) FILTER (WHERE "occurred_at" < (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - interval '30 days') AS "past_window", count(*) AS "left", max("occurred_at") AS "newest" FROM "artifact_facts" WHERE "action" IN ('open', 'impression', 'template_impression', 'discover_open', 'template_open') AND "verified_rendered_at" IS NULL AND "anonymous_rendered_at" IS NULL;` The duty is done when `past_window` is 0 on a run made after the roll-forward and after the new Orbit has recorded at least one opening or Discover measurement (that is what makes its own sweeper run), or when `left` is 0 (nothing of these kinds remains; the older Orbit writes none, so this happens by itself 30 days after the rollback, `newest` being the last row of them). If `past_window` is still above 0 after the new Orbit has been serving traffic for a day, run the expiry query once more and look again; do not close the task on the roll-forward alone.

`20261218160000_voice_decision` (258) adds the nullable `decision_revisions.calibration` column without a default and creates `voice_decision_logs` (with `created_at` and its index) and `voice_call_counts` (one row per UTC minute with calls). Every statement is `IF NOT EXISTS`, so a deploy that stopped half way is simply run again. The migration limits the wait for the ACCESS EXCLUSIVE lock on `decision_revisions` to 5 s. If this lock times out (55P03), the migration stops before creating the tables: run `prisma migrate resolve --rolled-back 20261218160000_voice_decision` and retry once the blocking transaction has ended. Earlier Orbit versions ignore all additions. Keep the column, tables and migration history if rolling back the code. The ceilings and the log window are settings with no value chosen by us (`docs/decisions/voice.md`).

**Owner actions and picked reminders, and an Orbit from before `20261217080000_check_item_actions` (rollout order and rollback).** The migration adds the owner's choice on a check's records (`settlement`, `remind_at`, `last_action_id`, `undo_id`, the `brick_check_actions` table), a clear cutoff (`brick_items.records_cleared_at`) and `brick_item_runs.item_reminder`. Only the new Orbit's records routes write a choice or a picked time, and only the game and bot server of the same change call them, so none exists until that game is released. **Rollout order:** this Orbit is fully rolled out (no container of an earlier Orbit left, which is about two minutes with one container) before any game or bot server that calls `/records` or acts on `itemReminder` is released. Until then an earlier Orbit beside this one can do no harm: there is nothing it does not understand. After that point an earlier Orbit must never serve again, because it does not read these columns: it can hand out a picked reminder run again after its lease (`longestRun`, 10 minutes by default) lapses as an ordinary run (a full model run of the check, and its report would then end a watch), report a delivery without leaving the reminder spent (so the new Orbit sends a second one afterwards, after the window), prune a record that carries a picked time, remove an App's grant without clearing its records, and publish a new version while keeping the old version's choice. **Prefer rolling forward** (stop the bot server so no check runs, release a fix, start it again): nothing below is needed then. **Rolling back below this migration:** stop the new Orbit and the bot server first. Then copy every choice and picked time aside and end them, so nothing is left for the earlier code to misread. Run it as one transaction; put the day in place of `yyyymmdd` (a second run on the same day fails and changes nothing, so a copy is never overwritten):

<!-- check-choices-backup:start -->
```sql
BEGIN;
LOCK TABLE "brick_check_records" IN SHARE ROW EXCLUSIVE MODE;
CREATE TABLE "brick_check_choices_backup_yyyymmdd" AS
  SELECT "id", "version", "settlement", "settled_at", "remind_at", "last_action_id", "undo_id" FROM "brick_check_records"
  WHERE "settlement" <> 'open' OR "remind_at" IS NOT NULL OR "last_action_id" IS NOT NULL;
UPDATE "brick_check_records" SET "settlement" = 'open', "remind_at" = NULL, "last_action_id" = NULL, "undo_id" = NULL
  WHERE "settlement" <> 'open' OR "remind_at" IS NOT NULL OR "last_action_id" IS NOT NULL;
UPDATE "brick_item_runs" SET "state" = 'dropped', "finished_at" = now() WHERE "item_reminder" AND "state" = 'claimed' AND "delivered_event_id" IS NULL;
UPDATE "brick_item_runs" SET "state" = 'done', "finished_at" = now() WHERE "item_reminder" AND "state" = 'claimed' AND "delivered_event_id" IS NOT NULL;
COMMIT;
```
<!-- check-choices-backup:end -->

**After rolling forward again,** with the new Orbit serving and before the bot server starts, put the choices back. A row is left alone when its thing has changed since (another `version`), when someone has chosen again, when it is gone, or when the person was already told of it at or after the picked time. A restored reminder that is past its time is sent at the next run; the dropped reminder runs are not revived. A reminder run that had sent its message but not reported was closed above as done, so the older Orbit cannot take it for a check, and what it already told is not put back. Drop the copy once you have checked the count.

<!-- check-choices-restore:start -->
```sql
UPDATE "brick_check_records" r
   SET "settlement" = b."settlement", "settled_at" = b."settled_at", "remind_at" = b."remind_at", "last_action_id" = b."last_action_id", "undo_id" = b."undo_id"
  FROM "brick_check_choices_backup_yyyymmdd" b
 WHERE r."id" = b."id" AND r."version" = b."version"
   AND r."settlement" = 'open' AND r."remind_at" IS NULL AND r."last_action_id" IS NULL
   AND NOT (b."settlement" = 'remind' AND COALESCE(r."told_at" >= b."remind_at", false))
   AND NOT (b."settlement" = 'remind' AND EXISTS (SELECT 1 FROM "brick_item_runs" x WHERE x."item_id" = r."item_id" AND x."item_reminder" AND x."delivered_event_id" IS NOT NULL AND x."delivered_at" >= b."remind_at"
     -- Only what that message carried. One that kept no list of what it carried counts for every thing of the item
     AND COALESCE(x."delivered_report"->'raised' @> jsonb_build_array(jsonb_build_object('source', r."source", 'ref', r."ref")), true)));
```
<!-- check-choices-restore:end -->

Two things to know once it is live: disconnecting one App marks every check that used it as cleared, so an in-flight run of such a check, even one that only read another App, is stopped (its report is "changed") and the next run reads everything again, while the kept records of the other Apps still stop repeats, and a goal run that began before the clear cannot close its goal; and disconnecting does not clear records whose source is a legacy short name (an App from before grants), only Forget does.

**Deleting a room bot (migration `20261227150000_bot_file_removal_lists_end`).** Deleting a room bot, or a room, world or universe with bots, now lists the files people sent those bots in direct chats, in the same queue and under the same rules as everything above. The one difference: a list of what was shared nearby holds such a file for 30 days at most. The migration adds that one empty column, `lists_hold_until`, under a 5 s lock limit. An Orbit from before it ignores the column, so beside it or after a rollback to it such a file waits for as long as a list names it. If the deploy fails on the lock limit, run `prisma migrate resolve --rolled-back 20261227150000_bot_file_removal_lists_end` and deploy again.

## One owner for each obligation (old and new versions side by side)

While 0.5.0 rolls out, the old version and the new one run together on one database. An obligation (money that must be given back, a receipt that must
settle, a file that must be deleted) is kept once only if exactly one piece of code may write its record, and that code claims the record **in the
database** (a lock, a unique key, a lease, a generation), never in a process, a version or a timer: whichever server gets there first wins, and the other
finds the claim. `__tests__/lib/obligation-owners.test.ts` fails when a second file starts writing any record below (through its model or a raw statement), or
when a path that must share one writer stops sharing it. Adding a writer is allowed, on purpose, by changing that test and this table together.

| Obligation | Its record | The only writer | How it is claimed |
|---|---|---|---|
| An Instant run (hold, send, settlement) | `instant_runs` | `lib/instant/executor.ts` | advisory lock `instant:run:<id>` on every step; unique `run_key` |
| An Instant give-back owed | `instant_refunds` | `lib/instant/executor.ts` | unique `refund_key`; retried until the books confirm; the sweep asks the never-asked and longest-ago first |
| An Instant run's line in the books | `meter_events` (`instant:<run id>`) | `reportInstantRunIn` in `lib/instant/report.ts`, for the first settlement, a later confirmation and the repair alike | unique event id, written or corrected under the run's own lock |
| A lease on someone's allowance | `meter_reservations` | `lib/meter-allowance.ts`, `lib/computer-calls.ts` | unique reservation key; the pool lock is held to take, renew, settle or release a lease, and the state is read after it is held. `lib/computer-calls.ts` writes one field only, the stretch a model call was admitted in, once (`stretch IS NULL`), under the job's cutoff lock |
| A receipt that must always settle | `task_receipts` | `lib/task-receipts.ts` (and `lib/brick-purge.ts`, which ends a purged Brick's open receipts) | advisory lock per task, a lease the bot server renews, a generation so a stale close cannot end a newer turn |
| Tries on a key form | `app_key_requests` | `lib/app-direct/connect.ts` (and the purge) | the form row and its reserved epoch |
| A checkout order and its moves | `app_page_orders`, `app_page_order_events` | `lib/app-direct/pay.ts` | unique (page, buyer, wish); every move written as an event |
| A computer job's credit given back | `meter_events` of the job | `giveBackComputerCredit`, called only by `giveBackModelCalls` (the end of a job, a late call and the sweep all go through it) | advisory lock `computer:giveback:<person>`; the same draw under the same key is one draw |
| A computer job | `computer_jobs` | eight files, one per kind of column: `lib/computer.ts` (state, ending, time), `lib/computer-job-controls.ts` (a person's pause, resume, do-this-first and cancel of one job, each one transaction under the job's cutoff lock with its row locked), `lib/computer-job-notes.ts` (a note's number and its sent mark, under the job's lock and owner epoch), `lib/computer-limit-pause.ts` (a paused job carried on by itself when more time arrives, a conditional flip under the job's locks), `lib/computer-broker.ts` (model calls, claims), `lib/computer-report.ts` (the report to the person), `lib/computer-visits.ts`, and `lib/computer-giveback.ts` for whether a failed job was given back (its ending mark and whether it counts against the person's bound, under the person's give-back lock) | one writer per running job (`computer_jobs_one_writer`), claim columns for key and turn, unique `run_id` per Brick |
| Whether a failed computer job is given back, and why | `computer_give_back_decisions` | `lib/computer-giveback.ts` | one row per job (primary key); every write under the person's advisory lock `computer:giveback:<person>`; a held decision is decided again by the sweep with a growing wait |
| What the game relay saw go wrong on a job's model calls | `computer_job_faults` | `lib/computer-faults.ts` | unique (job, call); an unsure row may be settled once |
| A refund of credit a failed job drew, owed until the books acknowledge it | `computer_refund_obligations` | `lib/computer-refunds.ts` | unique hold key; the amount and the refund key are fixed when it is written, so every retry is the same refund; it outlives the job and the Brick |
| An effect a job planned outside | `computer_effects` | `lib/computer.ts` | unique (job, effect), planned before it is sent and never repeated |
| A stored copy and the deletion of its object | `computer_archives` | `lib/computer-archives.ts` (and `lib/computer-cold.ts`, which marks a proof that failed inside its own claim) | state guards on every update; the copy is taken for deletion (and its wait written down) before its object is touched; the pack-away claim on the Brick's computer |
| What is left to delete outside for a deleted Brick | `brick_purges`, `bot_file_removals` | `lib/brick-purge.ts`; `lib/brick-files.ts` | one row per Brick / per file (primary key, unique file); retried with a next-try time |
| A voice note's files at the provider | `voice_note_cleanups` | `lib/voice-note-cleanups.ts` | unique (provider, kind, object), a lease per row |
| A usage report | `bots_ai_usage` | `app/api/bots/ai-usage/route.ts` | one `report_key` per report, written once |
| Extra usage granted; an App use counted | `meter_grants`, `app_uses` | `lib/meter-grants.ts`; `lib/app-uses.ts` | unique grant key; advisory lock per connection and universe |

What an older version can still do to these tables is tested in `__tests__/migrations/upgrade-from-populated-db.test.ts` ("lets an OLDER worker go on writing"):
the statements it sends keep working against the new columns, which are all nullable or defaulted. Known limits, not changed here:

- A receipt an older worker opens **after** the upgrade has no lease (the new `openReceipt` writes one). The sweep only picks up a `running` Apps receipt that has one,
  so it would settle by its own close and not by the sweep. Production (v0.3.44) has no receipts at all, so this can only arise on an environment that ran an earlier
  version of the work.
- `POST /api/meter/events` accepts any event id from the bot server, including one that begins `instant:` (the family Orbit writes for Instant runs). The game does
  not send one as far as the code that was read shows (the game repository was not searched beyond its default branch); reserving the prefix at that route would make
  the single writer a rule rather than a habit.

## The list

<!-- migrations:start -->
  1. `20251205145742_init`
  2. `20251207200516_add_wam_url_and_auth_to_rooms_remove_from_worlds`
  3. `20251208001747_add_last_ip_address`
  4. `20251208010900_add_is_guest_field`
  5. `20251208202356_remove_universe_member`
  6. `20251208203429_add_room_access_analytics`
  7. `20251211225849_add_visit_card`
  8. `20251215220634_add_membership_invitations`
  9. `20251215230302_update_membership_invitation_unique_constraint`
 10. `20251221021150_add_favorite_indexes`
 11. `20251226041154_add_room_templates`
 12. `20260106023008_add_bots`
 13. `20260106030000_add_bot_audit_fields`
 14. `20260109120000_add_ai_providers`
 15. `20260118154734_add_bot_metrics_and_conversations`
 16. `20260124130600_add_conversation_deduplication_features`
 17. `20260512_avatar_catalog`
 18. `20260626180626_remove_audit_log_fk`
 19. `20260626_fix_scope_id_unique`
 20. `20260628102846_add_bot_mcp_server`
 21. `20260629102707_add_mcp_server_headers`
 22. `20260629123719_add_mcp_test_result_fields`
 23. `20260804013519_add_bot_vision_support`
 24. `20260830000000_vision_provider_model`
 25. `20260926130943_add_user_preferences`
 26. `20260927170736_add_room_access_user_uuid_index`
 27. `20261004101856_player_reports`
 28. `20261005050000_add_bot_tool_timeout`
 29. `20261005140000_add_bot_companion_texture`
 30. `20261007060000_room_access_texture_ids`
 31. `20261011070000_user_avatar_outfit_updated_at`
 32. `20261012100000_user_outfits`
 33. `20261014100000_companion_none_after_outfits`
 34. `20261017180000_roles`
 35. `20261018220000_bot_permissions`
 36. `20261019100000_bot_access_rules`
 37. `20261019120000_bot_reply_caps_optional`
 38. `20261019130000_ai_keys_owner`
 39. `20261019140000_hide_bot_conversations`
 40. `20261019140000_universe_ai_default`
 41. `20261019150000_user_notices`
 42. `20261019160000_ai_key_lends`
 43. `20261019170000_ai_usage_who`
 44. `20261019180000_ai_key_health`
 45. `20261021090000_room_access_relinks`
 46. `20261023180000_ai_models_per_bot`
 47. `20261025180000_push_devices`
 48. `20261025190000_push_gateway`
 49. `20261026090000_ai_usage_price_facts`
 50. `20261026100000_artifacts`
 51. `20261026110000_nearby_shared_items`
 52. `20261027140000_ai_usage_channel_person`
 53. `20261027150000_reply_limits`
 54. `20261027180000_bot_limits`
 55. `20261027200000_unpin_bots_from_providers`
 56. `20261028090000_artifact_media`
 57. `20261028100000_bot_files`
 58. `20261030090000_nearby_shared_with`
 59. `20261030200000_bot_change_delete_permissions`
 60. `20261030210000_bot_tool_settings`
 61. `20261030220000_bot_action_requests`
 62. `20261030230000_voice_settings`
 63. `20261030231000_voice_providers`
 64. `20261030232000_bot_voice`
 65. `20261031000000_personal_voice_keys`
 66. `20261031010000_voice_key_health`
 67. `20261101000000_voice_key_usage`
 68. `20261101010000_voice_key_limits`
 69. `20261102000000_voice_reply_uses`
 70. `20261103210000_voice_default_voice`
 71. `20261104150000_tools_cut`
 72. `20261104170000_allow_more_times`
 73. `20261105110000_tool_signin_expired`
 74. `20261105120000_universe_ownership_offers`
 75. `20261106170000_universe_ai_current_voice_models`
 76. `20261106220000_voice_listen_uses`
 77. `20261108120000_voice_hidden_models`
 78. `20261110140000_usage_greeting`
 79. `20261111110000_bot_without_room`
 80. `20261111130000_artifact_just_you`
 81. `20261111150000_bot_file_seen_by`
 82. `20261111170000_default_brick`
 83. `20261111190000_meter_ledger`
 84. `20261111200000_brick_delete_undo`
 85. `20261111220000_guest_brick`
 86. `20261112080000_brick_items`
 87. `20261112082000_call_rule_bit`
 88. `20261112100000_app_connections`
 89. `20261112100000_memory_item_forgets`
 90. `20261112110000_bot_file_removals`
 91. `20261112120000_brick_computer`
 92. `20261112121000_meter_requests`
 93. `20261112122000_brick_item_delivery`
 94. `20261112123000_visiting_bricks`
 95. `20261112124000_brick_item_held`
 96. `20261112124000_visit_room_since`
 97. `20261112130000_brick_homes`
 98. `20261113090000_brick_goal_ask`
 99. `20261113120000_computer_job_run`
100. `20261113130000_app_catalog`
101. `20261113140000_app_ready_made`
102. `20261113150000_app_lend_team`
103. `20261113180000_voice_note_turns`
104. `20261113203000_voice_note_turns_state_index`
105. `20261114120000_visiting_bricks_on_by_default`
106. `20261114180000_app_direct_keys`
107. `20261114180000_app_share`
108. `20261114180000_brick_delivered_report`
109. `20261114180000_brick_templates`
110. `20261114190000_app_key_calls`
111. `20261114190000_brick_item_paused_by_template`
112. `20261114190000_computer_job_tokens`
113. `20261114200000_app_page_payments`
114. `20261114200000_brick_template_use_needs`
115. `20261114200000_computer_agent_turns`
116. `20261114210000_computer_job_brief`
117. `20261114220000_computer_files_list`
118. `20261115040000_computer_clean_claim_and_stopping`
119. `20261115050000_funding_books`
120. `20261115051000_instant_executor`
121. `20261115060000_app_request_key`
122. `20261115060000_spend_rules_and_task_receipts`
123. `20261115061000_computer_job_ended_by_rule`
124. `20261115070000_app_routes_and_demand`
125. `20261115120000_funding_books_followup`
126. `20261115190000_instant_closed_keys`
127. `20261115200000_instant_run_task_key`
128. `20261116220000_launch_defaults`
129. `20261116230000_app_use_limits`
130. `20261116233000_speech_limits`
131. `20261117000000_computer_reconcile`
132. `20261117010000_computer_job_route`
133. `20261117140000_app_key_request_reserved_tries`
134. `20261117150000_computer_report_back`
135. `20261117160000_brick_purge`
136. `20261117160000_brick_run_now_snooze`
137. `20261117160000_computer_report_files`
138. `20261117160100_brick_met`
139. `20261117170000_code_jobs`
140. `20261117170000_computer_control_transition`
141. `20261117170000_computer_file_cards`
142. `20261117180000_computer_report_delivery`
143. `20261117190000_brick_purge_chat`
144. `20261117190000_code_jobs_owned_results`
145. `20261117190000_computer_results_owned`
146. `20261117200000_computer_job_visits`
147. `20261117200000_computer_results_shared`
148. `20261117210000_voice_reply_seconds`
149. `20261117220000_saved_copy_writes`
150. `20261117230000_cold_storage`
151. `20261118020000_make_tried_at`
152. `20261118100000_code_jobs_closure_check`
153. `20261118110000_computer_hand_over_alive`
154. `20261118120000_code_jobs_nested_tried`
155. `20261118200000_brick_run_universe_ai`
156. `20261119090000_brick_item_failure_notice`
157. `20261119090000_page_order_intents`
158. `20261119090001_page_order_intents_wish_index`
159. `20261119090002_page_order_intents_buyer_index`
160. `20261119100000_app_key_request_reservation_epoch`
161. `20261119100000_spend_rule_fingerprint`
162. `20261119100000_task_receipt_lease`
163. `20261119110000_meter_grant_cancelled`
164. `20261119120000_meter_allowance_history`
165. `20261119130000_voice_note_reply_source`
166. `20261119140000_sign_in_notices_retry`
167. `20261119150000_meter_reservation_terms`
168. `20261119160000_sign_in_generation`
169. `20261119170000_computer_job_claims`
170. `20261119180000_brick_removals`
171. `20261119190000_guest_brick_pending_handover`
172. `20261119200000_computer_first_turn_sent`
173. `20261119210000_computer_turn_unproven`
174. `20261119212000_meter_grant_closed_keys`
175. `20261119220000_instant_refund_released`
176. `20261119221000_instant_refund_last_tried`
177. `20261119230000_ai_usage_report_key`
178. `20261119231000_instant_refund_zero_confirmed`
179. `20261120080000_computer_job_runner_fault`
180. `20261120090000_archive_deletion_since`
181. `20261120110000_task_receipt_failed_outcomes`
182. `20261120120000_computer_job_faults`
183. `20261120120000_page_order_reconcile`
184. `20261120130000_computer_refund_obligations`
185. `20261120140000_computer_fault_run`
186. `20261120140000_page_order_long_wait_index`
187. `20261121010000_brick_create_request_key`
188. `20261121100000_artifact_publish`
189. `20261121150000_computer_start_key`
190. `20261121200000_computer_late_told`
191. `20261122120000_computer_finish_intent`
192. `20261122140000_computer_start_ack`
193. `20261122220000_computer_ownership_and_start_attempts`
194. `20261123000000_computer_job_controls`
195. `20261123010000_computer_limit_pauses`
196. `20261123020000_computer_job_continues`
197. `20261123030000_computer_owner_lease_and_stretch`
198. `20261123040000_computer_commands_and_start_aliases`
199. `20261123050000_computer_park_hold_repair`
200. `20261123060000_computer_round8_fences`
201. `20261123070000_computer_round8_stretch_check`
202. `20261123080000_computer_round8_stretch_check_validate`
203. `20261124000000_computer_round9_columns`
204. `20261124100000_computer_power_ops`
205. `20261125000000_computer_mark_in_orbit`
206. `20261125100000_computer_take_over_check`
207. `20261126000000_app_actions`
208. `20261126100000_research_on_by_default`
209. `20261126120000_tool_person_heading`
210. `20261126130000_app_action_choice_by_person`
211. `20261126140000_app_action_choice_by_person_scope`
212. `20261126150000_brick_reports`
213. `20261126170000_usage_image_read`
214. `20261202120000_provider_apps`
215. `20261204120000_accountless_connect_kind`
216. `20261206120000_computer_job_outward_step`
217. `20261206130000_brick_input_sockets`
218. `20261206150000_brick_check_records`
219. `20261207060000_computer_job_outward_step_backfill`
220. `20261208190000_key_refused_replies`
221. `20261208220000_artifact_publish_states`
222. `20261209110000_github_repo_keys`
223. `20261209193000_brick_report_note_title`
224. `20261209220000_bot_action_covers_workflows`
225. `20261210010000_brick_human_ready_at`
226. `20261210020000_brick_made_by_brick`
227. `20261210160000_computer_job_inputs`
228. `20261210170000_computer_job_input_claim`
229. `20261210180000_file_reviews`
230. `20261210190000_file_review_item_key`
231. `20261211020000_file_review_item_legacy_key`
232. `20261211080000_bot_ai_assignment_rev`
233. `20261211100000_discover_listing_core`
234. `20261215180000_artifacts_copy_needs_source`
235. `20261215200000_discover_holds_released_at`
236. `20261215220000_discover_check_requested_at`
237. `20261216100000_discover_release_clock`
238. `20261216110000_discover_gates`
239. `20261216120000_cold_hold_guard`
240. `20261216130000_cold_first_return_guard`
241. `20261216140000_discover_retirement_events`
242. `20261216150000_computer_files_save_began_at`
243. `20261217010000_artifact_facts`
244. `20261217060000_decisions_check_engine`
245. `20261217070000_team_library`
246. `20261217080000_check_item_actions`
247. `20261217090000_daily_publishing`
248. `20261217100000_brick_usage_requests`
249. `20261217110000_discover_browse`
250. `20261217111000_discover_facts_actions`
251. `20261217112000_discover_facts_actions_validate`
252. `20261217113000_check_records_remind_index`
253. `20261217120000_discover_collections`
254. `20261217121000_discover_collections_keep_curated`
255. `20261217122000_discover_handle_reservations`
256. `20261217130000_discover_decision_receipts`
257. `20261217131000_decision_spend`
258. `20261218160000_voice_decision`
259. `20261222120000_bot_rows_without_email`
260. `20261222120500_bot_memory_forgets_done`
261. `20261222160000_library_reports`
262. `20261222170000_brick_people`
263. `20261222170000_friend_request_reason`
264. `20261223060000_brick_instructions_note`
265. `20261223110000_brick_member_key`
266. `20261223110100_brick_member_key_validate`
267. `20261223120000_decision_connections`
268. `20261223120000_library_platform_reports`
269. `20261224090000_bot_file_upload_proven`
270. `20261224120000_brick_item_held_no_usage`
271. `20261224160000_artifact_work_identity`
272. `20261224160050_daily_publication_work_index`
273. `20261224160100_artifact_version_work_index`
274. `20261224170000_player_blocks`
275. `20261224200000_key_refusal_runs`
276. `20261225120000_library_platform_removals`
277. `20261225150000_library_removal_record`
278. `20261225170000_library_removed_stays_withdrawn_repair`
279. `20261225220000_artifact_card_pictures`
280. `20261226100000_drive`
281. `20261226160000_held_friend_request_reason`
282. `20261226160100_held_friend_request_ignored`
283. `20261226170000_universe_emojis`
284. `20261226200000_player_block_order`
285. `20261227140000_bot_file_removal_turns`
286. `20261227140100_bot_files_file_id_index`
287. `20261227140200_bot_files_url_file_index`
288. `20261227140300_nearby_shared_link_file_index`
289. `20261227140400_nearby_shared_listed_file_index`
290. `20261227145000_brick_run_told_event`
291. `20261227150000_bot_file_removal_lists_end`
292. `20261227150000_brick_report_cases`
293. `20261227200000_brick_work_cards`
294. `20261229100000_brick_devices`
295. `20261229100100_brick_device_turns`
296. `20261229100200_brick_device_pairing_speech`
297. `20261229150000_artifact_name_on_link`
298. `20261230120000_drive_trash_guard`
299. `20261230130000_task_call_counted_once`
300. `20261230190000_artifact_name_off_carried_over`
301. `20261230210000_version_previews`
302. `20261230211000_file_previews`
303. `20261230212000_bot_files_owner_index`
304. `20261230213000_file_origin_copies`
305. `20261231100000_brick_device_longer_keys`
306. `20261231101000_file_origin_deleted_files`
307. `20261231102000_discover_reason_causes`
308. `20261231103000_library_follows`
309. `20261231105000_own_cover_moves_with_page`
310. `20261231105500_maker_words_from_older_orbit`
311. `20261231110000_discover_maker_pages_always_on`
312. `20261231132000_profile_pin_order`
313. `20261231200000_draw_previews_again`
314. `20270101080000_picture_heavy_games_again`
<!-- migrations:end -->

**Games that got only a title for a picture (`20270101080000_picture_heavy_games_again`).** It changes no table: it puts their picture jobs back in the line, to start a quarter of an hour later so the Orbit being replaced cannot spend them. Look for the new pictures from then on. A page whose new try fails keeps the picture it had. An old Orbit still running can use up a job before or after this, so step 4 of "Cutover for 0.5.15" checks once more after it has stopped.

**Maker pages across the change of Orbit (`20261231105500_maker_words_from_older_orbit`).** It adds one trigger on `discover_makers` and one on `users`, and rewrites no row, so that what an older Orbit saves during the deploy or after a rollback stays in step with the profile. It runs before the copy in `20261231110000`. It waits at most five seconds for its lock: if it gives up, run `prisma migrate resolve --rolled-back 20261231105500_maker_words_from_older_orbit`, then deploy again. The maker form of a game from before one profile can still change the page address; a name or line changed there is refused, says it was not saved, and is written in the profile instead. The copy in `20261231110000` first waits, at most five seconds, for a save the older Orbit is making. If it gives up, or the database ends it in a deadlock, nothing of it is applied (Prisma then only says that the current transaction is aborted): run `prisma migrate resolve --rolled-back 20261231110000_discover_maker_pages_always_on`, then deploy again.

**The pinned creation at the top of a page (`20261231132000_profile_pin_order`).** It adds one nullable column to `daily_profile_pins`, so no row is rewritten. It waits at most five seconds for its lock and fails rather than hold up writes: run `prisma migrate resolve --rolled-back 20261231132000_profile_pin_order`, then deploy again in a quieter moment. An older Orbit still serving during the deploy, or after a rollback, leaves the column empty.

**A file from an encrypted chat stays marked through Deleted files (`20261231101000_file_origin_deleted_files`).** It replaces two trigger functions so that a copy written after the marked file was deleted gets the mark, and a copy waiting in Deleted files gets it too, then marks what is already there. It changes no table; an older Orbit keeps working.

**Discover reasons and a Library that follows Publish (`20261231102000_discover_reason_causes`, `20261231103000_library_follows`).** The first widens the list of reasons on `discover_listings` and sends the versions refused only for the check's own doubt to be asked again; the second adds two nullable columns to `library_items`, so no row is rewritten. Both wait at most five seconds for their lock and fail rather than hold up writes: run `prisma migrate resolve --rolled-back <migration name>`, then deploy again in a quieter moment. An older Orbit still serving during the deploy, or after a rollback, leaves the new columns empty.

**An uploaded cover moves with its page (`20261231105000_own_cover_moves_with_page`).** It replaces one trigger function and touches no row. A writer that changes a page's file without naming its pictures is now refused when they include the owner's uploaded cover, so an older Orbit cannot throw the upload away; its change fails and is rolled back whole.

**Pictures of versions and previews of files (`20261230210000_version_previews` to `20261230213000_file_origin_copies`).** The first adds the picture columns to `artifact_versions` and `library_item_versions` and creates `preview_jobs`; its triggers queue a picture for every new version, whichever Orbit saves it, and list a version's pictures for removal with its file. The second adds `from_encrypted_chat` to `bot_files`, false for every row there. `20261230212000_bot_files_owner_index` builds its index concurrently, in a migration of its own. If that build is interrupted it leaves an invalid index behind: run `DROP INDEX CONCURRENTLY IF EXISTS "bot_files_owner_id_idx";`, then `npx prisma migrate resolve --rolled-back 20261230212000_bot_files_owner_index`, and deploy again. The last one passes the mark on to every copy of a file its owner has; it replaces the trigger of the second and changes no row that has no marked copy. The three that alter tables wait at most five seconds for their lock and fail rather than hold up writes; the deploy can then be run again after the same `migrate resolve`, with that migration's name. An older Orbit still serving during the deploy, or after a rollback, keeps working: the new columns have defaults, the triggers do the rest, and nothing needs to be undone.

**Brick reports, old and new Orbit side by side (`20261227150000_brick_report_cases`).** A case of the new kind (it has a code) is Working on only with the issue that was checked, and Fixed only with that issue and the release; it reaches Fixed only through Working on, or by going back there on its own when the report that brought it back is taken back. Only the new Orbit asks for them, so the database holds the rule: a check on `brick_report_problems` refuses those states for a coded case without them, and an older Orbit that moves a coded case by state alone gets an error, not a silent move. An older Orbit finds a report's case without its code, so the database also refuses a report with no code that would join a coded case: during the overlap that report fails and is sent again. A report delivered after its case was Fixed brings the case back whichever Orbit confirms the receipt (a trigger on `brick_report_notes`), and a case that came back starts Working on with no release, so the release of the fix that did not hold is never accepted again. A fix notice goes only for the release the bot service says it is running when it asks: a poll from an older release, or one that names none, gets none. A fix stays marked live for five minutes after the last poll from a release that has it, so bot servers of two releases running side by side do not switch it off and on, and a rollout that was reversed stops showing it. Orbit takes the release from the bot service on its word, as it does the rest of that service: the holder of the bot service token is trusted with these notices and their addresses. Matrix keeps one message for one transaction key within one chat only: the notice for one owner is sent again with the same key if its confirmation is lost, and if the Brick that sends it changes between tries (a note was taken back) it can reach the owner's other chat too. The operator page says "sent again if its confirmation is lost" for that reason.

**Rolling Orbit back below `20261227150000_brick_report_cases`.** An older Orbit finds a case without its code. Where the only case for a problem is a coded one, the database refuses the older Orbit's report every time, so reports of that problem are lost for as long as the older code serves. Before it serves, run `DROP TRIGGER "brick_report_notes_keep_their_case" ON "brick_report_notes";`: the older Orbit then takes those reports, and they join the coded case. After rolling forward, with no container of the older Orbit left, put it back: `CREATE TRIGGER "brick_report_notes_keep_their_case" BEFORE INSERT ON "brick_report_notes" FOR EACH ROW WHEN (NEW."code" IS NULL) EXECUTE FUNCTION "brick_report_note_keeps_its_case"();`. An older Orbit still cannot move a coded case to Working on or Fixed.

**Migration 260** (`20261222120500_bot_memory_forgets_done`) numbers the Forgets: it adds `number` to `bot_memory_forgets` (the few waiting rows are numbered at once), with a sequence and a trigger that numbers each new one under a per-Brick lock, and creates one empty table, `bot_memory_forgets_done`, with a second trigger that writes a note there whenever a waiting Forget's row goes. Adding the column and the triggers holds writes to `bot_memory_forgets` for an instant. An older Orbit still serving during the deploy knows nothing of either: a Forget it makes is numbered and one reported through it is noted all the same. **A restored database backup is not put back into service by these steps alone:** follow the ones below, which stop for the owner of the production data.

**Restoring a database backup.** A backup brings back what was forgotten, deleted or taken away after it was taken (Brick memory, chats, files, Bricks, accounts, access), and it does not hold the record that it was. Bot servers also keep what Orbit had not taken when they stopped, and send it later.

1. Stop every bot server, then every Orbit instance and anything else that writes to the database, and check that each one has stopped. Start nothing again before step 7.
2. Keep the database being replaced: restore into a new database, never over it, and do not drop it. If it answers, read the last Forget number given, now that nothing writes to it: `SELECT last_value FROM "bot_memory_forgets_number_seq";`. Write it down outside both databases, with the date and which database it was read from. This is the **verified number**. If the query does not answer, or that database is gone, there is no verified number: never guess one, take an older note of it or work it out from the clock.
3. Restore the backup into the new database and check that it was taken from migration 260 on: `SELECT count(*) FROM _prisma_migrations WHERE migration_name = '20261222120500_bot_memory_forgets_done' AND finished_at IS NOT NULL AND rolled_back_at IS NULL;` must answer `1`. **A backup that answers anything else, or has no such table, is not covered by this procedure:** run no migration on it, keep everything stopped and go to the owner.
4. With a verified number, run on the restored database, with that number in place of `<verified number>`: `SELECT setval('bot_memory_forgets_number_seq', GREATEST((SELECT last_value FROM "bot_memory_forgets_number_seq"), <verified number>));`. The next Forget is then numbered above it.
5. **Stop here. Do not point Orbit or a bot server at the restored database until the owner of the production data has cleared it.** A number that could be read is not clearance: it restores no Forget and no deletion. Clearing it takes evidence from outside the restored database that nothing forgotten, deleted or taken away since the backup comes back, or the owner's own decision on how to deal with what would. The Forget tables of the database being replaced are only part of that evidence: a reported Forget is noted there for 8 days at most (a Brick purge, or deleting a room bot or its room, world or universe, removes its notes at once), and not every deletion or access change is recorded at all, so an empty table proves nothing. The bot servers' Redis also holds direct messages they had taken in and not yet answered; those under 24 hours old are answered, and can be remembered, when a bot server starts, so the clearance covers them too. Without the evidence or the decision, everything stays stopped.
6. Once the restored database is cleared, and before any bot server starts, set aside the memory the bot servers kept, with or without a verified number. In the bot servers' Redis (their `REDIS_HOST`, `REDIS_PORT` and `REDIS_PASSWORD`, database `REDIS_DB_NUMBER`, which is 1 when unset): `redis-cli -h <host> -p <port> -n <db> RENAME bots:memory:held bots:memory:held:set-aside-<date>`. When Redis has a password, never type it into a command (the shell keeps its history): first run `read -rs REDISCLI_AUTH && export REDISCLI_AUTH` (in bash; type the password, which is not shown, and press Enter), then the `redis-cli` commands, and `unset REDISCLI_AUTH` after the last one. `OK` means it is set aside; `ERR no such key` means nothing was kept. Then `EXISTS bots:memory:held`, run the same way, must answer `0`. If Redis cannot be reached, do not start any bot server. **Never rename it back while the restored database is in use:** it expires by itself within 7 days. The cost is the chat memory Orbit had not yet taken.
7. Then start Orbit, then the bot servers. A restart of a bot server does not clear what it left in Redis, so a later restore goes through all of these steps again.

**Going back to an Orbit from before the Drive (`20261226100000_drive`).** The migration only adds, so the older Orbit starts and runs, but it does not know Deleted files (`drive_trash`): it can have the uploader remove a stored file that a deleted entry still needs, and its Forget leaves those entries in place, so a later move forward could put a forgotten person's file back. From `20261230120000_drive_trash_guard` the database refuses that removal: an older Orbit's removal poll fails while a file of Deleted files is due, so the file stays, and no other removal in that handout goes either until you come forward again. Its Forget is still unaware of the bin. Prefer fixing forward. Before an older Orbit is allowed to write again, have the newer one clear Deleted files for good (this cannot be undone): stop the bot servers, run `UPDATE "drive_trash" SET "deleted_at" = now() - interval '31 days';`, leave the newer Orbit running until its hourly sweep has made `SELECT count(*) FROM "drive_trash";` answer 0, then switch.

**The removal queue's turns and the four file-link indexes.** `20261227140000_bot_file_removal_turns` adds `bot_file_removal_queue.turn_at` (a column with a default, no rewrite) and one index on that queue, under a 5 s lock timeout; the queue is new in this release, so nothing writes to it while they are made. `20261227140100_bot_files_file_id_index`, `20261227140200_bot_files_url_file_index`, `20261227140300_nearby_shared_link_file_index` and `20261227140400_nearby_shared_listed_file_index` each build one index `CONCURRENTLY`, alone in its file, so no write waits while the existing rows are read. They have no lock limit: they wait for transactions that are already open, and block nothing while they wait. **If one is interrupted** it can leave an invalid index that `IF NOT EXISTS` would then skip: drop that index (`DROP INDEX CONCURRENTLY IF EXISTS "<its name, in the migration file>";`), run `prisma migrate resolve --rolled-back <the migration's name>` and deploy again. To check all four: `SELECT indexrelid::regclass, indisvalid FROM pg_index WHERE indexrelid::regclass::text IN ('bot_files_file_id_idx', 'bot_files_url_file_idx', 'nearby_shared_items_link_file_idx', 'nearby_shared_items_listed_file_idx');` answers true four times.

`20261227145000_brick_run_told_event` adds two nullable columns to `brick_item_runs` (`told_event_id`, `headline`; no rewrite, no row changes) under a 5 s lock timeout. An older Orbit leaves them empty. On a timeout run `prisma migrate resolve --rolled-back 20261227145000_brick_run_told_event` and deploy again.

`20261229100000_brick_devices` creates the tables for linked devices. Its foreign keys take a lock on `users` and on `bots`, and its trigger one on `bots`, under a 5 s lock timeout. An older Orbit knows none of the new tables. On a timeout run `prisma migrate resolve --rolled-back 20261229100000_brick_devices` and deploy again.

**Migrations 280 to 284.** 280 (`20261227140000_bot_file_removal_turns`) adds `bot_file_removal_queue.turn_at` (a column with a default, no rewrite) and one index on that queue, under a 5 s lock timeout; the queue is new in this release, so nothing writes to it while they are made. 281 to 284 each build one index `CONCURRENTLY`, alone in its file, on `bot_files` (281, 282) and `nearby_shared_items` (283, 284), so no write waits while the existing rows are read. They have no lock limit: they wait for transactions that are already open, and block nothing while they wait. **If one is interrupted** it can leave an invalid index that `IF NOT EXISTS` would then skip: drop that index (`DROP INDEX CONCURRENTLY IF EXISTS "<its name, in the migration file>";`), run `prisma migrate resolve --rolled-back <the migration>` and deploy again. To check all four: `SELECT indexrelid::regclass, indisvalid FROM pg_index WHERE indexrelid::regclass::text IN ('bot_files_file_id_idx', 'bot_files_url_file_idx', 'nearby_shared_items_link_file_idx', 'nearby_shared_items_listed_file_idx');` answers true four times.

### `20261222120000_bot_rows_without_email` moves data the release before reads by its old key

The release before looks Brick memory, Forgets and files up by email, so once this migration has run it no longer finds them and may write them again under the email. Stop the old bot servers before Orbit deploys, then deploy Orbit and the game right after, and do not start an old bot server again: one that runs after this migration cannot bring back what it remembered about people who have no account and are known by email, and what it saves about them next takes the place of what was there. If the new Orbit does not come up, fix forward and redeploy it: do not leave the old one serving. After the deploy, check that no old Orbit instance is still running. Until then, do not use a Brick's Forget.

**Did it commit?** The file is one transaction, so it moved everything or nothing, but a deploy killed just as it committed can leave Prisma recording it as failed. Before deploying, with the bot servers stopped, write down the answer of this count of rows still kept under an email (a whole Forget that is waiting keeps its email on purpose and is not counted):
<!-- email-count:start -->
```sql
SELECT count(*) FROM (
  SELECT "user_uuid" AS "id" FROM "bots_conversations_recent"
  UNION ALL SELECT "user_uuid" FROM "bots_memory"
  UNION ALL SELECT "user_uuid" FROM "bot_memory_item_forgets"
  UNION ALL SELECT "person_ref" FROM "bot_files"
  UNION ALL SELECT unnest("seen_by") FROM "bot_files"
) AS "kept"
WHERE "id" ~ '^[^@[:space:]]+@[^@[:space:]]+$' AND "id" !~ U&'[\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]';
```
<!-- email-count:end -->
If Prisma records `20261222120000_bot_rows_without_email` as failed, run the count again before anything else. **0 where it was more:** it committed, so run `prisma migrate resolve --applied 20261222120000_bot_rows_without_email` and deploy again. **The same as before:** it did not, so run `prisma migrate resolve --rolled-back 20261222120000_bot_rows_without_email` and deploy again. If it was 0 before, use `--rolled-back`: there is nothing for a second run to move. Any other answer: stop and look before resolving either way.

### A local database that applied an earlier head of `20261210160000_computer_job_inputs`

An earlier head of that migration (`1befb20d`, only ever on the open PR #1094) also added `copying_at`. The file is back to its first form, and `20261210170000_computer_job_input_claim` adds `copying_at` and `claim_id` with `IF NOT EXISTS`, so every database reaches the same schema. `migrate deploy` (dev, production, CI) checks no schema drift and never resets; at most it warns that an applied migration file was modified, which is a checksum warning and not drift. A local database that applied the earlier head meets the same change in `npm run db:migrate` (`migrate dev`), which treats a modified applied migration as a reason to offer a reset. Do not reset it: keep the data by writing the file's current checksum on its row, then migrate as usual:

```sql
UPDATE "_prisma_migrations" SET "checksum" = '51e9db0d79f1c607fc3952ed8f74cf4a03791c6b14021b7f77826d9e9ab57438' WHERE "migration_name" = '20261210160000_computer_job_inputs';
```

