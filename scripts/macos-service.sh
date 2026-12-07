#!/bin/bash
# macOS 的安装包服务入口；launchctl 托管已安装版本，开发目录不参与运行。
set -euo pipefail

if [ "$(uname -s)" != Darwin ]; then
  echo "此脚本仅用于 macOS 的 launchctl 服务。" >&2
  exit 1
fi

RUNTIME_ROOT="${PI_WEB_RUNTIME_ROOT:-$HOME/.local/share/pi-web-runtime}"
SERVICE_LABEL=com.agegr.pi-web
SERVICE_PORT=8081
SERVICE_LOG="$RUNTIME_ROOT/prod.log"
SERVICE_CONFIG="$RUNTIME_ROOT/service.env"
PACKAGE_ROOT=$(cd "$(dirname "$0")/.." && pwd -P)
ACTION="${1:-}"

# 只允许已安装的发布包注册服务。
# 本仓库的 scripts/ 与安装包里的同名文件逐字一致，而 PACKAGE_ROOT 取的是"脚本所在包"：
# 在开发检出里直接执行会把 run.sh 和 launchctl 作业指向开发目录，顶掉正在运行的正式版，
# 而且停旧进程之后才会失败。所以在任何有副作用的动作（含 stop）之前先拒绝。
assert_installed_package() {
  if [ -d "$PACKAGE_ROOT/.git" ] || [ -f "$PACKAGE_ROOT/.git" ]; then
    echo "拒绝在开发检出中注册服务：$PACKAGE_ROOT" >&2
    echo "正式服务只跑安装产物（$RUNTIME_ROOT/current -> releases/<version>）。" >&2
    echo "开发请用 npm run dev；安装请用 npm install 生成的 PATH 里的 pi-web。" >&2
    return 1
  fi
  if [ ! -f "$PACKAGE_ROOT/.next/BUILD_ID" ]; then
    echo "拒绝注册服务：$PACKAGE_ROOT 不是已构建的发布包（缺少 .next/BUILD_ID）。" >&2
    return 1
  fi
}

listener_pids() {
  # FUSE 上 lsof 的退出码可能与输出不一致，以实际 PID 输出判断端口占用。
  lsof -nP -tiTCP:"$SERVICE_PORT" -sTCP:LISTEN 2>/dev/null || true
}

stop_service() {
  if launchctl list "$SERVICE_LABEL" >/dev/null 2>&1; then
    launchctl remove "$SERVICE_LABEL"
  fi
  for ((attempt=0; attempt<30; attempt++)); do
    if ! launchctl list "$SERVICE_LABEL" >/dev/null 2>&1 && [ -z "$(listener_pids)" ]; then
      echo "pi-web 已停止。"
      return 0
    fi
    sleep 1
  done
  echo "作业或 $SERVICE_PORT 端口未释放；未对未知进程执行 kill。请核对：" >&2
  lsof -nP -iTCP:"$SERVICE_PORT" -sTCP:LISTEN >&2 || true
  return 1
}

# start / restart 共用的启动预检：先确认这次真的能启动，再去动正在跑的服务。
# restart 若先 stop 再发现 node 或配置缺失，用户就会失去一个本来健康的实例。
preflight_start() {
  [ -f "$PACKAGE_ROOT/.next/BUILD_ID" ] || { echo "安装包缺少构建产物。" >&2; return 1; }
  [ -f "$SERVICE_CONFIG" ] || { echo "请先创建 ${SERVICE_CONFIG}。" >&2; return 1; }

  # 配置来自用户自己的私有文件；保持登录密码、代理与允许域名在运行时设置。
  set -a
  source "$SERVICE_CONFIG"
  set +a
  [ -n "${PI_WEB_PASSWORD:-}" ] || { echo "service.env 中 PI_WEB_PASSWORD 不能为空。" >&2; return 1; }

  # 找不到 node 也要说清楚：service.env 可以自定义 PATH，所以要在 source 之后再解析；
  # launchctl submit 的作业只有 /usr/bin:/bin:/usr/sbin:/sbin，裸赋值在 `set -e` 下会静默退出 1，
  # 调用方（更新脚本、回滚）只看到"启动失败"却没有任何原因。
  NODE_BINARY=$(command -v node) || {
    echo "PATH 中找不到 node（当前 PATH：${PATH}）。" >&2
    echo "请从带 node 的环境执行，或把 node 所在目录加入 PATH。" >&2
    return 1
  }
}

