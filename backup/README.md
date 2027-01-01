# Nightly backups

One small service that runs next to the data. Every night it copies databases, Redis, folders and buckets to another
place, encrypted, and proves each database copy restores. Every hour it also lists what exists, so that what people
deleted stays deleted after a restore. It reports each run to Orbit and to Sentry's cron monitor.

**These copies add to the server host's own backups (Hetzner's). They do not replace them, so leave those on.** The
host's server backups hold the server's disk, not attached volumes or object storage, go when the server is deleted,
and bring deleted things back when restored.

Deploy one per server, each with the sources that server can reach.

## Settings

The values live in Orbit (`/api/admin/backups`) and the job reads them before each run:

| Value | Starts at | What it is |
| --- | --- | --- |
| `hourUtc` | 23 | The hour of the nightly run |
| `keepDaily`, `keepWeekly`, `keepMonthly` | 7, 4, 6 | How many copies are kept |
| `dropPercent` | 50 | A source that has this much less than at its last good copy is held |
| `minimumDays` | 7 | No copy is removed before it is this old (7 or more) |
| `wholeDays` | 31 | How long a whole copy, the kind a lock protects, is kept. The newest of each is never removed |
| `repackGigabytes` | 20 | The most one night rewrites to clear removed data out of shared storage files. The rest waits |
| `commandMinutes` | 180 | The longest one step may take |

The rest is where things are, set on the service. All of the first seven are required:

