"use strict";
/**
 * learning/goalsModel.js — v107(2026年12月23日): 総得点の見込みを、実際の得点から学ぶ
 * ----------------------------------------------------------------------------
 * 利用者の指示(12/23):「『何対何で勝つ』など具体的な点数まで当てる確率も上げたいです」「案 1〜3 を v107 として進めて」。
 *
 * ■ 本番の実測で分かったこと(11/22〜12/21 の答え合わせ 1,221試合)
 *   AI の「得点の見込み」が、実際より1試合あたり約0.5点低かった。
 *     3点以上入った試合 … 実際 58.5%・AI の見込みの平均 44.0%
 *     両チームが得点   … 実際 55.5%・AI の見込みの平均 43.9%
 *   見込みの高い順には並んでいる(見込み 35%未満の試合で実際 46%・65%以上で 73%)ので、試合ごとの差は見えているが、水準が下にずれている。
 *   そのため「3点以上か」の当たりは 48.3%(いつも「3点以上」と言うだけで 58.5%)、予想スコアはほとんど 1-0 になっていた。
 *
 * ■ 原因
 *   期待得点(λ)の土台と重みは「勝ち・引き分け・負け」の当たりだけで学習している(1X2 の対数損失)。
 *   勝敗の損失は、総得点の水準をほとんど決められない(総得点を下げると引き分けが増える、という形でしか効かない)。
 *   その結果、総得点を低く・引き分けの補正(ρ)を逆向きにする組み合わせで、勝敗の頻度だけが合っていた。
 *   試合内容の較正(v104)は「50% に寄せる/離す」温度だけなので、水準のずれは直せない(上限 T=1.6 に張り付いていた)。
 *
 * ■ この部品がすること
 *   答え合わせ済みの自社予想(実際のスコアつき)から、「総得点の見込み T」を当てにいく小さなモデルを毎日学び直す。
 *     T = いまの作り方の総得点(整合版の期待得点の和)× 学習した倍率 ×(試合ごとの材料による上下)×(リーグごとの倍率)
 *   ・候補は6つ(水準だけ / +傾き / +和の特徴量、それぞれリーグごとの倍率あり・なし)。
 *   ・時間の順に区切った前向きの検証(古い記録で学び、新しい記録で確かめる)で、1試合ごとの総得点の対数損失を比べて選ぶ。
 *   ・「いまの作り方」より良いと統計的に言えるとき(改善 ≥ 0.002・z ≥ 1.64)だけ採用する。言えなければ何も変えない(劣化禁止)。
 *   勝敗の予想(1X2)には一切さわらない。総得点の見込みは、試合内容(3点以上・両チーム得点・スコア)にだけ使う(learning/matchContent.js)。
 *
 * ■ 数字の約束
 *   3点以上の確率は、総得点の見込み T だけで決まる(2チームの得点を独立なポアソンと見ると、総得点は平均 T のポアソン。
 *   Dixon-Coles の補正は 0-0・1-0・0-1・1-1 の4マスの中で確率を動かすだけなので、合計2点以下のかたまりの中身しか変えない)。
 */
const breath = require("./breath");

