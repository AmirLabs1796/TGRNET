/**
 * TGR VPN — Website worker (Cloudflare Workers + D1)
 *
 * Shares the SAME D1 database as the Telegram bot worker (binding name: DB) و فقط از جدول‌های bot_* آن استفاده می‌کند
 * (کاربران، سفارش‌ها، سرویس‌ها، تنظیمات، کد تخفیف و ادمین‌ها بین بات و سایت یکی است).
 * Env (set in the site worker's Settings): DB (D1), TELEGRAM_BOT_TOKEN (secret = همان BOT_TOKEN بات),
 *   APP_SECRET (secret، دقیقاً همان APP_SECRET بات؛ برای ورود با یوزرنیم u<id> و پسورد «حساب من» ربات),
 *   OWNER_ID, ADMIN_IDS (optional, comma-separated), BOT_USERNAME (optional), SUPPORT_USERNAME (optional)
 *
 * Features: landing page, login with numeric Telegram ID + one-time code sent by the bot,
 * customer shop (card-to-card + receipt upload), and an admin panel
 * (settings, PasarGuard connection, receipt approval, admins).
 */

// ───────────────────────────── Constants ─────────────────────────────

const BRAND = "TGR";
// لینک سایت شخصی سازنده (کردیت پایین صفحات). دامنه فعلی موقتی است؛ بعداً فقط همین یک خط را عوض کنید.
const CREDIT_URL = "https://byamir.tgrnet.shop/";
const GB = 1024 ** 3;
const DAY = 86400;
// این مقادیر از تنظیمات بات (bot_settings / bot_presets / bot_durations) خوانده و در loadShopCfg به‌روز می‌شوند
let MIN_GB = 1;
let MAX_GB = 500;
let GB_PRESETS = [10, 20, 30];
/** مدت (روز) → مبلغ اضافه روی قیمت حجم (تومان) — مثل ربات */
let DURATION_PLANS = { 30: 0, 60: 10000, 90: 15000 };
const validDays = (d) => Object.hasOwn(DURATION_PLANS, d);
const orderPrice = (gb, days, perGb) => gb * perGb + (DURATION_PLANS[days] ?? 0);

const SESSION_TTL = 30 * DAY;
const CODE_TTL = 300;
const CODE_RESEND = 60;
const MAX_FILE = 5 * 1024 * 1024;

const SETTING_DEFS = {
  price_per_gb: { label: "قیمت هر گیگ", type: "int" },
  card_bank: { label: "نام بانک" },
  card_number: { label: "شماره کارت", type: "card" },
  card_holder: { label: "صاحب کارت" },
  pay_note: { label: "توضیح پرداخت" },
  panel_base_url: { label: "آدرس پنل", type: "url" },
  panel_username: { label: "نام کاربری پنل" },
  panel_password: { label: "رمز پنل", type: "secret" },
  panel_group_id: { label: "شناسه گروه", type: "ints" },
};
const VALIDATORS = {
  int: (v) => (/^\d+$/.test(v) && Number(v) > 0 ? v : null),
  card: (v) => (/^\d{16}$/.test(v) ? v : null),
  ints: (v) => (/^\d+(,\d+)*$/.test(v) ? v : null),
  url: (v) => (/^https?:\/\/[a-z0-9.-]+(:\d{1,5})?(\/\S*)?$/i.test(v) ? v.replace(/\/+$/, "") : null),
};

const WEB_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS web_login_codes (
     tg_id INTEGER PRIMARY KEY, code_hash TEXT NOT NULL, expires_at INTEGER NOT NULL,
     attempts INTEGER NOT NULL DEFAULT 0, sent_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS web_sessions (
     token_hash TEXT PRIMARY KEY, tg_id INTEGER NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_web_sessions_user ON web_sessions (tg_id)`,
  `CREATE TABLE IF NOT EXISTS web_rate (k TEXT PRIMARY KEY, n INTEGER NOT NULL, reset_at INTEGER NOT NULL)`,
  // نام کاربری و رمز عبور اختصاصی و دائمی هر مشتری (رمز فقط به‌صورت هش ذخیره می‌شود)
  `CREATE TABLE IF NOT EXISTS web_credentials (
     tg_id INTEGER PRIMARY KEY, login TEXT NOT NULL UNIQUE, pass_salt TEXT NOT NULL, pass_hash TEXT NOT NULL, created_at INTEGER NOT NULL)`,
  // تیکت‌ها (درخواست‌ها و پیشنهادهای کاربران)
  `CREATE TABLE IF NOT EXISTS web_tickets (
     id INTEGER PRIMARY KEY AUTOINCREMENT, tg_id INTEGER NOT NULL, subject TEXT NOT NULL, category TEXT NOT NULL DEFAULT 'other',
     status TEXT NOT NULL DEFAULT 'open', last_by TEXT NOT NULL DEFAULT 'user', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_web_tickets_user ON web_tickets (tg_id, updated_at)`,
  `CREATE INDEX IF NOT EXISTS idx_web_tickets_status ON web_tickets (status, updated_at)`,
  `CREATE TABLE IF NOT EXISTS web_ticket_msgs (
     id INTEGER PRIMARY KEY AUTOINCREMENT, ticket_id INTEGER NOT NULL, sender TEXT NOT NULL, admin_id INTEGER,
     body TEXT NOT NULL, created_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_web_ticket_msgs_ticket ON web_ticket_msgs (ticket_id, id)`,
];

const MIN_FINAL_PRICE = 1000; // حداقل مبلغ قابل پرداخت بعد از اعمال تخفیف (تومان)

// ───────────────────────────── Helpers ─────────────────────────────

const now = () => Math.floor(Date.now() / 1000);
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
/** نام دلخواه سرویس: ۲ تا ۳۰ کاراکتر، بدون تگ/کاراکتر کنترلی */
const cleanSvcName = (v) => String(v ?? "").replace(/[\u0000-\u001f\u007f<>]/g, "").replace(/\s+/g, " ").trim();
const validSvcName = (n) => n.length >= 2 && n.length <= 30;
const svcLabel = (o) => (o?.svc_name ? `«${esc(o.svc_name)}»` : "");
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const toman = (n) => `${Number(n).toLocaleString("en-US")} تومان`;
const faNum = (n) => Number(n).toLocaleString("fa-IR");
const normDigits = (s) =>
  String(s ?? "")
    .replace(/[۰-۹]/g, (d) => d.charCodeAt(0) - 0x6f0)
    .replace(/[٠-٩]/g, (d) => d.charCodeAt(0) - 0x660);
const toInt = (s) => {
  const t = normDigits(s).replace(/[,\s]/g, "");
  return /^\d+$/.test(t) ? Number(t) : null;
};
const inRange = (n, min, max) => n !== null && n >= min && n <= max;

const SEC_HEADERS = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "same-origin",
};
const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json;charset=UTF-8", "cache-control": "no-store", ...SEC_HEADERS, ...headers },
  });
const html = (body, status = 200, cache = "no-store") =>
  new Response(body, { status, headers: { "content-type": "text/html;charset=UTF-8", "cache-control": cache, ...SEC_HEADERS } });
const redirect = (to) => new Response(null, { status: 302, headers: { location: to, "cache-control": "no-store" } });

async function sha256hex(s) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}
function randomToken(bytes = 32) {
  const buf = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...buf)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const LOGIN_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
function randomFrom(alphabet, len) {
  const buf = crypto.getRandomValues(new Uint32Array(len));
  return Array.from(buf, (n) => alphabet[n % alphabet.length]).join("");
}
const randomCode = (len) => randomFrom(CODE_ALPHABET, len);
/** رمز: حروف بزرگ و عدد (بدون حروف شبیه هم)؛ هنگام ورود حساس به حروف بزرگ/کوچک نیست. */
const normPass = (s) => normDigits(s).replace(/\s/g, "").toUpperCase();
function randomDigits(len) {
  const buf = crypto.getRandomValues(new Uint32Array(len));
  return Array.from(buf, (n) => String(n % 10)).join("");
}
function secretsEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length > 256 || b.length > 256) return false;
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ───────────────────────────── Database ─────────────────────────────

const stmt = (env, sql, params) => env.DB.prepare(sql).bind(...params);
const one = (env, sql, ...params) => stmt(env, sql, params).first();
const all = async (env, sql, ...params) => (await stmt(env, sql, params).all()).results ?? [];
async function run(env, sql, ...params) {
  const r = await stmt(env, sql, params).run();
  return { changes: r.meta.changes ?? 0, lastRowId: Number(r.meta.last_row_id ?? 0) };
}

const BOT_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS bot_users(id INTEGER PRIMARY KEY, username TEXT, name TEXT, banned INTEGER DEFAULT 0, pw_ver INTEGER DEFAULT 1, created_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS bot_admins(id INTEGER PRIMARY KEY)`,
  `CREATE TABLE IF NOT EXISTS bot_settings(k TEXT PRIMARY KEY, v TEXT)`,
  `CREATE TABLE IF NOT EXISTS bot_durations(id INTEGER PRIMARY KEY AUTOINCREMENT, months INTEGER, price INTEGER DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS bot_presets(gb INTEGER PRIMARY KEY)`,
  `CREATE TABLE IF NOT EXISTS bot_discounts(code TEXT PRIMARY KEY, type TEXT, value INTEGER, max_uses INTEGER DEFAULT 0, used INTEGER DEFAULT 0, expires_at INTEGER DEFAULT 0, active INTEGER DEFAULT 1)`,
  `CREATE TABLE IF NOT EXISTS bot_orders(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, kind TEXT, svc_id INTEGER, service_name TEXT, gb REAL, months INTEGER, base_price INTEGER, discount_code TEXT, discount_amount INTEGER, final_price INTEGER, status TEXT, receipt_uid TEXT, receipt_file TEXT, receipt_type TEXT, created_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS bot_services(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, name TEXT, panel_username TEXT, sub_url TEXT, gb REAL, expire INTEGER, created_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS admin_logs(id INTEGER PRIMARY KEY AUTOINCREMENT, actor_id INTEGER, action TEXT, details TEXT, created_at INTEGER)`,
];
// ستون‌های مشترک با بات (باید دقیقاً با MIGRATIONS داخل بات یکی باشد)
const MIGRATIONS = [
  "ALTER TABLE bot_orders ADD COLUMN source TEXT",
  "ALTER TABLE bot_orders ADD COLUMN reason TEXT",
  "ALTER TABLE bot_services ADD COLUMN order_id INTEGER",
  "ALTER TABLE bot_discounts ADD COLUMN per_user INTEGER",
  "ALTER TABLE bot_discounts ADD COLUMN min_price INTEGER",
];

let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.batch([...BOT_SCHEMA, ...WEB_SCHEMA].map((s) => env.DB.prepare(s)));
  for (const m of MIGRATIONS) {
    await run(env, m).catch((e) => { if (!/duplicate column/i.test(String(e?.message ?? e))) console.error("migrate:", e); });
  }
  const t = now();
  await run(env, "DELETE FROM web_sessions WHERE expires_at < ?", t).catch(() => {});
  await run(env, "DELETE FROM web_login_codes WHERE expires_at < ?", t - 3600).catch(() => {});
  await run(env, "DELETE FROM web_rate WHERE reset_at < ?", t).catch(() => {});
  schemaReady = await env.DB.prepare("SELECT source, reason FROM bot_orders LIMIT 1").first().then(() => true, () => false);
}

// ── تنظیمات فروشگاه از روی تنظیمات بات (مدت‌ها، حجم‌های آماده، حداقل/حداکثر حجم) ──
let cfgAt = 0;
async function loadShopCfg(env) {
  if (Date.now() - cfgAt < 15_000) return;
  try {
    const s = await getSettings(env);
    const mn = toInt(s.min_gb), mx = toInt(s.max_gb);
    if (mn) MIN_GB = mn;
    if (mx) MAX_GB = Math.max(mx, MIN_GB);
    const pre = await all(env, "SELECT gb FROM bot_presets ORDER BY gb");
    if (pre.length) GB_PRESETS = pre.map((r) => Number(r.gb)).filter((n) => n > 0);
    const durs = await all(env, "SELECT months, price FROM bot_durations ORDER BY months");
    if (durs.length) DURATION_PLANS = Object.fromEntries(durs.map((d) => [Number(d.months) * 30, Number(d.price) || 0]));
    cfgAt = Date.now();
  } catch (e) { console.error("loadShopCfg:", e); }
}

async function rateLimit(env, key, limit, windowSec) {
  const t = now();
  const row = await one(env, "SELECT n, reset_at FROM web_rate WHERE k=?", key);
  if (!row || row.reset_at <= t) {
    await run(env, "INSERT INTO web_rate (k, n, reset_at) VALUES (?,1,?) ON CONFLICT(k) DO UPDATE SET n=1, reset_at=excluded.reset_at", key, t + windowSec);
    return true;
  }
  if (row.n >= limit) return false;
  await run(env, "UPDATE web_rate SET n=n+1 WHERE k=?", key);
  return true;
}

// کلیدهای تنظیمات سایت ↔ کلیدهای جدول bot_settings (همان تنظیماتی که در بات ست می‌شود)
const KEYMAP = {
  price_per_gb: "price_gb", card_number: "card", card_holder: "card_holder", card_bank: "card_bank", pay_note: "pay_note",
  panel_base_url: "panel_url", panel_username: "panel_user", panel_password: "panel_pass", panel_group_id: "panel_groups",
};
async function getSettings(env) {
  const rows = await all(env, "SELECT k, v FROM bot_settings");
  const raw = Object.fromEntries(rows.map((r) => [r.k, r.v]));
  const out = { ...raw };
  for (const [sk, bk] of Object.entries(KEYMAP)) out[sk] = raw[bk] ?? "";
  return out;
}
const setSetting = (env, siteKey, v) => run(env, "INSERT OR REPLACE INTO bot_settings (k, v) VALUES (?,?)", KEYMAP[siteKey] ?? siteKey, String(v));
const delSetting = (env, siteKey) => run(env, "DELETE FROM bot_settings WHERE k=?", KEYMAP[siteKey] ?? siteKey);
const logAction = (env, actorId, action, details = "") =>
  run(env, "INSERT INTO admin_logs (actor_id, action, details, created_at) VALUES (?,?,?,?)", actorId, action, details, now());

// ───────────────────────────── Admins ─────────────────────────────

function envAdminIds(env) {
  const ids = [env.OWNER_ID, ...String(env.ADMIN_IDS ?? "").split(",")].map((s) => Number(String(s ?? "").trim())).filter((n) => n > 0);
  return new Set(ids);
}
const isOwnerId = (env, id) => Number(env.OWNER_ID) > 0 && Number(env.OWNER_ID) === Number(id);
async function isAdminId(env, id) {
  const n = Number(id);
  if (envAdminIds(env).has(n)) return true;
  return Boolean(await one(env, "SELECT 1 AS x FROM bot_admins WHERE id=?", n));
}
async function allAdminIds(env) {
  const rows = await all(env, "SELECT id FROM bot_admins");
  return new Set([...envAdminIds(env), ...rows.map((r) => Number(r.id))]);
}
// کاربر بات با نام ستون‌های قدیمی سایت
const getUser = (env, id) => one(env, "SELECT id AS tg_id, name AS first_name, username, banned AS is_blocked, pw_ver FROM bot_users WHERE id=?", id);
const fdate = (ts) => { try { return new Date(ts * 1000).toLocaleDateString("fa-IR"); } catch { return new Date(ts * 1000).toISOString().slice(0, 10); } };
const MONTH = 30 * DAY;
// وضعیت سفارش بات → وضعیت‌های نمایشی سایت
const STATUS_SQL = "(CASE o.status WHEN 'pending' THEN 'pending_review' WHEN 'approved' THEN 'completed' WHEN 'rejected' THEN 'awaiting_payment' ELSE o.status END)";
const CODE_SQL = "((CASE WHEN o.source='site' THEN 'S-' ELSE 'B-' END) || o.id)";
const SVC_JOIN = "LEFT JOIN bot_services s ON s.id = (CASE WHEN o.kind='new' THEN (SELECT x.id FROM bot_services x WHERE x.order_id=o.id LIMIT 1) ELSE o.svc_id END)";

// ───────────────────────────── Telegram ─────────────────────────────

async function tg(env, method, payload) {
  try {
    const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(20_000),
    });
    const j = await res.json();
    if (!j.ok) {
      console.error(`tg ${method} failed:`, j.description);
      return null;
    }
    return j.result ?? null;
  } catch (e) {
    console.error(`tg ${method} error:`, e);
    return null;
  }
}
const sendMsg = (env, chatId, text, markup) =>
  tg(env, "sendMessage", { chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true, ...(markup ? { reply_markup: markup } : {}) });

async function sendPhotoUpload(env, chatId, file, caption, markup) {
  try {
    const fd = new FormData();
    fd.append("chat_id", String(chatId));
    fd.append("caption", caption);
    fd.append("parse_mode", "HTML");
    fd.append("reply_markup", JSON.stringify(markup));
    fd.append("photo", file, file.name || "receipt.jpg");
    const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendPhoto`, { method: "POST", body: fd, signal: AbortSignal.timeout(30_000) });
    const j = await res.json().catch(() => null);
    if (!j?.ok) console.error("sendPhoto upload failed:", j?.description);
    return j?.ok ? j.result : null;
  } catch (e) {
    console.error("sendPhoto upload error:", e);
    return null;
  }
}

const userLink = (u) =>
  `👤 <a href="tg://user?id=${u.tg_id}">${esc(u.first_name || "کاربر")}</a>` + (u.username ? ` (@${esc(u.username)})` : "") + ` — <code>${u.tg_id}</code>`;
const kb = (...rows) => ({ inline_keyboard: rows.map((r) => (Array.isArray(r) ? r : [r])) });
const btn = (text, data) => ({ text, callback_data: data });

// ───────────────────────────── PasarGuard ─────────────────────────────

let pgToken = null;

async function pgConfig(env) {
  const s = await getSettings(env);
  const base = VALIDATORS.url(s.panel_base_url ?? "");
  if (!base || !s.panel_username || !s.panel_password) return null;
  return { base, username: s.panel_username, password: s.panel_password };
}
async function pgLogin(cfg) {
  const res = await fetch(`${cfg.base}/api/admin/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ username: cfg.username, password: cfg.password }),
    signal: AbortSignal.timeout(15_000),
  });
  const j = await res.json().catch(() => null);
  if (!res.ok || !j?.access_token) throw new Error(`ورود به پنل ناموفق بود (HTTP ${res.status})`);
  pgToken = { key: `${cfg.base}|${cfg.username}|${cfg.password.length}`, token: j.access_token };
}
function pgErrorText(status, body) {
  const d = body?.detail;
  if (typeof d === "string" && d) return d;
  if (Array.isArray(d) && d[0]?.msg) return d[0].msg;
  return `HTTP ${status}`;
}
async function pgFetch(env, path, init = {}) {
  const cfg = await pgConfig(env);
  if (!cfg) return { ok: false, status: 0, error: "اتصال پنل هنوز تنظیم نشده است" };
  const key = `${cfg.base}|${cfg.username}|${cfg.password.length}`;
  const call = () =>
    fetch(`${cfg.base}${path}`, {
      ...init,
      headers: { ...init.headers, Authorization: `Bearer ${pgToken.token}` },
      signal: AbortSignal.timeout(15_000),
    });
  try {
    if (pgToken?.key !== key) await pgLogin(cfg);
    let res = await call();
    if (res.status === 401) {
      await pgLogin(cfg);
      res = await call();
    }
    if (res.status === 204) return { ok: true, status: 204, data: null };
    const body = await res.json().catch(() => null);
    return res.ok ? { ok: true, status: res.status, data: body } : { ok: false, status: res.status, error: pgErrorText(res.status, body) };
  } catch (e) {
    return { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) };
  }
}
const pgJson = (method, payload) => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
const pgGetUser = (env, username) => pgFetch(env, `/api/user/by-username/${encodeURIComponent(username)}`);
const pgCreateUser = (env, payload) => pgFetch(env, "/api/user", pgJson("POST", payload));
const pgModifyUser = (env, id, payload) => pgFetch(env, `/api/user/by-id/${id}`, pgJson("PUT", payload));
const pgSystem = (env) => pgFetch(env, "/api/system");

async function pgUpsertUser(env, username, payload) {
  const got = await pgGetUser(env, username);
  if (got.ok && got.data) return pgModifyUser(env, got.data.id, payload);
  if (got.status !== 404) return { ok: false, error: got.error ?? "پاسخ نامعتبر از پنل" };
  const created = await pgCreateUser(env, payload);
  if (created.ok || created.status !== 409) return created;
  const again = await pgGetUser(env, username);
  return again.ok && again.data ? again : { ok: false, error: again.error ?? "پاسخ نامعتبر از پنل" };
}
async function absoluteUrl(env, raw) {
  if (!raw?.startsWith("/")) return raw ?? "";
  return ((await pgConfig(env))?.base ?? "") + raw;
}

// ───────────────────────────── Fulfil (same logic as the bot) ─────────────────────────────
const groupIds = (s) => String(s.panel_group_id ?? "").split(",").map((x) => Number(x.trim())).filter((n) => n > 0);

async function qrToUser(env, chatId, link, caption) {
  if (!link) return;
  await tg(env, "sendPhoto", { chat_id: chatId, photo: "https://api.qrserver.com/v1/create-qr-code/?size=600x600&margin=10&data=" + encodeURIComponent(link), caption, parse_mode: "HTML" });
}

/** خرید جدید / تمدید / افزایش حجم را روی پنل اعمال می‌کند و در bot_services ثبت می‌کند. */
async function fulfillOrder(env, o) {
  const s = await getSettings(env);
  if (o.kind === "renew" || o.kind === "addvol") {
    const svc = await one(env, "SELECT * FROM bot_services WHERE id=? AND user_id=?", o.svc_id, o.user_id);
    if (!svc) return { ok: false, error: "سرویس مربوطه پیدا نشد" };
    const cur = await pgGetUser(env, svc.panel_username);
    if (!cur.ok || !cur.data) return { ok: false, error: `خواندن سرویس از پنل ناموفق بود: ${cur.error ?? "پاسخ نامعتبر"}` };
    if (o.kind === "renew") {
      const exp = Math.max(cur.data.expire || 0, now()) + o.months * MONTH;
      const m = await pgModifyUser(env, cur.data.id, { data_limit: Math.round(o.gb * GB), expire: exp, status: "active" });
      if (!m.ok) return { ok: false, error: `تمدید در پنل ناموفق بود: ${m.error ?? ""}` };
      await pgFetch(env, `/api/user/${encodeURIComponent(svc.panel_username)}/reset`, { method: "POST" }).catch(() => {});
      await run(env, "UPDATE bot_services SET gb=?, expire=? WHERE id=?", o.gb, exp, svc.id);
      return { ok: true, text: `✅ سرویس «${esc(svc.name)}» تمدید شد.\n📦 ${o.gb} گیگ | 📅 انقضا: ${fdate(exp)}`, sub_url: svc.sub_url };
    }
    const lim = (cur.data.data_limit || 0) + Math.round(o.gb * GB);
    const m = await pgModifyUser(env, cur.data.id, { data_limit: lim, status: "active" });
    if (!m.ok) return { ok: false, error: `افزایش حجم در پنل ناموفق بود: ${m.error ?? ""}` };
    await run(env, "UPDATE bot_services SET gb=gb+? WHERE id=?", o.gb, svc.id);
    return { ok: true, text: `✅ ${o.gb} گیگ به سرویس «${esc(svc.name)}» اضافه شد.`, sub_url: svc.sub_url };
  }

  // خرید جدید (idempotent: اگر سرویس این سفارش قبلاً ساخته شده باشد دوباره نمی‌سازد)
  let svc = await one(env, "SELECT * FROM bot_services WHERE order_id=?", o.id);
  if (!svc) {
    const groups = groupIds(s);
    if (!groups.length) return { ok: false, error: "شناسه گروه در تنظیمات پنل ثبت نشده" };
    const username = `cipher_${o.id}`;
    const expireAt = now() + o.months * MONTH;
    const dataLimit = Math.round(o.gb * GB);
    const panel = await pgUpsertUser(env, username, {
      username, status: "active", expire: expireAt, data_limit: dataLimit, data_limit_reset_strategy: "no_reset", group_ids: groups,
      note: `${BRAND} | ${o.source === "site" ? "S" : "B"}-${o.id} | tg ${o.user_id}${o.service_name ? ` | ${o.service_name}` : ""}`,
    });
    if (!panel.ok || !panel.data) return { ok: false, error: `ساخت کاربر در پنل ناموفق بود: ${panel.error ?? "پاسخ نامعتبر"}` };
    const sub = await absoluteUrl(env, panel.data.subscription_url);
    await run(env,
      `INSERT INTO bot_services (user_id, name, panel_username, sub_url, gb, expire, created_at, order_id)
       SELECT ?,?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM bot_services WHERE order_id=?)`,
      o.user_id, o.service_name || "سرویس", username, sub, o.gb, expireAt, now(), o.id, o.id);
    svc = await one(env, "SELECT * FROM bot_services WHERE order_id=?", o.id);
    if (!svc) return { ok: false, error: "ثبت سرویس در دیتابیس ناموفق بود" };
  }
  return {
    ok: true, sub_url: svc.sub_url,
    text: `✅ <b>سرویس شما فعال شد!</b>\n\n📛 ${esc(svc.name)}\n📦 ${svc.gb} گیگ | ⏱ ${o.months} ماه\n📅 انقضا: ${fdate(svc.expire)}\n\n🔗 لینک اشتراک:\n<code>${esc(svc.sub_url)}</code>`,
  };
}

