#!/usr/bin/env bash
# The self-test: the whole matrix against the recorded fixtures.
#
#   test/smoke.sh
#
# Nothing leaves the machine: the router talks to the mock server, which
# replays what the real upstreams answered. So the test costs no tokens and
# always sees the same answers.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# The test starts from an empty database: whatever an earlier run left behind
# (a snapshot in the old shape, a session that is gone) would answer with
# numbers that are not there any more. The gateway now makes its own temporary
# one (test/shared/serve.ts), so there is nothing here to clean up.
FIXTURES="$ROOT/test/fixtures"

if [ ! -d "$FIXTURES" ] || [ -z "$(ls -A "$FIXTURES" 2>/dev/null)" ]; then
  echo "no fixtures yet — run test/capture.sh first"
  exit 1
fi

# The relay station needs an account and a key; without them it stays off.
# The upstream switch lives in the database now, so the test turns it on there
# (test/shared/fake-sessions.ts does it) instead of through an environment variable.
# The matrix in e2e.sh tests the relay station too, so it has to be skipped
# there as well when there is no key to test it with.
if grep -q TOKEN_RHYTHM_1_API_KEY .env 2>/dev/null; then
  export TEST_UPSTREAMS="qoder,qoder-cn,workbuddy-cn,minimax,tokenrhythm"
else
  export TEST_UPSTREAMS="qoder,qoder-cn,workbuddy-cn,minimax"
  export E2E_SKIP="${E2E_SKIP:+$E2E_SKIP }tokenrhythm"
fi

# The log directory. A path relative to the repository root is used on purpose:
# the router (Node) and this script (bash) resolve it the same way, while the
# absolute path "/tmp" means different things to the two of them on Windows
# (Node resolves it against the current drive, bash against %TEMP%).
LOG_DIR="test/.smoke-logs"
mkdir -p "$LOG_DIR"

# 网关与假上游都交给 test/shared/serve.ts 起：端口由共享 helper 挑（撞了就换号重来），
# 起来之后它把基址写进 ready 文件；收尾时它自己把网关与假上游都收掉。
#
# The ready file sits under the log directory for the same reason as the logs:
# `mktemp -d` answers "/tmp/...", which bash maps to %TEMP% but Node (with
# MSYS path conversion off) maps to the root of the current drive, so the two
# would never see the same file.
READY="$LOG_DIR/ready.json"
rm -f "$READY"
node --experimental-strip-types test/shared/serve.ts --mock --ready-file "$READY" \
  --env "TEST_UPSTREAMS=$TEST_UPSTREAMS" \
  --log-file "$LOG_DIR/smoke-router.log" > "$LOG_DIR/smoke-serve.log" 2>&1 &
ROUTER_PID=$!

cleanup() {
  kill $ROUTER_PID 2>/dev/null
  wait $ROUTER_PID 2>/dev/null
}
trap cleanup EXIT

# 挑端口那一手有半秒的空窗，所以用 ready 文件当准 —— 不是抡 curl 猜。
BASE=""
for _ in $(seq 1 120); do
  if [ -f "$READY" ]; then
    BASE="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["base"])' "$READY" 2>/dev/null)"
    [ -n "$BASE" ] && break
  fi
  if ! kill -0 $ROUTER_PID 2>/dev/null; then
    break
  fi
  sleep 0.5
done
if [ -z "$BASE" ]; then
  echo "the router did not start:"
  tail -20 "$LOG_DIR/smoke-serve.log"
  exit 1
fi

bash test/e2e.sh "$BASE"
status=$?

# The settings layer is checked on its own: the order the three sources are
# read in is what decides how the service behaves.
echo ""
node --experimental-strip-types test/admin/config.ts
config_status=$?
if [ $config_status -ne 0 ]; then
  status=$config_status
fi

# The parts of the WorkBuddy client that were changed to match the official
# one are checked on their own too.
echo ""
wb_status=0
for wb_part in models transport identity auth resources; do
  node --experimental-strip-types "test/workbuddy/$wb_part.ts" || wb_status=$?
done
if [ $wb_status -ne 0 ]; then
  status=$wb_status
fi

# The two upstreams that came later (SenseNova and 书生·端砚): the catalogue,
# a request, the credits and the state. Against a fake upstream — no credits
# are spent.
echo ""
node --experimental-strip-types test/platform/sensenova-intern-ai.ts
sn_status=$?
if [ $sn_status -ne 0 ]; then
  status=$sn_status
fi
node --experimental-strip-types test/intern-ai/models.ts
im_status=$?
if [ $im_status -ne 0 ]; then
  status=$im_status
fi
node --experimental-strip-types test/catalog/catalog-models.ts
cm_status=$?
if [ $cm_status -ne 0 ]; then
  status=$cm_status
fi

if [ "$status" -ne 0 ]; then
  echo "--- router log ---"
  # 日志文件不在时说一句，别让 tail 自己报错 —— 那样真正的失败现场会被
  # 「文件不存在」这条噪音盖住。退出码照旧是真实失败那个。
  if [ -f "$LOG_DIR/smoke-router.log" ]; then
    tail -20 "$LOG_DIR/smoke-router.log"
  else
    echo "(router 日志不存在)"
  fi
fi
exit $status
