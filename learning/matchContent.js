"use strict";
/**
 * v104(2026年11月12日)・J「試合内容の予測」
 * ----------------------------------------------------------------------------
 * 利用者の最終目標「試合内容もおおかた予測できるAI」への最初の一歩。
 *
 * ■ これまで
 *   予想カードの「両チーム得点」「3点以上」「スコア上位5件」は、自前モデルの期待得点
 *   λ(homeLambda / awayLambda)だけから作っていた。一方、公開している勝敗の確率
 *   (finalProbs)は市場オッズと混合し温度較正まで済ませた値なので、**勝敗の確率と
 *   試合内容の確率が別々の分布から出ていた**(「ホーム勝利52%」と言いながら、スコア分布は
 *   λ だけの別世界)。
 *
 * ■ この版で足すこと
 *   1. 「最終の勝敗確率と整合するスコア分布」(fin): finalProbs の P(home)・P(away) を
 *      再現する期待得点の組(λh', λa')を数値的に解き(Dixon-Coles のρ込み)、その格子から
 *      合計得点の見込み・2.5点以上・両チーム得点・スコア上位・無失点率を出す。
 *   2. 従来の λ だけの分布(raw)も同じ記録に残し、答え合わせで**両方を採点**する
 *      (Brier: 2.5点以上と両チーム得点の平均)。試合ごとの差 d_i = Brier(raw) − Brier(fin) を
 *      束ねた z 検定(v101 の較正と同じ方式)で、fin が本当に良いときだけ表示に採用する
 *      (劣化禁止: 既定は raw のまま。採用後に有意に悪化したら raw へ戻す)。
 *   3. 2.5点以上・両チーム得点の確率に、v101 と同じ関門つきの温度較正(logit 尺度)を掛ける。
 *   4. 「試合の見立て」の一言(接戦/優勢・ロースコア/打ち合い)を分布から機械的に作る
 *      (作文ではなく閾値の分類。閾値は README に開示)。
 *   勝敗の予想(1X2)そのものは1ビットも変えない(argmax・finalProbs は不変)。
 * ■ 保存先コマンド: 予想記録に content を同居させるだけ(+0)。モデルは1キー(MODEL_KEY)。
 *
 * ■ v107(2026年12月23日)で足したこと(利用者の指示「『何対何で勝つ』など具体的な点数まで当てる確率も上げたい」)
 *   本番の実測(1,221試合)で、上の2つの分布(λ版・整合版)は、どちらも総得点の見込みが実際より約0.5点低かった
 *   (3点以上の試合は実際 58.5%・見込みの平均 44.0%)。温度の較正は「50% に寄せる/離す」だけなので、水準のずれは直せない。
 *   5. 「総得点の見込みを、実際の得点から学んだ水準に合わせた分布」(lvl): 最終の勝敗確率 P(home)・P(away) と、
 *      総得点の見込み T(learning/goalsModel.js が学習)の3つを同時に再現する (λh, λa, ρ) を解く。
 *      3点以上の確率は T だけで決まり、ρ(0-0・1-0・0-1・1-1 の補正)は、同じ T のまま引き分けの確率を合わせる役をする。
 *   6. 「市場の総得点のオッズから逆算した分布」(mkt): 市場の「3点以上」の確率から T を逆算し、同じように解く(オッズがある試合だけ)。
 *   7. 表示に使うのは、答え合わせ済みの記録で「実際のスコアに与えていた確率」(対数損失)が統計的に良いと言えたときだけ
 *      (試合ごとの差の z 検定。既定はこれまでどおり)。採用後に有意に悪化したら戻す。
 *   8. 予想スコア(予想した勝敗と合うスコアの中の最頻値)も、表示している分布から出す(呼び出し側が content.psl を使う)。
 *   勝敗の予想(1X2)は、この版でも1ビットも変えない。
 */
const { scoreGrid, mostLikelyScoreline, LAMBDA_MIN, LAMBDA_MAX } = require("./predictionModel");
const goalsModel = require("./goalsModel"); // v107: 総得点の見込み(実際の得点から学ぶ)
const breath = require("./breath"); // v107: 学習の合間に画面への返事をはさむ(v106.1 の道具)

const MODEL_KEY = "learn:content:model";
const DEFAULT_OPTS = {
  minCompareN: 100, minGain: 0.001, minZ: 1.64,            // 表示元(raw/fin)の切り替え関門
  minTrain: 80, minValid: 30, minCalGain: 0.002,            // 較正の関門(v101 と同じ)
  tMin: 0.6, tMax: 1.6, tStep: 0.025,
};
const P_FLOOR = 0.005;
const GRID_CAP = 8;
const SCORE_P_FLOOR = 1e-4; // v107: 実際のスコアに与えていた確率の下限(対数損失が無限大にならないように)
// v107: 分布の切り替えの関門(実際のスコアの対数損失の、試合ごとの差)
const LEVEL_OPTS = { minN: 100, minGain: 0.002, minZ: 1.64 };

function round3(v) { return Math.round(v * 1000) / 1000; }
function round4(v) { return Math.round(v * 10000) / 10000; }
function round6(v) { return Math.round(v * 1000000) / 1000000; }
function clampLambda(v) { return Math.min(LAMBDA_MAX, Math.max(LAMBDA_MIN, v)); }

/** スコア格子から試合内容の指標をまとめて取り出す(勝敗確率も同じ格子から) */
function gridMetrics(homeLambda, awayLambda, rho) {
  if (!Number.isFinite(homeLambda) || !Number.isFinite(awayLambda)) return null;
  const grid = scoreGrid(homeLambda, awayLambda, GRID_CAP, rho || 0);
  let pHome = 0, pDraw = 0, pAway = 0, over25 = 0, btts = 0, homeCs = 0, awayCs = 0, expTotal = 0;
  const cells = [];
  for (let h = 0; h <= GRID_CAP; h++) {
    for (let a = 0; a <= GRID_CAP; a++) {
      const p = grid[h][a];
      if (h > a) pHome += p; else if (h < a) pAway += p; else pDraw += p;
      if (h + a > 2.5) over25 += p;
      if (h > 0 && a > 0) btts += p;
      if (a === 0) homeCs += p;
      if (h === 0) awayCs += p;
      expTotal += (h + a) * p;
      cells.push({ scoreline: `${h}-${a}`, p });
    }
  }
  cells.sort((x, y) => y.p - x.p);
  return {
    pHome, pDraw, pAway, over25, btts, homeCs, awayCs, expTotal,
    top: cells.slice(0, 5).map((c) => ({ scoreline: c.scoreline, p: round4(c.p) })),
  };
}

/**
 * finalProbs(P(home), P(away))を再現する λ の組を Newton 法で解く(ρ込み)。
 * 2未知数(log λh, log λa)・2方程式。収束しなければ ok:false(呼び出し側は raw を使う)。
 */
function solveLambdasForProbs(targetHome, targetAway, rho, init) {
  const tH = Number(targetHome), tA = Number(targetAway);
  if (!(tH > 0.02 && tA > 0.02 && tH < 0.96 && tA < 0.96 && tH + tA < 0.985)) return { ok: false, reason: "target_out_of_range" };
  let u = Math.log(clampLambda(Number(init && init.homeLambda) || 1.3));
  let v = Math.log(clampLambda(Number(init && init.awayLambda) || 1.1));
  const F = (uu, vv) => {
    const m = gridMetrics(Math.exp(uu), Math.exp(vv), rho);
    return [m.pHome - tH, m.pAway - tA];
  };
  const h = 1e-4;
  let f = F(u, v);
  let residual = Math.abs(f[0]) + Math.abs(f[1]);
  let it = 0;
  for (; it < 40 && residual > 2e-4; it++) {
    const fu = F(u + h, v), fv = F(u, v + h);
    const J = [[(fu[0] - f[0]) / h, (fv[0] - f[0]) / h], [(fu[1] - f[1]) / h, (fv[1] - f[1]) / h]];
    const det = J[0][0] * J[1][1] - J[0][1] * J[1][0];
    if (!Number.isFinite(det) || Math.abs(det) < 1e-12) break;
    let du = -(J[1][1] * f[0] - J[0][1] * f[1]) / det;
    let dv = -(-J[1][0] * f[0] + J[0][0] * f[1]) / det;
    // 減衰: 1ステップで λ が3倍以上動かないようにする(発散防止)
    const cap = 1.0;
    du = Math.max(-cap, Math.min(cap, du));
    dv = Math.max(-cap, Math.min(cap, dv));
    let step = 1;
    let accepted = false;
    for (let k = 0; k < 6; k++) {
      const nu = Math.log(clampLambda(Math.exp(u + du * step)));
      const nv = Math.log(clampLambda(Math.exp(v + dv * step)));
      const nf = F(nu, nv);
      const nr = Math.abs(nf[0]) + Math.abs(nf[1]);
      if (nr < residual) { u = nu; v = nv; f = nf; residual = nr; accepted = true; break; }
      step /= 2;
    }
    if (!accepted) break;
  }
  const homeLambda = Math.exp(u), awayLambda = Math.exp(v);
  const ok = residual <= 2e-3 && homeLambda > LAMBDA_MIN - 1e-9 && awayLambda > LAMBDA_MIN - 1e-9;
  return { ok, homeLambda: round3(homeLambda), awayLambda: round3(awayLambda), iterations: it, residual: round4(residual), reason: ok ? null : "not_converged" };
}

