/* サッカー分析AI — サービスワーカー(v77・2026年9月1日・集客④PWA)
 * ----------------------------------------------------------------------------
 * 方針(劣化禁止):
 *   ・ネットワーク優先。常に最新のindex.htmlを届け、オフライン時だけキャッシュで代替。
 *     (キャッシュ優先にすると、更新のたびに古い画面が残る事故が起きるため採用しない)
 *   ・/api/ へのリクエストは一切触らない(鮮度・予算計測・レート制限をそのまま保つ)。
 *   ・POST等のGET以外・別オリジンも触らない。
 */
const CACHE_NAME = "soccer-ai-shell-v1052"; // v108: 重みの学習の新しい手続きの名前「新しい材料を1つ足す」の訳(英語・中国語・スペイン語)を画面に足したので版を進めた(v106 は 1051)。v106: 見出しを「自信のある予想(ランク S・A・B)の的中率」と「全試合の的中率」を横に並べる形にして画面を更新したので版を進めた(v105 は 1050・v103.1 は 1049・v103 は 1048・v104.7 は 1047・v104.6 は 1046・v104.4 は 1044)
// v104.4: 言語パック(英語・中国語・スペイン語の訳。/i18n.<言語>.json)も控えに取る。
//   舞台裏の文の訳はパックに入っているので、オフラインで開いたときにも訳が出るようにする(日本語の画面では読み込まれない)。
const PACK_RE = /^\/i18n\.(en|zh|es)\.json$/;
const SHELL = ["/", "/manifest.webmanifest", "/icon-192.png", "/icon-512.png"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL))
      .catch(() => { /* 事前キャッシュ失敗でもSW自体は動かす(次のfetchで再取得される) */ })
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  let url;
  try { url = new URL(req.url); } catch (e) { return; }
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/")) return; // APIはSWを素通し

  event.respondWith((async () => {
    try {
      const fresh = await fetch(req);
      // キャッシュするのはアプリの殻(シェル)だけ。試合ページ等はサーバー側の
      // キャッシュ制御に任せる(端末に古いページを残さない)。
      const isPack = PACK_RE.test(url.pathname);
      // v104.4: 言語パックがサーバーから正常に返らなかったとき(回数制限の 429・再起動中の 5xx)は、控えがあればそれを使う
      //   (訳が出ないより、前に受け取ったパックで訳すほうがよい。画面は間をおいて取り直すので、次に届いたときに控えも新しくなる)
      if (isPack && fresh && !fresh.ok) {
        const kept = await caches.match(url.pathname);
        if (kept) return kept;
      }
      if (fresh && fresh.ok && (url.pathname === "/" || SHELL.indexOf(url.pathname) !== -1 || isPack)) {
        const cache = await caches.open(CACHE_NAME);
        // v97: トップページは「/?from=x」のような検索文字列つきで開かれることが多い(流入計測)。
        //   そのままの URL で保存すると、オフライン時の代替(caches.match("/"))に一致しない。
        //   トップページはパス名「/」で保存する(他のシェル資産は従来どおり)。
        //   言語パックも「?v=版」つきで読み込むので、パス名で保存する(版が変わったら、新しい中身で上書きされる)。
        const putKey = (url.pathname === "/" || isPack) ? new Request(url.pathname) : req;
        cache.put(putKey, fresh.clone()).catch(() => {});
      }
      return fresh;
    } catch (err) {
      const cached = await caches.match(req);
      if (cached) return cached;
      if (PACK_RE.test(url.pathname)) {
        const pack = await caches.match(url.pathname); // 版の指定(?v=)が違っても、控えがあればそれを使う
        if (pack) return pack;
      }
      if (req.mode === "navigate") {
        const home = await caches.match("/");
        if (home) return home;
      }
      throw err;
    }
  })());
});
