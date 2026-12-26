/**
 * v108_test.js — v108(2026年12月24日)「経験を捨てない・学ぶ力を強くする」
 * ----------------------------------------------------------------------------
 * 利用者の指示(12/24):「案Aのような副作用がない。かつ、AIが賢くなるようなアップデート」「時間をかけて確実に賢くなり、未来では確実に
 *   点数まで当てれるような」「一切妥協はしないでください。どれだけ時間とリソースがかかっても良いです」。
 *
 * 本番の実測(12/21 の学習記録)で分かったこと:
 *   ・学習に使える「自分の予想と結果」は直近 2,000件だけで、11/29 に満杯になってから、毎晩 古い順に学習から外れていた。
 *   ・v105 で足した7つの材料の重みは、どれも 0 のままだった(1つずつ確かめる手続きが無かった)。
 *   ・xG(決定機の質)の材料は 1,209試合ぶんしか無く(過去試合の 3%)、きのうの試合 80 のうち 50 は取らないままになっていた。
 *
 * このテストが確かめること:
 *   A  長い記憶(learning/experienceArchive.js): 小さな行にする/戻す・読む・足す・古い記録の回収・毎晩の同期
 *   B  新しい材料を1つ足す候補(learning/predictionModel.js introduceOne)
 *   C  xG の過去ぶん(learning/xgHistory.js)と、混ぜる割合(α)の採否の確認(learning/modelTuning.js)
 *   D  スコアの形の測定(learning/scoreShape.js)
 *   E  毎日の学習を通しで(止めた晩は v107 と同じ動き・古い記録が学習に入る・読めない夜・回収・成長ログ)
 *   F  書き方の確認(勝敗の予想に手を入れていないこと・メモリを手放す順番・黙って続行する catch が無いこと)
 */
"use strict";
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const S = process.env.V108_ROOT || __dirname;
const L = (f) => path.join(S, "learning", f);
const breath = require(L("breath.js"));
const pm = require(L("predictionModel.js"));
const gm = require(L("goalsModel.js"));
const mc = require(L("matchContent.js"));
const now = require(L("noOddsWeights.js"));
const ea = require(L("experienceArchive.js"));
const ss = require(L("scoreShape.js"));
const xh = require(L("xgHistory.js"));
const mt = require(L("modelTuning.js"));
const cf = require(L("contextFeatures.js"));