# 前置条件：调用方（start / restart）已经跑过 preflight_start，配置与 node 都已就绪。
# 这里只做端口、注册和健康检查，不再重新解析配置。
start_service() {
  if launchctl list "$SERVICE_LABEL" >/dev/null 2>&1; then
    echo "pi-web 作业已存在；需要重新加载版本或配置时请使用 restart。" >&2
    return 1
  fi
  if [ -n "$(listener_pids)" ]; then
    echo "$SERVICE_PORT 已被占用；未停止未知进程：" >&2
    lsof -nP -iTCP:"$SERVICE_PORT" -sTCP:LISTEN >&2 || true
    return 1
  fi
  mkdir -p "$RUNTIME_ROOT"
  # prod.log 由 launcher 按天/大小轮转，不再把旧日志固定覆盖为 .1。

  # 固定为本版本的真实安装路径，切换 current 不会改变在运行实例读取的 chunk。
  {
    printf '#!/bin/bash\nset -euo pipefail\n'
    printf 'export PATH=%q\n' "$HOME/.local/bin:$PATH"
    printf 'set -a\nsource %q\nset +a\n' "$SERVICE_CONFIG"
    printf 'export PI_WEB_LOG_FILE=%q\n' "$SERVICE_LOG"
    printf 'cd %q\n' "$PACKAGE_ROOT"
    printf 'exec %q %q -H 0.0.0.0 -p %q --no-open\n' "$NODE_BINARY" "$PACKAGE_ROOT/bin/pi-web.js" "$SERVICE_PORT"
  } > "$RUNTIME_ROOT/run.sh"
  chmod 700 "$RUNTIME_ROOT/run.sh"
  # launcher 接管 stdout/stderr 落盘；launchctl 不持有旧日志 inode，轮转后才能真正释放空间。
  launchctl submit -l "$SERVICE_LABEL" -o /dev/null -e /dev/null -- /bin/bash "$RUNTIME_ROOT/run.sh"

  local service_pid health_host
  health_host="${PI_WEB_ALLOWED_HOSTS:-127.0.0.1}"
  health_host="${health_host%%,*}"
  for ((attempt=0; attempt<30; attempt++)); do
    service_pid=$(listener_pids | head -1)
    if [ -n "$service_pid" ] && curl --noproxy '*' -fsS -m 3 -o /dev/null \
      -H "Host: $health_host" "http://127.0.0.1:$SERVICE_PORT/login"; then
      printf '%s\n' "$service_pid" > "$RUNTIME_ROOT/prod.pid"
      echo "pi-web 已启动，监听 PID：${service_pid}，端口：${SERVICE_PORT}"
      "$NODE_BINARY" -p "require(process.argv[1]).version" "$PACKAGE_ROOT/package.json"
      echo "日志：$SERVICE_LOG"
      return 0
    fi
    sleep 1
  done
  echo "服务健康检查失败，请查看 ${SERVICE_LOG}。" >&2
  tail -n 30 "$SERVICE_LOG" >&2
  return 1
}

case "$ACTION" in
  # 校验必须在 stop 之前：否则 restart 会先停掉正式进程再因为不是发布包而失败。
  # 启动预检（配置、密码、node）同理：精简 PATH 下缺 node 时，重启不能先把健康实例停掉。
  start) assert_installed_package; preflight_start; start_service ;;
  stop) stop_service ;;
  restart) assert_installed_package; preflight_start; stop_service; start_service ;;
  status)
    if launchctl list "$SERVICE_LABEL" >/dev/null 2>&1; then
      echo "launchctl 作业已注册。"
    else
      echo "launchctl 作业未注册。"
    fi
    lsof -nP -iTCP:"$SERVICE_PORT" -sTCP:LISTEN || true
    ;;
  *) echo "用法：bash $0 start|stop|restart|status" >&2; exit 2 ;;
esac
