"use strict";
/**
 * server/learning/challenger.js
 * ------------------------------------------------
 * v103(2026年12月)D「挑戦者モデル」: 関門なしで毎晩学ぶ裏のモデルを、公開中のモデル(王者)と同じ試合で比べる。
 *
 * ■ なぜ必要か(本番実測 12/2〜12/8)
 *   公開中の重み(王者・learn:weights)は、関門(交差検証の検定・自社記録での確認)を通った変更だけを受け入れる。
 *   関門は「過去の記録に当てはめ直した成績」で決めるため、本当に良い変更でも通らない日が続くことがある
 *   (過去試合で学んだ重みは、検定を z≒9 で通りながら、自社記録の的中率の確認で5日続けて見送られた)。
 *   過去に当てはめ直すのではなく、**これから起きる試合の予想**で比べれば、当てはめ直しの甘さも辛さも入らない。
 *
 * ■ 何をするか
 *   ・挑戦者(learn:weights:challenger)は、毎晩の学習結果を関門なしで受け入れる(自社記録の勾配降下+軽い正則化。
 *     過去試合で学んだ値があれば、そこへ軽く引き寄せる)。数値として壊れた重みは isSaneWeights が弾く。
 *   ・予想を立てるとき、同じ試合を挑戦者の重みでも計算して、記録に残す(record.challenger。画面には出さない)。
 *     計算の手順は王者と同じ(期待得点 → ρ → 市場ブレンド → 2つ目の意見。確率の較正の前)。
 *     同じ手順の関数で王者も計算し直し、記録した値と食い違わないことを毎回確かめる(pipelineMismatch)。
 *   ・答え合わせのとき、王者と挑戦者を同じ試合で採点する(Brier・LogLoss・的中)。
 *   ・毎晩、直近30日の同じ試合での差を束ねる。挑戦者が LogLoss で偶然でない差(z≥1.64)をつけ、的中率が
 *     0.5ポイント以上は落ちず、200試合以上あるとき、挑戦者の重みを王者にする(交代)。交代後の挑戦者は、新しい王者から学び直す。
 *
 * ■ 守ること
 *   ・王者の予想・確率は、交代が起きるまで1ビットも変えない(挑戦者は記録に同居するだけ。保存先の追加は予想1件あたり0コマンド)。
 *   ・比べるのは「朝の版・較正の前」の確率どうし(王者が直前版に差し替わっていても、朝の版で比べる=同じ材料どうし)。
 *   ・交代の根拠にするのは、いまの挑戦者の系統(gen)が出した予想だけ(交代の前の系統の成績を、次の交代に使い回さない)。
 *   ・王者と重みが同じ日は、記録に残さない(差が0の試合で件数だけ増やさない)。
 *
 * ■ 正直な限界
 *   ・毎晩判定を繰り返すので、「1回の検定で5%」より多く偶然が通りうる。交代しても挑戦者は新しい王者から学び直し、
 *     同じ物差しで比べ続ける(悪い交代は、次の挑戦者が上回れば戻る)。
 *   ・挑戦者は毎晩動くので、30日の成績は「同じ1つの重み」の成績ではなく「関門なしで学び続ける方針」の成績。
 * 純関数が中心。保存先に触れるのは runNightly / readPromotions だけ。
 */

const {
  EXTENDED_DEFAULT_WEIGHTS, LEARNABLE_KEYS, WEIGHT_LABELS_JA,
  predictOutcomeV2, computeMatchProbabilitiesRaw, applyMarketBlend, applySecondOpinionBlend,
  fitWeightsGradientDescent, computeNegativeLogLikelihood, isSaneWeights, blendProbs, baselineProbsOf,
  effectiveWeightsFor, stripWeightsExtras, isValidDrawTable,
  fitWeightsGradientDescentGen, // v106.1: 合間に画面への返事をはさめる本体
} = require("./predictionModel");
const { pairedStats } = require("./cvGate");
const breath = require("./breath"); // v106.1: 重い計算の合間に画面への返事をはさむ道具(計算の中身は変えない)
const { morningViewOf } = require("./lineupWatch");

const CHALLENGER_KEY = "learn:weights:challenger";
const PROMOTIONS_KEY = "learn:challenger:promotions";
const PROMOTIONS_KEEP = 20;
const P_FLOOR = 0.005; // 採点の下限(accuracyTracker・lineupWatch と同じ)
const LN3 = Math.log(3);
const UNIFORM_BRIER_3WAY = 2 / 3;
const DEFAULTS = {
  windowDays: 30,   // 比べる期間
  minN: 200,        // 交代に必要な試合数
  minZ: 1.64,       // 交代に必要な確からしさ(片側5%)
  accTolPt: 0.5,    // 的中率が落ちてよい幅(ポイント)
  l2: 0.05,         // 軽い正則化の強さ(過去試合で学んだ値/王者の値からの離れ具合の2乗に掛ける)
  iterations: 40,   // 自社記録の勾配降下の回数(王者の候補づくりと同じ)
  blendHoldoutShare: 0.3, // ブレンドの比率を選ぶのに使う「新しい記録」の割合(残りの古い記録で学習した重みで確かめる)
  minBlendSamples: 40,
};

function envNum(name, def) {
  const v = process.env[name];
  return (v !== undefined && v !== "" && Number.isFinite(Number(v))) ? Number(v) : def;
}
function optionsFromEnv(over) {
  const o = over || {};
  const pick = (k, envName) => (Number.isFinite(o[k]) ? o[k] : envNum(envName, DEFAULTS[k]));
  return {
    windowDays: Math.max(7, Math.min(90, Math.floor(pick("windowDays", "CHALLENGER_WINDOW_DAYS")))),
    minN: Math.max(50, Math.floor(pick("minN", "CHALLENGER_MIN_N"))),
    minZ: Math.max(1.28, pick("minZ", "CHALLENGER_MIN_Z")),
    accTolPt: Math.max(0, pick("accTolPt", "CHALLENGER_ACCURACY_TOLERANCE_PT")),
    l2: Math.max(0, Math.min(100, pick("l2", "CHALLENGER_L2"))),
    iterations: Math.max(5, Math.min(80, Math.floor(pick("iterations", "CHALLENGER_ITERATIONS")))),
    minBlendSamples: DEFAULTS.minBlendSamples,
    blendHoldoutShare: DEFAULTS.blendHoldoutShare,
    enabled: String(process.env.CHALLENGER || "1") !== "0",
  };
}

