"use strict";
/**
 * v106 の検証(2026-12-16・利用者の依頼:
 *   ①「『自信のある予想(ランク S・A・B)の的中率』にして、全試合の的中率を横に並べる形にして」
 *   ②「J1のチームのこれまでの試合を学習して精度を上げてほしい」「J1の試合予想の的中率が上がるアップデートを全てして欲しい」
 *   ③「これからも高い水準で当て続けれるようなアップデートを施して欲しい」)
 * ----------------------------------------------------------------------------
 * 本番で確かめたこと(12/16): J1 だけ、提供元のシーズンの番号が「翌年」に進んでいる(2026/27 = 2027。番号 2026 は 2〜6月の特別大会)。
 *   v105 までは「今年より先の番号はデータの誤り」として捨てていたので、J1 の順位・得点ランキング・選手の成績・過去試合が、半年前の特別大会のままだった。
 * 検証すること:
 *   A. シーズンの番号の数え方(learning/seasonRule.js): 今年 + 1 まで採る・翌年の番号の候補・その日に見た番号
 *   B. 過去試合の取り込み(historicalBackfill・modelTuning): J1 の今季(2027)と古い3シーズン・その日に見た番号・1シーズンの試合数(特別大会を飛ばす)
 *   C. クラブの収集(universeCollector): leagueId を持たないクラブ(J1)の順位・怪我人・選手の成績を、実際の試合が言っているシーズンで引く
 *   E. 自己点検(learning/sanityChecks.js): 学習の材料の鮮度
 *   F. 切り分け表(learning/diagnosis.js 版2): リーグごとの行・AI が市場よりずっと弱いリーグ
 *   H. 見出しの集計(learning/headlineStats.js 版2): 自信ランクごとの件数・自信のある予想・見出しの主役
 *   G. 毎日の学習を通しで(J1 の世界): 今季の過去試合を取りに行く・順位表は今季・成長ログに点検の結果・遅れていれば痕跡
 *   S. その場の処理(server.js。時計を 2026-12-16 に合わせた子のプロセス): 試合の分析・選手の今季成績・今日の試合・日次の報告・起動のあとの作り直し・会話の道具
 *   V. 画面(index.html): 2つの数字(自信のある予想 / 全試合)・1週間の板・説明・リンク・AIの反省・これまでの形のまま(古いサーバー・自信のある予想が少ない期間)
 *   T. 新しい文が3言語で訳せる
 * 実行: node v106_test.js
 */
const assert = require("assert");
const path = require("path");
const fs = require("fs");
const vm = require("vm");
const { spawnSync } = require("child_process");
const S = process.env.SERVER_DIR || __dirname;
const learnPath = (f) => (fs.existsSync(path.join(S, "learning", f)) ? path.join(S, "learning", f) : path.join(S, f));
const srcPath = (dir, f) => (fs.existsSync(path.join(S, dir, f)) ? path.join(S, dir, f) : path.join(S, f));
const findUp = (name) => (fs.existsSync(path.join(S, name)) ? path.join(S, name) : path.join(S, "..", name));

