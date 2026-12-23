"use strict";
/**
 * server/learning/drawLeague.js
 * ------------------------------------------------
 * v103(2026年12月)★5「引き分けの扱い」: 大会を「引き分けの出方」で3つの群に分け、群ごとに
 *   ・ρ のずれ(Dixon-Coles の低スコア補正を、その群だけ少し動かす=引き分けの確率が動く)
 *   ・引き分け帯(オッズが無い試合で「引き分け」と予想する幅)
 * を学習する。採否は、A(重みの関門)と同じ形の「時系列の前向き交差検証+対応のある差の検定」で決める。
 *
 * ■ なぜ必要か
 *   引き分けの多さは大会ごとに違う(v101 から、予想した引き分け確率の平均と実際の割合を大会別に記録している)。
 *   これまでの ρ・引き分け帯は全大会で1つの値だった。
 *
 * ■ 何をするか(すべて過去試合のデータだけで。外部への問い合わせは無い)
 *   過去試合を古い順に5つの時期に分け、時期 k について:
 *     ① それより前の時期だけで、大会ごとの「実際の引き分け − 予想の引き分けの合計」を数える
 *        (試合の少ない大会は差を縮めて扱い、300試合に満たない大会は調整の対象外)。
 *     ② 差の小さい順に並べて3つの群に分ける(0 = 引き分けが予想より少ない / 1 = ほぼ予想どおり / 2 = 多い)。
 *     ③ 群ごとに、LogLoss が最小になる ρ のずれ(−0.15〜+0.15・0.005刻み)と、的中率が最大になる引き分け帯を選ぶ。
 *     ④ 時期 k の試合で、調整なし(全体の ρ・帯)と比べる。
 *   後ろ4つの時期の試合1件ごとの差を束ねて、平均・標準誤差・z を出す。
 *     ρ のずれ … LogLoss の改善が 0.0003 以上・z≥1.64・ほぼ全部の時期で改善(ρ は勝敗の予想を変えないので、的中率は動かない)
 *     引き分け帯 … 的中率の改善が +0.4pt 以上・z≥1.64・ほぼ全部の時期で改善(帯は確率を変えないので、LogLoss は動かない)
 *   通った部分だけを、全件で決め直した表にして重みに入れる。自社予想の記録でも悪化しないことを確かめる。
 *   すでに採用している部分は、束ねた改善がプラスのあいだは続ける(迷ったら現状維持)。マイナスになったら外す。
 *
 * ■ 守ること
 *   ・予想の選び方(オッズがある試合は最大確率・無い試合は期待得点の差と帯)は変えない。
 *   ・表に無い大会(学習していない大会・試合の少ない大会)は、全体の値のまま。
 *   ・ρ のずれの下限 0.0003 は、A の 0.001 より小さい。較正の層は1つの値を少し動かすだけなので効果も小さいため。
 *     偶然でないことの条件(z・時期の数)は A と同じ。
 * すべて純関数(保存先・外部APIに触れない)。
 */

const {
  poissonPmf, computeMatchProbabilitiesRaw, predictOutcomeV2, lambdaPairFast,
  isValidDrawTable, drawTableOf, effectiveWeightsFor, DRAW_RHO_OFFSET_MAX, DRAW_BAND_MIN, DRAW_BAND_MAX,
} = require("./predictionModel");
const { timeBlocks, pairedStats } = require("./cvGate");
const breath = require("./breath"); // v106.1: 重い計算の合間に画面への返事をはさむ道具(計算の中身は変えない)

const DEFAULTS = {
  folds: 5,
  minN: 1000,            // 束ねた検証の最小件数
  minGain: 0.0003,       // ρ のずれ: LogLoss の改善の下限
  minZ: 1.64,
  minLeagueN: 300,       // 学習の範囲にこの件数が無い大会は、調整の対象外
  shrinkK: 200,          // 大会ごとの差を縮める強さ(試合が少ないほど 0 に寄せる)
  offsetStep: 0.005, offsetMax: 0.15,
  bandCandidates: [0.03, 0.06, 0.10, 0.15, 0.20, 0.25],
  bandMinGainPt: 0.4,    // 引き分け帯: 的中率の改善の下限(v78 の全体の帯と同じ)
  minTrain: 1000, minValid: 200,
  guardMinRecords: 100, guardMaxLoss: 0.002, guardAccTolPt: 0.5,
  changeThreshold: 0.005, // 表の ρ のずれがこれ未満しか動かず、群も帯も同じなら、保存し直さない
};
const P_FLOOR = 0.005; // 学習の損失と同じ下限
const GROUP_LABELS_JA = ["引き分けが予想より少ない大会", "引き分けがほぼ予想どおりの大会", "引き分けが予想より多い大会"];
const OUT_HOME = 0, OUT_DRAW = 1, OUT_AWAY = 2;
const r4 = (v) => Math.round(v * 10000) / 10000;
const r5 = (v) => Math.round(v * 100000) / 100000;
const r2 = (v) => Math.round(v * 100) / 100;
const r1 = (v) => Math.round(v * 10) / 10;
const fin = (v) => typeof v === "number" && Number.isFinite(v);