const r4 = (v) => Math.round(v * 10000) / 10000;
const r5 = (v) => Math.round(v * 100000) / 100000;
const r2 = (v) => Math.round(v * 100) / 100;
const r1 = (v) => Math.round(v * 10) / 10;
const fin = (v) => typeof v === "number" && Number.isFinite(v);

/* ============================================================================
 * 予想の手順(王者と同じ): 期待得点 → ρ → 市場ブレンド → 2つ目の意見(確率の較正の前まで)
 *   dailyJob の ③(王者の予想)と同じ順番・同じ関数を使う。確率は小数4桁に丸める(記録の finalProbs と同じ)。
 *   leagueId を渡すと、★5 の引き分けの調整(その大会の群の ρ・帯)を効かせる。
 * ========================================================================== */
function computePipeline(features, weightsIn, ctx) {
  const c = ctx || {};
  const full = (weightsIn && weightsIn.homeBase !== undefined && weightsIn.sensitivity !== undefined)
    ? weightsIn : { ...EXTENDED_DEFAULT_WEIGHTS, ...(weightsIn || {}) };
  const weights = effectiveWeightsFor(full, c.leagueId);
  const modelOut = predictOutcomeV2(features, weights);
  const homeLambda = modelOut.homeLambda, awayLambda = modelOut.awayLambda;
  let predictedWinner = modelOut.predictedWinner;
  const rho = fin(weights.rho) ? weights.rho : 0;
  const p0 = computeMatchProbabilitiesRaw(homeLambda, awayLambda, undefined, rho);
  let probs = p0 ? { homeWin: p0.homeWin, draw: p0.draw, awayWin: p0.awayWin } : null;
  let source = "model";
  const marketImplied = c.marketImplied || null;
  const blendW = fin(weights.marketBlend) ? weights.marketBlend : 0;
  let marketUsed = false;
  if (blendW > 0 && marketImplied) {
    const b = applyMarketBlend(homeLambda, awayLambda, rho, marketImplied, blendW);
    if (b.blendUsed) {
      predictedWinner = b.predictedWinner;
      marketUsed = true;
      if (b.probs) { probs = { homeWin: b.probs.home, draw: b.probs.draw, awayWin: b.probs.away }; source = "market_blend"; }
    }
  }
  const apifbImplied = c.apifbImplied || null;
  const apifbW = fin(weights.apifbBlend) ? weights.apifbBlend : 0;
  let apifbUsed = false;
  if (apifbW > 0 && apifbImplied) {
    const b2 = applySecondOpinionBlend({ homeLambda, awayLambda, rho, marketImplied, marketW: marketUsed ? blendW : 0, apifbImplied, w: apifbW });
    if (b2.apifbBlendUsed) {
      predictedWinner = b2.predictedWinner;
      apifbUsed = true;
      if (b2.probs) { probs = { homeWin: b2.probs.home, draw: b2.probs.draw, awayWin: b2.probs.away }; source = "second_opinion_blend"; }
    }
  }
  if (probs) probs = { homeWin: r4(probs.homeWin), draw: r4(probs.draw), awayWin: r4(probs.awayWin) };
  return {
    homeLambda, awayLambda, predictedWinner, probs, source,
    marketW: marketUsed ? blendW : 0, apifbW: apifbUsed ? apifbW : 0,
    lambdaClamped: modelOut.lambdaClamped === true,
  };
}

/** 2つの重みが、予想の計算として同じか(学習するキー・ブレンド比・帯・形・引き分けの表) */
function sameModel(a, b) {
  if (!a || !b) return false;
  const A = { ...EXTENDED_DEFAULT_WEIGHTS, ...a }, B = { ...EXTENDED_DEFAULT_WEIGHTS, ...b };
  const numKeys = [...LEARNABLE_KEYS, "marketBlend", "apifbBlend", "drawBand"];
  for (const k of numKeys) {
    const x = fin(A[k]) ? A[k] : null, y = fin(B[k]) ? B[k] : null;
    if (x === null && y === null) continue;
    if (x === null || y === null) {
      // 片方だけ未指定: 既定値(drawBand は 0.15・ほかは 0)と同じなら同じ扱い
      const def = k === "drawBand" ? 0.15 : 0;
      if (Math.abs((x === null ? def : x) - (y === null ? def : y)) > 1e-12) return false;
      continue;
    }
    if (Math.abs(x - y) > 1e-12) return false;
  }
  if ((A.modelForm === "mult") !== (B.modelForm === "mult")) return false;
  const ta = isValidDrawTable(A.drawByLeague) ? A.drawByLeague : null;
  const tb = isValidDrawTable(B.drawByLeague) ? B.drawByLeague : null;
  if (!!ta !== !!tb) return false;
  if (ta && tb && JSON.stringify([ta.groups, ta.rhoOffset, ta.band || null]) !== JSON.stringify([tb.groups, tb.rhoOffset, tb.band || null])) return false;
  return true;
}

/** 挑戦者の管理用の欄(系統の番号・何晩学んだか など)。無ければ null */
function metaOf(w) {
  const m = w && w.challenger;
  return (m && typeof m === "object" && typeof m.gen === "string" && m.gen) ? m : null;
}

/**
 * 記録に同居させる挑戦者の予想(予想を立てた時点の値。あとから変えない)。
 * @returns {{gen:string, v:number, predictedWinner:string, probs:{homeWin,draw,awayWin}, src:string}|null}
 */
function entryFor(features, challengerWeights, ctx) {
  const meta = metaOf(challengerWeights);
  if (!meta) return null;
  const out = computePipeline(features, challengerWeights, ctx);
  if (!out.probs || !out.predictedWinner) return null;
  return { gen: meta.gen, v: Number.isFinite(meta.nights) ? meta.nights : 0, predictedWinner: out.predictedWinner, probs: out.probs, src: out.source };
}