const MODEL_KEY = "learn:goals:model";
const VERSION = 1;
const T_CENTER = 2.6;
const DEFAULTS = Object.freeze({
  minRecords: 300,          // 学習に使う答え合わせ済みの記録の下限
  folds: 5, minTrain: 200, minValid: 50,
  minGain: 0.002, minZ: 1.64, minN: 200,
  simplerZ: 1.0,            // いちばん良い候補より「有意に悪くない」(z < 1.0)候補のうち、いちばん単純なものを選ぶ
  ridge: 4,                 // 傾きの縮約(0 へ)
  leagueKappa: 40,          // リーグごとの倍率の縮約(「得点40点ぶん」を全体の倍率 1 に寄せる重みとして足す)
  leagueMinN: 8,            // これ未満の試合数のリーグは倍率 1
  tMin: 1.2, tMax: 5.0,     // 総得点の見込みの範囲(これより外は丸める)
  maxAgeDays: 400,
});
// 候補(単純な順)。slope = 総得点の見込みの傾き / feats = 和の特徴量 / league = リーグごとの倍率
const CANDIDATES = Object.freeze([
  { id: "L", slope: false, feats: false, league: false, labelJa: "水準だけ" },
  { id: "L+g", slope: false, feats: false, league: true, labelJa: "水準+リーグごとの倍率" },
  { id: "S", slope: true, feats: false, league: false, labelJa: "水準+傾き" },
  { id: "S+g", slope: true, feats: false, league: true, labelJa: "水準+傾き+リーグごとの倍率" },
  { id: "F", slope: true, feats: true, league: false, labelJa: "水準+傾き+和の特徴量" },
  { id: "F+g", slope: true, feats: true, league: true, labelJa: "水準+傾き+和の特徴量+リーグごとの倍率" },
]);
// 和の特徴量(特徴量の名前 → その材料が取れていたかを見る「差」の特徴量の名前)
const SUM_FEATURES = Object.freeze([
  ["ratingLambdaSum", "ratingLambdaDiff"], ["attackSum", "goalRateDiff"], ["concededSum", "goalRateDiff"], ["xgSum", "xgDiff"],
]);

const fin = (x) => typeof x === "number" && Number.isFinite(x);
const r4 = (x) => (fin(x) ? Math.round(x * 10000) / 10000 : null);
const r3 = (x) => (fin(x) ? Math.round(x * 1000) / 1000 : null);
const clampT = (t, o) => Math.min((o && o.tMax) || DEFAULTS.tMax, Math.max((o && o.tMin) || DEFAULTS.tMin, t));

function optionsOf(opts) {
  const o = { ...DEFAULTS, ...(opts || {}) };
  if (String(process.env.GOALS_MODEL || "").toLowerCase() === "off") o.enabled = false; else o.enabled = o.enabled !== false;
  return o;
}

/** 総得点が平均 T のポアソンのとき、3点以上になる確率 */
function over25OfTotal(T) {
  if (!fin(T) || T <= 0) return null;
  return 1 - Math.exp(-T) * (1 + T + (T * T) / 2);
}
/** 3点以上の確率 p から、総得点の平均 T を逆算する(単調なので二分法)。範囲の外は null */
function totalFromOver25(p) {
  if (!fin(p) || p <= 0.02 || p >= 0.98) return null;
  let lo = 0.2, hi = 8;
  for (let i = 0; i < 60; i++) { const mid = (lo + hi) / 2; if (over25OfTotal(mid) < p) lo = mid; else hi = mid; }
  return (lo + hi) / 2;
}
const LOG_FACT = [0, 0]; for (let i = 2; i <= 30; i++) LOG_FACT[i] = LOG_FACT[i - 1] + Math.log(i);
/** 総得点 y(整数)に対する、平均 mu のポアソンの対数損失 */
function poissonNll(y, mu) {
  const k = Math.max(0, Math.min(30, Math.round(y)));
  return mu - k * Math.log(mu) + LOG_FACT[k];
}

/**
 * 記録1件から、学習と予想に使う材料を取り出す。
 *   tBase = いまの作り方の総得点。呼び出し側が渡す(tBaseGiven。学習では「いまの ρ で解き直した整合版の期待得点の和」、
 *           予想では「その試合の整合版の期待得点の和」= どちらも同じ作り方)。渡されなければ、記録の整合版 → 素の期待得点の和の順に探す。
 *   z     = [log(tBase / 2.6), 和の特徴量(材料が取れていたものだけ。取れていなければ 0)]
 * 取り出せない記録は null(学習に使わない。推測で埋めない)。
 */
