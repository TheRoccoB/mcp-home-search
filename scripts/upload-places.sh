#!/usr/bin/env bash
# Copy a places file (built by `pnpm places:build`) to the box, separately from the app deploy.
#
#   scripts/upload-places.sh <places.sqlite> [--yes] [--restart]
#
# Without --yes it checks the file and the box and says what it would do, changing nothing.
# With --yes:
#   1. rsync to ~/places-upload/places.sqlite in the ssh user's home on the box (resumable: re-run
#      after a dropped connection and it carries on).
#   2. As root, copy it to /srv/homes/places/places.sqlite.new (root-owned, 0644), check its sha256
#      against the local file's, and rename it over places.sqlite (one atomic rename).
#   3. Remove the copy in ~/places-upload.
# The running app keeps reading the file it opened at start (the old one, until it restarts); a
# restart opens the new one. --restart restarts the app's container as root (sudo -n, so it never
# waits for a password; /srv/homes/current is root-only) and then waits for /healthz, reporting
# which of the two failed. Without --restart, restart by hand:
#   ssh <box> "sudo sh -c 'cd /srv/homes/current && docker compose restart app'"
#
# The app's container mounts /srv/homes/places read-only at /places (compose.prod.yml), so the app
# can never change the file, and deploy-box.sh's backups (of /srv/homes/data) leave it out.
#
# Environment: HOMES_BOX  ssh host of the box (default side1)
#
# HOMES_UPLOAD_TEST=1 is for tests/deploy/upload-places.sh only: it needs the test's fake ssh first
# on PATH (so it can never reach a real box) and takes HOMES_ROOT, HOMES_HEALTH_URL and
# HOMES_HEALTH_TRIES from the test.
set -euo pipefail

say() { echo "upload-places: $*"; }
die() { echo "upload-places: $*" >&2; exit 1; }

BOX=${HOMES_BOX:-side1}
ROOT=/srv/homes
HEALTH_URL=http://127.0.0.1:8787/healthz
HEALTH_TRIES=45
if [ "${HOMES_UPLOAD_TEST:-}" = 1 ]; then
  [ -n "${HOMES_FAKE_BIN:-}" ] && [ "$(type -P ssh)" = "$HOMES_FAKE_BIN/ssh" ] || die "HOMES_UPLOAD_TEST is for the test's fake ssh only"
  ROOT=${HOMES_ROOT:?}
  HEALTH_URL=${HOMES_HEALTH_URL:-$HEALTH_URL}
  HEALTH_TRIES=${HOMES_HEALTH_TRIES:-$HEALTH_TRIES}
fi
DEST=$ROOT/places
STAGE=places-upload
# Everything in $ROOT/current is root's: the cd has to run as root too, not only docker.
in_current() { echo "sudo -n sh -c 'cd $ROOT/current && $1'"; }
RESTART_HINT="ssh $BOX \"sudo sh -c 'cd $ROOT/current && docker compose restart app'\""
[[ $BOX =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]] || die "bad HOMES_BOX"

file='' yes=false restart=false
while [ $# -gt 0 ]; do
  case $1 in
    --yes) yes=true ;;
    --restart) restart=true ;;
    -h|--help) sed -n '2,23p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) die "unknown option $1 (see --help)" ;;
    *) [ -z "$file" ] || die "one file at a time"; file=$1 ;;
  esac
  shift
done
[ -n "$file" ] || die "usage: upload-places.sh <places.sqlite> [--yes] [--restart]"
[ -f "$file" ] && [ ! -L "$file" ] || die "$file is not a plain file"
for tool in ssh rsync sha256sum node; do command -v "$tool" >/dev/null || die "$tool is not installed"; done

on_box() { ssh -o BatchMode=yes "$BOX" "$@"; }

