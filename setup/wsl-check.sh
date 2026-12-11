#!/usr/bin/env bash
# agent-kernel 阶段 0：WSL 环境检查。全部通过退出码 0，否则退出码 = 失败项数（上限 100）。
#
#   wsl -d Ubuntu-24.04 -u root -- bash setup/wsl-check.sh            # 环境检查
#   wsl -d Ubuntu-24.04 -u root -- bash setup/wsl-check.sh --login    # 另外跑四家 CLI 的无头 "reply OK"
#   wsl -d Ubuntu-24.04 -u root -- bash setup/wsl-check.sh --orca     # 另外检查 orca serve 服务
#
# 需要 root：要用 runuser 以 agent / kernel 身份做权限检查。脚本不读取任何凭证内容。
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=versions.lock
source "$HERE/versions.lock"
cd /

WITH_LOGIN=0; WITH_ORCA=0
for a in "$@"; do case $a in --login) WITH_LOGIN=1;; --orca) WITH_ORCA=1;; *) echo "unknown arg $a" >&2; exit 2;; esac; done

PASS=0; FAIL=0
ok()   { PASS=$((PASS+1)); printf 'PASS  %s\n' "$1"; }
bad()  { FAIL=$((FAIL+1)); printf 'FAIL  %s%s\n' "$1" "${2:+  -- $2}"; }
check() { # name cmd...
  local name=$1; shift
  local out; if out=$("$@" 2>&1); then ok "$name"; else bad "$name" "$(printf '%s' "$out" | tr '\n' ' ' | cut -c1-160)"; fi
}
as() { local u=$1; shift; runuser -u "$u" -- "$@"; }
as_login() { local u=$1; shift; runuser -l "$u" -c "$*"; }

[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 2; }

echo "== system"
check "Ubuntu 24.04"                  grep -q 'VERSION_ID="24.04"' /etc/os-release
check "systemd is PID 1"              test "$(ps -p 1 -o comm=)" = systemd
check "systemd running (not degraded)" bash -c '[ "$(systemctl is-system-running)" = running ]'
check "wsl.conf systemd=true"         grep -qx 'systemd=true' /etc/wsl.conf
check "wsl.conf default user = sc"    grep -qx 'default=sc' /etc/wsl.conf
check "wsl.conf appendWindowsPath=false" grep -qx 'appendWindowsPath=false' /etc/wsl.conf

echo "== toolchain"
check "node major = ${NODE_MAJOR}"    bash -c "node -v | grep -q '^v${NODE_MAJOR}\.'"
check "git >= ${GIT_MIN_VERSION}"     bash -c 'v=$(git --version | awk "{print \$3}"); [ "$(printf "%s\n%s\n" "'"$GIT_MIN_VERSION"'" "$v" | sort -V | head -1)" = "'"$GIT_MIN_VERSION"'" ]'
check "git core.longpaths=true (system)" bash -c '[ "$(git config --system core.longpaths)" = true ]'
check "pnpm = ${PNPM_VERSION}"        bash -c "[ \"\$(pnpm -v)\" = '${PNPM_VERSION}' ]"
check "jq"                            jq --version
check "sqlite3"                       sqlite3 --version
check "gcc / make (build-essential)"  bash -c 'gcc --version >/dev/null && make --version >/dev/null'

echo "== users and directories"
check "user sc exists, uid 1000, in sudo" bash -c '[ "$(id -u sc)" = 1000 ] && id -nG sc | grep -qw sudo'
check "user kernel exists, not in sudo"   bash -c 'id kernel >/dev/null && ! id -nG kernel | grep -qw sudo'
check "user agent exists, not in sudo"    bash -c 'id agent >/dev/null && ! id -nG agent | grep -qw sudo'
check "/srv/kernel kernel:kernel 700"     bash -c '[ "$(stat -c %U:%G:%a /srv/kernel)" = kernel:kernel:700 ]'
check "kernel can write /srv/kernel"      as kernel bash -c 't=/srv/kernel/.wcheck.$$; touch $t && rm $t'
check "agent CANNOT read /srv/kernel"     bash -c '! runuser -u agent -- ls /srv/kernel >/dev/null 2>&1'
check "/home/agent/wt owned by agent"     bash -c '[ "$(stat -c %U /home/agent/wt)" = agent ]'
check "agent can write /home/agent/wt"    as agent bash -c 't=/home/agent/wt/.wcheck.$$; touch $t && rm $t'
check "kernel CANNOT read /home/agent"    bash -c '! runuser -u kernel -- ls /home/agent >/dev/null 2>&1'
check "agent CANNOT read /mnt/c"          bash -c '! runuser -u agent -- ls /mnt/c >/dev/null 2>&1'
check "kernel CANNOT read /mnt/c"         bash -c '! runuser -u kernel -- ls /mnt/c >/dev/null 2>&1'
check "agent linger on (systemd --user survives logout)" bash -c 'loginctl show-user agent -p Linger | grep -qx Linger=yes'
check "agent-env exists, agent:agent 600" bash -c '[ "$(stat -c %U:%G:%a /home/agent/.config/agent-env)" = agent:agent:600 ]'