function envNum(name, def) {
  const v = process.env[name];
  return (v !== undefined && v !== "" && Number.isFinite(Number(v))) ? Number(v) : def;
}
function optionsOf(over) {
  const o = { ...DEFAULTS, ...(over || {}) };
  if (!(over && fin(over.minGain))) o.minGain = envNum("DRAW_GATE_MIN_LOGLOSS_GAIN", DEFAULTS.minGain);
  if (!(over && fin(over.minZ))) o.minZ = envNum("DRAW_GATE_MIN_Z", DEFAULTS.minZ);
  if (!(over && fin(over.bandMinGainPt))) o.bandMinGainPt = envNum("DRAW_GATE_BAND_MIN_GAIN_PT", DEFAULTS.bandMinGainPt);
  // 候補を選ぶときの下限(学習の範囲での改善)。渡さなければ、採用の関門の下限と同じ値(これまでと同じ動き)
  o.bandSelectMinGainPt = (over && fin(over.bandSelectMinGainPt)) ? over.bandSelectMinGainPt : o.bandMinGainPt;
  o.folds = Math.max(3, Math.min(10, Math.floor(o.folds)));
  o.offsetMax = Math.min(o.offsetMax, DRAW_RHO_OFFSET_MAX);
  o.enabled = String(process.env.DRAW_BY_LEAGUE || "1") !== "0";
  return o;
}

/**
 * 過去試合の行(特徴量つき)を、この計算に必要な数字だけの小さな形にする(1行 = 数個の数字。4万行で約2MB)。
 * @param {Array<{features, actualWinner, leagueId}>} prepared 古い順
 * @param {object} weights 期待得点を出す重み(引き分けの表は見ない)
 */
function compactRows(prepared, weights) {
  const list = Array.isArray(prepared) ? prepared : [];
  const n = list.length;
  const lamH = new Float64Array(n), lamA = new Float64Array(n);
  const out = new Uint8Array(n), league = new Int32Array(n), ok = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const r = list[i];
    if (!r || !r.features) continue;
    const o = r.actualWinner === "home" ? OUT_HOME : r.actualWinner === "draw" ? OUT_DRAW : r.actualWinner === "away" ? OUT_AWAY : -1;
    if (o < 0) continue;
    const lam = lambdaPairFast(r.features, weights);
    lamH[i] = lam.homeLambda; lamA[i] = lam.awayLambda;
    out[i] = o;
    const id = Number(r.leagueId);
    league[i] = Number.isInteger(id) && id > 0 ? id : 0;
    ok[i] = 1;
  }
  return { n, lamH, lamA, out, league, ok };
}

/**
 * ρ を変えたときの勝敗の確率を、行ごとに速く出すための下ごしらえ。
 *   Dixon-Coles の補正は 0-0・1-0・0-1・1-1 の4マスだけを動かし、動かす量は4マスとも ρ×(1-1 の確率)になる
 *   (0-0 と 1-1 は減り、1-0 と 0-1 は増える。合計は変わらない)。だから
 *       引き分け(ρ) = 引き分け(0) − 2ρq / ホーム勝ち(ρ) = ホーム勝ち(0) + ρq / アウェイ勝ち(ρ) = アウェイ勝ち(0) + ρq
 *   (q = 1-1 の確率を、0〜8点の格子の合計で割った値)。マスの確率が負になる ρ(ふつうは起きない)のときだけ、元の関数で計算する。
 *   元の関数(computeMatchProbabilitiesRaw)と同じ値になることを v103_draw_test.js が乱数で確かめる。
 */
