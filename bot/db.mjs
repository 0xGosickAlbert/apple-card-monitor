import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

function nowIso() {
  return new Date().toISOString();
}

/**
 * 格式化北京时间（Asia/Shanghai）日期与时间戳，确保日志与按日/按月统计符合中国时区
 */
export function getShanghaiTimeParts(dateInput = new Date()) {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  const parts = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(d);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const date = `${map.year}-${map.month}-${map.day}`;
  const month = `${map.year}-${map.month}`;
  const dateTime = `${date} ${map.hour}:${map.minute}:${map.second}`;
  return { date, month, dateTime };
}

function csvCell(val) {
  const s = val === null || val === undefined ? "" : String(val);
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function csvLine(fields) {
  return fields.map(csvCell).join(",") + "\r\n";
}

function maskCode(code) {
  const s = String(code || "");
  if (s.length <= 6) return "******";
  return `${s.slice(0, 3)}****${s.slice(-4)}`;
}

function random12Digits() {
  let out = "";
  for (let i = 0; i < 12; i++) {
    out += String(crypto.randomInt(0, 10));
  }
  return out;
}

const ORDER_BOOK_HEADERS = [
  "北京时间",
  "日期",
  "月份",
  "订单编号",
  "操作类型",
  "系列",
  "国家",
  "面值",
  "货币",
  "数量",
  "卡密",
  "单张成本(¥)",
  "总成本(¥)",
  "参考售价(¥)",
  "预计净利(¥)",
  "渠道",
  "备注",
  "记录客服",
  "来源会话",
];

const LEDGER_HEADERS = [
  "北京时间",
  "日期",
  "月份",
  "订单编号",
  "操作类型",
  "系列",
  "国家",
  "面值",
  "货币",
  "卡片ID",
  "卡密",
  "单张成本(¥)",
  "参考售价(¥)",
  "预计净利(¥)",
  "渠道",
  "备注",
  "记录客服",
  "来源会话",
];

const STATS_HEADERS = [
  "月份",
  "系列",
  "国家",
  "面值",
  "货币",
  "入库张数",
  "出库张数",
  "退回张数",
  "作废张数",
  "当前在库余量",
  "入库总成本(¥)",
  "出库参考额(¥)",
];

const ACTION_LABEL = {
  in: "入库",
  out: "出库",
  return: "退回",
  void: "作废",
};

const BITREFILL_CSV_HEADERS = [
  "采购时间(北京时间)",
  "日期",
  "国家",
  "系列",
  "商品名",
  "面值",
  "面值币种",
  "兑换码",
  "PIN",
  "兑换链接",
  "单卡成本",
  "成本币种",
  "单卡折合人民币(¥)",
  "状态",
  "交付模式",
  "测试卡",
  "确认码",
  "Bitrefill账单ID",
  "子订单ID",
  "操作人",
  "来源群",
  "备注/异常",
];

const BITREFILL_STATUS_LABEL = {
  pending_confirm: "待确认",
  paying: "支付处理中",
  complete: "已完成",
  partial: "部分成功",
  failed: "失败",
  expired: "已过期",
  cancelled: "已取消",
};

export class InventoryDB {
  constructor(dbPath) {
    this.dbPath = dbPath;
    this.logsDir = null;
    if (dbPath !== ":memory:") {
      const dataDir = path.dirname(dbPath);
      fs.mkdirSync(dataDir, { recursive: true });
      this.logsDir = path.join(dataDir, "logs");
      fs.mkdirSync(path.join(this.logsDir, "daily"), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.init();
  }

  init() {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS cards (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        brand TEXT NOT NULL,
        country TEXT NOT NULL,
        face_value REAL NOT NULL,
        currency TEXT NOT NULL,
        code TEXT NOT NULL UNIQUE,
        cost_cny REAL,
        cost_usd REAL,
        source TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'available',
        created_by TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        extracted_at TEXT,
        extracted_by TEXT NOT NULL DEFAULT '',
        extract_note TEXT NOT NULL DEFAULT '',
        extract_batch TEXT NOT NULL DEFAULT '',
        sold_price_cny REAL,
        order_no TEXT NOT NULL DEFAULT ''
      );

      CREATE INDEX IF NOT EXISTS idx_cards_lookup
        ON cards (status, brand, country, face_value);

      CREATE INDEX IF NOT EXISTS idx_cards_batch
        ON cards (extract_batch);

      CREATE TABLE IF NOT EXISTS pricing_rules (
        rule_key TEXT PRIMARY KEY,
        brand TEXT NOT NULL,
        country TEXT NOT NULL,
        margin_factor REAL,
        base_site TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS op_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        action TEXT NOT NULL,
        actor TEXT NOT NULL DEFAULT '',
        chat_id TEXT NOT NULL DEFAULT '',
        summary TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS kv_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS order_book (
        order_no TEXT PRIMARY KEY,
        action TEXT NOT NULL,
        brand TEXT NOT NULL,
        country TEXT NOT NULL,
        face_value REAL NOT NULL,
        currency TEXT NOT NULL,
        quantity INTEGER NOT NULL,
        card_ids TEXT NOT NULL DEFAULT '[]',
        codes_summary TEXT NOT NULL DEFAULT '',
        cost_cny REAL,
        total_cost_cny REAL,
        ref_price_cny REAL,
        profit_cny REAL,
        source TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        actor TEXT NOT NULL DEFAULT '',
        chat_id TEXT NOT NULL DEFAULT '',
        event_date TEXT NOT NULL,
        event_month TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_order_book_date
        ON order_book (event_date, country, face_value);

      CREATE INDEX IF NOT EXISTS idx_order_book_month
        ON order_book (event_month, country, face_value);

      CREATE TABLE IF NOT EXISTS stock_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_no TEXT NOT NULL,
        event_type TEXT NOT NULL,
        event_date TEXT NOT NULL,
        event_month TEXT NOT NULL,
        brand TEXT NOT NULL,
        country TEXT NOT NULL,
        face_value REAL NOT NULL,
        currency TEXT NOT NULL,
        card_id INTEGER,
        code_masked TEXT NOT NULL DEFAULT '',
        cost_cny REAL,
        ref_price_cny REAL,
        profit_cny REAL,
        source TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        actor TEXT NOT NULL DEFAULT '',
        chat_id TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_events_date_country
        ON stock_events (event_date, country, face_value);

      CREATE INDEX IF NOT EXISTS idx_events_month_country
        ON stock_events (event_month, country, face_value);

      CREATE INDEX IF NOT EXISTS idx_events_order
        ON stock_events (order_no);

      CREATE TABLE IF NOT EXISTS bitrefill_orders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        confirm_code TEXT NOT NULL,
        invoice_id TEXT NOT NULL UNIQUE,
        account INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'pending_confirm',
        is_test INTEGER NOT NULL DEFAULT 0,
        brand TEXT NOT NULL,
        country TEXT NOT NULL,
        product_id TEXT NOT NULL,
        product_name TEXT NOT NULL DEFAULT '',
        face_value REAL NOT NULL,
        currency TEXT NOT NULL,
        quantity INTEGER NOT NULL DEFAULT 1,
        pay_price REAL,
        pay_currency TEXT NOT NULL DEFAULT '',
        pay_price_cny REAL,
        auto_stock_in INTEGER NOT NULL DEFAULT 0,
        stock_order_no TEXT NOT NULL DEFAULT '',
        items_json TEXT NOT NULL DEFAULT '[]',
        order_ids_json TEXT NOT NULL DEFAULT '[]',
        cards_json TEXT NOT NULL DEFAULT '[]',
        error_msg TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        actor TEXT NOT NULL DEFAULT '',
        chat_id TEXT NOT NULL DEFAULT '',
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        paid_at TEXT,
        completed_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_bf_orders_confirm
        ON bitrefill_orders (confirm_code, status);

      CREATE INDEX IF NOT EXISTS idx_bf_orders_created
        ON bitrefill_orders (created_at DESC);

      CREATE TABLE IF NOT EXISTS todos (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        content TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        actor TEXT NOT NULL DEFAULT '',
        chat_id TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        done_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_todos_status
        ON todos (status, id ASC);
    `);

    // 兼容存量旧表：若旧库 cards 缺少 order_no 字段，无痛自动迁移
    const cols = this.db.prepare(`PRAGMA table_info(cards)`).all();
    if (!cols.some((c) => c.name === "order_no")) {
      this.db.exec(`ALTER TABLE cards ADD COLUMN order_no TEXT NOT NULL DEFAULT ''`);
    }

    // 兼容存量旧表：若旧库 bitrefill_orders 缺少 account / items_json 字段，无痛自动迁移
    const bfCols = this.db.prepare(`PRAGMA table_info(bitrefill_orders)`).all();
    if (!bfCols.some((c) => c.name === "account")) {
      this.db.exec(`ALTER TABLE bitrefill_orders ADD COLUMN account INTEGER NOT NULL DEFAULT 1`);
    }
    if (!bfCols.some((c) => c.name === "items_json")) {
      this.db.exec(`ALTER TABLE bitrefill_orders ADD COLUMN items_json TEXT NOT NULL DEFAULT '[]'`);
    }

    // 启动时从 SQLite 主库同步重建本地 CSV 台账（含历史记录完整明文卡密），方便直接在 NAS 文件管理查阅
    if (this.logsDir) {
      this._rebuildAllCsvFromDb();
    }
  }

  _rebuildAllCsvFromDb() {
    if (!this.logsDir) return;
    try {
      fs.mkdirSync(path.join(this.logsDir, "daily"), { recursive: true });

      const cardCodeMap = new Map();
      for (const c of this.db.prepare(`SELECT id, code FROM cards`).all()) {
        cardCodeMap.set(Number(c.id), String(c.code || ""));
      }

      // 1. 重建 order_book.csv（完整明文卡密）
      const orderRows = this.db
        .prepare(`SELECT * FROM order_book ORDER BY created_at ASC, rowid ASC`)
        .all();
      let orderContent = "\uFEFF" + csvLine(ORDER_BOOK_HEADERS);
      for (const r of orderRows) {
        let plainCodes = "";
        try {
          const ids = JSON.parse(r.card_ids || "[]");
          if (Array.isArray(ids) && ids.length > 0) {
            plainCodes = ids
              .map((id) => cardCodeMap.get(Number(id)) || "")
              .filter(Boolean)
              .join(" / ");
          }
        } catch {
          plainCodes = "";
        }
        const sh = getShanghaiTimeParts(r.created_at);
        orderContent += csvLine([
          sh.dateTime,
          r.event_date || sh.date,
          r.event_month || sh.month,
          r.order_no,
          ACTION_LABEL[r.action] || r.action,
          r.brand,
          r.country,
          Number(r.face_value),
          r.currency,
          Number(r.quantity || 0),
          plainCodes || r.codes_summary || "",
          r.cost_cny ?? "",
          r.total_cost_cny ?? "",
          r.ref_price_cny ?? "",
          r.profit_cny ?? "",
          r.source || "",
          r.note || "",
          r.actor || "",
          r.chat_id || "",
        ]);
      }
      fs.writeFileSync(path.join(this.logsDir, "order_book.csv"), orderContent, "utf8");

      // 2. 重建 stock_ledger.csv 与 daily/YYYY-MM-DD.csv（完整明文卡密）
      const eventRows = this.db
        .prepare(
          `SELECT e.*, c.code AS plain_code
           FROM stock_events e
           LEFT JOIN cards c ON c.id = e.card_id
           ORDER BY e.id ASC`
        )
        .all();
      let ledgerContent = "\uFEFF" + csvLine(LEDGER_HEADERS);
      const dailyMap = new Map();
      for (const r of eventRows) {
        const sh = getShanghaiTimeParts(r.created_at);
        const dateKey = r.event_date || sh.date;
        const line = csvLine([
          sh.dateTime,
          dateKey,
          r.event_month || sh.month,
          r.order_no,
          ACTION_LABEL[r.event_type] || r.event_type,
          r.brand,
          r.country,
          Number(r.face_value),
          r.currency,
          r.card_id ?? "",
          r.plain_code || r.code_masked || "",
          r.cost_cny ?? "",
          r.ref_price_cny ?? "",
          r.profit_cny ?? "",
          r.source || "",
          r.note || "",
          r.actor || "",
          r.chat_id || "",
        ]);
        ledgerContent += line;
        if (!dailyMap.has(dateKey)) {
          dailyMap.set(dateKey, "\uFEFF" + csvLine(LEDGER_HEADERS));
        }
        dailyMap.set(dateKey, dailyMap.get(dateKey) + line);
      }
      fs.writeFileSync(path.join(this.logsDir, "stock_ledger.csv"), ledgerContent, "utf8");
      for (const [dateKey, content] of dailyMap.entries()) {
        fs.writeFileSync(path.join(this.logsDir, "daily", `${dateKey}.csv`), content, "utf8");
      }

      // 3. 重建 stats_summary.csv 与 bitrefill_purchases.csv
      this._rewriteStatsSummaryCsv();
      this._rewriteBitrefillCsv();
    } catch (err) {
      console.warn("⚠️ 重建本地明文 CSV 台账失败:", err.message);
    }
  }

  _ensureCsvHeader(filePath, headers) {
    if (!fs.existsSync(filePath)) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, "\uFEFF" + csvLine(headers), "utf8");
    }
  }

  _appendCsvRow(filePath, headers, rowFields) {
    if (!this.logsDir) return;
    try {
      this._ensureCsvHeader(filePath, headers);
      fs.appendFileSync(filePath, csvLine(rowFields), "utf8");
    } catch (err) {
      console.warn(`⚠️ 写入本地日志 CSV 失败 (${filePath}):`, err.message);
    }
  }

  /**
   * 生成全库不重复的订单编号：LK + 12位随机数字
   */
  generateOrderNo() {
    const existsStmt = this.db.prepare(`SELECT 1 FROM order_book WHERE order_no = ?`);
    for (let i = 0; i < 32; i++) {
      const candidate = `LK${random12Digits()}`;
      if (!existsStmt.get(candidate)) {
        return candidate;
      }
    }
    throw new Error("生成唯一订单号失败，请重试");
  }

  _recordOrderAndEvents({
    orderNo,
    action,
    brand,
    country,
    faceValue,
    currency,
    cards,
    costCny = null,
    refPriceCny = null,
    profitCny = null,
    source = "",
    note = "",
    actor = "",
    chatId = "",
    ts = nowIso(),
  }) {
    const sh = getShanghaiTimeParts(ts);
    const qty = cards.length;
    const cardIds = cards.map((c) => c.id);
    const maskedList = cards.map((c) => maskCode(c.code));
    const codesSummary =
      maskedList.length <= 3
        ? maskedList.join(" / ")
        : `${maskedList.slice(0, 2).join(" / ")} 等共${maskedList.length}张`;

    let totalCostCny = null;
    if (action === "in") {
      totalCostCny = costCny !== null ? Number((costCny * qty).toFixed(2)) : null;
    } else {
      const costed = cards.filter((c) => c.cost_cny !== null && c.cost_cny !== undefined);
      if (costed.length > 0) {
        totalCostCny = Number(costed.reduce((s, c) => s + Number(c.cost_cny), 0).toFixed(2));
      }
    }

    const avgUnitCost =
      costCny !== null
        ? costCny
        : totalCostCny !== null && qty > 0
          ? Number((totalCostCny / qty).toFixed(2))
          : null;

    this.db
      .prepare(
        `INSERT INTO order_book (
          order_no, action, brand, country, face_value, currency, quantity,
          card_ids, codes_summary, cost_cny, total_cost_cny, ref_price_cny, profit_cny,
          source, note, actor, chat_id, event_date, event_month, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        orderNo,
        action,
        brand,
        country,
        Number(faceValue),
        currency,
        qty,
        JSON.stringify(cardIds),
        codesSummary,
        avgUnitCost,
        totalCostCny,
        refPriceCny,
        profitCny,
        source,
        note,
        actor,
        chatId,
        sh.date,
        sh.month,
        ts
      );

    const evStmt = this.db.prepare(
      `INSERT INTO stock_events (
        order_no, event_type, event_date, event_month,
        brand, country, face_value, currency,
        card_id, code_masked, cost_cny, ref_price_cny, profit_cny,
        source, note, actor, chat_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    const perCardProfit = profitCny !== null && qty > 0 ? Number((profitCny / qty).toFixed(2)) : null;
    const ledgerRows = [];
    for (const c of cards) {
      const cCost =
        c.cost_cny !== undefined && c.cost_cny !== null ? Number(c.cost_cny) : costCny;
      const cMasked = maskCode(c.code);
      evStmt.run(
        orderNo,
        action,
        sh.date,
        sh.month,
        brand,
        country,
        Number(faceValue),
        currency,
        c.id,
        cMasked,
        cCost,
        refPriceCny,
        perCardProfit,
        source || c.source || "",
        note || c.note || "",
        actor,
        chatId,
        ts
      );
      ledgerRows.push([
        sh.dateTime,
        sh.date,
        sh.month,
        orderNo,
        ACTION_LABEL[action] || action,
        brand,
        country,
        Number(faceValue),
        currency,
        c.id,
        c.code,
        cCost ?? "",
        refPriceCny ?? "",
        perCardProfit ?? "",
        source || c.source || "",
        note || c.note || "",
        actor,
        chatId,
      ]);
    }

    const plainCodesSummary = cards.map((c) => c.code).join(" / ");
    const orderCsvRow = [
      sh.dateTime,
      sh.date,
      sh.month,
      orderNo,
      ACTION_LABEL[action] || action,
      brand,
      country,
      Number(faceValue),
      currency,
      qty,
      plainCodesSummary,
      avgUnitCost ?? "",
      totalCostCny ?? "",
      refPriceCny ?? "",
      profitCny ?? "",
      source,
      note,
      actor,
      chatId,
    ];

    return { sh, orderCsvRow, ledgerRows };
  }

  _flushCsvArtifacts({ sh, orderCsvRow, ledgerRows }) {
    if (!this.logsDir) return;
    this._appendCsvRow(path.join(this.logsDir, "order_book.csv"), ORDER_BOOK_HEADERS, orderCsvRow);
    const ledgerPath = path.join(this.logsDir, "stock_ledger.csv");
    const dailyPath = path.join(this.logsDir, "daily", `${sh.date}.csv`);
    for (const row of ledgerRows) {
      this._appendCsvRow(ledgerPath, LEDGER_HEADERS, row);
      this._appendCsvRow(dailyPath, LEDGER_HEADERS, row);
    }
    this._rewriteStatsSummaryCsv();
  }

  _rewriteStatsSummaryCsv() {
    if (!this.logsDir) return;
    try {
      const rows = this.db
        .prepare(
          `SELECT
            event_month AS month,
            brand,
            country,
            face_value AS faceValue,
            currency,
            SUM(CASE WHEN event_type = 'in' THEN 1 ELSE 0 END) AS inCount,
            SUM(CASE WHEN event_type = 'out' THEN 1 ELSE 0 END) AS outCount,
            SUM(CASE WHEN event_type = 'return' THEN 1 ELSE 0 END) AS returnCount,
            SUM(CASE WHEN event_type = 'void' THEN 1 ELSE 0 END) AS voidCount,
            SUM(CASE WHEN event_type = 'in' THEN COALESCE(cost_cny, 0) ELSE 0 END) AS inCostCny,
            SUM(CASE WHEN event_type = 'out' THEN COALESCE(ref_price_cny, 0) ELSE 0 END) AS outRefCny
          FROM stock_events
          GROUP BY event_month, brand, country, face_value, currency
          ORDER BY event_month DESC, brand ASC, country ASC, face_value ASC`
        )
        .all();

      const availMap = new Map();
      for (const s of this.getInventorySummary()) {
        availMap.set(`${s.brand}|${s.country}|${Number(s.faceValue)}`, Number(s.count));
      }

      let content = "\uFEFF" + csvLine(STATS_HEADERS);
      for (const r of rows) {
        const curAvail = availMap.get(`${r.brand}|${r.country}|${Number(r.faceValue)}`) || 0;
        content += csvLine([
          r.month,
          r.brand,
          r.country,
          Number(r.faceValue),
          r.currency,
          Number(r.inCount || 0),
          Number(r.outCount || 0),
          Number(r.returnCount || 0),
          Number(r.voidCount || 0),
          curAvail,
          Number(r.inCostCny || 0).toFixed(2),
          Number(r.outRefCny || 0).toFixed(2),
        ]);
      }
      fs.writeFileSync(path.join(this.logsDir, "stats_summary.csv"), content, "utf8");
    } catch (err) {
      console.warn("⚠️ 更新 stats_summary.csv 失败:", err.message);
    }
  }

  getSetting(key, fallback = null) {
    const row = this.db.prepare(`SELECT value FROM kv_settings WHERE key = ?`).get(key);
    return row ? row.value : fallback;
  }

  setSetting(key, value) {
    this.db
      .prepare(
        `INSERT INTO kv_settings (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           updated_at = excluded.updated_at`
      )
      .run(key, String(value ?? ""), nowIso());
  }

  close() {
    this.db.close();
  }

  logOp({ action, actor = "", chatId = "", summary, detail = "" }) {
    const stmt = this.db.prepare(
      `INSERT INTO op_logs (action, actor, chat_id, summary, detail, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    );
    stmt.run(action, actor, chatId, summary, detail, nowIso());
  }

  /**
   * 单张或批量入库（事务原子去重 + 生成唯一 LK 订单号 + 落盘 CSV 日志）
   */
  addCards({
    brand,
    country,
    faceValue,
    currency,
    codes,
    costCny = null,
    costUsd = null,
    source = "",
    note = "",
    actor = "",
    chatId = "",
  }) {
    const cleanedCodes = [];
    const seenInput = new Set();
    const duplicates = [];

    for (const raw of codes) {
      const code = String(raw || "").trim();
      if (!code) continue;
      if (seenInput.has(code)) {
        duplicates.push(code);
        continue;
      }
      seenInput.add(code);
      cleanedCodes.push(code);
    }

    const inserted = [];
    const ts = nowIso();
    let orderNo = "";
    let csvPayload = null;

    const insertStmt = this.db.prepare(`
      INSERT OR IGNORE INTO cards
        (brand, country, face_value, currency, code, cost_cny, cost_usd, source, note, status, created_by, created_at, order_no)
      VALUES
        (?, ?, ?, ?, ?, ?, ?, ?, ?, 'available', ?, ?, ?)
    `);

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const tentativeOrderNo = this.generateOrderNo();
      for (const code of cleanedCodes) {
        const res = insertStmt.run(
          brand,
          country,
          faceValue,
          currency,
          code,
          costCny,
          costUsd,
          source,
          note,
          actor,
          ts,
          tentativeOrderNo
        );
        if (Number(res.changes) > 0) {
          inserted.push({
            id: Number(res.lastInsertRowid),
            code,
            cost_cny: costCny,
            source,
            note,
          });
        } else {
          duplicates.push(code);
        }
      }

      if (inserted.length > 0) {
        orderNo = tentativeOrderNo;
        csvPayload = this._recordOrderAndEvents({
          orderNo,
          action: "in",
          brand,
          country,
          faceValue,
          currency,
          cards: inserted,
          costCny,
          source,
          note,
          actor,
          chatId,
          ts,
        });

        this.logOp({
          action: "stock_in",
          actor,
          chatId,
          summary: `入库 ${country} ${faceValue} ${currency} × ${inserted.length}（单号 ${orderNo}）`,
          detail: JSON.stringify({
            orderNo,
            ids: inserted.map((x) => x.id),
            costCny,
            costUsd,
            source,
            note,
          }),
        });
      }
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore
      }
      throw err;
    }

    if (csvPayload) {
      this._flushCsvArtifacts(csvPayload);
    }

    const skuStats = this.getSkuStats(brand, country, faceValue);
    return { orderNo, inserted, duplicates, skuStats };
  }

  /**
   * 库存分类聚合汇总（仅统计 available）
   */
  getInventorySummary({ brand = null, country = null, faceValue = null } = {}) {
    const conds = ["status = 'available'"];
    const params = [];
    if (brand) {
      conds.push("brand = ?");
      params.push(brand);
    }
    if (country) {
      conds.push("country = ?");
      params.push(country);
    }
    if (faceValue !== null && faceValue !== undefined) {
      conds.push("ABS(face_value - ?) < 1e-6");
      params.push(Number(faceValue));
    }

    const sql = `
      SELECT
        brand,
        country,
        face_value AS faceValue,
        currency,
        COUNT(*) AS count,
        SUM(CASE WHEN cost_cny IS NOT NULL THEN 1 ELSE 0 END) AS costCount,
        AVG(cost_cny) AS avgCostCny,
        SUM(COALESCE(cost_cny, 0)) AS totalCostCny,
        AVG(cost_usd) AS avgCostUsd
      FROM cards
      WHERE ${conds.join(" AND ")}
      GROUP BY brand, country, face_value, currency
      ORDER BY brand ASC, country ASC, face_value ASC
    `;
    return this.db.prepare(sql).all(...params);
  }

  /**
   * 单个精确规格在库统计
   */
  getSkuStats(brand, country, faceValue) {
    const row = this.db
      .prepare(
        `SELECT
          COUNT(*) AS count,
          SUM(CASE WHEN cost_cny IS NOT NULL THEN 1 ELSE 0 END) AS costCount,
          AVG(cost_cny) AS avgCostCny,
          SUM(COALESCE(cost_cny, 0)) AS totalCostCny,
          AVG(cost_usd) AS avgCostUsd,
          MIN(cost_cny) AS minCostCny,
          MAX(cost_cny) AS maxCostCny
        FROM cards
        WHERE status = 'available'
          AND brand = ?
          AND country = ?
          AND ABS(face_value - ?) < 1e-6`
      )
      .get(brand, country, Number(faceValue));
    return {
      count: Number(row?.count || 0),
      costCount: Number(row?.costCount || 0),
      avgCostCny:
        row?.avgCostCny !== null && row?.avgCostCny !== undefined ? Number(row.avgCostCny) : null,
      totalCostCny: Number(row?.totalCostCny || 0),
      avgCostUsd:
        row?.avgCostUsd !== null && row?.avgCostUsd !== undefined ? Number(row.avgCostUsd) : null,
      minCostCny:
        row?.minCostCny !== null && row?.minCostCny !== undefined ? Number(row.minCostCny) : null,
      maxCostCny:
        row?.maxCostCny !== null && row?.maxCostCny !== undefined ? Number(row.maxCostCny) : null,
    };
  }

  /**
   * 原子 FIFO 提取出库（防止并发重发同一张卡 + 绑定唯一 LK 订单号 + 落盘 CSV 日志）
   */
  extractCards({
    brand,
    country,
    faceValue,
    quantity = 1,
    actor = "",
    chatId = "",
    note = "",
    refPriceCny = null,
    platformFeeRate = 0.016,
  }) {
    const qty = Math.max(1, Math.floor(Number(quantity) || 1));
    let csvPayload = null;
    let result = null;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const availRow = this.db
        .prepare(
          `SELECT COUNT(*) AS cnt
           FROM cards
           WHERE status = 'available'
             AND brand = ?
             AND country = ?
             AND ABS(face_value - ?) < 1e-6`
        )
        .get(brand, country, Number(faceValue));
      const availableCount = Number(availRow?.cnt || 0);

      if (availableCount < qty) {
        this.db.exec("ROLLBACK");
        return { ok: false, reason: "insufficient", availableCount, requested: qty };
      }

      const picked = this.db
        .prepare(
          `SELECT *
           FROM cards
           WHERE status = 'available'
             AND brand = ?
             AND country = ?
             AND ABS(face_value - ?) < 1e-6
           ORDER BY id ASC
           LIMIT ?`
        )
        .all(brand, country, Number(faceValue), qty);

      const orderNo = this.generateOrderNo();
      const ts = nowIso();
      const updStmt = this.db.prepare(
        `UPDATE cards
         SET status = 'extracted',
             extracted_at = ?,
             extracted_by = ?,
             extract_note = ?,
             extract_batch = ?,
             sold_price_cny = ?
         WHERE id = ? AND status = 'available'`
      );

      for (const card of picked) {
        const res = updStmt.run(ts, actor, note, orderNo, refPriceCny, card.id);
        if (Number(res.changes) !== 1) {
          throw new Error(`并发冲突：卡片 #${card.id} 状态已变更`);
        }
      }

      // 若全部已录成本且有参考售价，计算预计净利写入台账
      let profitCny = null;
      const costed = picked.filter((c) => c.cost_cny !== null && c.cost_cny !== undefined);
      if (costed.length === picked.length && refPriceCny !== null) {
        const totalCost = costed.reduce((s, c) => s + Number(c.cost_cny), 0);
        const totalRev = Number(refPriceCny) * picked.length;
        profitCny = Number((totalRev - totalCost - totalRev * platformFeeRate).toFixed(2));
      }

      csvPayload = this._recordOrderAndEvents({
        orderNo,
        action: "out",
        brand,
        country,
        faceValue,
        currency: picked[0].currency,
        cards: picked,
        refPriceCny,
        profitCny,
        note,
        actor,
        chatId,
        ts,
      });

      const remaining = availableCount - picked.length;
      this.logOp({
        action: "extract",
        actor,
        chatId,
        summary: `出库 ${country} ${faceValue} ${picked[0].currency} × ${picked.length}（单号 ${orderNo}）`,
        detail: JSON.stringify({
          orderNo,
          ids: picked.map((c) => c.id),
          note,
          refPriceCny,
          profitCny,
        }),
      });

      this.db.exec("COMMIT");
      result = {
        ok: true,
        orderNo,
        batchId: orderNo,
        cards: picked,
        remaining,
      };
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // 事务已回滚时忽略
      }
      throw err;
    }

    if (csvPayload) {
      this._flushCsvArtifacts(csvPayload);
    }
    return result;
  }

  /**
   * 退回已提取的卡到可售库存：支持 订单号(LK... / EX-...)、卡片ID(#12/12)、完整卡密或后4~8位尾号
   */
  returnCards({ identifier, actor = "", chatId = "" }) {
    const raw = String(identifier || "").trim();
    if (!raw) return { ok: false, reason: "empty" };

    let csvPayload = null;
    let result = null;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      let matches = [];
      const idMatch = raw.match(/^#?(\d+)$/);
      if (idMatch) {
        matches = this.db
          .prepare(`SELECT * FROM cards WHERE id = ? AND status = 'extracted'`)
          .all(Number(idMatch[1]));
      } else if (/^(?:LK\d{12}|EX-)/i.test(raw)) {
        matches = this.db
          .prepare(
            `SELECT * FROM cards WHERE UPPER(extract_batch) = UPPER(?) AND status = 'extracted' ORDER BY id ASC`
          )
          .all(raw);
      } else {
        matches = this.db
          .prepare(`SELECT * FROM cards WHERE code = ? AND status = 'extracted'`)
          .all(raw);
        if (!matches.length && raw.length >= 4) {
          matches = this.db
            .prepare(
              `SELECT * FROM cards WHERE status = 'extracted' AND code LIKE ? ORDER BY id DESC LIMIT 6`
            )
            .all(`%${raw}`);
          if (matches.length > 1) {
            this.db.exec("ROLLBACK");
            return { ok: false, reason: "ambiguous", matches };
          }
        }
      }

      if (!matches.length) {
        this.db.exec("ROLLBACK");
        return { ok: false, reason: "not_found" };
      }

      const upd = this.db.prepare(
        `UPDATE cards
         SET status = 'available',
             extracted_at = NULL,
             extracted_by = '',
             extract_note = '',
             extract_batch = '',
             sold_price_cny = NULL
         WHERE id = ? AND status = 'extracted'`
      );
      for (const c of matches) {
        upd.run(c.id);
      }

      const orderNo = this.generateOrderNo();
      const first = matches[0];
      csvPayload = this._recordOrderAndEvents({
        orderNo,
        action: "return",
        brand: first.brand,
        country: first.country,
        faceValue: first.face_value,
        currency: first.currency,
        cards: matches,
        note: `原单:${raw}`,
        actor,
        chatId,
      });

      this.logOp({
        action: "return",
        actor,
        chatId,
        summary: `退回库存 ${matches.length} 张（原标识 ${raw}，新单号 ${orderNo}）`,
        detail: JSON.stringify({ orderNo, ref: raw, ids: matches.map((c) => c.id) }),
      });

      this.db.exec("COMMIT");
      const skuStats = this.getSkuStats(first.brand, first.country, first.face_value);
      result = { ok: true, orderNo, cards: matches, remaining: skuStats.count };
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore
      }
      throw err;
    }

    if (csvPayload) {
      this._flushCsvArtifacts(csvPayload);
    }
    return result;
  }

  /**
   * 作废卡片（坏卡/已自用），支持卡片 ID 或完整卡密
   */
  voidCard({ identifier, actor = "", chatId = "", note = "" }) {
    const raw = String(identifier || "").trim();
    if (!raw) return { ok: false, reason: "empty" };

    let csvPayload = null;
    let result = null;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      let card = null;
      const idMatch = raw.match(/^#?(\d+)$/);
      if (idMatch) {
        card = this.db
          .prepare(`SELECT * FROM cards WHERE id = ? AND status != 'void'`)
          .get(Number(idMatch[1]));
      } else {
        card = this.db
          .prepare(`SELECT * FROM cards WHERE code = ? AND status != 'void'`)
          .get(raw);
      }

      if (!card) {
        this.db.exec("ROLLBACK");
        return { ok: false, reason: "not_found" };
      }

      const mergedNote = note
        ? card.note
          ? `${card.note} | 作废:${note}`
          : `作废:${note}`
        : card.note;
      this.db
        .prepare(`UPDATE cards SET status = 'void', note = ? WHERE id = ?`)
        .run(mergedNote, card.id);

      const orderNo = this.generateOrderNo();
      csvPayload = this._recordOrderAndEvents({
        orderNo,
        action: "void",
        brand: card.brand,
        country: card.country,
        faceValue: card.face_value,
        currency: card.currency,
        cards: [card],
        note,
        actor,
        chatId,
      });

      this.logOp({
        action: "void",
        actor,
        chatId,
        summary: `作废卡片 #${card.id} (${card.country} ${card.face_value}，单号 ${orderNo})`,
        detail: JSON.stringify({ orderNo, id: card.id, note }),
      });

      this.db.exec("COMMIT");
      const skuStats = this.getSkuStats(card.brand, card.country, card.face_value);
      result = { ok: true, orderNo, card, remaining: skuStats.count };
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore
      }
      throw err;
    }

    if (csvPayload) {
      this._flushCsvArtifacts(csvPayload);
    }
    return result;
  }

  /**
   * 按订单编号查询订单簿详情
   */
  getOrderByNo(orderNo) {
    const clean = String(orderNo || "").trim().toUpperCase();
    if (!clean) return null;
    return (
      this.db.prepare(`SELECT * FROM order_book WHERE UPPER(order_no) = ?`).get(clean) || null
    );
  }

  /**
   * 查询订单簿列表
   */
  listOrders({ limit = 50, action = null, country = null, dateFrom = null, dateTo = null } = {}) {
    const conds = [];
    const params = [];
    if (action) {
      conds.push("action = ?");
      params.push(action);
    }
    if (country) {
      conds.push("country = ?");
      params.push(country.toUpperCase());
    }
    if (dateFrom) {
      conds.push("event_date >= ?");
      params.push(dateFrom);
    }
    if (dateTo) {
      conds.push("event_date <= ?");
      params.push(dateTo);
    }
    const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
    const lim = Math.min(200, Math.max(1, Number(limit) || 50));
    params.push(lim);
    return this.db
      .prepare(`SELECT * FROM order_book ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params);
  }

  /**
   * 按时间范围、国家、面值聚合统计进出库明细与当前余量
   */
  getStockStats({
    dateFrom = null,
    dateTo = null,
    month = null,
    brand = null,
    country = null,
    faceValue = null,
  } = {}) {
    const conds = [];
    const params = [];
    if (dateFrom) {
      conds.push("event_date >= ?");
      params.push(dateFrom);
    }
    if (dateTo) {
      conds.push("event_date <= ?");
      params.push(dateTo);
    }
    if (month) {
      conds.push("event_month = ?");
      params.push(month);
    }
    if (brand) {
      conds.push("brand = ?");
      params.push(brand);
    }
    if (country) {
      conds.push("country = ?");
      params.push(country.toUpperCase());
    }
    if (faceValue !== null && faceValue !== undefined) {
      conds.push("ABS(face_value - ?) < 1e-6");
      params.push(Number(faceValue));
    }

    const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT
          brand,
          country,
          face_value AS faceValue,
          currency,
          SUM(CASE WHEN event_type = 'in' THEN 1 ELSE 0 END) AS inCount,
          SUM(CASE WHEN event_type = 'out' THEN 1 ELSE 0 END) AS outCount,
          SUM(CASE WHEN event_type = 'return' THEN 1 ELSE 0 END) AS returnCount,
          SUM(CASE WHEN event_type = 'void' THEN 1 ELSE 0 END) AS voidCount,
          SUM(CASE WHEN event_type = 'in' THEN COALESCE(cost_cny, 0) ELSE 0 END) AS inCostCny,
          SUM(CASE WHEN event_type = 'out' THEN COALESCE(ref_price_cny, 0) ELSE 0 END) AS outRefCny,
          SUM(CASE WHEN event_type = 'out' THEN COALESCE(profit_cny, 0) ELSE 0 END) AS outProfitCny
        FROM stock_events
        ${where}
        GROUP BY brand, country, face_value, currency
        ORDER BY country ASC, face_value ASC`
      )
      .all(...params);

    const invRows = this.getInventorySummary({ brand, country, faceValue });
    const availMap = new Map();
    for (const s of invRows) {
      availMap.set(`${s.brand}|${s.country}|${Number(s.faceValue)}`, Number(s.count));
    }

    const items = rows.map((r) => ({
      brand: r.brand,
      country: r.country,
      faceValue: Number(r.faceValue),
      currency: r.currency,
      inCount: Number(r.inCount || 0),
      outCount: Number(r.outCount || 0),
      returnCount: Number(r.returnCount || 0),
      voidCount: Number(r.voidCount || 0),
      currentStock: availMap.get(`${r.brand}|${r.country}|${Number(r.faceValue)}`) || 0,
      inCostCny: Number(Number(r.inCostCny || 0).toFixed(2)),
      outRefCny: Number(Number(r.outRefCny || 0).toFixed(2)),
      outProfitCny: Number(Number(r.outProfitCny || 0).toFixed(2)),
    }));

    const totals = items.reduce(
      (acc, it) => {
        acc.inCount += it.inCount;
        acc.outCount += it.outCount;
        acc.returnCount += it.returnCount;
        acc.voidCount += it.voidCount;
        acc.inCostCny += it.inCostCny;
        acc.outRefCny += it.outRefCny;
        acc.outProfitCny += it.outProfitCny;
        return acc;
      },
      {
        inCount: 0,
        outCount: 0,
        returnCount: 0,
        voidCount: 0,
        inCostCny: 0,
        outRefCny: 0,
        outProfitCny: 0,
        currentStock: invRows.reduce((s, r) => s + Number(r.count || 0), 0),
      }
    );

    return { items, totals };
  }

  /**
   * 按日趋势统计（用于时间维度查看）
   */
  getDailyStats({ dateFrom = null, dateTo = null, country = null, limit = 30 } = {}) {
    const conds = [];
    const params = [];
    if (dateFrom) {
      conds.push("event_date >= ?");
      params.push(dateFrom);
    }
    if (dateTo) {
      conds.push("event_date <= ?");
      params.push(dateTo);
    }
    if (country) {
      conds.push("country = ?");
      params.push(country.toUpperCase());
    }
    const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
    params.push(Math.min(90, Math.max(1, Number(limit) || 30)));
    return this.db
      .prepare(
        `SELECT
          event_date AS date,
          SUM(CASE WHEN event_type = 'in' THEN 1 ELSE 0 END) AS inCount,
          SUM(CASE WHEN event_type = 'out' THEN 1 ELSE 0 END) AS outCount,
          SUM(CASE WHEN event_type = 'return' THEN 1 ELSE 0 END) AS returnCount,
          SUM(CASE WHEN event_type = 'void' THEN 1 ELSE 0 END) AS voidCount
        FROM stock_events
        ${where}
        GROUP BY event_date
        ORDER BY event_date DESC
        LIMIT ?`
      )
      .all(...params);
  }

  listCards({
    status = "available",
    brand = null,
    country = null,
    faceValue = null,
    limit = 100,
  } = {}) {
    const conds = [];
    const params = [];
    if (status && status !== "all") {
      conds.push("status = ?");
      params.push(status);
    }
    if (brand) {
      conds.push("brand = ?");
      params.push(brand);
    }
    if (country) {
      conds.push("country = ?");
      params.push(country);
    }
    if (faceValue !== null && faceValue !== undefined) {
      conds.push("ABS(face_value - ?) < 1e-6");
      params.push(Number(faceValue));
    }
    const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
    const lim = Math.min(500, Math.max(1, Number(limit) || 100));
    params.push(lim);
    return this.db
      .prepare(`SELECT * FROM cards ${where} ORDER BY id DESC LIMIT ?`)
      .all(...params);
  }

  getRecentLogs(limit = 10) {
    const lim = Math.min(50, Math.max(1, Number(limit) || 10));
    return this.db.prepare(`SELECT * FROM op_logs ORDER BY id DESC LIMIT ?`).all(lim);
  }

  getPricingRule(brand, country) {
    const key = `${brand}:${country}`;
    return this.db.prepare(`SELECT * FROM pricing_rules WHERE rule_key = ?`).get(key) || null;
  }

  listPricingRules() {
    return this.db
      .prepare(`SELECT * FROM pricing_rules ORDER BY brand ASC, country ASC`)
      .all();
  }

  setPricingRule({
    brand,
    country,
    marginFactor = undefined,
    baseSite = undefined,
    actor = "",
    chatId = "",
  }) {
    const key = `${brand}:${country}`;
    const existing = this.getPricingRule(brand, country);
    const nextMargin = marginFactor !== undefined ? marginFactor : existing?.margin_factor ?? null;
    const nextSite = baseSite !== undefined ? baseSite : existing?.base_site ?? null;
    const ts = nowIso();

    this.db
      .prepare(
        `INSERT INTO pricing_rules (rule_key, brand, country, margin_factor, base_site, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(rule_key) DO UPDATE SET
           margin_factor = excluded.margin_factor,
           base_site = excluded.base_site,
           updated_at = excluded.updated_at`
      )
      .run(key, brand, country, nextMargin, nextSite, ts);

    this.logOp({
      action: marginFactor !== undefined ? "set_margin" : "set_base_site",
      actor,
      chatId,
      summary: `更新定价规则 ${key}: margin=${nextMargin ?? "默认"}, baseSite=${nextSite || "auto"}`,
    });
    return this.getPricingRule(brand, country);
  }

  // ==================== Bitrefill 采购审计与幂等锁 ====================

  _parseJsonArray(raw) {
    try {
      const parsed = JSON.parse(raw || "[]");
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  _calcBitrefillCardCost(row, cards, cardFv) {
    const qty = Math.max(1, Number(row.quantity || cards.length || 1));
    const items = this._parseJsonArray(row.items_json);
    const itemsTotal = items.reduce(
      (s, it) => s + Number(it?.value || 0) * Math.max(1, Number(it?.quantity || 1)),
      0
    );
    const cardsTotal = cards.reduce((s, c) => s + Number(c?.faceValue || 0), 0);
    const totalFace =
      itemsTotal > 0
        ? itemsTotal
        : cardsTotal > 0 && cards.every((c) => Number(c?.faceValue) > 0)
          ? cardsTotal
          : Number(row.face_value || 0) * qty;
    const share = totalFace > 0 && Number(cardFv) > 0 ? Number(cardFv) / totalFace : 1 / qty;
    const payDecimals = String(row.pay_currency || "").toUpperCase() === "BTC" ? 8 : 4;
    const unitPay =
      row.pay_price !== null && row.pay_price !== undefined
        ? Number((Number(row.pay_price) * share).toFixed(payDecimals))
        : null;
    const unitCny =
      row.pay_price_cny !== null && row.pay_price_cny !== undefined
        ? Number((Number(row.pay_price_cny) * share).toFixed(2))
        : null;
    return { unitPay, unitCny };
  }

  _rewriteBitrefillCsv() {
    if (!this.logsDir) return;
    try {
      const rows = this.db
        .prepare(`SELECT * FROM bitrefill_orders ORDER BY id ASC`)
        .all();
      let content = "\uFEFF" + csvLine(BITREFILL_CSV_HEADERS);
      for (const r of rows) {
        const sh = getShanghaiTimeParts(r.completed_at || r.paid_at || r.created_at);
        const cards = this._parseJsonArray(r.cards_json);

        const deliveryLabel = r.auto_stock_in ? "采购并入库" : "默认直发";
        const statusLabel = BITREFILL_STATUS_LABEL[r.status] || r.status;

        if (cards.length > 0) {
          for (const c of cards) {
            const cardFv = Number(c.faceValue) > 0 ? Number(c.faceValue) : Number(r.face_value);
            const { unitPay, unitCny } = this._calcBitrefillCardCost(r, cards, cardFv);
            content += csvLine([
              sh.dateTime,
              sh.date,
              r.country,
              r.brand,
              r.product_name || r.product_id,
              cardFv,
              r.currency,
              c.code || "",
              c.pin || "",
              c.link || "",
              r.is_test ? 0 : unitPay ?? "",
              r.is_test ? "FREE" : r.pay_currency || "",
              r.is_test ? 0 : unitCny ?? "",
              c.status === "delivered" ? "已出卡" : `${statusLabel}(${c.status || "异常"})`,
              deliveryLabel,
              r.is_test ? "是" : "否",
              r.confirm_code,
              r.invoice_id,
              c.orderId || "",
              r.actor || "",
              r.chat_id || "",
              c.error || r.error_msg || r.note || "",
            ]);
          }
        } else {
          content += csvLine([
            sh.dateTime,
            sh.date,
            r.country,
            r.brand,
            r.product_name || r.product_id,
            Number(r.face_value),
            r.currency,
            "",
            "",
            "",
            r.is_test ? 0 : r.pay_price ?? "",
            r.is_test ? "FREE" : r.pay_currency || "",
            r.is_test ? 0 : r.pay_price_cny ?? "",
            statusLabel,
            deliveryLabel,
            r.is_test ? "是" : "否",
            r.confirm_code,
            r.invoice_id,
            "",
            r.actor || "",
            r.chat_id || "",
            r.error_msg || r.note || "",
          ]);
        }
      }
      fs.writeFileSync(path.join(this.logsDir, "bitrefill_purchases.csv"), content, "utf8");
    } catch (err) {
      console.warn("⚠️ 写入 bitrefill_purchases.csv 失败:", err.message);
    }
  }

  generateConfirmCode() {
    const activeStmt = this.db.prepare(
      `SELECT 1 FROM bitrefill_orders WHERE confirm_code = ? AND status IN ('pending_confirm', 'paying')`
    );
    for (let i = 0; i < 40; i++) {
      const code = String(crypto.randomInt(1000, 10000));
      if (!activeStmt.get(code)) return code;
    }
    return String(crypto.randomInt(100000, 1000000));
  }

  createBitrefillOrder({
    invoiceId,
    account = 1,
    confirmCode = null,
    isTest = false,
    brand,
    country,
    productId,
    productName = "",
    faceValue,
    currency,
    quantity = 1,
    items = [],
    payPrice = null,
    payCurrency = "",
    payPriceCny = null,
    autoStockIn = false,
    orderIds = [],
    note = "",
    actor = "",
    chatId = "",
    ttlSec = 180,
  }) {
    const now = Date.now();
    const ts = new Date(now).toISOString();
    const expiresAt = new Date(now + Math.max(30, Number(ttlSec) || 180) * 1000).toISOString();
    const code = confirmCode || this.generateConfirmCode();
    const accNo = Number(account) === 2 ? 2 : 1;
    const itemsArr = Array.isArray(items) ? items : [];

    this.db
      .prepare(
        `INSERT INTO bitrefill_orders (
          confirm_code, invoice_id, account, status, is_test, brand, country,
          product_id, product_name, face_value, currency, quantity,
          pay_price, pay_currency, pay_price_cny, auto_stock_in,
          items_json, order_ids_json, cards_json, note, actor, chat_id, expires_at, created_at
        ) VALUES (?, ?, ?, 'pending_confirm', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, ?)`
      )
      .run(
        code,
        String(invoiceId),
        accNo,
        isTest ? 1 : 0,
        brand,
        country,
        productId,
        productName,
        Number(faceValue),
        currency,
        Number(quantity) || 1,
        payPrice !== null && payPrice !== undefined ? Number(payPrice) : null,
        String(payCurrency || ""),
        payPriceCny !== null && payPriceCny !== undefined ? Number(payPriceCny) : null,
        autoStockIn ? 1 : 0,
        JSON.stringify(itemsArr),
        JSON.stringify(orderIds || []),
        String(note || ""),
        String(actor || ""),
        String(chatId || ""),
        expiresAt,
        ts
      );

    this.logOp({
      action: "bf_precreate",
      actor,
      chatId,
      summary: `Bitrefill${accNo === 2 ? "[账号2]" : ""} 预下单 ${isTest ? "[测试] " : ""}${country} ${faceValue}${currency}×${quantity} (码:${code})`,
      detail: JSON.stringify({ account: accNo, invoiceId, payPrice, payCurrency }),
    });
    this._rewriteBitrefillCsv();
    return this.getBitrefillOrder(invoiceId);
  }

  getBitrefillOrder(identifier) {
    const key = String(identifier || "").trim();
    if (!key) return null;

    // 1. 精确匹配 invoice_id
    let row = this.db
      .prepare(`SELECT * FROM bitrefill_orders WHERE invoice_id = ?`)
      .get(key);
    if (row) return row;

    // 2. 精确匹配 4~6 位确认码（优先待确认状态，再按最新 id）
    if (/^\d{4,6}$/.test(key)) {
      row = this.db
        .prepare(
          `SELECT * FROM bitrefill_orders
           WHERE confirm_code = ?
           ORDER BY CASE WHEN status = 'pending_confirm' THEN 0 ELSE 1 END, id DESC
           LIMIT 1`
        )
        .get(key);
      if (row) return row;
    }

    // 3. 前缀匹配 invoice_id（至少 6 字符）
    if (key.length >= 6) {
      row = this.db
        .prepare(`SELECT * FROM bitrefill_orders WHERE invoice_id LIKE ? ORDER BY id DESC LIMIT 1`)
        .get(`${key}%`);
      if (row) return row;
    }

    return null;
  }

  /**
   * 原子抢占支付锁：只有 pending_confirm 且未过期才能转为 paying，防并发/重试双扣
   */
  claimBitrefillOrderForPay(identifier, { nowMs = Date.now() } = {}) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.getBitrefillOrder(identifier);
      if (!row) {
        this.db.exec("ROLLBACK");
        return { ok: false, reason: "not_found" };
      }

      if (row.status !== "pending_confirm") {
        this.db.exec("ROLLBACK");
        return { ok: false, reason: "invalid_status", order: row };
      }

      const expMs = new Date(row.expires_at).getTime();
      if (Number.isFinite(expMs) && nowMs > expMs) {
        this.db
          .prepare(`UPDATE bitrefill_orders SET status = 'expired' WHERE id = ? AND status = 'pending_confirm'`)
          .run(row.id);
        this.db.exec("COMMIT");
        this._rewriteBitrefillCsv();
        return { ok: false, reason: "expired", order: { ...row, status: "expired" } };
      }

      const paidAt = new Date(nowMs).toISOString();
      const res = this.db
        .prepare(
          `UPDATE bitrefill_orders
           SET status = 'paying', paid_at = ?
           WHERE id = ? AND status = 'pending_confirm'`
        )
        .run(paidAt, row.id);

      if (!res.changes) {
        this.db.exec("ROLLBACK");
        return { ok: false, reason: "already_claimed", order: row };
      }

      this.db.exec("COMMIT");
      return { ok: true, order: { ...row, status: "paying", paid_at: paidAt } };
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore
      }
      throw err;
    }
  }

  cancelBitrefillOrder(identifier, { actor = "", chatId = "" } = {}) {
    const row = this.getBitrefillOrder(identifier);
    if (!row) return { ok: false, reason: "not_found" };
    if (row.status !== "pending_confirm") {
      return { ok: false, reason: "invalid_status", order: row };
    }
    this.db
      .prepare(`UPDATE bitrefill_orders SET status = 'cancelled' WHERE id = ? AND status = 'pending_confirm'`)
      .run(row.id);
    this.logOp({
      action: "bf_cancel",
      actor,
      chatId,
      summary: `取消 Bitrefill 预下单 ${row.country} ${row.face_value}${row.currency} (码:${row.confirm_code})`,
    });
    this._rewriteBitrefillCsv();
    return { ok: true, order: { ...row, status: "cancelled" } };
  }

  updateBitrefillOrderResult(
    invoiceId,
    {
      status,
      orderIds = undefined,
      cards = undefined,
      stockOrderNo = undefined,
      errorMsg = undefined,
      completedAt = nowIso(),
    }
  ) {
    const existing = this.getBitrefillOrder(invoiceId);
    if (!existing) return null;

    const nextOrderIds =
      orderIds !== undefined ? JSON.stringify(orderIds) : existing.order_ids_json;
    const nextCards = cards !== undefined ? JSON.stringify(cards) : existing.cards_json;
    const nextStockNo =
      stockOrderNo !== undefined ? String(stockOrderNo || "") : existing.stock_order_no;
    const nextErr = errorMsg !== undefined ? String(errorMsg || "") : existing.error_msg;

    this.db
      .prepare(
        `UPDATE bitrefill_orders
         SET status = ?, order_ids_json = ?, cards_json = ?, stock_order_no = ?, error_msg = ?, completed_at = ?
         WHERE invoice_id = ?`
      )
      .run(status, nextOrderIds, nextCards, nextStockNo, nextErr, completedAt, existing.invoice_id);

    this.logOp({
      action: `bf_${status}`,
      actor: existing.actor,
      chatId: existing.chat_id,
      summary: `Bitrefill 采购${BITREFILL_STATUS_LABEL[status] || status}: ${existing.country} ${existing.face_value}${existing.currency}×${existing.quantity} (${existing.invoice_id.slice(0, 8)})`,
      detail: nextErr || "",
    });
    this._rewriteBitrefillCsv();
    return this.getBitrefillOrder(existing.invoice_id);
  }

  listBitrefillOrders({ limit = 20 } = {}) {
    const lim = Math.min(100, Math.max(1, Number(limit) || 20));
    return this.db
      .prepare(`SELECT * FROM bitrefill_orders ORDER BY id DESC LIMIT ?`)
      .all(lim);
  }

  /**
   * 展开为逐张兑换码明细（供管理后台专用表格查看与一键复制，无需入库）
   */
  listBitrefillCodeRecords({ limit = 100 } = {}) {
    const orders = this.listBitrefillOrders({ limit: Math.min(100, limit) });
    const flat = [];
    for (const r of orders) {
      const timeIso = r.completed_at || r.paid_at || r.created_at;
      const sh = getShanghaiTimeParts(timeIso);
      const cards = this._parseJsonArray(r.cards_json);

      if (cards.length > 0) {
        for (const c of cards) {
          const cardFv = Number(c.faceValue) > 0 ? Number(c.faceValue) : Number(r.face_value);
          const { unitPay, unitCny } = this._calcBitrefillCardCost(r, cards, cardFv);
          flat.push({
            time: sh.dateTime,
            account: Number(r.account || 1),
            country: r.country,
            brand: r.brand,
            productName: r.product_name || r.product_id,
            faceValue: cardFv,
            currency: r.currency,
            code: c.code || "",
            pin: c.pin || "",
            link: c.link || "",
            unitPay: r.is_test ? 0 : unitPay,
            payCurrency: r.is_test ? "FREE" : r.pay_currency || "",
            unitCny: r.is_test ? 0 : unitCny,
            status: c.status === "delivered" ? "delivered" : r.status,
            statusLabel:
              c.status === "delivered"
                ? "已出卡"
                : BITREFILL_STATUS_LABEL[r.status] || r.status,
            isTest: Boolean(r.is_test),
            confirmCode: r.confirm_code,
            invoiceId: r.invoice_id,
            orderId: c.orderId || "",
            actor: r.actor || "",
            chatId: r.chat_id || "",
            note: c.error || r.error_msg || r.note || "",
          });
        }
      } else {
        flat.push({
          time: sh.dateTime,
          account: Number(r.account || 1),
          country: r.country,
          brand: r.brand,
          productName: r.product_name || r.product_id,
          faceValue: Number(r.face_value),
          currency: r.currency,
          code: "",
          pin: "",
          link: "",
          unitPay: r.is_test ? 0 : r.pay_price ?? null,
          payCurrency: r.is_test ? "FREE" : r.pay_currency || "",
          unitCny: r.is_test ? 0 : r.pay_price_cny ?? null,
          status: r.status,
          statusLabel: BITREFILL_STATUS_LABEL[r.status] || r.status,
          isTest: Boolean(r.is_test),
          confirmCode: r.confirm_code,
          invoiceId: r.invoice_id,
          orderId: "",
          actor: r.actor || "",
          chatId: r.chat_id || "",
          note: r.error_msg || r.note || "",
        });
      }
      if (flat.length >= limit) break;
    }
    return flat.slice(0, limit);
  }

  // ==================== 待办事项提醒管理 ====================

  addTodo({ content, actor = "", chatId = "" }) {
    const clean = String(content || "").trim();
    if (!clean) throw new Error("待办内容不能为空");
    const ts = nowIso();
    const res = this.db
      .prepare(
        `INSERT INTO todos (content, status, actor, chat_id, created_at)
         VALUES (?, 'open', ?, ?, ?)`
      )
      .run(clean, String(actor || ""), String(chatId || ""), ts);
    const id = Number(res.lastInsertRowid);
    this.logOp({
      action: "todo_add",
      actor,
      chatId,
      summary: `新增待办 #${id}: ${clean.slice(0, 60)}`,
    });
    return this.db.prepare(`SELECT * FROM todos WHERE id = ?`).get(id);
  }

  listTodos({ status = "open", limit = 30 } = {}) {
    const lim = Math.min(100, Math.max(1, Number(limit) || 30));
    if (status === "all") {
      return this.db
        .prepare(`SELECT * FROM todos ORDER BY CASE WHEN status = 'open' THEN 0 ELSE 1 END, id ASC LIMIT ?`)
        .all(lim);
    }
    return this.db
      .prepare(`SELECT * FROM todos WHERE status = ? ORDER BY id ASC LIMIT ?`)
      .all(status, lim);
  }

  completeTodo(identifier, { actor = "", chatId = "" } = {}) {
    const raw = String(identifier || "").trim().replace(/^#/, "");
    const id = Number(raw);
    if (!Number.isInteger(id) || id <= 0) {
      return { ok: false, reason: "invalid_id" };
    }
    const existing = this.db.prepare(`SELECT * FROM todos WHERE id = ?`).get(id);
    if (!existing) return { ok: false, reason: "not_found" };
    if (existing.status !== "open") {
      return { ok: false, reason: "already_done", todo: existing };
    }
    const ts = nowIso();
    this.db
      .prepare(`UPDATE todos SET status = 'done', done_at = ? WHERE id = ?`)
      .run(ts, id);
    this.logOp({
      action: "todo_done",
      actor,
      chatId,
      summary: `完成待办 #${id}: ${existing.content.slice(0, 60)}`,
    });
    return { ok: true, todo: { ...existing, status: "done", done_at: ts } };
  }

  clearTodos({ actor = "", chatId = "" } = {}) {
    const ts = nowIso();
    const res = this.db
      .prepare(`UPDATE todos SET status = 'done', done_at = ? WHERE status = 'open'`)
      .run(ts);
    const count = Number(res.changes || 0);
    if (count > 0) {
      this.logOp({
        action: "todo_clear",
        actor,
        chatId,
        summary: `清空未完成待办共 ${count} 条`,
      });
    }
    return { ok: true, cleared: count };
  }
}
