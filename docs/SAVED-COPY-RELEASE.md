# Release saved-copy readers first

1. Use a clean checkout of this release. Run `node scripts/prepare-saved-copy-readers.mjs` before building the first image. Stop if the command fails. This image reads both names and publishes under the old name. Deploy this image to every Orbit instance and background worker that reads or writes saved copies. Keep it available for rollback.
2. Confirm that every older instance and job has drained, including long-running saves. Build the normal image from a second clean checkout of the same revision. This image writes separate generations. Roll it out only after all remaining readers understand those names.

## Returning to older readers

To return to the first image, drain generation writers first. Its readers understand both names. For a version older than the first image, use the procedure below.

1. Stop incoming traffic and background jobs that read, save, restore or purge computer files. Drain in-flight operations, including outstanding bucket requests. Keep them stopped throughout conversion.
2. From the normal release checkout with its installed dependencies and the deployment's usual storage and database configuration, run `node_modules/.bin/tsx scripts/restore-saved-copy-names.ts`. It copies the selected generation to the old name, leaves a newer legacy save in place and verifies each copy. It skips removed Bricks and keeps all generations.
3. On any error keep traffic stopped, correct the cause and repeat the conversion. Resume the older version only after the command succeeds. Repeat the reader-first sequence on the next upgrade.