function prepare(rows) {
  return breath.runSync(prepareGen(rows));
}
/** v106.1: prepare の本体(1024行ごとに切れ目。中身は同じ) */
function* prepareGen(rows) {
  const n = rows.n;
  const H = new Float64Array(n), D = new Float64Array(n), A = new Float64Array(n), Q = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    if ((i & 1023) === 1023) yield; // 切れ目(1行ぶんが終わったところ)
    if (!rows.ok[i]) continue;
    const lam = rows.lamH[i], mu = rows.lamA[i];
    const p = computeMatchProbabilitiesRaw(lam, mu, undefined, 0);
    H[i] = p.homeWin; D[i] = p.draw; A[i] = p.awayWin;
    let sh = 0, sa = 0;
    for (let k = 0; k <= 8; k++) { sh += poissonPmf(k, lam); sa += poissonPmf(k, mu); }
    const total = sh * sa;
    Q[i] = total > 0 ? (poissonPmf(1, lam) * poissonPmf(1, mu)) / total : 0;
  }
  return { H, D, A, Q };
}
/** 行 i の「実際に起きた結果」の確率(ρ を指定) */
function pActualAt(rows, pre, i, rho) {
  const o = rows.out[i];
  if (!rho) return o === OUT_HOME ? pre.H[i] : o === OUT_DRAW ? pre.D[i] : pre.A[i];
  const lam = rows.lamH[i], mu = rows.lamA[i];
  if (1 - lam * mu * rho < 0 || 1 + lam * rho < 0 || 1 + mu * rho < 0 || 1 - rho < 0) {
    const p = computeMatchProbabilitiesRaw(lam, mu, undefined, rho);
    return o === OUT_HOME ? p.homeWin : o === OUT_DRAW ? p.draw : p.awayWin;
  }
  const shift = rho * pre.Q[i];
  return o === OUT_DRAW ? pre.D[i] - 2 * shift : (o === OUT_HOME ? pre.H[i] : pre.A[i]) + shift;
}
/** 行 i の引き分けの確率(ρ を指定) */
function pDrawAt(rows, pre, i, rho) {
  if (!rho) return pre.D[i];
  const lam = rows.lamH[i], mu = rows.lamA[i];
  if (1 - lam * mu * rho < 0 || 1 + lam * rho < 0 || 1 + mu * rho < 0 || 1 - rho < 0) {
    return computeMatchProbabilitiesRaw(lam, mu, undefined, rho).draw;
  }
  return pre.D[i] - 2 * rho * pre.Q[i];
}
/** 行 i の勝敗の予想(期待得点の差と引き分け帯。predictOutcomeV2 と同じ決め方) */
function pickAt(rows, i, band) {
  const diff = rows.lamH[i] - rows.lamA[i];
  return diff > band ? OUT_HOME : diff < -band ? OUT_AWAY : OUT_DRAW;
}

/**
 * [0, end) の行だけで、群・群ごとの ρ のずれ・群ごとの引き分け帯を決める。
 * @returns {{groups:Object, rhoOffset:number[], band:number[], stats:Array}|null} 群を作れなければ null
 */
