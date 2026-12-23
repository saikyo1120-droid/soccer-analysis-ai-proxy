/**
 * v106_1_test.js — v106.1(2026年12月17日〜23日)「毎日の学習のあいだも、サイトが止まらないようにする」
 * ----------------------------------------------------------------------------
 * 経緯: 毎日の学習は、画面を配るサーバーと同じ1本の処理の中で動く。過去試合の交差検証(④-b)などが、待ちを1回も挟まない
 *   長い計算だったので、その間サーバーは他の返事を一切できなかった(本番 12/17・12/23 に約10分。模擬世界の CPU 0.5個ぶんで最長 269.6秒)。
 * 直し方: 重い計算の本体を function*(名前の終わりが Gen)にして「切れ目」(yield)を置き、学習の中では breath.runAsync で走らせる。
 *   同じ本体を breath.runSync で走らせれば、これまでの同期の関数と同じ(計算の中身・順番・結果は1ビットも変えない)。
 *
 * このテストが確かめること:
 *   A  道具(learning/breath.js): 2つの走らせ方・時間の数え方・見張り
 *   B  計算の結果が変わっていないこと(v106 のコードで計算した値と、最後の1桁まで同じ)
 *   C  同期の走らせ方と、合間に返事をはさむ走らせ方で、結果が完全に同じこと(本体1つ1つ)
 *   D  切れ目が、決めた間隔で入っていること(切れ目を消すと、ここで分かる)
 *   E  学習1日ぶんを通して、合間に返事がはさまること・「返事できなかった最長の時間」が記録に残ること
 *   F  学習の中の重い計算が、合間に返事をはさむ走らせ方で呼ばれていること(呼び方の確認)
 *   (E の中で) 長い固まりの痕跡・同じ日の合算・例外で終わっても見張りが残らないこと・終了の合図のあとに印を書き直さないこと
 */
"use strict";
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const S = __dirname;
const L = (f) => path.join(S, "learning", f);
const breath = require(L("breath.js"));
const pm = require(L("predictionModel.js"));
const cv = require(L("cvGate.js"));
const tr = require(L("teamRatings.js"));
const mb = require(L("modelBacktest.js"));
const dl = require(L("drawLeague.js"));
const oe = require(L("ownElo.js"));
const hb = require(L("historicalBackfill.js"));
const mt = require(L("modelTuning.js"));
const ch = require(L("challenger.js"));

let pass = 0, fail = 0;
// V1061_ONLY=A,D のように節の頭文字を渡すと、その節だけ走る(変異テストを速く回すための道具。渡さなければ全部走る)
const ONLY = String(process.env.V1061_ONLY || "").split(",").map((x) => x.trim().toUpperCase()).filter(Boolean);
const t = async (name, fn) => {
  if (ONLY.length && !ONLY.includes(name[0])) return;
  try { await fn(); pass++; console.log("  ✓ " + name); }
  catch (e) { fail++; console.log("  ✗ " + name + " — " + (e && e.stack ? e.stack.split("\n").slice(0, 4).join(" | ") : e)); }
};
/** 切れ目(yield)の数を数えながら、最後まで走らせる */
const countYields = (gen) => { let n = 0; let r = gen.next(); while (!r.done) { n++; r = gen.next(); } return { n, value: r.value }; };
/** 5ms ごとのタイマーが、どれだけ間をあけて鳴ったかの最長(= その間、ほかの処理に順番が回らなかった時間) */
function startGapProbe() {
  let last = process.hrtime.bigint(), max = 0;
  const h = setInterval(() => { const now = process.hrtime.bigint(); const gap = Number(now - last) / 1e6; if (gap > max) max = gap; last = now; }, 5);
  return { stop() { clearInterval(h); const now = process.hrtime.bigint(); const gap = Number(now - last) / 1e6; return Math.max(max, gap); } };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// <WORLD> ---- 決まった乱数で作る小さな世界(このテストと、値を固定するための道具が、同じものを使う) ----
function makeWorld() {
  let seed = 20261217;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const pois = (lam) => { const Lm = Math.exp(-lam); let k = 0, p = 1; do { k++; p *= rnd(); } while (p > Lm); return k - 1; };
  // 3リーグ × 16チーム × 2シーズン(総当たり2回)= 1,440試合
  const leagues = [39, 140, 78];
  const teams = [];
  for (let li = 0; li < leagues.length; li++) for (let i = 0; i < 16; i++) teams.push({ id: 1000 + li * 100 + i, leagueId: leagues[li], att: (rnd() - 0.5) * 0.9, def: (rnd() - 0.5) * 0.7, name: `Club${li}-${i}` });
  const matches = [];
  let fid = 500000;
  for (const season of [2025, 2026]) {
    for (const lg of leagues) {
      const ts = teams.filter((x) => x.leagueId === lg);
      const pairs = [];
      for (const h of ts) for (const a of ts) if (h.id !== a.id) pairs.push([h, a]);
      // 並べ替え(決まった乱数)
      for (let i = pairs.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); const x = pairs[i]; pairs[i] = pairs[j]; pairs[j] = x; }
      const start = Date.UTC(season, 7, 10);
      pairs.forEach(([h, a], idx) => {
        const day = Math.floor(idx / 8) * 7 + (idx % 3);
        const lamH = Math.exp(0.25 + 0.22 + h.att - a.def), lamA = Math.exp(0.25 + a.att - h.def);
        const hg = pois(lamH), ag = pois(lamA);
        matches.push({ id: fid++, date: new Date(start + day * 86400000 + (idx % 8) * 3600000).toISOString(), leagueId: lg, season, homeId: h.id, awayId: a.id, homeName: h.name, awayName: a.name, hg, ag, th: Math.min(hg, pois(lamH * 0.45)), ta: Math.min(ag, pois(lamA * 0.45)) });
      });
    }
  }
  matches.sort((x, y) => (Date.parse(x.date) - Date.parse(y.date)) || (x.id - y.id));
  // 自社予想の記録の形(特徴量つき)
  const featKeys = Object.keys(pm.FEATURE_WEIGHT_MAP).concat(Object.keys(pm.FEATURE_SUM_WEIGHT_MAP));
  const records = [];
  for (let i = 0; i < 2600; i++) {
    const f = {};
    for (const k of featKeys) if (rnd() < 0.55) f[k] = Math.round((rnd() * 2 - 1) * 1000) / 1000;
    const u = rnd();
    const dt = new Date(Date.UTC(2026, 8, 1) + i * 3600e3 * 5).toISOString();
    const home = 30 + Math.round(rnd() * 30), draw = 20 + Math.round(rnd() * 10);
    records.push({
      fixtureId: 900000 + i, features: f, actualWinner: u < 0.45 ? "home" : u < 0.71 ? "draw" : "away", date: dt, kickoff: dt, resolvedAt: dt,
      leagueId: leagues[i % 3], trust: 0.5 + rnd(),
      ...(i % 4 !== 0 ? { marketImplied: { homePct: home, drawPct: draw, awayPct: 100 - home - draw } } : {}),
    });
  }
  return { matches, teams, records, leagues };
}
// </WORLD>

const W = makeWorld();
const W0 = { ...pm.EXTENDED_DEFAULT_WEIGHTS, sensitivity: 0.12, goalRateSensitivity: 0.05, standingsSensitivity: 0.04, rho: -0.05 };
const RUNAT = new Date(Date.parse(W.matches[W.matches.length - 1].date) + 86400000);
const ROWS = hb.buildTrainingRows(W.matches, 10);
const GATE = { ...mt.corpusGateOptions({}), iterations: 5 };
// 関門を通って採用まで進む場面(現行の重みをわざと悪くし、この小さな世界の件数でも判定できるように件数の下限を下げる)
const GATE_A = { ...GATE, minN: 300 };
const BAD = { ...W0, sensitivity: -0.3, goalRateSensitivity: -0.2, standingsSensitivity: -0.2 };
const sw = (r) => r.trust;
const lossOf = (rec, w) => {
  const po = pm.predictOutcomeV2(rec.features, w); const rho = w && Number.isFinite(w.rho) ? w.rho : 0;
  const pr = pm.computeMatchProbabilitiesRaw(po.homeLambda, po.awayLambda, undefined, rho);
  const pFrac = rec.actualWinner === "home" ? pr.homeWin : rec.actualWinner === "away" ? pr.awayWin : pr.draw;
  return { nll: -Math.log(Math.max(0.005, pFrac)), hit: po.predictedWinner === rec.actualWinner ? 1 : 0 };
};
const chooseDrawBandStub = (scoreBand, n) => { const s = [0.1, 0.15, 0.2].map(scoreBand); return { chosen: 0.15, detail: { candidates: s, n } }; };
const stepArgs = (extra) => ({ rows: ROWS, base: W0, runAt: RUNAT, corpusGate: GATE, ratingOpts: { xgAlpha: 0, xi: 0.0065, perLeagueHomeAdv: false },
  guardRecords: W.records.slice(0, 400), chooseDrawBand: chooseDrawBandStub, drawBandDefault: 0.15, onStep: () => {}, preA: null, ...(extra || {}) });
/** 時間の欄(ms)と、文の中の「所要◯秒」は走るたびに変わるので、比べる前に外す */
const stripMs = (o) => JSON.parse(JSON.stringify(o, (k, v) => (k === "ms" || k === "fitMs" ? undefined : (typeof v === "string" ? v.replace(/所要[\d.]+秒/g, "所要N秒") : v))));

