FROM m.daocloud.io/docker.io/library/node:22-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    TZ=Asia/Shanghai \
    DISPLAY=:99 \
    PW_CHROMIUM_PATH=/usr/bin/chromium

# 切换国内清华 Debian 镜像源，极速安装原生 Chromium、Xvfb 与 noVNC
RUN sed -i 's|deb.debian.org|mirrors.tuna.tsinghua.edu.cn|g; s|security.debian.org|mirrors.tuna.tsinghua.edu.cn|g' /etc/apt/sources.list.d/debian.sources \
    && apt-get update && apt-get install -y --no-install-recommends \
      chromium fonts-wqy-zenhei \
      curl git ca-certificates tzdata \
      xvfb fluxbox x11vnc novnc websockify \
    && rm -rf /var/lib/apt/lists/*

# 使用国内 npmmirror 镜像仅安装轻量 playwright-core（跳过额外浏览器下载）
RUN mkdir -p /opt/pw && cd /opt/pw && npm init -y >/dev/null 2>&1 \
    && PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install --registry=https://registry.npmmirror.com --no-audit --no-fund playwright-core

COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh

WORKDIR /app
EXPOSE 3456 6080

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
