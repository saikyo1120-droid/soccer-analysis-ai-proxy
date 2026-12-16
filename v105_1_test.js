"use strict";
/**
 * v105.1 の検証(2026-12-16「的中率が下がっている原因の精査」で見つけた不具合の直し)
 * ----------------------------------------------------------------------------
 * 直したこと:
 *   A. チームの所属リーグの決め方(learning/leagueRule.js)
 *      これまでは「直近の試合の一覧の先頭の1試合の大会」。直近がカップ戦・欧州の大会だったチームは、別の大会の順位表の勝点を使うか、
 *      「分からない」になっていた。学習の材料(過去試合)は国内リーグの順位表で作っているので、定義が食い違っていた。
 *   B. つなぎ込み(毎日の学習の予想・その場の分析・会話・クラブの調査)
 *   C. 「データが足りなかった」の数え方(止まっている提供元のクラブElo・得点ランキングに該当なし、を数えない)
 *   D. リーグの決め方を直す前の記録の「順位・勝点」を、学習の材料の値に置き換えて学ぶ(記録そのものは書き換えない)
 *   E. 的中率の切り分け表(learning/diagnosis.js)と、成長ログ・日次の報告への掲載
 *   F. 教材と本番で同じ値になること(同じ試合の結果から、過去試合の行と本番の特徴量を作って比べる)
 *   G. 毎日の学習を通しで1回まわす(直近が欧州の大会のチームのリーグ戦で、国内リーグの順位表を引く)
 *   S. その場の分析(server.js)を実際に呼ぶ
 * 実行: node v105_1_test.js
 */
const assert = require("assert");
const path = require("path");
const fs = require("fs");
const S = process.env.SERVER_DIR || __dirname;
const learnPath = (f) => (fs.existsSync(path.join(S, "learning", f)) ? path.join(S, "learning", f) : path.join(S, f));
const srcPath = (dir, f) => (fs.existsSync(path.join(S, dir, f)) ? path.join(S, dir, f) : path.join(S, f));