/* ============================================================================
 * v107: (P(home)・P(away)・総得点の見込み T)を同時に再現する (λh, λa, ρ) を解く
 * ========================================================================== */
const fastPh = new Float64Array(GRID_CAP + 1), fastPa = new Float64Array(GRID_CAP + 1);
/**
 * 勝ち・引き分け・負けの確率だけを速く出す(格子 0〜8点・Dixon-Coles の補正つき・格子の合計で割る = scoreGrid と同じ形)。
 *   解く途中で何百回も呼ぶための道具。作業用の配列は、この関数の中だけで使い切る(呼び出しをまたいで持ち越さない)。
 */
function outcomeProbsFast(lh, la, rho, out) {
  let p = Math.exp(-lh); fastPh[0] = p; for (let k = 1; k <= GRID_CAP; k++) { p = (p * lh) / k; fastPh[k] = p; }
  p = Math.exp(-la); fastPa[0] = p; for (let k = 1; k <= GRID_CAP; k++) { p = (p * la) / k; fastPa[k] = p; }
  let h = 0, d = 0, a = 0;
  for (let i = 0; i <= GRID_CAP; i++) {
    for (let j = 0; j <= GRID_CAP; j++) {
      let c = fastPh[i] * fastPa[j];
      if (rho && i < 2 && j < 2) {
        const tau = i === 0 ? (j === 0 ? 1 - lh * la * rho : 1 + lh * rho) : (j === 0 ? 1 + la * rho : 1 - rho);
        c *= tau; if (c < 0) c = 0;
      }
      if (i > j) h += c; else if (i < j) a += c; else d += c;
    }
  }
  const s = h + d + a || 1;
  out.h = h / s; out.d = d / s; out.a = a / s;
  return out;
}
/** ρ を決めたとき、P(home) − P(away) が diff になる「ホームの取り分」(ホームの期待得点 = T × 取り分)を二分法で解く */
function shareForDiff(T, rho, diff, tmp) {
  let lo = 0.02, hi = 0.98;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    outcomeProbsFast(T * mid, T * (1 - mid), rho, tmp);
    if (tmp.h - tmp.a < diff) lo = mid; else hi = mid;
    if (hi - lo < 1e-9) break;
  }
  return (lo + hi) / 2;
}
/**
 * 最終の勝敗確率 P(home)・P(away) と、総得点の見込み T を同時に再現する (λh, λa, ρ) を解く。
 *   λh + λa = T に固定し、未知数は「ホームの取り分」と ρ の2つ。ρ が大きいほど引き分けの確率は下がる(単調)ので、
 *   外側は ρ のはさみうち(イリノイ法)、内側は取り分の二分法。
 *   ρ の範囲は、どの取り分でも補正が負にならない範囲(−1/T 〜 min(1, 4/T²))。目標の引き分けの確率がこの範囲で届かないときは、
 *   端の ρ で止める(exact:false。P(home) − P(away) と T は合う。引き分けの確率だけ dGap ずれる)。
 * @returns {{ok:boolean, exact?:boolean, homeLambda?:number, awayLambda?:number, rho?:number, dGap?:number, reason?:string}}
 */
function solveShareAndRho(targetHome, targetAway, total) {
  const pH = Number(targetHome), pA = Number(targetAway), T = Number(total);
  if (!(pH > 0.02 && pA > 0.02 && pH < 0.96 && pA < 0.96 && pH + pA < 0.985)) return { ok: false, reason: "target_out_of_range" };
  if (!(T >= 2 * LAMBDA_MIN && T <= 2 * LAMBDA_MAX)) return { ok: false, reason: "total_out_of_range" };
  const pD = 1 - pH - pA, diff = pH - pA;
  const tmp = { h: 0, d: 0, a: 0 };
  const at = (rho) => { const s = shareForDiff(T, rho, diff, tmp); outcomeProbsFast(T * s, T * (1 - s), rho, tmp); return { v: tmp.d - pD, s }; };
  const pack = (rho, f, exact) => ({ ok: true, exact, homeLambda: clampLambda(T * f.s), awayLambda: clampLambda(T * (1 - f.s)), rho, dGap: f.v });
  let a = -1 / T + 1e-6, b = Math.min(1, 4 / (T * T)) - 1e-6;
  let fa = at(a), fb = at(b);
  if (!(fa.v > 0)) return pack(a, fa, false); // いちばん引き分けを増やしても、目標に届かない
  if (!(fb.v < 0)) return pack(b, fb, false); // いちばん引き分けを減らしても、目標より多い
  let c = a, fc = fa, side = 0;
  for (let i = 0; i < 60; i++) {
    c = (a * fb.v - b * fa.v) / (fb.v - fa.v);
    if (!(c > a && c < b)) c = (a + b) / 2;
    fc = at(c);
    if (Math.abs(fc.v) < 1e-9 || b - a < 1e-9) break;
    if (fc.v > 0) { a = c; fa = fc; if (side === 1) fb = { v: fb.v / 2, s: fb.s }; side = 1; }
    else { b = c; fb = fc; if (side === -1) fa = { v: fa.v / 2, s: fa.s }; side = -1; }
  }
  return pack(c, fc, true);
}
/** 実際のスコア(h-a)に、その分布が与えていた確率の対数損失(格子の外 = 9点以上は、下限の確率で数える) */
function scorelineNll(homeLambda, awayLambda, rho, h, a) {
  if (!Number.isFinite(homeLambda) || !Number.isFinite(awayLambda) || !Number.isInteger(h) || !Number.isInteger(a) || h < 0 || a < 0) return null;
  let p = 0;
  if (h <= GRID_CAP && a <= GRID_CAP) p = scoreGrid(homeLambda, awayLambda, GRID_CAP, rho || 0)[h][a];
  return -Math.log(Math.max(SCORE_P_FLOOR, p));
}

/** 二値確率の温度較正(logit 尺度)。T=1 で恒等 */
function temperBinary(p, T) {
  const t = Number(T);
  const q = Math.min(1 - P_FLOOR, Math.max(P_FLOOR, Number(p)));
  if (!Number.isFinite(t) || t <= 0 || t === 1) return q;
  const logit = Math.log(q / (1 - q)) / t;
  return 1 / (1 + Math.exp(-logit));
}

function binaryNll(p, y) {
  const q = Math.min(1 - P_FLOOR, Math.max(P_FLOOR, p));
  return -Math.log(y ? q : 1 - q);
}

/** 試合ごとの NLL 改善 d_i = NLL(base) − NLL(T) を束ねた平均・標準誤差・z */
function pairedGainStatsBinary(samples, T) {
  const n = samples.length;
  if (!n) return { gain: 0, se: 0, z: 0, n: 0 };
  let sum = 0, sumSq = 0;
  for (const s of samples) {
    const d = binaryNll(s.p, s.y) - binaryNll(temperBinary(s.p, T), s.y);
    sum += d; sumSq += d * d;
  }
  const mean = sum / n;
  const variance = Math.max(0, sumSq / n - mean * mean);
  const se = n > 1 ? Math.sqrt(variance / (n - 1)) : 0;
  return { gain: mean, se, z: se > 0 ? mean / se : 0, n };
}