function fitOnRange(rows, pre, end, baseRho, baseBand, o) {
  return breath.runSync(fitOnRangeGen(rows, pre, end, baseRho, baseBand, o));
}
/** v106.1: fitOnRange の本体(行のかたまりごとに切れ目。中身は同じ) */
function* fitOnRangeGen(rows, pre, end, baseRho, baseBand, o) {
  const tallies = new Map(); // 大会の番号 → { n, draws, pred }
  for (let i = 0; i < end; i++) {
    if ((i & 4095) === 4095) yield; // 切れ目(1行ぶんが終わったところ)
    if (!rows.ok[i]) continue;
    const id = rows.league[i];
    if (!(id > 0)) continue;
    let t = tallies.get(id);
    if (!t) { t = { id, n: 0, draws: 0, pred: 0 }; tallies.set(id, t); }
    t.n++;
    if (rows.out[i] === OUT_DRAW) t.draws++;
    t.pred += pDrawAt(rows, pre, i, baseRho);
  }
  const elig = [...tallies.values()].filter((t) => t.n >= o.minLeagueN)
    .map((t) => ({ ...t, gap: (t.draws - t.pred) / (t.n + o.shrinkK) }));
  if (elig.length < 3) return null;
  elig.sort((a, b) => (a.gap - b.gap) || (a.id - b.id));
  const third = Math.floor(elig.length / 3);
  const groups = {};
  elig.forEach((t, idx) => { groups[String(t.id)] = idx < third ? 0 : (idx >= elig.length - third ? 2 : 1); });
  // ρ のずれの候補(0 を必ず含む)
  const steps = Math.round(o.offsetMax / o.offsetStep);
  const offsets = [];
  for (let k = -steps; k <= steps; k++) offsets.push(Math.round(k * o.offsetStep * 1000) / 1000);
  const bands = [...new Set([baseBand, ...o.bandCandidates])].filter((b) => fin(b) && b >= DRAW_BAND_MIN && b <= DRAW_BAND_MAX).sort((a, b) => a - b);
  const baseBandUsable = bands.includes(baseBand);
  const nllSum = [0, 1, 2].map(() => new Float64Array(offsets.length));
  const hitSum = [0, 1, 2].map(() => new Float64Array(bands.length));
  const drawPred = [0, 1, 2].map(() => new Float64Array(bands.length));
  const baseHit = [0, 0, 0];
  const cnt = [0, 0, 0], drawsAct = [0, 0, 0], predSum = [0, 0, 0];
  for (let i = 0; i < end; i++) {
    if ((i & 511) === 511) yield; // 切れ目(1行ぶんが終わったところ。この行は候補の数だけ計算するので、間隔を短くする)
    if (!rows.ok[i]) continue;
    const g = groups[String(rows.league[i])];
    if (g === undefined) continue;
    cnt[g]++;
    if (rows.out[i] === OUT_DRAW) drawsAct[g]++;
    predSum[g] += pDrawAt(rows, pre, i, baseRho);
    const ns = nllSum[g];
    for (let d = 0; d < offsets.length; d++) ns[d] += -Math.log(Math.max(P_FLOOR, pActualAt(rows, pre, i, baseRho + offsets[d])));
    const hs = hitSum[g], dp = drawPred[g];
    for (let b = 0; b < bands.length; b++) {
      const pk = pickAt(rows, i, bands[b]);
      if (pk === rows.out[i]) hs[b]++;
      if (pk === OUT_DRAW) dp[b]++;
    }
    if (pickAt(rows, i, baseBand) === rows.out[i]) baseHit[g]++;
  }
  const zeroIdx = offsets.indexOf(0);
  const rhoOffset = [0, 0, 0], band = [baseBand, baseBand, baseBand];
  for (let g = 0; g < 3; g++) {
    if (!cnt[g]) continue;
    // ρ のずれ: 損失が最小。同点(差が 1e-12 未満)なら 0 に近いほう
    let best = zeroIdx, bestV = nllSum[g][zeroIdx];
    for (let d = 0; d < offsets.length; d++) {
      const v = nllSum[g][d];
      if (v < bestV - 1e-12 || (Math.abs(v - bestV) <= 1e-12 && Math.abs(offsets[d]) < Math.abs(offsets[best]))) { best = d; bestV = v; }
    }
    rhoOffset[g] = offsets[best];
    // 引き分け帯: 的中がいちばん多い帯。全体の帯より +bandMinGainPt 以上良く、引き分けの予想が0件にならないときだけ変える(v78 と同じ門番)
    if (baseBandUsable) {
      let bb = -1, bbHits = -1;
      for (let b = 0; b < bands.length; b++) {
        if (!(drawPred[g][b] > 0)) continue;
        if (hitSum[g][b] > bbHits) { bbHits = hitSum[g][b]; bb = b; }
      }
      if (bb >= 0 && bands[bb] !== baseBand && ((bbHits - baseHit[g]) / cnt[g]) * 100 >= o.bandSelectMinGainPt) band[g] = bands[bb];
    }
  }
  const stats = [0, 1, 2].map((g) => ({
    group: g, labelJa: GROUP_LABELS_JA[g],
    leagues: elig.filter((t) => groups[String(t.id)] === g).map((t) => t.id),
    n: cnt[g],
    drawActualPct: cnt[g] ? r1((drawsAct[g] / cnt[g]) * 100) : null,
    drawPredPct: cnt[g] ? r1((predSum[g] / cnt[g]) * 100) : null,
    rhoOffset: rhoOffset[g], band: band[g],
  }));
  return { groups, rhoOffset, band, stats };
}

function zOut(z) { return z === null ? null : (Number.isFinite(z) ? r2(z) : (z > 0 ? "Infinity" : "-Infinity")); }

