import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

function nowIso() {
  return new Date().toISOString();
}

function makeBatchId() {
  const d = new Date();
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const rand = Math.random().toString(36).slice(2, 5).toUpperCase();
  return `EX-${stamp}-${rand}`;
}

export class InventoryDB {
  constructor(dbPath) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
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
        sold_price_cny REAL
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
    `);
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
   * 单张或批量入库（事务原子去重）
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
    const insertStmt = this.db.prepare(`
      INSERT OR IGNORE INTO cards
        (brand, country, face_value, currency, code, cost_cny, cost_usd, source, note, status, created_by, created_at)
      VALUES
        (?, ?, ?, ?, ?, ?, ?, ?, ?, 'available', ?, ?)
    `);

    this.db.exec("BEGIN IMMEDIATE");
    try {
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
          ts
        );
        if (Number(res.changes) > 0) {
          inserted.push({ id: Number(res.lastInsertRowid), code });
        } else {
          duplicates.push(code);
        }
      }

      if (inserted.length > 0) {
        this.logOp({
          action: "stock_in",
          actor,
          chatId,
          summary: `入库 ${brand}/${country} ${faceValue} ${currency} × ${inserted.length}`,
          detail: JSON.stringify({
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
      this.db.exec("ROLLBACK");
      throw err;
    }

    const skuStats = this.getSkuStats(brand, country, faceValue);
    return { inserted, duplicates, skuStats };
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
      avgCostCny: row?.avgCostCny !== null && row?.avgCostCny !== undefined ? Number(row.avgCostCny) : null,
      totalCostCny: Number(row?.totalCostCny || 0),
      avgCostUsd: row?.avgCostUsd !== null && row?.avgCostUsd !== undefined ? Number(row.avgCostUsd) : null,
      minCostCny: row?.minCostCny !== null && row?.minCostCny !== undefined ? Number(row.minCostCny) : null,
      maxCostCny: row?.maxCostCny !== null && row?.maxCostCny !== undefined ? Number(row.maxCostCny) : null,
    };
  }

  /**
   * 原子 FIFO 提取出库（防止并发重发同一张卡）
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
  }) {
    const qty = Math.max(1, Math.floor(Number(quantity) || 1));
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

      const batchId = makeBatchId();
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
        const res = updStmt.run(ts, actor, note, batchId, refPriceCny, card.id);
        if (Number(res.changes) !== 1) {
          throw new Error(`并发冲突：卡片 #${card.id} 状态已变更`);
        }
      }

      const remaining = availableCount - picked.length;
      this.logOp({
        action: "extract",
        actor,
        chatId,
        summary: `提取 ${brand}/${country} ${faceValue} × ${picked.length}（批次 ${batchId}）`,
        detail: JSON.stringify({
          batchId,
          ids: picked.map((c) => c.id),
          note,
          refPriceCny,
        }),
      });

      this.db.exec("COMMIT");
      return {
        ok: true,
        batchId,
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
  }

  /**
   * 退回已提取的卡到可售库存：支持 卡片ID(#12/12)、批次号(EX-...)、完整卡密或后4~8位尾号
   */
  returnCards({ identifier, actor = "", chatId = "" }) {
    const raw = String(identifier || "").trim();
    if (!raw) return { ok: false, reason: "empty" };

    this.db.exec("BEGIN IMMEDIATE");
    try {
      let matches = [];
      const idMatch = raw.match(/^#?(\d+)$/);
      if (idMatch) {
        matches = this.db
          .prepare(`SELECT * FROM cards WHERE id = ? AND status = 'extracted'`)
          .all(Number(idMatch[1]));
      } else if (/^EX-/i.test(raw)) {
        matches = this.db
          .prepare(`SELECT * FROM cards WHERE UPPER(extract_batch) = UPPER(?) AND status = 'extracted' ORDER BY id ASC`)
          .all(raw);
      } else {
        matches = this.db
          .prepare(`SELECT * FROM cards WHERE code = ? AND status = 'extracted'`)
          .all(raw);
        if (!matches.length && raw.length >= 4) {
          matches = this.db
            .prepare(`SELECT * FROM cards WHERE status = 'extracted' AND code LIKE ? ORDER BY id DESC LIMIT 6`)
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

      this.logOp({
        action: "return",
        actor,
        chatId,
        summary: `退回库存 ${matches.length} 张（标识 ${raw}）`,
        detail: JSON.stringify({ ids: matches.map((c) => c.id) }),
      });

      this.db.exec("COMMIT");
      return { ok: true, cards: matches };
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore
      }
      throw err;
    }
  }

  /**
   * 作废卡片（坏卡/已自用），支持卡片 ID 或完整卡密
   */
  voidCard({ identifier, actor = "", chatId = "", note = "" }) {
    const raw = String(identifier || "").trim();
    if (!raw) return { ok: false, reason: "empty" };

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

      const mergedNote = note ? (card.note ? `${card.note} | 作废:${note}` : `作废:${note}`) : card.note;
      this.db
        .prepare(`UPDATE cards SET status = 'void', note = ? WHERE id = ?`)
        .run(mergedNote, card.id);

      this.logOp({
        action: "void",
        actor,
        chatId,
        summary: `作废卡片 #${card.id} (${card.brand}/${card.country} ${card.face_value})`,
        detail: JSON.stringify({ id: card.id, note }),
      });

      this.db.exec("COMMIT");
      return { ok: true, card };
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore
      }
      throw err;
    }
  }

  listCards({ status = "available", brand = null, country = null, faceValue = null, limit = 100 } = {}) {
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
    return this.db.prepare(`SELECT * FROM pricing_rules ORDER BY brand ASC, country ASC`).all();
  }

  setPricingRule({ brand, country, marginFactor = undefined, baseSite = undefined, actor = "", chatId = "" }) {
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
}
