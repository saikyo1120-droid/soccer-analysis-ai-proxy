"use strict";
/**
 * v105(シーズンの数え方)の検証
 * ----------------------------------------------------------------------------
 * これまで多くの場所が「7月で切り替わる」決まりだけでシーズン(年)を数えていたため、1月〜12月で1シーズンのリーグ
 * (MLS・ブラジル・スウェーデン・ノルウェー)では 1〜6月に、終わった前のシーズンの順位・怪我人・成績を「今のもの」として取りに行っていた。
 * v105 では「実際のデータが言っているシーズン」を使い、決まりより新しい側にだけ動かす(秋に始まるリーグの答えはこれまでと同じ)。
 * ここで確かめること:
 *   A. 数え方の部品(learning/seasonRule.js): 決まり・新しい側にだけ動く・試合の一覧から・チームごと・学習の材料の表・日付で引くときの候補
 *   B. 収集: xG(日付で引く)・リーグ知識(順位/得点/アシスト)・登録選手(暦年のリーグの選手は今のシーズンで引き直す)・クラブの宇宙
 *   C. 毎日の学習のつなぎ込み(③ の怪我人・順位・得点ランキング・予想スタメンの欠場をチームごとのシーズンで・相手の得点ランキングは相手のリーグで)
 *   D. その場の処理(2027年4月の時計で): 選手の今季成績・今日の試合(リーグ指定)・議論の材料(怪我人・順位)・試合の分析
 * 実行: node v105_season_test.js
 */
process.env.EXTENDED_LEAGUE_CAP = "5"; // リーグ知識: 拡張5リーグをすべて1回で回す(読み込みの前に決める)
const assert = require("assert");
const path = require("path");
const fs = require("fs");
const { spawnSync } = require("child_process");
const S = process.env.SERVER_DIR || __dirname;
const learnPath = (f) => (fs.existsSync(path.join(S, "learning", f)) ? path.join(S, "learning", f) : path.join(S, f));
const srcPath = (dir, f) => (fs.existsSync(path.join(S, dir, f)) ? path.join(S, dir, f) : path.join(S, f));

let pass = 0, fail = 0;
const t = async (name, fn) => { try { await fn(); pass++; console.log("  ✓ " + name); } catch (e) { fail++; console.log("  ✗ " + name + " — " + (e && e.stack ? e.stack.split("\n").slice(0, 4).join(" | ") : e)); } };
const D = (iso) => new Date(iso);

