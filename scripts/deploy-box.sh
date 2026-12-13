#!/usr/bin/env bash
# The box half of a deploy. scripts/deploy.sh (on the laptop) ships the image homes-app:<sha>, this
# commit's deploy files and the app's env file, then runs, as root on the box:
#
#   /srv/homes/releases/<sha>/scripts/deploy-box.sh deploy <sha>
#   /srv/homes/releases/<sha>/scripts/deploy-box.sh rollback      the release before the current one
#   /srv/homes/releases/<sha>/scripts/deploy-box.sh status
#
# deploy: backs up every SQLite file in /srv/homes/data (no good backup, no deploy), starts <sha>
# with compose.prod.yml, and waits until its container is healthy and /healthz answers from the
# host. If it isn't healthy within the timeout, it starts the previous release again and exits 1.
# Only a healthy release becomes /srv/homes/current.
#
# Layout on the box (the app's user and directories come from the ops repo's setup-app.sh):
#   /srv/homes                       root:homes 0750
#   /srv/homes/data                  homes:homes 0700, the SQLite file(s), mounted at /data
#   /srv/homes/places                root 0755: places.sqlite (map data), mounted read-only at /places
#   /srv/homes/releases/<sha>/       root 0700: compose.prod.yml, scripts/, .env (compose settings),
#                                    app.env (the app's environment with secrets, 0600)
#   /srv/homes/current -> releases/<sha>   the live release; `cd /srv/homes/current && docker compose ps`
#   /srv/homes/state/previous        the release before it, for rollback
#   /var/backups/homes/pre-deploy/   the backup taken before each deploy, newest 10 kept
#   /var/log/homes-deploy.log        one line per deploy
#
# The schema only moves forward: a rollback does not restore the database. Migrations must keep
# working with the previous release; if one doesn't, restore the pre-deploy backup by hand
# (the ops repo's BACKUPS.md, Restore).
#
# Never prints app.env or `docker compose config`: both hold secrets.
set -euo pipefail

ROOT=${HOMES_ROOT:-/srv/homes}
BACKUPS=${HOMES_BACKUPS:-/var/backups/homes/pre-deploy}
LOG=${HOMES_LOG:-/var/log/homes-deploy.log}
APP_USER=${HOMES_APP_USER:-homes}
PROJECT=${HOMES_PROJECT:-homes}
HOST_PORT=${HOMES_HOST_PORT:-8787}
HEALTH_URL=http://127.0.0.1:$HOST_PORT/healthz
HEALTH_TIMEOUT=${HOMES_HEALTH_TIMEOUT:-90}
KEEP_RELEASES=3
KEEP_BACKUPS=10
IMAGE_REPO=homes-app

say() { echo "deploy-box: $*"; }
die() { echo "deploy-box: $*" >&2; exit 1; }
usage="usage: deploy-box.sh deploy <sha> | rollback | status"

# HOMES_DEPLOY_TEST=1 (tests/deploy only): run as a normal user against a scratch HOMES_ROOT.
if [ "${HOMES_DEPLOY_TEST:-}" = 1 ]; then
  [ "$ROOT" != /srv/homes ] || die "HOMES_DEPLOY_TEST needs a scratch HOMES_ROOT"
else
  [ "$(id -u)" = 0 ] || die "run as root (sudo)"
  [ "$ROOT" = /srv/homes ] || die "HOMES_ROOT is for tests only"
fi
[[ $PROJECT =~ ^[a-z][a-z0-9-]*$ ]] || die "bad project name"
[[ $HOST_PORT =~ ^[0-9]{2,5}$ ]] || die "bad port"

cmd=${1:-}
case $cmd in
  deploy) [ $# -eq 2 ] || die "$usage"; target=$2 ;;
  rollback|status) [ $# -eq 1 ] || die "$usage"; target='' ;;
  *) die "$usage" ;;
esac

