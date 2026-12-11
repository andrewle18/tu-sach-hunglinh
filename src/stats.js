// Thống kê lượt đọc của Tủ sách.
// - POST /api/hit        : trang web gửi sự kiện (mở thư viện, mở sách, đọc chương, đọc hết, tải, chia sẻ)
// - Cron 8:00 sáng (VN)  : gửi báo cáo ngày hôm qua về Telegram; thứ Hai kèm báo cáo 7 ngày
// - POST /api/tg         : webhook để nhắn lệnh cho bot: /homnay /homqua /tuan /thang
// - GET  /api/stats/test?key=<TELEGRAM_CHAT_ID> : gửi thử báo cáo hôm nay + bật lệnh cho bot
// Dữ liệu nằm trong một Durable Object có SQLite (tự tạo khi deploy, không cần cấu hình).
import { DurableObject } from "cloudflare:workers";

const KINDS = new Set(["home", "open", "chap", "done", "epub", "pdf", "share"]);
const BOT_UA = /bot|crawl|spider|slurp|preview|headless|lighthouse|facebookexternalhit|zalo.*link|curl|wget|python|httpclient/i;
const DAY_MS = 86_400_000;
const VN_OFFSET = 7 * 3_600_000;

export const vnDay = (ts = Date.now()) => new Date(ts + VN_OFFSET).toISOString().slice(0, 10);
const addDays = (day, n) => new Date(Date.parse(day + "T00:00:00Z") + n * DAY_MS).toISOString().slice(0, 10);
const clip = (s, n) => String(s == null ? "" : s).slice(0, n);
const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
const fmt = (n) => Number(n || 0).toLocaleString("vi-VN");
const THU = ["Chủ nhật", "Thứ Hai", "Thứ Ba", "Thứ Tư", "Thứ Năm", "Thứ Sáu", "Thứ Bảy"];
const dmy = (day) => { const [y, m, d] = day.split("-"); return `${d}/${m}/${y}`; };
const dm = (day) => { const [, m, d] = day.split("-"); return `${d}/${m}`; };
const weekday = (day) => THU[new Date(day + "T00:00:00Z").getUTCDay()];

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

