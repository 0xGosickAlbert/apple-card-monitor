#!/usr/bin/env bash
set -euo pipefail

REPO_SLUG="${GITHUB_REPO:-0xGosickAlbert/apple-card-monitor}"
BRANCH="${GITHUB_BRANCH:-main}"
SYNC_INTERVAL="${SYNC_INTERVAL_SECONDS:-900}"
APP_DIR="/app"

export DISPLAY=:99
export HOST="0.0.0.0"
export PORT="${PORT:-3456}"
export PW_PROFILE_DIR="${PW_PROFILE_DIR:-/data/chrome-profile}"

mkdir -p "$APP_DIR" /data/chrome-profile

# 1. 启动虚拟桌面与 noVNC（供偶发人机验证时浏览器手点过盾）
rm -f /tmp/.X99-lock
Xvfb :99 -screen 0 1366x820x24 -ac +extension GLX +render -noreset >/tmp/xvfb.log 2>&1 &
sleep 1
fluxbox >/tmp/fluxbox.log 2>&1 &
x11vnc -display :99 -forever -shared -nopw -rfbport 5900 -listen 127.0.0.1 >/tmp/x11vnc.log 2>&1 &
websockify --web=/usr/share/novnc/ 6080 127.0.0.1:5900 >/tmp/novnc.log 2>&1 &
echo "[$(date '+%F %T')] noVNC 已就绪: http://<NAS_IP>:6080/vnc.html"

# 2. 等待代理就绪（若配置了 HTTP_PROXY）
if [ -n "${HTTP_PROXY:-}" ]; then
  for i in $(seq 1 15); do
    if curl -sS --max-time 6 -x "$HTTP_PROXY" -o /dev/null https://api.ipify.org 2>/dev/null; then
      echo "[$(date '+%F %T')] 代理连通正常 ($HTTP_PROXY)"
      break
    fi
    echo "[$(date '+%F %T')] 等待代理就绪 ($i/15)..."
    sleep 3
  done
fi

# 3. 首次初始化或同步仓库代码（带 Token 认证，不写入日志）
AUTH_REMOTE="https://github.com/${REPO_SLUG}.git"
if [ -n "${GITHUB_TOKEN:-}" ]; then
  AUTH_REMOTE="https://x-access-token:${GITHUB_TOKEN}@github.com/${REPO_SLUG}.git"
fi

if [ ! -d "$APP_DIR/.git" ]; then
  echo "[$(date '+%F %T')] 首次克隆仓库 ${REPO_SLUG}..."
  git -c http.version=HTTP/1.1 clone --branch "$BRANCH" --single-branch "$AUTH_REMOTE" "$APP_DIR"
else
  git -C "$APP_DIR" remote set-url origin "$AUTH_REMOTE"
fi

cd "$APP_DIR"
git config user.name "${GIT_USER_NAME:-nas-card-monitor}"
git config user.email "${GIT_USER_EMAIL:-nas-monitor@users.noreply.github.com}"
git config http.version HTTP/1.1

# 强制脱离任何遗留 rebase / detached HEAD / 本地脏文件，严格归位到远端最新主分支
sync_to_remote() {
  git rebase --abort >/dev/null 2>&1 || true
  git reset --hard HEAD >/dev/null 2>&1 || true
  git fetch origin "$BRANCH" >/dev/null 2>&1 && git checkout -f -B "$BRANCH" "origin/${BRANCH}" >/dev/null 2>&1
}

sync_to_remote || true

# 4. 启动内网看板 HTTP 服务（:3456）
node scripts/serve.mjs >/tmp/serve.log 2>&1 &
echo "[$(date '+%F %T')] 内网看板已就绪: http://<NAS_IP>:${PORT}"

# 5. 24 小时循环同步（8 大系列浏览器快照 -> 推送 browser-cache.json 触发 GitHub Pages 部署 -> 全站 16 平台聚合）
run_once() {
  echo "[$(date '+%F %T')] === 开始新一轮全 8 系列采集（Apple/PSN/Xbox/Steam/Nintendo/Uber/Roblox/Blizzard） ==="
  sync_to_remote || echo "[$(date '+%F %T')] 警告: 采集前拉取远端失败，暂用本地工作区继续"

  set +e
  node scripts/sync-browser-playwright.mjs --only-cache
  BW_CODE=$?
  set -e
  if [ "$BW_CODE" -eq 2 ]; then
    echo "[$(date '+%F %T')] 部分站点待手动过盾，请访问 http://<NAS_IP>:6080/vnc.html"
  elif [ "$BW_CODE" -ne 0 ]; then
    echo "[$(date '+%F %T')] 浏览器采集返回非零退出码: $BW_CODE（继续执行直连采集）"
  fi

  # 推送浏览器快照（自动触发 GitHub Actions 执行补货提醒并发布 GitHub Pages 公网页面）
  if [ -n "${GITHUB_TOKEN:-}" ]; then
    if ! git diff --quiet docs/data/browser-cache.json; then
      cp docs/data/browser-cache.json /tmp/browser-cache.new.json
      PUSH_OK=0
      for i in 1 2 3; do
        if ! sync_to_remote; then
          echo "[$(date '+%F %T')] 第 $i 次同步远端失败，3秒后重试..."
          sleep 3
          continue
        fi
        cp /tmp/browser-cache.new.json docs/data/browser-cache.json
        if git diff --quiet docs/data/browser-cache.json; then
          echo "[$(date '+%F %T')] 与远端最新 browser-cache.json 一致，无需推送"
          PUSH_OK=2
          break
        fi
        git add docs/data/browser-cache.json
        git commit -m "chore: NAS 定时同步 8 系列 Bitrefill / Kryptomate / Prezzee AU 浏览器快照" >/dev/null 2>&1
        if git push origin "$BRANCH" 2>/tmp/git-push.err; then
          PUSH_OK=1
          break
        fi
        echo "[$(date '+%F %T')] 第 $i 次推送重试: $(sed 's|x-access-token:[^@]*@|x-access-token:***@|g' /tmp/git-push.err | tail -n 1)"
        sleep 3
      done
      rm -f /tmp/browser-cache.new.json /tmp/git-push.err
      if [ "$PUSH_OK" -eq 1 ]; then
        echo "[$(date '+%F %T')] 已推送最新浏览器快照至 GitHub，将自动触发 Pages 公网更新"
      elif [ "$PUSH_OK" -eq 0 ]; then
        echo "[$(date '+%F %T')] 推送失败，下轮继续重试"
      fi
    else
      echo "[$(date '+%F %T')] 浏览器快照无变化，跳过推送"
    fi
  else
    echo "[$(date '+%F %T')] 未配置 GITHUB_TOKEN，跳过推送（仅更新 NAS 内网看板）"
  fi

  # 全站 16 平台聚合（更新 NAS 内网 :3456 最新数据；不提交 latest.json 避免与 GitHub Actions 冲突）
  node scripts/collect.mjs || echo "[$(date '+%F %T')] 直连聚合出现告警，下轮继续"
  echo "[$(date '+%F %T')] === 本轮完成，${SYNC_INTERVAL}s 后执行下轮 ==="
}

while true; do
  run_once || true
  sleep "$SYNC_INTERVAL"
done
