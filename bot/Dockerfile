FROM m.daocloud.io/docker.io/library/node:22-bookworm-slim

ENV TZ=Asia/Shanghai \
    NODE_ENV=production \
    BOT_HOST=0.0.0.0 \
    BOT_PORT=3457 \
    BOT_DB_PATH=/data/inventory.db \
    MONITOR_DATA_PATH=/monitor-data/latest.json

WORKDIR /app

COPY package.json ./
COPY scripts/utils.mjs ./scripts/utils.mjs
COPY bot ./bot

RUN mkdir -p /data /monitor-data

EXPOSE 3457

# 关闭 Node 22 实验性 sqlite 告警输出，保持日志清爽
CMD ["node", "--no-warnings=ExperimentalWarning", "bot/server.mjs"]