async function notifyFulfilled(env, o, r) {
  await sendMsg(env, o.user_id, r.text.slice(0, 4000), kb(btn("📦 سرویس‌های من", "my")));
  if (o.kind === "new" && r.sub_url) await qrToUser(env, o.user_id, r.sub_url, `📱 QR Code سرویس «${esc(o.service_name || "")}»\nاسکن کنید یا لینک اشتراک را در برنامه وارد کنید.`);
}

// ───────────────────────────── Auth ─────────────────────────────

function sameOrigin(request) {
  const origin = request.headers.get("Origin");
  if (!origin) return true;
  try {
    return new URL(origin).host === new URL(request.url).host;
  } catch {
    return false;
  }
}
const clientIp = (request) => request.headers.get("CF-Connecting-IP") || "0";

async function getSession(request, env) {
  const m = (request.headers.get("Cookie") ?? "").match(/(?:^|;\s*)sid=([A-Za-z0-9_-]{20,80})/);
  if (!m) return null;
  const row = await one(
    env,
    `SELECT s.tg_id, u.name AS first_name, u.username, u.banned AS is_blocked FROM web_sessions s
     JOIN bot_users u ON u.id = s.tg_id WHERE s.token_hash=? AND s.expires_at>?`,
    await sha256hex(m[1]), now(),
  );
  if (!row || row.is_blocked) return null;
  return { tg_id: Number(row.tg_id), first_name: row.first_name, username: row.username };
}

const codeHash = (env, tgId, code) => sha256hex(`${tgId}:${code}:${env.TELEGRAM_BOT_TOKEN}`);
const passHash = (env, salt, pass) => sha256hex(`${salt}:${normPass(pass)}:${env.TELEGRAM_BOT_TOKEN}`);

/** شناسه ورود: آیدی عددی تلگرام یا @username */
function parseIdent(raw) {
  const s = normDigits(raw ?? "").trim().replace(/^@/, "").replace(/^https?:\/\/t\.me\//i, "");
  if (!s) return null;
  if (/^\d+$/.test(s)) return s.length >= 5 && s.length <= 15 ? { tgId: Number(s) } : null;
  return /^[A-Za-z0-9_]{3,32}$/.test(s) ? { username: s } : null;
}
async function findUserByIdent(env, raw) {
  const id = parseIdent(raw);
  if (!id) return { invalid: true };
  const user = id.tgId
    ? await one(env, "SELECT id AS tg_id, name AS first_name, username, banned AS is_blocked, pw_ver FROM bot_users WHERE id=?", id.tgId)
    : await one(env, "SELECT id AS tg_id, name AS first_name, username, banned AS is_blocked, pw_ver FROM bot_users WHERE LOWER(username)=LOWER(?) ORDER BY id DESC LIMIT 1", id.username);
  return { user: user ?? null };
}

async function startSession(env, tgId, extra = {}) {
  const token = randomToken();
  await run(env, "INSERT INTO web_sessions (token_hash, tg_id, expires_at, created_at) VALUES (?,?,?,?)", await sha256hex(token), tgId, now() + SESSION_TTL, now());
  return json({ ok: true, admin: await isAdminId(env, tgId), ...extra }, 200, {
    "set-cookie": `sid=${token}; Path=/; Max-Age=${SESSION_TTL}; HttpOnly; Secure; SameSite=Lax`,
  });
}

/** اگر مشتری هنوز اطلاعات ورود اختصاصی ندارد، می‌سازد و برمی‌گرداند (فقط یک‌بار؛ رمز خام جای دیگری ذخیره نمی‌شود). */
async function createCredentialsIfMissing(env, tgId) {
  const have = await one(env, "SELECT 1 AS x FROM web_credentials WHERE tg_id=?", tgId);
  if (have) return null;
  for (let i = 0; i < 5; i++) {
    const login = `tgr_${randomFrom(LOGIN_ALPHABET, 8)}`;
    const password = randomCode(12);
    const salt = randomToken(12);
    const r = await run(
      env,
      "INSERT INTO web_credentials (tg_id, login, pass_salt, pass_hash, created_at) VALUES (?,?,?,?,?) ON CONFLICT DO NOTHING",
      tgId, login, salt, await passHash(env, salt, password), now(),
    ).catch(() => ({ changes: 0 }));
    if (r.changes) return { login, password };
    if (await one(env, "SELECT 1 AS x FROM web_credentials WHERE tg_id=?", tgId)) return null; // درخواست هم‌زمان قبلاً ساخته
  }
  return null;
}

async function authRequest(env, request) {
  const body = await request.json().catch(() => null);
  if (!(await rateLimit(env, `ar:ip:${clientIp(request)}`, 15, 600))) return json({ error: "تعداد درخواست‌ها زیاد است؛ کمی بعد دوباره تلاش کنید" }, 429);
  const found = await findUserByIdent(env, body?.who ?? body?.tg_id);
  if (found.invalid) return json({ error: "آیدی عددی یا یوزرنیم معتبر نیست" }, 400);
  const user = found.user;
  if (!user) return json({ error: "این آیدی/یوزرنیم در ربات ثبت نشده است. ابتدا ربات را استارت کنید.", code: "not_started" }, 404);
  if (user.is_blocked) return json({ error: "دسترسی این حساب مسدود است" }, 403);
  const tgId = Number(user.tg_id);

  const prev = await one(env, "SELECT sent_at FROM web_login_codes WHERE tg_id=?", tgId);
  if (prev && now() - prev.sent_at < CODE_RESEND) {
    return json({ error: `لطفاً ${CODE_RESEND - (now() - prev.sent_at)} ثانیه صبر کنید`, wait: CODE_RESEND - (now() - prev.sent_at) }, 429);
  }
  const code = randomDigits(6);
  await run(
    env,
    `INSERT INTO web_login_codes (tg_id, code_hash, expires_at, attempts, sent_at) VALUES (?,?,?,0,?)
     ON CONFLICT(tg_id) DO UPDATE SET code_hash=excluded.code_hash, expires_at=excluded.expires_at, attempts=0, sent_at=excluded.sent_at`,
    tgId, await codeHash(env, tgId, code), now() + CODE_TTL, now(),
  );
  const useBotCreds = Boolean(env.APP_SECRET); // اگر APP_SECRET ست باشد همان یوزرنیم/پسورد همیشگی ربات (u<id>) استفاده می‌شود
  const creds = useBotCreds ? null : await createCredentialsIfMissing(env, tgId);
  let text = `🔐 <b>کد ورود به سایت ${BRAND}</b>\n\n<code>${code}</code>\n\nاعتبار: ${CODE_TTL / 60} دقیقه\nاگر شما درخواست نکرده‌اید، این پیام را نادیده بگیرید و کد را به کسی ندهید.`;
  if (useBotCreds) {
    text += `\n\n━━━━━━━━━━━━\n🔑 <b>اطلاعات ورود دائمی شما</b> (بدون نیاز به کد)\n👤 نام کاربری: <code>${botSiteUser(tgId)}</code>\n🔑 رمز عبور: <code>${await botSitePass(env, tgId, user.pw_ver ?? 1)}</code>\n\nهمین اطلاعات در ربات هم از بخش «حساب من» قابل مشاهده است.`;
  }
  if (creds) {
    text +=
      `\n\n━━━━━━━━━━━━\n🆕 <b>اطلاعات ورود اختصاصی و دائمی شما</b>\n` +
      `👤 نام کاربری: <code>${creds.login}</code>\n🔑 رمز عبور: <code>${creds.password}</code>\n\n` +
      `از این به بعد می‌توانید بدون دریافت کد، با همین نام کاربری و رمز وارد سایت شوید. این پیام را نزد خود نگه دارید و اطلاعات را به کسی ندهید.`;
  }
  const sent = await sendMsg(env, tgId, text);
  if (!sent) {
    await run(env, "DELETE FROM web_login_codes WHERE tg_id=?", tgId);
    if (creds) await run(env, "DELETE FROM web_credentials WHERE tg_id=? AND login=?", tgId, creds.login); // کاربر هرگز رمز را ندید؛ دفعه بعد دوباره ساخته می‌شود
    return json({ error: "ارسال کد ناموفق بود. مطمئن شوید ربات را بلاک نکرده‌اید و آن را استارت کرده‌اید.", code: "send_failed" }, 502);
  }
  return json({ ok: true, ttl: CODE_TTL, resend: CODE_RESEND, new_credentials: Boolean(creds) || useBotCreds });
}

async function hmacHex(secret, msg) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, "0")).join("");
}
/** یوزرنیم/پسورد همیشگی که ربات در «حساب من» نشان می‌دهد (u<id> + HMAC با APP_SECRET مشترک) */
const botSiteUser = (uid) => `u${uid}`;
const botSitePass = async (env, uid, ver) => (await hmacHex(env.APP_SECRET, `pw:${uid}:${ver}`)).slice(0, 12);

async function authPassword(env, request) {
  const body = await request.json().catch(() => null);
  const login = String(body?.login ?? "").trim().replace(/^@/, "").toLowerCase();
  const password = String(body?.password ?? "");
  if (!login || !password.trim() || login.length > 64 || password.length > 64) return json({ error: "نام کاربری و رمز عبور را وارد کنید" }, 400);
  if (!(await rateLimit(env, `ap:ip:${clientIp(request)}`, 20, 600))) return json({ error: "تعداد تلاش‌ها زیاد است؛ کمی بعد دوباره تلاش کنید" }, 429);
  if (!(await rateLimit(env, `ap:l:${login}`, 8, 900))) return json({ error: "برای این نام کاربری تلاش‌های ناموفق زیاد بوده؛ ۱۵ دقیقه بعد دوباره تلاش کنید" }, 429);

  // ۱) یوزرنیم/پسورد همیشگی ربات: u<آیدی عددی> + رمز «حساب من» (نیاز به APP_SECRET یکسان با بات)
  const bm = /^u(\d{5,15})$/.exec(login);
  if (bm && env.APP_SECRET) {
    const uid = Number(bm[1]);
    const u = await one(env, "SELECT id, banned, pw_ver FROM bot_users WHERE id=?", uid);
    const expect = u ? await botSitePass(env, uid, u.pw_ver) : "";
    if (!u || !secretsEqual(expect.toLowerCase(), password.trim().toLowerCase())) return json({ error: "نام کاربری یا رمز عبور اشتباه است" }, 400);
    if (u.banned) return json({ error: "دسترسی این حساب مسدود است" }, 403);
    return startSession(env, uid);
  }
  // ۲) اطلاعات اختصاصی قدیمی سایت (tgr_xxxx)
  const row = await one(env, "SELECT * FROM web_credentials WHERE login=?", login);
  const hash = await passHash(env, row?.pass_salt ?? "none", password);
  if (!row || !secretsEqual(row.pass_hash, hash)) return json({ error: "نام کاربری یا رمز عبور اشتباه است" }, 400);
  const user = await one(env, "SELECT id AS tg_id, banned AS is_blocked FROM bot_users WHERE id=?", row.tg_id);
  if (!user || user.is_blocked) return json({ error: "دسترسی این حساب مسدود است" }, 403);
  return startSession(env, Number(user.tg_id));
}

async function authVerify(env, request) {
  const body = await request.json().catch(() => null);
  const code = normDigits(body?.code ?? "").replace(/\s/g, "");
  if (!/^\d{6}$/.test(code)) return json({ error: "کد را به‌صورت ۶ رقم وارد کنید" }, 400);
  if (!(await rateLimit(env, `av:ip:${clientIp(request)}`, 30, 600))) return json({ error: "تعداد تلاش‌ها زیاد است؛ کمی بعد دوباره تلاش کنید" }, 429);
  const found = await findUserByIdent(env, body?.who ?? body?.tg_id);
  if (found.invalid || !found.user) return json({ error: "کد را برای این حساب درخواست نکرده‌اید؛ کد جدید بگیرید", code: "expired" }, 400);
  const tgId = Number(found.user.tg_id);

  const row = await one(env, "SELECT * FROM web_login_codes WHERE tg_id=?", tgId);
  if (!row || row.expires_at < now()) return json({ error: "کد منقضی شده است؛ کد جدید بگیرید", code: "expired" }, 400);
  if (row.attempts >= 5) {
    await run(env, "DELETE FROM web_login_codes WHERE tg_id=?", tgId);
    return json({ error: "تعداد تلاش‌ها بیش از حد مجاز بود؛ کد جدید بگیرید", code: "expired" }, 429);
  }
  const ok = secretsEqual(row.code_hash, await codeHash(env, tgId, code));
  if (!ok) {
    await run(env, "UPDATE web_login_codes SET attempts=attempts+1 WHERE tg_id=?", tgId);
    return json({ error: "کد اشتباه است" }, 400);
  }
  await run(env, "DELETE FROM web_login_codes WHERE tg_id=?", tgId);
  const user = await one(env, "SELECT id AS tg_id, banned AS is_blocked FROM bot_users WHERE id=?", tgId);
  if (!user || user.is_blocked) return json({ error: "دسترسی این حساب مسدود است" }, 403);

  return startSession(env, tgId);
}

async function authLogout(env, request) {
  const m = (request.headers.get("Cookie") ?? "").match(/(?:^|;\s*)sid=([A-Za-z0-9_-]{20,80})/);
  if (m) await run(env, "DELETE FROM web_sessions WHERE token_hash=?", await sha256hex(m[1]));
  return json({ ok: true }, 200, { "set-cookie": "sid=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax" });
}

// ───────────────────────────── Customer API ─────────────────────────────

const payReady = (s) => Boolean(s.card_number && s.card_holder);

async function apiShop(env) {
  const s = await getSettings(env);
  const perGb = toInt(s.price_per_gb);
  const ready = Boolean(perGb && payReady(s));
  return {
    ready,
    per_gb: perGb ?? 0,
    min_gb: MIN_GB,
    max_gb: MAX_GB,
    presets: GB_PRESETS,
    durations: Object.entries(DURATION_PLANS).map(([d, extra]) => ({ days: Number(d), months: Number(d) / 30, extra })),
    card: ready ? { bank: s.card_bank || "", number: s.card_number, holder: s.card_holder, note: s.pay_note || "" } : null,
  };
}

async function apiOrders(env, tgId) {
  return all(
    env,
    `SELECT o.id, ${CODE_SQL} AS code, o.service_name AS svc_name, o.gb AS volume_gb, (o.months * 30) AS duration_days, o.final_price AS price,
            ${STATUS_SQL} AS status, o.created_at, o.kind, s.sub_url, s.expire AS expires_at, o.reason AS reject_reason,
            o.discount_code, o.discount_amount
       FROM bot_orders o ${SVC_JOIN}
      WHERE o.user_id=? ORDER BY o.id DESC LIMIT 50`,
    tgId,
  );
}

// ───────────────────────────── Discounts ─────────────────────────────

const normDiscountCode = (s) => normDigits(s ?? "").trim().toUpperCase().replace(/\s/g, "");

async function checkDiscount(env, rawCode, userId, price) {
  const code = normDiscountCode(rawCode);
  if (!code) return { error: "کد تخفیف را وارد کنید" };
  if (!/^[A-Z0-9_-]{3,32}$/.test(code)) return { error: "کد تخفیف معتبر نیست" };
  const d = await one(env, "SELECT rowid AS id, code, type, value, max_uses, used AS used_count, per_user, expires_at, min_price, active FROM bot_discounts WHERE code=?", code);
  if (!d || !d.active) return { error: "کد تخفیف معتبر نیست" };
  if (d.expires_at && d.expires_at < now()) return { error: "مهلت استفاده از این کد تخفیف تمام شده است" };
  if (d.max_uses && d.used_count >= d.max_uses) return { error: "ظرفیت استفاده از این کد تخفیف تمام شده است" };
  if (d.min_price && price < d.min_price) return { error: `این کد برای سفارش‌های حداقل ${toman(d.min_price)} قابل استفاده است` };
  if (d.per_user) {
    const used = (await one(env, "SELECT COUNT(*) AS c FROM bot_orders WHERE user_id=? AND discount_code=? AND status IN ('pending','processing','approved')", userId, d.code))?.c ?? 0;
    if (used >= d.per_user) return { error: "شما قبلاً از این کد تخفیف استفاده کرده‌اید" };
  }
  let off = d.type === "percent" ? Math.floor((price * d.value) / 100) : d.value;
  off = Math.min(off, Math.max(0, price - MIN_FINAL_PRICE));
  if (off <= 0) return { error: "این کد برای این سفارش قابل اعمال نیست" };
  return { d, off, final: price - off };
}

const reserveDiscount = async (env, code) =>
  (
    await run(
      env,
      `UPDATE bot_discounts SET used=used+1
        WHERE code=? AND active=1 AND (max_uses IS NULL OR max_uses=0 OR used<max_uses) AND (expires_at IS NULL OR expires_at=0 OR expires_at>?)`,
      code, now(),
    )
  ).changes > 0;
const releaseDiscount = async (env, code) => run(env, "UPDATE bot_discounts SET used=MAX(used-1,0) WHERE code=?", code);

async function planPrice(env, gb, days) {
  const perGb = toInt((await getSettings(env)).price_per_gb);
  return perGb ? orderPrice(gb, days, perGb) : null;
}

async function apiDiscountCheck(env, request, sess) {
  const body = await request.json().catch(() => null);
  if (!(await rateLimit(env, `dc:${sess.tg_id}`, 20, 600))) return json({ error: "تعداد تلاش‌ها زیاد است؛ کمی بعد دوباره تلاش کنید" }, 429);
  const gb = toInt(body?.gb);
  const days = toInt(body?.days);
  if (!inRange(gb, MIN_GB, MAX_GB) || !validDays(days)) return json({ error: "حجم یا مدت نامعتبر است" }, 400);
  const price = await planPrice(env, gb, days);
  if (!price) return json({ error: "فروش موقتاً غیرفعال است" }, 503);
  const r = await checkDiscount(env, body?.code, sess.tg_id, price);
  if (r.error) return json({ error: r.error }, 400);
  return json({
    ok: true,
    code: r.d.code,
    type: r.d.type,
    value: r.d.value,
    price,
    off: r.off,
    final: r.final,
  });
}

function sniffImage(bytes) {
  const b = bytes;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "image/webp";
  return null;
}

async function submitReceipt(env, request, sess) {
  const fd = await request.formData().catch(() => null);
  if (!fd) return json({ error: "درخواست نامعتبر است" }, 400);
  const file = fd.get("file");
  const note = String(fd.get("note") ?? "").trim().slice(0, 500) || null;
  if (!file || typeof file !== "object" || typeof file.arrayBuffer !== "function" || !file.size) return json({ error: "تصویر رسید را انتخاب کنید" }, 400);
  if (file.size > MAX_FILE) return json({ error: "حجم تصویر باید کمتر از ۵ مگابایت باشد" }, 400);
  const head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  if (!sniffImage(head)) return json({ error: "فقط تصویر (JPG, PNG, WEBP) مجاز است" }, 400);
  if (!(await rateLimit(env, `rc:${sess.tg_id}`, 8, 3600))) return json({ error: "تعداد ارسال رسید زیاد است؛ کمی بعد تلاش کنید" }, 429);

  const user = await getUser(env, sess.tg_id);
  if (!user || user.is_blocked) return json({ error: "دسترسی مسدود است" }, 403);
  const t = now();
  let order, isNew = false;
  let disc = null; // { code, off }

  const orderIdRaw = fd.get("order_id");
  if (orderIdRaw) {
    // ارسال رسید جدید برای سفارشی که رد شده بود
    order = await one(env, "SELECT * FROM bot_orders WHERE id=? AND user_id=? AND status='rejected'", toInt(orderIdRaw) ?? 0, user.tg_id);
    if (!order) return json({ error: "این سفارش دیگر منتظر رسید نیست" }, 404);
    if (order.discount_code && !(await reserveDiscount(env, order.discount_code))) return json({ error: "کد تخفیف این سفارش دیگر قابل استفاده نیست؛ یک سفارش جدید ثبت کنید" }, 400);
    const g = await run(env, "UPDATE bot_orders SET status='pending', reason=NULL WHERE id=? AND status='rejected'", order.id);
    if (!g.changes) { if (order.discount_code) await releaseDiscount(env, order.discount_code); return json({ error: "برای این سفارش قبلاً رسید ثبت شده است" }, 409); }
    if (order.discount_code) disc = { code: order.discount_code, off: order.discount_amount || 0 };
    order = await one(env, "SELECT * FROM bot_orders WHERE id=?", order.id);
  } else {
    const s = await getSettings(env);
    const perGb = toInt(s.price_per_gb);
    if (!perGb || !payReady(s)) return json({ error: "فروش موقتاً غیرفعال است" }, 503);
    const gb = toInt(fd.get("gb"));
    const days = toInt(fd.get("days"));
    const svcName = cleanSvcName(fd.get("name"));
    if (!validSvcName(svcName)) return json({ error: "برای سرویس یک نام ۲ تا ۳۰ حرفی انتخاب کنید" }, 400);
    if (!inRange(gb, MIN_GB, MAX_GB) || !validDays(days)) return json({ error: "حجم یا مدت نامعتبر است" }, 400);
    const open = await one(env, "SELECT COUNT(*) AS c FROM bot_orders WHERE user_id=? AND status='pending'", user.tg_id);
    if ((open?.c ?? 0) >= 3) return json({ error: "چند رسید در انتظار بررسی دارید؛ لطفاً تا نتیجه صبر کنید" }, 429);
    const base = orderPrice(gb, days, perGb);
    let price = base;
    const discRaw = normDiscountCode(fd.get("discount"));
    if (discRaw) {
      const chk = await checkDiscount(env, discRaw, user.tg_id, price);
      if (chk.error) return json({ error: chk.error, code: "discount_invalid" }, 400);
      if (!(await reserveDiscount(env, chk.d.code))) return json({ error: "ظرفیت استفاده از این کد تخفیف تمام شده است", code: "discount_invalid" }, 400);
      disc = { code: chk.d.code, off: chk.off };
      price = chk.final;
    }
    let ins;
    try {
      ins = await run(env,
        `INSERT INTO bot_orders (user_id, kind, svc_id, service_name, gb, months, base_price, discount_code, discount_amount, final_price, status, created_at, source)
         VALUES (?, 'new', 0, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, 'site')`,
        user.tg_id, svcName, gb, days / 30, base, disc ? disc.code : "", disc ? disc.off : 0, price, t);
    } catch (e) {
      if (disc) await releaseDiscount(env, disc.code);
      throw e;
    }
    order = await one(env, "SELECT * FROM bot_orders WHERE id=?", ins.lastRowId);
    isNew = true;
    if (disc) {
      const lim = await one(env, "SELECT per_user FROM bot_discounts WHERE code=?", disc.code);
      const cnt = (await one(env, "SELECT COUNT(*) AS c FROM bot_orders WHERE user_id=? AND discount_code=? AND status IN ('pending','processing','approved')", user.tg_id, disc.code))?.c ?? 0;
      if (lim?.per_user && cnt > lim.per_user) {
        await run(env, "DELETE FROM bot_orders WHERE id=?", order.id);
        await releaseDiscount(env, disc.code);
        return json({ error: "شما قبلاً از این کد تخفیف استفاده کرده‌اید", code: "discount_invalid" }, 400);
      }
    }
  }

  const rollback = async () => {
    if (isNew) await run(env, "DELETE FROM bot_orders WHERE id=?", order.id);
    else await run(env, "UPDATE bot_orders SET status='rejected' WHERE id=?", order.id);
    if (disc) await releaseDiscount(env, disc.code);
  };

  const code = `S-${order.id}`;
  const days = Math.round((order.months || 0) * 30);
  const caption =
    `🔔 <b>رسید جدید</b> · <code>${code}</code> 🌐 سایت\n` +
    `${order.service_name ? `🏷 نام سرویس: <b>${esc(order.service_name)}</b>\n` : ""}${order.gb} گیگ · ${days} روز · ${toman(order.final_price)}\n${userLink(user)}` +
    (disc ? `\n🎟 کد تخفیف: <code>${esc(disc.code)}</code> (−${toman(disc.off)})` : "") +
    (note ? `\n📝 ${esc(clip(note, 500))}` : "");
  // دکمه‌ها همان دکمه‌های بات هستند (oa / or) تا از تلگرام هم قابل تأیید باشد
  const markup = kb([btn("✅ تأیید", `oa:${order.id}`), btn("❌ رد", `or:${order.id}`)]);

  const admins = [...(await allAdminIds(env))];
  admins.sort((a, b) => (isOwnerId(env, b) ? 1 : 0) - (isOwnerId(env, a) ? 1 : 0));
  let fileId = null, fileUid = null;
  let deliveredTo = 0;
  for (const adminId of admins) {
    if (!fileId) {
      const r = await sendPhotoUpload(env, adminId, file, caption, markup);
      if (r?.photo?.length) {
        const ph = r.photo[r.photo.length - 1];
        fileId = ph.file_id; fileUid = ph.file_unique_id ?? null;
        deliveredTo++;
      }
    } else if (await tg(env, "sendPhoto", { chat_id: adminId, photo: fileId, caption, parse_mode: "HTML", reply_markup: markup })) {
      deliveredTo++;
    }
  }
  if (!fileId || !deliveredTo) {
    await rollback();
    return json({ error: "ارسال رسید برای مدیر ناموفق بود؛ دوباره تلاش کنید یا به پشتیبانی پیام دهید" }, 502);
  }
  await run(env, "UPDATE bot_orders SET receipt_file=?, receipt_uid=?, receipt_type='photo' WHERE id=?", fileId, fileUid, order.id);
  await sendMsg(env, user.tg_id, `✅ رسید سفارش <code>${code}</code> از طریق سایت ثبت شد. پس از بررسی، نتیجه همین‌جا اعلام می‌شود.`).catch(() => {});
  return json({ ok: true, order: { id: order.id, code } });
}