/** v101 の温度較正と同じ関門で、二値市場(2.5点以上 / 両チーム得点)の T を学習する */
function fitBinaryTemperature(samples, opts) {
  const o = { ...DEFAULT_OPTS, ...(opts || {}) };
  const sorted = (samples || []).filter((s) => s && Number.isFinite(s.p) && (s.y === 0 || s.y === 1))
    .sort((a, b) => String(a.at || "").localeCompare(String(b.at || "")));
  const n = sorted.length;
  const nTrain = Math.floor(n * 0.7);
  const nValid = n - nTrain;
  const base = { T: 1, adopted: false, nTrain, nValid, validNllBase: null, validNllT: null, validGain: null, validGainZ: null, reasonJa: null };
  if (nTrain < o.minTrain || nValid < o.minValid) {
    return { ...base, reasonJa: `件数不足(学習${nTrain}件/検証${nValid}件。必要 ${o.minTrain}/${o.minValid})のため較正なし(T=1)` };
  }
  const train = sorted.slice(0, nTrain), valid = sorted.slice(nTrain);
  let bestT = 1, bestNll = Infinity;
  for (let T = o.tMin; T <= o.tMax + 1e-9; T += o.tStep) {
    const t = Math.round(T * 1000) / 1000;
    let s = 0;
    for (const x of train) s += binaryNll(temperBinary(x.p, t), x.y);
    if (s < bestNll - 1e-12) { bestNll = s; bestT = t; }
  }
  const validBase = valid.reduce((acc, x) => acc + binaryNll(x.p, x.y), 0) / valid.length;
  const validT = valid.reduce((acc, x) => acc + binaryNll(temperBinary(x.p, bestT), x.y), 0) / valid.length;
  const st = pairedGainStatsBinary(valid, bestT);
  const adopted = bestT !== 1 && st.gain >= o.minCalGain && st.z >= o.minZ;
  return {
    T: adopted ? bestT : 1, adopted, nTrain, nValid,
    validNllBase: round4(validBase), validNllT: round4(validT),
    validGain: round4(st.gain), validGainSe: round4(st.se), validGainZ: round4(st.z),
    candidateT: bestT,
    reasonJa: adopted
      ? `検証${nValid}件で LogLoss が ${round4(validBase)}→${round4(validT)}(改善 ${round4(st.gain)}・z=${round4(st.z)})のため T=${bestT} を採用`
      : (bestT === 1 ? `学習${nTrain}件で最良が T=1(較正の必要なし)` : `候補 T=${bestT} は検証${nValid}件で改善 ${round4(st.gain)}・z=${round4(st.z)} と関門(改善≥${o.minCalGain}・z≥${o.minZ})に届かず不採用(T=1)`),
  };
}

/** 試合の見立て(閾値の分類。作文ではない) */
function styleOf(expTotal, pHome, pAway) {
  const scoring = expTotal < 2.2 ? "low" : expTotal <= 3.0 ? "mid" : "high";
  const diff = Math.abs(pHome - pAway);
  const favored = diff < 0.12 ? null : (pHome > pAway ? "home" : "away");
  const balance = diff < 0.12 ? "even" : diff < 0.30 ? "slight" : "clear";
  const scoringJa = { low: "ロースコア寄り", mid: "標準的な得点", high: "打ち合いになりやすい" }[scoring];
  const sideJa = favored === "home" ? "ホーム" : favored === "away" ? "アウェイ" : null;
  const balanceJa = balance === "even" ? "接戦(拮抗)" : balance === "slight" ? `${sideJa}がやや優勢` : `${sideJa}が大きく優勢`;
  return { scoring, balance, favored, styleJa: `${balanceJa}・${scoringJa}` };
}

/**
 * 予想記録に保存する content を作る(純関数)。
 * @param {object} p { homeLambda, awayLambda, finalProbs, rho, model }
 *   v107 で足した入力(どれも任意。無ければ v104 と同じ結果):
 *     goals          … 保存してある総得点のモデル(learn:goals:model)
 *     features・supplied・leagueId … その試合の特徴量(総得点のモデルが使う)
 *     marketTotals   … 市場の総得点のオッズ({ pOver25 } = 胴元の取り分を除いた「3点以上」の確率)
 *     predictedWinner … 予想した勝敗(表示している分布から、それと合う予想スコアを出して content.psl に入れる)
 */
function buildMatchContent(p) {
  const { homeLambda, awayLambda, finalProbs, rho, model } = p || {};
  const raw = gridMetrics(homeLambda, awayLambda, rho);
  if (!raw) return null;
  const pack = (m, extra) => ({
    ou25: round3(m.over25), btts: round3(m.btts), exp: round3(m.expTotal),
    hcs: round3(m.homeCs), acs: round3(m.awayCs),
    top: m.top.map((t) => ({ s: t.scoreline, p: round3(t.p) })),
    ...(extra || {}),
  });
  const content = { v: 1, raw: pack(raw), fin: null, disp: "lambda", cal: null, shown: null };
  const fp = finalProbs;
  if (fp && [fp.homeWin, fp.draw, fp.awayWin].every((x) => Number.isFinite(x))) {
    const total = fp.homeWin + fp.draw + fp.awayWin || 1;
    const sol = solveLambdasForProbs(fp.homeWin / total, fp.awayWin / total, rho, { homeLambda, awayLambda });
    if (sol.ok) {
      const fm = gridMetrics(sol.homeLambda, sol.awayLambda, rho);
      content.fin = pack(fm, { lh: sol.homeLambda, la: sol.awayLambda, ok: true });
    } else {
      content.fin = { ok: false, reason: sol.reason || "not_converged" };
    }
  }
  // ---- v107: 総得点の見込みを合わせた分布(lvl)と、市場の総得点のオッズから逆算した分布(mkt) ----
  //   どちらも、最終の勝敗確率(P(home)・P(away))と整合する。材料が無い・解けないときは作らない(= これまでどおり)。
  //   記録には分布の中身 (λh, λa, ρ) だけを残す(3点以上の確率などは、答え合わせのときに同じ式で出し直す = 記録を太らせない)。
  content.v = 2;
  content.r0 = round6(Number.isFinite(rho) ? rho : 0); // λ版・整合版の格子で使った ρ(答え合わせで、実際のスコアの確率を出し直すため)
  let pH = null, pA = null;
  if (fp && [fp.homeWin, fp.draw, fp.awayWin].every((x) => Number.isFinite(x))) {
    const total = fp.homeWin + fp.draw + fp.awayWin || 1;
    pH = fp.homeWin / total; pA = fp.awayWin / total;
  }
  const solveFor = (T, extra) => {
    const sol = solveShareAndRho(pH, pA, T);
    if (!sol.ok) return { ok: false, reason: sol.reason || "not_solved" };
    return { ok: true, lh: round6(sol.homeLambda), la: round6(sol.awayLambda), rho: round6(sol.rho), t: round4(T), exact: sol.exact, ...(extra || {}) };
  };
  if (pH !== null && content.fin && content.fin.ok) {
    const et = goalsModel.expectedTotal(p && p.goals, { tBase: content.fin.lh + content.fin.la, features: p.features, supplied: p.supplied, leagueId: p.leagueId });
    if (et) content.lvl = solveFor(et.t, { mult: et.mult, lm: et.leagueMult, by: et.chosen });
  }
  const mt = p && p.marketTotals;
  if (pH !== null && mt && Number.isFinite(mt.pOver25)) {
    const tMkt = goalsModel.totalFromOver25(mt.pOver25);
    if (tMkt !== null) content.mkt = solveFor(tMkt, { po: round4(mt.pOver25) });
  }
  // ---- 表示元を決める: 市場(採用していて、その試合にある)→ 水準を合わせた分布(採用していて、作れた)→ これまでの表示元(整合版/λ版) ----
  const want = model && typeof model.display === "string" ? model.display : "lambda";
  const baseWant = want === "level" ? ((model && model.baseDisplay) === "final" ? "final" : "lambda") : want;
  const finOk = !!(content.fin && content.fin.ok);
  let disp = (baseWant === "final" && finOk) ? "final" : "lambda";
  if (model && model.marketTotals === true && content.mkt && content.mkt.ok) disp = "market";
  else if (want === "level" && content.lvl && content.lvl.ok) disp = "level";
  content.disp = disp;
  const leveled = disp === "market" ? content.mkt : disp === "level" ? content.lvl : null;
  const src = leveled ? pack(gridMetrics(leveled.lh, leveled.la, leveled.rho)) : (disp === "final" ? content.fin : content.raw);
  // 較正(温度)は、これまでの表示元(整合版/λ版)にだけ掛ける(採用されていなければ T=1=そのまま)。
  //   水準を合わせた分布・市場の分布には掛けない(水準のずれた分布で学んだ「50% に寄せる」補正を、水準の合った分布に掛けると、かえってずれる)
  const cal = (!leveled && model && model.calibration) ? model.calibration : null;
  const tOu = cal && cal.over25 && cal.over25.adopted ? cal.over25.T : 1;
  const tBt = cal && cal.btts && cal.btts.adopted ? cal.btts.T : 1;
  content.cal = (tOu !== 1 || tBt !== 1) ? { ou: tOu, btts: tBt, fittedAt: (cal && cal.fittedAt) || null } : null;
  const probsForStyle = (disp !== "lambda" && pH !== null) ? { pHome: pH, pAway: pA } : { pHome: raw.pHome, pAway: raw.pAway };
  const style = styleOf(src.exp, probsForStyle.pHome, probsForStyle.pAway);
  content.shown = {
    ou25: round3(temperBinary(src.ou25, tOu)), btts: round3(temperBinary(src.btts, tBt)),
    exp: src.exp, hcs: src.hcs, acs: src.acs, top: src.top.slice(0, 3),
    style: style.scoring + "/" + style.balance, styleJa: style.styleJa,
  };
  // 表示している分布の (λh, λa, ρ)。答え合わせで「実際のスコアに与えていた確率」を出し直すため・画面の「スコアの可能性」を同じ分布から出すために残す
  const sp = leveled ? { lh: leveled.lh, la: leveled.la, rho: leveled.rho }
    : disp === "final" ? { lh: content.fin.lh, la: content.fin.la, rho: content.r0 } : { lh: homeLambda, la: awayLambda, rho: content.r0 };
  content.sp = { lh: round6(sp.lh), la: round6(sp.la), rho: round6(sp.rho) };
  // 予想スコア: 水準を合わせた分布・市場の分布を表示しているときだけ、その分布から出す(予想した勝敗と合うスコアの中の最頻値)。
  //   それ以外(これまでどおりの表示)では入れない = 呼び出し側は、これまでどおり素の期待得点から出す
  const pw = p && p.predictedWinner;
  if (leveled && (pw === "home" || pw === "draw" || pw === "away")) {
    const sl = mostLikelyScoreline(content.sp.lh, content.sp.la, 6, content.sp.rho, pw);
    if (typeof sl === "string" && /^\d+-\d+$/.test(sl)) content.psl = sl;
  }
  return content;
}
/** v107: 表示が「水準を合わせた分布」か「市場の総得点から逆算した分布」の記録か(予想スコア・スコアの可能性・採点を、その分布にそろえる対象) */
function isLeveled(content) {
  return !!(content && content.v >= 2 && (content.disp === "level" || content.disp === "market") && content.sp
    && Number.isFinite(content.sp.lh) && Number.isFinite(content.sp.la) && Number.isFinite(content.sp.rho) && content.shown);
}