// ============================================================================
// D. その場の処理(子のプロセスで、時計を 2027年4月10日 に進めて確かめる)
// ============================================================================
async function serverPart() {
  const RealDate = Date;
  const OFFSET = RealDate.parse("2027-04-10T03:00:00Z") - RealDate.now();
  class FakeDate extends RealDate {
    constructor(...a) { if (a.length === 0) super(RealDate.now() + OFFSET); else super(...a); }
    static now() { return RealDate.now() + OFFSET; }
  }
  global.Date = FakeDate;
  process.env.PORT = "0"; process.env.API_FOOTBALL_KEY = "k";
  process.env.UPSTASH_REDIS_REST_URL = "http://127.0.0.1:1"; process.env.UPSTASH_REDIS_REST_TOKEN = "t";
  process.env.RATE_LIMIT_PER_MINUTE = "100000"; process.env.SELF_HEAL_DAILY_LEARNING = "0"; process.env.LINEUP_WATCH = "0";
  process.env.PER_IP_HEAVY_CALLS_PER_DAY = "1000000"; process.env.SEARCH_LEAGUES = "39,253";
  const srv = require(path.join(S, "server.js"));
  const store = new Map();
  const cmd = async (c) => { const [op, ...a] = c; if (op === "GET") return store.has(a[0]) ? store.get(a[0]) : null; if (op === "SET") { store.set(a[0], a[1]); return "OK"; } if (op === "MGET") return a.map((k) => (store.has(k) ? store.get(k) : null)); return null; };
  const calls = [];
  // 選手: メッシ(MLS = 暦年のリーグ)とサカ(プレミア = 秋に始まるリーグ)。成績は 2026 年と 2027 年
  // 選手: メッシ(154)・スアレス(155)= MLS(暦年のリーグ)、サカ(1460)= プレミア(秋に始まるリーグ)。成績は 2026 年と 2027 年
  const PLAYERS = {
    154: { name: "L. Messi", nat: "Argentina", team: "Inter Miami", teamId: 9568, lg: 253, apps: { 2026: 28, 2027: 6 } },
    155: { name: "L. Suarez", nat: "Uruguay", team: "Inter Miami", teamId: 9568, lg: 253, apps: { 2026: 25, 2027: 0 } },
    1460: { name: "B. Saka", nat: "England", team: "Arsenal", teamId: 42, lg: 39, apps: { 2026: 30 } },
  };
  const statsRow = (id, season) => {
    const P = PLAYERS[id];
    if (!P || P.apps[season] === undefined) return null;
    return {
      player: { id, name: P.name, photo: "", nationality: P.nat },
      statistics: [{ team: { id: P.teamId, name: P.team }, league: { id: P.lg, name: P.lg === 253 ? "Major League Soccer" : "Premier League", season },
        games: { appearences: P.apps[season], minutes: P.apps[season] * 85, rating: "7.90", position: "Attacker" }, goals: { total: Math.round(P.apps[season] / 2), assists: 3 }, cards: { yellow: 1, red: 0 } }],
    };
  };
  const searchIds = { messi: 154, suarez: 155, saka: 1460 };
  let fixturesByLeagueSeason = {};
  srv.__setTestHooks({
    upstashCmd: cmd, upstashGetJSON: async (k) => { const v = await cmd(["GET", k]); return v ? JSON.parse(v) : null; }, upstashSetJSON: async (k, v) => { await cmd(["SET", k, JSON.stringify(v)]); return true; },
    callApiFootball: async (ep, p) => {
      calls.push({ ep, p: { ...p } });
      if (ep === "/players" && p.search) {
        const id = searchIds[String(p.search).toLowerCase()];
        const row = id && PLAYERS[id].lg === Number(p.league) ? statsRow(id, Number(p.season)) : null;
        return { response: row ? [row] : [] };
      }
      if (ep === "/players" && p.id) {
        const row = statsRow(Number(p.id), Number(p.season));
        return { response: row ? [row] : [] };
      }
      if (ep === "/fixtures" && p.league && p.date) return { response: fixturesByLeagueSeason[`${p.league}:${p.season}`] || [] };
      if (ep === "/teams") return { response: [] };
      return { response: [] };
    },
  });

  console.log("■ D. その場の処理(時計 2027-04-10)");
  await t("D1 選手の今季成績: 暦年のリーグ(MLS)の選手は、今年(2027)の成績に出場があればそちらを見せる。シーズンを指定した問い合わせはそのまま", async () => {
    calls.length = 0;
    const r = await srv.handlePlayerSeasonStats(new URLSearchParams({ name: "Messi", team: "Inter Miami" }));
    assert.strictEqual(r.status, 200); assert.strictEqual(r.body.found, true, JSON.stringify(r.body).slice(0, 300));
    assert.strictEqual(r.body.season, 2027, "今年の成績になっていない"); assert.strictEqual(r.body.requestedSeason, 2026);
    assert.strictEqual(r.body.stats.appearances, 6);
    const r2 = await srv.handlePlayerSeasonStats(new URLSearchParams({ name: "Messi", team: "Inter Miami", season: "2026" }));
    assert.strictEqual(r2.body.season, 2026, "指定したシーズンが変わった"); assert.strictEqual(r2.body.stats.appearances, 28);
  });
  await t("D2 選手の今季成績: 秋に始まるリーグの選手は、これまでどおり(今年の成績を取りに行かない = 追加の問い合わせ 0)", async () => {
    calls.length = 0;
    const r = await srv.handlePlayerSeasonStats(new URLSearchParams({ name: "Saka", team: "Arsenal" }));
    assert.strictEqual(r.body.found, true); assert.strictEqual(r.body.season, 2026); assert.strictEqual(r.body.stats.appearances, 30);
    assert.ok(!calls.some((c) => c.ep === "/players" && c.p.id === 1460 && Number(c.p.season) === 2027), "今年の成績を取りに行った");
  });
  await t("D3 選手の今季成績: 今年の成績に出場が無ければ(まだ出ていない)、見つけた成績のまま", async () => {
    calls.length = 0;
    const r = await srv.handlePlayerSeasonStats(new URLSearchParams({ name: "Suarez", team: "Inter Miami" }));
    assert.strictEqual(r.body.found, true); assert.strictEqual(r.body.season, 2026); assert.strictEqual(r.body.stats.appearances, 25);
    assert.ok(calls.some((c) => c.ep === "/players" && c.p.id === 155 && Number(c.p.season) === 2027), "今年の成績を確かめていない");
  });
  await t("D4 今日の試合(リーグ指定): 暦年のリーグは、決まりの年(2026)が空なら今年(2027)でも引く。秋に始まるリーグは1回だけ", async () => {
    calls.length = 0;
    const fx = (id, lg, season) => ({ fixture: { id, date: "2027-04-10T10:00:00+09:00", status: { short: "NS" }, timestamp: 1807000000 }, league: { id: lg, name: lg === 253 ? "Major League Soccer" : "Premier League", country: lg === 253 ? "USA" : "England", season }, teams: { home: { id: 1, name: "A" + id }, away: { id: 2, name: "B" + id } }, goals: { home: null, away: null } });
    fixturesByLeagueSeason = { "253:2027": [fx(1, 253, 2027)], "39:2026": [fx(2, 39, 2026)] };
    const r = await srv.handleFixturesToday(new URLSearchParams({ leagues: "253,39" }), {});
    const fxCalls = calls.filter((c) => c.ep === "/fixtures");
    assert.deepStrictEqual(fxCalls.filter((c) => Number(c.p.league) === 253).map((c) => Number(c.p.season)), [2026, 2027]);
    assert.deepStrictEqual(fxCalls.filter((c) => Number(c.p.league) === 39).map((c) => Number(c.p.season)), [2026]);
    const ids = JSON.stringify(r.body);
    assert.ok(/"id":1\b/.test(ids) || /A1/.test(ids), "MLS の試合が出ていない: " + ids.slice(0, 300));
  });
  await t("D5 議論の材料(rag/knowledgeSource): 怪我人・順位は、直近の試合が言っているシーズン(2027)で引く。直近の試合を取らない問い合わせは決まりのまま", async () => {
    const { createKnowledgeSource } = require(srcPath("rag", "knowledgeSource.js"));
    const kcalls = [];
    const fixtures = [
      { fixture: { id: 11, date: "2027-04-05T00:00:00Z" }, league: { id: 253, season: 2027 }, teams: { home: { id: 9568, name: "Inter Miami" }, away: { id: 1, name: "X" } }, goals: { home: 2, away: 1 } },
      { fixture: { id: 10, date: "2026-12-01T00:00:00Z" }, league: { id: 253, season: 2026 }, teams: { home: { id: 9568, name: "Inter Miami" }, away: { id: 2, name: "Y" } }, goals: { home: 1, away: 1 } },
    ];
    const ks = createKnowledgeSource({
      callApiFootball: async (ep, p) => { kcalls.push({ ep, p: { ...p } }); if (ep === "/fixtures") return { response: fixtures }; return { response: [] }; },
      resolveTeamId: async () => 9568, guessSeason: () => 2026,
      inferLeagueIdFromFixtures: () => 253,
      fetchStandingsFeature: async (lid, season) => { kcalls.push({ ep: "standings", p: { lid, season } }); return { position: 3 }; },
    });
    await ks.gatherClubKnowledge("Inter Miami", ["recentForm", "injuries", "standings"]);
    assert.strictEqual(kcalls.find((c) => c.ep === "/injuries").p.season, 2027);
    assert.strictEqual(kcalls.find((c) => c.ep === "standings").p.season, 2027);
    kcalls.length = 0;
    await ks.gatherClubKnowledge("Inter Miami", ["injuries"]);
    assert.strictEqual(kcalls.find((c) => c.ep === "/injuries").p.season, 2026, "直近の試合を取らない問い合わせは決まりのまま");
  });
  await t("D6 試合の分析(server.js): 怪我人・順位・得点ランキングは、チームごとのシーズン(直近の試合が言っているシーズンが新しければ、そちら)", () => {
    const src = fs.readFileSync(path.join(S, "server.js"), "utf8");
    const fn = src.slice(src.indexOf("async function handleMatchAnalysis"), src.indexOf("async function handleMatchAnalysis") + 20000);
    assert.ok(/const homeSeason = Math\.max\(season, seasonRuleLib\.teamSeasonOf\(\{ fixtures: homeForm\.fixtures \|\| \[\], leagueId: homeLeagueId, runAt: new Date\(nowMs\) \}\)\);/.test(fn));
    assert.ok(/const awaySeason = Math\.max\(season, seasonRuleLib\.teamSeasonOf\(\{ fixtures: awayForm\.fixtures \|\| \[\], leagueId: awayLeagueId, runAt: new Date\(nowMs\) \}\)\);/.test(fn));
    for (const s of ["fetchInjuryCountFeature(homeTeamId, homeSeason,", "fetchInjuryCountFeature(awayTeamId, awaySeason,", "fetchStandingsFeature(homeLeagueId, homeSeason,", "fetchStandingsFeature(awayLeagueId, awaySeason,", "fetchTeamTopScorer(homeLeagueId, homeSeason,", "fetchTeamTopScorer(awayLeagueId, awaySeason,"]) assert.ok(fn.includes(s), "無い: " + s);
    assert.ok(!/fetch(InjuryCountFeature|StandingsFeature|TeamTopScorer)\([^)]*, season, /.test(fn), "決まりの年のまま引いている呼び出しが残っている");
  });
  console.log(`\n(その場の処理) 結果: ${pass}件成功 / ${fail}件失敗`);
  process.exit(fail ? 1 : 0);
}

