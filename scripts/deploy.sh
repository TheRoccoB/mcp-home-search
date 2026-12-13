#!/usr/bin/env bash
# Deploy the homes MCP server from the maintainer's laptop to the side-project box, over ssh.
#
#   scripts/deploy.sh [<sha>] [--yes]       deploy a commit (default: the head of origin/main)
#   scripts/deploy.sh [<sha>] --plan        every check, and what a real run would do; changes nothing
#   scripts/deploy.sh --rollback [--yes]    back to the release before the current one on the box
#   scripts/deploy.sh --status              what the box runs, its health, the last deploys
#   scripts/deploy.sh --help
#
# Secrets come only from this process's environment, put there by 1Password's `op run` with the
# private ops repo's template (never from a file in this repo, never on a command line):
#
#   op run --env-file=<ops repo>/ops/env/homes-app.env.tpl -- scripts/deploy.sh <sha>
#
# Secret names read: AUTH_SECRET, RENTCAST_API_KEY, SMTP_PASSWORD, STREET_VIEW_API_KEY,
# SERPER_API_KEY, ALERT_WEBHOOK_URL (each optional; a feature that needs one and is turned on without it is refused). Every other app
# setting comes from the private settings file HOMES_SETTINGS (KEY=VALUE lines, names from
# .env.example, including the optional ones it shows commented out as `# KEY=`), if given; without
# one the app runs on its safe defaults (paid features off, login off). This script never changes a
# setting, raises a cap or turns a feature on by itself.
#
# Other environment:
#   HOMES_BOX         ssh host of the box (default side1)
#   HOMES_SETTINGS    path to the private settings file (optional, see above; keep it mode 600)
#   HOMES_PUBLIC_URL  checked after a deploy (default https://homes.roccobalsamo.com/healthz)
#
# What a deploy does:
#   1. Refuses unless <sha> is on origin/main and the ci workflow passed for it on a push to main.
#   2. Builds homes-app:<sha> for linux/amd64 from `git archive <sha>` (never from the working tree),
#      or reuses the image this script built for <sha> before.
#   3. Ships the image (unless the box has it), that commit's compose.prod.yml and scripts, and the
#      app's env file (secrets in it; root-only on the box) to /srv/homes/releases/<sha>/.
#   4. Runs scripts/deploy-box.sh on the box: SQLite backup first, start, health check, and back to
#      the previous release if the new one isn't healthy.
#
# Exit codes: 0 live and healthy; 1 refused or failed (the box says whether it rolled back);
# 4 the box reports healthy but the public URL didn't answer (check the tunnel).
set -euo pipefail

say() { echo "deploy: $*"; }
die() { echo "deploy: $*" >&2; exit 1; }

BOX=${HOMES_BOX:-side1}
ROOT=/srv/homes
PUBLIC_URL=${HOMES_PUBLIC_URL:-https://homes.roccobalsamo.com/healthz}
MAIN_REF=origin/main
IMAGE_REPO=homes-app
PLATFORM=linux/amd64
SECRET_KEYS=(AUTH_SECRET RENTCAST_API_KEY SMTP_PASSWORD STREET_VIEW_API_KEY SERPER_API_KEY ALERT_WEBHOOK_URL)
# Set inside the container by compose.prod.yml; a settings file may not change them.
FIXED_KEYS=(PORT BIND_HOST DATA_DIR PLACES_FILE)

# HOMES_DEPLOY_TEST=1 is for tests/deploy only: it needs the tests' fake ssh first on PATH (so it can
# never reach a real box), takes HOMES_ROOT, HOMES_MAIN_REF and HOMES_PLATFORM from the test, and
# skips the public URL check.
if [ "${HOMES_DEPLOY_TEST:-}" = 1 ]; then
  [ -n "${HOMES_FAKE_BIN:-}" ] && [ "$(type -P ssh)" = "$HOMES_FAKE_BIN/ssh" ] || die "HOMES_DEPLOY_TEST is for the tests' fake ssh only"
  ROOT=${HOMES_ROOT:?}
  MAIN_REF=${HOMES_MAIN_REF:-$MAIN_REF}
  PLATFORM=${HOMES_PLATFORM:-$PLATFORM}
  PUBLIC_URL=''
fi

mode=deploy target='' plan=false yes=false
while [ $# -gt 0 ]; do
  case $1 in
    --rollback) [ "$mode" = deploy ] || die "one of --rollback and --status"; mode=rollback ;;
    --status) [ "$mode" = deploy ] || die "one of --rollback and --status"; mode=status ;;
    --plan) plan=true ;;
    --yes) yes=true ;;
    -h|--help) sed -n '2,37p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) die "unknown option $1 (see --help)" ;;
    *) [ -z "$target" ] || die "one commit at a time"; target=$1 ;;
  esac
  shift
done
[ "$mode" = deploy ] || [ -z "$target" ] || die "--$mode takes no commit"
[ "$mode" != status ] || [ "$plan" = false ] || die "--status is read-only already"
[[ $BOX =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]] || die "bad HOMES_BOX"