/** 画面・道具向け(日本語の注記つき) */
function describeContent(content, opts) {
  if (!content || !content.shown) return null;
  const s = content.shown;
  const o = opts || {};
  const calNote = content.cal ? `2.5点以上・両チーム得点の確率は実測で学習した較正を適用済み(T=${content.cal.ou}/${content.cal.btts})` : null;
  return {
    source: content.disp,
    sourceJa: content.disp === "market" ? "公開中の勝敗確率と、市場の総得点のオッズに合わせたスコア分布"
      : content.disp === "level" ? "公開中の勝敗確率と整合し、総得点の見込みを実際の得点から学んだ水準に合わせたスコア分布"
        : content.disp === "final" ? "公開中の勝敗確率と整合するスコア分布" : "自前モデルの期待得点からのスコア分布",
    expTotalGoals: s.exp,
    over25Pct: Math.round(s.ou25 * 100), under25Pct: Math.round((1 - s.ou25) * 100),
    bttsPct: Math.round(s.btts * 100),
    homeCleanSheetPct: Math.round(s.hcs * 100), awayCleanSheetPct: Math.round(s.acs * 100),
    topScorelines: (s.top || []).map((t) => ({ scoreline: t.s, pct: Math.round(t.p * 1000) / 10 })),
    styleJa: s.styleJa,
    calibrated: !!content.cal || content.disp === "level" || content.disp === "market",
    calibrationNoteJa: content.disp === "market" ? "総得点の見込みは、市場の総得点のオッズ(3点以上の確率)から逆算しています"
      : content.disp === "level" ? "総得点の見込みは、答え合わせ済みの試合の実際の得点から学習した水準に合わせてあります"
        : (calNote || (Number.isFinite(o.calibrationSamples) ? `較正中(答え合わせ ${o.calibrationSamples}件。件数が貯まるまで生値)` : "較正中(件数が貯まるまで生値)")),
    noteJa: "試合内容の見立ては、勝敗と同じスコア分布から機械的に取り出した確率です(閾値: 合計得点見込み 2.2未満=ロースコア寄り・3.0超=打ち合い、勝敗確率の差 0.12未満=接戦・0.30以上=大きく優勢)。",
  };
}

/* ============================================================================
 * 答え合わせ(採点)— accuracyTracker から呼ぶ純関数
 * ========================================================================== */
function scoreContent(record, actualScore) {
  const c = record && record.content;
  if (!c || !c.raw || !actualScore) return null;
  const h = Number(actualScore.home), a = Number(actualScore.away);
  if (!Number.isFinite(h) || !Number.isFinite(a)) return null;
  const yOu = (h + a > 2.5) ? 1 : 0;
  const yBt = (h > 0 && a > 0) ? 1 : 0;
  const sl = `${h}-${a}`;
  // v107: 実際のスコアに、その分布が与えていた確率の対数損失(分布の (λh, λa, ρ) が記録に残っている版だけ。v104〜v106 の記録は null)
  const v2 = c.v >= 2 && Number.isFinite(c.r0);
  const sn = (lh, la, rho) => { const x = scorelineNll(lh, la, rho, h, a); return x === null ? null : round4(x); };
  const side = (m, params) => {
    if (!m || !Number.isFinite(m.ou25) || !Number.isFinite(m.btts)) return null;
    const top = Array.isArray(m.top) ? m.top.map((t) => t.s) : [];
    return {
      ouBrier: round4(Math.pow(m.ou25 - yOu, 2)), bttsBrier: round4(Math.pow(m.btts - yBt, 2)),
      ouLogLoss: round4(binaryNll(m.ou25, yOu)), bttsLogLoss: round4(binaryNll(m.btts, yBt)),
      top1Hit: top.length ? top[0] === sl : null, top3Hit: top.length ? top.slice(0, 3).includes(sl) : null,
      expErr: Number.isFinite(m.exp) ? round4(Math.abs(m.exp - (h + a))) : null,
      sNll: params ? sn(params.lh, params.la, params.rho) : null,
    };
  };
  const raw = side(c.raw, v2 ? { lh: record.homeLambda, la: record.awayLambda, rho: c.r0 } : null);
  const fin = c.fin && c.fin.ok ? side(c.fin, v2 ? { lh: c.fin.lh, la: c.fin.la, rho: c.r0 } : null) : null;
  // lvl・mkt は、記録に残してある (λh, λa, ρ) から、予想のときと同じ式で出し直す
  const fromParams = (x) => {
    if (!x || x.ok !== true) return null;
    const m = gridMetrics(x.lh, x.la, x.rho);
    return m ? side({ ou25: m.over25, btts: m.btts, exp: m.expTotal, top: m.top.map((t) => ({ s: t.scoreline })) }, x) : null;
  };
  const lvl = fromParams(c.lvl);
  const mkt = fromParams(c.mkt);
  const shown = side(c.shown, v2 && c.sp ? c.sp : null);
  const d = (raw && fin) ? round4(((raw.ouBrier + raw.bttsBrier) / 2) - ((fin.ouBrier + fin.bttsBrier) / 2)) : null;
  return { raw, fin, lvl, mkt, shown, d, yOu, yBt, shownOu: c.shown ? c.shown.ou25 : null, shownBtts: c.shown ? c.shown.btts : null, disp: c.disp || "lambda" };
}

function emptyContentAgg() {
  const bins = () => ({ "0-35": { n: 0, hits: 0, confSum: 0 }, "35-50": { n: 0, hits: 0, confSum: 0 }, "50-65": { n: 0, hits: 0, confSum: 0 }, "65+": { n: 0, hits: 0, confSum: 0 } });
  const side = () => ({ n: 0, ouBrierSum: 0, bttsBrierSum: 0, ouLogLossSum: 0, bttsLogLossSum: 0, top1N: 0, top1Hits: 0, top3N: 0, top3Hits: 0, expErrSum: 0, expErrN: 0, sNllSum: 0, sNllN: 0 });
  // v107: lvl(水準を合わせた分布)・mkt(市場の総得点から逆算した分布)と、表示元ごとの件数(dispLevel・dispMarket)を足した
  return { n: 0, raw: side(), fin: side(), lvl: side(), mkt: side(), shown: side(), pairedN: 0, dSum: 0, dSqSum: 0, shownOuBins: bins(), shownBttsBins: bins(), dispFinal: 0, dispLevel: 0, dispMarket: 0 };
}
const AGG_SIDES = ["raw", "fin", "lvl", "mkt", "shown"];

