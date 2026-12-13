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

### 3. Bitrefill 双账号代理

在控制台「Bitrefill 采购」里分别设置账号 1 和账号 2 的 HTTP(S) CONNECT 代理，保存后点击「检测已保存的出口 IP」。代理输入框留空会保留原值。网页设置写入 SQLite，重启后优先于环境变量 `BITREFILL_PROXY` 和 `BITREFILL_PROXY_2`。

- `采购`、`采购-1` 和 `余额-1` 使用账号 1 的代理，`采购-2` 和 `余额-2` 使用账号 2 的代理。确认付款跟随原账单账号。微信和价格采集的网络配置不变。
- 两条代理应各自绑定固定节点，确保 `api.ipify.org` 和 `api.bitrefill.com` 在同一条线路上走同一个出口。不同端口可能共用一个公网 IP。跨 Docker 网络请使用机器人可达的代理地址和已映射的端口。
- 双账号每次确认付款前会通过两条代理并行请求 `https://api.ipify.org/`，仅检测 IPv4，不发送 Bitrefill 密钥和订单信息。代理缺失、出口相同、检测超时或失败时暂停付款。修复后可在确认码有效期内重试。检测结果只代表探测时的出口，轮换节点或按域名分流时可能与实际付款出口不同。
- 单账号可继续直连。双账号升级前请先备好两个代理，旧的账号 2 留空继承或 `direct` 配置不再适用。

如果使用 Mihomo，可在现有 `config.yaml` 的 `listeners` 中加入以下两项，按实际节点名修改 `proxy`。已有 `listeners` 时只追加列表项。将机器人与代理接入同一专用 Docker 网络，无需把这两个端口映射到宿主机。保留原有采集端口和分流规则。

```yaml
listeners:
  - name: bitrefill-1
    type: http
    listen: 0.0.0.0
    port: 17891
    proxy: "GCP-悉尼-Sydney"
  - name: bitrefill-2
    type: http
    listen: 0.0.0.0
    port: 17892
    proxy: "GCP-新加坡-Singapore"
```

同网段内，若代理服务名为 `mihomo`，两个地址分别为 `http://mihomo:17891`、`http://mihomo:17892`。配置说明见 [Mihomo 官方文档](https://wiki.metacubex.one/config/inbound/listeners/)。

### 4. 账号 2 剩余笔数与官网不一致时

`余额-2` 根据最近 24 小时已交付的订单估算剩余笔数，余额充值也会计入。官网显示的占用可能和订单估算不同。请在对应账号的 [Bitrefill 限额页](https://www.bitrefill.com/account/limits) 查看「单笔购买」的剩余笔数，点击剩余数字查看下次更新时间。请勿使用「消费金额」的更新时间。

店主在授权群 @机器人，或在 NAS 控制台输入 `校正限额-2 剩余笔数 YYYY-MM-DD HH:mm`。日期和时间按北京时间填写，须在未来 24 小时内。上限仍取自后台配置。机器人会在官网读数的基础上扣除录入后新交付的订单，与订单估算取较小值。重复查询不扣次数。英国区专项限额单独计算。

此命令仅保存手动读数，无法自动获取官网变化。到达更新时间后，会显示订单估算并提示复核。可再次录入官网读数，或用 `校正限额-2 清除` 移除当前记录。更换账号凭据后不会沿用其他凭据下的读数。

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

## Bitrefill 个人账号充值二维码（Windows 桥接）

在指定群内由已授权店主发送 `@机器人 账号-1 充值 10` 或 `@机器人 账号-2 充值 10`。必须指定账号，金额支持两位小数。使用对应账号各自的专用 Edge 登录会话，选择 USD 余额与 BNB Smart Chain 上的 USDT。机器人只创建收款单，绝不操作钱包。官网报价须和指定数量一致，否则停止发图。二维码在桥接电脑本地生成，只编码当次官网收款地址。扫码后须自行核对网络、地址和金额，切勿重复转账。

### 首次使用

1. NAS 和 Windows 须使用配套的新版本。在 Windows 桥接目录中，将 `bridge_config.json` 的 `deposit_email` 填为账号 1 的 Bitrefill 登录邮箱，`deposit_email_2` 填为账号 2 的不同邮箱，`bot_name` 填为群内实际机器人昵称。若 Win10 需要走代理或做双账号 IP 隔离，可分别填写 `deposit_proxy` 与 `deposit_proxy_2`（支持 `http://` / `https://` / `socks5://`，例如复用飞牛 Mihomo 独立端口 `http://192.168.31.23:17891` 与 `17892`，两个账号不能填同一个代理）。确保电脑装有 Microsoft Edge 或 Google Chrome（脚本会自动按 Edge → Chrome → Chromium 顺序识别，也可填 `deposit_browser` 指定），微信驱动支持 `SendFiles` 或 `SendImage`。
2. 双击新版 `start_bridge.bat` 会自动安装 `playwright` 和 `qrcode[pil]`；也可以在桥接目录手动安装后，分别执行登录命令：

```powershell
python -m pip install "playwright>=1.51,<2" "qrcode[pil]>=7.4,<9"
python bridge.py --deposit-login 1
python bridge.py --deposit-login 2
```

3. 在弹出的专用浏览器窗口分别登录对应账号（已配 `deposit_proxy` / `deposit_proxy_2` 时会自动走各自独立节点），核对邮箱，再回到终端按回车。登录失效后重复对应账号的登录命令。登录目录为 `%LOCALAPPDATA%\CardBot\bitrefill-1` 和 `%LOCALAPPDATA%\CardBot\bitrefill-2`，不要共享该目录。
4. 启动新版桥接。若 NAS 尚未更新，请勿通过旧启动脚本同步覆盖本地新版。未配置或网页校验失败时，机器人只发错误提示。同一账号的请求之间至少间隔 60 秒。遇到超时先核查官网是否已有账单。

官网操作依赖可见的币种、网络、金额、继续按钮、收款地址、账单号及邮箱。页面改版或信息不完整会中止流程。微信仅支持 Windows 桥接模式，控制台及 WeChatPadPro 不生成付款单。