function inputsOf(src, tBaseGiven) {
  if (!src || typeof src !== "object") return null;
  let tBase = null, basis = null;
  const c = src.content;
  if (tBaseGiven !== undefined) { tBase = tBaseGiven; basis = "given"; }
  else if (fin(src.tBase) && src.tBase > 0) { tBase = src.tBase; basis = src.basis || "given"; }
  else if (c && c.fin && c.fin.ok === true && fin(c.fin.lh) && fin(c.fin.la)) { tBase = c.fin.lh + c.fin.la; basis = "fin"; }
  else if (fin(src.homeLambda) && fin(src.awayLambda)) { tBase = src.homeLambda + src.awayLambda; basis = "raw"; }
  if (!(fin(tBase) && tBase > 0.2 && tBase < 10)) return null;
  const f = (src.features && typeof src.features === "object") ? src.features : {};
  const s = (src.supplied && typeof src.supplied === "object") ? src.supplied : null;
  const feats = SUM_FEATURES.map(([k, need]) => ((!s || s[need] === true) && fin(f[k]) ? f[k] : 0));
  const lg = Number(src.leagueId);
  return { tBase, basis, logT: Math.log(tBase / T_CENTER), feats, leagueId: Number.isInteger(lg) && lg > 0 ? lg : 0 };
}
/**
 * 答え合わせ済みで、実際のスコアが分かる記録だけを、時刻の順に並べて返す。
 *   o.tBaseOf(記録)があれば、土台の総得点はその値を使う(数でない値を返した記録は使わない)。
 */
function usableRecords(records, o) {
  const out = [];
  const nowMs = o && fin(o.nowMs) ? o.nowMs : null;
  const maxAgeMs = ((o && o.maxAgeDays) || DEFAULTS.maxAgeDays) * 86400000;
  const tBaseOf = o && typeof o.tBaseOf === "function" ? o.tBaseOf : null;
  for (let i = 0; i < (records || []).length; i++) {
    const r = records[i];
    const sc = r && r.actualScore;
    if (!sc || !fin(Number(sc.home)) || !fin(Number(sc.away))) continue;
    const h = Number(sc.home), a = Number(sc.away);
    if (!Number.isInteger(h) || !Number.isInteger(a) || h < 0 || a < 0 || h > 20 || a > 20) continue;
    const inp = tBaseOf ? inputsOf(r, tBaseOf(r) ?? null) : inputsOf(r);
    if (!inp) continue;
    const t = Date.parse(r.kickoff || r.resolvedAt || r.loggedAt || "");
    if (!fin(t)) continue;
    if (nowMs !== null && nowMs - t > maxAgeMs) continue;
    out.push({ id: r.fixtureId ?? r.id ?? null, t, i, y: h + a, ...inp });
  }
  out.sort((x, y) => (x.t - y.t) || (x.i - y.i));
  return out;
}

/** 対称な連立一次方程式 H x = g を解く(ガウスの消去法・部分ピボット)。解けなければ null */
function solveLinear(H, g) {
  const p = g.length;
  const A = H.map((row, i) => [...row, g[i]]);
  for (let c = 0; c < p; c++) {
    let piv = c;
    for (let r = c + 1; r < p; r++) if (Math.abs(A[r][c]) > Math.abs(A[piv][c])) piv = r;
    if (!(Math.abs(A[piv][c]) > 1e-12)) return null;
    if (piv !== c) { const tmp = A[piv]; A[piv] = A[c]; A[c] = tmp; }
    for (let r = c + 1; r < p; r++) {
      const m = A[r][c] / A[c][c];
      if (m === 0) continue;
      for (let k = c; k <= p; k++) A[r][k] -= m * A[c][k];
    }
  }
  const x = new Array(p).fill(0);
  for (let c = p - 1; c >= 0; c--) {
    let s = A[c][p];
    for (let k = c + 1; k < p; k++) s -= A[c][k] * x[k];
    x[c] = s / A[c][c];
  }
  return x.every(fin) ? x : null;
}