/** 王者の「朝の版・較正の前」の確率(記録から)。取れなければ null(λ から作り直さない) */
function championRawProbsOf(record) {
  const m = morningViewOf(record);
  if (!m) return null;
  const src = m.rawFinalProbs || m.finalProbs;
  if (!src) return null;
  const h = src.homeWin, d = src.draw, a = src.awayWin;
  if (![h, d, a].every((v) => fin(v) && v >= 0)) return null;
  const total = h + d + a;
  if (!(total > 0)) return null;
  return { homeWin: h / total, draw: d / total, awayWin: a / total };
}

function scoreProbs(probs, actual) {
  const oh = { homeWin: actual === "home" ? 1 : 0, draw: actual === "draw" ? 1 : 0, awayWin: actual === "away" ? 1 : 0 };
  const brier = Math.pow(probs.homeWin - oh.homeWin, 2) + Math.pow(probs.draw - oh.draw, 2) + Math.pow(probs.awayWin - oh.awayWin, 2);
  const pActual = actual === "home" ? probs.homeWin : actual === "away" ? probs.awayWin : probs.draw;
  return { brier, logLoss: -Math.log(Math.max(P_FLOOR, pActual)) };
}

/**
 * 答え合わせのとき: 王者と挑戦者を同じ試合で採点する(挑戦者の予想が無い記録は null)。
 * @returns {{gen, champBrier, chalBrier, champLogLoss, chalLogLoss, champHit, chalHit, changed}|null}
 */
function scoreDuel(record) {
  if (!record || !record.challenger || typeof record.challenger !== "object") return null;
  const actual = record.actualWinner;
  if (actual !== "home" && actual !== "draw" && actual !== "away") return null;
  const ch = record.challenger;
  const cp = ch.probs;
  if (!cp || ![cp.homeWin, cp.draw, cp.awayWin].every((v) => fin(v) && v >= 0)) return null;
  const ct = cp.homeWin + cp.draw + cp.awayWin;
  if (!(ct > 0)) return null;
  const chal = { homeWin: cp.homeWin / ct, draw: cp.draw / ct, awayWin: cp.awayWin / ct };
  const champ = championRawProbsOf(record);
  if (!champ) return null;
  const m = morningViewOf(record);
  const champPick = m && m.predictedWinner;
  const chalPick = ch.predictedWinner;
  if (!champPick || !chalPick) return null;
  const a = scoreProbs(champ, actual), b = scoreProbs(chal, actual);
  return {
    gen: typeof ch.gen === "string" ? ch.gen : null,
    champBrier: r4(a.brier), chalBrier: r4(b.brier),
    champLogLoss: r4(a.logLoss), chalLogLoss: r4(b.logLoss),
    champHit: champPick === actual, chalHit: chalPick === actual,
    changed: champPick !== chalPick,
  };
}

function skillPct(avgLogLoss, avgBrier) {
  return {
    logLossSkillPct: fin(avgLogLoss) ? r1((1 - avgLogLoss / LN3) * 100) : null,
    brierSkillPct: fin(avgBrier) ? r1((1 - avgBrier / UNIFORM_BRIER_3WAY) * 100) : null,
  };
}

/**
 * 直近の記録から、同じ試合での王者と挑戦者の差を束ねる(純関数)。
 * @param {Array} records 答え合わせ済みの記録(marketScores.duel があるものだけ使う)
 * @param {{nowMs:number, days?:number, gen?:string|null}} opts gen を渡すと、その系統の予想だけ
 */
function duelStats(records, opts) {
  const o = opts || {};
  const days = Number.isFinite(o.days) ? o.days : DEFAULTS.windowDays;
  const since = Number.isFinite(o.nowMs) ? o.nowMs - days * 86400000 : -Infinity;
  const diffs = [];
  let n = 0, champHits = 0, chalHits = 0, champBrier = 0, chalBrier = 0, champLL = 0, chalLL = 0;
  let changed = 0, changedChalHits = 0, changedChampHits = 0;
  for (const r of records || []) {
    const d = r && r.marketScores && r.marketScores.duel;
    if (!d || !fin(d.champLogLoss) || !fin(d.chalLogLoss) || !fin(d.champBrier) || !fin(d.chalBrier)) continue;
    if (o.gen && d.gen !== o.gen) continue;
    const t = r.resolvedAt ? Date.parse(r.resolvedAt) : NaN;
    if (!Number.isFinite(t) || t < since) continue;
    n++;
    if (d.champHit) champHits++;
    if (d.chalHit) chalHits++;
    champBrier += d.champBrier; chalBrier += d.chalBrier;
    champLL += d.champLogLoss; chalLL += d.chalLogLoss;
    diffs.push(d.champLogLoss - d.chalLogLoss);
    if (d.changed) { changed++; if (d.chalHit) changedChalHits++; if (d.champHit) changedChampHits++; }
  }
  const st = pairedStats(diffs);
  const side = (hits, brierSum, llSum) => (n ? {
    hits, hitRatePct: r1((hits / n) * 100), avgBrier: r4(brierSum / n), avgLogLoss: r4(llSum / n),
    ...skillPct(llSum / n, brierSum / n),
  } : { hits: 0, hitRatePct: null, avgBrier: null, avgLogLoss: null, logLossSkillPct: null, brierSkillPct: null });
  return {
    days, n, gen: o.gen || null,
    champion: side(champHits, champBrier, champLL),
    challenger: side(chalHits, chalBrier, chalLL),
    // プラス = 挑戦者のほうが LogLoss が小さい(良い)
    logLossGain: st.gain === null ? null : r5(st.gain),
    se: st.se === null ? null : r5(st.se),
    z: st.z === null ? null : (Number.isFinite(st.z) ? r2(st.z) : (st.z > 0 ? "Infinity" : "-Infinity")),
    zRaw: st.z,
    gainRaw: st.gain,
    accDeltaPt: n ? r1(((chalHits - champHits) / n) * 100) : null,
    accDeltaRaw: n ? ((chalHits - champHits) / n) * 100 : null,
    changed, changedChallengerHits: changedChalHits, changedChampionHits: changedChampHits,
  };
}

