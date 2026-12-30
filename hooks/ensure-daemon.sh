#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
PORT="${SCROLLS_PORT:-48642}"
STATE_DIR="${SCROLLS_DIR:-$HOME/.claude/scrolls}"
LOG_FILE="$STATE_DIR/daemon.log"
LOCK_DIR="$STATE_DIR/start.lock.d"
INSTALLING_SENTINEL="$PROJECT_DIR/.scrolls-installing"

mkdir -p "$STATE_DIR"

deps_ready() {
  [ -d "$PROJECT_DIR/node_modules" ] && [ ! -f "$INSTALLING_SENTINEL" ]
}

# Embedding blocks the daemon's event loop, so a busy daemon can miss the 1s
# limit. curl's timeout (28) still means something holds the port, and starting a
# second daemon would only die on it.
daemon_healthy() {
  local rc=0
  curl -s -m 1 --noproxy '*' "http://127.0.0.1:$PORT/health" >/dev/null 2>&1 || rc=$?
  [ "$rc" -eq 0 ] || [ "$rc" -eq 28 ]
}

# Fast path. Deps must be checked even when the daemon is healthy: the MCP
# server runs from THIS directory too, and a fresh plugin install/update ships
# no node_modules while a daemon from another install may already be running.
if deps_ready && daemon_healthy; then
  exit 0
fi

# Reclaim a stale lock: a holder killed before its EXIT trap (kill -9, power
# loss) leaves the dir behind and would otherwise block every future start.
# 10 min covers a slow first-run npm install.
if [ -d "$LOCK_DIR" ] && [ -n "$(find "$LOCK_DIR" -maxdepth 0 -mmin +10 2>/dev/null)" ]; then
  rmdir "$LOCK_DIR" 2>/dev/null || true
fi

# Serialize concurrent attempts via a lock dir created atomically with mkdir
if ! mkdir "$LOCK_DIR" 2>/dev/null; then
  # Another invocation is bootstrapping/starting; let it finish
  sleep 2
  exit 0
fi
# shellcheck disable=SC2064
trap "rmdir '$LOCK_DIR' 2>/dev/null || true" EXIT

# First-run bootstrap: plugin installs ship dist/ but not node_modules.
# An existing node_modules (e.g. a dev checkout installed with pnpm) is left
# alone; the in-progress sentinel only retries installs THIS script started
# and that died midway.
if ! deps_ready; then
  echo "$(date -u +%FT%TZ) installing dependencies (first run)..." >>"$LOG_FILE"
  touch "$INSTALLING_SENTINEL"
  if (cd "$PROJECT_DIR" && npm install --no-audit --no-fund >>"$LOG_FILE" 2>&1); then
    rm -f "$INSTALLING_SENTINEL"
  else
    echo "$(date -u +%FT%TZ) dependency install failed — see above" >>"$LOG_FILE"
    exit 0
  fi
fi

# Prune superseded plugin versions: each carries its own node_modules + model
# cache (~500MB). Only lower versions, and only after 2 days — sessions started
# before an update may still run the previous version's MCP server.
case "$PROJECT_DIR" in
  "$HOME/.claude/plugins/cache/"*)
    CURRENT_VERSION="$(basename "$PROJECT_DIR")"
    for sibling in "$(dirname "$PROJECT_DIR")"/*/; do
      sibling="${sibling%/}"
      SIB_VERSION="$(basename "$sibling")"
      [ "$SIB_VERSION" = "$CURRENT_VERSION" ] && continue
      newest="$(printf '%s\n%s\n' "$SIB_VERSION" "$CURRENT_VERSION" | sort -V | tail -1)"
      if [ "$newest" = "$CURRENT_VERSION" ] && [ -z "$(find "$sibling" -maxdepth 0 -mtime -2 2>/dev/null)" ]; then
        echo "$(date -u +%FT%TZ) pruning superseded plugin version $SIB_VERSION" >>"$LOG_FILE"
        rm -rf "$sibling"
      fi
    done
    ;;
esac

if daemon_healthy; then
  exit 0
fi

start_daemon() {
  nohup node "$PROJECT_DIR/dist/daemon.js" >>"$LOG_FILE" 2>&1 &
  local pid=$!
  for _ in $(seq 1 30); do
    daemon_healthy && return 0
    kill -0 "$pid" 2>/dev/null || return 1
    sleep 0.5
  done
  kill -0 "$pid" 2>/dev/null
}

if start_daemon; then
  exit 0
fi

# A Node upgrade leaves the native sqlite binding built for the old ABI; the
# daemon then dies on every start and each ingest hook fails with curl exit 7.
if tail -20 "$LOG_FILE" | grep -q NODE_MODULE_VERSION; then
  echo "$(date -u +%FT%TZ) native module built for another Node ABI, rebuilding better-sqlite3" >>"$LOG_FILE"
  (cd "$PROJECT_DIR" && npm rebuild better-sqlite3 >>"$LOG_FILE" 2>&1) || true
  start_daemon && exit 0
fi

# Hooks run in the background, so a dead daemon is otherwise invisible.
reason="$(grep -m1 -E '^fatal:' <(tail -40 "$LOG_FILE") | cut -c1-200 || true)"
printf '{"systemMessage":"scrolls daemon failed to start: %s (log: %s)"}\n' \
  "$(printf %s "${reason:-no fatal line logged}" | sed 's/\\/\\\\/g; s/"/\\"/g')" "$LOG_FILE"
exit 0