/** 候補の形に合わせて、1件ぶんの説明変数を作る(0番めは切片) */
function designRow(cand, d) {
  const x = [1];
  if (cand.slope) x.push(d.logT);
  if (cand.feats) for (const v of d.feats) x.push(v);
  return x;
}
/**
 * ポアソン回帰(対数リンク)。log μ = log(tBase) + β0 + Σ βk·xk。β0(水準)は縮約しない。ほかは ridge で 0 へ寄せる
 *   (= 「いまの作り方の総得点に、倍率を掛けるだけ」に寄せる)。ニュートン法。発散・特異なら null。
 */
function fitPoisson(data, cand, o) {
  const n = data.length;
  if (!n) return null;
  const p = designRow(cand, data[0]).length;
  let sy = 0, st = 0;
  for (const d of data) { sy += d.y; st += d.tBase; }
  if (!(sy > 0 && st > 0)) return null;
  const beta = new Array(p).fill(0);
  beta[0] = Math.log(sy / st);
  for (let it = 0; it < 30; it++) {
    const g = new Array(p).fill(0);
    const H = Array.from({ length: p }, () => new Array(p).fill(0));
    for (const d of data) {
      const x = designRow(cand, d);
      let eta = 0; for (let j = 0; j < p; j++) eta += beta[j] * x[j];
      const mu = d.tBase * Math.exp(Math.max(-2, Math.min(2, eta)));
      const res = d.y - mu;
      for (let j = 0; j < p; j++) {
        g[j] += res * x[j];
        const xj = x[j] * mu;
        for (let k = 0; k < p; k++) H[j][k] += xj * x[k];
      }
    }
    for (let j = 1; j < p; j++) { g[j] -= o.ridge * beta[j]; H[j][j] += o.ridge; }
    const step = solveLinear(H, g);
    if (!step) return null;
    let maxAbs = 0;
    for (let j = 0; j < p; j++) { const sj = Math.max(-1, Math.min(1, step[j])); beta[j] += sj; if (Math.abs(sj) > maxAbs) maxAbs = Math.abs(sj); }
    if (maxAbs < 1e-10) break;
  }
  return beta.every(fin) ? beta : null;
}
/** 学習した係数で、リーグごとの倍率を掛ける前の総得点の見込みを出す */
function muBase(beta, cand, d) {
  const x = designRow(cand, d);
  let eta = 0; for (let j = 0; j < x.length; j++) eta += beta[j] * x[j];
  return d.tBase * Math.exp(Math.max(-2, Math.min(2, eta)));
}
/** リーグごとの倍率(実際の得点の合計 ÷ 見込みの合計 を、全体(1)へ縮約したもの) */
function leagueMultipliers(data, beta, cand, o) {
  const agg = new Map();
  for (const d of data) {
    if (!(d.leagueId > 0)) continue;
    const a = agg.get(d.leagueId) || { n: 0, y: 0, mu: 0 };
    a.n++; a.y += d.y; a.mu += muBase(beta, cand, d);
    agg.set(d.leagueId, a);
  }
  const out = {};
  for (const [id, a] of agg) {
    if (a.n < o.leagueMinN) continue;
    const m = (a.y + o.leagueKappa) / (a.mu + o.leagueKappa);
    if (fin(m) && m > 0) out[id] = Math.round(Math.max(0.6, Math.min(1.6, m)) * 10000) / 10000;
  }
  return out;
}
/** 候補を1つ学習する(係数とリーグごとの倍率) */
function fitCandidate(data, cand, o) {
  const beta = fitPoisson(data, cand, o);
  if (!beta) return null;
  return { id: cand.id, beta, league: cand.league ? leagueMultipliers(data, beta, cand, o) : null };
}
/** 学習した候補で、1件の総得点の見込みを出す */
function predictWith(fit, cand, d, o) {
  let mu = muBase(fit.beta, cand, d);
  if (fit.league && d.leagueId > 0 && fin(fit.league[d.leagueId])) mu *= fit.league[d.leagueId];
  return clampT(mu, o);
}

function pairedStats(ds) {
  const n = ds.length;
  if (!n) return { n: 0, gain: null, se: null, z: null };
  let s = 0; for (const d of ds) s += d;
  const mean = s / n;
  let v = 0; for (const d of ds) v += (d - mean) * (d - mean);
  const se = n > 1 ? Math.sqrt(v / (n - 1) / n) : 0;
  return { n, gain: mean, se, z: se > 0 ? mean / se : null };
}