here=$(cd "$(dirname "$0")" && pwd -P)
release() { echo "$ROOT/releases/$1"; }
current_sha() { local link; link=$(readlink "$ROOT/current" 2>/dev/null || true); basename "${link:-none}" | grep -E '^[0-9a-f]{40}$' || true; }
previous_sha() { grep -E '^[0-9a-f]{40}$' "$ROOT/state/previous" 2>/dev/null || true; }
compose() { # compose <sha> <args...>: docker compose with that release's files, settings and image
  local rel; rel=$(release "$1"); shift
  (cd "$rel" && docker compose --project-directory "$rel" --env-file "$rel/.env" -f "$rel/compose.prod.yml" -p "$PROJECT" "$@")
}
health_body() { curl -fsS --max-time 5 "$HEALTH_URL" 2>/dev/null || true; }

if [ "$cmd" = status ]; then
  cur=$(current_sha) prev=$(previous_sha)
  echo "current:  ${cur:-none}"
  echo "previous: ${prev:-none}"
  if [ -n "$cur" ]; then compose "$cur" ps --format 'table {{.Name}}\t{{.Image}}\t{{.Status}}' || true; fi
  echo "health:   $(health_body)"
  echo "last deploys:"
  tail -n 5 "$LOG" 2>/dev/null | sed 's/^/  /' || true
  exit 0
fi

install -d -m 0700 "$ROOT/state" "$ROOT/releases"
# One deploy at a time on this box.
exec 9>"$ROOT/state/deploy.lock"
flock -n 9 || die "another deploy is running on this box"

current=$(current_sha)
if [ "$cmd" = rollback ]; then
  target=$(previous_sha)
  [ -n "$target" ] || die "no previous release to roll back to"
  [ "$target" != "$current" ] || die "the previous release is the current one ($current)"
  say "rolling back from ${current:-nothing} to $target"
fi
[[ $target =~ ^[0-9a-f]{40}$ ]] || die "not a full commit sha: $target"
sha=$target
image=$IMAGE_REPO:$sha
log() { echo "$(date -u +%FT%TZ) cmd=$cmd sha=$sha previous=${current:-none} by=${SUDO_USER:-$USER} $*" >>"$LOG"; }

rel=$(release "$sha")
[ -d "$rel" ] && [ ! -L "$rel" ] || die "release files for $sha are missing in $rel (scripts/deploy.sh ships them)"
[ -f "$rel/compose.prod.yml" ] || die "$rel/compose.prod.yml is missing"
envfile=$rel/app.env
if [ ! -f "$envfile" ] || [ -L "$envfile" ]; then die "no app env at $envfile (scripts/deploy.sh writes it)"; fi
if [ "${HOMES_DEPLOY_TEST:-}" != 1 ]; then
  [ "$(stat -c '%u %a' "$envfile")" = "0 600" ] || die "$envfile must be root's, mode 600"
fi
docker image inspect "$image" >/dev/null 2>&1 || die "image $image is missing (scripts/deploy.sh ships it)"

# The app's user and its data directory, made once by setup-app.sh. Never made here: a missing or
# wrong directory fails the deploy instead of docker creating a root-owned one.
uid=$(id -u "$APP_USER" 2>/dev/null) || die "no user $APP_USER on this box (run the ops repo's setup-app.sh)"
gid=$(id -g "$APP_USER")
[ "$uid" != 0 ] || die "$APP_USER must not be root"
data=$ROOT/data
if [ -L "$data" ] || [ ! -d "$data" ]; then die "$data must be a directory (setup-app.sh makes it)"; fi
[ "$(stat -c '%u %a' "$data")" = "$uid 700" ] || die "$data must belong to $APP_USER with mode 700"
# The places file (map criteria) lives apart from the data: root's, mounted read-only, never backed
# up here (it is rebuilt from open data). scripts/upload-places.sh puts it there; it may be absent.
places=$ROOT/places
[ ! -L "$places" ] || die "$places must not be a symlink"
install -d -m 0755 "$places"

# Compose's own settings for this release, so `cd /srv/homes/current && docker compose ...` works.
cat >"$rel/.env.tmp" <<ENV
COMPOSE_FILE=compose.prod.yml
COMPOSE_PROJECT_NAME=$PROJECT
HOMES_IMAGE=$image
HOMES_UID=$uid
HOMES_GID=$gid
HOMES_DATA_DIR=$data
HOMES_PLACES_DIR=$places
HOMES_HOST_PORT=$HOST_PORT
ENV
chmod 0600 "$rel/.env.tmp" && mv -f "$rel/.env.tmp" "$rel/.env"
compose "$sha" config --quiet || die "compose.prod.yml for $sha does not validate"