on_box() { ssh -o BatchMode=yes "$BOX" "$@"; }
box_script() { # the deploy-box.sh of the live release (for status and rollback)
  echo "sudo bash $ROOT/current/scripts/deploy-box.sh"
}
for tool in git ssh; do command -v "$tool" >/dev/null || die "$tool is not installed"; done

if [ "$mode" = status ]; then
  on_box "$(box_script) status" || die "couldn't read the status from $BOX (is ssh $BOX working, with sudo? has anything been deployed?)"
  exit 0
fi

confirm() { # confirm <what>: --yes, or the word typed at a terminal
  [ "$yes" = true ] && return 0
  [ -t 0 ] || die "not a terminal: add --yes to $1 without a prompt"
  local answer=''
  read -r -p "Type yes to $1: " answer || true
  [ "$answer" = yes ] || die "not confirmed; nothing changed"
}

if [ "$mode" = rollback ]; then
  on_box "$(box_script) status" || die "couldn't read the status from $BOX"
  if [ "$plan" = true ]; then say "plan: would run deploy-box.sh rollback on $BOX (to 'previous' above); nothing changed"; exit 0; fi
  confirm "roll $BOX back to its previous release"
  on_box "$(box_script) rollback" || die "the rollback failed (details above); see: scripts/deploy.sh --status"
  say "rolled back; see: scripts/deploy.sh --status"
  exit 0
fi

# --- deploy -------------------------------------------------------------------------------------
for tool in gh docker zstd; do command -v "$tool" >/dev/null || die "$tool is not installed"; done
cd "$(git rev-parse --show-toplevel)"
[ "${HOMES_DEPLOY_TEST:-}" = 1 ] || git fetch -q origin main
target=${target:-$MAIN_REF}
sha=$(git rev-parse --verify --quiet "$target^{commit}") || die "no such commit: $target"

# 1. Only commits on main (merged by the maintainer) whose CI passed on a push to main.
git merge-base --is-ancestor "$sha" "$MAIN_REF" || die "$sha is not on $MAIN_REF"
ci=$(gh run list --commit "$sha" --workflow ci.yml --event push --branch main --json conclusion \
  --jq '[.[] | select(.conclusion == "success")] | length' 2>/dev/null) || die "couldn't ask GitHub about CI for $sha (gh auth status?)"
[ "${ci:-0}" -gt 0 ] || die "CI hasn't passed for $sha on main"
say "commit ${sha:0:12}: on main, CI passed"
for f in Dockerfile compose.prod.yml scripts/deploy-box.sh scripts/backup-sqlite.sh .env.example; do
  git cat-file -e "$sha:$f" 2>/dev/null || die "$sha has no $f (too old to deploy with this script)"
done

