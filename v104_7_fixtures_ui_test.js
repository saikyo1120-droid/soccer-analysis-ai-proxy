"use strict";
/**
 * v104.7(2026年12月8日)・試合の一覧(リーグごとの箱・絞り込み・検索)の検証
 * ----------------------------------------------------------------------------
 * 利用者の依頼:「試合の絞り込みと検索をわかりやすくできるようにしてほしいです。それとリーグごとにわかりやすいように分けて欲しい」
 * 変えたこと:
 *   ・一覧を、リーグごとの箱にした(1つのリーグは1か所。主なリーグ = AIが学習しているリーグ が上、そのほかが下。押すと開く/閉じる)
 *   ・絞り込みを、押すだけのボタンにした(すべて / 試合中 / これから / 終了 / 延期・中止など と「AIの予想あり」)
 *   ・検索を、何で探せるかが分かる形にし、当て方を広げた(日本語のクラブ名・ひらがな・表記のゆれ・アクセント記号)
 *   ・サーバー: 主なリーグの試合・AIが追跡しているクラブの試合は、表示の上限(80)で消えないように先に残す。
 *     一覧に、リーグの情報(learned / leagueRank / leagueJa)と、日本語のクラブ名(homeJa / awayJa)を添える
 * このテストは、ブラウザを使わずに次を確かめる。
 *   A. サーバー: 表示する試合の選び方(これまでの呼び方は、これまでと同じ結果)・リーグの順番と日本語名・クラブの照合(番号だけで引く)・
 *      一覧の応答の形(提供元の API を作り物に差し替えて、入口から通す)・同じ時刻に重なった取得を1回にまとめること
 *   B. 画面: リーグごとの箱(まとめ方・並び順・見出しの形・日本語と日本語以外の表記)
 *   C. 画面: 検索の当て方(当たるべきものに当たる・当たってはいけないものに当たらない)と、絞り込みの条件
 *   D. 画面の作り(欄・ボタン・訳・サービスワーカーの版・つなぎ込み)
 *   E. 開いたリーグを端末に覚える所(覚えられない端末・壊れた値でも落ちない)
 * ボタンを押したときの動き(開け閉め・数・絞り込みの組み合わせ)は、実ブラウザの検査で確かめている(README 第92回)。
 * 実行: node v104_7_fixtures_ui_test.js
 */
const assert = require("assert");
const path = require("path");
const fs = require("fs");
const S = process.env.SERVER_DIR || __dirname;
const findUp = (name) => (fs.existsSync(path.join(S, name)) ? path.join(S, name) : path.join(S, "..", name));
const HTML = fs.readFileSync(findUp("index.html"), "utf8");
const SERVER_SRC = fs.readFileSync(path.join(S, "server.js"), "utf8");

let pass = 0, fail = 0;
const t = async (name, fn) => { try { await fn(); pass++; console.log("  ✓ " + name); } catch (e) { fail++; console.log("  ✗ " + name + " — " + (e && e.stack ? e.stack.split("\n").slice(0, 4).join(" | ") : e)); } };

/** index.html の中の、いちばん大きいスクリプト(画面の本体) */
const MAIN_SRC = (() => {
  const re = /<script(?![^>]*\bsrc=)([^>]*)>([\s\S]*?)<\/script>/g; let m, best = "";
  while ((m = re.exec(HTML))) { if (/application\/(ld\+)?json/.test(m[1])) continue; if (m[2].length > best.length) best = m[2]; }
  return best;
})();

// ---- 画面の本体を、にせの画面(document・window・localStorage)の上で動かす ----
function makeEl(id) {
  return {
    id, innerHTML: "", textContent: "", value: "", hidden: false, style: {}, children: [], dataset: {},
    addEventListener() {}, querySelectorAll() { return []; }, querySelector() { return null; }, closest() { return null; },
    setAttribute() {}, getAttribute() { return null; }, removeAttribute() {}, appendChild() {}, focus() {}, blur() {},
    classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } },
    scrollTop: 0, scrollHeight: 0, scrollIntoView() {}, getBoundingClientRect() { return { top: 0, left: 0, width: 0, height: 0 }; },
  };
}
const documentStub = {
  getElementById(id) { return makeEl(id); }, documentElement: makeEl("html"), body: makeEl("body"),
  querySelectorAll() { return []; }, querySelector() { return makeEl("stub"); }, addEventListener() {}, createElement() { return makeEl("new"); },
};
const windowStub = { navigator: { clipboard: { writeText: async () => {} } }, scrollTo() {}, addEventListener() {}, appLang: "ja" };
/** 端末の保存先のにせもの。mode: "ok"(ふつう)/ "throw"(読み書きで例外 = 保存を止めているブラウザ) */
const store = { mode: "ok", data: new Map(), writes: 0 };
const localStorageStub = {
  getItem(k) { if (store.mode === "throw") throw new Error("denied"); return store.data.has(k) ? store.data.get(k) : null; },
  setItem(k, v) { if (store.mode === "throw") throw new Error("denied"); store.writes++; store.data.set(k, String(v)); },
  removeItem(k) { if (store.mode === "throw") throw new Error("denied"); store.data.delete(k); },
};
const EXPORTS = ["classifyFixtureStatus", "fixtureCountryKey", "fixtureCountryJa", "fixtureCountrySortKey", "fixtureCountryLabel", "fixtureLeagueLabel", "fixtureLeagueKey",
  "groupFixturesByLeague", "fixtureLeagueSectionHtml", "fixturesByLeagueHtml", "fixtureRowHtml", "fixtureSearchFold", "fixtureSearchJaKey", "fixtureSearchHasWord", "fixtureClubJa",
  "fixtureMatchesQuery", "filterFixturesByQuery", "fixturePassesFilters", "fixtureHasAiPrediction", "fxFiltersActive", "fxReadOpen", "fxWriteOpen", "renderFixturesListInto",
  "applyFixtureFilters", "fixturesShowAiPredicted", "fxUi", "fxView", "predsByFixtureId", "FIXTURE_COUNTRY_JA", "FIXTURE_COUNTRY_YOMI", "FIXTURE_SEARCH_ALIASES", "FIXTURE_OPEN_KEY"];
const P = new Function("document", "window", "navigator", "fetch", "localStorage",
  MAIN_SRC + `\nreturn { ${EXPORTS.join(", ")}, __setFixtures(a) { lastFixturesToday = a; } };`)(
  documentStub, windowStub, windowStub.navigator, async () => { throw new Error("no network"); }, localStorageStub);
const setLang = (l) => { windowStub.appLang = l; };

process.env.PORT = "0"; // server.js は読み込むと待ち受けを始める。空いている番号を選ばせる(ほかの検査・手元のサーバーとぶつからない)
const srv = require(path.join(S, "server.js"));
const H = srv.__v1047ForTest;
const backfill = require(path.join(S, "learning", "historicalBackfill.js"));

const LOGO = (id) => "https://media.api-sports.io/football/leagues/" + id + ".png";
/** 試合を1つ作る */
let seq = 1000;
function fx(o) {
  const id = o.id || ++seq;
  return { id, date: o.date || "2026-12-08T10:00:00+00:00", status: o.status || "NS", venue: null,
    league: o.league === undefined ? "Premier League" : o.league, leagueId: o.leagueId === undefined ? 39 : o.leagueId, leagueLogo: o.leagueLogo === undefined ? null : o.leagueLogo,
    country: o.country === undefined ? "England" : o.country,
    ...(o.noFlags ? {} : { learned: !!o.learned, leagueRank: o.leagueRank === undefined ? null : o.leagueRank, leagueJa: o.leagueJa || null, tracked: !!o.tracked }),
    home: { id: o.homeId || 1, name: o.home || "Home FC", logo: null, winner: null },
    away: { id: o.awayId || 2, name: o.away || "Away FC", logo: null, winner: null },
    homeJa: o.homeJa || null, awayJa: o.awayJa || null,
    score: o.score || null };
}
const names = (list) => list.map((f) => f.home.name);
const KANA = /[ぁ-んァ-ヶ]/;