let pass = 0, fail = 0;
const t = async (name, fn) => { try { await fn(); pass++; console.log("  ✓ " + name); } catch (e) { fail++; console.log("  ✗ " + name + " — " + (e && e.stack ? e.stack.split("\n").slice(0, 5).join(" | ") : e)); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 試合(API-Football の fixtures の形)
const fx = (lid, date, round, extra) => ({
  fixture: { id: (extra && extra.id) || Math.floor(Date.parse(date) / 100000) + lid, date, status: { short: "FT" } },
  league: { id: lid, name: (extra && extra.name) || ("League " + lid), season: (extra && extra.season) || 2026, round },
  teams: (extra && extra.teams) || { home: { id: 1, name: "A" }, away: { id: 2, name: "B" } },
  goals: (extra && extra.goals) || { home: 1, away: 0 },
});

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

(async () => {
  const lr = require(learnPath("leagueRule.js"));
  const hb = require(learnPath("historicalBackfill.js"));
  const pm = require(learnPath("predictionModel.js"));
  const fe = require(learnPath("featureEngine.js"));
  const feat = require(learnPath("features.js"));
  const cf = require(learnPath("contextFeatures.js"));
  const mt = require(learnPath("modelTuning.js"));
  const dg = require(learnPath("diagnosis.js"));
  const ag = require(learnPath("learningAgenda.js"));
  const hs = require(learnPath("headlineStats.js"));
  const dailyJobSrc = fs.readFileSync(learnPath("dailyJob.js"), "utf8");
  const serverSrc = fs.readFileSync(path.join(S, "server.js"), "utf8");

  // 直近が欧州の大会(2)・その前がプレミア(39)・国内カップ(48)のチーム
  const ARS = [
    fx(2, "2026-12-09T20:00:00Z", "League Stage - 6"),
    fx(39, "2026-12-06T15:00:00Z", "Regular Season - 15"),
    fx(39, "2026-12-02T20:00:00Z", "Regular Season - 14"),
    fx(48, "2026-11-29T20:00:00Z", "Quarter-finals", { name: "League Cup" }),
    fx(39, "2026-11-25T15:00:00Z", "Regular Season - 13"),
  ];
  // 学習していない国のクラブ: 直近がカンファレンスリーグ(848)・その前が自国のリーグ(999)
  const KZ = [
    fx(848, "2026-12-10T18:00:00Z", "League Stage - 5"),
    fx(999, "2026-11-30T12:00:00Z", "Regular Season - 26"),
    fx(999, "2026-11-23T12:00:00Z", "Regular Season - 25"),
  ];

  console.log("■ A. チームの所属リーグの決め方(learning/leagueRule.js)");
  await t("A1 直近が欧州の大会でも、国内リーグになる(これまでの決め方は欧州の大会だった)", () => {
    assert.strictEqual(lr.legacyFirstLeagueOf(ARS), 2, "これまでの決め方の再現が違う");
    const r = lr.teamLeagueOf(ARS);
    assert.strictEqual(r.leagueId, 39); assert.strictEqual(r.basis, "known");
    assert.strictEqual(r.lastMs, Date.parse("2026-12-06T15:00:00Z"), "そのリーグのいちばん新しい試合の時刻");
    assert.strictEqual(lr.teamLeagueIdOf(ARS), 39);
  });
  await t("A2 一覧の並びに頼らない(古い順・ばらばらでも同じ答え)", () => {
    assert.strictEqual(lr.teamLeagueOf(ARS.slice().reverse()).leagueId, 39);
    assert.strictEqual(lr.teamLeagueOf([ARS[3], ARS[0], ARS[4], ARS[1], ARS[2]]).leagueId, 39);
    assert.strictEqual(lr.teamLeagueOf([ARS[3], ARS[0], ARS[4], ARS[1], ARS[2]]).lastMs, Date.parse("2026-12-06T15:00:00Z"));
  });
  await t("A3 学習していない国のリーグは、節の名前(Regular Season)で決める。欧州の大会は候補にしない", () => {
    const r = lr.teamLeagueOf(KZ);
    assert.strictEqual(r.leagueId, 999); assert.strictEqual(r.basis, "round");
    assert.strictEqual(lr.isLeagueRound("Regular Season - 3"), true);
    for (const x of ["League Stage - 3", "Round of 16", "Quarter-finals", "Group Stage - 2", "Club Friendlies 1", "", null, undefined, 12]) assert.strictEqual(lr.isLeagueRound(x), false, String(x));
  });
  await t("A4 節の名前が別の形のリーグは、試合数(3試合以上でいちばん多い)で決める。同数なら新しいほう。親善試合は数えない", () => {
    const ap = [
      fx(500, "2026-12-10T18:00:00Z", "Round of 16", { name: "Copa X" }),
      fx(777, "2026-12-05T18:00:00Z", "Apertura - 17", { name: "Liga Y" }),
      fx(777, "2026-11-28T18:00:00Z", "Apertura - 16", { name: "Liga Y" }),
      fx(777, "2026-11-21T18:00:00Z", "Apertura - 15", { name: "Liga Y" }),
    ];
    const r = lr.teamLeagueOf(ap);
    assert.strictEqual(r.leagueId, 777); assert.strictEqual(r.basis, "count"); assert.strictEqual(r.lastMs, Date.parse("2026-12-05T18:00:00Z"));
    // 同数(3試合ずつ)なら、いちばん新しい試合が新しいほう
    const tie = [
      fx(701, "2026-12-01T00:00:00Z", "Phase 2 - 3"), fx(702, "2026-12-08T00:00:00Z", "Phase 2 - 4"),
      fx(701, "2026-11-20T00:00:00Z", "Phase 2 - 2"), fx(702, "2026-11-25T00:00:00Z", "Phase 2 - 3"),
      fx(701, "2026-11-10T00:00:00Z", "Phase 2 - 1"), fx(702, "2026-11-15T00:00:00Z", "Phase 2 - 2"),
    ];
    assert.strictEqual(lr.teamLeagueOf(tie).leagueId, 702);
    // 親善試合が3試合あっても、所属リーグにしない
    const fr = [1, 2, 3].map((i) => fx(667, `2026-07-0${i}T00:00:00Z`, "Club Friendlies 1", { name: "Friendlies Clubs" }));
    assert.deepStrictEqual(lr.teamLeagueOf(fr), { leagueId: null, basis: "none", lastMs: null });
  });
  await t("A5 決められないときは「分からない」(別の大会で代用しない)。空・形の違うものでも落ちない", () => {
    const only = [fx(2, "2026-12-09T20:00:00Z", "League Stage - 6"), fx(48, "2026-11-29T20:00:00Z", "Quarter-finals"), fx(45, "2026-11-01T20:00:00Z", "3rd Round")];
    assert.deepStrictEqual(lr.teamLeagueOf(only), { leagueId: null, basis: "none", lastMs: null });
    for (const bad of [null, undefined, [], [null, {}, { league: {} }, { league: { id: "x" } }], "abc", 5]) assert.strictEqual(lr.teamLeagueOf(bad).leagueId, null);
    // 日付の無い試合は、渡された並びのまま後ろ
    const noDate = [{ league: { id: 2, round: "League Stage - 1" } }, { league: { id: 39, round: "Regular Season - 1" } }];
    assert.strictEqual(lr.teamLeagueOf(noDate).leagueId, 39); assert.strictEqual(lr.teamLeagueOf(noDate).lastMs, null);
  });
  await t("A6 昇格・降格の直後は、新しいほうのリーグ(学習している国内リーグどうし)", () => {
    const promoted = [
      fx(39, "2026-08-22T15:00:00Z", "Regular Season - 2"), fx(39, "2026-08-15T15:00:00Z", "Regular Season - 1"),
      ...[1, 2, 3, 4, 5, 6, 7, 8].map((i) => fx(40, `2026-04-${10 + i}T15:00:00Z`, "Regular Season - " + (38 + i), { season: 2025 })),
    ];
    assert.strictEqual(lr.teamLeagueOf(promoted).leagueId, 39);
  });
  await t("A7 試合ごと: リーグ戦は両チームともその試合のリーグ(直近が欧州の大会・国内カップでも)", () => {
    const cupLast = [fx(45, "2026-12-09T20:00:00Z", "3rd Round", { name: "FA Cup" }), fx(39, "2026-12-05T15:00:00Z", "Regular Season - 15")];
    const r = lr.leaguesForMatch({ matchLeagueId: 39, matchRound: "Regular Season - 16", homeFixtures: ARS, awayFixtures: cupLast, refMs: Date.parse("2026-12-13T15:00:00Z"), knownOnly: true });
    assert.deepStrictEqual(r, { home: 39, away: 39, matchIsLeague: true, homeBasis: "match", awayBasis: "match", homeSeasonLeague: 39, awaySeasonLeague: 39 });
    // 学習していないリーグの試合も、節の名前がリーグ戦なら同じ
    const r2 = lr.leaguesForMatch({ matchLeagueId: 999, matchRound: "Regular Season - 27", homeFixtures: KZ, awayFixtures: [], knownOnly: true });
    assert.strictEqual(r2.matchIsLeague, true); assert.strictEqual(r2.home, 999); assert.strictEqual(r2.away, 999);
    // リーグ戦では、シーズンを数えるリーグも、その試合のリーグ(直近の試合の一覧が空のチーム・昇格したばかりのチームでも)
    assert.deepStrictEqual([r2.homeSeasonLeague, r2.awaySeasonLeague], [999, 999]);
    // 節の名前が別の形でも、両チームの所属リーグが試合の大会と同じならリーグ戦
    const ap = [fx(777, "2026-12-05T18:00:00Z", "Apertura - 17"), fx(777, "2026-11-28T18:00:00Z", "Apertura - 16"), fx(777, "2026-11-21T18:00:00Z", "Apertura - 15")];
    assert.strictEqual(lr.leaguesForMatch({ matchLeagueId: 777, matchRound: "Apertura - 18", homeFixtures: ap, awayFixtures: ap }).matchIsLeague, true);
  });
  await t("A8 試合ごと: 欧州の大会・カップ戦は、それぞれの国内リーグ。45日より前なら使わない(学習の材料と同じ)", () => {
    const LAL = [fx(140, "2026-12-12T20:00:00Z", "Regular Season - 16"), fx(2, "2026-12-08T20:00:00Z", "League Stage - 6")];
    const r = lr.leaguesForMatch({ matchLeagueId: 2, matchRound: "League Stage - 7", homeFixtures: ARS, awayFixtures: LAL, refMs: Date.parse("2026-12-16T20:00:00Z"), knownOnly: true });
    assert.deepStrictEqual(r, { home: 39, away: 140, matchIsLeague: false, homeBasis: "known", awayBasis: "known", homeSeasonLeague: 39, awaySeasonLeague: 140 });
    // ちょうど45日は使う・45日を1ミリ秒でも超えたら使わない
    const last = Date.parse("2026-12-06T15:00:00Z");
    const at = (ms) => lr.leaguesForMatch({ matchLeagueId: 2, matchRound: "Round of 16", homeFixtures: ARS, awayFixtures: ARS, refMs: ms, knownOnly: true });
    assert.strictEqual(at(last + lr.DOMESTIC_FRESH_MS).home, 39);
    const stale = at(last + lr.DOMESTIC_FRESH_MS + 1);
    assert.strictEqual(stale.home, null); assert.strictEqual(stale.homeBasis, "stale");
    // 順位は使わないが、「今のシーズン」を数えるリーグは、チームの国内リーグのまま(怪我人を引く年が、決まり(7月で切り替え)に戻らない)
    assert.strictEqual(stale.homeSeasonLeague, 39); assert.strictEqual(stale.awaySeasonLeague, 39);
    assert.strictEqual(lr.DOMESTIC_FRESH_DAYS, 45);
    // 学習の材料と同じ日数であること(過去試合の行を作るコードの定数)
    assert.ok(fs.readFileSync(learnPath("historicalBackfill.js"), "utf8").includes("const DOMESTIC_TABLE_FRESH_MS = 45 * 24 * 60 * 60 * 1000;"), "学習の材料の日数が変わった");
  });
  await t("A9 試合ごと: knownOnly のとき、カップ戦では学習している国内リーグのチームだけ(学習の材料と同じ)。knownOnly でなければ使う", () => {
    const strict = lr.leaguesForMatch({ matchLeagueId: 848, matchRound: "League Stage - 6", homeFixtures: ARS, awayFixtures: KZ, refMs: Date.parse("2026-12-17T20:00:00Z"), knownOnly: true });
    assert.deepStrictEqual(strict, { home: 39, away: null, matchIsLeague: false, homeBasis: "known", awayBasis: "unlearned", homeSeasonLeague: 39, awaySeasonLeague: 999 });
    // 国内リーグが分からないチーム(直近が欧州の大会の試合だけ)は、予想する試合の大会でシーズンを数える。試合も決まっていなければ null(決まりのまま)
    const onlyCup = [fx(848, "2026-12-10T20:00:00Z", "League Stage - 5"), fx(848, "2026-11-26T20:00:00Z", "League Stage - 4")];
    const unknownOwn = lr.leaguesForMatch({ matchLeagueId: 848, matchRound: "League Stage - 6", homeFixtures: onlyCup, awayFixtures: ARS, refMs: Date.parse("2026-12-17T20:00:00Z"), knownOnly: true });
    assert.deepStrictEqual([unknownOwn.home, unknownOwn.homeBasis, unknownOwn.homeSeasonLeague, unknownOwn.awaySeasonLeague], [null, "none", 848, 39]);
    assert.strictEqual(lr.leaguesForMatch({ homeFixtures: onlyCup, awayFixtures: ARS }).homeSeasonLeague, null);
    const loose = lr.leaguesForMatch({ matchLeagueId: 848, matchRound: "League Stage - 6", homeFixtures: ARS, awayFixtures: KZ, refMs: Date.parse("2026-12-17T20:00:00Z") });
    assert.strictEqual(loose.away, 999); assert.strictEqual(loose.awayBasis, "round");
    assert.strictEqual(lr.isByDesignUnknown("stale"), true); assert.strictEqual(lr.isByDesignUnknown("unlearned"), true);
    for (const b of ["none", "known", "match", "round", "count", undefined]) assert.strictEqual(lr.isByDesignUnknown(b), false);
  });
  await t("A10 試合が決まっていない分析(その場の分析): それぞれの国内リーグ。基準の時刻が無ければ鮮度は確かめない", () => {
    const r = lr.leaguesForMatch({ homeFixtures: ARS, awayFixtures: KZ });
    assert.deepStrictEqual(r, { home: 39, away: 999, matchIsLeague: false, homeBasis: "known", awayBasis: "round", homeSeasonLeague: 39, awaySeasonLeague: 999 });
    assert.deepStrictEqual(lr.leaguesForMatch(null), { home: null, away: null, matchIsLeague: false, homeBasis: "none", awayBasis: "none", homeSeasonLeague: null, awaySeasonLeague: null });
  });
  await t("A11 学習している国内リーグ・大陸の大会の見分け(照合に通っていない足したリーグは「学習している」に数えない)", () => {
    assert.strictEqual(lr.isKnownCup(2), true); assert.strictEqual(lr.isKnownCup(3), true); assert.strictEqual(lr.isKnownCup(848), true); assert.strictEqual(lr.isKnownCup(39), false);
    assert.strictEqual(lr.isKnownDomestic(39), true); assert.strictEqual(lr.isKnownDomestic(98), true);
    assert.strictEqual(lr.isKnownDomestic(2), false, "欧州の大会を国内リーグにした");
    assert.strictEqual(lr.isKnownDomestic(999), false); assert.strictEqual(lr.isKnownDomestic(null), false); assert.strictEqual(lr.isKnownDomestic("x"), false);
    const added = [...hb.VERIFY_LEAGUE_IDS][0];
    const before = hb.activeLeagueIds().slice();
    hb.setActivatedLeagues([]);
    assert.strictEqual(lr.isKnownDomestic(added), false, "照合に通っていないリーグを学習済みにした");
    hb.setActivatedLeagues([added]);
    assert.strictEqual(lr.isKnownDomestic(added), true);
    hb.setActivatedLeagues(before.filter((id) => hb.VERIFY_LEAGUE_IDS.has(id)));
    assert.strictEqual(lr.LEAGUE_RULE_VERSION, 2);
  });

  console.log("■ B. つなぎ込み");
  await t("B1 毎日の学習の予想(③): リーグの決め方・順位・得点ランキング・記録・成長ログ", () => {
    for (const s of [
      'const leagueRule = require("./leagueRule");',
      "const lgPick = leagueRule.leaguesForMatch({",
      "matchLeagueId: fxLeague.id, matchRound: fxLeague.round,",
      "homeFixtures: homeForm.fixtures || [], awayFixtures: awayForm.fixtures || [], refMs: koMsForGuard,",
      "knownOnly: true,",
      "const leagueId = lgPick.home;", "const awayLeagueId = lgPick.away;",
      // シーズンを数えるリーグ(順位を「わざと使わない」チームも、国内リーグの今のシーズンで怪我人を引く)
      "const homeSeason = seasonRule.teamSeasonOf({ fixtures: homeForm.fixtures || [], leagueId: lgPick.homeSeasonLeague, matchLeagueId: fxLeague.id, matchSeason: fxLeague.season, runAt, leagueSeasonOf });",
      "const awaySeason = seasonRule.teamSeasonOf({ fixtures: awayForm.fixtures || [], leagueId: lgPick.awaySeasonLeague, matchLeagueId: fxLeague.id, matchSeason: fxLeague.season, runAt, leagueSeasonOf });",
      "fetchStandingsFeature(leagueId, homeSeason, homeTeamId, callApiFootball)", "fetchStandingsFeature(awayLeagueId, awaySeason, awayTeamId, callApiFootball)",
      "fetchTeamTopScorer(leagueId, homeSeason, homeTeamId, callApiFootball)", "fetchTeamTopScorer(awayLeagueId, awaySeason, awayTeamId, callApiFootball)",
      "leagueBasis: { v: leagueRule.LEAGUE_RULE_VERSION, home: leagueId, away: awayLeagueId, matchIsLeague: lgPick.matchIsLeague, homeBasis: lgPick.homeBasis, awayBasis: lgPick.awayBasis },",
      "leagueRule: leagueRuleToday,",
      "notApplicable: built.notApplicable || [],",
    ]) assert.ok(dailyJobSrc.includes(s), "無い: " + s);
    assert.ok(!/inferLeagueIdFromFixtures/.test(dailyJobSrc), "これまでの決め方(先頭の1試合の大会)が残っている");
    // リーグを決めるのは、キックオフの時刻(koMsForGuard)を決めたあと・シーズンを数える前
    assert.ok(dailyJobSrc.indexOf("const koMsForGuard = ") < dailyJobSrc.indexOf("const lgPick = leagueRule.leaguesForMatch({"));
    assert.ok(dailyJobSrc.indexOf("const lgPick = leagueRule.leaguesForMatch({") < dailyJobSrc.indexOf("const homeSeason = seasonRule.teamSeasonOf({"));
  });
  await t("B2 その場の分析(server.js)・会話(知識の取り出し)・クラブの調査(universeCollector)", () => {
    const fn = serverSrc.slice(serverSrc.indexOf("async function handleMatchAnalysis"), serverSrc.indexOf("async function handleMatchAnalysis") + 20000);
    assert.ok(fn.includes("const lgPick = leagueRuleLib.leaguesForMatch({ homeFixtures: homeForm.fixtures || [], awayFixtures: awayForm.fixtures || [] });"));
    assert.ok(fn.includes("const homeLeagueId = lgPick.home;") && fn.includes("const awayLeagueId = lgPick.away;"));
    assert.ok(serverSrc.includes("inferLeagueIdFromFixtures: (fixtures) => leagueRuleLib.teamLeagueIdOf(fixtures),"), "会話の材料に、新しい決め方を渡していない");
    assert.strictEqual((serverSrc.match(/inferLeagueIdFromFixtures/g) || []).length, 1, "server.js に、これまでの決め方の呼び出しが残っている");
    const uc = fs.readFileSync(learnPath("universeCollector.js"), "utf8");
    assert.ok(uc.includes("const leagueId = club.leagueId || leagueRule.teamLeagueIdOf(fixtures);") && uc.includes("const injLeagueId = club.leagueId || leagueRule.teamLeagueIdOf(fixtures);"));
    assert.ok(!/inferLeagueIdFromFixtures/.test(uc));
  });
  await t("B3 同じ日に2回まわした日の成長ログ: 切り分け表は作れた回のもの・リーグの決め方の内訳は合算", () => {
    const { mergeGrowthLogs } = require(learnPath("dailyJob.js"));
    const a = { date: "2026-12-16", ranAt: "2026-12-16T00:00:00Z", diagnosis: { v: 1, records: 10 }, leagueRule: { v: 2, predictions: 5, matchLeague: 4, ownLeague: 1, unknownHome: 0, unknownAway: 1, differsFromLegacy: 2 } };
    const b = { date: "2026-12-16", ranAt: "2026-12-16T03:00:00Z", diagnosis: null, leagueRule: { v: 2, predictions: 3, matchLeague: 3, ownLeague: 0, unknownHome: 0, unknownAway: 0, differsFromLegacy: 1 } };
    const m = mergeGrowthLogs(a, b);
    assert.deepStrictEqual(m.diagnosis, { v: 1, records: 10 }, "あとの回が作れなかったとき、前の表が消えた");
    assert.deepStrictEqual(m.leagueRule, { v: 2, predictions: 8, matchLeague: 7, ownLeague: 1, unknownHome: 0, unknownAway: 1, differsFromLegacy: 3 });
    assert.deepStrictEqual(mergeGrowthLogs(a, { ...b, diagnosis: { v: 1, records: 12 }, leagueRule: undefined }).diagnosis, { v: 1, records: 12 });
    assert.deepStrictEqual(mergeGrowthLogs(a, { ...b, leagueRule: undefined }).leagueRule, a.leagueRule);
    assert.strictEqual(mergeGrowthLogs({ ...a, leagueRule: undefined, diagnosis: undefined }, { ...b, leagueRule: undefined }).leagueRule, null);
  });

  console.log("■ C. 「データが足りなかった」の数え方");
  const allSupplied = () => Object.fromEntries(Object.keys(pm.FEATURE_WEIGHT_MAP).map((k) => [k, true]));
  await t("C1 クラブElo は数えない(提供元の表に載っているかどうかで決まる)。ほかは、これまでどおり数える", () => {
    const s = { ...allSupplied(), clubEloDiff: false, standingsDiff: false, marketEdge: false, ownEloDiff: false };
    assert.deepStrictEqual(pm.missingFeaturesOf(s).sort(), ["marketEdge", "standingsDiff"]);
    assert.deepStrictEqual(pm.missingFeaturesOf({ ...allSupplied(), clubEloDiff: false }), []);
    assert.deepStrictEqual(pm.missingFeaturesOf(s, ["standingsDiff"]), ["marketEdge"], "当てはまらない材料を数えた");
    assert.deepStrictEqual(pm.missingFeaturesOf(null), []);
    assert.deepStrictEqual([...pm.NOT_FETCHABLE_KEYS], ["clubEloDiff"]);
  });
  await t("C2 得点ランキング: 「該当なし」と「取得の失敗」を分けて返す(features.fetchTeamTopScorer)", async () => {
    const list = [{ player: { id: 9, name: "P" }, statistics: [{ team: { id: 42 }, goals: { total: 11 } }] }];
    const ok = await feat.fetchTeamTopScorer(39, 2026, 42, async () => ({ response: list }));
    assert.ok(ok.player && ok.notListed === false && !ok.error);
    const none = await feat.fetchTeamTopScorer(39, 2026, 77, async () => ({ response: list }));
    assert.strictEqual(none.player, null); assert.strictEqual(none.notListed, true); assert.ok(!none.error);
    const err = await feat.fetchTeamTopScorer(39, 2026, 42, async () => { throw new Error("HTTP_500"); });
    assert.strictEqual(err.player, null); assert.strictEqual(err.error, "HTTP_500"); assert.ok(err.notListed === undefined);
    const noLg = await feat.fetchTeamTopScorer(null, 2026, 42, async () => { throw new Error("呼ばれないはず"); });
    assert.strictEqual(noLg.error, "no_league_id");
  });
  const srcOf = (over) => ({ teamId: 1, form: { currentFormScore: 0.4, avgGoalsFor: 1.5, avgGoalsAgainst: 1.0, matchesLast7Days: 1, fixtures: [] }, injuries: { injuryCount: 1, suspendedPlayers: [] }, standings: { points: 30, played: 15 }, xg: { xgNet: 0.2 }, ...over });
  await t("C3 特徴量の組み立て: 両チームとも得点ランキングを取れていて該当なしなら、エースの得点力は「データ不足」に数えない", () => {
    const b1 = fe.buildMatchFeatures(srcOf({ topScorer: { player: { goals: 9 }, notListed: false } }), srcOf({ teamId: 2, topScorer: { player: null, notListed: true } }), { homeSideWins: 1, awaySideWins: 0 }, null);
    assert.strictEqual(b1.supplied.topScorerDiff, false);
    assert.deepStrictEqual(b1.notApplicable, ["topScorerDiff"]);
    assert.ok(!b1.missingFeatures.includes("topScorerDiff") && !b1.missingFeatures.includes("clubEloDiff"));
    assert.ok(b1.missingFeatures.includes("marketEdge"), "オッズが無いことは、これまでどおり数える");
    // 片方が取得の失敗なら、これまでどおり「データ不足」
    const b2 = fe.buildMatchFeatures(srcOf({ topScorer: { player: { goals: 9 }, notListed: false } }), srcOf({ teamId: 2, topScorer: { player: null, error: "HTTP_500" } }), null, null);
    assert.deepStrictEqual(b2.notApplicable, []); assert.ok(b2.missingFeatures.includes("topScorerDiff"));
    // 得点ランキングを取りに行っていない(材料が渡っていない)ときも「データ不足」
    const b3 = fe.buildMatchFeatures(srcOf({}), srcOf({ teamId: 2 }), null, null);
    assert.ok(b3.missingFeatures.includes("topScorerDiff"));
    // 両チームとも値があれば、どちらにも入らない
    const b4 = fe.buildMatchFeatures(srcOf({ topScorer: { player: { goals: 9 } } }), srcOf({ teamId: 2, topScorer: { player: { goals: 4 } } }), null, null);
    assert.strictEqual(b4.supplied.topScorerDiff, true); assert.deepStrictEqual(b4.notApplicable, []); assert.strictEqual(b4.features.topScorerDiff, 5);
  });
  await t("C4 特徴量の組み立て: 呼び出し側が「定義上使わない」と決めた材料は、値が無いときだけ notApplicable に入る", () => {
    const noSt = fe.buildMatchFeatures(srcOf({ standings: {} }), srcOf({ teamId: 2 }), null, null, { notApplicable: ["standingsDiff", "topScorerDiff"] });
    assert.ok(noSt.notApplicable.includes("standingsDiff") && noSt.notApplicable.includes("topScorerDiff"));
    assert.ok(!noSt.missingFeatures.includes("standingsDiff") && !noSt.missingFeatures.includes("topScorerDiff"));
    const hasSt = fe.buildMatchFeatures(srcOf({}), srcOf({ teamId: 2 }), null, null, { notApplicable: ["standingsDiff"] });
    assert.strictEqual(hasSt.supplied.standingsDiff, true); assert.ok(!hasSt.notApplicable.includes("standingsDiff"), "値があるのに「使わない」に入れた");
    assert.ok(dailyJobSrc.includes('{ notApplicable: (leagueRule.isByDesignUnknown(lgPick.homeBasis) || leagueRule.isByDesignUnknown(lgPick.awayBasis)) ? ["standingsDiff", "topScorerDiff"] : [] }'));
  });
  const missRec = (over) => ({ predictedWinner: "home", actualWinner: "away", correct: false, resolved: true, features: { formDiff: 0.5 }, weightsSnapshot: { ...pm.EXTENDED_DEFAULT_WEIGHTS, sensitivity: 0.2 }, ...over });
  await t("C5 外れた理由: クラブElo だけ・得点ランキングに該当なしだけ、では「データが足りなかった」を付けない。本当の欠けには付ける(印 basis:2)", () => {
    const w = { ...pm.EXTENDED_DEFAULT_WEIGHTS, sensitivity: 0.2 };
    const onlyElo = pm.classifyFailureReasons(missRec({ missingFeatures: ["clubEloDiff"] }), w);
    assert.ok(!onlyElo.some((r) => r.id === "data_missing"), JSON.stringify(onlyElo));
    const na = pm.classifyFailureReasons(missRec({ missingFeatures: [], notApplicable: ["topScorerDiff"] }), w);
    assert.ok(!na.some((r) => r.id === "data_missing"));
    // v105.1 より前の記録(notApplicable の欄が無い): エースの得点力は区別できないので数えない
    const oldRec = pm.classifyFailureReasons(missRec({ missingFeatures: ["clubEloDiff", "topScorerDiff"] }), w);
    assert.ok(!oldRec.some((r) => r.id === "data_missing"));
    // 新しい記録で、得点ランキングの取得に失敗していた(missingFeatures に残っている)ときは数える
    const realTop = pm.classifyFailureReasons(missRec({ missingFeatures: ["topScorerDiff"], notApplicable: [] }), w);
    const dmTop = realTop.find((r) => r.id === "data_missing");
    assert.ok(dmTop && dmTop.basis === 2 && dmTop.missingFeatures.join() === "topScorerDiff");
    const real = pm.classifyFailureReasons(missRec({ missingFeatures: ["clubEloDiff", "standingsDiff", "marketEdge"] }), w);
    const dm = real.find((r) => r.id === "data_missing");
    assert.ok(dm && dm.basis === 2); assert.deepStrictEqual(dm.missingFeatures, ["standingsDiff", "marketEdge"]);
    assert.ok(!/クラブElo/.test(dm.detail) && /順位・勝点/.test(dm.detail), dm.detail);
    assert.deepStrictEqual(pm.fetchableMissingOf({ missingFeatures: ["clubEloDiff", "topScorerDiff", "xgDiff"] }), ["xgDiff"]);
    assert.deepStrictEqual(pm.fetchableMissingOf({ missingFeatures: ["topScorerDiff", "xgDiff"], notApplicable: [] }), ["topScorerDiff", "xgDiff"]);
    assert.deepStrictEqual(pm.fetchableMissingOf({}, ["clubEloDiff", "squadRatingDiff"]), ["squadRatingDiff"]);
    assert.deepStrictEqual(pm.fetchableMissingOf(null), []);
  });
  await t("C6 集計: 古い数え方の「データ不足」(クラブElo・得点ランキングだけ)は数えない。本当の欠け・新しい印のものは数える", () => {
    const label = "予想時にデータが足りなかった";
    const dmOld = (mf) => ({ id: "data_missing", labelJa: label, missingFeatures: mf });
    assert.strictEqual(pm.isCountableFailureReason(dmOld(["clubEloDiff"])), false);
    assert.strictEqual(pm.isCountableFailureReason(dmOld(["clubEloDiff", "topScorerDiff"])), false);
    assert.strictEqual(pm.isCountableFailureReason(dmOld(["clubEloDiff", "standingsDiff"])), true);
    assert.strictEqual(pm.isCountableFailureReason({ id: "data_missing", labelJa: label, basis: 2, missingFeatures: ["topScorerDiff"] }), true, "新しい数え方で付けたものを消した");
    assert.strictEqual(pm.isCountableFailureReason({ id: "data_missing", labelJa: label }), true, "内訳の無いものを勝手に消した");
    assert.strictEqual(pm.isCountableFailureReason({ id: "formDiff_overweighted", labelJa: "x" }), true);
    assert.strictEqual(pm.isCountableFailureReason(null), false);
    assert.deepStrictEqual(pm.countableFailureReasons("abc"), []);
    const recs = [
      { correct: false, failureReasons: [{ id: "formDiff_overweighted", labelJa: "直近フォームを重視しすぎた" }, dmOld(["clubEloDiff"])] },
      { correct: false, failureReasons: [dmOld(["clubEloDiff", "topScorerDiff"])] },
      { correct: false, failureReasons: [dmOld(["marketEdge", "clubEloDiff"])] },
      { correct: true, failureReasons: [] },
    ];
    const sum = pm.summarizeFailureReasons(recs, 5);
    assert.deepStrictEqual(sum.map((x) => [x.id, x.count]), [["formDiff_overweighted", 1], ["data_missing", 1]]);
  });
  await t("C7 学習計画・見出しの集計・週次のまとめ・会話の道具・反省の一覧も、同じ数え方", () => {
    // 学習計画: 外れた試合が2つあっても、欠けていたのがクラブElo・得点ランキングだけなら「データ不足の解消」を立てない
    const base = { resolved: true, correct: false, predictedWinner: "home", actualWinner: "away", homeTeamEn: "A", awayTeamEn: "B", league: "L" };
    const a1 = ag.buildLearningAgenda([{ ...base, missingFeatures: ["clubEloDiff"] }, { ...base, missingFeatures: ["clubEloDiff", "topScorerDiff"] }], [], { nowIso: "2026-12-16T00:00:00Z", featureLabelsJa: pm.FEATURE_LABELS_JA });
    assert.ok(!a1.items.some((it) => it.targetEn === "data_missing"), JSON.stringify(a1.items));
    const a2 = ag.buildLearningAgenda([{ ...base, missingFeatures: ["clubEloDiff", "squadRatingDiff"] }, { ...base, missingFeatures: ["squadRatingDiff", "standingsDiff"], notApplicable: [] }], [], { nowIso: "2026-12-16T00:00:00Z", featureLabelsJa: pm.FEATURE_LABELS_JA });
    const item = a2.items.find((it) => it.targetEn === "data_missing");
    assert.ok(item, "本当の欠けがあるのに、計画に出ていない");
    assert.deepStrictEqual(item.missingFeatureCounts, { squadRatingDiff: 2, standingsDiff: 1 });
    // 見出しの集計(直近30日の「よく外す理由」)
    const label = "予想時にデータが足りなかった";
    const rec = (i, reasons) => ({ resolved: true, correct: false, predictedWinner: "home", actualWinner: "away", resolvedAt: `2026-12-1${i}T10:00:00Z`, kickoff: `2026-12-1${i}T08:00:00Z`, league: "Premier League", leagueId: 39, official: true, failureReasons: reasons });
    const doc = hs.buildHeadline([
      rec(1, [{ id: "data_missing", labelJa: label, missingFeatures: ["clubEloDiff"] }]),
      rec(2, [{ id: "data_missing", labelJa: label, missingFeatures: ["clubEloDiff", "topScorerDiff"] }, { id: "formDiff_overweighted", labelJa: "直近フォームを重視しすぎた" }]),
      rec(3, [{ id: "data_missing", labelJa: label, basis: 2, missingFeatures: ["standingsDiff"] }]),
    ], { todayKey: "2026-12-14", dateKeyOf: (iso) => String(iso).slice(0, 10) });
    const top = Object.fromEntries(doc.windows.d30.topReasons.map((x) => [x.labelJa, x.count]));
    assert.deepStrictEqual(top, { [label]: 1, "直近フォームを重視しすぎた": 1 });
    assert.strictEqual(doc.windows.d30.misses, 3, "外れの数そのものは変えない");
    // 週次のまとめ・会話の道具・反省の一覧(server.js)も同じ関数を通す
    assert.ok(fs.readFileSync(learnPath("weeklyDigest.js"), "utf8").includes("const fr = countableFailureReasons(r.failureReasons);"));
    assert.ok(fs.readFileSync(srcPath("discuss", "tools.js"), "utf8").includes("...countableFailureReasons(r.failureReasons)]"));
    assert.strictEqual((serverSrc.match(/predictionModel\.countableFailureReasons\(r\.failureReasons\)/g) || []).length, 2);
    // 翌日の優先取得: 取りに行けば埋まるチームのデータが欠けていた試合だけ
    assert.ok(dailyJobSrc.includes('if (!record.correct && fetchableMissingOf(record).some((k) => k !== "marketEdge" && k !== "headToHeadDiff")) {'));
  });

  console.log("■ D. リーグの決め方を直す前の記録の「順位・勝点」を、学習の材料の値で学ぶ");
  await t("D1 直す前の記録だけ置き換える(記録そのものは書き換えない・2回かけても同じ・新しい記録には触らない)", () => {
    assert.deepStrictEqual([...cf.CTX_MAP_KEYS], ["ownEloDiff", "restDiff", "euroLoadDiff", "stakesDiff", "derbySum", "standingsDiff"]);
    assert.deepStrictEqual([...cf.CTX_REDEFINED_KEYS], ["standingsDiff"]);
    const map = { 1: [0.1, 0, 0, 0, 0, 0.5], 2: [0.2, 1, 0, 0, 0] };
    const oldRec = { fixtureId: 1, features: { standingsDiff: 1.9, formDiff: 0.2 } };
    const e = cf.enrichRecordFeatures(oldRec, map);
    assert.strictEqual(e.features.standingsDiff, 0.5); assert.strictEqual(e.features.ownEloDiff, 0.1); assert.strictEqual(e.features.formDiff, 0.2);
    assert.ok(e.ctxEnriched.includes("standingsDiff") && e.ctxEnriched.includes("ownEloDiff"));
    assert.strictEqual(oldRec.features.standingsDiff, 1.9, "保存してある記録を書き換えた"); assert.strictEqual(oldRec.ctxEnriched, undefined);
    assert.strictEqual(cf.enrichRecordFeatures(e, map), e, "2回めで別のものになった");
    const e3 = cf.enrichRecordFeatures(e, { 1: [0.3, 0, 0, 0, 0, 0.7] }, { replaceEnriched: true });
    assert.strictEqual(e3.features.standingsDiff, 0.7); assert.strictEqual(e3.features.ownEloDiff, 0.3);
    const newRec = { fixtureId: 1, features: { standingsDiff: 1.9, ownEloDiff: 0.4, restDiff: 0, euroLoadDiff: 0, stakesDiff: 0, derbySum: 0 }, leagueBasis: { v: 2 } };
    assert.strictEqual(cf.enrichRecordFeatures(newRec, map), newRec, "新しい決め方の記録を置き換えた");
    assert.strictEqual(cf.enrichRecordFeatures(newRec, map, { replaceEnriched: true }), newRec);
    assert.strictEqual(cf.isBeforeLeagueRule(newRec), false); assert.strictEqual(cf.isBeforeLeagueRule(oldRec), true); assert.strictEqual(cf.isBeforeLeagueRule({ leagueBasis: { v: 1 } }), true);
  });
  await t("D2 v105 が作った表(5つだけ)でも落ちない(順位はそのまま)。表に無い試合・値が同じ記録は元のまま", () => {
    const map = { 1: [0.1, 0, 0, 0, 0, 0.5], 2: [0.2, 1, 0, 0, 0] };
    const r5 = cf.enrichRecordFeatures({ fixtureId: 2, features: { standingsDiff: 1.1 } }, map);
    assert.strictEqual(r5.features.standingsDiff, 1.1); assert.ok(!r5.ctxEnriched.includes("standingsDiff"));
    const none = { fixtureId: 99, features: { standingsDiff: 1.1 } };
    assert.strictEqual(cf.enrichRecordFeatures(none, map), none);
    const same = { fixtureId: 1, features: { standingsDiff: 0.5, ownEloDiff: 0.1, restDiff: 0, euroLoadDiff: 0, stakesDiff: 0, derbySum: 0 } };
    assert.strictEqual(cf.enrichRecordFeatures(same, map), same);
    // 学習の材料の値が「分からない」(0)なら、直す前の記録の値も 0 にする(別の大会の表の勝点を残さない)
    const zero = cf.enrichRecordFeatures({ fixtureId: 3, features: { standingsDiff: 2.2, ownEloDiff: 0, restDiff: 0, euroLoadDiff: 0, stakesDiff: 0, derbySum: 0 } }, { 3: [0, 0, 0, 0, 0, 0] });
    assert.strictEqual(zero.features.standingsDiff, 0); assert.deepStrictEqual(zero.ctxEnriched, ["standingsDiff"]);
  });
  await t("D3 表を作る側(modelTuning.buildCtxFeatMap)・毎日の学習の開示", () => {
    const rows = [{ fixtureId: 501, date: "2026-12-10T00:00:00Z", homeCtx: { pointsPerGame: 2.0, formScore: 0, avgGoalsFor: 1, avgGoalsAgainst: 1 }, awayCtx: { pointsPerGame: 1.25, formScore: 0, avgGoalsFor: 1, avgGoalsAgainst: 1 }, h2h: null }];
    const fm = mt.buildCtxFeatMap(rows, new Date("2026-12-16T00:00:00Z"));
    assert.strictEqual(fm.n, 1); assert.strictEqual(fm.map[501].length, 6); assert.strictEqual(fm.map[501][5], 0.75);
    assert.ok(fs.readFileSync(learnPath("modelTuning.js"), "utf8").includes("keys: contextFeatures.CTX_MAP_KEYS, map: featMap"));
    assert.ok(dailyJobSrc.includes("standingsRedefined: v1051StandingsRedefined,"));
  });

  await t("D4 丸めの違いしか無い記録(リーグを正しく決められていた記録)は置き換えない。置き換えた数にも数えない", () => {
    // 表の値は小数3桁(丸めの範囲 = 0.0005)。それを超えて違うときだけ「定義が違っていた」と見なす
    assert.strictEqual(cf.CTX_MAP_SCALE, 1000);
    assert.ok(cf.CTX_ROUND_TOL >= 0.0005 && cf.CTX_ROUND_TOL < 0.00051);
    assert.deepStrictEqual([cf.roundCtxValue(1 / 3), cf.roundCtxValue(-0.34313725), cf.roundCtxValue(0.3335), cf.roundCtxValue(NaN), cf.roundCtxValue(undefined), cf.roundCtxValue(null)], [0.333, -0.343, 0.334, 0, 0, 0]);
    const full = (sd) => ({ standingsDiff: sd, ownEloDiff: 0.1, restDiff: 0, euroLoadDiff: 0, stakesDiff: 0, derbySum: 0 });
    const map = { 1: [0.1, 0, 0, 0, 0, 0.333], 2: [0.1, 0, 0, 0, 0, 0.5], 3: [0.1, 0, 0, 0, 0, -0.343], 4: [0.1, 0, 0, 0, 0, 0.334] };
    const third = { fixtureId: 1, features: full(1 / 3) };
    assert.strictEqual(cf.enrichRecordFeatures(third, map), third, "丸めの違いだけで置き換えた");
    assert.strictEqual(cf.enrichRecordFeatures(third, map, { replaceEnriched: true }), third);
    const neg = { fixtureId: 3, features: full(-0.3431372549019607) };
    assert.strictEqual(cf.enrichRecordFeatures(neg, map), neg);
    const half = { fixtureId: 4, features: full(0.3335) }; // ちょうど丸めの境目(0.0005 の差)
    assert.strictEqual(cf.enrichRecordFeatures(half, map), half);
    const within = { fixtureId: 2, features: full(0.5004) };
    assert.strictEqual(cf.enrichRecordFeatures(within, map), within);
    const beyond = cf.enrichRecordFeatures({ fixtureId: 2, features: full(0.5006) }, map);
    assert.strictEqual(beyond.features.standingsDiff, 0.5); assert.deepStrictEqual(beyond.ctxEnriched, ["standingsDiff"]);
    const beyondNeg = cf.enrichRecordFeatures({ fixtureId: 2, features: full(0.4994) }, map);
    assert.strictEqual(beyondNeg.features.standingsDiff, 0.5);
    // v105 より前の記録(5つの値が無い)で、順位は丸めの違いだけ → 5つは補う・順位は本番で作った値のまま・「順位を置き換えた記録」に数えない
    const pre105 = cf.enrichRecordFeatures({ fixtureId: 1, features: { standingsDiff: 1 / 3, formDiff: 0.2 } }, map);
    assert.strictEqual(pre105.features.standingsDiff, 1 / 3); assert.strictEqual(pre105.features.ownEloDiff, 0.1);
    assert.ok(!pre105.ctxEnriched.includes("standingsDiff") && pre105.ctxEnriched.includes("ownEloDiff"));
    // 数にならない値(欄が無い・null)は、表の値にする
    const noVal = cf.enrichRecordFeatures({ fixtureId: 2, features: { ...full(0), standingsDiff: null } }, map);
    assert.strictEqual(noVal.features.standingsDiff, 0.5);
    const nullZero = cf.enrichRecordFeatures({ fixtureId: 9, features: { ...full(0), standingsDiff: null } }, { 9: [0.1, 0, 0, 0, 0, 0] });
    assert.strictEqual(nullZero.features.standingsDiff, 0, "数にならない値(null)を、0 と同じものとして残した");
    const undefZero = cf.enrichRecordFeatures({ fixtureId: 9, features: { ownEloDiff: 0.1, restDiff: 0, euroLoadDiff: 0, stakesDiff: 0, derbySum: 0 } }, { 9: [0.1, 0, 0, 0, 0, 0] });
    assert.strictEqual(undefZero.features.standingsDiff, 0);
    // 毎日の学習が開示する「順位を置き換えた記録の数」は、ctxEnriched に standingsDiff がある記録の数(= 丸めを超えて違った記録だけ)
    const listed = [third, within, { fixtureId: 2, features: full(0) }, { fixtureId: 2, features: full(1.2) }].map((r) => cf.enrichRecordFeatures(r, map));
    assert.strictEqual(listed.filter((r) => Array.isArray(r.ctxEnriched) && r.ctxEnriched.includes("standingsDiff")).length, 2);
    assert.ok(dailyJobSrc.includes('v1051StandingsRedefined = recentRecordsShared.filter((r) => r && Array.isArray(r.ctxEnriched) && r.ctxEnriched.includes("standingsDiff")).length;'));
    // 表を作る側も同じ丸め(小数3桁)
    assert.ok(fs.readFileSync(learnPath("modelTuning.js"), "utf8").includes("contextFeatures.CTX_MAP_KEYS.map((k) => contextFeatures.roundCtxValue(f[k]))"));
    const rows = [{ fixtureId: 502, date: "2026-12-10T00:00:00Z", homeCtx: { pointsPerGame: 2.0, formScore: 0, avgGoalsFor: 1, avgGoalsAgainst: 1 }, awayCtx: { pointsPerGame: 5 / 3, formScore: 0, avgGoalsFor: 1, avgGoalsAgainst: 1 }, h2h: null }];
    assert.strictEqual(mt.buildCtxFeatMap(rows, new Date("2026-12-16T00:00:00Z")).map[502][5], 0.333);
  });

  console.log("■ E. 的中率の切り分け表(learning/diagnosis.js)");
  const NOW = Date.parse("2026-12-16T00:00:00Z");
  const drec = (o) => ({
    resolved: true, official: true, fixtureId: o.id, leagueId: o.lg, kickoff: new Date(NOW - o.daysAgo * 86400000).toISOString(),
    predictedWinner: o.pick, actualWinner: o.actual, correct: o.pick === o.actual,
    homeLambda: o.lam ? o.lam[0] : 1.6, awayLambda: o.lam ? o.lam[1] : 1.0, weightsSnapshot: { rho: 0, version: o.ver || 40 },
    marketImplied: o.mkt === null ? null : (o.mkt || { homePct: 50, drawPct: 26, awayPct: 24 }),
    finalProbs: o.fin || { homeWin: 0.5, draw: 0.26, awayWin: 0.24 },
    supplied: o.supplied, notApplicable: o.na, leagueBasis: o.lb,
  });
  await t("E1 期間(直近7日・30日・全部)・公開している予想/AIだけ/市場だけを同じ試合で採点・オッズの無い試合は別に数える", () => {
    const recs = [
      drec({ id: 1, lg: 39, daysAgo: 2, pick: "home", actual: "home" }),
      drec({ id: 2, lg: 39, daysAgo: 3, pick: "home", actual: "draw" }),
      drec({ id: 3, lg: 39, daysAgo: 10, pick: "away", actual: "away", lam: [0.9, 1.7], mkt: { homePct: 45, drawPct: 27, awayPct: 28 }, fin: { homeWin: 0.3, draw: 0.28, awayWin: 0.42 } }), // AI = アウェイ(当たり)・市場 = ホーム(外れ)
      drec({ id: 4, lg: 39, daysAgo: 40, pick: "home", actual: "away" }),
      drec({ id: 5, lg: 39, daysAgo: 1, pick: "home", actual: "home", mkt: null }), // オッズなし
    ];
    const d = dg.buildDiagnosis(recs, { nowMs: NOW });
    // v106: 版 2(リーグごとの行 byLeague・aiBelowMarket が増えた。期間ごとの数字は同じ)
    assert.strictEqual(d.v, 2); assert.strictEqual(d.records, 5); assert.strictEqual(d.from, "2026-11-06"); assert.strictEqual(d.to, "2026-12-15");
    assert.deepStrictEqual([d.periods.last7Days.n, d.periods.last30Days.n, d.periods.all.n], [3, 4, 5]);
    const all = d.periods.all;
    assert.deepStrictEqual([all.hits, all.draws, all.hitPct, all.drawPct], [3, 1, 60, 20]);
    assert.deepStrictEqual([all.withOdds.n, all.withOdds.pubHits, all.withOdds.aiHits, all.withOdds.mktHits], [4, 2, 2, 1]);
    assert.deepStrictEqual([all.withOdds.pubHitPct, all.withOdds.aiHitPct, all.withOdds.mktHitPct], [50, 50, 25]);
    assert.deepStrictEqual([all.noOdds.n, all.noOdds.hits], [1, 1]);
    // 確率の外れ具合: 市場だけ = −log(実際に起きた結果に付けた確率)の平均
    const expectMkt = (-Math.log(0.5) - Math.log(0.26) - Math.log(0.28) - Math.log(0.24)) / 4;
    assert.ok(Math.abs(all.withOdds.mktNll - expectMkt) < 1e-4, `${all.withOdds.mktNll} vs ${expectMkt}`);
    assert.ok(all.withOdds.aiNll > 0 && all.withOdds.pubNll > 0);
  });
  await t("E2 リーグの組(元からの国内リーグ/足した国内リーグ/欧州の大会/それ以外)", () => {
    const added = [...hb.VERIFY_LEAGUE_IDS][0];
    assert.deepStrictEqual([dg.groupOfLeague(39), dg.groupOfLeague(98), dg.groupOfLeague(2), dg.groupOfLeague(848), dg.groupOfLeague(added), dg.groupOfLeague(45), dg.groupOfLeague(null), dg.groupOfLeague("x")],
      ["core", "core", "cup", "cup", "added", "other", "other", "other"]);
    const d = dg.buildDiagnosis([
      drec({ id: 1, lg: 39, daysAgo: 1, pick: "home", actual: "home" }), drec({ id: 2, lg: added, daysAgo: 1, pick: "home", actual: "away" }),
      drec({ id: 3, lg: 2, daysAgo: 1, pick: "home", actual: "home" }), drec({ id: 4, lg: 45, daysAgo: 1, pick: "home", actual: "draw", mkt: null }),
    ], { nowMs: NOW });
    const g = d.periods.last7Days.byGroup;
    assert.deepStrictEqual([g.core.n, g.core.hits, g.added.n, g.added.hits, g.cup.n, g.cup.hits, g.other.n, g.other.hits, g.other.draws], [1, 1, 1, 0, 1, 1, 1, 0, 1]);
    assert.deepStrictEqual([g.core.withOdds.n, g.added.withOdds.mktHits, g.other.withOdds.n], [1, 0, 0]);
  });
  await t("E3 予想の向きごとの当たり方と自信度の平均・材料ごとの「使えなかった」数・重みの版・リーグの決め方", () => {
    const sup = (over) => ({ ...allSupplied(), ...over });
    const d = dg.buildDiagnosis([
      drec({ id: 1, lg: 39, daysAgo: 1, pick: "home", actual: "home", ver: 40, supplied: sup({ clubEloDiff: false, standingsDiff: false }), na: ["standingsDiff"], lb: { v: 2, home: 39, away: 39, matchIsLeague: true } }),
      drec({ id: 2, lg: 39, daysAgo: 1, pick: "away", actual: "home", ver: 40, fin: { homeWin: 0.3, draw: 0.3, awayWin: 0.4 }, supplied: sup({ clubEloDiff: false }), na: [], lb: { v: 2, home: 39, away: null, matchIsLeague: false } }),
      drec({ id: 3, lg: 39, daysAgo: 1, pick: "draw", actual: "draw", ver: 39, fin: { homeWin: 0.33, draw: 0.34, awayWin: 0.33 } }), // 内訳の無い古い記録
    ], { nowMs: NOW });
    const b = d.periods.last7Days;
    assert.deepStrictEqual([b.picks.home.n, b.picks.home.hits, b.picks.home.avgConfPct], [1, 1, 50]);
    assert.deepStrictEqual([b.picks.away.n, b.picks.away.hits, b.picks.away.avgConfPct], [1, 0, 40]);
    assert.deepStrictEqual([b.picks.draw.n, b.picks.draw.hits, b.picks.draw.avgConfPct], [1, 1, 34]);
    assert.strictEqual(b.missing.n, 2, "内訳を記録してある予想だけを数える");
    assert.deepStrictEqual(b.missing.byFeature, { clubEloDiff: 2, standingsDiff: 1 });
    assert.deepStrictEqual(b.missing.notApplicable, { standingsDiff: 1 });
    assert.deepStrictEqual(b.byWeightsVersion.map((v) => [v.version, v.n, v.hits]), [[40, 2, 1], [39, 1, 1]]);
    assert.deepStrictEqual(b.leagueRule, { v2: 2, before: 1, matchLeague: 1, ownLeague: 1, unknownSide: 1 });
    // 重みの版が多いとき: 予想の数が多い版を残す(長く使われた古い版が、新しいだけの版に押し出されない)。並びは新しい版から
    const many = [];
    for (let i = 0; i < 12; i++) many.push(drec({ id: 100 + i, lg: 39, daysAgo: 1, pick: "home", actual: "home", ver: 50 + i }));
    for (let i = 0; i < 5; i++) many.push(drec({ id: 200 + i, lg: 39, daysAgo: 2, pick: "home", actual: "away", ver: 33 }));
    const vs = dg.buildDiagnosis(many, { nowMs: NOW }).periods.all.byWeightsVersion;
    assert.strictEqual(vs.length, 8);
    assert.deepStrictEqual(vs.map((v) => v.version), [61, 60, 59, 58, 57, 56, 55, 33]);
    assert.deepStrictEqual([vs[7].n, vs[7].hits], [5, 0]);
  });
  await t("E4 数えない記録(答え合わせ前・親善試合・日付なし・勝敗の予想なし)は、数に入れずに内訳を残す。空でも落ちない", () => {
    const d = dg.buildDiagnosis([
      { resolved: false }, null,
      { ...drec({ id: 1, lg: 39, daysAgo: 1, pick: "home", actual: "home" }), official: false },
      { ...drec({ id: 2, lg: 39, daysAgo: 1, pick: "home", actual: "home" }), kickoff: null, resolvedAt: null },
      { ...drec({ id: 3, lg: 39, daysAgo: 1, pick: "home", actual: "home" }), predictedWinner: null },
      drec({ id: 4, lg: 39, daysAgo: 1, pick: "home", actual: "home" }),
    ], { nowMs: NOW });
    assert.strictEqual(d.records, 1);
    assert.deepStrictEqual(d.excluded, { unofficial: 1, noDate: 1, noPick: 1, unresolved: 2 });
    const empty = dg.buildDiagnosis(null, { nowMs: NOW });
    assert.strictEqual(empty.records, 0); assert.strictEqual(empty.periods.all.hitPct, null); assert.strictEqual(empty.from, null);
    assert.strictEqual(empty.periods.all.withOdds.pubNll, null);
  });
  await t("E5 3つの方法で採点する値が記録に無い試合は、別の値で代用せずに unscored に数える(n = withOdds.n + noOdds.n + unscored.n)", () => {
    const base = [
      drec({ id: 1, lg: 39, daysAgo: 1, pick: "home", actual: "home" }),
      drec({ id: 2, lg: 39, daysAgo: 2, pick: "home", actual: "draw" }),
      drec({ id: 3, lg: 39, daysAgo: 20, pick: "home", actual: "away", mkt: null }), // オッズなし
    ];
    const noFinal = { ...drec({ id: 4, lg: 39, daysAgo: 3, pick: "home", actual: "home" }), finalProbs: undefined };      // オッズあり・最終の確率の記録が無い
    const noLambda = { ...drec({ id: 5, lg: 2, daysAgo: 25, pick: "away", actual: "draw" }), homeLambda: undefined };     // オッズあり・予想した時点の期待得点の記録が無い
    const noOddsNoFinal = { ...drec({ id: 6, lg: 39, daysAgo: 4, pick: "home", actual: "home", mkt: null, lam: [2.0, 0.8] }), finalProbs: undefined }; // オッズなし・最終の確率なし → AI の確率そのもの
    const a = dg.buildDiagnosis(base, { nowMs: NOW });
    const b = dg.buildDiagnosis([...base, noFinal, noLambda, noOddsNoFinal], { nowMs: NOW });
    for (const key of ["last7Days", "last30Days", "all"]) {
      for (const d of [a, b]) {
        const p = d.periods[key];
        assert.strictEqual(p.withOdds.n + p.noOdds.n + p.unscored.n, p.n, `${key}: 内訳の合計が合わない`);
      }
    }
    assert.deepStrictEqual(a.periods.all.unscored, { n: 0, hits: 0, hitPct: null, draws: 0 });
    assert.deepStrictEqual(b.periods.all.unscored, { n: 2, hits: 1, hitPct: 50, draws: 1 });
    assert.deepStrictEqual(b.periods.last7Days.unscored, { n: 1, hits: 1, hitPct: 100, draws: 0 });
    assert.deepStrictEqual([b.periods.all.n, b.periods.all.hits], [6, 3], "当たり外れは、採点できない試合も数える");
    // 3つの方法の採点(オッズあり)は、値の無い試合を足しても変わらない(AI の確率で代用していない)
    assert.deepStrictEqual(b.periods.all.withOdds, a.periods.all.withOdds);
    assert.deepStrictEqual(b.periods.all.byGroup.cup.withOdds.n, 0); assert.strictEqual(b.periods.all.byGroup.cup.n, 1);
    // オッズの無い試合は、最終の確率が無くても数える(公開している予想 = AIだけ)。自信度は AI の確率
    assert.deepStrictEqual([b.periods.all.noOdds.n, b.periods.all.noOdds.hits], [2, 1]);
    const s6 = dg.sampleOf(noOddsNoFinal);
    assert.ok(s6.pub && s6.ai && Math.abs(s6.pub.home - s6.ai.home) < 1e-12 && s6.conf === s6.pub.home);
    const s4 = dg.sampleOf(noFinal);
    assert.strictEqual(s4.pub, null); assert.strictEqual(s4.conf, null); assert.strictEqual(s4.pubHit, 1);
    // 自信度の平均は、確率の分かる予想だけで出す(ホーム予想: id1・id2・id3 = 50%、id6 = AI の確率。id4 は入れない)
    const homeConf = (0.5 * 3 + s6.conf) / 4;
    assert.strictEqual(b.periods.all.picks.home.n, 5);
    assert.strictEqual(b.periods.all.picks.home.avgConfPct, Math.round(homeConf * 1000) / 10);
    assert.strictEqual(b.periods.all.picks.away.avgConfPct, 24, "期待得点が無くても、最終の確率があれば自信度は出す");
  });
  await t("E6 毎日の学習が作って成長ログに残し、日次の報告に出す(一覧を読めなかった回は作らない)", () => {
    assert.ok(dailyJobSrc.includes("diagnosisToday = recentRecordsReadFailed ? null : diagnosisTable.buildDiagnosis(recentForFailures, { nowMs: runAt.getTime() });"));
    assert.ok(dailyJobSrc.includes('catch (e) { warn("diagnosis_build_failed", e); diagnosisToday = null; }'), "失敗の痕跡を残していない");
    assert.ok(dailyJobSrc.includes("    diagnosis: diagnosisToday,\n"));
    assert.ok(serverSrc.includes("          diagnosis: g.diagnosis || null,\n          leagueRule: g.leagueRule || null,\n"));
  });

  console.log("■ F. 教材と本番で同じ値(同じ試合の結果から、過去試合の行と本番の特徴量を作る)");
  // プレミア(39)の4チーム + ラ・リーガ(140)の4チーム。チーム1は、直前に欧州の大会(2)でチーム11と対戦している
  const TEAM_NAMES = { 1: "A", 2: "B", 3: "C", 4: "D", 11: "K", 12: "L", 13: "M", 14: "N" };
  const matches = [];
  let mid = 1000;
  const add = (date, lg, h, a, hg, ag2) => matches.push({ id: mid++, date, leagueId: lg, season: 2026, homeId: h, awayId: a, homeName: TEAM_NAMES[h], awayName: TEAM_NAMES[a], hg, ag: ag2 });
  // 国内リーグ: 5節ぶん(各チーム5試合)
  const rounds = [[[1, 2], [3, 4]], [[1, 3], [2, 4]], [[1, 4], [2, 3]], [[2, 1], [4, 3]], [[3, 1], [4, 2]]];
  const scores = [[2, 0], [1, 1], [0, 1], [3, 1], [2, 2], [1, 0], [0, 0], [2, 1], [1, 3], [4, 0]];
  rounds.forEach((rd, i) => rd.forEach((p, j) => {
    const sc = scores[(i * 2 + j) % scores.length];
    add(`2026-11-${String(1 + i * 6).padStart(2, "0")}T15:00:00Z`, 39, p[0], p[1], sc[0], sc[1]);
    add(`2026-11-${String(2 + i * 6).padStart(2, "0")}T15:00:00Z`, 140, p[0] + 10, p[1] + 10, sc[1], sc[0]);
  }));
  add("2026-12-02T20:00:00Z", 2, 1, 11, 2, 2);   // 欧州の大会(チーム1・チーム11の直近の試合)
  add("2026-12-06T15:00:00Z", 39, 1, 2, 1, 0);   // ★ 予想するリーグ戦(チーム1の直近は欧州の大会)
  add("2026-12-09T20:00:00Z", 2, 12, 1, 0, 1);   // ★ 予想する欧州の大会の試合(チーム12 = ラ・リーガ・チーム1 = プレミア)
  matches.sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
  const rows = hb.buildTrainingRows(matches);
  const rowOf = (lg, h, a, date) => rows.find((r) => r.leagueId === lg && r.homeId === h && r.awayId === a && r.date === date);
  // 本番の形: チームの直近の試合の一覧(新しい順)・順位表(その時点まで)
  const apiFixture = (m) => ({
    fixture: { id: m.id, date: m.date, status: { short: "FT" } },
    league: { id: m.leagueId, name: m.leagueId === 2 ? "UEFA Champions League" : (m.leagueId === 39 ? "Premier League" : "La Liga"), season: m.season, round: m.leagueId === 2 ? "League Stage - 5" : "Regular Season - 9" },
    teams: { home: { id: m.homeId, name: m.homeName }, away: { id: m.awayId, name: m.awayName } }, goals: { home: m.hg, away: m.ag },
  });
  const lastOf = (teamId, beforeIso) => matches.filter((m) => (m.homeId === teamId || m.awayId === teamId) && m.date < beforeIso).sort((a, b) => Date.parse(b.date) - Date.parse(a.date)).slice(0, 10).map(apiFixture);
  const standingsOf = (lg, beforeIso) => {
    const tb = new Map();
    for (const m of matches) {
      if (m.leagueId !== lg || m.date >= beforeIso) continue;
      for (const [tid, gf, ga] of [[m.homeId, m.hg, m.ag], [m.awayId, m.ag, m.hg]]) {
        const x = tb.get(tid) || { points: 0, played: 0 };
        x.points += gf > ga ? 3 : gf === ga ? 1 : 0; x.played++; tb.set(tid, x);
      }
    }
    return [{ league: { id: lg, standings: [[...tb.entries()].map(([tid, x], i) => ({ rank: i + 1, team: { id: tid }, points: x.points, all: { played: x.played, goals: { for: 1, against: 1 } } }))] } }];
  };
  const livePpg = async (lg, teamId, beforeIso) => {
    const st = await feat.fetchStandingsFeature(lg, 2026, teamId, async (ep, p) => { assert.strictEqual(ep, "/standings"); return { response: standingsOf(Number(p.league), beforeIso) }; });
    return fe.buildTeamContext({ side: "home", teamId, standings: st, form: {} }).pointsPerGame;
  };
  await t("F1 リーグ戦(チーム1の直近は欧州の大会): 本番の順位・勝点 = 学習の材料の値。これまでの決め方は欧州の大会の表を引いていた", async () => {
    const date = "2026-12-06T15:00:00Z";
    const row = rowOf(39, 1, 2, date);
    assert.ok(row && Number.isFinite(row.homeCtx.pointsPerGame) && Number.isFinite(row.awayCtx.pointsPerGame), "学習の材料の行に勝点が無い");
    const homeFx = lastOf(1, date), awayFx = lastOf(2, date);
    assert.strictEqual(lr.legacyFirstLeagueOf(homeFx), 2, "前提: チーム1の直近は欧州の大会");
    const pick = lr.leaguesForMatch({ matchLeagueId: 39, matchRound: "Regular Season - 15", homeFixtures: homeFx, awayFixtures: awayFx, refMs: Date.parse(date), knownOnly: true });
    assert.deepStrictEqual([pick.home, pick.away], [39, 39]);
    assert.ok(Math.abs((await livePpg(pick.home, 1, date)) - row.homeCtx.pointsPerGame) < 1e-4);
    assert.ok(Math.abs((await livePpg(pick.away, 2, date)) - row.awayCtx.pointsPerGame) < 1e-4);
    // これまでの決め方: チーム1は欧州の大会の表(1試合・引き分け = 1.0)で、国内リーグ(学習の材料)とは別の値
    const legacy = await livePpg(lr.legacyFirstLeagueOf(homeFx), 1, date);
    assert.strictEqual(legacy, 1); assert.ok(Math.abs(legacy - row.homeCtx.pointsPerGame) > 0.3, "これまでの決め方でも同じ値(この検証の前提が崩れている)");
  });
  await t("F2 欧州の大会の試合: それぞれの国内リーグの勝点 = 学習の材料の値(45日以内)", async () => {
    const date = "2026-12-09T20:00:00Z";
    const row = rowOf(2, 12, 1, date);
    assert.ok(row && Number.isFinite(row.homeCtx.pointsPerGame) && Number.isFinite(row.awayCtx.pointsPerGame));
    const pick = lr.leaguesForMatch({ matchLeagueId: 2, matchRound: "League Stage - 6", homeFixtures: lastOf(12, date), awayFixtures: lastOf(1, date), refMs: Date.parse(date), knownOnly: true });
    assert.deepStrictEqual([pick.home, pick.away, pick.matchIsLeague], [140, 39, false]);
    assert.ok(Math.abs((await livePpg(pick.home, 12, date)) - row.homeCtx.pointsPerGame) < 1e-4);
    assert.ok(Math.abs((await livePpg(pick.away, 1, date)) - row.awayCtx.pointsPerGame) < 1e-4);
  });
  await t("F3 直す前の記録に補う表の値(standingsDiff)も、同じ値(小数3桁)", async () => {
    const date = "2026-12-06T15:00:00Z";
    const row = rowOf(39, 1, 2, date);
    const fm = mt.buildCtxFeatMap(rows, new Date("2026-12-16T00:00:00Z"));
    const expect = Math.round((row.homeCtx.pointsPerGame - row.awayCtx.pointsPerGame) * 1000) / 1000;
    assert.strictEqual(fm.map[row.fixtureId][5], expect);
    const before = { fixtureId: row.fixtureId, features: { standingsDiff: 1 - row.awayCtx.pointsPerGame } }; // これまでの決め方で作った値
    assert.strictEqual(cf.enrichRecordFeatures(before, fm.map).features.standingsDiff, expect);
  });

  console.log("■ G. 毎日の学習を通しで1回(直近が欧州の大会のチームのリーグ戦)");
  await t("G1 順位・得点ランキングを、その試合のリーグ(39)で引く。欧州の大会(2)・国内カップ(45)の表は引かない。記録と成長ログに内訳が残る", async () => {
    const { runDailyLearning, REGISTERED_TEAMS } = require(learnPath("dailyJob.js"));
    const store = makeStore();
    const NOWD = new Date("2026-12-12T03:00:00Z");
    const ids = new Map(); let nextId = 1000;
    const idOf = (name) => { if (!ids.has(name)) ids.set(name, nextId++); return ids.get(name); };
    const calls = [];
    const lastList = (teamId) => {
      const mk = (i, lid, round, name) => ({
        fixture: { id: teamId * 100 + i, date: new Date(NOWD.getTime() - (i * 3 + 2) * 86400000).toISOString(), status: { short: "FT" } },
        league: { id: lid, name, season: 2026, round },
        teams: { home: { id: teamId, name: "T" + teamId }, away: { id: 9000 + i, name: "Opp" + i } }, goals: { home: 2, away: 1 },
      });
      // 相手(4242)の直近は国内カップ(45)・それ以外のチームの直近は欧州の大会(2)。どちらも、その前はプレミア(39)
      const first = teamId === 4242 ? mk(0, 45, "3rd Round", "FA Cup") : mk(0, 2, "League Stage - 6", "UEFA Champions League");
      return [first, ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => mk(i, 39, "Regular Season - " + (16 - i), "Premier League"))];
    };
    const api = async (ep, p) => {
      calls.push({ ep, p: { ...(p || {}) } });
      if (ep === "/fixtures" && p.team && p.last) return { response: lastList(Number(p.team)) };
      if (ep === "/fixtures" && p.team && p.next) {
        return { response: [{
          fixture: { id: 800000 + Number(p.team), date: new Date(NOWD.getTime() + 30 * 3600000).toISOString(), status: { short: "NS" } },
          league: { id: 39, name: "Premier League", country: "England", season: 2026, round: "Regular Season - 17" },
          teams: { home: { id: Number(p.team), name: "T" + p.team }, away: { id: 4242, name: "RivalFC" } }, goals: { home: null, away: null },
        }] };
      }
      if (ep === "/standings") {
        // 1回の実行の中で同じ問い合わせの応答は使い回されるので、あとから番号の付くチームも最初から載せておく
        const rowsSt = [...Array.from({ length: 400 }, (_, i) => 1000 + i), 4242].map((tid, i) => ({ rank: i + 1, team: { id: tid }, points: 30 - (i % 20), all: { played: 15, goals: { for: 20, against: 15 } } }));
        return { response: Number(p.league) === 39 ? [{ league: { id: 39, standings: [rowsSt] } }] : [] };
      }
      return { response: [] };
    };
    const result = await runDailyLearning({
      callApiFootball: api, resolveTeamId: async (name) => idOf(name),
      upstashEnabled: true, upstashCmd: store.cmd, upstashGetJSON: store.getJSON, upstashSetJSON: store.setJSON, now: () => NOWD,
    });
    assert.strictEqual(result.ok, true, JSON.stringify(result).slice(0, 300));
    assert.ok(result.newPredictionsLogged > 0, "予想が1件も立っていない");
    const st = calls.filter((c) => c.ep === "/standings").map((c) => Number(c.p.league));
    const ts = calls.filter((c) => c.ep === "/players/topscorers").map((c) => Number(c.p.league));
    assert.ok(st.includes(39), "国内リーグの順位表を引いていない");
    // ③ の予想より前の段(リーグ知識の収集など)が引く表は対象外。欧州の大会・国内カップの表を「チームの順位」として引いていないこと
    assert.ok(!st.includes(45), "国内カップ(45)の順位表を引いた");
    assert.ok(!ts.includes(45), "国内カップ(45)の得点ランキングを引いた: " + ts.join(","));
    // 保存した記録
    const anyTeam = idOf(REGISTERED_TEAMS[0].nameEn);
    const recKey = [...store.data.keys()].find((k) => /^learn:ownpred:\d+$/.test(k));
    assert.ok(recKey, "予想の記録が保存されていない");
    const rec = JSON.parse(store.data.get(recKey));
    assert.deepStrictEqual(rec.leagueBasis, { v: 2, home: 39, away: 39, matchIsLeague: true, homeBasis: "match", awayBasis: "match" });
    assert.strictEqual(rec.supplied.standingsDiff, true, "順位が「分からない」になった");
    assert.ok(Array.isArray(rec.notApplicable));
    assert.ok(!rec.missingFeatures.includes("clubEloDiff"), "クラブElo を「データ不足」に数えた");
    assert.ok(!rec.missingFeatures.includes("standingsDiff"));
    // 成長ログ
    const g = await store.getJSON("learn:growthlog:latest");
    assert.ok(g && g.leagueRule, "成長ログにリーグの決め方の内訳が無い");
    assert.strictEqual(g.leagueRule.v, 2);
    assert.strictEqual(g.leagueRule.predictions, result.newPredictionsLogged);
    assert.strictEqual(g.leagueRule.matchLeague, result.newPredictionsLogged);
    assert.strictEqual(g.leagueRule.differsFromLegacy, result.newPredictionsLogged, "これまでの決め方(欧州の大会・国内カップ)と違うリーグになった数");
    assert.ok(g.diagnosis && g.diagnosis.v === 2 && g.diagnosis.periods && g.diagnosis.periods.all, "成長ログに切り分け表が無い"); // v106: 版 2
    assert.ok(anyTeam > 0);
  });

  await t("G2 欧州の大会の試合(4月): 学習していない暦年のリーグの相手は、順位を使わない。怪我人は、相手の国内リーグの今のシーズン(2027)で引く", async () => {
    const { runDailyLearning } = require(learnPath("dailyJob.js"));
    const store = makeStore();
    const NOWD = new Date("2027-04-07T03:00:00Z");
    const ids = new Map(); let nextId = 1000;
    const idOf = (name) => { if (!ids.has(name)) ids.set(name, nextId++); return ids.get(name); };
    const calls = [];
    const mk = (teamId, i, lid, round, name, season) => ({
      fixture: { id: teamId * 100 + i, date: new Date(NOWD.getTime() - (i * 3 + 2) * 86400000).toISOString(), status: { short: "FT" } },
      league: { id: lid, name, season, round },
      teams: { home: { id: teamId, name: "T" + teamId }, away: { id: 9000 + i, name: "Opp" + i } }, goals: { home: 2, away: 1 },
    });
    const lastList = (teamId) => {
      if (teamId === 4242) {
        // 相手: 学習していない国の、暦年のリーグ(999・2027年のシーズンが3月に始まった)。その前は欧州の大会(2026/27 = シーズン 2026)
        return [mk(teamId, 0, 999, "Regular Season - 3", "Far League", 2027), mk(teamId, 1, 848, "Round of 16", "UEFA Europa Conference League", 2026),
          mk(teamId, 2, 999, "Regular Season - 2", "Far League", 2027), mk(teamId, 3, 999, "Regular Season - 1", "Far League", 2027), mk(teamId, 4, 848, "Round of 16", "UEFA Europa Conference League", 2026)];
      }
      // 予想する側: 直近は欧州の大会・その前はプレミア(39・シーズン 2026)
      return [mk(teamId, 0, 848, "Round of 16", "UEFA Europa Conference League", 2026), ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => mk(teamId, i, 39, "Regular Season - " + (32 - i), "Premier League", 2026))];
    };
    const api = async (ep, p) => {
      calls.push({ ep, p: { ...(p || {}) } });
      if (ep === "/fixtures" && p.team && p.last) return { response: lastList(Number(p.team)) };
      if (ep === "/fixtures" && p.team && p.next) {
        return { response: [{
          fixture: { id: 800000 + Number(p.team), date: new Date(NOWD.getTime() + 30 * 3600000).toISOString(), status: { short: "NS" } },
          league: { id: 848, name: "UEFA Europa Conference League", country: "World", season: 2026, round: "Quarter-finals" },
          teams: { home: { id: Number(p.team), name: "T" + p.team }, away: { id: 4242, name: "FarFC" } }, goals: { home: null, away: null },
        }] };
      }
      if (ep === "/standings") {
        const rowsSt = [...Array.from({ length: 400 }, (_, i) => 1000 + i), 4242].map((tid, i) => ({ rank: i + 1, team: { id: tid }, points: 60 - (i % 20), all: { played: 31, goals: { for: 40, against: 30 } } }));
        return { response: [{ league: { id: Number(p.league), standings: [rowsSt] } }] }; // どのリーグを聞かれても表を返す(聞かないことを確かめるため)
      }
      return { response: [] };
    };
    const result = await runDailyLearning({
      callApiFootball: api, resolveTeamId: async (name) => idOf(name),
      upstashEnabled: true, upstashCmd: store.cmd, upstashGetJSON: store.getJSON, upstashSetJSON: store.setJSON, now: () => NOWD,
    });
    assert.strictEqual(result.ok, true, JSON.stringify(result).slice(0, 300));
    assert.ok(result.newPredictionsLogged > 0, "予想が1件も立っていない");
    // 相手(4242)の順位・得点ランキングは、どの大会の表でも引かない(学習の材料と同じ = 国内リーグが材料に無いチームの勝点は「分からない」)
    const st = calls.filter((c) => c.ep === "/standings").map((c) => Number(c.p.league));
    const ts = calls.filter((c) => c.ep === "/players/topscorers").map((c) => Number(c.p.league));
    assert.ok(!st.includes(999), "学習していないリーグ(999)の順位表を引いた");
    assert.ok(!ts.includes(999) && !ts.includes(848), "相手の得点ランキングを引いた: " + ts.join(","));
    assert.ok(st.includes(39), "予想する側の国内リーグの順位表を引いていない");
    // 怪我人: 相手は、国内リーグの今のシーズン(2027)。決まり(7月で切り替え = 2026)に戻っていないこと
    const injAway = [...new Set(calls.filter((c) => c.ep === "/injuries" && Number(c.p.team) === 4242).map((c) => Number(c.p.season)))];
    assert.deepStrictEqual(injAway, [2027], "相手の怪我人を引いたシーズン: " + injAway.join(","));
    const recKey = [...store.data.keys()].find((k) => /^learn:ownpred:\d+$/.test(k));
    const rec = JSON.parse(store.data.get(recKey));
    const injHome = [...new Set(calls.filter((c) => c.ep === "/injuries" && Number(c.p.team) === rec.homeTeamId).map((c) => Number(c.p.season)))];
    assert.deepStrictEqual(injHome, [2026], "予想する側の怪我人を引いたシーズン: " + injHome.join(","));
    // 保存した記録: 順位・得点ランキングは「定義上使わない」(データ不足に数えない)
    assert.deepStrictEqual(rec.leagueBasis, { v: 2, home: 39, away: null, matchIsLeague: false, homeBasis: "known", awayBasis: "unlearned" });
    assert.strictEqual(rec.supplied.standingsDiff, false);
    assert.ok(rec.notApplicable.includes("standingsDiff") && rec.notApplicable.includes("topScorerDiff"), JSON.stringify(rec.notApplicable));
    assert.ok(!rec.missingFeatures.includes("standingsDiff") && !rec.missingFeatures.includes("topScorerDiff") && !rec.missingFeatures.includes("clubEloDiff"), JSON.stringify(rec.missingFeatures));
    assert.strictEqual(rec.features.standingsDiff, 0, "分からない順位に値を入れた");
    const g = await store.getJSON("learn:growthlog:latest");
    assert.deepStrictEqual([g.leagueRule.predictions, g.leagueRule.matchLeague, g.leagueRule.ownLeague, g.leagueRule.unknownHome, g.leagueRule.unknownAway],
      [result.newPredictionsLogged, 0, result.newPredictionsLogged, 0, result.newPredictionsLogged]);
  });

  console.log("■ S. その場の分析(server.js)を実際に呼ぶ");
  process.env.PORT = "0"; process.env.API_FOOTBALL_KEY = "k"; process.env.ANTHROPIC_API_KEY = "";
  process.env.UPSTASH_REDIS_REST_URL = "http://127.0.0.1:1"; process.env.UPSTASH_REDIS_REST_TOKEN = "t";
  process.env.RATE_LIMIT_PER_MINUTE = "100000"; process.env.SELF_HEAL_DAILY_LEARNING = "0"; process.env.PER_IP_HEAVY_CALLS_PER_DAY = "1000000"; process.env.LINEUP_WATCH = "0";
  process.env.DAILY_API_BUDGET = "100000";
  const srv = require(path.join(S, "server.js"));
  const store2 = makeStore();
  const now = Date.now();
  const TEAMS = { porto: { id: 212, name: "FC Porto", country: "Portugal" }, arsenal: { id: 42, name: "Arsenal", country: "England" } };
  const LEAGUE_OF = { 212: { id: 94, name: "Primeira Liga", country: "Portugal" }, 42: { id: 39, name: "Premier League", country: "England" } };
  const finished = (i, teamId, name) => {
    // いちばん新しい試合(i=0)は、ポルトは国内カップ(96)・アーセナルは欧州の大会(2)。それより前は国内リーグ
    const cup = i === 0 ? (teamId === 212 ? { id: 96, name: "Taça de Portugal", round: "Quarter-finals" } : { id: 2, name: "UEFA Champions League", round: "League Stage - 6" }) : null;
    const lg = cup || { ...LEAGUE_OF[teamId], round: "Regular Season - " + (16 - i) };
    return {
      fixture: { id: 9000 + teamId * 20 + i, date: new Date(now - (i + 1) * 4 * 86400000).toISOString(), status: { short: "FT" }, venue: { name: "S" } },
      league: { id: lg.id, name: lg.name, country: lg.country || "World", season: 2026, round: lg.round },
      teams: { home: { id: i % 2 ? teamId : 5000 + i, name: i % 2 ? name : "Opp" + i, winner: !!(i % 2) }, away: { id: i % 2 ? 5000 + i : teamId, name: i % 2 ? "Opp" + i : name, winner: !(i % 2) } },
      goals: { home: i % 2 ? 2 : 0, away: i % 2 ? 0 : 1 }, score: { halftime: { home: 1, away: 0 }, fulltime: { home: i % 2 ? 2 : 0, away: i % 2 ? 0 : 1 } },
    };
  };
  const apiCalls = [];
  srv.__setTestHooks({
    upstashCmd: store2.cmd, upstashGetJSON: store2.getJSON, upstashSetJSON: store2.setJSON,
    callApiFootball: async (ep, p) => {
      apiCalls.push({ ep, p: { ...(p || {}) } });
      if (ep === "/teams" && p && p.search) { const k = String(p.search).toLowerCase(); const hit = Object.keys(TEAMS).find((n) => k.includes(n)); return { response: hit ? [{ team: TEAMS[hit] }] : [] }; }
      if (ep === "/fixtures" && p && p.team && p.last) { const tm = Object.values(TEAMS).find((x) => x.id === Number(p.team)); return { response: tm ? Array.from({ length: 10 }, (_, i) => finished(i, tm.id, tm.name)) : [] }; }
      if (ep === "/standings") {
        const lid = Number(p.league);
        const tid = lid === 39 ? 42 : lid === 94 ? 212 : null;
        return { response: tid ? [{ league: { id: lid, standings: [[{ rank: lid === 39 ? 2 : 1, team: { id: tid }, points: lid === 39 ? 33 : 40, all: { played: 15, goals: { for: 30, against: 10 } } }]] } }] : [] };
      }
      return { response: [] };
    },
  });
  await sleep(200);
  await t("S1 直近が国内カップ・欧州の大会のクラブでも、それぞれの国内リーグの順位表を引く(これまでは、その大会の表を引くか、見つからなかった)", async () => {
    const r = await srv.__v104ForTest.handleMatchAnalysis(new URLSearchParams({ home: "FC Porto", away: "Arsenal" }), "1.1.1.1", { skipLlm: true });
    assert.strictEqual(r.status, 200); assert.strictEqual(r.body.ok, true, JSON.stringify(r.body).slice(0, 300));
    const st = apiCalls.filter((c) => c.ep === "/standings").map((c) => Number(c.p.league)).sort((a, b) => a - b);
    assert.deepStrictEqual([...new Set(st)], [39, 94], "引いた順位表: " + st.join(","));
    const ts = [...new Set(apiCalls.filter((c) => c.ep === "/players/topscorers").map((c) => Number(c.p.league)))].sort((a, b) => a - b);
    assert.deepStrictEqual(ts, [39, 94], "引いた得点ランキング: " + ts.join(","));
    assert.ok(!(r.body.dataNotes || []).some((n) => /リーグIDを特定できなかった/.test(n)), "リーグを特定できなかった、の注記が出た");
    // 勝点の差: ポルト 40/15 − アーセナル 33/15
    assert.ok(Math.abs(r.body.featuresUsed.standingsDiff - (40 / 15 - 33 / 15)) < 1e-6, String(r.body.featuresUsed.standingsDiff));
  });
  await t("S2 日次の報告(/api/learning/daily-report): 切り分け表・リーグの決め方の内訳・v105 の材料の数(順位を置き換えた記録の数)を、?only= で読める", async () => {
    const http = require("http");
    const PORT = srv.server.address().port;
    const get = (p) => new Promise((resolve, reject) => {
      const rq = http.request({ host: "127.0.0.1", port: PORT, path: p, method: "GET" }, (res) => { let d = ""; res.on("data", (c) => d += c); res.on("end", () => { let j = null; try { j = JSON.parse(d); } catch (e) { j = { raw: d }; } resolve({ status: res.statusCode, body: j }); }); });
      rq.on("error", reject); rq.end();
    });
    const todayJst = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
    const diag = dg.buildDiagnosis([
      drec({ id: 1, lg: 39, daysAgo: 1, pick: "home", actual: "home" }),
      { ...drec({ id: 2, lg: 39, daysAgo: 2, pick: "home", actual: "draw" }), finalProbs: undefined },
    ], { nowMs: NOW });
    const g = {
      date: todayJst, ranAt: new Date().toISOString(), runsToday: 1, diagnosis: diag,
      leagueRule: { v: 2, predictions: 30, matchLeague: 27, ownLeague: 3, unknownHome: 0, unknownAway: 1, differsFromLegacy: 6 },
      v105Context: { predictions: 30, ownElo: 28, enrichedRecords: 1210, standingsRedefined: 87 },
    };
    await store2.setJSON("learn:growthlog:latest", g);
    const r = await get("/api/learning/daily-report?only=diagnosis.periods.all.withOdds,diagnosis.periods.all.unscored,leagueRule,v105Context.standingsRedefined,v105Context.enrichedRecords,v105Context");
    assert.strictEqual(r.status, 200, JSON.stringify(r.body).slice(0, 200));
    const parts = r.body.parts;
    assert.ok(parts, JSON.stringify(r.body).slice(0, 300));
    assert.deepStrictEqual(parts["diagnosis.periods.all.withOdds"], diag.periods.all.withOdds);
    assert.deepStrictEqual(parts["diagnosis.periods.all.unscored"], { n: 1, hits: 0, hitPct: 0, draws: 1 });
    assert.deepStrictEqual(parts.leagueRule, g.leagueRule);
    assert.strictEqual(parts["v105Context.standingsRedefined"], 87);
    assert.strictEqual(parts["v105Context.enrichedRecords"], 1210);
    assert.deepStrictEqual(parts.v105Context, g.v105Context);
    // 全文でも同じ値(?only= は全文から取り出すだけ)
    const full = await get("/api/learning/daily-report");
    assert.strictEqual(full.status, 200);
    assert.deepStrictEqual(full.body.leagueRule, g.leagueRule); assert.deepStrictEqual(full.body.v105Context, g.v105Context);
    assert.strictEqual(full.body.diagnosis.records, 2);
    // 成長ログに無い日は null(作り話をしない)
    assert.ok(serverSrc.includes("          v105Context: g.v105Context || null,\n"));
  });

  console.log(`\n=== 結果: ${pass}件成功 / ${fail}件失敗 ===`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