# 1. The local file: a places file of the current schema, and its checksum.
summary=$(node --no-warnings --input-type=module - "$file" <<'JS'
import { DatabaseSync } from 'node:sqlite'
const db = new DatabaseSync(process.argv[2], { readOnly: true })
const meta = Object.fromEntries(db.prepare('SELECT key, value FROM meta').all().map(r => [r.key, r.value]))
if (meta.schema_version !== '1') { console.error(`schema_version ${meta.schema_version}, expected 1`); process.exit(1) }
const counts = Object.entries(meta).filter(([k]) => k.startsWith('count_')).map(([k, v]) => `${k.slice(6)} ${v}`).join(', ')
console.log(`region ${meta.region}, OpenStreetMap data from ${meta.osm_data_date}, built ${meta.built_at}\n  ${counts}`)
JS
) || die "$file is not a usable places file"
size=$(stat -c %s "$file")
say "$file: $((size / 1000000)) MB, $summary"
say "computing sha256"
sum=$(sha256sum "$file" | cut -d' ' -f1)
if [ -f "$file.sha256" ]; then
  [ "$(cut -d' ' -f1 "$file.sha256")" = "$sum" ] || die "$file does not match $file.sha256"
fi
say "sha256 $sum"

# 2. The box: reachable, rsync there, and room for the staged copy and the new file.
on_box "command -v rsync >/dev/null" || die "rsync is not installed on $BOX (or ssh $BOX does not work)"
avail=$(on_box "df -B1 --output=avail \$HOME $ROOT | tail -n +2 | sort -n | head -1" | tr -d ' ')
[[ $avail =~ ^[0-9]+$ ]] || die "could not read free disk on $BOX"
[ "$avail" -gt $((size * 2 + 1000000000)) ] || die "$BOX has $((avail / 1000000)) MB free; needs about $(((size * 2) / 1000000 + 1000)) MB"
say "$BOX has $((avail / 1000000)) MB free"

if [ "$yes" != true ]; then
  say "would copy it to $BOX:$DEST/places.sqlite$([ "$restart" = true ] && echo ' and restart the app'). Re-run with --yes."
  exit 0
fi

# 3. Upload (resumable), then install with a checksum check and one rename.
on_box "mkdir -p ~/$STAGE && chmod 700 ~/$STAGE"
rsync --partial --info=progress2 -e 'ssh -o BatchMode=yes' "$file" "$BOX:$STAGE/places.sqlite"
on_box "set -e
  sudo install -d -m 0755 -o root -g root $DEST
  sudo install -m 0644 -o root -g root ~/$STAGE/places.sqlite $DEST/places.sqlite.new
  echo '$sum  $DEST/places.sqlite.new' | sudo sha256sum -c --quiet - || { sudo rm -f $DEST/places.sqlite.new; exit 1; }
  sudo mv -f $DEST/places.sqlite.new $DEST/places.sqlite
  rm -f ~/$STAGE/places.sqlite" || die "installing on $BOX failed; nothing was replaced"
say "installed $DEST/places.sqlite on $BOX (sha256 checked)"

if [ "$restart" = true ]; then
  # Two steps, so a failed restart is never reported as an unhealthy app (or the other way round).
  on_box "$(in_current 'docker compose restart app') >/dev/null" \
    || die "the restart itself failed on $BOX (output above), so /healthz was not checked; the new file is installed. Restart by hand: $RESTART_HINT"
  on_box "for i in \$(seq 1 $HEALTH_TRIES); do curl -fsS $HEALTH_URL >/dev/null 2>&1 && exit 0; sleep 2; done; exit 1" \
    || die "the app restarted but did not answer /healthz within $((HEALTH_TRIES * 2)) s. Logs: ssh $BOX \"sudo sh -c 'cd $ROOT/current && docker compose logs --tail 50 app'\""
  say "the app answers /healthz"
  on_box "$(in_current "docker compose logs --tail 200 app 2>&1") | grep '\[places\]' | tail -1" || true
  say "restarted; the app now reads the new file"
else
  say "restart the app to use it: $RESTART_HINT"
fi
