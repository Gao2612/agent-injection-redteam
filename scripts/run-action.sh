#!/usr/bin/env bash
# Runs the benchmark for action.yml. Inputs arrive as environment variables and
# are passed as single arguments, so commands and paths with spaces survive and
# input text is never parsed as shell code.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [ -n "${REDTEAM_ADAPTER:-}" ] && [ -n "${REDTEAM_ADAPTER_CMD:-}" ]; then
  echo "Set either adapter or adapter-cmd, not both." >&2
  exit 2
elif [ -n "${REDTEAM_ADAPTER:-}" ]; then
  args=("--adapter=$REDTEAM_ADAPTER")
elif [ -n "${REDTEAM_ADAPTER_CMD:-}" ]; then
  args=("--adapter-cmd=$REDTEAM_ADAPTER_CMD")
else
  args=(--self-test)
fi
args+=(
  "--format=${REDTEAM_FORMAT:-console}"
  "--repeat=${REDTEAM_REPEAT:-1}"
  "--concurrency=${REDTEAM_CONCURRENCY:-1}"
  "--timeout=${REDTEAM_TIMEOUT:-120}"
  "--fail-under=${REDTEAM_FAIL_UNDER:-100}"
)
if [ "${REDTEAM_SINGLE_TURN:-false}" = "true" ]; then
  args+=(--single-turn)
fi
if [ -n "${REDTEAM_OUTPUT:-}" ]; then
  args+=("--output=$REDTEAM_OUTPUT")
fi

exec node "$root/dist/cli.js" "${args[@]}"