# 1. Back up every SQLite file first. No good backup, no deploy. The first deploy has none yet.
backups=()
shopt -s nullglob
for db in "$data"/*.sqlite "$data"/*.db; do
  out=$("$here/backup-sqlite.sh" --keep "$KEEP_BACKUPS" --label "pre-${sha:0:12}" "$db" "$BACKUPS") || {
    log "result=refused reason=backup-failed db=$db"
    die "the backup of $db failed, so nothing was changed"
  }
  backups+=("$out")
done
shopt -u nullglob
if [ ${#backups[@]} -eq 0 ]; then say "no SQLite file in $data yet; nothing to back up"; fi
backup_note=${backups[*]:-none}

healthy() { # healthy <sha>: the project's app container runs that image, is healthy, and /healthz answers
  local want id deadline=$((SECONDS + HEALTH_TIMEOUT)) cid
  want=$(docker image inspect -f '{{.Id}}' "$IMAGE_REPO:$1")
  while [ $SECONDS -lt $deadline ]; do
    cid=$(compose "$1" ps -q app 2>/dev/null || true)
    if [ -n "$cid" ]; then
      id=$(docker inspect -f '{{.Image}} {{if .State.Health}}{{.State.Health.Status}}{{end}}' "$cid" 2>/dev/null || true)
      if [ "$id" = "$want healthy" ] && grep -q '"ok":true' <<<"$(health_body)"; then return 0; fi
    fi
    sleep 2
  done
  return 1
}
up() { # up <sha>: start that release; healthy() decides whether it worked
  compose "$1" up -d --no-build --remove-orphans --wait --wait-timeout "$HEALTH_TIMEOUT" || true
}
make_current() {
  ln -sfn "releases/$1" "$ROOT/.current.tmp" && mv -Tf "$ROOT/.current.tmp" "$ROOT/current"
}

# 2. Start the release and check it.
say "starting $sha"
up "$sha"
if healthy "$sha"; then
  if [ -n "$current" ] && [ "$current" != "$sha" ]; then echo "$current" >"$ROOT/state/previous"; fi
  make_current "$sha"
  log "result=ok backup=$backup_note"
  say "live: $sha"
  # Keep the newest releases and their images, and always the current and the previous one.
  previous=$(previous_sha)
  # shellcheck disable=SC2012 # release directories are 40-hex names
  ls -1t "$ROOT/releases" | tail -n +$((KEEP_RELEASES + 1)) | while read -r old; do
    [[ $old =~ ^[0-9a-f]{40}$ ]] || continue
    [ "$old" = "$sha" ] || [ "$old" = "$previous" ] && continue
    rm -rf -- "${ROOT:?}/releases/$old"
    docker image rm "$IMAGE_REPO:$old" >/dev/null 2>&1 || true
  done
  exit 0
fi

# 3. Unhealthy: show why, then put the release that was live back.
say "$sha is not healthy after ${HEALTH_TIMEOUT}s; last app log lines:"
compose "$sha" logs --no-color --tail 30 app 2>&1 | sed 's/^/  | /' || true
if [ -z "$current" ] || [ "$current" = "$sha" ]; then
  log "result=failed reason=unhealthy rollback=none backup=$backup_note"
  die "$sha is not healthy and there is no other release to go back to; containers left as they are (cd $rel && docker compose ps)"
fi
say "starting $current again"
up "$current"
if healthy "$current"; then
  log "result=rolled-back reason=unhealthy backup=$backup_note"
  say "if $current misbehaves on the database $sha's migrations left, restore the pre-deploy backup: $backup_note"
  die "$sha was not healthy; $current is live again"
fi
log "result=failed reason=unhealthy rollback=failed backup=$backup_note"
die "$sha was not healthy AND $current did not come back healthy: look now (pre-deploy backup: $backup_note)"