/** 記録に残す形(内部の値 zRaw などを落とす) */
function publicDuel(st) {
  if (!st) return null;
  const out = { ...st };
  delete out.zRaw; delete out.gainRaw; delete out.accDeltaRaw;
  return out;
}

/**
 * 交代するかどうか(純関数)。文は「1文ずつ独立した形」で並べる(画面は「。」で区切って1文ずつ訳す)。
 * @returns {{promote:boolean, checks:{enough,zOk,accOk}, reasonJa:string}}
 */
function decidePromotion(stats, opts) {
  const o = { ...DEFAULTS, ...(opts || {}) };
  const s = stats || {};
  const n = Number.isFinite(s.n) ? s.n : 0;
  const z = typeof s.zRaw === "number" && !Number.isNaN(s.zRaw) ? s.zRaw : null;
  const gain = fin(s.gainRaw) ? s.gainRaw : null;
  const acc = fin(s.accDeltaRaw) ? s.accDeltaRaw : null;
  const checks = {
    enough: n >= o.minN,
    zOk: z !== null && gain !== null && gain > 0 && z >= o.minZ,
    accOk: acc !== null && acc >= -o.accTolPt - 1e-9,
  };
  const promote = checks.enough && checks.zOk && checks.accOk;
  const zTxt = z === null ? "測定不可" : (Number.isFinite(z) ? String(r2(z)) : (z > 0 ? "∞" : "−∞"));
  const gTxt = gain === null ? "測定不可" : String(r4(gain));
  const aTxt = acc === null ? "測定不可" : `${acc >= 0 ? "+" : ""}${r1(acc)}`;
  let reasonJa;
  if (!n) reasonJa = `挑戦者と比べられた試合が、直近${o.windowDays}日でまだありません。`;
  else if (!checks.enough) reasonJa = `挑戦者と比べられた試合が直近${o.windowDays}日で${n}件で、交代の判断に必要な${o.minN}件に達していません。`;
  else if (!checks.zOk) reasonJa = `直近${o.windowDays}日の${n}試合で、挑戦者の LogLoss の改善は${gTxt}・z=${zTxt}で、偶然と区別できる水準(${o.minZ}以上)に達していません。`;
  else if (!checks.accOk) reasonJa = `直近${o.windowDays}日の${n}試合で、挑戦者は LogLoss を${gTxt}改善しましたが(z=${zTxt})、的中率の差が${aTxt}ptで、許容幅(−${o.accTolPt}pt)を超えて下がりました。`;
  else reasonJa = `直近${o.windowDays}日の${n}試合で、挑戦者は LogLoss を${gTxt}改善し(z=${zTxt})、的中率の差は${aTxt}ptでした。条件をすべて満たしたため、挑戦者を新しい王者にしました。`;
  return { promote, checks, reasonJa };
}

/* ============================================================================
 * 挑戦者の学習(関門なし)
 * ========================================================================== */
function usableOwn(records) {
  return (records || []).filter((r) => r && r.actualWinner && r.features && typeof r.features === "object");
}
function modelProbsOf(record, weights) {
  const we = effectiveWeightsFor(weights, record.leagueId);
  const po = predictOutcomeV2(record.features, we);
  const p = computeMatchProbabilitiesRaw(po.homeLambda, po.awayLambda, undefined, fin(we.rho) ? we.rho : 0);
  return { model: { home: p.homeWin, draw: p.draw, away: p.awayWin }, homeLambda: po.homeLambda, awayLambda: po.awayLambda, rho: fin(we.rho) ? we.rho : 0 };
}
function impliedOk(m) {
  return !!(m && fin(m.homePct) && fin(m.drawPct) && fin(m.awayPct));
}
const BLEND_GRID = (() => { const g = []; for (let i = 0; i <= 18; i++) g.push(Math.round(i * 5) / 100); return g; })(); // 0〜0.9(王者と同じ上限)
const EPS = 1e-9;

/**
 * 市場ブレンドの比率: 挑戦者の重みで出した確率と市場の確率を混ぜたとき、記録全体で LogLoss が最小になる比率(関門なし)。
 * 同点なら小さい比率(市場を混ぜすぎない側)。件数が足りなければ null(呼び出し側が今の値を保つ)。
 */
function bestMarketBlend(records, weights, minSamples) {
  const samples = [];
  for (const r of usableOwn(records)) {
    if (!impliedOk(r.marketImplied)) continue;
    const mp = modelProbsOf(r, weights);
    samples.push({ model: mp.model, market: { home: r.marketImplied.homePct / 100, draw: r.marketImplied.drawPct / 100, away: r.marketImplied.awayPct / 100 }, actual: r.actualWinner });
  }
  if (samples.length < (minSamples || DEFAULTS.minBlendSamples)) return { w: null, samples: samples.length };
  let bestW = 0, bestV = Infinity;
  for (const w of BLEND_GRID) {
    let sum = 0;
    for (const x of samples) sum += -Math.log(Math.max(EPS, blendProbs(x.model, x.market, w)[x.actual]));
    const v = sum / samples.length;
    if (v < bestV - 1e-12) { bestV = v; bestW = w; }
  }
  return { w: bestW, samples: samples.length, nll: r4(bestV) };
}
/** 2つ目の意見(API-Football 予想)の比率。土台は「挑戦者の重み+挑戦者の市場ブレンド比」の確率 */
function bestApifbBlend(records, weights, marketW, minSamples) {
  const samples = [];
  for (const r of usableOwn(records)) {
    if (!impliedOk(r.apifbImplied)) continue;
    const mp = modelProbsOf(r, weights);
    const base = baselineProbsOf(mp.homeLambda, mp.awayLambda, mp.rho, impliedOk(r.marketImplied) ? r.marketImplied : null, marketW || 0);
    samples.push({ model: base, market: { home: r.apifbImplied.homePct / 100, draw: r.apifbImplied.drawPct / 100, away: r.apifbImplied.awayPct / 100 }, actual: r.actualWinner });
  }
  if (samples.length < (minSamples || DEFAULTS.minBlendSamples)) return { w: null, samples: samples.length };
  let bestW = 0, bestV = Infinity;
  for (const w of BLEND_GRID) {
    let sum = 0;
    for (const x of samples) sum += -Math.log(Math.max(EPS, blendProbs(x.model, x.market, w)[x.actual]));
    const v = sum / samples.length;
    if (v < bestV - 1e-12) { bestV = v; bestW = w; }
  }
  return { w: bestW, samples: samples.length, nll: r4(bestV) };
}

