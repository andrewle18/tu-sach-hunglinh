/* Đếm lượt đọc ẩn danh: không cookie, không lưu IP. Gửi về /api/hit để Worker cộng dồn
   và báo cáo qua Telegram mỗi sáng.
   Không muốn máy mình bị đếm: mở site một lần với ?khongdem=1 (bật lại: ?khongdem=0). */
(function () {
  function get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function set(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }

  var qs = new URLSearchParams(location.search);
  if (qs.get("khongdem") === "1") set("tshl_nostat", "1");
  if (qs.get("khongdem") === "0") { try { localStorage.removeItem("tshl_nostat"); } catch (e) {} }
  if (get("tshl_nostat") === "1" || navigator.webdriver) return;

  var vid = get("tshl_vid");
  if (!vid) {
    vid = (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2) + Date.now()).replace(/-/g, "").slice(0, 20);
    set("tshl_vid", vid);
  }

  // Nguồn: chỉ lấy tên miền trang giới thiệu (Facebook, Google, Zalo…), bỏ qua chính site.
  var ref = "";
  try { var r = new URL(document.referrer); if (r.host !== location.host) ref = r.host.replace(/^www\./, ""); } catch (e) {}

  function send(ev) {
    ev.v = vid;
    if (ref) { ev.r = ref; ref = ""; } // chỉ gắn nguồn cho sự kiện đầu tiên của trang
    var body = JSON.stringify(ev);
    try {
      if (navigator.sendBeacon && navigator.sendBeacon("/api/hit", new Blob([body], { type: "application/json" }))) return;
    } catch (e) {}
    try { fetch("/api/hit", { method: "POST", body: body, headers: { "content-type": "application/json" }, keepalive: true }); } catch (e) {}
  }
  window.tshlStat = send;

  var sent = {};
  function once(key, ev) { if (sent[key]) return; sent[key] = 1; send(ev); }

  // Trang chủ / thư viện
  if (!/read\.html$/.test(location.pathname)) once("home", { k: "home" });

  // Trình đọc báo mỗi lần chuyển chương (reader.js phát sự kiện này)
  window.addEventListener("tshl:chapter", function (e) {
    var d = e.detail || {};
    once("open:" + d.book, { k: "open", b: d.book, bt: d.bookTitle });
    once("chap:" + d.book + ":" + d.ch, { k: "chap", b: d.book, c: d.ch, ct: d.title, bt: d.bookTitle });
  });
  // …và khi đọc tới cuối chương
  window.addEventListener("tshl:chapterdone", function (e) {
    var d = e.detail || {};
    once("done:" + d.book + ":" + d.ch, { k: "done", b: d.book, c: d.ch, ct: d.title, bt: d.bookTitle });
  });

  // Tải EPUB/PDF và bấm chia sẻ
  document.addEventListener("click", function (e) {
    var a = e.target.closest && e.target.closest("a[download]");
    if (a) {
      var href = a.getAttribute("href") || "";
      var m = href.match(/books\/([^\/]+)\//), ext = (href.match(/\.(epub|pdf)(\?|$)/i) || [])[1];
      if (m && ext) send({ k: ext.toLowerCase(), b: decodeURIComponent(m[1]) });
      return;
    }
    var s = e.target.closest && e.target.closest("[data-share],#shareBtn");
    if (s) send({ k: "share", b: s.getAttribute("data-share") || qs.get("book") || "" });
  }, true);
})();
