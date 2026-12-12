#!/usr/bin/env bash
# agent-kernel 阶段 0：WSL2 (Ubuntu 24.04) 环境引导脚本。
#
# 以 root 身份在发行版里运行（从 Windows 侧）：
#   wsl -d Ubuntu-24.04 -u root -- bash setup/wsl-bootstrap.sh
# 幂等：可以重复执行；已经是目标状态的步骤会跳过。
# 版本全部来自同目录的 versions.lock。
#
# 不做的事：不登录任何 CLI、不写入任何 token / API key（见 setup/login-guide.md）。
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=versions.lock
source "$HERE/versions.lock"

[ "$(id -u)" -eq 0 ] || { echo "must run as root" >&2; exit 1; }
# 从 Windows 侧调用时 cwd 是 /mnt/c 下的 git worktree（.git 指向 Windows 路径），git 会报错；换到中性目录。
cd /

log()  { printf '\n==> %s\n' "$*"; }
note() { printf '    %s\n' "$*"; }

APT_MIRROR="${APT_MIRROR:-https://mirrors.tuna.tsinghua.edu.cn/ubuntu/}"
OPS_USER="${OPS_USER:-sc}"
OPS_UID=1000          # /mnt/c 以此 uid 挂载（见 wsl.conf），必须是主人日常用户
KERNEL_USER=kernel
AGENT_USER=agent
CLI_ROOT=/opt/ai-cli
ORCA_ROOT=/opt/orca-server
DL_CACHE=/var/cache/agent-kernel
export DEBIAN_FRONTEND=noninteractive
mkdir -p "$DL_CACHE"

# 下载并校验 sha256；已存在且校验通过则不重复下载。
fetch() { # url dest sha256
  local url=$1 dest=$2 sha=$3
  if [ -f "$dest" ] && echo "$sha  $dest" | sha256sum -c --status; then return 0; fi
  curl -fsSL --retry 3 -o "$dest.part" "$url"
  echo "$sha  $dest.part" | sha256sum -c --status || { echo "sha256 mismatch: $url" >&2; rm -f "$dest.part"; exit 1; }
  mv -f "$dest.part" "$dest"
}

write_if_changed() { # dest mode owner  (content on stdin)
  local dest=$1 mode=$2 owner=$3 tmp
  tmp=$(mktemp)
  cat >"$tmp"
  if [ -f "$dest" ] && cmp -s "$tmp" "$dest"; then rm -f "$tmp"; else install -D -m "$mode" "$tmp" "$dest"; rm -f "$tmp"; note "wrote $dest"; fi
  chmod "$mode" "$dest"; chown "$owner" "$dest"
}

# ---------------------------------------------------------------- 1. wsl.conf
log "wsl.conf (systemd, default user, /mnt/c 权限, 不追加 Windows PATH)"
write_if_changed /etc/wsl.conf 644 root:root <<EOF
# managed by agent-kernel/setup/wsl-bootstrap.sh
[boot]
systemd=true

[user]
default=${OPS_USER}

[automount]
# /mnt/c 只对主人用户 (uid ${OPS_UID}) 可见；kernel / agent 用户无法读取 Windows 盘上的凭证。
options="metadata,uid=${OPS_UID},gid=${OPS_UID},umask=077,fmask=077,dmask=077"

[interop]
enabled=true
# 不把 Windows PATH 拼进 Linux PATH，避免误调用 Windows 端的 claude.exe / codex 等。
appendWindowsPath=false
EOF

# ---------------------------------------------------------------- 2. apt 源
log "apt mirror -> $APT_MIRROR (archive.ubuntu.com 在本机网络下不可达)"
SRC=/etc/apt/sources.list.d/ubuntu.sources
if grep -qE 'URIs: http://(archive|security)\.ubuntu\.com' "$SRC" 2>/dev/null; then
  cp -n "$SRC" "$SRC.orig" || true
  sed -i -E "s#^URIs: .*#URIs: ${APT_MIRROR}#" "$SRC"
  note "rewrote $SRC (backup: $SRC.orig)"
fi

