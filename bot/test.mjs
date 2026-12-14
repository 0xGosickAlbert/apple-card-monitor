import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { REPO_ROOT } from "./config.mjs";
import { InventoryDB, getShanghaiTimeParts } from "./db.mjs";
import { MonitorDataStore } from "./pricing.mjs";
import { CommandEngine, stripAtPrefix } from "./commands.mjs";
import { BitrefillClient, checkProxyExits } from "./bitrefill-client.mjs";
import { BarkMonitor, parseBarkUrl, maskBarkUrl } from "./bark-monitor.mjs";
import { parseWeChatPayload } from "./wechat-adapter.mjs";
import { createBotRuntime } from "./server.mjs";

const MONITOR_DATA_PATH = path.join(REPO_ROOT, "docs", "data", "latest.json");

async function runTests() {
  let passed = 0;
  const test = async (name, fn) => {
    await fn();
    passed++;
    console.log(`  ✅ ${name}`);
  };

  console.log("🧪 开始运行 Apple 礼品卡机器人端到端自测...\n");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "card-bot-test-"));
  const dbPath = path.join(tmpDir, "inventory.db");
  const db = new InventoryDB(dbPath);
  const monitorStore = new MonitorDataStore(MONITOR_DATA_PATH);
  const config = {
    defaultBrand: "apple",
    defaultMarginFactor: 1.17,
    platformFeeRate: 0.016,
    allowedGroups: ["Card 库存管理"],
    allowPrivate: true,
    requireAtInGroup: true,
    wechat: { mode: "off", botName: "小六机器人", botWxid: "wxid_bot_self" },
  };
  const engine = new CommandEngine({ db, monitorStore, config });
  const orderNos = new Set();

  try {
    await test("1. 极简苹果单张入库（AT/IE/GB 免系列名、兼容+与连写、参考图格式、LK+12位唯一单号）", async () => {
      const r1 = await engine.handleMessage({
        text: "@小六机器人\u2005入库 AT 10 AT10-CODE-0001 成本80",
        chatId: "Card 库存管理",
        senderName: "LM",
        isGroup: true,
      });
      assert.match(r1, /----入库成功------/);
      assert.match(r1, /#AT 10 EUR × 1张/);
      assert.match(r1, /--------------------/);
      assert.match(r1, /卡密: AT10-CODE-0001/);
      assert.match(r1, /当前库存: 1张/);
      assert.match(r1, /记录客服: LM/);
      const m1 = r1.match(/订单编号: (LK\d{12})/);
      assert.ok(m1, "应生成 LK + 12位随机数字订单编号");
      orderNos.add(m1[1]);

      // 兼容 + 号分隔与国家面值连写
      const r2 = await engine.handleMessage({
        text: "@小六机器人 入库+IE+20+IE20-CODE-0001",
        chatId: "Card 库存管理",
        senderName: "LM",
        isGroup: true,
      });
      assert.match(r2, /#IE 20 EUR × 1张/);
      const m2 = r2.match(/订单编号: (LK\d{12})/);
      assert.ok(m2 && !orderNos.has(m2[1]), "订单编号不可重复");
      orderNos.add(m2[1]);

      const r3 = await engine.handleMessage({
        text: "@小六机器人 入库 GB20 GB20-CODE-0001",
        chatId: "Card 库存管理",
        senderName: "柯总",
        isGroup: true,
      });
      assert.match(r3, /#GB 20 GBP × 1张/);
      assert.match(r3, /记录客服: 柯总/);
      const m3 = r3.match(/订单编号: (LK\d{12})/);
      assert.ok(m3 && !orderNos.has(m3[1]), "订单编号不可重复");
      orderNos.add(m3[1]);

      // 重复卡密自动拦截且不新增订单号
      const rDup = await engine.handleMessage({
        text: "@小六机器人 入库 AT 10 AT10-CODE-0001",
        chatId: "Card 库存管理",
        senderName: "LM",
        isGroup: true,
      });
      assert.match(rDup, /----入库未新增------/);
      assert.doesNotMatch(rDup, /订单编号: LK/);
    });

    await test("2. 批量换行入库 + 全部库存查询（@机器人 查询）", async () => {
      const rBatch = await engine.handleMessage({
        text: [
          "@小六机器人 入库 AT 10 成本78",
          "AT10-CODE-0002",
          "AT10-CODE-0003",
          "AT10-CODE-0001", // 重复
        ].join("\n"),
        chatId: "Card 库存管理",
        senderName: "LM",
        isGroup: true,
      });
      assert.match(rBatch, /#AT 10 EUR × 2张/);
      assert.match(rBatch, /重复跳过: 1张/);
      assert.match(rBatch, /当前库存: 3张/);

      const qAll = await engine.handleMessage({
        text: "@小六机器人 查询",
        chatId: "Card 库存管理",
        senderName: "LM",
        isGroup: true,
      });
      assert.match(qAll, /----库存查询结果------/);
      assert.match(qAll, /AT \(奥地利\):/);
      assert.match(qAll, /10 EUR × 3张/);
      assert.match(qAll, /IE \(爱尔兰\):/);
      assert.match(qAll, /20 EUR × 1张/);
      assert.match(qAll, /GB \(英国\):/);
      assert.match(qAll, /20 GBP × 1张/);
      assert.match(qAll, /当前库存: 5张/);
      assert.match(qAll, /记录客服: LM/);
    });

    await test("3. 出库 FIFO + 订单编号反查 + 凭 LK 单号退回 + 作废", async () => {
      const ex = await engine.handleMessage({
        text: "@小六机器人 出库 AT 10 2 备注客户A",
        chatId: "Card 库存管理",
        senderName: "柯总",
        isGroup: true,
      });
      assert.match(ex, /----出库成功------/);
      assert.match(ex, /#AT 10 EUR × 2张/);
      assert.match(ex, /1\. AT10-CODE-0001/);
      assert.match(ex, /2\. AT10-CODE-0002/);
      assert.doesNotMatch(ex, /AT10-CODE-0003/);
      assert.match(ex, /当前库存: 1张/);
      assert.match(ex, /记录客服: 柯总/);
      const mEx = ex.match(/订单编号: (LK\d{12})/);
      assert.ok(mEx && !orderNos.has(mEx[1]));
      const exOrderNo = mEx[1];
      orderNos.add(exOrderNo);

      // 超量出库拦截
      const exOver = await engine.handleMessage({
        text: "@小六机器人 出库 AT 10 5",
        chatId: "Card 库存管理",
        senderName: "柯总",
        isGroup: true,
      });
      assert.match(exOver, /----库存不足------/);
      assert.match(exOver, /当前库存: 1张/);

      // 查单 LK...
      const checkOrd = await engine.handleMessage({
        text: `@小六机器人 查单 ${exOrderNo}`,
        chatId: "Card 库存管理",
        senderName: "LM",
        isGroup: true,
      });
      assert.match(checkOrd, /----订单详情------/);
      assert.match(checkOrd, /#出库 · AT 10 EUR × 2张/);
      assert.match(checkOrd, new RegExp(`订单编号: ${exOrderNo}`));

      // 凭 LK 单号退回
      const ret = await engine.handleMessage({
        text: `@小六机器人 退回 ${exOrderNo}`,
        chatId: "Card 库存管理",
        senderName: "LM",
        isGroup: true,
      });
      assert.match(ret, /----退回库存成功------/);
      assert.match(ret, /当前库存: 3张/);
      const mRet = ret.match(/订单编号: (LK\d{12})/);
      assert.ok(mRet && !orderNos.has(mRet[1]));
      orderNos.add(mRet[1]);

      // 作废坏卡
      const v = await engine.handleMessage({
        text: "@小六机器人 作废 AT10-CODE-0003 已自用",
        chatId: "Card 库存管理",
        senderName: "LM",
        isGroup: true,
      });
      assert.match(v, /----卡片已作废------/);
      assert.match(v, /当前库存: 2张/);
    });

    await test("4. 群内必须 @机器人 才触发（防普通闲聊误触）", async () => {
      // 未 @ 机器人，即使发「查询」也必须忽略
      const noAt = await engine.handleMessage({
        text: "查询",
        chatId: "Card 库存管理",
        senderName: "LM",
        isGroup: true,
      });
      assert.equal(noAt, null);

      // 非白名单群即使 @ 也不响应业务指令
      const otherGroup = await engine.handleMessage({
        text: "@小六机器人 查询",
        chatId: "闲聊群",
        senderName: "LM",
        isGroup: true,
      });
      assert.equal(otherGroup, null);

      // 私聊无需 @ 可直接执行
      const dm = await engine.handleMessage({
        text: "查询 AT",
        chatId: "LM",
        senderName: "LM",
        isGroup: false,
      });
      assert.match(dm, /AT \(奥地利\):/);

      const stripped = stripAtPrefix("@小六机器人\u2005出库 GB 20", "小六机器人");
      assert.equal(stripped.mentioned, true);
      assert.equal(stripped.text, "出库 GB 20");
    });

    await test("5. 默认 Apple 联动监控站查价 + 统计指令（按时间/国家/面值）", async () => {
      const qNl = await engine.handleMessage({
        text: "@小六机器人 查价 NL 100",
        chatId: "Card 库存管理",
        senderName: "LM",
        isGroup: true,
      });
      assert.match(qNl, /----查价结果------/);
      assert.match(qNl, /#NL 荷兰 100 EUR/);
      assert.match(qNl, /净利率 12\.93%/);

      // 免前缀极速查价
      const qQuick = await engine.handleMessage({
        text: "@小六机器人 NL 100 1.2",
        chatId: "Card 库存管理",
        senderName: "LM",
        isGroup: true,
      });
      assert.match(qQuick, /系数 1\.2/);

      // 统计（今日 / 本月 / 按国家）
      const stToday = await engine.handleMessage({
        text: "@小六机器人 统计 今日",
        chatId: "Card 库存管理",
        senderName: "LM",
        isGroup: true,
      });
      assert.match(stToday, /----进出库统计------/);
      assert.match(stToday, /AT 10 EUR: 入3 \/ 出2 \/ 余2/);
      assert.match(stToday, /GB 20 GBP: 入1 \/ 出0 \/ 余1/);

      const stCountry = await engine.handleMessage({
        text: "@小六机器人 统计 今日 AT 10",
        chatId: "Card 库存管理",
        senderName: "LM",
        isGroup: true,
      });
      assert.match(stCountry, /AT 10 EUR/);
      assert.doesNotMatch(stCountry, /GB 20/);
    });

    await test("6. NAS 本地 CSV 台账落盘核验（order_book / stock_ledger / daily / stats_summary）", async () => {
      const logsDir = path.join(tmpDir, "logs");
      const today = getShanghaiTimeParts().date;
      const orderCsv = fs.readFileSync(path.join(logsDir, "order_book.csv"), "utf8");
      const ledgerCsv = fs.readFileSync(path.join(logsDir, "stock_ledger.csv"), "utf8");
      const dailyCsv = fs.readFileSync(path.join(logsDir, "daily", `${today}.csv`), "utf8");
      const statsCsv = fs.readFileSync(path.join(logsDir, "stats_summary.csv"), "utf8");

      assert.ok(orderCsv.startsWith("\uFEFF"), "CSV 应带 UTF-8 BOM 防 Excel 乱码");
      assert.match(orderCsv, /订单编号/);
      assert.match(orderCsv, /LK\d{12}/);
      assert.match(ledgerCsv, /AT,10,EUR/);
      assert.match(dailyCsv, /GB,20,GBP/);
      assert.match(statsCsv, /月份,系列,国家,面值,货币,入库张数,出库张数/);
      assert.match(statsCsv, /,apple,AT,10,EUR,3,2,2,1,2,/);
    });

    await test("7. 订单号批量唯一性压测（连续生成 200 个无碰撞且符合 LK+12位）", async () => {
      const set = new Set();
      for (let i = 0; i < 200; i++) {
        const no = db.generateOrderNo();
        assert.match(no, /^LK\d{12}$/);
        assert.ok(!set.has(no));
        set.add(no);
      }
    });

    await test("8. WeChatPadPro 报文解包向后兼容", async () => {
      const pascal = parseWeChatPayload(
        {
          Wxid: "wxid_bot_self",
          TypeName: "AddMsg",
          Data: {
            NewMsgId: 1001,
            MsgType: 1,
            CreateTime: Math.floor(Date.now() / 1000),
            FromUserName: { string: "12345@chatroom" },
            ToUserName: { string: "wxid_bot_self" },
            Content: { string: "wxid_alice:\n@小六机器人 查询" },
          },
        },
        "wxid_bot_self"
      );
      assert.equal(pascal.length, 1);
      assert.equal(pascal[0].text, "@小六机器人 查询");
    });

    await test("双代理校验、不可用时禁止直连、检测请求隔离 API 密钥", async () => {
      const p1 = "http://first:7890";
      const p2 = "https://second:7891";
      for (const invalid of ["", "direct", "socks5://proxy:7890", "http://FIRST:7890/"]) {
        await assert.rejects(checkProxyExits(p1, invalid), /代理/);
      }
      const probe = async (req) => {
        assert.equal(req.url, "https://api.ipify.org/");
        assert.equal(req.headers, undefined);
        assert.equal(req.body, undefined);
        return { status: 200, text: req.proxyUrl === p1 ? "192.0.2.1" : "192.0.2.2" };
      };
      assert.deepEqual(await checkProxyExits(p1, p2, probe), ["192.0.2.1", "192.0.2.2"]);
      await assert.rejects(checkProxyExits(p1, p2, async () => ({ status: 200, text: "bad" })), /检测失败/);
      await assert.rejects(checkProxyExits(p1, p2, async () => { throw Error("offline"); }), /检测失败/);
      const client = new BitrefillClient({ apiKey: "fake", apiKey2: "fake2", apiBase: "https://mock.invalid" });
      await assert.rejects(client.payInvoice("dummy"), { errorCode: "proxy_required" });
    });

    await test("9. HTTP 服务、Win10 桥接转发、统计导出与控制台前端脚本语法校验", async () => {
      const runtimeDbPath = path.join(tmpDir, "http_test.db");
      const runtime = await createBotRuntime({
        BOT_PORT: "0",
        BOT_HOST: "127.0.0.1",
        BOT_DB_PATH: runtimeDbPath,
        MONITOR_DATA_PATH: MONITOR_DATA_PATH,
        WECHAT_MODE: "off",
        BOT_CONSOLE_TOKEN: "",
        BOT_REQUIRE_AT_IN_GROUP: "true",
      });
      await runtime.start();
      try {
        const addr = runtime.server.address();
        const base = `http://127.0.0.1:${addr.port}`;

        // 1) 控制台页面与内联脚本语法检查
        const pageRes = await fetch(`${base}/`);
        assert.equal(pageRes.status, 200);
        const html = await pageRes.text();
        assert.match(html, /Win10 微信桥接/);
        const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
        assert.ok(scriptMatch, "控制台页面应包含内联 script");
        new Function(scriptMatch[1]);

        // 2) Win10 桥接心跳
        const hb = await fetch(`${base}/api/bridge/heartbeat`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            botName: "小六机器人",
            listenChats: ["Card 库存管理"],
            libName: "wxauto4",
            hostName: "WIN10-VM",
          }),
        }).then((r) => r.json());
        assert.equal(hb.ok, true);

        const health = await fetch(`${base}/health`).then((r) => r.json());
        assert.equal(health.bridgeOnline, true);

        // 3) 桥接消息转发（不 @ 忽略；@机器人 入库+出库+统计正常回复）
        const ignoreResp = await fetch(`${base}/api/bridge/message`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chatId: "Card 库存管理",
            senderName: "LM",
            text: "今天天气不错",
            isGroup: true,
          }),
        }).then((r) => r.json());
        assert.equal(ignoreResp.reply, null);

        const inResp = await fetch(`${base}/api/bridge/message`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chatId: "Card 库存管理",
            senderName: "LM",
            text: "@小六机器人 入库 AT 10 TEST-BRIDGE-01",
            isGroup: true,
          }),
        }).then((r) => r.json());
        assert.match(inResp.reply, /----入库成功------/);
        assert.match(inResp.reply, /订单编号: LK\d{12}/);

        // 4) 统计 API 与 CSV 导出接口
        const statsResp = await fetch(`${base}/api/stats?range=today`).then((r) => r.json());
        assert.equal(statsResp.ok, true);
        assert.equal(statsResp.stats.totals.inCount, 1);
        assert.equal(statsResp.orders.length, 1);

        const csvResp = await fetch(`${base}/api/export/order_book`);
        assert.equal(csvResp.status, 200);
        const csvText = await csvResp.text();
        assert.match(csvText, /LK\d{12}/);

        // 5) 下载 Win10 桥接脚本（自动注入当前地址）
        const batText = await fetch(`${base}/api/bridge/download/start_bridge.bat`).then((r) =>
          r.text()
        );
        assert.match(batText, new RegExp(`127\\.0\\.0\\.1:${addr.port}`));
        const pyText = await fetch(`${base}/api/bridge/download/bridge.py`).then((r) => r.text());
        assert.match(pyText, /WinWeChatBridge/);

        // 6) Bitrefill 采购 CSV 导出、采购列表与后台免 .env 热配置、待办 API 校验
        const bfCsvResp = await fetch(`${base}/api/export/bitrefill`);
        assert.equal(bfCsvResp.status, 200);
        const bfCsvText = await bfCsvResp.text();
        assert.match(bfCsvText, /采购时间\(北京时间\),日期,国家,系列,商品名,面值,面值币种,兑换码/);

        const bfCfgSave = await fetch(`${base}/api/bitrefill/config`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            apiKey: "test_hot_reload_key_123456",
            proxy: "http://mihomo:7890",
            apiKey2: "second_dummy_key",
            proxy2: "http://name:mock-pwd@second:7891",
            buyAdmins: "Guldan-Warlock",
            buyAllowedGroups: "Card库存管理",
            maxQty: 3,
            maxAmountUsd: 150,
            buyGroupOnly: true,
          }),
        }).then((r) => r.json());
        assert.equal(bfCfgSave.ok, true);
        assert.equal(bfCfgSave.config.configured, true);
        assert.equal(bfCfgSave.config.proxy, "http://mihomo:7890");
        assert.deepEqual(bfCfgSave.config.buyAdmins, ["Guldan-Warlock"]);
        assert.equal(bfCfgSave.config.proxy2, "http://second:7891");
        assert.ok(!JSON.stringify(bfCfgSave).includes("mock-pwd"));
        assert.equal(runtime.engine.bitrefillClients[1].proxy, "http://mihomo:7890");
        assert.equal(runtime.engine.bitrefillClients[2].proxy, "http://name:mock-pwd@second:7891");
        const rejected = await fetch(base + "/api/bitrefill/config", {
          method: "POST", body: JSON.stringify({ apiKey: "bad", proxy2: "http://MIHOMO:7890/" }),
        });
        assert.equal(rejected.status, 400);
        assert.equal(runtime.engine.bitrefillClients[1].apiKey, "test_hot_reload_key_123456");
        assert.equal(runtime.engine.bitrefillClients[2].proxy, "http://name:mock-pwd@second:7891");

        const bfOrdersResp = await fetch(`${base}/api/bitrefill/orders`).then((r) => r.json());
        assert.equal(bfOrdersResp.ok, true);
        assert.ok(Array.isArray(bfOrdersResp.records));

        const todoAddApi = await fetch(`${base}/api/todos`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "add", content: "后台测试待办" }),
        }).then((r) => r.json());
        assert.equal(todoAddApi.ok, true);
        assert.equal(todoAddApi.todos.length, 1);

        const todoDoneApi = await fetch(`${base}/api/todos`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "complete", id: todoAddApi.todo.id }),
        }).then((r) => r.json());
        assert.equal(todoDoneApi.ok, true);
        assert.equal(todoDoneApi.todos.length, 0);
      } finally {
        await runtime.stop();
      }
      const restored = await createBotRuntime({
        BOT_DB_PATH: runtimeDbPath, BARK_ENABLED: "false", WECHAT_MODE: "off",
        BITREFILL_PROXY: "http://old:1234", BITREFILL_PROXY_2: "",
      });
      try {
        assert.equal(restored.engine.bitrefillClients[1].proxy, "http://mihomo:7890");
        assert.equal(restored.engine.bitrefillClients[2].proxy, "http://name:mock-pwd@second:7891");
      } finally {
        restored.db.close();
      }
    });

    await test("10. Bitrefill 采购三重安全门禁（指定群 + 必@ + 仅限店主本人）", async () => {
      let payCount = 0;
      let invSeq = 0;
      const mockBf = {
        isConfigured: () => true,
        getAuthMode: () => "personal_bearer",
        getBalance: async () => ({ balance: 250, currency: "USD" }),
        resolveProduct: async ({ country, isTest }) => ({
          id: isTest ? "test-gift-card-code" : `apple-${country.toLowerCase()}`,
          name: isTest ? "Test Gift Card Code" : `Apple ${country}`,
          country: isTest ? "TEST" : country,
          currency: isTest ? "USD" : "EUR",
          inStock: true,
          packages: [{ id: `pkg<&>10`, value: "10" }, { id: `pkg<&>20`, value: "20" }],
          range: null,
        }),
        matchDenomination: (prod, fv) => ({
          mode: "package",
          packageId: `${prod.id}<&>${fv}`,
          value: fv,
        }),
        createInvoice: async ({ quantity }) => {
          invSeq++;
          return {
            id: `inv_mock_${invSeq}`,
            status: "unpaid",
            payment: { method: "balance", price: 11.2 * quantity, currency: "USD" },
            orders: Array.from({ length: quantity }, (_, i) => ({
              id: `ord_mock_${invSeq}_${i + 1}`,
              status: "created",
            })),
          };
        },
        payInvoice: async () => {
          payCount++;
          return { status: "complete" };
        },
        waitAndFetchOrders: async (invoiceId) => ({
          invoice: { id: invoiceId, status: "complete" },
          cards: [
            {
              orderId: `ord_${invoiceId}_1`,
              status: "delivered",
              code: `BF-CODE-${invoiceId.toUpperCase()}`,
              link: "",
              pin: "",
              instructions: "",
              error: "",
            },
          ],
        }),
      };

      // A. 未绑定店主白名单时，群内 @机器人 触发采购必须拒绝并回显发信人标识
      const noAdminEngine = new CommandEngine({
        db,
        monitorStore,
        bitrefillClient: mockBf,
        config: {
          ...config,
          requireAtInGroup: false, // 即使全局不要求 @，采购指令仍必须 @
          bitrefill: {
            buyAdmins: [],
            buyAllowedGroups: ["Card 库存管理"],
            buyGroupOnly: true,
            maxQty: 5,
            maxAmountUsd: 200,
            confirmTtlSec: 180,
          },
        },
      });
      const rNoAdmin = await noAdminEngine.handleMessage({
        text: "@小六机器人 采购 AT 10",
        chatId: "Card 库存管理",
        senderName: "店主本人",
        isGroup: true,
      });
      assert.match(rNoAdmin, /----采购权限未绑定------/);
      assert.match(rNoAdmin, /BITREFILL_BUY_ADMINS=店主本人/);

      // B. 绑定店主白名单后，校验各项隔离规则
      const buyEngine = new CommandEngine({
        db,
        monitorStore,
        bitrefillClient: mockBf,
        config: {
          ...config,
          requireAtInGroup: false,
          bitrefill: {
            buyAdmins: ["店主本人", "wxid_owner"],
            buyAllowedGroups: ["Card 库存管理"],
            buyGroupOnly: true,
            maxQty: 3,
            maxAmountUsd: 50,
            confirmTtlSec: 180,
          },
        },
      });

      // 1) 群内未 @机器人 -> 静默忽略
      const rNoAt = await buyEngine.handleMessage({
        text: "采购 AT 10",
        chatId: "Card 库存管理",
        senderName: "店主本人",
        isGroup: true,
      });
      assert.equal(rNoAt, null);

      // 2) 非采购授权群 -> 静默忽略
      const rWrongGroup = await buyEngine.handleMessage({
        text: "@小六机器人 采购 AT 10",
        chatId: "其他工作群",
        senderName: "店主本人",
        isGroup: true,
      });
      assert.equal(rWrongGroup, null);

      // 3) 私聊 -> 拦截（仅限指定工作群）
      const rPrivate = await buyEngine.handleMessage({
        text: "采购 AT 10",
        chatId: "店主本人",
        senderName: "店主本人",
        isGroup: false,
      });
      assert.match(rPrivate, /----采购入口限制------/);

      // 4) 同群其他成员 @机器人 -> 明确拒绝
      const rOtherMember = await buyEngine.handleMessage({
        text: "@小六机器人 采购 AT 10",
        chatId: "Card 库存管理",
        senderName: "客服小张",
        isGroup: true,
      });
      assert.match(rOtherMember, /----无采购权限------/);

      // 5) 店主本人在指定群 @机器人 查余额 -> 正常放行
      const rBal = await buyEngine.handleMessage({
        text: "@小六机器人 余额",
        chatId: "Card 库存管理",
        senderName: "店主本人",
        isGroup: true,
      });
      assert.match(rBal, /----Bitrefill 账户余额------/);
      assert.match(rBal, /250\.00 USD/);

      // 6) 超单笔张数上限 -> 拦截
      const rOverQty = await buyEngine.handleMessage({
        text: "@小六机器人 采购 AT 10 5张",
        chatId: "Card 库存管理",
        senderName: "店主本人",
        isGroup: true,
      });
      assert.match(rOverQty, /----超过单笔张数上限------/);
      assert.equal(payCount, 0);
    });

    await test("11. Bitrefill 两步采购闭环（默认直发不入库 / 可选入库 / 防双扣 / 取消 / CSV台账）", async () => {
      let payCount = 0;
      let invSeq = 100;
      const mockBf = {
        isConfigured: () => true,
        getAuthMode: () => "personal_bearer",
        getBalance: async () => ({ balance: 300, currency: "USD" }),
        resolveProduct: async ({ country, isTest }) => ({
          id: isTest ? "test-gift-card-code" : `apple-${country.toLowerCase()}`,
          name: isTest ? "Test Gift Card Code" : `Apple ${country}`,
          country: isTest ? "TEST" : country,
          currency: isTest ? "USD" : "EUR",
          inStock: true,
          packages: [{ id: `pkg<&>10`, value: "10" }, { id: `pkg<&>20`, value: "20" }],
          range: null,
        }),
        matchDenomination: (prod, fv) => ({
          mode: "package",
          packageId: `${prod.id}<&>${fv}`,
          value: fv,
        }),
        createInvoice: async ({ quantity }) => {
          invSeq++;
          return {
            id: `inv_flow_${invSeq}`,
            status: "unpaid",
            payment: { method: "balance", price: 11.5 * quantity, currency: "USD" },
            orders: [{ id: `ord_flow_${invSeq}`, status: "created" }],
          };
        },
        payInvoice: async () => {
          payCount++;
          return { status: "complete" };
        },
        waitAndFetchOrders: async (invoiceId) => ({
          invoice: { id: invoiceId, status: "complete" },
          cards: [
            {
              orderId: `ord_${invoiceId}`,
              status: "delivered",
              code: `DIRECT-CODE-${invoiceId}`,
              link: "",
              pin: "",
              instructions: "",
              error: "",
            },
          ],
        }),
      };

      const buyEngine = new CommandEngine({
        db,
        monitorStore,
        bitrefillClient: mockBf,
        config: {
          ...config,
          bitrefill: {
            buyAdmins: ["店主本人"],
            buyAllowedGroups: ["Card 库存管理"],
            buyGroupOnly: true,
            maxQty: 5,
            maxAmountUsd: 200,
            confirmTtlSec: 180,
          },
        },
      });

      const beforeAtStock = db.getSkuStats("apple", "AT", 10).count;

      // 1) 默认直发模式：采购 AT 10
      const rPrep = await buyEngine.handleMessage({
        text: "@小六机器人 采购 AT 10",
        chatId: "Card 库存管理",
        senderName: "店主本人",
        isGroup: true,
      });
      assert.match(rPrep, /----Bitrefill 采购确认单------/);
      assert.match(rPrep, /默认直发\(不入库\)/);
      const codeMatch = rPrep.match(/确认 (\d{4,6})/);
      assert.ok(codeMatch, "应生成 4~6 位确认码");
      const code1 = codeMatch[1];
      assert.equal(payCount, 0, "预下单阶段绝对不可扣款");

      // 非店主尝试替店主确认 -> 拦截
      const rHijack = await buyEngine.handleMessage({
        text: `@小六机器人 确认 ${code1}`,
        chatId: "Card 库存管理",
        senderName: "客服小张",
        isGroup: true,
      });
      assert.match(rHijack, /----无采购权限------/);
      assert.equal(payCount, 0);

      // 店主确认 -> 扣款出卡（默认直发，不增加库存）
      const rDone = await buyEngine.handleMessage({
        text: `@小六机器人 确认 ${code1}`,
        chatId: "Card 库存管理",
        senderName: "店主本人",
        isGroup: true,
      });
      assert.match(rDone, /----Bitrefill 采购成功------/);
      assert.match(rDone, /卡密: DIRECT-CODE-inv_flow_101/);
      assert.match(rDone, /直发\(未入库,已记采购台账\)/);
      assert.equal(payCount, 1);
      assert.equal(db.getSkuStats("apple", "AT", 10).count, beforeAtStock, "默认直发不应写入在库库存");

      // 重复确认同一确认码 -> 幂等拦截，绝不二次扣款
      const rDupPay = await buyEngine.handleMessage({
        text: `@小六机器人 确认 ${code1}`,
        chatId: "Card 库存管理",
        senderName: "店主本人",
        isGroup: true,
      });
      assert.match(rDupPay, /----不可重复确认------/);
      assert.equal(payCount, 1);

      // 2) 可选加「入库」参数 -> 买完自动入库
      const rPrepIn = await buyEngine.handleMessage({
        text: "@小六机器人 买 AT 10 入库",
        chatId: "Card 库存管理",
        senderName: "店主本人",
        isGroup: true,
      });
      assert.match(rPrepIn, /买后自动入库/);
      const code2 = rPrepIn.match(/确认 (\d{4,6})/)[1];
      const rDoneIn = await buyEngine.handleMessage({
        text: `@小六机器人 确认 ${code2}`,
        chatId: "Card 库存管理",
        senderName: "店主本人",
        isGroup: true,
      });
      assert.match(rDoneIn, /已自动入库 \(LK\d{12}\)/);
      assert.equal(db.getSkuStats("apple", "AT", 10).count, beforeAtStock + 1);

      // 3) 取消预下单
      const rPrepCancel = await buyEngine.handleMessage({
        text: "@小六机器人 采购 测试 10",
        chatId: "Card 库存管理",
        senderName: "店主本人",
        isGroup: true,
      });
      assert.match(rPrepCancel, /----Bitrefill 测试预下单------/);
      const code3 = rPrepCancel.match(/确认 (\d{4,6})/)[1];
      const rCancel = await buyEngine.handleMessage({
        text: `@小六机器人 取消 ${code3}`,
        chatId: "Card 库存管理",
        senderName: "店主本人",
        isGroup: true,
      });
      assert.match(rCancel, /----已取消采购预下单------/);

      // 4) 查买指令与本地采购 CSV 落盘校验
      const rQuery = await buyEngine.handleMessage({
        text: `@小六机器人 查买 ${code1}`,
        chatId: "Card 库存管理",
        senderName: "店主本人",
        isGroup: true,
      });
      assert.match(rQuery, /DIRECT-CODE-inv_flow_101/);

      const bfCsv = fs.readFileSync(path.join(tmpDir, "logs", "bitrefill_purchases.csv"), "utf8");
      assert.ok(bfCsv.startsWith("\uFEFF"));
      assert.match(bfCsv, /采购时间\(北京时间\),日期,国家,系列,商品名,面值,面值币种,兑换码/);
      assert.match(bfCsv, /DIRECT-CODE-inv_flow_101/);
      assert.match(bfCsv, /默认直发/);
      assert.match(bfCsv, /采购并入库/);

      const flatRecords = db.listBitrefillCodeRecords({ limit: 20 });
      assert.ok(flatRecords.some((r) => r.code === "DIRECT-CODE-inv_flow_101" && r.country === "AT"));
    });

    await test("12. 待办事项提醒（@机器人 代办 / 完成代办 / 清代办 + 全指令回复尾部展示）", async () => {
      // 1) 初始无待办时，任意回复尾部必须显示「待办事项: 无」
      const rEmpty = await engine.handleMessage({
        text: "@小六机器人 查询",
        chatId: "Card 库存管理",
        senderName: "Guldan-Warlock",
        isGroup: true,
      });
      assert.match(rEmpty, /待办事项: 无$/);

      // 2) 添加第一条待办（支持标准写法与中文事项）
      const rAdd1 = await engine.handleMessage({
        text: "@小六机器人 代办 晚上给买家补发AT20",
        chatId: "Card 库存管理",
        senderName: "Guldan-Warlock",
        isGroup: true,
      });
      assert.match(rAdd1, /----已添加待办------/);
      assert.match(rAdd1, /待办事项:\n1\. \[#\d+\] 晚上给买家补发AT20$/);

      // 3) 添加第二条待办（兼容连写「代办给Bitrefill充余额」）
      const rAdd2 = await engine.handleMessage({
        text: "@小六机器人 代办给Bitrefill充余额",
        chatId: "Card 库存管理",
        senderName: "Guldan-Warlock",
        isGroup: true,
      });
      assert.match(rAdd2, /----已添加待办------/);

      // 4) 回复任意其他指令（如查价/帮助）时，尾部自动附带全部未完成待办
      const rOther = await engine.handleMessage({
        text: "@小六机器人 帮助",
        chatId: "Card 库存管理",
        senderName: "Guldan-Warlock",
        isGroup: true,
      });
      assert.match(rOther, /1\. \[#1\] 晚上给买家补发AT20/);
      assert.match(rOther, /2\. \[#2\] 给Bitrefill充余额/);

      // 5) 群内未 @机器人 普通闲聊依然静默返回 null，绝不误发待办
      const rIdle = await engine.handleMessage({
        text: "收到",
        chatId: "Card 库存管理",
        senderName: "Guldan-Warlock",
        isGroup: true,
      });
      assert.equal(rIdle, null);

      // 6) 完成第一条待办 -> 尾部仅剩第 2 条
      const rDone1 = await engine.handleMessage({
        text: "@小六机器人 完成代办 1",
        chatId: "Card 库存管理",
        senderName: "Guldan-Warlock",
        isGroup: true,
      });
      assert.match(rDone1, /----待办已完成------/);
      assert.doesNotMatch(rDone1, /1\. \[#1\] 晚上给买家补发AT20/);
      assert.match(rDone1, /1\. \[#2\] 给Bitrefill充余额$/);

      // 7) 清空剩余待办 -> 尾部恢复「待办事项: 无」
      const rClr = await engine.handleMessage({
        text: "@小六机器人 清代办",
        chatId: "Card 库存管理",
        senderName: "Guldan-Warlock",
        isGroup: true,
      });
      assert.match(rClr, /----待办已清空------/);
      assert.match(rClr, /待办事项: 无$/);
    });

    await test("13. 极速响应优化验证（payInvoice 直通零额外轮询 + 多卡并发拉取）", async () => {
      const { BitrefillClient } = await import("./bitrefill-client.mjs");
      let getInvoiceCalls = 0;
      const orderCalls = [];
      const bf = new BitrefillClient({ apiKey: "dummy_test_key" });
      bf.getInvoice = async () => {
        getInvoiceCalls++;
        return { id: "inv_fast", status: "complete", orders: [] };
      };
      bf.getOrder = async (oid) => {
        orderCalls.push(oid);
        await new Promise((r) => setTimeout(r, 80));
        return {
          id: oid,
          status: "delivered",
          redemption_info: { code: `FAST-${oid}` },
        };
      };

      const t0 = Date.now();
      const res = await bf.waitAndFetchOrders("inv_fast", {
        initialInvoice: {
          id: "inv_fast",
          status: "complete",
          orders: [{ id: "o1", status: "delivered" }, { id: "o2", status: "delivered" }, { id: "o3", status: "delivered" }],
        },
      });
      const elapsed = Date.now() - t0;
      assert.equal(getInvoiceCalls, 0, "payInvoice 返回终态时不应再额外请求 GET /invoices/{id}");
      assert.equal(orderCalls.length, 3);
      assert.equal(res.cards.length, 3);
      assert.ok(elapsed < 220, `3 张卡应并发拉取（实际耗时 ${elapsed}ms）`);
    });

    await test("14. 多币种余额最小单位换算（美分/欧分/聪）+ 账单 price_usd 解析", async () => {
      const { BitrefillClient, extractInvoicePayment } = await import("./bitrefill-client.mjs");
      const bf = new BitrefillClient({ apiKey: "dummy_test_key" });
      bf._request = async () => ({
        data: {
          balance: 10000,
          currency: "USD",
          decimals: 2,
          balances: [
            { currency: "BTC", balance: 150000, primary: false },
            { currency: "EUR", balance: 1250, primary: false },
            { currency: "USD", balance: 10000, primary: true },
          ],
        },
      });

      const bal = await bf.getBalance();
      assert.equal(bal.currency, "USD");
      assert.equal(bal.balance, 100);
      assert.equal(bal.primaryCurrency, "USD");
      assert.equal(bal.otherBalances.length, 2);
      const eurSub = bal.otherBalances.find((x) => x.currency === "EUR");
      const btcSub = bal.otherBalances.find((x) => x.currency === "BTC");
      assert.equal(eurSub.balance, 12.5);
      assert.equal(btcSub.balance, 0.0015);

      // 优先取 price_usd 避免把 BTC 聪整数 21857 错当金额
      const p1 = extractInvoicePayment({
        payment: { currency: "BTC", price: 21857, amount: "0.00021857", decimals: 8, price_usd: 10.5 },
      });
      assert.equal(p1.currency, "USD");
      assert.equal(p1.price, 10.5);

      // 无 price_usd 时正确取 BTC 可读小数
      const p2 = extractInvoicePayment({
        payment: { currency: "BTC", price: 21857, decimals: 8 },
      });
      assert.equal(p2.currency, "BTC");
      assert.ok(Math.abs(p2.price - 0.00021857) < 1e-10);
    });

    await test("15. Bitrefill 采购确认单与采购成功独立双气泡（纯「确认 xxxx」与纯兑换码，无待办尾部）", async () => {
      const mockBf = {
        isConfigured: () => true,
        getAuthMode: () => "personal_bearer",
        getBalance: async () => ({ balance: 100, currency: "USD" }),
        resolveProduct: async () => ({
          id: "apple-poland",
          name: "Apple Poland",
          country: "PL",
          currency: "PLN",
          inStock: true,
          packages: [{ id: "apple-poland<&>20", value: "20" }],
          range: null,
        }),
        matchDenomination: () => ({ mode: "package", packageId: "apple-poland<&>20", value: 20 }),
        createInvoice: async () => ({
          id: "inv_bubble_001",
          status: "unpaid",
          payment: { method: "balance", currency: "USD", price: 5.09, price_usd: 5.09 },
          orders: [{ id: "ord_bubble_001", status: "created" }],
        }),
        payInvoice: async () => ({
          id: "inv_bubble_001",
          status: "complete",
          orders: [{ id: "ord_bubble_001", status: "delivered" }],
        }),
        waitAndFetchOrders: async () => ({
          invoice: { id: "inv_bubble_001", status: "complete" },
          cards: [
            {
              orderId: "ord_bubble_001",
              status: "delivered",
              code: "XY54ZT4JQFP6VJL4",
              link: "",
              pin: "",
              instructions: "",
              error: "",
            },
          ],
        }),
      };

      const bubbleEngine = new CommandEngine({
        db,
        monitorStore,
        bitrefillClient: mockBf,
        config: {
          ...config,
          bitrefill: {
            buyAdmins: ["Guldan-Warlock"],
            buyAllowedGroups: ["Card库存管理"],
            buyGroupOnly: true,
            maxQty: 5,
            maxAmountUsd: 200,
            confirmTtlSec: 180,
          },
        },
      });

      // 1) 预下单返回 2 条独立回复：主确认单(含待办) + 纯「确认 xxxx」(无待办)
      const prepEx = await bubbleEngine.handleMessageEx({
        text: "@小六机器人 采购 PL 20",
        chatId: "Card库存管理",
        senderName: "Guldan-Warlock",
        isGroup: true,
      });
      assert.equal(prepEx.replies.length, 2);
      assert.match(prepEx.replies[0], /----Bitrefill 采购确认单------/);
      assert.match(prepEx.replies[0], /待办事项:/);
      assert.match(prepEx.replies[1], /^确认 \d{4,6}$/);
      assert.doesNotMatch(prepEx.replies[1], /待办事项/);

      // 2) 确认出卡返回 2 条独立回复：主成功单(含待办) + 纯兑换码(无待办、无前缀)
      const doneEx = await bubbleEngine.handleMessageEx({
        text: `@小六机器人 ${prepEx.replies[1]}`,
        chatId: "Card库存管理",
        senderName: "Guldan-Warlock",
        isGroup: true,
      });
      assert.equal(doneEx.replies.length, 2);
      assert.match(doneEx.replies[0], /----Bitrefill 采购成功------/);
      assert.match(doneEx.replies[0], /卡密: XY54ZT4JQFP6VJL4/);
      assert.match(doneEx.replies[0], /待办事项:/);
      assert.equal(doneEx.replies[1], "XY54ZT4JQFP6VJL4");
    });

    await test("账号2官网限额校正、充值识别、重复查询、跨账号隔离和到期复核", async () => {
      const originalNow = Date.now;
      const start = Date.parse("2026-12-13T22:00:00+08:00");
      const update = Date.parse("2026-12-14T09:58:00+08:00");
      let now = start;
      const deposit = {
        id: "dep", product: { id: "bitrefill-deposit-usd" }, status: "delivered",
        delivered_time: "2026-12-13T21:28:07+08:00",
      };
      const orders = [deposit, deposit, { id: "expired", status: "delivered", created_time: start - 86400000 }];
      const client = new BitrefillClient({ apiKey: "mock-account-two" });
      client._request = async (path) => {
        assert.match(path, /^\/orders\?/);
        return { data: orders };
      };
      client.getBalance = async () => ({ balance: 0, currency: "USD" });
      const first = new BitrefillClient({ apiKey: "mock-account-one" });
      first._request = async () => ({ data: [] });
      first.getBalance = client.getBalance;
      const engine2 = new CommandEngine({
        db, monitorStore, bitrefillClients: { 1: first, 2: client },
        config: { ...config, bitrefill: { dailyLimit2: 15, buyAdmins: ["owner"] } },
      });
      const cmd = text => engine2.handleMessage({ text, isDirectCommand: true });
      const record = "校正限额-2 12 2026-12-14 09:58";
      try {
        Date.now = () => now;
        const denied = await engine2.handleMessage({
          text: "@小六机器人 " + record, isGroup: true, chatId: "Card 库存管理", senderName: "guest",
        });
        assert.match(denied, /无采购权限/);
        assert.match(await cmd("余额-2"), /14\/15 笔（订单估算）/);
        assert.match(await cmd(record), /已记录账号2官网剩余 12\/15/);
        assert.match(await cmd(record.replace("12 ", "16 ")), /格式/);
        assert.match(await cmd(record.replace("12-14", "12-13")), /格式/);
        for (let i = 0; i < 2; i++) {
          const reply = await cmd("余额-2");
          assert.match(reply, /12\/15 笔（官网校正后估算）/);
          assert.match(reply, /余额充值 1 笔/);
          assert.match(reply, /官网下次更新: 12-14 09:58/);
          assert.doesNotMatch(reply, /下次恢复|已满额/);
        }
        const dualBalReply = await cmd("余额");
        assert.match(dualBalReply, /【账号1】[\s\S]*当前余额: 0\.00 USD[\s\S]*今日剩余限额: 25\/25 笔[\s\S]*英国区限额: 5\/5 笔[\s\S]*【账号2】[\s\S]*今日剩余限额: 12\/15 笔[\s\S]*英国区限额: 5\/5 笔/);
        assert.doesNotMatch(dualBalReply, /接口模式|单笔限额|#[0-9]/);

        // 账号1 官网限额校正与清除（与账号2独立隔离）
        const fix1Msg = await cmd("校正限额-1 3 2026-12-14 09:58");
        assert.match(fix1Msg, /已记录账号1官网剩余 3\/25 笔/);
        assert.match(await cmd("余额-1"), /【账号1】[\s\S]*今日剩余限额: 3\/25 笔（官网校正后估算）[\s\S]*官网下次更新: 12-14 09:58/);
        assert.match(await cmd("校正限额-1 清除"), /已清除账号1的官网限额记录/);
        assert.match(await cmd("余额-1"), /今日剩余限额: 25\/25 笔（订单估算）/);

        client.updateConfig({ apiKey: "replacement" });
        assert.match(await cmd("余额-2"), /14\/15 笔/);
        client.updateConfig({ apiKey: "mock-account-two" });
        now += 60000;
        orders.unshift({ id: "new", status: "delivered", product_id: "apple-united-kingdom", delivered_time: now });
        const q = await client.getDailyPurchaseQuota({
          dailyLimit: 15, productId: "apple-united-kingdom", productDailyLimit: 5,
          quotaObservation: engine2._quotaObservation(2), extraDeliveredOrders: [{ orderId: "new", deliveredTime: now }],
        });
        assert.equal(q.remaining, 11);
        assert.equal(q.productQuota.remaining, 4);
        assert.equal(q.nextRestoreAt, null);
        const bal2WithUk = await cmd("余额-2");
        assert.match(bal2WithUk, /11\/15 笔/);
        assert.match(bal2WithUk, /英国区限额: 4\/5 笔/);
        now = update;
        assert.match(await cmd("余额-2"), /13\/15 笔.*已过期/);
        await cmd("校正限额-2 15 2026-12-14 10:30");
        assert.match(await cmd("余额-2"), /今日剩余限额: 13\/15 笔/);
        await cmd("校正限额-2 0 2026-12-14 10:30");
        assert.match(await cmd("余额-2"), /今日剩余限额: 0\/15 笔/);
        await cmd("校正限额-2 清除");
        assert.match(await cmd("余额-2"), /13\/15 笔（订单估算）/);
      } finally {
        Date.now = originalNow;
      }
    });

    await test("16. Bitrefill 24h 滚动限额算法 + 确认单(剩余限额/下次恢复时间) + 成功单(剩余余额/剩余限额)", async () => {
      const { BitrefillClient } = await import("./bitrefill-client.mjs");
      const bf = new BitrefillClient({ apiKey: "dummy_test_key" });

      // 模拟当前时间 2026-12-10 20:17:00 (+08:00)
      const nowMs = new Date("2026-12-10T20:17:00+08:00").getTime();
      bf._request = async () => ({
        data: [
          // 24h 内已发货订单（同分钟 2 笔最新 + 最早 1 笔在 12-09 22:57:37）
          { id: "o_new1", status: "delivered", created_time: "2026-12-10T12:19:36+08:00", delivered_time: "2026-12-10T12:20:28+08:00" },
          // 未支付 created 订单（不应计入限额）
          { id: "o_unpaid", status: "created", created_time: "2026-12-10T12:09:48+08:00" },
          // 窗口内最早两笔（间隔 20 秒，属于同一分钟恢复批次）
          { id: "o_old2", status: "delivered", created_time: "2026-12-09T22:57:10+08:00", delivered_time: "2026-12-09T22:57:50+08:00" },
          { id: "o_old1", status: "delivered", created_time: "2026-12-09T22:56:57+08:00", delivered_time: "2026-12-09T22:57:37+08:00" },
          // 超过 24h 的历史订单（不应计入限额）
          { id: "o_expired", status: "delivered", created_time: "2026-12-09T13:35:34+08:00", delivered_time: "2026-12-09T13:36:06+08:00" },
        ],
      });

      // 基础 24h 窗口统计（3 笔已用，剩余 22/25，下次恢复 12-10 22:57 (+2笔)）
      const q1 = await bf.getDailyPurchaseQuota({ dailyLimit: 25, nowMs });
      assert.equal(q1.used, 3);
      assert.equal(q1.remaining, 22);
      assert.equal(q1.nextRestoreCount, 2);
      assert.equal(new Date(q1.nextRestoreAt).getTime(), new Date("2026-12-10T22:57:37+08:00").getTime());

      // 去重合并刚出卡子单：重复 id(o_new1) 不重复计数，新 id(o_just_paid) 自动扣减 1 笔
      const q2 = await bf.getDailyPurchaseQuota({
        dailyLimit: 25,
        nowMs,
        extraDeliveredOrders: [
          { orderId: "o_new1", status: "delivered", deliveredTime: "2026-12-10T12:20:28+08:00" },
          { orderId: "o_just_paid", status: "delivered", deliveredTime: nowMs },
        ],
      });
      assert.equal(q2.used, 4);
      assert.equal(q2.remaining, 21);

      // 端到端验证：采购确认单包含「今日剩余限额」「下次恢复时间」，采购成功单包含「剩余余额」「今日剩余限额」
      let curBal = 198.5;
      let curQuotaRemain = 16;
      const mockQuotaBf = {
        isConfigured: () => true,
        getAuthMode: () => "personal_bearer",
        getBalance: async () => ({ balance: curBal, currency: "USD" }),
        getDailyPurchaseQuota: async ({ extraDeliveredOrders = [] } = {}) => ({
          limit: 25,
          used: 25 - curQuotaRemain + (extraDeliveredOrders.length ? 0 : 0),
          remaining: curQuotaRemain,
          nextRestoreAt: "2026-12-10T14:57:37.000Z", // 北京时间 12-10 22:57
          nextRestoreCount: 1,
        }),
        resolveProduct: async () => ({
          id: "apple-united-kingdom",
          name: "Apple United Kingdom",
          country: "GB",
          currency: "GBP",
          inStock: true,
          packages: [{ id: "apple-united-kingdom<&>20", value: "20" }],
          range: null,
        }),
        matchDenomination: () => ({ mode: "package", packageId: "apple-united-kingdom<&>20", value: 20 }),
        createInvoice: async () => ({
          id: "inv_quota_001",
          status: "unpaid",
          payment: { method: "balance", currency: "USD", price: 26.62, price_usd: 26.62 },
          orders: [{ id: "ord_quota_001", status: "created" }],
        }),
        payInvoice: async () => {
          curBal = 171.88;
          curQuotaRemain = 15;
          return {
            id: "inv_quota_001",
            status: "complete",
            orders: [{ id: "ord_quota_001", status: "delivered" }],
          };
        },
        waitAndFetchOrders: async () => ({
          invoice: { id: "inv_quota_001", status: "complete" },
          cards: [
            {
              orderId: "ord_quota_001",
              status: "delivered",
              code: "UK20-QUOTA-TEST-CODE",
              link: "",
              pin: "",
              instructions: "",
              deliveredTime: new Date().toISOString(),
              error: "",
            },
          ],
        }),
      };

      const quotaEngine = new CommandEngine({
        db,
        monitorStore,
        bitrefillClient: mockQuotaBf,
        config: {
          ...config,
          bitrefill: {
            buyAdmins: ["Guldan-Warlock"],
            buyAllowedGroups: ["Card库存管理"],
            buyGroupOnly: true,
            maxQty: 5,
            maxAmountUsd: 200,
            dailyLimit: 25,
            confirmTtlSec: 180,
          },
        },
      });

      const prepRes = await quotaEngine.handleMessageEx({
        text: "@小六机器人 采购 GB 20",
        chatId: "Card库存管理",
        senderName: "Guldan-Warlock",
        isGroup: true,
      });
      assert.match(prepRes.replies[0], /----Bitrefill 采购确认单------/);
      assert.match(prepRes.replies[0], /当前余额: 198\.50 USD/);
      assert.match(prepRes.replies[0], /今日剩余限额: 16\/25 笔/);
      assert.match(prepRes.replies[0], /下次恢复时间: 12-10 22:57 \(\+1笔\)/);

      const doneRes = await quotaEngine.handleMessageEx({
        text: `@小六机器人 ${prepRes.replies[1]}`,
        chatId: "Card库存管理",
        senderName: "Guldan-Warlock",
        isGroup: true,
      });
      assert.match(doneRes.replies[0], /----Bitrefill 采购成功------/);
      assert.match(doneRes.replies[0], /实付金额: 26\.62 USD/);
      assert.match(doneRes.replies[0], /剩余余额: 171\.88 USD \(约 ¥[\d.]+\)/);
      assert.match(doneRes.replies[0], /今日剩余限额: 15\/25 笔/);
      assert.equal(doneRes.replies[1], "UK20-QUOTA-TEST-CODE");
    });

    await test("17. 英国区5张限额联动总限额(25/15) + 仅英国区提示 + 双账号 采购-1/采购-2 独立路由", async () => {
      const { BitrefillClient } = await import("./bitrefill-client.mjs");
      const bf = new BitrefillClient({ apiKey: "dummy_uk_key" });

      const nowMs = new Date("2026-12-11T10:43:00+08:00").getTime();
      bf._request = async () => ({
        data: [
          // 英国区 Apple 24h 内 4 张（同时计入总限额）
          { id: "uk1", status: "delivered", product: { id: "apple-united-kingdom" }, delivered_time: "2026-12-11T09:00:00+08:00" },
          { id: "uk2", status: "delivered", product: { id: "apple-united-kingdom" }, delivered_time: "2026-12-11T08:00:00+08:00" },
          { id: "uk3", status: "delivered", product: { id: "apple-united-kingdom" }, delivered_time: "2026-12-10T15:00:00+08:00" },
          { id: "uk4", status: "delivered", product: { id: "apple-united-kingdom" }, delivered_time: "2026-12-10T13:06:00+08:00" },
          // 非英国区 1 张（仅计入总限额，不计入英国区，且比 uk4 更早 -> 总限额恢复时间 12-11 11:19）
          { id: "fr1", status: "delivered", product: { id: "apple-france" }, delivered_time: "2026-12-10T11:19:00+08:00" },
        ],
      });

      // 按账号2的 15 每天 + 英国区 5 每天测算：总计 5 笔（剩 10/15，恢复 12-11 11:19），英国区 4 笔（剩 1/5，恢复 12-11 13:06）
      const qDual = await bf.getDailyPurchaseQuota({
        dailyLimit: 15,
        productId: "apple-united-kingdom",
        productDailyLimit: 5,
        nowMs,
      });
      assert.equal(qDual.used, 5);
      assert.equal(qDual.remaining, 10);
      assert.equal(new Date(qDual.nextRestoreAt).getTime(), new Date("2026-12-11T11:19:00+08:00").getTime());
      assert.ok(qDual.productQuota);
      assert.equal(qDual.productQuota.used, 4);
      assert.equal(qDual.productQuota.remaining, 1);
      assert.equal(
        new Date(qDual.productQuota.nextRestoreAt).getTime(),
        new Date("2026-12-11T13:06:00+08:00").getTime()
      );

      // 构造双账号 Mock 客户端，验证：
      // 1) 账号1 英国区剩 1 张：买 2 张被前置拦截（不调 createInvoice）且提示可切采购-2
      // 2) 账号2 采购-2 GB 20 1张 -> 确认后自动用账号2扣款（账号1零扣款），成功单显示英国区剩余与 15 笔总限额
      // 3) 账号2 采购-2 FR 20 -> 非英国区确认单/成功单绝不显示「英国区今日剩余」
      let acc1CreateCalls = 0;
      let acc1PayCalls = 0;
      let acc2PayCalls = 0;

      let sameIp = true;
      const makeMockAccount = ({ acc, bal, totalLimit, totalUsed, ukUsed }) => {
        let curBal = bal;
        let curTotalUsed = totalUsed;
        let curUkUsed = ukUsed;
        let seq = 0;
        return {
          proxy: "http://proxy" + acc + ":7890",
          isConfigured: () => true,
          getAuthMode: () => "personal_bearer",
          getBalance: async () => ({ balance: curBal, currency: "USD" }),
          getDailyPurchaseQuota: async ({ dailyLimit = totalLimit, productId = "", productDailyLimit = 0 } = {}) => ({
            limit: dailyLimit,
            used: curTotalUsed,
            remaining: Math.max(0, dailyLimit - curTotalUsed),
            nextRestoreAt: "2026-12-11T03:19:00.000Z", // 北京时间 12-11 11:19
            nextRestoreCount: 1,
            productQuota:
              productId && productDailyLimit > 0
                ? {
                    productId,
                    limit: productDailyLimit,
                    used: curUkUsed,
                    remaining: Math.max(0, productDailyLimit - curUkUsed),
                    nextRestoreAt: "2026-12-11T05:06:00.000Z", // 北京时间 12-11 13:06
                    nextRestoreCount: 1,
                  }
                : null,
          }),
          resolveProduct: async ({ country }) => {
            if (country === "GB") {
              return {
                id: "apple-united-kingdom",
                name: "Apple United Kingdom",
                country: "GB",
                currency: "GBP",
                inStock: true,
                packages: [{ id: "apple-united-kingdom<&>20", value: "20" }],
                range: null,
              };
            }
            return {
              id: "apple-france",
              name: "Apple France",
              country: "FR",
              currency: "EUR",
              inStock: true,
              packages: [{ id: "apple-france<&>20", value: "20" }],
              range: null,
            };
          },
          matchDenomination: (prod, fv) => ({ mode: "package", packageId: `${prod.id}<&>${fv}`, value: fv }),
          createInvoice: async ({ productId, quantity }) => {
            if (acc === 1) acc1CreateCalls++;
            seq++;
            return {
              id: `inv_acc${acc}_${seq}`,
              status: "unpaid",
              payment: { method: "balance", currency: "USD", price: 25 * quantity, price_usd: 25 * quantity },
              orders: [{ id: `ord_acc${acc}_${seq}`, status: "created", product: { id: productId } }],
            };
          },
          payInvoice: async (invoiceId) => {
            if (acc === 1) acc1PayCalls++;
            else acc2PayCalls++;
            curBal -= 25;
            curTotalUsed += 1;
            if (invoiceId.includes("_1")) curUkUsed += 1;
            return {
              id: invoiceId,
              status: "complete",
              orders: [{ id: `ord_${invoiceId}`, status: "delivered" }],
            };
          },
          waitAndFetchOrders: async (invoiceId) => ({
            invoice: { id: invoiceId, status: "complete" },
            cards: [
              {
                orderId: `ord_${invoiceId}`,
                productId: invoiceId.includes("_1") ? "apple-united-kingdom" : "apple-france",
                status: "delivered",
                code: `CODE-ACC${acc}-${invoiceId}`,
                link: "",
                pin: "",
                instructions: "",
                deliveredTime: new Date().toISOString(),
                error: "",
              },
            ],
          }),
        };
      };

      const dualEngine = new CommandEngine({
        checkExits: (p1, p2) => checkProxyExits(p1, p2, async ({ proxyUrl }) => ({
          status: 200, text: sameIp || proxyUrl === p1 ? "192.0.2.1" : "192.0.2.2",
        })),
        db,
        monitorStore,
        bitrefillClients: {
          1: makeMockAccount({ acc: 1, bal: 300, totalLimit: 25, totalUsed: 10, ukUsed: 4 }),
          2: makeMockAccount({ acc: 2, bal: 180, totalLimit: 15, totalUsed: 5, ukUsed: 2 }),
        },
        config: {
          ...config,
          bitrefill: {
            buyAdmins: ["Guldan-Warlock"],
            buyAllowedGroups: ["Card库存管理"],
            buyGroupOnly: true,
            maxQty: 5,
            maxAmountUsd: 200,
            dailyLimit: 25,
            dailyLimit2: 15,
            ukDailyLimit: 5,
            confirmTtlSec: 180,
          },
        },
      });

      // (a) 账号1 英国区仅剩 1 张，买 2 张应被前置拦截且不调用 createInvoice
      const rUkBlocked = await dualEngine.handleMessage({
        text: "@小六机器人 采购-1 GB 20 2张",
        chatId: "Card库存管理",
        senderName: "Guldan-Warlock",
        isGroup: true,
      });
      assert.equal(acc1CreateCalls, 0, "英国区超限时应前置拦截，不调用 createInvoice");
      assert.match(rUkBlocked, /----英国区今日限额不足------/);
      assert.match(rUkBlocked, /英国区今日剩余: 1\/5 张/);
      assert.match(rUkBlocked, /英国区下次恢复: 12-11 13:06 \(\+1张\)/);
      assert.match(rUkBlocked, /采购-2 GB 20 2/);

      // (b) 切账号2 买英国区 1 张：确认单与成功单均显示账号2、英国区剩余(5)与总限额(15)
      const rAcc2GbPrep = await dualEngine.handleMessageEx({
        text: "@小六机器人 采购-2 GB 20",
        chatId: "Card库存管理",
        senderName: "Guldan-Warlock",
        isGroup: true,
      });
      assert.match(rAcc2GbPrep.replies[0], /----Bitrefill 采购确认单 \(账号2\)------/);
      assert.match(rAcc2GbPrep.replies[0], /采购账号: 账号2 \(24h限额15笔\)/);
      assert.match(rAcc2GbPrep.replies[0], /英国区今日剩余: 3\/5 张/);
      assert.match(rAcc2GbPrep.replies[0], /英国区下次恢复: 12-11 13:06 \(\+1张\)/);
      assert.match(rAcc2GbPrep.replies[0], /今日剩余限额: 10\/15 笔/);
      assert.match(rAcc2GbPrep.replies[0], /下次恢复时间: 12-11 11:19 \(\+1笔\)/);

      const blocked = await dualEngine.handleMessage({
        text: `@小六机器人 ${rAcc2GbPrep.replies[1]}`,
        chatId: "Card库存管理", senderName: "Guldan-Warlock", isGroup: true,
      });
      assert.match(blocked, /出口 IP 相同/);
      assert.equal(acc1PayCalls + acc2PayCalls, 0);
      assert.equal(db.getBitrefillOrder("inv_acc2_1").status, "pending_confirm");
      sameIp = false;
      const checkExits = dualEngine.checkExits;
      dualEngine.checkExits = async (p1, p2) => {
        await checkExits(p1, p2);
        dualEngine.bitrefillClients[2].proxy = "http://replacement:7890";
      };
      const changed = await dualEngine.handleMessage({
        text: `@小六机器人 ${rAcc2GbPrep.replies[1]}`,
        chatId: "Card库存管理", senderName: "Guldan-Warlock", isGroup: true,
      });
      assert.match(changed, /检测期间代理已变更/);
      assert.equal(acc1PayCalls + acc2PayCalls, 0);
      assert.equal(db.getBitrefillOrder("inv_acc2_1").status, "pending_confirm");
      dualEngine.checkExits = checkExits;
      const rAcc2GbDone = await dualEngine.handleMessageEx({
        text: `@小六机器人 ${rAcc2GbPrep.replies[1]}`,
        chatId: "Card库存管理",
        senderName: "Guldan-Warlock",
        isGroup: true,
      });
      assert.equal(acc1PayCalls, 0, "确认账号2预下单绝不可扣账号1");
      assert.equal(acc2PayCalls, 1, "应路由到账号2扣款");
      assert.match(rAcc2GbDone.replies[0], /----Bitrefill 采购成功 \(账号2\)------/);
      assert.match(rAcc2GbDone.replies[0], /剩余余额: 155\.00 USD/);
      assert.match(rAcc2GbDone.replies[0], /英国区今日剩余: 2\/5 张/);
      assert.match(rAcc2GbDone.replies[0], /今日剩余限额: 9\/15 笔/);

      // (c) 非英国区（FR）确认单与成功单不显示英国区限额，仅显示总限额
      const rAcc2FrPrep = await dualEngine.handleMessageEx({
        text: "@小六机器人 采购-2 FR 20",
        chatId: "Card库存管理",
        senderName: "Guldan-Warlock",
        isGroup: true,
      });
      assert.doesNotMatch(rAcc2FrPrep.replies[0], /英国区今日剩余/);
      assert.match(rAcc2FrPrep.replies[0], /今日剩余限额: 9\/15 笔/);

      const rAcc2FrDone = await dualEngine.handleMessageEx({
        text: `@小六机器人 ${rAcc2FrPrep.replies[1]}`,
        chatId: "Card库存管理",
        senderName: "Guldan-Warlock",
        isGroup: true,
      });
      assert.doesNotMatch(rAcc2FrDone.replies[0], /英国区今日剩余/);
      assert.match(rAcc2FrDone.replies[0], /剩余余额: 130\.00 USD/);
      assert.match(rAcc2FrDone.replies[0], /今日剩余限额: 8\/15 笔/);

      // (d) 余额-2 指令独立查询账号2余额与 15 笔限额
      const rBal2 = await dualEngine.handleMessage({
        text: "@小六机器人 余额-2",
        chatId: "Card库存管理",
        senderName: "Guldan-Warlock",
        isGroup: true,
      });
      assert.match(rBal2, /----Bitrefill 账户余额 \(账号2\)------/);
      assert.match(rBal2, /130\.00 USD/);
      assert.match(rBal2, /今日剩余限额: 8\/15 笔/);
    });

    await test("18. 组合面值一键采购（显式 5+20 / 5*2+20 / 倍乘 2套 / 自动拆单 25->20+5 / 按面值入库分摊）", async () => {
      let comboInvoiceSeq = 0;
      const comboCalls = [];
      let mockUkUsed = 3; // 英国区剩余 2/5

      const comboClient = Object.assign(Object.create(BitrefillClient.prototype), {
        config: { apiKey: "mock_combo_key", maxQty: 10 },
        isConfigured: () => true,
        getAuthMode: () => "business_basic",
        getBalance: async () => ({ balance: 500, currency: "USD", otherBalances: [] }),
        getDailyPurchaseQuota: async ({ dailyLimit, productId, productDailyLimit }) => ({
          limit: dailyLimit,
          used: 2,
          remaining: dailyLimit - 2,
          nextRestoreAt: null,
          nextRestoreCount: 0,
          productQuota:
            productId === "apple-united-kingdom" && productDailyLimit > 0
              ? {
                  productId,
                  limit: productDailyLimit,
                  used: mockUkUsed,
                  remaining: Math.max(0, productDailyLimit - mockUkUsed),
                  nextRestoreAt: null,
                  nextRestoreCount: 0,
                }
              : null,
        }),
        resolveProduct: async ({ country }) => {
          if (country === "GB") {
            return {
              id: "apple-united-kingdom",
              name: "Apple United Kingdom",
              country: "GB",
              currency: "GBP",
              inStock: true,
              packages: [
                { id: "gb<&>5", value: "5" },
                { id: "gb<&>10", value: "10" },
                { id: "gb<&>20", value: "20" },
                { id: "gb<&>50", value: "50" },
              ],
              range: null,
            };
          }
          return {
            id: "apple-austria",
            name: "Apple Austria",
            country: "AT",
            currency: "EUR",
            inStock: true,
            packages: [
              { id: "at<&>10", value: "10" },
              { id: "at<&>20", value: "20" },
              { id: "at<&>50", value: "50" },
            ],
            range: null,
          };
        },
        createInvoice: async ({ productId, packageId, quantity, products }) => {
          comboInvoiceSeq++;
          const lineItems =
            Array.isArray(products) && products.length > 0
              ? products
              : [{ product_id: productId, package_id: packageId, quantity }];
          comboCalls.push({ invoiceSeq: comboInvoiceSeq, lineItems });
          const totalUnits = lineItems.reduce((s, it) => s + Number(it.quantity || 1), 0);
          const totalFace = lineItems.reduce((s, it) => {
            const fv = Number(String(it.package_id || it.packageId || "").split("<&>")[1] || it.value || 10);
            return s + fv * Number(it.quantity || 1);
          }, 0);
          const usdPrice = Number((totalFace * 1.2).toFixed(2));
          const orders = [];
          let ordSeq = 0;
          for (const it of lineItems) {
            const pid = it.product_id || it.productId || productId;
            const pkg = it.package_id || it.packageId || "";
            const fv = Number(String(pkg).split("<&>")[1] || it.value || 10);
            for (let q = 0; q < Number(it.quantity || 1); q++) {
              ordSeq++;
              orders.push({
                id: `ord_cmb_${comboInvoiceSeq}_${ordSeq}`,
                status: "created",
                product: { id: pid, value: String(fv) },
              });
            }
          }
          assert.equal(orders.length, totalUnits);
          return {
            id: `inv_combo_${comboInvoiceSeq}`,
            status: "unpaid",
            payment: { method: "balance", currency: "USD", price: usdPrice, price_usd: usdPrice },
            orders,
          };
        },
        payInvoice: async (invoiceId) => ({
          id: invoiceId,
          status: "complete",
          orders: [],
        }),
        waitAndFetchOrders: async (invoiceId) => {
          const seqNo = Number(invoiceId.split("_").pop());
          const found = comboCalls.find((c) => c.invoiceSeq === seqNo);
          const cards = [];
          let idx = 0;
          for (const it of found.lineItems) {
            const pid = it.product_id || it.productId || "";
            const pkg = it.package_id || it.packageId || "";
            const fv = Number(String(pkg).split("<&>")[1] || it.value || 10);
            const cur = String(pid).includes("united-kingdom") ? "GBP" : "EUR";
            for (let q = 0; q < Number(it.quantity || 1); q++) {
              idx++;
              cards.push({
                orderId: `ord_cmb_${seqNo}_${idx}`,
                productId: pid,
                faceValue: fv,
                currency: cur,
                status: "delivered",
                code: `CODE-${fv}-${seqNo}-${idx}`,
                link: "",
                pin: "",
                instructions: "",
                deliveredTime: new Date().toISOString(),
                error: "",
              });
            }
          }
          return { invoice: { id: invoiceId, status: "complete" }, cards };
        },
      });

      const comboEngine = new CommandEngine({
        db,
        monitorStore,
        bitrefillClient: comboClient,
        config: {
          ...config,
          bitrefill: {
            buyAdmins: ["Guldan-Warlock"],
            buyAllowedGroups: ["Card库存管理"],
            buyGroupOnly: true,
            maxQty: 6,
            maxAmountUsd: 500,
            dailyLimit: 25,
            ukDailyLimit: 5,
            confirmTtlSec: 180,
          },
        },
      });

      // (a) 显式组合 5+20（英国区剩2张刚好放行，1次合单预下单，1次确认出双面值卡密与带面值复制气泡）
      const prep1 = await comboEngine.handleMessageEx({
        text: "@小六机器人 采购 GB 5+20",
        chatId: "Card库存管理",
        senderName: "Guldan-Warlock",
        isGroup: true,
      });
      assert.match(prep1.replies[0], /----Bitrefill 采购确认单------/);
      assert.match(prep1.replies[0], /Apple United Kingdom 25 GBP \[20×1\+5×1\] × 共2张/);
      assert.equal(comboCalls[0].lineItems.length, 2);

      const done1 = await comboEngine.handleMessageEx({
        text: `@小六机器人 ${prep1.replies[1]}`,
        chatId: "Card库存管理",
        senderName: "Guldan-Warlock",
        isGroup: true,
      });
      assert.match(done1.replies[0], /----Bitrefill 采购成功------/);
      assert.match(done1.replies[0], /1\. \[20 GBP\] 卡密: CODE-20-1-1/);
      assert.match(done1.replies[0], /2\. \[5 GBP\] 卡密: CODE-5-1-2/);
      assert.equal(done1.replies[1], "[20 GBP] CODE-20-1-1\n[5 GBP] CODE-5-1-2");

      // (b) 英国区剩 2 张时发起 3 张组合 (5+10+20) 应被 UK 限额拦截且不创建账单
      const prevCalls = comboCalls.length;
      const ukBlock = await comboEngine.handleMessage({
        text: "@小六机器人 采购 GB 5+10+20",
        chatId: "Card库存管理",
        senderName: "Guldan-Warlock",
        isGroup: true,
      });
      assert.equal(comboCalls.length, prevCalls);
      assert.match(ukBlock, /----英国区今日限额不足------/);
      assert.match(ukBlock, /本单需 3 张/);

      // (c) 单面值无档位智能自动拆单：GB 25 -> 20×1+5×1
      const prepSplit = await comboEngine.handleMessageEx({
        text: "@小六机器人 采购 GB 25",
        chatId: "Card库存管理",
        senderName: "Guldan-Warlock",
        isGroup: true,
      });
      assert.match(prepSplit.replies[0], /Apple United Kingdom 25 GBP \[自动拆单 20×1\+5×1\] × 共2张/);
      assert.match(prepSplit.replies[0], /拆单说明: 目标面值无单档位，已自动匹配最少张数组合/);

      // (d) 组合+倍乘+入库 (AT 10+20 2套 入库)：共4张(20×2 + 10×2)，分别按 20 EUR 和 10 EUR 分组入库并按面值分摊成本
      const beforeAt10 = db.listCards({ country: "AT", faceValue: 10, status: "available" }).length;
      const beforeAt20 = db.listCards({ country: "AT", faceValue: 20, status: "available" }).length;
      const prepAt = await comboEngine.handleMessageEx({
        text: "@小六机器人 采购 AT 10 + 20 2套 入库",
        chatId: "Card库存管理",
        senderName: "Guldan-Warlock",
        isGroup: true,
      });
      assert.match(prepAt.replies[0], /Apple Austria 60 EUR \[20×2\+10×2\] × 共4张/);
      assert.match(prepAt.replies[0], /交付模式: 买后自动入库/);

      const doneAt = await comboEngine.handleMessageEx({
        text: `@小六机器人 ${prepAt.replies[1]}`,
        chatId: "Card库存管理",
        senderName: "Guldan-Warlock",
        isGroup: true,
      });
      assert.match(doneAt.replies[0], /已自动入库 \(LK\d{12} \/ LK\d{12}\)/);
      const afterAt10 = db.listCards({ country: "AT", faceValue: 10, status: "available" }).length;
      const afterAt20 = db.listCards({ country: "AT", faceValue: 20, status: "available" }).length;
      assert.equal(afterAt10 - beforeAt10, 2, "10 EUR 应入库 2 张");
      assert.equal(afterAt20 - beforeAt20, 2, "20 EUR 应入库 2 张");

      // 验证 CSV 与管理表按各自面值精确分摊单卡成本（20 EUR 单卡成本应为 10 EUR 的 2 倍）
      const flatCodes = db.listBitrefillCodeRecords({ limit: 20 });
      const recAt20 = flatCodes.find((r) => r.code === "CODE-20-3-1");
      const recAt10 = flatCodes.find((r) => r.code === "CODE-10-3-3");
      assert.equal(recAt20.faceValue, 20);
      assert.equal(recAt10.faceValue, 10);
      assert.equal(recAt20.unitPay, 24);
      assert.equal(recAt10.unitPay, 12);

      // (e) 连写组合 + 乘号：采购GB5*2+20
      const prepGlue = await comboEngine.handleMessageEx({
        text: "@小六机器人 采购GB5*2+20",
        chatId: "Card库存管理",
        senderName: "Guldan-Warlock",
        isGroup: true,
      });
      assert.match(prepGlue.replies[0], /Apple United Kingdom 30 GBP \[20×1\+5×2\] × 共3张/);
    });

    await test("19. Bark 异常监控告警闭环（OOM重启紧急/手动重启静默/锁屏/微信异常/心跳超时/冷却/恢复与HTTP热配置）", async () => {
      // (a) Bark URL 解析与脱敏
      const p1 = parseBarkUrl("https://api.day.app/AbCdEf123456/");
      assert.equal(p1.pushEndpoint, "https://api.day.app/push");
      assert.equal(p1.deviceKey, "AbCdEf123456");
      const p2 = parseBarkUrl("MyPureDeviceKey999");
      assert.equal(p2.pushEndpoint, "https://api.day.app/push");
      assert.equal(p2.deviceKey, "MyPureDeviceKey999");
      assert.match(maskBarkUrl("https://api.day.app/AbCdEf123456"), /AbC\*\*\*\*456/);

      // (b) 监控状态机测试（可控时间 + mock Bark fetch）
      const monDbPath = path.join(tmpDir, "bark_mon.db");
      const monDb = new InventoryDB(monDbPath);
      const sentPushes = [];
      let fakeNow = Date.parse("2026-12-13T03:00:00Z");
      const mockBarkFetch = async (url, opts) => {
        sentPushes.push({ url, body: JSON.parse(opts.body) });
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ code: 200, message: "success" }),
        };
      };

      const monCfg = {
        monitor: {
          enabled: true,
          barkUrl: "https://api.day.app/TestKey123456",
          heartbeatTimeoutSec: 75,
          cooldownSec: 900,
          memoryWarnMb: 350,
          group: "微信机器人",
          notifyManualRestart: true,
          preventSleep: true,
        },
      };

      try {
        // 首次启动无历史生命周期记录，不发重启告警，但写入 status=running
        const m1 = new BarkMonitor({ db: monDb, config: monCfg, fetchImpl: mockBarkFetch, nowFn: () => fakeNow });
        const boot1 = await m1.handleStartup();
        assert.equal(boot1.notified, false);
        assert.equal(sentPushes.length, 0);

        // 模拟 OOM / 强杀重启（未调 markCleanShutdown，直接新实例 handleStartup）-> 紧急通知 timeSensitive
        fakeNow += 10_000;
        const m2 = new BarkMonitor({ db: monDb, config: monCfg, fetchImpl: mockBarkFetch, nowFn: () => fakeNow });
        const bootOom = await m2.handleStartup();
        assert.equal(bootOom.notified, true);
        assert.equal(bootOom.type, "unexpected_restart");
        assert.equal(sentPushes[sentPushes.length - 1].body.level, "timeSensitive");
        assert.match(sentPushes[sentPushes.length - 1].body.title, /异常重启/);

        // 模拟手动优雅重启（调 markCleanShutdown 后新实例 handleStartup）-> 静默提示 passive
        m2.markCleanShutdown();
        fakeNow += 5_000;
        const m3 = new BarkMonitor({ db: monDb, config: monCfg, fetchImpl: mockBarkFetch, nowFn: () => fakeNow });
        const bootManual = await m3.handleStartup();
        assert.equal(bootManual.notified, true);
        assert.equal(bootManual.type, "manual_restart");
        assert.equal(sentPushes[sentPushes.length - 1].body.level, "passive");
        assert.match(sentPushes[sentPushes.length - 1].body.title, /重启上线/);

        // Win10 正常心跳上报
        await m3.recordBridgeHeartbeat({
          botName: "岑",
          hostName: "WIN10-NAS",
          health: { screenLocked: false, wechatAlive: true, wechatWindowOk: true, sendFailStreak: 0 },
        });
        const countAfterNormal = sentPushes.length;

        // Win10 自动锁屏 -> 立刻触发紧急告警；20 秒后再次上报仍在锁屏 -> 冷却期内不刷屏
        fakeNow += 20_000;
        await m3.recordBridgeHeartbeat({
          botName: "岑",
          hostName: "WIN10-NAS",
          health: { screenLocked: true, wechatAlive: true, wechatWindowOk: true, sendFailStreak: 0 },
        });
        assert.equal(sentPushes.length, countAfterNormal + 1);
        assert.match(sentPushes[sentPushes.length - 1].body.title, /锁屏/);
        assert.equal(sentPushes[sentPushes.length - 1].body.level, "timeSensitive");

        fakeNow += 20_000;
        await m3.recordBridgeHeartbeat({
          botName: "岑",
          hostName: "WIN10-NAS",
          health: { screenLocked: true, wechatAlive: true, wechatWindowOk: true, sendFailStreak: 0 },
        });
        assert.equal(sentPushes.length, countAfterNormal + 1, "冷却期内重复锁屏不应刷屏");

        // 解锁恢复 -> 自动发恢复通知
        fakeNow += 30_000;
        await m3.recordBridgeHeartbeat({
          botName: "岑",
          hostName: "WIN10-NAS",
          health: { screenLocked: false, wechatAlive: true, wechatWindowOk: true, sendFailStreak: 0 },
        });
        assert.equal(sentPushes.length, countAfterNormal + 2);
        assert.match(sentPushes[sentPushes.length - 1].body.title, /解锁恢复/);
        assert.equal(sentPushes[sentPushes.length - 1].body.level, "active");

        // PC 微信闪退 + 发信连续失败告警
        fakeNow += 20_000;
        await m3.recordBridgeHeartbeat({
          botName: "岑",
          hostName: "WIN10-NAS",
          health: {
            screenLocked: false,
            wechatAlive: false,
            wechatWindowOk: false,
            sendFailStreak: 2,
            lastSendError: "window closed",
          },
        });
        assert.equal(sentPushes.length, countAfterNormal + 4);
        assert.match(sentPushes[sentPushes.length - 2].body.title, /PC 微信异常离线/);
        assert.match(sentPushes[sentPushes.length - 1].body.title, /连续发信失败/);

        // 心跳超时（80 秒无新心跳）-> 触发掉线告警
        fakeNow += 80_000;
        await m3.checkTick({ rssBytes: 120 * 1024 * 1024 });
        assert.equal(sentPushes.length, countAfterNormal + 5);
        assert.match(sentPushes[sentPushes.length - 1].body.title, /已掉线/);

        // Win10 重新连回且恢复正常 -> 触发掉线/微信/发信恢复通知
        fakeNow += 20_000;
        await m3.recordBridgeHeartbeat({
          botName: "岑",
          hostName: "WIN10-NAS",
          health: { screenLocked: false, wechatAlive: true, wechatWindowOk: true, sendFailStreak: 0 },
        });
        assert.equal(m3.activeAlerts.size, 0);
        assert.ok(sentPushes.slice(-3).some((p) => /已恢复在线/.test(p.body.title)));
      } finally {
        monDb.close();
      }

      // (c) HTTP 接口热配置保存 + 测试推送 + 心跳下发 barkUrl/preventSleep
      const httpPushes = [];
      const monRuntime = await createBotRuntime(
        {
          BOT_PORT: "0",
          BOT_HOST: "127.0.0.1",
          BOT_DB_PATH: path.join(tmpDir, "http_mon.db"),
          WECHAT_MODE: "off",
        },
        {
          monitorFetch: async (url, opts) => {
            httpPushes.push({ url, body: JSON.parse(opts.body) });
            return {
              ok: true,
              status: 200,
              text: async () => JSON.stringify({ code: 200, message: "success" }),
            };
          },
        }
      );
      await monRuntime.start();
      const base = `http://127.0.0.1:${monRuntime.server.address().port}`;
      try {
        const cfgResp = await fetch(`${base}/api/monitor/config`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            barkUrl: "https://api.day.app/DemoBarkKey888",
            enabled: true,
            notifyManualRestart: true,
            preventSleep: true,
            heartbeatTimeoutSec: 60,
            cooldownSec: 600,
          }),
        }).then((r) => r.json());
        assert.equal(cfgResp.ok, true);
        assert.equal(cfgResp.monitor.configured, true);
        assert.match(cfgResp.monitor.barkUrlMasked, /Dem\*\*\*\*888/);

        const testResp = await fetch(`${base}/api/monitor/test`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        }).then((r) => r.json());
        assert.equal(testResp.ok, true);
        assert.equal(httpPushes.length, 1);
        assert.match(httpPushes[0].body.title, /测试成功/);

        const hbResp = await fetch(`${base}/api/bridge/heartbeat`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            botName: "岑",
            hostName: "WIN10",
            listenChats: ["Card库存管理"],
            health: { screenLocked: false, wechatAlive: true, wechatWindowOk: true, sendFailStreak: 0 },
          }),
        }).then((r) => r.json());
        assert.equal(hbResp.ok, true);
        assert.equal(hbResp.monitor.barkUrl, "https://api.day.app/DemoBarkKey888");
        assert.equal(hbResp.monitor.preventSleep, true);
      } finally {
        await monRuntime.stop();
      }
    });

    console.log(`\n🎉 全部 ${passed} 项端到端自测通过！`);
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error("\n❌ 测试失败:", err);
  process.exit(1);
});