/**
 * 総得点のモデルを学習する(本体。途中で止められる計算)。
 * @param {Array} records 自社予想の記録(答え合わせ済みのものだけを使う)
 * @param {{nowIso?:string, prevModel?:object, opts?:object, tBaseOf?:Function}} p
 *   tBaseOf(記録)… 土台の総得点を返す関数(毎日の学習では、いまの ρ で解き直した整合版の期待得点の和。matchContent.prepareBasesGen)
 * @returns {{model:object, oof:Map<*,number>}} model = 保存する中身 / oof = 検証に使った記録ごとの「その記録を見ずに出した見込み」(スコアの分布の比較に使う。保存しない)
 */
function* fitGoalsModelGen(records, p) {
  const o = optionsOf(p && p.opts);
  const nowIso = (p && p.nowIso) || new Date().toISOString();
  const prev = (p && p.prevModel && p.prevModel.version === VERSION) ? p.prevModel : null;
  const data = usableRecords(records, { nowMs: Date.parse(nowIso), maxAgeDays: o.maxAgeDays, tBaseOf: p && p.tBaseOf });
  const base = {
    version: VERSION, fittedAt: nowIso, records: data.length, adopted: false, chosen: null, coef: null, league: null,
    cv: null, gate: null, history: Array.isArray(prev && prev.history) ? prev.history.slice(-9) : [],
  };
  const keep = (reasonJa) => {
    // 学習できなかった夜は、前の晩までのモデルをそのまま使い続ける(理由は残す)
    if (prev && prev.adopted) return { model: { ...prev, checkedAt: nowIso, keptReasonJa: reasonJa }, oof: new Map() };
    return { model: { ...base, reasonJa }, oof: new Map() };
  };
  if (!o.enabled) return { model: { ...base, reasonJa: "総得点のモデルの学習は、設定(GOALS_MODEL=off)で止めてあります。" }, oof: new Map() };
  if (data.length < o.minRecords) return keep(`実際のスコアが分かる答え合わせ済みの記録が${data.length}件で、学習に必要な${o.minRecords}件に達していません。`);
  // ---- 前向きの検証: 時間の順に folds 個に区切り、前の区切りだけで学んで、次の区切りで確かめる ----
  const n = data.length;
  const blocks = [];
  for (let f = 0; f < o.folds; f++) blocks.push([Math.floor((n * f) / o.folds), Math.floor((n * (f + 1)) / o.folds)]);
  const oofBase = [], oofBy = {}; for (const c of CANDIDATES) oofBy[c.id] = [];
  const oofIdx = [];
  let usedFolds = 0;
  for (let f = 1; f < o.folds; f++) {
    const [bs, be] = blocks[f];
    if (bs < o.minTrain || be - bs < o.minValid) continue;
    const train = data.slice(0, bs);
    const fits = {};
    for (const c of CANDIDATES) { fits[c.id] = fitCandidate(train, c, o); yield; }
    usedFolds++;
    for (let i = bs; i < be; i++) {
      const d = data[i];
      oofIdx.push(i);
      oofBase.push(clampT(d.tBase, o));
      for (const c of CANDIDATES) oofBy[c.id].push(fits[c.id] ? predictWith(fits[c.id], c, d, o) : clampT(d.tBase, o));
      if ((i & 255) === 255) yield;
    }
  }
  const nv = oofIdx.length;
  if (nv < o.minN) return keep(`前向きの検証に使える記録が${nv}件で、判定に必要な${o.minN}件に達していません。`);
  const nllOf = (mus) => mus.map((mu, k) => poissonNll(data[oofIdx[k]].y, mu));
  const baseNll = nllOf(oofBase);
  const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
  const table = [];
  const nllBy = {};
  for (const c of CANDIDATES) {
    nllBy[c.id] = nllOf(oofBy[c.id]);
    const st = pairedStats(baseNll.map((b, k) => b - nllBy[c.id][k]));
    table.push({ id: c.id, labelJa: c.labelJa, nll: r4(mean(nllBy[c.id])), gain: r4(st.gain), z: st.z === null ? null : Math.round(st.z * 100) / 100 });
    yield;
  }
  // いちばん良い候補と、それより有意に悪くない候補のうち、いちばん単純なもの
  let best = CANDIDATES[0];
  for (const c of CANDIDATES) if (mean(nllBy[c.id]) < mean(nllBy[best.id]) - 1e-12) best = c;
  let chosen = best;
  for (const c of CANDIDATES) {
    if (c.id === best.id) break;
    const st = pairedStats(nllBy[c.id].map((x, k) => x - nllBy[best.id][k])); // プラス = best のほうが良い
    if (st.z === null || st.z < o.simplerZ) { chosen = c; break; }
  }
  const stChosen = pairedStats(baseNll.map((b, k) => b - nllBy[chosen.id][k]));
  const pass = stChosen.gain !== null && stChosen.gain >= o.minGain && stChosen.z !== null && stChosen.z >= o.minZ;
  // 3点以上の当たり(参考): 見込みが 50% を超えたら「3点以上」と言う
  const ouOf = (mus) => { let hit = 0, brier = 0; mus.forEach((mu, k) => { const pOver = over25OfTotal(mu); const y = data[oofIdx[k]].y > 2.5 ? 1 : 0; if ((pOver >= 0.5) === (y === 1)) hit++; brier += (pOver - y) * (pOver - y); }); return { hitPct: Math.round((hit / mus.length) * 1000) / 10, brier: r4(brier / mus.length) }; };
  const actualMean = mean(oofIdx.map((i) => data[i].y));
  const overRate = mean(oofIdx.map((i) => (data[i].y > 2.5 ? 1 : 0)));
  const cv = {
    n: nv, folds: usedFolds, candidates: table, best: best.id, chosen: chosen.id,
    baseline: { nll: r4(mean(baseNll)), meanTotal: r3(mean(oofBase)), over25: ouOf(oofBase) },
    model: { nll: r4(mean(nllBy[chosen.id])), meanTotal: r3(mean(oofBy[chosen.id])), over25: ouOf(oofBy[chosen.id]) },
    actual: { meanTotal: r3(actualMean), over25Pct: Math.round(overRate * 1000) / 10 },
  };
  const gate = { n: nv, gain: r4(stChosen.gain), se: r4(stChosen.se), z: stChosen.z === null ? null : Math.round(stChosen.z * 100) / 100, minGain: o.minGain, minZ: o.minZ, passed: pass };
  // 採用した(または、すでに採用中の)候補を、全部の記録で学習し直して保存する
  const wasAdopted = !!(prev && prev.adopted);
  // いったん採用したモデルは、「いまの作り方より有意に悪い」(z ≤ −minZ)と出るまで使い続ける(毎晩の揺れで出たり消えたりさせない)
  const adopt = pass || (wasAdopted && !(stChosen.z !== null && stChosen.z <= -o.minZ));
  const full = fitCandidate(data, chosen, o);
  yield;
  if (!full) return keep("全部の記録での学習が数値として成り立たなかったため、今回はモデルを更新していません。");
  const oof = new Map();
  oofIdx.forEach((i, k) => { if (data[i].id !== null) oof.set(String(data[i].id), oofBy[chosen.id][k]); });
  const changed = adopt !== wasAdopted;
  const reasonJa = adopt
    ? `前向きの検証${nv}件で、総得点の対数損失が ${cv.baseline.nll} → ${cv.model.nll}(改善 ${gate.gain}・z=${gate.z})。「${chosen.labelJa}」を${wasAdopted && !pass ? "使い続けます(今回の検証は関門に届いていませんが、有意に悪くもなっていません)" : "使います"}。`
      + `総得点の見込みの平均は ${cv.baseline.meanTotal} → ${cv.model.meanTotal}(実際 ${cv.actual.meanTotal})。`
    : `前向きの検証${nv}件で、改善 ${gate.gain}・z=${gate.z} は関門(改善 ≥ ${o.minGain}・z ≥ ${o.minZ})に届かないため、総得点の見込みは、いまの作り方のままにします。`;
  const model = {
    ...base, adopted: adopt, chosen: chosen.id, chosenLabelJa: chosen.labelJa,
    coef: full.beta.map((b) => Math.round(b * 1e6) / 1e6), league: full.league, sumFeatures: SUM_FEATURES.map((x) => x[0]),
    cv, gate, reasonJa,
    history: [...base.history, ...(changed ? [{ at: nowIso, adopted: adopt, chosen: chosen.id, reasonJa }] : [])],
  };
  return { model, oof };
}
function fitGoalsModel(records, p) { return breath.runSync(fitGoalsModelGen(records, p)); }

