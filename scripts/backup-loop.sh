#!/usr/bin/env bash
# Periodic backup runner (Phase 5 P5-4): create a backup set with
# scripts/backup.ts, verify it with scripts/verify-backup.ts, then
# prune old generations. Used by the Compose `backup` profile; also
# usable one-shot from systemd/cron on a non-Docker install.
#
# Frequency / generations / destination / encryption are undecided
# design values (B4). Provisional defaults: daily, keep 7 sets, in
# MML_BACKUP_DIR (Compose: the separate `backups` volume). Copy sets
# off-host yourself; this script does not encrypt or upload anything.
#
# Environment:
#   MML_BACKUP_DIR             backup parent dir (default: config.ts
#                              default, <dataDir>/backups)
#   MML_BACKUP_INTERVAL_SECONDS  sleep between runs (default 86400)
#   MML_BACKUP_RETRY_SECONDS     sleep after a failure (default 3600)
#   MML_BACKUP_KEEP              sets to keep, 0 = keep all (default 7)
#   MML_BACKUP_ONCE=1            run once and exit (systemd/cron);
#                                exit code reflects success/failure
#
# Do not run purge-deleted/gc-blobs --apply concurrently with a backup
# (scripts/backup.ts header). Pruning only ever removes directories
# named backup-* directly under MML_BACKUP_DIR, and only after a new
# backup has been created AND verified.
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

INTERVAL="${MML_BACKUP_INTERVAL_SECONDS:-86400}"
RETRY="${MML_BACKUP_RETRY_SECONDS:-3600}"
KEEP="${MML_BACKUP_KEEP:-7}"
ONCE="${MML_BACKUP_ONCE:-0}"

log() { echo "[backup-loop] $(date -u +%Y-%m-%dT%H:%M:%SZ) $*"; }

# Resolve the backup parent the same way config.ts does, so pruning
# targets the directory backup.ts actually wrote to.
backup_parent() {
  if [ -n "${MML_BACKUP_DIR:-}" ]; then
    echo "$MML_BACKUP_DIR"
  elif [ -n "${MML_DATA_DIR:-}" ]; then
    echo "$MML_DATA_DIR/backups"
  else
    echo "$REPO_ROOT/data/backups"
  fi
}

prune() {
  local parent="$1"
  if [ "$KEEP" -eq 0 ]; then
    log "MML_BACKUP_KEEP=0; keeping all generations"
    return 0
  fi
  # Newest first by name: backup-<ISO timestamp> sorts chronologically.
  local -a sets=()
  local d
  for d in "$parent"/backup-*; do
    [ -d "$d" ] && sets+=("$d")
  done
  if [ "${#sets[@]}" -le "$KEEP" ]; then
    log "generations: ${#sets[@]} (keep $KEEP); nothing to prune"
    return 0
  fi
  # Sort descending, drop everything past KEEP.
  local -a sorted=()
  while IFS= read -r d; do sorted+=("$d"); done \
    < <(printf '%s\n' "${sets[@]}" | sort -r)
  local i
  for ((i = KEEP; i < ${#sorted[@]}; i++)); do
    case "${sorted[$i]}" in
      "$parent"/backup-*)
        log "pruning old backup set: ${sorted[$i]}"
        rm -rf -- "${sorted[$i]}"
        ;;
      *)
        log "refusing to prune unexpected path: ${sorted[$i]}"
        ;;
    esac
  done
}

run_once() {
  local parent out json
  parent="$(backup_parent)"
  log "creating backup under $parent"
  if ! json="$(node scripts/backup.ts --json)"; then
    log "ERROR: backup.ts failed"
    return 1
  fi
  out="$(printf '%s' "$json" | node -e '
    let s = "";
    process.stdin.on("data", (c) => (s += c));
    process.stdin.on("end", () => {
      try { console.log(JSON.parse(s).outDir ?? ""); }
      catch { console.log(""); }
    });
  ')"
  if [ -z "$out" ] || [ ! -d "$out" ]; then
    log "ERROR: could not determine created backup dir from backup.ts output"
    return 1
  fi
  log "created: $out"
  if ! node scripts/verify-backup.ts --from "$out"; then
    log "ERROR: verification failed for $out (set kept, not pruned)"
    return 1
  fi
  log "verified: $out"
  prune "$parent"
}

if [ "$ONCE" = "1" ]; then
  run_once
  exit $?
fi

log "starting loop: interval=${INTERVAL}s retry=${RETRY}s keep=${KEEP}"
while true; do
  if run_once; then
    log "next backup in ${INTERVAL}s"
    sleep "$INTERVAL"
  else
    log "backup failed; retrying in ${RETRY}s (check: docker compose logs backup)"
    sleep "$RETRY"
  fi
done
