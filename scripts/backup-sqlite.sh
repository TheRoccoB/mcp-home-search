#!/usr/bin/env bash
# Copy one SQLite database with sqlite3's online .backup, check the copy, and keep the newest N.
#
#   scripts/backup-sqlite.sh [--keep N] [--label LABEL] <database file> <backup directory>
#
# Writes <backup directory>/<name>-<UTC stamp>[-<label>].<ext> (mode 0600) and prints its path as
# the last line of output. <name> and <ext> come from the database file (homes.sqlite gives
# homes-20261211T090000Z.sqlite). Then deletes the oldest copies of that database in the directory
# beyond the newest N (default 10). Only files named by this script are ever deleted.
#
# .backup takes the database's own locks, so it is safe while the app is writing, and the WAL is
# included. The copy is switched out of WAL mode (one self-contained file) and must pass
# PRAGMA integrity_check, or the script fails and leaves nothing behind.
#
# Run as root (scripts/deploy-box.sh does, before every deploy), sqlite3 runs as the database file's
# owner, never as root: opening a database can create its -wal and -shm files, and root-owned ones
# would stop the app from writing. The copy is made in <database dir>/.backup-staging (owned by
# that user) and then copied into the backup directory, which only root needs to be able to enter.
# Root never creates, reads or deletes anything inside the database's directory itself: that user
# (a container, on the box) could swap in a symlink, so every step there runs as that user.
# Run as anyone else, everything runs as that user.
#
# Needs: bash, sqlite3, coreutils, find, and setpriv (util-linux) when run as root.
set -euo pipefail

die() { echo "backup-sqlite: $*" >&2; exit 1; }
usage="usage: backup-sqlite.sh [--keep N] [--label LABEL] <database file> <backup directory>"

keep=10 label=''
args=()
while [ $# -gt 0 ]; do
  case $1 in
    --keep) [ $# -ge 2 ] || die "$usage"; keep=$2; shift 2 ;;
    --label) [ $# -ge 2 ] || die "$usage"; label=$2; shift 2 ;;
    -h|--help) sed -n '2,21p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) die "unknown option $1; $usage" ;;
    *) args+=("$1"); shift ;;
  esac
done
[ ${#args[@]} -eq 2 ] || die "$usage"
db=${args[0]}
dest=${args[1]}
[[ $keep =~ ^[1-9][0-9]{0,2}$ ]] || die "--keep must be 1 to 999, got '$keep'"
[ -z "$label" ] || [[ $label =~ ^[a-z0-9][a-z0-9-]{0,40}$ ]] || die "--label: lowercase letters, digits and dashes only"
command -v sqlite3 >/dev/null || die "sqlite3 is not installed"

[ -e "$db" ] || die "no database at $db"
[ -f "$db" ] && [ ! -L "$db" ] || die "$db is not a plain file"
[ ! -L "$dest" ] || die "$dest must not be a symlink"
dbdir=$(cd "$(dirname "$db")" && pwd -P)
file=$(basename "$db")
db=$dbdir/$file
case $file in
  *.*) name=${file%.*} ext=${file##*.} ;;
  *) name=$file ext=sqlite ;;
esac
[[ $name =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]] && [[ $ext =~ ^[A-Za-z0-9]+$ ]] || die "unexpected database file name: $file"

umask 077
install -d -m 0700 "$dest"
dest=$(cd "$dest" && pwd -P)

if [ "$(id -u)" = 0 ]; then
  owner_uid=$(stat -c %u "$db")
  owner_gid=$(stat -c %g "$db")
  [ "$owner_uid" != 0 ] || die "$db belongs to root; the app user should own it (fix that first)"
  command -v setpriv >/dev/null || die "setpriv (util-linux) is not installed"
  as_owner() { setpriv --reuid="$owner_uid" --regid="$owner_gid" --clear-groups -- "$@"; }
  stage=$dbdir/.backup-staging
  # Made as the owner: if the owner planted a symlink here, root's install -d would chown its target.
  as_owner mkdir -p -m 0700 -- "$stage" || die "could not make $stage"
  [ -d "$stage" ] && [ ! -L "$stage" ] || die "$stage must be a directory, not a symlink"
else
  as_owner() { "$@"; }
  stage=$dest
fi

stamp=$(date -u +%Y%m%dT%H%M%SZ)
out="$dest/$name-$stamp${label:+-$label}.$ext"
[ ! -e "$out" ] || die "$out already exists (two backups in the same second?)"
tmp="$stage/.$name-$stamp.$$.tmp"
cleanup() { as_owner rm -f -- "$tmp" "$tmp-wal" "$tmp-shm" "$tmp-journal"; }
trap cleanup EXIT

# The copy itself. A busy database is retried for up to 30 seconds.
as_owner sqlite3 -bail "$db" ".timeout 30000" ".backup '$tmp'" || die "sqlite3 .backup of $db failed"
[ -f "$tmp" ] && [ ! -L "$tmp" ] || die "sqlite3 made no backup file"
# The copy keeps the source's WAL mode; make it one self-contained file before checking it.
as_owner sqlite3 -bail "$tmp" "PRAGMA journal_mode=DELETE;" >/dev/null || die "could not take the copy out of WAL mode"
ok=$(as_owner sqlite3 -bail "$tmp" "PRAGMA integrity_check;") || die "integrity check of the copy failed to run"
[ "$ok" = ok ] || die "integrity check of the copy: $ok"

if [ "$(id -u)" = 0 ]; then
  # Root owns the kept copy; the app user cannot read or delete backups. The copy is read as the
  # owner, so a symlink swapped in for it can't make root copy a file the owner can't read.
  as_owner cat -- "$tmp" >"$out.part" || { rm -f -- "$out.part"; die "could not copy the backup into $dest"; }
  chmod 0600 "$out.part"
  ok=$(sqlite3 -readonly "$out.part" "PRAGMA integrity_check;" 2>&1) && [ "$ok" = ok ] \
    || { rm -f -- "$out.part"; die "the copy in $dest failed its integrity check"; }
  mv -f -- "$out.part" "$out"
else
  chmod 0600 "$tmp"
  mv -f -- "$tmp" "$out"
fi
cleanup
trap - EXIT

# Keep the newest $keep copies of this database; the UTC stamp in the name sorts by time.
mapfile -t old < <(find "$dest" -maxdepth 1 -type f -name "$name-[0-9]*T[0-9]*Z*.$ext" -printf '%f\n' \
  | grep -E "^$(printf '%s' "$name" | sed 's/[.]/\\./g')-[0-9]{8}T[0-9]{6}Z(-[a-z0-9-]+)?\.$ext\$" | sort -r | tail -n +$((keep + 1)))
for f in "${old[@]}"; do rm -f -- "${dest:?}/$f"; done

echo "backup-sqlite: $db -> $out ($(stat -c %s "$out") bytes, integrity ok, ${#old[@]} old copies removed)" >&2
echo "$out"
