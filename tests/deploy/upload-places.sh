#!/usr/bin/env bash
# `check && ok || fail` is intended: ok always succeeds. The "remote" paths expand here on purpose.
# shellcheck disable=SC2015,SC2029
# Test of scripts/upload-places.sh with no box: a fake ssh runs the "remote" commands here, in a
# scratch home, and the box's /srv/homes is a scratch directory. As on the real box, its `current`
# directory is root-only: the fake shell refuses to cd into it unless the command runs under the
# fake sudo. The fake docker records what it was asked to do (and refuses unless "root"), and the
# fake curl answers /healthz as the test says. Nothing leaves this machine.
#
#   tests/deploy/upload-places.sh      (needs sqlite3, rsync, node, sha256sum)
set -euo pipefail

repo=$(cd "$(dirname "$0")/../.." && pwd -P)
T=$(mktemp -d "${TMPDIR:-/tmp}/homes-upload-test.XXXXXX")
trap 'rm -rf "$T"' EXIT
pass=0
ok() { pass=$((pass + 1)); echo "ok $pass - $*"; }
fail() { echo "FAIL - $*" >&2; [ -f "$T/out" ] && cat "$T/out" >&2; exit 1; }

mkdir -p "$T/bin" "$T/home" "$T/root/current"
cat >"$T/bin/ssh" <<'SSH'
#!/usr/bin/env bash
# Fake ssh: skip options and the host, run the command in the fake home. The ssh user may not cd
# into $HOMES_ROOT/current (root-only on the box); a command under the fake sudo may.
while [ $# -gt 0 ]; do case $1 in -o) shift 2 ;; -*) shift ;; *) break ;; esac; done
shift # the host
export HOME=$FAKE_HOME
cd "$HOME"
exec bash -c 'cd() { case "$1" in "$HOMES_ROOT"/current*) [ "${FAKE_AS_ROOT:-}" = 1 ] || { echo "bash: cd: $1: Permission denied" >&2; return 1; } ;; esac; builtin cd "$@"; }; '"$*"
SSH
cat >"$T/bin/sudo" <<'SUDO'
#!/usr/bin/env bash
# Fake sudo: runs the command "as root" (FAKE_AS_ROOT=1, which a new shell's cd and the fake docker
# honour). Drops -n, and install's -o/-g, which a non-root test user cannot use.
[ "${1:-}" = -n ] && shift
export FAKE_AS_ROOT=1
if [ "${1:-}" = install ]; then
  args=()
  shift
  while [ $# -gt 0 ]; do case $1 in -o|-g) shift 2 ;; *) args+=("$1"); shift ;; esac; done
  exec install "${args[@]}"
fi
exec "$@"
SUDO
cat >"$T/bin/docker" <<'DOCKER'
#!/usr/bin/env bash
[ "${FAKE_AS_ROOT:-}" = 1 ] || { echo "permission denied while trying to connect to the Docker daemon socket" >&2; exit 1; }
echo "$PWD: docker $*" >>"$FAKE_LOG"
[ "${FAKE_DOCKER_FAIL:-}" = 1 ] && { echo "fake docker: restart failed" >&2; exit 1; }
[ "${2:-}" = logs ] && echo "app-1  | [places] opened places.sqlite"
exit 0
DOCKER
cat >"$T/bin/curl" <<'CURL'
#!/usr/bin/env bash
[ "${FAKE_HEALTHY:-1}" = 1 ]
CURL
printf '#!/usr/bin/env bash\nexit 0\n' >"$T/bin/sleep"
chmod +x "$T/bin/"*

export PATH="$T/bin:$PATH" HOMES_UPLOAD_TEST=1 HOMES_FAKE_BIN="$T/bin" HOMES_ROOT="$T/root" HOMES_BOX=testbox
export FAKE_HOME="$T/home" FAKE_LOG="$T/docker.log" HOMES_HEALTH_TRIES=2
touch "$FAKE_LOG"

# A tiny places file of the current schema.
file="$T/places.sqlite"
sqlite3 "$file" "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
  INSERT INTO meta VALUES ('schema_version','1'),('region','test'),('osm_data_date','2026-12-01'),('built_at','2026-12-02'),('count_park','3');"
upload() { "$repo/scripts/upload-places.sh" "$file" "$@" >"$T/out" 2>&1; }
want_hint="ssh testbox \"sudo sh -c 'cd $T/root/current && docker compose restart app'\""

# The fake box behaves like the real one: the ssh user cannot cd into current.
if ssh testbox "cd $T/root/current" 2>/dev/null; then fail "the fake box lets the ssh user into current"; fi
ok "the fake box refuses the ssh user's cd into current, as the real box does"

if HOMES_FAKE_BIN=/nonexistent upload 2>/dev/null; then fail "test mode ran without the fake ssh"; fi
grep -q "fake ssh only" "$T/out" && ok "test mode needs the fake ssh" || fail "test mode needs the fake ssh"

upload --restart || fail "the check-only run failed"
grep -q "would copy it to testbox:$T/root/places/places.sqlite and restart the app" "$T/out" && [ ! -e "$T/root/places" ] \
  && ok "without --yes it only says what it would do" || fail "without --yes it only says what it would do"

upload --yes || fail "the upload failed"
cmp -s "$file" "$T/root/places/places.sqlite" && [ ! -e "$T/home/places-upload/places.sqlite" ] \
  && ok "installs the file and removes the staged copy" || fail "installs the file and removes the staged copy"
grep -qF "restart the app to use it: $want_hint" "$T/out" && ok "without --restart it prints a restart command that runs the cd as root" \
  || fail "without --restart it prints a restart command that runs the cd as root"
[ ! -s "$FAKE_LOG" ] && ok "without --restart nothing is restarted" || fail "without --restart nothing is restarted"

upload --yes --restart || fail "the upload with --restart failed"
grep -qx "$T/root/current: docker compose restart app" "$FAKE_LOG" && ok "--restart runs docker compose restart app as root, inside current" \
  || fail "--restart runs docker compose restart app as root, inside current"
grep -q "the app answers /healthz" "$T/out" && grep -q "restarted; the app now reads the new file" "$T/out" && grep -q "\[places\] opened" "$T/out" \
  && ok "--restart waits for /healthz and shows the app's places line" || fail "--restart waits for /healthz and shows the app's places line"

: >"$FAKE_LOG"
if FAKE_DOCKER_FAIL=1 upload --yes --restart; then fail "a failed restart passed"; fi
grep -q "the restart itself failed on testbox" "$T/out" && ! grep -q "did not answer /healthz" "$T/out" && grep -qF "$want_hint" "$T/out" \
  && ok "a failed restart is reported as that, not as an unhealthy app" || fail "a failed restart is reported as that, not as an unhealthy app"

if FAKE_HEALTHY=0 upload --yes --restart; then fail "an app that never answered passed"; fi
grep -q "the app restarted but did not answer /healthz within 4 s" "$T/out" && ! grep -q "restart itself failed" "$T/out" \
  && ok "an app that does not answer after the restart is reported as that" || fail "an app that does not answer after the restart is reported as that"

echo "all $pass checks passed"