(async () => {
console.log("A. サーバー: 表示する試合の選び方・リーグの情報・クラブの照合");
const mk = (n, status, extra, startHour) => Array.from({ length: n }, (_, i) => ({ id: ++seq, status, date: new Date(Date.UTC(2026, 11, 8, startHour || 0, i)).toISOString(), ...extra }));
await t("A1 これまでの呼び方(主な試合の指定なし)は、これまでと同じ結果: 試合中・これからを先に、余った枠に終了済みを新しい順に。返す項目も同じ", () => {
  const list = [...mk(50, "FT", {}, 1), ...mk(40, "NS", {}, 12), ...mk(10, "1H", {}, 8)];
  const r = srv.prioritizeFixturesForDisplay(list, 80);
  assert.deepStrictEqual(Object.keys(r).sort(), ["fixtures", "omittedCount", "omittedUnfinishedCount", "totalToday"]);
  assert.strictEqual(r.fixtures.length, 80); assert.strictEqual(r.totalToday, 100); assert.strictEqual(r.omittedCount, 20); assert.strictEqual(r.omittedUnfinishedCount, 0);
  assert.strictEqual(r.fixtures.filter((f) => f.status === "1H").length, 10); assert.strictEqual(r.fixtures.filter((f) => f.status === "NS").length, 40);
  const fin = r.fixtures.filter((f) => f.status === "FT"); assert.strictEqual(fin.length, 30);
  assert.ok(fin.every((f) => new Date(f.date).getUTCMinutes() >= 20), "終了済みは、新しい(遅い)30件を残す");
  for (let i = 1; i < r.fixtures.length; i++) assert.ok(new Date(r.fixtures[i - 1].date) <= new Date(r.fixtures[i].date), "時刻の順");
  // 未終了だけで上限を超える日: 切った数を返す
  const r2 = srv.prioritizeFixturesForDisplay(mk(120, "NS", {}, 3), 80);
  assert.strictEqual(r2.fixtures.length, 80); assert.strictEqual(r2.omittedUnfinishedCount, 40);
  assert.deepStrictEqual(srv.prioritizeFixturesForDisplay(null, 80), { fixtures: [], totalToday: 0, omittedCount: 0, omittedUnfinishedCount: 0 });
});
await t("A2 主な試合(学習しているリーグ・追跡しているクラブ)は、状態によらず先に残す。本番で起きていた形: そのほかの試合が多い日でも、主なリーグの終了済みが消えない", () => {
  // そのほかのリーグの未終了が 120・主なリーグは終了済みが 30(これまでの決まりだと、主なリーグの 30 が全部消える)
  const main = mk(30, "FT", { learned: true }, 1), others = mk(120, "NS", { learned: false }, 12);
  const old = srv.prioritizeFixturesForDisplay([...main, ...others], 80);
  assert.strictEqual(old.fixtures.filter((f) => f.learned).length, 0, "この検査の前提: これまでの決まりでは、主なリーグの試合が残らない");
  const r = srv.prioritizeFixturesForDisplay([...main, ...others], 80, { isPriority: (f) => f.learned === true || f.tracked === true });
  assert.strictEqual(r.fixtures.filter((f) => f.learned).length, 30, "主なリーグの 30 試合は全部残る");
  assert.strictEqual(r.fixtures.filter((f) => !f.learned).length, 50, "そのほかは 80 − 30 = 50");
  assert.strictEqual(r.priorityCount, 30); assert.strictEqual(r.omittedPriorityCount, 0);
  assert.strictEqual(r.totalToday, 150); assert.strictEqual(r.omittedCount, 70); assert.strictEqual(r.omittedUnfinishedCount, 70);
  for (let i = 1; i < r.fixtures.length; i++) assert.ok(new Date(r.fixtures[i - 1].date) <= new Date(r.fixtures[i].date), "時刻の順");
  // 追跡しているクラブの試合(学習していないリーグ)も、主な試合
  const tr = mk(5, "FT", { learned: false, tracked: true }, 2);
  const r3 = srv.prioritizeFixturesForDisplay([...tr, ...others], 80, { isPriority: (f) => f.learned === true || f.tracked === true });
  assert.strictEqual(r3.fixtures.filter((f) => f.tracked).length, 5); assert.strictEqual(r3.priorityCount, 5);
});
await t("A3 主な試合が多い日: そのほかの試合にも最低 20 の枠を残す。主な試合は 150 まで(超えたぶんは、数を正直に返す)", () => {
  const isPriority = (f) => f.learned === true;
  const r = srv.prioritizeFixturesForDisplay([...mk(100, "NS", { learned: true }, 3), ...mk(60, "NS", { learned: false }, 12)], 80, { isPriority });
  assert.strictEqual(r.fixtures.filter((f) => f.learned).length, 100); assert.strictEqual(r.fixtures.filter((f) => !f.learned).length, 20);
  assert.strictEqual(r.omittedCount, 40); assert.strictEqual(r.omittedPriorityCount, 0);
  const big = srv.prioritizeFixturesForDisplay([...mk(170, "NS", { learned: true }, 0), ...mk(60, "FT", { learned: true }, 6), ...mk(30, "NS", { learned: false }, 12)], 80, { isPriority });
  assert.strictEqual(big.priorityCount, 150); assert.strictEqual(big.omittedPriorityCount, 80);
  assert.strictEqual(big.fixtures.length, 170); assert.strictEqual(big.omittedUnfinishedCount, 20 + 10);
  assert.strictEqual(H.FIXTURES_DISPLAY_CAP, 80); assert.strictEqual(H.FIXTURES_PRIORITY_CAP, 150); assert.strictEqual(H.FIXTURES_MIN_OTHERS, 20);
});
await t("A4 主な試合かどうかの判定が例外を投げても、一覧は作れる(その試合は、そのほか として扱う)", () => {
  const r = srv.prioritizeFixturesForDisplay(mk(10, "NS", {}, 3), 80, { isPriority: () => { throw new Error("x"); } });
  assert.strictEqual(r.fixtures.length, 10); assert.strictEqual(r.priorityCount, 0); assert.strictEqual(r.omittedPriorityCount, 0);
});
await t("A5 リーグの順番と日本語名: 5大リーグ → J1 → 欧州カップ → 残りは学習の一覧の順。学習していないリーグは載せない", () => {
  const m = H.buildFixtureLeagueInfo([{ id: 88, nameJa: "エールディヴィジ" }, { id: 2, nameJa: "UEFAチャンピオンズリーグ" }, { id: 39, nameJa: "プレミアリーグ" }, { id: 98, nameJa: "J1リーグ" }, { id: 94 }, { id: 140, nameJa: "ラ・リーガ" }]);
  assert.deepStrictEqual([...m.keys()], [39, 140, 98, 2, 88, 94]);
  assert.deepStrictEqual(m.get(39), { rank: 0, ja: "プレミアリーグ" }); assert.deepStrictEqual(m.get(94), { rank: 5, ja: null });
  assert.strictEqual(m.get(999), undefined);
  assert.strictEqual(H.buildFixtureLeagueInfo(null).size, 0); assert.strictEqual(H.buildFixtureLeagueInfo([null, { id: "39" }, {}]).size, 0);
  assert.deepStrictEqual(H.FIXTURE_LEAGUE_DISPLAY_HEAD, [39, 140, 78, 135, 61, 98, 2, 3, 848]);
});
await t("A6 実際の学習の一覧で: プレミアリーグが先頭・J1 は5大リーグの次・どのリーグにも日本語名がある・順番に重なりが無い", () => {
  const active = backfill.activeBackfillLeagues();
  assert.ok(Array.isArray(active) && active.length >= 15, "学習しているリーグ: " + (active && active.length));
  const m = H.buildFixtureLeagueInfo(active);
  assert.strictEqual(m.size, active.length);
  assert.strictEqual(m.get(39).rank, 0); assert.strictEqual(m.get(39).ja, "プレミアリーグ");
  if (m.has(98)) assert.ok([140, 78, 135, 61].every((id) => !m.has(id) || m.get(id).rank < m.get(98).rank), "J1 は5大リーグの次");
  const ranks = [...m.values()].map((v) => v.rank).sort((a, b) => a - b);
  assert.deepStrictEqual(ranks, ranks.map((_, i) => i));
  for (const [id, v] of m) assert.ok(typeof v.ja === "string" && /[ぁ-んァ-ヶ一-龥A-Za-z0-9]/.test(v.ja), "日本語名が無い: " + id);
});
await t("A7 クラブの照合は、番号だけで行う: 固定名簿のクラブ = 追跡している / あとから足したクラブ = 追跡していない。日本語名は、確かめられたクラブの、日本語の名前だけ", async () => {
  await H.loadTrackedTeamCheck(); // 照合表の読み込みを済ませる(この検査の環境では、保存先が無いので固定名簿だけ)
  const keep = H.clubIdByNameState.byId;
  try {
    H.clubIdByNameState.byId = new Map([
      [33, { teamId: 33, nameEn: "Manchester United", nameJa: "マンチェスター・ユナイテッド", dynamic: false }],
      [500, { teamId: 500, nameEn: "Dynamic FC", nameJa: "ダイナミックFC", dynamic: true }],
      [501, { teamId: 501, nameEn: "English Only", nameJa: "English Only", dynamic: true }],
      [502, { teamId: 502, nameEn: "Unverified FC", nameJa: "未確認FC", dynamic: true, unverified: true }],
      [503, { teamId: 503, nameEn: "No Ja", dynamic: false }],
    ]);
    const isTracked = await H.loadTrackedTeamCheck();
    assert.strictEqual(isTracked(33), true); assert.strictEqual(isTracked("33"), true);
    assert.strictEqual(isTracked(500), false, "あとから足したクラブは、追跡しているクラブに数えない");
    for (const bad of [null, undefined, "", true, false, "abc", NaN, 99999, {}, []]) assert.strictEqual(isTracked(bad), false, String(bad));
    const ja = H.clubJaNameLookup();
    assert.strictEqual(ja(33), "マンチェスター・ユナイテッド"); assert.strictEqual(ja("33"), "マンチェスター・ユナイテッド");
    assert.strictEqual(ja(500), "ダイナミックFC", "確かめられた動的クラブの日本語名は渡す");
    assert.strictEqual(ja(501), null, "日本語の文字が無い名前は、日本語名として渡さない");
    assert.strictEqual(ja(502), null, "番号がまだ確かめられていないクラブの名前は渡さない");
    assert.strictEqual(ja(503), null);
    for (const bad of [null, undefined, "", true, "abc", 99999]) assert.strictEqual(ja(bad), null, String(bad));
    H.clubIdByNameState.byId = null;
    assert.strictEqual(H.clubJaNameLookup()(33), null, "照合表が無ければ、どれも null(名前を作らない)");
  } finally { H.clubIdByNameState.byId = keep; }
});
await t("A8 サーバーのつなぎ込み: 一覧にリーグの情報と日本語のクラブ名を添える・主な試合を先に残す・数を返す。予想の一覧も、主な試合から先に探す", () => {
  assert.ok(SERVER_SRC.includes("learned: !!fxLg, leagueRank: fxLg ? fxLg.rank : null, leagueJa: fxLg ? fxLg.ja : null,"));
  assert.ok(SERVER_SRC.includes("tracked: isTrackedTeamId(f.teams && f.teams.home ? f.teams.home.id : null) || isTrackedTeamId(f.teams && f.teams.away ? f.teams.away.id : null),"));
  assert.ok(SERVER_SRC.includes("homeJa: clubJaOfId(f.teams.home.id), awayJa: clubJaOfId(f.teams.away.id),"));
  // home / away の中身(番号・名前・印・勝敗)は、これまでの形のまま(日本語名は、その外に添える)
  assert.ok(SERVER_SRC.includes("home: { id: f.teams.home.id ?? null, name: f.teams.home.name, logo: teamLogoOf(f.teams.home), winner: f.teams.home.winner }"));
  assert.ok(SERVER_SRC.includes("away: { id: f.teams.away.id ?? null, name: f.teams.away.name, logo: teamLogoOf(f.teams.away), winner: f.teams.away.winner }"));
  assert.ok(SERVER_SRC.includes("prioritizeFixturesForDisplay(mapped, FIXTURES_DISPLAY_CAP, { isPriority: (f) => f.learned === true || f.tracked === true })"));
  assert.ok(SERVER_SRC.includes("priorityCount: prioritized.priorityCount || 0,") && SERVER_SRC.includes("omittedPriorityCount: prioritized.omittedPriorityCount || 0,"));
  assert.ok(SERVER_SRC.includes("const target = [...fixtures.filter(isMainFixture), ...fixtures.filter((f) => !isMainFixture(f))].slice(0, FIXTURES_PRIORITY_CAP + FIXTURES_MIN_OTHERS);"));
  assert.ok(SERVER_SRC.includes("buildFixtureLeagueInfo(historicalBackfillLib.activeBackfillLeagues())"));
});

// ---- ここから下の2つは、提供元の API を作り物に差し替えて、一覧の入口(handleFixturesToday)から通す ----
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const apiFx = (id, leagueId, league, country, home, away, status, hour) => ({
  fixture: { id, date: new Date(Date.UTC(2026, 11, 8, hour, id % 60)).toISOString(), status: { short: status }, venue: { name: "Stadium " + id } },
  league: { id: leagueId, name: league, country, logo: "https://media.api-sports.io/football/leagues/" + leagueId + ".png" },
  teams: { home: { id: home[0], name: home[1], logo: "https://media.api-sports.io/football/teams/" + home[0] + ".png", winner: null }, away: { id: away[0], name: away[1], logo: "https://media.api-sports.io/football/teams/" + away[0] + ".png", winner: null } },
  goals: { home: status === "FT" ? 1 : null, away: status === "FT" ? 0 : null } });
const api = { calls: [], mode: "ok", delay: 40, list: [] };
srv.__setTestHooks({ callApiFootball: async (endpoint, params) => {
  const n = api.calls.push({ endpoint, params: { ...params } });
  await sleep(api.delay);
  if (api.mode === "limit-first" && n === 1) throw Object.assign(new Error("この端末の1日の上限です"), { code: "IP_DAILY_LIMIT" });
  if (api.mode === "fail") throw Object.assign(new Error("upstream"), { code: "UPSTREAM" });
  return { response: params && params.league ? api.list.filter((f) => String(f.league.id) === String(params.league)) : api.list };
} });
await t("A9 一覧の応答(入口から通す): 小さなリーグの「これから」が多い日でも、主なリーグの終了済みの試合が残る。リーグの情報・日本語名の項目・数が付く。home / away の形は、これまでのまま", async () => {
  api.list = [];
  for (let i = 0; i < 5; i++) api.list.push(apiFx(100 + i, 39, "Premier League", "England", [9100 + i, "PL Home " + i], [9200 + i, "PL Away " + i], "FT", 1));
  for (let i = 0; i < 120; i++) api.list.push(apiFx(1000 + i, 570 + (i % 6), "Minor League " + (i % 6), "Ghana", [20000 + i, "Minor Home " + i], [30000 + i, "Minor Away " + i], "NS", 12));
  api.calls.length = 0; api.mode = "ok"; srv.__clearCache();
  const r = await srv.handleFixturesToday(new URLSearchParams());
  assert.strictEqual(r.status, 200); assert.strictEqual(r.body.found, true, JSON.stringify(r.body).slice(0, 200));
  assert.strictEqual(r.body.totalToday, 125); assert.strictEqual(r.body.fixtures.length, 80); assert.strictEqual(r.body.omittedCount, 45); assert.strictEqual(r.body.omittedUnfinishedCount, 45);
  assert.strictEqual(r.body.priorityCount, 5); assert.strictEqual(r.body.omittedPriorityCount, 0);
  const pl = r.body.fixtures.filter((f) => f.leagueId === 39);
  assert.strictEqual(pl.length, 5, "主なリーグの終了済み 5試合が、全部残る");
  for (const f of pl) { assert.strictEqual(f.learned, true); assert.strictEqual(f.leagueRank, 0); assert.strictEqual(f.leagueJa, "プレミアリーグ"); assert.strictEqual(f.status, "FT"); }
  const minor = r.body.fixtures.find((f) => f.leagueId !== 39);
  assert.strictEqual(minor.learned, false); assert.strictEqual(minor.leagueRank, null); assert.strictEqual(minor.leagueJa, null); assert.strictEqual(minor.tracked, false);
  for (const f of r.body.fixtures) {
    assert.deepStrictEqual(Object.keys(f.home), ["id", "name", "logo", "winner"], "home の形が変わっている"); assert.deepStrictEqual(Object.keys(f.away), ["id", "name", "logo", "winner"]);
    assert.ok("homeJa" in f && "awayJa" in f && (f.homeJa === null || typeof f.homeJa === "string"));
    assert.strictEqual(typeof f.tracked, "boolean");
  }
  assert.strictEqual(pl[0].homeJa, null, "照合表に無いクラブ(作り物)の日本語名は null");
  // 2回目は控えから(提供元に問い合わせない)
  const r2 = await srv.handleFixturesToday(new URLSearchParams());
  assert.strictEqual(r2.body, r.body); assert.strictEqual(api.calls.length, 1);
});
await t("A10 同じ時刻に重なった取得は、提供元への問い合わせ1回にまとめる。絞り込み(?leagues=)が違えば別の取得。ある利用者だけの失敗は、ほかの人に渡さない", async () => {
  const F = H.fixturesTodayInFlight;
  api.calls.length = 0; api.mode = "ok"; srv.__clearCache();
  const [a, b, c] = await Promise.all([srv.handleFixturesToday(new URLSearchParams()), srv.handleFixturesToday(new URLSearchParams(), { jobCall: true }), srv.handleFixturesToday(new URLSearchParams(""))]);
  assert.strictEqual(api.calls.length, 1, "重なった3つの取得で、提供元への問い合わせは1回");
  assert.strictEqual(a.body.found, true); assert.strictEqual(b.body, a.body); assert.strictEqual(c.body, a.body);
  assert.strictEqual(F.size, 0, "走っている取得の控えが残っている");
  // 絞り込みが違えば、別の取得(まとめない)
  api.calls.length = 0; srv.__clearCache();
  const [p, q] = await Promise.all([srv.handleFixturesToday(new URLSearchParams()), srv.handleFixturesToday(new URLSearchParams({ leagues: "39" }))]);
  assert.strictEqual(api.calls.length, 2); assert.strictEqual(p.body.fixtures.length, 80); assert.strictEqual(q.body.fixtures.length, 5);
  assert.notStrictEqual(H.fixturesTodayCacheKey(new URLSearchParams()), H.fixturesTodayCacheKey(new URLSearchParams({ leagues: "39" })));
  assert.strictEqual(H.fixturesTodayCacheKey(new URLSearchParams({ leagues: " 39 ,abc,1234567,61" })), H.fixturesTodayCacheKey(new URLSearchParams({ leagues: "39,61" })), "数字でないもの・長すぎる番号は、鍵に入れない(もとの処理と同じ)");
  assert.strictEqual(H.fixturesTodayCacheKey(null), H.fixturesTodayCacheKey(new URLSearchParams()));
  // 先の取得が「その利用者だけの上限」で失敗した: あとから来た人は、その失敗を受け取らず、自分の分として取りに行く
  api.calls.length = 0; api.mode = "limit-first"; srv.__clearCache();
  const [x, y] = await Promise.all([srv.handleFixturesToday(new URLSearchParams()), srv.handleFixturesToday(new URLSearchParams())]);
  assert.strictEqual(x.body.found, false); assert.strictEqual(x.body.reason, "IP_DAILY_LIMIT");
  assert.strictEqual(y.body.found, true, "ほかの人の上限の失敗を受け取っている"); assert.strictEqual(api.calls.length, 2); assert.strictEqual(F.size, 0);
  // 提供元そのものの失敗: 重なった2つとも失敗を返す(失敗は5分のあいだ控えに入るので、問い合わせは1回)
  api.calls.length = 0; api.mode = "fail"; srv.__clearCache();
  const [u, v] = await Promise.all([srv.handleFixturesToday(new URLSearchParams()), srv.handleFixturesToday(new URLSearchParams())]);
  assert.strictEqual(u.body.found, false); assert.strictEqual(v.body.found, false); assert.strictEqual(api.calls.length, 1); assert.strictEqual(F.size, 0);
  api.mode = "ok"; srv.__clearCache();
  // もとの処理の中身は変えていない(名前だけ)。日本時間の日付で取りに行く
  const i = SERVER_SRC.indexOf("async function handleFixturesTodayUncached(query, opts) {");
  assert.ok(i > 0 && SERVER_SRC.slice(i, i + 3000).includes("const today = appDateKey();"));
});

console.log("B. 画面: リーグごとの箱");
await t("B1 国名の日本語: 提供元の書き方(空白・ハイフン・アクセント記号)のゆれを吸収する。表に無い国は null(名前を作らない)", () => {
  setLang("ja");
  const cases = { England: "イングランド", "South-Korea": "韓国", "Saudi-Arabia": "サウジアラビア", "Türkiye": "トルコ", Turkey: "トルコ", "Czech-Republic": "チェコ", "Costa-Rica": "コスタリカ",
    USA: "アメリカ", World: "国際大会", Japan: "日本", "Bosnia": "ボスニア・ヘルツェゴビナ", "Northern-Ireland": "北アイルランド", " england ": "イングランド" };
  for (const [en, ja] of Object.entries(cases)) assert.strictEqual(P.fixtureCountryJa(en), ja, en);
  for (const bad of [null, undefined, "", "Atlantis", 123, "<b>"]) assert.strictEqual(P.fixtureCountryJa(bad), null, String(bad));
  assert.strictEqual(P.fixtureCountryJa("constructor"), null, "表の持ち主の項目(constructor など)を国名と取り違えない");
  const keys = Object.keys(P.FIXTURE_COUNTRY_JA);
  assert.ok(keys.length >= 180, "国名の数: " + keys.length);
  for (const k of keys) { assert.ok(/^[a-z0-9]+$/.test(k), "引くときの形になっていない: " + k); assert.ok(/[ぁ-んァ-ヶ一-龥]/.test(P.FIXTURE_COUNTRY_JA[k]), k); }
  // 漢字の国名は、すべて読みを持っている(五十音順に並べるため)
  const kanji = [...new Set(Object.values(P.FIXTURE_COUNTRY_JA))].filter((v) => /^[一-龥]/.test(v));
  for (const v of kanji) assert.ok(/^[ァ-ヶー]+$/.test(P.FIXTURE_COUNTRY_YOMI[v] || ""), "読みが無い: " + v);
});
const SAMPLE = () => [
  fx({ home: "T1", league: "Thai League 1", leagueId: 296, country: "Thailand" }),
  fx({ home: "G1", league: "Regionalliga", leagueId: 85, country: "Germany" }),
  fx({ home: "E2", league: "Premier League", leagueId: 39, country: "England", learned: true, leagueRank: 0, leagueJa: "プレミアリーグ", status: "FT", date: "2026-12-08T03:00:00+00:00" }),
  fx({ home: "C1", league: "Super League", leagueId: 169, country: "China" }),
  fx({ home: "W1", league: "Friendlies Clubs", leagueId: 667, country: "World" }),
  fx({ home: "S1", league: "La Liga", leagueId: 140, country: "Spain", learned: true, leagueRank: 1, leagueJa: "ラ・リーガ" }),
  fx({ home: "J1", league: "Emperor Cup", leagueId: 102, country: "Japan" }),
  fx({ home: "A1", league: "Ligue 1", leagueId: 186, country: "Algeria" }),
  fx({ home: "E1", league: "Premier League", leagueId: 39, country: "England", learned: true, leagueRank: 0, leagueJa: "プレミアリーグ", status: "1H", date: "2026-12-08T09:00:00+00:00" }),
  fx({ home: "E3", league: "Premier League", leagueId: 39, country: "England", learned: true, leagueRank: 0, leagueJa: "プレミアリーグ", status: "NS", date: "2026-12-08T12:00:00+00:00" }),
  fx({ home: "E4", league: "Premier League", leagueId: 39, country: "England", learned: true, leagueRank: 0, leagueJa: "プレミアリーグ", status: "PST", date: "2026-12-08T05:00:00+00:00" }),
  fx({ home: "E5", league: "Premier League", leagueId: 39, country: "England", learned: true, leagueRank: 0, leagueJa: "プレミアリーグ", status: "NS", date: "2026-12-08T11:00:00+00:00" }),
  fx({ home: "U1", league: "Premier League", leagueId: 333, country: "Ukraine" }),
];
await t("B2 リーグごとにまとめる: 1つのリーグは1か所。主なリーグが先(サーバーの順番)。そのほかは、日本 → 国際大会 → 国名の五十音順(漢字の国名は読みで)", () => {
  setLang("ja");
  const g = P.groupFixturesByLeague(SAMPLE());
  assert.strictEqual(g.length, 9, "リーグの数");
  assert.deepStrictEqual(g.map((x) => [x.main, x.league, x.country]), [
    [true, "Premier League", "England"], [true, "La Liga", "Spain"],
    [false, "Emperor Cup", "Japan"], [false, "Friendlies Clubs", "World"], [false, "Ligue 1", "Algeria"], [false, "Premier League", "Ukraine"],
    [false, "Thai League 1", "Thailand"], [false, "Super League", "China"], [false, "Regionalliga", "Germany"]]);
  // 名前が同じ「Premier League」でも、国(大会の番号)が違えば別の箱
  assert.strictEqual(g[0].key, "id:39"); assert.strictEqual(g[5].key, "id:333");
  // 箱の中: 試合中 → これから(早い順)→ 延期など → 終了
  assert.deepStrictEqual(names(g[0].fixtures), ["E1", "E5", "E3", "E4", "E2"]);
  assert.strictEqual(g[0].leagueJa, "プレミアリーグ"); assert.strictEqual(g[0].rank, 0);
  // 同じ国の中は、リーグ名の順。名前の中の数字は、数として並べる(本番の一覧にある形: Group 9 が Group 10 より先)
  const es = (n, id) => fx({ home: "X" + n, league: "Tercera División RFEF - Group " + n, leagueId: id, country: "Spain" });
  assert.deepStrictEqual(P.groupFixturesByLeague([es(10, 4410), es(9, 4409), es(18, 4418), es(2, 4402), fx({ home: "L", league: "Liga 2", leagueId: 275, country: "Indonesia" }), fx({ home: "L", league: "Liga 1", leagueId: 274, country: "Indonesia" })]).map((x) => x.league),
    ["Liga 1", "Liga 2", "Tercera División RFEF - Group 2", "Tercera División RFEF - Group 9", "Tercera División RFEF - Group 10", "Tercera División RFEF - Group 18"]);
  assert.deepStrictEqual(P.groupFixturesByLeague([]), []); assert.deepStrictEqual(P.groupFixturesByLeague(null), []);
  assert.deepStrictEqual(P.groupFixturesByLeague([null, undefined]), []);
});
await t("B3 日本語以外の画面: そのほかのリーグは、国際大会(World)→ 提供元の表記の順。リーグ名・国名は、提供元の表記のまま", () => {
  setLang("en");
  try {
    const g = P.groupFixturesByLeague(SAMPLE());
    assert.deepStrictEqual(g.map((x) => x.country), ["England", "Spain", "World", "Algeria", "China", "Germany", "Japan", "Thailand", "Ukraine"]);
    assert.strictEqual(P.fixtureLeagueLabel(g[0]), "Premier League"); assert.strictEqual(P.fixtureCountryLabel("England"), "England");
    const html = P.fixtureLeagueSectionHtml(g[0], 0);
    assert.ok(html.includes('<span class="fx-lg-name">Premier League</span> <span class="fixture-league-country">(England)</span>'), html.slice(0, 600));
    assert.ok(!/プレミアリーグ|イングランド/.test(html), "日本語以外の画面に、日本語のリーグ名・国名が出ている");
  } finally { setLang("ja"); }
  assert.strictEqual(P.fixtureLeagueLabel({ league: "Premier League", leagueJa: "プレミアリーグ" }), "プレミアリーグ");
  assert.strictEqual(P.fixtureLeagueLabel({ league: "Super Liga", leagueJa: null }), "Super Liga", "学習していないリーグは、提供元の表記のまま(名前を作らない)");
  assert.strictEqual(P.fixtureCountryLabel("England"), "イングランド"); assert.strictEqual(P.fixtureCountryLabel("Atlantis"), "Atlantis"); assert.strictEqual(P.fixtureCountryLabel(null), "");
});
await t("B4 リーグの箱の見出し: 押せるボタン(閉じた形)・リーグの印・名前・国・試合中の数・試合の数。中に、その試合の行が全部入る", () => {
  setLang("ja");
  const list = SAMPLE().filter((f) => f.leagueId === 39); list[0].leagueLogo = LOGO(39);
  const g = P.groupFixturesByLeague(list)[0];
  const html = P.fixtureLeagueSectionHtml(g, 7);
  assert.ok(html.includes('<section class="fixture-league-group fx-lg" data-lg="id:39">'), html.slice(0, 300));
  assert.ok(html.includes('<h3 class="fx-lg-h"><button type="button" class="fx-lg-btn" aria-expanded="false" aria-controls="fxLgBody-7">'));
  assert.ok(html.includes('<div class="fx-lg-body" id="fxLgBody-7" hidden>'));
  assert.ok(html.includes(`<img src="${LOGO(39)}"`), "リーグの印(提供元の画像)が無い");
  assert.ok(html.includes('<span class="fx-lg-name">プレミアリーグ</span> <span class="fixture-league-country">(イングランド)</span>'));
  assert.ok(html.includes('<span class="fx-lg-live"><span class="fx-dot" aria-hidden="true"></span><span>試合中</span> <b>1</b></span><span class="fx-lg-n">5試合</span>'), html.slice(0, 1200));
  assert.strictEqual(html.split('class="fixture-card"').length - 1, 5, "箱の中の行の数");
  for (const f of g.fixtures) assert.ok(html.includes(`data-fixture-card="${f.id}"`));
  // 試合中が無いリーグは、試合中の札を隠した形
  const quiet = P.fixtureLeagueSectionHtml(P.groupFixturesByLeague([fx({ status: "FT" })])[0], 0);
  assert.ok(quiet.includes('<span class="fx-lg-live" hidden>'));
  // リーグ名の中に国名が入っているときは、国名を重ねて出さない(検索・並び順には、国名をこれまでどおり使う)
  const head = (o) => { const h = P.fixtureLeagueSectionHtml(P.groupFixturesByLeague([fx(o)])[0], 0); return h.slice(h.indexOf('<span class="fx-lg-t">'), h.indexOf('<span class="fx-lg-meta">')); };
  assert.strictEqual(head({ league: "Championship", leagueId: 40, country: "England", learned: true, leagueRank: 13, leagueJa: "チャンピオンシップ(イングランド2部)" }), '<span class="fx-lg-t"><span class="fx-lg-name">チャンピオンシップ(イングランド2部)</span></span></span>');
  assert.strictEqual(head({ league: "Serie A", leagueId: 71, country: "Brazil", learned: true, leagueRank: 14, leagueJa: "ブラジル全国選手権" }), '<span class="fx-lg-t"><span class="fx-lg-name">ブラジル全国選手権</span></span></span>');
  assert.strictEqual(head({ league: "Serie A", leagueId: 135, country: "Italy", learned: true, leagueRank: 3, leagueJa: "セリエA" }), '<span class="fx-lg-t"><span class="fx-lg-name">セリエA</span> <span class="fixture-league-country">(イタリア)</span></span></span>');
  assert.strictEqual(head({ league: "Premier League", leagueId: 333, country: "Ukraine" }), '<span class="fx-lg-t"><span class="fx-lg-name">Premier League</span> <span class="fixture-league-country">(ウクライナ)</span></span></span>');
  setLang("en");
  try {
    assert.strictEqual(head({ league: "World Cup", leagueId: 1, country: "World" }), '<span class="fx-lg-t"><span class="fx-lg-name">World Cup</span></span></span>');
    assert.strictEqual(head({ league: "Bulgaria cup", leagueId: 9001, country: "Bulgaria" }), '<span class="fx-lg-t"><span class="fx-lg-name">Bulgaria cup</span></span></span>');
    assert.strictEqual(head({ league: "Serie A", leagueId: 71, country: "Brazil", learned: true, leagueRank: 14, leagueJa: "ブラジル全国選手権" }), '<span class="fx-lg-t"><span class="fx-lg-name">Serie A</span> <span class="fixture-league-country">(Brazil)</span></span></span>');
  } finally { setLang("ja"); }
  assert.strictEqual(P.fixtureMatchesQuery(fx({ league: "Championship", leagueId: 40, country: "England", learned: true, leagueJa: "チャンピオンシップ(イングランド2部)" }), "イングランド"), true);
  // 見出しは1つの箱に1つ。fixturesByLeagueHtml(これまでの名前)は、箱を並べたもの
  const all = P.fixturesByLeagueHtml(SAMPLE());
  assert.strictEqual(all.split('<section class="fixture-league-group fx-lg"').length - 1, 9);
  assert.strictEqual(all.split('class="fixture-card"').length - 1, 13);
  assert.strictEqual(P.fixturesByLeagueHtml([]), "");
});
await t("B5 リーグ名・国名に記号が入っていても、そのまま文字として出す(HTML として解釈させない)。大会の番号が無い試合は、名前と国でまとめる", () => {
  setLang("ja");
  const evil = '<img src=x onerror="alert(1)">';
  const g = P.groupFixturesByLeague([fx({ league: evil, leagueId: null, country: evil }), fx({ league: evil, leagueId: null, country: evil }), fx({ league: null, leagueId: null, country: null })]);
  assert.strictEqual(g.length, 2);
  const withName = g.find((x) => x.league === evil);
  assert.strictEqual(withName.fixtures.length, 2); assert.strictEqual(withName.key, "nm:" + evil + "|" + evil);
  const html = P.fixtureLeagueSectionHtml(withName, 0);
  assert.ok(!html.includes("<img src=x"), "記号を HTML として出している");
  assert.ok(html.includes("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;"));
  const noName = P.fixtureLeagueSectionHtml(g.find((x) => x.league === null), 1);
  assert.ok(noName.includes('<span class="fx-lg-name">その他の大会</span>') && !noName.includes("fixture-league-country"), noName.slice(0, 500));
});
await t("B6 一覧の描き方: サーバーがリーグの情報を渡しているときは「主なリーグ」「そのほかのリーグ」に分ける。主なリーグの試合が無い日は、その旨を1行で。渡していない古い応答では、分けずに並べる", () => {
  setLang("ja");
  const el = makeEl("list");
  P.__setFixtures(SAMPLE()); P.renderFixturesListInto(el, SAMPLE());
  assert.ok(el.innerHTML.includes('<div class="fx-grp" data-grp="main"><h3 class="fx-grp-h"><span>主なリーグ</span><small>AIが学習しているリーグ</small></h3>'), el.innerHTML.slice(0, 300));
  assert.ok(el.innerHTML.includes('<div class="fx-grp" data-grp="other"><h3 class="fx-grp-h"><span>そのほかのリーグ</span></h3>'));
  assert.ok(el.innerHTML.indexOf('data-grp="main"') < el.innerHTML.indexOf('data-lg="id:39"') && el.innerHTML.indexOf('data-lg="id:140"') < el.innerHTML.indexOf('data-grp="other"'));
  assert.ok(el.innerHTML.indexOf('data-grp="other"') < el.innerHTML.indexOf('data-lg="id:102"'));
  assert.ok(el.innerHTML.includes('<p class="value-note fx-none" id="fixtureNoMatch" hidden>条件に合う試合がありません。</p>'));
  assert.strictEqual(new Set(el.innerHTML.match(/id="fxLgBody-\d+"/g)).size, 9, "箱の中身の id が重なっている");
  assert.strictEqual(P.fxView.groups.length, 9);
  // 主なリーグの試合が無い日
  const onlyOthers = SAMPLE().filter((f) => !f.learned);
  P.__setFixtures(onlyOthers); P.renderFixturesListInto(el, onlyOthers);
  assert.ok(el.innerHTML.includes('<p class="value-note fx-grp-empty">本日は、主なリーグの試合はありません。</p>'));
  assert.ok(el.innerHTML.includes('data-grp="other"'));
  // 古い応答(learned などが無い): 分けない・見出しを出さない
  const old = [fx({ noFlags: true, home: "O1" }), fx({ noFlags: true, home: "O2", league: "Serie A", leagueId: 135, country: "Italy" })];
  P.__setFixtures(old); P.renderFixturesListInto(el, old);
  assert.ok(el.innerHTML.includes('<div class="fx-grp" data-grp="all">') && !el.innerHTML.includes("fx-grp-h"), el.innerHTML.slice(0, 200));
  // 試合が無い: 架空の試合を出さず、無い旨だけ
  P.__setFixtures([]); P.renderFixturesListInto(el, []);
  assert.ok(el.innerHTML.includes("本日はAPI-Footballで確認できる試合がありませんでした。") && !el.innerHTML.includes("fx-lg"));
  assert.strictEqual(P.fxView.groups.length, 0);
});

console.log("C. 画面: 検索の当て方・絞り込みの条件");
await t("C1 くらべる形にそろえる: 全角/半角・大文字/小文字・アクセント記号・ひらがな。日本語の名前は、区切りの記号・空白・ヴ/バ行のゆれも気にしない", () => {
  assert.strictEqual(P.fixtureSearchFold("ＡＲＳＥＮＡＬ"), "arsenal"); assert.strictEqual(P.fixtureSearchFold("München"), "munchen");
  assert.strictEqual(P.fixtureSearchFold("Bodø/Glimt"), "bodo/glimt"); assert.strictEqual(P.fixtureSearchFold("İstanbul Başakşehir"), "istanbul basaksehir");
  assert.strictEqual(P.fixtureSearchFold("Śląsk Wrocław"), "slask wroclaw"); assert.strictEqual(P.fixtureSearchFold("Straße"), "strasse");
  assert.strictEqual(P.fixtureSearchFold("れあるまどりーど"), "レアルマドリード"); assert.strictEqual(P.fixtureSearchFold("ｱｰｾﾅﾙ"), "アーセナル");
  assert.strictEqual(P.fixtureSearchFold("ガンバ"), "ガンバ", "濁点が取れている"); assert.strictEqual(P.fixtureSearchFold("ぱるま"), "パルマ");
  for (const bad of [null, undefined]) assert.strictEqual(P.fixtureSearchFold(bad), "");
  assert.strictEqual(P.fixtureSearchJaKey("レアル・マドリード"), "レアルマドリード"); assert.strictEqual(P.fixtureSearchJaKey("レアル　マドリード"), "レアルマドリード");
  assert.strictEqual(P.fixtureSearchJaKey("ユニオン・サン=ジロワーズ"), "ユニオンサンジロワーズ");
  assert.strictEqual(P.fixtureSearchJaKey("エールディヴィジ"), P.fixtureSearchJaKey("えーるでぃびじ"));
  assert.strictEqual(P.fixtureSearchJaKey("アストン・ヴィラ"), P.fixtureSearchJaKey("アストンビラ"));
  assert.strictEqual(P.fixtureSearchJaKey("エヴァートン"), P.fixtureSearchJaKey("エバートン"));
  assert.strictEqual(P.fixtureSearchJaKey("レヴァークーゼン"), P.fixtureSearchJaKey("レバークーゼン"));
  assert.strictEqual(P.fixtureSearchJaKey("ヴォルフスブルク"), P.fixtureSearchJaKey("ボルフスブルク"));
  assert.strictEqual(P.fixtureSearchJaKey("ユヴェントス"), P.fixtureSearchJaKey("ユベントス"));
  assert.strictEqual(P.fixtureSearchJaKey("ｳﾞｨｯｾﾙ"), P.fixtureSearchJaKey("ビッセル"));
});
await t("C2 英語の語の切れ目: roma は「AS Roma」に当たり、「Romania」には当たらない", () => {
  const w = P.fixtureSearchHasWord;
  assert.strictEqual(w("as roma", "roma"), true); assert.strictEqual(w("roma", "roma"), true); assert.strictEqual(w("romania", "roma"), false);
  assert.strictEqual(w("inter", "inter"), true); assert.strictEqual(w("inter miami", "inter"), true); assert.strictEqual(w("winterthur", "inter"), false); assert.strictEqual(w("internacional", "inter"), false);
  assert.strictEqual(w("lausanne", "usa"), false); assert.strictEqual(w("usa", "usa"), true);
  assert.strictEqual(w("2. bundesliga", "bundesliga"), true); assert.strictEqual(w("frauen-bundesliga", "bundesliga"), true);
  assert.strictEqual(w("south-korea", "korea"), true); assert.strictEqual(w("ac milan", "milan"), true); assert.strictEqual(w("milano", "milan"), false);
  assert.strictEqual(w("romania roma", "roma"), true, "前の方で外れても、後ろの語に当たる");
  assert.strictEqual(w("", "roma"), false); assert.strictEqual(w("roma", ""), false); assert.strictEqual(w(null, "x"), false);
});
const SEARCH = () => ({
  everton: fx({ home: "Everton", homeJa: "エヴァートン", away: "Coventry", awayJa: "コヴェントリー・シティ", learned: true, leagueRank: 0, leagueJa: "プレミアリーグ" }),
  real: fx({ home: "Real Madrid", homeJa: "レアル・マドリード", away: "Sevilla", league: "La Liga", leagueId: 140, country: "Spain", learned: true, leagueRank: 1, leagueJa: "ラ・リーガ" }),
  bayern: fx({ home: "Bayern München", away: "1. FC Köln", league: "Bundesliga", leagueId: 78, country: "Germany", learned: true, leagueRank: 2, leagueJa: "ブンデスリーガ" }),
  eredivisie: fx({ home: "AZ Alkmaar", homeJa: "AZアルクマール", away: "Feyenoord", league: "Eredivisie", leagueId: 88, country: "Netherlands", learned: true, leagueRank: 9, leagueJa: "エールディヴィジ" }),
  usg: fx({ home: "Union St. Gilloise", homeJa: "ユニオン・サン=ジロワーズ", away: "Royal Antwerp", league: "Jupiler Pro League", leagueId: 144, country: "Belgium" }),
  romania: fx({ home: "FCSB", away: "Rapid", league: "Liga I", leagueId: 283, country: "Romania" }),
  swiss: fx({ home: "Winterthur", away: "Lausanne", league: "Super League", leagueId: 207, country: "Switzerland" }),
  brazil: fx({ home: "Internacional", away: "Gremio", league: "Serie A", leagueId: 71, country: "Brazil" }),
  roma: fx({ home: "AS Roma", away: "Inter", league: "Serie A", leagueId: 135, country: "Italy" }),
  korea: fx({ home: "Ulsan Hyundai FC", away: "Jeonbuk Motors", league: "K League 1", leagueId: 292, country: "South-Korea" }),
  mls: fx({ home: "Inter Miami", away: "LA Galaxy", league: "Major League Soccer", leagueId: 253, country: "USA" }),
});
const hit = (list, q) => Object.keys(list).filter((k) => P.fixtureMatchesQuery(list[k], q));
await t("C3 検索で当たるもの: 日本語のクラブ名(サーバーの homeJa / awayJa)・ひらがな・表記のゆれ・日本語のリーグ名と国名・別名の表・アクセント記号ぬきの英語", () => {
  const L = SEARCH();
  for (const q of ["エバートン", "エヴァートン", "えばーとん", "ｴﾊﾞｰﾄﾝ", "everton", "EVERTON", "ｅｖｅｒｔｏｎ", "コヴェントリー", "こべんとりーしてぃ"]) assert.deepStrictEqual(hit(L, q), ["everton"], q);
  for (const q of ["レアル", "れある", "レアルマドリード", "レアル・マドリード", "レアル マドリード", "real madrid", "ラリーガ", "ラ・リーガ", "スペイン", "すぺいん"]) assert.deepStrictEqual(hit(L, q), ["real"], q);
  for (const q of ["munchen", "München", "バイエルン", "koln", "ブンデスリーガ", "ぶんです", "ドイツ"]) assert.deepStrictEqual(hit(L, q), ["bayern"], q);
  for (const q of ["エールディビジ", "エールディヴィジ", "えーるでぃゔぃじ", "オランダ", "アルクマール"]) assert.deepStrictEqual(hit(L, q), ["eredivisie"], q);
  for (const q of ["サンジロワーズ", "サン=ジロワーズ", "ゆにおん", "ベルギー", "gilloise"]) assert.deepStrictEqual(hit(L, q), ["usg"], q);
  assert.deepStrictEqual(hit(L, "韓国"), ["korea"]); assert.deepStrictEqual(hit(L, "かんこく"), [], "漢字の国名を、ひらがなの読みで探すことまではしない(読みは並べ替えにだけ使う)");
  assert.deepStrictEqual(hit(L, "プレミア"), ["everton"]); assert.deepStrictEqual(hit(L, "serie a"), ["brazil", "roma"]);
  assert.deepStrictEqual(hit(L, ""), Object.keys(L)); assert.deepStrictEqual(hit(L, "   "), Object.keys(L)); assert.deepStrictEqual(hit(L, null), Object.keys(L));
  assert.deepStrictEqual(P.filterFixturesByQuery(Object.values(L), "れある").map((f) => f.home.name), ["Real Madrid"]);
});
await t("C4 検索で当たってはいけないもの: 「ローマ」で Romania の試合・「インテル」で Winterthur や Internacional・「アメリカ」で Lausanne が出ない。関係ない語は、何にも当たらない", () => {
  const L = SEARCH();
  assert.deepStrictEqual(hit(L, "ローマ"), ["roma"]); assert.deepStrictEqual(hit(L, "ろーま"), ["roma"]);
  assert.deepStrictEqual(hit(L, "インテル"), ["roma", "mls"], "Inter(ミラノ)と Inter Miami だけ");
  assert.deepStrictEqual(hit(L, "アメリカ"), ["mls"]);
  assert.deepStrictEqual(hit(L, "ルーマニア"), ["romania"]); assert.deepStrictEqual(hit(L, "スイス"), ["swiss"]);
  for (const q of ["まったく無関係なクエリ", "zzzzqq", "東京タワー", "🙂"]) assert.deepStrictEqual(hit(L, q), [], q);
  // 英語でそのまま打ったときは、これまでどおり部分一致(roma → AS Roma と Romania)
  assert.deepStrictEqual(hit(L, "roma"), ["romania", "roma"]);
  assert.strictEqual(P.fixtureMatchesQuery(null, "x"), false); assert.strictEqual(P.fixtureMatchesQuery(undefined, "x"), false); assert.strictEqual(P.fixtureMatchesQuery("Everton", "everton"), false);
  // 日本語名が無いクラブ(照合表に無い)は、英語名と別名の表だけ(名前を作って当てない)
  const noJa = fx({ home: "Everton", away: "Coventry" });
  assert.strictEqual(P.fixtureMatchesQuery(noJa, "エバートン"), false); assert.strictEqual(P.fixtureMatchesQuery(noJa, "everton"), true);
  assert.strictEqual(P.fixtureClubJa(noJa, "home"), null); assert.strictEqual(P.fixtureClubJa({ homeJa: "" }, "home"), null); assert.strictEqual(P.fixtureClubJa(null, "home"), null);
  assert.strictEqual(P.fixtureClubJa({ homeJa: 123, awayJa: {} }, "home"), null); assert.strictEqual(P.fixtureClubJa({ homeJa: 123, awayJa: {} }, "away"), null);
  assert.strictEqual(P.fixtureClubJa({ homeJa: "エヴァートン", awayJa: "コヴェントリー・シティ" }, "home"), "エヴァートン"); assert.strictEqual(P.fixtureClubJa({ homeJa: "エヴァートン", awayJa: "コヴェントリー・シティ" }, "away"), "コヴェントリー・シティ");
  // アウェイ側の日本語名でも当たる
  assert.strictEqual(P.fixtureMatchesQuery(fx({ home: "Everton", away: "Coventry", awayJa: "コヴェントリー・シティ" }), "こべんとりー"), true);
});
await t("C5 絞り込みの条件: 状態・「AIの予想あり」・検索の語(監督名で見つかった試合も)。組み合わせは「すべてに合うもの」", () => {
  const live = fx({ status: "1H", home: "Live FC" }), up = fx({ status: "NS", home: "Soon FC" }), fin = fx({ status: "FT", home: "Done FC" }), pst = fx({ status: "PST", home: "Later FC" });
  const all = [live, up, fin, pst];
  const pick = (st) => names(all.filter((f) => P.fixturePassesFilters(f, st)));
  const base = { status: "all", aiOnly: false, query: "", extraIds: null };
  assert.deepStrictEqual(pick(base), ["Live FC", "Soon FC", "Done FC", "Later FC"]);
  assert.deepStrictEqual(pick({ ...base, status: "live" }), ["Live FC"]); assert.deepStrictEqual(pick({ ...base, status: "upcoming" }), ["Soon FC"]);
  assert.deepStrictEqual(pick({ ...base, status: "finished" }), ["Done FC"]); assert.deepStrictEqual(pick({ ...base, status: "other" }), ["Later FC"]);
  P.predsByFixtureId.set(String(fin.id), { fixtureId: fin.id }); P.predsByFixtureId.set(String(up.id), { fixtureId: up.id });
  try {
    assert.strictEqual(P.fixtureHasAiPrediction(fin.id), true); assert.strictEqual(P.fixtureHasAiPrediction(live.id), false);
    assert.deepStrictEqual(pick({ ...base, aiOnly: true }), ["Soon FC", "Done FC"]);
    assert.deepStrictEqual(pick({ ...base, aiOnly: true, status: "finished" }), ["Done FC"]); assert.deepStrictEqual(pick({ ...base, aiOnly: true, status: "live" }), []);
    assert.deepStrictEqual(pick({ ...base, aiOnly: true, query: "soon" }), ["Soon FC"]);
  } finally { P.predsByFixtureId.delete(String(fin.id)); P.predsByFixtureId.delete(String(up.id)); }
  assert.deepStrictEqual(pick({ ...base, query: "done" }), ["Done FC"]);
  assert.deepStrictEqual(pick({ ...base, query: "ancelotti", extraIds: new Set([String(live.id)]) }), ["Live FC"], "監督名で見つかった試合");
  assert.deepStrictEqual(pick({ ...base, query: "ancelotti", extraIds: new Set([String(live.id)]), status: "finished" }), []);
  assert.strictEqual(P.fixturePassesFilters(null, base), false); assert.strictEqual(P.fixturePassesFilters(live, null), false);
});
await t("C6 予想カードの「試合の詳しい分析を見る」から来たとき: 予想のある試合があり、絞り込んでいなければ「AIの予想あり」にする。予想が無い日・すでに絞り込んでいるときは、何も変えない", () => {
  const a = fx({ home: "A" }), b = fx({ home: "B" });
  const reset = () => { P.fxUi.status = "all"; P.fxUi.aiOnly = false; P.fxUi.query = ""; P.fxUi.extraIds = null; };
  try {
    reset(); P.__setFixtures([a, b]);
    assert.strictEqual(P.fixturesShowAiPredicted(), false, "予想のある試合が無い日は、何も変えない"); assert.strictEqual(P.fxUi.aiOnly, false);
    P.predsByFixtureId.set(String(a.id), { fixtureId: a.id });
    assert.strictEqual(P.fixturesShowAiPredicted(), true); assert.strictEqual(P.fxUi.aiOnly, true); assert.strictEqual(P.fxFiltersActive(), true);
    reset(); P.fxUi.status = "live";
    assert.strictEqual(P.fixturesShowAiPredicted(), false, "すでに絞り込んでいるときは、そのまま"); assert.strictEqual(P.fxUi.aiOnly, false); assert.strictEqual(P.fxUi.status, "live");
    reset(); P.fxUi.query = "arsenal";
    assert.strictEqual(P.fixturesShowAiPredicted(), false); assert.strictEqual(P.fxUi.aiOnly, false);
    reset(); P.__setFixtures(null);
    assert.strictEqual(P.fixturesShowAiPredicted(), false, "一覧がまだ無いときも落ちない");
  } finally { P.predsByFixtureId.delete(String(a.id)); reset(); P.__setFixtures([]); }
});

console.log("D. 画面の作り");
const count = (s) => HTML.split(s).length - 1;
await t("D1 検索と絞り込みの欄: 何で探せるかを書いた見出し(入力欄と結びつけてある)・消すボタン・状態のボタン・「AIの予想あり」。一覧が届くまでは出さない", () => {
  assert.strictEqual(count('<div class="fx-tools" id="fixtureTools" hidden>'), 1);
  // カードの説明の下に、リーグの名前を押すと開くことを書いてある(箱は最初は閉じているので)。もとの説明の文は、そのまま
  assert.strictEqual(count('<p class="value-note" id="fixtureHowTo" style="margin:-6px 0 10px;" hidden>リーグの名前を押すと、そのリーグの試合が開きます。</p>'), 1);
  assert.ok(MAIN_SRC.includes('if (howEl) howEl.hidden = !has;'), "「リーグの名前を押すと…」の1行は、リーグの箱があるときだけ出す");
  assert.strictEqual(count('<p class="value-note" style="margin-bottom:10px;">API-Footballから取得した本日の試合です。各試合のボタンを押すと、試合前はAIの見どころ、終了後は答え合わせを見られます。</p>'), 1);
  assert.ok(HTML.indexOf('id="fixtureHowTo"') < HTML.indexOf('id="fixtureTools"'));
  assert.strictEqual(count('<label class="fx-search-lbl" for="fixtureSearchInput">クラブ・リーグ・国・監督の名前で探す</label>'), 1);
  assert.strictEqual(count('id="fixtureSearchInput"'), 1); assert.ok(HTML.includes('<input type="text" id="fixtureSearchInput" autocomplete="off" enterkeyhint="search" placeholder="例: レアル / プレミアリーグ"'));
  assert.strictEqual(count('<button type="button" class="fx-search-clear" id="fixtureSearchClear" aria-label="検索の文字を消す" hidden>×</button>'), 1);
  assert.strictEqual(count('<div class="fx-chips" id="fixtureStatusChips" role="group" aria-label="試合の絞り込み" hidden>'), 1);
  for (const [k, label] of [["all", "すべて"], ["live", "試合中"], ["upcoming", "これから"], ["finished", "終了"], ["other", "延期・中止など"]]) {
    const re = new RegExp(`<button type="button" class="fx-chip" data-fx-status="${k}" aria-pressed="${k === "all" ? "true" : "false"}"( hidden)?>(<span class="fx-dot" aria-hidden="true"></span>)?<span>${label}</span> <b>0</b></button>`);
    assert.ok(re.test(HTML), "状態のボタンが無い: " + label);
  }
  assert.ok(HTML.includes('data-fx-status="other" aria-pressed="false" hidden>'), "「延期・中止など」は、ある日だけ出す(最初は隠す)");
  assert.strictEqual(count('<button type="button" class="fx-chip fx-chip-ai" data-fx-ai="1" aria-pressed="false"><span>AIの予想あり</span> <b>0</b></button>'), 1);
  assert.strictEqual(count('id="fixtureSearchHint"'), 1); assert.strictEqual(count('id="fixturesContextNote"'), 1); assert.strictEqual(count('<div id="realFixturesList"></div>'), 1);
});
await t("D2 一覧の上の行: 数の文(読み上げにも伝わる)・「絞り込みをやめる」・「すべて開く」「すべて閉じる」。以前の「終了した試合を表示」のボタンは、もう無い(終了した試合は、リーグの箱の中)", () => {
  assert.strictEqual(count('<div class="fx-bar" id="fixtureListBar" hidden>'), 1);
  assert.strictEqual(count('<p class="fx-result" id="fixtureFilterResult"><span class="fx-result-t" role="status"></span></p>'), 1);
  assert.strictEqual(count('<button type="button" class="fx-linkbtn" id="fixtureFilterClearBtn" hidden>絞り込みをやめる</button>'), 1);
  assert.strictEqual(count('<span class="fx-bulk"><button type="button" class="fx-linkbtn" id="fixtureOpenAllBtn">すべて開く</button><button type="button" class="fx-linkbtn" id="fixtureCloseAllBtn" hidden>すべて閉じる</button></span>'), 1);
  assert.ok(HTML.indexOf('id="fixtureTools"') < HTML.indexOf('id="fixturesContextNote"') && HTML.indexOf('id="fixturesContextNote"') < HTML.indexOf('id="fixtureListBar"') && HTML.indexOf('id="fixtureListBar"') < HTML.indexOf('<div id="realFixturesList">'));
  assert.strictEqual(count("fixturesFinishedToggleBtn"), 0); assert.strictEqual(count("fixtureToggleAllBtn"), 0);
});
await t("D3 見た目の決まり: 隠すものは必ず隠れる・押したあとに色が残らない(色が変わるのはマウスのある端末だけ)・国名は途中で切らずに、ひとかたまりで折り返す", () => {
  assert.ok(HTML.includes("  #fixtureHowTo[hidden], .fx-tools[hidden], .fx-tools [hidden], .fx-bar[hidden], .fx-bar [hidden], .fx-lg[hidden], .fx-grp[hidden], .fx-lg-body[hidden], .fx-lg-live[hidden], .fx-none[hidden], .fx-grp-empty[hidden], .fixture-card[hidden] { display: none !important; }"));
  for (const sel of [".fx-search-clear:hover", ".fx-linkbtn:hover", ".fx-lg-btn:hover"]) assert.ok(HTML.includes("@media (hover: hover) { " + sel), "hover の決まりが、マウスのある端末に限られていない: " + sel);
  assert.ok(HTML.includes('@media (hover: hover) { .fx-chip:hover:not(:disabled):not([aria-pressed="true"])'));
  assert.ok(/\.fx-chip\b[^{}]*\{[^}]*\}/.test(HTML) && !/\.fx-(chip|linkbtn)\s*\{[^}]*min-height/.test(HTML), "スマホの「押せる所は高さ44px以上」の決まりを打ち消していない");
  assert.ok(HTML.includes("  .fx-lg-btn .fixture-league-country { display: inline-block; max-width: 100%; margin-left: 2px; }"), "国名は、ひとかたまりで折り返す");
  assert.ok(HTML.includes("  .fx-search #fixtureSearchInput:not(:placeholder-shown) { padding-right: 42px !important; }"));
  assert.ok(HTML.includes('.fx-lg-btn[aria-expanded="true"] .fx-lg-chev'));
});
/** 画面に組み込んだ訳(v104.4 からの仕組み)から、見出しの訳を引く */
function inlineTr(ja) {
  const key = JSON.stringify(ja);
  let i = HTML.indexOf("    " + key + ": [");
  let open = i >= 0 ? HTML.indexOf("[", i + key.length) : -1;
  if (i < 0) { i = HTML.indexOf("    [" + key + ", "); open = i >= 0 ? i + 4 : -1; }
  if (open < 0) return null;
  const end = HTML.indexOf("],\n", open);
  const arr = JSON.parse(HTML.slice(open, end + 1));
  return arr.length === 4 ? arr.slice(1) : arr;
}
await t("D4 新しい文には、英語・中国語・スペイン語の訳がある(画面に組み込み。言語パックは変えていない)。訳に、かなが残っていない", () => {
  const exact = ["クラブ・リーグ・国・監督の名前で探す", "例: レアル / プレミアリーグ", "検索の文字を消す", "試合の絞り込み", "延期・中止など", "AIの予想あり", "絞り込みをやめる", "すべて開く", "すべて閉じる",
    "主なリーグ", "AIが学習しているリーグ", "そのほかのリーグ", "本日は、主なリーグの試合はありません。", "条件に合う試合がありません。", "1リーグ・1試合",
    "主なリーグの試合と、AIが追跡しているクラブの試合は、すべて表示しています。", "主なリーグの試合・AIが追跡しているクラブの試合も、1試合を省略しています。",
    "リーグの名前を押すと、そのリーグの試合が開きます。"];
  const pats = ["1リーグ・⦿試合", "⦿リーグ・⦿試合", "1試合のうち、⦿試合を表示しています。", "⦿試合のうち、⦿試合を表示しています。",
    "本日の試合の中に、「⦿」に当てはまる試合は見つかりませんでした。", "本日の試合の中に、「⦿」に当てはまる試合は見つかりませんでした。監督名でも検索中です…",
    "本日の試合の中に、「⦿」に当てはまる試合・監督は見つかりませんでした。", "主なリーグの試合・AIが追跡しているクラブの試合も、⦿試合を省略しています。"];
  for (const ja of [...exact, ...pats]) {
    const tr = inlineTr(ja);
    assert.ok(Array.isArray(tr) && tr.length === 3, "訳が無い: " + ja);
    tr.forEach((s, k) => { assert.ok(typeof s === "string" && s.trim().length > 0, ja); assert.ok(!KANA.test(s), "訳にかなが残っている: " + ja + " → " + s); if (k !== 1) assert.ok(!/[一-龥]/.test(s), "英語・スペイン語の訳に漢字: " + s); });
    const slots = (ja.match(/⦿/g) || []).length;
    for (let n = 1; n <= slots; n++) tr.forEach((s) => assert.ok(s.includes("$" + n), "値 $" + n + " を訳で使っていない: " + ja));
  }
  // 画面の本体が出す文は、上の一覧にあるものと同じ(文を変えたら、訳も変えること)
  for (const s of ["`${all.length}試合のうち、${Number(shown) || 0}試合を表示しています。`", "`${fxView.groups.length}リーグ・${all.length}試合`", "`本日の試合の中に、「${q}」に当てはまる試合・監督は見つかりませんでした。`",
    "`本日の試合の中に、「${q}」に当てはまる試合は見つかりませんでした。監督名でも検索中です…`", "`主なリーグの試合・AIが追跡しているクラブの試合も、${Number(rawPriCut)}試合を省略しています。`"]) assert.ok(MAIN_SRC.includes(s), "画面の文が変わっている: " + s);
  assert.ok(/\.json\?v=1044"/.test(HTML), "言語パックの版(?v=)は変えていない(パックの中身を変えていないので)");
});
await t("D5 つなぎ込み: 絞り込みは行を作り直さない(見せる/隠すだけ)・予想が届いたら数を入れ直す・予想カードからの移動・省略の注記・キーの操作(日本語の変換中は何もしない)", () => {
  const body = MAIN_SRC.slice(MAIN_SRC.indexOf("\nfunction applyFixtureFilters()"), MAIN_SRC.indexOf("\nfunction syncFixtureToolsUi("));
  assert.ok(body.length > 500 && !/innerHTML\s*=/.test(body), "絞り込みのたびに一覧を作り直している(開いている分析が閉じる)");
  assert.ok(body.includes("if (row) row.hidden = !ok;"));
  const search = MAIN_SRC.slice(MAIN_SRC.indexOf("\nasync function applyFixtureSearch()"), MAIN_SRC.indexOf("\nasync function renderRealFixturesIfAvailable()"));
  assert.ok(search.length > 500 && !/innerHTML\s*=/.test(search) && !search.includes("renderFixturesListInto("), "検索のたびに一覧を作り直している");
  assert.ok(MAIN_SRC.includes("fetchTodayPredictionsShared().then(() => { annotateFixtureRowsWithPredictions(); applyFixtureFilters();"));
  assert.ok(MAIN_SRC.includes('      if (c && c.style.display !== "none") fixturesShowAiPredicted();\n      if (c && c.style.display !== "none") { setFoldOpen(c, true); c.scrollIntoView({ behavior: "smooth" }); }'), "予想カードからの移動");
  assert.ok(MAIN_SRC.includes("const rawPriCut = data.omittedPriorityCount;") && MAIN_SRC.includes('"主なリーグの試合と、AIが追跡しているクラブの試合は、すべて表示しています。"'));
  assert.ok(MAIN_SRC.includes("if (!e || e.isComposing || e.keyCode === 229) return;"), "日本語の変換中の Enter・Esc を、検索の操作として受け取っている");
  assert.ok(MAIN_SRC.includes("if (!fxFiltersActive()) { const k = sec.dataset.lg; fxUi.open.delete(k); if (open) fxUi.open.add(k); fxWriteOpen(); }"), "絞り込み中の開け閉めは、端末に覚えない");
  assert.strictEqual(MAIN_SRC.split("wireFixtureTools();").length - 1, 1);
});
await t("D6 サービスワーカーの版を進めた(端末に残っている古い画面を入れ替える)。試合の行そのもの(クラブの印・点数・ボタン)は、これまでの作りのまま", () => {
  const sw = fs.readFileSync(findUp("sw.js"), "utf8");
  const m = /CACHE_NAME = "soccer-ai-shell-v(\d+)"/.exec(sw); assert.ok(m && Number(m[1]) >= 1047, "サービスワーカーの版: " + (m && m[1]));
  setLang("ja");
  const row = P.fixtureRowHtml(fx({ id: 777, home: "Alpha", away: "Beta", status: "FT", score: { home: 2, away: 1 } }));
  assert.ok(row.includes('<div class="fixture-card" data-fixture-card="777">') && row.includes('class="match-analyze-btn real-fixture-analyze-btn" data-fixture-id="777">答え合わせを見る ▶</button>'));
  assert.ok(row.includes('<div class="fixture-analysis-slot" id="fixtureAnalysis-777" style="display:none;"></div>') && row.includes('id="fixturePred-777"'));
  assert.ok(row.includes('<span class="vz-fx-n">Alpha</span><b class="vz-fx-sc">2</b>') && row.includes('<span class="vz-fx-n">Beta</span><b class="vz-fx-sc">1</b>'));
});

console.log("E. 開いたリーグを端末に覚える");
await t("E1 覚えた開け閉めを読む: 覚えられない端末・壊れた値・おかしな中身でも落ちず、何も開いていない状態から始める", () => {
  const K = P.FIXTURE_OPEN_KEY; assert.strictEqual(K, "fixtureLeagueOpen");
  store.mode = "ok"; store.data.clear();
  assert.deepStrictEqual([...P.fxReadOpen()], []);
  store.data.set(K, JSON.stringify(["id:39", "nm:Cup|Japan"])); assert.deepStrictEqual([...P.fxReadOpen()], ["id:39", "nm:Cup|Japan"]);
  for (const broken of ["{", "null", "123", '"id:39"', '{"a":1}', ""]) { store.data.set(K, broken); assert.deepStrictEqual([...P.fxReadOpen()], [], broken); }
  store.data.set(K, JSON.stringify(["id:39", 5, null, "", { a: 1 }, "x".repeat(161), "id:140"])); assert.deepStrictEqual([...P.fxReadOpen()], ["id:39", "id:140"]);
  store.data.set(K, JSON.stringify(Array.from({ length: 200 }, (_, i) => "id:" + i))); assert.strictEqual(P.fxReadOpen().size, 80, "覚えるのは 80 個まで");
  store.mode = "throw"; assert.deepStrictEqual([...P.fxReadOpen()], [], "保存を止めているブラウザ");
  store.mode = "ok"; store.data.clear();
});
await t("E2 覚える: 開いているリーグの鍵を、端末に書く。書けない端末でも落ちない(その場の開け閉めはできる)", () => {
  const K = P.FIXTURE_OPEN_KEY; const keep = P.fxUi.open;
  try {
    store.mode = "ok"; store.data.clear();
    P.fxUi.open = new Set(["id:39", "id:98"]); P.fxWriteOpen();
    assert.deepStrictEqual(JSON.parse(store.data.get(K)), ["id:39", "id:98"]);
    P.fxUi.open = new Set(); P.fxWriteOpen(); assert.deepStrictEqual(JSON.parse(store.data.get(K)), []);
    store.mode = "throw"; P.fxUi.open = new Set(["id:1"]); assert.doesNotThrow(() => P.fxWriteOpen());
  } finally { store.mode = "ok"; store.data.clear(); P.fxUi.open = keep; }
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0); // server.js を読み込むと定期の処理が残るので、結果を出したら必ず終える
})().catch((e) => { console.log("  ✗ 検査の途中で止まった — " + (e && e.stack ? e.stack : e)); process.exit(1); });