/* ------------------------------------------------------------------ */
/* Durable Object: nơi cộng dồn và truy vấn                            */
/* ------------------------------------------------------------------ */
export class Stats extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS counts (day TEXT, kind TEXT, book TEXT, ch TEXT, n INTEGER, PRIMARY KEY (day, kind, book, ch));
      CREATE TABLE IF NOT EXISTS seen   (day TEXT, vid TEXT, book TEXT, PRIMARY KEY (day, vid, book));
      CREATE TABLE IF NOT EXISTS dims   (day TEXT, dim TEXT, val TEXT, n INTEGER, PRIMARY KEY (day, dim, val));
      CREATE TABLE IF NOT EXISTS labels (book TEXT, ch TEXT, title TEXT, PRIMARY KEY (book, ch));
      CREATE TABLE IF NOT EXISTS kv     (k TEXT PRIMARY KEY, v TEXT);
    `);
  }

  record(ev, day, country, origin) {
    // nhớ địa chỉ site để cron (không có request) biết bật webhook ở đâu
    if (origin && origin !== this.origin) { this.origin = origin; this.setKV("origin", origin); }
    const inc = (dim, val) => this.sql.exec(
      "INSERT INTO dims VALUES (?,?,?,1) ON CONFLICT DO UPDATE SET n = n + 1", day, dim, val);

    this.sql.exec("INSERT INTO counts VALUES (?,?,?,?,1) ON CONFLICT DO UPDATE SET n = n + 1",
      day, ev.k, ev.b, ev.c);

    const isNew = this.sql.exec(
      "INSERT INTO seen VALUES (?,?,'') ON CONFLICT DO NOTHING RETURNING 1", day, ev.v).toArray().length > 0;
    if (isNew) inc("country", country || "??");
    if (ev.b && (ev.k === "open" || ev.k === "chap"))
      this.sql.exec("INSERT INTO seen VALUES (?,?,?) ON CONFLICT DO NOTHING", day, ev.v, ev.b);
    if (ev.r) inc("ref", ev.r);

    if (ev.b && ev.bt) this.sql.exec("INSERT INTO labels VALUES (?,'',?) ON CONFLICT DO UPDATE SET title = excluded.title", ev.b, ev.bt);
    if (ev.b && ev.c && ev.ct) this.sql.exec("INSERT INTO labels VALUES (?,?,?) ON CONFLICT DO UPDATE SET title = excluded.title", ev.b, ev.c, ev.ct);
  }

  // Dọn danh sách người đọc theo ngày cũ hơn 400 ngày (số đếm tổng thì giữ mãi).
  prune(today) {
    this.sql.exec("DELETE FROM seen WHERE day < ?", addDays(today, -400));
  }

  getKV(k) { const r = this.sql.exec("SELECT v FROM kv WHERE k = ?", k).toArray()[0]; return r ? r.v : null; }
  setKV(k, v) { this.sql.exec("INSERT INTO kv VALUES (?,?) ON CONFLICT DO UPDATE SET v = excluded.v", k, v); }

  /** Số liệu cho khoảng ngày [from, to] (tính cả hai đầu). */
  summary(from, to) {
    const one = (q, ...a) => this.sql.exec(q, ...a).toArray()[0] || {};
    const all = (q, ...a) => this.sql.exec(q, ...a).toArray();

    const byKind = {};
    for (const r of all("SELECT kind, SUM(n) n FROM counts WHERE day BETWEEN ? AND ? GROUP BY kind", from, to)) byKind[r.kind] = r.n;

    const readers = one("SELECT COUNT(DISTINCT vid) n FROM seen WHERE book = '' AND day BETWEEN ? AND ?", from, to).n || 0;

    const books = all(`
      SELECT c.book, COALESCE(l.title, c.book) title,
             SUM(CASE WHEN c.kind = 'chap' THEN c.n ELSE 0 END) chap,
             SUM(CASE WHEN c.kind = 'done' THEN c.n ELSE 0 END) done,
             SUM(CASE WHEN c.kind IN ('epub','pdf') THEN c.n ELSE 0 END) dl,
             (SELECT COUNT(DISTINCT s.vid) FROM seen s WHERE s.book = c.book AND s.day BETWEEN ?1 AND ?2) readers
      FROM counts c LEFT JOIN labels l ON l.book = c.book AND l.ch = ''
      WHERE c.day BETWEEN ?1 AND ?2 AND c.book != '' AND c.kind IN ('chap','done','epub','pdf','open')
      GROUP BY c.book ORDER BY readers DESC, chap DESC LIMIT 6`, from, to);

    const chapters = all(`
      SELECT c.book, c.ch, COALESCE(lb.title, c.book) btitle, COALESCE(lc.title, c.ch) ctitle,
             SUM(CASE WHEN c.kind = 'chap' THEN c.n ELSE 0 END) views,
             SUM(CASE WHEN c.kind = 'done' THEN c.n ELSE 0 END) done
      FROM counts c
      LEFT JOIN labels lb ON lb.book = c.book AND lb.ch = ''
      LEFT JOIN labels lc ON lc.book = c.book AND lc.ch = c.ch
      WHERE c.day BETWEEN ? AND ? AND c.kind IN ('chap','done') AND c.ch != ''
      GROUP BY c.book, c.ch ORDER BY views DESC, done DESC LIMIT 5`, from, to);

    const dim = (d) => all("SELECT val, SUM(n) n FROM dims WHERE dim = ? AND day BETWEEN ? AND ? GROUP BY val ORDER BY n DESC LIMIT 5", d, from, to);

    const totalChap = one("SELECT SUM(n) n FROM counts WHERE kind = 'chap'").n || 0;
    const firstDay = one("SELECT MIN(day) d FROM counts").d;

    return { byKind, readers, books, chapters, countries: dim("country"), refs: dim("ref"), totalChap, firstDay };
  }

  /** Soạn tin Telegram (HTML) cho khoảng ngày; so với khoảng liền trước cùng độ dài. */
  report(from, to, heading) {
    const days = Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS) + 1;
    const cur = this.summary(from, to);
    const prev = this.summary(addDays(from, -days), addDays(from, -1));
    const k = cur.byKind;

    const delta = (a, b) => {
      if (!b) return a ? " (mới)" : "";
      const p = Math.round((a - b) / b * 100);
      return ` (${days === 1 ? "hôm trước" : "kỳ trước"} ${fmt(b)} · ${p >= 0 ? "▲" : "▼"}${Math.abs(p)}%)`;
    };

    const L = [`📊 <b>${esc(heading)}</b>`];
    if (!cur.readers && !k.chap && !k.home) {
      L.push("", "Chưa có lượt đọc nào trong khoảng này.");
    } else {
      const chap = k.chap || 0, done = k.done || 0;
      L.push(
        "",
        `👤 Người đọc: <b>${fmt(cur.readers)}</b>${delta(cur.readers, prev.readers)}`,
        `📄 Lượt đọc chương: <b>${fmt(chap)}</b>${delta(chap, prev.byKind.chap || 0)}`,
        `✅ Đọc hết chương: ${fmt(done)}${chap ? ` (${Math.round(done / chap * 100)}%)` : ""}`,
        `🏠 Vào thư viện: ${fmt(k.home)} · 📖 Mở sách: ${fmt(k.open)}`,
        `⬇️ Tải EPUB: ${fmt(k.epub)} · PDF: ${fmt(k.pdf)} · 🔗 Chia sẻ: ${fmt(k.share)}`,
      );
      if (cur.books.length) {
        L.push("", "<b>Sách được đọc nhiều</b>");
        cur.books.forEach((b, i) => L.push(
          `${i + 1}. ${esc(b.title)}: ${fmt(b.readers)} người · ${fmt(b.chap)} lượt chương` + (b.dl ? ` · ${fmt(b.dl)} lượt tải` : "")));
      }
      if (cur.chapters.length) {
        L.push("", "<b>Chương nổi bật</b>");
        cur.chapters.forEach((c, i) => L.push(
          `${i + 1}. ${esc(c.ctitle)} <i>(${esc(c.btitle)})</i>: ${fmt(c.views)} lượt` + (c.done ? `, ${fmt(c.done)} đọc hết` : "")));
      }
      if (cur.countries.length) L.push("", "🌍 " + cur.countries.map((r) => `${esc(r.val)} ${fmt(r.n)}`).join(" · "));
      if (cur.refs.length) L.push("↪️ Nguồn: " + cur.refs.map((r) => `${esc(r.val)} ${fmt(r.n)}`).join(" · "));
    }
    if (cur.firstDay) L.push("", `<i>Tổng từ ${dmy(cur.firstDay)}: ${fmt(cur.totalChap)} lượt đọc chương.</i>`);
    return L.join("\n").slice(0, 4000);
  }

  dailyReport(today) {
    const y = addDays(today, -1);
    const parts = [this.report(y, y, `Tủ sách · ${weekday(y)} ${dmy(y)}`)];
    if (weekday(today) === "Thứ Hai") {
      const f = addDays(today, -7);
      parts.push(this.report(f, y, `Tủ sách · tuần ${dm(f)} – ${dm(y)}`));
    }
    if (today.endsWith("-01")) {
      const f = addDays(today, -1).slice(0, 8) + "01";
      parts.push(this.report(f, y, `Tủ sách · tháng ${y.slice(5, 7)}/${y.slice(0, 4)}`));
    }
    this.prune(today);
    return parts;
  }

  commandReport(cmd, today) {
    const y = addDays(today, -1);
    switch (cmd) {
      case "/homnay": return this.report(today, today, `Tủ sách · hôm nay ${dmy(today)} (tới giờ)`);
      case "/homqua": return this.report(y, y, `Tủ sách · ${weekday(y)} ${dmy(y)}`);
      case "/tuan":   return this.report(addDays(today, -6), today, `Tủ sách · 7 ngày ${dm(addDays(today, -6))} – ${dm(today)}`);
      case "/thang":  return this.report(addDays(today, -29), today, `Tủ sách · 30 ngày ${dm(addDays(today, -29))} – ${dm(today)}`);
      default:
        return "📊 Lệnh thống kê Tủ sách:\n/homnay: hôm nay tới giờ\n/homqua: ngày hôm qua\n/tuan: 7 ngày gần nhất\n/thang: 30 ngày gần nhất\n\nBáo cáo tự động gửi lúc 8:00 mỗi sáng.";
    }
  }
}

/* ------------------------------------------------------------------ */
/* Phần chạy trong Worker                                              */
/* ------------------------------------------------------------------ */
const stub = (env) => env.STATS.get(env.STATS.idFromName("main"));

const hitLog = new Map(); // chống spam: tối đa 120 sự kiện/phút/IP trong mỗi isolate
function tooMany(ip) {
  const now = Date.now();
  const list = (hitLog.get(ip) || []).filter((t) => now - t < 60_000);
  list.push(now);
  hitLog.set(ip, list);
  if (hitLog.size > 5000) hitLog.clear();
  return list.length > 120;
}

export async function handleHit(request, env) {
  if (request.method !== "POST") return new Response(null, { status: 405 });
  if (!env.STATS) return new Response(null, { status: 204 });
  const ua = request.headers.get("user-agent") || "";
  if (!ua || BOT_UA.test(ua)) return new Response(null, { status: 204 });
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  if (tooMany(ip)) return new Response(null, { status: 204 });

  let b;
  try { b = JSON.parse(await request.text()); } catch { return new Response(null, { status: 400 }); }
  const ev = {
    k: clip(b.k, 10),
    v: clip(b.v, 32),
    b: clip(b.b, 80),
    c: clip(b.c, 100),
    bt: clip(b.bt, 150),
    ct: clip(b.ct, 200),
    r: clip(b.r, 60).toLowerCase(),
  };
  if (!KINDS.has(ev.k) || !/^[a-z0-9]{6,32}$/i.test(ev.v)) return new Response(null, { status: 400 });
  if (ev.b && !/^[a-z0-9][a-z0-9-]*$/i.test(ev.b)) return new Response(null, { status: 400 });
  if (ev.r && !/^[a-z0-9.-]+$/.test(ev.r)) ev.r = "";
  if (ev.k !== "chap" && ev.k !== "done") { ev.c = ""; ev.ct = ""; }

  const country = (request.cf && request.cf.country) || "";
  await stub(env).record(ev, vnDay(), country, new URL(request.url).origin);
  return new Response(null, { status: 204 });
}

async function sendTelegram(env, text, chatId = env.TELEGRAM_CHAT_ID) {
  if (!env.TELEGRAM_BOT_TOKEN || !chatId) { console.log("[stats] chưa cấu hình Telegram:\n" + text); return false; }
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true }),
  });
  if (!r.ok) console.log("[stats] Telegram lỗi", r.status, await r.text());
  return r.ok;
}

async function webhookSecret(env) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("tshl-stats:" + env.TELEGRAM_BOT_TOKEN));
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, "0")).join("").slice(0, 48);
}

// Bật webhook để bot nhận lệnh /homnay… (chạy lại nhiều lần cũng không sao).
async function ensureWebhook(env, origin) {
  if (!env.TELEGRAM_BOT_TOKEN || !origin) return false;
  const s = stub(env);
  const want = origin + "/api/tg";
  if ((await s.getKV("webhook")) === want) return true;
  const api = (m, body) => fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${m}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}),
  });
  const r = await api("setWebhook", { url: want, secret_token: await webhookSecret(env), allowed_updates: ["message"] });
  if (!r.ok) { console.log("[stats] setWebhook lỗi", r.status, await r.text()); return false; }
  await api("setMyCommands", { commands: [
    { command: "homnay", description: "Thống kê hôm nay tới giờ" },
    { command: "homqua", description: "Thống kê ngày hôm qua" },
    { command: "tuan", description: "7 ngày gần nhất" },
    { command: "thang", description: "30 ngày gần nhất" },
  ] });
  await s.setKV("webhook", want);
  return true;
}

export async function handleTelegram(request, env) {
  if (request.method !== "POST" || !env.TELEGRAM_BOT_TOKEN) return new Response(null, { status: 404 });
  if (request.headers.get("x-telegram-bot-api-secret-token") !== (await webhookSecret(env)))
    return new Response(null, { status: 403 });
  let u; try { u = await request.json(); } catch { return new Response("ok"); }
  const m = u.message;
  // Chỉ trả lời chủ site; người lạ nhắn bot thì im lặng.
  if (!m || !m.text || String(m.chat && m.chat.id) !== String(env.TELEGRAM_CHAT_ID)) return new Response("ok");
  const cmd = m.text.trim().split(/[\s@]/)[0].toLowerCase();
  const text = await stub(env).commandReport(cmd, vnDay());
  await sendTelegram(env, text, m.chat.id);
  return new Response("ok");
}

export async function handleStatsTest(request, env, url) {
  if (!env.TELEGRAM_CHAT_ID || url.searchParams.get("key") !== String(env.TELEGRAM_CHAT_ID))
    return json({ ok: false, error: "forbidden" }, 403);
  const hook = await ensureWebhook(env, url.origin);
  const ok = await sendTelegram(env, await stub(env).commandReport("/homnay", vnDay()));
  return json({ ok, telegram_commands: hook });
}

export async function scheduledReport(env) {
  if (!env.STATS) return;
  const origin = env.SITE_ORIGIN || (await stub(env).getKV("origin"));
  if (origin) await ensureWebhook(env, origin).catch(() => {});
  for (const text of await stub(env).dailyReport(vnDay())) await sendTelegram(env, text);
}
