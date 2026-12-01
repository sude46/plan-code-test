#!/usr/bin/env bash
# 把 fixtures/off-by-one 复制成一个独立的临时 git 仓库，再跑一次真实的 agent run。
# 需要 DEEPSEEK_API_KEY 或 PCT_API_KEY_FILE_*。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEMO="$(mktemp -d "${TMPDIR:-/tmp}/pct-demo-XXXXXX")"

NODE_MAJOR="$(node -p 'Number(process.versions.node.split(".")[0])')"
if [ "$NODE_MAJOR" -lt 24 ]; then
  echo "需要 Node.js 24+（当前 $(node -v)）；请调整 PATH 后重试" >&2
  exit 1
fi

cleanup() {
  rm -rf "$DEMO"
}
trap cleanup EXIT

cp -R "$ROOT/fixtures/off-by-one/." "$DEMO/"
git -C "$DEMO" init -q -b main
git -C "$DEMO" add -A
git -C "$DEMO" -c user.name=pct-demo -c user.email=pct@example.test \
  commit -qm baseline

cd "$ROOT"
node src/cli.ts run \
  --repo "$DEMO" \
  --task "clamp(10, 0, 10) returns 9; it should return 10" \
  --mode isolated
