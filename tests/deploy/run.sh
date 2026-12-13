#!/usr/bin/env bash
# `check && ok || fail` is intended: ok always succeeds. Single-quoted $ in the fake secret is literal.
# shellcheck disable=SC2015,SC2016
# End-to-end test of scripts/deploy.sh, deploy-box.sh and backup-sqlite.sh against the local Docker,
# with no box (it also runs tests/deploy/upload-places.sh first): a fake ssh runs the "remote"
# commands here (sudo is a no-op), a fake gh answers the CI question, and the box's /srv/homes is a
# scratch directory. Containers run under the compose project homes-test on 127.0.0.1:18787.
# Nothing leaves this machine except what `docker build` fetches (the base image and npm packages).
#
#   tests/deploy/run.sh            (needs docker with compose, git, sqlite3, zstd, curl)
#
# It deploys the repo's HEAD commit (so commit first), then a broken commit (must roll back), a good
# one, a --rollback, and checks the refusals: CI not passed, not on main, bad settings files.
set -euo pipefail

repo=$(cd "$(dirname "$0")/../.." && pwd -P)
T=$(mktemp -d "${TMPDIR:-/tmp}/homes-deploy-test.XXXXXX")
pass=0
ok() { pass=$((pass + 1)); echo "ok $pass - $*"; }
fail() { echo "FAIL - $*" >&2; exit 1; }
cleanup() {
  for r in "$T"/root/releases/*/; do
    [ -f "$r/.env" ] && (cd "$r" && docker compose --env-file .env -p homes-test down -t 2 >/dev/null 2>&1) || true
  done
  docker image ls --filter label=homes.built-by=deploy.sh --format '{{.Repository}}:{{.Tag}}' \
    | grep -F -x -f "$T/shas" 2>/dev/null | xargs -r docker image rm >/dev/null 2>&1 || true
  rm -rf "$T"
}
trap cleanup EXIT
touch "$T/shas"

# scripts/upload-places.sh has its own fake box (no docker needed). It reads the places file with
# node:sqlite, so it needs Node 22.5 or later on PATH.
if node -e "require('node:sqlite')" >/dev/null 2>&1; then
  "$repo/tests/deploy/upload-places.sh" || fail "tests/deploy/upload-places.sh"
  ok "upload-places.sh against a fake box"
else
  echo "skip - tests/deploy/upload-places.sh needs Node 22.5 or later (node:sqlite)"
fi

# --- the fake box ---------------------------------------------------------------------------------
mkdir -p "$T/bin" "$T/root/data" "$T/backups"
chmod 700 "$T/root/data"
cat >"$T/bin/ssh" <<'SSH'
#!/usr/bin/env bash
# Fake ssh: skip options and the host, run the command here with sudo as a no-op.
while [ $# -gt 0 ]; do case $1 in -o) shift 2 ;; -*) shift ;; *) break ;; esac; done
shift # the host
exec bash -c 'sudo() { "$@"; }; '"$*"
SSH
cat >"$T/bin/gh" <<'GH'
#!/usr/bin/env bash
# Fake gh: `gh run list ... --jq <count of successful runs>`.
echo "${FAKE_CI_PASSED:-1}"
GH
chmod +x "$T/bin/ssh" "$T/bin/gh"

export PATH="$T/bin:$PATH"
export HOMES_DEPLOY_TEST=1 HOMES_FAKE_BIN="$T/bin" HOMES_ROOT="$T/root" HOMES_BACKUPS="$T/backups"
HOMES_APP_USER=$(id -un)
export HOMES_LOG="$T/deploy.log" HOMES_APP_USER HOMES_PROJECT=homes-test HOMES_HOST_PORT=18787
export HOMES_HEALTH_TIMEOUT=40 HOMES_BOX=testbox
platform=linux/$(docker version -f '{{.Server.Arch}}')
export HOMES_PLATFORM=$platform
unset AUTH_SECRET RENTCAST_API_KEY SMTP_PASSWORD STREET_VIEW_API_KEY SERPER_API_KEY ALERT_WEBHOOK_URL HOMES_SETTINGS

# A scratch clone, so test commits never touch the real repo. Its "main" is the local branch main.
git clone -q --no-local "$repo" "$T/repo"
cd "$T/repo"
git checkout -q -B main "$(git -C "$repo" rev-parse HEAD)"
git config user.email test@example.com && git config user.name "Test Person"
export HOMES_MAIN_REF=main
deploy() { "$T/repo/scripts/deploy.sh" "$@"; }
current() { basename "$(readlink "$T/root/current" 2>/dev/null || echo none)"; }
health() { curl -fsS --max-time 3 http://127.0.0.1:18787/healthz 2>/dev/null || true; }
commit() { echo "$1" >>README.md && git commit -qam "$1" && git rev-parse HEAD; }
record() { echo "homes-app:$1" >>"$T/shas"; }

A=$(git rev-parse HEAD); record "$A"

# --- refusals before anything changes ---------------------------------------------------------------
if FAKE_CI_PASSED=0 deploy "$A" --yes >"$T/out" 2>&1; then fail "deployed without CI"; fi
grep -q "CI hasn't passed" "$T/out" && ok "refuses a commit whose CI didn't pass" || fail "refuses a commit whose CI didn't pass"
git checkout -q -b side && commit side >/dev/null && SIDE=$(git rev-parse HEAD) && git checkout -q main
if deploy "$SIDE" --yes >"$T/out" 2>&1; then fail "deployed a commit not on main"; fi
grep -q "is not on main" "$T/out" && ok "refuses a commit that isn't on main" || fail "refuses a commit that isn't on main"
if deploy "$A" </dev/null >"$T/out" 2>&1; then fail "deployed without --yes or a terminal"; fi
grep -q "add --yes" "$T/out" && ok "asks for --yes without a terminal" || fail "asks for --yes without a terminal"

settings=$T/settings.env
printf 'ALLOWED_HOSTS=localhost,127.0.0.1\n' >"$settings" && chmod 644 "$settings"
if HOMES_SETTINGS=$settings deploy "$A" --plan >"$T/out" 2>&1; then fail "took a world-readable settings file"; fi
grep -q "chmod 600" "$T/out" && ok "refuses a settings file others can read" || fail "refuses a settings file others can read"
chmod 600 "$settings"
for bad in 'RENTCAST_API_KEY=abc' 'AUTH_SECRET=abc' 'SMTP_PASSWORD=abc' 'PORT=1' 'NOT_A_SETTING=1' 'RENTCAST_ENABLED=true' 'AUTH_REQUIRED=true' 'just text'; do
  printf '%s\n' "$bad" >"$settings"
  if HOMES_SETTINGS=$settings deploy "$A" --plan >"$T/out" 2>&1; then fail "took settings line: $bad"; fi
done
ok "refuses secrets, fixed keys, unknown keys, a paid feature without its key, and junk in settings"
# Optional settings that .env.example shows commented out are accepted, as are the newer limits.
printf 'FIXTURES_DIR=/data/fixtures\nRENTCAST_BILLING_DAY=11\nACCESS_TEAM_DOMAIN=example.cloudflareaccess.com\nACCESS_AUD=example-aud-tag\nPUBLIC_URL=https://homes.example.com\nPUBLIC_BASE_URL=https://homes.example.com\n' >"$settings"
HOMES_SETTINGS=$settings deploy "$A" --plan >"$T/out" 2>&1 || { cat "$T/out"; fail "optional and limit settings refused"; }
ok "accepts the optional settings and the billing-day and Access settings"
printf '# comment\n\nALLOWED_HOSTS=localhost,127.0.0.1\nLOG_MCP_REQUESTS=false\n' >"$settings"
HOMES_SETTINGS=$settings deploy "$A" --plan >"$T/out" 2>&1 || { cat "$T/out"; fail "plan failed"; }
if SMTP_PASSWORD="it's" deploy "$A" --plan >"$T/out" 2>&1; then fail "took a secret with a quote"; fi
grep -q "single quote" "$T/out" && ok "refuses a secret an env file can't carry" || fail "refuses a secret an env file can't carry"
[ ! -e "$T/root/releases" ] && [ "$(current)" = none ] && ok "--plan changes nothing" || fail "--plan changes nothing"

# --- first deploy -------------------------------------------------------------------------------------
# A secret with characters an env file could mangle must reach the app unchanged.
secret='fake-$HOME-not-a-real-secret #1'
AUTH_SECRET=$secret-auth SMTP_PASSWORD=$secret HOMES_SETTINGS=$settings deploy "$A" --yes >"$T/out" 2>&1 || { cat "$T/out"; fail "first deploy failed"; }
[ "$(current)" = "$A" ] && grep -q '"ok":true' <<<"$(health)" && ok "first deploy is live and healthy on 127.0.0.1" || fail "first deploy is live and healthy on 127.0.0.1"
grep -q "nothing to back up" "$T/out" && ok "first deploy has no database to back up" || fail "first deploy has no database to back up"
cid=$(cd "$T/root/current" && docker compose ps -q app)
[ "$(docker exec "$cid" printenv SMTP_PASSWORD)" = "$secret" ] && [ "$(docker exec "$cid" printenv AUTH_SECRET)" = "$secret-auth" ] \
  && ok "secrets (SMTP_PASSWORD, AUTH_SECRET) reach the app unchanged" || fail "secrets reach the app unchanged"
[ "$(docker exec "$cid" printenv LOG_MCP_REQUESTS)" = "'false'" ] && fail "quotes leaked into a setting"
[ "$(docker exec "$cid" printenv LOG_MCP_REQUESTS)" = false ] && ok "settings reach the app" || fail "settings reach the app"
[ "$(docker exec "$cid" printenv PORT)" = 8787 ] && [ "$(docker exec "$cid" printenv DATA_DIR)" = /data ] && ok "fixed keys set by compose" || fail "fixed keys set by compose"
[ "$(docker exec "$cid" printenv PLACES_FILE)" = /places/places.sqlite ] && [ -d "$T/root/places" ] \
  && [ "$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/places"}}{{.RW}}{{end}}{{end}}' "$cid")" = false ] \
  && ok "the places directory is mounted read-only at /places" || fail "the places directory is mounted read-only at /places"
[ "$(docker exec "$cid" id -u)" = "$(id -u)" ] && ok "the container runs as the app user's uid" || fail "the container runs as the app user's uid"
if grep -q -F "$secret" "$T/out"; then fail "a secret was printed"; fi
ok "no secret in the deploy output"
[ "$(stat -c %a "$T/root/releases/$A/app.env")" = 600 ] && ok "app.env is mode 600" || fail "app.env is mode 600"
[ "$(docker inspect -f '{{.HostConfig.ReadonlyRootfs}} {{.HostConfig.LogConfig.Type}} {{index .HostConfig.LogConfig.Config "max-size"}} {{.HostConfig.RestartPolicy.Name}}' "$cid")" = 'true json-file 10m unless-stopped' ] \
  && ok "read-only root, log limits, restart policy" || fail "read-only root, log limits, restart policy"
[ "$(docker port "$cid" 8787/tcp)" = 127.0.0.1:18787 ] && ok "published on 127.0.0.1 only" || fail "published on 127.0.0.1 only"

# The app's database, as the app would leave it (WAL mode, open writers aside).
sqlite3 "$T/root/data/homes.sqlite" 'PRAGMA journal_mode=WAL; CREATE TABLE ledger(n); INSERT INTO ledger VALUES (1),(2),(3);' >/dev/null

# --- a broken release rolls back -----------------------------------------------------------------------
printf '\n# test: a release that never becomes healthy\nCMD ["node", "-e", "setInterval(() => {}, 1000)"]\n' >>Dockerfile
B=$(commit broken); record "$B"
if HOMES_HEALTH_TIMEOUT=20 deploy "$B" --yes >"$T/out" 2>&1; then cat "$T/out"; fail "a broken release went live"; fi
[ "$(current)" = "$A" ] && grep -q '"ok":true' <<<"$(health)" && ok "a broken release rolls back to the previous one, healthy" || fail "a broken release rolls back to the previous one, healthy"
grep -q "$A is live again" "$T/out" && ok "the rollback is reported" || fail "the rollback is reported"
bk=$(find "$T/backups" -name "homes-*-pre-${B:0:12}.sqlite" | head -1)
[ -n "$bk" ] && [ "$(sqlite3 "$bk" 'SELECT count(*) FROM ledger')" = 3 ] && ok "the database was backed up before the broken deploy" || fail "the database was backed up before the broken deploy"
grep -q "result=rolled-back" "$T/deploy.log" && ok "the deploy log records the rollback" || fail "the deploy log records the rollback"

# --- a good release, then --rollback --------------------------------------------------------------------
git revert --no-edit HEAD >/dev/null && C=$(git rev-parse HEAD); record "$C"
SMTP_PASSWORD=$secret HOMES_SETTINGS=$settings deploy "$C" --yes >"$T/out" 2>&1 || { cat "$T/out"; fail "deploy of a good release failed"; }
[ "$(current)" = "$C" ] && [ "$(cat "$T/root/state/previous")" = "$A" ] && grep -q '"ok":true' <<<"$(health)" && ok "a good release goes live; the previous is kept" || fail "a good release goes live; the previous is kept"
deploy --status >"$T/out" 2>&1 && grep -q "current:  $C" "$T/out" && ok "--status shows the live release" || fail "--status shows the live release"
deploy --rollback --yes >"$T/out" 2>&1 || { cat "$T/out"; fail "--rollback failed"; }
[ "$(current)" = "$A" ] && grep -q '"ok":true' <<<"$(health)" && ok "--rollback goes back to the previous release" || fail "--rollback goes back to the previous release"
[ "$(find "$T/backups" -name 'homes-*.sqlite' | wc -l)" -ge 3 ] && ok "every deploy took a backup" || fail "every deploy took a backup"

echo "all $pass checks passed"
