#!/usr/bin/env bash
# =============================================================================
# JMK Global Holdings — keeping the server's disk from filling up
#
#   sudo bash /var/www/jmkglobalholdings/deploy/server-maintenance.sh install   # once
#   sudo bash /var/www/jmkglobalholdings/deploy/server-maintenance.sh run       # any time
#
# WHY. In November 2026 the disk (6.7 GB) filled over a few weeks and took the site and
# both phone apps down for hours: MySQL could not write, so every request hung. Nothing in
# it was data — it was npm's and Next's build caches (every deploy adds to them), MySQL's
# binary logs (30 days kept by default), the system journal and old snap versions.
#
# `install` caps the things that grow on their own and schedules `run` nightly:
#   - the systemd journal: at most 200 MB, and always leave 1 GB free;
#   - MySQL's binary logs: kept 3 days instead of 30 (`SET PERSIST`, survives restarts);
#   - snaps: keep 2 old versions, not 3;
#   - /etc/cron.d/jmk-maintenance: `run` every night at 03:30, logging to
#     /var/log/jmk-maintenance.log.
#
# `run` removes only caches and old logs — never the database's data, uploaded files, the
# checkout or .env: the journal past 200 MB, apt's package cache, rotated logs older than two
# weeks, npm's download cache, Next's build cache, binary logs older than 3 days and
# disabled snap versions. It prints the free space before and after.
#
# Safe to run twice. It does not need the API stopped.
# =============================================================================
set -Euo pipefail

ROOT="${ROOT:-/var/www/jmkglobalholdings}"
SELF="$ROOT/deploy/server-maintenance.sh"

say()  { printf '%s  %s\n' "$(date '+%F %T')" "$1"; }
free_mb() { echo $(( $(df --output=avail -k / | tail -n1 | tr -d ' ') / 1024 )); }

[[ $EUID -eq 0 ]] || { echo "Run as root: sudo bash $0 ${1:-run}" >&2; exit 1; }

# MySQL on this server, reachable as root through the socket? (Skipped for a remote database.)
local_mysql() { command -v mysql >/dev/null 2>&1 && mysql -N -e 'SELECT 1' >/dev/null 2>&1; }

app_user() { stat -c '%U' "$ROOT/.git" 2>/dev/null || echo jmk; }

run_cleanup() {
  say "free before: $(free_mb) MB"

  journalctl --vacuum-size=200M >/dev/null 2>&1 && say "journal trimmed to 200 MB"
  apt-get clean && say "apt package cache cleared"
  find /var/log -type f \( -name '*.gz' -o -name '*.[0-9]' \) -mtime +14 -delete 2>/dev/null && say "rotated logs older than 14 days removed"

  local user; user="$(app_user)"
  sudo -u "$user" -H npm cache clean --force >/dev/null 2>&1 && say "npm cache cleared for $user"
  npm cache clean --force >/dev/null 2>&1 && say "npm cache cleared for root"
  rm -rf "$ROOT/frontend/.next/cache" && say "Next build cache removed"

  if local_mysql; then
    if mysql -e "PURGE BINARY LOGS BEFORE NOW() - INTERVAL 3 DAY;" 2>/dev/null; then
      say "MySQL binary logs older than 3 days purged"
    else
      say "MySQL binary logs: nothing to purge (binary logging off?)"
    fi
  fi

  if command -v snap >/dev/null 2>&1; then
    snap list --all 2>/dev/null | awk '/disabled/{print $1, $3}' | while read -r name revision; do
      snap remove "$name" --revision="$revision" >/dev/null 2>&1 && say "removed old snap $name ($revision)"
    done
  fi

  say "free after: $(free_mb) MB"
}

install_caps() {
  mkdir -p /etc/systemd/journald.conf.d
  cat > /etc/systemd/journald.conf.d/jmk.conf <<'CONF'
# Written by deploy/server-maintenance.sh — keeps the journal from filling the disk.
[Journal]
SystemMaxUse=200M
SystemKeepFree=1G
CONF
  systemctl restart systemd-journald && say "journal capped at 200 MB (and 1 GB always left free)"

  if local_mysql; then
    if mysql -e "SET PERSIST binlog_expire_logs_seconds = 259200;" 2>/dev/null; then
      say "MySQL keeps binary logs for 3 days (was 30)"
    else
      say "could not change MySQL's binary log retention — set binlog_expire_logs_seconds = 259200 in mysqld.cnf by hand"
    fi
  else
    say "no local MySQL reachable as root — binary log retention left alone"
  fi

  if command -v snap >/dev/null 2>&1; then
    snap set system refresh.retain=2 && say "snaps keep 2 old versions"
  fi

  cat > /etc/cron.d/jmk-maintenance <<CRON
# Written by deploy/server-maintenance.sh — nightly clean-up of caches and old logs.
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
30 3 * * * root bash $SELF run >> /var/log/jmk-maintenance.log 2>&1
CRON
  chmod 644 /etc/cron.d/jmk-maintenance
  say "nightly clean-up scheduled (03:30, log: /var/log/jmk-maintenance.log)"
}

case "${1:-run}" in
  install)
    install_caps
    run_cleanup
    ;;
  run)
    run_cleanup
    ;;
  *)
    echo "usage: sudo bash $0 [install|run]" >&2
    exit 2
    ;;
esac