async function mainPart() {
  const sr = require(learnPath("seasonRule.js"));
  const hb = require(learnPath("historicalBackfill.js"));
  const xg = require(learnPath("xgCollect.js"));
  const lk = require(learnPath("leagueKnowledge.js"));
  const pdu = require(learnPath("playerDailyUpdate.js"));
  const uc = require(learnPath("universeCollector.js"));

  console.log("■ A. 数え方の部品(learning/seasonRule.js)");
  await t("A1 決まり(7月で切り替え)と、シーズンとして読める値", () => {
    assert.strictEqual(sr.monthRuleSeason(D("2027-03-15T00:00:00Z")), 2026);
    assert.strictEqual(sr.monthRuleSeason(D("2026-12-15T00:00:00Z")), 2026);
    assert.strictEqual(sr.monthRuleSeason(D("2027-07-01T00:00:00Z")), 2027);
    assert.strictEqual(sr.monthRuleSeason(Date.parse("2027-06-30T23:59:59Z")), 2026, "数(ミリ秒)でも同じ");
    assert.deepStrictEqual(["2026", 2027, null, undefined, "", 1800, 2026.5, "abc"].map(sr.toSeason), [2026, 2027, null, null, null, null, null, null]);
  });
  await t("A2 新しい側にだけ動く(前には戻さない)。v106: 実際の試合が言っている番号なら「今年 + 1」まで採る(それより先は採らない)", () => {
    const at = D("2027-04-10T00:00:00Z");
    assert.strictEqual(sr.laterSeason(2026, 2027, at), 2027);
    assert.strictEqual(sr.laterSeason(2026, 2025, at), 2026, "前に戻った");
    // v106: J1 の 2026/27 は、2026年のうちから番号 2027(提供元が「翌年」の番号を付けている)。v105 までは「今年より先」を捨てていた
    assert.strictEqual(sr.MAX_SEASON_AHEAD, 1);
    assert.strictEqual(sr.laterSeason(2026, 2027, D("2026-12-16T00:00:00Z")), 2027, "2026年12月に、番号 2027 を採らなかった");
    assert.strictEqual(sr.laterSeason(2026, 2028, at), 2028, "今年 + 1 を採らなかった");
    assert.strictEqual(sr.laterSeason(2026, 2029, at), 2026, "今年 + 2 を採った");
    assert.strictEqual(sr.laterSeason(2026, 2028, D("2026-12-16T00:00:00Z")), 2026, "今年 + 2 を採った(2026年12月の 2028)");
    assert.strictEqual(sr.laterSeason(2026, null, at), 2026);
    assert.strictEqual(sr.laterSeason(2026, "x", at), 2026);
  });
  await t("A3 試合の一覧から: そのリーグのいちばん新しい試合のシーズン(ほかのリーグ・日付の無い試合に引きずられない)", () => {
    const fx = [
      { fixture: { date: "2027-04-05T00:00:00Z" }, league: { id: 253, season: 2027 } },
      { fixture: { date: "2027-04-08T00:00:00Z" }, league: { id: 16, season: 2027 } },
      { fixture: { date: "2026-11-01T00:00:00Z" }, league: { id: 253, season: 2026 } },
      { fixture: {}, league: { id: 253, season: 2025 } },
    ];
    assert.strictEqual(sr.seasonFromFixtures(fx, 253), 2027);
    assert.strictEqual(sr.seasonFromFixtures(fx, 39), null);
    assert.strictEqual(sr.seasonFromFixtures(null, 253), null);
    assert.strictEqual(sr.seasonFromFixtures([{ fixture: {}, league: { id: 253, season: 2025 } }], 253), 2025);
  });
  await t("A4 チームごとのシーズン: ①予想する試合と同じリーグならその試合のシーズン ②直近の試合(新しいときだけ) ③決まり / 表", () => {
    const mls = [{ fixture: { date: "2027-04-05T00:00:00Z" }, league: { id: 253, season: 2027 } }];
    const plOld = [{ fixture: { date: "2027-05-20T00:00:00Z" }, league: { id: 39, season: 2026 } }];
    // 2027年4月の MLS: 直近の試合が 2027 → 2027(これまでは 2026 = 終わった前のシーズン)
    assert.strictEqual(sr.teamSeasonOf({ fixtures: mls, leagueId: 253, runAt: D("2027-04-10T00:00:00Z") }), 2027);
    // 2027年8月のプレミア(新しいシーズンの試合がまだ無い): 決まりの 2027 のまま(直近の 2026 に戻さない)
    assert.strictEqual(sr.teamSeasonOf({ fixtures: plOld, leagueId: 39, runAt: D("2027-08-03T00:00:00Z") }), 2027);
    // 予想する試合が同じリーグなら、その試合のシーズンそのもの
    assert.strictEqual(sr.teamSeasonOf({ fixtures: [], leagueId: 253, matchLeagueId: 253, matchSeason: 2027, runAt: D("2027-03-01T00:00:00Z") }), 2027);
    assert.strictEqual(sr.teamSeasonOf({ fixtures: mls, leagueId: 253, matchLeagueId: 16, matchSeason: 2025, runAt: D("2027-04-10T00:00:00Z") }), 2027, "別の大会の試合のシーズンを使った");
    // 何も無ければ決まり。表(leagueSeasonOf)があれば表
    assert.strictEqual(sr.teamSeasonOf({ runAt: D("2027-04-10T00:00:00Z") }), 2026);
    assert.strictEqual(sr.teamSeasonOf({ leagueId: 253, runAt: D("2027-04-10T00:00:00Z"), leagueSeasonOf: () => 2027 }), 2027);
  });
  await t("A5 学習の材料の表(learn:seasonnow): いちばん新しい試合のシーズンと日付 → 表が無い・形が違う・古い・未来は決まりのまま", () => {
    const tbl = sr.seasonNowFromMatches([
      { leagueId: 253, season: 2026, date: "2026-11-30T00:00:00Z" }, { leagueId: 253, season: 2027, date: "2027-03-02T00:00:00Z" },
      { leagueId: 39, season: 2026, date: "2027-03-01T15:00:00Z" }, { leagueId: 39, season: "x", date: "2027-03-09T00:00:00Z" }, null, { leagueId: 39, season: 2026 },
    ], "2027-03-05T00:00:00Z");
    assert.deepStrictEqual(tbl, { v: 1, builtAt: "2027-03-05T00:00:00Z", byLeague: { 253: { s: 2027, d: "2027-03-02" }, 39: { s: 2026, d: "2027-03-01" } } });
    const at = D("2027-04-10T00:00:00Z");
    const f = sr.makeLeagueSeasonOf(tbl, at);
    assert.deepStrictEqual([f(253), f(39), f(71)], [2027, 2026, 2026]);
    assert.strictEqual(sr.makeLeagueSeasonOf(null, at)(253), 2026);
    assert.strictEqual(sr.makeLeagueSeasonOf({ ...tbl, v: 9 }, at)(253), 2026, "形の違う表を使った");
    assert.strictEqual(sr.makeLeagueSeasonOf({ v: 1, byLeague: { 253: { s: 2027, d: "2025-11-01" } } }, at)(253), 2026, "古すぎる表を使った");
    // v106: 学習の材料(実際の試合)が言っている番号なら「今年 + 1」まで使う。それより先は使わない
    assert.strictEqual(sr.makeLeagueSeasonOf({ v: 1, byLeague: { 253: { s: 2028, d: "2027-04-01" } } }, at)(253), 2028, "今年 + 1 のシーズンを使わなかった");
    assert.strictEqual(sr.makeLeagueSeasonOf({ v: 1, byLeague: { 253: { s: 2029, d: "2027-04-01" } } }, at)(253), 2026, "今年 + 2 のシーズンを使った");
    // J1(2026年12月): 学習の材料のいちばん新しい試合が番号 2027 → 今のシーズンは 2027。1月になっても同じ
    const j1 = { v: 1, byLeague: { 98: { s: 2027, d: "2026-12-13" } } };
    assert.strictEqual(sr.makeLeagueSeasonOf(j1, D("2026-12-16T00:00:00Z"))(98), 2027, "J1 の今のシーズン(12月)");
    assert.strictEqual(sr.makeLeagueSeasonOf(j1, D("2027-01-20T00:00:00Z"))(98), 2027, "J1 の今のシーズン(中断期間の1月)");
    assert.strictEqual(sr.makeLeagueSeasonOf({ v: 1, byLeague: { 98: { s: 2026, d: "2026-06-06" } } }, D("2026-12-16T00:00:00Z"))(98), 2026, "材料が特別大会(番号 2026)で止まっているあいだは 2026 のまま(候補の側で 2027 も試す)");
    // 8月のプレミア: 表は 2026(5月の試合)でも、決まりの 2027 より前には戻さない
    assert.strictEqual(sr.makeLeagueSeasonOf({ v: 1, byLeague: { 39: { s: 2026, d: "2027-05-23" } } }, D("2027-08-03T00:00:00Z"))(39), 2027);
  });
  await t("A6 日付で引くときの候補: 暦年のリーグの 1〜6月は、その年と前の年を足す。v106: 7〜12月は、翌年の番号を足す。秋に始まるリーグは1つ", () => {
    const apr = Date.parse("2027-04-10T12:00:00Z");
    assert.deepStrictEqual(sr.seasonCandidatesForDate(253, apr), [2026, 2027]);
    assert.deepStrictEqual(sr.seasonCandidatesForDate(253, apr, () => 2027), [2027, 2026]);
    assert.deepStrictEqual(sr.seasonCandidatesForDate(39, apr), [2026]);
    // v106: 暦年のリーグの 7〜12月は、翌年の番号も試す(J1 の 2026/27 = 2027。ほかの暦年のリーグでは空の応答が返るだけ)
    assert.deepStrictEqual(sr.seasonCandidatesForDate(253, Date.parse("2027-09-10T12:00:00Z")), [2027, 2028]);
    assert.deepStrictEqual(sr.seasonCandidatesForDate("98", apr, () => 2026), [2026, 2027], "J1(秋春制に移ったあとも、空なら他の年で引ける)");
    const dec = Date.parse("2026-12-16T12:00:00Z");
    assert.deepStrictEqual(sr.seasonCandidatesForDate(98, dec), [2026, 2027], "J1(2026年12月): 決まりの 2026 が空なら 2027 で引く");
    assert.deepStrictEqual(sr.seasonCandidatesForDate(98, dec, () => 2027), [2027], "J1: 表が 2027 と言っていれば 1回で引く");
    assert.deepStrictEqual(sr.seasonCandidatesForDate(39, dec), [2026], "秋に始まるリーグは、これまでどおり1つ");
    assert.deepStrictEqual(sr.seasonCandidatesForDate(39, Date.parse("2027-09-10T12:00:00Z")), [2027]);
    // 翌年の番号(候補)
    assert.strictEqual(sr.nextLabelSeason(98, new Date(dec)), 2027);
    assert.strictEqual(sr.nextLabelSeason(98, D("2027-06-30T23:59:00Z")), null, "1〜6月は翌年の番号を試さない");
    assert.strictEqual(sr.nextLabelSeason(98, D("2027-07-01T00:00:00Z")), 2028);
    assert.strictEqual(sr.nextLabelSeason(39, new Date(dec)), null, "秋に始まるリーグは翌年の番号を試さない");
  });
  await t("A7 暦年のリーグの一覧は1か所(historicalBackfill の書き出しは seasonRule と同じもの)", () => {
    assert.strictEqual(hb.CALENDAR_YEAR_LEAGUE_IDS, sr.CALENDAR_YEAR_LEAGUE_IDS);
    assert.deepStrictEqual([...sr.CALENDAR_YEAR_LEAGUE_IDS].sort((a, b) => a - b), [71, 98, 103, 113, 253]);
    assert.strictEqual(sr.isCalendarYearLeague("253"), true); assert.strictEqual(sr.isCalendarYearLeague(39), false);
  });

  console.log("■ B. 収集");
  await t("B1 xG の収集: 暦年のリーグは、決まりの年が空なら今年で引く(数を残す)。候補を渡さなければ、これまでどおり1回", async () => {
    const calls = [];
    const callApiFootball = async (ep, p) => {
      calls.push({ ep, p: { ...p } });
      if (ep === "/fixtures") return { response: (Number(p.league) === 253 && Number(p.season) === 2027) || (Number(p.league) === 39 && Number(p.season) === 2026) ? [{ fixture: { id: 5 + Number(p.league), date: "2027-04-09T20:00:00Z", status: { short: "FT" } }, teams: { home: { id: 1 }, away: { id: 2 + Number(p.league) } } }] : [] };
      return { response: [] };
    };
    const saved = {};
    const deps = { callApiFootball, upstashGetJSON: async () => null, upstashSetJSON: async (k, v) => { saved[k] = v; return true; }, apiBudget: null };
    const out = await xg.collectRecentXg(deps, { leagueIds: [253, 39], season: 2026, dateStr: "2027-04-09", nowIso: "2027-04-10T03:00:00Z", seasonsOf: (lg) => sr.seasonCandidatesForDate(lg, Date.parse("2027-04-09T12:00:00Z")) });
    const fx = calls.filter((c) => c.ep === "/fixtures");
    assert.deepStrictEqual(fx.map((c) => [Number(c.p.league), Number(c.p.season)]), [[253, 2026], [253, 2027], [39, 2026]]);
    assert.strictEqual(out.seasonRetries, 1); assert.strictEqual(out.fixturesSeen, 2); assert.strictEqual(out.leaguesChecked, 2);
    calls.length = 0;
    const out2 = await xg.collectRecentXg(deps, { leagueIds: [253, 39], season: 2026, dateStr: "2027-04-09", nowIso: "2027-04-10T03:00:00Z" });
    assert.deepStrictEqual(calls.filter((c) => c.ep === "/fixtures").map((c) => Number(c.p.season)), [2026, 2026]);
    assert.strictEqual(out2.seasonRetries, 0); assert.strictEqual(out2.fixturesSeen, 1);
    // 表が今年(2027)を指す日: 最初の候補で見つかれば、ほかの年は引かない(空の応答で見つけた試合を上書きしない)
    calls.length = 0;
    const tbl = sr.makeLeagueSeasonOf({ v: 1, byLeague: { 253: { s: 2027, d: "2027-04-06" } } }, D("2027-04-10T03:00:00Z"));
    const out3 = await xg.collectRecentXg(deps, { leagueIds: [253, 39], season: 2026, dateStr: "2027-04-09", nowIso: "2027-04-10T03:00:00Z", seasonsOf: (lg) => sr.seasonCandidatesForDate(lg, Date.parse("2027-04-09T12:00:00Z"), tbl) });
    assert.deepStrictEqual(calls.filter((c) => c.ep === "/fixtures").map((c) => [Number(c.p.league), Number(c.p.season)]), [[253, 2027], [39, 2026]]);
    assert.strictEqual(out3.seasonRetries, 0); assert.strictEqual(out3.fixturesSeen, 2);
  });
  await t("B2 リーグ知識: MLS・ブラジルは表の今のシーズン(2027)、欧州5大リーグはこれまでどおり(2026)", async () => {
    const calls = [];
    const callApiFootball = async (ep, p) => {
      calls.push({ ep, p: { ...p } });
      if (ep === "/leagues" && p.country === "Brazil") return { response: [{ league: { id: 71 } }] };
      return { response: [] };
    };
    const knowledgeStore = { saveKnowledgeItem: async () => ({ saved: false, duplicate: true }) };
    const leagueSeasonOf = sr.makeLeagueSeasonOf({ v: 1, byLeague: { 253: { s: 2027, d: "2027-04-06" }, 71: { s: 2027, d: "2027-04-07" }, 39: { s: 2026, d: "2027-04-06" } } }, D("2027-04-10T03:00:00Z"));
    await lk.collectLeagueKnowledge({ callApiFootball, knowledgeStore, upstashEnabled: false, leagueSeasonOf }, D("2027-04-10T03:00:00Z"), "2027-04-10");
    const st = calls.filter((c) => c.ep === "/standings");
    const seasonOfL = (lid) => st.filter((c) => Number(c.p.league) === lid).map((c) => Number(c.p.season));
    assert.deepStrictEqual(seasonOfL(253), [2027]); assert.deepStrictEqual(seasonOfL(71), [2027]); assert.deepStrictEqual(seasonOfL(39), [2026]); assert.deepStrictEqual(seasonOfL(140), [2026]);
    for (const ep of ["/players/topscorers", "/players/topassists"]) {
      assert.deepStrictEqual(calls.filter((c) => c.ep === ep && Number(c.p.league) === 253).map((c) => Number(c.p.season)), [2027], ep);
    }
    // 表を渡さなければ、これまでどおり(決まり)
    calls.length = 0;
    await lk.collectLeagueKnowledge({ callApiFootball, knowledgeStore, upstashEnabled: false }, D("2027-04-10T03:00:00Z"), "2027-04-10");
    assert.ok(calls.filter((c) => c.ep === "/standings").every((c) => Number(c.p.season) === 2026));
  });
  const messi = { key: "messi_t", nameJa: "リオネル・メッシ", nameEn: "Lionel Messi", clubJa: "インテル・マイアミ" };
  const playerApi = (opts) => {
    const calls = [];
    const row = (season, apps, injured, lg) => ({ player: { id: 154, name: "L. Messi", injured, age: 39, nationality: "Argentina" }, statistics: [{ team: { id: 9568, name: "Inter Miami" }, league: { id: lg, name: "Major League Soccer", season }, games: { appearences: apps, minutes: apps * 80, rating: "8.00", position: "Attacker" }, goals: { total: 3, assists: 2 }, cards: { yellow: 0, red: 0 } }] });
    const callApiFootball = async (ep, p) => {
      calls.push({ ep, p: { ...p } });
      if (ep === "/players" && p.id === 154) {
        if (Number(p.season) === 2026) return { response: [row(2026, 28, false, opts.lg || 253)] };
        if (Number(p.season) === 2027) return { response: opts.no2027 ? [] : [row(2027, 6, true, opts.lg || 253)] };
      }
      return { response: [] };
    };
    return { calls, callApiFootball };
  };
  const runPlayers = async (api, leagueSeasonOf) => pdu.collectPlayerKnowledge({
    callApiFootball: api.callApiFootball, knowledgeStore: { saveKnowledgeItem: async () => ({ saved: false, duplicate: true }) },
    upstashEnabled: true, upstashGetJSON: async (k) => (k === `learn:playerid:${messi.key}` ? { id: 154 } : null), upstashSetJSON: async () => true,
    apiBudget: null, playerUpdateCap: 1, playerList: [messi], leagueSeasonOf,
  }, D("2027-04-10T03:00:00Z"), "2027-04-10");
  await t("B3 登録選手: 暦年のリーグ(MLS)の選手は、表の今のシーズン(2027)で引き直し、怪我の詳細もそのシーズンで引く", async () => {
    const api = playerApi({});
    await runPlayers(api, sr.makeLeagueSeasonOf({ v: 1, byLeague: { 253: { s: 2027, d: "2027-04-06" } } }, D("2027-04-10T03:00:00Z")));
    const pl = api.calls.filter((c) => c.ep === "/players" && c.p.id === 154).map((c) => Number(c.p.season));
    assert.deepStrictEqual(pl, [2026, 2027]);
    const inj = api.calls.filter((c) => c.ep === "/injuries");
    assert.strictEqual(inj.length, 1, "2027 の応答の「負傷中」で怪我の詳細を引いていない"); assert.strictEqual(Number(inj[0].p.season), 2027);
  });
  await t("B4 登録選手: 新しいシーズンの成績が無ければ前のまま・表が決まりと同じなら引き直さない・秋に始まるリーグの選手は引き直さない", async () => {
    const at = D("2027-04-10T03:00:00Z");
    const api1 = playerApi({ no2027: true });
    await runPlayers(api1, sr.makeLeagueSeasonOf({ v: 1, byLeague: { 253: { s: 2027, d: "2027-04-06" } } }, at));
    assert.deepStrictEqual(api1.calls.filter((c) => c.ep === "/players").map((c) => Number(c.p.season)), [2026, 2027]);
    assert.strictEqual(api1.calls.filter((c) => c.ep === "/injuries").length, 0, "2026 の応答は負傷中ではない");
    const api2 = playerApi({});
    await runPlayers(api2, sr.makeLeagueSeasonOf({ v: 1, byLeague: { 253: { s: 2026, d: "2026-12-06" } } }, at));
    assert.deepStrictEqual(api2.calls.filter((c) => c.ep === "/players").map((c) => Number(c.p.season)), [2026]);
    const api3 = playerApi({ lg: 39 });
    await runPlayers(api3, sr.makeLeagueSeasonOf({ v: 1, byLeague: { 253: { s: 2027, d: "2027-04-06" } } }, at));
    assert.deepStrictEqual(api3.calls.filter((c) => c.ep === "/players").map((c) => Number(c.p.season)), [2026]);
    const api4 = playerApi({});
    await runPlayers(api4, undefined);
    assert.deepStrictEqual(api4.calls.filter((c) => c.ep === "/players").map((c) => Number(c.p.season)), [2026], "表を渡さなければ、これまでどおり");
  });
  await t("B5 クラブの宇宙: クラブのリーグの今のシーズン(決まりより新しい側にだけ)・すべての問い合わせと記録の年がそれを使う", () => {
    const f = sr.makeLeagueSeasonOf({ v: 1, byLeague: { 253: { s: 2027, d: "2027-04-06" }, 39: { s: 2026, d: "2027-04-06" } } }, D("2027-04-10T03:00:00Z"));
    assert.strictEqual(uc.clubSeasonOf(2026, f, { leagueId: 253 }), 2027);
    assert.strictEqual(uc.clubSeasonOf(2026, f, { leagueId: 39 }), 2026);
    assert.strictEqual(uc.clubSeasonOf(2026, f, { leagueId: null }), 2026);
    assert.strictEqual(uc.clubSeasonOf(2026, null, { leagueId: 253 }), 2026);
    assert.strictEqual(uc.clubSeasonOf(2027, () => 2026, { leagueId: 253 }), 2027, "前に戻した");
    const src = fs.readFileSync(learnPath("universeCollector.js"), "utf8");
    // 決まりの年をそのまま渡している呼び出し({ …, season } / { …, season, … } の省略形)が残っていない
    const plain = src.match(/callApiFootball\("\/(?:players|injuries|standings)", \{(?:[^}]*?,)?\s*season\s*[,}]/g) || [];
    assert.deepStrictEqual(plain, [], "決まりの年のまま引いている問い合わせが残っている: " + plain.join(" / "));
    // 記録に残す年(一括取得・詳細・切り離した収集の3か所)と、問い合わせ(順位・一括・詳細・切り離した収集の4か所)
    //   v106: クラブのリーグは、leagueId を持たないクラブ(J1 など)でも、直近の試合・調査ファイルから決める(seasonForClub・seasonB)。
    //   順位表は、そのリーグのクラブの実際の試合が言っている番号が新しければ、そちら(stSeason)。動きは v106_test.js が実際に収集をまわして確かめる
    assert.strictEqual((src.match(/\n\s+season: (bulkSeason|rotaSeason|seasonB),\n/g) || []).length, 3, "記録に残す年");
    assert.strictEqual((src.match(/\n\s+season: clubSeasonOf\(/g) || []).length, 0, "記録に残す年を、リーグの分からないクラブで決まりのままにしている");
    for (const s of ['const stSeason = Math.max(clubSeasonOf(season, leagueSeasonOf, { leagueId: key }), leagueSeasonSeen.get(key) || 0);',
      'callApiFootball("/standings", { league: leagueId, season: stSeason })',
      'const bulkSeason = await seasonForClub(club);', 'callApiFootball("/players", { team: teamId, season: bulkSeason, page })',
      'const rotaSeason = await seasonForClub(c.club);', 'callApiFootball("/players", { id: c.playerId, season: rotaSeason })',
      'const seasonB = clubSeasonOf(season, leagueSeasonOfB, { leagueId: lidB });', 'callApiFootball("/players", { team: teamId, season: seasonB, page })',
      'callApiFootball("/injuries", { team: teamId, season: injSeason })']) assert.ok(src.includes(s), "無い: " + s);
    assert.ok(src.includes("const injSeason = seasonRule.laterSeason(clubSeasonOf(season, leagueSeasonOf, { leagueId: injLeagueId }), seasonRule.seasonFromFixtures(fixtures, injLeagueId), runAt);"));
    assert.ok(src.includes("try { seasonNowSaved = await upstashGetJSON(seasonRule.SEASON_NOW_KEY); }") && src.includes('noteWarning(stats, "season_now_read_failed", e)'), "切り離した選手の収集が表を読んでいない");
  });

  console.log("■ C. 毎日の学習のつなぎ込み");
  await t("C1 最初に表を1回読み、収集(リーグ知識・選手・宇宙)と xG の収集へ渡す。読めない日は痕跡を残して決まりのまま", () => {
    const src = fs.readFileSync(learnPath("dailyJob.js"), "utf8");
    assert.ok(src.includes("try { seasonNowSaved = await upstashGetJSON(seasonRule.SEASON_NOW_KEY); }\n    catch (e) { warn(\"season_now_read_failed\", e); }"));
    assert.ok(src.includes("const leagueSeasonOf = seasonRule.makeLeagueSeasonOf(seasonNowSaved, runAt);"));
    assert.ok(src.indexOf("const leagueSeasonOf = seasonRule.makeLeagueSeasonOf") < src.indexOf('await stage("① 登録クラブの実結果から事実を抽出")'), "① より前に読んでいない");
    assert.ok(src.includes("collectLeagueKnowledge({ callApiFootball, knowledgeStore, upstashEnabled, upstashGetJSON, upstashSetJSON, leagueSeasonOf }, runAt, dateKey)"));
    assert.strictEqual((src.match(/\n\s+leagueSeasonOf, \/\/ v105/g) || []).length, 2, "選手・宇宙へ渡していない");
    assert.ok(src.includes("leagueIds: activeLeagueIds(), season: seasonGuess") && src.includes("seasonsOf: (lg) => seasonRule.seasonCandidatesForDate(lg, Date.parse(`${yesterday}T12:00:00Z`), leagueSeasonOf) });"));
  });
  await t("C2 ③ 予想: 怪我人・順位・得点ランキング・予想スタメンの欠場をチームごとのシーズンで引く(v105.1: 相手の順位・得点ランキングは、相手のリーグ・シーズン)", () => {
    const src = fs.readFileSync(learnPath("dailyJob.js"), "utf8");
    for (const s of [
      // v105.1: シーズンを数えるリーグ(順位を引くリーグ。順位を「わざと使わない」チームは、チームの国内リーグ)
      "const homeSeason = seasonRule.teamSeasonOf({ fixtures: homeForm.fixtures || [], leagueId: lgPick.homeSeasonLeague, matchLeagueId: fxLeague.id, matchSeason: fxLeague.season, runAt, leagueSeasonOf });",
      "const awaySeason = seasonRule.teamSeasonOf({ fixtures: awayForm.fixtures || [], leagueId: lgPick.awaySeasonLeague, matchLeagueId: fxLeague.id, matchSeason: fxLeague.season, runAt, leagueSeasonOf });",
      "fetchInjuryCountFeature(homeTeamId, homeSeason, callApiFootball)", "fetchInjuryCountFeature(awayTeamId, awaySeason, callApiFootball)",
      "fetchStandingsFeature(leagueId, homeSeason, homeTeamId, callApiFootball)", "fetchStandingsFeature(awayLeagueId, awaySeason, awayTeamId, callApiFootball)",
      "fetchTeamTopScorer(leagueId, homeSeason, homeTeamId, callApiFootball)", "fetchTeamTopScorer(awayLeagueId, awaySeason, awayTeamId, callApiFootball)",
      "const key = `${awayLeagueId}:${awaySeason}:${awayTeamId}`;",
      "injOf(homeTeamId, homeSeason), injOf(awayTeamId, awaySeason)", "warn(`v105_injuries_failed:${tid}`, e); return null;",
    ]) assert.ok(src.includes(s), "無い: " + s);
    assert.ok(!/const season = new Date\(runAt\)\.getUTCMonth\(\) \+ 1 >= 7/.test(src), "③ の決まりの年が残っている");
  });

  // ---- D. その場の処理は、時計を進めた子のプロセスで ----
  const child = spawnSync(process.execPath, [__filename], { env: { ...process.env, V105_SEASON_PART: "server" }, encoding: "utf8", timeout: 240000 });
  process.stdout.write(child.stdout || "");
  if (child.stderr && child.status !== 0) process.stdout.write(child.stderr.split("\n").slice(-20).join("\n"));
  await t("D その場の処理(子のプロセス・時計 2027-04-10)がすべて通る", () => { assert.strictEqual(child.status, 0, "子のプロセスの失敗"); });

  console.log(`\n=== 結果: ${pass}件成功 / ${fail}件失敗 ===`);
  process.exit(fail ? 1 : 0);
}

(process.env.V105_SEASON_PART === "server" ? serverPart() : mainPart()).catch((e) => { console.error(e); process.exit(1); });