/** 保存してあるモデルが、使える形か */
function isUsableModel(m) {
  if (!m || m.version !== VERSION || m.adopted !== true || !Array.isArray(m.coef) || !m.coef.every(fin)) return false;
  const cand = CANDIDATES.find((c) => c.id === m.chosen);
  if (!cand) return false;
  return m.coef.length === 1 + (cand.slope ? 1 : 0) + (cand.feats ? SUM_FEATURES.length : 0);
}
/**
 * 予想するときに呼ぶ: 総得点の見込みを返す。
 * @param {object} model 保存してあるモデル(無い・採用していない・形が違うときは null を返す = いまの作り方のまま)
 * @param {object} src { tBase(いまの作り方の総得点), features, supplied, leagueId }
 * @returns {{t:number, tBase:number, mult:number, leagueMult:number|null, chosen:string}|null}
 */
function expectedTotal(model, src, opts) {
  if (!isUsableModel(model)) return null;
  const d = inputsOf(src);
  if (!d) return null;
  const cand = CANDIDATES.find((c) => c.id === model.chosen);
  const o = optionsOf(opts);
  if (!o.enabled) return null;
  const fit = { beta: model.coef, league: cand.league ? (model.league || {}) : null };
  const before = clampT(muBase(fit.beta, cand, d), o);
  const t = predictWith(fit, cand, d, o);
  if (!fin(t)) return null;
  const lm = fit.league && d.leagueId > 0 && fin(fit.league[d.leagueId]) ? fit.league[d.leagueId] : null;
  return { t: Math.round(t * 10000) / 10000, tBase: Math.round(d.tBase * 10000) / 10000, mult: Math.round((before / d.tBase) * 10000) / 10000, leagueMult: lm, chosen: model.chosen };
}