# 2. The app's environment: the settings file, then secrets from this process's environment.
# Every KEY= line, and every optional one shown commented out as "# KEY=" (secrets are refused above).
mapfile -t known < <(git show "$sha:.env.example" | sed -nE 's/^(# ?)?([A-Z][A-Z0-9_]*)=.*/\2/p')
is_in() { local x=$1; shift; local y; for y in "$@"; do [ "$x" = "$y" ] && return 0; done; return 1; }
add_env() { # add_env KEY VALUE: one line of compose's env_file, single-quoted so nothing is interpolated
  [[ $2 != *"'"* && $2 != *$'\n'* && $2 != *$'\r'* ]] || die "$1 holds a single quote or a line break, which an env file can't carry safely"
  envtext+="$1='$2'"$'\n'
}
envtext=''
settings_lines=()
setting() { # the value of a key in the settings text, or empty
  local line v=''
  for line in "${settings_lines[@]}"; do [ "${line%%=*}" = "$1" ] && v=${line#*=}; done
  printf '%s' "$v" | tr '[:upper:]' '[:lower:]'
}
if [ -n "${HOMES_SETTINGS:-}" ]; then
  [ -f "$HOMES_SETTINGS" ] && [ -r "$HOMES_SETTINGS" ] || die "HOMES_SETTINGS: no readable file at $HOMES_SETTINGS"
  case $(stat -c %a "$HOMES_SETTINGS") in 600|400) ;; *) die "HOMES_SETTINGS holds private settings: chmod 600 $HOMES_SETTINGS" ;; esac
  n=0
  while IFS= read -r line || [ -n "$line" ]; do
    n=$((n + 1))
    line=${line%$'\r'}
    [[ $line =~ ^[[:space:]]*(#.*)?$ ]] && continue
    [[ $line =~ ^([A-Z][A-Z0-9_]*)=(.*)$ ]] || die "HOMES_SETTINGS line $n is not KEY=VALUE"
    key=${BASH_REMATCH[1]} value=${BASH_REMATCH[2]}
    if is_in "$key" "${SECRET_KEYS[@]}"; then die "HOMES_SETTINGS line $n: $key is a secret; it comes from op run, never from a file"; fi
    if is_in "$key" "${FIXED_KEYS[@]}"; then die "HOMES_SETTINGS line $n: $key is fixed by compose.prod.yml"; fi
    is_in "$key" "${known[@]}" || die "HOMES_SETTINGS line $n: $key is not a setting in .env.example at ${sha:0:12} (typo?)"
    # Strip one level of matching quotes; the value is re-quoted below.
    if [[ $value =~ ^\'(.*)\'$ || $value =~ ^\"(.*)\"$ ]]; then value=${BASH_REMATCH[1]}; fi
    settings_lines+=("$key=$value")
    add_env "$key" "$value"
  done <"$HOMES_SETTINGS"
  say "settings: ${#settings_lines[@]} from $HOMES_SETTINGS (values not shown)"
else
  say "settings: none (HOMES_SETTINGS unset); the app runs on its defaults"
fi
present=()
for key in "${SECRET_KEYS[@]}"; do
  if [ -n "${!key:-}" ]; then add_env "$key" "${!key}"; present+=("$key"); fi
done
say "secrets from the environment: ${present[*]:-none} (values not shown)"
needs() { # needs <feature setting> <on value> <secret>
  if [ "$(setting "$1")" = "$2" ] || [ "$(setting "$1")" = 1 ]; then
    is_in "$3" "${present[@]}" || die "$1 is on in the settings but $3 isn't in the environment (run under op run)"
  fi
}
needs RENTCAST_ENABLED true RENTCAST_API_KEY
needs STREET_VIEW_ENABLED true STREET_VIEW_API_KEY
needs HOME_PHOTOS_ENABLED true SERPER_API_KEY
needs MAIL_MODE smtp SMTP_PASSWORD
needs AUTH_REQUIRED true AUTH_SECRET
envtext+="GIT_SHA=$sha"$'\n'

# What the box runs now (read-only).
box_now=$(on_box "readlink $ROOT/current 2>/dev/null || true" 2>/dev/null) || die "couldn't reach $BOX over ssh"
say "$BOX runs: $(basename "${box_now:-nothing}")"

image=$IMAGE_REPO:$sha
if [ "$plan" = true ]; then
  say "plan: would build $image ($PLATFORM), ship it and ${sha:0:12}'s deploy files and env to $BOX:$ROOT/releases/$sha,"
  say "plan: then back up the SQLite files, start ${sha:0:12}, health-check it, and roll back if unhealthy. Nothing changed."
  exit 0
fi
confirm "deploy ${sha:0:12} to $BOX"

# 3. Build once, from a clean export of the commit. An image is reused only if this script built it
#    from this commit for this platform (its labels say so).
labels=$(docker image inspect -f '{{index .Config.Labels "homes.built-by"}} {{index .Config.Labels "org.opencontainers.image.revision"}} {{.Os}}/{{.Architecture}}' "$image" 2>/dev/null || true)
if [ "$labels" = "deploy.sh $sha $PLATFORM" ]; then
  say "reusing the image deploy.sh built for ${sha:0:12}"
else
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  git archive "$sha" | tar -x -C "$tmp"
  say "building $image"
  docker build -q --platform "$PLATFORM" --build-arg "GIT_SHA=$sha" --label homes.built-by=deploy.sh \
    -t "$image" "$tmp" >/dev/null
fi

# 4. Ship the image, unless the box has exactly this one.
id=$(docker image inspect -f '{{.Id}}' "$image")
if [ "$(on_box "sudo docker image inspect -f '{{.Id}}' $image 2>/dev/null || true")" = "$id" ]; then
  say "$BOX already has the image"
else
  say "shipping the image to $BOX"
  docker save "$image" | zstd -q -T0 | on_box "zstd -dq | sudo docker load -q >/dev/null"
fi

# 5. This commit's deploy files (not the working tree's), then the env file. The env goes over
#    ssh's stdin into a root-only file; it is never on a command line or printed.
rel=$ROOT/releases/$sha
git archive "$sha" compose.prod.yml scripts/deploy-box.sh scripts/backup-sqlite.sh \
  | on_box "sudo install -d -m 700 $ROOT/releases $rel && sudo tar -x --no-same-owner -C $rel"
printf '%s' "$envtext" | on_box "sudo install -m 600 /dev/stdin $rel/app.env.new && sudo mv -f $rel/app.env.new $rel/app.env"
unset envtext settings_lines

# 6. The box does the rest: backup, start, health check, rollback if unhealthy.
if ! on_box "sudo bash $rel/scripts/deploy-box.sh deploy $sha"; then
  die "the deploy of ${sha:0:12} failed (details above); see: scripts/deploy.sh --status"
fi
say "${sha:0:12} is live on $BOX"

if [ -n "$PUBLIC_URL" ]; then
  if body=$(curl -fsS --max-time 10 "$PUBLIC_URL") && grep -q '"ok":true' <<<"$body"; then
    say "$PUBLIC_URL answers ok"
  else
    say "the box is healthy but $PUBLIC_URL didn't answer ok: check the tunnel (frosty verify)"
    exit 4
  fi
fi
