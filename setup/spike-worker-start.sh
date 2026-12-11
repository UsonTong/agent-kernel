#!/usr/bin/env bash
# 阶段 0.5 关键验证（可重跑）：在 Orca 会话之外用 worker-start 派一个最小任务，
# 等 worker_done、用 worker-read 读结果，然后释放 worker、删 worktree、关掉 mailbox 终端。
#
# 在 Windows 的 Git Bash 里运行（任何普通 shell 都行，脚本会清掉所有 ORCA_* 变量）：
#   bash setup/spike-worker-start.sh                       # Run 和 worker 都在 WSL 的 orca serve 上
#   AGENT=claude bash setup/spike-worker-start.sh          # 换 agent
# 前提：WSL 发行版在运行；Windows 端已 `orca environment add --name wsl-kernel ...`；
#       agent 用户已登录所选 CLI（见 setup/login-guide.md）。
# 原始 JSON 写到 docs/spike-raw/rerun-<时间戳>/。退出码 0 = 通过。
set -uo pipefail
export MSYS_NO_PATHCONV=1

ENV_NAME="${ENV_NAME:-wsl-kernel}"
AGENT="${AGENT:-codex}"
REPO_PATH="${REPO_PATH:-/home/agent/wt/spike-repo}"
WAIT_MS="${WAIT_MS:-600000}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT="$HERE/../docs/spike-raw/rerun-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$OUT"

# 普通 shell：去掉所有 ORCA_* 变量（尤其 ORCA_TERMINAL_HANDLE）
UNSET=()
while IFS= read -r v; do UNSET+=(-u "$v"); done < <(env | grep -oE '^ORCA_[A-Z0-9_]+' || true)
O() { env "${UNSET[@]}" orca "$@"; }
jget() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s.slice(s.indexOf("{")));const v=process.argv[1].split(".").reduce((o,k)=>o==null?o:o[k],j);console.log(v??"")})' "$1"; }
step() { printf '\n== %s\n' "$*"; }
fail() { echo "SPIKE FAIL: $*"; exit 1; }

step "repo on $ENV_NAME"
O repo add --environment "$ENV_NAME" --path "$REPO_PATH" --json >"$OUT/00-repo-add.json" 2>&1 || true
REPO_ID=$(O repo list --environment "$ENV_NAME" --json 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const r=(j.result.repos||[]).find(r=>r.path===process.argv[1]);console.log(r?r.id:"")})' "$REPO_PATH")
[ -n "$REPO_ID" ] || fail "repo $REPO_PATH not registered on $ENV_NAME (see $OUT/00-repo-add.json)"
echo "repo id: $REPO_ID"

step "mailbox terminal (the headless coordinator's --from handle)"
O terminal create --environment "$ENV_NAME" --worktree "path:$REPO_PATH" --title spike-kernel-mailbox --json >"$OUT/01-mailbox.json" 2>"$OUT/01-mailbox.stderr" || fail "terminal create"
MB=$(jget result.terminal.handle <"$OUT/01-mailbox.json"); echo "mailbox: $MB"

NAME="spike-hello-$(date +%H%M%S)"
step "worker-start ($AGENT, worktree $NAME)"
O orchestration worker-start --json --environment "$ENV_NAME" --from "$MB" \
  --spec "Spike test: create a file named hello.txt containing the single line: hello. Do nothing else. Then report worker_done." \
  --task-title "spike: hello.txt" --repo "id:$REPO_ID" --worktree new-top-level --name "$NAME" --agent "$AGENT" --setup skip \
  >"$OUT/02-worker-start.json" 2>"$OUT/02-worker-start.stderr"
cat "$OUT/02-worker-start.json"; echo
D=$(jget result.dispatchId <"$OUT/02-worker-start.json"); RUN=$(jget result.runId <"$OUT/02-worker-start.json")
[ -n "$D" ] || fail "no dispatch id"
echo "dispatch: $D  run: $RUN"

step "wait for worker_done (peek; filter by dispatch id)"
DONE=""
deadline=$(( $(date +%s) + WAIT_MS/1000 ))
while [ "$(date +%s)" -lt "$deadline" ]; do
  O orchestration check --json --environment "$ENV_NAME" --terminal "$MB" --run "$RUN" --peek --wait --types worker_done --timeout-ms 60000 >"$OUT/03-check.json" 2>/dev/null
  if grep -q "\"dispatchId\":\"$D\"" "$OUT/03-check.json" && grep -q '"type":"worker_done"' "$OUT/03-check.json"; then DONE=1; break; fi
  grep -q '"type":"escalation"' "$OUT/03-check.json" && echo "(escalation seen — worker probably blocked on login; see $OUT/03-check.json)"
done
cat "$OUT/03-check.json"; echo

step "worker-read"
O orchestration worker-read --json --environment "$ENV_NAME" --dispatch "$D" --limit 50 >"$OUT/04-worker-read.json" 2>"$OUT/04-worker-read.stderr"; READ_RC=$?
head -c 1500 "$OUT/04-worker-read.json"; echo

step "cleanup"
O orchestration worker-stop    --json --environment "$ENV_NAME" --dispatch "$D" >"$OUT/05-stop.json" 2>&1 || true
O orchestration worker-release --json --environment "$ENV_NAME" --dispatch "$D" >"$OUT/06-release.json" 2>&1 || true
O worktree rm --json --environment "$ENV_NAME" --worktree "path:/home/agent/orca/workspaces/$(basename "$REPO_PATH")/$NAME" --force --delete-branch >"$OUT/07-worktree-rm.json" 2>&1 || true
O terminal close --environment "$ENV_NAME" --terminal "$MB" --json >"$OUT/08-mailbox-close.json" 2>&1 || true

echo
[ -n "$DONE" ] || fail "no worker_done for $D within ${WAIT_MS}ms"
[ $READ_RC -eq 0 ] || fail "worker-read failed (see $OUT/04-worker-read.json)"
echo "SPIKE PASS: dispatch=$D run=$RUN raw=$OUT"