/** 「王者との違いが大きい重み」に出す呼び名。呼び名の表(WEIGHT_LABELS_JA)に無い重みにも、日本語の呼び名を付ける(内部の名前を画面に出さない) */
const MOVE_LABELS_JA = {
  ...WEIGHT_LABELS_JA,
  squadRatingSensitivity: "主力選手の評価点の重要度",
  attackSumSensitivity: "両チームの得点力の合計の重要度",
  concededSumSensitivity: "両チームの失点しやすさの合計の重要度",
  fatigueSumSensitivity: "両チームの過密日程の合計の重要度",
  xgSumSensitivity: "両チームのxG収支の合計の重要度",
  rho: "低スコアの補正(ρ)",
  drawBand: "引き分け帯",
  apifbBlend: "2つ目の意見の比率",
};
/** 王者と挑戦者で値が違う重み(差の大きい順)。画面・記録用 */
function weightMoves(champion, challenger, limit) {
  const C = { ...EXTENDED_DEFAULT_WEIGHTS, ...(champion || {}) }, X = { ...EXTENDED_DEFAULT_WEIGHTS, ...(challenger || {}) };
  const keys = [...LEARNABLE_KEYS, "marketBlend", "apifbBlend", "drawBand"];
  const out = [];
  for (const k of keys) {
    const a = fin(C[k]) ? C[k] : 0, b = fin(X[k]) ? X[k] : 0;
    if (Math.abs(a - b) < 0.0005) continue;
    if (!MOVE_LABELS_JA[k]) continue; // 呼び名の無い重みは出さない(いまは全部に付けてある。あとから増えた重みを、内部の名前のまま出さないため)
    out.push({ key: k, labelJa: MOVE_LABELS_JA[k], champion: r4(a), challenger: r4(b), diff: r4(b - a) });
  }
  out.sort((p, q) => Math.abs(q.diff) - Math.abs(p.diff));
  return out.slice(0, limit || 6);
}

/**
 * 1晩ぶんの学習(純関数。保存はしない)。
 * @param {object} a
 *   - ownRecords: 答え合わせ済みの自社予想の記録(特徴量つき)
 *   - start: 出発点の重み(前の晩の挑戦者。初めての晩・交代の直後は王者)
 *   - champion: 王者の重み(正則化の基準)
 *   - corpus: { weights, keys } | null  今夜、過去試合で学んだ重み(関門・確認の結果に関わらず)と、そのキー
 *   - anchorPrev: 前の晩までに覚えている「過去試合で学んだ値」({キー: 値})。今夜の corpus が無い晩に使う
 *   - drawTable: undefined = 触らない / null = 表を外す / 表 = その表にする(★5 の今夜の学習結果・関門なし)
 *   - sampleWeightOf: 記録ごとの重み(信頼度)
 * @returns {{ok:boolean, weights?:object, anchor?:object, detail:object}}
 */