echo "== AI CLIs (version-locked, run as agent)"
check "claude = ${CLAUDE_CODE_VERSION}" bash -c "runuser -l agent -c 'claude --version' | grep -q '^${CLAUDE_CODE_VERSION} '"
check "codex = ${CODEX_VERSION}"        bash -c "runuser -l agent -c 'codex --version' | grep -qx 'codex-cli ${CODEX_VERSION}'"
check "agy = ${AGY_VERSION}"            bash -c "runuser -l agent -c 'agy --version' | grep -qx '${AGY_VERSION}'"
check "grok = ${GROK_VERSION}"          bash -c "runuser -l agent -c 'grok --version' | grep -q '^grok ${GROK_VERSION} '"
for c in claude codex agy grok; do
  check "$c binary not writable by agent" bash -c "! runuser -u agent -- test -w \"\$(readlink -f /usr/local/bin/$c)\""
done
check "agent env: DISABLE_AUTOUPDATER=1"           bash -c "runuser -l agent -c 'printenv DISABLE_AUTOUPDATER' | grep -qx 1"
check "agent env: AGY_CLI_DISABLE_AUTO_UPDATE=true" bash -c "runuser -l agent -c 'printenv AGY_CLI_DISABLE_AUTO_UPDATE' | grep -qx true"
check "agent env: GROK_DISABLE_AUTOUPDATER=1"      bash -c "runuser -l agent -c 'printenv GROK_DISABLE_AUTOUPDATER' | grep -qx 1"
check "claude managed settings disable updates"    grep -q '"DISABLE_UPDATES": "1"' /etc/claude-code/managed-settings.json
check "claude doctor: auto-updates disabled"       bash -c "cd /home/agent && runuser -l agent -c 'timeout 60 claude doctor 2>&1' | grep -q 'Auto-updates: disabled'"
check "codex check_for_update_on_startup=false"    bash -c 'grep -qx "check_for_update_on_startup = false" /etc/codex/config.toml && grep -qx "check_for_update_on_startup = false" /home/agent/.codex/config.toml'
check "grok [cli] auto_update=false"               grep -qx 'auto_update = false' /home/agent/.grok/config.toml

echo "== Orca runtime"
check "orca-ide = ${ORCA_VERSION}"      bash -c "[ \"\$(orca-ide --version 2>/dev/null)\" = '${ORCA_VERSION}' ]"
if [ $WITH_ORCA = 1 ]; then
  check "orca serve user service active (agent)" bash -c 'runuser -u agent -- env XDG_RUNTIME_DIR=/run/user/$(id -u agent) systemctl --user is-active orca-serve.service'
  check "orca runtime ready + reachable (agent)" bash -c 'runuser -l agent -c "orca-ide status --json" | jq -e ".result.runtime.state == \"ready\" and .result.runtime.reachable == true" >/dev/null'
  check "orca serve listens on 127.0.0.1:6790"   bash -c 'ss -ltn | grep -q "127.0.0.1:6790 "'
fi

if [ $WITH_LOGIN = 1 ]; then
  echo "== headless login checks (as agent, in /home/agent/wt)"
  P='Reply with exactly: OK'
  check "claude -p reply OK" bash -c "runuser -l agent -c 'cd ~/wt && timeout 120 claude -p \"$P\"' | grep -q OK"
  check "codex exec reply OK" bash -c "runuser -l agent -c 'cd ~/wt && timeout 180 codex exec --skip-git-repo-check \"$P\"' | grep -q OK"
  check "agy -p reply OK"     bash -c "runuser -l agent -c 'cd ~/wt && timeout 180 agy -p \"$P\"' | grep -q OK"
  check "grok -p reply OK"    bash -c "runuser -l agent -c 'cd ~/wt && timeout 180 grok -p \"$P\"' | grep -q OK"
fi

echo
echo "summary: ${PASS} passed, ${FAIL} failed"
[ $FAIL -gt 100 ] && FAIL=100
exit $FAIL