function binOf(p) { return p < 0.35 ? "0-35" : p < 0.5 ? "35-50" : p < 0.65 ? "50-65" : "65+"; }

function addContentScore(agg, sc) {
  if (!agg || !sc) return agg;
  const addSide = (dst, s) => {
    if (!s) return;
    dst.n++;
    dst.ouBrierSum = round4(dst.ouBrierSum + s.ouBrier);
    dst.bttsBrierSum = round4(dst.bttsBrierSum + s.bttsBrier);
    dst.ouLogLossSum = round4(dst.ouLogLossSum + s.ouLogLoss);
    dst.bttsLogLossSum = round4(dst.bttsLogLossSum + s.bttsLogLoss);
    if (typeof s.top1Hit === "boolean") { dst.top1N++; if (s.top1Hit) dst.top1Hits++; }
    if (typeof s.top3Hit === "boolean") { dst.top3N++; if (s.top3Hit) dst.top3Hits++; }
    if (Number.isFinite(s.expErr)) { dst.expErrSum = round4(dst.expErrSum + s.expErr); dst.expErrN++; }
    if (Number.isFinite(s.sNll)) { dst.sNllSum = round4((dst.sNllSum || 0) + s.sNll); dst.sNllN = (dst.sNllN || 0) + 1; }
  };
  agg.n++;
  // v106 までに保存された集計には lvl・mkt の欄が無い(足す前に用意する)
  if (!agg.lvl || !agg.mkt) { const e = emptyContentAgg(); if (!agg.lvl) agg.lvl = e.lvl; if (!agg.mkt) agg.mkt = e.mkt; }
  addSide(agg.raw, sc.raw);
  addSide(agg.fin, sc.fin);
  addSide(agg.lvl, sc.lvl);
  addSide(agg.mkt, sc.mkt);
  addSide(agg.shown, sc.shown);
  if (Number.isFinite(sc.d)) { agg.pairedN++; agg.dSum = round6(agg.dSum + sc.d); agg.dSqSum = round6(agg.dSqSum + sc.d * sc.d); }
  if (sc.disp === "final") agg.dispFinal++;
  if (sc.disp === "level") agg.dispLevel = (agg.dispLevel || 0) + 1;
  if (sc.disp === "market") agg.dispMarket = (agg.dispMarket || 0) + 1;
  if (Number.isFinite(sc.shownOu)) { const b = agg.shownOuBins[binOf(sc.shownOu)]; b.n++; if (sc.yOu) b.hits++; b.confSum = round4(b.confSum + sc.shownOu); }
  if (Number.isFinite(sc.shownBtts)) { const b = agg.shownBttsBins[binOf(sc.shownBtts)]; b.n++; if (sc.yBt) b.hits++; b.confSum = round4(b.confSum + sc.shownBtts); }
  return agg;
}

function mergeContentAgg(a, b) {
  if (!a && !b) return null;
  const out = emptyContentAgg();
  const srcs = [a, b].filter((x) => x && typeof x === "object");
  for (const s of srcs) {
    out.n += s.n || 0;
    for (const k of AGG_SIDES) {
      const d = out[k], v = s[k] || {};
      for (const f of Object.keys(d)) d[f] = /Sum$/.test(f) ? round4(d[f] + (v[f] || 0)) : d[f] + (v[f] || 0);
    }
    out.pairedN += s.pairedN || 0; out.dSum = round6(out.dSum + (s.dSum || 0)); out.dSqSum = round6(out.dSqSum + (s.dSqSum || 0));
    out.dispFinal += s.dispFinal || 0; out.dispLevel += s.dispLevel || 0; out.dispMarket += s.dispMarket || 0;
    for (const bk of ["shownOuBins", "shownBttsBins"]) {
      for (const bin of Object.keys(out[bk])) {
        const v = (s[bk] || {})[bin] || {};
        out[bk][bin].n += v.n || 0; out[bk][bin].hits += v.hits || 0; out[bk][bin].confSum = round4(out[bk][bin].confSum + (v.confSum || 0));
      }
    }
  }
  return out;
}

function eceOf(bins) {
  let total = 0; for (const v of Object.values(bins)) total += v.n;
  if (!total) return null;
  let ece = 0;
  for (const v of Object.values(bins)) { if (!v.n) continue; ece += (v.n / total) * Math.abs(v.confSum / v.n - v.hits / v.n); }
  return Math.round(ece * 1000) / 10; // %
}

function summarizeContentAgg(agg) {
  if (!agg || !agg.n) return { measurable: false, reasonJa: "試合内容の予測の採点は v104 以降に予想した試合から始まります(まだ貯まっていません)。" };
  const side = (s) => s && s.n ? {
    n: s.n, ouBrier: round4(s.ouBrierSum / s.n), bttsBrier: round4(s.bttsBrierSum / s.n),
    ouLogLoss: round4(s.ouLogLossSum / s.n), bttsLogLoss: round4(s.bttsLogLossSum / s.n),
    top1HitPct: s.top1N ? Math.round((s.top1Hits / s.top1N) * 1000) / 10 : null,
    top3HitPct: s.top3N ? Math.round((s.top3Hits / s.top3N) * 1000) / 10 : null,
    expGoalsMae: s.expErrN ? round4(s.expErrSum / s.expErrN) : null,
    // v107: 実際のスコアに与えていた確率の対数損失(低いほど良い。分布の中身が記録に残っている試合だけ)
    scoreLogLoss: s.sNllN ? round4(s.sNllSum / s.sNllN) : null, scoreLogLossN: s.sNllN || 0,
  } : null;
  const n = agg.pairedN || 0;
  const mean = n ? agg.dSum / n : null;
  const variance = n > 1 ? Math.max(0, agg.dSqSum / n - mean * mean) : 0;
  const se = n > 1 ? Math.sqrt(variance / (n - 1)) : 0;
  return {
    measurable: true, n: agg.n,
    raw: side(agg.raw), final: side(agg.fin), level: side(agg.lvl), market: side(agg.mkt), shown: side(agg.shown),
    compare: n ? { n, gain: round4(mean), se: round4(se), z: (n >= 10 && se > 0) ? round4(mean / se) : null, noteJa: "gain=Brier(λだけの分布)−Brier(勝敗確率と整合する分布)。プラスなら整合版の方が良い" } : null,
    shownCalibration: { over25EcePct: eceOf(agg.shownOuBins), bttsEcePct: eceOf(agg.shownBttsBins) },
    displayedFinalShare: agg.n ? Math.round((agg.dispFinal / agg.n) * 100) : 0,
    displayedLevelShare: agg.n ? Math.round(((agg.dispLevel || 0) / agg.n) * 100) : 0,
    displayedMarketShare: agg.n ? Math.round(((agg.dispMarket || 0) / agg.n) * 100) : 0,
  };
}

/* ============================================================================
 * 毎晩の学習で呼ぶ: 表示元の切り替え関門+較正の学習(保存は呼び出し側)
 * ========================================================================== */
function compareContentSources(records) {
  const ds = [];
  for (const r of records || []) {
    const sc = scoreContent(r, r && r.actualScore);
    if (sc && Number.isFinite(sc.d)) ds.push(sc.d);
  }
  const n = ds.length;
  if (!n) return { n: 0, gain: null, se: null, z: null };
  const mean = ds.reduce((a, b) => a + b, 0) / n;
  const variance = n > 1 ? ds.reduce((a, d) => a + (d - mean) * (d - mean), 0) / (n - 1) : 0;
  const se = n > 1 ? Math.sqrt(variance / n) : 0;
  return { n, gain: round4(mean), se: round4(se), z: se > 0 ? round4(mean / se) : null };
}