function learnNightly(a) {
  return breath.runSync(learnNightlyGen(a));
}
/** v106.1: learnNightly の本体(重みの学習の切れ目をつなぐ。計算の中身・順番は同じ) */
function* learnNightlyGen(a) {
  const o = optionsFromEnv(a && a.opts);
  const own = usableOwn(a && a.ownRecords);
  const champion = { ...EXTENDED_DEFAULT_WEIGHTS, ...((a && a.champion) || {}) };
  delete champion.challenger;
  const start = { ...EXTENDED_DEFAULT_WEIGHTS, ...((a && a.start) || champion) };
  delete start.challenger;
  // 挑戦者が自分では学ばない設定(引き分け帯・計算の形)は、いまの王者の値に合わせる。
  //   王者はこれらを別の関門で直している。挑戦者が古い値を持ち続けると、交代のときに王者の直した値を戻してしまう。
  if (fin(champion.drawBand)) start.drawBand = champion.drawBand; else delete start.drawBand;
  if (champion.modelForm === "mult") start.modelForm = "mult"; else if (champion.modelForm === "add") start.modelForm = "add"; else delete start.modelForm;
  // 過去試合で学んだ値(引き寄せる先)。今夜の分があれば更新し、無ければ前の晩までの値を使う
  const anchor = { ...((a && a.anchorPrev && typeof a.anchorPrev === "object") ? a.anchorPrev : {}) };
  let anchorSource = Object.keys(anchor).length ? "corpus_kept" : "champion";
  const corpus = a && a.corpus;
  if (corpus && corpus.weights && Array.isArray(corpus.keys)) {
    for (const k of corpus.keys) {
      if (LEARNABLE_KEYS.includes(k) && fin(corpus.weights[k])) anchor[k] = corpus.weights[k];
    }
    if (Object.keys(anchor).length) anchorSource = "corpus_tonight";
  }
  for (const k of Object.keys(anchor)) { if (!LEARNABLE_KEYS.includes(k) || !fin(anchor[k])) delete anchor[k]; }
  const anchorOf = (k) => (fin(anchor[k]) ? anchor[k] : (fin(champion[k]) ? champion[k] : 0));
  const penaltyOf = (w) => {
    if (!(o.l2 > 0)) return 0;
    let sum = 0;
    for (const k of LEARNABLE_KEYS) { const d = (fin(w[k]) ? w[k] : 0) - anchorOf(k); sum += d * d; }
    return o.l2 * sum;
  };
  const detail = {
    ran: false, records: own.length, l2: o.l2, iterations: o.iterations, anchorSource,
    lossBefore: null, lossAfter: null, championLoss: null, marketBlend: null, apifbBlend: null,
  };
  if (own.length < 30) {
    detail.reasonJa = `答え合わせ済みの記録が${own.length}件で、挑戦者の学習に必要な30件に達していません。`;
    return { ok: false, detail, anchor };
  }
  const nllOpts = typeof (a && a.sampleWeightOf) === "function" ? { sampleWeightOf: a.sampleWeightOf } : undefined;
  detail.lossBefore = r4(computeNegativeLogLikelihood(own, start, nllOpts));
  detail.championLoss = r4(computeNegativeLogLikelihood(own, champion, nllOpts));
  // 引く力は fitWeightsGradientDescent の中で陰的に掛ける(強さによらず安定・材料の無い重みは動かさない)。
  //   上の penaltyOf は、成長ログに「どれだけ離れたか」を残すためだけに使う。
  const fitted = yield* fitWeightsGradientDescentGen(own, start, {
    iterations: o.iterations,
    ...(o.l2 > 0 ? { pull: { strength: o.l2, anchorOf } } : {}),
    ...(nllOpts || {}),
  });
  if (!fitted) {
    detail.reasonJa = "勾配降下の結果が数値として壊れていた(または学習できなかった)ため、今回は挑戦者を動かしていません。";
    return { ok: false, detail, anchor };
  }
  const next = { ...fitted };
  // 引き分けの表(★5 の今夜の学習結果。関門なしで受け入れる)
  const withDrawTable = (w) => {
    if (a && a.drawTable !== undefined) {
      if (a.drawTable && isValidDrawTable(a.drawTable)) w.drawByLeague = a.drawTable;
      else delete w.drawByLeague;
    }
    return w;
  };
  withDrawTable(next);
  // ---- ブレンドの比率(関門なし)は、重みの学習に使っていない新しい記録で選ぶ ----
  //   重みを学習した記録の上で比率を選ぶと、自前モデルが実力より良く見えて(学習に使った記録だから)、市場や2つ目の意見を
  //   混ぜる割合が小さく出る(模擬世界の稽古では、市場 0.8 → 0.45・2つ目の意見 0.8 → 0 まで下がった)。
  //   記録を答え合わせの時刻の順に並べ、古い7割だけで学習した重みを使って、新しい3割で比率を選ぶ。
  //   最後の重みそのものは、全部の記録で学習したもの(上の fitted)。件数が足りない晩は、比率を今の値のままにする。
  const timeOf = (r) => { const t = Date.parse(r.resolvedAt || r.kickoff || r.loggedAt || ""); return Number.isFinite(t) ? t : 0; };
  const ordered = own.map((r, i) => ({ r, i, t: timeOf(r) })).sort((x, y) => (x.t - y.t) || (x.i - y.i)).map((x) => x.r);
  const cut = Math.floor(ordered.length * (1 - o.blendHoldoutShare));
  const older = ordered.slice(0, cut), newer = ordered.slice(cut);
  let mb = { w: null, samples: 0 }, ab = { w: null, samples: 0 };
  let blendBasis = "kept";
  if (older.length >= 30 && newer.length >= o.minBlendSamples) {
    const fittedOlder = yield* fitWeightsGradientDescentGen(older, start, {
      iterations: o.iterations,
      ...(o.l2 > 0 ? { pull: { strength: o.l2, anchorOf } } : {}),
      ...(nllOpts || {}),
    });
    if (fittedOlder) {
      const wOlder = withDrawTable({ ...fittedOlder });
      yield; // 切れ目
      mb = bestMarketBlend(newer, wOlder, o.minBlendSamples);
      yield; // 切れ目
      const mbUse = mb.w !== null ? mb.w : (fin(start.marketBlend) ? start.marketBlend : 0);
      ab = bestApifbBlend(newer, wOlder, mbUse, o.minBlendSamples);
      yield; // 切れ目
      blendBasis = "holdout";
    }
  }
  const prevMb = fin(start.marketBlend) ? start.marketBlend : 0;
  if (mb.w !== null) next.marketBlend = mb.w;
  detail.marketBlend = { from: prevMb, to: fin(next.marketBlend) ? next.marketBlend : 0, samples: mb.samples };
  const prevAb = fin(start.apifbBlend) ? start.apifbBlend : 0;
  if (ab.w !== null) next.apifbBlend = ab.w;
  detail.apifbBlend = { from: prevAb, to: fin(next.apifbBlend) ? next.apifbBlend : 0, samples: ab.samples };
  // 比率の選び方: holdout = 古い記録で学習した重みで、新しい記録を使って選んだ / kept = 件数が足りず今の値のまま
  detail.blendBasis = blendBasis;
  detail.blendSplit = { older: older.length, newer: newer.length };
  if (!isSaneWeights(next)) {
    detail.reasonJa = "学習した重みが保存してよい範囲に収まっていなかったため、今回は挑戦者を動かしていません。";
    return { ok: false, detail, anchor };
  }
  detail.ran = true;
  detail.lossAfter = r4(computeNegativeLogLikelihood(own, next, nllOpts));
  detail.penalty = r5(penaltyOf(next));
  // 「学習に使った記録での値」だと分かるように書く(これだけを見て、挑戦者のほうが良いと読めないように。優劣は、これからの試合での比較で決める)
  detail.reasonJa = `自社予想の記録${own.length}件で学習し、学習に使った記録での LogLoss(自前モデル単独)は${detail.lossBefore}→${detail.lossAfter}になりました(王者は${detail.championLoss})。学習に使った記録での値なので、優劣はこれからの試合での比較(上の表)で決めます。`;
  return { ok: true, weights: next, anchor, detail };
}

/* ============================================================================
 * 毎晩の手続き(保存先に触れる)
 * ========================================================================== */
/** 保存先の値を読む。無ければ null。JSON として壊れていれば例外を投げる(「無い」と「壊れている」を混ぜない) */
function parseStrict(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "object") return raw;
  return JSON.parse(raw);
}

/**
 * 交代の判定 → 交代、または今夜の学習 → 保存 → 記録用の報告。
 * @param {object} deps { upstashEnabled, upstashCmd, upstashSetJSON, warn }
 * @param {object} ctx  { runAt:Date, dateKey, recentRecords, corpus, drawTable, sampleWeightOf, stampedToday, scoredToday, pipelineMismatch, pipelineChecked }
 */
