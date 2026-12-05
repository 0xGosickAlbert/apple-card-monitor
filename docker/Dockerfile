FROM mcr.microsoft.com/playwright:v1.52.0-noble

ENV DEBIAN_FRONTEND=noninteractive \
    TZ=Asia/Shanghai \
    DISPLAY=:99

RUN apt-get update && apt-get install -y --no-install-recommends \
    curl git ca-certificates tzdata \
    xvfb fluxbox x11vnc novnc websockify \
    && rm -rf /var/lib/apt/lists/*

# 安装与基础镜像浏览器版本严格一致的 playwright-core
RUN mkdir -p /opt/pw && cd /opt/pw && npm init -y >/dev/null 2>&1 \
    && npm install --no-audit --no-fund playwright-core@1.52.0

COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh

WORKDIR /app
EXPOSE 3456 6080

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
