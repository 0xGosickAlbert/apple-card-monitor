# 礼品卡库存 & 监控联动微信机器人（NAS Docker 版）

零外部 npm 依赖（基于 Node.js 22 原生 `node:sqlite` + 原生 `WebSocket` + `http`），直接只读联动现有监控站 `docs/data/latest.json`，用于微信群内随时管理自持礼品卡库存并查询实时成本、售价与真实净利率。

---

## 一、核心功能与群聊指令

### 1. 自持库存管理（分类记账、防重入库、FIFO 原子提取）
- **单张入库**：
  ```text
  入库 苹果 美区 100 XXXX-XXXX-XXXX-0001 成本680 渠道Statero 备注批次1
  ```
- **批量换行入库**（成本可用 `成本680` / `成本$95`，自动按监控站实时汇率双向换算；相同卡密自动去重跳过）：
  ```text
  入库 苹果 荷兰 50 成本405 渠道Bitrefill
  CODE-AAAA-1111
  CODE-BBBB-2222
  CODE-CCCC-3333
  ```
- **查库存**（支持全部、按系列、按国家、按规格）：
  - `库存`
  - `库存 苹果`
  - `库存 苹果 美区`
  - `库存 苹果 美区 100`
- **提取出库**（SQLite 事务先进先出扣减，绝不重发同一张卡；顺带结合监控站参考售价算出本批真实利润）：
  - `提取 苹果 美区 100`
  - `提取 苹果 美区 100 2张 闲鱼单号123456`
- **退回库存**（买家退单或误提取时一键放回）：
  - `退回 #12`（卡片编号）
  - `退回 EX-20261207-163000-ABC`（整批退回）
  - `退回 0001`（卡密后 4~8 位尾号）
- **作废坏卡**：`作废 #12 已失效`
- **出入库流水**：`流水` 或 `流水 20`

### 2. 联动监控站查价 & 利润率测算
算法与监控站网页（[docs/index.html](../docs/index.html)）完全一致：
- **查单规格成本/售价/利润率**（支持 `查价` 前缀或直接发 3 段简写）：
  - `查价 苹果 荷兰 100`
  - `苹果 荷兰 100`
  - `查价 ps 美区 50 1.2`（末尾可临时指定利润系数测试）
  - 回复内容包含：基准成本（USD/CNY）、参考售价、1.6% 平台费、净利润/净利率、全网最低 Top3 站点、≤3 张拆分更省钱方案，以及**自家库存余量 & 按现售价出自持卡的真实利润**。
- **查整国面值速览**：`查价 苹果 荷兰`
- **持久化修改该国利润系数**：`设系数 苹果 荷兰 1.15`（回复默认：`设系数 苹果 荷兰 默认`）
- **锁定基准参考站**：`锁站 苹果 荷兰 statero`（取消锁定：`锁站 苹果 荷兰 自动`）
- **查看当前自定义规则**：`规则`

---

## 二、NAS Docker 部署步骤

### 第 1 步：本地或内网先试跑（无需微信小号）
```bash
npm run bot
```
浏览器打开 `http://127.0.0.1:3457`，可在内网调试台直接模拟群聊指令、批量粘贴入库卡密、查看实时库存汇总。

### 第 2 步：部署个人微信协议端（WeChatPadPro）
1. 在同一台 NAS 上参考 [WeChatPadPro](https://github.com/WeChatPadPro/WeChatPadPro) 部署其 Docker Compose（建议与小号实际常用地保持同一家庭宽带网络，**不要走海外代理**）。
2. 启动后访问 WeChatPadPro 的 Swagger 页面，使用你的 **实名老微信小号** 扫码登录，获取该设备的授权 **`key`**（即 `WECHAT_PAD_KEY`）。

### 第 3 步：拉起 `card-monitor-bot` 容器
参考 [docker/docker-compose.example.yml](../docker/docker-compose.example.yml) 中的 `bot` 服务配置，在 NAS `.env` 中填入：

```env
WECHAT_MODE=ws
WECHAT_PAD_URL=http://<NAS局域网IP>:1238
WECHAT_PAD_KEY=<扫码登录获取的设备Key>
WECHAT_SEND_FORMAT=msg_item
WECHAT_BOT_NAME=小号昵称
BOT_ALLOWED_GROUPS=
```

执行启动：
```bash
docker compose up -d --build bot
```

### 第 4 步：拉入微信群并绑定群白名单
1. 把微信小号拉入你的工作群。
2. 在群里发送一句：`群ID`（或直接打开内网控制台 `http://<NAS_IP>:3457` → 「微信状态 & 群ID」标签页查看）。
3. 复制形如 `12345678900@chatroom` 的群号，填入 `.env` 的 `BOT_ALLOWED_GROUPS=12345678900@chatroom`，执行 `docker compose up -d bot` 重载生效。

---

## 三、数据备份与微信防风控建议

1. **数据库备份**：全部自持卡密、利润系数与出入库流水均保存在 NAS 的 `./bot-data/inventory.db` 单文件内，可直接利用 NAS 定时任务每天冷备此目录到网盘/异地硬盘。`.gitignore` 已屏蔽 `bot-data/`，绝不会推送到 GitHub。
2. **小号安全**：
   - 严禁使用新注册未满半年的号或个人主力大号，务必使用**实名且有正常使用记录的老小号**。
   - **WeChatPadPro 容器不要挂境外代理**（`card-bot` 容器也无需代理），走本地家庭宽带直连，保持 IP 属地与手机扫码地一致。
   - 默认已内置发送限频（`BOT_MIN_SEND_INTERVAL_MS=1200`）、群白名单隔离、重启自动忽略 90 秒前旧消息，避免异常刷屏或重复出卡。
3. **接口格式差异排查**：若你部署的 WeChatPadPro 分支发送接口不是 `MsgItem` 数组格式，可将 `.env` 中的 `WECHAT_SEND_FORMAT` 改为 `flat`（`{ ToUserName, Content }`）或 `camel`（`{ toUserName, content }`），并在内网控制台「微信状态」页实时查看报错信息。