/**
 * 前向きの交差検証(ρ のずれ・引き分け帯のそれぞれ)。
 */
function crossValidateDraw(rows, pre, baseRho, baseBand, o) {
  return breath.runSync(crossValidateDrawGen(rows, pre, baseRho, baseBand, o));
}
/** v106.1: crossValidateDraw の本体(時期ごとの学習の切れ目をつなぎ、検証の行 1024件ごとにも切れ目。中身は同じ) */
function* crossValidateDrawGen(rows, pre, baseRho, baseBand, o) {
  const blocks = timeBlocks(rows.n, o.folds);
  const dRho = [], dHit = [];
  let baseNll = 0, candNll = 0, baseHits = 0, candHits = 0, nEval = 0;
  let rhoFoldsWith = 0, rhoFoldsPos = 0, bandFoldsWith = 0, bandFoldsPos = 0;
  const perFold = [];
  for (let f = 1; f < blocks.length; f++) {
    const [bs, be] = blocks[f];
    let trainN = 0, validN = 0;
    for (let i = 0; i < bs; i++) if (rows.ok[i]) trainN++;
    for (let i = bs; i < be; i++) if (rows.ok[i]) validN++;
    if (trainN < o.minTrain || validN < o.minValid) { perFold.push({ fold: f, skipped: true, train: trainN, valid: validN }); continue; }
    const fit = yield* fitOnRangeGen(rows, pre, bs, baseRho, baseBand, o);
    const rhoCand = !!(fit && fit.rhoOffset.some((x) => x !== 0));
    const bandCand = !!(fit && fit.band.some((x) => x !== baseBand));
    let fRho = 0, fHit = 0;
    for (let i = bs; i < be; i++) {
      if ((i & 1023) === 1023) yield; // 切れ目(1行ぶんが終わったところ)
      if (!rows.ok[i]) continue;
      const g = fit ? fit.groups[String(rows.league[i])] : undefined;
      const lb = -Math.log(Math.max(P_FLOOR, pActualAt(rows, pre, i, baseRho)));
      const lc = (g === undefined || !rhoCand) ? lb : -Math.log(Math.max(P_FLOOR, pActualAt(rows, pre, i, baseRho + fit.rhoOffset[g])));
      const hb = pickAt(rows, i, baseBand) === rows.out[i] ? 1 : 0;
      const hc = (g === undefined || !bandCand) ? hb : (pickAt(rows, i, fit.band[g]) === rows.out[i] ? 1 : 0);
      dRho.push(lb - lc); dHit.push(hc - hb);
      fRho += lb - lc; fHit += hc - hb;
      baseNll += lb; candNll += lc; baseHits += hb; candHits += hc; nEval++;
    }
    if (rhoCand) { rhoFoldsWith++; if (fRho > 0) rhoFoldsPos++; }
    if (bandCand) { bandFoldsWith++; if (fHit > 0) bandFoldsPos++; }
    perFold.push({
      fold: f, train: trainN, valid: validN, rhoCandidate: rhoCand, bandCandidate: bandCand,
      rhoGain: validN ? r5(fRho / validN) : null, hitDeltaPt: validN ? r2((fHit / validN) * 100) : null,
      rhoOffset: fit ? fit.rhoOffset : null, band: fit ? fit.band : null,
    });
  }
  const sr = pairedStats(dRho), sh = pairedStats(dHit);
  const needRho = Math.max(1, rhoFoldsWith - 1), needBand = Math.max(1, bandFoldsWith - 1);
  const rhoPass = nEval >= o.minN && sr.gain !== null && sr.gain >= o.minGain && sr.z !== null && sr.z >= o.minZ && rhoFoldsWith > 0 && rhoFoldsPos >= needRho;
  const gainPt = sh.gain === null ? null : sh.gain * 100;
  const bandPass = nEval >= o.minN && gainPt !== null && gainPt >= o.bandMinGainPt && sh.z !== null && sh.z >= o.minZ && bandFoldsWith > 0 && bandFoldsPos >= needBand;
  return {
    n: nEval, perFold,
    rho: {
      n: nEval, gain: sr.gain === null ? null : r5(sr.gain), gainRaw: sr.gain, se: sr.se === null ? null : r5(sr.se), z: zOut(sr.z),
      baseLogLoss: nEval ? r4(baseNll / nEval) : null, candLogLoss: nEval ? r4(candNll / nEval) : null,
      foldsWithCandidate: rhoFoldsWith, positiveFolds: rhoFoldsPos, minGain: o.minGain, minZ: o.minZ, passed: rhoPass,
    },
    band: {
      n: nEval, gainPt: gainPt === null ? null : r2(gainPt), gainPtRaw: gainPt, z: zOut(sh.z),
      accBasePct: nEval ? r1((baseHits / nEval) * 100) : null, accCandPct: nEval ? r1((candHits / nEval) * 100) : null,
      foldsWithCandidate: bandFoldsWith, positiveFolds: bandFoldsPos, minGainPt: o.bandMinGainPt, minZ: o.minZ, passed: bandPass,
    },
  };
}