function decideDisplay(prevDisplay, compare, opts) {
  const o = { ...DEFAULT_OPTS, ...(opts || {}) };
  const prev = prevDisplay === "final" ? "final" : "lambda";
  if (!compare || compare.n < o.minCompareN) {
    return { display: prev, changed: false, reasonJa: `比較できる答え合わせが${(compare && compare.n) || 0}件(必要 ${o.minCompareN}件)のため、表示元は「${prev === "final" ? "整合版" : "λ版"}」のまま` };
  }
  if (prev === "final") {
    if (compare.z !== null && compare.z <= -o.minZ) return { display: "lambda", changed: true, reasonJa: `整合版が有意に悪化(改善 ${compare.gain}・z=${compare.z})したため λ版へ戻す` };
    return { display: "final", changed: false, reasonJa: `整合版を継続(${compare.n}件・改善 ${compare.gain}・z=${compare.z})` };
  }
  const adopt = compare.gain >= o.minGain && compare.z !== null && compare.z >= o.minZ;
  return adopt
    ? { display: "final", changed: true, reasonJa: `${compare.n}件で整合版の Brier 改善 ${compare.gain}(z=${compare.z})が関門(≥${o.minGain}・z≥${o.minZ})を通ったため、表示を整合版へ切り替え` }
    : { display: "lambda", changed: false, reasonJa: `${compare.n}件で整合版の改善 ${compare.gain}・z=${compare.z} は関門(≥${o.minGain}・z≥${o.minZ})に届かず、λ版のまま` };
}

/** 較正の学習材料: 表示元(display)の生値(較正前)と実結果 */
function calibrationSamples(records, display, which) {
  const out = [];
  for (const r of records || []) {
    const c = r && r.content; const sc = r && r.actualScore;
    if (!c || !sc || !Number.isFinite(Number(sc.home)) || !Number.isFinite(Number(sc.away))) continue;
    const src = display === "final" ? (c.fin && c.fin.ok ? c.fin : null) : c.raw;
    if (!src) continue;
    const p = which === "over25" ? src.ou25 : src.btts;
    if (!Number.isFinite(p)) continue;
    const h = Number(sc.home), a = Number(sc.away);
    const y = which === "over25" ? ((h + a > 2.5) ? 1 : 0) : ((h > 0 && a > 0) ? 1 : 0);
    out.push({ p, y, at: r.resolvedAt || r.kickoff || "" });
  }
  return out;
}

/* ============================================================================
 * v107: 「総得点の見込みを合わせた分布」(level)・「市場の総得点から逆算した分布」(market)を表示に使うかの関門
 * ========================================================================== */
function pairedOf(ds) {
  const n = ds.length;
  if (!n) return { n: 0, gain: null, se: null, z: null };
  const mean = ds.reduce((a, b) => a + b, 0) / n;
  const variance = n > 1 ? ds.reduce((a, d) => a + (d - mean) * (d - mean), 0) / (n - 1) : 0;
  const se = n > 1 ? Math.sqrt(variance / n) : 0;
  return { n, gain: round4(mean), se: round4(se), z: se > 0 ? round4(mean / se) : null };
}
const emptyTally = () => ({ n: 0, ouHits: 0, bttsHits: 0, top1Hits: 0, top3Hits: 0, pickN: 0, pickHits: 0, expErrSum: 0, sNllSum: 0 });
function addTally(t, m, pickScoreline, h, a, sNll) {
  const sl = `${h}-${a}`;
  t.n++;
  if ((m.over25 >= 0.5) === (h + a > 2.5)) t.ouHits++;
  if ((m.btts >= 0.5) === (h > 0 && a > 0)) t.bttsHits++;
  const top = m.top.map((x) => x.scoreline);
  if (top[0] === sl) t.top1Hits++;
  if (top.slice(0, 3).includes(sl)) t.top3Hits++;
  if (typeof pickScoreline === "string") { t.pickN++; if (pickScoreline === sl) t.pickHits++; }
  t.expErrSum += Math.abs(m.expTotal - (h + a));
  t.sNllSum += sNll;
}
const pct1 = (x, n) => (n ? Math.round((x / n) * 1000) / 10 : null);
const tallyOut = (t) => ({
  n: t.n, over25HitPct: pct1(t.ouHits, t.n), bttsHitPct: pct1(t.bttsHits, t.n), top1HitPct: pct1(t.top1Hits, t.n), top3HitPct: pct1(t.top3Hits, t.n),
  pickScorelineHitPct: pct1(t.pickHits, t.pickN), pickScorelineN: t.pickN, expGoalsMae: t.n ? round4(t.expErrSum / t.n) : null, scoreLogLoss: t.n ? round4(t.sNllSum / t.n) : null,
});
/**
 * 記録の最終の勝敗確率から、いまの ρ で「整合版」を解き直す。
 *   総得点のモデルの土台(tBase)と、関門での比較相手は、記録に残っている当時の値ではなく、これ(= これから予想するときと同じ作り方)を使う。
 *   ρ は毎晩の学習で動く(本番の実測: 11/27〜12/21 に 0.086 → 0.097 → 0.071)ので、当時の値のままだと、土台が日によって数%ずれる。
 * @returns {{pH:number, pA:number, lh:number, la:number, t:number, rho:number}|null}
 */
function finNowOf(record, rho) {
  const fp = record && record.finalProbs;
  if (!fp || ![fp.homeWin, fp.draw, fp.awayWin].every((x) => Number.isFinite(x))) return null;
  if (!Number.isFinite(record.homeLambda) || !Number.isFinite(record.awayLambda)) return null;
  const total = fp.homeWin + fp.draw + fp.awayWin;
  if (!(total > 0)) return null;
  const r = Number.isFinite(rho) ? rho : 0;
  const pH = fp.homeWin / total, pA = fp.awayWin / total;
  const sol = solveLambdasForProbs(pH, pA, r, { homeLambda: record.homeLambda, awayLambda: record.awayLambda });
  if (!sol.ok) return null;
  return { pH, pA, lh: sol.homeLambda, la: sol.awayLambda, t: sol.homeLambda + sol.awayLambda, rho: r };
}
/**
 * 答え合わせ済みで実際のスコアが分かる記録それぞれについて、いまの ρ の整合版を用意する(途中で止められる計算)。
 * @param {Array} records
 * @param {(leagueId:number|null)=>number} rhoOf その記録のリーグに、いま使っている ρ を返す関数(リーグの群ごとに違いうる)
 * @returns {Map<object, object>} 記録 → finNowOf の結果(解けなかった記録は入れない)
 */
function* prepareBasesGen(records, rhoOf) {
  const out = new Map();
  let seen = 0;
  for (const r of records || []) {
    const sc = r && r.actualScore;
    if (!sc || !Number.isFinite(Number(sc.home)) || !Number.isFinite(Number(sc.away))) continue;
    if ((++seen & 7) === 0) yield; // 切れ目(1件ぶんが終わったところ。1件が重い(方程式を解く)ので、間隔を短くする)
    const base = finNowOf(r, typeof rhoOf === "function" ? rhoOf(r.leagueId ?? null) : rhoOf);
    if (base) out.set(r, base);
  }
  return out;
}
/**
 * 関門での比較相手(= いま表示している作り方)の分布の中身。
 *   これまでの表示元が「整合版」なら、いまの ρ で解き直した整合版(bases)。「λ版」なら、記録の素の期待得点(ρ は、その予想のときの値。無ければいまの値)。
 */
function currentParamsOf(record, base, baseDisplay) {
  if (baseDisplay === "final") return { lh: base.lh, la: base.la, rho: base.rho };
  const c = record && record.content;
  return { lh: record.homeLambda, la: record.awayLambda, rho: (c && Number.isFinite(c.r0)) ? c.r0 : base.rho };
}
/**
 * 答え合わせ済みの記録で、いまの作り方(整合版)と、水準を合わせた分布(level)を比べる(途中で止められる計算)。
 *   level の総得点には、その記録を見ずに学習したモデルの見込み(goalsModel の前向きの検証の値 = oof)を使う(自分の答えを見て合わせた値で比べない)。
 *   比べる相手は、これまでの表示元(baseDisplay)の分布。「整合版」なら、いまの ρ で解き直したもの(bases。これから表示するなら、こうなる)。
 *   比べるのは「実際のスコアに与えていた確率」の対数損失(試合ごとの差)。3点以上・両チーム得点・スコアの当たりも、参考として数える。
 */
