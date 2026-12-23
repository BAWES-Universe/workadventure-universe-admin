# Nightly backups

One small service that runs next to the data. Every night it copies databases, Redis, folders and buckets to another
place, encrypted, and proves each database copy restores. Every hour it also lists what exists, so that what people
deleted stays deleted after a restore. It reports each run to Orbit and to Sentry's cron monitor.

**These copies add to the server host's own backups (Hetzner's). They do not replace them, so leave those on.** The
host's server backups hold the server's disk, not attached volumes or object storage, go when the server is deleted,
and bring deleted things back when restored.

Deploy one per server, each with the sources that server can reach.

## Settings

The hour of the nightly run and how many daily, weekly and monthly copies are kept live in Orbit
(`/api/admin/backups`). The job reads them before each run. It starts at 23:00 UTC with 7, 4 and 6.

The rest is where things are, set on the service:

| Variable | What it is |
| --- | --- |
| `BACKUP_NAME` | This server's name in Orbit: small letters, digits, dashes |
| `BACKUP_POSTGRES_<NAME>` | A database address (version 16, 17 or 18) |
| `BACKUP_REDIS_<NAME>` | A Redis address |
| `BACKUP_DIR_<NAME>` | A folder mounted into the container |
| `BACKUP_BUCKET_<NAME>` | A bucket as `remote:bucket`, the remote set with `RCLONE_CONFIG_<REMOTE>_*` |
| `RESTIC_REPOSITORY` | Where database, Redis and folder copies go ([restic's forms](https://restic.readthedocs.io/en/stable/030_preparing_a_new_repo.html)) |
| `RESTIC_PASSWORD` | Encrypts every copy. **Lose it and the copies cannot be read.** Keep it somewhere else too |
| `BACKUP_FILES_DEST` | Where bucket copies go, as `remote:path`. Needed with any bucket |
| `ORBIT_URL` | Orbit's address |
| `BACKUP_REPORT_TOKEN` | The same value as on Orbit. It opens nothing else |
| `SENTRY_CRONS_URL` | `https://<host>/api/<project>/cron/<monitor>/<public key>/`. Sentry then alerts on a failure and on a night with no word at all |

Keep the destination somewhere else than the server and storage being copied. Mount a volume at `/state`.

## Where it goes: a private Cloudflare R2 bucket

1. Make a new bucket used for nothing else. Under Location choose the **EU jurisdiction**: it cannot be changed later.
2. Leave public access off.
3. Make an API token with Object Read & Write on that bucket only.
4. Set, on the service (`<endpoint>` is `https://<account id>.eu.r2.cloudflarestorage.com`):

```sh
RESTIC_REPOSITORY=s3:<endpoint>/<bucket>/restic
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

The job's token can delete, because it removes old copies. Someone who takes over the server could use it, which is one
more reason to keep the host's backups on.

`node main.mjs once` runs one full backup now.

## Restoring

Run these in the container. Stop the app first, restore into a **new, empty** database or folder, then point the app at
it. `--until <time>` gives things as they were before that time, for a mistake rather than a lost disk.

```sh
node restore.mjs list
node restore.mjs database <name> <empty-database-url> [--until 2026-12-23T14:00:00Z]
node restore.mjs bucket <name> <destination>
node restore.mjs dir <name> <empty-folder>
node restore.mjs redis <name> <file.rdb>
```

`database`, `bucket` and `dir` apply deletions by themselves. A deleted Brick is left marked as gone for Orbit's own
cleanup, which finishes it the next time the bot server sweeps.

What does **not** come back right:

- Anything deleted after the last hourly list (up to an hour) comes back.
- A value that was blanked or changed, with its row still there, comes back as it was in the copy.
- Redis comes back as it was copied.
- Tables with no unique key are not checked for deletions; the restore names them.
- Files added since the last nightly run are not in the copy.

## Not covered

The deploy platform's own settings and secrets, `ENCRYPTION_KEY` above all. Orbit's saved keys cannot be read without
it, so keep a copy of it apart from these backups.

## Test

`node --test test/e2e.test.mjs` runs the whole job against a throwaway Postgres and Redis. CI runs it inside the image.