// ---- v106 のコードで計算した値(このテストの世界で。tools: 値は GOLDEN の置き場に入れる) ----
const GOLDEN = /*GOLDEN_BEGIN*/{"rows":1347,"nll":[null,1.0788405491623996,1.1353721390434501,1.071334943558808,1.0711687799945164,1.0710831150027946,1.0710259953855767],"nllPlain":1.0674265705127122,"fit":{"homeBase":1.3740882746166627,"awayBase":1.1369435047994414,"sensitivity":0.09948284923511508,"goalRateSensitivity":0.03896580240183241,"injurySensitivity":-0.011953077983370974,"standingsSensitivity":0.034600787529606124,"headToHeadSensitivity":-0.019071207721808037,"fatigueSensitivity":0.0009785071746648555,"venueSensitivity":-0.008626447753119493,"suspensionSensitivity":0.00830270783508169,"xgSensitivity":-0.03555173251095667,"topScorerSensitivity":0.007375429923595078,"attackSumSensitivity":0.0014895472668108312,"concededSumSensitivity":-0.006640805583870701,"fatigueSumSensitivity":0.004370383957237323,"xgSumSensitivity":-0.0019141371976871824,"ratingSensitivity":-0.012498395508320215,"ratingSumSensitivity":0.003106046338299251,"clubEloSensitivity":-0.025880546326071396,"squadRatingSensitivity":0.0112897822704916,"ownEloSensitivity":-0.005329939610412282,"restSensitivity":0.014554908498034536,"euroLoadSensitivity":0.00821180857913717,"stakesSensitivity":0.015524488387157476,"managerNewSensitivity":-0.012253264049331136,"xiRatingSensitivity":-0.0056667312124503155,"derbySumSensitivity":-0.0022912124297391756,"marketSensitivity":0.03199169047798378,"rho":-0.02600309748136738,"marketBlend":0,"version":0,"updatedAt":null},"fitKeys":{"homeBase":1.0925472459517207,"awayBase":0.9028827332701319,"sensitivity":0.09919597074868623,"goalRateSensitivity":0.05,"injurySensitivity":0,"standingsSensitivity":0.04,"headToHeadSensitivity":0,"fatigueSensitivity":0,"venueSensitivity":0,"suspensionSensitivity":0,"xgSensitivity":0,"topScorerSensitivity":0,"attackSumSensitivity":0,"concededSumSensitivity":0,"fatigueSumSensitivity":0,"xgSumSensitivity":0,"ratingSensitivity":0,"ratingSumSensitivity":0,"clubEloSensitivity":0,"squadRatingSensitivity":0,"ownEloSensitivity":0,"restSensitivity":0,"euroLoadSensitivity":0,"stakesSensitivity":0,"managerNewSensitivity":0,"xiRatingSensitivity":0,"derbySumSensitivity":0,"marketSensitivity":0,"rho":-0.008335536977497822,"marketBlend":0,"version":0,"updatedAt":null},"eff":{"measurable":true,"sampleSize":900,"baseLoss":1.0729,"features":[{"key":"standingsDiff","labelJa":"順位・勝点","weight":0.04,"contribution":-0.0002,"verdictJa":"影響は小さい(あっても無くても損失がほぼ変わりません)"},{"key":"venueDiff","labelJa":"ホーム/アウェイ別の成績","weight":0.03,"contribution":-0.0007,"verdictJa":"影響は小さい(あっても無くても損失がほぼ変わりません)"},{"key":"goalRateDiff","labelJa":"得点力・失点率","weight":0.05,"contribution":-0.0011,"verdictJa":"影響は小さい(あっても無くても損失がほぼ変わりません)"},{"key":"formDiff","labelJa":"直近フォーム","weight":0.12,"contribution":-0.0034,"verdictJa":"有害の疑い(外した方が損失が下がります。次回の重み学習で0化候補になります)"},{"key":"injuryDiff","labelJa":"怪我人","weight":0,"contribution":null,"verdictJa":"未学習(重み0のため予測に使われていません)"},{"key":"headToHeadDiff","labelJa":"過去対戦成績","weight":0,"contribution":null,"verdictJa":"未学習(重み0のため予測に使われていません)"},{"key":"fatigueDiff","labelJa":"過密日程(疲労)","weight":0,"contribution":null,"verdictJa":"未学習(重み0のため予測に使われていません)"},{"key":"suspensionDiff","labelJa":"出場停止","weight":0,"contribution":null,"verdictJa":"未学習(重み0のため予測に使われていません)"},{"key":"xgDiff","labelJa":"xG(期待得点)の質","weight":0,"contribution":null,"verdictJa":"未学習(重み0のため予測に使われていません)"},{"key":"topScorerDiff","labelJa":"エースの得点力","weight":0,"contribution":null,"verdictJa":"未学習(重み0のため予測に使われていません)"},{"key":"marketEdge","labelJa":"市場オッズ(ブックメーカーの評価)","weight":0,"contribution":null,"verdictJa":"未学習(重み0のため予測に使われていません)"},{"key":"ratingLambdaDiff","labelJa":"チームの地力(長期レーティング)","weight":0,"contribution":null,"verdictJa":"未学習(重み0のため予測に使われていません)"},{"key":"clubEloDiff","labelJa":"クラブElo(独立の外部レーティング)","weight":0,"contribution":null,"verdictJa":"未学習(重み0のため予測に使われていません)"},{"key":"squadRatingDiff","labelJa":"主力選手の評価点(今季の実測平均)","weight":0,"contribution":null,"verdictJa":"未学習(重み0のため予測に使われていません)"},{"key":"ownEloDiff","labelJa":"地力(自前Elo)","weight":0,"contribution":null,"verdictJa":"未学習(重み0のため予測に使われていません)"},{"key":"restDiff","labelJa":"休養日数","weight":0,"contribution":null,"verdictJa":"未学習(重み0のため予測に使われていません)"},{"key":"euroLoadDiff","labelJa":"欧州カップ戦の疲れ","weight":0,"contribution":null,"verdictJa":"未学習(重み0のため予測に使われていません)"},{"key":"stakesDiff","labelJa":"終盤の優勝・下位争い","weight":0,"contribution":null,"verdictJa":"未学習(重み0のため予測に使われていません)"},{"key":"managerNewDiff","labelJa":"監督交代の直後","weight":0,"contribution":null,"verdictJa":"未学習(重み0のため予測に使われていません)"},{"key":"xiRatingDiff","labelJa":"先発11人の評価点","weight":0,"contribution":null,"verdictJa":"未学習(重み0のため予測に使われていません)"}]},"ratings":{"available":true,"mu":0.293,"homeAdv":0.136,"teamsRated":48,"matchesUsed":1347,"homeAdvByLeague":{"39":0.168,"78":0.106,"140":0.134},"first":[["1000",{"att":0.137,"def":0.46,"n":52}],["1001",{"att":-0.075,"def":0.246,"n":55}],["1002",{"att":-0.061,"def":0.132,"n":57}],["1003",{"att":-0.026,"def":0.543,"n":56}],["1004",{"att":-0.183,"def":0.434,"n":57}]]},"cvBlocked":{"scheme":"blocked","foldsPlanned":5,"folds":[{"fold":0,"validStart":0,"validEnd":300,"trainSize":1200,"validSize":300,"skipped":false,"candidate":true,"gain":0.00194,"baseNll":1.0646,"candNll":1.0627},{"fold":1,"validStart":300,"validEnd":600,"trainSize":1200,"validSize":300,"skipped":false,"candidate":true,"gain":0.00258,"baseNll":1.0689,"candNll":1.0663},{"fold":2,"validStart":600,"validEnd":900,"trainSize":1200,"validSize":300,"skipped":false,"candidate":true,"gain":0.00252,"baseNll":1.0703,"candNll":1.0677},{"fold":3,"validStart":900,"validEnd":1200,"trainSize":1200,"validSize":300,"skipped":false,"candidate":true,"gain":0.00269,"baseNll":1.0635,"candNll":1.0608},{"fold":4,"validStart":1200,"validEnd":1500,"trainSize":1200,"validSize":300,"skipped":false,"candidate":true,"gain":0.00315,"baseNll":1.0672,"candNll":1.0641}],"n":1500,"gain":0.0025765511951640115,"se":0.0003921733038284872,"z":6.569930104908004,"baseNll":1.0668972793497793,"candNll":1.0643207281546179,"accBasePct":38.7,"accCandPct":41.1,"accDeltaPt":2.4,"foldsWithCandidate":5,"positiveFolds":5,"byGroup":[{"key":39,"n":500,"gain":0.002412800617165567,"se":0.0006860986649815619,"z":3.516696271709563,"baseNll":1.0701237477171353,"candNll":1.0677109470999693,"accBasePct":38.2,"accCandPct":40.4},{"key":140,"n":500,"gain":0.002439171267670121,"se":0.0006840891801774037,"z":3.56557498400658,"baseNll":1.0693534239504778,"candNll":1.0669142526828082,"accBasePct":38.6,"accCandPct":40.8},{"key":78,"n":500,"gain":0.0028776817006563424,"se":0.0006686297437875875,"z":4.303849368643304,"baseNll":1.0612146663817261,"candNll":1.0583369846810693,"accBasePct":39.4,"accCandPct":42.2}]},"evaluate":{"measurable":true,"sampleSize":600,"accuracyPct":46.8,"logLoss":1.0321,"brier":0.6174,"scorelineTop1Pct":11.2,"scorelineTop3Pct":27.8,"bttsAccuracyPct":50.7,"overUnderAccuracyPct":42.8,"totalGoalsMae":1.442,"drawRecallPct":24.1,"drawPrecisionPct":27.7,"drawPredictedCount":119,"drawActualCount":137},"consistency":{"measurable":true,"leagues":[{"leagueId":39,"leagueJa":"A","old":{"leagueId":39,"leagueJa":"A","measurable":true,"sampleSize":200,"accuracyPct":49.5,"logLoss":1.0269,"brier":0.616,"scorelineTop1Pct":12,"scorelineTop3Pct":32,"bttsAccuracyPct":49,"overUnderAccuracyPct":51.5,"totalGoalsMae":1.195,"drawRecallPct":32.7,"drawPrecisionPct":37.2,"drawPredictedCount":43,"drawActualCount":49},"new":{"leagueId":39,"leagueJa":"A","measurable":true,"sampleSize":200,"accuracyPct":48.5,"logLoss":1.0362,"brier":0.6208,"scorelineTop1Pct":14,"scorelineTop3Pct":31.5,"bttsAccuracyPct":48.5,"overUnderAccuracyPct":51.5,"totalGoalsMae":1.195,"drawRecallPct":22.4,"drawPrecisionPct":34.4,"drawPredictedCount":32,"drawActualCount":49},"comparison":{"measurable":true,"sampleSize":200,"rows":[{"key":"accuracyPct","labelJa":"的中率(1X2)","higherIsBetter":true,"unit":"%","old":49.5,"new":48.5,"delta":-1,"improved":false},{"key":"logLoss","labelJa":"LogLoss","higherIsBetter":false,"unit":"","old":1.0269,"new":1.0362,"delta":0.0093,"improved":false},{"key":"brier","labelJa":"Brier Score","higherIsBetter":false,"unit":"","old":0.616,"new":0.6208,"delta":0.0048,"improved":false},{"key":"drawRecallPct","labelJa":"引き分けの再現率","higherIsBetter":true,"unit":"%","old":32.7,"new":22.4,"delta":-10.3,"improved":false},{"key":"drawPrecisionPct","labelJa":"引き分けの適合率","higherIsBetter":true,"unit":"%","old":37.2,"new":34.4,"delta":-2.8,"improved":false},{"key":"scorelineTop1Pct","labelJa":"スコア的中(Top1)","higherIsBetter":true,"unit":"%","old":12,"new":14,"delta":2,"improved":true},{"key":"scorelineTop3Pct","labelJa":"スコア的中(Top3)","higherIsBetter":true,"unit":"%","old":32,"new":31.5,"delta":-0.5,"improved":false},{"key":"bttsAccuracyPct","labelJa":"両チーム得点(BTTS)","higherIsBetter":true,"unit":"%","old":49,"new":48.5,"delta":-0.5,"improved":false},{"key":"overUnderAccuracyPct","labelJa":"Over/Under 2.5","higherIsBetter":true,"unit":"%","old":51.5,"new":51.5,"delta":0,"improved":false},{"key":"totalGoalsMae","labelJa":"総得点の平均絶対誤差","higherIsBetter":false,"unit":"点","old":1.195,"new":1.195,"delta":0,"improved":false}]},"pairedLogLoss":{"measurable":true,"n":200,"meanDelta":0.0093,"stdError":0.0097,"z":0.95896,"ci95":[-0.00971,0.02832],"significantlyBetter":false,"significantlyWorse":false,"verdictJa":"有意差なし"},"pairedBrier":{"measurable":true,"n":200,"meanDelta":0.00481,"stdError":0.00595,"z":0.80872,"ci95":[-0.00685,0.01647],"significantlyBetter":false,"significantlyWorse":false,"verdictJa":"有意差なし"},"diagnostics":{"sampleSize":200,"avgTotalGoals":2.63,"drawRatePct":24.5},"improved":false,"significantlyWorse":false},{"leagueId":140,"leagueJa":"B","old":{"leagueId":140,"leagueJa":"B","measurable":true,"sampleSize":200,"accuracyPct":46.5,"logLoss":1.0391,"brier":0.6215,"scorelineTop1Pct":11,"scorelineTop3Pct":24.5,"bttsAccuracyPct":52,"overUnderAccuracyPct":38.5,"totalGoalsMae":1.515,"drawRecallPct":18.2,"drawPrecisionPct":25,"drawPredictedCount":32,"drawActualCount":44},"new":{"leagueId":140,"leagueJa":"B","measurable":true,"sampleSize":200,"accuracyPct":47,"logLoss":1.066,"brier":0.6318,"scorelineTop1Pct":9,"scorelineTop3Pct":25.5,"bttsAccuracyPct":46,"overUnderAccuracyPct":38,"totalGoalsMae":1.516,"drawRecallPct":11.4,"drawPrecisionPct":21.7,"drawPredictedCount":23,"drawActualCount":44},"comparison":{"measurable":true,"sampleSize":200,"rows":[{"key":"accuracyPct","labelJa":"的中率(1X2)","higherIsBetter":true,"unit":"%","old":46.5,"new":47,"delta":0.5,"improved":true},{"key":"logLoss","labelJa":"LogLoss","higherIsBetter":false,"unit":"","old":1.0391,"new":1.066,"delta":0.0269,"improved":false},{"key":"brier","labelJa":"Brier Score","higherIsBetter":false,"unit":"","old":0.6215,"new":0.6318,"delta":0.0103,"improved":false},{"key":"drawRecallPct","labelJa":"引き分けの再現率","higherIsBetter":true,"unit":"%","old":18.2,"new":11.4,"delta":-6.8,"improved":false},{"key":"drawPrecisionPct","labelJa":"引き分けの適合率","higherIsBetter":true,"unit":"%","old":25,"new":21.7,"delta":-3.3,"improved":false},{"key":"scorelineTop1Pct","labelJa":"スコア的中(Top1)","higherIsBetter":true,"unit":"%","old":11,"new":9,"delta":-2,"improved":false},{"key":"scorelineTop3Pct","labelJa":"スコア的中(Top3)","higherIsBetter":true,"unit":"%","old":24.5,"new":25.5,"delta":1,"improved":true},{"key":"bttsAccuracyPct","labelJa":"両チーム得点(BTTS)","higherIsBetter":true,"unit":"%","old":52,"new":46,"delta":-6,"improved":false},{"key":"overUnderAccuracyPct","labelJa":"Over/Under 2.5","higherIsBetter":true,"unit":"%","old":38.5,"new":38,"delta":-0.5,"improved":false},{"key":"totalGoalsMae","labelJa":"総得点の平均絶対誤差","higherIsBetter":false,"unit":"点","old":1.515,"new":1.516,"delta":0.001,"improved":false}]},"pairedLogLoss":{"measurable":true,"n":200,"meanDelta":0.02689,"stdError":0.01399,"z":1.92182,"ci95":[-0.00053,0.05432],"significantlyBetter":false,"significantlyWorse":false,"verdictJa":"有意差なし"},"pairedBrier":{"measurable":true,"n":200,"meanDelta":0.01032,"stdError":0.0066,"z":1.5641,"ci95":[-0.00261,0.02325],"significantlyBetter":false,"significantlyWorse":false,"verdictJa":"有意差なし"},"diagnostics":{"sampleSize":200,"avgTotalGoals":3.32,"drawRatePct":22},"improved":false,"significantlyWorse":false},{"leagueId":78,"leagueJa":"C","old":{"leagueId":78,"leagueJa":"C","measurable":true,"sampleSize":200,"accuracyPct":44.5,"logLoss":1.0304,"brier":0.6149,"scorelineTop1Pct":10.5,"scorelineTop3Pct":27,"bttsAccuracyPct":51,"overUnderAccuracyPct":38.5,"totalGoalsMae":1.615,"drawRecallPct":20.5,"drawPrecisionPct":20.5,"drawPredictedCount":44,"drawActualCount":44},"new":{"leagueId":78,"leagueJa":"C","measurable":true,"sampleSize":200,"accuracyPct":47.5,"logLoss":1.0436,"brier":0.6169,"scorelineTop1Pct":9,"scorelineTop3Pct":26,"bttsAccuracyPct":46,"overUnderAccuracyPct":38.5,"totalGoalsMae":1.615,"drawRecallPct":20.5,"drawPrecisionPct":25.7,"drawPredictedCount":35,"drawActualCount":44},"comparison":{"measurable":true,"sampleSize":200,"rows":[{"key":"accuracyPct","labelJa":"的中率(1X2)","higherIsBetter":true,"unit":"%","old":44.5,"new":47.5,"delta":3,"improved":true},{"key":"logLoss","labelJa":"LogLoss","higherIsBetter":false,"unit":"","old":1.0304,"new":1.0436,"delta":0.0132,"improved":false},{"key":"brier","labelJa":"Brier Score","higherIsBetter":false,"unit":"","old":0.6149,"new":0.6169,"delta":0.002,"improved":false},{"key":"drawRecallPct","labelJa":"引き分けの再現率","higherIsBetter":true,"unit":"%","old":20.5,"new":20.5,"delta":0,"improved":false},{"key":"drawPrecisionPct","labelJa":"引き分けの適合率","higherIsBetter":true,"unit":"%","old":20.5,"new":25.7,"delta":5.2,"improved":true},{"key":"scorelineTop1Pct","labelJa":"スコア的中(Top1)","higherIsBetter":true,"unit":"%","old":10.5,"new":9,"delta":-1.5,"improved":false},{"key":"scorelineTop3Pct","labelJa":"スコア的中(Top3)","higherIsBetter":true,"unit":"%","old":27,"new":26,"delta":-1,"improved":false},{"key":"bttsAccuracyPct","labelJa":"両チーム得点(BTTS)","higherIsBetter":true,"unit":"%","old":51,"new":46,"delta":-5,"improved":false},{"key":"overUnderAccuracyPct","labelJa":"Over/Under 2.5","higherIsBetter":true,"unit":"%","old":38.5,"new":38.5,"delta":0,"improved":false},{"key":"totalGoalsMae","labelJa":"総得点の平均絶対誤差","higherIsBetter":false,"unit":"点","old":1.615,"new":1.615,"delta":0,"improved":false}]},"pairedLogLoss":{"measurable":true,"n":200,"meanDelta":0.01325,"stdError":0.01281,"z":1.0347,"ci95":[-0.01185,0.03835],"significantlyBetter":false,"significantlyWorse":false,"verdictJa":"有意差なし"},"pairedBrier":{"measurable":true,"n":200,"meanDelta":0.00203,"stdError":0.00653,"z":0.31082,"ci95":[-0.01076,0.01482],"significantlyBetter":false,"significantlyWorse":false,"verdictJa":"有意差なし"},"diagnostics":{"sampleSize":200,"avgTotalGoals":3.3,"drawRatePct":22},"improved":false,"significantlyWorse":false}],"leaguesMeasured":3,"improvedCount":0,"worseCount":3,"significantlyWorseLeagues":[],"overallLogLoss":{"measurable":true,"n":600,"meanDelta":0.01648,"stdError":0.0071,"z":2.32254,"ci95":[0.00257,0.03039],"significantlyBetter":false,"significantlyWorse":true,"verdictJa":"有意に悪化"},"overallBrier":{"measurable":true,"n":600,"meanDelta":0.00572,"stdError":0.00367,"z":1.55809,"ci95":[-0.00148,0.01291],"significantlyBetter":false,"significantlyWorse":false,"verdictJa":"有意差なし"},"consistent":false,"noteJa":"測定できた3リーグ中、0リーグで改善、3リーグで悪化。統計的に有意に悪化したリーグは0件。"},"forward":{"cv":{"scheme":"forward","foldsPlanned":5,"folds":[{"fold":1,"validStart":269,"validEnd":538,"trainSize":269,"validSize":269,"skipped":true,"reasonJa":"この区間は学習用269件・検証用269件で、必要な件数(500件・200件)に足りません。"},{"fold":2,"validStart":538,"validEnd":808,"trainSize":538,"validSize":270,"skipped":false,"candidate":true,"gain":-0.00342,"baseNll":1.029,"candNll":1.0324},{"fold":3,"validStart":808,"validEnd":1077,"trainSize":808,"validSize":269,"skipped":false,"candidate":true,"gain":0.01002,"baseNll":1.0201,"candNll":1.0101},{"fold":4,"validStart":1077,"validEnd":1347,"trainSize":1077,"validSize":270,"skipped":false,"candidate":true,"gain":0.00209,"baseNll":1.0433,"candNll":1.0412}],"n":809,"gain":0.002884384946549717,"se":0.0031979927458190296,"z":0.9019360504556131,"baseNll":1.0308156828632202,"candNll":1.0279312979166695,"accBasePct":45.1,"accCandPct":47.3,"accDeltaPt":2.2,"foldsWithCandidate":3,"positiveFolds":2,"byGroup":[{"key":140,"n":270,"gain":-0.0032270020737950006,"se":0.006365191689052973,"z":-0.5069764166482033,"baseNll":1.0284272100760812,"candNll":1.0316542121498764,"accBasePct":44.4,"accCandPct":47.4},{"key":78,"n":270,"gain":0.0050753338013952674,"se":0.0050320868972635584,"z":1.0085942284015856,"baseNll":1.0383163056307978,"candNll":1.033240971829403,"accBasePct":43.7,"accCandPct":45.2},{"key":39,"n":269,"gain":0.0068193972316232315,"se":0.0051173309830723455,"z":1.3326082002866655,"baseNll":1.0256845286077603,"candNll":1.0188651313761372,"accBasePct":47.2,"accCandPct":49.4}]},"decision":{"pass":false,"checks":{"enough":false,"gainOk":true,"zOk":false,"foldsOk":true,"accOk":true},"needPositiveFolds":2,"reasonJa":"検証に使えた記録が809件で、統計的に判断できる件数(1000件)に達していません。"},"keys":["sensitivity","goalRateSensitivity","standingsSensitivity","headToHeadSensitivity","fatigueSensitivity","venueSensitivity","ratingSensitivity","restSensitivity","ratingSumSensitivity","attackSumSensitivity","concededSumSensitivity","fatigueSumSensitivity","rho","homeBase","awayBase"],"finalWeights":null,"foldWeights":{"2":{"homeBase":1.3563638286867552,"awayBase":1.1464348963595383,"sensitivity":0.08889923269113964,"goalRateSensitivity":0.04530782657728878,"injurySensitivity":0,"standingsSensitivity":0.043803820379317814,"headToHeadSensitivity":-0.014543017099715172,"fatigueSensitivity":-0.012955757507313592,"venueSensitivity":0.004037951507402937,"suspensionSensitivity":0,"xgSensitivity":0,"topScorerSensitivity":0,"attackSumSensitivity":0.004258475828429198,"concededSumSensitivity":-0.006723941035691183,"fatigueSumSensitivity":0.0006789744533897135,"xgSumSensitivity":0,"ratingSensitivity":0,"ratingSumSensitivity":0,"clubEloSensitivity":0,"squadRatingSensitivity":0,"ownEloSensitivity":0,"restSensitivity":-0.015168585236828847,"euroLoadSensitivity":0,"stakesSensitivity":0,"managerNewSensitivity":0,"xiRatingSensitivity":0,"derbySumSensitivity":0,"marketSensitivity":0,"rho":-0.04567002138793015,"marketBlend":0,"version":0,"updatedAt":null},"3":{"homeBase":1.3560694617055113,"awayBase":1.1536997838559393,"sensitivity":0.08395915121567554,"goalRateSensitivity":0.07407910589521834,"injurySensitivity":0,"standingsSensitivity":0.03376939787429919,"headToHeadSensitivity":0.026899481500919364,"fatigueSensitivity":0.01061922360230838,"venueSensitivity":0.007789281695629313,"suspensionSensitivity":0,"xgSensitivity":0,"topScorerSensitivity":0,"attackSumSensitivity":-0.004304616675447903,"concededSumSensitivity":0.009847063724439664,"fatigueSumSensitivity":-0.004621666913298128,"xgSumSensitivity":0,"ratingSensitivity":0,"ratingSumSensitivity":0,"clubEloSensitivity":0,"squadRatingSensitivity":0,"ownEloSensitivity":0,"restSensitivity":-0.0034880822336624817,"euroLoadSensitivity":0,"stakesSensitivity":0,"managerNewSensitivity":0,"xiRatingSensitivity":0,"derbySumSensitivity":0,"marketSensitivity":0,"rho":-0.03193388458711084,"marketBlend":0,"version":0,"updatedAt":null},"4":{"homeBase":1.357802544532165,"awayBase":1.1489921642707102,"sensitivity":0.09508729818505912,"goalRateSensitivity":0.08238485579162287,"injurySensitivity":0,"standingsSensitivity":0.05532919357989826,"headToHeadSensitivity":0.05754055788910861,"fatigueSensitivity":0.007718352747083657,"venueSensitivity":0.0001279940427068027,"suspensionSensitivity":0,"xgSensitivity":0,"topScorerSensitivity":0,"attackSumSensitivity":0.007460437832449429,"concededSumSensitivity":0.0022841892943148423,"fatigueSumSensitivity":-0.0072862173274934605,"xgSumSensitivity":0,"ratingSensitivity":0,"ratingSumSensitivity":0,"clubEloSensitivity":0,"squadRatingSensitivity":0,"ownEloSensitivity":0,"restSensitivity":-0.011358050794925134,"euroLoadSensitivity":0,"stakesSensitivity":0,"managerNewSensitivity":0,"xiRatingSensitivity":0,"derbySumSensitivity":0,"marketSensitivity":0,"rho":-0.0350052775593845,"marketBlend":0,"version":0,"updatedAt":null}},"blocks":[[0,269],[269,538],[538,808],[808,1077],[1077,1347]],"ratingFits":[{"block":1,"rows":269,"available":false,"teams":0},{"block":2,"rows":538,"available":false,"teams":0},{"block":3,"rows":808,"available":false,"teams":0},{"block":4,"rows":1077,"available":true,"teams":32}],"prepared3":[{"features":{"formDiff":-0.66,"goalRateDiff":-0.67,"injuryDiff":0,"standingsDiff":-0.33329999999999993,"headToHeadDiff":0,"fatigueDiff":-1,"venueDiff":0,"suspensionDiff":0,"xgDiff":0,"topScorerDiff":0,"marketEdge":0,"ratingLambdaDiff":0,"ratingLambdaSum":0,"clubEloDiff":0,"squadRatingDiff":0,"ownEloDiff":0,"restDiff":0.829,"euroLoadDiff":0,"stakesDiff":0,"managerNewDiff":0,"xiRatingDiff":0,"derbySum":0,"attackSum":0.8600000000000003,"concededSum":-1.13,"fatigueSum":1,"xgSum":0},"actualWinner":"home","date":"2025-08-18T02:00:00.000Z","leagueId":78},{"features":{"formDiff":-3.1,"goalRateDiff":-3.1,"injuryDiff":0,"standingsDiff":-1.4,"headToHeadDiff":0,"fatigueDiff":-2,"venueDiff":-0.5,"suspensionDiff":0,"xgDiff":0,"topScorerDiff":0,"marketEdge":0,"ratingLambdaDiff":0,"ratingLambdaSum":0,"clubEloDiff":0,"squadRatingDiff":0,"ownEloDiff":0,"restDiff":-0.271,"euroLoadDiff":0,"stakesDiff":0,"managerNewDiff":0,"xiRatingDiff":0,"derbySum":0,"attackSum":2.1500000000000004,"concededSum":-1.7499999999999998,"fatigueSum":0,"xgSum":0},"actualWinner":"draw","date":"2025-08-24T05:00:00.000Z","leagueId":39},{"features":{"formDiff":-0.07999999999999996,"goalRateDiff":-0.08999999999999986,"injuryDiff":0,"standingsDiff":0.08329999999999993,"headToHeadDiff":0,"fatigueDiff":-1,"venueDiff":0.5,"suspensionDiff":0,"xgDiff":0,"topScorerDiff":0,"marketEdge":0,"ratingLambdaDiff":0,"ratingLambdaSum":0,"clubEloDiff":0,"squadRatingDiff":0,"ownEloDiff":0,"restDiff":-1,"euroLoadDiff":0,"stakesDiff":0,"managerNewDiff":0,"xiRatingDiff":0,"derbySum":0,"attackSum":2.2800000000000002,"concededSum":0.8700000000000001,"fatigueSum":-1,"xgSum":0},"actualWinner":"home","date":"2025-08-26T01:00:00.000Z","leagueId":140}],"preparedN":1347},"aCheck":{"checked":true,"ok":false,"reverted":true,"n":1078,"gain":-0.2473,"z":-9.83,"preLogLoss":1.0376,"postLogLoss":1.2849,"accPrePct":45.1,"accPostPct":28.6,"accDeltaPt":-16.5,"reasonJa":"自社の記録で今日採用した重みは、過去試合1078件で悪化したため取り消しました(LogLoss 1.0376→1.2849・的中率の変化 -16.5pt/許容は LogLoss +0.002 まで・的中率 −0.5pt まで)。過去試合での調整は、取り消したあとの重みから行います。"},"guard":{"checked":true,"ok":false,"n":500,"gain":-0.0026,"z":-1.48,"baseLogLoss":1.0655,"candLogLoss":1.0681,"accDeltaPt":-1.4,"accuracyBasis":"published","modelOnlyAccDeltaPt":-1.4,"publishedAccBasePct":39.8,"publishedAccCandPct":38.4,"reasonJa":"自社予想の記録500件では悪化しました(LogLoss 1.0655→1.0681・公開している予想の的中率の変化 -1.4pt・自前モデル単独では -1.4pt/許容は LogLoss +0.002 まで・公開している予想の的中率 −0.5pt まで)。"},"step":{"ownGuard":null,"corpusCv":{"scheme":"forward","folds":5,"n":809,"pooledGain":0.00288,"pooledSe":0.0032,"z":0.9,"baseLogLoss":1.0308,"candLogLoss":1.0279,"accBasePct":45.1,"accCandPct":47.3,"accDeltaPt":2.2,"foldsWithCandidate":3,"positiveFolds":2,"perFold":[{"fold":1,"skipped":true},{"fold":2,"train":538,"valid":270,"candidate":true,"gain":-0.00342},{"fold":3,"train":808,"valid":269,"candidate":true,"gain":0.01002},{"fold":4,"train":1077,"valid":270,"candidate":true,"gain":0.00209}],"passed":false,"reasonJa":"検証に使えた記録が809件で、統計的に判断できる件数(1000件)に達していません。","keys":["sensitivity","goalRateSensitivity","standingsSensitivity","headToHeadSensitivity","fatigueSensitivity","venueSensitivity","ratingSensitivity","restSensitivity","ratingSumSensitivity","attackSumSensitivity","concededSumSensitivity","fatigueSumSensitivity","rho","homeBase","awayBase"],"ratingFits":[{"block":1,"rows":269,"available":false,"teams":0},{"block":2,"rows":538,"available":false,"teams":0},{"block":3,"rows":808,"available":false,"teams":0},{"block":4,"rows":1077,"available":true,"teams":32}],"minGain":0.001,"minZ":1.64,"accTolPt":0.5,"byLeague":[{"leagueId":140,"leagueJa":"ラ・リーガ","n":270,"baseLogLoss":1.0284,"candLogLoss":1.0317,"gain":-0.0032,"z":-0.51,"baseAccuracyPct":44.4,"candAccuracyPct":47.4,"verdictJa":"差は誤差の範囲"},{"leagueId":78,"leagueJa":"ブンデスリーガ","n":270,"baseLogLoss":1.0383,"candLogLoss":1.0332,"gain":0.0051,"z":1.01,"baseAccuracyPct":43.7,"candAccuracyPct":45.2,"verdictJa":"差は誤差の範囲"},{"leagueId":39,"leagueJa":"プレミアリーグ","n":269,"baseLogLoss":1.0257,"candLogLoss":1.0189,"gain":0.0068,"z":1.33,"baseAccuracyPct":47.2,"candAccuracyPct":49.4,"verdictJa":"差は誤差の範囲"}],"noteJa":"時系列5ブロックの前向き検証。各ブロックの試合には、それより前の試合だけで学習したレーティングと重みを当てています(標本外)。"},"cvLeagueTableJa":"| リーグ | 試合数 | LogLoss(現行→候補) | 的中率(現行→候補) | 判定 |\n|---|---|---|---|---|\n| ラ・リーガ | 270 | 1.0284→1.0317 | 44.4%→47.4% | 差は誤差の範囲 |\n| ブンデスリーガ | 270 | 1.0383→1.0332 | 43.7%→45.2% | 差は誤差の範囲 |\n| プレミアリーグ | 269 | 1.0257→1.0189 | 47.2%→49.4% | 差は誤差の範囲 |\n\n各リーグの数字は、時系列の前向き検証(その試合より前の試合だけで学習したレーティングと重み)で測ったものです。\n全体: 検証809件・LogLoss 1.0308→1.0279(改善 0.00288・z=0.9)","drawBandChosen":0.15,"drawBandDetail":{"chosen":0.15,"default":0.15,"reasonJa":"重みを採用しなかったため、引き分け帯は変更していません。"},"candidateWeights":{"homeBase":1.35,"awayBase":1.15,"sensitivity":0.12,"goalRateSensitivity":0.05,"injurySensitivity":0,"standingsSensitivity":0.04,"headToHeadSensitivity":0,"fatigueSensitivity":0,"venueSensitivity":0,"suspensionSensitivity":0,"xgSensitivity":0,"topScorerSensitivity":0,"attackSumSensitivity":0,"concededSumSensitivity":0,"fatigueSumSensitivity":0,"xgSumSensitivity":0,"ratingSensitivity":0,"ratingSumSensitivity":0,"clubEloSensitivity":0,"squadRatingSensitivity":0,"ownEloSensitivity":0,"restSensitivity":0,"euroLoadSensitivity":0,"stakesSensitivity":0,"managerNewSensitivity":0,"xiRatingSensitivity":0,"derbySumSensitivity":0,"marketSensitivity":0,"rho":-0.05,"marketBlend":0,"version":0,"updatedAt":null},"aCheck":null,"baseUsed":{"homeBase":1.35,"awayBase":1.15,"sensitivity":0.12,"goalRateSensitivity":0.05,"injurySensitivity":0,"standingsSensitivity":0.04,"headToHeadSensitivity":0,"fatigueSensitivity":0,"venueSensitivity":0,"suspensionSensitivity":0,"xgSensitivity":0,"topScorerSensitivity":0,"attackSumSensitivity":0,"concededSumSensitivity":0,"fatigueSumSensitivity":0,"xgSumSensitivity":0,"ratingSensitivity":0,"ratingSumSensitivity":0,"clubEloSensitivity":0,"squadRatingSensitivity":0,"ownEloSensitivity":0,"restSensitivity":0,"euroLoadSensitivity":0,"stakesSensitivity":0,"managerNewSensitivity":0,"xiRatingSensitivity":0,"derbySumSensitivity":0,"marketSensitivity":0,"rho":-0.05,"marketBlend":0,"version":0,"updatedAt":null},"drawStep":{"ran":true,"change":"none","table":null,"fittedTable":{"v":1,"groups":{"39":0,"78":1,"140":2},"rhoOffset":[0.14,0.13,0.1],"band":[0.03,0.03,0.06],"fittedAt":"2027-03-04T07:00:00.000Z"},"cv":{"rho":{"n":270,"gain":0.00314,"se":0.00373,"z":0.84,"baseLogLoss":1.0433,"candLogLoss":1.0402,"foldsWithCandidate":1,"positiveFolds":1,"minGain":0.0003,"minZ":1.64,"passed":false},"band":{"n":270,"gainPt":1.48,"z":0.76,"accBasePct":45.9,"accCandPct":47.4,"foldsWithCandidate":1,"positiveFolds":1,"minGainPt":0.4,"minZ":1.64,"passed":false},"perFold":[{"fold":1,"skipped":true,"train":269,"valid":269},{"fold":2,"skipped":true,"train":538,"valid":270},{"fold":3,"skipped":true,"train":808,"valid":269},{"fold":4,"train":1077,"valid":270,"rhoCandidate":true,"bandCandidate":true,"rhoGain":0.00314,"hitDeltaPt":1.48,"rhoOffset":[0.15,0.11,0.02],"band":[0.03,0.03,0.06]}]},"groups":[{"group":0,"labelJa":"引き分けが予想より少ない大会","leagues":[39],"n":447,"drawActualPct":23.5,"drawPredPct":27.1,"rhoOffset":0.14,"band":0.03,"rhoOffsetUsed":0,"bandUsed":0.15},{"group":1,"labelJa":"引き分けがほぼ予想どおりの大会","leagues":[78],"n":450,"drawActualPct":24,"drawPredPct":26.9,"rhoOffset":0.13,"band":0.03,"rhoOffsetUsed":0,"bandUsed":0.15},{"group":2,"labelJa":"引き分けが予想より多い大会","leagues":[140],"n":450,"drawActualPct":24.9,"drawPredPct":26.9,"rhoOffset":0.1,"band":0.06,"rhoOffsetUsed":0,"bandUsed":0.15}],"guard":null,"baseRho":-0.05,"baseBand":0.15,"reasonJa":"過去試合1347件で、大会を引き分けの出方で3つの群に分け、群ごとの ρ のずれと引き分け帯を、前の時期だけで決めて次の時期で確かめました(前向きの交差検証)。群ごとの ρ のずれは、検証270件で LogLoss の改善が0.00314・z=0.84・改善した時期1/1で、採用の条件(改善0.0003以上・z 1.64以上・ほぼ全部の時期で改善)を満たしませんでした。群ごとの引き分け帯は、検証270件で的中率の変化が1.48pt・z=0.76で、採用の条件(+0.4pt以上・z 1.64以上・ほぼ全部の時期で改善)を満たしませんでした。引き分けの調整は入れていません。"},"ungated":{"source":"last_fold","keys":["sensitivity","goalRateSensitivity","standingsSensitivity","headToHeadSensitivity","fatigueSensitivity","venueSensitivity","ratingSensitivity","restSensitivity","ratingSumSensitivity","attackSumSensitivity","concededSumSensitivity","fatigueSumSensitivity","rho","homeBase","awayBase"],"weights":{"sensitivity":0.09508729818505912,"goalRateSensitivity":0.08238485579162287,"standingsSensitivity":0.05532919357989826,"headToHeadSensitivity":0.05754055788910861,"fatigueSensitivity":0.007718352747083657,"venueSensitivity":0.0001279940427068027,"ratingSensitivity":0,"restSensitivity":-0.011358050794925134,"ratingSumSensitivity":0,"attackSumSensitivity":0.007460437832449429,"concededSumSensitivity":0.0022841892943148423,"fatigueSumSensitivity":-0.0072862173274934605,"rho":-0.0350052775593845,"homeBase":1.357802544532165,"awayBase":1.1489921642707102}},"oldEval":{"measurable":true,"sampleSize":809,"accuracyPct":45.1,"logLoss":1.0308,"brier":null,"scorelineTop1Pct":null,"scorelineTop3Pct":null,"bttsAccuracyPct":null,"overUnderAccuracyPct":null,"totalGoalsMae":null,"drawRecallPct":null,"drawPrecisionPct":null,"drawPredictedCount":null,"drawActualCount":null},"newEval":{"measurable":true,"sampleSize":809,"accuracyPct":47.3,"logLoss":1.0279,"brier":null,"scorelineTop1Pct":null,"scorelineTop3Pct":null,"bttsAccuracyPct":null,"overUnderAccuracyPct":null,"totalGoalsMae":null,"drawRecallPct":null,"drawPrecisionPct":null,"drawPredictedCount":null,"drawActualCount":null},"decision":{"adopt":false,"consistencyChecked":false,"reasonJa":"過去試合1347件を、古い順に5つの時期に分け、前の時期だけで学習した重みを次の時期で確かめました(前向きの交差検証)。検証に使えた記録が809件で、統計的に判断できる件数(1000件)に達していません。モデルは変更しません。","secondaryGains":null},"gradFit":{"detail":{"ran":true,"keys":["sensitivity","goalRateSensitivity","standingsSensitivity","headToHeadSensitivity","fatigueSensitivity","venueSensitivity","ratingSensitivity","restSensitivity","ratingSumSensitivity","attackSumSensitivity","concededSumSensitivity","fatigueSumSensitivity","rho","homeBase","awayBase"],"rows":1347,"iterations":5,"decayXiPerDay":0.0065,"noteJa":"過去試合1347件を5つのかたまりに分け、前のかたまりだけで15個の重みを学習して次のかたまりで確かめました(所要N秒)。"}},"candidateFormDetail":{"gridLogLoss":null,"gradAddLogLoss":null,"gradMultLogLoss":null,"chosenForm":"add","noteJa":"交差検証の関門では、現行のモデルの形(加法/乗法)のまま重みを学習します。"}},"stepAdopt":{"ownGuard":{"checked":false,"ok":true,"n":0,"reasonJa":"自社予想の記録が0件で、確認に必要な100件に達していないため、この確認は行っていません。"},"corpusCv":{"scheme":"forward","folds":5,"n":809,"pooledGain":0.7495,"pooledSe":0.04998,"z":15,"baseLogLoss":1.7784,"candLogLoss":1.0289,"accBasePct":27.1,"accCandPct":46.7,"accDeltaPt":19.6,"foldsWithCandidate":3,"positiveFolds":3,"perFold":[{"fold":1,"skipped":true},{"fold":2,"train":538,"valid":270,"candidate":true,"gain":0.72903},{"fold":3,"train":808,"valid":269,"candidate":true,"gain":0.76726},{"fold":4,"train":1077,"valid":270,"candidate":true,"gain":0.75228}],"passed":true,"reasonJa":"検証809件を束ねて、改善0.7495・z=15・改善した区間3/3・的中率の変化+19.6pt。条件をすべて満たしました。","keys":["sensitivity","goalRateSensitivity","standingsSensitivity","headToHeadSensitivity","fatigueSensitivity","venueSensitivity","ratingSensitivity","restSensitivity","ratingSumSensitivity","attackSumSensitivity","concededSumSensitivity","fatigueSumSensitivity","rho","homeBase","awayBase"],"ratingFits":[{"block":1,"rows":269,"available":false,"teams":0},{"block":2,"rows":538,"available":false,"teams":0},{"block":3,"rows":808,"available":false,"teams":0},{"block":4,"rows":1077,"available":true,"teams":32}],"minGain":0.001,"minZ":1.64,"accTolPt":0.5,"byLeague":[{"leagueId":140,"leagueJa":"ラ・リーガ","n":270,"baseLogLoss":1.7631,"candLogLoss":1.0284,"gain":0.7347,"z":8.16,"baseAccuracyPct":25.9,"candAccuracyPct":45.2,"verdictJa":"改善"},{"leagueId":78,"leagueJa":"ブンデスリーガ","n":270,"baseLogLoss":1.8013,"candLogLoss":1.0353,"gain":0.766,"z":8.78,"baseAccuracyPct":27.8,"candAccuracyPct":45.2,"verdictJa":"改善"},{"leagueId":39,"leagueJa":"プレミアリーグ","n":269,"baseLogLoss":1.7706,"candLogLoss":1.0229,"gain":0.7478,"z":9.07,"baseAccuracyPct":27.5,"candAccuracyPct":49.8,"verdictJa":"改善"}],"noteJa":"時系列5ブロックの前向き検証。各ブロックの試合には、それより前の試合だけで学習したレーティングと重みを当てています(標本外)。"},"cvLeagueTableJa":"| リーグ | 試合数 | LogLoss(現行→候補) | 的中率(現行→候補) | 判定 |\n|---|---|---|---|---|\n| ラ・リーガ | 270 | 1.7631→1.0284 | 25.9%→45.2% | 改善 |\n| ブンデスリーガ | 270 | 1.8013→1.0353 | 27.8%→45.2% | 改善 |\n| プレミアリーグ | 269 | 1.7706→1.0229 | 27.5%→49.8% | 改善 |\n\n各リーグの数字は、時系列の前向き検証(その試合より前の試合だけで学習したレーティングと重み)で測ったものです。\n全体: 検証809件・LogLoss 1.7784→1.0289(改善 0.7495・z=15)","drawBandChosen":0.15,"drawBandDetail":{"candidates":[{"band":0.1,"accuracyPct":44.4,"drawPredictedCount":28,"drawRecallPct":5.2},{"band":0.15,"accuracyPct":44.1,"drawPredictedCount":45,"drawRecallPct":13.8},{"band":0.2,"accuracyPct":42.2,"drawPredictedCount":67,"drawRecallPct":20.7}],"n":270},"candidateWeights":{"homeBase":1.3686864661022136,"awayBase":1.1716227153483216,"sensitivity":0.011291790179826233,"goalRateSensitivity":0.08308562416247794,"injurySensitivity":0,"standingsSensitivity":-0.040448562315629044,"headToHeadSensitivity":0.1239512588727898,"fatigueSensitivity":0.011123280659486312,"venueSensitivity":0.051359780836612856,"suspensionSensitivity":0,"xgSensitivity":0,"topScorerSensitivity":0,"attackSumSensitivity":0.01183026508600804,"concededSumSensitivity":0.0071875037151336585,"fatigueSumSensitivity":-0.009569729206511113,"xgSumSensitivity":0,"ratingSensitivity":0.05677058457912665,"ratingSumSensitivity":0.013777026840617879,"clubEloSensitivity":0,"squadRatingSensitivity":0,"ownEloSensitivity":0,"restSensitivity":0.0015446786867023832,"euroLoadSensitivity":0,"stakesSensitivity":0,"managerNewSensitivity":0,"xiRatingSensitivity":0,"derbySumSensitivity":0,"marketSensitivity":0,"rho":0.012139308035984439,"marketBlend":0,"version":0,"updatedAt":null,"drawBand":0.15},"aCheck":null,"baseUsed":{"homeBase":1.35,"awayBase":1.15,"sensitivity":-0.3,"goalRateSensitivity":-0.2,"injurySensitivity":0,"standingsSensitivity":-0.2,"headToHeadSensitivity":0,"fatigueSensitivity":0,"venueSensitivity":0,"suspensionSensitivity":0,"xgSensitivity":0,"topScorerSensitivity":0,"attackSumSensitivity":0,"concededSumSensitivity":0,"fatigueSumSensitivity":0,"xgSumSensitivity":0,"ratingSensitivity":0,"ratingSumSensitivity":0,"clubEloSensitivity":0,"squadRatingSensitivity":0,"ownEloSensitivity":0,"restSensitivity":0,"euroLoadSensitivity":0,"stakesSensitivity":0,"managerNewSensitivity":0,"xiRatingSensitivity":0,"derbySumSensitivity":0,"marketSensitivity":0,"rho":-0.05,"marketBlend":0,"version":0,"updatedAt":null},"drawStep":{"ran":true,"change":"none","table":null,"fittedTable":{"v":1,"groups":{"39":0,"78":1,"140":2},"rhoOffset":[0.07,0.06,0.025],"band":[0.03,0.03,0.15],"fittedAt":"2027-03-04T07:00:00.000Z"},"cv":{"rho":{"n":270,"gain":-0.00212,"se":0.00222,"z":-0.95,"baseLogLoss":1.0381,"candLogLoss":1.0402,"foldsWithCandidate":1,"positiveFolds":0,"minGain":0.0003,"minZ":1.64,"passed":false},"band":{"n":270,"gainPt":2.22,"z":1.61,"accBasePct":44.8,"accCandPct":47,"foldsWithCandidate":1,"positiveFolds":1,"minGainPt":0.4,"minZ":1.64,"passed":false},"perFold":[{"fold":1,"skipped":true,"train":269,"valid":269},{"fold":2,"skipped":true,"train":538,"valid":270},{"fold":3,"skipped":true,"train":808,"valid":269},{"fold":4,"train":1077,"valid":270,"rhoCandidate":true,"bandCandidate":true,"rhoGain":-0.00212,"hitDeltaPt":2.22,"rhoOffset":[0.09,0.035,-0.055],"band":[0.06,0.03,0.15]}]},"groups":[{"group":0,"labelJa":"引き分けが予想より少ない大会","leagues":[39],"n":447,"drawActualPct":23.5,"drawPredPct":25.6,"rhoOffset":0.07,"band":0.03,"rhoOffsetUsed":0,"bandUsed":0.15},{"group":1,"labelJa":"引き分けがほぼ予想どおりの大会","leagues":[78],"n":450,"drawActualPct":24,"drawPredPct":25.4,"rhoOffset":0.06,"band":0.03,"rhoOffsetUsed":0,"bandUsed":0.15},{"group":2,"labelJa":"引き分けが予想より多い大会","leagues":[140],"n":450,"drawActualPct":24.9,"drawPredPct":25.3,"rhoOffset":0.025,"band":0.15,"rhoOffsetUsed":0,"bandUsed":0.15}],"guard":null,"baseRho":0.0121,"baseBand":0.15,"reasonJa":"過去試合1347件で、大会を引き分けの出方で3つの群に分け、群ごとの ρ のずれと引き分け帯を、前の時期だけで決めて次の時期で確かめました(前向きの交差検証)。群ごとの ρ のずれは、検証270件で LogLoss の改善が-0.00212・z=-0.95・改善した時期0/1で、採用の条件(改善0.0003以上・z 1.64以上・ほぼ全部の時期で改善)を満たしませんでした。群ごとの引き分け帯は、検証270件で的中率の変化が2.22pt・z=1.61で、採用の条件(+0.4pt以上・z 1.64以上・ほぼ全部の時期で改善)を満たしませんでした。引き分けの調整は入れていません。"},"ungated":{"source":"full","keys":["sensitivity","goalRateSensitivity","standingsSensitivity","headToHeadSensitivity","fatigueSensitivity","venueSensitivity","ratingSensitivity","restSensitivity","ratingSumSensitivity","attackSumSensitivity","concededSumSensitivity","fatigueSumSensitivity","rho","homeBase","awayBase"],"weights":{"sensitivity":0.011291790179826233,"goalRateSensitivity":0.08308562416247794,"standingsSensitivity":-0.040448562315629044,"headToHeadSensitivity":0.1239512588727898,"fatigueSensitivity":0.011123280659486312,"venueSensitivity":0.051359780836612856,"ratingSensitivity":0.05677058457912665,"restSensitivity":0.0015446786867023832,"ratingSumSensitivity":0.013777026840617879,"attackSumSensitivity":0.01183026508600804,"concededSumSensitivity":0.0071875037151336585,"fatigueSumSensitivity":-0.009569729206511113,"rho":0.012139308035984439,"homeBase":1.3686864661022136,"awayBase":1.1716227153483216}},"oldEval":{"measurable":true,"sampleSize":809,"accuracyPct":27.1,"logLoss":1.7784,"brier":null,"scorelineTop1Pct":null,"scorelineTop3Pct":null,"bttsAccuracyPct":null,"overUnderAccuracyPct":null,"totalGoalsMae":null,"drawRecallPct":null,"drawPrecisionPct":null,"drawPredictedCount":null,"drawActualCount":null},"newEval":{"measurable":true,"sampleSize":809,"accuracyPct":46.7,"logLoss":1.0289,"brier":null,"scorelineTop1Pct":null,"scorelineTop3Pct":null,"bttsAccuracyPct":null,"overUnderAccuracyPct":null,"totalGoalsMae":null,"drawRecallPct":null,"drawPrecisionPct":null,"drawPredictedCount":null,"drawActualCount":null},"decision":{"adopt":true,"consistencyChecked":false,"reasonJa":"過去試合1347件を、古い順に5つの時期に分け、前の時期だけで学習した重みを次の時期で確かめました(前向きの交差検証)。検証809件を束ねて、改善0.7495・z=15・改善した区間3/3・的中率の変化+19.6pt。条件をすべて満たしました。自社予想の記録が0件で、確認に必要な100件に達していないため、この確認は行っていません。全件で学習し直した重みを採用します。","secondaryGains":null},"gradFit":{"detail":{"ran":true,"keys":["sensitivity","goalRateSensitivity","standingsSensitivity","headToHeadSensitivity","fatigueSensitivity","venueSensitivity","ratingSensitivity","restSensitivity","ratingSumSensitivity","attackSumSensitivity","concededSumSensitivity","fatigueSumSensitivity","rho","homeBase","awayBase"],"rows":1347,"iterations":5,"decayXiPerDay":0.0065,"noteJa":"過去試合1347件を5つのかたまりに分け、前のかたまりだけで15個の重みを学習して次のかたまりで確かめました(所要N秒)。"}},"candidateFormDetail":{"gridLogLoss":null,"gradAddLogLoss":null,"gradMultLogLoss":null,"chosenForm":"add","noteJa":"交差検証の関門では、現行のモデルの形(加法/乗法)のまま重みを学習します。"}},"stepGuard":{"ownGuard":{"checked":true,"ok":false,"n":400,"gain":0.0112,"z":0.94,"baseLogLoss":1.0881,"candLogLoss":1.0769,"accDeltaPt":-5.2,"accuracyBasis":"published","modelOnlyAccDeltaPt":-5.2,"publishedAccBasePct":38.5,"publishedAccCandPct":33.3,"reasonJa":"自社予想の記録400件では悪化しました(LogLoss 1.0881→1.0769・公開している予想の的中率の変化 -5.2pt・自前モデル単独では -5.2pt/許容は LogLoss +0.002 まで・公開している予想の的中率 −0.5pt まで)。"},"corpusCv":{"scheme":"forward","folds":5,"n":809,"pooledGain":0.7495,"pooledSe":0.04998,"z":15,"baseLogLoss":1.7784,"candLogLoss":1.0289,"accBasePct":27.1,"accCandPct":46.7,"accDeltaPt":19.6,"foldsWithCandidate":3,"positiveFolds":3,"perFold":[{"fold":1,"skipped":true},{"fold":2,"train":538,"valid":270,"candidate":true,"gain":0.72903},{"fold":3,"train":808,"valid":269,"candidate":true,"gain":0.76726},{"fold":4,"train":1077,"valid":270,"candidate":true,"gain":0.75228}],"passed":true,"reasonJa":"検証809件を束ねて、改善0.7495・z=15・改善した区間3/3・的中率の変化+19.6pt。条件をすべて満たしました。","keys":["sensitivity","goalRateSensitivity","standingsSensitivity","headToHeadSensitivity","fatigueSensitivity","venueSensitivity","ratingSensitivity","restSensitivity","ratingSumSensitivity","attackSumSensitivity","concededSumSensitivity","fatigueSumSensitivity","rho","homeBase","awayBase"],"ratingFits":[{"block":1,"rows":269,"available":false,"teams":0},{"block":2,"rows":538,"available":false,"teams":0},{"block":3,"rows":808,"available":false,"teams":0},{"block":4,"rows":1077,"available":true,"teams":32}],"minGain":0.001,"minZ":1.64,"accTolPt":0.5,"byLeague":[{"leagueId":140,"leagueJa":"ラ・リーガ","n":270,"baseLogLoss":1.7631,"candLogLoss":1.0284,"gain":0.7347,"z":8.16,"baseAccuracyPct":25.9,"candAccuracyPct":45.2,"verdictJa":"改善"},{"leagueId":78,"leagueJa":"ブンデスリーガ","n":270,"baseLogLoss":1.8013,"candLogLoss":1.0353,"gain":0.766,"z":8.78,"baseAccuracyPct":27.8,"candAccuracyPct":45.2,"verdictJa":"改善"},{"leagueId":39,"leagueJa":"プレミアリーグ","n":269,"baseLogLoss":1.7706,"candLogLoss":1.0229,"gain":0.7478,"z":9.07,"baseAccuracyPct":27.5,"candAccuracyPct":49.8,"verdictJa":"改善"}],"noteJa":"時系列5ブロックの前向き検証。各ブロックの試合には、それより前の試合だけで学習したレーティングと重みを当てています(標本外)。"},"cvLeagueTableJa":"| リーグ | 試合数 | LogLoss(現行→候補) | 的中率(現行→候補) | 判定 |\n|---|---|---|---|---|\n| ラ・リーガ | 270 | 1.7631→1.0284 | 25.9%→45.2% | 改善 |\n| ブンデスリーガ | 270 | 1.8013→1.0353 | 27.8%→45.2% | 改善 |\n| プレミアリーグ | 269 | 1.7706→1.0229 | 27.5%→49.8% | 改善 |\n\n各リーグの数字は、時系列の前向き検証(その試合より前の試合だけで学習したレーティングと重み)で測ったものです。\n全体: 検証809件・LogLoss 1.7784→1.0289(改善 0.7495・z=15)","drawBandChosen":0.15,"drawBandDetail":{"chosen":0.15,"default":0.15,"reasonJa":"重みを採用しなかったため、引き分け帯は変更していません。"},"candidateWeights":{"homeBase":1.35,"awayBase":1.15,"sensitivity":-0.3,"goalRateSensitivity":-0.2,"injurySensitivity":0,"standingsSensitivity":-0.2,"headToHeadSensitivity":0,"fatigueSensitivity":0,"venueSensitivity":0,"suspensionSensitivity":0,"xgSensitivity":0,"topScorerSensitivity":0,"attackSumSensitivity":0,"concededSumSensitivity":0,"fatigueSumSensitivity":0,"xgSumSensitivity":0,"ratingSensitivity":0,"ratingSumSensitivity":0,"clubEloSensitivity":0,"squadRatingSensitivity":0,"ownEloSensitivity":0,"restSensitivity":0,"euroLoadSensitivity":0,"stakesSensitivity":0,"managerNewSensitivity":0,"xiRatingSensitivity":0,"derbySumSensitivity":0,"marketSensitivity":0,"rho":-0.05,"marketBlend":0,"version":0,"updatedAt":null},"aCheck":null,"baseUsed":{"homeBase":1.35,"awayBase":1.15,"sensitivity":-0.3,"goalRateSensitivity":-0.2,"injurySensitivity":0,"standingsSensitivity":-0.2,"headToHeadSensitivity":0,"fatigueSensitivity":0,"venueSensitivity":0,"suspensionSensitivity":0,"xgSensitivity":0,"topScorerSensitivity":0,"attackSumSensitivity":0,"concededSumSensitivity":0,"fatigueSumSensitivity":0,"xgSumSensitivity":0,"ratingSensitivity":0,"ratingSumSensitivity":0,"clubEloSensitivity":0,"squadRatingSensitivity":0,"ownEloSensitivity":0,"restSensitivity":0,"euroLoadSensitivity":0,"stakesSensitivity":0,"managerNewSensitivity":0,"xiRatingSensitivity":0,"derbySumSensitivity":0,"marketSensitivity":0,"rho":-0.05,"marketBlend":0,"version":0,"updatedAt":null},"drawStep":{"ran":true,"change":"none","table":null,"fittedTable":{"v":1,"groups":{"39":0,"78":1,"140":2},"rhoOffset":[0.15,0.15,0.15],"band":[0.15,0.15,0.03],"fittedAt":"2027-03-04T07:00:00.000Z"},"cv":{"rho":{"n":270,"gain":0.05699,"se":0.00788,"z":7.23,"baseLogLoss":1.7958,"candLogLoss":1.7388,"foldsWithCandidate":1,"positiveFolds":1,"minGain":0.0003,"minZ":1.64,"passed":false},"band":{"n":270,"gainPt":0.74,"z":1,"accBasePct":28.9,"accCandPct":29.6,"foldsWithCandidate":1,"positiveFolds":1,"minGainPt":0.4,"minZ":1.64,"passed":false},"perFold":[{"fold":1,"skipped":true,"train":269,"valid":269},{"fold":2,"skipped":true,"train":538,"valid":270},{"fold":3,"skipped":true,"train":808,"valid":269},{"fold":4,"train":1077,"valid":270,"rhoCandidate":true,"bandCandidate":true,"rhoGain":0.05699,"hitDeltaPt":0.74,"rhoOffset":[0.15,0.15,0.15],"band":[0.15,0.15,0.03]}]},"groups":[{"group":0,"labelJa":"引き分けが予想より少ない大会","leagues":[39],"n":447,"drawActualPct":23.5,"drawPredPct":21,"rhoOffset":0.15,"band":0.15,"rhoOffsetUsed":0,"bandUsed":0.15},{"group":1,"labelJa":"引き分けがほぼ予想どおりの大会","leagues":[78],"n":450,"drawActualPct":24,"drawPredPct":20.3,"rhoOffset":0.15,"band":0.15,"rhoOffsetUsed":0,"bandUsed":0.15},{"group":2,"labelJa":"引き分けが予想より多い大会","leagues":[140],"n":450,"drawActualPct":24.9,"drawPredPct":20.7,"rhoOffset":0.15,"band":0.03,"rhoOffsetUsed":0,"bandUsed":0.15}],"guard":null,"baseRho":-0.05,"baseBand":0.15,"reasonJa":"過去試合1347件で、大会を引き分けの出方で3つの群に分け、群ごとの ρ のずれと引き分け帯を、前の時期だけで決めて次の時期で確かめました(前向きの交差検証)。群ごとの ρ のずれは、検証270件で LogLoss の改善が0.05699・z=7.23・改善した時期1/1で、採用の条件(改善0.0003以上・z 1.64以上・ほぼ全部の時期で改善)を満たしませんでした。群ごとの引き分け帯は、検証270件で的中率の変化が0.74pt・z=1で、採用の条件(+0.4pt以上・z 1.64以上・ほぼ全部の時期で改善)を満たしませんでした。引き分けの調整は入れていません。"},"ungated":{"source":"full","keys":["sensitivity","goalRateSensitivity","standingsSensitivity","headToHeadSensitivity","fatigueSensitivity","venueSensitivity","ratingSensitivity","restSensitivity","ratingSumSensitivity","attackSumSensitivity","concededSumSensitivity","fatigueSumSensitivity","rho","homeBase","awayBase"],"weights":{"sensitivity":0.011291790179826233,"goalRateSensitivity":0.08308562416247794,"standingsSensitivity":-0.040448562315629044,"headToHeadSensitivity":0.1239512588727898,"fatigueSensitivity":0.011123280659486312,"venueSensitivity":0.051359780836612856,"ratingSensitivity":0.05677058457912665,"restSensitivity":0.0015446786867023832,"ratingSumSensitivity":0.013777026840617879,"attackSumSensitivity":0.01183026508600804,"concededSumSensitivity":0.0071875037151336585,"fatigueSumSensitivity":-0.009569729206511113,"rho":0.012139308035984439,"homeBase":1.3686864661022136,"awayBase":1.1716227153483216}},"oldEval":{"measurable":true,"sampleSize":809,"accuracyPct":27.1,"logLoss":1.7784,"brier":null,"scorelineTop1Pct":null,"scorelineTop3Pct":null,"bttsAccuracyPct":null,"overUnderAccuracyPct":null,"totalGoalsMae":null,"drawRecallPct":null,"drawPrecisionPct":null,"drawPredictedCount":null,"drawActualCount":null},"newEval":{"measurable":true,"sampleSize":809,"accuracyPct":46.7,"logLoss":1.0289,"brier":null,"scorelineTop1Pct":null,"scorelineTop3Pct":null,"bttsAccuracyPct":null,"overUnderAccuracyPct":null,"totalGoalsMae":null,"drawRecallPct":null,"drawPrecisionPct":null,"drawPredictedCount":null,"drawActualCount":null},"decision":{"adopt":false,"consistencyChecked":false,"reasonJa":"過去試合1347件を、古い順に5つの時期に分け、前の時期だけで学習した重みを次の時期で確かめました(前向きの交差検証)。検証809件を束ねて、改善0.7495・z=15・改善した区間3/3・的中率の変化+19.6pt。条件をすべて満たしました。自社予想の記録400件では悪化しました(LogLoss 1.0881→1.0769・公開している予想の的中率の変化 -5.2pt・自前モデル単独では -5.2pt/許容は LogLoss +0.002 まで・公開している予想の的中率 −0.5pt まで)。そのため採用しません。","secondaryGains":null},"gradFit":{"detail":{"ran":true,"keys":["sensitivity","goalRateSensitivity","standingsSensitivity","headToHeadSensitivity","fatigueSensitivity","venueSensitivity","ratingSensitivity","restSensitivity","ratingSumSensitivity","attackSumSensitivity","concededSumSensitivity","fatigueSumSensitivity","rho","homeBase","awayBase"],"rows":1347,"iterations":5,"decayXiPerDay":0.0065,"noteJa":"過去試合1347件を5つのかたまりに分け、前のかたまりだけで15個の重みを学習して次のかたまりで確かめました(所要N秒)。"}},"candidateFormDetail":{"gridLogLoss":null,"gradAddLogLoss":null,"gradMultLogLoss":null,"chosenForm":"add","noteJa":"交差検証の関門では、現行のモデルの形(加法/乗法)のまま重みを学習します。"}},"draw":{"ran":true,"change":"start","table":{"v":1,"groups":{"39":0,"78":1,"140":2},"rhoOffset":[0,0,0],"band":[0.03,0.03,0.06],"fittedAt":"2027-03-04T07:00:00.000Z"},"fittedTable":{"v":1,"groups":{"39":0,"78":1,"140":2},"rhoOffset":[0.14,0.13,0.1],"band":[0.03,0.03,0.06],"fittedAt":"2027-03-04T07:00:00.000Z"},"cv":{"rho":{"n":809,"gain":0.00144,"se":0.00213,"z":0.68,"baseLogLoss":1.0308,"candLogLoss":1.0294,"foldsWithCandidate":3,"positiveFolds":3,"minGain":0.0003,"minZ":1.64,"passed":false},"band":{"n":809,"gainPt":1.61,"z":1.86,"accBasePct":45.1,"accCandPct":46.7,"foldsWithCandidate":3,"positiveFolds":3,"minGainPt":0.4,"minZ":1.64,"passed":true},"perFold":[{"fold":1,"skipped":true,"train":269,"valid":269},{"fold":2,"train":538,"valid":270,"rhoCandidate":true,"bandCandidate":true,"rhoGain":0.0007,"hitDeltaPt":2.59,"rhoOffset":[0.14,0.1,-0.09],"band":[0.15,0.03,0.15]},{"fold":3,"train":808,"valid":269,"rhoCandidate":true,"bandCandidate":true,"rhoGain":0.00048,"hitDeltaPt":0.74,"rhoOffset":[0.15,0.095,-0.02],"band":[0.03,0.15,0.06]},{"fold":4,"train":1077,"valid":270,"rhoCandidate":true,"bandCandidate":true,"rhoGain":0.00314,"hitDeltaPt":1.48,"rhoOffset":[0.15,0.11,0.02],"band":[0.03,0.03,0.06]}]},"groups":[{"group":0,"labelJa":"引き分けが予想より少ない大会","leagues":[39],"n":447,"drawActualPct":23.5,"drawPredPct":27.1,"rhoOffset":0.14,"band":0.03,"rhoOffsetUsed":0,"bandUsed":0.03},{"group":1,"labelJa":"引き分けがほぼ予想どおりの大会","leagues":[78],"n":450,"drawActualPct":24,"drawPredPct":26.9,"rhoOffset":0.13,"band":0.03,"rhoOffsetUsed":0,"bandUsed":0.03},{"group":2,"labelJa":"引き分けが予想より多い大会","leagues":[140],"n":450,"drawActualPct":24.9,"drawPredPct":26.9,"rhoOffset":0.1,"band":0.06,"rhoOffsetUsed":0,"bandUsed":0.06}],"guard":{"checked":true,"ok":true,"n":300,"gain":0,"z":0,"baseLogLoss":1.0646,"candLogLoss":1.0646,"accDeltaPt":5.7,"reasonJa":"調整の対象の大会の自社予想の記録300件でも悪化していません(LogLoss 1.0646→1.0646・的中率の変化 +5.7pt)。"},"baseRho":-0.05,"baseBand":0.15,"reasonJa":"過去試合1347件で、大会を引き分けの出方で3つの群に分け、群ごとの ρ のずれと引き分け帯を、前の時期だけで決めて次の時期で確かめました(前向きの交差検証)。群ごとの ρ のずれは、検証809件で LogLoss の改善が0.00144・z=0.68・改善した時期3/3で、採用の条件(改善0.0003以上・z 1.64以上・ほぼ全部の時期で改善)を満たしませんでした。群ごとの引き分け帯は、検証809件で的中率を1.61pt改善しました(z=1.86・改善した時期3/3)。調整の対象の大会の自社予想の記録300件でも悪化していません(LogLoss 1.0646→1.0646・的中率の変化 +5.7pt)。リーグ群別の引き分けの調整を採用しました。"},"elo":{"params":{"k":20,"hfa":40,"regress":0},"brier":0.16658,"n":298,"selectedOn":{"from":216,"to":576,"total":1440},"grid":[{"k":15,"hfa":40,"regress":0,"brier":0.16659,"n":298},{"k":15,"hfa":40,"regress":0.2,"brier":0.16659,"n":298},{"k":15,"hfa":40,"regress":0.33,"brier":0.16659,"n":298},{"k":15,"hfa":60,"regress":0,"brier":0.16678,"n":298},{"k":15,"hfa":60,"regress":0.2,"brier":0.16678,"n":298},{"k":15,"hfa":60,"regress":0.33,"brier":0.16678,"n":298},{"k":15,"hfa":80,"regress":0,"brier":0.16853,"n":298},{"k":15,"hfa":80,"regress":0.2,"brier":0.16853,"n":298},{"k":15,"hfa":80,"regress":0.33,"brier":0.16853,"n":298},{"k":20,"hfa":40,"regress":0,"brier":0.16658,"n":298},{"k":20,"hfa":40,"regress":0.2,"brier":0.16658,"n":298},{"k":20,"hfa":40,"regress":0.33,"brier":0.16658,"n":298},{"k":20,"hfa":60,"regress":0,"brier":0.16671,"n":298},{"k":20,"hfa":60,"regress":0.2,"brier":0.16671,"n":298},{"k":20,"hfa":60,"regress":0.33,"brier":0.16671,"n":298},{"k":20,"hfa":80,"regress":0,"brier":0.16836,"n":298},{"k":20,"hfa":80,"regress":0.2,"brier":0.16836,"n":298},{"k":20,"hfa":80,"regress":0.33,"brier":0.16836,"n":298},{"k":25,"hfa":40,"regress":0,"brier":0.16716,"n":298},{"k":25,"hfa":40,"regress":0.2,"brier":0.16716,"n":298},{"k":25,"hfa":40,"regress":0.33,"brier":0.16716,"n":298},{"k":25,"hfa":60,"regress":0,"brier":0.16722,"n":298},{"k":25,"hfa":60,"regress":0.2,"brier":0.16722,"n":298},{"k":25,"hfa":60,"regress":0.33,"brier":0.16722,"n":298},{"k":25,"hfa":80,"regress":0,"brier":0.16877,"n":298},{"k":25,"hfa":80,"regress":0.2,"brier":0.16877,"n":298},{"k":25,"hfa":80,"regress":0.33,"brier":0.16877,"n":298},{"k":30,"hfa":40,"regress":0,"brier":0.1681,"n":298},{"k":30,"hfa":40,"regress":0.2,"brier":0.1681,"n":298},{"k":30,"hfa":40,"regress":0.33,"brier":0.1681,"n":298},{"k":30,"hfa":60,"regress":0,"brier":0.16808,"n":298},{"k":30,"hfa":60,"regress":0.2,"brier":0.16808,"n":298},{"k":30,"hfa":60,"regress":0.33,"brier":0.16808,"n":298},{"k":30,"hfa":80,"regress":0,"brier":0.16952,"n":298},{"k":30,"hfa":80,"regress":0.2,"brier":0.16952,"n":298},{"k":30,"hfa":80,"regress":0.33,"brier":0.16952,"n":298}]},"v105":{"meta":{"v":1,"builtAt":"2027-03-04T07:00:00.000Z","competitionIds":[39,78,140],"cupIds":[2,3,848],"seasonGames":{"39":30,"78":30,"140":30},"standardSeasons":["140:2025","140:2026","39:2025","39:2026","78:2025","78:2026"],"derbyPairs":[],"derbyUnresolved":51,"halftime":{"overall":{"share":0.3158,"goals":4399,"matches":1440},"byLeague":{"39":{"share":0.3091,"matches":480},"78":{"share":0.2999,"matches":480},"140":{"share":0.3372,"matches":480}}},"elo":{"params":{"k":20,"hfa":40,"regress":0},"brier":0.16658,"n":298,"selectedOn":{"from":216,"to":576,"total":1440},"teams":48,"through":"2027-03-03T07:00:00.000Z"}},"teams":48,"firstTeam":["1000",[1653,60,"2027-03-03",39]],"seasonNow":{"v":1,"builtAt":"2027-03-04T07:00:00.000Z","byLeague":{"39":{"s":2026,"d":"2027-03-03"},"78":{"s":2026,"d":"2027-03-03"},"140":{"s":2026,"d":"2027-03-03"}}},"pre":1440},"rows3":[{"fixtureId":500306,"date":"2025-10-05T02:00:00.000Z","leagueId":140,"season":2025,"homeId":1115,"awayId":1113,"homeName":"Club1-15","awayName":"Club1-13","homeCtx":{"formScore":-0.4,"avgGoalsFor":1.29,"avgGoalsAgainst":1.43,"pointsPerGame":0.8571,"homeVenueWinRate":0.67,"awayVenueWinRate":null,"matchesLast7Days":0,"sampleSize":7,"restDays":11.9,"euroLoad":0,"stakes":null,"ownElo":null,"derby":null},"awayCtx":{"formScore":-0.2,"avgGoalsFor":1.9,"avgGoalsAgainst":1.8,"pointsPerGame":1.6,"homeVenueWinRate":null,"awayVenueWinRate":0.5,"matchesLast7Days":2,"sampleSize":10,"restDays":5.9,"euroLoad":0,"stakes":null,"ownElo":null,"derby":null},"h2h":{"homeSideWins":0,"awaySideWins":0,"sampleSize":0},"actualHomeGoals":2,"actualAwayGoals":1,"actualWinner":"home","htHome":2,"htAway":0},{"fixtureId":500546,"date":"2025-10-05T02:00:00.000Z","leagueId":78,"season":2025,"homeId":1210,"awayId":1214,"homeName":"Club2-10","awayName":"Club2-14","homeCtx":{"formScore":0,"avgGoalsFor":1.3,"avgGoalsAgainst":1.8,"pointsPerGame":1,"homeVenueWinRate":0.2,"awayVenueWinRate":null,"matchesLast7Days":0,"sampleSize":10,"restDays":12.9,"euroLoad":0,"stakes":null,"ownElo":null,"derby":null},"awayCtx":{"formScore":-2.6,"avgGoalsFor":0.89,"avgGoalsAgainst":2.22,"pointsPerGame":0.5556,"homeVenueWinRate":null,"awayVenueWinRate":0,"matchesLast7Days":0,"sampleSize":9,"restDays":7,"euroLoad":0,"stakes":null,"ownElo":null,"derby":null},"h2h":{"homeSideWins":0,"awaySideWins":0,"sampleSize":0},"actualHomeGoals":2,"actualAwayGoals":0,"actualWinner":"home","htHome":0,"htAway":0},{"fixtureId":500069,"date":"2025-10-05T05:00:00.000Z","leagueId":39,"season":2025,"homeId":1012,"awayId":1014,"homeName":"Club0-12","awayName":"Club0-14","homeCtx":{"formScore":-1.6,"avgGoalsFor":0.33,"avgGoalsAgainst":2.33,"pointsPerGame":0.1667,"homeVenueWinRate":0,"awayVenueWinRate":null,"matchesLast7Days":0,"sampleSize":6,"restDays":14,"euroLoad":0,"stakes":null,"ownElo":null,"derby":null},"awayCtx":{"formScore":0.6,"avgGoalsFor":1.1,"avgGoalsAgainst":0.6,"pointsPerGame":1.5833,"homeVenueWinRate":null,"awayVenueWinRate":0.33,"matchesLast7Days":3,"sampleSize":10,"restDays":5.1,"euroLoad":0,"stakes":null,"ownElo":null,"derby":null},"h2h":{"homeSideWins":0,"awaySideWins":0,"sampleSize":0},"actualHomeGoals":2,"actualAwayGoals":0,"actualWinner":"home","htHome":0,"htAway":0}],"nightly":{"ok":true,"weights":{"homeBase":1.3735048903624758,"awayBase":1.1373711275352756,"sensitivity":0.1067863544994475,"goalRateSensitivity":0.04154707242156595,"injurySensitivity":-0.011926139366947619,"standingsSensitivity":0.042115144367228984,"headToHeadSensitivity":-0.01981923311570588,"fatigueSensitivity":0.006197926975161236,"venueSensitivity":-0.009664738299700631,"suspensionSensitivity":0.005017398772794982,"xgSensitivity":-0.03400792445971524,"topScorerSensitivity":0.0024821032694016735,"attackSumSensitivity":0.001491147189586116,"concededSumSensitivity":-0.006782728663605987,"fatigueSumSensitivity":0.00519151795123726,"xgSumSensitivity":-0.00036657505687563187,"ratingSensitivity":-0.0027273014345967706,"ratingSumSensitivity":0.0017886606894509582,"clubEloSensitivity":-0.020646832674318875,"squadRatingSensitivity":-0.00023991440764621884,"ownEloSensitivity":-0.007123353326741417,"restSensitivity":0.013225422408062392,"euroLoadSensitivity":0.0007744316242649364,"stakesSensitivity":0.01463263187932141,"managerNewSensitivity":-0.008296598052745416,"xiRatingSensitivity":-0.012516354202528586,"derbySumSensitivity":-0.0005531160857066452,"marketSensitivity":0.026451773130598346,"rho":-0.02588926905639247,"marketBlend":0,"version":0,"updatedAt":null},"anchor":{},"detail":{"ran":true,"records":700,"l2":0.05,"iterations":6,"anchorSource":"champion","lossBefore":1.0681,"lossAfter":1.0569,"championLoss":1.0681,"marketBlend":{"from":0,"to":0,"samples":159},"apifbBlend":{"from":0,"to":0,"samples":0},"blendBasis":"holdout","blendSplit":{"older":489,"newer":211},"penalty":0.00026,"reasonJa":"自社予想の記録700件で学習し、学習に使った記録での LogLoss(自前モデル単独)は1.0681→1.0569になりました(王者は1.0681)。学習に使った記録での値なので、優劣はこれからの試合での比較(上の表)で決めます。"}},"nightly2":{"ok":true,"weights":{"homeBase":1.3771160017113737,"awayBase":1.1373673502214354,"sensitivity":0.09955282766037003,"goalRateSensitivity":0.03834931451847374,"injurySensitivity":-0.014681819110770673,"standingsSensitivity":0.037569120712092584,"headToHeadSensitivity":-0.024676757404168685,"fatigueSensitivity":0.0025912927011226723,"venueSensitivity":-0.003148771756505535,"suspensionSensitivity":0.005180609611913094,"xgSensitivity":-0.0341858101921104,"topScorerSensitivity":0.0004910472656870775,"attackSumSensitivity":0.0008616222871573808,"concededSumSensitivity":-0.007112506437597712,"fatigueSumSensitivity":0.005386682387812913,"xgSumSensitivity":-0.001436755453790703,"ratingSensitivity":-0.006016760950959942,"ratingSumSensitivity":0.0015037362387074367,"clubEloSensitivity":-0.023656904546859675,"squadRatingSensitivity":0.005085621819222281,"ownEloSensitivity":-0.0022765072240302424,"restSensitivity":0.015610528599249269,"euroLoadSensitivity":0.004372845656407728,"stakesSensitivity":0.01465568596260445,"managerNewSensitivity":-0.00910135308250006,"xiRatingSensitivity":-0.013770581321035182,"derbySumSensitivity":-0.0008301005527025023,"marketSensitivity":0.03179145287452945,"rho":-0.018952231166604827,"marketBlend":0.2,"version":0,"updatedAt":null},"anchor":{},"detail":{"ran":true,"records":1500,"l2":0.05,"iterations":6,"anchorSource":"champion","lossBefore":1.0669,"lossAfter":1.0522,"championLoss":1.0669,"marketBlend":{"from":0,"to":0.2,"samples":338},"apifbBlend":{"from":0,"to":0,"samples":0},"blendBasis":"holdout","blendSplit":{"older":1050,"newer":450},"penalty":0.00035,"reasonJa":"自社予想の記録1500件で学習し、学習に使った記録での LogLoss(自前モデル単独)は1.0669→1.0522になりました(王者は1.0669)。学習に使った記録での値なので、優劣はこれからの試合での比較(上の表)で決めます。"}},"tune":{"out":{"ran":true,"adopted":true,"teamRatings":{"trainFit":{"available":false,"teams":0,"matches":0,"reasonJa":"評価可能チーム同士の試合が0件で不足しています。"},"attachedTrain":0,"attachedTest":0,"fullFit":{"available":true,"teams":48,"matches":1347,"saved":true,"homeAdvMode":"global","leaguesWithHomeAdv":0,"reasonJa":null}},"teamStats":{"available":true,"saved":true,"teamsCounted":48,"matches":1347,"reasonJa":null},"modelFormDetail":{"gridLogLoss":null,"gradAddLogLoss":null,"gradMultLogLoss":null,"chosenForm":"add","noteJa":"交差検証の関門では、現行のモデルの形(加法/乗法)のまま重みを学習します。"},"xi":0.0065,"xiDetail":{"candidates":[{"xi":0.003,"logLoss":1.7974},{"xi":0.0065,"logLoss":1.7974},{"xi":0.012,"logLoss":1.7974}],"chosen":0.0065,"default":0.0065,"noteJa":"検証データで既定値を意味のある差(LogLoss 0.0005以上)で上回る減衰率が無かったため、従来どおりの値を使います(僅差・同点では乗り換えません)。"},"homeAdvMode":"global","homeAdvDetail":{"chosen":"global","globalLogLoss":1.7974,"perLeagueLogLoss":null,"leagues":0,"noteJa":"リーグ別ホームアドバンテージは検証データで全体共通値を意味のある差(LogLoss 0.0005以上)で上回らなかったため、従来どおり全体共通値を使います(僅差・同点では乗り換えません)。"},"drawBand":0.03,"drawBandDetail":{"candidates":[{"band":0.06,"accuracyPct":46.3,"drawPredictedCount":19,"drawRecallPct":2.8},{"band":0.1,"accuracyPct":44.2,"drawPredictedCount":37,"drawRecallPct":6.9},{"band":0.15,"accuracyPct":44.2,"drawPredictedCount":59,"drawRecallPct":12.5},{"band":0.2,"accuracyPct":43,"drawPredictedCount":74,"drawRecallPct":16.7},{"band":0.25,"accuracyPct":44.8,"drawPredictedCount":94,"drawRecallPct":30.6}],"fineCandidates":[{"band":0.03,"accuracyPct":47.5,"drawPredictedCount":10,"drawRecallPct":1.4},{"band":0.045,"accuracyPct":47.5,"drawPredictedCount":12,"drawRecallPct":2.8},{"band":0.075,"accuracyPct":45.1,"drawPredictedCount":27,"drawRecallPct":2.8},{"band":0.09,"accuracyPct":43.9,"drawPredictedCount":31,"drawRecallPct":2.8}],"chosen":0.03,"default":0.15,"noteJa":"検証337件の的中率が既定帯より+0.4pt以上高かった帯±0.03を採用しました(既定: ±0.15・粗5+細4候補を探索)。"},"consistencyChecked":false,"reasonJa":"過去試合1347件を、古い順に4つの時期に分け、前の時期だけで学習した重みを次の時期で確かめました(前向きの交差検証)。検証674件を束ねて、改善0.7509・z=13.54・改善した区間2/2・的中率の変化+16.9pt。条件をすべて満たしました。自社予想の記録が0件で、確認に必要な100件に達していないため、この確認は行っていません。全件で学習し直した重みを採用します。","datasetSize":1347,"clubEloRows":0,"xgAlpha":0,"xgAlphaDetail":null,"xgRows":0,"datasetNoteJa":null,"trainSize":942,"testSize":405,"oldEval":{"measurable":true,"sampleSize":674,"accuracyPct":27.6,"logLoss":1.7789,"brier":null,"scorelineTop1Pct":null,"scorelineTop3Pct":null,"bttsAccuracyPct":null,"overUnderAccuracyPct":null,"totalGoalsMae":null,"drawRecallPct":null,"drawPrecisionPct":null,"drawPredictedCount":null,"drawActualCount":null},"newEval":{"measurable":true,"sampleSize":674,"accuracyPct":44.5,"logLoss":1.028,"brier":null,"scorelineTop1Pct":null,"scorelineTop3Pct":null,"bttsAccuracyPct":null,"overUnderAccuracyPct":null,"totalGoalsMae":null,"drawRecallPct":null,"drawPrecisionPct":null,"drawPredictedCount":null,"drawActualCount":null},"comparison":{"measurable":true,"sampleSize":674,"rows":[{"key":"accuracyPct","labelJa":"的中率(1X2)","higherIsBetter":true,"unit":"%","old":27.6,"new":44.5,"delta":16.9,"improved":true},{"key":"logLoss","labelJa":"LogLoss","higherIsBetter":false,"unit":"","old":1.7789,"new":1.028,"delta":-0.7509,"improved":true},{"key":"brier","labelJa":"Brier Score","higherIsBetter":false,"unit":"","old":null,"new":null,"delta":null,"improved":null,"noteJa":"この指標は測定できませんでした。"},{"key":"drawRecallPct","labelJa":"引き分けの再現率","higherIsBetter":true,"unit":"%","old":null,"new":null,"delta":null,"improved":null,"noteJa":"この指標は測定できませんでした。"},{"key":"drawPrecisionPct","labelJa":"引き分けの適合率","higherIsBetter":true,"unit":"%","old":null,"new":null,"delta":null,"improved":null,"noteJa":"この指標は測定できませんでした。"},{"key":"scorelineTop1Pct","labelJa":"スコア的中(Top1)","higherIsBetter":true,"unit":"%","old":null,"new":null,"delta":null,"improved":null,"noteJa":"この指標は測定できませんでした。"},{"key":"scorelineTop3Pct","labelJa":"スコア的中(Top3)","higherIsBetter":true,"unit":"%","old":null,"new":null,"delta":null,"improved":null,"noteJa":"この指標は測定できませんでした。"},{"key":"bttsAccuracyPct","labelJa":"両チーム得点(BTTS)","higherIsBetter":true,"unit":"%","old":null,"new":null,"delta":null,"improved":null,"noteJa":"この指標は測定できませんでした。"},{"key":"overUnderAccuracyPct","labelJa":"Over/Under 2.5","higherIsBetter":true,"unit":"%","old":null,"new":null,"delta":null,"improved":null,"noteJa":"この指標は測定できませんでした。"},{"key":"totalGoalsMae","labelJa":"総得点の平均絶対誤差","higherIsBetter":false,"unit":"点","old":null,"new":null,"delta":null,"improved":null,"noteJa":"この指標は測定できませんでした。"}]},"comparisonJa":"| 指標 | 旧 | 新 | 変化 |\n|---|---|---|---|\n| 的中率(1X2) | 27.6% | 44.5% | ✅ +16.9% |\n| LogLoss | 1.7789 | 1.028 | ✅ -0.7509 |\n| Brier Score | — | — | 測定不可 |\n| 引き分けの再現率 | — | — | 測定不可 |\n| 引き分けの適合率 | — | — | 測定不可 |\n| スコア的中(Top1) | — | — | 測定不可 |\n| スコア的中(Top3) | — | — | 測定不可 |\n| 両チーム得点(BTTS) | — | — | 測定不可 |\n| Over/Under 2.5 | — | — | 測定不可 |\n| 総得点の平均絶対誤差 | — | — | 測定不可 |\n\n検証に使った過去試合: 674件","leagueTableJa":"| リーグ | 試合数 | LogLoss(現行→候補) | 的中率(現行→候補) | 判定 |\n|---|---|---|---|---|\n| ラ・リーガ | 225 | 1.7419→1.0273 | 25.8%→44% | 改善 |\n| ブンデスリーガ | 225 | 1.8356→1.0318 | 28.4%→42.7% | 改善 |\n| プレミアリーグ | 224 | 1.759→1.0248 | 28.6%→46.9% | 改善 |\n\n各リーグの数字は、時系列の前向き検証(その試合より前の試合だけで学習したレーティングと重み)で測ったものです。\n全体: 検証674件・LogLoss 1.7789→1.028(改善 0.75087・z=13.54)","leaguesMeasured":null,"leaguesImproved":null,"significantlyWorseLeagues":null,"overallPairedLogLoss":null,"vsBaseline":{"baselineEval":{"measurable":true,"sampleSize":405,"accuracyPct":26.4,"logLoss":1.7763,"brier":0.9672,"scorelineTop1Pct":7.2,"scorelineTop3Pct":19,"bttsAccuracyPct":44.9,"overUnderAccuracyPct":43.5,"totalGoalsMae":1.491,"drawRecallPct":9.2,"drawPrecisionPct":28.6,"drawPredictedCount":28,"drawActualCount":87},"currentEval":{"measurable":true,"sampleSize":405,"accuracyPct":48.4,"logLoss":1.0208,"brier":0.6108,"scorelineTop1Pct":10.6,"scorelineTop3Pct":27.9,"bttsAccuracyPct":54.6,"overUnderAccuracyPct":42.2,"totalGoalsMae":1.481,"drawRecallPct":2.3,"drawPrecisionPct":18.2,"drawPredictedCount":11,"drawActualCount":87},"comparisonJa":"| 指標 | 旧 | 新 | 変化 |\n|---|---|---|---|\n| 的中率(1X2) | 26.4% | 48.4% | ✅ +22% |\n| LogLoss | 1.7763 | 1.0208 | ✅ -0.7555 |\n| Brier Score | 0.9672 | 0.6108 | ✅ -0.3564 |\n| 引き分けの再現率 | 9.2% | 2.3% | ⚠️ -6.9% |\n| 引き分けの適合率 | 28.6% | 18.2% | ⚠️ -10.4% |\n| スコア的中(Top1) | 7.2% | 10.6% | ✅ +3.4% |\n| スコア的中(Top3) | 19% | 27.9% | ✅ +8.9% |\n| 両チーム得点(BTTS) | 44.9% | 54.6% | ✅ +9.7% |\n| Over/Under 2.5 | 43.5% | 42.2% | ⚠️ -1.3% |\n| 総得点の平均絶対誤差 | 1.491点 | 1.481点 | ✅ -0.01点 |\n\n検証に使った過去試合: 405件","leagueTableJa":"| リーグ | 試合数 | LogLoss(旧→新) | Brier(旧→新) | 1X2 | 引分再現 | BTTS | O/U | 総得点誤差 | 判定 |\n|---|---|---|---|---|---|---|---|---|---|\n| プレミアリーグ | 135 | 1.7547→1.0078 | 0.9712→0.6036 | 25.9%→50.4% | 9.4%→3.1% | 52.6%→53.3% | 51.1%→52.6% | 1.228→1.22 | 有意に改善 |\n| ラ・リーガ | 135 | 1.685→1.0228 | 0.9383→0.6088 | 25.2%→48.9% | 7.7%→0% | 42.2%→56.3% | 33.3%→33.3% | 1.627→1.593 | 有意に改善 |\n| ブンデスリーガ | 135 | 1.8891→1.0318 | 0.9921→0.62 | 28.1%→45.9% | 10.3%→3.4% | 40%→54.1% | 45.9%→40.7% | 1.619→1.631 | 有意に改善 |\n\n測定できた3リーグ中、3リーグで改善、0リーグで悪化。統計的に有意に悪化したリーグは0件。\n全体の対応のある検定: LogLossの平均差 -0.75546(95%信頼区間 [-0.89589, -0.61504])→ 有意に改善","overallPairedLogLoss":{"measurable":true,"n":405,"meanDelta":-0.75546,"stdError":0.07164,"z":-10.54459,"ci95":[-0.89589,-0.61504],"significantlyBetter":true,"significantlyWorse":false,"verdictJa":"有意に改善"},"noteJa":"改修前のモデルと現在のモデルの比較です。採用の可否にかかわらず毎日記録しています。"},"newParams":{"homeBase":1.3702863306861013,"awayBase":1.170745619711988,"sensitivity":0.01498647120900004,"goalRateSensitivity":0.08726302243807565,"injurySensitivity":0,"standingsSensitivity":-0.037739584181814945,"headToHeadSensitivity":0.12694593945139943,"fatigueSensitivity":0.011008616544074812,"venueSensitivity":0.05231824355087511,"suspensionSensitivity":0,"xgSensitivity":0,"topScorerSensitivity":0,"marketSensitivity":0,"ratingSensitivity":0,"ratingSumSensitivity":0,"clubEloSensitivity":0,"squadRatingSensitivity":0,"ownEloSensitivity":0,"restSensitivity":0.0015706731169906618,"euroLoadSensitivity":0,"stakesSensitivity":0,"managerNewSensitivity":0,"xiRatingSensitivity":0,"derbySumSensitivity":0,"attackSumSensitivity":0.012110515819472312,"concededSumSensitivity":0.007786430684380008,"fatigueSumSensitivity":-0.010951186081147313,"xgSumSensitivity":0,"rho":0.012454157320690482,"modelForm":"add","drawBand":0.03},"gateMode":"cv","cv":{"scheme":"forward","folds":4,"n":674,"pooledGain":0.75087,"pooledSe":0.05545,"z":13.54,"baseLogLoss":1.7789,"candLogLoss":1.028,"accBasePct":27.6,"accCandPct":44.5,"accDeltaPt":16.9,"foldsWithCandidate":2,"positiveFolds":2,"perFold":[{"fold":1,"skipped":true},{"fold":2,"train":673,"valid":337,"candidate":true,"gain":0.74319},{"fold":3,"train":1010,"valid":337,"candidate":true,"gain":0.75856}],"passed":true,"reasonJa":"検証674件を束ねて、改善0.7509・z=13.54・改善した区間2/2・的中率の変化+16.9pt。条件をすべて満たしました。","keys":["sensitivity","goalRateSensitivity","standingsSensitivity","headToHeadSensitivity","fatigueSensitivity","venueSensitivity","restSensitivity","attackSumSensitivity","concededSumSensitivity","fatigueSumSensitivity","rho","homeBase","awayBase"],"ratingFits":[{"block":1,"rows":336,"available":false,"teams":0},{"block":2,"rows":673,"available":false,"teams":0},{"block":3,"rows":1010,"available":false,"teams":0}],"minGain":0.001,"minZ":1.64,"accTolPt":0.5,"byLeague":[{"leagueId":140,"leagueJa":"ラ・リーガ","n":225,"baseLogLoss":1.7419,"candLogLoss":1.0273,"gain":0.7146,"z":7.42,"baseAccuracyPct":25.8,"candAccuracyPct":44,"verdictJa":"改善"},{"leagueId":78,"leagueJa":"ブンデスリーガ","n":225,"baseLogLoss":1.8356,"candLogLoss":1.0318,"gain":0.8038,"z":8.09,"baseAccuracyPct":28.4,"candAccuracyPct":42.7,"verdictJa":"改善"},{"leagueId":39,"leagueJa":"プレミアリーグ","n":224,"baseLogLoss":1.759,"candLogLoss":1.0248,"gain":0.7342,"z":7.93,"baseAccuracyPct":28.6,"candAccuracyPct":46.9,"verdictJa":"改善"}],"noteJa":"時系列4ブロックの前向き検証。各ブロックの試合には、それより前の試合だけで学習したレーティングと重みを当てています(標本外)。"},"ownRecordsGuard":{"checked":false,"ok":true,"n":0,"reasonJa":"自社予想の記録が0件で、確認に必要な100件に達していないため、この確認は行っていません。"},"holdoutBaseEval":{"sampleSize":405,"logLoss":1.7974,"brier":0.9672,"accuracyPct":26.4},"drawByLeague":{"ran":true,"change":"none","saved":null,"adopted":false,"rhoOffset":null,"band":null,"baseRho":0.0125,"baseBand":0.03,"cv":{"rho":{"n":337,"gain":-0.003,"se":0.00205,"z":-1.47,"baseLogLoss":1.0329,"candLogLoss":1.0359,"foldsWithCandidate":1,"positiveFolds":0,"minGain":0.0003,"minZ":1.64,"passed":false},"band":{"n":337,"gainPt":-1.19,"z":-1.27,"accBasePct":46.6,"accCandPct":45.4,"foldsWithCandidate":1,"positiveFolds":0,"minGainPt":0.4,"minZ":1.64,"passed":false}},"groups":[{"group":0,"labelJa":"引き分けが予想より少ない大会","leagues":[39],"n":447,"drawActualPct":23.5,"drawPredPct":25.5,"rhoOffset":0.065,"band":0.1,"rhoOffsetUsed":0,"bandUsed":0.03},{"group":1,"labelJa":"引き分けがほぼ予想どおりの大会","leagues":[78],"n":450,"drawActualPct":24,"drawPredPct":25.4,"rhoOffset":0.06,"band":0.03,"rhoOffsetUsed":0,"bandUsed":0.03},{"group":2,"labelJa":"引き分けが予想より多い大会","leagues":[140],"n":450,"drawActualPct":24.9,"drawPredPct":25.3,"rhoOffset":0.02,"band":0.03,"rhoOffsetUsed":0,"bandUsed":0.03}],"guard":null,"reasonJa":"過去試合1347件で、大会を引き分けの出方で3つの群に分け、群ごとの ρ のずれと引き分け帯を、前の時期だけで決めて次の時期で確かめました(前向きの交差検証)。群ごとの ρ のずれは、検証337件で LogLoss の改善が-0.003・z=-1.47・改善した時期0/1で、採用の条件(改善0.0003以上・z 1.64以上・ほぼ全部の時期で改善)を満たしませんでした。群ごとの引き分け帯は、検証337件で的中率の変化が-1.19pt・z=-1.27で、採用の条件(+0.4pt以上・z 1.64以上・ほぼ全部の時期で改善)を満たしませんでした。引き分けの調整は入れていません。"},"drawFittedTable":{"v":1,"groups":{"39":0,"78":1,"140":2},"rhoOffset":[0.065,0.06,0.02],"band":[0.1,0.03,0.03]},"ungated":{"source":"full","keys":["sensitivity","goalRateSensitivity","standingsSensitivity","headToHeadSensitivity","fatigueSensitivity","venueSensitivity","restSensitivity","attackSumSensitivity","concededSumSensitivity","fatigueSumSensitivity","rho","homeBase","awayBase"],"weights":{"sensitivity":0.01498647120900004,"goalRateSensitivity":0.08726302243807565,"standingsSensitivity":-0.037739584181814945,"headToHeadSensitivity":0.12694593945139943,"fatigueSensitivity":0.011008616544074812,"venueSensitivity":0.05231824355087511,"restSensitivity":0.0015706731169906618,"attackSumSensitivity":0.012110515819472312,"concededSumSensitivity":0.007786430684380008,"fatigueSumSensitivity":-0.010951186081147313,"rho":0.012454157320690482,"homeBase":1.3702863306861013,"awayBase":1.170745619711988}},"crashGuard":{"safeMode":false,"since":null,"until":null,"reasonJa":null,"strikes":0,"previousAttempt":null},"method":"corpus_cv","leagueChecks":{"total":16,"ok":0,"rejected":16,"pending":0,"rows":[{"id":286,"nameJa":"セルビア・スーペルリーガ","status":"rejected","notFound":true,"apiName":null,"apiCountry":null,"checkedAt":"2027-03-04T07:00:00.000Z","reasonJa":"ID 286(セルビア・スーペルリーガ)は、照合先の応答に見つかりませんでした。学習には使いません(3日後にもう一度照合します)。"},{"id":119,"nameJa":"デンマーク・スーペルリーガ","status":"rejected","notFound":true,"apiName":null,"apiCountry":null,"checkedAt":"2027-03-04T07:00:00.000Z","reasonJa":"ID 119(デンマーク・スーペルリーガ)は、照合先の応答に見つかりませんでした。学習には使いません(3日後にもう一度照合します)。"},{"id":383,"nameJa":"イスラエル・プレミアリーグ","status":"rejected","notFound":true,"apiName":null,"apiCountry":null,"checkedAt":"2027-03-04T07:00:00.000Z","reasonJa":"ID 383(イスラエル・プレミアリーグ)は、照合先の応答に見つかりませんでした。学習には使いません(3日後にもう一度照合します)。"},{"id":207,"nameJa":"スイス・スーパーリーグ","status":"rejected","notFound":true,"apiName":null,"apiCountry":null,"checkedAt":"2027-03-04T07:00:00.000Z","reasonJa":"ID 207(スイス・スーパーリーグ)は、照合先の応答に見つかりませんでした。学習には使いません(3日後にもう一度照合します)。"},{"id":179,"nameJa":"スコティッシュ・プレミアシップ","status":"rejected","notFound":true,"apiName":null,"apiCountry":null,"checkedAt":"2027-03-04T07:00:00.000Z","reasonJa":"ID 179(スコティッシュ・プレミアシップ)は、照合先の応答に見つかりませんでした。学習には使いません(3日後にもう一度照合します)。"},{"id":106,"nameJa":"ポーランド・エクストラクラサ","status":"rejected","notFound":true,"apiName":null,"apiCountry":null,"checkedAt":"2027-03-04T07:00:00.000Z","reasonJa":"ID 106(ポーランド・エクストラクラサ)は、照合先の応答に見つかりませんでした。学習には使いません(3日後にもう一度照合します)。"},{"id":253,"nameJa":"MLS(メジャーリーグサッカー)","status":"rejected","notFound":true,"apiName":null,"apiCountry":null,"checkedAt":"2027-03-04T07:00:00.000Z","reasonJa":"ID 253(MLS(メジャーリーグサッカー))は、照合先の応答に見つかりませんでした。学習には使いません(3日後にもう一度照合します)。"},{"id":197,"nameJa":"ギリシャ・スーパーリーグ","status":"rejected","notFound":true,"apiName":null,"apiCountry":null,"checkedAt":"2027-03-04T07:00:00.000Z","reasonJa":"ID 197(ギリシャ・スーパーリーグ)は、照合先の応答に見つかりませんでした。学習には使いません(3日後にもう一度照合します)。"},{"id":345,"nameJa":"チェコ・1部リーグ","status":"rejected","notFound":true,"apiName":null,"apiCountry":null,"checkedAt":"2027-03-04T07:00:00.000Z","reasonJa":"ID 345(チェコ・1部リーグ)は、照合先の応答に見つかりませんでした。学習には使いません(3日後にもう一度照合します)。"},{"id":141,"nameJa":"スペイン2部(ラ・リーガ2)","status":"rejected","notFound":true,"apiName":null,"apiCountry":null,"checkedAt":"2027-03-04T07:00:00.000Z","reasonJa":"ID 141(スペイン2部(ラ・リーガ2))は、照合先の応答に見つかりませんでした。学習には使いません(3日後にもう一度照合します)。"},{"id":419,"nameJa":"アゼルバイジャン・プレミアリーグ","status":"rejected","notFound":true,"apiName":null,"apiCountry":null,"checkedAt":"2027-03-04T07:00:00.000Z","reasonJa":"ID 419(アゼルバイジャン・プレミアリーグ)は、照合先の応答に見つかりませんでした。学習には使いません(3日後にもう一度照合します)。"},{"id":113,"nameJa":"スウェーデン・アルスヴェンスカン","status":"rejected","notFound":true,"apiName":null,"apiCountry":null,"checkedAt":"2027-03-04T07:00:00.000Z","reasonJa":"ID 113(スウェーデン・アルスヴェンスカン)は、照合先の応答に見つかりませんでした。学習には使いません(3日後にもう一度照合します)。"},{"id":103,"nameJa":"ノルウェー・エリテセリエン","status":"rejected","notFound":true,"apiName":null,"apiCountry":null,"checkedAt":"2027-03-04T07:00:00.000Z","reasonJa":"ID 103(ノルウェー・エリテセリエン)は、照合先の応答に見つかりませんでした。学習には使いません(3日後にもう一度照合します)。"},{"id":79,"nameJa":"ブンデスリーガ2部","status":"rejected","notFound":true,"apiName":null,"apiCountry":null,"checkedAt":"2027-03-04T07:00:00.000Z","reasonJa":"ID 79(ブンデスリーガ2部)は、照合先の応答に見つかりませんでした。学習には使いません(3日後にもう一度照合します)。"},{"id":210,"nameJa":"クロアチア・HNL","status":"rejected","notFound":true,"apiName":null,"apiCountry":null,"checkedAt":"2027-03-04T07:00:00.000Z","reasonJa":"ID 210(クロアチア・HNL)は、照合先の応答に見つかりませんでした。学習には使いません(3日後にもう一度照合します)。"},{"id":271,"nameJa":"ハンガリー・NB I","status":"rejected","notFound":true,"apiName":null,"apiCountry":null,"checkedAt":"2027-03-04T07:00:00.000Z","reasonJa":"ID 271(ハンガリー・NB I)は、照合先の応答に見つかりませんでした。学習には使いません(3日後にもう一度照合します)。"}]},"leagueCheckErrors":[],"leaguesInDataset":15,"droppedOldest":0,"v105":{"ready":false,"rebuilt":null,"coverage":{"rows":1347,"ownElo":0,"restDays":1347,"euroLoad":0,"stakes":0,"derby":0},"enrichMapFixtures":0,"guardRecords":0,"guardEnriched":0},"aCheck":null,"corpusByLeague":{"partial":false,"byLeague":{"39":{"n":447,"to":"2027-03-03","season":2026,"seasonN":240},"78":{"n":450,"to":"2027-03-03","season":2026,"seasonN":240},"140":{"n":450,"to":"2027-03-03","season":2026,"seasonN":240}}}},"savedKeys":["learn:model:baseline","learn:modeltuning:log","learn:ratings:ranks:latest","learn:ratings:v1","learn:teamstats:v1","learn:weights"],"saved":{"learn:model:baseline":{"homeBase":1.35,"awayBase":1.15,"sensitivity":-0.3,"goalRateSensitivity":-0.2,"injurySensitivity":0,"standingsSensitivity":-0.2,"headToHeadSensitivity":0,"fatigueSensitivity":0,"venueSensitivity":0,"suspensionSensitivity":0,"xgSensitivity":0,"topScorerSensitivity":0,"attackSumSensitivity":0,"concededSumSensitivity":0,"fatigueSumSensitivity":0,"xgSumSensitivity":0,"ratingSensitivity":0,"ratingSumSensitivity":0,"clubEloSensitivity":0,"squadRatingSensitivity":0,"ownEloSensitivity":0,"restSensitivity":0,"euroLoadSensitivity":0,"stakesSensitivity":0,"managerNewSensitivity":0,"xiRatingSensitivity":0,"derbySumSensitivity":0,"marketSensitivity":0,"rho":0,"marketBlend":0,"version":7},"learn:modeltuning:log":null,"learn:ratings:ranks:latest":{"weekKey":"2027-03-01","ranks":{"1000":4,"1001":18,"1002":25,"1003":6,"1004":14,"1005":32,"1006":43,"1007":30,"1008":35,"1009":37,"1010":8,"1011":20,"1012":44,"1013":17,"1014":5,"1015":47,"1100":15,"1101":1,"1102":28,"1103":23,"1104":27,"1105":16,"1106":33,"1107":38,"1108":9,"1109":24,"1110":46,"1111":7,"1112":41,"1113":42,"1114":26,"1115":29,"1200":3,"1201":12,"1202":34,"1203":13,"1204":19,"1205":2,"1206":31,"1207":45,"1208":48,"1209":36,"1210":21,"1211":11,"1212":10,"1213":39,"1214":40,"1215":22}},"learn:ratings:v1":{"available":true,"xgAlpha":0,"byTeam":{"1000":{"att":0.145,"def":0.459,"n":52},"1001":{"att":-0.066,"def":0.239,"n":55},"1002":{"att":-0.053,"def":0.123,"n":57},"1003":{"att":-0.019,"def":0.548,"n":56},"1004":{"att":-0.178,"def":0.431,"n":57},"1005":{"att":0.128,"def":-0.285,"n":57},"1006":{"att":-0.298,"def":-0.259,"n":57},"1007":{"att":-0.296,"def":0.192,"n":57},"1008":{"att":-0.156,"def":-0.128,"n":56},"1009":{"att":-0.1,"def":-0.234,"n":56},"1010":{"att":0.277,"def":0.16,"n":55},"1011":{"att":-0.127,"def":0.278,"n":56},"1012":{"att":-0.319,"def":-0.268,"n":56},"1013":{"att":-0.063,"def":0.239,"n":57},"1014":{"att":0.333,"def":0.242,"n":54},"1015":{"att":-0.502,"def":-0.415,"n":56},"1100":{"att":0.307,"def":-0.08,"n":56},"1101":{"att":0.345,"def":0.387,"n":57},"1102":{"att":0.24,"def":-0.224,"n":57},"1103":{"att":0.089,"def":0.011,"n":57},"1104":{"att":0.461,"def":-0.422,"n":57},"1105":{"att":0.166,"def":0.044,"n":56},"1106":{"att":-0.163,"def":-0.035,"n":57},"1107":{"att":-0.127,"def":-0.229,"n":55},"1108":{"att":0.25,"def":0.094,"n":57},"1109":{"att":0.21,"def":-0.125,"n":57},"1110":{"att":-0.405,"def":-0.319,"n":57},"1111":{"att":0.27,"def":0.235,"n":57},"1112":{"att":-0.492,"def":0.045,"n":56},"1113":{"att":-0.161,"def":-0.392,"n":56},"1114":{"att":-0.125,"def":0.182,"n":52},"1115":{"att":-0.018,"def":-0.032,"n":56},"1200":{"att":0.454,"def":0.187,"n":57},"1201":{"att":-0.236,"def":0.534,"n":57},"1202":{"att":-0.013,"def":-0.217,"n":56},"1203":{"att":0.255,"def":0.012,"n":57},"1204":{"att":0.261,"def":-0.106,"n":57},"1205":{"att":0.679,"def":0.049,"n":57},"1206":{"att":0.013,"def":-0.119,"n":56},"1207":{"att":-0.391,"def":-0.24,"n":56},"1208":{"att":-0.538,"def":-0.448,"n":57},"1209":{"att":-0.066,"def":-0.24,"n":55},"1210":{"att":-0.136,"def":0.285,"n":56},"1211":{"att":0.383,"def":-0.066,"n":56},"1212":{"att":0.093,"def":0.251,"n":57},"1213":{"att":-0.432,"def":0.067,"n":54},"1214":{"att":-0.155,"def":-0.257,"n":57},"1215":{"att":0.27,"def":-0.152,"n":55}},"mu":0.292,"homeAdv":0.135,"homeAdvMode":"global","homeAdvByLeague":null,"matchesUsed":1347,"teamsRated":48,"minMatches":40,"coreIterations":1,"teamsDropped":0,"reasonJa":null},"learn:teamstats:v1":{"available":true,"byTeam":{"1000":{"n":52,"bttsRate":0.5,"csRate":0.365,"ftsRate":0.192,"over25Rate":0.538,"gfAvg":1.712,"gaAvg":0.865,"totalAvg":2.577,"totalSd":1.446,"volPct":18},"1001":{"n":55,"bttsRate":0.418,"csRate":0.364,"ftsRate":0.309,"over25Rate":0.4,"gfAvg":1.382,"gaAvg":1,"totalAvg":2.382,"totalSd":1.679,"volPct":47},"1002":{"n":57,"bttsRate":0.544,"csRate":0.246,"ftsRate":0.246,"over25Rate":0.491,"gfAvg":1.368,"gaAvg":1.421,"totalAvg":2.789,"totalSd":1.652,"volPct":39},"1003":{"n":56,"bttsRate":0.5,"csRate":0.357,"ftsRate":0.25,"over25Rate":0.464,"gfAvg":1.5,"gaAvg":1.125,"totalAvg":2.625,"totalSd":1.738,"volPct":55},"1004":{"n":57,"bttsRate":0.351,"csRate":0.368,"ftsRate":0.404,"over25Rate":0.316,"gfAvg":0.912,"gaAvg":1.053,"totalAvg":1.965,"totalSd":1.35,"volPct":7},"1005":{"n":57,"bttsRate":0.667,"csRate":0.193,"ftsRate":0.14,"over25Rate":0.684,"gfAvg":1.719,"gaAvg":1.807,"totalAvg":3.526,"totalSd":1.634,"volPct":36},"1006":{"n":57,"bttsRate":0.596,"csRate":0.14,"ftsRate":0.316,"over25Rate":0.491,"gfAvg":0.947,"gaAvg":1.632,"totalAvg":2.579,"totalSd":1.337,"volPct":5},"1007":{"n":57,"bttsRate":0.351,"csRate":0.333,"ftsRate":0.439,"over25Rate":0.333,"gfAvg":1.053,"gaAvg":1.053,"totalAvg":2.105,"totalSd":1.459,"volPct":20},"1008":{"n":56,"bttsRate":0.518,"csRate":0.161,"ftsRate":0.375,"over25Rate":0.482,"gfAvg":0.964,"gaAvg":1.821,"totalAvg":2.786,"totalSd":1.687,"volPct":49},"1009":{"n":56,"bttsRate":0.536,"csRate":0.214,"ftsRate":0.286,"over25Rate":0.643,"gfAvg":1.411,"gaAvg":1.839,"totalAvg":3.25,"totalSd":1.835,"volPct":70},"1010":{"n":55,"bttsRate":0.618,"csRate":0.309,"ftsRate":0.109,"over25Rate":0.582,"gfAvg":2.018,"gaAvg":0.945,"totalAvg":2.964,"totalSd":1.361,"volPct":11},"1011":{"n":56,"bttsRate":0.393,"csRate":0.393,"ftsRate":0.339,"over25Rate":0.411,"gfAvg":1.339,"gaAvg":0.964,"totalAvg":2.304,"totalSd":1.523,"volPct":24},"1012":{"n":56,"bttsRate":0.5,"csRate":0.232,"ftsRate":0.375,"over25Rate":0.464,"gfAvg":0.982,"gaAvg":1.571,"totalAvg":2.554,"totalSd":1.668,"volPct":43},"1013":{"n":57,"bttsRate":0.509,"csRate":0.368,"ftsRate":0.175,"over25Rate":0.386,"gfAvg":1.456,"gaAvg":1.088,"totalAvg":2.544,"totalSd":1.666,"volPct":41},"1014":{"n":54,"bttsRate":0.481,"csRate":0.352,"ftsRate":0.167,"over25Rate":0.537,"gfAvg":1.815,"gaAvg":1.074,"totalAvg":2.889,"totalSd":1.356,"volPct":9},"1015":{"n":56,"bttsRate":0.5,"csRate":0.161,"ftsRate":0.411,"over25Rate":0.554,"gfAvg":0.893,"gaAvg":2.089,"totalAvg":2.982,"totalSd":1.706,"volPct":51},"1100":{"n":56,"bttsRate":0.679,"csRate":0.232,"ftsRate":0.107,"over25Rate":0.732,"gfAvg":2.161,"gaAvg":1.554,"totalAvg":3.714,"totalSd":1.77,"volPct":64},"1101":{"n":57,"bttsRate":0.561,"csRate":0.386,"ftsRate":0.088,"over25Rate":0.684,"gfAvg":2.386,"gaAvg":0.982,"totalAvg":3.368,"totalSd":1.763,"volPct":60},"1102":{"n":57,"bttsRate":0.719,"csRate":0.158,"ftsRate":0.158,"over25Rate":0.632,"gfAvg":1.86,"gaAvg":1.842,"totalAvg":3.702,"totalSd":2.077,"volPct":86},"1103":{"n":57,"bttsRate":0.702,"csRate":0.158,"ftsRate":0.175,"over25Rate":0.754,"gfAvg":1.684,"gaAvg":1.561,"totalAvg":3.246,"totalSd":1.315,"volPct":3},"1104":{"n":57,"bttsRate":0.702,"csRate":0.175,"ftsRate":0.123,"over25Rate":0.754,"gfAvg":2.474,"gaAvg":2.018,"totalAvg":4.491,"totalSd":2.4,"volPct":97},"1105":{"n":56,"bttsRate":0.625,"csRate":0.232,"ftsRate":0.179,"over25Rate":0.554,"gfAvg":1.714,"gaAvg":1.429,"totalAvg":3.143,"totalSd":1.894,"volPct":74},"1106":{"n":57,"bttsRate":0.544,"csRate":0.211,"ftsRate":0.281,"over25Rate":0.614,"gfAvg":1.123,"gaAvg":1.895,"totalAvg":3.018,"totalSd":1.527,"volPct":26},"1107":{"n":55,"bttsRate":0.509,"csRate":0.236,"ftsRate":0.327,"over25Rate":0.473,"gfAvg":1.236,"gaAvg":1.764,"totalAvg":3,"totalSd":1.926,"volPct":82},"1108":{"n":57,"bttsRate":0.667,"csRate":0.193,"ftsRate":0.175,"over25Rate":0.579,"gfAvg":1.825,"gaAvg":1.561,"totalAvg":3.386,"totalSd":1.917,"volPct":80},"1109":{"n":57,"bttsRate":0.702,"csRate":0.123,"ftsRate":0.193,"over25Rate":0.684,"gfAvg":1.754,"gaAvg":1.877,"totalAvg":3.632,"totalSd":1.813,"volPct":66},"1110":{"n":57,"bttsRate":0.579,"csRate":0.123,"ftsRate":0.351,"over25Rate":0.491,"gfAvg":0.965,"gaAvg":2.053,"totalAvg":3.018,"totalSd":1.732,"volPct":53},"1111":{"n":57,"bttsRate":0.579,"csRate":0.333,"ftsRate":0.088,"over25Rate":0.526,"gfAvg":2.105,"gaAvg":1.035,"totalAvg":3.14,"totalSd":1.627,"volPct":32},"1112":{"n":56,"bttsRate":0.554,"csRate":0.143,"ftsRate":0.339,"over25Rate":0.429,"gfAvg":0.893,"gaAvg":1.714,"totalAvg":2.607,"totalSd":1.291,"volPct":1},"1113":{"n":56,"bttsRate":0.571,"csRate":0.143,"ftsRate":0.304,"over25Rate":0.661,"gfAvg":1.107,"gaAvg":2.286,"totalAvg":3.393,"totalSd":1.749,"volPct":57},"1114":{"n":52,"bttsRate":0.423,"csRate":0.385,"ftsRate":0.269,"over25Rate":0.385,"gfAvg":1.308,"gaAvg":1.115,"totalAvg":2.423,"totalSd":1.609,"volPct":30},"1115":{"n":56,"bttsRate":0.607,"csRate":0.161,"ftsRate":0.232,"over25Rate":0.554,"gfAvg":1.464,"gaAvg":1.393,"totalAvg":2.857,"totalSd":1.42,"volPct":16},"1200":{"n":57,"bttsRate":0.614,"csRate":0.263,"ftsRate":0.14,"over25Rate":0.649,"gfAvg":2.281,"gaAvg":1.561,"totalAvg":3.842,"totalSd":2.175,"volPct":93},"1201":{"n":57,"bttsRate":0.439,"csRate":0.386,"ftsRate":0.316,"over25Rate":0.456,"gfAvg":1.281,"gaAvg":0.982,"totalAvg":2.263,"totalSd":1.562,"volPct":28},"1202":{"n":56,"bttsRate":0.661,"csRate":0.143,"ftsRate":0.196,"over25Rate":0.679,"gfAvg":1.696,"gaAvg":1.929,"totalAvg":3.625,"totalSd":2.126,"volPct":91},"1203":{"n":57,"bttsRate":0.702,"csRate":0.193,"ftsRate":0.14,"over25Rate":0.684,"gfAvg":1.842,"gaAvg":1.526,"totalAvg":3.368,"totalSd":1.763,"volPct":60},"1204":{"n":57,"bttsRate":0.667,"csRate":0.211,"ftsRate":0.14,"over25Rate":0.632,"gfAvg":2.088,"gaAvg":1.614,"totalAvg":3.702,"totalSd":2.184,"volPct":95},"1205":{"n":57,"bttsRate":0.702,"csRate":0.228,"ftsRate":0.105,"over25Rate":0.789,"gfAvg":2.982,"gaAvg":1.456,"totalAvg":4.439,"totalSd":2.471,"volPct":99},"1206":{"n":56,"bttsRate":0.571,"csRate":0.161,"ftsRate":0.321,"over25Rate":0.554,"gfAvg":1.321,"gaAvg":1.768,"totalAvg":3.089,"totalSd":1.845,"volPct":72},"1207":{"n":56,"bttsRate":0.643,"csRate":0.125,"ftsRate":0.25,"over25Rate":0.589,"gfAvg":1.089,"gaAvg":2,"totalAvg":3.089,"totalSd":1.672,"volPct":45},"1208":{"n":57,"bttsRate":0.509,"csRate":0.211,"ftsRate":0.351,"over25Rate":0.509,"gfAvg":0.947,"gaAvg":1.93,"totalAvg":2.877,"totalSd":1.956,"volPct":84},"1209":{"n":55,"bttsRate":0.618,"csRate":0.218,"ftsRate":0.218,"over25Rate":0.655,"gfAvg":1.291,"gaAvg":2,"totalAvg":3.291,"totalSd":1.826,"volPct":68},"1210":{"n":56,"bttsRate":0.518,"csRate":0.339,"ftsRate":0.161,"over25Rate":0.393,"gfAvg":1.446,"gaAvg":1.107,"totalAvg":2.554,"totalSd":1.388,"volPct":14},"1211":{"n":56,"bttsRate":0.786,"csRate":0.161,"ftsRate":0.071,"over25Rate":0.75,"gfAvg":2.268,"gaAvg":1.821,"totalAvg":4.089,"totalSd":2.107,"volPct":89},"1212":{"n":57,"bttsRate":0.579,"csRate":0.228,"ftsRate":0.211,"over25Rate":0.579,"gfAvg":1.474,"gaAvg":1.509,"totalAvg":2.982,"totalSd":1.628,"volPct":34},"1213":{"n":54,"bttsRate":0.519,"csRate":0.241,"ftsRate":0.352,"over25Rate":0.444,"gfAvg":1.148,"gaAvg":1.426,"totalAvg":2.574,"totalSd":1.901,"volPct":76},"1214":{"n":57,"bttsRate":0.614,"csRate":0.123,"ftsRate":0.333,"over25Rate":0.632,"gfAvg":1.14,"gaAvg":2.123,"totalAvg":3.263,"totalSd":1.906,"volPct":78},"1215":{"n":55,"bttsRate":0.818,"csRate":0.127,"ftsRate":0.055,"over25Rate":0.745,"gfAvg":2.055,"gaAvg":1.636,"totalAvg":3.691,"totalSd":1.5,"volPct":22}},"overall":{"matches":1347,"bttsRate":0.577,"over25Rate":0.563,"totalAvg":3.08,"totalSd":1.839},"teamsCounted":48,"matchesUsed":1347,"minMatches":10,"reasonJa":null},"learn:weights":{"homeBase":1.3702863306861013,"awayBase":1.170745619711988,"sensitivity":0.01498647120900004,"goalRateSensitivity":0.08726302243807565,"injurySensitivity":0,"standingsSensitivity":-0.037739584181814945,"headToHeadSensitivity":0.12694593945139943,"fatigueSensitivity":0.011008616544074812,"venueSensitivity":0.05231824355087511,"suspensionSensitivity":0,"xgSensitivity":0,"topScorerSensitivity":0,"attackSumSensitivity":0.012110515819472312,"concededSumSensitivity":0.007786430684380008,"fatigueSumSensitivity":-0.010951186081147313,"xgSumSensitivity":0,"ratingSensitivity":0,"ratingSumSensitivity":0,"clubEloSensitivity":0,"squadRatingSensitivity":0,"ownEloSensitivity":0,"restSensitivity":0.0015706731169906618,"euroLoadSensitivity":0,"stakesSensitivity":0,"managerNewSensitivity":0,"xiRatingSensitivity":0,"derbySumSensitivity":0,"marketSensitivity":0,"rho":0.012454157320690482,"marketBlend":0,"version":8,"modelForm":"add","drawBand":0.03}}}}/*GOLDEN_END*/;

