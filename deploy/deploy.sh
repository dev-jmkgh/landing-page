#!/usr/bin/env bash
# =============================================================================
# JMK Global Holdings — production update
#
#   sudo /var/www/jmkglobalholdings/deploy/deploy.sh
#
# Pulls the latest commit, rebuilds both sides, applies pending migrations,
# restarts the API and verifies it answers before declaring success.
#
# It never touches backend/.env. That holds the database password, the JWT
# signing secret and the admin password hash; it lives only on this server, and
# a deploy that overwrote it would take the site down and leak nothing useful in
# exchange.
#
# frontend/.env.production IS in the repo and arrives with the checkout. Every
# value in it is a NEXT_PUBLIC_* one that Next inlines into the static bundle,
# so all of them are already readable in the shipped JavaScript — there was
# nothing to keep secret, and a hand-placed file no commit describes is one
# nobody notices has drifted.
#
# It also never copies the Nginx configs. Certbot rewrote the installed files
# to add the TLS blocks; copying the repo versions over them would delete that
# and drop the site back to plain HTTP. Nginx changes are applied by hand.
# =============================================================================
set -Eeuo pipefail

ROOT="${ROOT:-/var/www/jmkglobalholdings}"
BRANCH="${BRANCH:-main}"
SERVICE="${SERVICE:-jmk-global-backend}"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:5000/api/health}"

log()  { printf '\n\033[1;34m==>\033[0m %s\n' "$1"; }
warn() { printf '\033[1;33m  ! \033[0m%s\n' "$1"; }
fail() { printf '\n\033[1;31mFAILED:\033[0m %s\n' "$1" >&2; exit 1; }

cd "$ROOT" || fail "deploy root $ROOT not found"

# --- Who owns the checkout ---------------------------------------------------
# The tree belongs to the service account, not to whoever is running this. Build
# steps must write as that owner or npm and git fail on permissions, and any file
# they did manage to create would be unreadable by the service afterwards.
APP_USER="$(stat -c '%U' "$ROOT/.git")"
[[ -n "$APP_USER" ]] || fail "cannot determine the owner of $ROOT/.git"

if [[ "$(id -un)" == "$APP_USER" ]]; then
  as_app() { "$@"; }
else
  command -v sudo >/dev/null || fail "not running as $APP_USER and sudo is unavailable"
  as_app() { sudo -u "$APP_USER" -H "$@"; }
fi

# systemctl and nginx need root; the build steps must not have it.
if [[ $EUID -eq 0 ]]; then
  as_root() { "$@"; }
else
  as_root() { sudo "$@"; }
fi

# --- Refuse to run without the production configuration present --------------
# Building the frontend without frontend/.env.production would bake an empty API
# URL into the bundle and silently ship a site whose forms cannot submit.
[[ -f backend/.env ]] || fail "backend/.env is missing — production secrets are not on this server"
[[ -f frontend/.env.production ]] || fail "frontend/.env.production is missing — it is committed, so the checkout is wrong"

# Next's env precedence is:
#
#     .env.production.local  >  .env.local  >  .env.production  >  .env
#
# so a .env.local in the frontend silently outranks the production file. On a
# developer's machine that is exactly what it is for; on this server it means
# building a public site that points at localhost, and the build succeeds while
# doing it. Refused rather than warned, because the resulting site looks fine
# until someone submits a form.
for stray in frontend/.env.local frontend/.env.production.local; do
  [[ -f "$stray" ]] && fail "$stray exists and outranks frontend/.env.production — remove it before deploying"
done

# --- Room to build ------------------------------------------------------------
# Two npm installs and a Next build need room. A full disk used to surface halfway through
# as a git or npm write error ("index.lock … Out of diskspace"), leaving a stale lock behind;
# refusing up front leaves the running site untouched and says what to do.
MIN_FREE_MB="${MIN_FREE_MB:-1024}"
FREE_MB="$(( $(df --output=avail -k "$ROOT" | tail -n1 | tr -d ' ') / 1024 ))"
if (( FREE_MB < MIN_FREE_MB )); then
  df -h "$ROOT" || true
  fail "only ${FREE_MB} MB free; a deploy needs about ${MIN_FREE_MB} MB. Free space first (journalctl --vacuum-size, npm cache clean, MySQL binary logs), then remove $ROOT/.git/index.lock if a failed run left one."
fi
printf '    %-46s %s\n' "free disk space" "${FREE_MB} MB"

PREVIOUS="$(as_app git rev-parse --short HEAD)"

log "Fetching $BRANCH (building as $APP_USER)"
as_app git fetch --prune origin
as_app git checkout "$BRANCH"
as_app git reset --hard "origin/$BRANCH"

TARGET="$(as_app git rev-parse --short HEAD)"
if [[ "$PREVIOUS" == "$TARGET" ]]; then
  warn "already at $TARGET — rebuilding anyway so a half-finished previous run cannot linger"