let pass = 0, fail = 0;
// V108_ONLY=A,D のように節の頭文字を渡すと、その節だけ走る。E0,E3 のように項目の番号を渡すと、その項目だけ走る
//   (変異テストを速く回すための道具。渡さなければ全部走る。E1 以降は、E0 が用意した晩を使うので、E0 と一緒に渡す)
const ONLY = String(process.env.V108_ONLY || "").split(",").map((x) => x.trim().toUpperCase()).filter(Boolean);
const t = async (name, fn) => {
  if (ONLY.length && !ONLY.includes(String(name)[0].toUpperCase()) && !ONLY.includes(String(name).split(" ")[0].toUpperCase())) return;
  try { await fn(); pass++; console.log("  ✓ " + name); }
  catch (e) { fail++; console.log("  ✗ " + name + " — " + (e && e.stack ? e.stack.split("\n").slice(0, 4).join(" | ") : e)); }
};
const countYields = (gen) => { let n = 0; let r = gen.next(); while (!r.done) { n++; r = gen.next(); } return { n, value: r.value }; };
const sha = (o) => crypto.createHash("sha256").update(JSON.stringify(o === undefined ? null : o)).digest("hex").slice(0, 12);
// 大きな入れ物どうしを比べる。assert.deepStrictEqual は、違ったときの「違いの表示」を作るのに、大きな入れ物だとメモリを使い切ることがある
//   (変異テストで、実際に 5GB を超えて止められた)。ここでは、鍵の順をそろえた文字列にして比べ、違ったら、違い始めた所の前後だけを出す。
const stableJson = (v) => JSON.stringify(v === undefined ? null : v, (k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.keys(x).sort().reduce((o, kk) => { o[kk] = x[kk]; return o; }, {}) : x));
const sameBig = (a, b, msg) => {
  const x = stableJson(a), y = stableJson(b);
  if (x === y) return;
  let i = 0; while (i < x.length && i < y.length && x.charCodeAt(i) === y.charCodeAt(i)) i++;
  assert.fail(`${msg || "中身が違う"}(${x.length} 文字と ${y.length} 文字。${i} 文字めから): …${x.slice(Math.max(0, i - 70), i + 70)}… と …${y.slice(Math.max(0, i - 70), i + 70)}…`);
};
const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg || "値が違う"}: ${a} と ${b}(許す差 ${eps})`);
const withEnv = async (name, value, fn) => { const old = process.env[name]; if (value === undefined) delete process.env[name]; else process.env[name] = value; try { return await fn(); } finally { if (old === undefined) delete process.env[name]; else process.env[name] = old; } };
const clone = (x) => JSON.parse(JSON.stringify(x));

// ---- 決まった乱数で作る小さな世界(v107_test.js と同じ作り方。答え合わせ済みの記録 1,500件) ----
//   本当の得点の出方: 総得点の平均 約3点・引き分けの補正 ρ = −0.12。リーグで総得点が違う。素の期待得点は総得点が低め(本番で見つかったずれと同じ向き)。
function makeWorld(pmod, mcBuild, n, seed0, idBase, startMs) {
  let seed = seed0;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const sampleScore = (lh, la, rho) => {
    const g = pmod.scoreGrid(lh, la, 8, rho); const u = rnd(); let acc2 = 0;
    for (let h = 0; h <= 8; h++) for (let a = 0; a <= 8; a++) { acc2 += g[h][a]; if (u <= acc2) return [h, a]; }
    return [1, 1];
  };
  const leagues = [39, 140, 78, 135, 61, 98];
  const lgMult = { 39: 1.0, 140: 0.93, 78: 1.12, 135: 0.95, 61: 1.0, 98: 0.9 };
  const recs = [];
  for (let i = 0; i < n; i++) {
    const lg = leagues[i % leagues.length];
    const attackSum = Math.round((rnd() - 0.5) * 1.2 * 1000) / 1000;
    const T = 3.0 * lgMult[lg] * Math.exp((rnd() - 0.5) * 0.4 + 0.12 * attackSum);
    const share = 0.35 + rnd() * 0.35;
    const lh = T * share, la = T * (1 - share), rhoTrue = -0.12;
    const g = pmod.scoreGrid(lh, la, 8, rhoTrue);
    let tph = 0, tpd = 0, tpa = 0;
    for (let h = 0; h <= 8; h++) for (let a = 0; a <= 8; a++) { if (h > a) tph += g[h][a]; else if (h < a) tpa += g[h][a]; else tpd += g[h][a]; }
    const jit = (x) => Math.max(0.04, x + (rnd() - 0.5) * 0.04);
    let ph = jit(tph), pd = jit(tpd), pa = jit(tpa); const s = ph + pd + pa; ph /= s; pd /= s; pa /= s;
    const r4 = (x) => Math.round(x * 10000) / 10000;
    const fp = { homeWin: r4(ph), draw: r4(pd), awayWin: r4(pa), source: i % 5 === 0 ? "model" : "market_blend" };
    const rawLh = Math.round((1.25 + (share - 0.5) * 1.6) * 1e6) / 1e6, rawLa = Math.round((1.11 - (share - 0.5) * 1.6) * 1e6) / 1e6;
    const [hg, ag] = sampleScore(lh, la, rhoTrue);
    const kickoff = new Date(startMs + i * 3600e3 * 2).toISOString();
    const rec = {
      fixtureId: idBase + i, kickoff, resolvedAt: kickoff, leagueId: lg, league: "League " + lg, homeLambda: rawLh, awayLambda: rawLa, finalProbs: fp,
      predictedWinner: ph >= pa ? (Math.abs(ph - pa) < 0.03 ? "draw" : "home") : "away",
      features: { attackSum, concededSum: Math.round((rnd() - 0.5) * 1000) / 1000, ratingLambdaSum: 0, xgSum: 0, formDiff: Math.round((share - 0.5) * 4 * 100) / 100 },
      supplied: { goalRateDiff: true, ratingLambdaDiff: false, xgDiff: false, formDiff: true },
      resolved: true, actualScore: { home: hg, away: ag }, actualWinner: hg > ag ? "home" : hg < ag ? "away" : "draw",
      ...(i % 5 === 0 ? {} : { marketImplied: { homePct: Math.round(ph * 1000) / 10, drawPct: Math.round(pd * 1000) / 10, awayPct: Math.round(pa * 1000) / 10 } }),
    };
    rec.correct = rec.predictedWinner === rec.actualWinner;
    if (typeof mcBuild === "function") rec.content = mcBuild(rec, i);
    recs.push(rec);
  }
  return { recs, leagues, rnd };
}
const MODELS = [null, { display: "lambda" }, { display: "final" },
  { display: "final", calibration: { fittedAt: "2026-12-01T00:00:00.000Z", over25: { adopted: true, T: 1.6 }, btts: { adopted: true, T: 1.25 } } }];
const mcBuild = (rec, i) => mc.buildMatchContent({ homeLambda: rec.homeLambda, awayLambda: rec.awayLambda, finalProbs: rec.finalProbs, rho: 0.07, model: MODELS[i % MODELS.length] });
// W = 直近の一覧に入っている記録(1,500件・2026-09-01 から2時間おき)/ OLD = 一覧から外れた古い記録(600件・2026-07-01 から)
const W = makeWorld(pm, mcBuild, 1500, 20261223, 700000, Date.UTC(2026, 8, 1));
const OLD = makeWorld(pm, mcBuild, 600, 20260701, 600000, Date.UTC(2026, 6, 1));
const RHO = () => 0.07;
const NOW_ISO = "2027-01-10T00:00:00.000Z";

// ---- 保存先の代わり(Upstash の REST と同じ命令の形。SCAN は、鍵を名前の順に並べて COUNT 個ずつ調べる) ----
function makeStore() {
  const data = new Map(); const log = [];
  const hooks = { failGet: new Set(), failGetOnce: new Set(), failSet: new Set(), failLrange: new Set(), failRpush: new Set(), failRpushAfter: new Map(), failScan: 0, failMget: 0, scanDupes: false };
  const cmd = async (c) => {
    const [op, ...a] = c; log.push([op, a[0]]);
    if (op === "GET") { if (hooks.failGet.has(a[0])) throw new Error("store_down"); if (hooks.failGetOnce.delete(a[0])) throw new Error("store_blip"); return data.has(a[0]) ? data.get(a[0]) : null; }
    if (op === "MGET") { if (hooks.failMget > 0) { hooks.failMget--; throw new Error("store_blip"); } return a.map((k) => (data.has(k) && typeof data.get(k) === "string" ? data.get(k) : null)); }
    if (op === "SET") { if (hooks.failSet.has(a[0])) throw new Error("store_down"); if (a[2] === "NX" && data.has(a[0])) return null; data.set(a[0], a[1]); return "OK"; }
    if (op === "DEL") { let n = 0; for (const k of a) if (data.delete(k)) n++; return n; }
    if (op === "INCR") { const v = (parseInt(data.get(a[0]), 10) || 0) + 1; data.set(a[0], String(v)); return v; }
    if (op === "INCRBY") { const v = (parseInt(data.get(a[0]), 10) || 0) + (parseInt(a[1], 10) || 0); data.set(a[0], String(v)); return v; }
    if (op === "HGETALL") { const h = data.get(a[0]); return h ? Object.entries(h).flat() : []; }
    if (op === "HGET") { const h = data.get(a[0]); return h && a[1] in h ? h[a[1]] : null; }
    if (op === "HLEN") { const h = data.get(a[0]); return h ? Object.keys(h).length : 0; }
    if (op === "HSET") { const h = data.get(a[0]) || {}; for (let i = 1; i + 1 < a.length; i += 2) h[a[i]] = a[i + 1]; data.set(a[0], h); return 1; }
    if (op === "HDEL") { const h = data.get(a[0]) || {}; let n = 0; for (const f of a.slice(1)) if (f in h) { delete h[f]; n++; } data.set(a[0], h); return n; }
    if (op === "HINCRBY") { const h = data.get(a[0]) || {}; h[a[1]] = String((parseInt(h[a[1]], 10) || 0) + Number(a[2])); data.set(a[0], h); return Number(h[a[1]]); }
    if (op === "LRANGE") { if (hooks.failLrange.has(a[0])) throw new Error("store_down"); const l = data.get(a[0]) || []; let s = parseInt(a[1], 10), e = parseInt(a[2], 10); if (s < 0) s = Math.max(0, l.length + s); if (e < 0) e = l.length + e; return l.slice(s, e + 1); }
    if (op === "LLEN") return (data.get(a[0]) || []).length;
    if (op === "RPUSH") {
      if (hooks.failRpush.has(a[0])) throw new Error("store_down");
      if (hooks.failRpushAfter.has(a[0])) { const left = hooks.failRpushAfter.get(a[0]); if (left <= 0) throw new Error("store_down"); hooks.failRpushAfter.set(a[0], left - 1); }
      const l = data.get(a[0]) || []; l.push(...a.slice(1)); data.set(a[0], l); return l.length;
    }
    if (op === "LPUSH") { const l = data.get(a[0]) || []; l.unshift(...a.slice(1)); data.set(a[0], l); return l.length; }
    if (op === "LREM") { const l = data.get(a[0]) || []; data.set(a[0], l.filter((v) => v !== a[2])); return 1; }
    if (op === "LTRIM") { const l = data.get(a[0]) || []; let s = parseInt(a[1], 10), e = parseInt(a[2], 10); if (s < 0) s = Math.max(0, l.length + s); if (e < 0) e = l.length + e; data.set(a[0], l.slice(s, e + 1)); return "OK"; }
    if (op === "EXPIRE" || op === "PEXPIRE") return 1;
    if (op === "EXISTS") return a.filter((k) => data.has(k)).length;
    if (op === "SCAN") {
      if (hooks.failScan > 0) { hooks.failScan--; throw new Error("scan_blip"); }
      const mi = a.indexOf("MATCH"), ci = a.indexOf("COUNT");
      const pat = mi >= 0 ? a[mi + 1] : "*"; const count = ci >= 0 ? Math.max(1, parseInt(a[ci + 1], 10) || 10) : 10;
      const re = new RegExp("^" + String(pat).replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$");
      const keys = [...data.keys()].sort(); const start = parseInt(a[0], 10) || 0;
      const slice = keys.slice(start, start + count); const next = start + count >= keys.length ? "0" : String(start + count);
      const hit = slice.filter((k) => re.test(k));
      return [next, hooks.scanDupes ? hit.concat(hit.slice(0, 2)) : hit]; // 本物の SCAN は、同じ鍵を2回返すことがある
    }
    return null;
  };
  const getJSON = async (k) => { const r = await cmd(["GET", k]).catch(() => null); return r === null || r === undefined ? null : (typeof r === "string" ? JSON.parse(r) : r); };
  const setJSON = async (k, v) => { if (hooks.failSet.has(k)) { log.push(["SET!", k]); return false; } await cmd(["SET", k, JSON.stringify(v)]); return true; };
  const read = (k) => { const v = data.get(k); return typeof v === "string" ? JSON.parse(v) : (v === undefined ? null : v); };
  const count = (op, k) => log.filter((x) => x[0] === op && (k === undefined || x[1] === k)).length;
  const rows = (k) => (data.get(k) || []).map((s) => JSON.parse(s));
  return { data, cmd, getJSON, setJSON, read, count, rows, log, hooks };
}

// ---- 欄をすべて持つ記録(本番の記録の形。小さな行にして戻したときに、学習が読む欄が落ちていないかを確かめる) ----
function richRecord() {
  return {
    fixtureId: 20811182, homeTeamEn: "Denmark Athletic", awayTeamEn: "Denmark Rangers", league: "Superliga", leagueId: 119, leagueCountry: "Denmark",
    homeFormScore: 0.4, awayFormScore: -0.2, predictedWinner: "home", homeLambda: 1.5634684207895195, awayLambda: 0.917822588025794,
    features: { formDiff: -0.39999999999999997, goalRateDiff: 1.2, injuryDiff: 1, standingsDiff: 0.6499999999999999, headToHeadDiff: -4, fatigueDiff: 0, venueDiff: 0.47000000000000003,
      suspensionDiff: 0, xgDiff: 0.52, topScorerDiff: 0, marketEdge: 0.264, ratingLambdaDiff: 0.76, ratingLambdaSum: 0.11999999999999966, clubEloDiff: 0, squadRatingDiff: 0.009999999999999787,
      ownEloDiff: 0.2575, restDiff: -0.029, euroLoadDiff: 0, stakesDiff: 1, managerNewDiff: -1, xiRatingDiff: -0.01, derbySum: 1, attackSum: -0.8999999999999997, concededSum: 0.30000000000000027, fatigueSum: 0, xgSum: -1.32 },
    weightsSnapshot: { homeBase: 1.25, awayBase: 1.11, rho: 0.031919, marketBlend: 0.9, version: 41 },
    factorImportance: [{ key: "formDiff", pct: 40 }], finalProbs: { homeWin: 0.525, draw: 0.26, awayWin: 0.215, source: "second_opinion_blend" },
    rawFinalProbs: { homeWin: 0.5183, draw: 0.2641, awayWin: 0.2176 }, probCalibration: { regime: "odds", T: 0.95 },
    homeTeamId: 11952, awayTeamId: 11957,
    supplied: { formDiff: true, goalRateDiff: true, injuryDiff: true, standingsDiff: true, headToHeadDiff: true, fatigueDiff: true, venueDiff: true, suspensionDiff: true, xgDiff: true, topScorerDiff: true,
      marketEdge: true, ratingLambdaDiff: true, clubEloDiff: false, squadRatingDiff: true, ownEloDiff: true, restDiff: true, euroLoadDiff: true, stakesDiff: false, managerNewDiff: true, xiRatingDiff: true },
    missingFeatures: ["clubEloDiff"], notApplicable: [], squadRatings: { home: 5.95, away: 5.94 }, xiRatings: { home: 5.96, away: 5.97 },
    matchContext: { home: { ownElo: 1453, restDays: 6.9, euroLoad: 0, stakes: null, managerNew: 0 }, away: { ownElo: 1350, restDays: 7.1, euroLoad: 0, stakes: null, managerNew: 1 }, derby: 1 },
    ctxEnriched: ["stakesDiff", "derbySum"], lambdaClamped: false,
    kickoff: "2026-12-24T13:00:00+00:00", loggedAt: "2026-12-23T15:08:36.756Z", resolved: true, actualWinner: "home", correct: true, resolvedAt: "2026-12-24T15:10:44.150Z",
    odds: { home: 1.84, draw: 3.81, away: 3.83, bookmakerCount: 7 }, marketImplied: { homePct: 50.9, drawPct: 24.6, awayPct: 24.5, overroundPct: 6.7 },
    oddsTotals: { over25: 1.86, under25: 1.88, books: 6, pOver25: 0.5033, bttsYes: 1.74, bttsNo: 1.99, bttsBooks: 5, pBtts: 0.5246 },
    apifbImplied: { homePct: 54, drawPct: 25, awayPct: 21 }, apifbBlendUsed: { w: 0.05, pct: 5 }, oddsSource: { kind: "single", provider: "api-football" }, blendUsed: { w: 0.9, marketPct: 90, aiPct: 10 },
    predictedScoreline: "2-1", official: true, learnedCompetition: true, weightsVersion: 41, featureTrust: { avgScore: 0.94, parts: [] },
    content: { v: 2, raw: { ou25: 0.447, btts: 0.497, exp: 2.462, hcs: 0.301, acs: 0.283, top: [{ s: "1-1", p: 0.125 }] }, fin: { ou25: 0.392, btts: 0.42, exp: 2.256, top: [{ s: "1-0", p: 0.156 }], lh: 1.445, la: 0.811, ok: true },
      disp: "market", cal: null, shown: { ou25: 0.503, btts: 0.525, exp: 2.687, top: [{ s: "1-1", p: 0.124 }], style: "mid/clear" }, r0: 0.03462,
      lvl: { ok: true, lh: 1.731028, la: 1.051572, rho: -0.040715, t: 2.7826, exact: true }, mkt: { ok: true, lh: 1.686018, la: 1.001447, rho: -0.080036, t: 2.6875, exact: true, po: 0.5033 },
      sp: { lh: 1.686018, la: 1.001447, rho: -0.080036 }, psl: "2-1" },
    tier: { rank: "B", conf: 0.52, rawConf: 0.525, basis: "bin", tS: 0.65, tA: 0.6, tSkip: 0.5, v: 1 },
    challenger: { gen: "2026-12-08T12:00:07.923Z", v: 16, predictedWinner: "home", probs: { homeWin: 0.5116, draw: 0.2585, awayWin: 0.2299 }, src: "market_blend" },
    noOdds: { used: false, alt: { predictedWinner: "away", probs: { homeWin: 0.31, draw: 0.28, awayWin: 0.41 } } },
    morning: { predictedWinner: "draw", finalProbs: { homeWin: 0.35, draw: 0.36, awayWin: 0.29, source: "market_blend" }, rawFinalProbs: { homeWin: 0.34, draw: 0.37, awayWin: 0.29 }, tier: { rank: "skip", conf: 0.36, rawConf: 0.36 }, predictedScoreline: "1-1", savedAt: "2026-12-24T12:00:00.000Z" },
    promoted: { at: "2026-12-24T12:00:00.000Z", changedPick: true, confirmed: true, count: 1 },
    preKick: { at: "2026-12-24T12:00:00.000Z", confirmed: true, formations: { home: "4-4-2", away: "4-3-3" }, marketImplied: { homePct: 52.1, drawPct: 24.2, awayPct: 23.7 },
      blended: { predictedWinner: "home", probsPct: { homeWinPct: 53, drawPct: 25, awayWinPct: 22 }, probs: { home: 0.5283, draw: 0.2466, away: 0.2251 }, changedFromMorning: true } },
    actualScore: { home: 2, away: 0 }, similarPast: [{ fixtureId: 1 }], stateHypothesis: "x".repeat(90), marketScores: { markets: {} }, scorers: [{ id: 1 }],
  };
}

(async () => {
  console.log("v108: 経験を捨てない・学ぶ力を強くする");

  // ======================================================================
  console.log("\n[A] 長い記憶(learning/experienceArchive.js)");
  // 行の特徴量の並び(v1)。**この並びは、もう変えられない**(保存してある行の位置がずれる)。足すときは末尾だけ
  const ORDER_V1 = ["formDiff", "goalRateDiff", "injuryDiff", "standingsDiff", "headToHeadDiff", "fatigueDiff", "venueDiff", "suspensionDiff", "xgDiff", "topScorerDiff", "marketEdge",
    "ratingLambdaDiff", "clubEloDiff", "squadRatingDiff", "ownEloDiff", "restDiff", "euroLoadDiff", "stakesDiff", "managerNewDiff", "xiRatingDiff", "ratingLambdaSum", "attackSum", "concededSum", "fatigueSum", "xgSum", "derbySum"];
  await t("A1 特徴量の並びは v1 のまま(先頭26個は固定)。予想モデルの特徴量は、すべて並びに入っている(入れ忘れると、その特徴量が古い記録から落ちる)", async () => {
    assert.deepStrictEqual(ea.FEATURE_ORDER.slice(0, 26), ORDER_V1);
    assert.ok(Object.isFrozen(ea.FEATURE_ORDER));
    const all = [...Object.keys(pm.FEATURE_WEIGHT_MAP), ...Object.keys(pm.FEATURE_SUM_WEIGHT_MAP)];
    assert.deepStrictEqual(all.filter((k) => !ea.FEATURE_ORDER.includes(k)), [], "並びに無い特徴量");
    assert.strictEqual(new Set(ea.FEATURE_ORDER).size, ea.FEATURE_ORDER.length, "同じ名前が2回");
    assert.deepStrictEqual([ea.ROW_VERSION, ea.LIST_KEY, ea.STATE_KEY], [1, "learn:exp:v1", "learn:exp:v1:state"]);
  });
  await t("A2 欄をすべて持つ記録を小さな行にして戻す: 学習が読む欄が落ちない(数は小数6桁・確率は小数4桁の丸めの中で同じ)。行は、欄がすべて入った形でも 1.5KB 未満", async () => {
    const r = richRecord();
    const row = ea.compactOf(r);
    const bytes = Buffer.byteLength(JSON.stringify(row), "utf8");
    assert.ok(bytes < 1500, "行が大きい: " + bytes); assert.ok(bytes * 2 < JSON.stringify(r).length, "小さくなっていない"); // 欄がすべて入った、いちばん大きい形
    const x = ea.expand(JSON.parse(JSON.stringify(row)));
    assert.deepStrictEqual([x.fixtureId, x.fromArchive, x.archiveV, x.resolved], [20811182, true, 1, true]);
    assert.deepStrictEqual([x.kickoff, x.loggedAt, x.resolvedAt], ["2026-12-24T13:00:00.000Z", "2026-12-23T15:08:37.000Z", "2026-12-24T15:10:44.000Z"]); // 秒に丸める
    assert.deepStrictEqual([x.league, x.leagueId, x.leagueCountry, x.homeTeamId, x.awayTeamId, x.homeTeamEn, x.awayTeamEn], ["Superliga", 119, "Denmark", 11952, 11957, "Denmark Athletic", "Denmark Rangers"]);
    assert.deepStrictEqual([x.official, x.learnedCompetition, x.weightsVersion, x.predictedWinner, x.predictedScoreline], [true, true, 41, "home", "2-1"]);
    assert.deepStrictEqual([x.actualWinner, x.correct, x.actualScore], ["home", true, { home: 2, away: 0 }]);
    near(x.homeLambda, r.homeLambda, 5e-7); near(x.awayLambda, r.awayLambda, 5e-7);
    assert.deepStrictEqual(x.finalProbs, { homeWin: 0.525, draw: 0.26, awayWin: 0.215, source: "second_opinion_blend" }); assert.strictEqual(x.finalProbsReconstructed, undefined);
    assert.deepStrictEqual(x.rawFinalProbs, { homeWin: 0.5183, draw: 0.2641, awayWin: 0.2176 }); assert.deepStrictEqual(x.probCalibration, { regime: "odds", T: 0.95 });
    assert.deepStrictEqual(x.marketImplied, { homePct: 50.9, drawPct: 24.6, awayPct: 24.5 }); assert.deepStrictEqual(x.apifbImplied, { homePct: 54, drawPct: 25, awayPct: 21 });
    assert.deepStrictEqual(x.odds, { home: 1.84, draw: 3.81, away: 3.83, bookmakerCount: 7 }); assert.deepStrictEqual(x.oddsSource, { provider: "api-football" });
    assert.deepStrictEqual(x.oddsTotals, r.oddsTotals);
    assert.deepStrictEqual([x.blendUsed, x.apifbBlendUsed, x.weightsSnapshot], [{ w: 0.9 }, { w: 0.05 }, { rho: 0.031919, marketBlend: 0.9, apifbBlend: 0.05 }]);
    // 特徴量: 26個すべて(0 も含む)。値は小数6桁の丸めの中で同じ
    assert.deepStrictEqual(Object.keys(x.features), ORDER_V1);
    for (const k of ORDER_V1) near(x.features[k], r.features[k], 5e-7, k);
    assert.deepStrictEqual(x.supplied, r.supplied); // 欄があったものだけ(true/false とも)
    // 小数6桁まで残す(4桁に丸めない)。7桁めは四捨五入
    const fine = ea.expand(ea.compactOf({ ...r, features: { ...r.features, formDiff: 0.1234567, xgSum: -0.0000449 }, homeLambda: 1.2345678 }));
    assert.deepStrictEqual([fine.features.formDiff, fine.features.xgSum, fine.homeLambda], [0.123457, -0.000045, 1.234568]);
    assert.deepStrictEqual(x.ctxEnriched, ["stakesDiff", "derbySum"]); assert.deepStrictEqual(x.featureTrust, { avgScore: 0.94 });
    // 試合内容: 分布の中身(整合版・水準を合わせた分布・市場の分布・表示していた分布)
    const c = x.content;
    assert.deepStrictEqual([c.v, c.disp, c.r0, c.psl, c.cal, c.compact], [2, "market", 0.03462, "2-1", null, true]);
    assert.deepStrictEqual(c.fin, { ok: true, lh: 1.445, la: 0.811 });
    assert.deepStrictEqual(c.lvl, { ok: true, lh: 1.731028, la: 1.051572, rho: -0.040715, t: 2.7826 });
    assert.deepStrictEqual(c.mkt, { ok: true, lh: 1.686018, la: 1.001447, rho: -0.080036, t: 2.6875, po: 0.5033 });
    assert.deepStrictEqual(c.sp, { lh: 1.686018, la: 1.001447, rho: -0.080036 });
    assert.deepStrictEqual([c.raw, c.shown], [{ ou25: 0.447, btts: 0.497, exp: 2.462 }, { ou25: 0.503, btts: 0.525, exp: 2.687 }]);
    assert.strictEqual(mc.isLeveled({ ...c, shown: c.shown }), true, "表示していた分布の中身がそろっている");
    assert.deepStrictEqual(x.tier, { rank: "B", conf: 0.52, rawConf: 0.525 });
    assert.deepStrictEqual(x.challenger, { predictedWinner: "home", probs: { homeWin: 0.5116, draw: 0.2585, awayWin: 0.2299 } });
    assert.deepStrictEqual(x.noOdds, { used: false, alt: { predictedWinner: "away", probs: { homeWin: 0.31, draw: 0.28, awayWin: 0.41 } } });
    assert.deepStrictEqual(x.morning, { predictedWinner: "draw", finalProbs: { homeWin: 0.35, draw: 0.36, awayWin: 0.29 }, rawFinalProbs: { homeWin: 0.34, draw: 0.37, awayWin: 0.29 }, tier: { rank: "skip", conf: 0.36, rawConf: 0.36 }, predictedScoreline: "1-1" });
    assert.deepStrictEqual(x.promoted, { changedPick: true });
    assert.deepStrictEqual(x.preKick, { at: "2026-12-24T12:00:00.000Z", confirmed: true, marketImplied: { homePct: 52.1, drawPct: 24.2, awayPct: 23.7 }, blended: { predictedWinner: "home", probs: { home: 0.5283, draw: 0.2466, away: 0.2251 } } });
    assert.deepStrictEqual(x.matchContext, r.matchContext); assert.deepStrictEqual([x.squadRatings, x.xiRatings], [r.squadRatings, r.xiRatings]);
    // 重い欄(説明の文・似た試合・得点者・採点の内訳)は残さない
    for (const k of ["factorImportance", "similarPast", "stateHypothesis", "marketScores", "scorers"]) assert.strictEqual(x[k], undefined, k);
    // 直前版の見方(朝の版)・直前版の確率が、戻した記録でも同じ関数で読める
    const lw = require(L("lineupWatch.js"));
    assert.deepStrictEqual(lw.morningViewOf(x).predictedWinner, "draw"); assert.deepStrictEqual(lw.blendedProbsOf(x.preKick.blended), lw.blendedProbsOf(r.preKick.blended));
    // 同じ行をもう一度小さくしても、同じ行になる(戻した記録は、答え合わせ済みの記録として扱える)
    assert.deepStrictEqual(ea.compactOf(x), row);
  });
  await t("A3 小さな行にしない記録: 答え合わせ前・試合の番号なし・結果なし。欄の少ない古い記録は、ある欄だけの行になる(推測で埋めない)", async () => {
    const r = richRecord();
    assert.strictEqual(ea.compactOf({ ...r, resolved: false }), null);
    assert.strictEqual(ea.compactOf({ ...r, fixtureId: null }), null); assert.strictEqual(ea.compactOf({ ...r, fixtureId: "abc" }), null); assert.strictEqual(ea.compactOf({ ...r, fixtureId: 0 }), null);
    assert.strictEqual(ea.compactOf({ ...r, actualWinner: null }), null); assert.strictEqual(ea.compactOf({ ...r, actualWinner: "x" }), null);
    assert.strictEqual(ea.compactOf(null), null); assert.strictEqual(ea.compactOf("x"), null);
    // 実際のスコア: 0 以上の整数の「数」だけを残す。null・空の文字・数の文字・小数・負の値は残さない(Number(null) = 0 を「0-0」と残さない)
    for (const bad of [{ home: null, away: null }, { home: null, away: 1 }, { home: "", away: "" }, { home: "2", away: "1" }, { home: 2.5, away: 1 }, { home: -1, away: 0 }, { home: true, away: false }, {}, null, "2-1"]) {
      const rowBad = ea.compactOf({ ...r, actualScore: bad });
      assert.ok(rowBad && rowBad.as === undefined, "スコアを残してしまった: " + JSON.stringify(bad) + " → " + JSON.stringify(rowBad && rowBad.as));
      assert.strictEqual(ea.expand(rowBad).actualScore, null);
    }
    assert.deepStrictEqual(ea.compactOf({ ...r, actualScore: { home: 0, away: 3 } }).as, [0, 3]);
    // 8月の記録の形(スコア・特徴量・最終確率・試合内容が無い)
    const old = { fixtureId: 123, resolved: true, actualWinner: "draw", predictedWinner: "home", homeFormScore: 1, awayFormScore: 0, kickoff: "2026-08-10T12:00:00Z", league: "Premier League", official: false };
    const row = ea.compactOf(old);
    assert.deepStrictEqual(row, { v: 1, f: 123, kt: Date.parse("2026-08-10T12:00:00Z") / 1000, ln: "Premier League", of: 0, pw: "h", aw: "d" });
    const x = ea.expand(row);
    assert.deepStrictEqual([x.official, x.actualWinner, x.actualScore, x.finalProbs, x.features, x.supplied, x.content, x.homeLambda, x.marketImplied, x.correct, x.learnedCompetition],
      [false, "draw", null, undefined, undefined, undefined, undefined, null, null, null, undefined]);
    // 壊れた値は入れない(数でない確率・負の得点・形の違うスコア)
    const bad = ea.compactOf({ ...r, finalProbs: { homeWin: "0.5", draw: 0.3, awayWin: 0.2 }, homeLambda: NaN, actualScore: { home: -1, away: 2 }, predictedScoreline: "2 - 1", marketImplied: { homePct: 50 } });
    assert.deepStrictEqual([bad.fp, bad.hl, bad.as, bad.ps, bad.mi], [undefined, undefined, undefined, undefined, undefined]);
    // 形の違う行は戻さない
    for (const b of [null, {}, { v: 2, f: 1, aw: "h" }, { v: 1, f: "1", aw: "h" }, { v: 1, f: 1, aw: "x" }]) assert.strictEqual(ea.expand(b), null);
    // 並びに無い名前の特徴量(将来の版が足したもの)は、名前つきで残して戻す
    const fut = ea.expand(ea.compactOf({ ...r, features: { ...r.features, futureDiff: 0.123456789, zeroDiff: 0 } }));
    assert.strictEqual(fut.features.futureDiff, 0.123457); assert.strictEqual(fut.features.zeroDiff, undefined);
  });
  await t("A4 最終の勝敗確率が無い古い記録: 残っている材料(素の期待得点・ρ・市場と混ぜた比率・2つ目の意見)から、予想のときと同じ式で出し直す(印つき)", async () => {
    const base = { fixtureId: 5, resolved: true, actualWinner: "home", homeLambda: 1.6, awayLambda: 1.1, weightsSnapshot: { rho: -0.05 } };
    const model = pm.computeMatchProbabilitiesRaw(1.6, 1.1, undefined, -0.05);
    const a = ea.compactOf(base);
    assert.strictEqual(a.fr, 1); assert.strictEqual(a.fs, "m");
    near(a.fp[0], model.homeWin, 6e-5); near(a.fp[1], model.draw, 6e-5); near(a.fp[2], model.awayWin, 6e-5);
    // 市場と混ぜた記録
    const mi = { homePct: 60, drawPct: 22, awayPct: 18 };
    const b = ea.compactOf({ ...base, marketImplied: mi, blendUsed: { w: 0.9 } });
    const exp = pm.applyMarketBlend(1.6, 1.1, -0.05, mi, 0.9).probs;
    assert.strictEqual(b.fs, "b"); near(b.fp[0], exp.home, 6e-5); near(b.fp[2], exp.away, 6e-5);
    assert.ok(Math.abs(b.fp[0] - a.fp[0]) > 0.01, "混ぜた確率になっている");
    // 2つ目の意見も混ぜた記録
    const ap = { homePct: 40, drawPct: 30, awayPct: 30 };
    const c = ea.compactOf({ ...base, marketImplied: mi, blendUsed: { w: 0.9 }, apifbImplied: ap, apifbBlendUsed: { w: 0.35 } });
    const exp2 = pm.applySecondOpinionBlend({ homeLambda: 1.6, awayLambda: 1.1, rho: -0.05, marketImplied: mi, marketW: 0.9, apifbImplied: ap, w: 0.35 }).probs;
    assert.strictEqual(c.fs, "s"); near(c.fp[0], exp2.home, 6e-5);
    // 混ぜた印(blendUsed)が無ければ、市場の確率が記録にあっても混ぜない(その予想は、混ぜずに判定していた)
    const d = ea.compactOf({ ...base, marketImplied: mi });
    assert.deepStrictEqual(d.fp, a.fp); assert.strictEqual(d.fs, "m");
    // 記録に最終の確率があれば、出し直さない
    const e = ea.compactOf({ ...base, finalProbs: { homeWin: 0.5, draw: 0.3, awayWin: 0.2, source: "market_blend" } });
    assert.deepStrictEqual([e.fp, e.fs, e.fr], [[0.5, 0.3, 0.2], "b", undefined]);
    // 材料が足りなければ出し直さない(期待得点が無い)
    assert.strictEqual(ea.compactOf({ fixtureId: 6, resolved: true, actualWinner: "away" }).fp, undefined);
    assert.strictEqual(ea.reconstructFinalProbs({ homeLambda: 1.2 }), null);
    assert.strictEqual(ea.expand(a).finalProbsReconstructed, true);
  });
  await t("A5 戻した記録での学習は、元の記録での学習と同じ: 整合版の土台・総得点のモデル(選ぶ候補・前向きの検証)・オッズ無しの比較・スコアの対数損失", async () => {
    const sub = W.recs.slice(0, 900);
    // 毎晩の学習に渡すのは、学習が読む欄だけの軽い形(lean。同じ中身の入れ物は使い回す)。全部の欄を戻した形でも、同じ結果になる
    const shared = new Map();
    const back = sub.map((r) => ea.expand(ea.compactOf(r), { lean: true, shared }));
    assert.ok(back.every(Boolean));
    const full = sub.map((r) => ea.expand(ea.compactOf(r)));
    const bFull = breath.runSync(mc.prepareBasesGen(full, RHO));
    const fFull = gm.fitGoalsModel(full, { nowIso: NOW_ISO, tBaseOf: (r) => bFull.get(r).t });
    const b1 = breath.runSync(mc.prepareBasesGen(sub, RHO)), b2 = breath.runSync(mc.prepareBasesGen(back, RHO));
    assert.strictEqual(b1.size, b2.size); assert.strictEqual(b1.size, 900);
    for (let i = 0; i < sub.length; i += 37) near(b1.get(sub[i]).t, b2.get(back[i]).t, 1e-6, "土台の総得点 " + i);
    const f1 = gm.fitGoalsModel(sub, { nowIso: NOW_ISO, tBaseOf: (r) => b1.get(r).t }), f2 = gm.fitGoalsModel(back, { nowIso: NOW_ISO, tBaseOf: (r) => b2.get(r).t });
    assert.deepStrictEqual([f1.model.adopted, f1.model.chosen, f1.model.n], [f2.model.adopted, f2.model.chosen, f2.model.n]);
    near(f1.model.gate.gain, f2.model.gate.gain, 1e-4); near(f1.model.gate.z, f2.model.gate.z, 0.02); assert.strictEqual(f1.model.gate.n, f2.model.gate.n);
    assert.deepStrictEqual(f1.model.cv.candidates.map((c) => c.id), f2.model.cv.candidates.map((c) => c.id));
    f1.model.cv.candidates.forEach((c, i) => near(c.nll, f2.model.cv.candidates[i].nll, 1e-4, c.id));
    f1.model.coef.forEach((c, i) => near(c, f2.model.coef[i], 1e-5, "係数 " + i));
    assert.strictEqual(f1.oof.size, f2.oof.size);
    for (const [id, T] of f1.oof) near(T, f2.oof.get(id), 1e-5, "前向きの検証の総得点 " + id);
    assert.deepStrictEqual(fFull.model, f2.model, "軽い形と、全部の欄を戻した形とで、学習の結果が違う");
    // 水準を合わせた分布との比較(スコアの対数損失)
    const c1 = breath.runSync(mc.compareLevelGen(sub, f1.oof, b1, "final")), c2 = breath.runSync(mc.compareLevelGen(back, f2.oof, b2, "final"));
    assert.strictEqual(c1.n, c2.n); near(c1.gain, c2.gain, 1e-4); assert.deepStrictEqual(c1.level.top1HitPct, c2.level.top1HitPct);
    // オッズ無しの比較(特徴量から計算し直す)
    const main = { ...pm.EXTENDED_DEFAULT_WEIGHTS, homeBase: 1.25, awayBase: 1.11, sensitivity: 0.02, rho: 0.07 }, cand = { ...main, sensitivity: 0.2 };
    const n1 = breath.runSync(now.backtestGen(sub, main, cand, null)), n2 = breath.runSync(now.backtestGen(back, main, cand, null));
    assert.strictEqual(n1.n, 180); assert.strictEqual(n2.n, n1.n); near(n1.gain, n2.gain, 1e-6); assert.deepStrictEqual(n1.leagues.map((l) => [l.leagueId, l.n, l.league]), n2.leagues.map((l) => [l.leagueId, l.n, l.league]));
    assert.deepStrictEqual(breath.runSync(now.backtestGen(full, main, cand, null)), n2);
    // 重みの学習の損失(1X2)
    near(pm.computeNegativeLogLikelihood(sub, cand), pm.computeNegativeLogLikelihood(back, cand), 1e-9);
    // スコアの形(表示していた分布)・市場の分布との比較も同じ
    const sh1 = ss.create(), sh2 = ss.create();
    breath.runSync(ss.addShownGen(sh1, sub)); breath.runSync(ss.addShownGen(sh2, back));
    assert.deepStrictEqual(ss.summarize(sh2, { nowIso: NOW_ISO }).tables.shown.n, ss.summarize(sh1, { nowIso: NOW_ISO }).tables.shown.n);
    const m1 = mc.compareMarket(sub, {}), m2 = mc.compareMarket(back, {});
    assert.strictEqual(m1.n, m2.n); if (m1.n) near(m1.gain, m2.gain, 1e-4);
  });
  await t("A6 読む: 決まった数ずつ読む・形の違う行は数えて除く・同じ試合が2回あれば後ろのもの・時刻の順。読んだ行は抱えず、学習に渡す記録(軽い形)と、番号の集合と、まとめだけを返す。途中で1回でも読めなければ「読めなかった」", async () => {
    const st = makeStore();
    const rows = W.recs.slice(0, 950).map((r) => ea.compactOf(r));
    // 時刻の順をわざと崩して入れる + 形の違う行 + 同じ試合の2回め(後ろのほうが新しい中身)
    const dup = { ...rows[10], pw: rows[10].pw === "h" ? "a" : "h" };
    st.data.set(ea.LIST_KEY, [...rows.slice(500), ...rows.slice(0, 500), "not json", JSON.stringify({ v: 2, f: 1, aw: "h" }), JSON.stringify({ v: 1, f: 2 }), dup].map((x) => (typeof x === "string" ? x : JSON.stringify(x))));
    const out = await ea.loadAll({ upstashCmd: st.cmd });
    assert.deepStrictEqual([out.ok, out.listLength, out.invalid, out.duplicates, out.older.length, out.commands, out.ids.size, out.eligible, out.stats.total], [true, 954, 3, 1, 950, 3, 950, 950, 950]);
    assert.strictEqual(st.count("LRANGE", ea.LIST_KEY), 3); // 400行ずつ: 400 + 400 + 154
    assert.deepStrictEqual(out.older.map((x) => x.fixtureId), rows.map((x) => x.f), "時刻の順");
    assert.strictEqual(out.older[10].predictedWinner, dup.pw === "h" ? "home" : "away", "同じ試合は後ろのもの");
    assert.ok(out.older.every((r) => r.fromArchive === true && r.resolved === true && r.archiveV === undefined), "学習用の軽い形");
    assert.strictEqual(out.approxBytes, st.data.get(ea.LIST_KEY).reduce((s2, x) => s2 + x.length, 0), "読んだリストの大きさ(文字数の合計)");
    assert.strictEqual(out.rows, undefined, "読んだ行そのものは返さない(抱えない)");
    // キックオフの時刻が無い行は、答え合わせ(無ければ記録)の時刻で並べる
    const stT = makeStore();
    const tRow = (f, o) => JSON.stringify({ v: 1, f, aw: "h", ...o });
    stT.data.set(ea.LIST_KEY, [tRow(1, { kt: 5000 }), tRow(2, { rt: 3000 }), tRow(3, { lt: 4000 }), tRow(4, { kt: 1000, rt: 9000 }), tRow(5, {})]);
    assert.deepStrictEqual((await ea.loadAll({ upstashCmd: stT.cmd })).older.map((r) => r.fixtureId), [5, 4, 2, 3, 1]);
    // 一覧に入っている試合(学習には一覧の記録を使う)は、学習に渡す記録から除く。番号の集合・まとめには入る
    const inRecent = new Set(rows.slice(900).map((x) => x.f));
    const out1 = await ea.loadAll({ upstashCmd: st.cmd }, null, { excludeIds: inRecent });
    assert.deepStrictEqual([out1.older.length, out1.ids.size, out1.eligible, out1.stats.total], [900, 950, 900, 950]);
    assert.ok(out1.older.every((r) => !inRecent.has(r.fixtureId)));
    // 学習に渡すのは、新しい順に上限(useMaxOlder)まで。古い順に並べて返す(上限を超えても、番号の集合・まとめは全部ぶん)
    const out3 = await ea.loadAll({ upstashCmd: st.cmd }, { useMaxOlder: 120 }, { excludeIds: inRecent });
    assert.deepStrictEqual(out3.older.map((x) => x.fixtureId), rows.slice(780, 900).map((x) => x.f));
    assert.deepStrictEqual([out3.ids.size, out3.eligible, out3.stats.total], [950, 900, 950]);
    assert.strictEqual((await ea.loadAll({ upstashCmd: st.cmd }, { useMaxOlder: 0 })).older.length, 0, "上限 0 = 学習には渡さない(残すだけ)");
    // ちょうど区切りの数のときは、次の(空の)読みで終わる
    st.data.set(ea.LIST_KEY, rows.slice(0, 800).map((x) => JSON.stringify(x))); st.log.length = 0;
    const out2 = await ea.loadAll({ upstashCmd: st.cmd });
    assert.deepStrictEqual([out2.older.length, out2.commands], [800, 3]);
    // 空
    const st0 = makeStore(); const out0 = await ea.loadAll({ upstashCmd: st0.cmd });
    assert.deepStrictEqual([out0.ok, out0.older.length, out0.listLength, out0.commands, out0.ids.size], [true, 0, 0, 1, 0]);
    // 2回めの読みで失敗 → 全体を読めなかった扱い(半端な記録・番号を返さない)
    let calls = 0; const flaky = async (c) => { if (c[0] === "LRANGE" && ++calls === 2) throw new Error("store_down"); return st.cmd(c); };
    const bad = await ea.loadAll({ upstashCmd: flaky });
    assert.deepStrictEqual([bad.ok, bad.older.length, bad.ids.size, bad.stats.total, bad.eligible], [false, 0, 0, 0, 0]); assert.ok(/読み出せません/.test(bad.reasonJa));
    assert.strictEqual((await ea.loadAll({})).ok, false);
    // 読む数は変えられる
    st.log.length = 0; assert.strictEqual((await ea.loadAll({ upstashCmd: st.cmd }, { readChunk: 100 })).commands, 9);
  });
  await t("A7 足す: 決まった数ずつ末尾に足す。途中で失敗したら、そこで止めて、足せた数を返す(失敗のあとは足さない)", async () => {
    const st = makeStore();
    const rows = W.recs.slice(0, 250).map((r) => ea.compactOf(r));
    const ok = await ea.appendRows({ upstashCmd: st.cmd }, rows);
    assert.deepStrictEqual(ok, { ok: true, appended: 250, commands: 3 }); assert.strictEqual(st.rows(ea.LIST_KEY).length, 250);
    assert.deepStrictEqual(st.rows(ea.LIST_KEY)[249], rows[249]);
    assert.deepStrictEqual(await ea.appendRows({ upstashCmd: st.cmd }, []), { ok: true, appended: 0, commands: 0 });
    const st2 = makeStore(); st2.hooks.failRpushAfter.set(ea.LIST_KEY, 1); // 1回めは通り、2回めから失敗
    const bad = await ea.appendRows({ upstashCmd: st2.cmd }, rows);
    assert.deepStrictEqual(bad, { ok: false, appended: 100, commands: 1 }); assert.strictEqual(st2.rows(ea.LIST_KEY).length, 100);
    assert.strictEqual(st2.count("RPUSH", ea.LIST_KEY), 2, "失敗のあとは試さない");
    assert.strictEqual((await ea.appendRows({}, rows)).ok, false);
  });
  // 回収のための保存先: 個別の記録の鍵(答え合わせ済み 30・答え合わせ前 3・壊れた値 1)と、関係のない鍵を混ぜる
  const seedOwn = (st, recs) => {
    for (const r of recs) st.data.set(`learn:ownpred:${r.fixtureId}`, JSON.stringify(r));
    for (let i = 0; i < 3; i++) st.data.set(`learn:ownpred:${900000 + i}`, JSON.stringify({ fixtureId: 900000 + i, resolved: false, actualWinner: null }));
    st.data.set("learn:ownpred:999999", "{broken");
    st.data.set("learn:ownpred:recent", []); st.data.set("learn:ownpred:pending", ["1"]); st.data.set("learn:ownpred:resolved", "12"); st.data.set("learn:ownpred:resolvelock:77", "1");
    for (let i = 0; i < 40; i++) st.data.set(`kb:item:${i}`, "x");
  };
  await t("A8 古い記録の回収(1晩ぶん): 鍵の一覧から個別の記録を探し、まだ残していない答え合わせ済みの記録だけを行にする。上限つきで数晩に分かれ、終わったら二度と探さない", async () => {
    const st = makeStore(); seedOwn(st, OLD.recs.slice(0, 30));
    const known = new Set([OLD.recs[0].fixtureId, OLD.recs[1].fixtureId]); // すでに残してある2試合
    // 1晩め: 探すのは2回まで(1回 20鍵)・読むのは1回 5件まで。鍵は名前の順に並んでいて、最初の40個は関係のない鍵(kb:item:…)
    //   → 2回探しても1つも見つからない(SCAN は、続きがあるのに、合う鍵を1つも返さないことがある)。状態は進む
    const o1 = { scanCount: 20, scanCallsPerNight: 2, fetchCallsPerNight: 1, fetchSize: 5, nowIso: "2027-01-10T00:00:00.000Z" };
    const s1 = await ea.recoverStep({ upstashCmd: st.cmd }, null, known, o1);
    assert.deepStrictEqual([s1.state.scan.calls, s1.state.scan.keysSeen, s1.state.scan.matched, s1.state.scan.done, s1.state.done, s1.commands, s1.rows.length], [2, 0, 0, false, false, 2, 0]);
    assert.deepStrictEqual([s1.state.scan.cursor, s1.state.scan.startedAt, s1.state.v], ["40", "2027-01-10T00:00:00.000Z", 1]);
    // 続きの晩: 終わるまで(同じ上限で何晩かかっても、同じ試合を2回足さない)
    let state = s1.state; const got = [...s1.rows]; let nights = 1;
    while (!state.done && nights < 60) { const s = await ea.recoverStep({ upstashCmd: st.cmd }, state, known, { ...o1, nowIso: `2027-01-${10 + nights}T00:00:00.000Z` }); state = s.state; got.push(...s.rows); nights++; }
    assert.strictEqual(state.done, true); assert.ok(nights > 3, "数晩に分かれる: " + nights);
    assert.ok(got.every((x) => known.has(x.f)), "足した試合は、残してある番号の集合に入る");
    assert.deepStrictEqual(got.map((x) => x.f).sort((a, b) => a - b), OLD.recs.slice(2, 30).map((r) => r.fixtureId), "残していなかった28試合を、1回ずつ");
    assert.deepStrictEqual([state.recovered, state.skipped.unresolved, state.skipped.invalid, state.skipped.missing, state.pending.length], [28, 3, 1, 0, 0]);
    assert.strictEqual(state.scan.matched, 32, "見つけた番号 = 28 + 答え合わせ前 3 + 壊れた値 1(すでに残してある2試合・番号でない鍵は数えない)");
    assert.ok(state.doneAt && state.scan.doneAt);
    // 終わったあとは、何も読まない
    st.log.length = 0; const after = await ea.recoverStep({ upstashCmd: st.cmd }, state, known, o1);
    assert.deepStrictEqual([after.rows.length, after.commands, st.log.length], [0, 0, 0]);
    // 行の中身は、記録を小さくしたものと同じ
    assert.deepStrictEqual(got.find((x) => x.f === OLD.recs[5].fixtureId), ea.compactOf(OLD.recs[5]));
  });
  await t("A9 回収の途中の不調: 同じ鍵が2回返っても1回だけ・探す途中の失敗は状態を進めず、続きの位置が使えなければ最初から・読む途中の失敗は番号を待ちに戻す・期限切れは数える", async () => {
    const st = makeStore(); seedOwn(st, OLD.recs.slice(0, 30)); st.hooks.scanDupes = true;
    const known = new Set();
    const all = await ea.recoverStep({ upstashCmd: st.cmd }, null, known, { scanCount: 1000, fetchCallsPerNight: 0 });
    assert.deepStrictEqual([all.state.scan.done, all.state.pending.length, new Set(all.state.pending).size], [true, 34, 34]); // 30 + 3 + 1。重複なし
    // 読む途中の失敗 → 番号は待ちに戻る
    st.hooks.failMget = 1;
    const f1 = await ea.recoverStep({ upstashCmd: st.cmd }, all.state, known, { fetchCallsPerNight: 2, fetchSize: 10 });
    assert.deepStrictEqual([f1.rows.length, f1.state.pending.length, f1.state.fetched, f1.state.done], [0, 34, 0, false]); assert.ok(f1.fetchError);
    // 期限切れ(鍵が消えた)
    st.data.delete(`learn:ownpred:${OLD.recs[3].fixtureId}`);
    const f2 = await ea.recoverStep({ upstashCmd: st.cmd }, f1.state, known, { fetchCallsPerNight: 10, fetchSize: 10 });
    assert.deepStrictEqual([f2.rows.length, f2.state.skipped.missing, f2.state.skipped.unresolved, f2.state.skipped.invalid, f2.state.done], [29, 1, 3, 1, true]);
    // 探す途中の失敗: 1回めは状態を進めない。続きの位置(0 でない)で2回続けて失敗したら、最初からやり直す
    const st2 = makeStore(); seedOwn(st2, OLD.recs.slice(0, 30));
    const p1 = await ea.recoverStep({ upstashCmd: st2.cmd }, null, new Set(), { scanCount: 10, scanCallsPerNight: 2, fetchCallsPerNight: 0 });
    assert.ok(p1.state.scan.cursor !== "0" && !p1.state.scan.done);
    st2.hooks.failScan = 1;
    const p2 = await ea.recoverStep({ upstashCmd: st2.cmd }, p1.state, new Set(), { scanCount: 10, scanCallsPerNight: 2, fetchCallsPerNight: 0 });
    assert.deepStrictEqual([p2.state.scan.cursor, p2.state.scan.errors, p2.state.scan.calls, p2.state.scan.restarts], [p1.state.scan.cursor, 1, 2, 0]); assert.ok(p2.scanError);
    st2.hooks.failScan = 1;
    const p3 = await ea.recoverStep({ upstashCmd: st2.cmd }, p2.state, new Set(), { scanCount: 10, scanCallsPerNight: 2, fetchCallsPerNight: 0 });
    assert.deepStrictEqual([p3.state.scan.cursor, p3.state.scan.errors, p3.state.scan.restarts], ["0", 0, 1]);
    const p4 = await ea.recoverStep({ upstashCmd: st2.cmd }, p3.state, new Set(), { scanCount: 1000, fetchCallsPerNight: 0 });
    assert.deepStrictEqual([p4.state.scan.done, new Set(p4.state.pending).size, p4.state.pending.length], [true, 34, 34], "やり直しても、同じ番号を2回は積まない");
    // 回収待ちに積んだあとで、毎晩の追記が先に残した試合は、読みに行かない(数えるだけ)
    const stK = makeStore(); for (const r of OLD.recs.slice(0, 6)) stK.data.set(`learn:ownpred:${r.fixtureId}`, JSON.stringify(r));
    const k1 = await ea.recoverStep({ upstashCmd: stK.cmd }, null, new Set(), { fetchCallsPerNight: 0 });
    assert.strictEqual(k1.state.pending.length, 6);
    stK.log.length = 0;
    const knownLater = new Set([OLD.recs[1].fixtureId, OLD.recs[4].fixtureId]);
    const k2 = await ea.recoverStep({ upstashCmd: stK.cmd }, k1.state, knownLater, {});
    assert.deepStrictEqual([k2.rows.length, k2.state.skipped.known, k2.state.fetched, k2.state.done], [4, 2, 4, true]);
    const asked = stK.log.filter((x) => x[0] === "MGET"); assert.strictEqual(asked.length, 1);
    assert.deepStrictEqual(k2.rows.map((x) => x.f).sort((a, b) => a - b), [0, 2, 3, 5].map((i) => OLD.recs[i].fixtureId));
    // 鍵の番号と、中の記録の試合の番号が違うものは、足さない(別の試合の記録を、その番号の行にしない)
    const stM = makeStore(); stM.data.set("learn:ownpred:777", JSON.stringify({ ...OLD.recs[0], fixtureId: 778 }));
    const mm = await ea.recoverStep({ upstashCmd: stM.cmd }, null, new Set(), {});
    assert.deepStrictEqual([mm.rows.length, mm.state.skipped.invalid, mm.state.done], [0, 1, true]);
    // 応答の形が違う SCAN は、失敗として扱う
    const weird = await ea.recoverStep({ upstashCmd: async (c) => (c[0] === "SCAN" ? "0" : null) }, null, new Set(), {});
    assert.ok(weird.scanError); assert.strictEqual(weird.state.scan.done, false);
    // 下ごしらえ(v105 の特徴量の補い)を渡すと、行にする前に掛かる。下ごしらえが失敗しても、記録のまま残す
    const st3 = makeStore(); st3.data.set("learn:ownpred:600000", JSON.stringify(OLD.recs[0]));
    const warned = [];
    const pr = await ea.recoverStep({ upstashCmd: st3.cmd }, null, new Set(), { prepare: (r) => ({ ...r, features: { ...r.features, ownEloDiff: 0.5 }, ctxEnriched: ["ownEloDiff"] }) });
    assert.deepStrictEqual([pr.rows[0].ft[14], pr.rows[0].en], [0.5, [14]]);
    const pr2 = await ea.recoverStep({ upstashCmd: st3.cmd }, null, new Set(), { prepare: () => { throw new Error("boom"); }, warn: (m) => warned.push(m) });
    assert.deepStrictEqual([pr2.rows.length, pr2.rows[0].ft[14], warned], [1, 0, ["experience_prepare_failed"]]);
  });
  await t("A10 毎晩の同期: 最初の晩は一覧の全部を足す・次の晩は新しい答え合わせだけ・古い記録を回収して足す・読めない/足せない晩は状態を進めない・止めてあれば何もしない", async () => {
    const st = makeStore(); seedOwn(st, OLD.recs.slice(0, 30));
    const recent1 = W.recs.slice(0, 900);
    const n1 = await ea.syncNightly({ upstashCmd: st.cmd }, { recentRecords: recent1, nowIso: "2027-01-10T00:00:00.000Z" });
    // 学習に渡す古い記録 = 一覧に入っていない試合だけ(今夜回収した 30件。一覧の 900件は、一覧の記録そのものを使う)
    assert.deepStrictEqual([n1.enabled, n1.ok, n1.summary.appendedToday, n1.summary.recoveredToday, n1.older.length, n1.summary.olderForLearning, n1.summary.olderNotUsed], [true, true, 900, 30, 30, 30, 0]);
    assert.strictEqual(st.rows(ea.LIST_KEY).length, 930);
    assert.deepStrictEqual([n1.summary.total, n1.summary.withScore, n1.summary.listLength, n1.summary.recovery.done, n1.summary.recovery.recovered, n1.summary.recovery.skipped.unresolved, n1.summary.recovery.rescans], [930, 930, 930, true, 30, 3, 0]);
    // まとめの数字: オッズの無かった試合(5試合に1試合)・最終の勝敗確率がある試合・出し直した試合
    assert.deepStrictEqual([n1.summary.withoutMarketOdds, n1.summary.withFinalProbs, n1.summary.finalProbsReconstructed, n1.summary.newestKickoff], [180 + 6, 930, 0, W.recs[899].kickoff]);
    assert.deepStrictEqual(Object.keys(n1.summary.byMonth), ["2026-07", "2026-09", "2026-10", "2026-11"]);
    assert.strictEqual(n1.summary.byMonth["2026-07"], 30); assert.strictEqual(n1.summary.oldestKickoff, "2026-07-01T00:00:00.000Z");
    assert.deepStrictEqual(n1.older.map((r) => r.fixtureId), OLD.recs.slice(0, 30).map((r) => r.fixtureId), "時刻の順");
    assert.strictEqual(st.read(ea.STATE_KEY).done, true);
    assert.strictEqual(n1.summary.approxBytes, 0, "今夜読んだリストの大きさ(最初の晩は空)");
    assert.strictEqual(n1.rows, undefined, "行そのものは返さない");
    // 次の晩: 一覧が 200件ぶん進んだ(古い 200件は一覧から外れた)→ 新しい 200件だけを足す。回収は終わっているので探さない
    st.log.length = 0;
    const recent2 = W.recs.slice(200, 1100);
    const n2 = await ea.syncNightly({ upstashCmd: st.cmd }, { recentRecords: recent2, nowIso: "2027-01-11T00:00:00.000Z" });
    assert.deepStrictEqual([n2.summary.appendedToday, n2.summary.recoveredToday, n2.summary.total, st.count("SCAN"), st.count("MGET")], [200, 0, 1130, 0, 0]);
    assert.strictEqual(st.count("SET", ea.STATE_KEY), 0, "終わった状態は書き直さない");
    assert.strictEqual(n2.summary.approxBytes, st.data.get(ea.LIST_KEY).slice(0, 930).reduce((s2, x) => s2 + x.length, 0));
    // 学習に渡す古い記録 = 一覧に入っていない試合(7月の30件 + 一覧から外れた200件)。古い順・記録の形(学習用の軽い形)
    const older = n2.older;
    assert.strictEqual(older.length, 230); assert.ok(older.every((r) => r.fromArchive === true && r.resolved === true));
    assert.deepStrictEqual(older.slice(0, 30).map((r) => r.fixtureId), OLD.recs.slice(0, 30).map((r) => r.fixtureId));
    assert.deepStrictEqual(older.slice(30).map((r) => r.fixtureId), W.recs.slice(0, 200).map((r) => r.fixtureId));
    assert.deepStrictEqual([n2.summary.olderForLearning, n2.summary.olderNotUsed], [230, 0]);
    // 同じ選び方の純関数(行の並びから作る)でも、同じ記録になる
    const allRows = st.rows(ea.LIST_KEY);
    sameBig(ea.olderRecordsOf(allRows, recent2), older, "行の並びから作った記録が、同期が返した記録と違う");
    assert.deepStrictEqual(ea.olderRecordsOf(allRows, recent2, { useMaxOlder: 50 }).map((r) => r.fixtureId), W.recs.slice(150, 200).map((r) => r.fixtureId), "上限を超えたら、新しいほうを残す");
    assert.strictEqual(ea.olderRecordsOf([], recent2).length, 0);
    // 上限つきの同期: 学習に渡さなかった数が、まとめに出る(リストには残っている)
    const n2b = await ea.syncNightly({ upstashCmd: st.cmd }, { recentRecords: recent2, nowIso: "2027-01-11T01:00:00.000Z", opts: { useMaxOlder: 50 } });
    assert.deepStrictEqual([n2b.older.length, n2b.summary.olderForLearning, n2b.summary.olderNotUsed, n2b.summary.total], [50, 50, 180, 1130]);
    assert.deepStrictEqual(n2b.older.map((r) => r.fixtureId), W.recs.slice(150, 200).map((r) => r.fixtureId));
    // 同じ晩にもう一度走っても、何も足さない
    st.log.length = 0;
    const n3 = await ea.syncNightly({ upstashCmd: st.cmd }, { recentRecords: recent2, nowIso: "2027-01-11T05:00:00.000Z" });
    assert.deepStrictEqual([n3.summary.appendedToday, n3.older.length, n3.summary.total, st.count("RPUSH")], [0, 230, 1130, 0]);
    // 一覧を読めなかった晩: 読まない・足さない
    st.log.length = 0;
    const nf = await ea.syncNightly({ upstashCmd: st.cmd }, { recentRecords: [], recentReadFailed: true });
    assert.deepStrictEqual([nf.ok, nf.older.length, nf.summary.readFailed, st.log.length], [false, 0, true, 0]);
    // 長い記憶を読めなかった晩: 足さない(重複を作らない)・回収も進めない
    st.hooks.failLrange.add(ea.LIST_KEY); st.log.length = 0;
    const warned = [];
    const nl = await ea.syncNightly({ upstashCmd: st.cmd, warn: (m) => warned.push(m) }, { recentRecords: W.recs.slice(200, 1200) });
    assert.deepStrictEqual([nl.ok, nl.older.length, nl.summary.readFailed, st.count("RPUSH"), st.count("SCAN"), warned], [false, 0, true, 0, 0, ["experience_read_failed"]]);
    st.hooks.failLrange.clear();
    // 足す途中で失敗した晩: 足せたぶんだけまとめに入り、回収の状態は進めない。次の晩に、足せなかったぶんだけを足す
    const st4 = makeStore(); seedOwn(st4, OLD.recs.slice(0, 30)); st4.hooks.failRpushAfter.set(ea.LIST_KEY, 2);
    const w4 = [];
    const a1 = await ea.syncNightly({ upstashCmd: st4.cmd, warn: (m) => w4.push(m) }, { recentRecords: W.recs.slice(0, 450) });
    assert.deepStrictEqual([a1.ok, a1.summary.appendedToday, a1.summary.total, a1.older.length, st4.read(ea.STATE_KEY), st4.count("SCAN"), w4], [true, 200, 200, 0, null, 0, ["experience_append_failed"]]);
    st4.hooks.failRpushAfter.clear();
    const a2 = await ea.syncNightly({ upstashCmd: st4.cmd }, { recentRecords: W.recs.slice(0, 450) });
    assert.deepStrictEqual([a2.summary.appendedToday, a2.summary.recoveredToday, a2.summary.total, a2.older.length, new Set(st4.rows(ea.LIST_KEY).map((x) => x.f)).size], [250, 30, 480, 30, 480]);
    // 状態を読めなかった晩: 新しい答え合わせは足すが、回収は進めない
    const st5 = makeStore(); seedOwn(st5, OLD.recs.slice(0, 30)); st5.hooks.failGet.add(ea.STATE_KEY);
    const b1 = await ea.syncNightly({ upstashCmd: st5.cmd }, { recentRecords: W.recs.slice(0, 100) });
    assert.deepStrictEqual([b1.ok, b1.summary.appendedToday, b1.summary.recoveredToday, st5.count("SCAN"), b1.summary.recovery], [true, 100, 0, 0, null]);
    // 回収した行を足せなかった晩: 状態を保存しない(次の晩に同じところから)。足せなかった記録は、今夜の学習にも渡さない
    const st6 = makeStore(); seedOwn(st6, OLD.recs.slice(0, 30)); st6.hooks.failRpush.add(ea.LIST_KEY);
    const c1 = await ea.syncNightly({ upstashCmd: st6.cmd }, { recentRecords: [] });
    assert.deepStrictEqual([c1.summary.recoveredToday, st6.read(ea.STATE_KEY), c1.older.length, c1.summary.total], [0, null, 0, 0]);
    // 合間に、サーバーへ順番を返す(渡されたときだけ): 一覧の記録を行にする繰り返しで 100件ごと + 読み出し1回ぶんごと
    const st8 = makeStore(); let breaths = 0;
    const br1 = await ea.syncNightly({ upstashCmd: st8.cmd, breathe: async () => { breaths++; } }, { recentRecords: W.recs.slice(0, 900) });
    assert.deepStrictEqual([br1.summary.appendedToday, breaths], [900, 9 + 1]);
    breaths = 0; await ea.syncNightly({ upstashCmd: st8.cmd, breathe: async () => { breaths++; } }, { recentRecords: W.recs.slice(0, 900) });
    assert.strictEqual(breaths, 3, "次の晩: 読み出し 900行 = 3回ぶん(足す記録は無い)");
    // 止めてある晩(EXPERIENCE_ARCHIVE=off): 保存先に1回も触らない
    const st7 = makeStore(); seedOwn(st7, OLD.recs.slice(0, 30));
    await withEnv("EXPERIENCE_ARCHIVE", "off", async () => {
      const off = await ea.syncNightly({ upstashCmd: st7.cmd }, { recentRecords: W.recs.slice(0, 100) });
      assert.deepStrictEqual([off.enabled, off.ok, off.older.length, st7.log.length], [false, false, 0, 0]); assert.ok(/EXPERIENCE_ARCHIVE=off/.test(off.summary.reasonJa));
    });
    assert.strictEqual(ea.optionsOf().enabled, true);
  });
  await t("A11 学習用の軽い形: 学習が読む欄は、全部の欄を戻した形と同じ中身。読まない欄は持たない。同じ印の並びの入れ物は使い回す(書き換えできない)。1件あたりのメモリは 2.6KB 未満で、全部戻した形の7割未満(実測)", async () => {
    const row = ea.compactOf(richRecord());
    const full = ea.expand(row), shared = new Map(), lean = ea.expand(row, { lean: true, shared });
    // 学習が読む欄(総得点のモデル・スコアの分布の関門・スコアの形・オッズの無い試合用の重みの判定)
    for (const k of ["fixtureId", "fromArchive", "kickoff", "league", "leagueId", "official", "learnedCompetition", "predictedWinner", "homeLambda", "awayLambda", "resolved", "actualWinner", "correct", "actualScore",
      "marketImplied", "apifbImplied", "finalProbs", "oddsTotals", "features", "supplied", "noOdds", "promoted"]) assert.deepStrictEqual(lean[k], full[k], k);
    assert.deepStrictEqual(lean.content, { v: 2, r0: full.content.r0, fin: full.content.fin, lvl: { ok: true, lh: 1.731028, la: 1.051572, rho: -0.040715 }, mkt: { ok: true, lh: 1.686018, la: 1.001447, rho: -0.080036 }, sp: full.content.sp, compact: true });
    assert.deepStrictEqual(lean.morning, { predictedWinner: "draw", finalProbs: { homeWin: 0.35, draw: 0.36, awayWin: 0.29 } });
    const lw = require(L("lineupWatch.js"));
    assert.deepStrictEqual([lw.morningViewOf(lean).predictedWinner, lw.morningViewOf(lean).finalProbs], [lw.morningViewOf(full).predictedWinner, lw.morningViewOf(full).finalProbs]);
    // 読まない欄は持たない
    assert.deepStrictEqual(Object.keys(lean).sort(), ["actualScore", "actualWinner", "apifbImplied", "awayLambda", "content", "correct", "features", "finalProbs", "fixtureId", "fromArchive", "homeLambda", "kickoff", "league", "leagueId",
      "learnedCompetition", "marketImplied", "morning", "noOdds", "official", "oddsTotals", "predictedWinner", "promoted", "resolved", "supplied"].sort());
    // キックオフの無い行は、答え合わせ・記録の時刻を残す(学習は、その順に時刻を探す)
    const noKick = ea.expand({ ...row, kt: undefined }, { lean: true });
    assert.deepStrictEqual([noKick.kickoff, noKick.resolvedAt, noKick.loggedAt], [null, full.resolvedAt, full.loggedAt]);
    // 特徴量: 先頭26個は、最初から全部の欄を持つ形(並びも同じ)。27個め以降が増えても落とさない
    assert.deepStrictEqual(Object.keys(lean.features), ORDER_V1);
    const probe = ea.expand({ ...row, ft: ORDER_V1.map((_, i) => (i + 1) / 100) }, { lean: true });
    ORDER_V1.forEach((k, i) => assert.strictEqual(probe.features[k], (i + 1) / 100, k));
    assert.strictEqual(ea.expand({ ...row, ft: [1, "x", null] }, { lean: true }).features.goalRateDiff, 0, "数でない値は 0");
    // 使い回し: 同じ印の並びの記録は、同じ入れ物(書き換えようとすると例外 = 黙って壊れない)。使い回しの表を渡さなければ、1件ずつ作る
    const lean2 = ea.expand({ ...row, f: 2 }, { lean: true, shared });
    assert.strictEqual(lean2.supplied, lean.supplied); assert.ok(Object.isFrozen(lean.supplied));
    assert.throws(() => { lean.supplied.formDiff = false; }, TypeError);
    assert.notStrictEqual(lean2.features, lean.features);
    // 印の並びが違う記録は、別の入れ物(取り違えない)
    const otherSu = "0" + row.su.slice(1);
    const lean3 = ea.expand({ ...row, f: 3, su: otherSu }, { lean: true, shared });
    assert.notStrictEqual(lean3.supplied, lean.supplied); assert.deepStrictEqual([lean3.supplied.formDiff, lean.supplied.formDiff], [false, true]);
    assert.strictEqual(ea.expand({ ...row, f: 4, su: otherSu }, { lean: true, shared }).supplied, lean3.supplied);
    // リーグ名も使い回す(別の名前とは取り違えない)
    const lgA = ea.expand({ ...row, f: 5, ln: "Serie A" }, { lean: true, shared }), lgB = ea.expand({ ...row, f: 6, ln: "Serie A" }, { lean: true, shared });
    assert.deepStrictEqual([lgA.league, lgB.league, lean.league], ["Serie A", "Serie A", "Superliga"]);
    // 公式でない予想・学習していない大会・外れた予想の印も、軽い形に残る
    const neg = ea.expand({ ...row, of: 0, lr: 0, ok: 0, pw: "a" }, { lean: true });
    assert.deepStrictEqual([neg.official, neg.learnedCompetition, neg.correct, neg.predictedWinner], [false, false, false, "away"]);
    assert.notStrictEqual(ea.expand(row, { lean: true }).supplied, ea.expand(row, { lean: true }).supplied);
    assert.strictEqual(Object.isFrozen(full.supplied), false);
    // メモリの実測(別のプロセスで、強制的に掃除してから測る)
    const script = `
      const ea = require(${JSON.stringify(L("experienceArchive.js"))});
      const rows = JSON.parse(process.argv[1]); const N = 4000;
      const heap = () => { global.gc(); global.gc(); return process.memoryUsage().heapUsed; };
      const jsons = []; for (let i = 0; i < N; i++) { const x = { ...rows[i % rows.length], f: i + 1 }; x.ft = x.ft.map((v, j) => (v ? v + i * 1e-6 : (j % 3 === 0 ? i * 1e-6 + 0.01 : 0))); jsons.push(JSON.stringify(x)); }
      const measure = (make) => { const h0 = heap(); const arr = jsons.map((s) => make(JSON.parse(s))); const h1 = heap(); return [Math.round((h1 - h0) / N), arr.length]; };
      const shared = new Map();
      console.log(JSON.stringify({ full: measure((x) => ea.expand(x))[0], lean: measure((x) => ea.expand(x, { lean: true, shared }))[0] }));`;
    const sample = [row, ea.compactOf(W.recs[3]), ea.compactOf(W.recs[5])];
    const outMem = JSON.parse(require("child_process").execFileSync(process.execPath, ["--expose-gc", "-e", script, JSON.stringify(sample)], { encoding: "utf8" }));
    assert.ok(outMem.lean < 2600, "学習用の軽い形が大きい: 1件 " + outMem.lean + " バイト");
    assert.ok(outMem.lean < outMem.full * 0.7, `軽い形 ${outMem.lean} / 全部戻した形 ${outMem.full}`);
    console.log(`     (1件あたりのメモリ: 学習用の軽い形 ${outMem.lean} バイト / 全部戻した形 ${outMem.full} バイト)`);
  });
  await t("A12 長い記憶と一覧のあいだに「すき間」ができたとき(長く止めていた など): 回収が終わっていても、もう一度だけ探し直して拾う。すき間が無い晩は探さない", async () => {
    const st = makeStore();
    // 1晩め: 一覧 = W の 0〜299。回収するものは無い → 終わり
    const n1 = await ea.syncNightly({ upstashCmd: st.cmd }, { recentRecords: W.recs.slice(0, 300), nowIso: "2027-01-10T00:00:00.000Z" });
    assert.deepStrictEqual([n1.summary.appendedToday, n1.summary.recovery.done, n1.summary.recovery.rescans], [300, true, 0]);
    // しばらく止まっていた: その間に 300〜699 が答え合わせされ、一覧は 500〜799 に入れ替わった(300〜499 は、一覧からも外れた)。個別の記録は残っている
    for (const r of W.recs.slice(300, 800)) st.data.set(`learn:ownpred:${r.fixtureId}`, JSON.stringify(r));
    st.log.length = 0;
    const warned = [];
    const n2 = await ea.syncNightly({ upstashCmd: st.cmd, warn: (m) => warned.push(m) }, { recentRecords: W.recs.slice(500, 800), nowIso: "2027-03-01T00:00:00.000Z" });
    assert.deepStrictEqual([n2.summary.appendedToday, n2.summary.recoveredToday, n2.summary.total, n2.summary.recovery.done, n2.summary.recovery.rescans, n2.summary.recovery.recovered], [300, 200, 800, true, 1, 200]);
    assert.deepStrictEqual(warned, ["experience_gap_rescan"]); assert.ok(st.count("SCAN") >= 1);
    assert.deepStrictEqual(n2.older.map((r) => r.fixtureId), W.recs.slice(0, 500).map((r) => r.fixtureId), "すき間の 200件も、今夜の学習から使う");
    assert.strictEqual(new Set(st.rows(ea.LIST_KEY).map((x) => x.f)).size, 800);
    // 次の晩(すき間なし: 一覧の記録が長い記憶に入っている)は探さない
    st.log.length = 0;
    const n3 = await ea.syncNightly({ upstashCmd: st.cmd }, { recentRecords: W.recs.slice(520, 820), nowIso: "2027-03-02T00:00:00.000Z" });
    assert.deepStrictEqual([n3.summary.appendedToday, n3.summary.recoveredToday, st.count("SCAN"), n3.summary.recovery.rescans], [20, 0, 0, 1]);
    // 一覧に新しい答え合わせが無い晩(足すものが無い)は、重なりが 0 でも探し直さない
    st.log.length = 0;
    const n4 = await ea.syncNightly({ upstashCmd: st.cmd }, { recentRecords: [], nowIso: "2027-03-03T00:00:00.000Z" });
    assert.deepStrictEqual([n4.summary.appendedToday, st.count("SCAN"), n4.summary.recovery.rescans], [0, 0, 1]);
    // 回収の途中(終わっていない)の晩は、探し直しにしない(続きから)
    const st2 = makeStore(); for (const r of OLD.recs.slice(0, 30)) st2.data.set(`learn:ownpred:${r.fixtureId}`, JSON.stringify(r));
    const p1 = await ea.syncNightly({ upstashCmd: st2.cmd }, { recentRecords: W.recs.slice(0, 50), nowIso: "2027-01-10T00:00:00.000Z", opts: { fetchCallsPerNight: 1, fetchSize: 10 } });
    assert.deepStrictEqual([p1.summary.recovery.done, p1.summary.recoveredToday, p1.summary.recovery.pending], [false, 10, 20]);
    const p2 = await ea.syncNightly({ upstashCmd: st2.cmd }, { recentRecords: W.recs.slice(900, 950), nowIso: "2027-01-11T00:00:00.000Z", opts: { fetchCallsPerNight: 1, fetchSize: 10 } });
    assert.deepStrictEqual([p2.summary.recovery.rescans, p2.summary.recoveredToday, p2.summary.recovery.pending], [0, 10, 10]);
  });
  await t("A13 リストの上限(keepMax)を超えたら、古く足した行から落とす(新しく足した行を残す)。上限の中なら、落とさない", async () => {
    const st = makeStore();
    await ea.syncNightly({ upstashCmd: st.cmd }, { recentRecords: W.recs.slice(0, 300), nowIso: "2027-01-10T00:00:00.000Z" });
    assert.strictEqual(st.count("LTRIM", ea.LIST_KEY), 0);
    st.log.length = 0;
    const n2 = await ea.syncNightly({ upstashCmd: st.cmd }, { recentRecords: W.recs.slice(100, 400), nowIso: "2027-01-11T00:00:00.000Z", opts: { keepMax: 350 } });
    assert.deepStrictEqual([n2.summary.appendedToday, n2.summary.trimmed, st.count("LTRIM", ea.LIST_KEY), st.rows(ea.LIST_KEY).length], [100, true, 1, 350]);
    assert.deepStrictEqual(st.rows(ea.LIST_KEY).map((x) => x.f), W.recs.slice(50, 400).map((r) => r.fixtureId), "残るのは、新しく足したほうの 350行");
    // ちょうど上限なら落とさない
    st.log.length = 0;
    const n3 = await ea.syncNightly({ upstashCmd: st.cmd }, { recentRecords: W.recs.slice(100, 400), nowIso: "2027-01-12T00:00:00.000Z", opts: { keepMax: 350 } });
    assert.deepStrictEqual([n3.summary.appendedToday, n3.summary.trimmed, st.count("LTRIM", ea.LIST_KEY)], [0, undefined, 0]);
    assert.strictEqual(ea.DEFAULTS.keepMax, 80000); assert.strictEqual(ea.DEFAULTS.useMaxOlder, 12000);
  });

  // ======================================================================
  console.log("\n[B] 新しい材料を1つ足す候補(learning/predictionModel.js introduceOne)");
  // 小さな世界: 自前Elo に本当の効き(期待得点を ±0.35×差 だけ動かす)があり、休養日数には効きが無い。フォームは、いまの重みどおりに効く
  const BASE_B = { ...pm.EXTENDED_DEFAULT_WEIGHTS, homeBase: 1.5, awayBase: 1.2, rho: 0, sensitivity: 0.1 };
  function worldB(n, seed0, eloEffect, o) {
    let seed = seed0; const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    const out = [];
    for (let i = 0; i < n; i++) {
      const elo = Math.round((rnd() - 0.5) * 2 * 1000) / 1000, rest = Math.round((rnd() - 0.5) * 2 * 1000) / 1000, form = Math.round((rnd() - 0.5) * 2 * 100) / 100;
      const hasElo = !(o && o.eloShare) || rnd() < o.eloShare;
      const e = hasElo ? elo : 0;
      const lh = Math.max(0.2, 1.5 + eloEffect * e + 0.1 * form), la = Math.max(0.2, 1.2 - eloEffect * e - 0.1 * form);
      const g = pm.scoreGrid(lh, la, 8, 0); const u = rnd(); let acc = 0, hh = 1, aa = 1;
      outer: for (let h = 0; h <= 8; h++) for (let a = 0; a <= 8; a++) { acc += g[h][a]; if (u <= acc) { hh = h; aa = a; break outer; } }
      out.push({ fixtureId: 1 + i, features: { formDiff: form, ownEloDiff: e, restDiff: rest }, actualWinner: hh > aa ? "home" : hh < aa ? "away" : "draw", w: i % 2 });
    }
    return out;
  }
  const RB = worldB(1500, 7, 0.35);
  await t("B1 本当に効いている材料(重み 0)を1つだけ見つけて、その重みだけを動かす。ほかの重みは1つも変えない。値は本当の効きに近い", async () => {
    const c = pm.introduceOne(RB, BASE_B);
    assert.ok(c, "候補が出ない");
    assert.deepStrictEqual([c.key, c.feature], ["ownEloSensitivity", "ownEloDiff"]);
    near(c.value, 0.35, 0.08, "学習した値"); assert.ok(c.trainGain > 0.01, "損失の下がり幅: " + c.trainGain);
    const changed = Object.keys(c.weights).filter((k) => c.weights[k] !== BASE_B[k]);
    assert.deepStrictEqual(changed, ["ownEloSensitivity"]);
    near(c.baseLoss, pm.computeNegativeLogLikelihood(RB, BASE_B), 1e-12); near(c.trainLoss, pm.computeNegativeLogLikelihood(RB, c.weights), 1e-9);
    assert.ok(c.trainLoss < c.baseLoss);
    // 探した値は、細かい総当たり(0.005 刻み)の最良の値と、損失がほぼ同じ
    let bestL = Infinity; for (let v = -1; v <= 1.0001; v += 0.005) { const l = pm.computeNegativeLogLikelihood(RB, { ...BASE_B, ownEloSensitivity: v }); if (l < bestL) bestL = l; }
    near(c.trainLoss, bestL, 2e-5, "総当たりの最良との差");
    // 試した材料の一覧: 自前Elo と 休養日数(どちらも 0 でない記録が十分ある)。フォームは重みが付いているので対象外
    assert.deepStrictEqual(c.tried.map((x) => x.key).sort(), ["ownEloSensitivity", "restSensitivity"]);
    assert.ok(Math.abs(c.tried.find((x) => x.key === "restSensitivity").value) < 0.08, "効きの無い材料の値は 0 の近く");
    assert.ok(c.skipped >= 20, "記録に入っていない材料は試さない: " + c.skipped);
    assert.strictEqual(pm.isSaneWeights(c.weights), true);
  });
  await t("B2 効いている材料が無ければ、候補を出さない(null)。記録が少ない・材料がほとんど入っていない特徴量は試さない", async () => {
    // 自前Elo の効き 0 の世界で、休養日数しか候補が無い → 学習用の記録でわずかに下がることはあるが、値は 0 の近く
    const flat = worldB(1500, 11, 0).map((r) => ({ ...r, features: { formDiff: r.features.formDiff, restDiff: 0, ownEloDiff: 0 } }));
    assert.strictEqual(pm.introduceOne(flat, BASE_B), null, "0 でない記録が無い");
    assert.strictEqual(pm.introduceOne(RB.slice(0, 39), BASE_B), null, "記録が 40件 未満");
    assert.strictEqual(pm.introduceOne([], BASE_B), null); assert.strictEqual(pm.introduceOne(null, BASE_B), null);
    // 自前Elo が入っている記録が 3% しか無い → 試さない(5% 未満)
    const rare = worldB(1500, 13, 0.35, { eloShare: 0.03 }).map((r) => ({ ...r, features: { ...r.features, restDiff: 0 } }));
    assert.strictEqual(pm.introduceOne(rare, BASE_B), null);
    // 下限は変えられる(3% でも試す設定)
    const c = pm.introduceOne(rare, BASE_B, { minShare: 0.01, minRows: 20 });
    assert.ok(c && c.key === "ownEloSensitivity");
    // すでに重みの付いている材料は、効きがずれていても動かさない(ほかの手続きの持ち場)
    const c2 = pm.introduceOne(RB, { ...BASE_B, ownEloSensitivity: 0.05 });
    assert.ok(!c2 || c2.key !== "ownEloSensitivity");
    // 学習用の記録での下がり幅が、決めた幅より小さければ出さない
    assert.strictEqual(pm.introduceOne(RB, BASE_B, { minTrainGain: 1 }), null);
  });
  await t("B3 途中で止められる計算(損失を1回計算するごとに切れ目)。記録ごとの重み(データの信頼度)を渡すと、その重みで学ぶ", async () => {
    const y = countYields(pm.introduceOneGen(RB, BASE_B));
    assert.ok(y.n >= 30, "切れ目: " + y.n); assert.deepStrictEqual(y.value.key, "ownEloSensitivity");
    assert.deepStrictEqual(y.value, pm.introduceOne(RB, BASE_B), "切れ目を入れても同じ答え");
    // 半分の記録(w=1)だけを数える重み → その半分だけで学んだ値と同じ
    const half = RB.filter((r) => r.w === 1);
    const a = pm.introduceOne(RB, BASE_B, { sampleWeightOf: (r) => (r.w === 1 ? 1 : 1e-9) }), b = pm.introduceOne(half, BASE_B);
    near(a.value, b.value, 2e-3); assert.ok(Math.abs(a.value - pm.introduceOne(RB, BASE_B).value) > 1e-4, "重みが効いている");
    // 値は可動範囲(−1〜1)の中。粗い探索の外(0.6 より大きい効き)でも、端まで探しに行く
    const strong = worldB(1500, 17, 0.9);
    const c = pm.introduceOne(strong, BASE_B);
    assert.ok(c.value > 0.6 && c.value <= 1, "強い効き: " + c.value);
    const neg = worldB(1500, 19, -0.4);
    assert.ok(pm.introduceOne(neg, BASE_B).value < -0.25, "逆向きの効きも拾う");
    // 探す範囲は設定で狭められる(範囲の外の点は試さない): 本当の効き 0.35 でも、範囲を ±0.2 にすると 0.2 まで
    const capped = pm.introduceOne(RB, BASE_B, { maxAbs: 0.2 });
    assert.ok(capped && capped.key === "ownEloSensitivity" && capped.value <= 0.2 && capped.value > 0.19, "範囲の端で止まる: " + (capped && capped.value));
    assert.ok(pm.introduceOne(strong, BASE_B, { maxAbs: 0.7 }).value <= 0.7);
  });
  await t("B4 重みの変更の履歴の表示名(「新しい材料を1つ足す」)と、既定の設定", async () => {
    const d = pm.describeWeightsHistoryEntry({ date: "2027-01-10", method: "introduce_ownEloDiff", adopted: false, sampleSize: 2000, note: "x" });
    assert.strictEqual(d.methodLabelJa, "新しい材料を1つ足す");
    assert.strictEqual(pm.describeWeightsHistoryEntry({ method: "ablation_formDiff", adopted: false }).methodLabelJa, "有害と出た特徴量の見直し");
    assert.deepStrictEqual([pm.INTRODUCE_DEFAULTS.minRows, pm.INTRODUCE_DEFAULTS.minShare, pm.INTRODUCE_DEFAULTS.refineSteps, pm.INTRODUCE_DEFAULTS.maxAbs, [...pm.INTRODUCE_DEFAULTS.coarse]], [40, 0.05, 9, 1, [-0.6, -0.3, -0.1, 0.1, 0.3, 0.6]]);
    assert.ok(Object.isFrozen(pm.INTRODUCE_DEFAULTS));
  });

  // ======================================================================
  console.log("\n[C] xG の過去ぶん(learning/xgHistory.js)と、混ぜる割合(α)の採否の確認(learning/modelTuning.js)");
  // 学習の材料の行(リーグ 39 と 140・シーズン 2025 と 2026・各 50試合)。試合の番号は 1000 + 通し番号
  //   xG の出どころ(API の代わり): リーグ 39 は全試合に xG あり / リーグ 140 の 2026 は全試合あり・2025 は1つも無い
  function corpusRows() {
    const rows = []; let id = 1000;
    for (const [lg, ss2] of [[39, 2026], [39, 2025], [140, 2026], [140, 2025]]) {
      for (let i = 0; i < 50; i++) {
        const day = new Date(Date.UTC(ss2, 7, 1) + i * 5 * 86400000 + lg * 1000);
        rows.push({ fixtureId: id++, leagueId: lg, season: ss2, date: day.toISOString(), homeId: 10 + (i % 7), awayId: 20 + (i % 5), actualHomeGoals: 1, actualAwayGoals: 1 });
      }
    }
    return rows;
  }
  const ROWS_C = corpusRows();
  const rowById = new Map(ROWS_C.map((r) => [r.fixtureId, r]));
  const hasXgC = (r) => !(r.leagueId === 140 && r.season === 2025);
  const xgOfC = (r) => [Math.round((1 + (r.fixtureId % 7) * 0.2) * 100) / 100, Math.round((0.6 + (r.fixtureId % 5) * 0.2) * 100) / 100];
  // nullRow = xG の無い試合でも expected_goals の行を入れ、値を null で返す(提供元の書き方の1つ。「Red Cards: null」と同じ)
  const statsBlock = (teamId, xg, nullRow) => ({ team: { id: teamId }, statistics: [{ type: "Shots on Goal", value: 5 }, { type: "Red Cards", value: null }, ...(xg === null ? (nullRow ? [{ type: "expected_goals", value: null }] : []) : [{ type: "expected_goals", value: String(xg) }])] });
  function makeApiC(o) {
    const opt = o || {}; const calls = [];
    // opt.noXgIds = その時点では xG が出ていない試合(あとから外すと、xG が出るようになる = 提供元があとから足した)
    const xgNow = (r) => (hasXgC(r) && !(opt.noXgIds && opt.noXgIds.has(r.fixtureId)) ? (opt.fine ? xgOfC(r).map((v) => v + 0.004) : xgOfC(r)) : null);
    const api = async (ep, p, flags) => {
      calls.push({ ep, p: { ...p }, flags });
      if (opt.failAfter !== undefined && calls.length > opt.failAfter) { const e = new Error("api_down"); e.code = "API_DOWN"; throw e; }
      if (ep === "/fixtures" && p.ids) {
        // opt.failIds = この試合が入っている まとめ取り は、いつも失敗する(符丁は opt.failCode)
        if (opt.failIds && String(p.ids).split("-").map(Number).some((id) => opt.failIds.has(id))) { const e = new Error("bad_batch"); e.code = opt.failCode || "HTTP_ERROR"; throw e; }
        if (opt.empty) return { response: [] };
        let ids = String(p.ids).split("-").map(Number);
        if (opt.dropIds) ids = ids.filter((id) => !opt.dropIds.has(id));
        if (opt.partial) ids = ids.slice(0, 5);
        return { response: ids.map((id) => {
          const r = rowById.get(id); const xg = xgNow(r);
          const fx = { fixture: { id }, teams: { home: { id: r.homeId }, away: { id: r.awayId } } };
          if (!opt.noStatsField) fx.statistics = [statsBlock(r.homeId, xg ? xg[0] : null, opt.nullXgRow), statsBlock(r.awayId, xg ? xg[1] : null, opt.nullXgRow)];
          return fx;
        }) };
      }
      if (ep === "/fixtures/statistics") {
        // opt.singleFailIds = この試合の、1試合ずつの問い合わせは、いつも失敗する(符丁は opt.singleFailCode)
        if (opt.singleFail || (opt.singleFailIds && opt.singleFailIds.has(Number(p.fixture)))) { const e = new Error("api_down"); e.code = opt.singleFailCode || "API_DOWN"; throw e; }
        const r = rowById.get(Number(p.fixture));
        if (opt.singleNoStats || !r) return { response: [] };
        const xg = xgNow(r); return { response: [statsBlock(r.homeId, xg ? xg[0] : null, opt.nullXgRow), statsBlock(r.awayId, xg ? xg[1] : null, opt.nullXgRow)] };
      }
      return { response: [] };
    };
    return { api, calls };
  }
  const budgetOk = { canAfford: () => true };
  const DAY = (iso) => Math.floor(Date.parse(iso) / 86400000);
  await t("C1 材料の行をリーグ・シーズンごとにまとめる(新しい順・同じ試合は1回・リーグやシーズンの分からない行は除く)。取りに行く順番と、止まる条件。「いったん無かった」の確かめ直しは、別の晩・試合から3日以上", async () => {
    const g = xh.groupRows([...ROWS_C, ROWS_C[0], { fixtureId: 5, leagueId: null, season: 2026, date: "2026-08-01T00:00:00Z", homeId: 1, awayId: 2 }, { fixtureId: 6, leagueId: 39, season: 2026, date: "x", homeId: 1, awayId: 2 }, { fixtureId: 7, leagueId: 39, season: 2026, date: "2026-08-01T00:00:00Z", homeId: null, awayId: 2 }]);
    assert.deepStrictEqual([...g.keys()].sort(), ["140:2025", "140:2026", "39:2025", "39:2026"]);
    assert.ok([...g.values()].every((x) => x.fixtures.length === 50));
    const f = g.get("39:2026").fixtures;
    assert.deepStrictEqual(f.map((x) => x.t), [...f.map((x) => x.t)].sort((a, b) => b - a), "新しい順");
    assert.deepStrictEqual([xh.groupKeyOf({ leagueId: 39, season: 2026 }), xh.groupKeyOf({ leagueId: 0, season: 2026 }), xh.groupKeyOf({ leagueId: 39, season: null }), xh.docKey(39, 2026)], ["39:2026", null, null, "learn:xg:hist:39:2026"]);
    // 何も取っていない → 全部が取りに行く対象(新しい順)
    const grp = g.get("140:2025");
    const p0 = xh.planGroup(grp, null, null);
    assert.deepStrictEqual([p0.todo.length, p0.stop, p0.withXg, p0.none, p0.complete, p0.recheck.length], [50, null, 0, 0, false, 0]); assert.strictEqual(p0.todo[0].id, grp.fixtures[0].id);
    // 新しいほうから 40件 取って1つも無い → そのリーグ・シーズンは、それより先を取りに行かない(「無かった」は、確定でも・いったん でも同じ扱い)
    for (const none of [0, -20000]) {
      const none40 = { v: 1, entries: Object.fromEntries(grp.fixtures.slice(0, 40).map((x) => [x.id, none])) };
      const p1 = xh.planGroup(grp, none40, null);
      assert.deepStrictEqual([p1.stop, p1.todo.length, p1.none, p1.complete, p1.noneOnce], ["no_xg", 0, 40, true, none === 0 ? 0 : 40]);
      const none39 = { v: 1, entries: Object.fromEntries(grp.fixtures.slice(0, 39).map((x) => [x.id, none])) };
      assert.deepStrictEqual([xh.planGroup(grp, none39, null).stop, xh.planGroup(grp, none39, null).todo.length], [null, 11]);
    }
    // 新しいほうに、まだ取っていない試合が残っていれば、止めない(古いほうが「無かった」ばかりでも)
    const gap = { v: 1, entries: Object.fromEntries(grp.fixtures.slice(5, 50).map((x) => [x.id, 0])) };
    assert.deepStrictEqual([xh.planGroup(grp, gap, null).stop, xh.planGroup(grp, gap, null).todo.map((x) => x.id)], [null, grp.fixtures.slice(0, 5).map((x) => x.id)]);
    // xG のある試合のあと、古いほうへ 60件 続けて無ければ、それより古い試合は取りに行かない(ここでは上限を 10 にして確かめる)
    const mixed = { v: 1, entries: { ...Object.fromEntries(grp.fixtures.slice(0, 3).map((x) => [x.id, [1.2, 0.8]])), ...Object.fromEntries(grp.fixtures.slice(3, 13).map((x) => [x.id, 0])) } };
    const pm2 = xh.planGroup(grp, mixed, null, { stopStreak: 10 });
    assert.deepStrictEqual([pm2.stop, pm2.withXg, pm2.todo.length, pm2.none], ["older_no_xg", 3, 0, 10]);
    assert.deepStrictEqual([xh.planGroup(grp, mixed, null, { stopStreak: 11 }).stop, xh.planGroup(grp, mixed, null, { stopStreak: 11 }).todo.length], [null, 37]);
    // 「続けて無い」の数は、xG のある試合で数え直す(無い 5・ある 1・無い 9 → 続きは 9。10 には届かない)
    const broken = { v: 1, entries: { ...Object.fromEntries(grp.fixtures.slice(0, 1).map((x) => [x.id, [1, 1]])), ...Object.fromEntries(grp.fixtures.slice(1, 6).map((x) => [x.id, 0])), [grp.fixtures[6].id]: [1, 1], ...Object.fromEntries(grp.fixtures.slice(7, 16).map((x) => [x.id, 0])) } };
    assert.deepStrictEqual([xh.planGroup(grp, broken, null, { stopStreak: 10 }).stop, xh.planGroup(grp, broken, null, { stopStreak: 10 }).todo.length], [null, 34]);
    assert.strictEqual(xh.planGroup(grp, broken, null, { stopStreak: 9 }).stop, "older_no_xg");
    // 前向きに集めたぶん(日付+チームで引く)を持っている試合は、取りに行かない
    const fwd = (date, h, a) => (date === grp.fixtures[0].date ? [1.1, 0.9] : null);
    const p2 = xh.planGroup(grp, null, fwd);
    assert.deepStrictEqual([p2.todo.length, p2.withXg, p2.todo[0].id], [49, 1, grp.fixtures[1].id]);
    // 確かめ直しの対象: 「いったん無かった」(負の数 = −確かめた日)のうち、確かめた日とは別の晩で、試合から3日以上たっているもの。いまの時刻を渡さなければ、対象は出さない
    const newest = grp.fixtures[0]; // いちばん新しい試合
    const nowMs = newest.t + 5 * 86400000, today = Math.floor(nowMs / 86400000);
    const once = { v: 1, entries: { [grp.fixtures[0].id]: -(today - 1), [grp.fixtures[1].id]: -today, [grp.fixtures[2].id]: 0, [grp.fixtures[3].id]: [1, 1], [grp.fixtures[4].id]: -(today - 30) } };
    assert.deepStrictEqual(xh.planGroup(grp, once, null, { nowMs }).recheck.map((x) => x.id), [grp.fixtures[0].id, grp.fixtures[4].id], "今夜確かめたもの・確定したもの・xG のあるものは、確かめ直さない");
    assert.deepStrictEqual(xh.planGroup(grp, once, null).recheck, []);
    assert.deepStrictEqual(xh.planGroup(grp, once, null, { nowMs: newest.t + 2 * 86400000 }).recheck.map((x) => x.id), [grp.fixtures[4].id], "試合から3日たっていない試合は、まだ確かめ直さない");
    assert.deepStrictEqual(xh.planGroup(grp, once, null, { nowMs, recheckMinAgeDays: 6 }).recheck.map((x) => x.id), [grp.fixtures[4].id]);
    // 前向きに集めたぶんで xG が入った試合は、確かめ直さない
    assert.deepStrictEqual(xh.planGroup(grp, once, (date) => (date === newest.date ? [1, 1] : null), { nowMs }).recheck.map((x) => x.id), [grp.fixtures[4].id]);
  });
  await t("C2 まとめ取り(1回 20試合): 新しいシーズンから順に、今夜の上限まで取り、リーグ・シーズンごとに保存する。次の晩は続きから。xG の無いリーグ・シーズンは 2回で打ち切り、別の晩に確かめ直してから「無かった」と確定する。取り終われば 0回", async () => {
    const st = makeStore(); const { api, calls } = makeApiC();
    const n1 = await xh.runNightly({ upstashCmd: st.cmd, callApiFootball: api, apiBudget: budgetOk }, ROWS_C, { nowIso: "2027-01-10T00:00:00.000Z", opts: { callsPerNight: 4 } });
    // 1つのリーグ・シーズン(50試合)を 20・20・10 の3回で取り切ってから、次のリーグ・シーズンへ(4回め = 次の 20試合)
    assert.deepStrictEqual([n1.summary.ran, n1.summary.mode, n1.summary.callsToday, n1.summary.fetchedToday, n1.summary.withXgToday, n1.summary.noXgToday], [true, "batch", 4, 70, 70, 0]);
    assert.ok(/上限の回数/.test(n1.summary.stoppedReasonJa));
    assert.ok(calls.every((c) => c.ep === "/fixtures" && c.flags && c.flags.jobCall === true), "学習の枠で");
    assert.deepStrictEqual(calls.map((c) => String(c.p.ids).split("-").length), [20, 20, 10, 20]);
    // 新しいシーズン(2026)の2つのリーグから。2025 のシーズンには、まだ手を付けない
    const d39 = st.read(xh.docKey(39, 2026)), d140 = st.read(xh.docKey(140, 2026));
    assert.deepStrictEqual([[Object.keys(d39.entries).length, Object.keys(d140.entries).length].sort((a, b) => a - b), st.read(xh.docKey(39, 2025)), st.read(xh.docKey(140, 2025))], [[20, 50], null, null]);
    const firstIds = String(calls[0].p.ids).split("-").map(Number); const g = xh.groupRows(ROWS_C);
    const firstGroup = [...g.values()].find((x) => x.fixtures[0].id === firstIds[0]);
    assert.ok(firstGroup && firstGroup.season === 2026, "最初の問い合わせは、2026 のリーグ・シーズンのいちばん新しい試合から");
    assert.deepStrictEqual(firstIds, firstGroup.fixtures.slice(0, 20).map((x) => x.id));
    // 値は小数2桁・引く関数で読める
    const any = ROWS_C.find((r) => r.fixtureId === firstIds[0]);
    assert.deepStrictEqual(n1.lookup(any.fixtureId), xgOfC(any)); assert.strictEqual(n1.lookup(999999), null); assert.strictEqual(n1.lookup.size, 70);
    assert.deepStrictEqual([n1.summary.coverage.fixtures, n1.summary.coverage.withXg, n1.summary.coverage.pct, n1.summary.groups.total, n1.summary.groups.complete, n1.summary.groups.pending, n1.summary.groups.remainingFixtures, n1.summary.nightsLeftEstimate], [200, 70, 35, 4, 1, 3, 130, 2]);
    assert.deepStrictEqual([st.read(xh.STATE_KEY).mode, st.read(xh.STATE_KEY).calls, st.read(xh.STATE_KEY).fetched, st.read(xh.STATE_KEY).completedAt], ["batch", 4, 70, null]);
    // 2晩め: 続きから(同じ試合を二度取りに行かない)。2025 のリーグ 140 は、新しい 40試合に1つも xG が無い → 2回で打ち切り
    calls.length = 0;
    const n2 = await xh.runNightly({ upstashCmd: st.cmd, callApiFootball: api, apiBudget: budgetOk }, ROWS_C, { nowIso: "2027-01-11T00:00:00.000Z", opts: { callsPerNight: 100 } });
    const asked = calls.flatMap((c) => String(c.p.ids).split("-").map(Number));
    assert.strictEqual(new Set(asked).size, asked.length); assert.ok(asked.every((id) => !(id in d39.entries) && !(id in d140.entries)), "前の晩に取った試合は頼まない");
    // 30(2026 の残り = 2回)+ 50(39:2025 = 3回)+ 40(140:2025 = 打ち切りまでの 2回)= 120試合・7回
    assert.deepStrictEqual([n2.summary.callsToday, n2.summary.fetchedToday, n2.summary.withXgToday, n2.summary.noXgToday, n2.summary.recheckedToday, n2.summary.stoppedReasonJa], [7, 120, 80, 40, 0, null]);
    assert.deepStrictEqual([n2.summary.groups.complete, n2.summary.groups.noXg, n2.summary.groups.pending, n2.summary.groups.remainingFixtures, n2.summary.nightsLeftEstimate, n2.summary.groups.recheckWaiting], [3, 1, 0, 0, 0, 40]);
    assert.deepStrictEqual([n2.summary.coverage.withXg, n2.summary.coverage.pct, n2.lookup.size], [150, 75, 150]);
    // 1回めに無かった試合は「いったん無かった」(負の数 = −確かめた日)。同じ晩には確かめ直さない
    assert.strictEqual(Object.values(st.read(xh.docKey(140, 2025)).entries).filter((v) => v === -DAY("2027-01-11T00:00:00.000Z")).length, 40);
    assert.strictEqual(st.read(xh.STATE_KEY).completedAt, "2027-01-11T00:00:00.000Z");
    assert.deepStrictEqual([n2.summary.totals.calls, n2.summary.totals.fetched, n2.summary.totals.withXg, n2.summary.totals.noXg], [11, 190, 150, 40]);
    // 同じ日のもう1回の学習: 何も頼まない(確かめ直しは、別の晩)
    calls.length = 0;
    const n2b = await xh.runNightly({ upstashCmd: st.cmd, callApiFootball: api, apiBudget: budgetOk }, ROWS_C, { nowIso: "2027-01-11T05:00:00.000Z" });
    assert.deepStrictEqual([calls.length, n2b.summary.recheckedToday], [0, 0]);
    // 3晩め: 「いったん無かった」40試合を、もう一度だけ確かめる(2回)。やはり無い → 「無かった」と確定(0)
    calls.length = 0; st.log.length = 0;
    const n3 = await xh.runNightly({ upstashCmd: st.cmd, callApiFootball: api, apiBudget: budgetOk }, ROWS_C, { nowIso: "2027-01-12T00:00:00.000Z" });
    assert.deepStrictEqual([calls.length, n3.summary.callsToday, n3.summary.fetchedToday, n3.summary.recheckedToday, n3.summary.recheckFoundToday, n3.lookup.size, n3.summary.groups.recheckWaiting, n3.summary.groups.noXg], [2, 2, 0, 40, 0, 150, 0, 1]);
    assert.strictEqual(Object.values(st.read(xh.docKey(140, 2025)).entries).filter((v) => v === 0).length, 40);
    assert.deepStrictEqual(st.log.filter((x) => x[0] === "SET").map((x) => x[1]), [xh.docKey(140, 2025), xh.STATE_KEY]);
    assert.deepStrictEqual([n3.summary.totals.rechecked, n3.summary.totals.recheckFound, n3.summary.totals.noXg, n3.summary.totals.withXg], [40, 0, 40, 150]);
    // 4晩め: 取り終わっていて、確かめ直すものも無い → 問い合わせ 0回・保存し直すのは状態だけ
    calls.length = 0; st.log.length = 0;
    const n3b = await xh.runNightly({ upstashCmd: st.cmd, callApiFootball: api, apiBudget: budgetOk }, ROWS_C, { nowIso: "2027-01-13T00:00:00.000Z" });
    assert.deepStrictEqual([calls.length, n3b.summary.callsToday, n3b.lookup.size, st.log.filter((x) => x[0] === "SET").map((x) => x[1])], [0, 0, 150, [xh.STATE_KEY]]);
    assert.strictEqual(st.count("MGET"), 1, "保存してあるぶんは、まとめて1回で読む");
    // 新しい試合が材料に入ったら、そのぶんだけ取りに行く
    const more = [...ROWS_C, { fixtureId: 5000, leagueId: 39, season: 2026, date: "2027-01-11T15:00:00Z", homeId: 11, awayId: 21 }];
    rowById.set(5000, more[more.length - 1]); calls.length = 0;
    const n4 = await xh.runNightly({ upstashCmd: st.cmd, callApiFootball: api, apiBudget: budgetOk }, more, { nowIso: "2027-01-14T00:00:00.000Z" });
    assert.deepStrictEqual([calls.length, calls[0].p.ids, n4.summary.fetchedToday, n4.lookup(5000)], [1, "5000", 1, xgOfC(more[more.length - 1])]);
    rowById.delete(5000);
  });
  await t("C3 取りに行かない晩・途中でやめる晩: API の枠が足りない・時間の上限・API の失敗・空の応答・半分も返ってこない応答(どれも「無かった」とは書かない)。空が3晩続いたら、あきらめて先へ進む。少しだけ欠けた応答は、欠けた試合を1試合ずつ取り直す", async () => {
    const run = async (apiOpt, deps, p) => { const st = makeStore(); const { api, calls } = makeApiC(apiOpt); const out = await xh.runNightly({ upstashCmd: st.cmd, callApiFootball: api, apiBudget: budgetOk, ...(deps || {}) }, ROWS_C, { nowIso: NOW_ISO, ...(p || {}) }); return { st, calls, out }; };
    const docKeysOf = (st) => [...st.data.keys()].filter((k) => k.startsWith(xh.DOC_PREFIX) && k !== xh.STATE_KEY);
    // 枠: 問い合わせ1回 + 残しておく 1,200 を払えるときだけ
    const asked = [];
    const b = await run({}, { apiBudget: { canAfford: (n) => { asked.push(n); return false; } } });
    assert.deepStrictEqual([b.calls.length, b.out.summary.callsToday, asked[0], b.out.summary.ran], [0, 0, 1201, true]); assert.ok(/API の枠/.test(b.out.summary.stoppedReasonJa));
    assert.strictEqual(b.st.count("SET", xh.docKey(39, 2026)), 0);
    let left = 3; const b2 = await run({}, { apiBudget: { canAfford: () => left-- > 0 } });
    assert.strictEqual(b2.calls.length, 3, "枠が尽きたところでやめる");
    // 時間の上限
    const tm = await run({}, null, { opts: { maxMs: -1 } });
    assert.deepStrictEqual([tm.calls.length], [0]); assert.ok(/上限の時間/.test(tm.out.summary.stoppedReasonJa));
    // API の失敗: 2回めで失敗 → 1回めのぶんは保存・失敗した試合は書かない
    const f = await run({ failAfter: 1 });
    assert.deepStrictEqual([f.calls.length, f.out.summary.callsToday, f.out.summary.fetchedToday, f.out.summary.errors], [2, 1, 20, ["batch_failed:API_DOWN"]]);
    assert.strictEqual(Object.keys(f.st.read(xh.docKey(39, 2026)) ? f.st.read(xh.docKey(39, 2026)).entries : f.st.read(xh.docKey(140, 2026)).entries).length, 20);
    // 空の応答・半分も返ってこない応答 → 何も書かずにやめる(一時的な不調として扱う)
    const e = await run({ empty: true });
    assert.deepStrictEqual([e.calls.length, e.out.summary.fetchedToday, e.out.summary.errors, docKeysOf(e.st)], [1, 0, ["batch_empty"], []]);
    assert.ok(/応答が空/.test(e.out.summary.stoppedReasonJa));
    const pa = await run({ partial: true });
    assert.deepStrictEqual([pa.calls.length, pa.out.summary.fetchedToday, pa.out.summary.errors, docKeysOf(pa.st)], [1, 0, ["batch_partial"], []]);
    // 同じまとまりで3晩続けて空 → あきらめて、その試合たちを「いったん無かった」として先へ進む(同じところで止まり続けない)。途中で1回でも通れば、数え直し
    const stE = makeStore(); const optE = { empty: true }; const apiE = makeApiC(optE);
    const nightE = (iso, opts) => xh.runNightly({ upstashCmd: stE.cmd, callApiFootball: apiE.api, apiBudget: budgetOk }, ROWS_C, { nowIso: iso, opts: opts || {} });
    const e1 = await nightE("2027-01-10T00:00:00.000Z"), e2 = await nightE("2027-01-11T00:00:00.000Z");
    assert.deepStrictEqual([e1.summary.errors, e2.summary.errors, apiE.calls.length, docKeysOf(stE), Object.values(stE.read(xh.STATE_KEY).strikes)], [["batch_empty"], ["batch_empty"], 2, [], [2]]);
    const e3 = await nightE("2027-01-12T00:00:00.000Z", { callsPerNight: 1 });
    assert.deepStrictEqual([e3.summary.errors, e3.summary.fetchedToday, e3.summary.noXgToday, e3.summary.gaveUpToday, e3.summary.missingInResponse, Object.keys(stE.read(xh.STATE_KEY).strikes)], [[], 20, 20, 20, 20, []]);
    assert.strictEqual(docKeysOf(stE).length, 1);
    // 途中で通った晩があれば、数え直す(2晩 空 → 1晩 通る → 次に空でも、あきらめない)
    const stR = makeStore(); const optR = { empty: true }; const apiR = makeApiC(optR);
    const nightR = (iso, opts) => xh.runNightly({ upstashCmd: stR.cmd, callApiFootball: apiR.api, apiBudget: budgetOk }, ROWS_C, { nowIso: iso, opts: opts || {} });
    await nightR("2027-01-10T00:00:00.000Z"); await nightR("2027-01-11T00:00:00.000Z");
    optR.empty = false; const r3 = await nightR("2027-01-12T00:00:00.000Z", { callsPerNight: 1 });
    assert.deepStrictEqual([r3.summary.fetchedToday, r3.summary.withXgToday, Object.keys(stR.read(xh.STATE_KEY).strikes)], [20, 20, []]);
    optR.empty = true; const r4 = await nightR("2027-01-13T00:00:00.000Z");
    assert.deepStrictEqual([r4.summary.errors, r4.summary.fetchedToday, Object.values(stR.read(xh.STATE_KEY).strikes)], [["batch_empty"], 0, [1]]);
    // 少しだけ欠けた応答(20試合のうち1試合が入っていない)→ その試合だけ、1試合ずつの取り方で取り直す(「無かった」と決めつけない)
    const g = xh.groupRows(ROWS_C); const order = [...g.values()].sort((x, y) => (y.season - x.season) || (y.fixtures[0].t - x.fixtures[0].t));
    const missId = order[0].fixtures[3].id;
    const d = await run({ dropIds: new Set([missId]) }, null, { opts: { callsPerNight: 2 } });
    assert.deepStrictEqual(d.calls.map((c) => [c.ep, c.ep === "/fixtures" ? String(c.p.ids).split("-").length : c.p.fixture]), [["/fixtures", 20], ["/fixtures/statistics", missId]]);
    assert.deepStrictEqual([d.out.summary.callsToday, d.out.summary.fetchedToday, d.out.summary.missingInResponse, d.out.summary.noXgToday, d.st.read(xh.DOC_PREFIX + order[0].key).entries[missId], d.out.lookup(missId)], [2, 20, 1, 0, xgOfC(rowById.get(missId)), xgOfC(rowById.get(missId))]);
    // 取り直す前に今夜の上限に達したら、その試合は書かずに次の晩へ(ほかの 19試合は保存する)
    const d2 = await run({ dropIds: new Set([missId]) }, null, { opts: { callsPerNight: 1 } });
    assert.deepStrictEqual([d2.calls.length, d2.out.summary.fetchedToday, d2.st.read(xh.DOC_PREFIX + order[0].key).entries[missId]], [1, 19, undefined]); assert.ok(/上限の回数/.test(d2.out.summary.stoppedReasonJa));
    // 取り直しの問い合わせが失敗したら、その試合は書かずにやめる
    const d3 = await run({ dropIds: new Set([missId]), singleFail: true }, null, { opts: { callsPerNight: 5 } });
    assert.deepStrictEqual([d3.calls.length, d3.out.summary.fetchedToday, d3.out.summary.errors, d3.st.read(xh.DOC_PREFIX + order[0].key).entries[missId]], [2, 19, ["single_failed:API_DOWN"], undefined]);
    // 進捗の時刻の更新(10回ごと)。更新に失敗しても止めない
    const beats = []; const warns = [];
    const h = await run({}, { heartbeat: async (m) => { beats.push(m); throw new Error("hb"); }, warn: (m) => warns.push(m) });
    assert.deepStrictEqual([beats.length, h.out.summary.callsToday, warns], [1, 11, ["xg_history_heartbeat_failed"]]); // 全部で 11回(50試合 ×3 = 9回 + 打ち切りまでの 2回)
    // 保存に失敗したリーグ・シーズンは、次の晩に取り直しになる(その晩の引く関数には入っている)
    const st5 = makeStore(); const a5 = makeApiC(); st5.hooks.failSet.add(xh.docKey(39, 2026)); st5.hooks.failSet.add(xh.docKey(140, 2026));
    const w5 = [];
    const s5 = await xh.runNightly({ upstashCmd: st5.cmd, callApiFootball: a5.api, apiBudget: budgetOk, warn: (m) => w5.push(m) }, ROWS_C, { nowIso: NOW_ISO, opts: { callsPerNight: 2 } });
    assert.deepStrictEqual([s5.summary.errors, w5.length, s5.lookup.size], [["save_failed:1"], 1, 40]);
  });
  await t("C4 まとめ取りの応答に試合統計の欄が無いとき: 個別に取って確かめ、個別なら取れると分かったら1試合ずつに切り替える(切り替えは保存)。個別でも無ければ、まとめ取りのまま「いったん無かった」。読めない晩・止めてある晩は何もしない", async () => {
    const st = makeStore(); const { api, calls } = makeApiC({ noStatsField: true });
    const n1 = await xh.runNightly({ upstashCmd: st.cmd, callApiFootball: api, apiBudget: budgetOk }, ROWS_C, { nowIso: NOW_ISO, opts: { singleCallsPerNight: 7, callsPerNight: 300 } });
    assert.deepStrictEqual([n1.summary.mode, calls[0].ep, calls.slice(1).every((c) => c.ep === "/fixtures/statistics" && c.flags.jobCall === true), calls.length], ["single", "/fixtures", true, 7]);
    // 最初の1回(まとめ取り)は切り替えの判断に使い、確かめに取った1試合ぶんから数える(7回 = まとめ取り 1 + 1試合ずつ 6)
    assert.deepStrictEqual([n1.summary.callsToday, n1.summary.fetchedToday, n1.summary.withXgToday, st.read(xh.STATE_KEY).mode, !!st.read(xh.STATE_KEY).modeSwitchedAt], [7, 6, 6, "single", true]);
    assert.ok(/上限の回数/.test(n1.summary.stoppedReasonJa));
    assert.strictEqual(Number(calls[1].p.fixture), String(calls[0].p.ids).split("-").map(Number)[0], "確かめるのは、頼んだ中のいちばん新しい試合");
    calls.length = 0;
    const n2 = await xh.runNightly({ upstashCmd: st.cmd, callApiFootball: api, apiBudget: budgetOk }, ROWS_C, { nowIso: NOW_ISO, opts: { singleCallsPerNight: 5 } });
    assert.deepStrictEqual([calls.every((c) => c.ep === "/fixtures/statistics"), calls.length, n2.summary.fetchedToday, n2.lookup.size], [true, 5, 5, 11]);
    assert.strictEqual(n2.summary.nightsLeftEstimate, Math.ceil(n2.summary.groups.remainingFixtures / 5));
    // 個別に取っても試合統計が無い(2試合まで確かめる)→ この試合たちには無い: まとめ取りのまま、20試合を「いったん無かった」と残す
    const stB = makeStore(); const aB = makeApiC({ noStatsField: true, singleNoStats: true });
    const nB = await xh.runNightly({ upstashCmd: stB.cmd, callApiFootball: aB.api, apiBudget: budgetOk }, ROWS_C, { nowIso: NOW_ISO, opts: { callsPerNight: 3 } });
    assert.deepStrictEqual(aB.calls.map((c) => c.ep), ["/fixtures", "/fixtures/statistics", "/fixtures/statistics"]);
    const idsB = String(aB.calls[0].p.ids).split("-").map(Number);
    assert.deepStrictEqual([Number(aB.calls[1].p.fixture), Number(aB.calls[2].p.fixture)], [idsB[0], idsB[19]], "確かめるのは、頼んだ中の両端の2試合");
    assert.deepStrictEqual([nB.summary.mode, nB.summary.callsToday, nB.summary.fetchedToday, nB.summary.noXgToday, stB.read(xh.STATE_KEY).mode], ["batch", 3, 20, 20, "batch"]);
    // 確かめる問い合わせが失敗したら、何も書かずにやめる(切り替えもしない)
    const stF = makeStore(); const aF = makeApiC({ noStatsField: true, singleFail: true });
    const nF = await xh.runNightly({ upstashCmd: stF.cmd, callApiFootball: aF.api, apiBudget: budgetOk }, ROWS_C, { nowIso: NOW_ISO });
    assert.deepStrictEqual([nF.summary.mode, nF.summary.fetchedToday, nF.summary.errors, aF.calls.length], ["batch", 0, ["probe_failed:API_DOWN"], 2]);
    // statistics の欄はあるが中身が空(その試合の統計が無い)→ 切り替えずに「無かった」
    assert.strictEqual(xh.xgFromFixture({ teams: { home: { id: 1 }, away: { id: 2 } }, statistics: [] }), null);
    assert.strictEqual(xh.xgFromFixture({ teams: { home: { id: 1 }, away: { id: 2 } } }), undefined);
    assert.deepStrictEqual(xh.xgFromFixture({ teams: { home: { id: 1 }, away: { id: 2 } }, statistics: [statsBlock(1, 1.25), statsBlock(2, 0.5)] }), [1.25, 0.5]);
    assert.strictEqual(xh.xgFromFixture({ teams: { home: { id: 1 }, away: { id: 2 } }, statistics: [statsBlock(1, 1.25), statsBlock(2, null)] }), null, "片方だけでは使わない");
    // 保存してあるぶんを読めなかった晩: 取りに行かない・上書きしない・引く関数は無し
    const st2 = makeStore(); st2.data.set(xh.docKey(39, 2026), JSON.stringify({ v: 1, entries: { 1000: [1.5, 0.5] } })); st2.hooks.failMget = 1;
    const a2 = makeApiC(); const w2 = [];
    const r2 = await xh.runNightly({ upstashCmd: st2.cmd, callApiFootball: a2.api, apiBudget: budgetOk, warn: (m) => w2.push(m) }, ROWS_C, { nowIso: NOW_ISO });
    assert.deepStrictEqual([r2.lookup, a2.calls.length, r2.summary.ran, r2.summary.errors, w2, st2.count("SET")], [null, 0, false, ["read_failed"], ["xg_history_read_failed"], 0]);
    const st3 = makeStore(); st3.hooks.failGet.add(xh.STATE_KEY); const a3 = makeApiC();
    const r3 = await xh.runNightly({ upstashCmd: st3.cmd, callApiFootball: a3.api, apiBudget: budgetOk }, ROWS_C, { nowIso: NOW_ISO });
    assert.deepStrictEqual([r3.lookup, a3.calls.length], [null, 0]);
    // 止めてある晩(XG_BACKFILL=off): 保存先にも API にも触らない
    const st4 = makeStore(); const a4 = makeApiC();
    await withEnv("XG_BACKFILL", "off", async () => {
      const off = await xh.runNightly({ upstashCmd: st4.cmd, callApiFootball: a4.api, apiBudget: budgetOk }, ROWS_C, { nowIso: NOW_ISO });
      assert.deepStrictEqual([off.lookup, off.summary.enabled, off.summary.ran, st4.log.length, a4.calls.length], [null, false, false, 0, 0]);
    });
    // 保存する値は小数2桁(提供元が小数3桁で返しても)
    const stFine = makeStore(); const aFine = makeApiC({ fine: true });
    const rFine = await xh.runNightly({ upstashCmd: stFine.cmd, callApiFootball: aFine.api, apiBudget: budgetOk }, ROWS_C, { nowIso: NOW_ISO, opts: { callsPerNight: 1 } });
    const idFine = Number(String(aFine.calls[0].p.ids).split("-")[0]);
    assert.deepStrictEqual(rFine.lookup(idFine), xgOfC(rowById.get(idFine)));
    // 1晩の回数は環境変数でも変えられる(空の値は「指定なし」)
    await withEnv("XG_BACKFILL_CALLS", "2", async () => {
      const st6 = makeStore(); const a6 = makeApiC();
      const r6 = await xh.runNightly({ upstashCmd: st6.cmd, callApiFootball: a6.api, apiBudget: budgetOk }, ROWS_C, { nowIso: NOW_ISO });
      assert.strictEqual(a6.calls.length, 2); assert.strictEqual(r6.summary.fetchedToday, 40);
    });
    await withEnv("XG_BACKFILL_CALLS", "", async () => { assert.deepStrictEqual([xh.optionsOf().callsPerNight, xh.optionsOf().singleCallsPerNight], [300, 600]); });
    assert.deepStrictEqual([xh.optionsOf().enabled, xh.optionsOf().callsPerNight, xh.DEFAULTS.budgetReserve, xh.DEFAULTS.probeNewest, xh.DEFAULTS.stopStreak, xh.DEFAULTS.idsPerCall, xh.DEFAULTS.giveUpAfter, xh.DEFAULTS.recheckMinAgeDays], [true, 300, 1200, 40, 60, 20, 3, 3]);
    // 材料に、リーグとシーズンの分かる試合が無い
    assert.strictEqual((await xh.runNightly({ upstashCmd: st4.cmd, callApiFootball: a4.api }, [], {})).lookup, null);
    // 材料の行が多いとき(本番は 約43,000行)は、行をまとめる途中で、4,000行ごとにサーバーへ順番を返す(渡されたときだけ)
    const many = []; for (let i = 0; i < 9000; i++) many.push({ fixtureId: 700000 + i, leagueId: 39, season: 2026, date: new Date(Date.UTC(2026, 7, 1) + i * 3600000).toISOString(), homeId: 10 + (i % 7), awayId: 20 + (i % 5) });
    let breaths = 0; const st9 = makeStore();
    const big = await xh.runNightly({ upstashCmd: st9.cmd, callApiFootball: async () => { throw new Error("no"); }, apiBudget: { canAfford: () => false }, breathe: async () => { breaths++; } }, many, { nowIso: NOW_ISO });
    assert.deepStrictEqual([breaths, big.summary.groups.total, big.summary.coverage.fixtures], [2, 1, 9000]);
    // 行のまとめ方は、1度にまとめる関数(groupRows)と同じ
    assert.deepStrictEqual(xh.groupRows(many).get("39:2026").fixtures.length, 9000);
  });
  await t("C6 「無かった」は、二度確かめてから決める: 1回めに無かった試合は、別の晩(試合から3日以上)にもう一度だけ取りに行く。あとから xG が出ていれば拾う。2回めも無ければ確定して、以後は頼まない。1試合ずつの取り方でも同じ", async () => {
    const st = makeStore(); const g = xh.groupRows(ROWS_C);
    const grp = g.get("39:2026"); // 全試合に xG があるリーグ・シーズン
    const late = new Set(grp.fixtures.slice(0, 6).map((x) => x.id)); // 新しい6試合は、まだ xG が出ていない
    const opt = { noXgIds: new Set(late) }; const { api, calls } = makeApiC(opt);
    const rowsOnly = ROWS_C.filter((r) => r.leagueId === 39 && r.season === 2026);
    // いちばん新しい試合の翌日の晩に、1回めを取る
    const t1 = new Date(grp.fixtures[0].t + 1 * 86400000).toISOString();
    const n1 = await xh.runNightly({ upstashCmd: st.cmd, callApiFootball: api, apiBudget: budgetOk }, rowsOnly, { nowIso: t1 });
    assert.deepStrictEqual([n1.summary.callsToday, n1.summary.fetchedToday, n1.summary.withXgToday, n1.summary.noXgToday, n1.summary.recheckedToday, n1.summary.groups.recheckWaiting, n1.summary.groups.complete], [3, 50, 44, 6, 0, 6, 1]);
    const d1 = st.read(xh.docKey(39, 2026));
    assert.ok([...late].every((id) => d1.entries[id] === -DAY(t1)));
    // 次の晩: 確かめ直すのは、試合から3日以上たった試合だけ(試合は5日おき → いちばん新しい1試合は、まだ2日しかたっていない)
    opt.noXgIds = new Set(grp.fixtures.slice(0, 2).map((x) => x.id)); // その間に、4試合には xG が出た
    calls.length = 0;
    const t2 = new Date(grp.fixtures[0].t + 2 * 86400000).toISOString();
    const n2 = await xh.runNightly({ upstashCmd: st.cmd, callApiFootball: api, apiBudget: budgetOk }, rowsOnly, { nowIso: t2 });
    assert.deepStrictEqual(calls.map((c) => String(c.p.ids).split("-").map(Number)), [grp.fixtures.slice(1, 6).map((x) => x.id)], "確かめ直すのは、試合から3日以上たった5試合だけ(1回のまとめ取り)");
    assert.deepStrictEqual([n2.summary.fetchedToday, n2.summary.recheckedToday, n2.summary.recheckFoundToday, n2.summary.groups.recheckWaiting, n2.lookup.size], [0, 5, 4, 1, 48]);
    const d2 = st.read(xh.docKey(39, 2026));
    assert.deepStrictEqual([d2.entries[grp.fixtures[0].id], d2.entries[grp.fixtures[1].id], d2.entries[grp.fixtures[2].id]], [-DAY(t1), 0, xgOfC(rowById.get(grp.fixtures[2].id))]);
    assert.deepStrictEqual([n2.summary.totals.withXg, n2.summary.totals.noXg, n2.summary.totals.rechecked, n2.summary.totals.recheckFound], [48, 2, 5, 4]);
    // その次の晩: 残りの1試合を確かめ直す(まだ出ていない → 確定)。確定した試合は、xG があとから出ても、もう頼まない
    calls.length = 0;
    const t3 = new Date(grp.fixtures[0].t + 4 * 86400000).toISOString();
    const n3 = await xh.runNightly({ upstashCmd: st.cmd, callApiFootball: api, apiBudget: budgetOk }, rowsOnly, { nowIso: t3 });
    assert.deepStrictEqual([calls.length, calls[0].p.ids, n3.summary.recheckedToday, n3.summary.recheckFoundToday, n3.summary.groups.recheckWaiting, st.read(xh.docKey(39, 2026)).entries[grp.fixtures[0].id]], [1, String(grp.fixtures[0].id), 1, 0, 0, 0]);
    opt.noXgIds = new Set(); calls.length = 0;
    const n4 = await xh.runNightly({ upstashCmd: st.cmd, callApiFootball: api, apiBudget: budgetOk }, rowsOnly, { nowIso: new Date(grp.fixtures[0].t + 9 * 86400000).toISOString() });
    assert.deepStrictEqual([calls.length, n4.summary.recheckedToday, n4.lookup.size], [0, 0, 48]);
    // 1回めの取りに行く試合が今夜の上限で終わらなかった晩は、確かめ直しをしない(1回めが先)
    const stC = makeStore(); const optC = { noXgIds: new Set(late) }; const apiC = makeApiC(optC);
    const c1 = await xh.runNightly({ upstashCmd: stC.cmd, callApiFootball: apiC.api, apiBudget: budgetOk }, rowsOnly, { nowIso: t1, opts: { callsPerNight: 1 } });
    assert.deepStrictEqual([c1.summary.fetchedToday, c1.summary.noXgToday], [20, 6]);
    apiC.calls.length = 0;
    const c2 = await xh.runNightly({ upstashCmd: stC.cmd, callApiFootball: apiC.api, apiBudget: budgetOk }, rowsOnly, { nowIso: new Date(grp.fixtures[0].t + 10 * 86400000).toISOString(), opts: { callsPerNight: 1 } });
    assert.deepStrictEqual([apiC.calls.length, c2.summary.fetchedToday, c2.summary.recheckedToday], [1, 20, 0]); assert.ok(/上限の回数/.test(c2.summary.stoppedReasonJa));
    // 1回めの取りに行く問い合わせが失敗した晩は、確かめ直しもしない(不調の API に、続けて頼まない)
    const stX = makeStore(); const optX = { noXgIds: new Set(late) }; const apiX = makeApiC(optX);
    await xh.runNightly({ upstashCmd: stX.cmd, callApiFootball: apiX.api, apiBudget: budgetOk }, rowsOnly, { nowIso: t1 });
    const extraRow = { fixtureId: 5001, leagueId: 39, season: 2026, date: new Date(grp.fixtures[0].t + 5 * 86400000).toISOString(), homeId: 11, awayId: 21 };
    rowById.set(5001, extraRow); apiX.calls.length = 0; optX.failAfter = 0;
    const x2 = await xh.runNightly({ upstashCmd: stX.cmd, callApiFootball: apiX.api, apiBudget: budgetOk }, [...rowsOnly, extraRow], { nowIso: new Date(grp.fixtures[0].t + 10 * 86400000).toISOString() });
    assert.deepStrictEqual([apiX.calls.length, x2.summary.fetchedToday, x2.summary.recheckedToday, x2.summary.errors], [1, 0, 0, ["batch_failed:API_DOWN"]]);
    rowById.delete(5001);
    // 1試合ずつの取り方でも同じ(確かめ直しも1試合ずつ)
    const stS = makeStore(); const optS = { noXgIds: new Set(late) }; const apiS = makeApiC(optS);
    stS.data.set(xh.STATE_KEY, JSON.stringify({ v: 1, mode: "single", calls: 0, fetched: 0, withXg: 0, noXg: 0 }));
    const s1 = await xh.runNightly({ upstashCmd: stS.cmd, callApiFootball: apiS.api, apiBudget: budgetOk }, rowsOnly, { nowIso: t1 });
    assert.deepStrictEqual([s1.summary.mode, s1.summary.callsToday, s1.summary.fetchedToday, s1.summary.noXgToday], ["single", 50, 50, 6]);
    optS.noXgIds = new Set(); apiS.calls.length = 0;
    const s2 = await xh.runNightly({ upstashCmd: stS.cmd, callApiFootball: apiS.api, apiBudget: budgetOk }, rowsOnly, { nowIso: new Date(grp.fixtures[0].t + 10 * 86400000).toISOString() });
    assert.deepStrictEqual([apiS.calls.every((c) => c.ep === "/fixtures/statistics"), apiS.calls.length, s2.summary.recheckedToday, s2.summary.recheckFoundToday, s2.lookup.size], [true, 6, 6, 6, 50]);
  });
  await t("C7 問い合わせそのものの失敗(時間切れ・API 側のエラー)が同じ所で続くとき: 3晩続いたら、まとめ取りをやめて1試合ずつ取り、それでも失敗した試合だけを「無かった」として先へ進む(止まったままにしない)。自分の側の上限で呼べなかった晩は数えない", async () => {
    const g = xh.groupRows(ROWS_C); const order = [...g.values()].sort((x, y) => (y.season - x.season) || (y.fixtures[0].t - x.fixtures[0].t));
    const first = order[0];                     // 最初に取りに行くリーグ・シーズン(50試合・xG あり)
    const badId = first.fixtures[5].id;         // この試合が入っている まとめ取り は、いつも失敗する
    const docKeysOf = (st) => [...st.data.keys()].filter((k) => k.startsWith(xh.DOC_PREFIX) && k !== xh.STATE_KEY);
    const mk = (apiOpt) => { const st = makeStore(); const a = makeApiC(apiOpt); return { st, a, opt: apiOpt, night: (iso, opts) => xh.runNightly({ upstashCmd: st.cmd, callApiFootball: a.api, apiBudget: budgetOk }, ROWS_C, { nowIso: iso, opts: opts || {} }) }; };
    // ---- ① まとめ取りも、その試合の1試合ずつの問い合わせも、いつも失敗する ----
    const w1 = mk({ failIds: new Set([badId]), singleFailIds: new Set([badId]) });
    const n1 = await w1.night("2027-05-10T00:00:00.000Z"), n2 = await w1.night("2027-05-11T00:00:00.000Z");
    // 1晩め・2晩め: 何も書かない(「無かった」と決めつけない)。続けて失敗した回数だけを覚える
    assert.deepStrictEqual([n1.summary.errors, n2.summary.errors, w1.a.calls.length, docKeysOf(w1.st), w1.st.read(xh.STATE_KEY).strikes], [["batch_failed:HTTP_ERROR"], ["batch_failed:HTTP_ERROR"], 2, [], { ["b:" + first.fixtures[0].id]: 2 }]);
    assert.deepStrictEqual([n1.summary.fetchedToday, n1.summary.callsToday, n2.summary.gaveUpToday], [0, 0, 0]); assert.ok(/問い合わせに失敗/.test(n2.summary.stoppedReasonJa));
    // 3晩め: まとめ取りをやめて、その 20試合を1試合ずつ取る。19試合は取れる。失敗した1試合だけを「いったん無かった」として残し、残りの試合へ進む
    const n3 = await w1.night("2027-05-12T00:00:00.000Z");
    const day3 = DAY("2027-05-12T00:00:00.000Z");
    const doc3 = w1.st.read(xh.DOC_PREFIX + first.key);
    assert.deepStrictEqual([n3.summary.gaveUpToday, n3.summary.errors, n3.summary.stoppedReasonJa, w1.st.read(xh.STATE_KEY).strikes], [1, ["batch_failed:HTTP_ERROR", "single_failed:API_DOWN"], null, {}]);
    assert.deepStrictEqual([n3.summary.fetchedToday, n3.summary.withXgToday, n3.summary.noXgToday, n3.summary.callsToday], [190, 149, 41, 29], "20(うち 19 は1試合ずつで取れた)+ 30 + 50 + 40(xG の無いリーグ)+ 50");
    assert.strictEqual(doc3.entries[badId], -day3);
    for (const f of first.fixtures.slice(0, 20)) if (f.id !== badId) assert.deepStrictEqual(doc3.entries[f.id], xgOfC(rowById.get(f.id)), "1試合ずつなら取れた試合は、その値を残す");
    assert.deepStrictEqual([n3.lookup(badId), n3.lookup(first.fixtures[4].id)], [null, xgOfC(rowById.get(first.fixtures[4].id))]);
    assert.strictEqual(w1.a.calls.filter((c) => c.ep === "/fixtures/statistics").length, 20, "あきらめる晩の1試合ずつは、そのまとまりの 20試合だけ");
    // 確かめ直し(別の晩・試合から3日以上)でも同じ所で失敗が続く → 3晩めに、その試合だけを「無かった」と確定して、ほかの確かめ直しへ進む
    const n4 = await w1.night("2027-06-01T00:00:00.000Z"), n5 = await w1.night("2027-06-02T00:00:00.000Z");
    assert.deepStrictEqual([n4.summary.errors, n4.summary.recheckedToday, n5.summary.recheckedToday, w1.st.read(xh.STATE_KEY).strikes], [["batch_failed:HTTP_ERROR"], 0, 0, { ["r:" + badId]: 2 }]);
    const n6 = await w1.night("2027-06-03T00:00:00.000Z");
    assert.deepStrictEqual([n6.summary.recheckedToday, n6.summary.recheckFoundToday, n6.summary.gaveUpToday, w1.st.read(xh.DOC_PREFIX + first.key).entries[badId], w1.st.read(xh.STATE_KEY).strikes], [41, 0, 1, 0, {}], "失敗の続いた1試合 + xG の無いリーグの 40試合");
    const n7 = await w1.night("2027-06-04T00:00:00.000Z");
    assert.deepStrictEqual([n7.summary.callsToday, n7.summary.errors, n7.summary.groups.pending, n7.summary.groups.recheckWaiting], [0, [], 0, 0], "片づいたあとは、もう取りに行かない");
    // ---- ② まとめ取りだけが失敗する(1試合ずつなら取れる)→ 3晩めに、20試合とも値が取れる(1つも失わない) ----
    const w2 = mk({ failIds: new Set([badId]) });
    await w2.night("2027-05-10T00:00:00.000Z"); await w2.night("2027-05-11T00:00:00.000Z");
    const m3 = await w2.night("2027-05-12T00:00:00.000Z", { callsPerNight: 20 });
    assert.deepStrictEqual([m3.summary.gaveUpToday, m3.summary.fetchedToday, m3.summary.withXgToday, m3.summary.noXgToday, m3.summary.callsToday, m3.summary.errors], [0, 20, 20, 0, 20, ["batch_failed:HTTP_ERROR"]]);
    assert.deepStrictEqual(w2.st.read(xh.DOC_PREFIX + first.key).entries[badId], xgOfC(rowById.get(badId)));
    assert.ok(/上限の回数/.test(m3.summary.stoppedReasonJa));
    // 1試合ずつの途中で今夜の上限に達したら、そこまでを残して次の晩へ(残りは、また まとめ取り から)
    const w2b = mk({ failIds: new Set([badId]) });
    await w2b.night("2027-05-10T00:00:00.000Z"); await w2b.night("2027-05-11T00:00:00.000Z");
    const m3b = await w2b.night("2027-05-12T00:00:00.000Z", { callsPerNight: 3 });
    assert.deepStrictEqual([m3b.summary.fetchedToday, m3b.summary.callsToday, Object.keys(w2b.st.read(xh.DOC_PREFIX + first.key).entries).length], [3, 3, 3]);
    // ---- ③ 自分の側の上限(API の枠の残り)で呼べなかった晩は、何晩続いても数えない・書かない ----
    const w3 = mk({ failIds: new Set([badId]), failCode: "BUDGET_EXHAUSTED" });
    for (const d of ["10", "11", "12", "13"]) {
      const r = await w3.night(`2027-05-${d}T00:00:00.000Z`);
      assert.deepStrictEqual([r.summary.errors, r.summary.gaveUpToday, r.summary.fetchedToday], [["batch_failed:BUDGET_EXHAUSTED"], 0, 0]);
    }
    assert.deepStrictEqual([docKeysOf(w3.st), w3.st.read(xh.STATE_KEY).strikes, w3.a.calls.length], [[], {}, 4]);
    // あきらめる晩の1試合ずつが、自分の側の上限で呼べなかったとき →「無かった」とは書かずに、その晩はやめる
    const w3b = mk({ failIds: new Set([badId]) });
    await w3b.night("2027-05-10T00:00:00.000Z"); await w3b.night("2027-05-11T00:00:00.000Z");
    w3b.opt.singleFail = true; w3b.opt.singleFailCode = "BUDGET_EXHAUSTED";
    const b3 = await w3b.night("2027-05-12T00:00:00.000Z");
    assert.deepStrictEqual([b3.summary.gaveUpToday, b3.summary.fetchedToday, b3.summary.errors, docKeysOf(w3b.st)], [0, 0, ["batch_failed:HTTP_ERROR", "single_failed:BUDGET_EXHAUSTED"], []]);
    assert.ok(/問い合わせに失敗/.test(b3.summary.stoppedReasonJa));
    // ---- ④ 途中で通った晩があれば、数え直す(2晩 失敗 → 通る → 覚えていた回数は消える) ----
    const w4 = mk({ failIds: new Set([badId]) });
    await w4.night("2027-05-10T00:00:00.000Z"); await w4.night("2027-05-11T00:00:00.000Z");
    w4.opt.failIds = null;
    const p3 = await w4.night("2027-05-12T00:00:00.000Z", { callsPerNight: 1 });
    assert.deepStrictEqual([p3.summary.fetchedToday, p3.summary.withXgToday, p3.summary.errors, w4.st.read(xh.STATE_KEY).strikes], [20, 20, [], {}]);
    // ---- ⑤ 1試合ずつ取っているとき(まとめ取りでは試合統計が返らないと分かったあと): 同じ試合で3晩続けて失敗したら、その試合を「いったん無かった」として先へ進む ----
    const f0 = first.fixtures[0].id;
    const w5 = mk({ singleFailIds: new Set([f0]) });
    await w5.st.cmd(["SET", xh.STATE_KEY, JSON.stringify({ v: xh.VERSION, mode: "single", calls: 0, fetched: 0, withXg: 0, noXg: 0, rechecked: 0, recheckFound: 0, startedAt: "2027-05-01T00:00:00.000Z" })]);
    const s1 = await w5.night("2027-05-10T00:00:00.000Z"), s2 = await w5.night("2027-05-11T00:00:00.000Z");
    assert.deepStrictEqual([s1.summary.mode, s1.summary.errors, s2.summary.fetchedToday, docKeysOf(w5.st), w5.st.read(xh.STATE_KEY).strikes], ["single", ["single_failed:API_DOWN"], 0, [], { ["s:" + f0]: 2 }]);
    const s3 = await w5.night("2027-05-12T00:00:00.000Z", { singleCallsPerNight: 3 });
    assert.deepStrictEqual([s3.summary.gaveUpToday, s3.summary.fetchedToday, s3.summary.withXgToday, s3.summary.noXgToday, s3.summary.callsToday, w5.st.read(xh.DOC_PREFIX + first.key).entries[f0], w5.st.read(xh.STATE_KEY).strikes], [1, 4, 3, 1, 3, -day3, {}]);
    // 2晩 失敗したあとに通れば、覚えていた回数は消える(値も残る)
    const w5b = mk({ singleFailIds: new Set([f0]) });
    await w5b.st.cmd(["SET", xh.STATE_KEY, JSON.stringify({ v: xh.VERSION, mode: "single", calls: 0, fetched: 0, withXg: 0, noXg: 0, rechecked: 0, recheckFound: 0, startedAt: "2027-05-01T00:00:00.000Z" })]);
    await w5b.night("2027-05-10T00:00:00.000Z"); await w5b.night("2027-05-11T00:00:00.000Z");
    w5b.opt.singleFailIds = null;
    const q3 = await w5b.night("2027-05-12T00:00:00.000Z", { singleCallsPerNight: 2 });
    assert.deepStrictEqual([q3.summary.fetchedToday, q3.summary.gaveUpToday, w5b.st.read(xh.DOC_PREFIX + first.key).entries[f0], w5b.st.read(xh.STATE_KEY).strikes], [2, 0, xgOfC(rowById.get(f0)), {}]);
    // ---- ⑥ まとめ取りの応答から欠けた試合の取り直し(1試合ずつ)が、同じ試合で失敗し続ける → 3晩めに、その試合だけをあきらめる(ほかの試合は毎晩進む) ----
    const missId = first.fixtures[3].id;
    const w6 = mk({ dropIds: new Set([missId]), singleFailIds: new Set([missId]) });
    const x1 = await w6.night("2027-05-10T00:00:00.000Z"), x2 = await w6.night("2027-05-11T00:00:00.000Z");
    assert.deepStrictEqual([x1.summary.fetchedToday, x2.summary.fetchedToday, x2.summary.errors, w6.st.read(xh.STATE_KEY).strikes, w6.st.read(xh.DOC_PREFIX + first.key).entries[missId]], [19, 19, ["single_failed:API_DOWN"], { ["s:" + missId]: 2 }, undefined]);
    const x3 = await w6.night("2027-05-12T00:00:00.000Z");
    assert.deepStrictEqual([x3.summary.gaveUpToday, w6.st.read(xh.DOC_PREFIX + first.key).entries[missId], w6.st.read(xh.STATE_KEY).strikes, x3.summary.stoppedReasonJa, x3.summary.groups.pending], [1, -day3, {}, null, 0]);
  });
  await t("C8 「値が無い」を「xG 0.00」と読み違えない: 値が null・空・数でない応答は「無かった」。2チームとも 0 の組は使わない。すでに保存してある [0, 0] は、引くときに使わない(何件あるかは数える)", async () => {
    const xc = require(L("xgCollect.js"));
    const blk = (teamId, v) => ({ team: { id: teamId }, statistics: [{ type: "Shots on Goal", value: 3 }, { type: "expected_goals", value: v }] });
    const ex = (a, b) => xc.extractXg({ response: [blk(1, a), blk(2, b)] }, 1, 2);
    // 数・数の文字列は、そのまま
    assert.deepStrictEqual([ex("1.25", "0.50"), ex(1.5, 0), ex("0.00", "1.2"), ex(" 2.1 ", "0.3")], [[1.25, 0.5], [1.5, 0], [0, 1.2], [2.1, 0.3]]);
    // 値が無い(null・undefined・空の文字)・数でない文字・負の値・ありえない大きさ → 無かった(null)。Number(null) = 0 を xG 0.00 と取り違えない
    for (const [a, b] of [[null, null], [null, "1.2"], ["1.2", null], [undefined, "1"], ["", "1"], ["   ", "1"], ["abc", "1"], ["1,45", "1"], [-0.5, 1], [15.01, 1], [NaN, 1], [Infinity, 1], [true, 1], [{}, 1]]) assert.strictEqual(ex(a, b), null, JSON.stringify([a, b]));
    // 2チームとも 0 → 無かった(実際の試合で、両チームとも 0.00 になることは、まず無い。値が無いのを 0 と返す応答を xG として受け取らない)
    assert.deepStrictEqual([ex("0.00", "0.00"), ex(0, 0), ex("0", 0)], [null, null, null]);
    assert.deepStrictEqual([xc.parseXgValue("0.00"), xc.parseXgValue(null), xc.parseXgValue(""), xc.parseXgValue("15"), xc.parseXgValue("15.5"), xc.parseXgValue(-1), xc.parseXgValue("-0.2"), xc.parseXgValue(2.5), xc.MAX_XG], [0, null, null, 15, null, null, null, 2.5, 15]);
    assert.deepStrictEqual([[0, 0], [0, 0.01], [1.2, 0], [1, "1"], null, [15, 15], [15.01, 1], [1], [NaN, 1], [-1, 2]].map((x) => xc.usableXg(x)), [false, true, true, false, false, true, false, false, false, false]);
    // すでに保存してある [0, 0](v108 より前の読み違いの疑い)は、引くときに使わない。何件あるかは数える
    const saved = { entries: { "2026-12-01:1:2": [0, 0], "2026-12-01:3:4": [1.1, 0.4], "2026-12-02:5:6": [0, 0], "2026-12-02:7:8": [null, 1] } };
    const lk = xc.makeXgLookup(saved);
    assert.deepStrictEqual([lk("2026-12-01T10:00:00Z", 1, 2), lk("2026-12-01", 3, 4), lk("2026-12-02", 5, 6), lk("2026-12-02", 7, 8), lk("2026-12-03", 9, 9)], [null, [1.1, 0.4], null, null, null]);
    assert.deepStrictEqual(xc.summarizeXgMap(saved), { entries: 4, usable: 1, unusable: 3, zeroPair: 2 });
    assert.deepStrictEqual(xc.summarizeXgMap(null), { entries: 0, usable: 0, unusable: 0, zeroPair: 0 });
    // まとめ取りの応答: 値が null の試合は xG なし(null)。試合統計の欄そのものが無ければ undefined(= 応答に試合統計が入っていない)
    const fxOf = (a, b) => ({ fixture: { id: 1 }, teams: { home: { id: 1 }, away: { id: 2 } }, statistics: [blk(1, a), blk(2, b)] });
    assert.deepStrictEqual([xh.xgFromFixture(fxOf(null, null)), xh.xgFromFixture(fxOf("0.9", "1.1")), xh.xgFromFixture({ fixture: { id: 1 }, teams: { home: { id: 1 }, away: { id: 2 } } })], [null, [0.9, 1.1], undefined]);
    // 通し: xG の無いリーグ・シーズンの応答が「expected_goals: null」の行つきでも、[0, 0] を残さず「いったん無かった」と残し、40試合で打ち切る(行が無い応答のときと同じ動き)
    const g = xh.groupRows(ROWS_C);
    const stN = makeStore(); const aN = makeApiC({ nullXgRow: true });
    const nN = await xh.runNightly({ upstashCmd: stN.cmd, callApiFootball: aN.api, apiBudget: budgetOk }, ROWS_C, { nowIso: NOW_ISO });
    const stP = makeStore(); const aP = makeApiC({});
    const nP = await xh.runNightly({ upstashCmd: stP.cmd, callApiFootball: aP.api, apiBudget: budgetOk }, ROWS_C, { nowIso: NOW_ISO });
    const docN = stN.read(xh.docKey(140, 2025));
    assert.deepStrictEqual([nN.summary.withXgToday, nN.summary.noXgToday, nN.summary.callsToday, nN.summary.groups.noXg, Object.values(docN.entries).filter((e) => Array.isArray(e)).length, Object.values(docN.entries).filter((e) => Number.isInteger(e) && e < 0).length], [150, 40, nP.summary.callsToday, 1, 0, 40]);
    assert.deepStrictEqual(docN, stP.read(xh.docKey(140, 2025)), "行が無い応答のときと、同じ保存の中身");
    assert.strictEqual(nN.lookup(g.get("140:2025").fixtures[0].id), null);
    // 小さすぎる値(小数2桁に丸めると 0 と 0)は「xG あり」として残さない(残すと、次の晩にまた取りに行くことになる)
    const tiny = new Set([g.get("140:2026").fixtures[0].id]);
    const apiT = async (ep, p) => (ep === "/fixtures" && p.ids ? { response: String(p.ids).split("-").map(Number).map((id) => { const r = rowById.get(id); const v = tiny.has(id) ? ["0.004", "0.003"] : xgOfC(r).map(String); return { fixture: { id }, teams: { home: { id: r.homeId }, away: { id: r.awayId } }, statistics: [blk(r.homeId, v[0]), blk(r.awayId, v[1])] }; }) } : { response: [] });
    const stT = makeStore();
    const nT = await xh.runNightly({ upstashCmd: stT.cmd, callApiFootball: apiT, apiBudget: budgetOk }, ROWS_C, { nowIso: NOW_ISO, opts: { callsPerNight: 1 } });
    const eT = stT.read(xh.docKey(140, 2026)).entries;
    assert.deepStrictEqual([nT.summary.fetchedToday, nT.summary.withXgToday, nT.summary.noXgToday, eT[[...tiny][0]], nT.summary.callsToday], [20, 19, 1, -DAY(NOW_ISO), 1]);
    // 取りに行く計画: 前向きに集めたぶんが [0, 0](使えない組)の試合は「xG あり」と数えず、取りに行く。保存してある使えない組も同じ
    const grp = g.get("39:2026");
    const fwdZero = () => [0, 0];
    const pz = xh.planGroup(grp, null, fwdZero);
    assert.deepStrictEqual([pz.withXg, pz.todo.length], [0, 50]);
    const pg = xh.planGroup(grp, null, (date) => (date === grp.fixtures[0].date ? [1.1, 0.2] : [0, 0]));
    assert.deepStrictEqual([pg.withXg, pg.todo.length], [1, 49]);
    const badDoc = { v: xh.VERSION, leagueId: 39, season: 2026, entries: { [grp.fixtures[1].id]: [0, 0], [grp.fixtures[2].id]: [1.5, 0.7] } };
    const pb = xh.planGroup(grp, badDoc, null);
    assert.deepStrictEqual([pb.withXg, pb.todo.length, pb.todo.some((f) => f.id === grp.fixtures[1].id)], [1, 49, true]);
    assert.strictEqual(xh.makeLookup(new Map([["39:2026", badDoc]])).size, 1);
    // 読めない中身の鍵は、無いものとして取り直す(痕跡を残す)
    const stU = makeStore(); await stU.cmd(["SET", xh.docKey(140, 2026), "{こわれた中身"]);
    const wU = [];
    const nU = await xh.runNightly({ upstashCmd: stU.cmd, callApiFootball: makeApiC({}).api, apiBudget: budgetOk, warn: (m) => wU.push(String(m)) }, ROWS_C, { nowIso: NOW_ISO, opts: { callsPerNight: 1 } });
    assert.deepStrictEqual([nU.summary.fetchedToday, wU], [20, ["xg_history_doc_unreadable:140:2026"]]);
  });
  await t("C5 xG を混ぜる割合(α)の採否の確認: 混ぜない場合(α=0)との差が、平均 0.0005 以上・z 1.64 以上のときだけ採用(僅差・同点では乗り換えない)", async () => {
    const mk = (n, f) => { const a = new Float64Array(n); for (let i = 0; i < n; i++) a[i] = f(i); return a; };
    const base = mk(1000, (i) => 1.0 + ((i * 37) % 11) * 0.01);
    // はっきり良い(1件ごとに 0.004 前後 小さい)
    const good = alpha => mt.alphaGuardStats(base, mk(1000, (i) => base[i] - 0.004 + ((i * 13) % 7 - 3) * 0.002), alpha);
    const g = good(0.5);
    assert.deepStrictEqual([g.passed, g.alpha, g.n, g.minGain, g.minZ], [true, 0.5, 1000, 0.0005, 1.64]); near(g.gain, 0.004, 1e-4); assert.ok(g.z > 10); assert.ok(/採用しました/.test(g.reasonJa));
    // 平均は少し良いが、ぶれが大きい(z が足りない)
    const noisy = mt.alphaGuardStats(base, mk(1000, (i) => base[i] - 0.001 + (i % 2 ? 0.05 : -0.05)), 0.3);
    assert.strictEqual(noisy.passed, false); assert.ok(noisy.z < 1.64 && noisy.gain > 0.0005); assert.ok(/α=0\(実際の得点だけ\)のまま/.test(noisy.reasonJa));
    // ぶれは小さいが、差が小さすぎる(0.0002)
    const tiny = mt.alphaGuardStats(base, mk(1000, (i) => base[i] - 0.0002 + ((i % 3) - 1) * 1e-5), 0.3);
    assert.strictEqual(tiny.passed, false); assert.ok(tiny.z > 5 && tiny.gain < 0.0005);
    // 悪い・同点・件数が足りない・材料が無い
    assert.strictEqual(mt.alphaGuardStats(base, mk(1000, (i) => base[i] + 0.003 + ((i % 3) - 1) * 1e-4), 0.7).passed, false);
    assert.deepStrictEqual([mt.alphaGuardStats(base, base, 0.3).passed, mt.alphaGuardStats(base, base, 0.3).z], [false, null]);
    assert.deepStrictEqual([mt.alphaGuardStats(base.slice(0, 29), base.slice(0, 29), 0.3).passed, mt.alphaGuardStats(base.slice(0, 29), base.slice(0, 29), 0.3).n], [false, 0]);
    assert.strictEqual(mt.alphaGuardStats(null, base, 0.3).passed, false);
    // 長さの違う並び(同じ試合を比べていない)は、確かめられない扱い(良さそうに見えても採用しない)
    const shorter = mt.alphaGuardStats(base, mk(999, (i) => base[i] - 0.004), 0.5);
    assert.deepStrictEqual([shorter.passed, shorter.n, shorter.gain], [false, 0, null]); assert.ok(/数が.*違う/.test(shorter.reasonJa));
    assert.deepStrictEqual([mt.XG_ALPHA_ADOPT_MARGIN, mt.XG_ALPHA_MIN_Z], [0.0005, 1.64]);
    // ちょうど境(差 0.0005・ぶれなしに近い)は採用
    const edge = mt.alphaGuardStats(base, mk(1000, (i) => base[i] - 0.0005 - ((i % 2) ? 1e-7 : 0)), 0.3);
    assert.strictEqual(edge.passed, true);
  });

  // ======================================================================
  console.log("\n[D] スコアの形の測定(learning/scoreShape.js)");
  await t("D1 1試合ぶんを足す: 見込みの合計は試合数に等しい(マス・総得点・得点差のどの表でも)。実際の数も試合数。使えない値は足さない", async () => {
    const acc = ss.create();
    assert.strictEqual(ss.add(acc.current, 1.6, 1.1, -0.08, 2, 1), true);
    assert.strictEqual(ss.add(acc.current, 0.9, 1.9, 0, 0, 5), true); // 5点 = 「その他」
    assert.strictEqual(ss.add(acc.current, 1.2, 1.2, 0.05, 7, 7), true);
    for (const bad of [[NaN, 1, 0, 1, 1], [1, 0, 0, 1, 1], [1, 1, 0, -1, 0], [1, 1, 0, 1.5, 0], [1, -2, 0, 0, 0]]) assert.strictEqual(ss.add(acc.current, ...bad), false);
    assert.strictEqual(ss.add(null, 1, 1, 0, 0, 0), false);
    // 分布を作れない値(期待得点が大きすぎて、どのマスの確率も 0 になる)は足さない
    assert.strictEqual(ss.add(acc.current, 1e6, 1e6, 0, 1, 1), false);
    assert.strictEqual(acc.current.n, 3);
    for (const part of ["cells", "totals", "margins"]) {
      let exp = 0, obs = 0; for (const b of acc.current[part].values()) { exp += b.exp; obs += b.obs; }
      near(exp, 3, 1e-9, part + " の見込みの合計"); assert.strictEqual(obs, 3);
    }
    assert.deepStrictEqual([acc.current.cells.get("2-1").obs, acc.current.cells.get("other").obs, acc.current.totals.get("3").obs, acc.current.totals.get("5").obs, acc.current.totals.get("6+").obs], [1, 2, 1, 1, 1]);
    assert.deepStrictEqual([acc.current.margins.get("H1").obs, acc.current.margins.get("A3+").obs, acc.current.margins.get("D").obs], [1, 1, 1]);
    // マスの見込みは、その試合の分布の確率そのもの(上限 10点で切った分を合計1に直したもの)
    const one = ss.emptyTable(); ss.add(one, 1.6, 1.1, -0.08, 0, 0);
    const g = pm.scoreGrid(1.6, 1.1, 10, -0.08); let tot = 0; for (const row of g) for (const p of row) tot += p;
    near(one.cells.get("1-1").exp, g[1][1] / tot, 1e-12); near(one.cells.get("1-1").varSum, (g[1][1] / tot) * (1 - g[1][1] / tot), 1e-12);
    let drawP = 0; for (let i = 0; i <= 10; i++) drawP += g[i][i] / tot;
    near(one.margins.get("D").exp, drawP, 1e-12);
    assert.deepStrictEqual([ss.cellKey(4, 4), ss.cellKey(5, 0), ss.cellKey(0, 5), ss.totalKey(3, 3), ss.totalKey(2, 3), ss.marginKey(3, 0), ss.marginKey(0, 2), ss.marginKey(4, 4)], ["4-4", "other", "other", "6+", "5", "H3+", "A2", "D"]);
  });
  // 分布どおりに得点が出る世界 / 1-1 が見込みより多く出る世界
  const drawScores = (n, seed0, tweak) => {
    let seed = seed0; const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    const out = [];
    for (let i = 0; i < n; i++) {
      const T = 2.4 + rnd() * 1.2, sh = 0.35 + rnd() * 0.3, lh = T * sh, la = T * (1 - sh), rho = -0.06;
      const g = pm.scoreGrid(lh, la, 10, rho); const u = rnd(); let a2 = 0, hh = 1, aa = 1;
      outer: for (let h = 0; h <= 10; h++) for (let a = 0; a <= 10; a++) { a2 += g[h][a]; if (u <= a2) { hh = h; aa = a; break outer; } }
      if (tweak && rnd() < tweak) { hh = 1; aa = 1; }
      out.push({ lh, la, rho, h: hh, a: aa });
    }
    return out;
  };
  await t("D2 分布どおりの世界では、どのマスも偶然の範囲(|z| が小さい・比が 1 の近く)。1-1 が見込みより多い世界では、1-1 と「引き分け」のずれが大きく出る", async () => {
    const fair = ss.create(); for (const m of drawScores(6000, 5)) ss.add(fair.level, m.lh, m.la, m.rho, m.h, m.a);
    const out = ss.summarize(fair, { nowIso: NOW_ISO });
    assert.deepStrictEqual([out.v, out.at, out.available, out.tables.level.n, out.tables.current.n, out.tables.shown.n], [1, NOW_ISO, true, 6000, 0, 0]);
    const big = out.tables.level.cells.filter((r) => r.expected >= 100);
    assert.ok(big.length >= 10, "見込み 100件以上のマス: " + big.length);
    assert.ok(big.every((r) => Math.abs(r.z) < 3.6 && Math.abs(r.ratio - 1) < 0.2), "偶然の範囲を超えたマス: " + JSON.stringify(big.filter((r) => Math.abs(r.z) >= 3.6)));
    assert.ok(out.tables.level.margins.every((r) => Math.abs(r.z) < 3.6));
    // 並び: マスは見込みの多い順・総得点と得点差は決まった順
    assert.deepStrictEqual(out.tables.level.cells.map((r) => r.expected), [...out.tables.level.cells.map((r) => r.expected)].sort((a, b) => b - a));
    assert.deepStrictEqual(out.tables.level.totals.map((r) => r.key), ss.TOTAL_KEYS); assert.deepStrictEqual(out.tables.level.margins.map((r) => r.key), ss.MARGIN_KEYS);
    assert.strictEqual(out.tables.level.margins.find((r) => r.key === "D").labelJa, "引き分け");
    assert.strictEqual(out.tables.level.cells[0].key, "1-1");
    // 行の中身: 実際 ÷ 見込み と、偶然のぶれ何個ぶんか
    const r11 = out.tables.level.cells.find((r) => r.key === "1-1"), b11 = fair.level.cells.get("1-1");
    near(r11.ratio, b11.obs / b11.exp, 6e-4); near(r11.z, (b11.obs - b11.exp) / Math.sqrt(b11.varSum), 6e-3); assert.strictEqual(r11.actual, b11.obs);
    // 1-1 が 4% ぶん多い世界
    const skew = ss.create(); for (const m of drawScores(6000, 5, 0.04)) ss.add(skew.level, m.lh, m.la, m.rho, m.h, m.a);
    const o2 = ss.summarize(skew, { nowIso: NOW_ISO });
    const s11 = o2.tables.level.cells.find((r) => r.key === "1-1");
    assert.ok(s11.z > 5 && s11.ratio > 1.2, "1-1 のずれ: " + JSON.stringify(s11));
    assert.ok(o2.tables.level.margins.find((r) => r.key === "D").z > 4);
    assert.deepStrictEqual([o2.largest.level[0].table, o2.largest.level[0].key], ["cells", "1-1"], "いちばん大きいずれ");
    assert.ok(o2.largest.level.length <= 3); assert.deepStrictEqual(o2.largest.current, []);
    // 見込みの小さいマスは、「いちばん大きいずれ」に入れない(件数が少なくて、たまたま大きく見えるだけのことが多い)
    assert.ok(ss.summarize(skew, { minExpected: 1e9 }).largest.level.length === 0);
    // 何も足していないときは、使えないという形
    const none = ss.summarize(ss.create(), {});
    assert.deepStrictEqual([none.available, none.tables.current, none.largest.shown], [false, { n: 0, cells: [], totals: [], margins: [] }, []]);
    assert.ok(/測るだけ/.test(none.noteJa));
  });
  await t("D3 関門の比較から、試合ごとの2つの分布を受け取る(比べた試合の数だけ呼ばれる)。受け取りを付けても、比較の結果は1ビットも変わらない。表示していた分布・いまの作り方だけの測り方", async () => {
    const sub = W.recs.slice(0, 600);
    const bases = breath.runSync(mc.prepareBasesGen(sub, RHO));
    const fit = gm.fitGoalsModel(sub, { nowIso: NOW_ISO, tBaseOf: (r) => bases.get(r).t });
    const plain = breath.runSync(mc.compareLevelGen(sub, fit.oof, bases, "final"));
    const acc = ss.create(); const seen = [], seenScores = [];
    const hooked = breath.runSync(mc.compareLevelGen(sub, fit.oof, bases, "final", { onPair: (r, cur, lvl, h, a) => { seen.push(r.fixtureId); seenScores.push([r.fixtureId, h, a]); ss.add(acc.current, cur.lh, cur.la, cur.rho, h, a); ss.add(acc.level, lvl.lh, lvl.la, lvl.rho, h, a); } }));
    assert.deepStrictEqual(hooked, plain);
    assert.strictEqual(seen.length, plain.n); assert.ok(plain.n >= 300); assert.deepStrictEqual([acc.current.n, acc.level.n], [plain.n, plain.n]);
    // 受け取る実際のスコアは「ホームの得点・アウェイの得点」の順(逆にしない)。同じ試合を2回受け取らない
    const byIdD = new Map(sub.map((r) => [r.fixtureId, r]));
    assert.strictEqual(new Set(seen).size, seen.length);
    assert.ok(seenScores.some(([, h, a]) => h !== a), "この世界には、引き分けでない試合がある");
    for (const [id, h, a] of seenScores) { const r = byIdD.get(id); assert.ok(r && h === r.actualScore.home && a === r.actualScore.away, `${id}: 受け取ったスコア ${h}-${a}・記録 ${r && r.actualScore.home}-${r && r.actualScore.away}`); }
    // 受け取った分布は、比較に使ったものと同じ: いまの作り方 = いまの ρ で解き直した整合版 / 水準を合わせた分布 = 勝敗確率と総得点から解いたもの
    const r0 = sub.find((r) => r.fixtureId === seen[0]); const b0 = bases.get(r0);
    const chk = ss.emptyTable(); ss.add(chk, b0.lh, b0.la, b0.rho, r0.actualScore.home, r0.actualScore.away);
    const one = ss.create(); breath.runSync(mc.compareLevelGen([r0], fit.oof, bases, "final", { onPair: (r, cur, lvl, h, a) => { ss.add(one.current, cur.lh, cur.la, cur.rho, h, a); ss.add(one.level, lvl.lh, lvl.la, lvl.rho, h, a); } }));
    near(one.current.cells.get("1-1").exp, chk.cells.get("1-1").exp, 1e-12);
    const sol = mc.solveShareAndRho(b0.pH, b0.pA, fit.oof.get(String(r0.fixtureId)));
    const chk2 = ss.emptyTable(); ss.add(chk2, sol.homeLambda, sol.awayLambda, sol.rho, r0.actualScore.home, r0.actualScore.away);
    near(one.level.cells.get("1-1").exp, chk2.cells.get("1-1").exp, 1e-12);
    // 判定(decideTodayGen)に渡しても同じように受け取れる
    const acc2 = ss.create();
    const dec = breath.runSync(mc.decideTodayGen(sub, { prevModel: { display: "final" }, goals: fit, bases, hooks: { onPair: (r, cur, lvl, h, a) => ss.add(acc2.level, lvl.lh, lvl.la, lvl.rho, h, a) } }));
    assert.deepStrictEqual(dec, breath.runSync(mc.decideTodayGen(sub, { prevModel: { display: "final" }, goals: fit, bases })));
    assert.strictEqual(acc2.level.n, plain.n);
    // 総得点の水準は、合わせた分布のほうが実際に近い(総得点 2点以下の見込みが多すぎた → 直る)
    const o = ss.summarize(acc, {});
    const low = (tb) => tb.totals.filter((r) => ["0", "1", "2"].includes(r.key)).reduce((s, r) => s + r.expected, 0), act = o.tables.level.totals.filter((r) => ["0", "1", "2"].includes(r.key)).reduce((s, r) => s + r.actual, 0);
    assert.ok(Math.abs(low(o.tables.level) - act) < Math.abs(low(o.tables.current) - act) / 2, `2点以下: いまの作り方 ${low(o.tables.current)}・合わせた分布 ${low(o.tables.level)}・実際 ${act}`);
    // いまの作り方だけを測る(総得点のモデルが採用されていない晩)。途中で止められる
    const acc3 = ss.create();
    const y = countYields(ss.addCurrentGen(acc3, sub, bases, (r, b) => mc.currentParamsOf(r, b, "final")));
    assert.strictEqual(acc3.current.n, 600); assert.ok(y.n >= 4);
    // 実際に起きた数は、ホームの得点-アウェイの得点 の向きで数える(逆にしない)
    const countOf = (h, a) => sub.filter((r) => r.actualScore.home === h && r.actualScore.away === a).length;
    assert.ok(countOf(2, 0) !== countOf(0, 2) && countOf(1, 0) !== countOf(0, 1), "この世界では、向きで数が違うはず");
    assert.deepStrictEqual([acc3.current.cells.get("2-0").obs, acc3.current.cells.get("0-2").obs, acc3.current.cells.get("1-0").obs, acc3.current.cells.get("0-1").obs], [countOf(2, 0), countOf(0, 2), countOf(1, 0), countOf(0, 1)]);
    assert.strictEqual(acc3.current.margins.get("H1").obs, sub.filter((r) => r.actualScore.home - r.actualScore.away === 1).length);
    const acc3l = ss.create(); breath.runSync(ss.addCurrentGen(acc3l, sub, bases, (r, b) => mc.currentParamsOf(r, b, "lambda")));
    assert.ok(Math.abs(acc3l.current.cells.get("1-1").exp - acc3.current.cells.get("1-1").exp) > 0.5, "λ版と整合版は、違う分布");
    assert.strictEqual(breath.runSync(ss.addCurrentGen(ss.create(), sub, null, () => null)).current.n, 0);
    // スコアが「数」でない記録(null・数の文字)は数えない(Number(null) = 0 を「0-0 で終わった」と数えない)
    const nullScore = sub.slice(0, 5).map((r) => ({ ...r, actualScore: { home: null, away: null } })), strScore = sub.slice(5, 8).map((r) => ({ ...r, actualScore: { home: "1", away: "0" } }));
    const basesN = new Map([...nullScore, ...strScore].map((r, i) => [r, bases.get(sub[i])]));
    const accN = ss.create(); breath.runSync(ss.addCurrentGen(accN, [...nullScore, ...strScore], basesN, (r, b) => mc.currentParamsOf(r, b, "final")));
    assert.strictEqual(accN.current.n, 0, "スコアが数でない記録を数えた");
    const accN2 = ss.create(); breath.runSync(ss.addShownGen(accN2, [...nullScore, ...strScore].map((r) => ({ ...r, content: { v: 2, sp: { lh: 1.4, la: 1.1, rho: 0 } } }))));
    assert.strictEqual(accN2.shown.n, 0, "スコアが数でない記録を数えた(表示していた分布)");
    // 表示していた分布(v107 以降の記録 = 分布の中身 content.sp が残っている記録)だけを測る。v106 までの記録(中身が残っていない)・結果の無い記録は数えない
    const v2 = sub.slice(0, 50).map((r, i) => ({ ...r, content: { v: 2, sp: { lh: 1.5 + i * 0.01, la: 1.2, rho: -0.05 } } }));
    const v1 = sub.slice(50, 80).map((r) => ({ ...r, content: { v: 1, raw: r.content.raw, fin: r.content.fin, shown: r.content.shown } }));
    const v1sp = sub.slice(80, 90).map((r) => ({ ...r, content: { v: 1, sp: { lh: 1.4, la: 1.1, rho: 0 } } })); // 古い形なのに中身がある(ありえない形)→ 数えない
    const acc4 = ss.create(); breath.runSync(ss.addShownGen(acc4, [...v2, ...v1, ...v1sp, { content: { v: 2, sp: { lh: 1, la: 1, rho: 0 } } }, { actualScore: { home: 1, away: 0 }, content: { v: 2 } }]));
    assert.strictEqual(acc4.shown.n, 50);
    // 実際に起きた数は「ホームの得点-アウェイの得点」の向きで数える(逆にしない)
    const cnt4 = (h, a) => v2.filter((r) => r.actualScore.home === h && r.actualScore.away === a).length;
    const pairs4 = [[1, 0], [0, 1], [2, 1], [1, 2], [2, 0], [0, 2], [3, 1], [1, 3]];
    assert.ok(pairs4.some(([h, a]) => cnt4(h, a) !== cnt4(a, h)), "この 50試合では、向きで数が違うはず");
    assert.deepStrictEqual(pairs4.map(([h, a]) => (acc4.shown.cells.get(`${h}-${a}`) || { obs: 0 }).obs), pairs4.map(([h, a]) => cnt4(h, a)));
    const chk4 = ss.emptyTable(); ss.add(chk4, 1.5, 1.2, -0.05, v2[0].actualScore.home, v2[0].actualScore.away);
    const one4 = ss.create(); breath.runSync(ss.addShownGen(one4, [v2[0]])); near(one4.shown.cells.get("1-0").exp, chk4.cells.get("1-0").exp, 1e-12);
  });

  // ======================================================================
  console.log("\n[E] 毎日の学習を通しで(止めた晩は v107 と同じ動き・古い記録が学習に入る・読めない夜・回収・成長ログ)");
  const { runDailyLearning, mergeGrowthLogs } = require(L("dailyJob.js"));
  const hbE = require(L("historicalBackfill.js"));
  const clubEloE = require(L("clubElo.js"));
  const NIGHT = new Date("2027-01-10T03:00:00.000Z");
  const MAIN_W = { ...pm.EXTENDED_DEFAULT_WEIGHTS, homeBase: 1.25, awayBase: 1.11, sensitivity: 0.02, standingsSensitivity: 0.06, rho: 0.07, marketBlend: 0.9, drawBand: 0.03, version: 41, updatedAt: "2027-01-09T00:00:00.000Z" };
  const oddsBooks = (fid) => Array.from({ length: 3 }, (_, b) => ({ id: b + 1, name: "Book" + b, bets: [
    { id: 1, name: "Match Winner", values: [{ value: "Home", odd: String(1.9 + b * 0.05) }, { value: "Draw", odd: "3.50" }, { value: "Away", odd: String(4.0 - b * 0.1) }] },
    { id: 5, name: "Goals Over/Under", values: [{ value: "Over 2.5", odd: fid % 4 === 0 ? "1.70" : "2.05" }, { value: "Under 2.5", odd: fid % 4 === 0 ? "2.15" : "1.78" }] },
  ] }));
  /** 学習1晩ぶんを走らせる(材料: この世界の答え合わせ済みの記録 1,500件・重み・前の晩の試合内容モデル。試合の半分はオッズあり・半分はオッズなし) */
  async function runNight(over) {
    const o = over || {};
    const st = o.store || makeStore();
    if (!o.store) {
      st.data.set("learn:ownpred:recent", (o.records || W.recs).map((r) => JSON.stringify(r)));
      // 答え合わせ済みの件数(重みの学習 ④ は、この数が 10 以上の晩だけ走る)
      st.data.set("learn:ownpred:resolved", String((o.records || W.recs).length)); st.data.set("learn:ownpred:correct", String((o.records || W.recs).filter((r) => r.correct).length));
      st.data.set("learn:weights", JSON.stringify(o.weights || MAIN_W));
      st.data.set(mc.MODEL_KEY, JSON.stringify({ version: 1, display: "final", fittedAt: "2027-01-09T03:00:00.000Z" }));
      await st.setJSON(clubEloE.DAILY_KEY, { date: (o.now || NIGHT).toISOString().slice(0, 10), list: [["Test Club", "ENG", 1500]] });
      await st.setJSON(clubEloE.HIST_KEY, { builtAt: (o.now || NIGHT).toISOString(), byTeamId: { 1: [[0, 1500]] } });
      if (o.experienceRows) st.data.set(ea.LIST_KEY, o.experienceRows.map((x) => JSON.stringify(x)));
      for (const r of o.ownKeys || []) st.data.set(`learn:ownpred:${r.fixtureId}`, JSON.stringify(r));
      for (const [k, v] of Object.entries(o.seed || {})) st.data.set(k, JSON.stringify(v));
      if (typeof o.prepare === "function") await o.prepare(st); // 過去試合の材料を入れておく など
    }
    for (const k of o.failGet || []) st.hooks.failGet.add(k);
    for (const k of o.failLrange || []) st.hooks.failLrange.add(k);
    st.log.length = 0;
    const at = o.now || NIGHT;
    const ids = new Map(); let nextId = 1000;
    const idOf = (name) => { if (!ids.has(name)) ids.set(name, nextId++); return ids.get(name); };
    const calls = [];
    const lastList = (teamId) => Array.from({ length: 10 }, (_, i) => ({
      fixture: { id: teamId * 100 + i, date: new Date(at.getTime() - (i * 4 + 3) * 86400000).toISOString(), status: { short: "FT" } },
      league: { id: 39, name: "Premier League", country: "England", season: 2026, round: "Regular Season - " + (18 - i) },
      teams: { home: { id: teamId, name: "T" + teamId }, away: { id: 9000 + i, name: "Opp" + i } }, goals: { home: (teamId + i) % 3, away: (teamId * 7 + i) % 2 },
    }));
    const api = async (ep, p) => {
      calls.push({ ep, p: { ...(p || {}) } });
      if (typeof o.apiExtra === "function") { const x = o.apiExtra(ep, p || {}); if (x !== undefined) return x; }
      if (ep === "/fixtures" && p.team && p.last) return { response: lastList(Number(p.team)) };
      if (ep === "/fixtures" && p.team && p.next) {
        return { response: [{
          fixture: { id: 800000 + Number(p.team), date: new Date(at.getTime() + 30 * 3600000).toISOString(), status: { short: "NS" } },
          league: { id: 39, name: "Premier League", country: "England", season: 2026, round: "Regular Season - 19" },
          teams: { home: { id: Number(p.team), name: "T" + p.team }, away: { id: 4242, name: "RivalFC" } }, goals: { home: null, away: null },
        }] };
      }
      if (ep === "/standings") {
        const rowsSt = [...Array.from({ length: 400 }, (_, i) => 1000 + i), 4242].map((tid, i) => ({ rank: i + 1, team: { id: tid }, points: 34 - (i % 23), all: { played: 18, goals: { for: 20 + (i % 9), against: 15 + (i % 7) } } }));
        return { response: Number(p.league) === 39 ? [{ league: { id: 39, standings: [rowsSt] } }] : [] };
      }
      if (ep === "/odds") { const fid = Number(p.fixture); return fid % 2 === 0 ? { response: [{ bookmakers: oddsBooks(fid) }] } : { response: [] }; }
      return { response: [] };
    };
    let result;
    const envs = [["EXPERIENCE_ARCHIVE", o.expOff ? "off" : undefined], ["INTRO_PROCEDURE", o.introOff ? "off" : undefined], ["XG_BACKFILL", o.xgOff ? "off" : undefined], ...Object.entries(o.env || {})];
    const run = async () => {
      try {
        result = await runDailyLearning({ callApiFootball: api, resolveTeamId: async (name) => idOf(name),
          upstashEnabled: true, upstashCmd: st.cmd, upstashGetJSON: st.getJSON, upstashSetJSON: st.setJSON, now: () => at });
      } finally { hbE.setActivatedLeagues([]); }
    };
    await envs.reduce((inner, [k, v]) => () => withEnv(k, v, inner), run)();
    const preds = [...st.data.keys()].filter((k) => /^learn:ownpred:\d+$/.test(k)).map((k) => st.read(k)).filter((r) => r && r.loggedAt === at.toISOString()).sort((a, b) => a.fixtureId - b.fixtureId);
    return { st, result, preds, calls, growth: st.read("learn:growthlog:latest") };
  }
  /** 自前Elo の差が、実際の勝敗と結びついている記録(その重みは 0)。ほかの欄は W と同じ。
   *   結びつきの強さ(勝った側へ ±0.2 + ばらつき)は、「新しい材料を1つ足す」と「勾配降下法」の両方が関門を通り、
   *   1つだけ動かす候補のほうが、検証での改善が大きくなる強さにしてある(全部を一度に動かす候補は、ほかの重みも動かすぶん、検証では少し損をする)。 */
  function recordsWithOwnElo() {
    let seed = 99; const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    return W.recs.map((r) => ({ ...r, features: { ...r.features, ownEloDiff: Math.round(((r.actualWinner === "home" ? 0.2 : r.actualWinner === "away" ? -0.2 : 0) + (rnd() - 0.5) * 1.2) * 1000) / 1000 }, supplied: { ...r.supplied, ownEloDiff: true } }));
  }
  const SAME_1X2 = ["predictedWinner", "finalProbs", "rawFinalProbs", "probCalibration", "tier", "homeLambda", "awayLambda", "features", "supplied", "weightsSnapshot", "odds", "marketImplied", "marketEdgePt", "blendUsed", "factorImportance", "missingFeatures", "challenger", "official", "learnedCompetition"];
  const expKeys = (st) => st.log.filter((x) => typeof x[1] === "string" && x[1].startsWith("learn:exp:"));
  let N1 = null, N0 = null;
  let ADOPTED_NIGHT = null; // E6 の「重みが動いた晩」(H の訳の確認でも使う)
  await t("E0 (準備)同じ材料で2晩ぶん: v108 のまま / 3つとも止めた設定(EXPERIENCE_ARCHIVE・INTRO_PROCEDURE・XG_BACKFILL = off)", async () => {
    const t0 = Date.now();
    N1 = await runNight({});
    N0 = await runNight({ expOff: true, introOff: true, xgOff: true });
    assert.strictEqual(N1.result.ok, true, JSON.stringify(N1.result).slice(0, 300)); assert.strictEqual(N0.result.ok, true);
    assert.ok(N1.preds.length >= 10 && N1.preds.length === N0.preds.length, "予想の数: " + N1.preds.length + " / " + N0.preds.length);
    console.log(`     (2晩ぶん ${Date.now() - t0}ms・予想 ${N1.preds.length}件)`);
  });
  await t("E1 止めた晩は v107 と同じ動き: 長い記憶の鍵に1回も触らない・重みの交差検証の手続きは3つのまま。長い記憶が空の最初の晩は、動かしていても、その晩の予想(勝敗・確率・試合内容・予想スコア)は全件同じ", async () => {
    assert.strictEqual(expKeys(N0.st).length, 0, "止めた晩に長い記憶に触った: " + JSON.stringify(expKeys(N0.st).slice(0, 3)));
    assert.strictEqual(N0.st.count("SCAN"), 0);
    assert.deepStrictEqual([N0.growth.experience.enabled, N0.growth.experience.ok], [false, false]); assert.ok(/EXPERIENCE_ARCHIVE=off/.test(N0.growth.experience.reasonJa));
    assert.deepStrictEqual(N0.growth.weightGate.procedures.map((p) => p.name), ["grid_search_v1", "gradient_descent_v2", "ablation"]);
    assert.deepStrictEqual(N1.growth.weightGate.procedures.map((p) => p.name), ["grid_search_v1", "gradient_descent_v2", "ablation", "introduce_one"]);
    assert.strictEqual(N1.growth.weightGate.procedures[3].labelJa, "新しい材料を1つ足す");
    // 先に並んでいる3つの手続きの検証の数字は、4つめを足しても変わらない
    assert.deepStrictEqual(N1.growth.weightGate.procedures.slice(0, 3), N0.growth.weightGate.procedures);
    assert.deepStrictEqual(N1.preds.map((r) => r.fixtureId), N0.preds.map((r) => r.fixtureId));
    N1.preds.forEach((a, i) => { const b = N0.preds[i]; for (const k of [...SAME_1X2, "content", "predictedScoreline", "oddsTotals", "noOdds"]) assert.deepStrictEqual(a[k], b[k], `${a.fixtureId} の ${k} が違う`); });
    // 総得点のモデル・表示の判定も同じ(古い記録が1件も無い晩)
    const strip = (g) => { const x = { ...g }; delete x.recordsFromList; delete x.recordsFromExperience; return x; };
    assert.deepStrictEqual(strip(N1.growth.goalsModel), strip(N0.growth.goalsModel));
    assert.deepStrictEqual(N1.st.read(gm.MODEL_KEY), N0.st.read(gm.MODEL_KEY)); assert.deepStrictEqual(N1.st.read(mc.MODEL_KEY), N0.st.read(mc.MODEL_KEY));
    assert.deepStrictEqual([N0.growth.goalsModel.recordsFromList, N0.growth.goalsModel.recordsFromExperience], [1500, 0]);
    // スコアの形の測定は、止めた晩も同じ(長い記憶とは別のもの)
    assert.deepStrictEqual(N1.growth.scoreShape.tables, N0.growth.scoreShape.tables);
    // xG の過去ぶん: この世界は過去試合の材料が空なので、どちらの晩も呼ばれない
    assert.deepStrictEqual([N1.growth.xgHistory, N0.growth.xgHistory], [null, null]);
  });
  await t("E2 最初の晩: 一覧の答え合わせ済みの記録が、全部 長い記憶に入る(行は、記録を小さくしたもの)。成長ログに件数・月ごとの内訳・回収の進みが出る", async () => {
    const rows = N1.st.rows(ea.LIST_KEY), e = N1.growth.experience;
    assert.strictEqual(rows.length, 1500); assert.deepStrictEqual(rows[7], ea.compactOf(W.recs[7])); assert.deepStrictEqual(rows.map((x) => x.f), W.recs.map((r) => r.fixtureId));
    assert.deepStrictEqual([e.enabled, e.ok, e.appendedToday, e.recoveredToday, e.total, e.withScore, e.listLength, e.olderForLearning, e.olderNoOdds, e.readFailed], [true, true, 1500, 0, 1500, 1500, 1500, 0, 0, false]);
    assert.deepStrictEqual(Object.keys(e.byMonth), ["2026-09", "2026-10", "2026-11", "2026-12", "2027-01"]);
    assert.deepStrictEqual([e.recovery.done, e.recovery.scanDone, e.recovery.recovered, e.recovery.pending], [true, true, 0, 0]);
    assert.strictEqual(N1.st.read(ea.STATE_KEY).done, true);
    assert.deepStrictEqual([N1.growth.goalsModel.recordsFromList, N1.growth.goalsModel.recordsFromExperience, N1.growth.noOddsWeights.recordsFromExperience], [1500, 0, 0]);
    // 保存先の命令の数(長い記憶のぶん): 読む 1回(空)+ 足す 15回(100行ずつ)+ 状態の読み書き 2回 + 鍵の一覧 1回(回収するものは無かった)= 19回
    assert.deepStrictEqual([N1.st.count("LRANGE", ea.LIST_KEY), N1.st.count("RPUSH", ea.LIST_KEY), N1.st.count("GET", ea.STATE_KEY), N1.st.count("SET", ea.STATE_KEY), N1.st.count("SCAN")], [1, 15, 1, 1, 1]);
    assert.strictEqual(e.commands, 19);
    assert.ok(!(N1.result.errors || []).some((x) => /experience|score_shape|xg_history/.test(x)), JSON.stringify(N1.result.errors));
  });
  let N3 = null;
  await t("E3 古い記録が学習に入る: 長い記憶に、一覧から外れた 600件があると、総得点のモデル・表示の関門・スコアの形・オッズ無しの判定が、一覧の 1,500件に加えて使う。勝敗の予想は1ビットも変わらない", async () => {
    N3 = await runNight({ experienceRows: OLD.recs.map((r) => ea.compactOf(r)) });
    assert.strictEqual(N3.result.ok, true);
    const g = N3.growth;
    assert.deepStrictEqual([g.experience.olderForLearning, g.experience.olderNoOdds, g.experience.appendedToday, g.experience.total], [600, 120, 1500, 2100]);
    assert.deepStrictEqual([g.goalsModel.recordsFromList, g.goalsModel.recordsFromExperience, g.goalsModel.basesBuilt, g.goalsModel.records], [1500, 600, 2100, 2100]);
    assert.strictEqual(N1.growth.goalsModel.records, 1500);
    assert.ok(g.goalsModel.level.compare.n > N1.growth.goalsModel.level.compare.n + 300, `関門で比べた試合: ${g.goalsModel.level.compare.n} / ${N1.growth.goalsModel.level.compare.n}`);
    assert.strictEqual(g.scoreShape.tables.level.n, g.goalsModel.level.compare.n); assert.strictEqual(g.scoreShape.tables.current.n, g.goalsModel.level.compare.n);
    assert.strictEqual(g.scoreShape.tables.shown.n, 2100, "表示していた分布の中身が残っている記録(古い記録も)");
    // 総得点のモデルは、2,100件ぶんで学んだもの(= 古い記録を戻したものと一覧をつないで、同じ関数で学んだ結果と同じ)
    const union = ea.olderRecordsOf(OLD.recs.map((r) => ea.compactOf(r)), W.recs).concat(W.recs);
    const bases = breath.runSync(mc.prepareBasesGen(union, (lg) => pm.effectiveWeightsFor(MAIN_W, lg).rho));
    const fit = gm.fitGoalsModel(union, { nowIso: NIGHT.toISOString(), prevModel: null, tBaseOf: (r) => (bases.get(r) ? bases.get(r).t : null) });
    assert.deepStrictEqual(N3.st.read(gm.MODEL_KEY), fit.model);
    // オッズ無しの判定: 比べた試合 = 一覧の 300件 + 古い記録の 120件
    assert.strictEqual(g.noOddsWeights.recordsFromExperience, 120);
    // 勝敗の予想は、長い記憶が空の晩と全件同じ。試合内容は、総得点のモデルが変わったぶんだけ変わる
    assert.deepStrictEqual(N3.preds.map((r) => r.fixtureId), N1.preds.map((r) => r.fixtureId));
    N3.preds.forEach((a, i) => { const b = N1.preds[i]; for (const k of SAME_1X2) assert.deepStrictEqual(a[k], b[k], `${a.fixtureId} の ${k} が違う`); assert.deepStrictEqual(a.content.raw, b.content.raw); assert.deepStrictEqual(a.content.fin, b.content.fin); });
    assert.ok(N3.preds.some((a, i) => a.content.lvl.t !== N1.preds[i].content.lvl.t), "総得点の見込みが、学習に使った記録の数で変わっていない");
    // オッズ無しの判定(前の晩までの候補がある晩): 比べる試合 = 一覧のオッズ無し 300件 + 古い記録のオッズ無し 120件。長い記憶を止めた晩は 300件
    const noState = { v: 1, evaluatedAt: "2027-01-09T03:00:00.000Z", adopted: false, since: null, weights: { homeBase: 1.5, awayBase: 1.2, sensitivity: 0.3, standingsSensitivity: 0.4, rho: -0.03 }, weightsFrom: "2027-01-08T03:00:00.000Z", history: [] };
    const withOld = await runNight({ experienceRows: OLD.recs.map((r) => ea.compactOf(r)), seed: { [now.STATE_KEY]: noState } });
    const withoutOld = await runNight({ experienceRows: OLD.recs.map((r) => ea.compactOf(r)), seed: { [now.STATE_KEY]: noState }, expOff: true });
    assert.deepStrictEqual([withOld.st.read(now.STATE_KEY).gate.n, withoutOld.st.read(now.STATE_KEY).gate.n], [420, 300]);
    assert.deepStrictEqual([withOld.growth.noOddsWeights.recordsFromExperience, withoutOld.growth.noOddsWeights.recordsFromExperience], [120, 0]);
    // 長い記憶には、一覧の 1,500件が足されて 2,100件になる(古い 600件は、そのまま)
    assert.deepStrictEqual([N3.st.rows(ea.LIST_KEY).length, new Set(N3.st.rows(ea.LIST_KEY).map((x) => x.f)).size], [2100, 2100]);
  });
  await t("E4 長い記憶を読めない晩: 学習は止めない。その晩は直近の一覧だけで学習し(v107 と同じ)、長い記憶には足さない(重複を作らない)。理由が成長ログに残る", async () => {
    const n = await runNight({ experienceRows: OLD.recs.map((r) => ea.compactOf(r)), failLrange: [ea.LIST_KEY] });
    assert.strictEqual(n.result.ok, true);
    const e = n.growth.experience;
    assert.deepStrictEqual([e.enabled, e.ok, e.readFailed, e.appendedToday], [true, false, true, 0]); assert.ok(/読み出せません/.test(e.reasonJa));
    assert.deepStrictEqual([n.st.count("RPUSH", ea.LIST_KEY), n.st.count("SCAN"), n.st.rows(ea.LIST_KEY).length], [0, 0, 600]);
    assert.deepStrictEqual([n.growth.goalsModel.recordsFromList, n.growth.goalsModel.recordsFromExperience], [1500, 0]);
    assert.deepStrictEqual(n.st.read(gm.MODEL_KEY), N1.st.read(gm.MODEL_KEY), "直近の一覧だけで学んだモデル");
    n.preds.forEach((a, i) => { for (const k of [...SAME_1X2, "content", "predictedScoreline"]) assert.deepStrictEqual(a[k], N1.preds[i][k], `${a.fixtureId} の ${k} が違う`); });
    assert.ok((n.growth.warnings.items || []).some((w) => /experience_read_failed/.test(JSON.stringify(w))), "痕跡が残っていない: " + JSON.stringify(n.growth.warnings).slice(0, 200));
    // 一覧そのものを読めない晩: 長い記憶は読まない・足さない(これまでどおり、総得点の学習も見送り)
    const n2 = await runNight({ experienceRows: OLD.recs.map((r) => ea.compactOf(r)), failLrange: ["learn:ownpred:recent"] });
    assert.strictEqual(n2.result.ok, true);
    assert.deepStrictEqual([n2.growth.experience.ok, n2.growth.experience.readFailed, n2.st.count("LRANGE", ea.LIST_KEY), n2.st.count("RPUSH", ea.LIST_KEY)], [false, true, 0, 0]);
    assert.strictEqual(n2.growth.goalsModel.fitted, false);
  });
  await t("E5 古い記録の回収(通し): 個別の記録の鍵に残っている、一覧から外れた答え合わせ済みの記録を見つけて足し、その晩の学習から使う。v105 の特徴量は、一覧の記録と同じように補う。次の晩は探さない", async () => {
    const own = OLD.recs.slice(0, 40);
    const featMap = { map: { [own[0].fixtureId]: [0.25, -0.1, 0, 1, 0, 0.3] } }; // [自前Eloの差, 休養日数の差, 欧州カップ戦, 終盤の争い, ダービー, 順位・勝点(定義を直した値)]
    const n = await runNight({ ownKeys: own, seed: { [cf.CTX_FEAT_KEY]: featMap } });
    assert.strictEqual(n.result.ok, true);
    const e = n.growth.experience;
    assert.deepStrictEqual([e.appendedToday, e.recoveredToday, e.total, e.olderForLearning, e.recovery.done, e.recovery.recovered], [1500, 40, 1540, 40, true, 40]);
    assert.deepStrictEqual([n.growth.goalsModel.recordsFromExperience, n.growth.goalsModel.records], [40, 1540]);
    const rows = n.st.rows(ea.LIST_KEY);
    assert.strictEqual(rows.length, 1540); assert.deepStrictEqual(rows.slice(1500).map((x) => x.f).sort((a, b) => a - b), own.map((r) => r.fixtureId));
    const r0 = rows.find((x) => x.f === own[0].fixtureId), iElo = ea.FEATURE_ORDER.indexOf("ownEloDiff"), iStk = ea.FEATURE_ORDER.indexOf("stakesDiff");
    assert.deepStrictEqual([r0.ft[iElo], r0.ft[iStk]], [0.25, 1]); assert.ok(Array.isArray(r0.en) && r0.en.includes(iElo), "補った印: " + JSON.stringify(r0.en));
    assert.strictEqual(rows.find((x) => x.f === own[1].fixtureId).en, undefined, "学習の材料に無い試合は、補わない");
    // 今夜立てた予想(答え合わせ前)は、回収の対象にしない
    assert.ok(n.preds.length > 0 && n.preds.every((p) => !rows.some((x) => x.f === p.fixtureId)));
    assert.ok(e.recovery.skipped.unresolved >= 0);
    // 次の晩: 回収は終わっているので探さない。長い記憶は増えない(新しい答え合わせが無い)
    const n2 = await runNight({ store: n.st, now: new Date(NIGHT.getTime() + 86400000) });
    assert.strictEqual(n2.result.ok, true);
    assert.deepStrictEqual([n2.st.count("SCAN"), n2.growth.experience.appendedToday, n2.growth.experience.recoveredToday, n2.growth.experience.total, n2.growth.experience.olderForLearning], [0, 0, 0, 1540, 40]);
    assert.deepStrictEqual([n2.st.count("LRANGE", ea.LIST_KEY), n2.st.count("RPUSH", ea.LIST_KEY), n2.st.count("SET", ea.STATE_KEY)], [4, 0, 0]); // 1,540行 = 400行ずつ4回
  });
  await t("E6 新しい材料を1つ足す(通し): 重み 0 の材料に本当の効きがある記録では、交差検証で「新しい材料を1つ足す」が関門を通り、重みが動く。INTRO_PROCEDURE=off の晩は、その手続きを試さない", async () => {
    const recs = recordsWithOwnElo();
    const on = await runNight({ records: recs });
    ADOPTED_NIGHT = on;
    const pr = on.growth.weightGate.procedures.find((p) => p.name === "introduce_one"), gd = on.growth.weightGate.procedures.find((p) => p.name === "gradient_descent_v2");
    assert.ok(pr, "手続きが無い"); assert.deepStrictEqual([pr.passed, pr.foldsWithCandidate], [true, 5]); assert.ok(pr.pooledGain > 0.01 && pr.z > 3, JSON.stringify(pr).slice(0, 300));
    // この世界では、勾配降下法も関門を通る。検証での改善がいちばん大きい手続き(= 1つだけ動かす候補)が採用される
    assert.ok(gd && gd.passed === true && pr.pooledGain > gd.pooledGain, `改善: 1つ足す ${pr.pooledGain}・勾配降下法 ${gd && gd.pooledGain}`);
    assert.strictEqual(on.growth.weightGate.shownProcedure, "introduce_one");
    const saved = on.st.read("learn:weights");
    assert.ok(saved.ownEloSensitivity > 0.05, "重みが動いていない: " + saved.ownEloSensitivity); assert.strictEqual(saved.version, 42);
    // 採用の記録には、どの材料を足したかが残る(introduce_<材料>)。動いた重みは、その材料の重みだけ
    const hist = on.st.rows("learn:weights:history").filter((h) => h.adopted);
    assert.deepStrictEqual(hist.map((h) => h.method), ["introduce_ownEloDiff"]);
    const changed = Object.keys(saved).filter((k) => typeof saved[k] === "number" && k !== "version" && saved[k] !== MAIN_W[k]);
    assert.deepStrictEqual(changed, ["ownEloSensitivity"]);
    assert.strictEqual(pm.describeWeightsHistoryEntry(hist[0]).methodLabelJa, "新しい材料を1つ足す");
    // その晩の予想は、学習の前に立てているので変わらない(動いた重みは、次の晩の予想から効く)
    assert.ok(on.preds.every((p) => p.weightsVersion === 41 && p.weightsSnapshot.ownEloSensitivity === 0));
    const off = await runNight({ records: recs, introOff: true });
    assert.strictEqual(off.growth.weightGate.procedures.find((p) => p.name === "introduce_one"), undefined);
  });
  await t("E7 同じ日の2回めの学習と成長ログを足すとき: 長い記憶は読めた回・スコアの形は測れた回・xG の過去ぶんは走った回の記録を残し、件数は足す", async () => {
    const prev = { date: "2027-01-10", ranAt: "2027-01-10T03:00:00.000Z",
      experience: { enabled: true, ok: true, total: 2100, appendedToday: 60, recoveredToday: 500 }, scoreShape: { available: true, tables: { level: { n: 900 } } },
      xgHistory: { ran: true, mode: "batch", callsToday: 300, fetchedToday: 6000, withXgToday: 5000, noXgToday: 1000, missingInResponse: 3, recheckedToday: 40, recheckFoundToday: 2, gaveUpToday: 1, coverage: { pct: 14 } } };
    const cur = { date: "2027-01-10", ranAt: "2027-01-10T07:00:00.000Z",
      experience: { enabled: true, ok: false, readFailed: true, appendedToday: 0, recoveredToday: 0 }, scoreShape: { available: false, tables: {} },
      xgHistory: { ran: false, callsToday: 0, fetchedToday: 0, withXgToday: 0, noXgToday: 0 } };
    const m = mergeGrowthLogs(prev, cur);
    assert.deepStrictEqual([m.experience.ok, m.experience.total, m.experience.appendedToday, m.experience.recoveredToday], [true, 2100, 60, 500]);
    assert.deepStrictEqual([m.scoreShape.available, m.scoreShape.tables.level.n], [true, 900]);
    assert.deepStrictEqual([m.xgHistory.ran, m.xgHistory.mode, m.xgHistory.callsToday, m.xgHistory.fetchedToday, m.xgHistory.coverage.pct], [true, "batch", 300, 6000, 14]);
    // 2回めも読めた・走ったときは、2回めの記録(件数は足す)
    const cur2 = { ...cur, experience: { enabled: true, ok: true, total: 2110, appendedToday: 10, recoveredToday: 0 }, scoreShape: { available: true, tables: { level: { n: 905 } } }, xgHistory: { ran: true, mode: "batch", callsToday: 5, fetchedToday: 100, withXgToday: 90, noXgToday: 10, missingInResponse: 1, recheckedToday: 20, recheckFoundToday: 1, gaveUpToday: 2, coverage: { pct: 15 } } };
    const m2 = mergeGrowthLogs(prev, cur2);
    assert.deepStrictEqual([m2.experience.total, m2.experience.appendedToday, m2.experience.recoveredToday, m2.scoreShape.tables.level.n], [2110, 70, 500, 905]);
    assert.deepStrictEqual([m2.xgHistory.callsToday, m2.xgHistory.fetchedToday, m2.xgHistory.withXgToday, m2.xgHistory.noXgToday, m2.xgHistory.coverage.pct], [305, 6100, 5090, 1010, 15]);
    assert.deepStrictEqual([m2.xgHistory.missingInResponse, m2.xgHistory.recheckedToday, m2.xgHistory.recheckFoundToday, m2.xgHistory.gaveUpToday], [4, 60, 3, 3], "今夜の件数は、どれも足す");
    assert.deepStrictEqual([m.xgHistory.missingInResponse, m.xgHistory.recheckedToday, m.xgHistory.gaveUpToday], [3, 40, 1]);
    // どちらにも無ければ null
    const m3 = mergeGrowthLogs({ date: "2027-01-10", ranAt: "x" }, { date: "2027-01-10", ranAt: "y" });
    assert.deepStrictEqual([m3.experience, m3.scoreShape, m3.xgHistory], [null, null, null]);
  });
  await t("E8 総得点のモデルを学習できない晩(記録が少ない): スコアの形は、いまの作り方の分布だけを測る(水準を合わせた分布との比較は走らない)。長い記憶には、その晩の記録も足す", async () => {
    const n = await runNight({ records: W.recs.slice(0, 250) });
    assert.strictEqual(n.result.ok, true);
    const g = n.growth;
    assert.strictEqual(g.goalsModel.adopted, false);
    assert.deepStrictEqual([g.scoreShape.available, g.scoreShape.tables.level.n, g.scoreShape.tables.current.n, g.scoreShape.tables.shown.n], [true, 0, 250, 250]);
    assert.deepStrictEqual([g.experience.appendedToday, g.experience.total], [250, 250]);
  });
  await t("E9 古い記録を足した学習・判定が失敗した晩: 一覧だけでやり直す(= 古い記録の無い晩と同じ学習・同じ予想)。古い記録のせいで、これまで動いていた学習を止めない。痕跡が残る。一覧だけでも失敗する晩は、これまでどおり", async () => {
    assert.ok(N1, "E0 を先に走らせること");
    const expRows = OLD.recs.map((r) => ea.compactOf(r));
    // ---- 総得点の学習: 渡された記録に、長い記憶から戻した記録が1件でもあれば失敗する、という細工 ----
    const origFit = gm.fitGoalsModelGen;
    let fitCalls = 0;
    gm.fitGoalsModelGen = function* (recs, o) { fitCalls++; if (recs.some((r) => r && r.fromArchive === true)) throw new Error("boom_goals"); return yield* origFit(recs, o); };
    let n;
    try { n = await runNight({ experienceRows: expRows }); } finally { gm.fitGoalsModelGen = origFit; }
    assert.strictEqual(n.result.ok, true);
    const g = n.growth;
    assert.strictEqual(fitCalls, 2, "古い記録つきで1回 → 一覧だけで1回");
    assert.deepStrictEqual([g.goalsModel.fitted, g.goalsModel.recordsFromList, g.goalsModel.recordsFromExperience, g.goalsModel.records, g.experience.droppedForGoals, g.experience.olderForLearning], [true, 1500, 0, 1500, true, 600]);
    assert.ok((n.result.errors || []).some((x) => /^goals_model_failed_with_experience:boom_goals/.test(x)), JSON.stringify(n.result.errors));
    assert.ok(!(n.result.errors || []).some((x) => /^goals_model_fit_failed/.test(x)), JSON.stringify(n.result.errors));
    // 学んだモデル・その晩の予想(勝敗・試合内容・予想スコア)・スコアの形は、古い記録の無い晩(N1)と同じ
    assert.deepStrictEqual(n.st.read(gm.MODEL_KEY), N1.st.read(gm.MODEL_KEY));
    assert.deepStrictEqual(n.preds.map((r) => r.fixtureId), N1.preds.map((r) => r.fixtureId));
    n.preds.forEach((a, i) => { for (const k of [...SAME_1X2, "content", "predictedScoreline"]) assert.deepStrictEqual(a[k], N1.preds[i][k], `${a.fixtureId} の ${k} が違う`); });
    assert.deepStrictEqual([g.scoreShape.tables.level.n, g.scoreShape.tables.current.n], [N1.growth.scoreShape.tables.level.n, N1.growth.scoreShape.tables.current.n], "スコアの形も、やり直した学習のもの");
    // オッズ無しの判定は、古い記録つきのまま(総得点の学習の失敗とは別)
    assert.strictEqual(g.noOddsWeights.recordsFromExperience, 120);
    // ---- オッズ無しの判定: 古い記録つきだと失敗する、という細工 ----
    const origEval = now.evaluateGen;
    let evalCalls = 0;
    now.evaluateGen = function* (recs, o) { evalCalls++; if (recs.some((r) => r && r.fromArchive === true)) throw new Error("boom_noodds"); return yield* origEval(recs, o); };
    let m;
    try { m = await runNight({ experienceRows: expRows }); } finally { now.evaluateGen = origEval; }
    assert.strictEqual(m.result.ok, true);
    assert.strictEqual(evalCalls, 2, "古い記録つきで1回 → 一覧だけで1回");
    assert.deepStrictEqual([m.growth.noOddsWeights.evaluated, m.growth.noOddsWeights.saved, m.growth.noOddsWeights.recordsFromExperience], [true, true, 0]);
    assert.ok((m.result.errors || []).some((x) => /^no_odds_failed_with_experience:boom_noodds/.test(x)), JSON.stringify(m.result.errors));
    assert.ok(!(m.result.errors || []).some((x) => /^no_odds_weights_failed/.test(x)), JSON.stringify(m.result.errors));
    assert.deepStrictEqual(m.st.read(now.STATE_KEY), N1.st.read(now.STATE_KEY), "判定の結果は、古い記録の無い晩と同じ");
    // 総得点の学習のほうは、古い記録つきのまま
    assert.deepStrictEqual([m.growth.goalsModel.recordsFromExperience, m.growth.experience.droppedForGoals], [600, undefined]);
    // ---- 一覧だけでも失敗する晩は、これまでどおり(前の晩までのモデルのまま。失敗は2つとも記録に残る) ----
    gm.fitGoalsModelGen = function* () { throw new Error("boom_all"); }; // eslint-disable-line require-yield
    let z;
    try { z = await runNight({ experienceRows: expRows }); } finally { gm.fitGoalsModelGen = origFit; }
    assert.strictEqual(z.result.ok, true);
    assert.deepStrictEqual([z.growth.goalsModel.fitted, (z.result.errors || []).filter((x) => /goals_model/.test(x)).map((x) => x.split(":")[0])], [false, ["goals_model_failed_with_experience", "goals_model_fit_failed"]]);
    assert.strictEqual(z.st.read(gm.MODEL_KEY), null, "学習できなかった晩は、モデルを保存しない");
  });

  // ======================================================================
  console.log("\n[F] 配線・書き方の確認");
  const srcOf = (rel) => fs.readFileSync(path.join(S, rel), "utf8");
  await t("F1 毎日の学習: 長い記憶の同期は ②(答え合わせ)のあと・総得点の学習の前。古い記録は、総得点の学習が終わったら手放す(③〜④-b のメモリを増やさない)。重い計算は、合間に返事をはさむ走らせ方", async () => {
    const dj = srcOf("learning/dailyJob.js");
    // 順番: ③ の準備(予想を立てる前)で 同期 → 総得点の学習 → 古い記録を手放す → 試合ごとの予想の繰り返し(オッズの取得)→ ④-b → ⑤ オッズ無しの判定(オッズの無かった古い記録だけを使う)
    const iStage3 = dj.indexOf('await stage("③ 新しい予測を立てる")'), iSync = dj.indexOf("await experienceArchive.syncNightly("), iFit = dj.indexOf("breath.runAsync(goalsModel.fitGoalsModelGen("), iFree = dj.indexOf("experienceOlderOnce = null; // v108"),
      iLoopOdds = dj.indexOf('await callApiFootball("/odds", { fixture: fixtureId })'), iStage4b = dj.indexOf('await stage("④-b 過去試合によるモデル調整(バックテスト)")'), iNo = dj.indexOf("experienceOlderNoOdds.concat(recentForNoOdds)");
    assert.ok(iStage3 > 0 && iStage3 < iSync && iSync < iFit && iFit < iFree && iFree < iLoopOdds && iLoopOdds < iStage4b && iStage4b < iNo, "順番が違う: " + [iStage3, iSync, iFit, iFree, iLoopOdds, iStage4b, iNo].join(","));
    // 学習に渡す古い記録は、同期が返す「軽い形」(一覧に入っていない試合だけ・上限つき)をそのまま使う(読んだ行を抱えない)
    assert.ok(dj.includes("experienceOlderOnce = sync.older;") && !/sync\.rows/.test(dj));
    assert.ok(dj.includes("experienceOlderOnce.concat(recsRecentForGoals)"), "古い記録を前につないでいない");
    for (const call of ["breath.runAsync(scoreShape.addCurrentGen(", "breath.runAsync(scoreShape.addShownGen(", "breath.runAsync(matchContent.decideTodayGen(recsForGoals, { prevModel: contentModelOnce, goals: fit, bases, hooks: shapeHooks })"]) assert.ok(dj.includes(call), "呼び方が違う: " + call);
    // xG の過去ぶんの問い合わせは、「実行中の記憶」を通さない呼び出しで(1回の応答が大きい)
    assert.ok(dj.includes("xgHistory.runNightly({ upstashCmd, callApiFootball: rawCallApiFootball, apiBudget, heartbeat, warn, breathe: breath.breathe }"));
    // 長い記憶の同期・xG の過去ぶんにも、合間にサーバーへ順番を返す関数を渡す(最初の晩は 2,000件を行にする・材料の行は 約43,000行)
    assert.ok(dj.includes("experienceArchive.syncNightly({ upstashCmd, warn, breathe: breath.breathe }"));
    // 新しい手続きは、止めていない晩だけ並ぶ
    assert.ok(dj.includes("...(INTRO_PROCEDURE_ENABLED() ? [{ name: \"introduce_one\""));
  });
  await t("F2 新しい部品の書き方: 勝敗の予想(確率・重み)を書き換える処理を持たない。黙って続行する catch が無い。スコアの形の測定は、保存先にも外部 API にも触れない", async () => {
    const ex = srcOf("learning/experienceArchive.js"), sh = srcOf("learning/scoreShape.js"), xg = srcOf("learning/xgHistory.js");
    for (const [f, s] of [["experienceArchive.js", ex], ["scoreShape.js", sh], ["xgHistory.js", xg]]) {
      assert.ok(!/catch \(e\) \{ \/\*/.test(s), f + " に、黙って続行する catch がある");
      assert.ok(!/learn:weights["'`]|learn:calibration|learn:tiers|learn:content:model|learn:goals:model/.test(s), f + " が、予想に使うモデルの鍵に触れている");
      assert.ok(!/require\("(https?|fs|child_process)"\)|fetch\(/.test(s), f + " が、決められた入口以外から外に出ている");
    }
    assert.ok(!/upstash|callApiFootball/.test(sh), "scoreShape.js が外に触れている");
    assert.ok(!/callApiFootball/.test(ex), "experienceArchive.js が外部 API に触れている");
    // 長い記憶が書く鍵は、自分のリストと状態だけ。読むのは、それと個別の記録(回収)
    const writes = [...ex.matchAll(/\["(RPUSH|SET|LTRIM|DEL|LPUSH|LREM|EXPIRE)", ([A-Z_a-z`$:{}."]+)/g)].map((m) => m[1] + " " + m[2]);
    assert.deepStrictEqual([...new Set(writes)].sort(), ["LTRIM LIST_KEY", "RPUSH LIST_KEY", "SET STATE_KEY"]);
    // xG の過去ぶんが書く鍵は、リーグ・シーズンごとの鍵と状態だけ
    const xw = [...xg.matchAll(/\["(RPUSH|SET|LTRIM|DEL|LPUSH|LREM|EXPIRE)", ([A-Z_a-z`$:{}."+ ]+?)[,\]]/g)].map((m) => m[1] + " " + m[2].trim());
    assert.deepStrictEqual([...new Set(xw)].sort(), ["SET DOC_PREFIX + gk", "SET STATE_KEY"]);
    // 関門の比較(matchContent)は、受け取りを付けても計算を変えない: 受け取りは、差を積んだあとに呼ぶだけ
    const mcSrc = srcOf("learning/matchContent.js");
    assert.ok(mcSrc.includes("if (onPair) onPair(r, cur, { lh: sol.homeLambda, la: sol.awayLambda, rho: sol.rho }, h, a);"));
    assert.ok(!/upstash|callApiFootball|fetch\(/.test(mcSrc));
  });
  await t("F3 過去試合の学習(④-b): xG の過去ぶんは、渡されたときだけ使う(渡されなければ、これまでと同じ)。引く関数は、行に付け終わったら手放す。α の確認は、xG の過去ぶんを止めた晩には掛けない(v107 と同じ決め方)", async () => {
    const m = srcOf("learning/modelTuning.js");
    const iAttach = m.indexOf("xgHistLookup = await deps.xgHistory(ds.rows);"), iFree = m.indexOf("xgHistLookup = null; // 引く関数"), iSplit = m.indexOf("const { train, test } = splitByTime(ds.rows, 0.7);");
    assert.ok(iAttach > 0 && iAttach < iFree && iFree < iSplit, "順番が違う");
    assert.ok(m.includes('if (typeof deps.xgHistory === "function" && ds.rows.length) {'));
    assert.ok(m.includes("const alphaGuardOn = xgHistory.optionsOf().enabled;") && m.includes("if (!alphaGuardOn) {") && m.includes("if (xgAlphaGuard.passed) xgAlphaChosen = all[0].alpha;"));
    assert.ok(m.includes("const slim = (list) => list.map((x) => ({ alpha: x.alpha, logLoss: x.logLoss }));"), "試合ごとの損失の配列を、記録に残している");
  });

  // ======================================================================
  console.log("\n[G] 過去試合の学習(④-b)を通しで: xG の過去ぶんが材料の行に付く・混ぜる割合(α)の採否・止めた晩");
  // 決まった乱数で作る過去試合の世界(3リーグ × 16チーム × 3シーズン・総当たり2回 = 2,160試合)。xG の作り方を3通り
  //   true = 決定機の質が、本当の期待得点に近い(実際の得点より、チームの強さをよく表す)
  //   echo = 実際の得点をなぞるだけ(新しい情報なし)
  //   swap = 逆向き(強いほうに小さい値)
  function makeCorpusG(seed0, kind) {
    let seed = seed0;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    const pois = (lam) => { const Lm = Math.exp(-lam); let k = 0, p = 1; do { k++; p *= rnd(); } while (p > Lm); return k - 1; };
    const leagues = [39, 140, 78];
    const teams = [];
    for (let li = 0; li < leagues.length; li++) for (let i = 0; i < 16; i++) teams.push({ id: 1000 + li * 100 + i, leagueId: leagues[li], att: (rnd() - 0.5) * 0.9, def: (rnd() - 0.5) * 0.7, name: `Club${li}-${i}` });
    const matches = []; const xg = new Map();
    let fid = 500000;
    for (const season of [2024, 2025, 2026]) for (const lg of leagues) {
      const ts = teams.filter((x) => x.leagueId === lg);
      const pairs = [];
      for (const h of ts) for (const a of ts) if (h.id !== a.id) pairs.push([h, a]);
      for (let i = pairs.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); const x = pairs[i]; pairs[i] = pairs[j]; pairs[j] = x; }
      const start = Date.UTC(season, 7, 10);
      pairs.forEach(([h, a], idx) => {
        const day = Math.floor(idx / 8) * 7 + (idx % 3);
        const lamH = Math.exp(0.25 + 0.22 + h.att - a.def), lamA = Math.exp(0.25 + a.att - h.def);
        const hg = pois(lamH), ag = pois(lamA);
        const id = fid++;
        matches.push({ id, date: new Date(start + day * 86400000 + (idx % 8) * 3600000).toISOString(), leagueId: lg, season, homeId: h.id, awayId: a.id, homeName: h.name, awayName: a.name, hg, ag, th: 0, ta: 0 });
        const r2 = (x) => Math.round(Math.max(0.05, x) * 100) / 100;
        if (kind === "true") xg.set(id, [r2(lamH * (0.85 + rnd() * 0.3)), r2(lamA * (0.85 + rnd() * 0.3))]);
        else if (kind === "echo") xg.set(id, [r2(hg + (rnd() - 0.5) * 0.6), r2(ag + (rnd() - 0.5) * 0.6)]);
        else if (kind === "swap") xg.set(id, [r2(lamA * 1.6), r2(lamH * 1.6)]);
      });
    }
    matches.sort((x, y) => (Date.parse(x.date) - Date.parse(y.date)) || (x.id - y.id));
    return { matches, teams, xg };
  }
  const W0G = { ...pm.EXTENDED_DEFAULT_WEIGHTS, sensitivity: 0.05, goalRateSensitivity: 0.02, ratingSensitivity: 0.3, ratingSumSensitivity: 0.15, rho: -0.05 };
  const TUNE_DROP_G = new Set(["ms", "fitMs", "memory", "memoryCheck", "at", "updatedAt", "builtAt", "savedAt", "fittedAt", "generatedAt", "elapsedMs", "durationMs"]);
  const stripTuneG = (o) => JSON.parse(JSON.stringify(o, (k, v) => (TUNE_DROP_G.has(k) ? undefined : (typeof v === "string" ? v.replace(/所要[\d.]+秒/g, "所要N秒") : v))));
  /** ④-b を1回走らせる。o.history = xG の過去ぶんを渡す / o.forward = 前向きに集めたぶんとして渡す / o.off = XG_BACKFILL=off / o.depThrows = 過去ぶんの取得が例外 */
  async function runTuneG(CW, o) {
    const opt = o || {};
    const ROWS = hbE.buildTrainingRows(CW.matches, 10);
    const RUNAT = new Date(Date.parse(CW.matches[CW.matches.length - 1].date) + 86400000);
    const st = makeStore();
    const deps = { upstashEnabled: true, upstashCmd: st.cmd, upstashGetJSON: st.getJSON, upstashSetJSON: st.setJSON };
    const coreIds = hbE.DEFAULT_BACKFILL_LEAGUES.filter((l) => !l.verify).map((l) => l.id);
    await hbE.saveDataset(deps, ROWS, { builtAt: new Date(RUNAT.getTime() - 3600000).toISOString(), leagues: coreIds, droppedOldest: 0 });
    await st.setJSON("learn:weights", { ...W0G, version: 7 });
    const byId = new Map(CW.matches.map((m) => [m.id, m]));
    const block = (teamId, v) => ({ team: { id: teamId }, statistics: [{ type: "expected_goals", value: String(v) }] });
    const calls = [];
    const api = async (ep, p) => {
      calls.push({ ep, p: { ...p } });
      if (ep === "/fixtures" && p.ids) return { response: String(p.ids).split("-").map(Number).map((id) => { const m = byId.get(id), x = CW.xg.get(id); return { fixture: { id }, teams: { home: { id: m.homeId }, away: { id: m.awayId } }, statistics: x ? [block(m.homeId, x[0]), block(m.awayId, x[1])] : [] }; }) };
      return { response: [] };
    };
    let summary = null; const warned = [];
    const fwdMap = new Map(CW.matches.map((m) => [`${m.date}|${m.homeId}|${m.awayId}`, CW.xg.get(m.id) || null]));
    // o.forwardZero = 前向きに集めたぶんが、どの試合も [0, 0](値が無いのを 0 と読み違えた疑いのある組)
    const fwd = opt.forwardZero ? () => [0, 0] : opt.forward ? (date, h, a) => fwdMap.get(`${date}|${h}|${a}`) || null : null;
    // 毎日の学習(dailyJob.js)と同じ渡し方: 前向きに集めたぶんを引く関数も、xG の過去ぶんに渡す(持っている試合は取りに行かない)
    const xgDep = opt.depThrows ? async () => { throw new Error("boom"); }
      : async (rows) => { const out = await xh.runNightly({ upstashCmd: st.cmd, callApiFootball: api, apiBudget: budgetOk }, rows, { forwardLookup: fwd, nowIso: RUNAT.toISOString() }); summary = out.summary; return out.lookup; };
    const tuneDeps = { ...deps, callApiFootball: async () => ({ response: [] }), noteWarning: (m) => warned.push(String(m)),
      ...(opt.history ? { xgHistory: xgDep } : {}), ...(fwd ? { xgLookup: fwd } : {}) };
    let out;
    const go = async () => {
      try { out = await mt.tuneModelOnHistory(tuneDeps, { ...W0G, version: 7 }, RUNAT, { dateKey: "2026-12-24", guardRecords: [], corpusGate: { minN: 300, iterations: 5, folds: 4 } }); }
      finally { hbE.setActivatedLeagues([]); }
    };
    await withEnv("XG_BACKFILL", opt.off ? "off" : undefined, go);
    return { out, st, calls, summary, warned, rows: ROWS.length };
  }
  let G_ECHO = null;
  await t("G1 決定機の質が本当に効く世界: xG の過去ぶんが、過去試合の全部の行に付き、混ぜる割合(α)が、検証用の試合での差の確認を通って採用される。採用した α で学んだレーティングが保存される", async () => {
    const CW = makeCorpusG(99, "true");
    const r = await runTuneG(CW, { history: true });
    const d = r.out.xgAlphaDetail;
    assert.strictEqual(r.out.ran, true, String(r.out.reasonJa));
    assert.deepStrictEqual([r.summary.fetchedToday, r.summary.withXgToday, r.summary.noXgToday, r.summary.mode, r.summary.groups.total, r.summary.groups.complete, r.summary.coverage.pct], [r.rows, r.rows, 0, "batch", 9, 9, 100]);
    assert.ok(r.calls.every((c) => c.ep === "/fixtures" && String(c.p.ids).split("-").length <= 20));
    assert.strictEqual(r.calls.length, 105, "リーグ・シーズンごとに 20試合ずつ");
    assert.deepStrictEqual([r.out.xgRows, d.xgRows, d.xgRowsFromHistory], [r.rows, r.rows, r.rows]);
    assert.deepStrictEqual([r.out.xgAlpha, d.chosen, d.guard.passed, d.guard.alpha, d.guard.minGain, d.guard.minZ], [0.8, 0.8, true, 0.8, 0.0005, 1.64]);
    assert.ok(d.guard.gain > 0.01 && d.guard.z > 3 && d.guard.n >= 600, JSON.stringify(d.guard));
    // 候補の一覧に残すのは、α と LogLoss だけ(試合ごとの損失の配列は、記録に残さない)
    for (const c of [...d.candidates, ...d.fineCandidates]) assert.deepStrictEqual(Object.keys(c), ["alpha", "logLoss"]);
    assert.ok(JSON.stringify(r.out).length < 200000, "記録が大きい: " + JSON.stringify(r.out).length);
    // 保存したレーティングは、採用した α で学んだもの。xG の過去ぶんは、リーグ・シーズンごとの鍵に残る
    const tr = require(L("teamRatings.js"));
    assert.strictEqual(r.st.read(tr.RATINGS_KEY).xgAlpha, 0.8);
    assert.strictEqual([...r.st.data.keys()].filter((k) => k.startsWith(xh.DOC_PREFIX) && k !== xh.STATE_KEY).length, 9);
    // 学習の材料(保存してある行)には、xG を書き込まない(材料は、取り直さないかぎり変えない)
    const dsKeys = [...r.st.data.keys()].filter((k) => /^learn:backfill/.test(k));
    assert.ok(dsKeys.length > 0 && dsKeys.every((k) => !/xgH/.test(JSON.stringify(r.st.data.get(k)))));
  });
  await t("G2 新しい情報の無い xG(実際の得点をなぞるだけ): いちばん良い候補が α=0 でなくても、差の確認を通らないので α=0 のまま(僅差・同点では乗り換えない)。XG_BACKFILL=off の晩は、v107 と同じ決め方(いちばん良い値をそのまま使う)", async () => {
    const CW = makeCorpusG(20261224, "echo");
    G_ECHO = CW;
    const r = await runTuneG(CW, { history: true });
    const d = r.out.xgAlphaDetail;
    assert.deepStrictEqual([r.out.xgAlpha, d.chosen, d.guard.passed, d.guard.alpha, d.xgRowsFromHistory], [0, 0, false, 0.5, r.rows]);
    assert.ok(d.guard.gain > 0 && d.guard.gain < 0.0005 && d.guard.z < 1.64, JSON.stringify(d.guard)); assert.ok(/α=0\(実際の得点だけ\)のまま/.test(d.guard.reasonJa));
    const best = [...d.candidates, ...d.fineCandidates].sort((x, y) => x.logLoss - y.logLoss)[0];
    assert.strictEqual(best.alpha, 0.5, "いちばん良い候補は α=0 ではない");
    assert.strictEqual(r.st.read(require(L("teamRatings.js")).RATINGS_KEY).xgAlpha, 0);
    // 同じ xG を「前向きに集めたぶん」として渡しても、差の確認は掛かる(XG_BACKFILL が動いている晩)
    const f = await runTuneG(CW, { forward: true });
    assert.deepStrictEqual([f.out.xgAlpha, f.out.xgAlphaDetail.guard.passed, f.out.xgAlphaDetail.xgRowsFromHistory, f.out.xgRows], [0, false, 0, r.rows]);
    assert.deepStrictEqual(f.out.xgAlphaDetail.candidates, d.candidates, "同じ xG なら、出どころが違っても、同じ数字");
    // XG_BACKFILL=off の晩: 差の確認は掛けない = v107 と同じ決め方(いちばん良い値 0.5 をそのまま使う)
    const off = await runTuneG(CW, { forward: true, off: true });
    assert.deepStrictEqual([off.out.xgAlpha, off.out.xgAlphaDetail.chosen, off.out.xgAlphaDetail.guard, off.out.xgAlphaDetail.xgRowsFromHistory], [0.5, 0.5, undefined, 0]);
    assert.deepStrictEqual(off.out.xgAlphaDetail.candidates, d.candidates);
  });
  await t("G3 逆向きの xG: 混ぜないほうが良い → α=0 のまま(差の確認は要らない)。前向きに集めたぶんがある試合は、そちらを使う(過去ぶんは引かない)", async () => {
    const CW = makeCorpusG(99, "swap");
    const r = await runTuneG(CW, { history: true });
    const d = r.out.xgAlphaDetail;
    assert.deepStrictEqual([r.out.xgAlpha, d.chosen, d.guard, d.fineCandidates], [0, 0, undefined, []]);
    assert.strictEqual([...d.candidates].sort((x, y) => x.logLoss - y.logLoss)[0].alpha, 0);
    // 両方渡したとき: 前向きに集めたぶんが全試合にある → 過去ぶんは 0件・API にも頼まない(持っている試合は取りに行かない)
    const both = await runTuneG(CW, { history: true, forward: true });
    assert.deepStrictEqual([both.out.xgRows, both.out.xgAlphaDetail.xgRowsFromHistory, both.calls.length, both.summary.fetchedToday, both.summary.coverage.pct], [r.rows, 0, 0, 0, 100]);
    assert.deepStrictEqual(both.out.xgAlphaDetail.candidates, d.candidates);
  });
  await t("G4 止めた晩(XG_BACKFILL=off)・過去ぶんの取得が失敗した晩: xG の過去ぶんは付かず、④-b の結果は、渡さなかったときと同じ(v107 と同じ動き)", async () => {
    const CW = G_ECHO || makeCorpusG(20261224, "echo");
    const plain = await runTuneG(CW, {});
    assert.deepStrictEqual([plain.out.xgRows, plain.out.xgAlpha, plain.out.xgAlphaDetail], [0, 0, null]);
    const off = await runTuneG(CW, { history: true, off: true });
    assert.deepStrictEqual([off.calls.length, off.summary.enabled, off.summary.ran, off.out.xgRows], [0, false, false, 0]);
    sameBig(stripTuneG(off.out), stripTuneG(plain.out), "止めた晩の ④-b の結果が、渡さなかったときと違う");
    assert.strictEqual([...off.st.data.keys()].filter((k) => k.startsWith(xh.DOC_PREFIX)).length, 0, "止めた晩は、xG の過去ぶんの鍵を作らない");
    const boom = await runTuneG(CW, { history: true, depThrows: true });
    sameBig(stripTuneG(boom.out), stripTuneG(plain.out), "取得が失敗した晩の ④-b の結果が、渡さなかったときと違う");
    assert.ok(boom.warned.some((m) => /xg_history_failed/.test(m)), "痕跡が無い: " + JSON.stringify(boom.warned));
  });
  await t("G6 前向きに集めたぶんが [0, 0](値が無いのを 0 と読み違えた疑いのある組)ばかりのとき: 学習には1件も混ぜない(xG を渡さなかったときと同じ結果)。過去ぶんは、その試合も取りに行って、取れた値を使う", async () => {
    const CW = G_ECHO || makeCorpusG(20261224, "echo");
    const plain = await runTuneG(CW, {});
    const z = await runTuneG(CW, { forwardZero: true });
    assert.deepStrictEqual([z.out.xgRows, z.out.xgAlpha, z.out.xgAlphaDetail], [0, 0, null]);
    sameBig(stripTuneG(z.out), stripTuneG(plain.out), "[0, 0] ばかりの晩の ④-b の結果が、xG を渡さなかったときと違う");
    const zh = await runTuneG(CW, { forwardZero: true, history: true });
    assert.deepStrictEqual([zh.out.xgRows, zh.out.xgAlphaDetail.xgRowsFromHistory, zh.summary.fetchedToday, zh.summary.withXgToday], [zh.rows, zh.rows, zh.rows, zh.rows]);
    const h = await runTuneG(CW, { history: true });
    assert.deepStrictEqual(zh.out.xgAlphaDetail.candidates, h.out.xgAlphaDetail.candidates, "過去ぶんから付いた xG での数字は、前向きのぶんが無いときと同じ");
  });
  await t("G5 毎日の学習を通しで: ④-b が xG の過去ぶんを取りに行き、成長ログに実測(取りに行った数・材料のうち xG を持つ試合の割合・α の判定)が残る。XG_BACKFILL=off の晩は、取りに行かない(成長ログには「止めてある」と残る)", async () => {
    const CW = makeCorpusG(99, "true");
    const ROWS = hbE.buildTrainingRows(CW.matches, 10);
    const at = new Date(Date.parse(CW.matches[CW.matches.length - 1].date) + 86400000);
    const coreIds = hbE.DEFAULT_BACKFILL_LEAGUES.filter((l) => !l.verify).map((l) => l.id);
    const byId = new Map(CW.matches.map((m) => [m.id, m]));
    const block = (teamId, v) => ({ team: { id: teamId }, statistics: [{ type: "expected_goals", value: String(v) }] });
    const xcG = require(L("xgCollect.js"));
    // 前向きに集めたぶんのマップ(本番の learn:xg:map にあたる): 材料のいちばん新しい3試合の xG(使える組)+ [0, 0] が2つ(材料の試合とは別の日付)
    //   → 前向きのぶんを持っている3試合は、過去ぶんでは取りに行かない(同じ試合を二重に取らない)
    const fwdRows = ROWS.slice(-3);
    const fwdSaved = { builtAt: "2026-12-01T00:00:00.000Z", entries: { "2020-01-02:3:4": [0, 0], "2020-01-03:5:6": [0, 0] } };
    for (const r of fwdRows) fwdSaved.entries[xcG.xgKey(r.date, r.homeId, r.awayId)] = CW.xg.get(r.fixtureId);
    assert.strictEqual(Object.keys(fwdSaved.entries).length, 5); assert.ok(fwdRows.every((r) => xcG.usableXg(CW.xg.get(r.fixtureId))));
    const prepare = async (st) => {
      await hbE.saveDataset({ upstashEnabled: true, upstashCmd: st.cmd, upstashGetJSON: st.getJSON, upstashSetJSON: st.setJSON }, ROWS, { builtAt: new Date(at.getTime() - 3600000).toISOString(), leagues: coreIds, droppedOldest: 0 });
      await st.setJSON(xcG.XG_MAP_KEY, fwdSaved);
    };
    const apiExtra = (ep, p) => (ep === "/fixtures" && p.ids
      ? { response: String(p.ids).split("-").map(Number).map((id) => { const m = byId.get(id), x = CW.xg.get(id); return { fixture: { id }, teams: { home: { id: m.homeId }, away: { id: m.awayId } }, statistics: [block(m.homeId, x[0]), block(m.awayId, x[1])] }; }) }
      : undefined);
    const recs = W.recs.slice(0, 400);
    // API の枠が小さい晩(何も設定しないと、無料プランの想定 = 1日 100件): 直前の観測・利用者の操作のぶん(1,200件)を残せないので、1件も取りに行かない
    const poor = await runNight({ now: at, prepare, apiExtra, records: recs });
    assert.strictEqual(poor.result.ok, true);
    assert.deepStrictEqual([poor.growth.xgHistory.ran, poor.growth.xgHistory.callsToday, poor.growth.xgHistory.fetchedToday, poor.calls.filter((c) => c.ep === "/fixtures" && c.p.ids).length], [true, 0, 0, 0]);
    assert.ok(/API の枠/.test(poor.growth.xgHistory.stoppedReasonJa), poor.growth.xgHistory.stoppedReasonJa);
    // 本番と同じ有料プランの枠(1日 7,500件)の晩
    const rich = { API_DAILY_BUDGET: "7500" };
    const on = await runNight({ now: at, prepare, apiExtra, records: recs, env: rich });
    assert.strictEqual(on.result.ok, true, JSON.stringify(on.result).slice(0, 300));
    const x = on.growth.xgHistory;
    assert.ok(x, "成長ログに xgHistory が無い(④-b が走っていない?): " + JSON.stringify(on.growth.modelTuning || null).slice(0, 300));
    assert.deepStrictEqual([x.enabled, x.ran, x.mode, x.fetchedToday, x.withXgToday, x.coverage.fixtures, x.coverage.withXg, x.coverage.pct, x.groups.total], [true, true, "batch", ROWS.length - 3, ROWS.length - 3, ROWS.length, ROWS.length, 100, 9]);
    const askedIds = new Set(on.calls.filter((c) => c.ep === "/fixtures" && c.p.ids).flatMap((c) => String(c.p.ids).split("-").map(Number)));
    assert.ok(fwdRows.every((r) => !askedIds.has(r.fixtureId)), "前向きに集めたぶんを持っている試合を、過去ぶんでも取りに行った");
    assert.strictEqual(on.calls.filter((c) => c.ep === "/fixtures" && c.p.ids).length, x.callsToday);
    // 前向きに集めたぶんのマップの中身の数(使えない組 = [0, 0] が何件あるか)が、成長ログに残る
    assert.deepStrictEqual(x.forward, { entries: 5, usable: 3, unusable: 2, zeroPair: 2 });
    // α の判定の記録(この晩の重みは、地力レーティングの重みが 0 なので、α を変えても検証の数字は変わらない → α=0 のまま。記録の形と、④-b の結果と同じ値であることを確かめる)
    const tuned = on.result.modelTuning;
    assert.ok(tuned && tuned.ran === true, JSON.stringify(tuned || null).slice(0, 300));
    assert.deepStrictEqual([x.alpha.xgRows, x.alpha.detail.xgRows, x.alpha.detail.xgRowsFromHistory, x.alpha.chosen, x.alpha.detail.chosen, x.alpha.detail.guard], [ROWS.length, ROWS.length, ROWS.length - 3, 0, 0, undefined]);
    assert.deepStrictEqual(x.alpha.detail.candidates.map((c) => c.alpha).sort(), [0, 0.3, 0.5, 0.7]);
    assert.ok(x.alpha.detail.candidates.every((c) => Object.keys(c).join() === "alpha,logLoss" && c.logLoss === x.alpha.detail.candidates[0].logLoss), "この晩の重みでは、α を変えても検証の数字は同じ");
    assert.strictEqual([...on.st.data.keys()].filter((k) => k.startsWith(xh.DOC_PREFIX) && k !== xh.STATE_KEY).length, 9);
    // 止めた晩: 取りに行かない・鍵を作らない。成長ログには「止めてある」と残る
    const off = await runNight({ now: at, prepare, apiExtra, records: recs, xgOff: true, env: rich });
    assert.strictEqual(off.calls.filter((c) => c.ep === "/fixtures" && c.p.ids).length, 0);
    assert.deepStrictEqual([off.growth.xgHistory.enabled, off.growth.xgHistory.ran], [false, false]); assert.ok(/XG_BACKFILL=off/.test(off.growth.xgHistory.stoppedReasonJa));
    // 止めた晩に行に付くのは、前向きに集めたぶんの3試合だけ(v107 と同じ)。300件に満たないので、α は選ばない
    const offA = off.growth.xgHistory.alpha;
    assert.deepStrictEqual([offA.chosen, offA.xgRows, offA.detail.chosen, offA.detail.xgRows, offA.detail.xgRowsFromHistory], [0, 3, 0, 3, undefined]); assert.ok(/300件に達していません/.test(offA.detail.reasonJa), offA.detail.reasonJa);
    assert.strictEqual([...off.st.data.keys()].filter((k) => k.startsWith(xh.DOC_PREFIX)).length, 0);
    assert.strictEqual(off.result.modelTuning.ran, true, "止めた晩も、④-b そのものは走る");
  });

  // ======================================================================
  console.log("\n[H] 画面に出る新しい言葉の訳(英語・中国語・スペイン語)。日本語以外の画面に、日本語を残さない");
  // v108 で画面に出る新しい言葉は、重みの学習の4つめの手続きの名前「新しい材料を1つ足す」だけ(交差検証の理由の文の「 」の中と、学習の種類の名前)。
  //   長い記憶・スコアの形・xG の過去ぶんの記録は、日次の報告(/api/learning/daily-report)にだけ出る(画面には出していない)。
  //   訳の仕組みは、画面のファイル(index.html)の中のものを、ブラウザを使わずに読み込む(v104_4_i18n_test.js と同じやり方)
  const vm = require("vm");
  const findUp = (name) => (fs.existsSync(path.join(S, name)) ? path.join(S, name) : path.join(S, "..", name));
  const HTML = fs.readFileSync(findUp("index.html"), "utf8");
  const scriptsOf = (html) => { const re = /<script(?![^>]*\bsrc=)([^>]*)>([\s\S]*?)<\/script>/g; const out = []; let m; while ((m = re.exec(html))) { if (/application\/(ld\+)?json/.test(m[1])) continue; out.push(m[2]); } return out; };
  const ENGINE_SRC = scriptsOf(HTML).find((c) => c.includes("var X = {};") && c.includes("function add(map)"));
  const PACKS = {}; for (const l of ["en", "zh", "es"]) PACKS[l] = JSON.parse(fs.readFileSync(findUp("i18n." + l + ".json"), "utf8"));
  const loadEngine = (lang) => {
    assert.ok(ENGINE_SRC && ENGINE_SRC.includes("  window.t = function (s) {"), "翻訳の仕組みが見つからない");
    const sandbox = {
      document: { readyState: "loading", addEventListener() {}, getElementById() { return null; }, querySelectorAll() { return []; }, querySelector() { return null; }, createElement() { return { setAttribute() {}, appendChild() {}, style: {} }; }, documentElement: { setAttribute() {}, style: {} }, body: null },
      localStorage: { getItem: (k) => (k === "appLang" ? lang : null), setItem() {}, removeItem() {} },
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
  let GB = null;
  const nonSimplifiedHan = (s) => {
    if (!GB) { GB = new Set(); const dec = new TextDecoder("gbk"); for (let hi = 0xb0; hi <= 0xf7; hi++) for (let lo = 0xa1; lo <= 0xfe; lo++) { const ch = dec.decode(Uint8Array.from([hi, lo])); if (ch && ch !== "\ufffd") GB.add(ch); } }
    const out = []; for (const ch of String(s)) if (/[一-龥]/.test(ch) && !GB.has(ch)) out.push(ch);
    return out;
  };
  /** 1つの文が、その言語で「日本語を残さずに」訳せるか(英語・スペイン語: かな・漢字が残らない/中国語: 訳が見つかる・かなと日本の字体が残らない/半端な訳でない) */
  const leftover = (lang, ja) => {
    const out = ENG[lang].t(ja);
    if (JA_ANY.test(ja) && !ENG[lang].__i18nFound(ja)) return "訳が無い: " + out;
    if (lang === "zh") { if (KANA.test(out)) return "かなが残っている: " + out; const ns = nonSimplifiedHan(out); if (ns.length) return "日本の字体が残っている(" + ns.slice(0, 4).join("") + "): " + out; }
    else if (JA_ANY.test(out)) return "日本語が残っている: " + out;
    return ENG[lang].__i18nHalf(ja) ? "半端な訳: " + out : null;
  };
  const assertTranslated = (ja) => {
    assert.ok(typeof ja === "string" && ja.length > 0, "文が空");
    for (const lang of ["en", "zh", "es"]) { const why = leftover(lang, ja); assert.ok(!why, `${lang}: ${why}  ← ${ja}`); }
  };
  const LABEL = "新しい材料を1つ足す";
  await t("H1 手続きの名前「新しい材料を1つ足す」は、3言語とも訳がある。サーバーが付ける名前(手続きの名前・学習の種類の名前)と同じ言葉", async () => {
    assert.deepStrictEqual([ENG.en.t(LABEL), ENG.zh.t(LABEL), ENG.es.t(LABEL)], ["Add one new factor", "新增一项因素", "Añadir un factor nuevo"]);
    assertTranslated(LABEL);
    assert.ok(srcOf("learning/dailyJob.js").includes(`{ name: "introduce_one", labelJa: "${LABEL}",`), "手続きの名前が、訳のある言葉と違う");
    const d = pm.describeWeightsHistoryEntry({ date: "2027-01-10", adopted: true, method: "introduce_ownEloDiff", oldWeights: MAIN_W, newWeights: { ...MAIN_W, ownEloSensitivity: 0.3, version: 42 }, sampleSize: 1500, note: null, gate: "cv", oldLogLoss: 1.01, newLogLoss: 0.99 });
    assert.strictEqual(d.methodLabelJa, LABEL);
    assertTranslated(d.methodLabelJa); assert.ok(d.bullets.length === 1 && /自前Elo/.test(d.bullets[0]), JSON.stringify(d.bullets));
    for (const b of d.bullets) assertTranslated(b);
    assertTranslated(d.reason);
    // 手続きの名前は、交差検証の理由の文の「 」の中に入る(その形の文ごと訳せる)
    const { decideCvGate } = require(L("cvGate.js"));
    const base = { n: 2000, gain: 0.0031, z: 2.1, foldsWithCandidate: 5, positiveFolds: 4, accDeltaPt: 0.4 };
    for (const c of [base, { ...base, foldsWithCandidate: 0 }, { ...base, gain: 0.0002 }, { ...base, z: 0.5 }, { ...base, positiveFolds: 2 }, { ...base, accDeltaPt: -2 }]) {
      const s1 = `「${LABEL}」の候補: ${decideCvGate(c).reasonJa}`;
      assertTranslated(s1);
      assert.ok(ENG.en.t(s1).includes("Add one new factor"), ENG.en.t(s1));
    }
  });
  await t("H2 実際の晩の記録で確かめる: 重みを変えなかった晩の理由(4つの手続きの結果が並ぶ)と、「新しい材料を1つ足す」で重みが動いた晩の記録(学習の種類・変えた重み・理由)が、3言語とも日本語を残さずに訳せる", async () => {
    // 変えなかった晩(関門の z の条件を、わざと届かない高さにして走らせる = どの手続きも通らない)
    const quiet = await runNight({ records: W.recs.slice(0, 600), env: { WEIGHT_GATE_MIN_Z: "99" } });
    assert.strictEqual(quiet.growth.weightGate.adoptedGate, null);
    assert.deepStrictEqual(quiet.growth.weightGate.procedures.map((p) => p.name), ["grid_search_v1", "gradient_descent_v2", "ablation", "introduce_one"]);
    const reason = quiet.growth.weightGate.reasonJa;
    assert.ok(reason.includes(`「${LABEL}」の候補: `), reason);
    assertTranslated(reason);
    for (const lang of ["en", "zh", "es"]) assert.ok(ENG[lang].t(reason).includes(ENG[lang].t(LABEL)), lang + ": 手続きの名前の訳が入っていない");
    const histQuiet = quiet.st.rows("learn:weights:history").filter((h) => h && h.method === "cv_validated");
    assert.strictEqual(histQuiet.length, 1);
    const dq = pm.describeWeightsHistoryEntry(histQuiet[0]);
    assertTranslated(dq.reason); assertTranslated(dq.methodLabelJa);
    // 重みが動いた晩(E6 の晩)
    const moved = ADOPTED_NIGHT || await runNight({ records: recordsWithOwnElo() });
    const hist = moved.st.rows("learn:weights:history").filter((h) => h.adopted);
    assert.strictEqual(hist.length, 1);
    const d = pm.describeWeightsHistoryEntry(hist[0]);
    assertTranslated(d.methodLabelJa); assertTranslated(d.reason); for (const b of d.bullets) assertTranslated(b);
    // この晩は「新しい材料を1つ足す」で採用されている(E6)。実際の記録の名前・理由の文が、そのまま訳せる
    assert.strictEqual(hist[0].method, "introduce_ownEloDiff"); assert.strictEqual(d.methodLabelJa, LABEL);
    assert.ok(d.reason.includes(`(${LABEL})`), d.reason); assert.ok(String(hist[0].note).includes(`「${LABEL}」の候補が`), String(hist[0].note));
    for (const lang of ["en", "zh", "es"]) assert.ok(ENG[lang].t(d.reason).includes(ENG[lang].t(LABEL)), lang + ": 実際の記録の理由の文に、学習の種類の名前の訳が入っていない: " + ENG[lang].t(d.reason));
    // 採用されたのがどの手続きでも、「新しい材料を1つ足す」で採用されたときの記録の形(同じ晩の記録の、手続きの名前だけを差し替えたもの)が訳せる。
    //   画面に出る理由の文は、学習の種類の名前を( )の中に入れた形。記録に残す理由(note)は、手続きの名前を「 」の中に入れた形
    const asIntro = { ...hist[0], method: "introduce_ownEloDiff", newWeights: { ...hist[0].oldWeights, ownEloSensitivity: 0.31, version: 42 }, note: String(hist[0].note).replace(/「[^」]+」の候補が/, `「${LABEL}」の候補が`) };
    const di = pm.describeWeightsHistoryEntry(asIntro);
    assert.strictEqual(di.methodLabelJa, LABEL); assert.ok(di.reason.includes(`(${LABEL})`), di.reason);
    assertTranslated(di.reason); for (const b of di.bullets) assertTranslated(b);
    for (const lang of ["en", "zh", "es"]) assert.ok(ENG[lang].t(di.reason).includes(ENG[lang].t(LABEL)), lang + ": 学習の種類の名前の訳が入っていない: " + ENG[lang].t(di.reason));
    assert.ok(asIntro.note.includes(`「${LABEL}」の候補が`), asIntro.note);
    assertTranslated(asIntro.note);
    for (const lang of ["en", "zh", "es"]) assert.ok(ENG[lang].t(asIntro.note).includes(ENG[lang].t(LABEL)), lang + ": 手続きの名前の訳が入っていない: " + ENG[lang].t(asIntro.note));
  });
  await t("H3 画面のファイルとサービスワーカー: 訳は画面のファイルの辞書に入れてある(言語パックの版は変えていない)。画面を変えたので、サービスワーカーの版を進めた。日本語の画面の文は、1文字も変えていない", async () => {
    assert.ok(HTML.includes(`"${LABEL}": ["Add one new factor", "新增一项因素", "Añadir un factor nuevo"],`));
    assert.ok(HTML.includes('fetch("/i18n." + appLang + ".json?v=1044"'), "言語パックの版が変わっている(パックは変えていない)");
    for (const l of ["en", "zh", "es"]) assert.strictEqual(PACKS[l][LABEL], undefined, "言語パックには入れていない");
    const sw = fs.readFileSync(findUp("sw.js"), "utf8");
    const m = /CACHE_NAME = "soccer-ai-shell-v(\d+)"/.exec(sw); assert.ok(m && Number(m[1]) >= 1052, "サービスワーカーの版: " + (m && m[1]));
    // 日本語の画面: 訳の仕組みは、日本語のときは何も変えない(同じ文字のまま)
    const ja = loadEngine("ja");
    assert.strictEqual(ja.t(LABEL), LABEL); assert.strictEqual(ja.t(`「${LABEL}」の候補: 判定できませんでした。`), `「${LABEL}」の候補: 判定できませんでした。`);
  });

  console.log(`\n=== 結果: ${pass}件成功 / ${fail}件失敗 ===`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