| Variable | What it is |
| --- | --- |
| `BACKUP_NAME` | This server's name in Orbit: small letters, digits, dashes. Its own for every server |
| `RESTIC_REPOSITORY` | Where database, Redis and folder copies go. **One path for each server** ([restic's forms](https://restic.readthedocs.io/en/stable/030_preparing_a_new_repo.html)) |
| `RESTIC_PASSWORD` | Encrypts every copy. **Lose it and the copies cannot be read.** Keep it somewhere else too |
| `BACKUP_FILES_DEST` | Where the locked whole copies and the bucket copies go, as `remote:path` |
| `ORBIT_URL` | Orbit's HTTPS address |
| `BACKUP_REPORT_TOKEN` | The same value as on Orbit. It opens nothing else |
| `SENTRY_CRONS_URL` | `https://<host>/api/<project>/cron/<monitor>/<public key>/`. Sentry then alerts on a failure and on a night with no word at all |
| `BACKUP_POSTGRES_<NAME>` | A database address (version 16, 17 or 18), special characters percent-encoded |
| `BACKUP_REDIS_<NAME>` | A Redis address |
| `BACKUP_DIR_<NAME>` | A folder mounted into the container |
| `BACKUP_BUCKET_<NAME>` | A bucket as `remote:bucket`, the remote set with `RCLONE_CONFIG_<REMOTE>_*` |

Keep the destination somewhere else than the server and storage being copied.

Two volumes:

- `/state` must last: it remembers the last run and that the copies exist.
- `/work` holds readable copies while a run is going. It **must** be a volume of its own with a size limit, one that
  does not outlive the container. The job refuses to run when `/work` is on the system's disk, because a large dump
  could fill that and stop the live databases. It tells the two apart by their sizes, so make it a different size from
  the system's disk. It needs room for the dump twice and for the database restored from
  it, which can be many times the size Postgres reports when large text compresses well. Each folder also needs room
  there for one archive of itself. Two ways to make one:

```sh
# A fixed-size file on disk, mounted on the server and given to the container as /work (add it to /etc/fstab too)
fallocate -l 30G /var/lib/backup-work.img && mkfs.ext4 -F /var/lib/backup-work.img
mkdir -p /mnt/backup-work && mount -o loop /var/lib/backup-work.img /mnt/backup-work

# Or in memory, where the server has it to spare
docker run --tmpfs /work:size=4g ...
```

The restore test restores as a role that is not a superuser, in a server that has none of the job's settings. A
database holding objects only a superuser can make (a custom operator class, an untrusted-language function) would
fail its test and be reported.

## What it does when something is wrong

- **A copy is good only once proven.** A database copy counts after it has been restored and every table counted.
- **Held copies.** A source that suddenly has nothing, or far less, is reported and held. Its older good copies and
  lists stay, nothing is removed for it, and a bucket's copy only gains files: one it changes keeps its earlier version,
  which a restore takes unless told `--held`. It clears when the source recovers, or
  when an admin accepts it (`PATCH /api/admin/backups {"acceptDrops": true}`, with `seenAt`, the latest `at` among all the held
  items a page had shown, to cover no more than that). Accepting covers what was held at that
  moment only. A later fall is held again. Copies from before hold times were recorded need a fresh held copy before acceptance.
- **Retention.** Old copies are removed only for sources with nothing wrong that night, never the newest good one.
- **Schema changes.** The job gives way as soon as anything waits for a lock it holds, and tries again later.
- **Retries.** What failed is tried again after 1, 2, 4, 8 and then every 12 hours.

## Where it goes: a private Cloudflare R2 bucket

1. Make a new bucket used for nothing else. Under Location choose the **EU jurisdiction**: it cannot be changed later.
2. Leave public access off.
3. Make an API token with Object Read & Write on that bucket only. It cannot change the rules of step 6.
4. Make `RESTIC_PASSWORD`, long and random, and **save your own copy in a password manager before setting it.** The
   service needs it every night. If the server is lost, your copy is the only thing that opens the backups.
5. Set, on the service (`<endpoint>` is `https://<account id>.eu.r2.cloudflarestorage.com`, `<server>` is `BACKUP_NAME`):

```sh
RESTIC_REPOSITORY=s3:<endpoint>/<bucket>/<server>/restic
AWS_ACCESS_KEY_ID=...
AWS_SECRET_ACCESS_KEY=...
AWS_DEFAULT_REGION=auto
BACKUP_FILES_DEST=r2:<bucket>/files
RCLONE_CONFIG_R2_TYPE=s3
RCLONE_CONFIG_R2_PROVIDER=Cloudflare
RCLONE_CONFIG_R2_ENDPOINT=<endpoint>
RCLONE_CONFIG_R2_ACCESS_KEY_ID=...
RCLONE_CONFIG_R2_SECRET_ACCESS_KEY=...
RCLONE_CONFIG_R2_NO_CHECK_BUCKET=true
```

6. For each server, add a [lock rule](https://developers.cloudflare.com/r2/buckets/bucket-locks/) on the bucket
   for the prefix `files/<server>/locked/`, of 30 days: less than `wholeDays`. Put no lock on any other prefix, and no
   rule that deletes objects by age. The job removes old copies itself.

Until the lock is in place every nightly run reports `lock` as failed: it writes a small file there and tries to
delete it, and only the lock's own refusal passes. That cannot tell how long the lock is, so check the rule says 30
days.

### What someone who takes over a server can and cannot delete

The server's key has to be able to delete, because the job removes old copies. So every good database, folder and Redis
copy, and every list, is also kept **whole**, one file each, under `locked/`, where the lock stops that key from
deleting or changing it for 30 days. The repository beside it cannot be protected this way: its copies share stored
pieces, so deleting one old piece can break new copies too. The whole copies take more storage than the repository: a
full one every night, kept for a month.

Each whole copy is read back after it is written. One that fails this is reported, but the lock keeps it from being
removed, so a restore may pick it until the next good one. If it will not unpack, give an earlier `--until`.

A folder's whole copy holds every file that was there when it was packed, or it fails and is tried again: one removed
in that moment, or shrinking while it is read, fails it.

A source that is failing or held, or a run that cannot open the repository, makes no new whole copy. The last one is
not removed by the job, but once its 30 days are over the lock no longer protects it.

A lock does not stop new files from being added, under any name. That is why a restore with `--locked` goes by when a
file reached the store, and needs `--until`.

**Uploaded files (buckets) have no locked copy.** Someone holding the server's key could delete their copies, and the
host's server backups do not hold object storage.

## When something is no longer backed up

The job only tidies what it is still told to back up. The copies of a source taken out of the variables stay until
they are removed by hand, in the container. Its kinds are `db` and `keys-postgres` for a database, `redis` for Redis,
`dir` and `keys-dir` for a folder, and `keys-bucket` for a bucket.

```sh
# For each kind: look, then remove what is listed
restic snapshots --host "$BACKUP_NAME" --tag <kind>,name-<name>
restic forget <the ids listed> && restic prune --max-unused 0

# The whole copies, for each kind. The lock keeps those younger than 30 days: run it again later
export RCLONE_CONFIG_SEALED_TYPE=crypt RCLONE_CONFIG_SEALED_PASSWORD="$(rclone obscure "$RESTIC_PASSWORD")"
RCLONE_CONFIG_SEALED_REMOTE="$BACKUP_FILES_DEST/$BACKUP_NAME/locked" rclone purge sealed:<kind>/<name>

# A bucket's files
RCLONE_CONFIG_SEALED_REMOTE="$BACKUP_FILES_DEST" rclone purge "sealed:$BACKUP_NAME/<name>"
```

## Restoring

Run these in the container, or in a new one from the same image with the same variables. Restore into a **new, empty**
database or folder, then point the app at it.

- **Lost disk or lost database:** stop the backup job first, and use `--until` with the time of the loss.
- **A mistake** (something deleted or changed by accident): `--until` with the time before it.

```sh
node restore.mjs list
node restore.mjs database <name> env:TARGET_DATABASE_URL --until 2026-12-23T14:00:00Z
node restore.mjs bucket <name> <empty-destination>
node restore.mjs dir <name> <empty-folder>
node restore.mjs redis <name> <file.rdb>
node restore.mjs database <name> env:TARGET_DATABASE_URL --locked --until 2026-12-23T14:00:00Z
```

- **A server was broken into:** add `--locked`, with `--until` a time before the break-in. It reads only the whole
  copies, so it works with the repository gone, and ignores everything that reached the store, or is named, after `--until`.
  `database`, `dir`, `redis` and `list` take it.

**Before anyone uses what you restored:**

1. Wait for the restore to say what it removed again. If it says `STOPPED`, deletions have not been redone yet. If it
   says `NOT REMOVED`, sort out what it names by hand: in the old copy something that still exists depends on it, a
   universe whose old owner has left, say.
2. If this Orbit has account deletion, run its `scripts/reapply-erasures.sh`, so that accounts erased since the copy
   are erased again.
3. Read the list below: what it names comes back and has to be redone by hand.

`database`, `bucket` and `dir` apply deletions by themselves. If that would remove a large share of what was just
restored, they stop, show the counts and change nothing more; `--apply-deletions` goes ahead. `--held` uses the newest
copy even if it was held. A deleted Brick is left marked as gone for Orbit's own cleanup, which finishes it the next
time the bot server sweeps.

What does **not** come back right:

- Anything deleted after the last hourly list (up to an hour) comes back.
- A value that was blanked or changed, with its row still there, comes back as it was in the copy.
- Redis comes back as it was copied.
- Tables with no unique key are not checked for deletions; the restore names them.
- Database roles and permissions are not copied.
- Files added since the last nightly run are not in the copy.

## Before the first real run

Restore one real copy into a scratch database by hand, once with `--locked`, start Orbit on it, and check that
`RESTIC_PASSWORD` and `ENCRYPTION_KEY` are stored somewhere other than the server.

## Not covered

The deploy platform's own settings and secrets, `ENCRYPTION_KEY` above all. Orbit's saved keys cannot be read without
it, so keep a copy of it apart from these backups.

## Test

`node --test test/e2e.test.mjs` runs the whole job against a throwaway Postgres and Redis. CI runs it inside the image.