/** 日次の報告・画面向けのまとめ(保存してあるモデルから) */
function summarizeModel(m) {
  if (!m) return { available: false, adopted: false, reasonJa: "総得点のモデル(learn:goals:model)は、まだ保存されていません(v107 の最初の学習のあとに作られます)。" };
  return {
    available: true, adopted: m.adopted === true, fittedAt: m.fittedAt || null, checkedAt: m.checkedAt || null, records: m.records ?? null,
    chosen: m.chosen || null, chosenLabelJa: m.chosenLabelJa || null, coef: m.coef || null,
    leagueCount: m.league ? Object.keys(m.league).length : 0, league: m.league || null,
    cv: m.cv || null, gate: m.gate || null, reasonJa: m.reasonJa || null, keptReasonJa: m.keptReasonJa || null, history: m.history || [],
  };
}

module.exports = {
  MODEL_KEY, VERSION, DEFAULTS, CANDIDATES, SUM_FEATURES, T_CENTER, optionsOf,
  over25OfTotal, totalFromOver25, poissonNll, inputsOf, usableRecords, solveLinear, fitPoisson, leagueMultipliers, fitCandidate, predictWith, pairedStats,
  fitGoalsModel, fitGoalsModelGen, isUsableModel, expectedTotal, summarizeModel,
};