(async () => {
  console.log("v106.1: 毎日の学習のあいだも、サイトが止まらないようにする");

  // ======================================================================
  console.log("\n[A] 道具(learning/breath.js)");
  await t("A1 runSync は本体の return の値を返す・本体の中の例外はそのまま外に出る・isRunnable は「途中で止められる計算」だけを true にする", async () => {
    function* g(n) { let s = 0; for (let i = 0; i < n; i++) { s += i; yield; } return s; }
    assert.strictEqual(breath.runSync(g(10)), 45);
    assert.strictEqual(breath.runSync(g(0)), 0);
    function* boom() { yield; throw new Error("boom"); }
    assert.throws(() => breath.runSync(boom()), /boom/);
    await assert.rejects(() => breath.runAsync(boom()), /boom/);
    assert.strictEqual(breath.isRunnable(g(1)), true);
    for (const x of [null, undefined, 0, "", {}, [], { next: 1 }, { next() {} }, new Map(), { ...pm.EXTENDED_DEFAULT_WEIGHTS }]) assert.strictEqual(breath.isRunnable(x), false, String(x));
  });
  await t("A2 runAsync は runSync と同じ値を返し、長い計算では途中でサーバーに順番を返す(短い計算では返さない)", async () => {
    function* spin(ms) { const t0 = Date.now(); let n = 0; while (Date.now() - t0 < ms) { for (let i = 0; i < 2000; i++) n += i % 7; yield; } return "done"; }
    await breath.runAsync(spin(30)); // 数え始めをそろえる
    const b0 = breath.snapshot();
    assert.strictEqual(await breath.runAsync(spin(160)), "done");
    const b1 = breath.snapshot();
    assert.ok(b1.pauses - b0.pauses >= 4, `160ms の計算で順番を返した回数が少ない: ${b1.pauses - b0.pauses}`);
    assert.ok(b1.pauses - b0.pauses <= 30, `切れ目のたびに順番を返している(上限の時間を数えていない): ${b1.pauses - b0.pauses}`);
    assert.ok(b1.safePoints > b0.safePoints && b1.runs === b0.runs + 1);
    function* tiny() { yield; return 7; }
    await breath.breathe();
    await sleep(1);
    const c0 = breath.snapshot();
    // 直前に順番を返したばかりなので、すぐ終わる計算では返さない
    await breath.runAsync(spin(1));
    const c1 = breath.snapshot();
    assert.ok(c1.pauses - c0.pauses <= 1, "短い計算で何度も順番を返している");
    assert.strictEqual(await breath.runAsync(tiny()), 7);
  });
  await t("A3 runAsync で走らせた重みの学習のあいだ、ほかの処理(タイマー)に順番が回る。runSync では回らない(同じ計算で比べる)", async () => {
    const recs = W.records.concat(W.records.map((r) => ({ ...r }))); // 5,200件
    const opts = { keys: ["homeBase", "awayBase", "sensitivity", "goalRateSensitivity", "rho", "standingsSensitivity"], iterations: 10, sampleWeightOf: sw };
    await sleep(20);
    const p1 = startGapProbe();
    const t0 = Date.now();
    const a = pm.fitWeightsGradientDescent(recs, W0, opts);
    const syncMs = Date.now() - t0;
    await sleep(15);
    const gapSync = p1.stop();
    await sleep(20);
    const p2 = startGapProbe();
    const b = await breath.runAsync(pm.fitWeightsGradientDescentGen(recs, W0, opts));
    await sleep(15);
    const gapAsync = p2.stop();
    assert.deepStrictEqual(b, a);
    assert.ok(syncMs >= 150, `計算が短すぎて比べられない(${syncMs}ms)`);
    assert.ok(gapSync >= syncMs * 0.8, `同期の走らせ方なのに順番が回っている? gap=${gapSync} / ${syncMs}`);
    assert.ok(gapAsync < Math.max(120, syncMs * 0.35), `合間に順番が回っていない: gap=${gapAsync.toFixed(0)}ms(同期では ${gapSync.toFixed(0)}ms)`);
  });
  await t("A4 breathe は、短い計算を await でつないだ合計の時間で数える(1つ1つが短くても、合計が長ければ順番を返す)。LEARN_BREATHE=off では返さない", async () => {
    function* tiny() { let n = 0; for (let i = 0; i < 20000; i++) n += i % 5; yield; return n; }
    await breath.breathe(); await sleep(1);
    const b0 = breath.snapshot();
    const t0 = Date.now();
    while (Date.now() - t0 < 120) await breath.runAsync(tiny());
    const b1 = breath.snapshot();
    assert.ok(b1.pauses - b0.pauses >= 3, `短い計算の連続で順番を返していない: ${b1.pauses - b0.pauses}`);
    const t1 = Date.now(); let loops = 0;
    const d0 = breath.snapshot();
    while (Date.now() - t1 < 80) { let n = 0; for (let i = 0; i < 20000; i++) n += i % 5; loops++; await breath.breathe(); }
    const dp = breath.snapshot().pauses - d0.pauses;
    assert.ok(dp >= 2 && loops > 5);
    assert.ok(dp <= 20 && dp < loops, `breathe が毎回順番を返している: ${dp} 回 / ${loops} 周`);
    process.env.LEARN_BREATHE = "off";
    try {
      assert.strictEqual(breath.enabled(), false);
      const e0 = breath.snapshot();
      const t2 = Date.now();
      while (Date.now() - t2 < 60) { await breath.runAsync(tiny()); await breath.breathe(); }
      assert.strictEqual(breath.snapshot().pauses, e0.pauses, "off なのに順番を返している");
    } finally { delete process.env.LEARN_BREATHE; }
    assert.strictEqual(breath.enabled(), true);
    // 上限の時間は環境変数で変えられる(範囲の外・数でない値は既定に戻る)
    assert.strictEqual(breath.budgetMs(), breath.DEFAULT_BUDGET_MS);
    for (const [v, want] of [["30", 30], ["1", 1], ["200", 200], ["0", breath.DEFAULT_BUDGET_MS], ["201", breath.DEFAULT_BUDGET_MS], ["abc", breath.DEFAULT_BUDGET_MS]]) {
      process.env.LEARN_BREATHE_BUDGET_MS = v;
      try { assert.strictEqual(breath.budgetMs(), want, v); } finally { delete process.env.LEARN_BREATHE_BUDGET_MS; }
    }
  });
  await t("A5 見張り(startLoopWatch): 待ちを挟まない計算の長さが、その区間の「返事できなかった最長の時間」として取れる。区切ると 0 から数え直す", async () => {
    const w = breath.startLoopWatch();
    await sleep(80);
    const calm = w.mark();
    assert.ok(Number.isFinite(calm) && calm >= 0 && calm < 150, `何もしていないのに遅れが大きい: ${calm}`);
    await sleep(50);
    const t0 = Date.now(); let n = 0; while (Date.now() - t0 < 260) n += 1;
    await sleep(60);
    const blocked = w.mark();
    assert.ok(blocked >= 180 && blocked < 900, `260ms の固まりが取れていない: ${blocked}`);
    await sleep(80);
    const after = w.mark();
    assert.ok(after < 150, `区切ったあとに前の区間の値が残っている: ${after}`);
    // 長い計算の直後(タイマーが鳴り直す前)に区切っても、その計算の長さは、閉じた区間のものとして取れる。次の区間には持ち越さない
    const t1 = Date.now(); while (Date.now() - t1 < 220) n += 1;
    const right = w.mark();
    assert.ok(right >= 150 && right < 900, `直後に区切ると取りこぼす: ${right}`);
    await sleep(80);
    const next = w.stop();
    assert.ok(Number.isFinite(next) && next < 150, `前の区間の固まりが、次の区間にも数えられている: ${next}`);
    // 止めたあと: 何回呼んでもよい。「測っていない」= null を返す(止めてからの時間を、固まりとして数えない)
    await sleep(60);
    assert.strictEqual(w.stop(), null);
    assert.strictEqual(w.mark(), null);
    assert.strictEqual(breath.LOOP_WATCH_RESOLUTION_MS, 20);
  });

  await t("A6 切れ目から次の切れ目までの最長の時間(maxStepMs): 切れ目の粗い計算があると大きくなる。通信の待ちなど、計算していない時間は数えない", async () => {
    function* fine(ms) { const t0 = Date.now(); let n = 0; while (Date.now() - t0 < ms) { for (let i = 0; i < 2000; i++) n += i % 7; yield; } return n; }
    function* coarse() { yield; const t0 = Date.now(); let n = 0; while (Date.now() - t0 < 130) n += 1; yield; return n; }
    breath.resetMaxStep();
    assert.strictEqual(breath.snapshot().maxStepMs, 0);
    await breath.runAsync(fine(60));
    await sleep(150); // 計算していない時間(ここは数えない)
    await breath.runAsync(fine(40));
    const fineMax = breath.snapshot().maxStepMs;
    assert.ok(fineMax < 60, `細かい切れ目の計算なのに、区切りが長い(待ちの時間を数えている?): ${fineMax}ms`);
    await breath.runAsync(coarse());
    const coarseMax = breath.snapshot().maxStepMs;
    assert.ok(coarseMax >= 110 && coarseMax < 600, `切れ目の粗い計算(130ms)が取れていない: ${coarseMax}ms`);
    breath.resetMaxStep();
    assert.strictEqual(breath.snapshot().maxStepMs, 0);
    // 順番を返して待っていた時間(その間に、ほかの処理が 80ms 使った)は、区切りの時間に数えない
    const spin = (ms) => { const t0 = Date.now(); let n = 0; while (Date.now() - t0 < ms) n += 1; return n; };
    let otherRan = false;
    const tm = setTimeout(() => { otherRan = true; spin(80); }, 15);
    await breath.runAsync(fine(120));
    clearTimeout(tm);
    assert.strictEqual(otherRan, true, "ほかの処理が動いていない(確かめになっていない)");
    assert.ok(breath.snapshot().maxStepMs < 60, `順番を返して待っていた時間を、区切りの時間に数えている: ${breath.snapshot().maxStepMs}ms`);
    // 続けて計算してよい時間を長く(200ms)しても、細かい切れ目の計算の「区切り」は短いまま(区切り = 切れ目から次の切れ目まで。順番を返すまでの時間ではない)
    breath.resetMaxStep();
    process.env.LEARN_BREATHE_BUDGET_MS = "200";
    try { await breath.pause(); await breath.breathe(); await breath.runAsync(fine(320)); } finally { delete process.env.LEARN_BREATHE_BUDGET_MS; }
    assert.ok(breath.snapshot().maxStepMs < 60, `細かい切れ目の計算なのに、区切りが長い(計算の始めから数えている?): ${breath.snapshot().maxStepMs}ms`);
    breath.resetMaxStep();
    // 同期の走らせ方(runSync)と off の設定では数えない
    breath.runSync(coarse());
    process.env.LEARN_BREATHE = "off";
    try { await breath.runAsync(coarse()); } finally { delete process.env.LEARN_BREATHE; }
    assert.strictEqual(breath.snapshot().maxStepMs, 0);
    assert.ok(!("maxSliceMs" in breath.snapshot()) && typeof breath.resetMaxSlice === "undefined");
  });

  // ======================================================================
  console.log("\n[B] 計算の結果が変わっていない(v106 のコードで計算した値と同じ)");
  const computeGolden = () => {
    const g = {};
    g.rows = ROWS.length;
    g.nll = [0, 1, 5, 2047, 2048, 2049, 2600].map((n) => pm.computeNegativeLogLikelihood(W.records.slice(0, n), W0, { sampleWeightOf: sw }));
    g.nllPlain = pm.computeNegativeLogLikelihood(W.records, W0);
    g.fit = pm.fitWeightsGradientDescent(W.records.slice(0, 1200), W0, { iterations: 6, sampleWeightOf: sw });
    g.fitKeys = pm.fitWeightsGradientDescent(W.records, W0, { keys: ["homeBase", "awayBase", "sensitivity", "rho"], iterations: 5, pull: { strength: 0.3, anchorOf: (k) => (k === "sensitivity" ? 0.1 : 0) } });
    g.eff = pm.computeFeatureEffectiveness(W.records.slice(0, 900), { ...W0, venueSensitivity: 0.03 }, { sampleWeightOf: sw });
    const rt = tr.fitTeamRatings(ROWS, { nowMs: RUNAT.getTime(), perLeagueHomeAdv: true, iterations: 40 });
    g.ratings = { available: rt.available, mu: rt.mu, homeAdv: rt.homeAdv, teamsRated: rt.teamsRated, matchesUsed: rt.matchesUsed, homeAdvByLeague: rt.homeAdvByLeague, first: Object.entries(rt.byTeam).slice(0, 5) };
    g.cvBlocked = cv.crossValidate(W.records.slice(0, 1500), { folds: 5, scheme: "blocked", procedure: (train) => pm.fitWeightsGradientDescent(train, W0, { iterations: 3, keys: ["sensitivity", "homeBase", "rho"] }), lossOf, baseWeights: W0, groupOf: (r) => r.leagueId });
    g.evaluate = mb.evaluate(ROWS.slice(-600), W0);
    g.consistency = mb.consistencyReport(ROWS.slice(-600), W0, { ...W0, sensitivity: 0.2 }, { 39: "A", 140: "B", 78: "C" });
    const res = mt.corpusForwardCv(ROWS, W0, RUNAT, { xgAlpha: 0, xi: 0.0065 }, GATE);
    g.forward = { cv: res.cv, decision: res.decision, keys: res.keys, finalWeights: res.finalWeights, foldWeights: res.foldWeights, blocks: res.blocks, ratingFits: res.ratingFits, prepared3: res.prepared.slice(0, 3), preparedN: res.prepared.length };
    g.aCheck = mt.checkAOnCorpus(res.prepared, res.blocks, W0, { ...W0, sensitivity: -0.3 }, GATE);
    g.guard = mt.ownRecordsGuard(W.records.slice(0, 500), W0, { ...W0, sensitivity: 0.2 }, GATE);
    g.step = stripMs(mt.corpusCvGateStep(stepArgs()));
    g.stepAdopt = stripMs(mt.corpusCvGateStep(stepArgs({ base: BAD, corpusGate: GATE_A, guardRecords: [] })));
    g.stepGuard = stripMs(mt.corpusCvGateStep(stepArgs({ base: BAD, corpusGate: GATE_A })));
    const cr = dl.compactRows(res.prepared, W0);
    g.draw = dl.fitDrawByLeague(cr, { baseRho: -0.05, baseBand: 0.15, prevTable: null, guardRecords: W.records.slice(0, 300), guardWeights: W0, nowIso: RUNAT.toISOString(), opts: { folds: 5, minLeagueN: 100, minTrain: 300, minValid: 100, minN: 300 } });
    const cupIds = new Set();
    g.elo = oe.chooseParams(W.matches, { cupIds });
    const names = {}; for (const x of W.teams) names[x.id] = x.name;
    const v = mt.buildV105Context(W.matches, RUNAT, names);
    g.v105 = { meta: stripMs(v.meta), teams: Object.keys(v.eloTable.teams).length, firstTeam: Object.entries(v.eloTable.teams)[0], seasonNow: v.seasonNow, pre: v.eloPre.size };
    g.rows3 = ROWS.slice(100, 103);
    g.nightly = ch.learnNightly({ ownRecords: W.records.slice(0, 700), start: W0, champion: W0, opts: { iterations: 6 } });
    // 1,500件: 市場と混ぜる比率が、古い記録だけで学習した重みに左右される場面(比率を選ぶ用の学習を取り違えると、ここで値が変わる)
    g.nightly2 = ch.learnNightly({ ownRecords: W.records.slice(0, 1500), start: W0, champion: W0, opts: { iterations: 6 } });
    return JSON.parse(JSON.stringify(g));
  };
  // ④-b の全体(tuneModelOnHistory)を、採用まで進む設定で1回走らせた結果と、保存された中身。
  //   関門の1回ぶん(上の stepAdopt)は引き分け帯の探索を代わりの関数で済ませているが、こちらは本物の探索・採点・一貫性の報告・保存までを通る。
  //   走るたびに変わる欄(時刻・かかった時間・メモリ)は、名前で外す
  const TUNE_DROP = new Set(["ms", "fitMs", "memory", "memoryCheck", "at", "updatedAt", "builtAt", "savedAt", "fittedAt", "generatedAt", "elapsedMs", "durationMs"]);
  const stripTune = (o) => JSON.parse(JSON.stringify(o, (k, v) => (TUNE_DROP.has(k) ? undefined : (typeof v === "string" ? v.replace(/所要[\d.]+秒/g, "所要N秒") : v))));
  const computeGoldenTune = async () => {
    const st = makeStore();
    const deps = { upstashEnabled: true, upstashCmd: st.cmd, upstashGetJSON: st.getJSON, upstashSetJSON: st.setJSON };
    const coreIds = hb.DEFAULT_BACKFILL_LEAGUES.filter((l) => !l.verify).map((l) => l.id);
    await hb.saveDataset(deps, ROWS, { builtAt: new Date(RUNAT.getTime() - 3600000).toISOString(), leagues: coreIds, droppedOldest: 0 });
    await st.setJSON("learn:weights", { ...BAD, version: 7 });
    let out;
    try {
      out = await mt.tuneModelOnHistory({ ...deps, callApiFootball: async () => ({ response: [] }) }, { ...BAD, version: 7 }, RUNAT, { dateKey: "2026-12-23", guardRecords: [], corpusGate: { minN: 300, iterations: 5, folds: 4 } }); // 4つの時期に分ける = 最後の時期が 300件を超え、引き分け帯の探索が動く
    } finally { hb.setActivatedLeagues([]); }
    const keys = [...st.data.keys()].filter((k) => !/^learn:backfill/.test(k)).sort();
    const saved = {};
    for (const k of keys) saved[k] = await st.getJSON(k);
    return stripTune({ out, savedKeys: keys, saved });
  };
  if (process.env.V1061_PRINT_GOLDEN === "1") { process.stdout.write("\nGOLDEN_JSON=" + JSON.stringify({ ...computeGolden(), tune: await computeGoldenTune() }) + "\n"); process.exit(0); }
  if (process.env.V1061_PRINT_TUNE === "1") { process.stdout.write("\nTUNE_JSON=" + JSON.stringify(await computeGoldenTune()) + "\n"); process.exit(0); }
  let NOW = null;
  await t("B1 損失・重みの学習・特徴量の有効性が、v106 のコードで計算した値と最後の1桁まで同じ", async () => {
    assert.ok(GOLDEN && typeof GOLDEN === "object", "固定した値が入っていない");
    NOW = computeGolden();
    assert.strictEqual(NOW.rows, GOLDEN.rows);
    assert.deepStrictEqual(NOW.nll, GOLDEN.nll);
    assert.strictEqual(NOW.nllPlain, GOLDEN.nllPlain);
    assert.deepStrictEqual(NOW.fit, GOLDEN.fit);
    assert.deepStrictEqual(NOW.fitKeys, GOLDEN.fitKeys);
    assert.deepStrictEqual(NOW.eff, GOLDEN.eff);
  });
  await t("B2 チームのレーティング・交差検証・過去試合の採点が、v106 のコードで計算した値と同じ", async () => {
    if (!NOW) NOW = computeGolden();
    assert.deepStrictEqual(NOW.ratings, GOLDEN.ratings);
    assert.deepStrictEqual(NOW.cvBlocked, GOLDEN.cvBlocked);
    assert.deepStrictEqual(NOW.evaluate, GOLDEN.evaluate);
    assert.deepStrictEqual(NOW.consistency, GOLDEN.consistency);
  });
  await t("B3 過去試合の前向き交差検証(レーティング → 特徴量 → 重みの学習 → 検証)と、その関門の1回ぶんが、v106 のコードで計算した値と同じ", async () => {
    if (!NOW) NOW = computeGolden();
    assert.deepStrictEqual(NOW.forward, GOLDEN.forward);
    assert.deepStrictEqual(NOW.aCheck, GOLDEN.aCheck);
    assert.deepStrictEqual(NOW.guard, GOLDEN.guard);
    assert.deepStrictEqual(NOW.step, GOLDEN.step);
    // 採用まで進む場面(交差検証を通る → 自社の記録での確認 → 引き分け帯 → 引き分けの調整)
    assert.deepStrictEqual(NOW.stepAdopt, GOLDEN.stepAdopt);
    assert.deepStrictEqual(NOW.stepGuard, GOLDEN.stepGuard);
    assert.strictEqual(GOLDEN.stepAdopt.decision.adopt, true, "採用まで進む場面になっていない");
    assert.strictEqual(GOLDEN.stepAdopt.corpusCv.passed, true);
    assert.strictEqual(GOLDEN.stepGuard.ownGuard.checked, true, "自社の記録での確認まで進む場面になっていない");
  });
  await t("B4 引き分けの調整・自前Elo・試合の事情の材料・学習用の行・挑戦者の学習が、v106 のコードで計算した値と同じ", async () => {
    if (!NOW) NOW = computeGolden();
    assert.deepStrictEqual(NOW.draw, GOLDEN.draw);
    assert.deepStrictEqual(NOW.elo, GOLDEN.elo);
    assert.deepStrictEqual(NOW.v105, GOLDEN.v105);
    assert.deepStrictEqual(NOW.rows3, GOLDEN.rows3);
    assert.deepStrictEqual(NOW.nightly, GOLDEN.nightly);
    assert.deepStrictEqual(NOW.nightly2, GOLDEN.nightly2);
    assert.strictEqual(GOLDEN.nightly2.detail.blendBasis, "holdout");
    assert.ok(GOLDEN.nightly2.detail.marketBlend.to > 0, "市場と混ぜる比率が動く場面になっていない(確かめになっていない)");
  });

  await t("B5 過去試合の取得(backfillSeasons)の並べ替え: 日付を1回だけ読む書き方にしても、並びは以前の書き方(比べるたびに new Date)と完全に同じ", async () => {
    // 決まった乱数で、リーグ×シーズンごとの応答を作る(同じ日付・同じ時刻の試合が多い・日付が読めない試合・数値の日付・同じ試合の重複を混ぜる)
    let seed = 987654321; const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    const leagues = [{ id: 39, nameJa: "A" }, { id: 140, nameJa: "B" }, { id: 78, nameJa: "C" }];
    const bySeason = new Map(); let id = 1;
    for (const l of leagues) for (const season of [2024, 2025, 2026]) {
      const list = [];
      for (let i = 0; i < 700; i++) {
        const day = Math.floor(rnd() * 300);
        const date = i % 211 === 0 ? "not-a-date" : i % 197 === 0 ? Date.UTC(season, 7, 1) + day * 86400000 : new Date(Date.UTC(season, 7, 1) + day * 86400000 + (i % 4) * 7200000).toISOString().replace(".000Z", i % 3 ? "+00:00" : "Z");
        list.push({ fixture: { id: id++, date, status: { short: "FT" } }, teams: { home: { id: 1 + (i % 20), name: "H" }, away: { id: 30 + (i % 19), name: "A" } }, goals: { home: i % 4, away: i % 3 } });
      }
      // 同じ試合を、別のシーズンの応答にも入れる(重複は1つにまとめられる)
      if (bySeason.size) list.push(...[...bySeason.values()][0].slice(0, 15));
      bySeason.set(`${l.id}:${season}`, list);
    }
    const out = await hb.backfillSeasons({ callApiFootball: async (ep, q) => ({ response: bySeason.get(`${q.league}:${q.season}`) || [] }) }, { leagues, seasons: [2024, 2025, 2026] });
    // 以前の書き方で作った並び(取得した順に重複を除いてから、比べるたびに new Date)
    const all = [];
    for (const l of leagues) for (const season of [2024, 2025, 2026]) all.push(...(await hb.fetchSeason(async (ep, q) => ({ response: bySeason.get(`${q.league}:${q.season}`) || [] }), l.id, season)).matches);
    const seen = new Set(); const unique = [];
    for (const m of all) { if (seen.has(m.id)) continue; seen.add(m.id); unique.push(m); }
    const before = unique.map((m) => m.id);
    unique.sort((a, b) => new Date(a.date) - new Date(b.date));
    assert.ok(unique.length >= 6000 && unique.some((m) => m.date === "not-a-date") && unique.some((m) => typeof m.date === "number"), "確かめの材料が足りない");
    assert.notDeepStrictEqual(unique.map((m) => m.id), before, "並べ替えの前後で並びが同じ(確かめになっていない)");
    assert.strictEqual(out.matches.length, unique.length);
    assert.deepStrictEqual(out.matches.map((m) => m.id), unique.map((m) => m.id));
    assert.deepStrictEqual(out.matches, unique);
  });

  await t("B6 ④-b の全体(tuneModelOnHistory)を採用まで進む設定で走らせた結果と、保存された中身が、v106 のコードで走らせたものと同じ(本物の引き分け帯の探索・採点・一貫性の報告・保存を通る)", async () => {
    const now = await computeGoldenTune();
    assert.ok(GOLDEN.tune && GOLDEN.tune.out, "固定した値が入っていない");
    assert.strictEqual(GOLDEN.tune.out.ran, true); assert.strictEqual(GOLDEN.tune.out.adopted, true, "採用まで進む場面になっていない");
    assert.strictEqual(GOLDEN.tune.out.gateMode, "cv");
    assert.ok(GOLDEN.tune.out.drawBandDetail && Array.isArray(GOLDEN.tune.out.drawBandDetail.candidates) && GOLDEN.tune.out.drawBandDetail.candidates.length >= 5, "引き分け帯の探索が動いていない(確かめになっていない)");
    assert.deepStrictEqual(now.savedKeys, GOLDEN.tune.savedKeys);
    assert.deepStrictEqual(now.out, GOLDEN.tune.out);
    assert.deepStrictEqual(now.saved, GOLDEN.tune.saved);
  });

  // ======================================================================
  console.log("\n[C] 同期の走らせ方と、合間に返事をはさむ走らせ方で、結果が完全に同じ");
  const same = async (name, syncFn, genFn) => {
    const a = syncFn();
    const b = await breath.runAsync(genFn());
    assert.deepStrictEqual(stripMs(b), stripMs(a), name);
    const c = breath.runSync(genFn());
    assert.deepStrictEqual(stripMs(c), stripMs(a), name + "(runSync)");
  };
  await t("C1 損失・重みの学習・特徴量の有効性・交差検証(手続きがふつうの値を返す形/途中で止められる計算を返す形)", async () => {
    const R = W.records.slice(0, 1500), o = { iterations: 4, sampleWeightOf: sw };
    await same("nll", () => pm.computeNegativeLogLikelihood(W.records, W0, o), () => pm.computeNegativeLogLikelihoodGen(W.records, W0, o));
    await same("nll0", () => pm.computeNegativeLogLikelihood([], W0), () => pm.computeNegativeLogLikelihoodGen([], W0));
    await same("fit", () => pm.fitWeightsGradientDescent(R, W0, o), () => pm.fitWeightsGradientDescentGen(R, W0, o));
    await same("fitFew", () => pm.fitWeightsGradientDescent(R.slice(0, 3), W0, o), () => pm.fitWeightsGradientDescentGen(R.slice(0, 3), W0, o));
    await same("eff", () => pm.computeFeatureEffectiveness(R, W0, o), () => pm.computeFeatureEffectivenessGen(R, W0, o));
    const cvOpts = (proc) => ({ folds: 5, scheme: "forward", minValid: 20, minTrain: 20, procedure: proc, lossOf, baseWeights: W0, groupOf: (r) => r.leagueId });
    const plain = (train) => pm.fitWeightsGradientDescent(train, W0, { iterations: 3, keys: ["sensitivity", "rho"] });
    const stoppable = (train) => pm.fitWeightsGradientDescentGen(train, W0, { iterations: 3, keys: ["sensitivity", "rho"] });
    const a = cv.crossValidate(R, cvOpts(plain));
    assert.deepStrictEqual(await breath.runAsync(cv.crossValidateGen(R, cvOpts(stoppable))), a);
    assert.deepStrictEqual(await breath.runAsync(cv.crossValidateGen(R, cvOpts(plain))), a);
    assert.deepStrictEqual(cv.crossValidate(R, cvOpts(stoppable)), a, "同期の入口でも、途中で止められる計算を返す手続きを最後まで走らせる");
    // 手続きが例外を投げた折は「候補なし」(途中で止められる計算の中で投げても同じ)
    const boomA = cv.crossValidate(R.slice(0, 500), { folds: 3, scheme: "blocked", procedure: () => { throw new Error("boom"); }, lossOf, baseWeights: W0 });
    const boomB = await breath.runAsync(cv.crossValidateGen(R.slice(0, 500), { folds: 3, scheme: "blocked", procedure: function* () { yield; throw new Error("boom"); }, lossOf, baseWeights: W0 }));
    assert.deepStrictEqual(boomB, boomA);
    assert.ok(boomA.folds.every((f) => f.procError === "boom" && f.candidate === false));
  });
  await t("C2 レーティング・過去試合の採点・リーグ別の採点・一貫性の報告", async () => {
    for (const o of [{ nowMs: RUNAT.getTime(), iterations: 30 }, { nowMs: RUNAT.getTime(), iterations: 30, perLeagueHomeAdv: true, xgAlpha: 0.3 }, { iterations: 5 }]) {
      await same("ratings", () => tr.fitTeamRatings(ROWS, o), () => tr.fitTeamRatingsGen(ROWS, o));
    }
    await same("ratingsFew", () => tr.fitTeamRatings(ROWS.slice(0, 100), {}), () => tr.fitTeamRatingsGen(ROWS.slice(0, 100), {}));
    const T = ROWS.slice(-500);
    await same("evaluate", () => mb.evaluate(T, W0), () => mb.evaluateGen(T, W0));
    await same("evaluate0", () => mb.evaluate([], W0), () => mb.evaluateGen([], W0));
    await same("losses", () => mb.perMatchLosses(T, W0), () => mb.perMatchLossesGen(T, W0));
    await same("byLeague", () => mb.evaluateByLeague(T, W0, { 39: "A" }), () => mb.evaluateByLeagueGen(T, W0, { 39: "A" }));
    await same("consistency", () => mb.consistencyReport(T, W0, { ...W0, sensitivity: 0.2 }, {}), () => mb.consistencyReportGen(T, W0, { ...W0, sensitivity: 0.2 }, {}));
  });
  await t("C3 過去試合の前向き交差検証・採用した変更の確認・自社の記録での確認・関門の1回ぶん(引き分け帯の探索が、途中で止められる形でも同じ)", async () => {
    const a = mt.corpusForwardCv(ROWS, W0, RUNAT, { xgAlpha: 0, xi: 0.0065 }, GATE);
    const b = await breath.runAsync(mt.corpusForwardCvGen(ROWS, W0, RUNAT, { xgAlpha: 0, xi: 0.0065 }, GATE));
    assert.deepStrictEqual(stripMs(b), stripMs(a));
    const worse = { ...W0, sensitivity: -0.3 };
    await same("aCheck", () => mt.checkAOnCorpus(a.prepared, a.blocks, W0, worse, GATE), () => mt.checkAOnCorpusGen(a.prepared, a.blocks, W0, worse, GATE));
    // A の変更を取り消す道(preA つき)も同じ
    const g2 = { ...GATE, preA: W0 };
    const a2 = mt.corpusForwardCv(ROWS, worse, RUNAT, { xgAlpha: 0, xi: 0.0065 }, g2);
    const b2 = await breath.runAsync(mt.corpusForwardCvGen(ROWS, worse, RUNAT, { xgAlpha: 0, xi: 0.0065 }, g2));
    assert.deepStrictEqual(stripMs(b2), stripMs(a2));
    assert.ok(a2.aCheck && a2.aCheck.checked === true);
    const cand = { ...W0, sensitivity: 0.2 };
    await same("guard", () => mt.ownRecordsGuard(W.records.slice(0, 500), W0, cand, GATE), () => mt.ownRecordsGuardGen(W.records.slice(0, 500), W0, cand, GATE));
    await same("guardFew", () => mt.ownRecordsGuard(W.records.slice(0, 20), W0, cand, GATE), () => mt.ownRecordsGuardGen(W.records.slice(0, 20), W0, cand, GATE));
    for (const extra of [undefined, { base: BAD, corpusGate: GATE_A, guardRecords: [] }, { base: BAD, corpusGate: GATE_A }]) {
      const s1 = mt.corpusCvGateStep(stepArgs(extra));
      const s2 = await breath.runAsync(mt.corpusCvGateStepGen(stepArgs(extra)));
      assert.deepStrictEqual(stripMs(s2), stripMs(s1));
    }
    // 引き分け帯の探索を「途中で止められる形」で渡したときも、結果は同じ(渡されたほうを使う)。採用まで進む場面で確かめる
    const adoptArgs = { base: BAD, corpusGate: GATE_A, guardRecords: [] };
    const s1 = mt.corpusCvGateStep(stepArgs(adoptArgs));
    assert.strictEqual(s1.decision.adopt, true);
    let used = 0, usedSync = 0;
    const bandGen = function* (scoreBand, n) { used++; const s = []; for (const x of [0.1, 0.15, 0.2]) { s.push(scoreBand(x)); yield; } return { chosen: 0.15, detail: { candidates: s, n } }; };
    const bandSync = (scoreBand, n) => { usedSync++; return chooseDrawBandStub(scoreBand, n); };
    const s3 = await breath.runAsync(mt.corpusCvGateStepGen(stepArgs({ ...adoptArgs, chooseDrawBand: bandSync, chooseDrawBandGen: bandGen })));
    assert.deepStrictEqual(stripMs(s3), stripMs(s1));
    assert.deepStrictEqual([used, usedSync], [1, 0], "途中で止められる形の探索が使われていない");
    // 途中で止められる形が渡されていなければ、これまでの形を使う
    await breath.runAsync(mt.corpusCvGateStepGen(stepArgs({ ...adoptArgs, chooseDrawBand: bandSync })));
    assert.deepStrictEqual([used, usedSync], [1, 1]);
  });
  await t("C4 引き分けの調整・自前Elo のパラメータ選び・試合の事情の材料・学習用の行・挑戦者の学習", async () => {
    const res = mt.corpusForwardCv(ROWS, W0, RUNAT, { xgAlpha: 0, xi: 0.0065 }, GATE);
    const cr = dl.compactRows(res.prepared, W0);
    const o = dl.optionsOf({ folds: 5, minLeagueN: 100, minTrain: 300, minValid: 100, minN: 300 });
    await same("prepare", () => dl.prepare(cr), () => dl.prepareGen(cr));
    const pre = dl.prepare(cr);
    await same("fitOnRange", () => dl.fitOnRange(cr, pre, cr.n, -0.05, 0.15, o), () => dl.fitOnRangeGen(cr, pre, cr.n, -0.05, 0.15, o));
    await same("fitOnRangeNone", () => dl.fitOnRange(cr, pre, 50, -0.05, 0.15, o), () => dl.fitOnRangeGen(cr, pre, 50, -0.05, 0.15, o));
    await same("cvDraw", () => dl.crossValidateDraw(cr, pre, -0.05, 0.15, o), () => dl.crossValidateDrawGen(cr, pre, -0.05, 0.15, o));
    const arg = { baseRho: -0.05, baseBand: 0.15, prevTable: null, guardRecords: W.records.slice(0, 300), guardWeights: W0, nowIso: RUNAT.toISOString(), opts: { folds: 5, minLeagueN: 100, minTrain: 300, minValid: 100, minN: 300 } };
    await same("fitDraw", () => dl.fitDrawByLeague(cr, arg), () => dl.fitDrawByLeagueGen(cr, arg));
    await same("elo", () => oe.chooseParams(W.matches, { cupIds: new Set() }), () => oe.chooseParamsGen(W.matches, { cupIds: new Set() }));
    const names = {}; for (const x of W.teams) names[x.id] = x.name;
    const pack = (v) => ({ meta: stripMs(v.meta), table: v.eloTable, seasonNow: v.seasonNow, pre: [...v.eloPre.entries()].slice(0, 50) });
    const va = pack(mt.buildV105Context(W.matches, RUNAT, names));
    const vb = pack(await breath.runAsync(mt.buildV105ContextGen(W.matches, RUNAT, names)));
    assert.deepStrictEqual(vb, va);
    await same("rows", () => hb.buildTrainingRows(W.matches, 10), () => hb.buildTrainingRowsGen(W.matches, 10));
    const na = { ownRecords: W.records.slice(0, 700), start: W0, champion: W0, opts: { iterations: 5 } };
    await same("nightly", () => ch.learnNightly(na), () => ch.learnNightlyGen(na));
    await same("nightlyFew", () => ch.learnNightly({ ...na, ownRecords: W.records.slice(0, 10) }), () => ch.learnNightlyGen({ ...na, ownRecords: W.records.slice(0, 10) }));
  });

  // ======================================================================
  console.log("\n[D] 切れ目が、決めた間隔で入っている");
  await t("D1 損失の計算: 2048件ごとに1つ(0件は 0・1〜2048件は 1・2049件は 2)。重みの学習: 反復 ×(1 + 重みの数)× かたまりの数", async () => {
    assert.strictEqual(pm.NLL_CHUNK, 2048);
    const big = W.records.concat(W.records).concat(W.records); // 7,800件
    for (const [n, want] of [[0, 0], [1, 1], [2048, 1], [2049, 2], [4096, 2], [4097, 3], [7800, 4]]) {
      assert.strictEqual(countYields(pm.computeNegativeLogLikelihoodGen(big.slice(0, n), W0)).n, want, `n=${n}`);
    }
    const keys = ["homeBase", "awayBase", "sensitivity"];
    assert.strictEqual(countYields(pm.fitWeightsGradientDescentGen(W.records.slice(0, 2000), W0, { iterations: 4, keys })).n, 4 * (1 + 3) * 1);
    assert.strictEqual(countYields(pm.fitWeightsGradientDescentGen(big.slice(0, 5000), W0, { iterations: 3, keys })).n, 3 * (1 + 3) * 3);
    assert.strictEqual(countYields(pm.fitWeightsGradientDescentGen(W.records.slice(0, 4), W0, { iterations: 3, keys })).n, 0, "5件未満は学習しない");
    // 特徴量の有効性: 1回(現行)+ 重みが 0 でない特徴量の数
    const w = { ...W0, venueSensitivity: 0.03 };
    const nonZero = Object.values(pm.FEATURE_WEIGHT_MAP).filter((k) => Math.abs(w[k] || 0) >= 1e-6).length;
    assert.strictEqual(countYields(pm.computeFeatureEffectivenessGen(W.records.slice(0, 500), w)).n, 1 + nonZero);
  });
  await t("D2 交差検証: 検証の行 256件ごと(手続きの中の切れ目もつながる)。レーティング: 試合 2048件ごと。採点: 128試合ごと", async () => {
    const R = W.records.slice(0, 2600);
    const mk = (proc) => ({ folds: 2, scheme: "blocked", minValid: 20, minTrain: 20, procedure: proc, lossOf, baseWeights: W0 });
    // 2つの折・検証 1,300件ずつ → 折ごとに 5つ(256・512・768・1024・1280件め)
    assert.strictEqual(countYields(cv.crossValidateGen(R, mk(() => null))).n, 10);
    const inner = function* () { yield; yield; yield; return null; };
    assert.strictEqual(countYields(cv.crossValidateGen(R, mk(inner))).n, 10 + 6, "手続きの中の切れ目がつながっていない");
    const o = { nowMs: RUNAT.getTime(), iterations: 12 };
    const rt = tr.fitTeamRatings(ROWS, o);
    assert.ok(rt.available && rt.matchesUsed > 1000);
    assert.strictEqual(countYields(tr.fitTeamRatingsGen(ROWS, o)).n, Math.floor((12 * rt.matchesUsed) / 2048));
    assert.strictEqual(countYields(tr.fitTeamRatingsGen(ROWS.slice(0, 100), o)).n, 0, "件数不足は学習しない");
    const T = ROWS.slice(-700);
    assert.strictEqual(countYields(mb.evaluateGen(T, W0)).n, Math.floor(700 / 128));
    assert.strictEqual(countYields(mb.perMatchLossesGen(T, W0)).n, Math.floor(700 / 128));
    const perLeague = [39, 140, 78].map((id) => T.filter((r) => r.leagueId === id).length);
    assert.strictEqual(countYields(mb.evaluateByLeagueGen(T, W0, {})).n, perLeague.reduce((s, n) => s + Math.floor(n / 128), 0));
    // 一貫性の報告: リーグ別の採点2回 + リーグごとの1試合ごとの損失2回 + 全体の1試合ごとの損失2回
    const want = 2 * perLeague.reduce((s, n) => s + Math.floor(n / 128), 0) * 2 + 2 * Math.floor(700 / 128);
    assert.strictEqual(countYields(mb.consistencyReportGen(T, W0, { ...W0, sensitivity: 0.2 }, {})).n, want);
  });
  await t("D3 過去試合の前向き交差検証と、その前後の計算(特徴量づくり 512行ごと・確認 256/128件ごと・学習用の行 256試合ごと・Elo の候補1つごと)", async () => {
    const res = mt.corpusForwardCv(ROWS, W0, RUNAT, { xgAlpha: 0, xi: 0.0065 }, GATE);
    const n = res.prepared.length;
    const from = res.blocks[1][0];
    let wantA = 0; for (let i = from; i < n; i++) if ((i & 255) === 255) wantA++;
    assert.strictEqual(countYields(mt.checkAOnCorpusGen(res.prepared, res.blocks, W0, { ...W0, sensitivity: -0.3 }, GATE)).n, wantA);
    assert.ok(wantA >= 3);
    assert.strictEqual(countYields(mt.ownRecordsGuardGen(W.records.slice(0, 700), W0, { ...W0, sensitivity: 0.2 }, GATE)).n, Math.floor(700 / 128));
    assert.strictEqual(countYields(hb.buildTrainingRowsGen(W.matches, 10)).n, Math.floor(W.matches.length / 256));
    assert.strictEqual(countYields(oe.chooseParamsGen(W.matches, { cupIds: new Set() })).n, oe.GRID.k.length * oe.GRID.hfa.length * oe.GRID.regress.length);
    const cr = dl.compactRows(res.prepared, W0);
    assert.strictEqual(countYields(dl.prepareGen(cr)).n, Math.floor(cr.n / 1024));
    assert.strictEqual(countYields(dl.fitOnRangeGen(cr, dl.prepare(cr), cr.n, -0.05, 0.15, dl.optionsOf({ folds: 5, minLeagueN: 100, minTrain: 300, minValid: 100, minN: 300 }))).n, Math.floor(cr.n / 4096) + Math.floor(cr.n / 512));
    // 行の数を4倍にした材料(5,388行)で: 4,096行ごと・1,024行ごとの切れ目も実際に通る(この世界の 1,347行では、4,096行ごとの切れ目に届かない)
    const big = dl.compactRows(res.prepared.concat(res.prepared, res.prepared, res.prepared), W0);
    const oBig = dl.optionsOf({ folds: 5, minLeagueN: 100, minTrain: 300, minValid: 100, minN: 300 });
    const preBig = dl.prepare(big);
    assert.ok(big.n > 4096 * 1 && big.n < 4096 * 2);
    assert.strictEqual(countYields(dl.prepareGen(big)).n, Math.floor(big.n / 1024));
    const fitCount = (end) => countYields(dl.fitOnRangeGen(big, preBig, end, -0.05, 0.15, oBig));
    assert.ok(fitCount(big.n).value, "群を作れていない(確かめになっていない)");
    assert.strictEqual(fitCount(big.n).n, Math.floor(big.n / 4096) + Math.floor(big.n / 512));
    assert.strictEqual(fitCount(4096).n, 1 + 8);
    assert.strictEqual(fitCount(4095).n, 0 + 7);
    // 引き分けの交差検証: 時期ごとの学習の切れ目 + 検証の行 1,024件ごと。全体(fitDrawByLeagueGen)= 下ごしらえ + 交差検証 + 全件の学習
    const cvBig = countYields(dl.crossValidateDrawGen(big, preBig, -0.05, 0.15, oBig));
    const blocksBig = cv.timeBlocks(big.n, oBig.folds);
    let wantCv = 0, usedFolds = 0;
    for (const pf of cvBig.value.perFold) {
      if (pf.skipped) continue;
      usedFolds++;
      const [bs, be] = blocksBig[pf.fold];
      wantCv += fitCount(bs).n;
      for (let i = bs; i < be; i++) if ((i & 1023) === 1023) wantCv++;
    }
    assert.ok(usedFolds >= 3, "折の数が想定と違う");
    assert.strictEqual(cvBig.n, wantCv, "引き分けの交差検証の切れ目の数が、部品の合計と合わない");
    const allBig = countYields(dl.fitDrawByLeagueGen(big, { baseRho: -0.05, baseBand: 0.15, prevTable: null, guardRecords: [], guardWeights: W0, opts: { folds: 5, minLeagueN: 100, minTrain: 300, minValid: 100, minN: 300 } }));
    assert.strictEqual(allBig.value.ran, true);
    assert.strictEqual(allBig.n, Math.floor(big.n / 1024) + wantCv + fitCount(big.n).n, "引き分けの調整の全体の切れ目の数が、部品の合計と合わない");
    // 前向き交差検証の全体: 切れ目の数は、部品ごとの数の合計と同じ(レーティング + 特徴量づくり + 特徴量の確認 + 折ごとの重みの学習と検証 + 全件での学習)
    const expectForward = (base, gate, ro) => {
      const r = mt.corpusForwardCv(ROWS, base, RUNAT, ro, gate);
      let want = 0;
      for (let f = 1; f < r.blocks.length; f++) {
        const bs = r.blocks[f][0];
        if (!(bs > 0)) continue;
        const startMs = Date.parse(ROWS[bs].date);
        want += countYields(tr.fitTeamRatingsGen(ROWS.slice(0, bs), { nowMs: startMs, xgAlpha: ro.xgAlpha || 0, decayXiPerDay: ro.xi, perLeagueHomeAdv: !!ro.perLeagueHomeAdv })).n;
      }
      for (let i = 0; i < ROWS.length; i++) if ((i & 511) === 511) want++;
      want += Object.keys(pm.FEATURE_WEIGHT_MAP).length + Object.keys(pm.FEATURE_SUM_WEIGHT_MAP).length;
      const perFit = (len) => gate.iterations * (1 + r.keys.length) * Math.ceil(len / pm.NLL_CHUNK);
      for (const fo of r.cv.folds) { if (fo.skipped) continue; want += perFit(fo.trainSize) + Math.floor(fo.validSize / 256); }
      if (r.decision.pass) want += perFit(r.prepared.length);
      return { r, want };
    };
    const e1 = expectForward(W0, GATE, { xgAlpha: 0, xi: 0.0065 });
    const total = countYields(mt.corpusForwardCvGen(ROWS, W0, RUNAT, { xgAlpha: 0, xi: 0.0065 }, GATE));
    assert.strictEqual(total.n, e1.want, "前向き交差検証の切れ目の数が、部品の合計と合わない");
    assert.deepStrictEqual(stripMs(total.value), stripMs(res));
    assert.ok(e1.r.cv.folds.some((f) => f.skipped) && e1.r.cv.folds.filter((f) => !f.skipped).length >= 3, "折の数が想定と違う");
    // 関門を通る場面(全件での学習まで進む)でも同じ
    const e2 = expectForward(BAD, GATE_A, { xgAlpha: 0, xi: 0.0065, perLeagueHomeAdv: false });
    assert.strictEqual(e2.r.decision.pass, true);
    assert.strictEqual(countYields(mt.corpusForwardCvGen(ROWS, BAD, RUNAT, { xgAlpha: 0, xi: 0.0065, perLeagueHomeAdv: false }, GATE_A)).n, e2.want);
    // 関門の1回ぶん: 前向き交差検証 +(通った回)自社の記録での確認 128件ごと + 引き分け帯の候補ごと + 引き分けの調整
    const stepPlain = countYields(mt.corpusCvGateStepGen(stepArgs({ base: BAD, corpusGate: GATE_A, guardRecords: [] })));
    const bandGen3 = function* (scoreBand, n2) { const s = []; for (const x of [0.1, 0.15, 0.2]) { s.push(scoreBand(x)); yield; } return { chosen: 0.15, detail: { candidates: s, n: n2 } }; };
    const stepBand = countYields(mt.corpusCvGateStepGen(stepArgs({ base: BAD, corpusGate: GATE_A, guardRecords: [], chooseDrawBandGen: bandGen3 })));
    assert.strictEqual(stepBand.n, stepPlain.n + 3, "引き分け帯の候補ごとの切れ目がつながっていない");
    const stepGuard = countYields(mt.corpusCvGateStepGen(stepArgs({ base: BAD, corpusGate: GATE_A })));
    assert.strictEqual(stepGuard.value.ownGuard.checked, true);
    const usableGuard = W.records.slice(0, 400).filter((r) => r && r.actualWinner && r.features && typeof r.features === "object").length;
    // 確認に通らなかった回は引き分け帯の探索をしない(候補ごとの切れ目は無い)。引き分けの調整に渡す重みが違うので、その中の切れ目の数は同じ(行の数で決まる)
    assert.strictEqual(stepGuard.n, stepPlain.n + Math.floor(usableGuard / 128), "自社の記録での確認の切れ目がつながっていない");
    assert.ok(stepPlain.n > e2.want + 1, "引き分けの調整の切れ目がつながっていない");
    // 試合の事情の材料: Elo の候補の数 + まとめの切れ目 6つ
    const names = {}; for (const x of W.teams) names[x.id] = x.name;
    assert.strictEqual(countYields(mt.buildV105ContextGen(W.matches, RUNAT, names)).n, oe.GRID.k.length * oe.GRID.hfa.length * oe.GRID.regress.length + 6);
  });

  // ======================================================================
  console.log("\n[E] 学習1日ぶんを通して");
  const { runDailyLearning, mergeGrowthLogs, mergeLoopStats } = require(L("dailyJob.js"));
  function makeStore() {
    const data = new Map();
    const cmd = async (c) => {
      const [op, k, ...a] = c; const up = String(op).toUpperCase();
      if (up === "GET") return data.has(k) ? data.get(k) : null;
      if (up === "SET") { data.set(k, a[0]); return "OK"; }
      if (up === "MGET") return [k, ...a].map((x) => (data.has(x) && !Array.isArray(data.get(x)) ? data.get(x) : null));
      if (up === "DEL") { let n = 0; for (const x of [k, ...a]) if (data.delete(x)) n++; return n; }
      if (up === "EXPIRE") return 1;
      if (up === "INCR") { const v = Number(data.get(k) || 0) + 1; data.set(k, String(v)); return v; }
      if (up === "INCRBY") { const v = Number(data.get(k) || 0) + Number(a[0]); data.set(k, String(v)); return v; }
      if (up === "RPUSH" || up === "LPUSH") { const l = Array.isArray(data.get(k)) ? data.get(k) : []; if (up === "RPUSH") l.push(...a); else l.unshift(...a.slice().reverse()); data.set(k, l); return l.length; }
      if (up === "LRANGE") { const l = Array.isArray(data.get(k)) ? data.get(k) : []; const s = Number(a[0]), e = Number(a[1]); const st = s < 0 ? Math.max(0, l.length + s) : s; const en = e < 0 ? l.length + e : e; return l.slice(st, en + 1); }
      if (up === "LTRIM") { const l = Array.isArray(data.get(k)) ? data.get(k) : []; const s = Number(a[0]), e = Number(a[1]); const st = s < 0 ? Math.max(0, l.length + s) : s; const en = e < 0 ? l.length + e : e; data.set(k, l.slice(st, en + 1)); return "OK"; }
      if (up === "LLEN") return Array.isArray(data.get(k)) ? data.get(k).length : 0;
      if (up === "EXISTS") return data.has(k) ? 1 : 0;
      if (up === "SADD") { const s = data.get(k) instanceof Set ? data.get(k) : new Set(); let n = 0; for (const x of a) { if (!s.has(x)) { s.add(x); n++; } } data.set(k, s); return n; }
      if (up === "SMEMBERS") return data.get(k) instanceof Set ? [...data.get(k)] : [];
      if (up === "SCARD") return data.get(k) instanceof Set ? data.get(k).size : 0;
      if (up === "HSET") { const h = (data.get(k) && data.get(k).__h) ? data.get(k) : { __h: true, m: new Map() }; for (let i = 0; i + 1 < a.length; i += 2) h.m.set(a[i], a[i + 1]); data.set(k, h); return 1; }
      if (up === "HGET") { const h = data.get(k); return h && h.__h && h.m.has(a[0]) ? h.m.get(a[0]) : null; }
      if (up === "HGETALL") { const h = data.get(k); const out = []; if (h && h.__h) for (const [f, v] of h.m) out.push(f, v); return out; }
      if (up === "HINCRBY") { const h = (data.get(k) && data.get(k).__h) ? data.get(k) : { __h: true, m: new Map() }; const v = Number(h.m.get(a[0]) || 0) + Number(a[1]); h.m.set(a[0], String(v)); data.set(k, h); return v; }
      if (up === "ZADD" || up === "ZREMRANGEBYRANK" || up === "ZREMRANGEBYSCORE" || up === "PEXPIRE" || up === "SREM" || up === "HDEL" || up === "LREM") return 0;
      if (up === "ZRANGE" || up === "ZREVRANGE" || up === "ZRANGEBYSCORE" || up === "KEYS") return [];
      if (up === "SCAN") return ["0", []];
      if (up === "TTL") return -1;
      return null;
    };
    const getJSON = async (k) => { const v = data.get(k); if (v === undefined || v === null || Array.isArray(v) || typeof v !== "string") return null; try { return JSON.parse(v); } catch (e) { return null; } };
    const setJSON = async (k, v) => { data.set(k, JSON.stringify(v)); return true; };
    return { data, cmd, getJSON, setJSON };
  }
  // 外への通信をしない: クラブElo(clubelo.com)の今日の一覧と履歴を、先に保存先へ入れておく(入っていれば、学習は取りに行かない)
  const clubElo = require(L("clubElo.js"));
  const seedClubElo = async (st) => {
    await st.setJSON(clubElo.DAILY_KEY, { date: RUNAT.toISOString().slice(0, 10), list: [["Test Club", "ENG", 1500]] });
    await st.setJSON(clubElo.HIST_KEY, { builtAt: RUNAT.toISOString(), byTeamId: { 1: [[0, 1500]] } });
  };
  const runDay = async (st, breatheOff) => {
    const coreIds = hb.DEFAULT_BACKFILL_LEAGUES.filter((l) => !l.verify).map((l) => l.id);
    const deps = { upstashEnabled: true, upstashCmd: st.cmd, upstashGetJSON: st.getJSON, upstashSetJSON: st.setJSON };
    await seedClubElo(st);
    await hb.saveDataset(deps, ROWS, { builtAt: new Date(RUNAT.getTime() - 3600000).toISOString(), leagues: coreIds, droppedOldest: 0 });
    await st.setJSON("learn:weights", { ...W0, version: 33 });
    if (breatheOff) process.env.LEARN_BREATHE = "off"; else delete process.env.LEARN_BREATHE;
    await sleep(30);
    const probe = startGapProbe();
    let result;
    try {
      result = await runDailyLearning({ callApiFootball: async () => ({ response: [] }), resolveTeamId: async () => null, ...deps, now: () => RUNAT });
    } finally { delete process.env.LEARN_BREATHE; hb.setActivatedLeagues([]); }
    await sleep(15);
    return { result, gap: probe.stop(), progress: await st.getJSON("learn:progress") };
  };
  // 見張りのタイマー(20ms ごと)が、学習が終わったあとに残っていないかを数える(setInterval / clearInterval を一時的に包む)
  const realSetInterval = global.setInterval, realClearInterval = global.clearInterval;
  const liveWatchTimers = new Set();
  global.setInterval = function (fn, ms, ...rest) { const h = realSetInterval(fn, ms, ...rest); if (ms === breath.LOOP_WATCH_RESOLUTION_MS) liveWatchTimers.add(h); return h; };
  global.clearInterval = function (h) { liveWatchTimers.delete(h); return realClearInterval(h); };
  // 材料の無い軽い学習(④-b は「材料が無い」で終わる)。固まりや例外を、わざと作る確かめに使う
  const runLight = async (st, over) => {
    const deps = { upstashEnabled: true, upstashCmd: st.cmd, upstashGetJSON: st.getJSON, upstashSetJSON: st.setJSON, ...(over || {}) };
    await seedClubElo(st);
    try { return await runDailyLearning({ callApiFootball: async () => ({ response: [] }), resolveTeamId: async () => null, ...deps, now: () => RUNAT }); }
    finally { hb.setActivatedLeagues([]); }
  };
  let ON = null, OFF = null;
  await t("E1 学習1日ぶん(④-b が交差検証を行う): 計算の合間に順番が回り、「返事できなかった最長の時間」が成長ログと進捗の記録に残る", async () => {
    ON = await runDay(makeStore(), false);
    const r = ON.result;
    assert.ok(r && r.ok === true && r.modelTuning && r.modelTuning.ran === true && r.modelTuning.gateMode === "cv", "④-b が動いていない: " + JSON.stringify(r && r.modelTuning && r.modelTuning.reasonJa));
    assert.ok(r.modelTuning.cv && r.modelTuning.cv.n > 500, "交差検証が行われていない");
    const el = r.eventLoop;
    assert.ok(el && el.measured === true && Number.isFinite(el.maxMs) && el.maxMs >= 0, JSON.stringify(el));
    assert.ok(Array.isArray(el.byStage) && el.byStage.length >= 3 && el.byStage.length <= 8);
    assert.ok(el.byStage.every((x) => typeof x.name === "string" && Number.isFinite(x.maxMs)));
    for (let i = 1; i < el.byStage.length; i++) assert.ok(el.byStage[i - 1].maxMs >= el.byStage[i].maxMs, "長い順に並んでいない");
    assert.strictEqual(el.maxMs, el.byStage[0].maxMs);
    assert.strictEqual(el.worstStage, el.byStage[0].name);
    assert.ok(el.breath && el.breath.enabled === true && el.breath.budgetMs === breath.DEFAULT_BUDGET_MS);
    assert.ok(el.breath.pauses >= 20, `計算の合間に順番を返した回数が少ない: ${el.breath.pauses}`);
    assert.ok(el.breath.safePoints > el.breath.pauses);
    assert.ok(Number.isFinite(el.breath.maxStepMs) && el.breath.maxStepMs >= 0 && el.breath.maxStepMs <= Math.max(el.maxMs + breath.LOOP_WATCH_RESOLUTION_MS + 30, 300), `区切りの最長が、返事できなかった最長より大きい: ${JSON.stringify(el.breath)} / ${el.maxMs}`);
    assert.ok(!("maxSliceMs" in el.breath));
    assert.ok(/最長で[\d,]+ミリ秒でした/.test(el.noteJa), el.noteJa);
    assert.ok(!("eventLoopBeforeThisRun" in r), "合算用の控えが成長ログに残っている");
    // 進捗の記録: 完了・段階ごとの値
    const p = ON.progress;
    assert.ok(p && p.finished === true && Array.isArray(p.stages) && p.stages.length >= 10);
    assert.ok(p.stages.every((x) => Number.isFinite(x.loopMaxMs) && x.loopMaxMs >= 0), "段階ごとの値が入っていない段階がある: " + JSON.stringify(p.stages.filter((x) => !Number.isFinite(x.loopMaxMs)).map((x) => x.name)));
    const tuneStage = p.stages.find((x) => /過去試合によるモデル調整/.test(x.name));
    assert.ok(tuneStage, "④-b の段階が進捗に無い");
  });
  await t("E2 同じ学習を「合間に返事をはさまない」設定(LEARN_BREATHE=off)で走らせると、長い固まりができる。はさむ設定では、その何分の1かに収まる。学習の結果は同じ", async () => {
    OFF = await runDay(makeStore(), true);
    const a = ON.result, b = OFF.result;
    assert.ok(b.eventLoop && b.eventLoop.measured === true && b.eventLoop.breath.enabled === false && b.eventLoop.breath.pauses === 0);
    // 結果(重みの検証の数字・採否・理由)は同じ
    const pick = (r) => stripMs({ cv: r.modelTuning.cv, adopted: r.modelTuning.adopted, reasonJa: r.modelTuning.reasonJa, newParams: r.modelTuning.newParams, xi: r.modelTuning.xi, homeAdvMode: r.modelTuning.homeAdvMode, drawBand: r.modelTuning.drawBand, oldEval: r.modelTuning.oldEval, newEval: r.modelTuning.newEval, vsBaseline: r.modelTuning.vsBaseline, teamRatings: r.modelTuning.teamRatings });
    assert.deepStrictEqual(pick(a), pick(b));
    // 固まりの長さ: off では ④-b の計算ぶん(数百ms 以上)・on ではその何分の1か
    assert.ok(OFF.gap >= 400, `off でも固まりが短い(計算が軽すぎて比べられない): ${OFF.gap.toFixed(0)}ms`);
    assert.ok(ON.gap < OFF.gap / 3, `合間に返事をはさむ設定でも固まりが長い: on=${ON.gap.toFixed(0)}ms / off=${OFF.gap.toFixed(0)}ms`);
    assert.ok(ON.gap < 400, `合間に返事をはさむ設定で、固まりが 400ms 以上: ${ON.gap.toFixed(0)}ms`);
    // 学習が自分で測った値も、同じ向き
    assert.ok(b.eventLoop.maxMs > a.eventLoop.maxMs * 2 && b.eventLoop.maxMs >= 300, `学習が測った値: on=${a.eventLoop.maxMs} off=${b.eventLoop.maxMs}`);
    assert.strictEqual(b.eventLoop.worstStage, "④-b 過去試合によるモデル調整(バックテスト)");
  });
  await t("E3 長い固まり(3秒以上)があった回は、痕跡(付加的な失敗の一覧)に1件残る。短い回は残らない。同じ日の次の実行が短くても、その日の最長は消えない", async () => {
    assert.ok(!(ON.result.warnings.items || []).some((x) => /loop_blocked/.test(String(x))), "短い回なのに痕跡が残っている");
    // 進捗の記録を3回めに書くところ(= 3つめの段階に入った直後)で、わざと 3.1 秒のあいだ待ちを挟まずに時間を使う
    const st = makeStore();
    let progressWrites = 0, blockedStage = null;
    const setJSON = async (k, v) => {
      if (k === "learn:progress" && v && v.finished === false && !v.detail) {
        progressWrites++;
        if (progressWrites === 3) { blockedStage = v.stage; const t0 = Date.now(); let n = 0; while (Date.now() - t0 < 3100) n += 1; }
      }
      return st.setJSON(k, v);
    };
    const r1 = await runLight(st, { upstashSetJSON: setJSON });
    assert.ok(r1 && r1.ok === true && typeof blockedStage === "string" && blockedStage.length > 0);
    assert.ok(r1.eventLoop.measured === true && r1.eventLoop.maxMs >= 3000 && r1.eventLoop.maxMs < 6000, JSON.stringify(r1.eventLoop));
    assert.strictEqual(r1.eventLoop.worstStage, blockedStage, "固まりのあった段階が違う");
    assert.strictEqual(r1.eventLoop.byStage[0].name, blockedStage);
    const marks1 = (r1.warnings.items || []).filter((x) => /^loop_blocked:/.test(String(x)));
    assert.strictEqual(marks1.length, 1, "痕跡が1件ではない: " + JSON.stringify(r1.warnings.items));
    assert.strictEqual(marks1[0], `loop_blocked:${r1.eventLoop.maxMs}ms:${blockedStage}:event loop blocked`);
    assert.strictEqual(liveWatchTimers.size, 0, "学習が終わったのに、見張りのタイマーが残っている");
    // 保存された成長ログ・進捗の記録にも同じ値が入っている(合算用の控えは保存しない)
    const saved1 = await st.getJSON("learn:growthlog:latest");
    assert.deepStrictEqual(saved1.eventLoop, r1.eventLoop);
    assert.ok(!("eventLoopBeforeThisRun" in saved1) && !("eventLoopBeforeThisRun" in r1));
    const prog1 = await st.getJSON("learn:progress");
    assert.ok(prog1.finished === true && prog1.stages.find((x) => x.name === blockedStage).loopMaxMs >= 3000);
    // 同じ日の2回め(固まり無し): その日の最長(1回めの値)が残る。痕跡は増えない
    const r2 = await runLight(st, {});
    assert.strictEqual(r2.runsToday, 2);
    assert.deepStrictEqual(r2.eventLoop, r1.eventLoop, "同じ日の2回めの実行で、1回めの最長が消えた");
    assert.strictEqual((r2.warnings.items || []).filter((x) => /^loop_blocked:/.test(String(x))).length, 1);
    assert.ok(!("eventLoopBeforeThisRun" in r2));
    const saved2 = await st.getJSON(`learn:growthlog:${r2.date}`);
    assert.deepStrictEqual(saved2.eventLoop, r1.eventLoop);
    assert.strictEqual(liveWatchTimers.size, 0);
    // 2回めの実行そのものは短かった(進捗の記録は、その実行ぶんの値)
    const prog2 = await st.getJSON("learn:progress");
    assert.ok(prog2.stages.every((x) => Number.isFinite(x.loopMaxMs) && x.loopMaxMs < 1500), JSON.stringify(prog2.stages.map((x) => x.loopMaxMs)));
  });
  await t("E3b 準備のあいだ(最初の段階の前)・成長ログを作ったあと・最後の保存のあとの固まりも、取りこぼさない", async () => {
    // ① 見張りを始めた直後(最初の段階の前)に呼ばれる breath.snapshot の中で 220ms
    // ② 成長ログを作って最初に保存するところで 260ms(成長ログの中の値は、最後の更新で入る)
    // ③ 最後の更新のあとの保存で 320ms(成長ログにはもう入らない。進捗の記録の、最後の段階に残る)
    const st = makeStore();
    const spin = (ms) => { const t0 = Date.now(); let n = 0; while (Date.now() - t0 < ms) n += 1; return n; };
    const realSnapshot = breath.snapshot;
    let done = false, latestWrites = 0, stageAtFirstSave = null, lastStageSeen = null;
    breath.snapshot = function () { if (!done) { done = true; spin(220); } return realSnapshot(); };
    const setJSON = async (k, v) => {
      if (k === "learn:progress" && v && v.finished === false) lastStageSeen = v.stage;
      if (k === "learn:growthlog:latest") { latestWrites++; if (latestWrites === 1) { stageAtFirstSave = lastStageSeen; spin(260); } else if (latestWrites === 2) spin(320); }
      return st.setJSON(k, v);
    };
    // 学習の前に、区切りの長い計算(380ms)を1回走らせておく(学習が始めに 0 に戻さないと、この値が成長ログに載ってしまう)
    function* coarse380() { yield; spin(380); yield; return 1; }
    await breath.runAsync(coarse380());
    assert.ok(realSnapshot().maxStepMs >= 350);
    let r;
    try { r = await runLight(st, { upstashSetJSON: setJSON }); } finally { breath.snapshot = realSnapshot; }
    assert.strictEqual(done, true); assert.strictEqual(latestWrites, 2, "成長ログの保存の回数が想定と違う(確かめになっていない)");
    assert.ok(Number.isFinite(r.eventLoop.breath.maxStepMs) && r.eventLoop.breath.maxStepMs < 300, `学習の前の計算の「区切りの最長」が、この学習の値として載っている: ${r.eventLoop.breath.maxStepMs}ms`);
    const by = r.eventLoop.byStage;
    const pre = by.find((x) => x.name === "準備(最初の段階の前)");
    assert.ok(pre && pre.maxMs >= 150 && pre.maxMs < 900, "① 準備のあいだの固まりが数えられていない: " + JSON.stringify(by));
    const mid = by.find((x) => x.name === stageAtFirstSave);
    assert.ok(typeof stageAtFirstSave === "string" && mid && mid.maxMs >= 200 && mid.maxMs < 900, `② 成長ログを作ったあとの固まり(${stageAtFirstSave})が、最後の更新で入っていない: ` + JSON.stringify(by));
    assert.strictEqual(r.eventLoop.maxMs, by[0].maxMs);
    assert.ok(r.eventLoop.maxMs >= 200 && r.eventLoop.maxMs < 900);
    const prog = await st.getJSON("learn:progress");
    const last = prog.stages[prog.stages.length - 1];
    assert.ok(prog.finished === true && last.loopMaxMs >= 250 && last.loopMaxMs < 900, "③ 最後の保存のあとの固まりが、進捗の記録に残っていない: " + JSON.stringify(prog.stages.map((x) => [x.name, x.loopMaxMs])));
    // 固まりが無い回(E1)には、準備の行は出ない
    assert.ok(!ON.result.eventLoop.byStage.some((x) => x.name === "準備(最初の段階の前)" && x.maxMs >= 150));
  });
  await t("E4 同じ日の合算(mergeLoopStats): 測れた記録のうち、最長が大きいほうを残す。測れていない記録は、測れた記録を上書きしない", async () => {
    const a = { measured: true, maxMs: 120, worstStage: "x" }, b = { measured: true, maxMs: 900, worstStage: "y" }, none = { measured: false, maxMs: null };
    assert.strictEqual(mergeLoopStats(a, b), b); assert.strictEqual(mergeLoopStats(b, a), b);
    assert.strictEqual(mergeLoopStats(a, { ...a }).maxMs, 120);
    assert.strictEqual(mergeLoopStats(a, none), a); assert.strictEqual(mergeLoopStats(none, a), a);
    assert.strictEqual(mergeLoopStats(null, a), a); assert.strictEqual(mergeLoopStats(a, null), a);
    assert.strictEqual(mergeLoopStats(none, null), none); assert.strictEqual(mergeLoopStats(null, null), null);
    assert.strictEqual(mergeLoopStats({ measured: true, maxMs: NaN }, a), a);
    assert.strictEqual(mergeLoopStats(a, { measured: true, maxMs: NaN }), a, "数でない値の記録が、測れた記録を上書きしている");
    assert.strictEqual(mergeLoopStats(b, { measured: true, maxMs: null }), b);
    // 成長ログの合算: 2回めの実行が小さい値でも、1回めの大きい値が残る(合算用の控えは、成長ログには持たせない)
    const prev = { date: "2026-12-23", ranAt: "2026-12-23T00:00:00Z", eventLoop: b, facts: [] };
    const cur = { date: "2026-12-23", ranAt: "2026-12-23T05:00:00Z", eventLoop: a, facts: [] };
    const m = mergeGrowthLogs(prev, cur);
    assert.strictEqual(m.eventLoop, b); assert.ok(!("eventLoopBeforeThisRun" in m));
    assert.strictEqual(mergeGrowthLogs({ ...prev, eventLoop: a }, { ...cur, eventLoop: b }).eventLoop, b);
    const first = mergeGrowthLogs(null, cur);
    assert.strictEqual(first.eventLoop, a); assert.ok(!("eventLoopBeforeThisRun" in first));
    // 日付が違う記録とは合算しない(きのうの大きい値を、きょうに持ち越さない)
    assert.strictEqual(mergeGrowthLogs({ ...prev, date: "2026-12-22" }, cur).eventLoop, a);
    // v106 までの記録(eventLoop が無い)と合算しても、今回の値が残る
    assert.strictEqual(mergeGrowthLogs({ date: "2026-12-23", ranAt: "2026-12-23T00:00:00Z", facts: [] }, cur).eventLoop, a);
  });
  await t("E5 学習が途中で例外で終わっても、見張りのタイマーは残らない", async () => {
    assert.strictEqual(liveWatchTimers.size, 0);
    const st = makeStore();
    let started = 0;
    const origSet = global.setInterval;
    global.setInterval = function (fn, ms, ...rest) { if (ms === breath.LOOP_WATCH_RESOLUTION_MS) started++; return origSet(fn, ms, ...rest); };
    try {
      // 成長ログの保存(学習の終わり近く。失敗を受け止めていない書き込み)で、保存先が例外を出す
      const setJSON = async (k, v) => { if (/^learn:growthlog:/.test(k)) throw new Error("store down (test)"); return st.setJSON(k, v); };
      await assert.rejects(() => runLight(st, { upstashSetJSON: setJSON }), /store down \(test\)/);
    } finally { global.setInterval = origSet; }
    assert.strictEqual(started, 1, "見張りが始まっていない(確かめになっていない)");
    assert.strictEqual(liveWatchTimers.size, 0, "例外で終わった学習の、見張りのタイマーが残っている");
  });
  await t("E6 終了の合図で「実行中の印」を消したあとは、④-b が次の段階へ進んでも印を書き直さない(次の起動で「前回は途中で落ちた」と見誤らない)", async () => {
    const st = makeStore();
    const coreIds = hb.DEFAULT_BACKFILL_LEAGUES.filter((l) => !l.verify).map((l) => l.id);
    await hb.saveDataset({ upstashEnabled: true, upstashCmd: st.cmd, upstashGetJSON: st.getJSON, upstashSetJSON: st.setJSON }, ROWS, { builtAt: new Date(RUNAT.getTime() - 3600000).toISOString(), leagues: coreIds, droppedOldest: 0 });
    const run = async (releaseAtSet) => {
      const log = []; let released = null;
      const cmd = async (c) => {
        const isMarker = c[1] === mt.TUNE_INFLIGHT_KEY;
        if (isMarker) log.push(String(c[0]).toUpperCase());
        const out = await st.cmd(c);
        // 印が releaseAtSet 回書かれたところ(= ④-b の途中)で、終了の合図を受けたことにする(server.js が呼ぶのと同じ関数)
        if (isMarker && releaseAtSet && released === null && log.filter((x) => x === "SET").length === releaseAtSet) released = mt.releaseInflightMarkerOnShutdown();
        return out;
      };
      let out;
      try {
        out = await mt.tuneModelOnHistory({ upstashEnabled: true, upstashCmd: cmd, upstashGetJSON: st.getJSON, upstashSetJSON: st.setJSON, callApiFootball: async () => ({ response: [] }) }, W0, RUNAT, { dateKey: "2026-12-23", guardRecords: [] });
      } finally { hb.setActivatedLeagues([]); }
      return { out, log, released: released === null ? null : await released };
    };
    // 合図が無い回: 印は段階のたびに書き直され、最後に消える
    const plain = await run(0);
    assert.ok(plain.out && plain.out.ran === true, "④-b が動いていない: " + JSON.stringify(plain.out && plain.out.reasonJa));
    const setsPlain = plain.log.filter((x) => x === "SET").length;
    assert.ok(setsPlain >= 4, `印を書いた回数が少ない(確かめになっていない): ${setsPlain}`);
    assert.strictEqual(plain.log[plain.log.length - 1], "DEL");
    assert.strictEqual(st.data.has(mt.TUNE_INFLIGHT_KEY), false);
    // 2回めの印のあとに合図: 消したあとは、もう書かない
    const sig = await run(2);
    assert.strictEqual(sig.released, true);
    const firstDel = sig.log.indexOf("DEL");
    assert.strictEqual(sig.log.slice(0, firstDel).filter((x) => x === "SET").length, 2);
    assert.ok(!sig.log.slice(firstDel).includes("SET"), "印を消したあとに、また印を書いている: " + sig.log.join(","));
    assert.strictEqual(st.data.has(mt.TUNE_INFLIGHT_KEY), false);
    assert.ok(sig.out && sig.out.ran === true, "合図のあとも、計算そのものは最後まで進む(処理を終わらせるのは server.js)");
  });
  await t("E7 ここまでの学習の、見張りのタイマーは1つも残っていない", async () => {
    assert.strictEqual(liveWatchTimers.size, 0);
    global.setInterval = realSetInterval; global.clearInterval = realClearInterval;
  });

  // ======================================================================
  console.log("\n[F] 学習の中の重い計算が、合間に返事をはさむ走らせ方で呼ばれている");
  const srcOf = (f) => fs.readFileSync(L(f), "utf8");
  await t("F1 過去試合によるモデル調整(modelTuning.js): 交差検証の関門・レーティング・採点・材料づくりを breath.runAsync で走らせている", async () => {
    const s = srcOf("modelTuning.js");
    for (const re of [
      /const step = await breath\.runAsync\(corpusCvGateStepGen\(\{/,
      /chooseDrawBand, chooseDrawBandGen, drawBandDefault: DRAW_BAND_DEFAULT,/,
      /const rt = await breath\.runAsync\(fitTeamRatingsGen\(train, \{ nowMs: nowMsForRatings, xgAlpha: a \}\)\);/,
      /const rt = await breath\.runAsync\(fitTeamRatingsGen\(train, \{ nowMs: nowMsForRatings, xgAlpha: xgAlphaChosen, decayXiPerDay: x \}\)\);/,
      /if \(!ratingsTrain\) ratingsTrain = await breath\.runAsync\(fitTeamRatingsGen\(/,
      /rtPerLeague = await breath\.runAsync\(fitTeamRatingsGen\(/,
      /let ratingsFull = await breath\.runAsync\(fitTeamRatingsGen\(ds\.rows,/,
      /const fallbackGlobal = await breath\.runAsync\(fitTeamRatingsGen\(ds\.rows,/,
      /const baselineEval = await breath\.runAsync\(evaluateGen\(test, baseline\)\);/,
      /const currentEval = await breath\.runAsync\(evaluateGen\(test, adoptedWeights\)\);/,
      /const vsBaselineConsistency = await breath\.runAsync\(consistencyReportGen\(test, baseline, adoptedWeights, LEAGUE_NAMES_JA\)\);/,
      /try \{ v105 = await breath\.runAsync\(buildV105ContextGen\(fetched\.matches, runAt, namesById\)\); \}/,
      /const rows = await breath\.runAsync\(buildTrainingRowsGen\(fetched\.matches, 10, v105 \? \{/,
      /for \(const a of candidates\) scores\.push\(await scoreAlpha\(a\)\);/,
      /for \(const x of xiCandidates\) xiScores\.push\(await scoreXi\(x\)\);/,
    ]) assert.ok(re.test(s), "見つからない: " + re);
    assert.strictEqual((s.match(/holdoutBaseEval = await breath\.runAsync\(evaluateGen\(test, base\)\);/g) || []).length, 2);
    assert.strictEqual((s.match(/const ev = await breath\.runAsync\(evaluateGen\(testCopy, base\)\);/g) || []).length, 3);
    // 前向き交差検証の本体の中: レーティング・確認・交差検証・重みの学習を yield* でつないでいる
    const i0 = s.indexOf("function* corpusForwardCvGen("), i1 = s.indexOf("\n}\n", i0);
    const body = s.slice(i0, i1);
    assert.strictEqual((body.match(/ratings = yield\* fitTeamRatingsGen\(past,/g) || []).length, 2);
    assert.ok(/aCheck = yield\* checkAOnCorpusGen\(prepared, blocks, gate\.preA, base, gate\);/.test(body));
    assert.ok(/const cv = yield\* crossValidateGen\(prepared, \{/.test(body) && /procedure: function\* \(train, info\) \{/.test(body));
    assert.ok(/const w = yield\* fitOn\(train, /.test(body) && /finalWeights = yield\* fitOn\(prepared, runAt\.getTime\(\)\);/.test(body));
    assert.ok(/const fitOn = \(records, refMs\) => fitWeightsGradientDescentGen\(records, base, \{/.test(body));
    const j0 = s.indexOf("function* corpusCvGateStepGen(a) {"), j1 = s.indexOf("\n}\n", j0);
    const step = s.slice(j0, j1);
    assert.ok(/const res = yield\* corpusForwardCvGen\(rows, a\.base, runAt, ratingOpts,/.test(step));
    assert.ok(/ownGuard = yield\* ownRecordsGuardGen\(guardRecords, base, res\.finalWeights, corpusGate\);/.test(step));
    assert.ok(/\? yield\* a\.chooseDrawBandGen\(cvScoreBand, lastRows\.length\)/.test(step));
    assert.ok(/drawStep = yield\* drawLeague\.fitDrawByLeagueGen\(/.test(step));
  });
  await t("F2 毎日の学習(dailyJob.js)・挑戦者(challenger.js)・自動QA(autoQA.js): 重い計算を、合間に返事をはさむ走らせ方で呼んでいる", async () => {
    const d = srcOf("dailyJob.js");
    for (const re of [
      /featureEffectivenessToday = await breath\.runAsync\(computeFeatureEffectivenessGen\(usable, currentWeights, trustOpts\)\);/,
      /const cv = await breath\.runAsync\(crossValidateGen\(cvRecords, \{/,
      /procedure: function\* \(train\) \{ const c = yield\* p\.run\(train\); return c \? c\.w : null; \},/,
      /const finalC = await breath\.runAsync\(best\.p\.run\(cvRecords\)\);/,
      /run: function\* \(train\) \{ const w = yield\* fitWeightsGradientDescentGen\(train, currentWeights, trustOpts\);/,
      /run: function\* \(train\) \{ const b = yield\* pickBest\(train, gridOf\(currentWeights\)\);/,
      /run: function\* \(train\) \{ const eff = yield\* computeFeatureEffectivenessGen\(train, currentWeights, trustOpts\); const b = yield\* pickBest\(train, buildAblationCandidates\(eff, currentWeights\)\);/,
      /closeStageLoop\(\); \/\/ v106\.1: 前の段階/,
      /eventLoop: buildLoopStats\(\),/,
      /refreshLoopStats\(mergedGrowthLog\);/,
      /try \{ loopWatch = breath\.startLoopWatch\(\); loopWatchRef\.current = loopWatch; \}/,
      /loopStatsBeforeThisRun = existingToday && existingToday\.date === growthLog\.date \? \(existingToday\.eventLoop \|\| null\) : null;/,
      /merged\.eventLoop = mergeLoopStats\(loopStatsBeforeThisRun, mine\);/,
    ]) assert.ok(re.test(d), "見つからない: " + re);
    // 関数の中身の全体が try { … } finally { 見張りを止める } で囲まれている(どう終わっても止める)
    assert.ok(/async function runDailyLearning\(deps\) \{\n(?:  \/\/[^\n]*\n)+  const loopWatchRef = \{ current: null \};\n  try \{\n  const \{\n/.test(d), "関数の頭の形が違う");
    assert.ok(/\n  return \{ ok: true, \.\.\.mergedGrowthLog \};\n  \} finally \{\n(?:    \/\/[^\n]*\n)*    if \(loopWatchRef\.current\) loopWatchRef\.current\.stop\(\);\n  \}\n\}\n/.test(d), "関数の終わりの形が違う");
    assert.strictEqual((d.match(/loopWatchRef\.current/g) || []).length, 3);
    const c = srcOf("challenger.js");
    assert.ok(/const fit = await breath\.runAsync\(learnNightlyGen\(\{/.test(c));
    assert.strictEqual((c.match(/= yield\* fitWeightsGradientDescentGen\(/g) || []).length, 2);
    const q = srcOf("autoQA.js");
    assert.ok(/if \(\(ri & 255\) === 255\) await breath\.breathe\(\);/.test(q));
    assert.ok(/if \(playerNameMatches\(rows\[ri\]\[C\.name\], q\.match\)\) \{ hit = rows\[ri\]; break; \}/.test(q));
    // 日次の報告(server.js)に eventLoop の欄がある
    const sv = fs.readFileSync(path.join(S, "server.js"), "utf8");
    assert.ok(/eventLoop: g\.eventLoop \|\| null,/.test(sv));
  });
  await t("F3 同期の入口(これまでの名前)は、本体を最後まで走らせるだけ。本体の名前は Gen で終わり、外から使える", async () => {
    const pairs = [
      ["predictionModel.js", "fitWeightsGradientDescent", pm], ["predictionModel.js", "computeFeatureEffectiveness", pm],
      ["cvGate.js", "crossValidate", cv], ["teamRatings.js", "fitTeamRatings", tr],
      ["modelBacktest.js", "evaluate", mb], ["modelBacktest.js", "perMatchLosses", mb], ["modelBacktest.js", "evaluateByLeague", mb], ["modelBacktest.js", "consistencyReport", mb],
      ["drawLeague.js", "prepare", dl], ["drawLeague.js", "fitOnRange", dl], ["drawLeague.js", "crossValidateDraw", dl], ["drawLeague.js", "fitDrawByLeague", dl],
      ["ownElo.js", "chooseParams", oe], ["historicalBackfill.js", "buildTrainingRows", hb],
      ["modelTuning.js", "buildV105Context", mt], ["modelTuning.js", "checkAOnCorpus", mt], ["modelTuning.js", "corpusForwardCv", mt], ["modelTuning.js", "ownRecordsGuard", mt], ["modelTuning.js", "corpusCvGateStep", mt],
      ["challenger.js", "learnNightly", ch],
    ];
    for (const [file, name, mod] of pairs) {
      const s = srcOf(file);
      const re = new RegExp(`function ${name}\\(([^)]*)\\) \\{\\s*return breath\\.runSync\\(${name}Gen\\(\\1\\)\\);\\s*\\}`);
      assert.ok(re.test(s), `${file}: ${name} が、本体(${name}Gen)を最後まで走らせる形になっていない`);
      assert.ok(new RegExp(`function\\* ${name}Gen\\(`).test(s), `${file}: ${name}Gen が無い`);
      assert.strictEqual(typeof mod[name + "Gen"], "function", `${name}Gen が外から使えない`);
      assert.strictEqual(typeof mod[name], "function");
      assert.strictEqual(breath.isRunnable(mod[name + "Gen"]()), true, `${name}Gen が、途中で止められる計算を返していない`);
    }
    assert.strictEqual(typeof pm.computeNegativeLogLikelihoodGen, "function");
  });

  console.log(`\n=== 結果: ${pass}件成功 / ${fail}件失敗 ===`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error("FATAL", e); process.exit(1); });
