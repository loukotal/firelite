#!/usr/bin/env bash
# Linux: run the complete local integration command, never the live API suite.
# Use a dedicated checkout with dependencies, local fixtures and local.env.sh.
set -euo pipefail
umask 077
if [[ ${1:-} != --inside ]]; then
  if [[ $# -ne 2 ]]; then
    echo "usage: $0 /path/to/app-worktree /path/to/firelite" >&2
    exit 2
  fi
  db=${FIRELITE_APP_DB:-demo}
  [[ $db =~ ^[a-z][a-z0-9_]{0,62}$ ]] || { echo 'Invalid application database name' >&2; exit 2; }
  here=$(realpath "$0")
  checkout=$(realpath "$1")
  binary=$(realpath "$2")
  [[ -x $binary && -x $checkout/scripts/firelite.sh && -f $checkout/functions/local.env.sh ]]
  [[ $(realpath "$checkout/.git") != "$(git -C "$checkout" rev-parse --path-format=absolute --git-common-dir)" ]] || {
    echo 'Use a separate git worktree: the application writes test fixtures and build outputs.' >&2
    exit 2
  }
  pg=$(dirname "$(command -v initdb)")
  node=$(dirname "$(command -v node)")
  pnpm=$(dirname "$(command -v pnpm)")
  run=$(mktemp -d "${TMPDIR:-/tmp}/firelite-suite.XXXXXX")
  echo "Logs and test database: $run"
  mkdir "$run/bin" "$run/home"
  ln -s "$binary" "$run/bin/firelite"
  cd "$checkout"
  # The second user namespace permits initdb to run unprivileged. PID 1
  # owns this test tree only. Tear down all descendants on exit or cancellation.
  exec env -i HOME="$run/home" PATH="$run/bin:$pg:$node:$pnpm:/usr/bin:/bin" \
    RUNNER_TEMP="$run" CI=true FIRELITE_APP_DB="$db" "${db^^}_ENVIRONMENT=local" TZ=UTC LC_ALL=en_US.UTF-8 \
    SHARD_INDEX=1 SHARD_TOTAL=1 unshare -Urn bash -ec '
      ip link set lo up
      exec unshare -U --map-user=1000 --map-group=1000 --pid --fork --mount-proc --kill-child "$1" --inside
    ' bash "$here" >"$run/suite.log" 2>&1
fi
[[ $$ == 1 && -d $RUNNER_TEMP/home && -L $RUNNER_TEMP/bin/firelite ]]
r=$RUNNER_TEMP
db=$FIRELITE_APP_DB
[[ $db =~ ^[a-z][a-z0-9_]{0,62}$ ]] || exit 2
cleanup() {
  echo "$?" > "$r/status"
  if [[ -f $r/data/postmaster.pid ]]; then pg_ctl -D "$r/data" -m fast stop; fi
}
trap cleanup EXIT
date -Is
git rev-parse HEAD
readlink -f "$(command -v firelite)"
sha256sum "$(command -v firelite)"
node -v; pnpm -v; ip addr
initdb -U postgres -A trust -D "$r/data" --locale=en_US.UTF-8
pg_ctl -D "$r/data" -l "$r/postgres.log" -o "-k $r -h 127.0.0.1 -p 5432 -F -c jit=off" start
sql=(psql -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -U postgres)
"${sql[@]}" -c "create user $db createrole createdb login password '$db'" -c "create database $db owner $db"
pnpm devDbMigrate >"$r/migration.log" 2>&1
"${sql[@]}" -c "alter role app with login password 'app'" -c "grant app to $db"
pnpm devDbEnsurePermissions
pnpm --filter functions build >"$r/build.log" 2>&1
# Vitest uses the previous run's failure/duration data to reorder files.
# These fixtures share one emulator. Give each implementation a fresh cache.
if [[ -d functions/node_modules/.vite/vitest ]]; then
  mv functions/node_modules/.vite/vitest "$r/prior-vitest"
fi
./scripts/firelite.sh integration bash -euo pipefail -c '
  pnpm devDbSetupData
  pnpm devDbUpTemplate
  date -Is
  pnpm --filter functions ciLocalIntegration
  date -Is
'