# ---------------------------------------------------------------- 3. 基础包
log "base packages"
PKGS=(ca-certificates curl gnupg git jq build-essential sqlite3 unzip zstd xz-utils python3 locales dbus-user-session)
missing=()
for p in "${PKGS[@]}"; do dpkg-query -W -f='${Status}' "$p" 2>/dev/null | grep -q "install ok installed" || missing+=("$p"); done
if [ ${#missing[@]} -gt 0 ]; then
  apt-get update -q
  apt-get install -y -q --no-install-recommends "${missing[@]}"
else
  note "all present"
fi

# ---------------------------------------------------------------- 4. Node 22 (NodeSource)
log "Node.js ${NODE_MAJOR}.x"
if ! node -v 2>/dev/null | grep -q "^v${NODE_MAJOR}\."; then
  install -d -m 0755 /etc/apt/keyrings
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_${NODE_MAJOR}.x nodistro main" >/etc/apt/sources.list.d/nodesource.list
  printf 'Package: nodejs\nPin: origin deb.nodesource.com\nPin-Priority: 600\n' >/etc/apt/preferences.d/nodesource
  apt-get update -q
  apt-get install -y -q nodejs
fi
note "node $(node -v), npm $(npm -v)"

# ---------------------------------------------------------------- 5. pnpm
log "pnpm ${PNPM_VERSION}"
if [ "$(pnpm -v 2>/dev/null || true)" != "$PNPM_VERSION" ]; then
  npm install -g --no-fund --no-audit "pnpm@${PNPM_VERSION}"
fi

# ---------------------------------------------------------------- 6. git
log "git system config"
git config --system core.longpaths true
git config --system init.defaultBranch main
note "git $(git --version | awk '{print $3}')"

# ---------------------------------------------------------------- 7. 用户和目录
log "users: ${OPS_USER} (sudo), ${KERNEL_USER}, ${AGENT_USER}"
if ! id "$OPS_USER" >/dev/null 2>&1; then
  if getent passwd "$OPS_UID" >/dev/null; then echo "uid $OPS_UID already taken by $(getent passwd $OPS_UID | cut -d: -f1)" >&2; exit 1; fi
  useradd -m -u "$OPS_UID" -s /bin/bash -G sudo "$OPS_USER"
  passwd -d "$OPS_USER" >/dev/null   # 无密码；第一次 `sudo` 前由主人用 `passwd` 设密码（见 login-guide.md）
fi
usermod -aG sudo "$OPS_USER"
for u in "$KERNEL_USER" "$AGENT_USER"; do
  id "$u" >/dev/null 2>&1 || useradd -m -s /bin/bash "$u"
  # 两个服务用户不能 sudo
  gpasswd -d "$u" sudo >/dev/null 2>&1 || true
done
chmod 750 "/home/$OPS_USER" "/home/$KERNEL_USER" "/home/$AGENT_USER"

install -d -m 700 -o "$KERNEL_USER" -g "$KERNEL_USER" /srv/kernel
chown "$KERNEL_USER:$KERNEL_USER" /srv/kernel; chmod 700 /srv/kernel
install -d -m 750 -o "$AGENT_USER" -g "$AGENT_USER" "/home/$AGENT_USER/wt"

# 服务用户需要在未登录时也运行 systemd --user（orca serve 服务）
loginctl enable-linger "$AGENT_USER" 2>/dev/null || note "enable-linger 失败（systemd 尚未启用？wsl --shutdown 后重跑）"

# ---------------------------------------------------------------- 8. 关闭自动更新（系统级，agent 无法改写）
log "auto-update off (system-wide)"
write_if_changed /etc/profile.d/ai-cli.sh 644 root:root <<'EOF'
# managed by agent-kernel/setup/wsl-bootstrap.sh — 四家 CLI 版本锁定在 /opt/ai-cli，禁止自更新
export DISABLE_AUTOUPDATER=1
export DISABLE_UPDATES=1
export AGY_CLI_DISABLE_AUTO_UPDATE=true
export GROK_DISABLE_AUTOUPDATER=1
EOF
# 非登录 shell / systemd 也拿得到
for kv in DISABLE_AUTOUPDATER=1 DISABLE_UPDATES=1 AGY_CLI_DISABLE_AUTO_UPDATE=true GROK_DISABLE_AUTOUPDATER=1; do
  grep -qx "$kv" /etc/environment || echo "$kv" >>/etc/environment
done
# Claude Code: managed settings（最高优先级，用户设置不能覆盖）
write_if_changed /etc/claude-code/managed-settings.json 644 root:root <<EOF
{
  "env": {
    "DISABLE_AUTOUPDATER": "1",
    "DISABLE_UPDATES": "1"
  },
  "requiredMinimumVersion": "${CLAUDE_CODE_VERSION}",
  "requiredMaximumVersion": "${CLAUDE_CODE_VERSION}"
}
EOF
# Codex: 系统级 config
write_if_changed /etc/codex/config.toml 644 root:root <<'EOF'
# managed by agent-kernel/setup/wsl-bootstrap.sh
check_for_update_on_startup = false
EOF

# ---------------------------------------------------------------- 9. 四家 CLI（root 拥有，agent 只读可执行）
log "AI CLIs -> ${CLI_ROOT} (root-owned) + /usr/local/bin symlinks"
install -d -m 755 "$CLI_ROOT"

npm_pin() { # pkg version bin prefixdir
  local pkg=$1 ver=$2 bin=$3 prefix=$4 cur=""
  [ -x "$prefix/bin/$bin" ] && cur=$("$prefix/bin/$bin" --version 2>/dev/null | head -1 || true)
  if ! printf '%s' "$cur" | grep -q "$ver"; then
    npm install -g --no-fund --no-audit --prefix "$prefix" "${pkg}@${ver}"
  else
    note "$bin already $ver"
  fi
  ln -sfn "$prefix/bin/$bin" "/usr/local/bin/$bin"
}
npm_pin @anthropic-ai/claude-code "$CLAUDE_CODE_VERSION" claude "$CLI_ROOT/claude"
npm_pin @openai/codex            "$CODEX_VERSION"       codex  "$CLI_ROOT/codex"

# agy：GitHub release 的 linux x64 tarball，sha256 固定在 versions.lock
AGY_DIR="$CLI_ROOT/agy/$AGY_VERSION"
if [ ! -x "$AGY_DIR/agy" ]; then
  fetch "https://github.com/google-antigravity/antigravity-cli/releases/download/${AGY_VERSION}/agy_cli_linux_x64.tar.gz" \
        "$DL_CACHE/agy-${AGY_VERSION}.tar.gz" "$AGY_SHA256_LINUX_X64"
  install -d -m 755 "$AGY_DIR"
  tar -xzf "$DL_CACHE/agy-${AGY_VERSION}.tar.gz" -C "$AGY_DIR" antigravity
  mv -f "$AGY_DIR/antigravity" "$AGY_DIR/agy"; chmod 755 "$AGY_DIR/agy"
fi
ln -sfn "$AGY_DIR/agy" /usr/local/bin/agy

# grok：x.ai 官方 feed 的版本化二进制，sha256 固定在 versions.lock
GROK_DIR="$CLI_ROOT/grok/$GROK_VERSION"
if [ ! -x "$GROK_DIR/grok" ]; then
  install -d -m 755 "$GROK_DIR"
  fetch "https://x.ai/cli/grok-${GROK_VERSION}-linux-x86_64" "$DL_CACHE/grok-${GROK_VERSION}" "$GROK_SHA256_LINUX_X64"
  install -m 755 "$DL_CACHE/grok-${GROK_VERSION}" "$GROK_DIR/grok"
fi
ln -sfn "$GROK_DIR/grok" /usr/local/bin/grok
chown -R root:root "$CLI_ROOT"; chmod -R go-w "$CLI_ROOT"

# ---------------------------------------------------------------- 10. agent 用户的 CLI 配置（不含任何凭证）
log "agent user config"
AH="/home/$AGENT_USER"
as_agent() { runuser -u "$AGENT_USER" -- "$@"; }
as_agent mkdir -p "$AH/.config" "$AH/.claude" "$AH/.codex" "$AH/.grok"
# Claude 凭证（ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN）由主人本人写入；这里只建一个 600 的空文件
if [ ! -f "$AH/.config/agent-env" ]; then
  as_agent bash -c "umask 077; printf '%s\n' '# 由主人本人填写，见 setup/login-guide.md。此文件只允许 agent 读取 (600)。' > '$AH/.config/agent-env'"
fi
chmod 600 "$AH/.config/agent-env"
SRC_LINE='[ -r "$HOME/.config/agent-env" ] && set -a && . "$HOME/.config/agent-env" && set +a  # agent-kernel'
for rc in "$AH/.profile" "$AH/.bashrc"; do
  if ! grep -qF '# agent-kernel' "$rc"; then
    # 放在 .bashrc 顶部（交互判断之前），保证非交互 shell 也能加载
    as_agent bash -c "{ printf '%s\n' '$SRC_LINE'; cat '$rc'; } > '$rc.new' && mv '$rc.new' '$rc'"
  fi
done
[ -f "$AH/.claude/settings.json" ] || as_agent bash -c "printf '%s\n' '{\"env\":{\"DISABLE_AUTOUPDATER\":\"1\",\"DISABLE_UPDATES\":\"1\"}}' > '$AH/.claude/settings.json'"
grep -qs '^check_for_update_on_startup' "$AH/.codex/config.toml" || as_agent bash -c "printf '%s\n' 'check_for_update_on_startup = false' >> '$AH/.codex/config.toml'"
grep -qs '^auto_update' "$AH/.grok/config.toml" || as_agent bash -c "printf '[cli]\nauto_update = false\n' >> '$AH/.grok/config.toml'"

# ---------------------------------------------------------------- 11. Orca 无头运行时（tarball，版本锁定）
log "Orca server ${ORCA_VERSION} -> ${ORCA_ROOT}/${ORCA_VERSION}"
ORCA_DIR="$ORCA_ROOT/$ORCA_VERSION"
if [ ! -x "$ORCA_DIR/bin/orca-ide" ]; then
  fetch "https://github.com/stablyai/orca/releases/download/v${ORCA_VERSION}/orca-server-linux-x64.tar.gz" \
        "$DL_CACHE/orca-server-${ORCA_VERSION}.tar.gz" "$ORCA_SERVER_SHA256_LINUX_X64"
  install -d -m 755 "$ORCA_DIR"
  tar -xzf "$DL_CACHE/orca-server-${ORCA_VERSION}.tar.gz" -C "$ORCA_DIR" --strip-components=1
  chown -R root:root "$ORCA_DIR"
fi
ln -sfn "$ORCA_DIR" "$ORCA_ROOT/current"
ln -sfn "$ORCA_ROOT/current/bin/orca-ide" /usr/local/bin/orca-ide

# orca serve 以 agent 身份作为 systemd user 服务运行（AI CLI 因此跑在 agent 下，用 agent 的登录态）。
# 端口用 6790：Windows 端 Orca 桌面占用 0.0.0.0:6768，WSL 的 localhost 转发若也用 6768 会撞车。
ORCA_PORT="${ORCA_PORT:-6790}"
log "orca serve user service (agent, 127.0.0.1:${ORCA_PORT})"
if [ "$(ps -p 1 -o comm=)" = systemd ]; then
  AUID=$(id -u "$AGENT_USER")
  as_agent mkdir -p "$AH/.config/systemd/user/orca-serve.service.d"
  write_if_changed "$AH/.config/systemd/user/orca-serve.service.d/agent-kernel.conf" 644 "$AGENT_USER:$AGENT_USER" <<'EOF'
# managed by agent-kernel: 版本锁定变量 + 主人填写的 CLI 凭证（KEY=VALUE 格式）
[Service]
EnvironmentFile=/etc/environment
EnvironmentFile=-%h/.config/agent-env
EOF
  write_if_changed "$AH/.config/systemd/user/orca-serve.service.d/agent-kernel-windows-isolation.conf" 644 "$AGENT_USER:$AGENT_USER" <<'EOF'
[Service]
TemporaryFileSystem=/mnt/c:ro,nosuid,nodev,noexec
EOF
  UNIT="$AH/.config/systemd/user/orca-serve.service"
  if ! grep -qs -- "--port ${ORCA_PORT} " "$UNIT" || ! grep -qs "$ORCA_ROOT/current/bin/orca-ide" "$UNIT"; then
    runuser -l "$AGENT_USER" -c "XDG_RUNTIME_DIR=/run/user/$AUID orca-ide serve service install --port $ORCA_PORT --bind 127.0.0.1 --pairing-address 127.0.0.1 --command $ORCA_ROOT/current/bin/orca-ide"
  fi
  runuser -l "$AGENT_USER" -c "XDG_RUNTIME_DIR=/run/user/$AUID systemctl --user daemon-reload && XDG_RUNTIME_DIR=/run/user/$AUID systemctl --user enable --now orca-serve.service" >/dev/null 2>&1 || true
  note "$(runuser -l "$AGENT_USER" -c "XDG_RUNTIME_DIR=/run/user/$AUID orca-ide serve service status" 2>&1 | head -1)"
else
  note "systemd 未运行，跳过（wsl --shutdown 后重跑本脚本）"
fi

log "done. 如果 /etc/wsl.conf 有变化，需要在 Windows 侧执行 wsl --shutdown 再重新进入。"