let pass = 0, fail = 0;
// わざとこわす検査(変異テスト)を速く回すための道具: V106_ONLY=A,G のように節の頭の1文字を渡すと、その節だけ走らせる(渡さなければ全部走る = ふだんの形)。
//   E・T は B が取り直した行(dsJ1)を使うので、E か T を選ぶと B も走らせる。
const ONLY = (() => { const s = new Set(String(process.env.V106_ONLY || "").split(",").map((x) => x.trim().toUpperCase()).filter(Boolean)); if (s.has("E") || s.has("T")) s.add("B"); return s; })();
const t = async (name, fn) => { if (ONLY.size && !ONLY.has(String(name)[0])) return; try { await fn(); pass++; console.log("  ✓ " + name); } catch (e) { fail++; console.log("  ✗ " + name + " — " + (e && e.stack ? e.stack.split("\n").slice(0, 5).join(" | ") : e)); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const D = (iso) => new Date(iso);
const DAY = 86400000;

function makeStore() {
  const data = new Map();
  const cmd = async (c) => {
    const [op, ...a] = c;
    if (op === "GET") return data.has(a[0]) ? data.get(a[0]) : null;
    if (op === "MGET") return a.map((k) => (data.has(k) ? data.get(k) : null));
    if (op === "SET") { if (a[2] === "NX" && data.has(a[0])) return null; data.set(a[0], a[1]); return "OK"; }
    if (op === "DEL") { let n = 0; for (const k of a) if (data.delete(k)) n++; return n; }
    if (op === "INCR") { const v = (parseInt(data.get(a[0]), 10) || 0) + 1; data.set(a[0], String(v)); return v; }
    if (op === "INCRBY") { const v = (parseInt(data.get(a[0]), 10) || 0) + (parseInt(a[1], 10) || 0); data.set(a[0], String(v)); return v; }
    if (op === "HGETALL") { const h = data.get(a[0]); return h ? Object.entries(h).flat() : []; }
    if (op === "HSET") { const h = data.get(a[0]) || {}; for (let i = 1; i + 1 < a.length; i += 2) h[a[i]] = a[i + 1]; data.set(a[0], h); return 1; }
    if (op === "HDEL") { const h = data.get(a[0]) || {}; let n = 0; for (const f of a.slice(1)) if (f in h) { delete h[f]; n++; } data.set(a[0], h); return n; }
    if (op === "HINCRBY") { const h = data.get(a[0]) || {}; h[a[1]] = String((parseInt(h[a[1]], 10) || 0) + Number(a[2])); data.set(a[0], h); return Number(h[a[1]]); }
    if (op === "LRANGE") { const l = data.get(a[0]) || []; let s = parseInt(a[1], 10), e = parseInt(a[2], 10); if (s < 0) s = Math.max(0, l.length + s); if (e < 0) e = l.length + e; return l.slice(s, e + 1); }
    if (op === "LLEN") return (data.get(a[0]) || []).length;
    if (op === "RPUSH") { const l = data.get(a[0]) || []; l.push(...a.slice(1)); data.set(a[0], l); return l.length; }
    if (op === "LPUSH") { const l = data.get(a[0]) || []; l.unshift(...a.slice(1)); data.set(a[0], l); return l.length; }
    if (op === "LREM") { const l = data.get(a[0]) || []; data.set(a[0], l.filter((v) => v !== a[2])); return 1; }
    if (op === "LTRIM") { const l = data.get(a[0]) || []; let s = parseInt(a[1], 10), e = parseInt(a[2], 10); if (s < 0) s = Math.max(0, l.length + s); if (e < 0) e = l.length + e; data.set(a[0], l.slice(s, e + 1)); return "OK"; }
    if (op === "EXPIRE" || op === "PEXPIRE") return 1;
    if (op === "EXISTS") return a.filter((k) => data.has(k)).length;
    if (op === "KEYS") { const re = new RegExp("^" + String(a[0]).replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$"); return [...data.keys()].filter((k) => re.test(k)); }
    if (op === "SCAN") { const mi = a.indexOf("MATCH"); const pat = mi >= 0 ? a[mi + 1] : "*"; const re = new RegExp("^" + String(pat).replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$"); return ["0", [...data.keys()].filter((k) => re.test(k))]; }
    return null;
  };
  const getJSON = async (k) => { const r = await cmd(["GET", k]); return r === null || r === undefined ? null : (typeof r === "string" ? JSON.parse(r) : r); };
  const setJSON = async (k, v) => { await cmd(["SET", k, JSON.stringify(v)]); return true; };
  return { data, cmd, getJSON, setJSON };
}

// ---- J1 の世界(提供元の番号の付き方を再現する) ----
//   番号 2025 まで … 2月〜12月で1シーズン(20クラブ・2回戦総当たり = 1チーム 38試合)
//   番号 2026       … 2〜6月の特別大会(10クラブの組が2つ・組の中で2回戦総当たり 18試合 + 同じ順位どうしの2試合 = 1チーム 20試合)
//   番号 2027       … 2026年8月に始まったシーズン(12/12 までに 19節 = 1チーム 19試合)
const J1 = 98;
const J1_IDS = Array.from({ length: 20 }, (_, i) => 9801 + i);
/** 総当たりの1巡(円卓法): n チームで n−1 節・各節 n/2 試合。[[ [home, away], … ], …] */
function roundRobin(ids) {
  const n = ids.length; const arr = ids.slice(); const rounds = [];
  for (let r = 0; r < n - 1; r++) {
    const ms = [];
    for (let i = 0; i < n / 2; i++) { const a = arr[i], b = arr[n - 1 - i]; ms.push((r + i) % 2 ? [b, a] : [a, b]); }
    rounds.push(ms);
    arr.splice(1, 0, arr.pop());
  }
  return rounds;
}
const scoreOf = (h, a, r) => [((h * 7 + a * 3 + r) % 4), ((h * 5 + a * 11 + r * 2) % 3)];
/** 1シーズンぶんの試合(学習の材料の形)。rounds = 節ごとの組・startMs = 最初の節の日・節の間隔は7日 */
function seasonMatches(leagueId, season, rounds, startMs, idBase) {
  const out = []; let k = 0;
  rounds.forEach((ms, r) => ms.forEach(([h, a]) => {
    const [hg, ag] = scoreOf(h, a, r);
    out.push({ id: idBase + (k++), date: new Date(startMs + r * 7 * DAY).toISOString(), leagueId, season, homeId: h, awayId: a, homeName: "T" + h, awayName: "T" + a, hg, ag, th: Math.min(hg, 1), ta: 0 });
  }));
  return out;
}
const doubleRR = (ids) => { const one = roundRobin(ids); return one.concat(one.map((ms) => ms.map(([h, a]) => [a, h]))); };
function j1Season(season) {
  if (season <= 2025) return seasonMatches(J1, season, doubleRR(J1_IDS), Date.UTC(season, 1, 15, 5), 98000000 + (season % 100) * 10000);
  if (season === 2026) {
    const east = doubleRR(J1_IDS.slice(0, 10)), west = doubleRR(J1_IDS.slice(10));
    const rounds = east.map((ms, i) => ms.concat(west[i]));
    // 同じ順位どうしの2試合(ここでは番号の並びどおりに組む)
    rounds.push(J1_IDS.slice(0, 10).map((h, i) => [h, J1_IDS[10 + i]]));
    rounds.push(J1_IDS.slice(0, 10).map((h, i) => [J1_IDS[10 + i], h]));
    return seasonMatches(J1, 2026, rounds, Date.UTC(2026, 1, 7, 5), 98260000);
  }
  if (season === 2027) return seasonMatches(J1, 2027, roundRobin(J1_IDS), Date.UTC(2026, 7, 8, 9), 98270000); // 8/8 から毎週 19節 → 最後は 12/12
  return [];
}
/** 学習の材料の試合 → 提供元の /fixtures の形 */
const apiFx = (m, name) => ({
  fixture: { id: m.id, date: m.date, status: { short: "FT" } },
  league: { id: m.leagueId, name: name || ("League " + m.leagueId), season: m.season, round: "Regular Season - 1" },
  teams: { home: { id: m.homeId, name: m.homeName }, away: { id: m.awayId, name: m.awayName } },
  goals: { home: m.hg, away: m.ag }, score: { halftime: { home: m.th ?? 0, away: m.ta ?? 0 }, fulltime: { home: m.hg, away: m.ag } },
});
/** ほかのリーグ(6チームの小さなリーグ。秋に始まる = 8月から / 暦年 = 3月から)。nowMs より先の試合は返さない */
function miniSeason(leagueId, season, calendarYear, nowMs) {
  const ids = [1, 2, 3, 4, 5, 6].map((k) => leagueId * 100 + k);
  return seasonMatches(leagueId, season, doubleRR(ids), Date.UTC(season, calendarYear ? 2 : 7, 1, 15), leagueId * 1000000 + (season % 100) * 10000).filter((m) => Date.parse(m.date) <= nowMs);
}

async function mainPart() {
  const sr = require(learnPath("seasonRule.js"));
  const hb = require(learnPath("historicalBackfill.js"));
  const mt = require(learnPath("modelTuning.js"));
  const cf = require(learnPath("contextFeatures.js"));
  const sc = require(learnPath("sanityChecks.js"));
  const dg = require(learnPath("diagnosis.js"));
  const hs = require(learnPath("headlineStats.js"));
  const U = require(learnPath("clubUniverse.js"));
  const uc = require(learnPath("universeCollector.js"));
  const { createClubDossier } = require(srcPath("knowledge", "clubDossier.js"));
  const dailyJobSrc = fs.readFileSync(learnPath("dailyJob.js"), "utf8");
  const serverSrc = fs.readFileSync(path.join(S, "server.js"), "utf8");
  const DEC16 = D("2026-12-16T03:00:00Z");

  // ========================================================================
  console.log("■ A. シーズンの番号の数え方(learning/seasonRule.js)");
  await t("A1 実際の試合が言っている番号なら「今年 + 1」まで採る(J1 の 2026/27 = 2027)。それより先・古い番号・読めない値は採らない", () => {
    assert.strictEqual(sr.MAX_SEASON_AHEAD, 1);
    assert.strictEqual(sr.monthRuleSeason(DEC16), 2026);
    assert.strictEqual(sr.laterSeason(2026, 2027, DEC16), 2027, "2026年12月に、番号 2027 を採らない(v105 までの動き)");
    assert.strictEqual(sr.laterSeason(2026, 2028, DEC16), 2026, "今年 + 2 を採った");
    assert.strictEqual(sr.laterSeason(2026, 2025, DEC16), 2026);
    assert.strictEqual(sr.laterSeason(2027, 2027, DEC16), 2027);
    for (const bad of [null, undefined, "", "x", 20270, 1.5]) assert.strictEqual(sr.laterSeason(2026, bad, DEC16), 2026, String(bad));
  });
  await t("A2 チームのシーズン: J1 のチームは、試合の一覧が言っている 2027。カップ戦の予想でも、国内リーグ(J1)の番号は 2027", () => {
    const j1fx = [0, 1, 2].map((i) => ({ fixture: { date: new Date(DEC16.getTime() - (i * 7 + 3) * DAY).toISOString() }, league: { id: J1, season: 2027 } }));
    const withCup = [{ fixture: { date: "2026-12-14T10:00:00Z" }, league: { id: 102, season: 2026 } }, ...j1fx]; // 直近は別の大会(番号 2026)
    assert.strictEqual(sr.seasonFromFixtures(withCup, J1), 2027);
    // ① 予想する試合が J1 なら、その試合の番号
    assert.strictEqual(sr.teamSeasonOf({ fixtures: [], leagueId: J1, matchLeagueId: J1, matchSeason: 2027, runAt: DEC16 }), 2027);
    // ② 予想する試合が別の大会でも、チームの直近の J1 の試合が言っている番号(v105 までは「今年より先」として 2026 に戻していた)
    assert.strictEqual(sr.teamSeasonOf({ fixtures: withCup, leagueId: J1, matchLeagueId: 102, matchSeason: 2026, runAt: DEC16 }), 2027);
    // ③ 試合の一覧が無いときは、表(学習の材料のいちばん新しい試合の番号)。表も無ければ決まり
    const table = sr.makeLeagueSeasonOf({ v: 1, byLeague: { 98: { s: 2027, d: "2026-12-12" } } }, DEC16);
    assert.strictEqual(sr.teamSeasonOf({ fixtures: [], leagueId: J1, runAt: DEC16, leagueSeasonOf: table }), 2027);
    assert.strictEqual(sr.teamSeasonOf({ fixtures: [], leagueId: J1, runAt: DEC16 }), 2026);
    // 秋に始まるリーグのチームは、これまでどおり
    const pl = [{ fixture: { date: "2026-12-13T15:00:00Z" }, league: { id: 39, season: 2026 } }];
    assert.strictEqual(sr.teamSeasonOf({ fixtures: pl, leagueId: 39, runAt: DEC16, leagueSeasonOf: table }), 2026);
  });
  await t("A3 翌年の番号の候補: 暦年のリーグの 7〜12月だけ。日付で引く候補に足す(表が言っていれば1回で引く)", () => {
    assert.strictEqual(sr.nextLabelSeason(J1, DEC16), 2027);
    assert.strictEqual(sr.nextLabelSeason(J1, D("2026-07-01T00:00:00Z")), 2027);
    assert.strictEqual(sr.nextLabelSeason(J1, D("2026-06-30T23:59:59Z")), null);
    assert.strictEqual(sr.nextLabelSeason(J1, D("2027-02-13T05:00:00Z")), null);
    for (const lid of [39, 140, 2, 40, 0, null, "x"]) assert.strictEqual(sr.nextLabelSeason(lid, DEC16), null, String(lid));
    for (const lid of [71, 253, 113, 103]) assert.strictEqual(sr.nextLabelSeason(lid, DEC16), 2027);
    assert.deepStrictEqual(sr.seasonCandidatesForDate(J1, DEC16.getTime()), [2026, 2027]);
    assert.deepStrictEqual(sr.seasonCandidatesForDate(J1, DEC16.getTime(), () => 2027), [2027]);
    assert.deepStrictEqual(sr.seasonCandidatesForDate(J1, Date.parse("2027-02-13T05:00:00Z"), () => 2027), [2027, 2026], "2月(同じシーズンの後半): 表の 2027 → 空なら 2026");
    assert.deepStrictEqual(sr.seasonCandidatesForDate(J1, Date.parse("2027-08-10T05:00:00Z"), () => 2027), [2027, 2028], "次のシーズンの最初: 表はまだ 2027 → 空なら 2028");
    assert.deepStrictEqual(sr.seasonCandidatesForDate(39, DEC16.getTime()), [2026]);
  });
  await t("A4 その日に見た番号(noteSeasonsSeen): 試合の日が 120日前〜14日先のものだけ・リーグごとに小さい順・重複なし・読めない値は捨てる", () => {
    const now = DEC16.getTime();
    const f = (lid, season, dDays) => ({ fixture: { date: new Date(now + dDays * DAY).toISOString() }, league: { id: lid, season } });
    const seen = {};
    const ret = sr.noteSeasonsSeen(seen, [
      f(J1, 2027, 2), f(J1, 2027, -4), f(J1, 2026, -119), f(J1, 2026, -200), f(J1, 2028, 15),
      f(39, 2026, -1), f(39, "x", -1), f(0, 2026, -1), { league: { id: 40, season: 2026 } }, null, { fixture: { date: "こわれた日付" }, league: { id: 40, season: 2026 } },
    ], now);
    assert.strictEqual(ret, seen, "渡した入れ物に書き足していない");
    assert.deepStrictEqual(seen, { 98: [2026, 2027], 39: [2026] });
    sr.noteSeasonsSeen(seen, [f(39, 2027, 0), f(J1, 2027, 0)], now);
    assert.deepStrictEqual(seen, { 98: [2026, 2027], 39: [2026, 2027] });
    assert.deepStrictEqual(sr.noteSeasonsSeen(null, null, now), {});
    // 時刻を渡さなければ、今の時刻で数える(いまの試合 = 範囲の中)
    assert.deepStrictEqual(sr.noteSeasonsSeen(undefined, [{ fixture: { date: new Date().toISOString() }, league: { id: J1, season: 2027 } }]), { 98: [2027] });
  });

  await t("A5 いちど材料に入った今季は、次の取り直しでも取りに行く: リーグごとの今のシーズンの表の番号を、その日に見た番号に足す(古い表・こわれた行は足さない)", () => {
    const at = D("2026-12-16T03:00:00Z");
    const tbl = { v: 1, builtAt: "2026-12-14T00:00:00Z", byLeague: { 98: { s: 2027, d: "2026-12-12" }, 39: { s: 2026, d: "2026-12-13" }, 777: { s: 2027, d: "2026-12-10" }, 555: { s: 2027, d: "2025-11-10" }, 556: { s: 2027, d: "2025-11-12" }, 0: { s: 2027, d: "2026-12-10" }, 444: { s: "x", d: "2026-12-10" }, 445: { s: 2027 }, 333: null } };
    const seen = { 777: [2026], 39: [2026] };
    const out = sr.noteSeasonsFromTable(seen, tbl, at);
    assert.strictEqual(out, seen, "同じ入れ物に書き足して返す");
    // 555 = いちばん新しい試合が 401日前(使わない)・556 = 399日前(使う)・0 / 444 / 445 / 333 = こわれた行
    assert.deepStrictEqual(out, { 777: [2026, 2027], 39: [2026], 98: [2027], 556: [2027] });
    assert.strictEqual(sr.SEASON_NOW_MAX_AGE_DAYS, 400);
    assert.deepStrictEqual(sr.noteSeasonsFromTable({}, null, at), {});
    assert.deepStrictEqual(sr.noteSeasonsFromTable({}, { v: 99, byLeague: { 98: { s: 2027, d: "2026-12-12" } } }, at), {}, "版の違う表は使わない");
    assert.deepStrictEqual(sr.noteSeasonsFromTable(null, { v: 1, byLeague: { 98: { s: 2027, d: "2026-12-12" } } }, at), { 98: [2027] });
    // 取りに行く一覧: 決まりにも翌年の番号にも当たらない番号(秋に始まるリーグ 777 の 2027)も、表にあれば入る。今年 + 1 を超える番号・決まりより古い番号は入らない
    assert.deepStrictEqual(hb.seasonsForLeague({ id: 777 }, at, 5, { observed: out[777] }), [2027, 2026, 2025, 2024, 2023, 2022]);
    assert.deepStrictEqual(hb.seasonsForLeague({ id: 777 }, at, 5, { observed: [2028] }), [2026, 2025, 2024, 2023, 2022]);
    assert.deepStrictEqual(hb.seasonsForLeague({ id: 39 }, at, 5, { observed: out[39] }), [2026, 2025, 2024, 2023, 2022]);
    assert.ok(dailyJobSrc.includes("      seasonRule.noteSeasonsFromTable(seasonsSeenToday, seasonNowSaved, runAt);\n      const tuneDeps = {"), "④-b の前で、表の番号を足していない");
  });

  // ========================================================================
  console.log("■ B. 過去試合の取り込み(J1 の今季と古い3シーズン・その日に見た番号・1シーズンの試合数)");
  const NOW_B = DEC16.getTime();
  const CAL = new Set([98, 71, 253, 113, 103]);
  /** 提供元のにせもの: J1 は上の世界・ほかのリーグは6チームの小さなリーグ。opts.j1NoCurrent = 番号 2027 を返さない(= 2027 を取りに行っても何も無い、の確かめ用) */
  function makeBackfillApi(opts) {
    const o = opts || {};
    const calls = [];
    const api = async (ep, p) => {
      calls.push([ep, { ...(p || {}) }]);
      if (ep === "/fixtures" && p && p.league && p.season && !p.date && !p.team) {
        const lid = Number(p.league), sn = Number(p.season);
        if (lid === J1) return { response: (sn === 2027 && o.j1NoCurrent ? [] : j1Season(sn)).filter((m) => Date.parse(m.date) <= (o.nowMs || NOW_B)).map((m) => apiFx(m, "J1 League")) };
        if (o.only && !o.only.includes(lid)) return { response: [] };
        return { response: miniSeason(lid, sn, CAL.has(lid), o.nowMs || NOW_B).map((m) => apiFx(m)) };
      }
      return { response: [] };
    };
    return { api, calls };
  }
  const seasonCallsOf = (calls, lid) => calls.filter(([ep, p]) => ep === "/fixtures" && Number(p.league) === lid && p.season && !p.date).map(([, p]) => Number(p.season));
  let dsJ1 = null, storeB = null;
  await t("B1 取り直し(2026年12月): J1 は 2027(今季)〜2019 の9つを取りに行く。秋に始まるリーグは 2026〜2022 のまま。今季の J1 の試合が行に入る", async () => {
    hb.setActivatedLeagues([]);
    storeB = makeStore();
    const { api, calls } = makeBackfillApi();
    dsJ1 = await mt.ensureDataset({ upstashEnabled: true, upstashCmd: storeB.cmd, upstashGetJSON: storeB.getJSON, upstashSetJSON: storeB.setJSON, callApiFootball: api }, DEC16);
    hb.setActivatedLeagues([]);
    assert.strictEqual(dsJ1.saved, true, dsJ1.reasonJa);
    assert.deepStrictEqual(seasonCallsOf(calls, J1), [2027, 2026, 2025, 2024, 2023, 2022, 2021, 2020, 2019]);
    assert.deepStrictEqual(seasonCallsOf(calls, 39), [2026, 2025, 2024, 2023, 2022]);
    assert.deepStrictEqual(seasonCallsOf(calls, 71), [2027, 2026, 2025, 2024, 2023, 2022], "ブラジル(暦年): 翌年の番号も取りに行く(空の応答)");
    assert.deepStrictEqual(seasonCallsOf(calls, 2), [2026, 2025, 2024, 2023, 2022]);
    // 今季(8月〜)の J1 の試合が行に入っている(v105 までは、J1 の行は6月の特別大会で終わっていた)
    const j1rows = dsJ1.rows.filter((r) => r.leagueId === J1);
    const latest = j1rows.reduce((m, r) => (r.date > m ? r.date : m), "");
    assert.strictEqual(latest.slice(0, 10), "2026-12-12", "J1 のいちばん新しい行: " + latest);
    assert.strictEqual(j1rows.filter((r) => r.date >= "2026-08-01").length, 190, "今季の J1 の行(19節 × 10試合)");
    // 説明の文: リーグの数と、取りに行ったシーズンの数(15リーグ×5 + J1 の古い3 + 暦年のリーグ(J1・ブラジル)の翌年の番号 2 = 80)
    assert.ok(/^15リーグ・のべ80シーズンから\d+試合を取得し、\d+件の学習データを作りました\(APIリクエスト80件\)。/.test(dsJ1.reasonJa), dsJ1.reasonJa);
    assert.strictEqual(dsJ1.meta.apiRequests, 80 + 16, "過去試合の取得 80 + リーグの照合 16");
  });
  await t("B2 リーグごとの今のシーズンの表(learn:seasonnow): J1 は 2027。J1 の今季を取れなかった世界では 2026 のまま(= v105 までの本番)", async () => {
    const tbl = await storeB.getJSON(sr.SEASON_NOW_KEY);
    assert.ok(tbl && tbl.v === 1 && tbl.byLeague, JSON.stringify(tbl).slice(0, 200));
    assert.deepStrictEqual(tbl.byLeague["98"], { s: 2027, d: "2026-12-12" });
    assert.strictEqual(tbl.byLeague["39"].s, 2026);
    assert.strictEqual(sr.makeLeagueSeasonOf(tbl, DEC16)(J1), 2027);
    assert.strictEqual(sr.makeLeagueSeasonOf(tbl, D("2027-01-20T00:00:00Z"))(J1), 2027, "中断期間(1月)も 2027");
    // v105 までの本番の再現: 2027 を取りに行っても何も返らない世界 → 表は 2026(6月)のまま
    const st2 = makeStore();
    const ds2 = await mt.ensureDataset({ upstashEnabled: true, upstashCmd: st2.cmd, upstashGetJSON: st2.getJSON, upstashSetJSON: st2.setJSON, callApiFootball: makeBackfillApi({ j1NoCurrent: true, only: [39] }).api }, DEC16);
    hb.setActivatedLeagues([]);
    const tbl2 = await st2.getJSON(sr.SEASON_NOW_KEY);
    assert.strictEqual(tbl2.byLeague["98"].s, 2026); assert.ok(tbl2.byLeague["98"].d < "2026-07-01", tbl2.byLeague["98"].d);
    assert.strictEqual(sc.corpusByLeagueOf(ds2.rows)["98"].season, 2026);
  });
  await t("B3 その日に見た番号(observedSeasons)があれば、取りに行く一覧に足す(決まりと違う番号でも、試合がある限り取りこぼさない)", async () => {
    const st = makeStore();
    const { api, calls } = makeBackfillApi({ only: [39] });
    await mt.ensureDataset({ upstashEnabled: true, upstashCmd: st.cmd, upstashGetJSON: st.getJSON, upstashSetJSON: st.setJSON, callApiFootball: api }, DEC16, { observedSeasons: { 39: [2026, 2027], 140: [2028], 78: [2019, 2025] } });
    hb.setActivatedLeagues([]);
    assert.deepStrictEqual(seasonCallsOf(calls, 39), [2027, 2026, 2025, 2024, 2023, 2022], "見た番号 2027 を取りに行っていない");
    assert.deepStrictEqual(seasonCallsOf(calls, 140), [2026, 2025, 2024, 2023, 2022], "今年 + 2 の番号を取りに行った");
    assert.deepStrictEqual(seasonCallsOf(calls, 78), [2026, 2025, 2024, 2023, 2022], "古い番号を足した");
    // 毎日の学習が、その日の試合で見た番号を渡している
    assert.ok(dailyJobSrc.includes("const seasonsSeenToday = {};"));
    assert.ok(dailyJobSrc.includes("seasonRule.noteSeasonsSeen(seasonsSeenToday, [fx, ...(homeForm.fixtures || []), ...(awayForm.fixtures || [])], runAt.getTime());"));
    assert.ok(dailyJobSrc.includes("{ dateKey, guardRecords, preA: preAForTune, observedSeasons: seasonsSeenToday }"));
  });
  await t("B4 1シーズンの試合数: いちばん新しい終わったシーズンが「形が違う」(1つ前の8割より少ない = 特別大会・打ち切り)ときは、1つ前の数を使う", () => {
    assert.strictEqual(cf.SHORT_SEASON_RATIO, 0.8);
    const all = [2024, 2025, 2026, 2027].flatMap(j1Season).filter((m) => Date.parse(m.date) <= NOW_B);
    const perTeam = (season) => { const c = new Map(); for (const m of all) if (m.season === season) { c.set(m.homeId, (c.get(m.homeId) || 0) + 1); c.set(m.awayId, (c.get(m.awayId) || 0) + 1); } return Math.max(...c.values()); };
    assert.deepStrictEqual([perTeam(2025), perTeam(2026), perTeam(2027)], [38, 20, 19], "この検証の世界の作りが違う");
    // 進行中 = 2027。終わったシーズンは 2026(特別大会 20試合)・2025(38)・2024(38)→ 38
    assert.deepStrictEqual(cf.seasonGamesByLeague(all, new Set(), () => 2027), { 98: 38 });
    // v105 までの材料(2027 が無く、進行中 = 2026 と数えていた)でも 38(= これまでと同じ答え)
    assert.deepStrictEqual(cf.seasonGamesByLeague(all.filter((m) => m.season !== 2027), new Set(), () => 2026), { 98: 38 });
    // ふつうの変更(38 → 34 = 0.89)は、いちばん新しい終わったシーズンの数をそのまま使う
    const mk = (lid, season, n) => seasonMatches(lid, season, doubleRR(Array.from({ length: n }, (_, i) => lid * 100 + i)), Date.UTC(season, 7, 10), lid * 1000000 + season * 1000);
    const shrink = [...mk(61, 2022, 20), ...mk(61, 2023, 18), ...mk(61, 2024, 18), ...mk(61, 2025, 18).slice(0, 50)];
    assert.deepStrictEqual(cf.seasonGamesByLeague(shrink, new Set(), () => 2025), { 61: 34 });
    // 短いシーズンが2つ続いても、その前の「形が普通」のシーズンまでさかのぼる。さかのぼる先が無ければ、そのシーズンの数
    const twoShort = [...mk(70, 2022, 20), ...mk(70, 2023, 10), ...mk(70, 2024, 8), ...mk(70, 2025, 20).slice(0, 30)];
    assert.deepStrictEqual(cf.seasonGamesByLeague(twoShort, new Set(), () => 2025), { 70: 38 });
    assert.deepStrictEqual(cf.seasonGamesByLeague(mk(80, 2024, 10), new Set(), () => 2025), { 80: 18 });
    // カップ戦・試合が少なすぎるシーズン(10試合未満)は数えない
    assert.deepStrictEqual(cf.seasonGamesByLeague([...mk(2, 2024, 20), ...mk(90, 2024, 4)], new Set([2]), () => 2025), {});
  });
  await t("B5 取り直しで作る目次(learn:ctxmeta): J1 の1シーズンは 38試合。今季(98:2027)の行に「終盤の争い」は付かない(19試合 = まだ半分)", async () => {
    const meta = await storeB.getJSON(cf.CTX_META_KEY);
    assert.ok(meta && meta.seasonGames, JSON.stringify(meta).slice(0, 200));
    assert.strictEqual(meta.seasonGames["98"], 38, "J1 の1シーズンの試合数(特別大会の 20 を使うと、第17節から「終盤」と数える)");
    assert.ok(meta.standardSeasons.includes("98:2027") && meta.standardSeasons.includes("98:2025"));
    const j1now = dsJ1.rows.filter((r) => r.leagueId === J1 && r.date >= "2026-08-01");
    assert.ok(j1now.length > 0 && j1now.every((r) => (r.homeCtx.stakes ?? null) === null && (r.awayCtx.stakes ?? null) === null), "今季の J1 の行に、終盤の争いが付いている");
    // 特別大会(98:2026)の行にも付かない(1チーム20試合 = 38試合の 85% に届かない)
    assert.ok(dsJ1.rows.filter((r) => r.leagueId === J1 && r.date >= "2026-02-01" && r.date < "2026-07-01").every((r) => (r.homeCtx.stakes ?? null) === null));
    // 終わった 38試合のシーズン(2025)の終盤には付く(= 数える仕組みそのものは動いている)
    assert.ok(dsJ1.rows.some((r) => r.leagueId === J1 && r.date >= "2025-09-01" && r.date < "2025-12-31" && (r.homeCtx.stakes === 0 || r.homeCtx.stakes === 1)), "2025年の終盤の行に、終盤の争いが1つも付いていない");
    // 特別大会の 20 を「1シーズンの試合数」に使うと、今季の第17節から「終盤」になり、第20節からは「残り 0」で付かなくなる(= 直した誤り)
    assert.strictEqual(cf.stakesOf({ pts: 30, played: 18, rank: 5 }, { teamCount: 20, leaderPts: 40, dropLinePts: 15, seasonGames: 20 }), 0);
    assert.strictEqual(cf.stakesOf({ pts: 30, played: 18, rank: 5 }, { teamCount: 20, leaderPts: 40, dropLinePts: 15, seasonGames: 38 }), null);
    assert.strictEqual(cf.stakesOf({ pts: 60, played: 34, rank: 2 }, { teamCount: 20, leaderPts: 66, dropLinePts: 30, seasonGames: 38 }), 1, "38試合のシーズンの第35節(首位と勝点6差・残り4試合)");
  });
  await t("B6 J1 の行は、古い3シーズン(2019〜2021)ぶん増える。ほかのリーグに古いシーズンは足さない。保存の上限(54,000試合)は変えていない", () => {
    const j1 = hb.DEFAULT_BACKFILL_LEAGUES.find((l) => l.id === J1);
    assert.strictEqual(j1.historySeasons, 3);
    const years = new Set(dsJ1.rows.filter((r) => r.leagueId === J1).map((r) => r.date.slice(0, 4)));
    for (const y of ["2019", "2020", "2021", "2022", "2025", "2026"]) assert.ok(years.has(y), "J1 の " + y + " 年の行が無い");
    const pl = new Set(dsJ1.rows.filter((r) => r.leagueId === 39).map((r) => r.date.slice(0, 4)));
    assert.ok(!pl.has("2021") && !pl.has("2020"), "プレミアの古いシーズンを足した: " + [...pl].join(","));
    assert.strictEqual(hb.MAX_STORED_MATCHES, 54000);
    assert.strictEqual(hb.ROWS_VERSION, 5);
  });

  // ========================================================================
  console.log("■ C. クラブの収集(leagueId を持たないクラブ = J1 の、順位・怪我人・選手の成績のシーズン)");
  const KASHIMA = U.CLUB_UNIVERSE.find((c) => c.nameEn === "Kashima Antlers");
  const ARSENAL = U.CLUB_UNIVERSE.find((c) => c.nameEn === "Arsenal");
  const KA_ID = 290, AR_ID = 42;
  const recentOf = (teamId, name, lid, lname, season) => Array.from({ length: 10 }, (_, i) => ({
    fixture: { id: teamId * 100 + i, date: new Date(DEC16.getTime() - (i * 7 + 3) * DAY).toISOString(), status: { short: "FT" } },
    league: { id: lid, name: lname, season, round: "Regular Season - " + (19 - i) },
    teams: { home: { id: teamId, name }, away: { id: 7000 + i, name: "Opp" + i } }, goals: { home: 2, away: 1 },
  }));
  /** 提供元のにせもの: 鹿島(J1・番号 2027)とアーセナル(プレミア・番号 2026)だけを知っている */
  function makeUniverseApi() {
    const calls = [];
    const api = async (ep, p) => {
      calls.push({ ep, p: { ...(p || {}) } });
      const team = Number(p && p.team);
      if (ep === "/teams" && p.search) {
        const k = String(p.search).toLowerCase();
        if (k.includes("kashima")) return { response: [{ team: { id: KA_ID, name: "Kashima Antlers", country: "Japan", founded: 1947 }, venue: { name: "Kashima Stadium" } }] };
        if (k === "arsenal") return { response: [{ team: { id: AR_ID, name: "Arsenal", country: "England", founded: 1886 }, venue: { name: "Emirates" } }] };
        return { response: [] };
      }
      if (ep === "/teams" && p.id) return { response: [{ team: { id: Number(p.id), name: Number(p.id) === KA_ID ? "Kashima Antlers" : "Arsenal", country: Number(p.id) === KA_ID ? "Japan" : "England" }, venue: {} }] };
      if (ep === "/fixtures" && p.last) return { response: team === KA_ID ? recentOf(KA_ID, "Kashima Antlers", J1, "J1 League", 2027) : team === AR_ID ? recentOf(AR_ID, "Arsenal", 39, "Premier League", 2026) : [] };
      if (ep === "/standings") {
        const lid = Number(p.league), sn = Number(p.season);
        // 番号 2026 の J1 = 特別大会の表(鹿島 1位・勝点45)。番号 2027 = 今季の表(9位・勝点25)= 本番の実測と同じ食い違い
        if (lid === J1) return { response: [{ league: { id: J1, season: sn, standings: [[{ rank: sn === 2027 ? 9 : 1, team: { id: KA_ID, name: "Kashima Antlers" }, points: sn === 2027 ? 25 : 45, all: { played: 18, goals: { for: 22, against: 20 } } }]] } }] };
        if (lid === 39) return { response: [{ league: { id: 39, season: sn, standings: [[{ rank: 2, team: { id: AR_ID, name: "Arsenal" }, points: 33, all: { played: 15, goals: { for: 30, against: 10 } } }]] } }] };
        return { response: [] };
      }
      if (ep === "/players" && p.team) {
        const sn = Number(p.season);
        if (team === KA_ID) return { response: [{ player: { id: 5551, name: "L. Ceara", age: 31, nationality: "Brazil" }, statistics: [{ team: { id: KA_ID, name: "Kashima Antlers" }, league: { id: J1, name: "J1 League", season: sn }, games: { appearences: sn === 2027 ? 18 : 20, lineups: 18, minutes: 1500, position: "Attacker", rating: "7.10" }, goals: { total: sn === 2027 ? 13 : 10, assists: 2 } }] }], paging: { current: 1, total: 1 } };
        if (team === AR_ID) return { response: [{ player: { id: 1460, name: "B. Saka", age: 25, nationality: "England" }, statistics: [{ team: { id: AR_ID, name: "Arsenal" }, league: { id: 39, name: "Premier League", season: sn }, games: { appearences: 15, lineups: 15, minutes: 1300, position: "Attacker", rating: "7.60" }, goals: { total: 7, assists: 6 } }] }], paging: { current: 1, total: 1 } };
        return { response: [], paging: { current: 1, total: 1 } };
      }
      return { response: [] };
    };
    return { api, calls };
  }
  const uniDeps = (st, cd, api, extra) => ({
    callApiFootball: api, apiBudget: { remainingForJob: () => 999999 }, clubDossier: cd, knowledgeStore: null, knowledgeGraph: null, thoughtTimeline: null,
    computeFormScore: () => ({ currentFormScore: 1.2, delta: 0, sampleSize: 5 }), recordLearned: async () => {},
    upstashCmd: st.cmd, upstashGetJSON: st.getJSON, upstashSetJSON: st.setJSON, ...(extra || {}),
  });
  const seasonsOfCalls = (calls, ep, pred) => [...new Set(calls.filter((c) => c.ep === ep && pred(c.p)).map((c) => Number(c.p.season)))];
  let stC = null, cdC = null;
  await t("C1 毎日の収集(表がまだ無い最初の日): 鹿島の順位・怪我人・選手の成績を、直近の試合が言っている 2027 で引く。アーセナルは 2026 のまま", async () => {
    assert.strictEqual(KASHIMA.leagueId, null, "前提: 固定名簿の J1 のクラブは leagueId を持たない"); assert.strictEqual(ARSENAL.leagueId, 39);
    process.env.UNIVERSE_BULK_CLUB_LIMIT = "200";
    stC = makeStore(); cdC = createClubDossier({ upstashEnabled: true, upstashCmd: stC.cmd, upstashGetJSON: stC.getJSON, upstashSetJSON: stC.setJSON });
    const { api, calls } = makeUniverseApi();
    const stats = await uc.collectUniverse(uniDeps(stC, cdC, api), DEC16, "2026-12-16");
    assert.ok(stats && !stats.errors.some((e) => /Kashima|Arsenal/.test(e)), JSON.stringify(stats.errors.slice(0, 5)));
    assert.deepStrictEqual(seasonsOfCalls(calls, "/standings", (p) => Number(p.league) === J1), [2027], "J1 の順位表を引いたシーズン");
    assert.deepStrictEqual(seasonsOfCalls(calls, "/injuries", (p) => Number(p.team) === KA_ID), [2027], "鹿島の怪我人を引いたシーズン");
    assert.deepStrictEqual(seasonsOfCalls(calls, "/players", (p) => Number(p.team) === KA_ID), [2027], "鹿島の選手の成績を引いたシーズン");
    assert.deepStrictEqual(seasonsOfCalls(calls, "/standings", (p) => Number(p.league) === 39), [2026]);
    assert.deepStrictEqual(seasonsOfCalls(calls, "/injuries", (p) => Number(p.team) === AR_ID), [2026]);
    assert.deepStrictEqual(seasonsOfCalls(calls, "/players", (p) => Number(p.team) === AR_ID), [2026]);
    // 調査ファイル: 今季の順位(9位・勝点25)。特別大会の「1位・勝点45」ではない
    const d = await cdC.getDossier("Kashima Antlers");
    assert.ok(d && d.sections && d.sections.standings, "鹿島の順位の欄が無い");
    assert.deepStrictEqual([d.sections.standings.position, d.sections.standings.points, d.sections.standings.leagueId], [9, 25, J1]);
    // 選手の索引: 今季の成績(18試合・13得点)。特別大会の「20試合・10得点」ではない
    const COL = require(srcPath("knowledge", "playerSearch.js")).COL;
    const rowsIdx = [...stC.data.entries()].filter(([k]) => /^kb:player:index:g\d+:s\d+$/.test(k)).flatMap(([, v]) => JSON.parse(v));
    const ceara = rowsIdx.find((r) => r[COL.id] === 5551);
    assert.ok(ceara, "索引に選手が居ない: " + rowsIdx.length + "行");
    assert.deepStrictEqual([ceara[COL.teamEn], ceara[COL.appearances], ceara[COL.goals]], ["Kashima Antlers", 18, 13], "選手の成績が今季のものになっていない");
    const saka = rowsIdx.find((r) => r[COL.id] === 1460);
    assert.deepStrictEqual([saka[COL.teamEn], saka[COL.appearances], saka[COL.goals]], ["Arsenal", 15, 7]);
  });
  await t("C2 収集の途中でコア更新を通らなかったクラブ(同じ日の2回めなど): 調査ファイルに残っているリーグと、今のシーズンの表で決める", async () => {
    // seasonForClub の ②: 直近の試合を見ていない回は、調査ファイルの順位の欄のリーグ(98)+ 表(98 → 2027)
    const src = fs.readFileSync(learnPath("universeCollector.js"), "utf8");
    const fn = src.slice(src.indexOf("async function seasonForClub(club) {"), src.indexOf("async function seasonForClub(club) {") + 1400);
    assert.ok(fn.includes("const hit = clubNowMemo.get(club.nameEn);") && fn.includes("if (hit) return hit.season;"), "① 同じ実行の中で決めた値を使っていない");
    assert.ok(fn.includes("const st = dossier && dossier.sections && dossier.sections.standings;") && fn.includes("season: clubSeasonOf(season, leagueSeasonOf, { leagueId: Number.isFinite(lid) ? lid : null })"), "② 調査ファイルのリーグ + 表で決めていない");
    assert.ok(fn.includes('noteWarning(stats, `club_season_dossier_failed:${club.nameEn}`, e)'), "調査ファイルを読めなかったときの痕跡が無い");
    assert.ok(src.includes("noteClubNow(club, leagueId, fixtures); // v106"), "コア更新が、クラブのリーグとシーズンを覚えていない");
    // 実際に動かす: 次の日、鹿島の直近の試合の取得だけが失敗した回(コア更新を通らない)。選手の成績は、前の日に残したリーグ(98)+ 表(2027)で引く
    const runFail = async (leagueSeasonOf) => {
      const st = makeStore(); for (const [k, v] of stC.data) st.data.set(k, Array.isArray(v) ? v.slice() : v);
      const cd = createClubDossier({ upstashEnabled: true, upstashCmd: st.cmd, upstashGetJSON: st.getJSON, upstashSetJSON: st.setJSON });
      const { api, calls } = makeUniverseApi();
      const failing = async (ep, p) => { if (ep === "/fixtures" && p && p.last && Number(p.team) === KA_ID) { calls.push({ ep, p: { ...p } }); const e = new Error("timeout"); e.code = "TIMEOUT"; throw e; } return api(ep, p); };
      const stats = await uc.collectUniverse(uniDeps(st, cd, failing, leagueSeasonOf ? { leagueSeasonOf } : {}), D("2026-12-17T03:00:00Z"), "2026-12-17");
      return { stats, seasons: seasonsOfCalls(calls, "/players", (p) => Number(p.team) === KA_ID) };
    };
    const tableOf = sr.makeLeagueSeasonOf({ v: 1, byLeague: { 98: { s: 2027, d: "2026-12-12" } } }, D("2026-12-17T03:00:00Z"));
    const withTable = await runFail(tableOf);
    assert.ok(withTable.stats.errors.some((e) => /universe_form_failed:Kashima Antlers/.test(e)), "前提: 鹿島のコア更新が失敗していない: " + JSON.stringify(withTable.stats.errors.slice(0, 3)));
    assert.deepStrictEqual(withTable.seasons, [2027], "調査ファイルのリーグ + 表で 2027 にならない");
    assert.deepStrictEqual((await runFail(null)).seasons, [2026], "表が無い回は決まりのまま");
    // 部品(clubSeasonOf): リーグが分かれば表の値・分からなければ決まりのまま・前には戻さない
    const table = sr.makeLeagueSeasonOf({ v: 1, byLeague: { 98: { s: 2027, d: "2026-12-12" } } }, DEC16);
    assert.strictEqual(uc.clubSeasonOf(2026, table, { leagueId: J1 }), 2027);
    assert.strictEqual(uc.clubSeasonOf(2026, table, { leagueId: null }), 2026);
    assert.strictEqual(uc.clubSeasonOf(2026, null, { leagueId: J1 }), 2026);
  });
  await t("C3 切り離した選手の収集(手で動かす追加の収集): leagueId を持たないクラブは、調査ファイルのリーグ + 表で 2027。表がまだ無ければ決まりのまま", async () => {
    const src = fs.readFileSync(learnPath("universeCollector.js"), "utf8");
    const cursorKey = (src.match(/const COLLECT_CURSOR_KEY = "([^"]+)"/) || [])[1];
    assert.ok(cursorKey, "カーソルのキー名");
    const idx = U.CLUB_UNIVERSE.findIndex((c) => c.nameEn === "Kashima Antlers");
    const run = async (withTable) => {
      // C1 の保存先(鹿島の調査ファイルに、順位の欄のリーグ 98 が残っている)を写して使う
      const st = makeStore(); for (const [k, v] of stC.data) st.data.set(k, Array.isArray(v) ? v.slice() : v);
      const cd = createClubDossier({ upstashEnabled: true, upstashCmd: st.cmd, upstashGetJSON: st.getJSON, upstashSetJSON: st.setJSON });
      await st.setJSON(cursorKey, { next: idx });
      if (withTable) await st.setJSON(sr.SEASON_NOW_KEY, { v: 1, builtAt: "2026-12-16T02:00:00Z", byLeague: { 98: { s: 2027, d: "2026-12-12" } } }); else st.data.delete(sr.SEASON_NOW_KEY);
      const { api, calls } = makeUniverseApi();
      const r = await uc.collectClubPlayersBatch({ callApiFootball: api, clubDossier: cd, apiBudget: { remainingForJob: () => 999999 }, upstashGetJSON: st.getJSON, upstashSetJSON: st.setJSON, upstashCmd: st.cmd }, { clubLimit: 1, nowMs: DEC16.getTime() });
      return { r, seasons: seasonsOfCalls(calls, "/players", (p) => Number(p.team) === KA_ID) };
    };
    const a = await run(true);
    assert.deepStrictEqual(a.seasons, [2027], "表があるのに 2027 で引いていない: " + JSON.stringify(a.r.errors));
    const b = await run(false);
    assert.deepStrictEqual(b.seasons, [2026], "表が無い日は、決まりのまま(最初の毎日の学習のあとから 2027)");
  });

  // ========================================================================
  console.log("■ E. 自己点検(learning/sanityChecks.js): 予想しているリーグの最近の試合が、学習の材料に入っているか");
  const NOW_E = Date.parse("2026-12-16T01:00:00Z");
  const erec = (lid, daysAgo, o) => ({ resolved: true, official: true, leagueId: lid, league: (o && o.league) || ("League " + lid), kickoff: new Date(NOW_E - daysAgo * DAY).toISOString(), ...(o && o.extra) });
  const manyRecs = (lid, daysList, per, o) => daysList.flatMap((d) => Array.from({ length: per }, () => erec(lid, d, o)));
  await t("E1 学習の材料の中身(リーグごと): 試合数・いちばん新しい試合の日・いちばん新しいシーズンの番号と、その試合数", () => {
    const rows = [
      { leagueId: 98, date: "2026-06-06T05:00:00Z", season: 2026 }, { leagueId: 98, date: "2026-12-12T09:00:00Z", season: 2027 }, { leagueId: 98, date: "2026-08-08T09:00:00Z", season: 2027 },
      { leagueId: 39, date: "2026-12-13T15:00:00Z", season: 2026 }, { leagueId: 39, date: "こわれた日付", season: 2026 }, { leagueId: 0, date: "2026-12-13T15:00:00Z", season: 2026 }, null, { leagueId: 61, date: "2026-11-01T15:00:00Z" },
    ];
    assert.deepStrictEqual(sc.corpusByLeagueOf(rows), {
      39: { n: 2, to: "2026-12-13", season: 2026, seasonN: 2 }, 61: { n: 1, to: "2026-11-01", season: null, seasonN: 0 }, 98: { n: 3, to: "2026-12-12", season: 2027, seasonN: 2 },
    });
    assert.deepStrictEqual(sc.corpusByLeagueOf(null), {}); assert.deepStrictEqual(sc.corpusByLeagueOf([]), {});
    // 取り直した行(B1)でも数えられる
    const by = sc.corpusByLeagueOf(dsJ1.rows);
    assert.deepStrictEqual([by["98"].to, by["98"].season, by["98"].seasonN], ["2026-12-12", 2027, 190]);
  });
  await t("E2 遅れているリーグを見つける(本番の J1 と同じ形): 予想は 12月まで出しているのに、材料は6月で止まっている → stale。そろっているリーグは ok", () => {
    const corpus = { partial: false, builtAt: "2026-12-14T01:00:00Z", byLeague: { 98: { n: 1572, to: "2026-06-06", season: 2026, seasonN: 200 }, 39: { n: 1800, to: "2026-12-07", season: 2026, seasonN: 150 } } };
    // J1 の記録: 12/12・12/5・11/28(各10試合)。プレミア: 12/13・12/6・11/29
    const recs = [...manyRecs(98, [3.4, 10.4, 17.4], 10, { league: "J1 League" }), ...manyRecs(39, [2.4, 9.4, 16.4], 10, { league: "Premier League" })];
    const r = sc.corpusFreshness(corpus, recs, { nowMs: NOW_E, learnedIds: [98, 39] });
    assert.strictEqual(r.checked, true); assert.strictEqual(r.v, 1);
    assert.strictEqual(r.builtAt, "2026-12-14T01:00:00.000Z"); assert.strictEqual(r.comparedUntil, "2026-12-12T13:00:00.000Z", "比べる記録は、材料を作り直した時刻の 36時間前まで");
    assert.deepStrictEqual([r.leagues, r.ok], [2, 1]);
    // J1: 比べる記録は 12/5 まで(12/12 の試合は、作り直しの 36時間前より後なので比べない)→ 6/6 から 182日
    assert.deepStrictEqual(r.stale, [{ leagueId: 98, league: "J1 League", records: 20, recordsTo: "2026-12-05", corpusTo: "2026-06-06", lagDays: 182 }]);
    assert.deepStrictEqual(r.missing, []); assert.strictEqual(r.maxLagDays, 182);
    // 直したあと(材料に今季が入った)→ ok
    const fixed = sc.corpusFreshness({ ...corpus, byLeague: { ...corpus.byLeague, 98: { n: 2800, to: "2026-12-12", season: 2027, seasonN: 190 } } }, recs, { nowMs: NOW_E, learnedIds: [98, 39] });
    assert.deepStrictEqual([fixed.leagues, fixed.ok, fixed.stale.length, fixed.maxLagDays], [2, 2, 0, -1]);
  });
  await t("E3 騒がない: シーズンの最初の節の翌朝(材料の作り直しがまだ)・試合の少ない大会・休みの期間・親善試合・答え合わせ前・学習していない大会", () => {
    const base = { partial: false, builtAt: "2026-08-14T01:00:00Z", byLeague: { 39: { n: 1800, to: "2026-05-24", season: 2025, seasonN: 380 }, 2: { n: 900, to: "2026-05-30", season: 2025, seasonN: 189 } } };
    const now = Date.parse("2026-08-16T01:00:00Z");
    const mk = (lid, iso, o) => ({ resolved: true, official: true, leagueId: lid, league: "L" + lid, kickoff: iso, ...(o || {}) });
    // 8/15 に開幕(10試合)。材料は 8/14 に作り直した(まだ5月まで)→ 比べる記録が無い = 数えない(遅れている、と言わない)
    const opening = Array.from({ length: 10 }, () => mk(39, "2026-08-15T14:00:00Z"));
    const a = sc.corpusFreshness(base, opening, { nowMs: now, learnedIds: [39, 2] });
    assert.deepStrictEqual([a.checked, a.leagues, a.stale.length, a.missing.length], [true, 0, 0, 0]);
    // 次の作り直し(8/17)で開幕節が入っていれば ok。入っていなければ stale(= 本当に取りこぼしている)
    const later = Date.parse("2026-08-18T01:00:00Z");
    // (作り直しは、開幕節のキックオフの 38時間後 = 比べる範囲に入る)
    const okc = sc.corpusFreshness({ ...base, builtAt: "2026-08-17T04:00:00Z", byLeague: { ...base.byLeague, 39: { n: 1810, to: "2026-08-15", season: 2026, seasonN: 10 } } }, opening, { nowMs: later, learnedIds: [39] });
    assert.deepStrictEqual([okc.leagues, okc.ok, okc.stale.length], [1, 1, 0]);
    const bad = sc.corpusFreshness({ ...base, builtAt: "2026-08-17T04:00:00Z" }, opening, { nowMs: later, learnedIds: [39] });
    assert.deepStrictEqual([bad.leagues, bad.stale.length, bad.stale[0].leagueId, bad.stale[0].lagDays], [1, 1, 39, 83]);
    // 2試合しか無い大会・22日より前の記録・親善試合(official:false)・答え合わせ前・リーグの番号が無い記録は数えない
    const few = [mk(2, "2026-08-12T19:00:00Z"), mk(2, "2026-08-13T19:00:00Z"),
      ...Array.from({ length: 5 }, () => mk(39, "2026-07-20T14:00:00Z")), ...Array.from({ length: 5 }, () => mk(39, "2026-08-12T14:00:00Z", { official: false })),
      ...Array.from({ length: 5 }, () => mk(39, "2026-08-12T14:00:00Z", { resolved: false })), ...Array.from({ length: 5 }, () => mk(null, "2026-08-12T14:00:00Z")), null];
    const c = sc.corpusFreshness({ ...base, builtAt: "2026-08-15T01:00:00Z" }, few, { nowMs: now, learnedIds: [39, 2] });
    assert.deepStrictEqual([c.checked, c.leagues, c.stale.length], [true, 0, 0]);
    // 学習していない大会(材料に無い・learnedIds にも無い)は見ない。学習しているのに材料に1試合も無いリーグは missing
    const un = Array.from({ length: 6 }, () => mk(777, "2026-08-10T14:00:00Z"));
    assert.deepStrictEqual(sc.corpusFreshness({ ...base, builtAt: "2026-08-15T01:00:00Z" }, un, { nowMs: now, learnedIds: [39] }).leagues, 0);
    const miss = sc.corpusFreshness({ ...base, builtAt: "2026-08-15T01:00:00Z" }, un, { nowMs: now, learnedIds: [39, 777] });
    assert.deepStrictEqual(miss.missing, [{ leagueId: 777, league: "L777", records: 6, recordsTo: "2026-08-10" }]); assert.strictEqual(miss.leagues, 1);
  });
  await t("E4 点検できない回は checked:false と理由(材料が無い・記録の一覧が無い)。作り直した時刻が分からなければ「3日前」と仮定する。延期などの数日のずれは遅れに数えない", () => {
    assert.deepStrictEqual(sc.corpusFreshness(null, [], { nowMs: NOW_E }), { v: 1, checked: false, builtAt: null, comparedUntil: null, leagues: 0, ok: 0, stale: [], missing: [], maxLagDays: null, reason: "no_corpus" });
    assert.strictEqual(sc.corpusFreshness({ byLeague: {} }, [], { nowMs: NOW_E }).reason, "no_corpus");
    assert.strictEqual(sc.corpusFreshness({ byLeague: { 39: { n: 1, to: "2026-12-01" } } }, null, { nowMs: NOW_E }).reason, "no_records");
    const noBuilt = sc.corpusFreshness({ byLeague: { 39: { n: 10, to: "2026-11-01", season: 2026, seasonN: 10 } } }, manyRecs(39, [6, 7], 3), { nowMs: NOW_E, learnedIds: [39] });
    assert.strictEqual(noBuilt.builtAt, null); assert.strictEqual(noBuilt.comparedUntil, new Date(NOW_E - 3 * DAY - 36 * 3600000).toISOString());
    assert.deepStrictEqual([noBuilt.leagues, noBuilt.stale.length, noBuilt.stale[0].lagDays], [1, 1, 39]);
    // 14日までのずれは ok・15日から stale
    const mkC = (to) => ({ builtAt: "2026-12-15T01:00:00Z", byLeague: { 39: { n: 10, to, season: 2026, seasonN: 10 } } });
    const recs = manyRecs(39, [5], 4); // 12/11 の試合
    assert.strictEqual(sc.corpusFreshness(mkC("2026-11-27"), recs, { nowMs: NOW_E, learnedIds: [39] }).stale.length, 0, "14日のずれを遅れに数えた");
    assert.strictEqual(sc.corpusFreshness(mkC("2026-11-26"), recs, { nowMs: NOW_E, learnedIds: [39] }).stale.length, 1, "15日のずれを遅れに数えない");
    assert.deepStrictEqual([sc.RECENT_DAYS, sc.MIN_RECORDS, sc.STALE_LAG_DAYS, sc.SETTLE_HOURS], [21, 3, 14, 36]);
  });
  await t("E5 毎日の学習のつなぎ込み: 材料の中身(④-b)→ 点検 → 成長ログと日次の報告。遅れていれば痕跡(corpus_stale_leagues)。同じ日の再実行では、点検できた回を残す", () => {
    const mtSrc = fs.readFileSync(learnPath("modelTuning.js"), "utf8");
    assert.ok(mtSrc.includes("opts.info.corpusByLeague = { partial: safeMode, builtAt: (ds.meta && typeof ds.meta.builtAt === \"string\") ? ds.meta.builtAt : null, byLeague: sanityChecks.corpusByLeagueOf(ds.rows) };"));
    assert.ok(mtSrc.includes("if (out && typeof out === \"object\" && info.corpusByLeague) out.corpusByLeague = info.corpusByLeague;"));
    assert.ok(dailyJobSrc.includes("corpusFreshnessToday = sanityChecks.corpusFreshness(modelTuning.corpusByLeague, recentForFailures, { nowMs: runAt.getTime(), learnedIds: activeLeagueIds() });"));
    assert.ok(dailyJobSrc.includes("if (!recentRecordsReadFailed && modelTuning && modelTuning.corpusByLeague) {"), "一覧を読めなかった回にも点検している(0件と取り違える)");
    assert.ok(dailyJobSrc.includes("warn(`corpus_stale_leagues:${[...corpusFreshnessToday.stale, ...corpusFreshnessToday.missing].map((x) => x.leagueId).slice(0, 12).join(\",\")}`);"));
    assert.ok(dailyJobSrc.includes('catch (e) { warn("corpus_freshness_failed", e); corpusFreshnessToday = null; }'), "失敗の痕跡を残していない");
    assert.ok(dailyJobSrc.includes("    corpusFreshness: corpusFreshnessToday,\n") && dailyJobSrc.includes("      corpusByLeague: modelTuning.corpusByLeague ?? null,\n"));
    assert.ok(dailyJobSrc.includes("corpusFreshness: (current.corpusFreshness && current.corpusFreshness.checked) ? current.corpusFreshness : (previous.corpusFreshness || current.corpusFreshness || null),"));
    assert.ok(serverSrc.includes("          corpusFreshness: g.corpusFreshness || null,\n"), "日次の報告に出していない");
    // 同じ日の再実行の合算: 点検できた回のものを残す(あとの回が点検できなくても、前の回の結果を消さない)
    const { mergeGrowthLogs } = require(learnPath("dailyJob.js"));
    const checked = { v: 1, checked: true, stale: [{ leagueId: 98 }], missing: [] };
    const prev = { date: "2026-12-16", runsToday: 1, corpusFreshness: checked };
    assert.deepStrictEqual(mergeGrowthLogs(prev, { date: "2026-12-16", corpusFreshness: null }).corpusFreshness, checked);
    assert.deepStrictEqual(mergeGrowthLogs(prev, { date: "2026-12-16", corpusFreshness: { v: 1, checked: false, reason: "no_corpus" } }).corpusFreshness, checked);
    assert.deepStrictEqual(mergeGrowthLogs(prev, { date: "2026-12-16", corpusFreshness: { v: 1, checked: true, stale: [], missing: [] } }).corpusFreshness, { v: 1, checked: true, stale: [], missing: [] }, "あとの回が点検できたのに、前の回のものを残した");
    assert.deepStrictEqual(mergeGrowthLogs({ date: "2026-12-16" }, { date: "2026-12-16", corpusFreshness: { v: 1, checked: false, reason: "no_corpus" } }).corpusFreshness, { v: 1, checked: false, reason: "no_corpus" });
    assert.strictEqual(mergeGrowthLogs({ date: "2026-12-16" }, { date: "2026-12-16" }).corpusFreshness, null);
  });
  await t("E6 遅れを見つけたら、利用者に見える記録(学習ダッシュボードの「本日の記録」)にも残す: 分類の規則 corpusStale(影響あり)が意味を説明する", () => {
    const hc = require(learnPath("healthCheck.js"));
    const ids = hc.LEARN_ERROR_RULES.map((x) => x.id);
    const rule = hc.LEARN_ERROR_RULES.find((x) => x.id === "corpusStale");
    assert.ok(rule && rule.level === "impact", "規則が無い・「影響あり」になっていない");
    assert.ok(ids.indexOf("corpusStale") < ids.indexOf("fetchFailed"), "受け皿(fetchFailed)より後ろにある: " + ids.join(","));
    const stale = "corpus_stale_league:98(J1 League):lag=190d:records=2026-12-05:corpus=2026-05-29";
    const c = hc.classifyLearnErrors([stale, "corpus_missing_league:777(New Cup):records=2026-12-05", stale + "【2回】", "odds_failed:1:NO_ODDS", "standings_failed:39:HTTP_ERROR"]);
    const g = c.groups.find((x) => x.id === "corpusStale");
    assert.ok(g, "分類されていない: " + c.groups.map((x) => x.id).join(","));
    assert.deepStrictEqual([g.items.length, g.level], [3, "impact"]);
    assert.deepStrictEqual([c.impactCount, c.minorCount, c.total], [4, 1, 5]);
    assert.ok(/^本日、実際に取得できなかったものが4件あります。/.test(c.headlineJa), c.headlineJa);
    assert.ok(/学習の材料\(過去試合\)に入っていません$/.test(g.titleJa) && /シーズンの番号を付け替えた/.test(g.meaningJa) && /参考程度/.test(g.effectJa));
    assert.ok(!c.groups.some((x) => x.id === "unknown"), "「分類できなかった記録」に入った");
    // 痕跡(warnings)用の1行(corpus_stale_leagues:…)・点検そのものの失敗は、この規則の対象ではない(公開の画面に出さない記録)
    assert.ok(!rule.test.test("corpus_stale_leagues:98,39") && !rule.test.test("corpus_freshness_failed:x"));
    // 毎日の学習: 遅れているリーグ・入っていないリーグを、1リーグ1行で errors に足す(12リーグまで)
    assert.ok(dailyJobSrc.includes("for (const x of corpusFreshnessToday.stale.slice(0, 12)) errors.push(`corpus_stale_league:${x.leagueId}(${x.league || \"-\"}):lag=${x.lagDays}d:records=${x.recordsTo}:corpus=${x.corpusTo}`);"));
    assert.ok(dailyJobSrc.includes("for (const x of corpusFreshnessToday.missing.slice(0, 12)) errors.push(`corpus_missing_league:${x.leagueId}(${x.league || \"-\"}):records=${x.recordsTo}`);"));
  });

  // ========================================================================
  console.log("■ F. 切り分け表(learning/diagnosis.js 版2): リーグごとの行・AI が市場よりずっと弱いリーグ");
  const NOW_F = Date.parse("2026-12-16T00:00:00Z");
  let fid = 1;
  const drec = (o) => ({
    resolved: true, official: true, fixtureId: fid++, leagueId: o.lg, league: o.name === undefined ? ("League " + o.lg) : o.name, kickoff: new Date(NOW_F - (o.daysAgo ?? 3) * DAY).toISOString(),
    predictedWinner: o.pick || "home", actualWinner: o.actual, correct: (o.pick || "home") === o.actual,
    homeLambda: o.lam ? o.lam[0] : 1.6, awayLambda: o.lam ? o.lam[1] : 1.0, weightsSnapshot: { rho: 0, version: 40 },
    marketImplied: o.mkt === null ? null : (o.mkt || { homePct: 50, drawPct: 26, awayPct: 24 }),
    finalProbs: o.fin || { homeWin: 0.5, draw: 0.26, awayWin: 0.24 },
  });
  // AI = アウェイ・市場 = ホームの試合(公開している予想はホーム)
  const split = (lg, actual, o) => drec({ lg, actual, lam: [0.9, 1.7], mkt: { homePct: 46, drawPct: 27, awayPct: 27 }, fin: { homeWin: 0.42, draw: 0.27, awayWin: 0.31 }, ...(o || {}) });
  await t("F1 リーグごとの行(直近30日・全部): 試合の多い順・8試合以上・20リーグまで。公開している予想/AIだけ/市場だけを同じ試合で数える。直近7日には付けない", () => {
    const recs = [
      ...Array.from({ length: 12 }, (_, i) => drec({ lg: 39, actual: i < 8 ? "home" : "away", name: "Premier League" })),
      ...Array.from({ length: 9 }, (_, i) => split(98, i < 6 ? "home" : "away", { name: "J1 League" })),   // 市場(ホーム)6的中・AI(アウェイ)3的中
      ...Array.from({ length: 7 }, () => drec({ lg: 61, actual: "home" })),                                   // 7試合 = 行に出さない
      ...Array.from({ length: 8 }, () => drec({ lg: 140, actual: "draw", mkt: null })),                       // オッズなし
      ...Array.from({ length: 10 }, () => drec({ lg: 2, actual: "home", daysAgo: 40, name: "UEFA Champions League" })), // 30日より前
      drec({ lg: null, actual: "home" }),
    ];
    const d = dg.buildDiagnosis(recs, { nowMs: NOW_F });
    assert.strictEqual(d.v, 2); assert.strictEqual(dg.DIAGNOSIS_VERSION, 2);
    assert.strictEqual(d.periods.last7Days.byLeague, undefined, "直近7日にもリーグごとの行を付けた(表が大きくなる)");
    const L30 = d.periods.last30Days.byLeague;
    assert.deepStrictEqual(L30.map((x) => [x.leagueId, x.n]), [[39, 12], [98, 9], [140, 8]]);
    assert.deepStrictEqual(L30[0], { leagueId: 39, league: "Premier League", group: dg.groupOfLeague(39), n: 12, hits: 8, hitPct: 66.7, draws: 0,
      withOdds: { n: 12, pubHits: 8, aiHits: 8, mktHits: 8, pubHitPct: 66.7, aiHitPct: 66.7, mktHitPct: 66.7, aiOnly: 0, mktOnly: 0 } });
    assert.deepStrictEqual(L30[1].withOdds, { n: 9, pubHits: 6, aiHits: 3, mktHits: 6, pubHitPct: 66.7, aiHitPct: 33.3, mktHitPct: 66.7, aiOnly: 3, mktOnly: 6 });
    assert.deepStrictEqual([L30[2].n, L30[2].hits, L30[2].draws, L30[2].withOdds.n, L30[2].withOdds.aiHitPct], [8, 0, 8, 0, null], "オッズの無い試合は、withOdds に数えない(割合は null)");
    assert.deepStrictEqual(d.periods.all.byLeague.map((x) => [x.leagueId, x.n]), [[39, 12], [2, 10], [98, 9], [140, 8]], "記録の全部(試合の多い順・同数なら番号の小さい順)");
    // 期間ごとの合計は、これまでどおり(リーグの番号が無い記録も数える)
    assert.strictEqual(d.periods.last30Days.n, 12 + 9 + 7 + 8 + 1); assert.strictEqual(d.periods.all.n, recs.length);
    // 20リーグまで
    const many = []; for (let lg = 300; lg < 325; lg++) for (let i = 0; i < 8 + (lg % 3); i++) many.push(drec({ lg, actual: "home" }));
    const dm = dg.buildDiagnosis(many, { nowMs: NOW_F });
    assert.strictEqual(dm.periods.last30Days.byLeague.length, 20); assert.strictEqual(dg.MAX_LEAGUES, 20); assert.strictEqual(dg.MIN_LEAGUE_N, 8);
    assert.ok(dm.periods.last30Days.byLeague.every((x, i, arr) => i === 0 || arr[i - 1].n > x.n || (arr[i - 1].n === x.n && arr[i - 1].leagueId < x.leagueId)), "並びが違う");
  });
  await t("F2 AI が市場よりずっと弱いリーグ(aiBelowMarket): オッズありが 30試合以上・差が 8ポイント以上・偶然とは考えにくい(z が 2 以上)ときだけ", () => {
    const league = (lg, same, mktOnly, aiOnly, both0) => [
      ...Array.from({ length: same }, () => drec({ lg, actual: "home" })),          // どちらも当たり
      ...Array.from({ length: mktOnly }, () => split(lg, "home")),                    // 市場だけ当たり
      ...Array.from({ length: aiOnly }, () => split(lg, "away")),                     // AI だけ当たり
      ...Array.from({ length: both0 }, () => drec({ lg, actual: "draw" })),          // どちらも外れ
    ];
    const recs = [
      ...league(98, 12, 14, 2, 12),   // 40試合: AI 14/40 = 35.0%・市場 26/40 = 65.0% → 差 −30pt・z = (14−2)/√16 = 3.0 → 載る
      ...league(39, 20, 5, 4, 11),    // 40試合: 差 −2.5pt → 載らない
      ...league(61, 10, 9, 5, 6),     // 30試合: 差 −13.3pt・z = 4/√14 = 1.07 → 偶然の範囲 → 載らない
      ...league(140, 8, 10, 0, 11),   // 29試合: 30試合に届かない → 載らない
      ...league(78, 10, 2, 14, 14),   // 40試合: AI のほうが強い → 載らない
    ];
    const d = dg.buildDiagnosis(recs, { nowMs: NOW_F });
    assert.deepStrictEqual(d.aiBelowMarket, [{ leagueId: 98, league: "League 98", n: 40, aiHitPct: 35, mktHitPct: 65, gapPt: -30, z: 3 }]);
    assert.deepStrictEqual([dg.WEAK_MIN_ODDS_N, dg.WEAK_GAP_PT, dg.WEAK_MIN_Z], [30, 8, 2]);
    // ちょうど境目: 差 −8pt(50試合で AI 20・市場 24 → 4試合の差)では z が足りない / 差が −7.5pt なら z があっても載らない
    const edge = dg.buildDiagnosis(league(98, 10, 8, 4, 28), { nowMs: NOW_F });  // 50試合: AI 14・市場 18 → −8pt・z = 4/√12 = 1.15
    assert.deepStrictEqual(edge.aiBelowMarket, []);
    const big = dg.buildDiagnosis(league(98, 30, 9, 0, 81), { nowMs: NOW_F });   // 120試合: AI 30・市場 39 → −7.5pt・z = 3.0
    assert.deepStrictEqual(big.aiBelowMarket, [], "差が 8ポイントに届かないのに載せた");
    const big2 = dg.buildDiagnosis(league(98, 30, 10, 0, 80), { nowMs: NOW_F }); // 120試合: −8.3pt・z = 3.16 → 載る
    assert.deepStrictEqual(big2.aiBelowMarket.map((x) => [x.leagueId, x.gapPt, x.z]), [[98, -8.3, 3.16]]);
    // 記録が無い・古い記録だけのときは空
    assert.deepStrictEqual(dg.buildDiagnosis([], { nowMs: NOW_F }).aiBelowMarket, []);
    assert.deepStrictEqual(dg.buildDiagnosis(league(98, 12, 14, 2, 12).map((r) => ({ ...r, kickoff: new Date(NOW_F - 45 * DAY).toISOString() })), { nowMs: NOW_F }).aiBelowMarket, []);
  });

  // ========================================================================
  console.log("■ H. 見出しの集計(learning/headlineStats.js 版2): 自信ランクごとの件数・自信のある予想・見出しの主役");
  const TODAY = "2026-12-16";
  const jstKey = (ms) => new Date(ms + 9 * 3600000).toISOString().slice(0, 10);
  const dkJst = (iso) => jstKey(Date.parse(iso));
  const hrec = (key, o) => {
    const c = o || {};
    return {
      fixtureId: fid++, resolved: true, resolvedAt: new Date(Date.parse(`${key}T00:00:00+09:00`) + 9 * 3600000).toISOString(),
      predictedWinner: c.p || "home", actualWinner: c.a || "home", correct: (c.p || "home") === (c.a || "home"),
      official: c.official === undefined ? true : c.official, learnedCompetition: c.learned === undefined ? true : c.learned,
      league: "Premier League", homeTeamEn: "A", awayTeamEn: "B",
      ...(c.rank === undefined ? {} : { tier: c.rank === "bad" ? { rank: "Z", conf: 0.7 } : c.rank === "str" ? "S" : { rank: c.rank, conf: 0.6 } }),
    };
  };
  const batch = (key, rank, n, hits, o) => Array.from({ length: n }, (_, i) => hrec(key, { rank, a: i < hits ? "home" : "away", ...(o || {}) }));
  await t("H1 窓ごとに、学習した大会の公式戦を「予想を出した時点のランク」で数える(S・A・B・自信なし・刻印なし)。合計 = 学習した大会の件数", () => {
    assert.strictEqual(hs.HEADLINE_VERSION, 2);
    assert.deepStrictEqual(hs.CONFIDENT_RANKS, ["S", "A", "B"]); assert.deepStrictEqual(hs.TIER_KEYS, ["S", "A", "B", "skip", "none"]); assert.strictEqual(hs.MIN_CONFIDENT_FOR_HEADLINE, 20);
    const recs = [
      ...batch(TODAY, "S", 10, 8), ...batch(TODAY, "A", 8, 5), ...batch(hs.shiftDateKey(TODAY, -10), "B", 12, 6), ...batch(TODAY, "skip", 20, 8),
      ...batch(TODAY, undefined, 3, 1),                                   // 刻印の無い記録(v104.1 より前・学習していない大会だった記録など)
      ...batch(TODAY, "bad", 2, 2), ...batch(TODAY, "str", 1, 1),         // 形の違う刻印 → 刻印なしに数える(あとから付け直さない)
      ...batch(TODAY, "S", 4, 4, { learned: false }),                     // 学習していない大会 → ランクの集計に入れない
      ...batch(TODAY, "S", 5, 5, { official: false }),                    // 親善試合 → 入れない
      ...batch(hs.shiftDateKey(TODAY, -40), "S", 9, 9),                   // 30日より前 → 入れない
    ];
    const doc = hs.buildHeadline(recs, { todayKey: TODAY, dateKeyOf: dkJst });
    assert.strictEqual(doc.v, 2);
    const w30 = doc.windows.d30, w7 = doc.windows.d7;
    assert.deepStrictEqual(w30.tiers, { S: { n: 10, hits: 8 }, A: { n: 8, hits: 5 }, B: { n: 12, hits: 6 }, skip: { n: 20, hits: 8 }, none: { n: 6, hits: 4 } });
    assert.deepStrictEqual(w7.tiers, { S: { n: 10, hits: 8 }, A: { n: 8, hits: 5 }, B: { n: 0, hits: 0 }, skip: { n: 20, hits: 8 }, none: { n: 6, hits: 4 } });
    for (const w of [w30, w7]) {
      const tn = hs.TIER_KEYS.reduce((a, k) => a + w.tiers[k].n, 0), th = hs.TIER_KEYS.reduce((a, k) => a + w.tiers[k].hits, 0);
      assert.deepStrictEqual([tn, th], [w.learned.n, w.learned.hits], "ランクごとの合計が、学習した大会の件数と合わない");
    }
    assert.strictEqual(hs.isCurrentDoc(JSON.parse(JSON.stringify(doc))), true);
    // 小さな形(読みながら小さくする)にもランクが入る
    assert.strictEqual(hs.slimRecord(hrec(TODAY, { rank: "A" }), dkJst).rk, "A");
    assert.strictEqual(hs.slimRecord(hrec(TODAY, { rank: "skip" }), dkJst).rk, "skip");
    assert.strictEqual(hs.slimRecord(hrec(TODAY, {}), dkJst).rk, null); assert.strictEqual(hs.slimRecord(hrec(TODAY, { rank: "bad" }), dkJst).rk, null);
  });
  await t("H2 要約: 自信のある予想(S・A・B)の件数と的中率・ランクごとの的中率。見出しの主役は、自信のある予想が直近30日に 20件以上あるときだけ confident", () => {
    const mk = (nConf) => hs.summarizeHeadline(hs.buildHeadline([...batch(TODAY, "S", 5, 4), ...batch(TODAY, "A", 5, 3), ...batch(TODAY, "B", nConf - 10, nConf - 14), ...batch(TODAY, "skip", 30, 12)], { todayKey: TODAY, dateKeyOf: dkJst }));
    const s20 = mk(20);
    assert.strictEqual(s20.available, true); assert.strictEqual(s20.v, 2); assert.strictEqual(s20.scope, "learned"); assert.strictEqual(s20.minConfident, 20);
    assert.deepStrictEqual(s20.d30.confident, { ranks: ["S", "A", "B"], n: 20, hits: 13, misses: 7, hitRatePct: 65 });
    assert.deepStrictEqual(s20.d30.tiers, { S: { n: 5, hits: 4, hitRatePct: 80 }, A: { n: 5, hits: 3, hitRatePct: 60 }, B: { n: 10, hits: 6, hitRatePct: 60 }, skip: { n: 30, hits: 12, hitRatePct: 40 }, none: { n: 0, hits: 0, hitRatePct: null } });
    assert.deepStrictEqual([s20.d30.learned.n, s20.d30.learned.hits, s20.d30.learned.hitRatePct], [50, 25, 50], "全試合の数字は、これまでどおり(自信なしも入る)");
    assert.strictEqual(s20.main, "confident");
    assert.strictEqual(mk(19).main, "all", "19件で、自信のある予想を見出しにした(少ない件数の割合を大きく出さない)");
    // 学習した大会が無く、公式戦全体が主役のときは all(ランクは学習した大会の試合にだけ付く)
    const off = hs.summarizeHeadline(hs.buildHeadline(batch(TODAY, "S", 30, 20, { learned: false }), { todayKey: TODAY, dateKeyOf: dkJst }));
    assert.deepStrictEqual([off.scope, off.main, off.d30.confident.n], ["official", "all", 0]);
    // 刻印の無い記録だけ(古い記録)→ all。自信のある予想は 0件(割合は null)
    const old = hs.summarizeHeadline(hs.buildHeadline(batch(TODAY, undefined, 40, 20), { todayKey: TODAY, dateKeyOf: dkJst }));
    assert.deepStrictEqual([old.main, old.d30.confident.n, old.d30.confident.hitRatePct, old.d30.tiers.none.n], ["all", 0, null, 40]);
    // 成長ログ・日次の報告の短い要約にも、自信のある予想と主役が入る
    const brief = hs.briefOf(hs.buildHeadline([...batch(TODAY, "S", 12, 9), ...batch(TODAY, "B", 10, 5), ...batch(TODAY, "skip", 18, 6)], { todayKey: TODAY, dateKeyOf: dkJst }));
    assert.deepStrictEqual([brief.main, brief.d30.confident, brief.d30.n, brief.d30.hits], ["confident", { n: 22, hits: 14, hitRatePct: 63.6 }, 40, 20]);
  });
  await t("H3 前の版(1)の保存・ランクの数の無い保存・合計の合わない保存は「この版の形ではない」(= 起動のあとに作り直す・画面はこれまでの見出しのまま)", () => {
    const doc = hs.buildHeadline([...batch(TODAY, "S", 12, 9), ...batch(TODAY, "skip", 18, 6)], { todayKey: TODAY, dateKeyOf: dkJst });
    const clone = () => JSON.parse(JSON.stringify(doc));
    const v1 = clone(); v1.v = 1; delete v1.windows.d30.tiers; delete v1.windows.d7.tiers; // v103.1〜v105.1 が保存した形
    const noTiers = clone(); delete noTiers.windows.d7.tiers;
    const badSum = clone(); badSum.windows.d30.tiers.S.n += 1;
    const badHits = clone(); badHits.windows.d30.tiers.S.hits = badHits.windows.d30.tiers.S.n + 1;
    const noKey = clone(); delete noKey.windows.d30.tiers.none;
    for (const [name, bad] of [["版1", v1], ["ランクの数が無い", noTiers], ["合計が合わない", badSum], ["的中が件数より多い", badHits], ["区分が欠けている", noKey], ["版3", { ...clone(), v: 3 }]]) {
      assert.strictEqual(hs.isCurrentDoc(bad), false, name);
      const s = hs.summarizeHeadline(bad);
      assert.strictEqual(s.available, false, name); assert.ok(/次の毎日の学習/.test(s.reasonJa));
    }
    assert.strictEqual(hs.isCurrentDoc(clone()), true);
  });

  // ========================================================================
  console.log("■ G. 毎日の学習を通しで(J1 の世界: 試合の番号は 2027・番号 2026 は特別大会)");
  const { runDailyLearning } = require(learnPath("dailyJob.js"));
  // 取り直しに要る数は 80 + 予備 2。何も設定しないと無料プランの想定(学習に 80件)で動いて取り直しを見送るので、本番と同じ有料プランの枠で動かす
  process.env.API_DAILY_BUDGET = "7500";
  /** 毎日の学習に渡す、提供元のにせもの。o.noCurrentJ1 = 番号 2027 の過去試合を返さない(= v105 までの本番と同じ材料になる) */
  function makeDailyWorld(nowD, o) {
    const opt = o || {};
    const ids = new Map(); let nextId = 1000;
    const idOf = (name) => { if (!ids.has(name)) ids.set(name, nextId++); return ids.get(name); };
    const calls = [];
    const backfill = makeBackfillApi({ only: [], j1NoCurrent: !!opt.noCurrentJ1, nowMs: nowD.getTime() }).api;
    // 直近の試合: J1(番号 2027)が10試合。o.observe39 のときは、いちばん古い所に、番号 2027 が付いたプレミア(39)の試合を1つ混ぜる
    //   (= 提供元が、決まりと違う番号を付けたリーグ。その日に見た番号として、過去試合の取り込みへ渡るかの確かめ用)
    const lastList = (teamId) => Array.from({ length: opt.observe39 ? 11 : 10 }, (_, i) => ({
      fixture: { id: teamId * 100 + i, date: new Date(nowD.getTime() - (i * 7 + 4) * DAY).toISOString(), status: { short: "FT" } },
      league: i === 10 ? { id: 39, name: "Premier League", country: "England", season: 2027, round: "Regular Season - 1" } : { id: J1, name: "J1 League", country: "Japan", season: 2027, round: "Regular Season - " + (19 - i) },
      teams: { home: { id: teamId, name: "T" + teamId }, away: { id: 9000 + i, name: "Opp" + i } }, goals: { home: 2, away: 1 },
    }));
    // 順位表: 番号 2027 = 今季(19試合)・番号 2026 = 特別大会(18試合・勝点が違う)。どちらを引いたかが、予想の値で分かる
    const table = (sn) => [...Array.from({ length: 400 }, (_, i) => 1000 + i), 4242].map((tid, i) => ({ rank: i + 1, team: { id: tid }, points: (sn === 2027 ? 30 : 45) - (i % 20), all: { played: sn === 2027 ? 19 : 18, goals: { for: 20, against: 15 } } }));
    const api = async (ep, p) => {
      calls.push({ ep, p: { ...(p || {}) } });
      if (ep === "/fixtures" && p.team && p.last) return { response: lastList(Number(p.team)) };
      if (ep === "/fixtures" && p.team && p.next) {
        return { response: [{
          fixture: { id: 800000 + Number(p.team), date: new Date(nowD.getTime() + 30 * 3600000).toISOString(), status: { short: "NS" } },
          league: { id: J1, name: "J1 League", country: "Japan", season: 2027, round: "Regular Season - 20" },
          teams: { home: { id: Number(p.team), name: "T" + p.team }, away: { id: 4242, name: "RivalFC" } }, goals: { home: null, away: null },
        }] };
      }
      if (ep === "/fixtures" && p.league && p.season && !p.date) return backfill(ep, p);
      if (ep === "/standings") return { response: Number(p.league) === J1 ? [{ league: { id: J1, season: Number(p.season), standings: [table(Number(p.season))] } }] : [] };
      return { response: [] };
    };
    return { api, calls, idOf };
  }
  const NOW_G = D("2026-12-16T03:00:00Z");
  let storeG = null, firstG = null;
  await t("G1 最初の日(表がまだ無い): 今季の J1(番号 2027)を過去試合に取り込み、予想は今季の順位表・怪我人で作る。成長ログに材料の中身と点検の結果が残る", async () => {
    storeG = makeStore();
    const w = makeDailyWorld(NOW_G, { observe39: true });
    firstG = await runDailyLearning({ callApiFootball: w.api, resolveTeamId: async (name) => w.idOf(name), upstashEnabled: true, upstashCmd: storeG.cmd, upstashGetJSON: storeG.getJSON, upstashSetJSON: storeG.setJSON, now: () => NOW_G });
    hb.setActivatedLeagues([]);
    assert.strictEqual(firstG.ok, true, JSON.stringify(firstG).slice(0, 300));
    assert.ok(firstG.newPredictionsLogged > 0, "予想が1件も立っていない");
    // 過去試合: J1 は 2027〜2019・プレミアは 2026〜2022
    assert.deepStrictEqual(seasonCallsOf(w.calls.map((c) => [c.ep, c.p]), J1), [2027, 2026, 2025, 2024, 2023, 2022, 2021, 2020, 2019]);
    // プレミア: 決まりの番号は 2026〜2022。その日の試合の一覧に番号 2027 の試合があった → 2027 も取りに行く(見た番号を、取り込みへ渡している)
    assert.deepStrictEqual(seasonCallsOf(w.calls.map((c) => [c.ep, c.p]), 39), [2027, 2026, 2025, 2024, 2023, 2022], "その日に見た番号を、過去試合の取り込みへ渡していない");
    assert.deepStrictEqual(seasonCallsOf(w.calls.map((c) => [c.ep, c.p]), 140), [2026, 2025, 2024, 2023, 2022]);
    // 予想の記録: 順位・勝点は、番号 2027 の表(19試合)の値。特別大会の表(18試合)の値ではない
    const recKey = [...storeG.data.keys()].find((k) => /^learn:ownpred:\d+$/.test(k));
    assert.ok(recKey, "予想の記録が保存されていない");
    const rec = JSON.parse(storeG.data.get(recKey));
    assert.strictEqual(rec.leagueId, J1);
    const k = (rec.homeTeamId - 1000) % 20;
    assert.strictEqual(rec.supplied.standingsDiff, true);
    assert.ok(Math.abs(rec.features.standingsDiff - (-k / 19)) < 0.006, `順位・勝点の差: ${rec.features.standingsDiff}(今季の表なら ${(-k / 19).toFixed(3)}・特別大会の表なら ${(-k / 18).toFixed(3)})`);
    const stSeasons = [...new Set(w.calls.filter((c) => c.ep === "/standings" && Number(c.p.league) === J1).map((c) => Number(c.p.season)))];
    assert.ok(stSeasons.includes(2027), "番号 2027 の順位表を引いていない: " + stSeasons.join(","));
    const inj = [...new Set(w.calls.filter((c) => c.ep === "/injuries" && Number(c.p.team) === rec.homeTeamId).map((c) => Number(c.p.season)))];
    assert.deepStrictEqual(inj, [2027], "怪我人を引いたシーズン: " + inj.join(","));
    // リーグごとの今のシーズンの表・成長ログ
    const tbl = await storeG.getJSON(sr.SEASON_NOW_KEY);
    assert.deepStrictEqual(tbl.byLeague["98"], { s: 2027, d: "2026-12-12" });
    const g = await storeG.getJSON("learn:growthlog:latest");
    assert.ok(g && g.modelTuning && g.modelTuning.corpusByLeague, "成長ログに材料の中身が無い");
    assert.strictEqual(g.modelTuning.corpusByLeague.partial, false); assert.strictEqual(g.modelTuning.corpusByLeague.builtAt, NOW_G.toISOString());
    assert.deepStrictEqual([g.modelTuning.corpusByLeague.byLeague["98"].to, g.modelTuning.corpusByLeague.byLeague["98"].season, g.modelTuning.corpusByLeague.byLeague["98"].seasonN], ["2026-12-12", 2027, 190]);
    assert.ok(g.corpusFreshness && g.corpusFreshness.checked === true, JSON.stringify(g.corpusFreshness));
    assert.deepStrictEqual([g.corpusFreshness.stale, g.corpusFreshness.missing], [[], []]);
    assert.strictEqual(g.diagnosis.v, 2);
    assert.ok(!JSON.stringify(firstG.warnings).includes("corpus_stale_leagues"), "遅れていないのに痕跡を残した");
    assert.ok(![...(firstG.errors || []), ...(g.errors || [])].some((e) => /^corpus_(stale|missing)_league:/.test(String(e))), "遅れていないのに、利用者に見える記録に残した");
  });
  await t("G2 次の日(表ができたあと): 日付で引く処理(xG の収集)は、J1 を 2027 の1回で引く。取り直さない日は、過去試合を取りに行かない", async () => {
    const NEXT = new Date(NOW_G.getTime() + DAY);
    const w = makeDailyWorld(NEXT);
    const r = await runDailyLearning({ callApiFootball: w.api, resolveTeamId: async (name) => w.idOf(name), upstashEnabled: true, upstashCmd: storeG.cmd, upstashGetJSON: storeG.getJSON, upstashSetJSON: storeG.setJSON, now: () => NEXT });
    hb.setActivatedLeagues([]);
    assert.strictEqual(r.ok, true);
    const byDate = w.calls.filter((c) => c.ep === "/fixtures" && Number(c.p.league) === J1 && c.p.date).map((c) => Number(c.p.season));
    assert.ok(byDate.length >= 1 && byDate.every((sn) => sn === 2027), "日付で引いた J1 のシーズン: " + byDate.join(","));
    assert.strictEqual(w.calls.filter((c) => c.ep === "/fixtures" && c.p.league && c.p.season && !c.p.date).length, 0, "取り直さない日に、過去試合を取りに行った");
    // 取り直さない日も、材料の中身と点検は成長ログに残る(保存してある行を数える)
    const g = await storeG.getJSON("learn:growthlog:latest");
    assert.strictEqual(g.modelTuning.corpusByLeague.byLeague["98"].season, 2027);
    assert.strictEqual(g.modelTuning.corpusByLeague.builtAt, NOW_G.toISOString(), "作り直した時刻は、前の日のまま");
    assert.strictEqual(g.corpusFreshness.checked, true);
  });
  await t("G3 v105 までの本番と同じ材料(今季の J1 が入らない世界): 予想は J1 を出しているのに材料は6月まで → 点検が見つけ、痕跡と成長ログに残す", async () => {
    const st = makeStore();
    // 答え合わせ済みの J1 の予想(12/5・11/28・11/21 に 10試合ずつ)
    const recs = [];
    for (const dAgo of [10.9, 17.9, 24.9]) for (let i = 0; i < 10; i++) {
      recs.push(JSON.stringify({ fixtureId: 700000 + recs.length, resolved: true, resolvedAt: new Date(NOW_G.getTime() - (dAgo - 0.5) * DAY).toISOString(), kickoff: new Date(NOW_G.getTime() - dAgo * DAY).toISOString(),
        official: true, learnedCompetition: true, leagueId: J1, league: "J1 League", homeTeamEn: "A" + i, awayTeamEn: "B" + i, predictedWinner: "home", actualWinner: i % 2 ? "home" : "away", correct: !!(i % 2),
        homeLambda: 1.4, awayLambda: 1.1, weightsSnapshot: { rho: 0, version: 40 }, marketImplied: { homePct: 45, drawPct: 28, awayPct: 27 }, finalProbs: { homeWin: 0.45, draw: 0.28, awayWin: 0.27 } }));
    }
    // 学習している大会(プレミア = 39)の答え合わせ済みの予想が3試合あるのに、材料に1試合も無い(この世界の過去試合は J1 だけ)→「入っていない」
    for (let i = 0; i < 3; i++) {
      recs.push(JSON.stringify({ fixtureId: 710000 + i, resolved: true, resolvedAt: new Date(NOW_G.getTime() - 10.4 * DAY).toISOString(), kickoff: new Date(NOW_G.getTime() - 10.9 * DAY).toISOString(),
        official: true, learnedCompetition: true, leagueId: 39, league: "Premier League", homeTeamEn: "P" + i, awayTeamEn: "Q" + i, predictedWinner: "home", actualWinner: "home", correct: true,
        homeLambda: 1.4, awayLambda: 1.1, weightsSnapshot: { rho: 0, version: 40 }, marketImplied: { homePct: 45, drawPct: 28, awayPct: 27 }, finalProbs: { homeWin: 0.45, draw: 0.28, awayWin: 0.27 } }));
    }
    st.data.set("learn:ownpred:recent", recs);
    const w = makeDailyWorld(NOW_G, { noCurrentJ1: true });
    const r = await runDailyLearning({ callApiFootball: w.api, resolveTeamId: async (name) => w.idOf(name), upstashEnabled: true, upstashCmd: st.cmd, upstashGetJSON: st.getJSON, upstashSetJSON: st.setJSON, now: () => NOW_G });
    hb.setActivatedLeagues([]);
    assert.strictEqual(r.ok, true, JSON.stringify(r).slice(0, 300));
    const g = await st.getJSON("learn:growthlog:latest");
    assert.strictEqual(g.modelTuning.corpusByLeague.byLeague["98"].season, 2026, "この世界の前提(材料は特別大会まで)が崩れている");
    assert.strictEqual(g.corpusFreshness.checked, true);
    assert.strictEqual(g.corpusFreshness.stale.length, 1, JSON.stringify(g.corpusFreshness));
    const s0 = g.corpusFreshness.stale[0];
    assert.deepStrictEqual([s0.leagueId, s0.league, s0.records, s0.recordsTo], [J1, "J1 League", 20, "2026-12-05"]);
    assert.ok(s0.corpusTo < "2026-07-01" && s0.lagDays > 150, JSON.stringify(s0));
    assert.ok(JSON.stringify(r.warnings).includes("corpus_stale_leagues:98"), "痕跡に残っていない: " + JSON.stringify(r.warnings).slice(0, 300));
    // 利用者に見える記録(errors)にも、リーグごとに1行(遅れている J1・材料に1試合も無いプレミア)。分類は「影響あり」
    assert.deepStrictEqual(g.corpusFreshness.missing.map((x) => [x.leagueId, x.league, x.records, x.recordsTo]), [[39, "Premier League", 3, "2026-12-05"]]);
    const errsG3 = (r.errors || []).map(String);
    assert.ok(errsG3.includes(`corpus_stale_league:98(J1 League):lag=${s0.lagDays}d:records=2026-12-05:corpus=${s0.corpusTo}`), "遅れているリーグが errors に無い: " + JSON.stringify(errsG3).slice(0, 300));
    assert.ok(errsG3.includes("corpus_missing_league:39(Premier League):records=2026-12-05"), "入っていないリーグが errors に無い: " + JSON.stringify(errsG3).slice(0, 300));
    const clsG3 = require(learnPath("healthCheck.js")).classifyLearnErrors(g.errors).groups.find((x) => x.id === "corpusStale");
    assert.deepStrictEqual([clsG3 && clsG3.items.length, clsG3 && clsG3.level], [2, "impact"], "成長ログの errors が「影響あり」に分類されない");
    // 切り分け表のリーグごとの行にも J1 が出る(直近30日・30試合)
    const row = g.diagnosis.periods.last30Days.byLeague.find((x) => x.leagueId === J1);
    assert.deepStrictEqual([row.n, row.hits, row.league], [30, 15, "J1 League"]);
  });
  await t("G4 取り直しの日に、そのリーグの試合が1つも見えなくても: リーグごとの今のシーズンの表にある番号(プレミア = 2027 と書いた表)を取りに行く。表に無いリーグは決まりのまま", async () => {
    const st = makeStore();
    st.data.set(sr.SEASON_NOW_KEY, JSON.stringify({ v: 1, builtAt: new Date(NOW_G.getTime() - 3 * DAY).toISOString(), byLeague: { 39: { s: 2027, d: "2026-12-13" }, 140: { s: 2026, d: "2026-12-13" }, 78: { s: 2027, d: "2025-10-01" } } }));
    const w = makeDailyWorld(NOW_G); // その日の試合は J1 だけ(プレミアの試合は見えない)
    const r = await runDailyLearning({ callApiFootball: w.api, resolveTeamId: async (name) => w.idOf(name), upstashEnabled: true, upstashCmd: st.cmd, upstashGetJSON: st.getJSON, upstashSetJSON: st.setJSON, now: () => NOW_G });
    hb.setActivatedLeagues([]);
    assert.strictEqual(r.ok, true, JSON.stringify(r).slice(0, 300));
    const calls = w.calls.map((c) => [c.ep, c.p]);
    assert.deepStrictEqual(seasonCallsOf(calls, 39), [2027, 2026, 2025, 2024, 2023, 2022], "表にある番号を取りに行っていない");
    assert.deepStrictEqual(seasonCallsOf(calls, 140), [2026, 2025, 2024, 2023, 2022], "表の番号が決まりと同じリーグ");
    assert.deepStrictEqual(seasonCallsOf(calls, 78), [2026, 2025, 2024, 2023, 2022], "古い表(いちばん新しい試合が400日より前)の番号を使った");
    assert.deepStrictEqual(seasonCallsOf(calls, J1), [2027, 2026, 2025, 2024, 2023, 2022, 2021, 2020, 2019]);
  });

  // ========================================================================
  console.log("■ V. 画面(index.html): 2つの数字(自信のある予想 / 全試合)・1週間の板・説明・リンク・AIの反省");
  const html = fs.readFileSync(findUp("index.html"), "utf8");
  const strip = (h) => String(h).replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
  const stripSp = (h) => String(h).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  function makeEl(id) {
    const listeners = {}; const attrs = {}; const classes = new Set();
    return {
      id, innerHTML: "", textContent: "", value: "", style: {}, children: [], dataset: {}, hidden: false,
      addEventListener(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
      querySelectorAll() { return []; }, querySelector() { return null; }, closest() { return null; }, matches() { return false; },
      setAttribute(k2, v) { attrs[k2] = String(v); }, getAttribute(k2) { return k2 in attrs ? attrs[k2] : null; },
      appendChild() {}, remove() {}, focus() {}, click() {}, scrollIntoView() {},
      classList: { toggle() {}, add(c) { classes.add(c); }, remove(c) { classes.delete(c); }, contains(c) { return classes.has(c); } },
    };
  }
  function loadApp(fetchStub) {
    const scripts = []; const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi; let mm;
    while ((mm = re.exec(html)) !== null) scripts.push(mm[1]);
    let code = scripts.reduce((a, b) => (b.length >= a.length ? b : a), "");
    code += `\nreturn { headlineView30, accWeekPanelHtml, accDuoHtml, accDefHtml, accuracyHeadlineHtml, accuracySplitHtml, applyReflHeadlineToHeroLink, renderReflectionsCard, renderHomeDataNotice,
      setRefl: (v, st) => { reflHeadlineForHero = v; reflHeadlineState = st; }, getRefl: () => reflHeadlineForHero };`;
    const els = new Map(); const getEl = (id) => { if (!els.has(id)) els.set(id, makeEl(id)); return els.get(id); };
    const document = { getElementById: getEl, documentElement: makeEl("html"), body: makeEl("body"), querySelectorAll() { return []; }, querySelector() { return makeEl("stub"); }, addEventListener() {}, createElement() { return makeEl("created"); } };
    const storage = { getItem: () => null, setItem() {}, removeItem() {} };
    const win = { navigator: { clipboard: { writeText: async () => {} } }, scrollTo() {}, location: { hash: "", origin: "http://x", pathname: "/" } };
    const fn = new Function("document", "window", "navigator", "fetch", "localStorage", "location", code);
    return { api: fn(document, win, win.navigator, fetchStub || (async () => { throw new Error("no network"); }), storage, win.location), getEl };
  }
  // 本番 12/16 の実測に合わせた形(直近30日: 全試合 927件中486件 = 52.4%・自信のある予想 499件中309件 = 61.9%。S 73.3%・A 62.4%・B 54.3%・自信なし 41.4%)
  const bk = (n, hits, draws, predDraws) => ({ n, hits, misses: n - hits, hitRatePct: n ? Math.round(hits / n * 1000) / 10 : null, draws, drawSharePct: n ? Math.round(draws / n * 1000) / 10 : null, predDraws });
  const tv = (n, hits) => ({ n, hits, hitRatePct: n ? Math.round(hits / n * 1000) / 10 : null });
  const HL2 = {
    available: true, v: 2, builtAt: "2026-12-16T04:10:00.000Z", builtBy: "daily", toDate: "2026-12-16", scope: "learned", main: "confident", minConfident: 20,
    d30: { days: 30, fromDate: "2026-11-17", toDate: "2026-12-16", coveredDays: 30, partial: false,
      learned: bk(927, 486, 198, 9), official: bk(1050, 548, 226, 9), unlearned: bk(123, 62, 28, 0), unofficial: bk(13, 6, 3, 0), all: bk(1063, 554, 229, 9),
      scoreline: { n: 1040, hits: 96, hitRatePct: 9.2 }, topReasons: [{ labelJa: "直近フォームを重視しすぎた", count: 290 }], misses: 509,
      tiers: { S: tv(150, 110), A: tv(117, 73), B: tv(232, 126), skip: tv(428, 177), none: tv(0, 0) },
      confident: { ranks: ["S", "A", "B"], n: 499, hits: 309, misses: 190, hitRatePct: 61.9 } },
    d7: { days: 7, fromDate: "2026-12-10", toDate: "2026-12-16", coveredDays: 7, partial: false,
      learned: bk(232, 114, 62, 2), official: bk(260, 127, 68, 2), unlearned: bk(28, 13, 6, 0), unofficial: bk(3, 2, 0, 0), all: bk(263, 129, 68, 2),
      scoreline: { n: 255, hits: 22, hitRatePct: 8.6 }, topReasons: [], misses: 134,
      tiers: { S: tv(40, 28), A: tv(30, 18), B: tv(46, 24), skip: tv(116, 44), none: tv(0, 0) },
      confident: { ranks: ["S", "A", "B"], n: 116, hits: 70, misses: 46, hitRatePct: 60.3 } },
  };
  // v103.1〜v105.1 のサーバーの応答(自信のある予想の数字が無い)。数字は HL2 と同じ
  const HL1 = JSON.parse(JSON.stringify(HL2)); HL1.v = 1; delete HL1.main; delete HL1.minConfident; for (const w of [HL1.d30, HL1.d7]) { delete w.tiers; delete w.confident; }
  const REFL = {
    ok: true, available: true, resolvedCount: 300, hitCount: 148, missCount: 152,
    streak: { official: { current: 1, best: 7, windowN: 297, noteJa: "連続的中は保存済みの直近297件の公式戦の実測です。" } },
    officialSummary: { n: 297, hits: 146, hitRatePct: 49.2, referenceN: 3, windowSize: 300, windowN: 300, windowNoteJa: "答え合わせ済みの直近300件(公式戦297件)の成績です。古い試合から順に入れ替わります(累計ではありません)。", noteJa: "公式戦のみの成績です。", scoreline: { n: 297, hits: 27, hitRatePct: 9.1, noteJa: "予想時に保存したスコア予想の採点です。" } },
    learnedSummary: { learned: { n: 269, hits: 133, hitRatePct: 49.4 }, unlearned: { n: 28, hits: 13, hitRatePct: 46.4 }, unofficial: { n: 3, hits: 2, hitRatePct: 66.7 }, learnedCount: 31, noteJa: "AIが過去試合を学習しているのは31大会です。" },
    items: [{ official: true, learnedCompetition: true, homeEn: "Lyon", awayEn: "Union St. Gilloise", league: "UEFA Europa League", leagueId: 3, kickoff: "2026-12-10T20:00:00+00:00", predictedJa: "Lyon勝利", actualJa: "引き分け", predictedScoreline: "1-0", actualScore: "2-2", reasons: [{ labelJa: "予想時にデータが足りなかった", detailJa: "" }] }],
    topReasons: [{ labelJa: "予想時にデータが足りなかった", count: 152 }],
    honestyJa: "理由は、答え合わせの時点で実測データから機械的に分類したものです。",
  };
  const fetchOf = (body) => async (url) => (String(url).includes("/reflections") ? { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) } : (() => { throw new Error("no network"); })());
  await t("V1 サーバーの集計を見出しの形にする: main = confident で数字がそろっていれば、2つ並べる形(duo)。自信のある予想 = S・A・B の合計", () => {
    const { api } = loadApp();
    const v = api.headlineView30(HL2);
    assert.strictEqual(v.duo, true); assert.strictEqual(v.mode, "d30"); assert.strictEqual(v.scope, "learned");
    assert.deepStrictEqual(v.confident, { n: 499, hits: 309, hitRatePct: 61.9 });
    assert.deepStrictEqual([v.hitRatePct, v.hits, v.n], [52.4, 486, 927], "全試合の数字は、これまでどおり");
    assert.deepStrictEqual(v.week, { n: 232, hits: 114, hitRatePct: 49.1, drawSharePct: 26.7, predDraws: 2, days: 7, partial: false, confident: { n: 116, hits: 70, hitRatePct: 60.3 } });
  });
  await t("V2 これまでの形のまま(duo にしない): main が all・main が無い(古いサーバー)・公式戦全体が主役・数字が欠けている/つじつまが合わない", () => {
    const { api } = loadApp();
    const c30 = (c) => ({ ...HL2, d30: { ...HL2.d30, confident: c } });
    for (const [name, h] of [["main = all", { ...HL2, main: "all" }], ["古いサーバー", HL1], ["main が別の値", { ...HL2, main: "x" }], ["公式戦全体が主役", { ...HL2, scope: "official" }],
      ["confident が無い", c30(undefined)], ["0件", c30({ n: 0, hits: 0, hitRatePct: null })], ["割合が無い", c30({ n: 499, hits: 309, hitRatePct: null })], ["的中が件数より多い", c30({ n: 10, hits: 11, hitRatePct: 110 })],
      ["全試合より多い", c30({ n: 928, hits: 309, hitRatePct: 33.3 })], ["的中が文字", c30({ n: 499, hits: "x", hitRatePct: 61.9 })]]) {
      const v = api.headlineView30(h);
      assert.ok(v, name + ": 見出しそのものが作れない"); assert.strictEqual(v.duo, false, name); assert.strictEqual(v.confident, null, name); assert.strictEqual(v.week.confident, null, name);
    }
    // 古いサーバーの応答では、ホームの見出し・板・リンクが v103.1 の形(1つの大きな数字)のまま
    api.setRefl(api.headlineView30(HL1), "ok");
    assert.strictEqual(strip(api.accuracyHeadlineHtml()), "🎯 このAIの的中率(実測): 52.4%直近30日 ・ 927件中486件的中 ・ 学習した大会の公式戦");
    const h1 = api.accuracySplitHtml();
    assert.ok(!h1.includes("acc-duo") && !h1.includes("acc-def") && h1.includes('<div class="acc-week"><div class="acc-week-h">直近1週間</div><div class="vz-kpi vz-2 vz-sm">'), "古いサーバーの応答で、板の形が変わった");
    assert.ok(stripSp(h1).includes("直近1週間 的中率 49.1 % 232件中114件的中") && /的中486件外れ441件/.test(strip(h1).replace(/\s/g, "")));
    // main = all(自信のある予想が少ない期間)でも、ホームのカードは同じ形・同じ文字
    api.setRefl(api.headlineView30({ ...HL2, main: "all" }), "ok");
    assert.strictEqual(api.accuracySplitHtml(), h1);
  });
  await t("V3 ホームのカード: 題の段は「期間 ・ 対象」。その下に、左 = 自信のある予想(ランク S・A・B)・右 = 全試合(自信なしも含む)を横に並べる(的中率・件数・棒)", () => {
    const { api } = loadApp();
    api.setRefl(api.headlineView30(HL2), "ok");
    const head = api.accuracyHeadlineHtml();
    assert.strictEqual(strip(head), "🎯 このAIの的中率(実測)直近30日 ・ 学習した大会の公式戦");
    assert.ok(!head.includes("acc-fig"), "題の段に大きな数字が残っている");
    const h = api.accuracySplitHtml();
    const duo = h.slice(h.indexOf('<div class="acc-duo">'), h.indexOf('<div class="acc-week'));
    const cols = duo.split('<span class="acc-duo-l">').slice(1);
    assert.strictEqual(cols.length, 2);
    assert.strictEqual(stripSp(cols[0]), "自信のある予想 (ランク S・A・B) 61.9 % 499件中309件的中");
    assert.strictEqual(stripSp(cols[1]), "全試合 (自信なしも含む) 52.4 % 927件中486件的中");
    assert.ok(cols[0].includes('<strong class="acc-fig">61.9<small>%</small></strong>') && cols[1].includes('<strong class="acc-fig acc-fig-side">52.4<small>%</small></strong>'), "左が大きな数字・右が横の数字になっていない");
    // 的中と外れの棒(それぞれの件数の割合)
    assert.ok(cols[0].includes('<i class="vz-hit" style="flex:309"></i><i class="vz-miss" style="flex:190"></i>'), cols[0].slice(-200));
    assert.ok(cols[1].includes('<i class="vz-hit" style="flex:486"></i><i class="vz-miss" style="flex:441"></i>'));
    assert.ok(!/NaN|undefined|null/.test(strip(h)), strip(h));
  });
  await t("V4 1週間の板(2つ並べるとき): 上と同じ並び(自信のある予想 / 全試合)+ 引き分けの割合の1行。ホームでは引き分けの説明は出さず、「ランク」の説明を1行", () => {
    const { api } = loadApp();
    api.setRefl(api.headlineView30(HL2), "ok");
    const h = api.accuracySplitHtml();
    assert.ok(h.includes('<div class="acc-week acc-week-duo"><div class="acc-week-h">直近1週間</div><div class="vz-kpi vz-2 vz-sm">'), "2つ並びの板になっていない");
    const sp = stripSp(h.slice(h.indexOf('<div class="acc-week')));
    assert.ok(sp.startsWith("直近1週間 自信のある予想 60.3 % 116件中70件的中 全試合 49.1 % 232件中114件的中 引き分けの割合 26.7 % 直近30日は21.4%"), sp);
    assert.ok(!h.includes("acc-week-note"), "ホームの板に引き分けの説明が出ている");
    assert.ok(h.endsWith('<div class="acc-def"><span>ランクは、試合の前にAIが付けたものです(結果を見てから付け直しません)。</span></div>'), h.slice(-200));
    // AIの反省の板(opts なし)には、引き分けの説明を出す
    const refl = api.accWeekPanelHtml(api.headlineView30(HL2));
    assert.ok(refl.includes('<div class="acc-week-note">AIが引き分けを予想するのはまれです(直近1週間は232試合中2試合)。引き分けが多い週は、そのぶん的中率が下がります。</div>'), refl.slice(-300));
    // その週に自信のある予想が無いとき・答え合わせした試合が無いとき
    const noConf = api.headlineView30({ ...HL2, d7: { ...HL2.d7, confident: { ranks: ["S", "A", "B"], n: 0, hits: 0, misses: 0, hitRatePct: null } } });
    assert.ok(stripSp(api.accWeekPanelHtml(noConf)).startsWith("直近1週間 自信のある予想 - 答え合わせした試合がありません 全試合 49.1 % 232件中114件的中"), stripSp(api.accWeekPanelHtml(noConf)));
    const noWeek = api.headlineView30({ ...HL2, d7: { ...HL2.d7, learned: bk(0, 0, 0, 0), confident: { ranks: ["S", "A", "B"], n: 0, hits: 0, misses: 0, hitRatePct: null } } });
    assert.strictEqual(stripSp(api.accWeekPanelHtml(noWeek)), "直近1週間 自信のある予想 - 答え合わせした試合がありません 全試合 - 答え合わせした試合がありません 引き分けの割合 - 直近30日は21.4%");
    // 記録の保存の上限で7日に届かないとき: 板の見出しは実際の日数
    assert.ok(stripSp(api.accWeekPanelHtml(api.headlineView30({ ...HL2, d7: { ...HL2.d7, coveredDays: 5, partial: true } }))).startsWith("直近5日 自信のある予想 60.3 %"));
  });
  await t("V5 予想カードのリンク: 「🙈 自信のある予想の的中率 61.9%(直近30日・309/499件)・全試合 52.4% — …」。これまでの形は、これまでどおり", () => {
    const { api, getEl } = loadApp();
    api.setRefl(api.headlineView30(HL2), "ok"); api.applyReflHeadlineToHeroLink();
    assert.strictEqual(getEl("predsToReflectionsLink").textContent, "🙈 自信のある予想の的中率 61.9%(直近30日・309/499件)・全試合 52.4% — 外れも含む全試合の採点記録を見る");
    api.setRefl(api.headlineView30(HL1), "ok"); api.applyReflHeadlineToHeroLink();
    assert.strictEqual(getEl("predsToReflectionsLink").textContent, "🙈 実測の的中率 52.4%(直近30日・486/927件)— 外れも含む全試合の採点記録を見る");
  });
  await t("V6 AIの反省: 見出しの帯に2つの数字・1週間の板(引き分けの説明つき)・「自信のある予想」の説明・自信ランク別の内訳(S・A・B・自信なし)。ほかの欄は、これまでどおり", async () => {
    const { api, getEl } = loadApp(fetchOf({ ...REFL, headline: HL2 }));
    await api.renderReflectionsCard();
    const out = getEl("reflectionsBody").innerHTML, s = strip(out), sp = stripSp(out);
    const hero = out.slice(out.indexOf('<div class="vz-hero vz-hero-ink vz-panel">'), out.indexOf('<div class="value-note vz-under">'));
    assert.ok(stripSp(hero).startsWith("学習した大会の的中率(勝敗) ・ 直近30日 自信のある予想 (ランク S・A・B) 61.9 % 499件中309件的中 全試合 (自信なしも含む) 52.4 % 927件中486件的中 ほかに親善試合など参考扱いが13件 直近1週間 自信のある予想 60.3 %"), stripSp(hero).slice(0, 260));
    assert.ok(!hero.includes('<div class="vz-fig">') && !hero.includes("・ほかに親善試合"), "これまでの形の大きな数字・「・」で始まる注記が残っている");
    assert.ok(hero.includes("acc-week-note"), "反省の板に引き分けの説明が無い");
    assert.ok(s.includes("答え合わせをした日で数えた、直近30日の成績です(毎日の学習のあとに更新。累計ではありません)。 (11/17〜12/16)"), s.slice(0, 900));
    assert.ok(s.includes("自信のある予想 = 試合の前に、AIがランク S・A・B を付けた予想です(結果を見てから付け直しません)。「自信なし」の試合は、全試合の数字にだけ入ります。"), "説明の1行が無い");
    // 自信ランク別の内訳(大会別の内訳の前)
    const i1 = out.indexOf("<span>自信ランク別の内訳</span>(<span>直近30日</span>)"), i2 = out.indexOf("<span>大会別の内訳</span>");
    assert.ok(i1 > 0 && i2 > i1, "自信ランク別の内訳が無い・順番が違う");
    const tiersSp = stripSp(out.slice(i1, i2));
    assert.strictEqual(tiersSp, "自信ランク別の内訳 ( 直近30日 ) S(確信) 110/150 73.3% A(有力) 73/117 62.4% B(やや優勢) 126/232 54.3% 自信なし 177/428 41.4%", tiersSp);
    // ほかの欄は、これまでどおり(直近30日の数字)
    assert.ok(sp.includes("学習していない大会(参考) 50.4 % (62/123件)") && sp.includes("連続的中の最長 7 連続 (保存範囲内)"), sp.slice(0, 1200));
    assert.ok(s.includes("大会別の内訳(直近30日)") && sp.includes("学習した大会(31大会) 486/927 52.4%"), sp);
    assert.ok(sp.includes("よく外す理由(直近30日の集計): 直近フォームを重視しすぎた 290件"), sp);
    assert.ok(!/NaN|undefined|null/.test(s), "おかしな文字が出ている");
    // ホームの見出しとリンクも、同じ集計から2つ並べる形になる
    assert.strictEqual(api.getRefl().duo, true);
    assert.ok(getEl("aiAccuracySplit").innerHTML.includes('<div class="acc-duo">') && getEl("predsToReflectionsLink").textContent.includes("自信のある予想の的中率 61.9%"));
  });
  await t("V7 AIの反省(これまでの形のまま): 古いサーバーの応答は v103.1 と1文字も変わらない。main = all のときは、見出しはこれまでどおり + 自信ランク別の内訳。刻印の無い記録は「ランクの記録なし」", async () => {
    const run = async (hl) => { const a = loadApp(fetchOf({ ...REFL, headline: hl })); await a.api.renderReflectionsCard(); return a.getEl("reflectionsBody").innerHTML; };
    const old = await run(HL1);
    assert.ok(strip(old).includes("学習した大会の的中率(勝敗) ・ 直近30日 52.4% (486/927件) ・ほかに親善試合など参考扱いが13件"), strip(old).slice(0, 200));
    assert.ok(!old.includes("acc-duo") && !old.includes("自信ランク別の内訳") && !old.includes("結果を見てから付け直しません"));
    // main = all: 見出しの帯・説明は古い形と同じ。足されるのは、自信ランク別の内訳だけ
    const allMain = await run({ ...HL2, main: "all" });
    assert.ok(!allMain.includes("acc-duo") && !allMain.includes("結果を見てから付け直しません"));
    const i1 = allMain.indexOf('<div class="vz-divide">\n      <h3 class="vz-h3"><span>自信ランク別の内訳</span>');
    assert.ok(i1 > 0, "main = all のときに、自信ランク別の内訳が無い");
    const i2 = allMain.indexOf('<div class="vz-divide">', i1 + 10);
    assert.strictEqual(allMain.slice(0, i1) + allMain.slice(i2), old, "main = all のときに、内訳のほかが変わった");
    // 刻印の無い記録があれば「ランクの記録なし」の行。ランクの付いた記録が1件も無ければ、欄ごと出さない
    const withNone = JSON.parse(JSON.stringify(HL2)); withNone.d30.tiers.none = tv(12, 5); withNone.d30.tiers.skip = tv(416, 172);
    assert.ok(stripSp(await run(withNone)).includes("自信なし 172/416 41.3% ランクの記録なし 5/12 41.7%"));
    const onlyNone = JSON.parse(JSON.stringify(HL2)); onlyNone.main = "all"; onlyNone.d30.tiers = { S: tv(0, 0), A: tv(0, 0), B: tv(0, 0), skip: tv(0, 0), none: tv(927, 486) };
    assert.ok(!(await run(onlyNone)).includes("自信ランク別の内訳"));
  });
  await t("V8 画面の作り: 2つ並べる部品の CSS(行をそろえる・狭い幅)・サービスワーカーの版・本体のスクリプトに構文の誤りが無い", () => {
    for (const css of [
      ".acc-duo { display: grid; grid-template-columns: minmax(0, 1.22fr) minmax(0, 1fr); grid-template-rows: repeat(4, auto); margin-top: 12px; }",
      ".acc-duo > div { display: grid; grid-template-rows: subgrid; grid-row: 1 / span 4; min-width: 0; }",
      ".acc-duo .acc-fig { display: block; align-self: end; font-size: 52px; font-weight: 800; line-height: 1.04; letter-spacing: -0.035em; margin-top: 4px; white-space: nowrap; }",
      ".acc-duo .acc-fig.acc-fig-side { font-size: 34px; font-weight: 700; letter-spacing: -0.025em; line-height: 1.1; padding-bottom: 3px; }",
      ".acc-week-duo .vz-kpi.vz-2 { grid-template-columns: minmax(0, 1.22fr) minmax(0, 1fr); grid-template-rows: repeat(3, auto); }",
      ".acc-duo-l::first-letter, .acc-week-duo .vz-kf > span:first-child::first-letter { text-transform: uppercase; }",
      "@supports not (grid-template-rows: subgrid) { .acc-duo > div, .acc-week-duo .vz-kf { display: block; } }",
      ".acc-duo .acc-fig { font-size: 44px; } .acc-duo .acc-fig.acc-fig-side { font-size: 30px; }",
    ]) assert.ok(html.includes(css), "CSS が無い: " + css);
    // これまでの見出し(1つの大きな数字)の CSS は変えていない
    assert.ok(html.includes(".acc-headline .acc-fig { display: block; font-size: 56px; font-weight: 800; line-height: 1.04; letter-spacing: -0.035em; margin-top: 3px; }"));
    assert.ok(html.includes("@media (max-width: 359px) { .acc-headline .acc-fig { font-size: 46px; } }"));
    assert.ok(html.indexOf("function accDuoHtml(") > html.indexOf("function accWeekPanelHtml(") && html.indexOf("function accuracyHeadlineHtml(") > html.indexOf("function accDuoHtml("));
    const sw = fs.readFileSync(findUp("sw.js"), "utf8");
    const mv = /CACHE_NAME = "soccer-ai-shell-v(\d+)"/.exec(sw);
    assert.ok(mv && Number(mv[1]) >= 1051, "サービスワーカーの版(画面を変えたので進める): " + (mv && mv[1]));
    loadApp(); // 構文の誤りがあれば、ここで例外になる
  });

  await t("V9 ホームの知らせ: 毎日の学習が「学習の材料の遅れ」を見つけた日だけ、的中率のカードのすぐ下に1行。ふだん・古いサーバー・分類が無いときは何も出さない", () => {
    const { api, getEl } = loadApp();
    const el = getEl("homeDataNotice"); el.hidden = true;
    const stale = { id: "corpusStale", level: "impact", titleJa: "予想しているリーグの最近の試合が、学習の材料(過去試合)に入っていません", meaningJa: "m", effectJa: "e",
      items: ["corpus_stale_league:98(J1 League):lag=190d:records=2026-12-13:corpus=2026-06-06", "corpus_missing_league:39(Premier League):records=2026-12-05"] };
    const other = { id: "odds", level: "minor", titleJa: "オッズを取得できなかった試合があります", meaningJa: "m", effectJa: "e", items: ["odds_failed:1:NO_ODDS"] };
    api.renderHomeDataNotice({ groups: [other, stale] });
    assert.strictEqual(el.hidden, false, "出ていない");
    assert.strictEqual(strip(el.innerHTML), "⚠️ 予想しているリーグの最近の試合が、学習の材料(過去試合)に入っていません(2件)「AIの裏側」で確かめる");
    assert.ok(el.innerHTML.includes('<button type="button" class="home-notice-b" id="homeDataNoticeBtn">'), "押す所が無い");
    assert.ok(!/corpus_stale_league|J1 League|lag=/.test(el.innerHTML), "技術的な記録を、ホームに出している");
    // 見出しに HTML の記号が入っていても、そのまま文字として出す
    api.renderHomeDataNotice({ groups: [{ ...stale, titleJa: "<b>x</b>" }] });
    assert.ok(el.innerHTML.includes("&lt;b&gt;x&lt;/b&gt;(2件)") && !el.innerHTML.includes("<b>x</b>"));
    // 出さない場合(前に出していた知らせも消す)
    for (const [name, c] of [["分類が無い", null], ["groups が無い", {}], ["groups が配列でない", { groups: "x" }], ["材料の遅れが無い", { groups: [other] }], ["記録が 0件", { groups: [{ ...stale, items: [] }] }],
      ["古い画面側の分類(id が無い)", { groups: [{ level: "impact", titleJa: stale.titleJa, items: stale.items }] }], ["見出しが無い", { groups: [{ id: "corpusStale", items: ["a"] }] }], ["空の行がまざる", { groups: [null, other] }]]) {
      api.renderHomeDataNotice({ groups: [stale] }); assert.strictEqual(el.hidden, false, name + ": 準備");
      api.renderHomeDataNotice(c);
      assert.strictEqual(el.hidden, true, name + ": 出したまま"); assert.strictEqual(el.innerHTML, "", name + ": 中身が残っている");
    }
    // 画面の作り: 的中率のカードのすぐ下に置く(ふだんは hidden)・hidden のときは表示しない・毎日の学習の記録を読んだあとに呼ぶ・読めなかったときは消す・押すと「AIの裏側」を開く
    assert.ok(/<div id="aiAccuracyDetails"[^>]*><\/div>\s*<\/div>\s*<div id="homeDataNotice" class="home-notice" role="status" hidden><\/div>/.test(html), "置き場所が、的中率のカードのすぐ下でない");
    assert.ok(html.includes("  .home-notice[hidden] { display: none; }"), "hidden のときも表示される(display: flex が勝つ)");
    assert.ok(/const errClass = classifyLearnErrors\(todayErrors, log\.errorClassification\);\s*renderHomeDataNotice\(errClass\);/.test(html), "記録を読んだあとに呼んでいない");
    assert.ok(html.includes("  if (!log || !log.configured || log.readFailed) renderHomeDataNotice(null);"), "記録を読めなかったときに消していない");
    assert.ok(html.includes('openHomeMode("backstage", { scroll: false });') && html.includes('const card = document.getElementById("growthLogCard");'));
  });

  // ========================================================================
  console.log("■ T. 新しい文が3言語で日本語を残さずに訳せる(画面に組み込みの辞書・言語パック)");
  const scriptsOf = (h) => { const re = /<script(?![^>]*\bsrc=)([^>]*)>([\s\S]*?)<\/script>/g; const out = []; let mm; while ((mm = re.exec(h))) { if (/application\/(ld\+)?json/.test(mm[1])) continue; out.push(mm[2]); } return out; };
  const ENGINE_SRC = scriptsOf(html).find((c) => c.includes("var X = {};") && c.includes("function add(map)"));
  const PACKS = {}; for (const l of ["en", "zh", "es"]) PACKS[l] = JSON.parse(fs.readFileSync(findUp("i18n." + l + ".json"), "utf8"));
  const loadEngine = (lang) => {
    const sandbox = {
      document: { readyState: "loading", addEventListener() {}, getElementById() { return null; }, querySelectorAll() { return []; }, querySelector() { return null; }, createElement() { return { setAttribute() {}, appendChild() {}, style: {} }; }, documentElement: { setAttribute() {}, lang: "ja" }, head: { appendChild() {} }, body: null },
      localStorage: { getItem: (k2) => (k2 === "appLang" ? lang : null), setItem() {}, removeItem() {} },
      location: { reload() {}, href: "http://localhost/" }, navigator: { language: "en" },
      console, setTimeout, clearTimeout, fetch: () => Promise.reject(new Error("no fetch")), TextDecoder, Uint8Array, Set, Map,
    };
    sandbox.window = sandbox; sandbox.self = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(ENGINE_SRC, sandbox, { filename: "i18n-engine.js" });
    sandbox.__i18nApplyPack(PACKS[lang]); sandbox.__i18nMemo(true);
    return sandbox;
  };
  const ENG = { en: loadEngine("en"), zh: loadEngine("zh"), es: loadEngine("es") };
  const JA_ANY = /[ぁ-んァ-ヶ一-龥々〆]/, KANA = /[ぁ-んァ-ヶ]/;
  const assertTranslated = (ja, numbers) => {
    for (const lang of ["en", "zh", "es"]) {
      const out = ENG[lang].t(ja);
      assert.ok(ENG[lang].__i18nFound(ja), `${lang}: 訳が無い: ${out} ← ${ja}`);
      assert.ok(!(lang === "zh" ? KANA : JA_ANY).test(out), `${lang}: 日本語が残っている: ${out} ← ${ja}`);
      assert.ok(!ENG[lang].__i18nHalf(ja), `${lang}: 半端な訳: ${out}`);
      for (const n of numbers || []) assert.ok(String(out).includes(String(n)), `${lang}: 「${n}」が訳に無い: ${out}`);
      if (lang === "zh") assert.strictEqual(String(ENG.zh.t(out)).trim(), String(out).trim(), "中国語: もう一度訳すと変わる: " + out);
    }
  };
  await t("T1 見出しの2つの数字・1週間の板・説明・リンク・AIの反省の文", () => {
    for (const [ja, nums] of [["自信のある予想", []], ["(ランク S・A・B)", ["S", "A", "B"]], ["全試合", []], ["(自信なしも含む)", []], ["499件中309件的中", [499, 309]], ["直近30日は21.4%", [30, "21.4"]],
      ["ランクは、試合の前にAIが付けたものです(結果を見てから付け直しません)。", []],
      ["自信のある予想 = 試合の前に、AIがランク S・A・B を付けた予想です(結果を見てから付け直しません)。「自信なし」の試合は、全試合の数字にだけ入ります。", ["S", "A", "B"]],
      ["🙈 自信のある予想の的中率 61.9%(直近30日・309/499件)・全試合 52.4% — 外れも含む全試合の採点記録を見る", ["61.9", 30, 309, 499, "52.4"]],
      ["ほかに親善試合など参考扱いが13件", [13]], ["自信ランク別の内訳", []], ["S(確信)", ["S"]], ["A(有力)", ["A"]], ["B(やや優勢)", ["B"]], ["自信なし", []], ["ランクの記録なし", []]]) assertTranslated(ja, nums);
    // リンクの数字の並びを取り違えていない(自信のある予想の率 → 日数 → 的中/件数 → 全試合の率)
    assert.strictEqual(ENG.en.t("🙈 自信のある予想の的中率 61.9%(直近30日・309/499件)・全試合 52.4% — 外れも含む全試合の採点記録を見る"), "🙈 Confident predictions: 61.9% hit rate (last 30 days, 309/499) · all matches 52.4% — see the full graded record, misses included");
    assert.strictEqual(ENG.en.t("全試合"), "all matches", "「全試合」は、文の途中でも使う小文字の訳(見出しのラベルでは CSS で先頭を大文字にする)");
  });
  await t("T2 サーバーが作る文: 過去試合を取り直した日の説明(リーグの数・シーズンの数)・会話の道具への注記", () => {
    assertTranslated(dsJ1.reasonJa.replace(/。.*$/, "。"), [15, 80]);
    assertTranslated("31リーグ・のべ163シーズンから42891試合を取得し、42010件の学習データを作りました(APIリクエスト163件)。", [31, 163, 42891, 42010]);
    assert.strictEqual(ENG.en.t("31リーグ・のべ163シーズンから42891試合を取得し、42010件の学習データを作りました(APIリクエスト163件)。"), "Fetched 42891 matches from 31 leagues (163 league seasons in total) and built 42010 training rows (163 API requests).");
    const note = (serverSrc.match(/noteJa: "(画面の見出し\(このAIの的中率\)と同じ数字。[^"]+)"/) || [])[1];
    assert.ok(note && note.includes("headlineMain が confident のとき") && note.includes("全試合を伏せない"), "会話の道具への注記が見つからない");
    assertTranslated(note, ["confidentPicks.hitRatePct", "headlineMain"]);
  });
  await t("T3 学習の材料の遅れの分類(見出し・意味・影響)が、3言語とも訳される", () => {
    const rule = require(learnPath("healthCheck.js")).LEARN_ERROR_RULES.find((x) => x.id === "corpusStale");
    assertTranslated(rule.titleJa); assertTranslated(rule.titleJa + "(2件)", [2]); assertTranslated(rule.meaningJa); assertTranslated(rule.effectJa);
    assert.strictEqual(ENG.en.t(rule.titleJa), "Recent matches of a league we predict are missing from the training data (past matches)");
    // ホームの知らせの押す所(「AIの裏側」の訳は、もっと見るの中のボタン「🛠 AIの裏側」と同じ言葉)
    assertTranslated("「AIの裏側」で確かめる");
    assert.deepStrictEqual([ENG.en.t("「AIの裏側」で確かめる"), ENG.en.t("🛠 AIの裏側")], ["Check in “Behind the AI”", "🛠 Behind the AI"]);
  });

  // ========================================================================
  // S. その場の処理は、時計を 2026-12-16 に合わせた子のプロセスで
  if (!ONLY.size || ONLY.has("S")) {
    const child = spawnSync(process.execPath, [__filename], { env: { ...process.env, V106_PART: "server" }, encoding: "utf8", timeout: 280000 });
    process.stdout.write(child.stdout || "");
    if (child.stderr && child.status !== 0) process.stdout.write(child.stderr.split("\n").slice(-25).join("\n"));
    await t("S その場の処理(子のプロセス・時計 2026-12-16)がすべて通る", () => { assert.strictEqual(child.status, 0, "子のプロセスの失敗"); });
  }

  console.log(`\n=== 結果: ${pass}件成功 / ${fail}件失敗 ===`);
  process.exit(fail ? 1 : 0);
}

// ============================================================================
// S. その場の処理(server.js)。時計を 2026年12月16日 12:00(日本時間)に合わせて動かす
//   (J1 の番号の食い違いは「7〜12月に、翌年の番号の試合がある」ときに起きる。本物の日付に依らずに確かめる)
async function serverPart() {
  const RealDate = Date;
  const OFFSET = RealDate.parse("2026-12-16T03:00:00Z") - RealDate.now();
  class FakeDate extends RealDate {
    constructor(...a) { if (a.length === 0) super(RealDate.now() + OFFSET); else super(...a); }
    static now() { return RealDate.now() + OFFSET; }
  }
  global.Date = FakeDate;
  process.env.PORT = "0"; process.env.API_FOOTBALL_KEY = "k"; process.env.ANTHROPIC_API_KEY = "";
  process.env.UPSTASH_REDIS_REST_URL = "http://127.0.0.1:1"; process.env.UPSTASH_REDIS_REST_TOKEN = "t";
  process.env.RATE_LIMIT_PER_MINUTE = "100000"; process.env.SELF_HEAL_DAILY_LEARNING = "0"; process.env.LINEUP_WATCH = "0";
  process.env.PER_IP_HEAVY_CALLS_PER_DAY = "1000000"; process.env.DAILY_API_BUDGET = "100000"; process.env.SEARCH_LEAGUES = "39,253";
  process.env.LEARN_SWEEP_CHECK_INTERVAL_MS = "0"; process.env.STORE_QUOTA_STICKY_MS = "0";
  delete process.env.AUTO_COLLECT_SECRET;
  const http = require("http");
  const hs = require(learnPath("headlineStats.js"));
  const dg = require(learnPath("diagnosis.js"));
  const srv = require(path.join(S, "server.js"));
  const st = makeStore();
  const now = Date.now();
  const J = 98, KA = 290, KO = 289, MIA = 9568, ARS = 42;
  const TEAM = { [KA]: ["Kashima Antlers", "Japan", J, "J1 League", 2027], [KO]: ["Vissel Kobe", "Japan", J, "J1 League", 2027], [ARS]: ["Arsenal", "England", 39, "Premier League", 2026], [MIA]: ["Inter Miami", "USA", 253, "Major League Soccer", 2026] };
  const finished = (i, teamId) => {
    const [name, country, lid, lname, season] = TEAM[teamId];
    return {
      fixture: { id: 9000 + teamId * 20 + i, date: new Date(now - (i + 1) * 6 * DAY).toISOString(), status: { short: "FT" }, venue: { name: "S" } },
      league: { id: lid, name: lname, country, season, round: "Regular Season - " + (19 - i) },
      teams: { home: { id: i % 2 ? teamId : 5000 + i, name: i % 2 ? name : "Opp" + i, winner: !!(i % 2) }, away: { id: i % 2 ? 5000 + i : teamId, name: i % 2 ? "Opp" + i : name, winner: !(i % 2) } },
      goals: { home: i % 2 ? 2 : 0, away: i % 2 ? 0 : 1 }, score: { halftime: { home: 1, away: 0 }, fulltime: { home: i % 2 ? 2 : 0, away: i % 2 ? 0 : 1 } },
    };
  };
  // 順位表: 番号 2026 の J1 = 特別大会(鹿島 勝点45・神戸 35 = 本番が 12/16 に見せていた値)。番号 2027 = 今季(鹿島 25・神戸 33 = 12/14 の実際の表)
  const J1_TABLE = { 2026: [[KA, 1, 45], [KO, 4, 35]], 2027: [[KO, 5, 33], [KA, 9, 25]] };
  // 選手: 番号 2026 = 特別大会の成績・2027 = 今季
  const PLAYERS = {
    5551: { name: "L. Ceara", nat: "Brazil", teamId: KA, lg: J, lname: "J1 League", stats: { 2026: [20, 10], 2027: [18, 13] } },
    154: { name: "L. Messi", nat: "Argentina", teamId: MIA, lg: 253, lname: "Major League Soccer", stats: { 2026: [28, 20] } },
    1460: { name: "B. Saka", nat: "England", teamId: ARS, lg: 39, lname: "Premier League", stats: { 2026: [15, 7] } },
  };
  const statsRow = (id, season) => {
    const P = PLAYERS[id]; if (!P || !P.stats[season]) return null;
    return { player: { id, name: P.name, photo: "", nationality: P.nat }, statistics: [{ team: { id: P.teamId, name: TEAM[P.teamId][0] }, league: { id: P.lg, name: P.lname, season }, games: { appearences: P.stats[season][0], minutes: P.stats[season][0] * 85, rating: "7.10", position: "Attacker" }, goals: { total: P.stats[season][1], assists: 2 }, cards: { yellow: 1, red: 0 } }] };
  };
  const SEARCH = { ceara: 5551, messi: 154, saka: 1460 };
  const calls = [];
  let fixturesByLeagueSeason = {};
  srv.__setTestHooks({
    upstashCmd: st.cmd, upstashGetJSON: st.getJSON, upstashSetJSON: st.setJSON, runDailyLearning: async () => ({ ok: true }),
    callApiFootball: async (ep, p) => {
      calls.push({ ep, p: { ...(p || {}) } });
      if (ep === "/teams" && p && p.search) {
        const k = String(p.search).toLowerCase();
        const hit = Object.keys(TEAM).find((id) => { const nm = TEAM[id][0].toLowerCase(); return nm === k || nm.includes(k) || k.includes(nm.split(" ")[0]); });
        return { response: hit ? [{ team: { id: Number(hit), name: TEAM[hit][0], country: TEAM[hit][1] }, venue: {} }] : [] };
      }
      if (ep === "/teams" && p && p.id) return { response: TEAM[p.id] ? [{ team: { id: Number(p.id), name: TEAM[p.id][0], country: TEAM[p.id][1] }, venue: {} }] : [] };
      if (ep === "/fixtures" && p && p.team && p.last) return { response: TEAM[p.team] ? Array.from({ length: 10 }, (_, i) => finished(i, Number(p.team))) : [] };
      if (ep === "/fixtures" && p && p.league && p.date) return { response: fixturesByLeagueSeason[`${p.league}:${p.season}`] || [] };
      if (ep === "/standings") {
        const lid = Number(p.league), sn = Number(p.season);
        if (lid === J && J1_TABLE[sn]) return { response: [{ league: { id: J, season: sn, standings: [J1_TABLE[sn].map(([tid, rank, pts]) => ({ rank, team: { id: tid, name: TEAM[tid][0] }, points: pts, all: { played: 18, goals: { for: 25, against: 20 } } }))] } }] };
        return { response: [] };
      }
      if (ep === "/players" && p && p.search) {
        const id = SEARCH[String(p.search).toLowerCase()];
        const P = id && PLAYERS[id];
        const ok = P && ((p.team && Number(p.team) === P.teamId) || (p.league && Number(p.league) === P.lg));
        const row = ok ? statsRow(id, Number(p.season)) : null;
        return { response: row ? [row] : [] };
      }
      if (ep === "/players" && p && p.id) { const row = statsRow(Number(p.id), Number(p.season)); return { response: row ? [row] : [] }; }
      return { response: [] };
    },
  });
  await sleep(200);
  const PORT = srv.server.address().port;
  const get = (pth) => new Promise((resolve, reject) => {
    const rq = http.request({ host: "127.0.0.1", port: PORT, path: pth, method: "GET" }, (res) => { let d = ""; res.on("data", (c) => d += c); res.on("end", () => { let j = null; try { j = JSON.parse(d); } catch (e) { j = { raw: d }; } resolve({ status: res.statusCode, body: j }); }); });
    rq.on("error", reject); rq.end();
  });
  const seasonsOf = (ep, pred) => [...new Set(calls.filter((c) => c.ep === ep && pred(c.p)).map((c) => Number(c.p.season)))].sort();

  console.log("■ S. その場の処理(server.js・時計 2026-12-16)");
  await t("S1 試合の分析(鹿島 対 神戸): 順位・怪我人・得点ランキングを、試合が言っている番号 2027 で引く。順位の差は今季の表の値(本番は、特別大会の表で向きが逆だった)", async () => {
    calls.length = 0;
    const r = await srv.__v104ForTest.handleMatchAnalysis(new URLSearchParams({ home: "Kashima Antlers", away: "Vissel Kobe" }), "1.1.1.1", { skipLlm: true });
    assert.strictEqual(r.status, 200); assert.strictEqual(r.body.ok, true, JSON.stringify(r.body).slice(0, 300));
    assert.deepStrictEqual(seasonsOf("/standings", (p) => Number(p.league) === J), [2027], "J1 の順位表を引いたシーズン");
    assert.deepStrictEqual(seasonsOf("/injuries", (p) => [KA, KO].includes(Number(p.team))), [2027], "怪我人を引いたシーズン");
    assert.deepStrictEqual(seasonsOf("/players/topscorers", (p) => Number(p.league) === J), [2027], "得点ランキングを引いたシーズン");
    // 今季の表: 鹿島 25/18 − 神戸 33/18 = −0.444。特別大会の表(45/18 − 35/18 = +0.556)は、12/16 に本番で実測した誤った値
    const sd = r.body.featuresUsed.standingsDiff;
    assert.ok(Math.abs(sd - (25 / 18 - 33 / 18)) < 1e-6, "順位・勝点の差: " + sd);
    assert.ok(Math.abs(sd - (45 / 18 - 35 / 18)) > 0.9, "特別大会の表の値のまま");
  });
  await t("S2 選手の今季成績: J1 の選手は、番号 2027(今季 18試合13得点)。番号 2026(特別大会 20試合10得点)を「今季」と見せない。シーズンを指定した問い合わせはそのまま", async () => {
    calls.length = 0;
    const r = await srv.handlePlayerSeasonStats(new URLSearchParams({ name: "Ceara", team: "鹿島アントラーズ", teamEn: "Kashima Antlers" }));
    assert.strictEqual(r.status, 200); assert.strictEqual(r.body.found, true, JSON.stringify(r.body).slice(0, 300));
    assert.deepStrictEqual([r.body.season, r.body.requestedSeason, r.body.stats.appearances, r.body.stats.goals], [2027, 2026, 18, 13]);
    const r2 = await srv.handlePlayerSeasonStats(new URLSearchParams({ name: "Ceara", team: "鹿島アントラーズ", teamEn: "Kashima Antlers", season: "2026" }));
    assert.deepStrictEqual([r2.body.season, r2.body.stats.appearances, r2.body.stats.goals], [2026, 20, 10], "指定したシーズンが変わった");
  });
  await t("S3 選手の今季成績: ほかの暦年のリーグ(MLS)の選手は、翌年の番号を1回だけ確かめて、無ければそのまま(2026)。秋に始まるリーグの選手は、確かめない", async () => {
    calls.length = 0;
    const r = await srv.handlePlayerSeasonStats(new URLSearchParams({ name: "Messi", team: "インテル・マイアミ", teamEn: "Inter Miami" }));
    assert.deepStrictEqual([r.body.found, r.body.season, r.body.stats.appearances], [true, 2026, 28], JSON.stringify(r.body).slice(0, 200));
    assert.strictEqual(calls.filter((c) => c.ep === "/players" && Number(c.p.id) === 154 && Number(c.p.season) === 2027).length, 1, "翌年の番号を確かめた回数");
    calls.length = 0;
    const r3 = await srv.handlePlayerSeasonStats(new URLSearchParams({ name: "Saka", team: "アーセナル", teamEn: "Arsenal" }));
    assert.deepStrictEqual([r3.body.found, r3.body.season, r3.body.stats.appearances], [true, 2026, 15]);
    assert.ok(!calls.some((c) => c.ep === "/players" && Number(c.p.season) === 2027), "秋に始まるリーグの選手で、翌年の番号を引いた");
  });
  await t("S4 今日の試合(リーグ指定): J1 は、決まりの番号 2026 が空なら 2027 でも引く(本番は 0件を返していた)。秋に始まるリーグは1回だけ", async () => {
    calls.length = 0;
    const fx = (id, lg, name, season) => ({ fixture: { id, date: "2026-12-16T19:00:00+09:00", status: { short: "NS" }, timestamp: Math.floor(Date.parse("2026-12-16T10:00:00Z") / 1000) }, league: { id: lg, name, country: lg === J ? "Japan" : "England", season }, teams: { home: { id: 1, name: "H" + id }, away: { id: 2, name: "A" + id } }, goals: { home: null, away: null } });
    fixturesByLeagueSeason = { "98:2027": [fx(11, J, "J1 League", 2027), fx(12, J, "J1 League", 2027)], "39:2026": [fx(21, 39, "Premier League", 2026)] };
    const r = await srv.handleFixturesToday(new URLSearchParams({ leagues: "98,39,253" }), {});
    const fxCalls = calls.filter((c) => c.ep === "/fixtures" && c.p.date);
    assert.deepStrictEqual(fxCalls.filter((c) => Number(c.p.league) === J).map((c) => Number(c.p.season)), [2026, 2027]);
    assert.deepStrictEqual(fxCalls.filter((c) => Number(c.p.league) === 39).map((c) => Number(c.p.season)), [2026]);
    assert.deepStrictEqual(fxCalls.filter((c) => Number(c.p.league) === 253).map((c) => Number(c.p.season)), [2026, 2027], "MLS(試合の無い日): 2026 → 空 → 2027(空)");
    const body = JSON.stringify(r.body);
    assert.ok(/H11/.test(body) && /H12/.test(body) && /H21/.test(body), "J1 の試合が出ていない: " + body.slice(0, 300));
  });
  await t("S5 日次の報告: 学習の材料の鮮度(corpusFreshness)・材料の中身(modelTuning.corpusByLeague)・AI が市場より弱いリーグ(diagnosis.aiBelowMarket)を ?only= で読める", async () => {
    const todayJst = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
    const fresh = { v: 1, checked: true, builtAt: "2026-12-14T01:00:00.000Z", comparedUntil: "2026-12-12T13:00:00.000Z", leagues: 2, ok: 1, stale: [{ leagueId: J, league: "J1 League", records: 20, recordsTo: "2026-12-05", corpusTo: "2026-06-06", lagDays: 182 }], missing: [], maxLagDays: 182 };
    const g = {
      date: todayJst, ranAt: new Date().toISOString(), runsToday: 1, corpusFreshness: fresh,
      modelTuning: { ran: true, corpusByLeague: { partial: false, builtAt: "2026-12-14T01:00:00.000Z", byLeague: { 98: { n: 1572, to: "2026-06-06", season: 2026, seasonN: 200 }, 39: { n: 1800, to: "2026-12-07", season: 2026, seasonN: 150 } } } },
      diagnosis: { ...dg.buildDiagnosis([], { nowMs: Date.now() }), aiBelowMarket: [{ leagueId: J, league: "J1 League", n: 40, aiHitPct: 35, mktHitPct: 65, gapPt: -30, z: 3 }] },
    };
    await st.setJSON("learn:growthlog:latest", g);
    srv.__v97ForTest.clearCache();
    const r = await get("/api/learning/daily-report?only=corpusFreshness.stale,corpusFreshness.checked,corpusFreshness,modelTuning.corpusByLeague.byLeague.98,diagnosis.aiBelowMarket,diagnosis.v");
    assert.strictEqual(r.status, 200, JSON.stringify(r.body).slice(0, 200));
    const parts = r.body.parts; assert.ok(parts, JSON.stringify(r.body).slice(0, 300));
    assert.deepStrictEqual(parts["corpusFreshness.stale"], fresh.stale); assert.strictEqual(parts["corpusFreshness.checked"], true); assert.deepStrictEqual(parts.corpusFreshness, fresh);
    assert.deepStrictEqual(parts["modelTuning.corpusByLeague.byLeague.98"], { n: 1572, to: "2026-06-06", season: 2026, seasonN: 200 });
    assert.deepStrictEqual(parts["diagnosis.aiBelowMarket"], g.diagnosis.aiBelowMarket); assert.strictEqual(parts["diagnosis.v"], 2);
    const full = await get("/api/learning/daily-report");
    assert.deepStrictEqual(full.body.corpusFreshness, fresh);
    // 成長ログに無い日は null(作り話をしない)
    await st.setJSON("learn:growthlog:latest", { date: todayJst, ranAt: new Date().toISOString(), runsToday: 1 });
    srv.__v97ForTest.clearCache();
    assert.strictEqual((await get("/api/learning/daily-report")).body.corpusFreshness, null);
  });
  // 見出しの集計: 予想を出した時点のランクつきの記録(直近30日)
  const TODAY = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
  const dkJst = (iso) => new Date(Date.parse(iso) + 9 * 3600000).toISOString().slice(0, 10);
  let rid = 1;
  const rec = (daysAgo, rank, hit) => ({
    fixtureId: rid++, resolved: true, resolvedAt: new Date(Date.parse(`${hs.shiftDateKey(TODAY, -daysAgo)}T00:00:00+09:00`) + 9 * 3600000).toISOString(), kickoff: new Date(Date.now() - daysAgo * DAY - 3 * 3600000).toISOString(),
    predictedWinner: "home", actualWinner: hit ? "home" : "away", correct: !!hit, official: true, learnedCompetition: true, league: "Premier League", leagueId: 39, homeTeamEn: "A", awayTeamEn: "B",
    ...(rank ? { tier: { rank, conf: 0.6 } } : {}),
  });
  const recs = [];
  for (let d = 12; d >= 0; d--) { for (let i = 0; i < 3; i++) recs.push(rec(d, "S", i < 2)); for (let i = 0; i < 2; i++) recs.push(rec(d, "B", i < 1)); for (let i = 0; i < 4; i++) recs.push(rec(d, "skip", i < 1)); }
  const docV2 = hs.buildHeadline(recs, { todayKey: TODAY, dateKeyOf: dkJst, keepLimit: 2000 });
  await t("S6 この版を上げた直後: 保存してある前の版(1)の集計は使わず、起動のあとに1回、ランクつきで作り直す。/api/reflections の headline に、自信のある予想と主役が入る", async () => {
    const V = srv.__v1031ForTest;
    const docV1 = JSON.parse(JSON.stringify(docV2)); docV1.v = 1; for (const k of ["d30", "d7"]) delete docV1.windows[k].tiers; // v103.1〜v105.1 が保存した形
    st.data.set("learn:ownpred:recent", recs.map((r) => JSON.stringify(r)));
    await st.setJSON(hs.HEADLINE_KEY, docV1);
    srv.__v97ForTest.clearCache();
    const before = await get("/api/reflections");
    assert.strictEqual(before.status, 200); assert.strictEqual(before.body.headline.available, false, "前の版の集計を、この版の形として返した");
    V.headlineBoot.state = "idle";
    assert.strictEqual(await V.ensureHeadlineOnBoot(), true);
    assert.strictEqual(V.headlineBoot.result, "built");
    const built = await st.getJSON(hs.HEADLINE_KEY);
    assert.strictEqual(built.v, 2); assert.strictEqual(built.builtBy, "boot");
    assert.deepStrictEqual(built.windows, JSON.parse(JSON.stringify(docV2.windows)));
    assert.deepStrictEqual(built.windows.d30.tiers, { S: { n: 39, hits: 26 }, A: { n: 0, hits: 0 }, B: { n: 26, hits: 13 }, skip: { n: 52, hits: 13 }, none: { n: 0, hits: 0 } });
    const after = await get("/api/reflections");
    const h = after.body.headline;
    assert.deepStrictEqual([h.available, h.v, h.scope, h.main, h.minConfident], [true, 2, "learned", "confident", 20]);
    assert.deepStrictEqual(h.d30.confident, { ranks: ["S", "A", "B"], n: 65, hits: 39, misses: 26, hitRatePct: 60 });
    assert.deepStrictEqual([h.d30.learned.n, h.d30.learned.hits, h.d30.learned.hitRatePct], [117, 52, 44.4]);
    assert.deepStrictEqual(h.d7.confident, { ranks: ["S", "A", "B"], n: 35, hits: 21, misses: 14, hitRatePct: 60 });
    // もう作った: 何も読まない
    assert.strictEqual(await V.ensureHeadlineOnBoot(), true);
  });
  await t("S7 会話の道具(的中率の実測): 画面と同じ2つの数字(自信のある予想 / 全試合)と、どちらが見出しかを渡す。自信のある予想だけを言わないように注記", async () => {
    srv.__v97ForTest.clearCache();
    const discussTools = require(srcPath("discuss", "tools.js"));
    const r = await discussTools.executeTool("get_accuracy_summary", {}, srv.__v104ForTest.buildDiscussToolDeps("1.1.1.1"));
    assert.strictEqual(r.ok, true, r.resultJson.slice(0, 200));
    assert.ok(r.resultJson.length <= discussTools.MAX_RESULT_CHARS, "上限を超えている: " + r.resultJson.length);
    const data = JSON.parse(r.resultJson).data;
    const sh = data.screenHeadline;
    assert.ok(sh, "画面の見出しの数字が無い"); assert.strictEqual(Object.keys(data)[0], "screenHeadline");
    assert.strictEqual(sh.headlineMain, "confident");
    assert.deepStrictEqual(sh.last30Days.confidentPicks, { ranks: ["S", "A", "B"], n: 65, hits: 39, hitRatePct: 60 });
    assert.deepStrictEqual([sh.last30Days.n, sh.last30Days.hits, sh.last30Days.hitRatePct], [117, 52, 44.4]);
    assert.deepStrictEqual(sh.last7Days.confidentPicks, { ranks: ["S", "A", "B"], n: 35, hits: 21, hitRatePct: 60 });
    assert.ok(sh.noteJa.includes("headlineMain が confident のとき") && sh.noteJa.includes("自信のある予想だけを言って全試合を伏せない"), sh.noteJa);
  });
  console.log(`\n(その場の処理) 結果: ${pass}件成功 / ${fail}件失敗`);
  process.exit(fail ? 1 : 0);
}

(process.env.V106_PART === "server" ? serverPart() : mainPart()).catch((e) => { console.error(e); process.exit(1); });
