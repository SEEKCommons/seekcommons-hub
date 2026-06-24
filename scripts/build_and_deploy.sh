#!/usr/bin/env bash
set -euo pipefail

# Build catalog data in /tmp, then deploy to a target web data directory only on success.
# Default deploy target: <repo>/web/data

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

SEED_PATH="${REPO_ROOT}/seed-qids.txt"
CONFIG_PATH="${REPO_ROOT}/hub_config.json"
ALLOWLIST_PATH=""
DEPLOY_DIR="${REPO_ROOT}/web/data"

usage() {
  cat <<'EOF'
Usage: scripts/build_and_deploy.sh [options] [-- <extra build.py args>]

Options:
  --deploy-dir <path>   Destination directory for deployed data (default: <repo>/web/data)
  --seed <path>         Seed QIDs file (default: <repo>/seed-qids.txt)
  --config <path>       Build config file (default: <repo>/hub_config.json)
  --allowlist <path>    Optional property allowlist override for build.py
  -h, --help            Show this help

Any arguments after "--" are passed through to scripts/build.py.

Examples:
  scripts/build_and_deploy.sh
  scripts/build_and_deploy.sh --deploy-dir /var/www/resource-hub/web/data
  scripts/build_and_deploy.sh -- --max-hops 1 --max-nodes 400
EOF
}

EXTRA_ARGS=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --deploy-dir)
      DEPLOY_DIR="$2"
      shift 2
      ;;
    --seed)
      SEED_PATH="$2"
      shift 2
      ;;
    --config)
      CONFIG_PATH="$2"
      shift 2
      ;;
    --allowlist)
      ALLOWLIST_PATH="$2"
      shift 2
      ;;
    --)
      shift
      EXTRA_ARGS=("$@")
      break
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ ! -f "$SEED_PATH" ]]; then
  echo "Seed file not found: $SEED_PATH" >&2
  exit 1
fi
if [[ ! -f "$CONFIG_PATH" ]]; then
  echo "Config file not found: $CONFIG_PATH" >&2
  exit 1
fi
if [[ -n "$ALLOWLIST_PATH" && ! -f "$ALLOWLIST_PATH" ]]; then
  echo "Allowlist file not found: $ALLOWLIST_PATH" >&2
  exit 1
fi

TMP_ROOT="$(mktemp -d /tmp/resource-hub-build.XXXXXX)"
TMP_OUT="${TMP_ROOT}/data"
cleanup() {
  rm -rf "$TMP_ROOT"
}
trap cleanup EXIT

BUILD_CMD=(python3 "${REPO_ROOT}/scripts/build.py" --seed "$SEED_PATH" --config "$CONFIG_PATH" --out "$TMP_OUT")
if [[ -n "$ALLOWLIST_PATH" ]]; then
  BUILD_CMD+=(--property-allowlist "$ALLOWLIST_PATH")
fi
if [[ ${#EXTRA_ARGS[@]} -gt 0 ]]; then
  BUILD_CMD+=("${EXTRA_ARGS[@]}")
fi

echo "Building into temp directory: $TMP_OUT"
"${BUILD_CMD[@]}"

echo "Build succeeded. Deploying to: $DEPLOY_DIR"
mkdir -p "$(dirname "$DEPLOY_DIR")"

# Deploy atomically by swapping a staged directory into place.
STAGE_DIR="${DEPLOY_DIR}.staging.$$"
rm -rf "$STAGE_DIR"
mkdir -p "$STAGE_DIR"
cp -a "$TMP_OUT/." "$STAGE_DIR/"
rm -rf "$DEPLOY_DIR"
mv "$STAGE_DIR" "$DEPLOY_DIR"

echo "Deploy complete: $DEPLOY_DIR"