/** 自社予想の記録(本番と同じ特徴量)で、表を入れても悪化しないか。表に載っている大会の記録だけで比べる */
function ownGuard(records, weightsNoTable, table, o) {
  const withTable = { ...weightsNoTable, drawByLeague: table };
  const diffs = [];
  let n = 0, bHits = 0, cHits = 0, bSum = 0, cSum = 0;
  for (const r of records || []) {
    if (!r || !r.actualWinner || !r.features || typeof r.features !== "object") continue;
    if (table.groups[String(r.leagueId)] === undefined) continue;
    const we = effectiveWeightsFor(withTable, r.leagueId);
    const pb = predictOutcomeV2(r.features, weightsNoTable);
    const pc = predictOutcomeV2(r.features, we);
    const prb = computeMatchProbabilitiesRaw(pb.homeLambda, pb.awayLambda, undefined, fin(weightsNoTable.rho) ? weightsNoTable.rho : 0);
    const prc = computeMatchProbabilitiesRaw(pc.homeLambda, pc.awayLambda, undefined, fin(we.rho) ? we.rho : 0);
    const pick = (pr) => (r.actualWinner === "home" ? pr.homeWin : r.actualWinner === "away" ? pr.awayWin : pr.draw);
    const lb = -Math.log(Math.max(P_FLOOR, pick(prb))), lc = -Math.log(Math.max(P_FLOOR, pick(prc)));
    diffs.push(lb - lc); bSum += lb; cSum += lc;
    if (pb.predictedWinner === r.actualWinner) bHits++;
    if (pc.predictedWinner === r.actualWinner) cHits++;
    n++;
  }
  if (n < o.guardMinRecords) {
    return { checked: false, ok: true, n, reasonJa: `調整の対象の大会の自社予想の記録が${n}件で、確認に必要な${o.guardMinRecords}件に達していないため、自社記録での確認は行っていません。` };
  }
  const st = pairedStats(diffs);
  const accDeltaPt = r1(((cHits - bHits) / n) * 100);
  const ok = st.gain !== null && st.gain >= -o.guardMaxLoss && accDeltaPt >= -o.guardAccTolPt;
  return {
    checked: true, ok, n, gain: r5(st.gain), z: zOut(st.z), baseLogLoss: r4(bSum / n), candLogLoss: r4(cSum / n), accDeltaPt,
    reasonJa: ok
      ? `調整の対象の大会の自社予想の記録${n}件でも悪化していません(LogLoss ${r4(bSum / n)}→${r4(cSum / n)}・的中率の変化 ${accDeltaPt >= 0 ? "+" : ""}${accDeltaPt}pt)。`
      : `調整の対象の大会の自社予想の記録${n}件では悪化しました(LogLoss ${r4(bSum / n)}→${r4(cSum / n)}・的中率の変化 ${accDeltaPt >= 0 ? "+" : ""}${accDeltaPt}pt)。`,
  };
}

/** 2つの表が、実質同じか(群・帯が同じで、ρ のずれの差が changeThreshold 未満) */
function sameTable(a, b, threshold) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  const ka = Object.keys(a.groups).sort(), kb = Object.keys(b.groups).sort();
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i++) { if (ka[i] !== kb[i] || a.groups[ka[i]] !== b.groups[kb[i]]) return false; }
  for (let g = 0; g < 3; g++) { if (Math.abs(a.rhoOffset[g] - b.rhoOffset[g]) >= threshold) return false; }
  const ba = Array.isArray(a.band) ? a.band : null, bb = Array.isArray(b.band) ? b.band : null;
  if (!!ba !== !!bb) return false;
  if (ba && bb) { for (let g = 0; g < 3; g++) { if (Math.abs(ba[g] - bb[g]) > 1e-9) return false; } }
  return true;
}

