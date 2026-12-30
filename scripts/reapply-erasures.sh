#!/bin/sh
# Run after restoring a database backup: every account that had been erased is erased again (Orbit #509).
# Usage: ADMIN_API_URL=https://orbit.example ADMIN_API_TOKEN=... sh scripts/reapply-erasures.sh
set -eu
: "${ADMIN_API_URL:?set ADMIN_API_URL to Orbit's own address}"
: "${ADMIN_API_TOKEN:?set ADMIN_API_TOKEN}"
curl --fail-with-body --silent --show-error -X POST -H "Authorization: Bearer ${ADMIN_API_TOKEN}" "${ADMIN_API_URL%/}/api/admin/account-deletions"
echo