async function runNightly(deps, ctx) {
  const d = deps || {}, c = ctx || {};
  const o = optionsFromEnv(c.opts);
  const warn = typeof d.warn === "function" ? d.warn : () => {};
  const runAt = c.runAt instanceof Date ? c.runAt : new Date();
  const nowIso = runAt.toISOString();
  const today = {
    stamped: c.stampedToday ?? null, scored: c.scoredToday ?? null,
    pipelineChecked: c.pipelineChecked ?? null, pipelineMismatch: c.pipelineMismatch ?? null,
  };
  const base = {
    available: false, enabled: o.enabled, today,
    rule: { windowDays: o.windowDays, minN: o.minN, minZ: o.minZ, accTolPt: o.accTolPt },
    noteJa: "挑戦者=毎晩の学習結果を関門なしで受け入れる裏のモデル。王者(公開中のモデル)と同じ試合を予想して、答え合わせのたびに両方を採点します。比べるのは朝の版・確率の較正の前どうしです。交代の根拠にするのは、いまの挑戦者の系統が出した予想だけです。",
  };
  if (!o.enabled) return { ...base, reasonJa: "挑戦者モデルは設定(CHALLENGER=0)で止めてあります。" };
  if (!d.upstashEnabled) return { ...base, reasonJa: "保存先が未設定のため、挑戦者モデルは動かしていません。" };
  // 自社予想の記録を読めなかった晩は、何もしない(「0件」として判定・学習しない。前の状態のまま)
  if (c.recordsReadFailed === true) return { ...base, readFailed: true, reasonJa: "保存先から自社予想の記録を読み出せなかったため、今回は挑戦者の判定も学習も行っていません(記録が無いという意味ではありません)。" };

  // ---- 王者と挑戦者を、失敗を区別して読む(読めなかった晩は何も書かない) ----
  //   王者の値が壊れている(JSON として読めない)晩も何も書かない(初期の重みと取り違えて上書きしないため。王者の学習と同じ扱い)。
  //   挑戦者の値だけが壊れている・形が違うときは、王者から作り直す。
  let champRaw = null, chalRaw = null, chalUnparsable = false;
  try {
    const rawChamp = await d.upstashCmd(["GET", "learn:weights"]);
    const rawChal = await d.upstashCmd(["GET", CHALLENGER_KEY]);
    champRaw = parseStrict(rawChamp);
    try { chalRaw = parseStrict(rawChal); } catch (e) { chalRaw = null; chalUnparsable = true; }
  } catch (e) {
    warn("challenger_read_failed", e);
    return { ...base, readFailed: true, reasonJa: "保存先から王者・挑戦者の重みを読み出せなかったため、今回は挑戦者の判定も学習も行っていません(記録が無いという意味ではありません)。" };
  }
  const championStored = (champRaw && typeof champRaw === "object") ? champRaw : {};
  const champion = { ...EXTENDED_DEFAULT_WEIGHTS, ...championStored };
  delete champion.challenger;
  const championVersion = Number.isFinite(champion.version) ? champion.version : 0;
  const chalValid = (chalRaw && typeof chalRaw === "object" && metaOf(chalRaw) && isSaneWeights(chalRaw)) ? chalRaw : null;
  // 計算の形(足し算/掛け算)が王者と違う挑戦者は、重みの意味が合わないので王者から作り直す(系統も新しくする)
  const formChanged = !!chalValid && ((chalValid.modelForm === "mult") !== (champion.modelForm === "mult"));
  const chal = formChanged ? null : chalValid;
  const chalWasBroken = chalUnparsable || (chalRaw !== null && !chalValid);
  if (chalWasBroken) warn("challenger_weights_invalid_reborn");
  const meta = chal ? metaOf(chal) : null;

  const recent = Array.isArray(c.recentRecords) ? c.recentRecords : [];
  const nowMs = runAt.getTime();
  const windowStats = meta ? duelStats(recent, { nowMs, days: o.windowDays, gen: meta.gen }) : null;
  const weekStats = meta ? duelStats(recent, { nowMs, days: 7, gen: meta.gen }) : null;
  const decision = windowStats ? decidePromotion(windowStats, o) : { promote: false, checks: { enough: false, zOk: false, accOk: false }, reasonJa: "挑戦者は今回の学習でつくりました。次の予想から王者と比べ始めます。" };
  const distinct = chal ? !sameModel(chal, champion) : false;

  let promoted = null;
  let learned = null;
  let state = meta ? { gen: meta.gen, bornAt: meta.gen, bornFromVersion: meta.bornFromVersion ?? null, nights: meta.nights ?? 0, updatedAt: meta.updatedAt || null } : null;

  // ---- 交代 ----
  if (chal && decision.promote && distinct) {
    const newChampion = { ...stripWeightsExtras(chal), ...(isValidDrawTable(chal.drawByLeague) ? { drawByLeague: chal.drawByLeague } : {}), version: championVersion + 1, updatedAt: nowIso };
    if (!isSaneWeights(newChampion)) {
      warn("challenger_promotion_rejected_insane");
      decision.promote = false;
      decision.reasonJa = `${decision.reasonJa}ただし、挑戦者の重みが保存してよい範囲に収まっていなかったため、交代は行っていません。`;
    } else {
      const written = await d.upstashSetJSON("learn:weights", newChampion);
      if (written === false) {
        warn("challenger_promotion_write_failed");
        decision.promote = false;
        decision.reasonJa = `${decision.reasonJa}ただし、保存に失敗したため、交代は行われていません。`;
      } else {
        const entry = {
          date: c.dateKey || nowIso.slice(0, 10), at: nowIso, fromVersion: championVersion, toVersion: championVersion + 1,
          gen: meta.gen, nights: meta.nights ?? 0,
          n: windowStats.n, logLossGain: windowStats.logLossGain, z: windowStats.z, accDeltaPt: windowStats.accDeltaPt,
          championLogLoss: windowStats.champion.avgLogLoss, challengerLogLoss: windowStats.challenger.avgLogLoss,
          championHitRatePct: windowStats.champion.hitRatePct, challengerHitRatePct: windowStats.challenger.hitRatePct,
          reasonJa: decision.reasonJa,
        };
        try {
          await d.upstashCmd(["RPUSH", "learn:weights:history", JSON.stringify({
            date: entry.date, adopted: true, method: "challenger_promoted",
            oldWeights: stripWeightsExtras(champion), newWeights: stripWeightsExtras(newChampion),
            oldAccuracy: windowStats.champion.hitRatePct, newAccuracy: windowStats.challenger.hitRatePct,
            oldLogLoss: windowStats.champion.avgLogLoss, newLogLoss: windowStats.challenger.avgLogLoss,
            sampleSize: windowStats.n, holdout: true, gate: "duel",
            duel: { n: windowStats.n, logLossGain: windowStats.logLossGain, se: windowStats.se, z: windowStats.z, accDeltaPt: windowStats.accDeltaPt, days: o.windowDays },
            note: decision.reasonJa,
          })]);
          await d.upstashCmd(["LTRIM", "learn:weights:history", "-30", "-1"]);
        } catch (e) { warn("challenger_promotion_history_failed", e); }
        try {
          await d.upstashCmd(["RPUSH", PROMOTIONS_KEY, JSON.stringify(entry)]);
          await d.upstashCmd(["LTRIM", PROMOTIONS_KEY, String(-PROMOTIONS_KEEP), "-1"]);
        } catch (e) { warn("challenger_promotions_log_failed", e); }
        // 交代後の挑戦者は、新しい王者から学び直す(系統の番号を新しくする=これまでの成績を次の交代に使い回さない)
        const reborn = { ...newChampion, challenger: { v: 1, gen: nowIso, bornFromVersion: newChampion.version, nights: 0, updatedAt: nowIso, bornReason: "promoted", ...(meta.anchor ? { anchor: meta.anchor } : {}) } };
        delete reborn.version; delete reborn.updatedAt; // 版の番号は王者のもの
        const okReborn = await d.upstashSetJSON(CHALLENGER_KEY, reborn);
        if (okReborn === false) warn("challenger_reborn_write_failed");
        promoted = entry;
        state = { gen: nowIso, bornAt: nowIso, bornFromVersion: newChampion.version, nights: 0, updatedAt: nowIso };
      }
    }
  }

  // ---- 交代しなかった晩: 関門なしで学ぶ ----
  if (!promoted) {
    const bornNow = !chal;
    const startMeta = bornNow
      ? { v: 1, gen: nowIso, bornFromVersion: championVersion, nights: 0, updatedAt: nowIso, bornReason: chalWasBroken ? "reset_invalid" : formChanged ? "champion_form_changed" : "first" }
      : { ...meta };
    const fit = await breath.runAsync(learnNightlyGen({
      ownRecords: recent, start: bornNow ? champion : chal, champion,
      corpus: c.corpus || null, anchorPrev: startMeta.anchor || null,
      drawTable: c.drawTable, sampleWeightOf: c.sampleWeightOf, opts: c.opts,
    }));
    learned = fit.detail;
    const nextMeta = { ...startMeta, updatedAt: nowIso, nights: (startMeta.nights || 0) + (fit.ok ? 1 : 0) };
    if (fit.anchor && Object.keys(fit.anchor).length) nextMeta.anchor = Object.fromEntries(Object.entries(fit.anchor).map(([k, v]) => [k, r5(v)]));
    if (fit.ok || bornNow) {
      // 学習できた晩は学習した重み。初めての晩で学習できなかったときは、王者の写し(あすは「王者と同じ」なので比べない)
      const body = fit.ok ? { ...fit.weights } : { ...champion };
      delete body.challenger;
      delete body.version; // 版の番号は王者のもの。挑戦者は系統(gen)と何晩めか(nights)で数える
      delete body.updatedAt;
      const toSave = { ...body, challenger: nextMeta };
      const ok = await d.upstashSetJSON(CHALLENGER_KEY, toSave);
      if (ok === false) {
        warn("challenger_write_failed");
        learned = { ...learned, saved: false };
      } else {
        learned = { ...learned, saved: true };
        state = { gen: nextMeta.gen, bornAt: nextMeta.gen, bornFromVersion: nextMeta.bornFromVersion ?? null, nights: nextMeta.nights, updatedAt: nowIso };
        learned.moves = weightMoves(champion, toSave, 6);
        learned.distinctFromChampion = !sameModel(toSave, champion);
      }
    } else {
      learned = { ...learned, saved: false };
    }
  }

  return {
    ...base, available: true,
    state: state ? { ...state, championVersion: promoted ? promoted.toVersion : championVersion } : null,
    duel30: publicDuel(windowStats), duel7: publicDuel(weekStats),
    decision: { promote: !!promoted, checks: decision.checks, reasonJa: decision.reasonJa },
    promotedToday: promoted,
    learned,
  };
}

/** 交代の履歴(新しい順)。読めなかったときは readFailed */
async function readPromotions(deps, limit) {
  const d = deps || {};
  if (!d.upstashEnabled) return { available: false, items: [] };
  try {
    const raw = (await d.upstashCmd(["LRANGE", PROMOTIONS_KEY, String(-(limit || 10)), "-1"])) || [];
    const items = raw.map((x) => { try { return parseStrict(x); } catch (e) { return null; } }).filter((x) => x && typeof x === "object").reverse();
    return { available: true, items };
  } catch (e) {
    return { available: false, readFailed: true, items: [] };
  }
}

module.exports = {
  CHALLENGER_KEY, PROMOTIONS_KEY, PROMOTIONS_KEEP, DEFAULTS, optionsFromEnv,
  computePipeline, sameModel, metaOf, entryFor, championRawProbsOf, scoreDuel, duelStats, publicDuel, decidePromotion,
  bestMarketBlend, bestApifbBlend, weightMoves, MOVE_LABELS_JA, learnNightly, learnNightlyGen, runNightly, readPromotions,
};