function* compareLevelGen(records, oof, bases, baseDisplay, hooks) {
  const against = baseDisplay === "final" ? "final" : "lambda";
  // v108: 比べた試合ごとに、2つの分布の中身を呼び出し側へ渡す(スコアの形の測定用。渡されなければ何もしない = 計算は変わらない)
  const onPair = hooks && typeof hooks.onPair === "function" ? hooks.onPair : null;
  const ds = []; const tf = emptyTally(), tl = emptyTally();
  let inexact = 0, seen = 0;
  if (oof && typeof oof.get === "function" && oof.size && bases && typeof bases.get === "function") {
    for (const r of records || []) {
      const base = bases.get(r);
      if (!base) continue;
      const T = oof.get(String(r.fixtureId ?? r.id));
      const h = Number(r.actualScore.home), a = Number(r.actualScore.away);
      if (!Number.isFinite(T) || !Number.isInteger(h) || !Number.isInteger(a) || h < 0 || a < 0) continue;
      if ((++seen & 15) === 0) yield; // 切れ目(1件ぶんが終わったところ)
      const sol = solveShareAndRho(base.pH, base.pA, T);
      if (!sol.ok) continue;
      const cur = currentParamsOf(r, base, against);
      const nCur = scorelineNll(cur.lh, cur.la, cur.rho, h, a);
      const nLvl = scorelineNll(sol.homeLambda, sol.awayLambda, sol.rho, h, a);
      if (nCur === null || nLvl === null) continue;
      ds.push(nCur - nLvl);
      if (!sol.exact) inexact++;
      if (onPair) onPair(r, cur, { lh: sol.homeLambda, la: sol.awayLambda, rho: sol.rho }, h, a);
      const pw = r.predictedWinner === "home" || r.predictedWinner === "draw" || r.predictedWinner === "away" ? r.predictedWinner : null;
      // 予想スコア(予想した勝敗と合うスコアの中の最頻値)の当たり。これまでの作り方は、素の期待得点(補正なし)から出していた
      addTally(tf, gridMetrics(cur.lh, cur.la, cur.rho), pw ? mostLikelyScoreline(r.homeLambda, r.awayLambda, 6, undefined, pw) : null, h, a, nCur);
      addTally(tl, gridMetrics(sol.homeLambda, sol.awayLambda, sol.rho), pw ? mostLikelyScoreline(sol.homeLambda, sol.awayLambda, 6, sol.rho, pw) : null, h, a, nLvl);
    }
  }
  return { ...pairedOf(ds), against, inexact, current: tallyOut(tf), level: tallyOut(tl) };
}
/** 水準を合わせた分布を表示に使うか(関門)。いったん使い始めたら、有意に悪いと出るまで使い続ける */
function decideLevel(prevUse, goalsAdopted, cmp, opts) {
  const o = { ...LEVEL_OPTS, ...(opts || {}) };
  if (!goalsAdopted) return { use: false, changed: !!prevUse, reasonJa: "総得点のモデルが採用されていないため、総得点の見込みは、いまの作り方のまま" };
  if (!cmp || cmp.n < o.minN) {
    return { use: !!prevUse, changed: false, reasonJa: `スコアの分布を比べられる答え合わせが${(cmp && cmp.n) || 0}件(必要 ${o.minN}件)のため、${prevUse ? "水準を合わせた分布を使い続ける" : "いまの作り方のまま"}` };
  }
  if (prevUse) {
    if (cmp.z !== null && cmp.z <= -o.minZ) return { use: false, changed: true, reasonJa: `水準を合わせた分布が有意に悪化(改善 ${cmp.gain}・z=${cmp.z})したため、いまの作り方へ戻す` };
    return { use: true, changed: false, reasonJa: `水準を合わせた分布を継続(${cmp.n}件・実際のスコアの対数損失の改善 ${cmp.gain}・z=${cmp.z})` };
  }
  const adopt = cmp.gain !== null && cmp.gain >= o.minGain && cmp.z !== null && cmp.z >= o.minZ;
  return adopt
    ? { use: true, changed: true, reasonJa: `${cmp.n}件で、実際のスコアの対数損失の改善 ${cmp.gain}(z=${cmp.z})が関門(≥${o.minGain}・z≥${o.minZ})を通ったため、表示を「総得点の見込みを合わせた分布」へ切り替え` }
    : { use: false, changed: false, reasonJa: `${cmp.n}件で、改善 ${cmp.gain}・z=${cmp.z} は関門(≥${o.minGain}・z≥${o.minZ})に届かず、いまの作り方のまま` };
}
/**
 * 市場の総得点から逆算した分布(mkt)を、ほかの分布(その試合で、市場を使わなければ表示するもの)と比べる。
 *   v107 以降の記録(分布の中身が残っている)で、市場の総得点のオッズがあった試合だけ。
 *   比べる相手は、今夜の判定での表示と同じ選び方: 水準を合わせた分布を使う晩(levelUse)で、その記録にそれがあれば、それ。
 *   無ければ、これまでの表示元(baseDisplay = 整合版/λ版。整合版が解けていない記録は λ版)。
 * @param {Array} records
 * @param {{levelUse?:boolean, baseDisplay?:string}} [o] 省略したときは「水準を合わせた分布を使う・これまでの表示元は整合版」
 */
function* compareMarketGen(records, o) {
  const levelUse = !(o && o.levelUse === false);
  const baseFinal = !(o && o.baseDisplay === "lambda");
  const ds = []; let seen = 0;
  for (const r of records || []) {
    const sc = r && r.actualScore, c = r && r.content;
    if (!sc || !c || !(c.v >= 2) || !c.mkt || c.mkt.ok !== true) continue;
    if ((++seen & 63) === 0) yield; // 切れ目(1件ぶんが終わったところ)
    const h = Number(sc.home), a = Number(sc.away);
    if (!Number.isInteger(h) || !Number.isInteger(a) || h < 0 || a < 0) continue;
    const alt = (levelUse && c.lvl && c.lvl.ok === true) ? c.lvl
      : ((baseFinal && c.fin && c.fin.ok === true) ? { lh: c.fin.lh, la: c.fin.la, rho: c.r0 } : { lh: r.homeLambda, la: r.awayLambda, rho: c.r0 });
    const nAlt = scorelineNll(alt.lh, alt.la, alt.rho, h, a), nMkt = scorelineNll(c.mkt.lh, c.mkt.la, c.mkt.rho, h, a);
    if (nAlt === null || nMkt === null) continue;
    ds.push(nAlt - nMkt);
  }
  return pairedOf(ds);
}
function compareMarket(records, o) { return breath.runSync(compareMarketGen(records, o)); }
function decideMarket(prevUse, cmp, opts) {
  const o = { ...LEVEL_OPTS, ...(opts || {}) };
  if (!cmp || cmp.n < o.minN) {
    return { use: !!prevUse, changed: false, reasonJa: `市場の総得点のオッズがあって答え合わせの済んだ試合が${(cmp && cmp.n) || 0}件(必要 ${o.minN}件)のため、${prevUse ? "市場の総得点を使い続ける" : "まだ使わない"}` };
  }
  if (prevUse) {
    if (cmp.z !== null && cmp.z <= -o.minZ) return { use: false, changed: true, reasonJa: `市場の総得点から逆算した分布が有意に悪化(改善 ${cmp.gain}・z=${cmp.z})したため、使うのをやめる` };
    return { use: true, changed: false, reasonJa: `市場の総得点を継続(${cmp.n}件・改善 ${cmp.gain}・z=${cmp.z})` };
  }
  const adopt = cmp.gain !== null && cmp.gain >= o.minGain && cmp.z !== null && cmp.z >= o.minZ;
  return adopt
    ? { use: true, changed: true, reasonJa: `${cmp.n}件で、実際のスコアの対数損失の改善 ${cmp.gain}(z=${cmp.z})が関門を通ったため、市場の総得点のオッズがある試合では、それを使う` }
    : { use: false, changed: false, reasonJa: `${cmp.n}件で、改善 ${cmp.gain}・z=${cmp.z} は関門(≥${o.minGain}・z≥${o.minZ})に届かず、まだ使わない` };
}

/**
 * v107: 今夜の予想に使う「表示の切り替え」を決める(③ 予想の前に呼ぶ。途中で止められる計算)。
 *   ・水準を合わせた分布(level)… 総得点のモデルが採用されていて、答え合わせ済みの記録で、いまの作り方より
 *     実際のスコアの対数損失が統計的に良いときだけ使う。いったん使い始めたら、有意に悪いと出るまで使い続ける。
 *   ・市場の総得点から逆算した分布(market)… v107 以降の記録で同じように比べる(オッズがあった試合だけ)。
 * @param {Array} records 自社予想の記録
 * @param {object} p { prevModel(保存してある試合内容モデル), goals({model, oof} = 総得点のモデルの学習の結果), bases(prepareBasesGen の結果), opts,
 *   hooks(v108: { onPair(記録, いまの作り方の分布, 水準を合わせた分布, ホームの得点, アウェイの得点) } = 比べた試合ごとに呼ぶ。測定用) }
 * @returns {{level:object, market:object}}
 */