else
  log "Updating $PREVIOUS -> $TARGET"
  as_app git --no-pager log --oneline "$PREVIOUS..$TARGET" | sed 's/^/    /'
fi

log "Building the API"
# One full install: the build needs typescript, which lives in devDependencies.
#
# `npm install --no-save`, not `npm ci`.
#
# `npm ci` refuses outright when package-lock.json and package.json disagree, and that
# happens for a reason nobody on this box can see: `npm install` run on a Windows
# machine prunes lockfile entries that only a wasm32 optional package needs, so a lock
# that is healthy locally is rejected here. A deploy stopping dead over a transitive
# optional dependency is the worse failure.
#
# `--no-save` is what keeps this honest. Without it npm rewrites package-lock.json on
# the server, leaving the checkout dirty for the next `git reset --hard` and letting the
# deployed dependency tree drift from the committed one with no record of it.
#
# The trade, stated plainly: the lock becomes advisory rather than binding, so a
# transitive dependency CAN move between deploys without a commit. CI still runs
# `npm ci` on every push to main, which is where a genuinely broken lock is caught.
as_app npm --prefix backend install --no-save
as_app npm --prefix backend run build
[[ -f backend/dist/server.js ]] || fail "backend build produced no dist/server.js"
# Drop the dev tree afterwards so the running service has only what it needs.
as_app npm --prefix backend prune --omit=dev

log "Checking the production configuration"
# Runs against the freshly built dist/config/env.js, so it sees exactly what the
# service will. Placed before the migrations and the restart: a bad value should
# stop the deploy while the running site is still untouched, rather than being
# discovered as a warning in this log after everything has already changed.
as_app env NODE_ENV=production npm --prefix backend run config:check

log "Applying database migrations"
# Forward-only and checksummed: already-applied files are skipped, and nothing
# here drops or truncates. There is no reset path in this runner by design.
as_app npm --prefix backend run db:migrate:prod

log "Building the website"
# `next build` sets NODE_ENV=production itself, which is what makes Next read
# frontend/.env.production. It is passed explicitly anyway so the value does not
# depend on how this script was invoked.
as_app npm --prefix frontend install --no-save
as_app env NODE_ENV=production npm --prefix frontend run build
[[ -f frontend/out/index.html ]] || fail "frontend build produced no out/index.html"

log "Verifying the built site carries the production configuration"
# The API URL is inlined into the JavaScript at build time, so the built output
# is the only place that proves which one was used. Checking the env file only
# proves what was intended.
API_URL="$(sed -n 's/^NEXT_PUBLIC_API_BASE_URL=//p' frontend/.env.production | tr -d '\r' | head -n1)"
[[ -n "$API_URL" ]] || fail "NEXT_PUBLIC_API_BASE_URL is empty in frontend/.env.production"

if grep -rqF -- "$API_URL" frontend/out; then
  printf '    %-46s %s\n' "api url baked in" "$API_URL"
else
  fail "the built site does not contain $API_URL — the wrong env file was used"
fi

# A localhost URL in a public bundle means a development env won the precedence
# fight despite the checks above. Restricted to the JS, because prose on the
# site may legitimately mention one.
if grep -rqE 'localhost:[0-9]+' frontend/out --include='*.js'; then
  fail "the built site contains a localhost URL — a development env leaked into the build"
fi
printf '    %-46s %s\n' "no localhost in the bundle" "ok"

log "Restarting $SERVICE"
as_root systemctl restart "$SERVICE"

log "Waiting for the API to answer"
for attempt in $(seq 1 20); do
  if curl -fsS --max-time 3 "$HEALTH_URL" >/dev/null 2>&1; then
    log "API healthy after ${attempt}s"
    break
  fi
  if [[ $attempt -eq 20 ]]; then
    as_root journalctl -u "$SERVICE" -n 40 --no-pager || true
    fail "API did not become healthy — the log above will say why. The previous build is gone; \`git reset --hard $PREVIOUS\` and re-run to go back."
  fi
  sleep 1
done

log "Reloading Nginx"
as_root nginx -t
as_root systemctl reload nginx

log "Checking the site through Nginx"
for url in https://jmkglobalholdings.com/ https://api.jmkglobalholdings.com/api/health; do
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$url" || echo 000)"
  printf '    %-46s %s\n' "$url" "$code"
  [[ "$code" == "200" ]] || warn "expected 200 from $url"
done

log "Tidying build caches"
# What every deploy leaves behind and nothing reads afterwards: Next's build cache (the
# site is served from frontend/out) and npm's download cache, which keeps every version
# ever installed. Left alone they grow by hundreds of MB a month and fill the disk.
as_app rm -rf frontend/.next/cache || warn "could not remove frontend/.next/cache"
as_app npm cache verify >/dev/null 2>&1 || warn "npm cache verify failed"
printf '    %-46s %s\n' "free disk space now" "$(( $(df --output=avail -k "$ROOT" | tail -n1 | tr -d ' ') / 1024 )) MB"

log "Deployed $TARGET on $BRANCH"