/**
 * ★5 の1回ぶん(純関数)。
 * @param {object} rows compactRows の戻り値(古い順)
 * @param {object} a
 *   - baseRho / baseBand: 全体の ρ・引き分け帯(この重みで期待得点を出してある)
 *   - prevTable: いま重みに入っている表(無ければ null)
 *   - guardRecords / guardWeights: 自社予想の記録と、表を外した重み(確認用)
 *   - nowIso
 * @returns {{ran, change, table, fittedTable, cv, groups, guard, reasonJa}}
 *   change: "start" | "update" | "keep" | "remove" | "none"
 *   table: 重みに入れる表(change が start / update のとき新しい表、keep のとき今の表、remove / none のとき null)
 *   fittedTable: 関門に関わらず、今夜の全件で決めた表(挑戦者モデル用。作れなければ undefined)
 */
function fitDrawByLeague(rows, a) {
  return breath.runSync(fitDrawByLeagueGen(rows, a));
}
/** v106.1: fitDrawByLeague の本体(下ごしらえ・交差検証・全件の学習の切れ目をつなぐ。中身は同じ) */
function* fitDrawByLeagueGen(rows, a) {
  const o = optionsOf(a && a.opts);
  const baseRho = fin(a && a.baseRho) ? a.baseRho : 0;
  const baseBand = fin(a && a.baseBand) ? a.baseBand : 0.15;
  const prev = (a && a.prevTable && isValidDrawTable(a.prevTable)) ? a.prevTable : null;
  const nowIso = (a && a.nowIso) || new Date().toISOString();
  const nUsable = (() => { let c = 0; for (let i = 0; i < rows.n; i++) if (rows.ok[i]) c++; return c; })();
  const intro = `過去試合${nUsable}件で、大会を引き分けの出方で3つの群に分け、群ごとの ρ のずれと引き分け帯を、前の時期だけで決めて次の時期で確かめました(前向きの交差検証)。`;
  if (!o.enabled) {
    return { ran: false, change: prev ? "keep" : "none", table: prev, reasonJa: "リーグ群別の引き分けの調整の学習は、設定(DRAW_BY_LEAGUE=0)で止めてあります。" };
  }
  const pre = yield* prepareGen(rows);
  const cv = yield* crossValidateDrawGen(rows, pre, baseRho, baseBand, o);
  const full = yield* fitOnRangeGen(rows, pre, rows.n, baseRho, baseBand, o);
  if (!full) {
    return {
      ran: true, change: prev ? "remove" : "none", table: null, cv: { rho: publicCv(cv.rho), band: publicCv(cv.band), perFold: cv.perFold }, groups: [],
      reasonJa: `${intro}調整の対象にできる大会(学習の範囲に${o.minLeagueN}試合以上)が3つに満たないため、引き分けの調整は入れていません。`,
    };
  }
  const prevHasRho = !!(prev && prev.rhoOffset.some((x) => x !== 0));
  const prevHasBand = !!(prev && Array.isArray(prev.band));
  // 採用の判断: 通った部分は採用。すでに採用している部分は、束ねた改善がプラスのあいだは続ける
  const rhoUse = cv.rho.passed || (prevHasRho && fin(cv.rho.gainRaw) && cv.rho.gainRaw > 0);
  const bandUse = cv.band.passed || (prevHasBand && fin(cv.band.gainPtRaw) && cv.band.gainPtRaw > 0);
  const fullHasRho = full.rhoOffset.some((x) => x !== 0);
  const fullHasBand = full.band.some((x) => x !== baseBand);
  const fittedTable = (fullHasRho || fullHasBand)
    ? { v: 1, groups: full.groups, rhoOffset: full.rhoOffset, band: fullHasBand ? full.band : null, fittedAt: nowIso }
    : null;
  let cand = null;
  if ((rhoUse && fullHasRho) || (bandUse && fullHasBand)) {
    cand = {
      v: 1, groups: full.groups,
      rhoOffset: (rhoUse && fullHasRho) ? full.rhoOffset : [0, 0, 0],
      band: (bandUse && fullHasBand) ? full.band : null,
      fittedAt: nowIso,
    };
    if (!isValidDrawTable(cand)) cand = null;
  }
  const z = (x) => (x === null ? "測定不可" : String(x));
  const sRho = cv.rho.passed
    ? `群ごとの ρ のずれは、検証${cv.rho.n}件で LogLoss を${z(cv.rho.gain)}改善しました(z=${z(cv.rho.z)}・改善した時期${cv.rho.positiveFolds}/${cv.rho.foldsWithCandidate})。`
    : `群ごとの ρ のずれは、検証${cv.rho.n}件で LogLoss の改善が${z(cv.rho.gain)}・z=${z(cv.rho.z)}・改善した時期${cv.rho.positiveFolds}/${cv.rho.foldsWithCandidate}で、採用の条件(改善${o.minGain}以上・z ${o.minZ}以上・ほぼ全部の時期で改善)を満たしませんでした。`;
  const sBand = cv.band.passed
    ? `群ごとの引き分け帯は、検証${cv.band.n}件で的中率を${z(cv.band.gainPt)}pt改善しました(z=${z(cv.band.z)}・改善した時期${cv.band.positiveFolds}/${cv.band.foldsWithCandidate})。`
    : `群ごとの引き分け帯は、検証${cv.band.n}件で的中率の変化が${z(cv.band.gainPt)}pt・z=${z(cv.band.z)}で、採用の条件(+${o.bandMinGainPt}pt以上・z ${o.minZ}以上・ほぼ全部の時期で改善)を満たしませんでした。`;
  let guard = null;
  if (cand && a && Array.isArray(a.guardRecords) && a.guardWeights) {
    const wNo = { ...a.guardWeights };
    delete wNo.drawByLeague;
    guard = ownGuard(a.guardRecords, wNo, cand, o);
    if (!guard.ok) cand = null;
  }
  let change, table, sFinal;
  if (cand) {
    if (!prev) { change = "start"; table = cand; sFinal = "リーグ群別の引き分けの調整を採用しました。"; }
    else if (sameTable(prev, cand, o.changeThreshold)) { change = "keep"; table = prev; sFinal = "リーグ群別の引き分けの調整は、いまの値のまま続けます。"; }
    else { change = "update"; table = cand; sFinal = "リーグ群別の引き分けの調整を続けます(値を更新しました)。"; }
  } else if (prev) {
    change = "remove"; table = null; sFinal = "リーグ群別の引き分けの調整をやめました。";
  } else {
    change = "none"; table = null; sFinal = "引き分けの調整は入れていません。";
  }
  const groupsOut = full.stats.map((s) => ({
    ...s,
    rhoOffsetUsed: table ? table.rhoOffset[s.group] : 0,
    bandUsed: (table && Array.isArray(table.band)) ? table.band[s.group] : baseBand,
  }));
  return {
    ran: true, change, table, fittedTable,
    cv: { rho: publicCv(cv.rho), band: publicCv(cv.band), perFold: cv.perFold },
    groups: groupsOut, guard, baseRho: r4(baseRho), baseBand,
    reasonJa: `${intro}${sRho}${sBand}${guard && guard.reasonJa ? guard.reasonJa : ""}${sFinal}`,
  };
}
function publicCv(c) { const out = { ...c }; delete out.gainRaw; delete out.gainPtRaw; return out; }

/** 記録・画面用の短い要約(表そのものは持たせない: 大会の番号の一覧は groups にある) */
function summarize(step) {
  if (!step) return null;
  return {
    ran: step.ran === true, change: step.change || null, saved: step.saved ?? null,
    adopted: !!step.table,
    rhoOffset: step.table ? step.table.rhoOffset : null,
    band: step.table && Array.isArray(step.table.band) ? step.table.band : null,
    baseRho: step.baseRho ?? null, baseBand: step.baseBand ?? null,
    cv: step.cv ? { rho: step.cv.rho, band: step.cv.band } : null,
    groups: Array.isArray(step.groups) ? step.groups : null,
    guard: step.guard || null,
    reasonJa: step.reasonJa || null,
  };
}

module.exports = {
  DEFAULTS, GROUP_LABELS_JA, optionsOf,
  compactRows, prepare, pActualAt, pDrawAt, pickAt, fitOnRange, crossValidateDraw, ownGuard, sameTable, fitDrawByLeague, summarize,
  prepareGen, fitOnRangeGen, crossValidateDrawGen, fitDrawByLeagueGen, // v106.1: 合間に返事をはさめる本体
  drawTableOf,
};