function* decideTodayGen(records, p) {
  const o = p || {};
  const prev = o.prevModel || null;
  const goals = o.goals || null;
  const goalsAdopted = !!(goals && goals.model && goals.model.adopted === true);
  const levelCompare = yield* compareLevelGen(records, goalsAdopted ? goals.oof : null, o.bases, baseDisplayOf(prev), o.hooks);
  const level = { ...decideLevel(!!(prev && prev.display === "level"), goalsAdopted, levelCompare, o.opts), compare: levelCompare };
  yield;
  // 市場の分布の比較相手は、上で決めた今夜の表示(水準を合わせた分布を使うか・これまでの表示元)に合わせる
  const marketCompare = yield* compareMarketGen(records, { levelUse: level.use === true, baseDisplay: baseDisplayOf(prev) });
  const market = { ...decideMarket(!!(prev && prev.marketTotals === true), marketCompare, o.opts), compare: marketCompare };
  return { level, market };
}
function decideToday(records, p) { return breath.runSync(decideTodayGen(records, p)); }
/** これまでの表示元(整合版/λ版)。v107 で作ったモデルでは baseDisplay、v104〜v106 のモデルでは display そのもの */
function baseDisplayOf(model) {
  if (!model) return "lambda";
  const b = model.baseDisplay || model.display;
  return b === "final" ? "final" : "lambda";
}
/**
 * v107: 保存してある試合内容モデル(前の晩までのもの)に、今夜の切り替えの判定を重ねて、今夜の予想に使うモデルを作る(純関数)。
 *   判定が無い(decisions = null)ときは、保存してあるモデルをそのまま返す。較正(温度)・これまでの表示元は、保存してあるものをそのまま使う。
 */
function modelForToday(prevModel, decisions) {
  if (!decisions || !decisions.level || !decisions.market) return prevModel || null;
  const base = baseDisplayOf(prevModel);
  return { ...(prevModel || {}), display: decisions.level.use ? "level" : base, baseDisplay: base, marketTotals: decisions.market.use === true };
}

/**
 * v107: 今夜は切り替えの判定をしていない(記録や重みを読めなかった夜など)とき、前の晩の状態をそのまま引き継ぐ判定を作る(純関数)。
 *   一時的な読み出しの失敗で、使っていた分布をやめてしまわない(やめると、次の晩に関門を通り直すまで元に戻らない)。
 */
function carriedDecisions(prevModel) {
  const lv = !!(prevModel && prevModel.display === "level"), mk = !!(prevModel && prevModel.marketTotals === true);
  return {
    level: { use: lv, changed: false, reasonJa: `今夜は判定を行っていないため、前の晩のまま(総得点の見込みを合わせた分布を${lv ? "使う" : "使わない"})`, compare: (prevModel && prevModel.level && prevModel.level.compare) || null },
    market: { use: mk, changed: false, reasonJa: `今夜は判定を行っていないため、前の晩のまま(市場の総得点を${mk ? "使う" : "使わない"})`, compare: (prevModel && prevModel.market && prevModel.market.compare) || null },
    carried: true,
  };
}
/**
 * 試合内容のモデルを学習する(本体。途中で止められる計算)。
 * @param {Array} records 自社予想の記録
 * @param {object} p { prevModel, nowIso, opts,
 *   decisions(v107: decideTodayGen の結果。今夜すでに決めてあるときは、それをそのまま保存する = 予想に使った判定と、保存する判定を食い違わせない),
 *   goals・bases(v107: decisions が無いときに、ここで判定するための材料。どちらも無ければ、前の晩の状態を引き継ぐ) }
 */
function* fitContentModelGen(records, p) {
  const o = p || {};
  const prev = o.prevModel || null;
  const compare = compareContentSources(records);
  yield;
  // これまでの関門(λ版と整合版)。v107 で作ったモデルでは、その結果は baseDisplay に入っている
  const decision = decideDisplay(prev ? baseDisplayOf(prev) : null, compare, o.opts);
  const baseDisplay = decision.display;
  const over25 = fitBinaryTemperature(calibrationSamples(records, baseDisplay, "over25"), o.opts);
  yield;
  const btts = fitBinaryTemperature(calibrationSamples(records, baseDisplay, "btts"), o.opts);
  yield;
  const fittedAt = o.nowIso || new Date().toISOString();
  // ---- v107: 総得点の見込みを合わせた分布・市場の総得点 ----
  const decisions = (o.decisions && o.decisions.level && o.decisions.market) ? o.decisions
    : (o.goals ? yield* decideTodayGen(records, { prevModel: prev, goals: o.goals, bases: o.bases, opts: o.levelOpts }) : carriedDecisions(prev));
  const levelDecision = decisions.level, marketDecision = decisions.market;
  const display = levelDecision.use ? "level" : baseDisplay;
  const history = [...(Array.isArray(prev && prev.history) ? prev.history.slice(-9) : [])];
  if (decision.changed) history.push({ at: fittedAt, display: baseDisplay, reasonJa: decision.reasonJa });
  if (levelDecision.changed) history.push({ at: fittedAt, display, reasonJa: levelDecision.reasonJa });
  if (marketDecision.changed) history.push({ at: fittedAt, display, marketTotals: marketDecision.use, reasonJa: marketDecision.reasonJa });
  const baseJa = baseDisplay === "final" ? "勝敗確率と整合するスコア分布" : "λだけのスコア分布(既定)";
  return {
    version: 2, fittedAt, display, baseDisplay, decision,
    compare,
    level: { use: levelDecision.use, changed: levelDecision.changed, reasonJa: levelDecision.reasonJa, compare: levelDecision.compare || null },
    marketTotals: marketDecision.use === true,
    market: { use: marketDecision.use, changed: marketDecision.changed, reasonJa: marketDecision.reasonJa, compare: marketDecision.compare || null },
    calibration: { fittedAt, over25, btts },
    anyCalibrationAdopted: !!(over25.adopted || btts.adopted),
    history: history.slice(-10),
    noteJa: `表示元: ${display === "level" ? "勝敗確率と整合し、総得点の見込みを実際の得点に合わせたスコア分布" : baseJa}。${display === "level" ? levelDecision.reasonJa : decision.reasonJa}。`
      + `市場の総得点: ${marketDecision.reasonJa}。較正(${baseJa}を表示するときだけ): 2.5点以上 ${over25.adopted ? `T=${over25.T} 採用` : "なし"} / 両チーム得点 ${btts.adopted ? `T=${btts.T} 採用` : "なし"}`,
  };
}
function fitContentModel(records, p) { return breath.runSync(fitContentModelGen(records, p)); }

function summarizeModel(model) {
  if (!model) return { available: false, display: "lambda", reasonJa: "試合内容モデル(learn:content:model)はまだ保存されていません(v104 の最初の学習後に作られます)" };
  return {
    available: true, display: model.display || "lambda", fittedAt: model.fittedAt || null,
    compare: model.compare || null, decisionJa: model.decision ? model.decision.reasonJa : null,
    // v107: 総得点の見込みを合わせた分布(level)・市場の総得点(market)の関門の結果。v106 までのモデルには無い(null)
    baseDisplay: model.baseDisplay || (model.display === "final" ? "final" : "lambda"),
    level: model.level || null, marketTotals: model.marketTotals === true, market: model.market || null,
    calibration: model.calibration ? {
      over25: pickCal(model.calibration.over25), btts: pickCal(model.calibration.btts),
    } : null,
    history: model.history || [],
    noteJa: model.noteJa || null,
  };
}
function pickCal(c) { return c ? { T: c.T, adopted: !!c.adopted, nTrain: c.nTrain, nValid: c.nValid, validNllBase: c.validNllBase, validNllT: c.validNllT, validGain: c.validGain, validGainZ: c.validGainZ, reasonJa: c.reasonJa } : null; }

module.exports = {
  MODEL_KEY, DEFAULT_OPTS,
  gridMetrics, solveLambdasForProbs, temperBinary, binaryNll, pairedGainStatsBinary, fitBinaryTemperature, styleOf,
  buildMatchContent, describeContent,
  scoreContent, emptyContentAgg, addContentScore, mergeContentAgg, summarizeContentAgg,
  compareContentSources, decideDisplay, calibrationSamples, fitContentModel, summarizeModel,
  // v107
  LEVEL_OPTS, SCORE_P_FLOOR, outcomeProbsFast, solveShareAndRho, scorelineNll, isLeveled, finNowOf, prepareBasesGen, currentParamsOf,
  compareLevelGen, decideLevel, compareMarket, compareMarketGen, decideMarket, decideTodayGen, decideToday, carriedDecisions, baseDisplayOf, modelForToday, fitContentModelGen,
};