// ───────────────────────────── Tickets ─────────────────────────────

const TICKET_CATS = { support: "پشتیبانی / مشکل فنی", payment: "پرداخت و سفارش", suggestion: "پیشنهاد", other: "سایر" };
const cleanText = (s, max) => String(s ?? "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "").trim().slice(0, max);

async function ticketNotifyAdmins(env, text) {
  for (const id of await allAdminIds(env)) await sendMsg(env, id, text);
}
async function ticketMessages(env, id) {
  return all(env, "SELECT sender, body, created_at FROM web_ticket_msgs WHERE ticket_id=? ORDER BY id", id);
}

async function ticketCreate(env, request, sess) {
  const b = await request.json().catch(() => null);
  const subject = cleanText(b?.subject, 100).replace(/\n/g, " ");
  const text = cleanText(b?.body, 2000);
  const cat = Object.hasOwn(TICKET_CATS, b?.category) ? b.category : "other";
  if (subject.length < 3) return json({ error: "عنوان درخواست را بنویسید (حداقل ۳ حرف)" }, 400);
  if (text.length < 5) return json({ error: "متن درخواست خیلی کوتاه است" }, 400);
  const openCnt = (await one(env, "SELECT COUNT(*) AS c FROM web_tickets WHERE tg_id=? AND status!='closed'", sess.tg_id))?.c ?? 0;
  if (openCnt >= 10) return json({ error: "چند درخواست باز دارید؛ ابتدا منتظر پاسخ بمانید یا آن‌ها را ببندید" }, 429);
  if (!(await rateLimit(env, `tk:new:${sess.tg_id}`, 5, 3600))) return json({ error: "تعداد درخواست‌ها زیاد است؛ کمی بعد دوباره تلاش کنید" }, 429);
  const t = now();
  const r = await run(env, "INSERT INTO web_tickets (tg_id, subject, category, status, last_by, created_at, updated_at) VALUES (?,?,?,'open','user',?,?)", sess.tg_id, subject, cat, t, t);
  await run(env, "INSERT INTO web_ticket_msgs (ticket_id, sender, admin_id, body, created_at) VALUES (?,?,NULL,?,?)", r.lastRowId, "user", text, t);
  const origin = new URL(request.url).origin;
  await ticketNotifyAdmins(env,
    `🎫 <b>درخواست جدید #${r.lastRowId}</b> 🌐 سایت\n${userLink(sess)}\n📂 ${esc(TICKET_CATS[cat])}\n📌 ${esc(subject)}\n\n${esc(clip(text, 800))}\n\n<a href="${esc(origin)}/admin">پاسخ در پنل مدیریت</a>`);
  return json({ ok: true, id: r.lastRowId });
}
async function ticketList(env, tgId) {
  return json({ tickets: await all(env, "SELECT id, subject, category, status, last_by, created_at, updated_at FROM web_tickets WHERE tg_id=? ORDER BY updated_at DESC LIMIT 50", tgId) });
}
async function ticketUserGet(env, id, tgId) {
  const t = await one(env, "SELECT id, subject, category, status, last_by, created_at, updated_at FROM web_tickets WHERE id=? AND tg_id=?", id, tgId);
  if (!t) return json({ error: "درخواست پیدا نشد" }, 404);
  return json({ ticket: t, messages: await ticketMessages(env, id) });
}
async function ticketUserReply(env, id, request, sess) {
  const t = await one(env, "SELECT id, subject, status FROM web_tickets WHERE id=? AND tg_id=?", id, sess.tg_id);
  if (!t) return json({ error: "درخواست پیدا نشد" }, 404);
  if (t.status === "closed") return json({ error: "این درخواست بسته شده است؛ یک درخواست جدید ثبت کنید" }, 400);
  const b = await request.json().catch(() => null);
  const text = cleanText(b?.body, 2000);
  if (text.length < 2) return json({ error: "متن پیام را بنویسید" }, 400);
  if (!(await rateLimit(env, `tk:reply:${sess.tg_id}`, 20, 3600))) return json({ error: "تعداد پیام‌ها زیاد است؛ کمی بعد دوباره تلاش کنید" }, 429);
  const n = now();
  await run(env, "INSERT INTO web_ticket_msgs (ticket_id, sender, admin_id, body, created_at) VALUES (?,?,NULL,?,?)", id, "user", text, n);
  await run(env, "UPDATE web_tickets SET status='open', last_by='user', updated_at=? WHERE id=?", n, id);
  const origin = new URL(request.url).origin;
  await ticketNotifyAdmins(env, `💬 <b>پیام جدید در درخواست #${id}</b>\n${userLink(sess)}\n📌 ${esc(t.subject)}\n\n${esc(clip(text, 800))}\n\n<a href="${esc(origin)}/admin">پاسخ در پنل مدیریت</a>`);
  return json({ ok: true });
}
async function ticketUserClose(env, id, tgId) {
  const r = await run(env, "UPDATE web_tickets SET status='closed', updated_at=? WHERE id=? AND tg_id=?", now(), id, tgId);
  return r.changes ? json({ ok: true }) : json({ error: "درخواست پیدا نشد" }, 404);
}

async function adminTickets(env, status) {
  const where = status === "all" ? "" : "WHERE t.status!='closed'";
  return all(env,
    `SELECT t.id, t.tg_id, t.subject, t.category, t.status, t.last_by, t.created_at, t.updated_at, u.name AS first_name, u.username
     FROM web_tickets t LEFT JOIN bot_users u ON u.id=t.tg_id ${where}
     ORDER BY (CASE WHEN t.status='open' THEN 0 WHEN t.status='answered' THEN 1 ELSE 2 END), t.updated_at DESC LIMIT 100`);
}
async function adminTicketGet(env, id) {
  const t = await one(env, "SELECT t.id, t.tg_id, t.subject, t.category, t.status, t.last_by, t.created_at, t.updated_at, u.name AS first_name, u.username FROM web_tickets t LEFT JOIN bot_users u ON u.id=t.tg_id WHERE t.id=?", id);
  if (!t) return json({ error: "درخواست پیدا نشد" }, 404);
  return json({ ticket: t, messages: await ticketMessages(env, id) });
}
async function adminTicketReply(env, id, request, adminId) {
  const t = await one(env, "SELECT id, tg_id, subject FROM web_tickets WHERE id=?", id);
  if (!t) return json({ error: "درخواست پیدا نشد" }, 404);
  const b = await request.json().catch(() => null);
  const text = cleanText(b?.body, 2000);
  if (text.length < 1) return json({ error: "متن پاسخ را بنویسید" }, 400);
  const n = now();
  await run(env, "INSERT INTO web_ticket_msgs (ticket_id, sender, admin_id, body, created_at) VALUES (?,?,?,?,?)", id, "admin", adminId, text, n);
  await run(env, "UPDATE web_tickets SET status='answered', last_by='admin', updated_at=? WHERE id=?", n, id);
  await logAction(env, adminId, "ticket_reply", `#${id}`).catch(() => {});
  await sendMsg(env, t.tg_id, `💬 <b>پاسخ پشتیبانی</b> — درخواست #${id}\n📌 ${esc(t.subject)}\n\n${esc(clip(text, 3000))}\n\n<i>برای ادامهٔ گفتگو وارد سایت شوید و از منو «ثبت درخواست / تیکت» را باز کنید.</i>`);
  return json({ ok: true });
}
async function adminTicketClose(env, id, adminId) {
  const t = await one(env, "SELECT id, tg_id, subject FROM web_tickets WHERE id=?", id);
  if (!t) return json({ error: "درخواست پیدا نشد" }, 404);
  await run(env, "UPDATE web_tickets SET status='closed', updated_at=? WHERE id=?", now(), id);
  await logAction(env, adminId, "ticket_close", `#${id}`).catch(() => {});
  await sendMsg(env, t.tg_id, `🔒 درخواست #${id} («${esc(t.subject)}») بسته شد.\nاگر هنوز مشکلی دارید یک درخواست جدید ثبت کنید.`);
  return json({ ok: true });
}

// ───────────────────────────── Admin API ─────────────────────────────

async function adminSummary(env) {
  const c = async (sql) => (await one(env, sql))?.c ?? 0;
  return {
    pending: await c("SELECT COUNT(*) AS c FROM bot_orders WHERE status='pending'"),
    orders: await c("SELECT COUNT(*) AS c FROM bot_orders"),
    completed: await c("SELECT COUNT(*) AS c FROM bot_orders WHERE status='approved'"),
    failed: await c("SELECT COUNT(*) AS c FROM bot_orders WHERE status='processing'"),
    users: await c("SELECT COUNT(*) AS c FROM bot_users"),
    tickets: await c("SELECT COUNT(*) AS c FROM web_tickets WHERE status='open'"),
  };
}


async function adminSettingsGet(env) {
  const s = await getSettings(env);
  const out = {};
  for (const [k, def] of Object.entries(SETTING_DEFS)) {
    if (def.type === "secret") out[`${k}_set`] = Boolean(s[k]);
    else out[k] = s[k] ?? "";
  }
  return out;
}

async function adminSettingsSave(env, request, adminId) {
  const body = await request.json().catch(() => null);
  const values = body?.values;
  if (!values || typeof values !== "object") return json({ error: "درخواست نامعتبر است" }, 400);
  const writes = [];
  for (const [k, def] of Object.entries(SETTING_DEFS)) {
    if (!(k in values)) continue;
    let v = String(values[k] ?? "").trim();
    if (def.type === "secret") {
      if (!v) continue;
      if (v.length > 200) return json({ error: `${def.label}: بیش از حد طولانی است` }, 400);
      writes.push([k, v]);
      continue;
    }
    if (!v) {
      writes.push([k, null]);
      continue;
    }
    if (def.type === "int" || def.type === "card") v = normDigits(v).replace(/[\s,-]/g, "");
    else if (def.type === "ints") v = normDigits(v).replace(/\s/g, "").replace(/^,+|,+$/g, "");
    if (def.type && VALIDATORS[def.type]) {
      const ok = VALIDATORS[def.type](v);
      if (!ok) return json({ error: `مقدار «${def.label}» معتبر نیست` }, 400);
      v = ok;
    }
    if (v.length > 500) return json({ error: `${def.label}: بیش از حد طولانی است` }, 400);
    writes.push([k, v]);
  }
  for (const [k, v] of writes) {
    if (v === null) await delSetting(env, k);
    else await setSetting(env, k, v);
  }
  await logAction(env, adminId, "web.settings", writes.map(([k]) => k).join(","));
  return json({ ok: true });
}

async function adminReceipts(env, status) {
  const st = ["pending", "approved", "rejected"].includes(status) ? status : "pending";
  return all(
    env,
    `SELECT o.id, o.status, 'photo' AS kind, (CASE WHEN o.source='site' THEN '[سایت]' ELSE '[ربات]' END) AS text, o.reason, o.created_at,
            (o.receipt_file IS NOT NULL AND o.receipt_file != '') AS has_file,
            o.id AS order_id, ${CODE_SQL} AS code,
            (CASE o.kind WHEN 'renew' THEN '🔄 تمدید: ' || o.service_name WHEN 'addvol' THEN '➕ افزایش حجم: ' || o.service_name ELSE o.service_name END) AS svc_name,
            o.gb AS volume_gb, (o.months * 30) AS duration_days, o.final_price AS price, ${STATUS_SQL} AS order_status,
            o.discount_code, o.discount_amount,
            o.user_id AS tg_id, u.name AS first_name, u.username
       FROM bot_orders o LEFT JOIN bot_users u ON u.id=o.user_id
      WHERE o.status=? ORDER BY o.id DESC LIMIT 50`,
    st,
  );
}

async function adminDiscounts(env) {
  return all(env, "SELECT rowid AS id, code, type, value, max_uses, used AS used_count, per_user, expires_at, min_price, active, NULL AS created_at FROM bot_discounts ORDER BY rowid DESC LIMIT 200");
}

async function adminDiscountCreate(env, request, adminId) {
  const b = await request.json().catch(() => null);
  if (!b || typeof b !== "object") return json({ error: "درخواست نامعتبر است" }, 400);
  let code = normDiscountCode(b.code);
  if (!code) code = `TGR-${randomCode(6)}`;
  if (!/^[A-Z0-9_-]{3,32}$/.test(code)) return json({ error: "کد فقط می‌تواند شامل حروف انگلیسی، عدد، - و _ باشد (۳ تا ۳۲ کاراکتر)" }, 400);
  const type = b.type === "fixed" ? "fixed" : b.type === "percent" ? "percent" : null;
  if (!type) return json({ error: "نوع تخفیف نامعتبر است" }, 400);
  const value = toInt(b.value);
  if (type === "percent" ? !inRange(value, 1, 100) : !inRange(value, 1, 100_000_000)) {
    return json({ error: type === "percent" ? "درصد تخفیف باید بین ۱ تا ۱۰۰ باشد" : "مبلغ تخفیف نامعتبر است" }, 400);
  }
  const opt = (v, min, max, label) => {
    if (v === undefined || v === null || String(v).trim() === "") return { v: null };
    const n = toInt(v);
    return inRange(n, min, max) ? { v: n } : { error: `${label} نامعتبر است` };
  };
  const mu = opt(b.max_uses, 1, 10_000_000, "سقف تعداد استفاده");
  const pu = opt(b.per_user, 1, 1000, "سقف استفاده هر کاربر");
  const mp = opt(b.min_price, 1, 1_000_000_000, "حداقل مبلغ سفارش");
  const ed = opt(b.expires_days, 1, 3650, "مدت اعتبار");
  const bad = [mu, pu, mp, ed].find((x) => x.error);
  if (bad) return json({ error: bad.error }, 400);
  if (await one(env, "SELECT 1 AS x FROM bot_discounts WHERE code=?", code)) return json({ error: "این کد قبلاً ثبت شده است" }, 409);
  await run(
    env,
    `INSERT INTO bot_discounts (code, type, value, max_uses, used, expires_at, active, per_user, min_price)
     VALUES (?,?,?,?,0,?,1,?,?)`,
    code, type, value, mu.v ?? 0, ed.v ? now() + ed.v * DAY : 0, pu.v ?? 1, mp.v,
  );
  await logAction(env, adminId, "discount.create", `code=${code} type=${type} value=${value} via=web`);
  return json({ ok: true, code });
}

async function adminDiscountToggle(env, id, adminId) {
  const r = await run(env, "UPDATE bot_discounts SET active=1-COALESCE(active,1) WHERE rowid=?", id);
  if (!r.changes) return json({ error: "کد پیدا نشد" }, 404);
  await logAction(env, adminId, "discount.toggle", `id=${id} via=web`);
  return json({ ok: true });
}

async function adminDiscountDelete(env, id, adminId) {
  const d = await one(env, "SELECT code, used FROM bot_discounts WHERE rowid=?", id);
  if (!d) return json({ error: "کد پیدا نشد" }, 404);
  if (d.used > 0) return json({ error: "این کد استفاده شده است و حذف نمی‌شود؛ آن را غیرفعال کنید" }, 400);
  await run(env, "DELETE FROM bot_discounts WHERE rowid=? AND used=0", id);
  await logAction(env, adminId, "discount.delete", `code=${d.code} via=web`);
  return json({ ok: true });
}

const STATUS_REV = { awaiting_payment: "rejected", pending_review: "pending", processing: "processing", completed: "approved" };
async function adminOrders(env, status) {
  const real = STATUS_REV[status];
  return all(
    env,
    `SELECT o.id, ${CODE_SQL} AS code,
            (CASE o.kind WHEN 'renew' THEN '🔄 تمدید: ' || o.service_name WHEN 'addvol' THEN '➕ افزایش حجم: ' || o.service_name ELSE o.service_name END) AS svc_name,
            o.gb AS volume_gb, (o.months * 30) AS duration_days, o.final_price AS price, ${STATUS_SQL} AS status, o.created_at,
            o.user_id AS tg_id, u.name AS first_name, u.username, s.sub_url
       FROM bot_orders o LEFT JOIN bot_users u ON u.id=o.user_id ${SVC_JOIN}
       ${real ? "WHERE o.status=?" : ""} ORDER BY o.id DESC LIMIT 60`,
    ...(real ? [real] : []),
  );
}

async function adminApprove(env, orderId, adminId) {
  const claim = await run(env, "UPDATE bot_orders SET status='processing' WHERE id=? AND status='pending'", orderId);
  if (!claim.changes) return json({ error: "این رسید قبلاً بررسی شده است" }, 409);
  const o = await one(env, "SELECT * FROM bot_orders WHERE id=?", orderId);
  const r = await fulfillOrder(env, o).catch((e) => ({ ok: false, error: e?.message ?? String(e) }));
  if (!r.ok) {
    await run(env, "UPDATE bot_orders SET status='pending' WHERE id=? AND status='processing'", orderId);
    await logAction(env, adminId, "payment.approve.fail", `order=${orderId} error=${String(r.error ?? "").slice(0, 150)} via=web`);
    return json({ ok: false, error: `فعال‌سازی ناموفق بود: ${r.error ?? "خطای نامشخص"}. تنظیمات پنل را بررسی و دوباره تأیید کنید.` }, 502);
  }
  await run(env, "UPDATE bot_orders SET status='approved' WHERE id=?", orderId);
  await logAction(env, adminId, "payment.approve", `order=${orderId} amount=${o.final_price} via=web`);
  await notifyFulfilled(env, o, r).catch(() => {});
  return json({ ok: true, sub_url: r.sub_url });
}

async function adminReject(env, orderId, reason, adminId) {
  const why = String(reason ?? "").trim().slice(0, 500);
  if (!why) return json({ error: "دلیل رد را بنویسید" }, 400);
  const g = await run(env, "UPDATE bot_orders SET status='rejected', reason=? WHERE id=? AND status='pending'", why, orderId);
  if (!g.changes) return json({ error: "این رسید قبلاً بررسی شده است" }, 409);
  const o = await one(env, "SELECT * FROM bot_orders WHERE id=?", orderId);
  if (o?.discount_code) await releaseDiscount(env, o.discount_code);
  await logAction(env, adminId, "payment.reject", `order=${orderId} reason=${why.slice(0, 200)} via=web`);
  if (o) await sendMsg(env, o.user_id, `❌ رسید سفارش <code>${o.source === "site" ? "S" : "B"}-${o.id}</code> تأیید نشد.\n❔ ${esc(why)}`, kb(btn("🛒 خرید مجدد", "buy")));
  return json({ ok: true });
}

async function adminRetry(env, orderId, adminId) {
  const claim = await run(env, "UPDATE bot_orders SET status='processing' WHERE id=? AND status='processing'", orderId);
  const o = await one(env, "SELECT * FROM bot_orders WHERE id=?", orderId);
  if (!o || !claim.changes) return json({ error: "برای این وضعیت ممکن نیست" }, 400);
  const r = await fulfillOrder(env, o).catch((e) => ({ ok: false, error: e?.message ?? String(e) }));
  if (!r.ok) {
    await logAction(env, adminId, "order.retry.fail", `order=${orderId} error=${String(r.error ?? "").slice(0, 150)} via=web`);
    return json({ ok: false, error: r.error ?? "ناموفق" }, 502);
  }
  await run(env, "UPDATE bot_orders SET status='approved' WHERE id=?", orderId);
  await logAction(env, adminId, "order.retry.ok", `order=${orderId} via=web`);
  await notifyFulfilled(env, o, r).catch(() => {});
  return json({ ok: true });
}

async function adminReceiptImage(env, orderId) {
  const p = await one(env, "SELECT receipt_file AS file_id FROM bot_orders WHERE id=?", orderId);
  if (!p?.file_id) return json({ error: "تصویری ثبت نشده است" }, 404);
  const f = await tg(env, "getFile", { file_id: p.file_id });
  if (!f?.file_path) return json({ error: "دریافت فایل از تلگرام ناموفق بود" }, 502);
  const r = await fetch(`https://api.telegram.org/file/bot${env.TELEGRAM_BOT_TOKEN}/${f.file_path}`);
  if (!r.ok) return json({ error: "دریافت فایل از تلگرام ناموفق بود" }, 502);
  const ext = (f.file_path.split(".").pop() ?? "").toLowerCase();
  const types = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif", pdf: "application/pdf" };
  const type = types[ext];
  return new Response(r.body, {
    headers: {
      "content-type": type ?? "application/octet-stream",
      "content-disposition": type ? "inline" : "attachment",
      "cache-control": "private, max-age=3600",
      ...SEC_HEADERS,
    },
  });
}

async function adminAdminsList(env, me) {
  const rows = await all(env, "SELECT a.id AS tg_id, u.name AS first_name, u.username FROM bot_admins a LEFT JOIN bot_users u ON u.id=a.id ORDER BY a.id");
  const envIds = [...envAdminIds(env)];
  const envRows = await Promise.all(
    envIds.map(async (id) => {
      const u = await one(env, "SELECT name AS first_name, username FROM bot_users WHERE id=?", id);
      return { tg_id: id, first_name: u?.first_name ?? null, username: u?.username ?? null, source: isOwnerId(env, id) ? "owner" : "env", removable: false };
    }),
  );
  return {
    can_manage: isOwnerId(env, me),
    admins: [...envRows, ...rows.filter((r) => !envAdminIds(env).has(Number(r.tg_id))).map((r) => ({ tg_id: Number(r.tg_id), first_name: r.first_name, username: r.username, source: "db", removable: true }))],
  };
}

async function adminAdminAdd(env, request, me) {
  if (!isOwnerId(env, me)) return json({ error: "فقط مالک می‌تواند مدیر اضافه کند" }, 403);
  const body = await request.json().catch(() => null);
  const raw = String(body?.who ?? "").trim().replace(/^@/, "");
  if (!raw) return json({ error: "آیدی عددی یا یوزرنیم را وارد کنید" }, 400);
  const n = toInt(raw);
  const user = n ? await one(env, "SELECT id FROM bot_users WHERE id=?", n) : await one(env, "SELECT id FROM bot_users WHERE LOWER(username)=LOWER(?)", raw);
  const id = user ? Number(user.id) : n;
  if (!id) return json({ error: "کاربر پیدا نشد؛ آیدی عددی بفرستید یا از او بخواهید ربات را استارت کند" }, 404);
  if (envAdminIds(env).has(id)) return json({ error: "این کاربر از قبل مدیر است" }, 409);
  await run(env, "INSERT OR IGNORE INTO bot_admins (id) VALUES (?)", id);
  await logAction(env, me, "admin.add", `id=${id} via=web`);
  return json({ ok: true });
}

async function adminAdminRemove(env, id, me) {
  if (!isOwnerId(env, me)) return json({ error: "فقط مالک می‌تواند مدیر حذف کند" }, 403);
  if (envAdminIds(env).has(id)) return json({ error: "این مدیر از تنظیمات ورکر تعریف شده و از اینجا حذف نمی‌شود" }, 400);
  await run(env, "DELETE FROM bot_admins WHERE id=?", id);
  await logAction(env, me, "admin.remove", `id=${id} via=web`);
  return json({ ok: true });
}

// ───────────────────────────── Backup ─────────────────────────────

// ───────────────────────────── Backup ─────────────────────────────

/** بکاپ ۱ — خریدها: آیدی عددی، یوزرنیم تلگرام، حجم، مدت و لینک کانفیگ (خریدهای ربات + سایت). رمز پنل و توکن ربات هرگز در خروجی نیست. */
async function adminBackup(env, adminId) {
  const rows = await all(
    env,
    `SELECT s.user_id, u.username AS tg_username, s.gb AS volume_gb, s.expire, s.created_at, s.sub_url
       FROM bot_services s LEFT JOIN bot_users u ON u.id = s.user_id ORDER BY s.id`,
  );
  const base = (await pgConfig(env))?.base ?? "";
  const services = rows.map((r) => ({
    user_id: r.user_id,
    tg_username: r.tg_username,
    volume_gb: +Number(r.volume_gb || 0).toFixed(2),
    duration_days: r.expire && r.created_at ? Math.max(1, Math.round((r.expire - r.created_at) / DAY)) : null,
    sub_url: !r.sub_url ? "" : r.sub_url.startsWith("http") ? r.sub_url : base + r.sub_url,
  }));
  await logAction(env, adminId, "backup", `${services.length} services`);
  return json({ meta: { app: `${BRAND} VPN`, version: 3, created_at: now(), count: services.length }, services });
}

const gbN = (b) => (Number(b || 0) / GB).toFixed(2) + " GB";
async function panelUsageMap(env) {
  const map = new Map();
  let offset = 0;
  const limit = 200;
  for (let i = 0; i < 50; i++) {
    const r = await pgFetch(env, `/api/users?offset=${offset}&limit=${limit}`);
    if (!r.ok) throw new Error(r.error ?? "خواندن لیست کاربران پنل ناموفق بود");
    const arr = Array.isArray(r.data) ? r.data : r.data?.users ?? [];
    for (const u of arr) map.set(u.username, u);
    offset += arr.length;
    if (!arr.length || arr.length < limit || (r.data?.total != null && offset >= r.data.total)) break;
  }
  return map;
}

/** بکاپ ۲ — مصرف زنده: هر بار که اجرا شود همان لحظه از پنل می‌خواند (مصرف‌شده، باقی‌مانده، روز باقی‌مانده). */
async function adminBackupUsage(env, adminId) {
  const rows = await all(
    env,
    `SELECT s.id, s.user_id, u.username AS tg_username, s.name, s.panel_username, s.gb, s.expire
       FROM bot_services s LEFT JOIN bot_users u ON u.id = s.user_id ORDER BY s.id`,
  );
  let map = new Map(), note = "";
  try { map = await panelUsageMap(env); } catch (e) { note = "Panel list failed: " + (e?.message ?? e); }
  const miss = rows.filter((r) => !map.has(r.panel_username)).slice(0, 40);
  for (let i = 0; i < miss.length; i += 8) {
    await Promise.all(miss.slice(i, i + 8).map((r) => pgGetUser(env, r.panel_username).then((g) => { if (g.ok && g.data) map.set(r.panel_username, g.data); }).catch(() => {})));
  }
  const t = now();
  let active = 0, expired = 0, limited = 0, unknown = 0;
  const out = [];
  const L = [];
  rows.forEach((r, i) => {
    const j = map.get(r.panel_username);
    const item = { user_id: r.user_id, tg_username: r.tg_username, name: r.name, panel_username: r.panel_username };
    L.push("#" + (i + 1), "Numeric ID: " + r.user_id, "Telegram: " + (r.tg_username ? "@" + r.tg_username : "-"), "Service: " + (r.name || "-"), "Panel user: " + (r.panel_username || "-"));
    if (!j) {
      unknown++;
      item.status = "unknown";
      L.push("Status: unknown (not found in panel)", "Volume: " + +Number(r.gb || 0).toFixed(2) + " GB (from DB)", "Used: ?", "Remaining: ?", "Days left: " + (r.expire ? Math.max(Math.ceil((r.expire - t) / DAY), 0) : "-"));
    } else {
      const lim = j.data_limit || 0, used = j.used_traffic || 0, exp = j.expire || 0;
      const daysLeft = exp ? Math.ceil((exp - t) / DAY) : null;
      const st = j.status || "-";
      if (st === "active") active++; else if (st === "expired" || (daysLeft !== null && daysLeft < 0)) expired++; else if (st === "limited") limited++;
      Object.assign(item, { status: st, total_bytes: lim, used_bytes: used, left_bytes: lim ? Math.max(lim - used, 0) : null, days_left: daysLeft, expire: exp || null });
      L.push("Status: " + st, "Volume: " + (lim ? gbN(lim) : "Unlimited"), "Used: " + gbN(used), "Remaining: " + (lim ? gbN(Math.max(lim - used, 0)) : "Unlimited"),
        "Days left: " + (exp ? (daysLeft < 0 ? "Expired" : daysLeft + " days") : "Unlimited") + (exp ? "  (Expire: " + new Date(exp * 1000).toISOString().slice(0, 10) + ")" : ""));
    }
    L.push("----------------------------------------");
    out.push(item);
  });
  const stamp = new Date().toISOString().replace("T", " ").slice(0, 16) + " UTC";
  const head = ["TGR VPN - Usage Backup (live from panel)", "Created: " + stamp, "Total services: " + rows.length, `Active: ${active} | Expired: ${expired} | Limited: ${limited} | Unknown: ${unknown}`, ...(note ? [note] : []), "", "========================================"];
  await logAction(env, adminId, "backup.usage", `${rows.length} services`);
  return json({
    meta: { app: `${BRAND} VPN`, created_at: now(), count: rows.length, active, expired, limited, unknown, users: new Set(rows.map((r) => r.user_id)).size },
    rows: out,
    text: [...head, ...L].join("\r\n") + "\r\n",
  });
}

// ───────────────────────────── Router ─────────────────────────────

const safeNext = (n) => (typeof n === "string" && /^\/(app|admin)([/?#].*)?$/.test(n) ? n : "/app");

async function route(request, env, ctx) {
  if (!env.DB) return html("<h1 dir=rtl>پایگاه داده (DB) به این ورکر وصل نشده است.</h1>", 500);
  if (!env.TELEGRAM_BOT_TOKEN) return html("<h1 dir=rtl>متغیر TELEGRAM_BOT_TOKEN تنظیم نشده است.</h1>", 500);
  await ensureSchema(env);
  await loadShopCfg(env);

  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = request.method;

  if (path.startsWith("/api/")) return api(request, env, path, method);
  if (method !== "GET" && method !== "HEAD") return json({ error: "method not allowed" }, 405);

  const sess = path === "/login" ? null : await getSession(request, env);

  if (path === "/") {
    const s = await getSettings(env).catch(() => ({}));
    return html(landingPage(env, s, sess), 200, "private, no-store");
  }
  if (path === "/login") {
    const cur = await getSession(request, env);
    const next = safeNext(url.searchParams.get("next"));
    if (cur) return redirect(next);
    return html(loginPage(env, next));
  }
  if (path === "/app") {
    if (!sess) return redirect(`/login?next=${encodeURIComponent("/app" + url.search)}`);
    return html(appPage(env));
  }
  if (path === "/admin") {
    if (!sess) return redirect("/login?next=%2Fadmin");
    if (!(await isAdminId(env, sess.tg_id))) return html(shell("دسترسی ندارید", `<div class="max-w-md mx-auto mt-24 glass rounded-3xl p-8 text-center"><h1 class="text-xl font-bold mb-3">⛔ دسترسی ندارید</h1><p class="text-slate-400 mb-6">این بخش فقط برای مدیران است.</p><a href="/app" class="btn-primary px-6 py-3 rounded-xl inline-block">بازگشت به حساب من</a></div>`), 403);
    return html(adminPage(env));
  }
  return html(shell("یافت نشد", `<div class="max-w-md mx-auto mt-24 glass rounded-3xl p-8 text-center"><h1 class="text-xl font-bold mb-3">۴۰۴</h1><a href="/" class="text-indigo-400">بازگشت به صفحه اصلی</a></div>`), 404);
}

async function api(request, env, path, method) {
  if (method !== "GET") {
    if (!sameOrigin(request) || request.headers.get("x-requested-with") !== "fetch") return json({ error: "forbidden" }, 403);
  }
  if (path === "/api/auth/request" && method === "POST") return authRequest(env, request);
  if (path === "/api/auth/verify" && method === "POST") return authVerify(env, request);
  if (path === "/api/auth/password" && method === "POST") return authPassword(env, request);
  if (path === "/api/auth/logout" && method === "POST") return authLogout(env, request);

  const sess = await getSession(request, env);
  if (!sess) return json({ error: "unauthorized" }, 401);
  const admin = await isAdminId(env, sess.tg_id);

  if (path === "/api/me" && method === "GET") {
    return json({ tg_id: sess.tg_id, name: sess.first_name || sess.username || String(sess.tg_id), is_admin: admin, is_owner: isOwnerId(env, sess.tg_id) });
  }
  if (path === "/api/shop" && method === "GET") return json(await apiShop(env));
  if (path === "/api/orders" && method === "GET") return json({ orders: await apiOrders(env, sess.tg_id) });
  if (path === "/api/order" && method === "POST") return submitReceipt(env, request, sess);
  if (path === "/api/discount/check" && method === "POST") return apiDiscountCheck(env, request, sess);

  // تیکت‌ها (کاربر)
  if (path === "/api/tickets" && method === "GET") return ticketList(env, sess.tg_id);
  if (path === "/api/tickets" && method === "POST") return ticketCreate(env, request, sess);
  {
    const tm = path.match(/^\/api\/tickets\/(\d+)(?:\/(reply|close))?$/);
    if (tm) {
      const tid = Number(tm[1]);
      if (!tm[2] && method === "GET") return ticketUserGet(env, tid, sess.tg_id);
      if (tm[2] === "reply" && method === "POST") return ticketUserReply(env, tid, request, sess);
      if (tm[2] === "close" && method === "POST") return ticketUserClose(env, tid, sess.tg_id);
    }
  }

  if (!path.startsWith("/api/admin/")) return json({ error: "not found" }, 404);
  if (!admin) return json({ error: "forbidden" }, 403);
  const sub = path.slice("/api/admin/".length);
  let m;

  if (sub === "summary" && method === "GET") return json(await adminSummary(env));
  if (sub === "backup" && method === "GET") return adminBackup(env, sess.tg_id);
  if (sub === "backup/usage" && method === "GET") return adminBackupUsage(env, sess.tg_id);
  if (sub === "settings" && method === "GET") return json(await adminSettingsGet(env));
  if (sub === "settings" && method === "POST") return adminSettingsSave(env, request, sess.tg_id);
  if (sub === "panel/test" && method === "POST") {
    const r = await pgSystem(env);
    return r.ok ? json({ ok: true, info: r.data ? { users: r.data.total_user ?? r.data.users_total ?? null, version: r.data.version ?? null } : null }) : json({ ok: false, error: r.error ?? "اتصال ناموفق بود" }, 502);
  }
  if (sub === "receipts" && method === "GET") return json({ receipts: await adminReceipts(env, new URL(request.url).searchParams.get("status")) });
  if ((m = sub.match(/^receipts\/(\d+)\/image$/)) && method === "GET") return adminReceiptImage(env, Number(m[1]));
  if ((m = sub.match(/^receipts\/(\d+)\/approve$/)) && method === "POST") return adminApprove(env, Number(m[1]), sess.tg_id);
  if ((m = sub.match(/^receipts\/(\d+)\/reject$/)) && method === "POST") {
    const body = await request.json().catch(() => null);
    return adminReject(env, Number(m[1]), body?.reason, sess.tg_id);
  }
  if (sub === "orders" && method === "GET") return json({ orders: await adminOrders(env, new URL(request.url).searchParams.get("status")) });
  if ((m = sub.match(/^orders\/(\d+)\/retry$/)) && method === "POST") return adminRetry(env, Number(m[1]), sess.tg_id);
  if (sub === "discounts" && method === "GET") return json({ discounts: await adminDiscounts(env) });
  if (sub === "discounts" && method === "POST") return adminDiscountCreate(env, request, sess.tg_id);
  if ((m = sub.match(/^discounts\/(\d+)\/toggle$/)) && method === "POST") return adminDiscountToggle(env, Number(m[1]), sess.tg_id);
  if ((m = sub.match(/^discounts\/(\d+)$/)) && method === "DELETE") return adminDiscountDelete(env, Number(m[1]), sess.tg_id);
  if (sub === "tickets" && method === "GET") return json({ tickets: await adminTickets(env, new URL(request.url).searchParams.get("status")) });
  if ((m = sub.match(/^tickets\/(\d+)$/)) && method === "GET") return adminTicketGet(env, Number(m[1]));
  if ((m = sub.match(/^tickets\/(\d+)\/reply$/)) && method === "POST") return adminTicketReply(env, Number(m[1]), request, sess.tg_id);
  if ((m = sub.match(/^tickets\/(\d+)\/close$/)) && method === "POST") return adminTicketClose(env, Number(m[1]), sess.tg_id);
  if (sub === "admins" && method === "GET") return json(await adminAdminsList(env, sess.tg_id));
  if (sub === "admins" && method === "POST") return adminAdminAdd(env, request, sess.tg_id);
  if ((m = sub.match(/^admins\/(\d+)$/)) && method === "DELETE") return adminAdminRemove(env, Number(m[1]), sess.tg_id);
  return json({ error: "not found" }, 404);
}

// ───────────────────────────── Pages ─────────────────────────────

const CSS = `
* { font-family: 'Vazirmatn', system-ui, sans-serif; }
body { background: radial-gradient(ellipse 90% 55% at 50% -8%, #0b2f78 0%, #04102b 38%, #000000 78%); background-attachment: fixed; background-color: #000; min-height: 100vh; }
.glass { background: rgba(6, 12, 26, 0.7); backdrop-filter: blur(18px); border: 1px solid rgba(96, 165, 250, 0.15); }
.glow { box-shadow: 0 0 70px rgba(37, 99, 235, 0.22); }
.btn-primary { background: linear-gradient(135deg, #2563eb, #0ea5e9); box-shadow: 0 6px 22px rgba(37,99,235,.35), inset 0 1px 0 rgba(255,255,255,.22); transition: .15s; }
.btn-primary:hover { background: linear-gradient(135deg, #1d4ed8, #0284c7); transform: translateY(-1px); }
.btn-primary:disabled { opacity: .5; cursor: not-allowed; transform: none; }
.btn-ghost { background: rgba(10,22,46,.7); border: 1px solid rgba(148,163,184,.2); transition: .15s; }
.btn-ghost:hover { background: rgba(20,40,80,.8); }
.btn-danger { background: rgba(220,38,38,.85); } .btn-danger:hover { background: rgba(185,28,28,.95); }
.btn-ok { background: rgba(5,150,105,.9); } .btn-ok:hover { background: rgba(4,120,87,1); }
.inp { background: rgba(0,3,12,.6); border: 1px solid rgba(148,163,184,.25); border-radius: 12px; padding: .7rem 1rem; width: 100%; color: #f1f5f9; }
.inp:focus { outline: none; border-color: #2563eb; }
.chip { padding: .55rem 1.1rem; border-radius: 999px; border: 1px solid rgba(148,163,184,.25); background: rgba(6,12,26,.6); cursor: pointer; transition: .15s; }
.chip.on { background: linear-gradient(135deg,#2563eb,#0ea5e9); border-color: transparent; }
.tab { padding: .6rem 1.2rem; border-radius: 12px; cursor: pointer; color: #8aa0c4; }
.tab.on { background: rgba(37,99,235,.2); color: #fff; }
.credit { text-align: center; padding: 1.1rem 1rem 1.6rem; font-size: .78rem; color: #5f7396; letter-spacing: .01em; }
.credit strong { font-weight: 600; background: linear-gradient(135deg, #60a5fa, #38bdf8); -webkit-background-clip: text; background-clip: text; color: transparent; }
.credit a { text-decoration: none; } .credit a:hover strong { filter: brightness(1.25); text-decoration: underline; text-underline-offset: 3px; }
.credit span { color: #7dd3fc; margin: 0 .15rem; }
#toast { position: fixed; bottom: 20px; left: 50%; transform: translateX(-50%); z-index: 50; }
.mono { font-family: ui-monospace, monospace; direction: ltr; unicode-bidi: plaintext; }
.mbtn { width: 42px; height: 42px; border-radius: 12px; display: inline-flex; align-items: center; justify-content: center; background: rgba(10,22,46,.7); border: 1px solid rgba(148,163,184,.2); color: #e2e8f0; cursor: pointer; transition: .15s; flex-shrink: 0; }
.mbtn:hover { background: rgba(20,40,80,.8); }
.mov { position: fixed; inset: 0; background: rgba(0,3,12,.65); backdrop-filter: blur(2px); opacity: 0; pointer-events: none; transition: opacity .2s; z-index: 40; }
.mov.open { opacity: 1; pointer-events: auto; }
.drawer { position: fixed; top: 0; right: 0; bottom: 0; width: min(84vw, 300px); background: #040a16; border-left: 1px solid rgba(148,163,184,.15); transform: translateX(100%); visibility: hidden; transition: transform .25s ease, visibility .25s; z-index: 45; padding: 1rem; overflow-y: auto; }
.drawer.open { transform: translateX(0); visibility: visible; }
.mitem { display: flex; align-items: center; gap: .7rem; width: 100%; padding: .8rem 1rem; border-radius: 12px; color: #cbd5e1; text-align: right; cursor: pointer; background: transparent; border: 0; font-size: .95rem; }
.mitem:hover { background: rgba(20,40,80,.5); }
.mitem.on { background: rgba(37,99,235,.2); color: #fff; }
.msep { height: 1px; background: rgba(148,163,184,.15); margin: .6rem 0; }
.cut { text-decoration: line-through; color: #8aa0c4; }
.bk-ov { position: fixed; inset: 0; z-index: 60; display: flex; align-items: center; justify-content: center; padding: 1rem; background: rgba(0,3,12,.82); backdrop-filter: blur(10px); animation: bkIn .25s ease; }
@keyframes bkIn { from { opacity: 0; } to { opacity: 1; } }
.bk-card { position: relative; overflow: hidden; width: min(100%, 420px); border-radius: 28px; padding: 2rem 1.5rem 1.6rem; text-align: center; background: rgba(6,12,26,.88); border: 1px solid rgba(148,163,184,.15); box-shadow: 0 0 80px rgba(37,99,235,.28); animation: bkPop .35s cubic-bezier(.2,.9,.3,1.2); }
.bk-card::before { content: ""; position: absolute; top: -35%; left: -20%; right: -20%; height: 70%; background: radial-gradient(closest-side, rgba(14,165,233,.30), transparent); pointer-events: none; }
.bk-card > * { position: relative; }
@keyframes bkPop { from { opacity: 0; transform: scale(.92) translateY(10px); } to { opacity: 1; transform: none; } }
.bk-orbit { position: relative; width: 112px; height: 112px; margin: 0 auto 1.4rem; }
.bk-ring { position: absolute; inset: 0; border-radius: 50%; border: 3px solid transparent; border-top-color: #60a5fa; border-left-color: #0ea5e9; animation: bkSpin 1.1s linear infinite; }
.bk-ring.r2 { inset: 12px; border-top-color: #38bdf8; border-left-color: transparent; border-right-color: #2563eb; animation-duration: 1.7s; animation-direction: reverse; }
.bk-ring.r3 { inset: 24px; border-top-color: #7dd3fc; border-left-color: transparent; animation-duration: 2.3s; }
.bk-core { position: absolute; inset: 36px; border-radius: 16px; display: flex; align-items: center; justify-content: center; font-weight: 700; font-size: 1.3rem; background: linear-gradient(135deg,#2563eb,#0ea5e9); box-shadow: 0 0 30px rgba(37,99,235,.6); animation: bkPulse 1.6s ease-in-out infinite; }
@keyframes bkSpin { to { transform: rotate(360deg); } }
@keyframes bkPulse { 0%,100% { transform: scale(1); } 50% { transform: scale(1.1); } }
.bk-bar { height: 8px; border-radius: 99px; background: rgba(148,163,184,.15); overflow: hidden; }
.bk-fill { position: relative; height: 100%; width: 0; border-radius: 99px; overflow: hidden; background: linear-gradient(90deg,#2563eb,#0ea5e9,#7dd3fc); transition: width .45s ease; }
.bk-fill::after { content: ""; position: absolute; inset: 0; background: linear-gradient(90deg, transparent, rgba(255,255,255,.45), transparent); transform: translateX(120%); animation: bkShine 1.4s linear infinite; }
@keyframes bkShine { to { transform: translateX(-120%); } }
.bk-steps { margin-top: 1.1rem; text-align: right; }
.bk-step { display: flex; align-items: center; gap: .6rem; padding: .3rem .2rem; font-size: .85rem; color: #5f7396; transition: color .2s; }
.bk-step.on { color: #e2e8f0; }
.bk-step.done { color: #6ee7b7; }
.bk-step .ic { width: 1.1rem; text-align: center; }
.bk-ok { width: 84px; height: 84px; margin: 0 auto 1.1rem; border-radius: 50%; display: flex; align-items: center; justify-content: center; background: linear-gradient(135deg,#059669,#10b981); box-shadow: 0 0 40px rgba(16,185,129,.45); animation: bkPop .4s cubic-bezier(.2,.9,.3,1.3); }
.bk-ok svg { width: 42px; height: 42px; stroke-dasharray: 40; stroke-dashoffset: 40; animation: bkDraw .5s .2s ease forwards; }
@keyframes bkDraw { to { stroke-dashoffset: 0; } }
.bk-stat { background: rgba(0,3,12,.55); border: 1px solid rgba(148,163,184,.14); border-radius: 14px; padding: .7rem .4rem; }
@media (prefers-reduced-motion: reduce) { .bk-ring, .bk-core, .bk-fill::after { animation: none; } }
.fx-ring { position: fixed; z-index: 80; width: 24px; height: 24px; margin: -12px 0 0 -12px; border-radius: 50%; pointer-events: none; border: 2px solid #93c5fd; background: radial-gradient(circle, rgba(14,165,233,.45), rgba(37,99,235,.12) 60%, transparent 70%); box-shadow: 0 0 22px rgba(96,165,250,.75), inset 0 0 12px rgba(56,189,248,.5); animation: fxRing .65s cubic-bezier(.15,.7,.3,1) forwards; }
.fx-ring.b { border-color: #7dd3fc; box-shadow: 0 0 18px rgba(125,211,252,.6); background: none; animation-duration: .85s; animation-delay: .07s; opacity: 0; }
@keyframes fxRing { 0% { transform: scale(.2); opacity: .95; } 70% { opacity: .5; } 100% { transform: scale(4.2); opacity: 0; } }
.fx-press { transform: scale(.95) !important; transition: transform .12s ease !important; filter: brightness(1.15); }
@media (prefers-reduced-motion: reduce) { .fx-ring { display: none; } .fx-press { transform: none !important; } }
body::before { content: ""; position: fixed; inset: 0; z-index: -1; pointer-events: none; background-image: linear-gradient(rgba(59,130,246,.07) 1px, transparent 1px), linear-gradient(90deg, rgba(59,130,246,.07) 1px, transparent 1px); background-size: 56px 56px; -webkit-mask-image: radial-gradient(ellipse 70% 55% at 50% 0%, #000 25%, transparent 75%); mask-image: radial-gradient(ellipse 70% 55% at 50% 0%, #000 25%, transparent 75%); }
.grad-text { background: linear-gradient(90deg, #60a5fa, #38bdf8 55%, #7dd3fc); -webkit-background-clip: text; background-clip: text; color: transparent; }
.nav-link { color: #9fb2d0; transition: .15s; font-size: .9rem; }
.nav-link:hover { color: #fff; }
.card-hover { transition: transform .2s, border-color .2s, box-shadow .2s; }
.card-hover:hover { transform: translateY(-3px); border-color: rgba(96,165,250,.4); box-shadow: 0 12px 40px rgba(37,99,235,.18); }
.ico-box { width: 46px; height: 46px; border-radius: 14px; display: flex; align-items: center; justify-content: center; color: #7dd3fc; background: linear-gradient(135deg, rgba(37,99,235,.28), rgba(14,165,233,.12)); border: 1px solid rgba(96,165,250,.25); }
.plan { position: relative; display: flex; flex-direction: column; padding: 1.75rem; border-radius: 24px; background: rgba(6,12,26,.72); border: 1px solid rgba(96,165,250,.14); backdrop-filter: blur(18px); transition: transform .2s, border-color .2s; }
.plan:hover { border-color: rgba(96,165,250,.4); transform: translateY(-3px); }
.plan-rec { border-color: rgba(59,130,246,.65); box-shadow: 0 0 0 1px rgba(59,130,246,.35), 0 18px 60px rgba(37,99,235,.28); background: linear-gradient(180deg, rgba(37,99,235,.16), rgba(6,12,26,.82) 45%); }
.plan-badge { position: absolute; top: -12px; left: 50%; transform: translateX(-50%); padding: .2rem .9rem; border-radius: 999px; font-size: .72rem; font-weight: 600; background: linear-gradient(135deg, #2563eb, #0ea5e9); box-shadow: 0 6px 20px rgba(37,99,235,.45); }
.hero-orb { position: relative; width: 150px; height: 150px; margin: 0 auto 1.2rem; display: flex; align-items: center; justify-content: center; }
.hero-orb::before, .hero-orb::after { content: ""; position: absolute; inset: 0; border-radius: 50%; border: 1px solid rgba(96,165,250,.5); animation: orbPulse 2.8s ease-out infinite; }
.hero-orb::after { animation-delay: 1.4s; }
@keyframes orbPulse { 0% { transform: scale(.62); opacity: .9; } 100% { transform: scale(1.25); opacity: 0; } }
.hero-core { width: 92px; height: 92px; border-radius: 28px; display: flex; align-items: center; justify-content: center; background: linear-gradient(135deg, #2563eb, #0ea5e9); box-shadow: 0 0 50px rgba(37,99,235,.6), inset 0 1px 0 rgba(255,255,255,.35); }
.hero-glow { position: absolute; width: 560px; height: 560px; border-radius: 50%; pointer-events: none; background: radial-gradient(closest-side, rgba(37,99,235,.26), transparent); }
.faq summary { cursor: pointer; list-style: none; }
.faq summary::-webkit-details-marker { display: none; }
.chev { transition: transform .2s; }
.faq details[open] .chev { transform: rotate(180deg); }
.faq details[open] { border-color: rgba(96,165,250,.35); }
@media (prefers-reduced-motion: reduce) { .hero-orb::before, .hero-orb::after { animation: none; } }

/* ── دکمه‌های رفرش و حالت روشن/تیره ── */
.uctl { position: fixed; left: 14px; bottom: calc(14px + env(safe-area-inset-bottom, 0px)); z-index: 35; display: flex; gap: .5rem; }
.uctl .mbtn { backdrop-filter: blur(12px); box-shadow: 0 6px 22px rgba(37,99,235,.28); }
.uctl .mbtn:focus-visible { outline: 2px solid #38bdf8; outline-offset: 2px; }
.uctl svg { width: 20px; height: 20px; }
.uctl .i-moon, html[data-theme="light"] .uctl .i-sun { display: none; }
html[data-theme="light"] .uctl .i-moon { display: block; }
.credit { padding-bottom: 5rem; }

/* ── تم روشن: همان آبی‌ها و گرادیان‌ها، روی زمینهٔ روشن ── */
html[data-theme="light"] { color-scheme: light; }
html[data-theme="light"] body { background: radial-gradient(ellipse 90% 55% at 50% -8%, #bfdbfe 0%, #e8f1ff 40%, #f8fbff 78%); background-attachment: fixed; background-color: #f8fbff; color: #0f1a2e; }
html[data-theme="light"] .glass, html[data-theme="light"] .plan, html[data-theme="light"] .bk-card { background: rgba(255,255,255,.78); border-color: rgba(37,99,235,.18); }
html[data-theme="light"] .plan:hover, html[data-theme="light"] .card-hover:hover { border-color: rgba(37,99,235,.45); }
html[data-theme="light"] .plan-rec { border-color: rgba(37,99,235,.65); background: linear-gradient(180deg, rgba(37,99,235,.12), rgba(255,255,255,.9) 45%); }
html[data-theme="light"] .glow { box-shadow: 0 0 70px rgba(37,99,235,.16); }
html[data-theme="light"] .btn-ghost, html[data-theme="light"] .mbtn { background: rgba(255,255,255,.85); border-color: rgba(37,99,235,.22); color: #12305f; }
html[data-theme="light"] .btn-ghost:hover, html[data-theme="light"] .mbtn:hover { background: #dbeafe; }
html[data-theme="light"] .inp { background: #fff; border-color: rgba(58,76,107,.28); color: #0f1a2e; }
html[data-theme="light"] .inp:focus { border-color: #2563eb; }
html[data-theme="light"] .chip:not(.on) { background: rgba(255,255,255,.85); border-color: rgba(37,99,235,.22); }
html[data-theme="light"] .tab { color: #4a5f85; }
html[data-theme="light"] .tab.on, html[data-theme="light"] .mitem.on { background: rgba(37,99,235,.14); color: #1d4ed8; }
html[data-theme="light"] .drawer { background: #f8fbff; border-left-color: rgba(37,99,235,.18); }
html[data-theme="light"] .mitem { color: #1f2d48; }
html[data-theme="light"] .mitem:hover { background: #e2ebfa; }
html[data-theme="light"] .mov { background: rgba(15,26,46,.35); }
html[data-theme="light"] .msep { background: rgba(58,76,107,.16); }
html[data-theme="light"] .nav-link { color: #3a4c6b; }
html[data-theme="light"] .nav-link:hover { color: #1d4ed8; }
html[data-theme="light"] .credit, html[data-theme="light"] .cut { color: #5a6e8f; }
html[data-theme="light"] .credit strong, html[data-theme="light"] .grad-text { background-image: linear-gradient(90deg, #1d4ed8, #0284c7); }
html[data-theme="light"] .credit span, html[data-theme="light"] .ico-box { color: #0369a1; }
html[data-theme="light"] .bk-ov { background: rgba(226,235,250,.85); }
html[data-theme="light"] .bk-stat { background: #f1f6ff; border-color: rgba(37,99,235,.16); }
html[data-theme="light"] .bk-step { color: #7d92b4; }
html[data-theme="light"] .bk-step.on { color: #0f1a2e; }
html[data-theme="light"] .bk-step.done { color: #047857; }
html[data-theme="light"] .fx-ring { border-color: #2563eb; }

/* متن‌ها و سطوح Tailwind در حالت روشن */
html[data-theme="light"] :is(.text-slate-100, .text-slate-200) { color: #0f1a2e; }
html[data-theme="light"] .text-slate-300 { color: #25375a; }
html[data-theme="light"] .text-slate-400 { color: #4a5f85; }
html[data-theme="light"] :is(.text-slate-500, [class~="disabled:text-slate-500"]:disabled) { color: #647899; }
html[data-theme="light"] :is(.text-sky-200, .text-sky-300, .text-sky-400) { color: #0369a1; }
html[data-theme="light"] :is(.text-indigo-100, .text-indigo-300, .text-indigo-400) { color: #1d4ed8; }
html[data-theme="light"] :is(.text-emerald-300, .text-emerald-400) { color: #047857; }
html[data-theme="light"] :is(.text-red-300, .text-red-400) { color: #b91c1c; }
html[data-theme="light"] :is(.text-amber-200, .text-amber-300) { color: #92400e; }
html[data-theme="light"] :is([class~="bg-black/55"]) { background-color: rgba(255,255,255,.75); }
html[data-theme="light"] :is([class~="bg-black/30"], [class~="bg-slate-900/60"], [class~="bg-slate-900/70"], [class~="bg-slate-800/70"]) { background-color: rgba(219,234,254,.65); }
html[data-theme="light"] :is([class~="border-slate-700/60"], [class~="border-slate-700/50"], [class~="border-slate-600/30"]) { border-color: rgba(58,76,107,.18); }
html[data-theme="light"] [class~="bg-indigo-500/25"] { color: #1d4ed8; }
/* روی پس‌زمینه‌های رنگی، متن سفید می‌ماند */
html[data-theme="light"] :is(.btn-primary, .btn-danger, .btn-ok, .chip.on, .plan-badge, .bk-core, .bg-gradient-to-r, .bg-red-600, .bg-emerald-600, .hero-core) { color: #fff; }
html[data-theme="light"] :is(.btn-primary, .btn-danger, .btn-ok, .chip.on, .bg-gradient-to-r) :is([class*="text-slate-"], [class*="text-sky-"], [class*="text-indigo-"]) { color: #fff; }
`;

const MENU_ICON = `<svg class="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 6h16M4 12h16M4 18h16"/></svg>`;
/** دکمه همبرگری (در صفحهٔ راست‌چین، اولین عنصر هدر = بالا سمت راست) */
const menuBtn = () => `<button id="mbtn" type="button" class="mbtn" aria-label="منو" aria-controls="drawer" aria-expanded="false">${MENU_ICON}</button>`;
const menuDrawer = (title, itemsHtml = "") =>
  `<div id="mov" class="mov"></div>
<aside id="drawer" class="drawer" aria-label="منو">
  <div class="flex items-center justify-between mb-4"><span class="font-bold">${esc(title)}</span><button type="button" data-close class="mbtn" aria-label="بستن">✕</button></div>
  <nav id="mnav" class="space-y-1">${itemsHtml}</nav>
</aside>`;
const staticMenuItem = (icon, label, href, ext) =>
  `<a class="mitem" data-close href="${esc(href)}"${ext ? ` target="_blank" rel="noopener"` : ""}><span class="w-6 text-center">${icon}</span><span>${esc(label)}</span></a>`;

/** منطق باز و بسته شدن منو؛ در همهٔ صفحات اجرا می‌شود (serialised) */
function menuBoot() {
  const b = document.getElementById("mbtn"), d = document.getElementById("drawer"), o = document.getElementById("mov");
  if (!b || !d || !o) return;
  const set = (on) => {
    d.classList.toggle("open", on);
    o.classList.toggle("open", on);
    b.setAttribute("aria-expanded", on ? "true" : "false");
    document.body.style.overflow = on ? "hidden" : "";
  };
  b.addEventListener("click", () => set(!d.classList.contains("open")));
  o.addEventListener("click", () => set(false));
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") set(false); });
  d.addEventListener("click", (e) => { if (e.target.closest && e.target.closest("[data-close]")) set(false); });
  window.__menuClose = () => set(false);
}
const MENU_BOOT = `<script>(${menuBoot.toString()})();</script>`;

/** افکت حرکتی هنگام زدن هر دکمه (حلقهٔ نورانی هم‌تم با سایت + فشرده‌شدن دکمه) */
function fxBoot() {
  if (window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  var SEL = "button, a.btn-primary, a.btn-ghost, a.mitem, .btn-primary, .btn-ghost, .btn-danger, .btn-ok, .chip, .tab, .mitem, .mbtn, [role=button]";
  function burst(x, y) {
    var a = document.createElement("div"); a.className = "fx-ring";
    var b = document.createElement("div"); b.className = "fx-ring b";
    a.style.left = b.style.left = x + "px"; a.style.top = b.style.top = y + "px";
    document.body.append(a, b);
    setTimeout(function () { a.remove(); b.remove(); }, 1000);
  }
  var pressed = null;
  function release() { if (pressed) { pressed.classList.remove("fx-press"); pressed = null; } }
  document.addEventListener("pointerdown", function (e) {
    var t = e.target && e.target.closest ? e.target.closest(SEL) : null;
    if (!t || t.disabled || t.getAttribute("aria-disabled") === "true") return;
    burst(e.clientX, e.clientY);
    release(); pressed = t; t.classList.add("fx-press");
  }, true);
  ["pointerup", "pointercancel", "dragstart"].forEach(function (ev) { document.addEventListener(ev, function () { setTimeout(release, 110); }, true); });
  document.addEventListener("click", function (e) {
    if (e.detail !== 0) return; // فعال‌سازی با کیبورد (Enter/Space) مختصات ندارد
    var t = e.target && e.target.closest ? e.target.closest(SEL) : null;
    if (!t || t.disabled) return;
    var r = t.getBoundingClientRect();
    burst(r.left + r.width / 2, r.top + r.height / 2);
  }, true);
}

/** تم ذخیره‌شده قبل از رسم صفحه اعمال می‌شود تا صفحه چشمک نزند (پیش‌فرض: تیره) */
const THEME_BOOT = `<script>try{if(localStorage.getItem("tgr-theme")==="light")document.documentElement.setAttribute("data-theme","light")}catch(e){}</script>`;

/** دکمه‌های شناور رفرش و روشن/تیره؛ در همهٔ صفحات */
const UI_CONTROLS = `<div class="uctl">
  <button type="button" id="refreshBtn" class="mbtn" aria-label="تازه‌سازی صفحه" title="تازه‌سازی صفحه"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11a8 8 0 10-2.3 6.3M20 4v7h-7"/></svg></button>
  <button type="button" id="themeBtn" class="mbtn"><svg class="i-sun" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg><svg class="i-moon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.8A9 9 0 1111.2 3a7 7 0 009.8 9.8z"/></svg></button>
</div>
<script>(function () {
  var root = document.documentElement, t = document.getElementById("themeBtn");
  function label() {
    var s = root.getAttribute("data-theme") === "light" ? "رفتن به حالت تیره" : "رفتن به حالت روشن";
    t.setAttribute("aria-label", s); t.title = s;
  }
  function apply(light) {
    if (light) root.setAttribute("data-theme", "light"); else root.removeAttribute("data-theme");
    label();
  }
  t.addEventListener("click", function () {
    var light = root.getAttribute("data-theme") !== "light";
    apply(light);
    try { localStorage.setItem("tgr-theme", light ? "light" : "dark"); } catch (e) {}
  });
  window.addEventListener("storage", function (e) { if (e.key === "tgr-theme") apply(e.newValue === "light"); });
  document.getElementById("refreshBtn").addEventListener("click", function () { location.reload(); });
  label();
})();</script>`;

function shell(title, body, script = "") {
  return `<!DOCTYPE html>
<html lang="fa" dir="rtl">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${esc(title)}</title>
<script src="https://cdn.tailwindcss.com"></script>
<script>tailwind.config={theme:{extend:{colors:{
indigo:{50:'#eff6ff',100:'#dbeafe',200:'#bfdbfe',300:'#93c5fd',400:'#60a5fa',500:'#3b82f6',600:'#2563eb',700:'#1d4ed8',800:'#1e40af',900:'#1e3a8a',950:'#172554'},
violet:{50:'#f0f9ff',100:'#e0f2fe',200:'#bae6fd',300:'#7dd3fc',400:'#38bdf8',500:'#0ea5e9',600:'#0284c7',700:'#0369a1',800:'#075985',900:'#0c4a6e',950:'#082f49'},
slate:{50:'#f1f6ff',100:'#e2ebfa',200:'#c5d3ea',300:'#9fb2d0',400:'#7d92b4',500:'#5a6e8f',600:'#3a4c6b',700:'#1f2d48',800:'#0f1a2e',900:'#080f1e',950:'#03070f'}
}}}}</script>
<link href="https://fonts.googleapis.com/css2?family=Vazirmatn:wght@300;400;500;600;700&display=swap" rel="stylesheet">
<style>${CSS}</style>
${THEME_BOOT}
</head>
<body class="text-slate-100">
${body}
<div class="credit">طراحی و توسعه با <span aria-hidden="true">♥</span> توسط <a href="${CREDIT_URL}" target="_blank" rel="noopener"><strong>تیم امیر خردمند</strong></a></div>
<div id="toast"></div>
${UI_CONTROLS}
<script>(${fxBoot.toString()})();</script>
${script}
</body>
</html>`;
}

const botUser = (env) => env.BOT_USERNAME || "tgrvpn_bot";
const supportUser = (env) => env.SUPPORT_USERNAME || "TGR_Supporrt";

const CHECK = `<svg class="w-4 h-4 text-emerald-400 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7"/></svg>`;

const LOGO = `<div class="w-10 h-10 rounded-xl bg-gradient-to-br from-indigo-500 to-violet-600 flex items-center justify-center shadow-lg shadow-indigo-500/30 flex-shrink-0"><svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l7.5 3v5.5c0 4.6-3.1 8.2-7.5 9.5-4.4-1.3-7.5-4.9-7.5-9.5V6L12 3z"/><path d="M9 12l2.2 2.2L15.5 10"/></svg></div>`;
const ICON = {
  bolt: "M13 2L4 14h7l-1 8 9-12h-7l1-8z",
  shield: "M12 3l7.5 3v5.5c0 4.6-3.1 8.2-7.5 9.5-4.4-1.3-7.5-4.9-7.5-9.5V6L12 3zM9 12l2.2 2.2L15.5 10",
  chart: "M4 20V10M10 20V4M16 20v-7M22 20H2",
  chat: "M21 12a8 8 0 01-11.6 7.1L4 20l1-4.6A8 8 0 1121 12z",
  globe: "M12 21a9 9 0 100-18 9 9 0 000 18zM3 12h18M12 3c2.5 2.7 3.8 5.7 3.8 9s-1.3 6.3-3.8 9c-2.5-2.7-3.8-5.7-3.8-9S9.5 5.7 12 3z",
  card: "M3 6h18v12H3zM3 10h18M7 15h3",
  user: "M12 12a4 4 0 100-8 4 4 0 000 8zM4 21a8 8 0 0116 0",
  headset: "M4 14v-2a8 8 0 0116 0v2M4 14h3v5H5a1 1 0 01-1-1v-4zM20 14h-3v5h2a1 1 0 001-1v-4z",
  lock: "M6 11h12v9H6zM8 11V8a4 4 0 118 0v3",
};
const ico = (k, cls = "w-6 h-6") => `<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${ICON[k]}"/></svg>`;

function landingPage(env, s, sess) {
  const name = sess ? (sess.first_name || (sess.username ? "@" + sess.username : String(sess.tg_id))) : null;
  const bot = botUser(env);
  const sup = supportUser(env);
  const perGb = toInt(s.price_per_gb);
  const notes = { 10: "مناسب استفاده سبک", 20: "مناسب استفاده معمولی", 30: "مناسب استفاده سنگین" };
  const durTxt = Object.entries(DURATION_PLANS)
    .map(([d, add]) => `${faNum(d)} روزه${add ? ` (+${faNum(add)} تومان)` : ""}`)
    .join(" · ");
  const planFeats = (gb) => [`حجم ${faNum(gb)} گیگابایت`, `انتخاب مدت ${Object.keys(DURATION_PLANS).map(faNum).join(" / ")} روزه`, "پروتکل VLESS + Reality", "سرور ترکیه و آلمان", "لینک اشتراک فوری بعد از تأیید"];
  const card = (gb, rec) => `
      <div class="plan ${rec ? "plan-rec" : ""}">
        ${rec ? `<div class="plan-badge">پیشنهادی</div>` : ""}
        <div class="text-sm text-sky-300 font-medium mb-1">${notes[gb]}</div>
        <h3 class="text-2xl font-bold">${faNum(gb)} <span class="text-base font-medium text-slate-400">گیگابایت</span></h3>
        <div class="mt-5 mb-1 flex items-baseline gap-1.5"><span class="text-3xl font-bold">${perGb ? faNum(gb * perGb) : "—"}</span><span class="text-sm text-slate-400">تومان</span></div>
        <div class="text-xs text-slate-500 mb-6">قیمت پایه برای ۳۰ روز</div>
        <ul class="space-y-3 mb-8 flex-1">${planFeats(gb).map((f) => `<li class="flex items-center gap-2 text-sm text-slate-200">${CHECK}${f}</li>`).join("")}</ul>
        <a href="/app?gb=${gb}" class="block w-full text-center py-3.5 rounded-xl font-medium ${rec ? "btn-primary" : "btn-ghost"}">خرید این پلن</a>
      </div>`;
  const custom = `
      <div class="plan">
        <div class="text-sm text-sky-300 font-medium mb-1">هر حجمی که نیاز دارید</div>
        <h3 class="text-2xl font-bold">حجم دلخواه</h3>
        <div class="text-sm text-slate-400 mt-5 mb-6 leading-7">حداقل ${faNum(MIN_GB)} و حداکثر ${faNum(MAX_GB)} گیگابایت؛ قیمت بر اساس هر گیگ محاسبه می‌شود.</div>
        <div class="flex-1 flex items-center gap-2 mb-6">
          <input id="cg" type="number" min="${MIN_GB}" max="${MAX_GB}" value="50" class="inp text-center" dir="ltr" />
          <span class="text-sm text-slate-400 whitespace-nowrap">گیگابایت</span>
        </div>
        <button onclick="var v=parseInt(document.getElementById('cg').value,10);location.href='/app?gb='+(v>=${MIN_GB}?v:${MIN_GB})" class="w-full py-3.5 rounded-xl font-medium btn-ghost">خرید</button>
      </div>`;

  const feats = [
    ["bolt", "فعال‌سازی فوری", "بعد از تأیید پرداخت، لینک اشتراک هم در سایت و هم در ربات برایتان ارسال می‌شود."],
    ["shield", "VLESS + Reality", "پروتکل‌های مدرن با مقاومت بالا در برابر فیلترینگ و اتصال پایدار."],
    ["chart", "حجم دقیق و شفاف", "حجم دلخواه با قیمت مشخص و بدون هزینه پنهان؛ مصرف را همیشه می‌بینید."],
    ["globe", "سرور ترکیه و آلمان", "دو لوکیشن آماده؛ هر کدام را که اتصال بهتری داشت انتخاب کنید."],
    ["chat", "سایت + ربات تلگرام", "هر دو به یک حساب وصل‌اند؛ از هرکدام خواستید خرید و مدیریت کنید."],
    ["headset", "پشتیبانی تلگرام", "در صورت هر مشکل، مستقیم با پشتیبانی در تلگرام یا با ثبت تیکت در ارتباط باشید."],
  ];
  const trust = [["user", "ورود امن با تلگرام"], ["bolt", "فعال‌سازی خودکار"], ["card", "پرداخت کارت‌به‌کارت"], ["headset", "پشتیبانی تلگرام"]];
  const faqs = [
    ["چطور پرداخت کنم؟", "پرداخت به‌صورت کارت‌به‌کارت است. بعد از واریز، تصویر رسید را در سایت یا ربات ارسال می‌کنید."],
    ["سرویس چه زمانی فعال می‌شود؟", "بعد از تأیید رسید توسط مدیریت، سرویس به‌صورت خودکار ساخته و لینک اشتراک برایتان ارسال می‌شود."],
    ["چه مدت‌هایی موجود است؟", `سرویس‌ها ${durTxt} هستند؛ مبلغ اضافه روی قیمت حجم محاسبه می‌شود.`],
    ["با چه برنامه‌ای وصل شوم؟", "لینک اشتراک را در برنامه‌هایی مثل V2RayNG یا Hiddify وارد کنید."],
    ["اگر وصل نشد چه کنم؟", `با پشتیبانی تلگرام (@${esc(sup)}) در ارتباط باشید یا از داخل حساب‌تان تیکت ثبت کنید.`],
  ];

  const menuItems = [
    staticMenuItem("🏠", "صفحه اصلی", "/"),
    staticMenuItem("✨", "ویژگی‌ها", "#features"),
    staticMenuItem("🧭", "مراحل خرید", "#steps"),
    staticMenuItem("💳", "پلن‌ها و قیمت‌ها", "#plans"),
    staticMenuItem("❓", "سؤالات متداول", "#faq"),
    `<div class="msep"></div>`,
    name ? staticMenuItem("👤", name, "/app") : staticMenuItem("🔑", "ورود / ثبت‌نام", "/app"),
    staticMenuItem("🛒", "خرید سرویس", "/app"),
    staticMenuItem("🤖", "ربات تلگرام", `https://t.me/${bot}`, true),
    staticMenuItem("🎫", "ثبت درخواست / تیکت", "/app?tab=tickets"),
    staticMenuItem("💬", "پشتیبانی", `https://t.me/${sup}`, true),
  ].join("");
  const body = `
  ${menuDrawer("منو", menuItems)}
  <div class="bg-gradient-to-r from-indigo-700 via-indigo-600 to-violet-600 text-center text-xs sm:text-sm py-2 px-4">
    در صورت عدم اتصال با پشتیبانی تلگرام در ارتباط باشید
    <a href="https://t.me/${esc(sup)}" class="underline font-medium mr-1">@${esc(sup)}</a>
  </div>
  <nav class="sticky top-0 z-30 backdrop-blur-xl bg-black/55 border-b border-indigo-400/10">
    <div class="max-w-6xl mx-auto px-4 h-16 flex items-center justify-between gap-4">
      <div class="flex items-center gap-3">
        ${menuBtn()}
        <a href="/" class="flex items-center gap-2.5">${LOGO}<span class="text-lg font-bold tracking-tight">TGR <span class="grad-text">VPN</span></span></a>
      </div>
      <div class="hidden md:flex items-center gap-8">
        <a href="#features" class="nav-link">ویژگی‌ها</a><a href="#steps" class="nav-link">مراحل خرید</a><a href="#plans" class="nav-link">پلن‌ها</a><a href="#faq" class="nav-link">سؤالات متداول</a>
      </div>
      ${name
        ? `<a href="/app" class="btn-primary px-5 py-2.5 rounded-full text-sm font-medium inline-flex items-center gap-2">${ico("user", "w-4 h-4")}<span class="max-w-[9rem] truncate">${esc(name)}</span></a>`
        : `<a href="/app" class="btn-primary px-5 py-2.5 rounded-full text-sm font-medium">ورود / ثبت‌نام</a>`}
    </div>
  </nav>

  <section class="relative max-w-6xl mx-auto px-4 pt-14 pb-16 grid lg:grid-cols-2 gap-14 items-center overflow-hidden">
    <div class="hero-glow -top-40 -right-40"></div>
    <div class="relative order-2 lg:order-1">
      <div class="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full glass text-xs text-sky-200 mb-6">
        <span class="w-2 h-2 rounded-full bg-emerald-400 animate-pulse"></span> VLESS + Reality · سرورهای ترکیه و آلمان
      </div>
      <h1 class="text-4xl md:text-6xl font-bold leading-[1.25] mb-5">اینترنت <span class="grad-text">آزاد، سریع و امن</span><br />با سرویس V2Ray اختصاصی</h1>
      <p class="text-slate-400 text-lg mb-8 leading-8 max-w-xl">کانفیگ‌های اختصاصی با حجم دقیق و اتصال پایدار. خرید ساده از سایت یا ربات تلگرام و فعال‌سازی خودکار بعد از تأیید پرداخت.</p>
      <div class="flex flex-wrap gap-3 mb-10">
        <a href="/app" class="btn-primary px-8 py-4 rounded-2xl font-medium text-base">${name ? "خرید سرویس" : "ورود و خرید"}</a>
        <a href="#plans" class="btn-ghost px-8 py-4 rounded-2xl font-medium text-base">مشاهده پلن‌ها</a>
        <a href="https://t.me/${esc(bot)}" class="btn-ghost px-8 py-4 rounded-2xl font-medium text-base">شروع از ربات</a>
      </div>
      <div class="grid grid-cols-2 sm:grid-cols-4 gap-3">
        ${trust.map(([k, t]) => `<div class="glass rounded-2xl p-3.5 flex flex-col items-center gap-2 text-center text-xs text-slate-300"><span class="text-sky-300">${ico(k, "w-5 h-5")}</span>${t}</div>`).join("")}
      </div>
    </div>
    <div class="relative order-1 lg:order-2">
      <div class="glass rounded-3xl p-6 glow max-w-md mx-auto">
        <div class="flex items-center justify-between">
          <span class="text-sm text-slate-400">وضعیت اتصال</span>
          <span class="flex items-center gap-1.5 text-xs text-emerald-400"><span class="w-2 h-2 rounded-full bg-emerald-400 animate-pulse"></span> محافظت‌شده</span>
        </div>
        <div class="py-7 text-center">
          <div class="hero-orb"><div class="hero-core">${ico("shield", "w-11 h-11 text-white")}</div></div>
          <div class="text-lg font-bold mb-1">اتصال امن برقرار است</div>
          <p class="text-slate-400 text-sm mb-6">برای دریافت کانفیگ وارد شوید</p>
          <div class="space-y-2.5 text-sm">
            <div class="glass rounded-xl px-4 py-3 flex items-center justify-between"><span class="flex items-center gap-2"><span>🇹🇷</span> ترکیه</span><span class="text-xs text-slate-400">VLESS · Reality</span><span class="w-2 h-2 rounded-full bg-emerald-400"></span></div>
            <div class="glass rounded-xl px-4 py-3 flex items-center justify-between"><span class="flex items-center gap-2"><span>🇩🇪</span> آلمان</span><span class="text-xs text-slate-400">VLESS · Reality</span><span class="w-2 h-2 rounded-full bg-emerald-400"></span></div>
          </div>
        </div>
      </div>
    </div>
  </section>

  <section id="features" class="max-w-6xl mx-auto px-4 py-16">
    <div class="text-center mb-12">
      <div class="text-sm text-sky-300 font-medium mb-2">چرا TGR VPN؟</div>
      <h2 class="text-3xl font-bold mb-3">هر چیزی که لازم دارید</h2>
      <p class="text-slate-400">ساده، سریع و یکپارچه با ربات تلگرام</p>
    </div>
    <div class="grid md:grid-cols-2 lg:grid-cols-3 gap-5">
      ${feats.map(([k, t, d]) => `<div class="glass card-hover rounded-2xl p-6"><div class="ico-box mb-4">${ico(k)}</div><h3 class="font-semibold mb-2">${t}</h3><p class="text-sm text-slate-400 leading-7">${d}</p></div>`).join("")}
    </div>
  </section>

  <section id="steps" class="max-w-6xl mx-auto px-4 py-16">
    <div class="text-center mb-12">
      <div class="text-sm text-sky-300 font-medium mb-2">شروع سریع</div>
      <h2 class="text-3xl font-bold">چهار قدم تا اتصال</h2>
    </div>
    <div class="grid md:grid-cols-4 gap-5">
      ${[
        ["ورود با آیدی عددی", "ربات را استارت کنید، آیدی عددی‌تان را وارد کنید و کد ورود را از ربات بگیرید."],
        ["انتخاب پلن", "حجم و مدت را انتخاب کنید و مبلغ را کارت‌به‌کارت واریز کنید."],
        ["ارسال رسید", "تصویر رسید را آپلود کنید؛ بعد از تأیید، سرویس خودکار ساخته می‌شود."],
        ["اتصال", "لینک اشتراک را در V2RayNG یا Hiddify وارد کنید."],
      ]
        .map(
          ([t, d], i) =>
            `<div class="glass card-hover rounded-2xl p-6 text-center"><div class="w-11 h-11 rounded-2xl bg-gradient-to-br from-indigo-500 to-violet-600 text-white flex items-center justify-center mx-auto mb-4 font-bold shadow-lg shadow-indigo-500/30">${faNum(i + 1)}</div><h3 class="font-semibold mb-2">${t}</h3><p class="text-sm text-slate-400 leading-7">${d}</p></div>`,
        )
        .join("")}
    </div>
  </section>

  <section id="plans" class="max-w-6xl mx-auto px-4 py-16">
    <div class="text-center mb-12">
      <div class="text-sm text-sky-300 font-medium mb-2">قیمت‌گذاری شفاف</div>
      <h2 class="text-3xl font-bold mb-3">پلن‌ها</h2>
      <p class="text-slate-400">قیمت‌ها برای ۳۰ روز است؛ مدت‌های ${durTxt}</p>
    </div>
    <div class="grid md:grid-cols-2 lg:grid-cols-4 gap-6 pt-3">
      ${card(10, false)}${card(20, true)}${card(30, false)}${custom}
    </div>
  </section>

  <section id="faq" class="max-w-3xl mx-auto px-4 py-16">
    <div class="text-center mb-10">
      <div class="text-sm text-sky-300 font-medium mb-2">راهنما</div>
      <h2 class="text-3xl font-bold">سؤالات متداول</h2>
    </div>
    <div class="faq space-y-3">
      ${faqs.map(([q, a]) => `<details class="glass rounded-2xl px-5 py-4"><summary class="flex items-center justify-between gap-4 font-medium"><span>${q}</span><svg class="chev w-5 h-5 text-sky-300 flex-shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg></summary><p class="text-sm text-slate-400 leading-7 mt-3">${a}</p></details>`).join("")}
    </div>
  </section>

  <section class="max-w-4xl mx-auto px-4 py-16 text-center">
    <div class="glass rounded-3xl p-10 glow">
      <h2 class="text-3xl font-bold mb-4">آماده اتصال هستید؟</h2>
      <p class="text-slate-400 mb-8">همین الان وارد شوید و سرویس خود را تهیه کنید.</p>
      <a href="/app" class="btn-primary inline-flex items-center gap-2 px-9 py-4 rounded-2xl font-medium text-lg">${name ? "خرید سرویس ←" : "ورود و خرید ←"}</a>
    </div>
  </section>

  <footer class="border-t border-indigo-400/10 py-10 text-center text-sm text-slate-500">
    <div class="flex items-center justify-center gap-2.5 mb-3">${LOGO}<span class="text-base font-bold text-slate-200">TGR <span class="grad-text">VPN</span></span></div>
    <p>© ${new Date().getFullYear()} TGR VPN — تمام حقوق محفوظ است</p>
    <p class="mt-2">پشتیبانی: <a href="https://t.me/${esc(sup)}" class="text-sky-400 hover:underline">@${esc(sup)}</a> · ربات: <a href="https://t.me/${esc(bot)}" class="text-sky-400 hover:underline">@${esc(bot)}</a></p>
  </footer>`;
  return shell("TGR VPN | سرویس V2Ray", body, MENU_BOOT);
}

/** Client-side helpers shared by every dynamic page (serialised into <script>). */
function clientCommon() {
  const $ = (s, r = document) => r.querySelector(s);
  function h(tag, props, ...kids) {
    const e = document.createElement(tag);
    for (const k in props || {}) {
      const v = props[k];
      if (k === "class") e.className = v;
      else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
      else if (k === "value") e.value = v;
      else if (v !== false && v != null) e.setAttribute(k, v === true ? "" : v);
    }
    for (const c of kids.flat(Infinity)) {
      if (c == null || c === false) continue;
      e.append(c.nodeType ? c : document.createTextNode(String(c)));
    }
    return e;
  }
  async function api(path, opts) {
    opts = opts || {};
    const o = { method: opts.method || "GET", headers: { "x-requested-with": "fetch" }, credentials: "same-origin" };
    if (opts.json) {
      o.headers["content-type"] = "application/json";
      o.body = JSON.stringify(opts.json);
    }
    if (opts.form) o.body = opts.form;
    const r = await fetch(path, o);
    let d = null;
    try { d = await r.json(); } catch (e) {}
    if (r.status === 401 && !opts.noRedirect) {
      location.href = "/login?next=" + encodeURIComponent(location.pathname + location.search);
      throw new Error("unauthorized");
    }
    if (!r.ok) {
      const err = new Error((d && d.error) || "خطا در ارتباط با سرور");
      err.data = d;
      err.status = r.status;
      throw err;
    }
    return d;
  }
  let tt;
  function toast(msg, ok) {
    const t = $("#toast");
    t.replaceChildren(h("div", { class: "px-5 py-3 rounded-xl text-sm shadow-lg " + (ok === false ? "bg-red-600" : "bg-emerald-600") }, msg));
    clearTimeout(tt);
    tt = setTimeout(() => t.replaceChildren(), 4000);
  }
  const fa = (n) => Number(n).toLocaleString("fa-IR");
  const fdate = (ts) => (ts ? new Date(ts * 1000).toLocaleString("fa-IR", { dateStyle: "short", timeStyle: "short" }) : "—");
  const fday = (ts) => (ts ? new Date(ts * 1000).toLocaleDateString("fa-IR") : "نامحدود");
  async function copy(text) {
    try { await navigator.clipboard.writeText(text); }
    catch (e) {
      const ta = h("textarea", { value: text });
      document.body.append(ta); ta.select(); document.execCommand("copy"); ta.remove();
    }
    toast("کپی شد");
  }
  const norm = (s) => String(s || "").replace(/[۰-۹]/g, (d) => d.charCodeAt(0) - 1776).replace(/[٠-٩]/g, (d) => d.charCodeAt(0) - 1632);
  /** items: [{icon,label,run?,href?,ext?,active?}] یا "-" برای خط جداکننده */
  function setMenu(items) {
    const nav = $("#mnav");
    if (!nav) return;
    nav.replaceChildren(...items.map((it) => {
      if (it === "-") return h("div", { class: "msep" });
      const cls = "mitem" + (it.active ? " on" : "");
      const kids = [h("span", { class: "w-6 text-center" }, it.icon || "•"), h("span", {}, it.label)];
      if (it.href) return h("a", { class: cls, href: it.href, target: it.ext ? "_blank" : null, rel: it.ext ? "noopener" : null }, kids);
      return h("button", { type: "button", class: cls, onclick: () => { if (window.__menuClose) window.__menuClose(); it.run(); } }, kids);
    }));
  }
  window.U = { $, h, api, toast, fa, fdate, fday, copy, norm, setMenu };
}

// ── Login page ──
function loginPage(env, next) {
  const bot = botUser(env);
  const body = `
  <div class="max-w-md mx-auto px-4 pt-16 pb-10">
    <a href="/" class="flex items-center justify-center gap-3 mb-8">
      ${LOGO}
      <span class="text-xl font-bold">TGR VPN</span>
    </a>
    <div class="glass rounded-3xl p-7 glow" id="box"></div>
    <p class="text-center text-xs text-slate-500 mt-6">آیدی عددی‌تان را از ربات بگیرید: <a class="text-indigo-400" href="https://t.me/${esc(bot)}">@${esc(bot)}</a></p>
  </div>`;
  const script = `<script>window.__NEXT=${JSON.stringify(next)};window.__BOT=${JSON.stringify(bot)};</script><script>(${clientCommon.toString()})();(${loginClient.toString()})();</script>`;
  return shell("ورود | TGR VPN", body, script);
}

function loginClient() {
  const { $, h, api, toast, norm } = U;
  const box = $("#box");
  let who = "";
  let mode = "code"; // code | pass
  let timer;

  function modeTabs() {
    const t = (k, label) => h("button", { type: "button", class: "flex-1 py-2 rounded-xl text-sm " + (mode === k ? "bg-indigo-500/25 text-white" : "text-slate-400"), onclick: () => { clearTimeout(timer); mode = k; stepId(); } }, label);
    return h("div", { class: "flex gap-2 mb-5 p-1 rounded-2xl bg-slate-900/60" }, t("code", "ورود با کد"), t("pass", "نام کاربری و رمز"));
  }

  function stepId(msg) {
    if (mode === "pass") return stepPass();
    const inp = h("input", { class: "inp text-center text-lg mono", placeholder: "آیدی عددی یا @username", autocomplete: "off", autocapitalize: "off", value: who });
    const btn = h("button", { class: "btn-primary w-full py-3 rounded-xl font-medium mt-4" }, "دریافت کد ورود");
    const out = h("div", { class: "text-sm text-red-400 mt-3 min-h-[1.25rem]" }, msg || "");
    async function go() {
      const v = norm(inp.value).trim().replace(/^@/, "");
      if (v.length < 3) { out.textContent = "آیدی عددی یا یوزرنیم معتبر وارد کنید"; return; }
      who = v;
      btn.disabled = true; btn.textContent = "در حال ارسال…";
      try {
        const r = await api("/api/auth/request", { method: "POST", json: { who: v }, noRedirect: true });
        stepCode(r && r.new_credentials);
      } catch (e) {
        btn.disabled = false; btn.textContent = "دریافت کد ورود";
        out.replaceChildren(e.message, " ", e.data && e.data.code === "not_started" ? h("a", { class: "underline text-indigo-300", href: "https://t.me/" + window.__BOT }, "استارت ربات") : "");
        if (e.data && e.data.wait) stepCode(false);
      }
    }
    btn.addEventListener("click", go);
    inp.addEventListener("keydown", (e) => { if (e.key === "Enter") go(); });
    box.replaceChildren(
      h("h1", { class: "text-xl font-bold mb-2 text-center" }, "ورود به حساب"),
      modeTabs(),
      h("p", { class: "text-sm text-slate-400 text-center mb-5" }, "آیدی عددی یا یوزرنیم تلگرام‌تان را وارد کنید؛ کد ورود در ربات برایتان ارسال می‌شود."),
      inp, btn, out,
    );
    inp.focus();
  }

  function stepPass(msg) {
    const u = h("input", { class: "inp text-center mono", placeholder: "نام کاربری (مثلاً tgr_xxxxxxxx)", autocomplete: "username", autocapitalize: "off" });
    const p = h("input", { class: "inp text-center mono mt-3", type: "password", placeholder: "رمز عبور", autocomplete: "current-password" });
    const btn = h("button", { class: "btn-primary w-full py-3 rounded-xl font-medium mt-4" }, "ورود");
    const out = h("div", { class: "text-sm text-red-400 mt-3 min-h-[1.25rem]" }, msg || "");
    async function go() {
      if (!u.value.trim() || !p.value.trim()) { out.textContent = "نام کاربری و رمز عبور را وارد کنید"; return; }
      btn.disabled = true; btn.textContent = "در حال بررسی…";
      try {
        await api("/api/auth/password", { method: "POST", json: { login: u.value, password: p.value }, noRedirect: true });
        location.href = window.__NEXT || "/app";
      } catch (e) {
        btn.disabled = false; btn.textContent = "ورود";
        out.textContent = e.message;
      }
    }
    btn.addEventListener("click", go);
    p.addEventListener("keydown", (e) => { if (e.key === "Enter") go(); });
    u.addEventListener("keydown", (e) => { if (e.key === "Enter") p.focus(); });
    box.replaceChildren(
      h("h1", { class: "text-xl font-bold mb-2 text-center" }, "ورود به حساب"),
      modeTabs(),
      h("p", { class: "text-sm text-slate-400 text-center mb-5" }, "نام کاربری و رمزی که اولین بار همراه کد ورود در ربات برایتان ارسال شده را وارد کنید."),
      u, p, btn, out,      h("p", { class: "text-xs text-slate-500 text-center mt-2" }, "هنوز اطلاعات ورود ندارید؟ یک‌بار با «ورود با کد» وارد شوید؛ اطلاعات اختصاصی‌تان در ربات ارسال می‌شود."),
    );
    u.focus();
  }

  function stepCode(isNew) {
    const inp = h("input", { class: "inp text-center text-2xl tracking-widest mono", inputmode: "numeric", maxlength: "6", placeholder: "------", autocomplete: "one-time-code" });
    const btn = h("button", { class: "btn-primary w-full py-3 rounded-xl font-medium mt-4" }, "ورود");
    const out = h("div", { class: "text-sm text-red-400 mt-3 min-h-[1.25rem]" });
    const resend = h("button", { class: "text-sm text-indigo-300 disabled:text-slate-500", disabled: true }, "");
    let left = 60;
    function tick() {
      resend.disabled = left > 0;
      resend.textContent = left > 0 ? "ارسال دوباره (" + left + " ثانیه)" : "ارسال دوباره کد";
      if (left > 0) { left--; timer = setTimeout(tick, 1000); }
    }
    clearTimeout(timer); tick();
    resend.addEventListener("click", async () => {
      resend.disabled = true;
      try { await api("/api/auth/request", { method: "POST", json: { who: who }, noRedirect: true }); left = 60; tick(); toast("کد جدید ارسال شد"); }
      catch (e) { out.textContent = e.message; left = e.data && e.data.wait ? e.data.wait : 0; tick(); }
    });
    async function go() {
      const c = norm(inp.value).replace(/\D/g, "");
      if (c.length !== 6) { out.textContent = "کد ۶ رقمی را وارد کنید"; return; }
      btn.disabled = true; btn.textContent = "در حال بررسی…";
      try {
        await api("/api/auth/verify", { method: "POST", json: { who: who, code: c }, noRedirect: true });
        location.href = window.__NEXT || "/app";
      } catch (e) {
        btn.disabled = false; btn.textContent = "ورود";
        out.textContent = e.message;
        if (e.data && e.data.code === "expired") { left = 0; tick(); }
      }
    }
    btn.addEventListener("click", go);
    inp.addEventListener("keydown", (e) => { if (e.key === "Enter") go(); });
    inp.addEventListener("input", () => { if (norm(inp.value).replace(/\D/g, "").length === 6) go(); });
    box.replaceChildren(
      h("h1", { class: "text-xl font-bold mb-2 text-center" }, "کد ورود"),
      h("p", { class: "text-sm text-slate-400 text-center mb-5" }, "کد ۶ رقمی به ربات تلگرام شما (" + who + ") ارسال شد."),
      isNew ? h("div", { class: "rounded-xl bg-indigo-500/15 border border-indigo-400/30 text-indigo-100 text-sm p-3 mb-4 leading-relaxed" }, "🆕 اولین ورود شماست؛ نام کاربری و رمز عبور اختصاصی و دائمی‌تان هم همراه همین کد در ربات ارسال شد. برای دفعات بعد می‌توانید با آن‌ها بدون کد وارد شوید.") : null,
      inp, btn, out,
      h("div", { class: "flex items-center justify-between mt-2" }, resend, h("button", { class: "text-sm text-slate-400", onclick: () => { clearTimeout(timer); stepId(); } }, "تغییر آیدی")),
    );
    inp.focus();
  }
  stepId();
}

// ── Customer app ──
function appPage(env) {
  const body = `
  ${menuDrawer("منوی حساب")}
  <header class="max-w-4xl mx-auto px-4 py-5 flex items-center justify-between">
    <div class="flex items-center gap-3">
      ${menuBtn()}
      <a href="/" class="flex items-center gap-3">
        ${LOGO}
        <span class="text-xl font-bold">TGR VPN</span>
      </a>
    </div>
    <div class="flex items-center gap-2" id="hdr"></div>
  </header>
  <main class="max-w-4xl mx-auto px-4 pb-16">
    <h1 class="text-xl font-bold mb-5" id="ptitle"></h1>
    <div id="view"></div>
  </main>`;
  const script = `<script>window.__SUP=${JSON.stringify(supportUser(env))};window.__BOT=${JSON.stringify(botUser(env))};</script>${MENU_BOOT}<script>(${clientCommon.toString()})();(${appClient.toString()})();</script>`;
  return shell("حساب من | TGR VPN", body, script);
}

function appClient() {
  const { $, h, api, toast, fa, fdate, fday, copy } = U;
  const ST = {
    awaiting_payment: ["⏳", "در انتظار رسید", "text-amber-300"],
    pending_review: ["🔎", "در حال بررسی", "text-sky-300"],
    processing: ["⚙️", "در حال فعال‌سازی", "text-sky-300"],
    completed: ["✅", "فعال", "text-emerald-300"],
    failed: ["⚠️", "فعال‌سازی ناموفق (پیگیری می‌شود)", "text-red-300"],
    cancelled: ["🚫", "لغو شده", "text-slate-400"],
  };
  const qs = new URLSearchParams(location.search);
  const startGb = parseInt(qs.get("gb"), 10);
  let shop, me = {}, tab = "buy", step = 1, resub = null, disc = null;
  let tk = { id: null, creating: false };
  const TK_CAT = { support: "پشتیبانی / مشکل فنی", payment: "پرداخت و سفارش", suggestion: "پیشنهاد", other: "سایر" };
  const TK_ST = { open: ["🟡", "در انتظار پاسخ", "text-amber-300"], answered: ["🟢", "پاسخ داده شد", "text-emerald-300"], closed: ["⚪️", "بسته شده", "text-slate-400"] };
  const sel = { gb: startGb >= 1 ? startGb : 20, days: 30, name: "" };
  const view = $("#view"), titleEl = $("#ptitle");

  function price() {
    const d = shop.durations.find((x) => x.days === sel.days);
    return sel.gb * shop.per_gb + (d ? d.extra : 0);
  }
  function renderTabs() {
    titleEl.textContent = tab === "orders" ? "📚 سفارش‌ها و سرویس‌ها" : tab === "tickets" ? "🎫 ثبت درخواست / تیکت" : "🛒 خرید سرویس";
    U.setMenu([
      { icon: "🛒", label: "خرید سرویس", active: tab === "buy", run: () => { tab = "buy"; step = 1; resub = null; disc = null; render(); } },
      { icon: "📚", label: "سفارش‌ها و سرویس‌ها", active: tab === "orders", run: () => { tab = "orders"; render(); } },
      { icon: "🎫", label: "ثبت درخواست / تیکت", active: tab === "tickets", run: () => { tab = "tickets"; tk = { id: null, creating: false }; render(); } },
      "-",
      { icon: "🏠", label: "صفحه اصلی", href: "/" },
      { icon: "🤖", label: "ربات تلگرام", href: "https://t.me/" + window.__BOT, ext: true },
      { icon: "💬", label: "پشتیبانی", href: "https://t.me/" + window.__SUP, ext: true },
      me.is_admin ? { icon: "🛠", label: "پنل مدیریت", href: "/admin" } : null,
      "-",
      { icon: "🚪", label: "خروج از حساب", run: async () => { try { await api("/api/auth/logout", { method: "POST", noRedirect: true }); } catch (e) {} location.href = "/"; } },
    ].filter(Boolean));
  }
  function render() {
    renderTabs();
    if (tab === "orders") return renderOrders();
    if (tab === "tickets") return renderTickets();
    if (!shop.ready) return view.replaceChildren(h("div", { class: "glass rounded-3xl p-8 text-center text-slate-300" }, "فروش موقتاً غیرفعال است. لطفاً بعداً مراجعه کنید یا به پشتیبانی پیام دهید: @" + window.__SUP));
    return step === 1 && !resub ? renderPlan() : renderPay();
  }

  function renderPlan() {
    const gbInput = h("input", { class: "inp mono text-center", type: "number", min: shop.min_gb, max: shop.max_gb, value: sel.gb, style: "max-width:9rem" });
    const total = h("div", { class: "text-3xl font-bold" });
    function upd() {
      const v = parseInt(gbInput.value, 10);
      sel.gb = v >= 1 ? v : 0;
      total.textContent = sel.gb >= shop.min_gb ? fa(price()) + " تومان" : "—";
      for (const c of view.querySelectorAll("[data-gb]")) c.classList.toggle("on", Number(c.dataset.gb) === sel.gb);
      for (const c of view.querySelectorAll("[data-days]")) c.classList.toggle("on", Number(c.dataset.days) === sel.days);
      for (const c of view.querySelectorAll("[data-dp]")) { const d = shop.durations.find((x) => x.days === Number(c.dataset.dp)); c.textContent = sel.gb >= shop.min_gb ? fa(sel.gb * shop.per_gb + d.extra) + " تومان" : ""; }
    }
    gbInput.addEventListener("input", upd);
    const nameInput = h("input", { class: "inp", maxlength: "30", placeholder: "نام سرویس (مثلاً: گوشی من)", autocomplete: "off", value: sel.name || "" });
    view.replaceChildren(
      h("div", { class: "glass rounded-3xl p-6 md:p-8" },
        h("h2", { class: "font-bold text-lg mb-4" }, "۱. حجم سرویس"),
        h("div", { class: "flex flex-wrap items-center gap-3 mb-8" },
          shop.presets.map((g) => h("div", { class: "chip", "data-gb": g, onclick: () => { gbInput.value = g; upd(); } }, fa(g) + " گیگ")),
          h("span", { class: "text-slate-500 text-sm" }, "یا"), gbInput, h("span", { class: "text-sm text-slate-400" }, "گیگابایت (حداقل " + fa(shop.min_gb) + ")")),
        h("h2", { class: "font-bold text-lg mb-4" }, "۲. مدت"),
        h("div", { class: "grid sm:grid-cols-3 gap-3 mb-8" },
          shop.durations.map((d) => h("div", { class: "chip text-center", "data-days": d.days, onclick: () => { sel.days = d.days; upd(); } },
            h("div", { class: "font-medium" }, fa(d.months) + " ماهه (" + fa(d.days) + " روز)"),
            h("div", { class: "text-xs text-slate-300 mt-1", "data-dp": d.days })))),
        h("h2", { class: "font-bold text-lg mb-4" }, "۳. نام سرویس"),
        h("div", { class: "mb-8" }, nameInput, h("div", { class: "text-xs text-slate-500 mt-1" }, "یک اسم دلخواه برای تشخیص این کانفیگ (۲ تا ۳۰ حرف). مثلاً: گوشی من")),
        h("div", { class: "flex items-center justify-between border-t border-slate-700/60 pt-6" },
          h("div", {}, h("div", { class: "text-sm text-slate-400 mb-1" }, "مبلغ قابل پرداخت"), total),
          h("button", { class: "btn-primary px-8 py-3 rounded-xl font-medium", onclick: () => { upd(); if (sel.gb < shop.min_gb || sel.gb > shop.max_gb) return toast("حجم باید بین " + fa(shop.min_gb) + " تا " + fa(shop.max_gb) + " گیگ باشد", false); sel.name = nameInput.value.replace(/\s+/g, " ").trim(); if (sel.name.length < 2 || sel.name.length > 30) { nameInput.focus(); return toast("نام سرویس باید بین ۲ تا ۳۰ حرف باشد", false); } step = 2; disc = null; render(); } }, "ادامه و پرداخت"))));
    upd();
  }

  function renderPay() {
    const base = resub ? resub.price : price();
    const title = resub ? "سفارش " + resub.code + (resub.svc_name ? " (" + resub.svc_name + ")" : "") + " — " + fa(resub.volume_gb) + " گیگ · " + fa(resub.duration_days) + " روز" : sel.name + " — " + fa(sel.gb) + " گیگ · " + fa(sel.days) + " روز";
    const file = h("input", { type: "file", accept: "image/jpeg,image/png,image/webp", class: "inp" });
    const note = h("textarea", { class: "inp", rows: "2", placeholder: "توضیح (اختیاری) — مثلاً ۴ رقم آخر کارت مبدأ", maxlength: "500" });
    const go = h("button", { class: "btn-primary w-full py-3 rounded-xl font-medium" }, "ارسال رسید");
    const c = shop.card;

    // ── کد تخفیف (فقط برای سفارش جدید؛ سفارش‌های قبلی مبلغ نهایی خودشان را دارند) ──
    const amountEl = h("div", { class: "text-3xl font-bold" });
    const origEl = h("div", { class: "text-sm cut" });
    const offEl = h("div", { class: "text-sm text-emerald-300" });
    function showAmount() {
      amountEl.textContent = fa(disc ? disc.final : base) + " تومان";
      origEl.textContent = disc ? fa(disc.price) + " تومان" : "";
      offEl.textContent = disc ? "🎟 کد " + disc.code + " اعمال شد؛ " + fa(disc.off) + " تومان تخفیف" : "";
    }
    const dInp = h("input", { class: "inp mono", placeholder: "کد تخفیف (اختیاری)", autocomplete: "off", autocapitalize: "off", value: disc ? disc.code : "" });
    const dBtn = h("button", { type: "button", class: "btn-ghost px-5 rounded-xl text-sm whitespace-nowrap" }, "اعمال");
    const dOut = h("div", { class: "text-xs min-h-[1rem]" });
    function dState() { dInp.disabled = !!disc; dBtn.textContent = disc ? "حذف کد" : "اعمال"; }
    async function applyDisc() {
      if (disc) { disc = null; dInp.value = ""; dOut.textContent = ""; dState(); showAmount(); return; }
      const code = U.norm(dInp.value).trim();
      if (!code) { dOut.className = "text-xs text-red-400"; dOut.textContent = "کد تخفیف را وارد کنید"; return; }
      dBtn.disabled = true;
      try {
        disc = await api("/api/discount/check", { method: "POST", json: { code: code, gb: sel.gb, days: sel.days } });
        dOut.className = "text-xs text-emerald-300"; dOut.textContent = "کد تخفیف اعمال شد ✅";
      } catch (e) { dOut.className = "text-xs text-red-400"; dOut.textContent = e.message; }
      dBtn.disabled = false; dState(); showAmount();
    }
    dBtn.addEventListener("click", applyDisc);
    dInp.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); if (!disc) applyDisc(); } });
    showAmount(); dState();

    go.addEventListener("click", async () => {
      if (!file.files[0]) return toast("تصویر رسید را انتخاب کنید", false);
      if (file.files[0].size > 5 * 1024 * 1024) return toast("حجم تصویر باید کمتر از ۵ مگابایت باشد", false);
      if (!resub && !disc && dInp.value.trim()) return toast("ابتدا دکمه «اعمال» کد تخفیف را بزنید یا کد را پاک کنید", false);
      const fd = new FormData();
      fd.append("file", file.files[0]);
      fd.append("note", note.value);
      if (resub) fd.append("order_id", resub.id);
      else { fd.append("gb", sel.gb); fd.append("days", sel.days); fd.append("name", sel.name); if (disc) fd.append("discount", disc.code); }
      go.disabled = true; go.textContent = "در حال ارسال…";
      try {
        await api("/api/order", { method: "POST", form: fd });
        toast("رسید ثبت شد؛ پس از بررسی نتیجه اعلام می‌شود");
        resub = null; step = 1; disc = null; sel.name = ""; tab = "orders"; render();
      } catch (e) {
        toast(e.message, false); go.disabled = false; go.textContent = "ارسال رسید";
        if (e.data && e.data.code === "discount_invalid") { disc = null; dInp.value = ""; dOut.className = "text-xs text-red-400"; dOut.textContent = e.message; dState(); showAmount(); }
      }
    });
    view.replaceChildren(
      h("div", { class: "glass rounded-3xl p-6 md:p-8 space-y-5" },
        h("div", { class: "flex items-center justify-between" }, h("h2", { class: "font-bold text-lg" }, title), h("button", { class: "text-sm text-slate-400 underline", onclick: () => { resub = null; step = 1; disc = null; render(); } }, "← بازگشت")),
        resub ? null : h("div", { class: "space-y-2" }, h("label", { class: "block text-sm text-slate-400" }, "🎟 کد تخفیف"), h("div", { class: "flex gap-2" }, dInp, dBtn), dOut),
        h("div", { class: "rounded-2xl bg-slate-900/70 border border-slate-700/60 p-5 space-y-3" },
          h("div", { class: "text-sm text-slate-400" }, "مبلغ قابل پرداخت"),
          origEl, amountEl, offEl,
          h("div", { class: "text-sm text-slate-400 pt-2" }, "شماره کارت"),
          h("div", { class: "flex items-center gap-3" }, h("div", { class: "text-xl mono tracking-wider" }, c.number.replace(/(\d{4})(?=\d)/g, "$1 ")), h("button", { class: "btn-ghost px-3 py-1.5 rounded-lg text-sm", onclick: () => copy(c.number) }, "کپی")),
          h("div", { class: "text-sm text-slate-300" }, (c.bank ? "🏦 " + c.bank + " · " : "") + "به نام " + c.holder),
          c.note ? h("div", { class: "text-sm text-amber-200" }, "📝 " + c.note) : null),
        h("div", {}, h("label", { class: "block text-sm text-slate-400 mb-2" }, "تصویر رسید پرداخت"), file),
        note, go,
        h("p", { class: "text-xs text-slate-500" }, "پس از تأیید رسید توسط ادمین، لینک اشتراک همین‌جا و در ربات نمایش داده می‌شود.")));
  }

  // ── تیکت‌ها ──
  const loadingBox = () => h("div", { class: "text-center text-slate-400 py-10" }, "در حال بارگذاری…");
  async function renderTickets() {
    if (tk.id) return renderTicket(tk.id);
    if (tk.creating) return renderNewTicket();
    view.replaceChildren(loadingBox());
    let list;
    try { list = (await api("/api/tickets")).tickets; } catch (e) { return toast(e.message, false); }
    view.replaceChildren(h("div", { class: "space-y-4" },
      h("div", { class: "flex flex-wrap items-center justify-between gap-3" },
        h("p", { class: "text-sm text-slate-400" }, "پیشنهاد، انتقاد یا مشکلی دارید؟ اینجا برای پشتیبانی بنویسید؛ پاسخ در همین‌جا و در تلگرام برایتان ارسال می‌شود."),
        h("button", { class: "btn-primary px-5 py-2.5 rounded-xl text-sm whitespace-nowrap", onclick: () => { tk.creating = true; render(); } }, "➕ درخواست جدید")),
      list.length
        ? list.map((t) => {
          const st = TK_ST[t.status] || TK_ST.open;
          return h("div", { class: "glass rounded-2xl p-5 cursor-pointer hover:border-indigo-400/40", onclick: () => { tk.id = t.id; render(); } },
            h("div", { class: "flex flex-wrap items-center justify-between gap-2" },
              h("div", { class: "font-medium" }, "#" + fa(t.id) + " · " + t.subject),
              h("div", { class: "text-sm " + st[2] }, st[0] + " " + st[1])),
            h("div", { class: "text-xs text-slate-500 mt-2" }, (TK_CAT[t.category] || "سایر") + " · " + fdate(t.updated_at)));
        })
        : h("div", { class: "glass rounded-3xl p-8 text-center text-slate-400" }, "هنوز درخواستی ثبت نکرده‌اید.")));
  }
  function renderNewTicket() {
    const cat = h("select", { class: "inp" }, Object.keys(TK_CAT).map((k) => h("option", { value: k }, TK_CAT[k])));
    const subj = h("input", { class: "inp", placeholder: "عنوان (مثلاً: مشکل در اتصال)", maxlength: "100" });
    const body = h("textarea", { class: "inp", rows: "6", placeholder: "توضیح کامل درخواست یا پیشنهاد شما…", maxlength: "2000" });
    const go = h("button", { class: "btn-primary w-full py-3 rounded-xl font-medium" }, "ثبت درخواست");
    go.addEventListener("click", async () => {
      if (subj.value.trim().length < 3) return toast("عنوان درخواست را بنویسید", false);
      if (body.value.trim().length < 5) return toast("متن درخواست را بنویسید", false);
      go.disabled = true; go.textContent = "در حال ارسال…";
      try {
        const r = await api("/api/tickets", { method: "POST", json: { category: cat.value, subject: subj.value, body: body.value } });
        toast("درخواست ثبت شد؛ پس از بررسی پاسخ می‌دهیم");
        tk = { id: r.id, creating: false }; render();
      } catch (e) { toast(e.message, false); go.disabled = false; go.textContent = "ثبت درخواست"; }
    });
    view.replaceChildren(h("div", { class: "glass rounded-3xl p-6 md:p-8 space-y-4" },
      h("div", { class: "flex items-center justify-between" }, h("h2", { class: "font-bold text-lg" }, "درخواست جدید"), h("button", { class: "text-sm text-slate-400 underline", onclick: () => { tk.creating = false; render(); } }, "← بازگشت")),
      h("div", {}, h("label", { class: "block text-sm text-slate-400 mb-2" }, "دسته‌بندی"), cat),
      h("div", {}, h("label", { class: "block text-sm text-slate-400 mb-2" }, "عنوان"), subj),
      h("div", {}, h("label", { class: "block text-sm text-slate-400 mb-2" }, "متن"), body),
      go));
  }
  async function renderTicket(id) {
    view.replaceChildren(loadingBox());
    let d;
    try { d = await api("/api/tickets/" + id); } catch (e) { tk.id = null; toast(e.message, false); return render(); }
    const t = d.ticket, st = TK_ST[t.status] || TK_ST.open;
    const reply = h("textarea", { class: "inp", rows: "3", placeholder: "پیام خود را بنویسید…", maxlength: "2000" });
    const send = h("button", { class: "btn-primary px-6 py-2.5 rounded-xl text-sm" }, "ارسال پیام");
    send.addEventListener("click", async () => {
      if (reply.value.trim().length < 2) return toast("متن پیام را بنویسید", false);
      send.disabled = true;
      try { await api("/api/tickets/" + id + "/reply", { method: "POST", json: { body: reply.value } }); toast("ارسال شد"); renderTicket(id); }
      catch (e) { toast(e.message, false); send.disabled = false; }
    });
    const close = h("button", { class: "btn-ghost px-5 py-2.5 rounded-xl text-sm", onclick: async () => {
      if (!confirm("این درخواست بسته شود؟")) return;
      try { await api("/api/tickets/" + id + "/close", { method: "POST" }); toast("درخواست بسته شد"); renderTicket(id); } catch (e) { toast(e.message, false); }
    } }, "🔒 بستن درخواست");
    view.replaceChildren(h("div", { class: "space-y-4" },
      h("div", { class: "glass rounded-2xl p-5" },
        h("div", { class: "flex items-center justify-between gap-2" },
          h("h2", { class: "font-bold" }, "#" + fa(t.id) + " · " + t.subject),
          h("button", { class: "text-sm text-slate-400 underline whitespace-nowrap", onclick: () => { tk.id = null; render(); } }, "← همه درخواست‌ها")),
        h("div", { class: "text-xs text-slate-500 mt-2" }, (TK_CAT[t.category] || "سایر") + " · " + fdate(t.created_at)),
        h("div", { class: "text-sm mt-1 " + st[2] }, st[0] + " " + st[1])),
      h("div", { class: "space-y-3" }, d.messages.map((m) => h("div", { class: "rounded-2xl p-4 max-w-[92%] " + (m.sender === "admin" ? "bg-indigo-500/15 border border-indigo-400/20 ml-auto" : "bg-slate-800/70 border border-slate-600/30 mr-auto") },
        h("div", { class: "text-xs text-slate-400 mb-1" }, (m.sender === "admin" ? "🛠 پشتیبانی" : "👤 شما") + " · " + fdate(m.created_at)),
        h("div", { class: "text-sm whitespace-pre-wrap break-words" }, m.body)))),
      t.status === "closed"
        ? h("div", { class: "glass rounded-2xl p-5 text-center text-slate-400 text-sm" }, "این درخواست بسته شده است. برای موضوع جدید یک درخواست تازه ثبت کنید.")
        : h("div", { class: "glass rounded-2xl p-5 space-y-3" }, reply, h("div", { class: "flex gap-2" }, send, close))));
  }

  async function renderOrders() {
    view.replaceChildren(h("div", { class: "text-center text-slate-400 py-10" }, "در حال بارگذاری…"));
    let list;
    try { list = (await api("/api/orders")).orders; } catch (e) { return toast(e.message, false); }
    if (!list.length) return view.replaceChildren(h("div", { class: "glass rounded-3xl p-8 text-center text-slate-400" }, "هنوز سفارشی ندارید."));
    view.replaceChildren(h("div", { class: "space-y-4" }, list.map((o) => {
      const st = ST[o.status] || ["•", o.status, ""];
      return h("div", { class: "glass rounded-2xl p-5 space-y-3" },
        h("div", { class: "flex flex-wrap items-center justify-between gap-2" },
          h("div", { class: "font-medium" }, (o.svc_name ? "🏷 " + o.svc_name + " · " : "") + fa(o.volume_gb) + " گیگ · " + fa(o.duration_days) + " روز", h("span", { class: "text-xs text-slate-500 mono mr-2" }, o.code)),
          h("div", { class: "text-sm " + st[2] }, st[0] + " " + st[1])),
        h("div", { class: "text-sm text-slate-400" }, fa(o.price) + " تومان · " + fdate(o.created_at)),
        o.discount_code ? h("div", { class: "text-sm text-emerald-300" }, "🎟 کد تخفیف " + o.discount_code + " (" + fa(o.discount_amount) + " تومان تخفیف)") : null,
        o.status === "awaiting_payment" && o.reject_reason ? h("div", { class: "text-sm text-red-300" }, "❌ رسید قبلی تأیید نشد: " + o.reject_reason) : null,
        o.status === "awaiting_payment" ? h("button", { class: "btn-primary px-5 py-2 rounded-xl text-sm", onclick: () => { resub = o; tab = "buy"; render(); } }, "ارسال رسید جدید") : null,
        o.status === "completed" && o.sub_url ? h("div", { class: "space-y-2" },
          h("div", { class: "text-sm text-slate-400" }, "انقضا: " + fday(o.expires_at)),
          h("div", { class: "flex items-center gap-2" }, h("input", { class: "inp mono text-xs", readonly: true, value: o.sub_url, onclick: (e) => e.target.select() }), h("button", { class: "btn-ghost px-4 py-2 rounded-xl text-sm whitespace-nowrap", onclick: () => copy(o.sub_url) }, "کپی لینک"))) : null);
    })));
  }

  (async function init() {
    try {
      const [m, s] = await Promise.all([api("/api/me"), api("/api/shop")]);
      me = m;
      shop = s;
      $("#hdr").replaceChildren(h("span", { class: "text-sm text-slate-400" }, me.name));
      if (qs.get("gb") && shop.ready) step = 1;
      if (qs.get("tab") === "tickets") tab = "tickets";
      render();
    } catch (e) { toast(e.message, false); }
  })();
}

// ── Admin panel ──
function adminPage(env) {
  const body = `
  ${menuDrawer("پنل مدیریت")}
  <header class="max-w-5xl mx-auto px-4 py-5 flex items-center justify-between">
    <div class="flex items-center gap-3">
      ${menuBtn()}
      <a href="/" class="flex items-center gap-3">
        ${LOGO}
        <span class="text-xl font-bold">پنل مدیریت</span>
      </a>
    </div>
    <a href="/app" class="btn-ghost px-4 py-2 rounded-xl text-sm hidden sm:inline-block">حساب من</a>
  </header>
  <main class="max-w-5xl mx-auto px-4 pb-16">
    <div id="sum" class="grid grid-cols-2 md:grid-cols-5 gap-3 mb-6"></div>
    <h1 class="text-xl font-bold mb-5" id="ptitle"></h1>
    <div id="view"></div>
  </main>`;
  return shell("پنل مدیریت | TGR VPN", body, `${MENU_BOOT}<script>(${clientCommon.toString()})();(${adminClient.toString()})();</script>`);
}

function adminClient() {
  const { $, h, api, toast, fa, fdate, copy } = U;
  const view = $("#view"), titleEl = $("#ptitle");
  let tab = "receipts";
  let tkId = null, tkAll = false;
  const TK_CAT = { support: "پشتیبانی / مشکل فنی", payment: "پرداخت و سفارش", suggestion: "پیشنهاد", other: "سایر" };
  const TK_ST = { open: ["🟡", "منتظر پاسخ شما", "text-amber-300"], answered: ["🟢", "پاسخ داده شد", "text-emerald-300"], closed: ["⚪️", "بسته", "text-slate-400"] };
  const ST = { awaiting_payment: "⏳ منتظر رسید", pending_review: "🔎 در بررسی", processing: "⚙️ در حال فعال‌سازی", completed: "✅ تکمیل", failed: "⚠️ ناموفق", cancelled: "🚫 لغو" };
  const who = (u) => (u.first_name || "کاربر") + (u.username ? " (@" + u.username + ")" : "") + " · " + u.tg_id;
  const TABS = [["receipts", "🧾", "رسیدها"], ["orders", "📦", "سفارش‌ها"], ["tickets", "🎫", "تیکت‌ها"], ["discounts", "🎟", "کدهای تخفیف"], ["backup", "💾", "بکاپ"], ["settings", "⚙️", "تنظیمات"], ["admins", "👮", "مدیران"]];

  function renderTabs() {
    const cur = TABS.find((t) => t[0] === tab);
    titleEl.textContent = cur ? cur[1] + " " + cur[2] : "";
    U.setMenu([
      ...TABS.map(([k, ic, t]) => ({ icon: ic, label: t, active: tab === k, run: () => { tab = k; tkId = null; show(); } })),
      "-",
      { icon: "👤", label: "حساب من (خرید)", href: "/app" },
      { icon: "🏠", label: "صفحه اصلی", href: "/" },
      "-",
      { icon: "🚪", label: "خروج از حساب", run: async () => { try { await api("/api/auth/logout", { method: "POST", noRedirect: true }); } catch (e) {} location.href = "/"; } },
    ]);
  }
  async function loadSummary() {
    try {
      const s = await api("/api/admin/summary");
      const box = (t, v, warn) => h("div", { class: "glass rounded-2xl p-4 text-center" }, h("div", { class: "text-2xl font-bold " + (warn && v ? "text-amber-300" : "") }, fa(v)), h("div", { class: "text-xs text-slate-400 mt-1" }, t));
      $("#sum").replaceChildren(box("رسید در انتظار", s.pending, true), box("سفارش تکمیل‌شده", s.completed), box("نیازمند پیگیری", s.failed, true), box("تیکت باز", s.tickets, true), box("کاربران", s.users));
    } catch (e) {}
  }
  function show() { renderTabs(); loadSummary(); ({ receipts, orders, tickets, discounts, backup, settings, admins })[tab](); }

  async function receipts() {
    view.replaceChildren(h("div", { class: "text-slate-400 text-center py-8" }, "در حال بارگذاری…"));
    let list;
    try { list = (await api("/api/admin/receipts?status=pending")).receipts; } catch (e) { return toast(e.message, false); }
    if (!list.length) return view.replaceChildren(h("div", { class: "glass rounded-2xl p-8 text-center text-slate-400" }, "رسید در انتظاری وجود ندارد 🎉"));
    view.replaceChildren(h("div", { class: "grid md:grid-cols-2 gap-4" }, list.map((r) => {
      const ap = h("button", { class: "btn-ok flex-1 py-2.5 rounded-xl text-sm font-medium" }, "✅ تأیید");
      const rj = h("button", { class: "btn-danger flex-1 py-2.5 rounded-xl text-sm font-medium" }, "❌ رد");
      ap.addEventListener("click", async () => {
        if (!confirm("تأیید رسید " + r.code + " به مبلغ " + fa(r.price) + " تومان؟ سرویس به‌صورت خودکار ساخته می‌شود.")) return;
        ap.disabled = rj.disabled = true; ap.textContent = "در حال فعال‌سازی…";
        try { await api("/api/admin/receipts/" + r.id + "/approve", { method: "POST" }); toast("سفارش فعال شد و لینک برای مشتری ارسال شد"); }
        catch (e) { toast(e.message, false); }
        show();
      });
      rj.addEventListener("click", async () => {
        const reason = prompt("دلیل رد (برای مشتری نمایش داده می‌شود):");
        if (!reason || !reason.trim()) return;
        try { await api("/api/admin/receipts/" + r.id + "/reject", { method: "POST", json: { reason } }); toast("رسید رد شد"); } catch (e) { toast(e.message, false); }
        show();
      });
      return h("div", { class: "glass rounded-2xl p-4 space-y-3" },
        h("div", { class: "flex items-center justify-between" }, h("div", { class: "font-medium" }, r.code + (r.svc_name ? " · 🏷 " + r.svc_name : "")), h("div", { class: "text-xs text-slate-500" }, fdate(r.created_at))),
        h("div", { class: "text-sm text-slate-300" }, fa(r.volume_gb) + " گیگ · " + fa(r.duration_days) + " روز · " + fa(r.price) + " تومان"),
        r.discount_code ? h("div", { class: "text-sm text-emerald-300" }, "🎟 کد تخفیف " + r.discount_code + " (−" + fa(r.discount_amount) + " تومان)") : null,
        h("div", { class: "text-sm text-slate-400" }, who(r)),
        r.has_file ? h("a", { href: "/api/admin/receipts/" + r.id + "/image", target: "_blank", rel: "noopener" }, h("img", { src: "/api/admin/receipts/" + r.id + "/image", class: "w-full max-h-72 object-contain rounded-xl bg-black/30", alt: "رسید", loading: "lazy" })) : h("div", { class: "text-sm text-slate-500" }, "بدون تصویر"),
        r.text ? h("div", { class: "text-sm text-slate-300" }, "📝 " + r.text) : null,
        h("div", { class: "flex gap-2" }, ap, rj));
    })));
  }

  // ── بکاپ: دو دکمه (خریدها / مصرف زنده) ← صفحهٔ لودینگ هم‌تم با سایت ← دانلود فایل TXT ──
  function backup() {
    const card = (icon, title, desc, btnText, kind) => h("div", { class: "glass glow rounded-3xl p-8 text-center space-y-4 flex-1" },
      h("div", { class: "text-5xl" }, icon),
      h("h2", { class: "text-lg font-bold" }, title),
      h("p", { class: "text-sm text-slate-400 leading-7" }, desc),
      h("button", { class: "btn-primary px-8 py-3 rounded-2xl font-medium", onclick: () => runBackup(kind) }, btnText));
    view.replaceChildren(h("div", { class: "grid md:grid-cols-2 gap-4 max-w-3xl mx-auto" },
      card("📄", "بکاپ خریدها", "از همهٔ خریدهای ساخته‌شده (ربات + سایت) یک فایل متنی (TXT) تهیه می‌شود که شامل آیدی عددی، یوزرنیم تلگرام، حجم، مدت و لینک کانفیگ هر سرویس است. رمز پنل و توکن ربات داخل بکاپ نیست، ولی فایل شامل لینک کانفیگ مشتری‌هاست؛ آن را جای امن نگه دارید.", "🚀 شروع بکاپ خریدها", "purchases"),
      card("📊", "بکاپ مصرف (زنده)", "همان لحظه از پنل خوانده می‌شود و برای هر مشتری مصرف‌شده، حجم باقی‌مانده و تعداد روز باقی‌مانده را در یک فایل TXT می‌دهد. هر بار که بزنید اطلاعات به‌روز همان دقیقه است.", "📊 دریافت مصرف زنده", "usage")));
  }

  function runBackup(kind) {
    if (document.querySelector(".bk-ov")) return;
    const isUsage = kind === "usage";
    const STEPS = isUsage ? ["اتصال به پایگاه داده", "خواندن مصرف زنده از پنل", "محاسبهٔ باقی‌مانده و روزها", "آماده‌سازی فایل"] : ["اتصال به پایگاه داده", "دریافت سرویس‌ها و سفارش‌ها", "بسته‌بندی اطلاعات", "آماده‌سازی فایل بکاپ"];
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    let busy = true;

    const title = h("div", { class: "text-lg font-bold mb-1" }, "در حال تهیه بکاپ…");
    const sub = h("div", { class: "text-sm text-slate-400 mb-5" }, "لطفاً چند لحظه صبر کنید");
    const fill = h("div", { class: "bk-fill" });
    const pct = h("div", { class: "text-xs text-slate-400 mt-2 mono" }, "0%");
    const stepEls = STEPS.map((t) => h("div", { class: "bk-step" }, h("span", { class: "ic" }, "○"), h("span", {}, t)));
    const card = h("div", { class: "bk-card" });
    const ov = h("div", { class: "bk-ov", role: "dialog", "aria-modal": "true", "aria-label": isUsage ? "بکاپ مصرف" : "بکاپ خریدها" }, card);
    const close = () => { if (!busy) { ov.remove(); document.removeEventListener("keydown", onKey); } };
    const onKey = (e) => { if (e.key === "Escape") close(); };
    ov.addEventListener("click", (e) => { if (e.target === ov) close(); });
    document.addEventListener("keydown", onKey);

    card.replaceChildren(
      h("div", { class: "bk-orbit" }, h("div", { class: "bk-ring" }), h("div", { class: "bk-ring r2" }), h("div", { class: "bk-ring r3" }), h("div", { class: "bk-core" }, "T")),
      title, sub,
      h("div", { class: "bk-bar" }, fill), pct,
      h("div", { class: "bk-steps" }, stepEls));
    document.body.append(ov);

    function setStep(idx, p) {
      fill.style.width = p + "%";
      pct.textContent = fa(p) + "٪";
      stepEls.forEach((el, i) => {
        el.className = "bk-step" + (i < idx ? " done" : i === idx ? " on" : "");
        el.firstChild.textContent = i < idx ? "✓" : i === idx ? "●" : "○";
      });
    }
    function dl(blob, name) {
      const url = URL.createObjectURL(blob);
      const a = h("a", { href: url, download: name });
      document.body.append(a); a.click();
      setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 1500);
    }
    function toTxt(list, createdAt) {
      const stamp = new Date((createdAt || Date.now() / 1000) * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC";
      const L = ["TGR VPN - Services Backup", "Created: " + stamp, "Total services: " + list.length, "", "========================================"];
      list.forEach((s, i) => {
        L.push("#" + (i + 1));
        L.push("Numeric ID: " + s.user_id);
        L.push("Telegram: " + (s.tg_username ? "@" + s.tg_username : "-"));
        L.push("Volume: " + s.volume_gb + " GB");
        L.push("Duration: " + (s.duration_days ? s.duration_days + " days" : "-"));
        L.push("Config: " + (s.sub_url || "-"));
        L.push("----------------------------------------");
      });
      return L.join("\r\n") + "\r\n";
    }

    function showDoneUsage(data) {
      const m = data.meta || {};
      const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
      const stat = (v, t) => h("div", { class: "bk-stat" }, h("div", { class: "text-xl font-bold" }, fa(v)), h("div", { class: "text-xs text-slate-400 mt-1" }, t));
      card.replaceChildren(
        h("div", { class: "text-5xl mb-3" }, "📊"),
        h("div", { class: "text-lg font-bold mb-1" }, "بکاپ مصرف آماده است"),
        h("div", { class: "text-sm text-slate-400 mb-4" }, (m.count ? "مصرف زنده از پنل خوانده شد" : "هنوز سرویسی ثبت نشده است")),
        h("div", { class: "grid grid-cols-4 gap-2 mb-5" }, stat(m.count || 0, "سرویس"), stat(m.active || 0, "فعال"), stat(m.expired || 0, "منقضی"), stat(m.limited || 0, "تمام‌حجم")),
        h("div", { class: "space-y-2" },
          h("button", { class: "btn-primary w-full py-3 rounded-2xl font-medium", onclick: () => { dl(new Blob([data.text || ""], { type: "text/plain;charset=utf-8" }), "tgr-usage-backup-" + stamp + ".txt"); toast("فایل مصرف دانلود شد"); } }, "⬇️ دانلود بکاپ مصرف (TXT)"),
          h("button", { class: "text-sm text-slate-400 hover:text-white py-2", onclick: close }, "بستن")));
    }
    function showDone(data) {
      const list = data.services || [];
      const users = new Set(list.map((s) => s.user_id)).size;
      const gb = list.reduce((a, s) => a + (Number(s.volume_gb) || 0), 0);
      const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
      const stat = (v, t) => h("div", { class: "bk-stat" }, h("div", { class: "text-xl font-bold" }, fa(v)), h("div", { class: "text-xs text-slate-400 mt-1" }, t));
      card.replaceChildren(
        h("div", { class: "bk-ok" }, (() => { const s = document.createElementNS("http://www.w3.org/2000/svg", "svg"); s.setAttribute("viewBox", "0 0 24 24"); s.setAttribute("fill", "none"); s.setAttribute("stroke", "#fff"); s.setAttribute("stroke-width", "3"); s.setAttribute("stroke-linecap", "round"); s.setAttribute("stroke-linejoin", "round"); const pth = document.createElementNS("http://www.w3.org/2000/svg", "path"); pth.setAttribute("d", "M5 12.5l4.5 4.5L19 7.5"); s.append(pth); return s; })()),
        h("div", { class: "text-lg font-bold mb-1" }, "بکاپ آماده است"),
        h("div", { class: "text-sm text-slate-400 mb-4" }, list.length ? "فایل متنی بکاپ را دانلود کنید" : "هنوز سرویسی ثبت نشده است"),
        h("div", { class: "grid grid-cols-3 gap-2 mb-5" }, stat(list.length, "سرویس"), stat(users, "مشتری"), stat(gb, "گیگ کل")),
        h("div", { class: "space-y-2" },
          h("button", { class: "btn-primary w-full py-3 rounded-2xl font-medium", onclick: () => { dl(new Blob([toTxt(list, data.meta && data.meta.created_at)], { type: "text/plain;charset=utf-8" }), "tgr-services-backup-" + stamp + ".txt"); toast("فایل بکاپ دانلود شد"); } }, "⬇️ دانلود بکاپ (TXT)"),
          h("button", { class: "text-sm text-slate-400 hover:text-white py-2", onclick: close }, "بستن")));
    }
    function showError(msg) {
      card.replaceChildren(
        h("div", { class: "text-5xl mb-3" }, "⚠️"),
        h("div", { class: "text-lg font-bold mb-1" }, "بکاپ ناموفق بود"),
        h("div", { class: "text-sm text-slate-400 mb-5" }, msg || "خطا در ارتباط با سرور"),
        h("div", { class: "flex gap-2" },
          h("button", { class: "btn-primary flex-1 py-3 rounded-2xl text-sm", onclick: () => { busy = false; ov.remove(); document.removeEventListener("keydown", onKey); runBackup(kind); } }, "تلاش دوباره"),
          h("button", { class: "btn-ghost flex-1 py-3 rounded-2xl text-sm", onclick: close }, "بستن")));
    }

    (async () => {
      try {
        setStep(0, 8); await sleep(550);
        setStep(1, 35);
        const [data] = await Promise.all([api(isUsage ? "/api/admin/backup/usage" : "/api/admin/backup"), sleep(900)]);
        setStep(2, 68); await sleep(600);
        setStep(3, 92); await sleep(550);
        setStep(4, 100); await sleep(400);
        busy = false;
        isUsage ? showDoneUsage(data) : showDone(data);
      } catch (e) {
        busy = false;
        showError(e && e.message);
      }
    })();
  }

  async function orders() {
    view.replaceChildren(h("div", { class: "text-slate-400 text-center py-8" }, "در حال بارگذاری…"));
    let list;
    try { list = (await api("/api/admin/orders")).orders; } catch (e) { return toast(e.message, false); }
    if (!list.length) return view.replaceChildren(h("div", { class: "glass rounded-2xl p-8 text-center text-slate-400" }, "سفارشی وجود ندارد."));
    view.replaceChildren(h("div", { class: "space-y-3" }, list.map((o) => h("div", { class: "glass rounded-2xl p-4 space-y-2" },
      h("div", { class: "flex flex-wrap items-center justify-between gap-2" }, h("div", { class: "font-medium" }, o.code + (o.svc_name ? " · 🏷 " + o.svc_name : "") + " · " + fa(o.volume_gb) + " گیگ · " + fa(o.duration_days) + " روز"), h("div", { class: "text-sm" }, ST[o.status] || o.status)),
      h("div", { class: "text-sm text-slate-400" }, who(o) + " · " + fa(o.price) + " تومان · " + fdate(o.created_at)),
      o.sub_url ? h("button", { class: "btn-ghost px-3 py-1.5 rounded-lg text-xs", onclick: () => copy(o.sub_url) }, "کپی لینک اشتراک") : null,
      o.status === "failed" || o.status === "processing" ? h("button", { class: "btn-primary px-4 py-2 rounded-xl text-sm", onclick: async (e) => {
        e.target.disabled = true;
        try { await api("/api/admin/orders/" + o.id + "/retry", { method: "POST" }); toast("فعال شد و برای مشتری ارسال شد"); } catch (er) { toast(er.message, false); }
        show();
      } }, "⚙️ تلاش مجدد فعال‌سازی") : null))));
  }

  async function tickets() {
    if (tkId) return ticketDetail(tkId);
    view.replaceChildren(h("div", { class: "text-slate-400 text-center py-8" }, "در حال بارگذاری…"));
    let list;
    try { list = (await api("/api/admin/tickets?status=" + (tkAll ? "all" : "open"))).tickets; } catch (e) { return toast(e.message, false); }
    const filt = h("div", { class: "flex gap-2 mb-4" },
      h("div", { class: "chip text-sm" + (!tkAll ? " on" : ""), onclick: () => { tkAll = false; tickets(); } }, "باز"),
      h("div", { class: "chip text-sm" + (tkAll ? " on" : ""), onclick: () => { tkAll = true; tickets(); } }, "همه"));
    view.replaceChildren(h("div", {}, filt, list.length
      ? h("div", { class: "space-y-3" }, list.map((t) => {
        const st = TK_ST[t.status] || TK_ST.open;
        return h("div", { class: "glass rounded-2xl p-4 cursor-pointer hover:border-indigo-400/40 space-y-1", onclick: () => { tkId = t.id; tickets(); } },
          h("div", { class: "flex flex-wrap items-center justify-between gap-2" }, h("div", { class: "font-medium" }, "#" + fa(t.id) + " · " + t.subject), h("div", { class: "text-sm " + st[2] }, st[0] + " " + st[1])),
          h("div", { class: "text-sm text-slate-400" }, who(t)),
          h("div", { class: "text-xs text-slate-500" }, (TK_CAT[t.category] || "سایر") + " · " + fdate(t.updated_at)));
      }))
      : h("div", { class: "glass rounded-2xl p-8 text-center text-slate-400" }, tkAll ? "تیکتی وجود ندارد." : "تیکت بازی وجود ندارد 🎉")));
  }
  async function ticketDetail(id) {
    view.replaceChildren(h("div", { class: "text-slate-400 text-center py-8" }, "در حال بارگذاری…"));
    let d;
    try { d = await api("/api/admin/tickets/" + id); } catch (e) { tkId = null; toast(e.message, false); return tickets(); }
    const t = d.ticket, st = TK_ST[t.status] || TK_ST.open;
    const reply = h("textarea", { class: "inp", rows: "4", placeholder: "پاسخ شما (برای کاربر در سایت و تلگرام ارسال می‌شود)…", maxlength: "2000" });
    const send = h("button", { class: "btn-primary px-6 py-2.5 rounded-xl text-sm" }, "ارسال پاسخ");
    send.addEventListener("click", async () => {
      if (!reply.value.trim()) return toast("متن پاسخ را بنویسید", false);
      send.disabled = true;
      try { await api("/api/admin/tickets/" + id + "/reply", { method: "POST", json: { body: reply.value } }); toast("پاسخ ارسال شد"); show(); }
      catch (e) { toast(e.message, false); send.disabled = false; }
    });
    const close = h("button", { class: "btn-danger px-5 py-2.5 rounded-xl text-sm", onclick: async () => {
      if (!confirm("این تیکت بسته شود؟")) return;
      try { await api("/api/admin/tickets/" + id + "/close", { method: "POST" }); toast("بسته شد"); tkId = null; show(); } catch (e) { toast(e.message, false); }
    } }, "🔒 بستن تیکت");
    view.replaceChildren(h("div", { class: "space-y-4" },
      h("div", { class: "glass rounded-2xl p-5 space-y-1" },
        h("div", { class: "flex items-center justify-between gap-2" }, h("h2", { class: "font-bold" }, "#" + fa(t.id) + " · " + t.subject), h("button", { class: "text-sm text-slate-400 underline whitespace-nowrap", onclick: () => { tkId = null; show(); } }, "← بازگشت")),
        h("div", { class: "text-sm text-slate-400" }, who(t)),
        h("div", { class: "text-xs text-slate-500" }, (TK_CAT[t.category] || "سایر") + " · " + fdate(t.created_at)),
        h("div", { class: "text-sm " + st[2] }, st[0] + " " + st[1])),
      h("div", { class: "space-y-3" }, d.messages.map((m) => h("div", { class: "rounded-2xl p-4 max-w-[92%] " + (m.sender === "admin" ? "bg-indigo-500/15 border border-indigo-400/20 ml-auto" : "bg-slate-800/70 border border-slate-600/30 mr-auto") },
        h("div", { class: "text-xs text-slate-400 mb-1" }, (m.sender === "admin" ? "🛠 پشتیبانی" : "👤 کاربر") + " · " + fdate(m.created_at)),
        h("div", { class: "text-sm whitespace-pre-wrap break-words" }, m.body)))),
      h("div", { class: "glass rounded-2xl p-5 space-y-3" }, reply, h("div", { class: "flex gap-2" }, send, t.status !== "closed" ? close : null))));
  }

  async function discounts() {
    view.replaceChildren(h("div", { class: "text-slate-400 text-center py-8" }, "در حال بارگذاری…"));
    let list;
    try { list = (await api("/api/admin/discounts")).discounts; } catch (e) { return toast(e.message, false); }
    const f = {
      code: h("input", { class: "inp mono", placeholder: "خالی = ساخت خودکار (مثلاً TGR-AB12CD)", autocomplete: "off", autocapitalize: "off" }),
      type: h("select", { class: "inp" }, h("option", { value: "percent" }, "درصدی (%)"), h("option", { value: "fixed" }, "مبلغ ثابت (تومان)")),
      value: h("input", { class: "inp mono", inputmode: "numeric", placeholder: "مثلاً 10 یا 20000" }),
      max_uses: h("input", { class: "inp mono", inputmode: "numeric", placeholder: "خالی = نامحدود" }),
      per_user: h("input", { class: "inp mono", inputmode: "numeric", placeholder: "پیش‌فرض 1", value: "1" }),
      min_price: h("input", { class: "inp mono", inputmode: "numeric", placeholder: "خالی = بدون حداقل" }),
      expires_days: h("input", { class: "inp mono", inputmode: "numeric", placeholder: "خالی = بدون انقضا" }),
    };
    const lab = (t, el) => h("div", {}, h("label", { class: "block text-sm text-slate-300 mb-1" }, t), el);
    const add = h("button", { class: "btn-primary px-8 py-3 rounded-xl font-medium" }, "➕ ساخت کد تخفیف");
    add.addEventListener("click", async () => {
      const body = {};
      for (const k in f) body[k] = U.norm(f[k].value).trim();
      add.disabled = true;
      try { const r = await api("/api/admin/discounts", { method: "POST", json: body }); toast("کد " + r.code + " ساخته شد"); discounts(); }
      catch (e) { toast(e.message, false); add.disabled = false; }
    });
    const now = Date.now() / 1000;
    const rows = list.length ? list.map((d) => {
      const expired = d.expires_at && d.expires_at < now;
      const full = d.max_uses != null && d.used_count >= d.max_uses;
      const state = !d.active ? "⛔ غیرفعال" : expired ? "⌛ منقضی" : full ? "🈵 ظرفیت تمام" : "✅ فعال";
      const val = d.type === "percent" ? fa(d.value) + "٪" : fa(d.value) + " تومان";
      return h("div", { class: "glass rounded-2xl p-4 space-y-2" },
        h("div", { class: "flex flex-wrap items-center justify-between gap-2" },
          h("div", { class: "flex items-center gap-2" }, h("span", { class: "mono font-medium" }, d.code), h("button", { class: "btn-ghost px-2.5 py-1 rounded-lg text-xs", onclick: () => copy(d.code) }, "کپی")),
          h("div", { class: "text-sm" }, state)),
        h("div", { class: "text-sm text-slate-300" }, "تخفیف " + val + " · استفاده: " + fa(d.used_count) + (d.max_uses != null ? " از " + fa(d.max_uses) : " (نامحدود)") + " · هر کاربر " + fa(d.per_user) + " بار"),
        h("div", { class: "text-xs text-slate-500" }, (d.min_price ? "حداقل سفارش " + fa(d.min_price) + " تومان · " : "") + "انقضا: " + (d.expires_at ? fdate(d.expires_at) : "ندارد")),
        h("div", { class: "flex gap-2" },
          h("button", { class: "btn-ghost px-4 py-1.5 rounded-lg text-sm", onclick: async () => { try { await api("/api/admin/discounts/" + d.id + "/toggle", { method: "POST" }); } catch (e) { toast(e.message, false); } discounts(); } }, d.active ? "غیرفعال کردن" : "فعال کردن"),
          d.used_count === 0 ? h("button", { class: "btn-danger px-4 py-1.5 rounded-lg text-sm", onclick: async () => { if (!confirm("حذف کد " + d.code + "؟")) return; try { await api("/api/admin/discounts/" + d.id, { method: "DELETE" }); toast("حذف شد"); } catch (e) { toast(e.message, false); } discounts(); } }, "حذف") : null));
    }) : [h("div", { class: "glass rounded-2xl p-6 text-center text-slate-400" }, "هنوز کد تخفیفی ساخته نشده است.")];
    view.replaceChildren(h("div", { class: "space-y-5" },
      h("div", { class: "glass rounded-3xl p-6 space-y-4" },
        h("h2", { class: "font-bold" }, "ساخت کد تخفیف جدید"),
        h("div", { class: "grid sm:grid-cols-2 gap-4" },
          lab("کد (اختیاری)", f.code), lab("نوع تخفیف", f.type),
          lab("مقدار (درصد یا تومان)", f.value), lab("سقف تعداد کل استفاده", f.max_uses),
          lab("سقف استفاده هر کاربر", f.per_user), lab("حداقل مبلغ سفارش (تومان)", f.min_price),
          lab("مدت اعتبار (روز)", f.expires_days)),
        h("p", { class: "text-xs text-slate-500" }, "تخفیف هنگام ثبت رسید در سایت اعمال و روی مبلغ سفارش ثبت می‌شود؛ مبلغ نهایی هیچ‌وقت کمتر از ۱٬۰۰۰ تومان نمی‌شود."),
        h("div", {}, add)),
      h("div", { class: "space-y-3" }, rows)));
  }

  async function settings() {
    view.replaceChildren(h("div", { class: "text-slate-400 text-center py-8" }, "در حال بارگذاری…"));
    let s;
    try { s = await api("/api/admin/settings"); } catch (e) { return toast(e.message, false); }
    const f = {};
    const field = (key, label, hint, opts) => {
      opts = opts || {};
      f[key] = h("input", { class: "inp " + (opts.mono ? "mono" : ""), type: opts.secret ? "password" : "text", value: opts.secret ? "" : (s[key] || ""), placeholder: opts.secret ? (s[key + "_set"] ? "•••••• (تنظیم شده؛ برای تغییر، رمز جدید را بنویسید)" : "رمز پنل") : (opts.ph || ""), autocomplete: "off" });
      return h("div", {}, h("label", { class: "block text-sm text-slate-300 mb-1" }, label), f[key], hint ? h("div", { class: "text-xs text-slate-500 mt-1" }, hint) : null);
    };
    const save = h("button", { class: "btn-primary px-8 py-3 rounded-xl font-medium" }, "💾 ذخیره تنظیمات");
    const test = h("button", { class: "btn-ghost px-6 py-3 rounded-xl font-medium" }, "🔌 تست اتصال پنل");
    save.addEventListener("click", async () => {
      const values = {};
      for (const k in f) values[k] = f[k].value;
      save.disabled = true;
      try { await api("/api/admin/settings", { method: "POST", json: { values } }); toast("ذخیره شد"); settings(); } catch (e) { toast(e.message, false); save.disabled = false; }
    });
    test.addEventListener("click", async () => {
      test.disabled = true; test.textContent = "در حال تست…";
      try { const r = await api("/api/admin/panel/test", { method: "POST" }); toast("اتصال به پنل برقرار است ✅" + (r.info && r.info.version ? " (نسخه " + r.info.version + ")" : "")); }
      catch (e) { toast("اتصال ناموفق: " + e.message, false); }
      test.disabled = false; test.textContent = "🔌 تست اتصال پنل";
    });
    const section = (t, ...kids) => h("div", { class: "glass rounded-3xl p-6 space-y-4" }, h("h2", { class: "font-bold" }, t), ...kids);
    view.replaceChildren(h("div", { class: "space-y-5" },
      section("💰 قیمت", field("price_per_gb", "قیمت هر گیگ (تومان)", "فقط عدد. مثال: 5000 — قیمت ۶۰ و ۹۰ روزه با مبلغ ثابت اضافه محاسبه می‌شود (مثل ربات).", { mono: true })),
      section("💳 پرداخت کارت‌به‌کارت",
        field("card_number", "شماره کارت", "۱۶ رقم بدون فاصله", { mono: true }),
        field("card_holder", "صاحب کارت"), field("card_bank", "نام بانک"),
        field("pay_note", "توضیح پرداخت (اختیاری)", "زیر شماره کارت به مشتری نمایش داده می‌شود")),
      section("🔗 پنل PasarGuard",
        field("panel_base_url", "آدرس پنل", "با https کامل. مثال: https://panel.example.com", { mono: true, ph: "https://panel.example.com" }),
        field("panel_username", "نام کاربری ادمین پنل", "", { mono: true }),
        field("panel_password", "رمز ادمین پنل", "رمز ذخیره می‌شود و دوباره نمایش داده نمی‌شود.", { secret: true }),
        field("panel_group_id", "شناسه گروه (اختیاری)", "شناسه عددی گروه کاربران در پنل (چند گروه را با کاما جدا کنید: 1,2) — همان تنظیم بات است", { mono: true }),
        h("div", {}, test)),
      h("div", { class: "text-sm text-slate-400" }, "این تنظیمات با ربات مشترک است؛ تغییر در سایت در ربات هم اعمال می‌شود (تا ~۱۵ ثانیه)."),
      h("div", {}, save)));
  }

  async function admins() {
    view.replaceChildren(h("div", { class: "text-slate-400 text-center py-8" }, "در حال بارگذاری…"));
    let d;
    try { d = await api("/api/admin/admins"); } catch (e) { return toast(e.message, false); }
    const inp = h("input", { class: "inp mono", placeholder: "آیدی عددی یا @یوزرنیم", autocomplete: "off" });
    const add = h("button", { class: "btn-primary px-6 py-3 rounded-xl text-sm whitespace-nowrap" }, "افزودن مدیر");
    add.addEventListener("click", async () => {
      try { await api("/api/admin/admins", { method: "POST", json: { who: inp.value } }); toast("مدیر اضافه شد"); admins(); } catch (e) { toast(e.message, false); }
    });
    const roles = { owner: "مالک", env: "مدیر (تنظیمات ورکر)", db: "مدیر" };
    view.replaceChildren(h("div", { class: "space-y-5" },
      h("div", { class: "glass rounded-3xl p-6 space-y-3" },
        h("h2", { class: "font-bold" }, "مدیران فعلی"),
        d.admins.map((a) => h("div", { class: "flex items-center justify-between gap-3 border-t border-slate-700/50 pt-3" },
          h("div", {}, h("div", { class: "text-sm" }, (a.first_name || "—") + (a.username ? " (@" + a.username + ")" : "")), h("div", { class: "text-xs text-slate-500 mono" }, a.tg_id + " · " + roles[a.source])),
          a.removable && d.can_manage ? h("button", { class: "btn-danger px-3 py-1.5 rounded-lg text-xs", onclick: async () => {
            if (!confirm("حذف این مدیر؟")) return;
            try { await api("/api/admin/admins/" + a.tg_id, { method: "DELETE" }); toast("حذف شد"); admins(); } catch (e) { toast(e.message, false); }
          } }, "حذف") : null))),
      d.can_manage
        ? h("div", { class: "glass rounded-3xl p-6 space-y-3" }, h("h2", { class: "font-bold" }, "افزودن مدیر جدید"), h("div", { class: "flex gap-2" }, inp, add), h("p", { class: "text-xs text-slate-500" }, "مدیر جدید باید ربات را استارت کرده باشد تا رسیدها را در تلگرام هم دریافت کند."))
        : h("div", { class: "text-sm text-slate-400" }, "فقط مالک می‌تواند مدیر اضافه یا حذف کند.")));
  }

  show();
}

// ───────────────────────────── Entry ─────────────────────────────

export default {
  async fetch(request, env, ctx) {
    try {
      return await route(request, env, ctx);
    } catch (e) {
      console.error("unhandled:", e);
      return json({ error: "خطای داخلی سرور" }, 500);
    }
  },
};