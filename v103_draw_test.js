"use strict";
/**
 * v103(2026年12月)・★5「引き分けの扱い」(リーグ群別の ρ のずれ・引き分け帯)と、同梱の直し(確認の的中率・文の桁)の検証
 * ----------------------------------------------------------------------------
 * 大会を「引き分けの出方」で3つの群に分け、群ごとに ρ のずれ(引き分けの確率が動く)と引き分け帯を、
 * 過去試合の前向きの交差検証で学習する。採否は A(重みの関門)と同じ形の検定で決める。予想の選び方は変えない。
 * ここで確かめること:
 *   A. 重みから引く部品: 表の形の検査・その大会の ρ と帯・二重に効かせない・表が無ければ今までと1ビットも変わらない
 *   B. 学習の部品: 速い計算が元の関数と同じ値・群の分け方・ずれと帯の選び方・学習の範囲の外を見ない
 *   C. 関門: 大会ごとの差が本当にあるときだけ通る・すでに採用している表の続け方/やめ方・自社記録での確認
 *   D. 過去試合の調整(tuneModelOnHistory)への組み込みと保存・挑戦者に渡す重み
 *   E. 予想(runDailyLearning)で、その大会の値が効く。記録には効かせた値だけを残す
 *   F. 同梱: 自社記録での確認の的中率は「公開している予想」で測る / 関門の文の桁
 * 実行: node v103_draw_test.js
 */
const assert = require("assert");
const path = require("path");
const fs = require("fs");
const S = process.env.SERVER_DIR || __dirname;
const pm = require(path.join(S, "learning", "predictionModel.js"));
const dl = require(path.join(S, "learning", "drawLeague.js"));
const mt = require(path.join(S, "learning", "modelTuning.js"));
const hb = require(path.join(S, "learning", "historicalBackfill.js"));
const cvg = require(path.join(S, "learning", "cvGate.js"));
const mb = require(path.join(S, "learning", "modelBacktest.js"));
const dj = require(path.join(S, "learning", "dailyJob.js"));

let pass = 0, fail = 0;
const t = async (name, fn) => { try { await fn(); pass++; console.log("  ✓ " + name); } catch (e) { fail++; console.log("  ✗ " + name + " — " + (e && e.stack ? e.stack.split("\n").slice(0, 4).join(" | ") : e)); } };

function rng(seed0) { let seed = seed0 >>> 0; return () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; }; }
const poisson = (rnd, lam) => { const L = Math.exp(-lam); let k = 0, p = 1; do { k++; p *= rnd(); } while (p > L); return k - 1; };
const W0 = { ...pm.EXTENDED_DEFAULT_WEIGHTS };
const W = { ...W0, homeBase: 1.45, awayBase: 1.15, sensitivity: 0.25, venueSensitivity: 0.2, standingsSensitivity: 0.15, rho: 0.05, drawBand: 0.03 };
const TBL = { v: 1, groups: { "39": 2, "140": 0, "78": 1 }, rhoOffset: [0.06, 0.01, -0.08], band: null, fittedAt: "2026-12-08T00:00:00.000Z" };

/** Dixon-Coles の格子から、スコアを1つ引く(ρ を大会ごとに変えた合成データ用) */
function sampleScore(rnd, lam, mu, rho) {
  const g = pm.scoreGrid(lam, mu, 8, rho);
  const u = rnd(); let a2 = 0;
  for (let h = 0; h <= 8; h++) for (let a = 0; a <= 8; a++) { a2 += g[h][a]; if (u <= a2) return [h, a]; }
  return [8, 8];
}
/** 大会ごとに本当の ρ が違う合成の過去試合(古い順・大会は順ぐりに並ぶ) */
function makeCorpus(nPerLeague, leagues, rhoOfLeague, seed, weights) {
  const rnd = rng(seed); const rows = [];
  const total = nPerLeague * leagues.length;
  for (let i = 0; i < total; i++) {
    const lid = leagues[i % leagues.length];
    const features = { formDiff: (rnd() - 0.5) * 3, venueDiff: (rnd() - 0.5) * 1.0, standingsDiff: (rnd() - 0.5) * 2 };
    const { homeLambda, awayLambda } = pm.predictOutcomeV2(features, weights);
    const [h, a] = sampleScore(rnd, homeLambda, awayLambda, rhoOfLeague(lid));
    rows.push({ features, actualWinner: h > a ? "home" : h < a ? "away" : "draw", leagueId: lid, date: new Date(Date.UTC(2023, 0, 1) + i * 3600e3).toISOString() });
  }
  return rows;
}
const LEAGUES = Array.from({ length: 30 }, (_, i) => 100 + i);
const EFFECT = (lid) => ((lid - 100) % 3 === 0 ? -0.14 : (lid - 100) % 3 === 1 ? 0 : 0.14); // 本当の ρ: 3つに1つは引き分けが多い大会(−)、3つに1つは少ない大会(+)
const WB = { ...W, rho: 0 }; // 合成データを作った重み(ρ=0 を全体の値として渡す)

function createMockRedis() {
  const store = new Map();
  async function upstashCmd(cmd) {
    const [op, ...args] = cmd;
    if (op === "GET") return store.has(args[0]) ? store.get(args[0]) : null;
    if (op === "MGET") return args.map((k) => (store.has(k) ? store.get(k) : null));
    if (op === "SET") { const [k, v, ...rest] = args; if (rest.includes("NX") && store.has(k)) return null; store.set(k, v); return "OK"; }
    if (op === "EXPIRE") return store.has(args[0]) ? 1 : 0;
    if (op === "DEL") { let n = 0; for (const k of args) if (store.delete(k)) n++; return n; }
    if (op === "INCR") { const c = parseInt(store.get(args[0]), 10) || 0; store.set(args[0], String(c + 1)); return c + 1; }
    if (op === "INCRBY") { const c = parseInt(store.get(args[0]), 10) || 0; const n = c + parseInt(args[1], 10); store.set(args[0], String(n)); return n; }
    if (op === "RPUSH" || op === "LPUSH") { const [k, ...vs] = args; const l = store.get(k) || []; for (const v of vs) { if (op === "RPUSH") l.push(v); else l.unshift(v); } store.set(k, l); return l.length; }
    if (op === "LLEN") return (store.get(args[0]) || []).length;
    if (op === "LRANGE") {
      const [k, s, e] = args; const l = store.get(k) || [];
      let st = parseInt(s, 10), en = parseInt(e, 10);
      if (st < 0) st = Math.max(0, l.length + st);
      if (en < 0) en = l.length + en;
      if (en >= l.length) en = l.length - 1;
      if (en < 0 || st > en) return [];
      return l.slice(st, en + 1);
    }
    if (op === "LREM") { const [k, , v] = args; store.set(k, (store.get(k) || []).filter((x) => x !== v)); return 1; }
    if (op === "LTRIM") {
      const [k, s, e] = args; const l = store.get(k) || [];
      let st = parseInt(s, 10), en = parseInt(e, 10);
      if (st < 0) st = Math.max(0, l.length + st);
      if (en < 0) en = l.length + en;
      store.set(k, l.slice(st, en + 1)); return "OK";
    }
    return null;
  }
  const upstashGetJSON = async (k) => { const raw = await upstashCmd(["GET", k]); return raw === null ? null : JSON.parse(raw); };
  const upstashSetJSON = async (k, v) => { await upstashCmd(["SET", k, JSON.stringify(v)]); return true; };
  const getJSON = (k) => (store.has(k) ? JSON.parse(store.get(k)) : null);
  return { store, getJSON, upstashCmd, upstashGetJSON, upstashSetJSON };
}

(async () => {
  console.log("■ A. 重みから引く部品");
  await t("A1 表の形の検査: 群は 0/1/2、ρ のずれは3つで ±0.2 以内、帯は無し(null)か3つで 0.02〜0.4、大会の番号は数字だけ", () => {
    assert.strictEqual(pm.isValidDrawTable(TBL), true);
    assert.strictEqual(pm.isValidDrawTable({ ...TBL, band: [0.03, 0.1, 0.2] }), true);
    const bad = [null, "x", [], { ...TBL, groups: null }, { ...TBL, groups: [] }, { ...TBL, groups: { "39": 3 } }, { ...TBL, groups: { abc: 1 } }, { ...TBL, groups: { "-1": 1 } },
      { ...TBL, rhoOffset: [0, 0] }, { ...TBL, rhoOffset: [0, 0, 0.21] }, { ...TBL, rhoOffset: [0, NaN, 0] }, { ...TBL, rhoOffset: "0,0,0" },
      { ...TBL, band: [0.03, 0.1] }, { ...TBL, band: [0.01, 0.1, 0.2] }, { ...TBL, band: [0.03, 0.1, 0.41] }, { ...TBL, band: "x" },
      { ...TBL, groups: Object.fromEntries(Array.from({ length: 401 }, (_, i) => [String(i + 1), 1])) }];
    for (const b of bad) assert.strictEqual(pm.isValidDrawTable(b), false, JSON.stringify(b).slice(0, 60));
    assert.strictEqual(pm.DRAW_RHO_OFFSET_MAX, 0.2);
  });
  await t("A2 その大会の ρ と帯: 表にある大会は「全体の値+その群のずれ」、表に無い大会・番号の無い試合・形の崩れた表は全体の値のまま", () => {
    const w = { ...W, drawByLeague: TBL };
    assert.ok(Math.abs(pm.rhoFor(w, 39) - (0.05 - 0.08)) < 1e-12); assert.ok(Math.abs(pm.rhoFor(w, "140") - 0.11) < 1e-12); assert.ok(Math.abs(pm.rhoFor(w, 78) - 0.06) < 1e-12);
    for (const id of [999, null, undefined, "", 0]) assert.strictEqual(pm.rhoFor(w, id), 0.05, String(id));
    assert.strictEqual(pm.drawGroupOf(w, 39), 2); assert.strictEqual(pm.drawGroupOf(w, 999), null); assert.strictEqual(pm.drawGroupOf(W, 39), null);
    assert.strictEqual(pm.drawBandFor(w, 39), 0.03, "帯の表が無ければ全体の帯");
    const wb = { ...W, drawByLeague: { ...TBL, band: [0.03, 0.1, 0.2] } };
    assert.strictEqual(pm.drawBandFor(wb, 39), 0.2); assert.strictEqual(pm.drawBandFor(wb, 140), 0.03); assert.strictEqual(pm.drawBandFor(wb, 999), 0.03);
    const noBand = { ...W }; delete noBand.drawBand;
    assert.strictEqual(pm.drawBandFor(noBand, 39), 0.15, "帯が未指定なら従来どおり 0.15");
    const broken = { ...W, drawByLeague: { groups: { "39": 5 }, rhoOffset: [1, 1, 1] } };
    assert.strictEqual(pm.rhoFor(broken, 39), 0.05, "形の崩れた表は無いものとして扱う"); assert.strictEqual(pm.drawTableOf(broken), null);
    assert.strictEqual(pm.isSaneWeights(broken), true, "形の崩れた表を抱えた重みでも、学習の保存は止めない(読む側が無視する)");
  });
  await t("A3 効かせた重み: 調整の無い大会では同じオブジェクトをそのまま返す。調整のある大会では写しを返し、表を外す(二重に効かせない)", () => {
    assert.strictEqual(pm.effectiveWeightsFor(W, 39), W, "表が無いのに写しを作っている");
    const w = { ...W, drawByLeague: { ...TBL, band: [0.03, 0.1, 0.2] } };
    assert.strictEqual(pm.effectiveWeightsFor(w, 999), w, "表に無い大会で写しを作っている");
    const e = pm.effectiveWeightsFor(w, 39);
    assert.notStrictEqual(e, w); assert.ok(Math.abs(e.rho - (0.05 - 0.08)) < 1e-12); assert.strictEqual(e.drawBand, 0.2); assert.strictEqual(e.drawGroup, 2);
    assert.strictEqual(e.drawByLeague, undefined, "効かせた重みに表が残っている");
    assert.strictEqual(pm.effectiveWeightsFor(e, 39), e, "もう一度通しても変わらない"); assert.ok(Math.abs(pm.rhoFor(e, 39) - e.rho) < 1e-15);
    assert.strictEqual(pm.effectiveWeightsFor(w, 39), e, "同じ重み・同じ群は作り直さない(控えを使う)");
    assert.strictEqual(pm.effectiveWeightsFor(w, 78).drawGroup, 1);
    for (const k of Object.keys(W)) { if (k !== "rho" && k !== "drawBand") assert.strictEqual(e[k], W[k], k); }
    assert.strictEqual(w.rho, 0.05, "元の重みを書き換えている");
    // 記録・交代のときに外すもの
    assert.strictEqual(pm.stripWeightsExtras(W), W, "外すものが無ければ同じオブジェクト");
    const s = pm.stripWeightsExtras({ ...w, challenger: { gen: "g" } });
    assert.ok(!("drawByLeague" in s) && !("challenger" in s)); assert.strictEqual(s.rho, 0.05);
  });
  await t("A4 損失の計算: 表があれば記録の大会で ρ を引く。表が無ければ、v102 までと1ビットも変わらない", () => {
    const rnd = rng(3); const recs = [];
    for (let i = 0; i < 400; i++) recs.push({ features: { formDiff: (rnd() - 0.5) * 4, venueDiff: (rnd() - 0.5) }, actualWinner: ["home", "draw", "away"][Math.floor(rnd() * 3)], leagueId: [39, 140, 78, 999, null][i % 5] });
    const manual = (w, rhoOf) => { let s = 0; for (const r of recs) { const po = pm.predictOutcomeV2(r.features, w); const p = pm.computeMatchProbabilitiesRaw(po.homeLambda, po.awayLambda, undefined, rhoOf(r)); s += -Math.log(Math.max(0.005, r.actualWinner === "home" ? p.homeWin : r.actualWinner === "away" ? p.awayWin : p.draw)); } return s / recs.length; };
    assert.strictEqual(pm.computeNegativeLogLikelihood(recs, W), manual(W, () => W.rho), "表が無いときの値が変わっている");
    const w = { ...W, drawByLeague: TBL };
    const got = pm.computeNegativeLogLikelihood(recs, w);
    assert.strictEqual(got, manual(w, (r) => pm.rhoFor(w, r.leagueId)));
    assert.notStrictEqual(got, pm.computeNegativeLogLikelihood(recs, W), "表が効いていない");
    // 的中率(引き分け帯)・過去試合の評価も、その大会の値で
    const wb = { ...W, drawBand: 0.03, drawByLeague: { ...TBL, band: [0.03, 0.03, 0.4] } };
    const accManual = recs.filter((r) => pm.predictOutcomeV2(r.features, pm.effectiveWeightsFor(wb, r.leagueId)).predictedWinner === r.actualWinner).length;
    assert.strictEqual(pm.backtestAccuracyV2(recs, wb).accuracy, Math.round((accManual / recs.length) * 1000) / 10);
    assert.strictEqual(pm.backtestAccuracyV2(recs, W).accuracy, Math.round((recs.filter((r) => pm.predictOutcomeV2(r.features, W).predictedWinner === r.actualWinner).length / recs.length) * 1000) / 10);
    const l1 = mt.recordLoss(recs[0], w), l0 = mt.recordLoss(recs[0], W);
    assert.ok(Math.abs(l1.nll - (-Math.log(Math.max(0.005, (() => { const po = pm.predictOutcomeV2(recs[0].features, W); const p = pm.computeMatchProbabilitiesRaw(po.homeLambda, po.awayLambda, undefined, pm.rhoFor(w, 39)); return recs[0].actualWinner === "home" ? p.homeWin : recs[0].actualWinner === "away" ? p.awayWin : p.draw; })())))) < 1e-12);
    assert.notStrictEqual(l1.nll, l0.nll);
    // 勾配降下は、表を持ったまま学ぶ(表は消えない・全体の ρ だけが動く)
    const fitted = pm.fitWeightsGradientDescent(recs, w, { iterations: 3 });
    assert.deepStrictEqual(fitted.drawByLeague, TBL);
  });
  await t("A5 勾配降下の「アンカーへ引く力」(挑戦者用): 渡さなければ v102 までと同じ結果。渡せばアンカーの近くにとどまり、どれだけ強くしても振動しない。材料の無い重みは1ビットも動かない", () => {
    const rnd = rng(8); const recs = [];
    for (let i = 0; i < 300; i++) { const f = { formDiff: (rnd() - 0.5) * 4 }; const po = pm.predictOutcomeV2(f, { ...W0, sensitivity: 0.4 }); const hg = poisson(rnd, po.homeLambda), ag = poisson(rnd, po.awayLambda); recs.push({ features: f, actualWinner: hg > ag ? "home" : hg < ag ? "away" : "draw" }); }
    const fit = (pull) => pm.fitWeightsGradientDescent(recs, W0, { iterations: 15, ...(pull === undefined ? {} : { pull }) });
    const plain = fit(undefined);
    // 強さ 0・負・数でない強さ・アンカーの関数が無い、は「渡していない」のと同じ(従来の式そのもの)
    for (const pull of [{ strength: 0, anchorOf: () => 0 }, { strength: -1, anchorOf: () => 0 }, { strength: NaN, anchorOf: () => 0 }, { strength: Infinity, anchorOf: () => 0 }, { strength: 5 }, null]) {
      assert.deepStrictEqual(fit(pull), plain, "渡していないのと同じになっていない: " + JSON.stringify(pull));
    }
    const anchorOf = (k) => W0[k];
    const dist = (w) => Math.sqrt(pm.LEARNABLE_KEYS.reduce((a, k) => a + Math.pow((w[k] || 0) - (W0[k] || 0), 2), 0));
    const pulled = fit({ strength: 5, anchorOf });
    assert.ok(Math.abs(pulled.sensitivity - W0.sensitivity) < Math.abs(plain.sensitivity - W0.sensitivity), `${pulled.sensitivity} / ${plain.sensitivity}`);
    // 強さを桁違いに大きくしても、アンカーの近くにとどまる(振動して可動範囲の端まで飛ばない)。強いほど近い
    let prev = dist(plain);
    for (const strength of [0.05, 1, 12.5, 50, 1000, 1e9]) {
      const f = fit({ strength, anchorOf });
      assert.ok(pm.isSaneWeights(f), "強さ " + strength + " で壊れた");
      assert.ok(dist(f) <= prev + 1e-12, `強さ ${strength} で、弱いときより遠くへ動いた: ${dist(f)} > ${prev}`);
      prev = dist(f);
    }
    assert.ok(prev < 1e-6, "とても強くしてもアンカーから離れている: " + prev);
    // 記録に材料の無い重み(勾配が厳密に 0)は、アンカーの上にあるなら1ビットも動かない。アンカーが別の所にあれば、そちらへ寄る
    for (const f of [pulled, fit({ strength: 0.05, anchorOf }), fit({ strength: 50, anchorOf })]) {
      for (const k of ["clubEloSensitivity", "xgSensitivity", "injurySensitivity"]) assert.strictEqual(f[k], W0[k], k + " が流れている: " + f[k]);
    }
    const toward = fit({ strength: 1, anchorOf: (k) => (k === "clubEloSensitivity" ? 0.3 : W0[k]) });
    assert.ok(toward.clubEloSensitivity > 0.2 && toward.clubEloSensitivity < 0.3, "アンカーのほうへ寄っていない: " + toward.clubEloSensitivity);
    // アンカーが数でないキーは引かない(そのキーだけ従来の更新。全体は壊れない)
    const partial = fit({ strength: 5, anchorOf: (k) => (k === "sensitivity" ? W0.sensitivity : NaN) });
    assert.ok(pm.isSaneWeights(partial) && Math.abs(partial.sensitivity - W0.sensitivity) < Math.abs(plain.sensitivity - W0.sensitivity));
    assert.ok(Math.abs(partial.homeBase - W0.homeBase) > 1e-6, "引いていないキーが動いていない(この検査が空振りしている)");
  });

  console.log("■ B. 学習の部品");
  await t("B1 速い計算(4マスだけを動かす式)は、元の関数(81マスを全部計算する)と同じ値になる(乱数 3,000試合 × ρ 8通り)", () => {
    const rnd = rng(5); const prepared = [];
    for (let i = 0; i < 3000; i++) prepared.push({ features: { formDiff: (rnd() - 0.5) * 8, venueDiff: (rnd() - 0.5) * 3 }, actualWinner: ["home", "draw", "away"][i % 3], leagueId: 39 });
    // ふつうの強さの重みと、期待得点が大きくなる重み(4マスのどれかが負になり、元の関数に任せる場合を必ず通す)の両方で確かめる
    let maxErr = 0, clampedCases = 0, plainCases = 0;
    for (const weights of [W, { ...W, homeBase: 2.4, awayBase: 2.1, sensitivity: 0.5 }]) {
      const rows = dl.compactRows(prepared, weights); const pre = dl.prepare(rows);
      for (let i = 0; i < rows.n; i++) {
        for (const rho of [-0.3, -0.15, -0.05, 0, 0.05, 0.0974, 0.2, 0.35]) {
          const ex = pm.computeMatchProbabilitiesRaw(rows.lamH[i], rows.lamA[i], undefined, rho);
          const want = rows.out[i] === 0 ? ex.homeWin : rows.out[i] === 1 ? ex.draw : ex.awayWin;
          maxErr = Math.max(maxErr, Math.abs(dl.pActualAt(rows, pre, i, rho) - want), Math.abs(dl.pDrawAt(rows, pre, i, rho) - ex.draw));
          if (1 - rows.lamH[i] * rows.lamA[i] * rho < 0 || 1 + rows.lamH[i] * rho < 0 || 1 + rows.lamA[i] * rho < 0) clampedCases++; else plainCases++;
        }
      }
    }
    assert.ok(maxErr < 1e-12, "最大の差: " + maxErr);
    assert.ok(clampedCases > 100, "マスの確率が負になる場合(元の関数に任せる場合)が試されていない: " + clampedCases);
    assert.ok(plainCases > 20000, "速い式を通る場合が少ない: " + plainCases);
    // 小さな形にするとき: 結果の無い行・特徴量の無い行は使わない。期待得点は予想と同じ値
    const c = dl.compactRows([{ features: { formDiff: 1 }, actualWinner: "home", leagueId: "39" }, { features: { formDiff: 1 }, actualWinner: null, leagueId: 39 }, { actualWinner: "draw" }, null, { features: {}, actualWinner: "away", leagueId: "x" }], W);
    assert.deepStrictEqual(Array.from(c.ok), [1, 0, 0, 0, 1]); assert.deepStrictEqual(Array.from(c.league), [39, 0, 0, 0, 0]);
    const po = pm.predictOutcomeV2({ formDiff: 1 }, W); assert.strictEqual(c.lamH[0], po.homeLambda); assert.strictEqual(c.lamA[0], po.awayLambda);
    for (const b of [0.03, 0.15, 0.4]) assert.strictEqual(["home", "draw", "away"][dl.pickAt(c, 0, b)], pm.predictOutcomeV2({ formDiff: 1 }, { ...W, drawBand: b }).predictedWinner);
  });
  const CORPUS_FX = makeCorpus(1400, LEAGUES, EFFECT, 11, WB);
  const CORPUS_NO = makeCorpus(1400, LEAGUES, () => 0, 11, WB);
  await t("B2 群の分け方: 「実際の引き分け − 予想の引き分け」の小さい順に3等分。試合の少ない大会は対象外。ずれは、引き分けの多い群でマイナス・少ない群でプラス", () => {
    const rows = dl.compactRows(CORPUS_FX, WB); const pre = dl.prepare(rows);
    const fit = dl.fitOnRange(rows, pre, rows.n, 0, 0.03, dl.optionsOf());
    assert.strictEqual(Object.keys(fit.groups).length, 30);
    for (const g of [0, 1, 2]) assert.strictEqual(Object.values(fit.groups).filter((x) => x === g).length, 10);
    let right = 0; for (const [id, g] of Object.entries(fit.groups)) { const r = EFFECT(Number(id)); if (g === (r < 0 ? 2 : r > 0 ? 0 : 1)) right++; }
    assert.ok(right >= 26, "群が本当の分かれ方と合っていない: " + right + "/30");
    assert.ok(fit.rhoOffset[0] > 0.08 && fit.rhoOffset[2] < -0.08 && Math.abs(fit.rhoOffset[1]) < 0.06, JSON.stringify(fit.rhoOffset));
    assert.ok(fit.stats[0].drawActualPct < fit.stats[1].drawActualPct && fit.stats[1].drawActualPct < fit.stats[2].drawActualPct, JSON.stringify(fit.stats.map((s) => s.drawActualPct)));
    assert.strictEqual(fit.stats[2].labelJa, "引き分けが予想より多い大会");
    assert.ok(fit.rhoOffset.every((x) => Math.abs(x) <= 0.15 + 1e-9 && Math.abs(Math.round(x / 0.005) * 0.005 - x) < 1e-9), "ずれが格子(0.005刻み・±0.15)に乗っていない");
    // 学習の範囲に 300試合ない大会は対象外(その範囲の中だけで数える)
    const small = dl.fitOnRange(rows, pre, 30 * 299, 0, 0.03, dl.optionsOf());
    assert.strictEqual(small, null, "どの大会も299試合なのに群を作っている");
    const some = dl.fitOnRange(rows, pre, 30 * 300, 0, 0.03, dl.optionsOf());
    assert.strictEqual(Object.keys(some.groups).length, 30);
    // 大会が2つしか無ければ群を作らない
    const two = dl.compactRows(makeCorpus(800, [1, 2], () => 0, 4, WB), WB);
    assert.strictEqual(dl.fitOnRange(two, dl.prepare(two), two.n, 0, 0.03, dl.optionsOf()), null);
  });
  await t("B3 学習の範囲の外を見ない: 範囲より後ろの試合の結果を書き換えても、決まる群・ずれ・帯は変わらない", () => {
    const rows = dl.compactRows(CORPUS_FX, WB); const pre = dl.prepare(rows);
    const end = Math.floor(rows.n * 0.6);
    const a = dl.fitOnRange(rows, pre, end, 0, 0.03, dl.optionsOf());
    const flipped = CORPUS_FX.map((r, i) => (i >= end ? { ...r, actualWinner: "draw" } : r));
    const rows2 = dl.compactRows(flipped, WB);
    const b = dl.fitOnRange(rows2, dl.prepare(rows2), end, 0, 0.03, dl.optionsOf());
    assert.deepStrictEqual({ g: b.groups, r: b.rhoOffset, band: b.band }, { g: a.groups, r: a.rhoOffset, band: a.band });
    const c = dl.fitOnRange(rows2, dl.prepare(rows2), rows2.n, 0, 0.03, dl.optionsOf());
    assert.notDeepStrictEqual(c.rhoOffset, a.rhoOffset, "この検査が空振りしている(全件でも同じ結果)");
  });
  await t("B4 引き分け帯: 的中がいちばん多い帯を選ぶが、全体の帯より +0.4pt 以上良く、引き分けの予想が0件にならないときだけ変える", () => {
    // 全体の帯が 0.15 で悪い(引き分けを予想しすぎ)→ 群ごとの帯は小さい値になる
    const rows = dl.compactRows(CORPUS_NO, WB); const pre = dl.prepare(rows);
    const bad = dl.fitOnRange(rows, pre, rows.n, 0, 0.15, dl.optionsOf());
    assert.ok(bad.band.every((b) => b < 0.15), JSON.stringify(bad.band));
    // 全体の帯がすでに良い(0.03)→ 変えない
    const good = dl.fitOnRange(rows, pre, rows.n, 0, 0.03, dl.optionsOf());
    assert.deepStrictEqual(good.band, [0.03, 0.03, 0.03]);
    // 候補に無い全体の帯(例: 0.045)でも、その帯を基準に比べる
    const odd = dl.fitOnRange(rows, pre, rows.n, 0, 0.045, dl.optionsOf());
    assert.ok(odd.band.every((b) => b === 0.045 || dl.DEFAULTS.bandCandidates.includes(b)));
  });

  console.log("■ C. 関門(前向きの交差検証)");
  let STEP_FX = null;
  await t("C1 大会ごとの差が本当にあるとき: ρ のずれが通る(LogLoss の改善・z≥1.64・ほぼ全部の時期で改善)。表ができ、理由の文が1文ずつ読める", () => {
    const rows = dl.compactRows(CORPUS_FX, WB);
    STEP_FX = dl.fitDrawByLeague(rows, { baseRho: 0, baseBand: 0.03, prevTable: null, nowIso: "2026-12-08T00:00:00.000Z" });
    const s = STEP_FX;
    assert.strictEqual(s.ran, true); assert.strictEqual(s.change, "start");
    assert.strictEqual(s.cv.rho.passed, true, JSON.stringify(s.cv.rho)); assert.ok(s.cv.rho.gain >= 0.0003 && s.cv.rho.z >= 1.64 && s.cv.rho.n >= 1000);
    assert.ok(s.cv.rho.positiveFolds >= Math.max(1, s.cv.rho.foldsWithCandidate - 1) && s.cv.rho.foldsWithCandidate >= 2);
    assert.ok(s.cv.rho.candLogLoss < s.cv.rho.baseLogLoss);
    assert.strictEqual(s.cv.band.passed, false, "全体の帯がすでに良いのに、帯が通っている");
    assert.ok(pm.isValidDrawTable(s.table)); assert.strictEqual(s.table.band, null); assert.strictEqual(s.table.fittedAt, "2026-12-08T00:00:00.000Z");
    assert.ok(s.table.rhoOffset[0] > 0 && s.table.rhoOffset[2] < 0);
    assert.deepStrictEqual(s.fittedTable.rhoOffset, s.table.rhoOffset);
    assert.strictEqual(s.groups.length, 3); assert.ok(s.groups.every((g) => g.leagues.length === 10 && g.rhoOffsetUsed === s.table.rhoOffset[g.group] && g.bandUsed === 0.03));
    const sentences = s.reasonJa.split("。").filter(Boolean);
    assert.ok(sentences.length >= 4 && /^過去試合42000件で/.test(sentences[0]) && /群ごとの ρ のずれは、検証\d+件で LogLoss を/.test(s.reasonJa) && /採用しました$/.test(sentences[sentences.length - 1]), s.reasonJa);
    assert.ok(!("gainRaw" in s.cv.rho) && !("gainPtRaw" in s.cv.band));
    const sum = dl.summarize(s);
    assert.deepStrictEqual([sum.ran, sum.change, sum.adopted], [true, "start", true]); assert.deepStrictEqual(sum.rhoOffset, s.table.rhoOffset); assert.ok(!("table" in sum) && !("fittedTable" in sum));
  });
  await t("C1b 改善の下限: 差が偶然でなくても(z≥1.64・ほぼ全部の時期で改善)、束ねた改善が下限に届かなければ ρ のずれは通らない。下限は設定で変えられ、理由の文にその値が出る", () => {
    const rows = dl.compactRows(CORPUS_FX, WB);
    assert.strictEqual(STEP_FX.cv.rho.minGain, 0.0003, "既定の下限が 0.0003 でない");
    const bar = STEP_FX.cv.rho.gain + 0.01; // いまの改善より上に下限を置く(ほかの条件は、C1 と同じく満たしたまま)
    const s = dl.fitDrawByLeague(rows, { baseRho: 0, baseBand: 0.03, prevTable: null, opts: { minGain: bar } });
    assert.strictEqual(s.cv.rho.gain, STEP_FX.cv.rho.gain); assert.ok(s.cv.rho.z >= 1.64 && s.cv.rho.positiveFolds >= Math.max(1, s.cv.rho.foldsWithCandidate - 1));
    assert.strictEqual(s.cv.rho.minGain, bar); assert.strictEqual(s.cv.rho.passed, false, "下限に届かない改善が通っている");
    assert.strictEqual(s.change, "none"); assert.strictEqual(s.table, null);
    assert.ok(s.reasonJa.includes(`採用の条件(改善${bar}以上・z 1.64以上・ほぼ全部の時期で改善)を満たしませんでした`) && /引き分けの調整は入れていません。$/.test(s.reasonJa), s.reasonJa);
    // 既定の下限(0.0003)を名指しで渡しても、C1 と同じ結果(通る)
    const exact = dl.fitDrawByLeague(rows, { baseRho: 0, baseBand: 0.03, prevTable: null, opts: { minGain: 0.0003 } });
    assert.strictEqual(exact.cv.rho.passed, true); assert.deepStrictEqual(exact.table.rhoOffset, STEP_FX.table.rhoOffset);
    // 偶然と区別できる水準(z)に届かなければ、改善が下限より大きくても通らない(z の下限を、いまの値より上に置く)
    const zbar = dl.fitDrawByLeague(rows, { baseRho: 0, baseBand: 0.03, prevTable: null, opts: { minZ: STEP_FX.cv.rho.z + 5 } });
    assert.ok(zbar.cv.rho.gain >= 0.0003, "前提: 改善は下限より大きい"); assert.strictEqual(zbar.cv.rho.passed, false, "z が足りないのに通っている");
    assert.strictEqual(zbar.change, "none"); assert.strictEqual(zbar.table, null);
    // すでに採用している表は、改善がプラスのあいだは続ける(下限は「始める」ときの条件。C3 と同じ決まり)
    const keep = dl.fitDrawByLeague(rows, { baseRho: 0, baseBand: 0.03, prevTable: STEP_FX.table, opts: { minGain: bar } });
    assert.ok(keep.change === "keep" || keep.change === "update", "採用済みの表を、下限だけを理由に外している: " + keep.change);
    assert.ok(pm.isValidDrawTable(keep.table));
  });
  await t("C1c 引き分け帯の関門: 全体の帯が悪いときは、群ごとの帯が通る(的中率 +0.4pt 以上・z≥1.64・ほぼ全部の時期で改善)。表に帯が入り、予想の帯に効く。下限に届かなければ、帯は入れない", () => {
    const rows = dl.compactRows(CORPUS_FX, WB);
    // 全体の帯 0.25 は広すぎる(引き分けの予想が多すぎる)データ。群ごとに選び直すと的中率が上がる
    const s = dl.fitDrawByLeague(rows, { baseRho: 0, baseBand: 0.25, prevTable: null, nowIso: "2026-12-08T00:00:00.000Z" });
    assert.strictEqual(s.cv.band.passed, true, JSON.stringify(s.cv.band));
    assert.ok(s.cv.band.gainPt >= 0.4 && s.cv.band.z >= 1.64 && s.cv.band.positiveFolds >= Math.max(1, s.cv.band.foldsWithCandidate - 1) && s.cv.band.accCandPct > s.cv.band.accBasePct);
    assert.ok(pm.isValidDrawTable(s.table) && Array.isArray(s.table.band) && s.table.band.length === 3, JSON.stringify(s.table));
    assert.ok(s.table.band.every((b) => [0.03, 0.06, 0.10, 0.15, 0.20, 0.25].includes(b) && b < 0.25), "選んだ帯が候補の外・または元の帯のまま: " + JSON.stringify(s.table.band));
    assert.ok(/群ごとの引き分け帯は、検証\d+件で的中率を[\d.]+pt改善しました/.test(s.reasonJa) && /採用しました。$/.test(s.reasonJa), s.reasonJa);
    // 表の帯が、その大会の予想の帯に効く(表に無い大会は全体の帯のまま)
    const w = { ...WB, drawBand: 0.25, drawByLeague: s.table };
    const lid = Number(Object.keys(s.table.groups)[0]);
    assert.strictEqual(pm.drawBandFor(w, lid), s.table.band[s.table.groups[String(lid)]]); assert.strictEqual(pm.drawBandFor(w, 999999), 0.25);
    assert.strictEqual(pm.effectiveWeightsFor(w, lid).drawBand, s.table.band[s.table.groups[String(lid)]]);
    // 検証での的中率の改善が、関門の下限に届かないなら、帯は入れない(ρ のずれだけの表になる)。
    //   候補を選ぶときの下限は今までどおり(0.4pt)にして、関門の下限だけを上げる = 候補は選ばれ、検証の改善も偶然ではないが、関門の側が断る
    const strict = dl.fitDrawByLeague(rows, { baseRho: 0, baseBand: 0.25, prevTable: null, opts: { bandMinGainPt: 50, bandSelectMinGainPt: 0.4 } });
    assert.ok(strict.cv.band.foldsWithCandidate >= 2 && strict.cv.band.gainPt === s.cv.band.gainPt && strict.cv.band.z >= 1.64, "前提: 候補は選ばれ、検証の改善は C1c の前半と同じ");
    assert.strictEqual(strict.cv.band.passed, false, "下限に届かない改善が通っている"); assert.strictEqual(strict.cv.band.minGainPt, 50);
    assert.ok(pm.isValidDrawTable(strict.table) && strict.table.band === null, "下限に届かない帯が表に入っている");
    assert.deepStrictEqual(strict.table.rhoOffset, s.table.rhoOffset);
    assert.ok(strict.reasonJa.includes("採用の条件(+50pt以上・z 1.64以上・ほぼ全部の時期で改善)を満たしませんでした"), strict.reasonJa);
    // 候補を選ぶときの下限を渡さなければ、関門の下限と同じ値で選ぶ(これまでと同じ動き = 50pt も良くなる帯は無いので、候補なし)
    const both = dl.fitDrawByLeague(rows, { baseRho: 0, baseBand: 0.25, prevTable: null, opts: { bandMinGainPt: 50 } });
    assert.strictEqual(both.cv.band.foldsWithCandidate, 0); assert.strictEqual(both.cv.band.passed, false);
  });
  await t("C2 大会ごとの差が無いとき: ρ のずれは通らない(表を作らない)。理由に、満たさなかった条件が出る", () => {
    const rows = dl.compactRows(CORPUS_NO, WB);
    const s = dl.fitDrawByLeague(rows, { baseRho: 0, baseBand: 0.03, prevTable: null });
    assert.strictEqual(s.cv.rho.passed, false, JSON.stringify(s.cv.rho)); assert.strictEqual(s.cv.band.passed, false);
    assert.strictEqual(s.change, "none"); assert.strictEqual(s.table, null);
    assert.ok(/採用の条件\(改善0\.0003以上・z 1\.64以上・ほぼ全部の時期で改善\)を満たしませんでした/.test(s.reasonJa) && /引き分けの調整は入れていません。$/.test(s.reasonJa), s.reasonJa);
    // 種を変えて何度か試しても、差の無いデータでは通らない
    let passed = 0;
    for (const seed of [21, 22, 23, 24, 25, 26]) { const r = dl.compactRows(makeCorpus(700, LEAGUES, () => 0, seed, WB), WB); if (dl.fitDrawByLeague(r, { baseRho: 0, baseBand: 0.03 }).cv.rho.passed) passed++; }
    assert.ok(passed <= 1, "差の無いデータで通りすぎ: " + passed + "/6");
    // 調整の対象にできる大会が3つに満たないとき: 表を作らず、理由を出す(記録に内部用の値を残さない)。すでに表があれば外す
    const two = dl.compactRows(makeCorpus(1500, LEAGUES.slice(0, 2), () => 0, 31, WB), WB);
    const sFew = dl.fitDrawByLeague(two, { baseRho: 0, baseBand: 0.03, prevTable: null });
    assert.strictEqual(sFew.ran, true); assert.strictEqual(sFew.table, null); assert.strictEqual(sFew.change, "none"); assert.deepStrictEqual(sFew.groups, []);
    assert.ok(/3つに満たないため、引き分けの調整は入れていません。$/.test(sFew.reasonJa), sFew.reasonJa);
    assert.ok(!("gainRaw" in sFew.cv.rho) && !("gainPtRaw" in sFew.cv.band), "記録に内部用の値が残っている");
    assert.strictEqual(dl.fitDrawByLeague(two, { baseRho: 0, baseBand: 0.03, prevTable: STEP_FX.table }).change, "remove");
  });
  await t("C3 すでに採用している表: 束ねた改善がプラスのあいだは続ける(ほぼ同じ値なら保存し直さない)。マイナスになったらやめる", () => {
    const rowsFx = dl.compactRows(CORPUS_FX, WB);
    const keep = dl.fitDrawByLeague(rowsFx, { baseRho: 0, baseBand: 0.03, prevTable: STEP_FX.table });
    assert.strictEqual(keep.change, "keep"); assert.strictEqual(keep.table, STEP_FX.table, "いまの表をそのまま返していない"); assert.ok(/いまの値のまま続けます。$/.test(keep.reasonJa));
    const shifted = { ...STEP_FX.table, rhoOffset: STEP_FX.table.rhoOffset.map((x, i) => (i === 0 ? x - 0.03 : x)) };
    const upd = dl.fitDrawByLeague(rowsFx, { baseRho: 0, baseBand: 0.03, prevTable: shifted });
    assert.strictEqual(upd.change, "update"); assert.deepStrictEqual(upd.table.rhoOffset, STEP_FX.table.rhoOffset); assert.ok(/値を更新しました\)。$/.test(upd.reasonJa));
    // 差が無くなったデータでは、採用していた表をやめる
    const rowsNo = dl.compactRows(CORPUS_NO, WB);
    const stop = dl.fitDrawByLeague(rowsNo, { baseRho: 0, baseBand: 0.03, prevTable: STEP_FX.table });
    assert.strictEqual(stop.change, "remove"); assert.strictEqual(stop.table, null); assert.ok(/やめました。$/.test(stop.reasonJa));
    // 表の比べ方
    assert.strictEqual(dl.sameTable(STEP_FX.table, { ...STEP_FX.table, fittedAt: "別の日" }, 0.005), true);
    assert.strictEqual(dl.sameTable(STEP_FX.table, { ...STEP_FX.table, rhoOffset: STEP_FX.table.rhoOffset.map((x) => x + 0.004) }, 0.005), true);
    assert.strictEqual(dl.sameTable(STEP_FX.table, { ...STEP_FX.table, rhoOffset: STEP_FX.table.rhoOffset.map((x) => x + 0.005) }, 0.005), false);
    assert.strictEqual(dl.sameTable(STEP_FX.table, { ...STEP_FX.table, band: [0.03, 0.03, 0.1] }, 0.005), false);
    const g2 = { ...STEP_FX.table.groups }; const firstId = Object.keys(g2)[0]; g2[firstId] = (g2[firstId] + 1) % 3;
    assert.strictEqual(dl.sameTable(STEP_FX.table, { ...STEP_FX.table, groups: g2 }, 0.005), false);
    assert.strictEqual(dl.sameTable(null, null, 0.005), true); assert.strictEqual(dl.sameTable(null, STEP_FX.table, 0.005), false);
  });
  await t("C4 自社予想の記録での確認: 表を入れると自社記録で悪化するなら採用しない。記録が少なければ確認はしない(その旨を書く)", () => {
    const rowsFx = dl.compactRows(CORPUS_FX, WB);
    // 自社記録: 過去試合と同じ分かれ方(引き分けが多い大会は多い)→ 悪化しない
    const own = makeCorpus(40, LEAGUES, EFFECT, 77, WB);
    const ok = dl.fitDrawByLeague(rowsFx, { baseRho: 0, baseBand: 0.03, prevTable: null, guardRecords: own, guardWeights: WB });
    assert.strictEqual(ok.guard.checked, true); assert.strictEqual(ok.guard.ok, true, JSON.stringify(ok.guard)); assert.strictEqual(ok.change, "start"); assert.ok(/悪化していません/.test(ok.reasonJa));
    // 自社記録: 分かれ方が逆(過去試合で引き分けが多かった大会で、引き分けが少ない)→ 悪化する → 採用しない
    const opposite = makeCorpus(40, LEAGUES, (lid) => -EFFECT(lid) * 2.2, 78, WB);
    const ng = dl.fitDrawByLeague(rowsFx, { baseRho: 0, baseBand: 0.03, prevTable: null, guardRecords: opposite, guardWeights: WB });
    assert.strictEqual(ng.guard.ok, false, JSON.stringify(ng.guard)); assert.strictEqual(ng.change, "none"); assert.strictEqual(ng.table, null);
    assert.ok(/自社予想の記録\d+件では悪化しました/.test(ng.reasonJa) && /入れていません。$/.test(ng.reasonJa), ng.reasonJa);
    assert.ok(pm.isValidDrawTable(ng.fittedTable), "関門に関わらない今夜の表(挑戦者用)は残る");
    const few = dl.fitDrawByLeague(rowsFx, { baseRho: 0, baseBand: 0.03, prevTable: null, guardRecords: own.slice(0, 60), guardWeights: WB });
    assert.strictEqual(few.guard.checked, false); assert.strictEqual(few.change, "start"); assert.ok(/確認に必要な100件に達していない/.test(few.reasonJa));
    // 設定で止める
    process.env.DRAW_BY_LEAGUE = "0";
    try { const off = dl.fitDrawByLeague(rowsFx, { baseRho: 0, baseBand: 0.03, prevTable: STEP_FX.table }); assert.strictEqual(off.ran, false); assert.strictEqual(off.table, STEP_FX.table); assert.strictEqual(off.change, "keep"); }
    finally { delete process.env.DRAW_BY_LEAGUE; }
  });

  console.log("■ D. 過去試合の調整(tuneModelOnHistory)への組み込み");
  // v102 の検証と同じ作りの合成試合(総当たり)。4リーグ × 12チーム × 9シーズン
  function synthMatches(o) {
    const rnd = rng(o.seed || 1); const matches = []; let id = 1; const nT = o.teams || 12;
    for (let l = 0; l < o.leagueIds.length; l++) {
      const leagueId = o.leagueIds[l];
      const teams = Array.from({ length: nT }, (_, i) => ({ id: (l + 1) * 100 + i + 1, att: (rnd() - 0.5) * 0.9, def: (rnd() - 0.5) * 0.9 * 0.75 }));
      for (let s = 0; s < o.seasons; s++) {
        const year = 2017 + s; let day = 0;
        for (let round = 0; round < (nT - 1) * 2; round++) {
          const order = teams.slice();
          for (let k = 0; k < round % (nT - 1); k++) order.splice(1, 0, order.pop());
          for (let i = 0; i < nT / 2; i++) {
            let h = order[i], a = order[nT - 1 - i];
            if (round >= nT - 1) { const tmp = h; h = a; a = tmp; }
            const lh = Math.exp(0.3 + h.att - a.def), la = Math.exp(0.05 + a.att - h.def);
            const d = new Date(Date.UTC(year, 7, 10, 12 + (i % 6)) + (day + (i % 3)) * 86400000);
            const [hg, ag] = o.rhoOf ? sampleScore(rnd, Math.min(4, lh), Math.min(4, la), o.rhoOf(leagueId)) : [poisson(rnd, lh), poisson(rnd, la)];
            matches.push({ id: id++, date: d.toISOString(), leagueId, season: year, homeId: h.id, awayId: a.id, homeName: "H" + h.id, awayName: "A" + a.id, hg, ag });
          }
          day += 7;
        }
      }
    }
    matches.sort((x, y) => new Date(x.date) - new Date(y.date) || x.id - y.id);
    return matches;
  }
  const CORE = [39, 140, 78, 135];
  const ROWS = hb.buildTrainingRows(synthMatches({ leagueIds: CORE, seasons: 9, seed: 41 }));
  async function tuneWith(rows, base, opts) {
    const mock = createMockRedis();
    const runAt = new Date(Date.parse(rows[rows.length - 1].date) + 86400000);
    await hb.saveDataset({ upstashEnabled: true, ...mock }, rows, { builtAt: runAt.toISOString(), leagues: hb.DEFAULT_BACKFILL_LEAGUES.filter((l) => !l.verify).map((l) => l.id) });
    await mock.upstashSetJSON(hb.LEAGUE_CHECK_KEY, { byId: Object.fromEntries([...hb.VERIFY_LEAGUE_IDS].map((id) => [id, { ok: false, reasonJa: "テスト用", checkedAt: runAt.toISOString(), specVersion: 1 }])) });
    await mock.upstashSetJSON("learn:weights", base);
    const out = await mt.tuneModelOnHistory({ upstashEnabled: true, ...mock, callApiFootball: async () => ({ response: [] }), heartbeat: async () => {} }, base, runAt, { dateKey: "2026-12-08", ...(opts || {}) });
    return { out, mock, runAt, weightsAfter: mock.getJSON("learn:weights"), log: (mock.store.get(mt.TUNING_LOG_KEY) || []).map((x) => JSON.parse(x)) };
  }
  let RUN1 = null;
  await t("D1 交差検証をした回は、引き分けの調整も学ぶ(結果は記録と戻り値に残る)。挑戦者に渡す「関門に関わらない重み」も返る", async () => {
    // 全体の帯が 0.15(引き分けを予想しすぎ)の重みから始める → 群ごとの帯が通るはず
    RUN1 = await tuneWith(ROWS, { ...W0, version: 33, updatedAt: "2026-10-15T00:00:00.000Z" }, { guardRecords: [] });
    const o = RUN1.out;
    assert.strictEqual(o.ran, true, o.reasonJa); assert.strictEqual(o.gateMode, "cv");
    const d = o.drawByLeague;
    assert.ok(d && d.ran === true, "引き分けの調整の結果が無い: " + JSON.stringify(d));
    assert.ok(d.cv && d.cv.rho && d.cv.band && Number.isFinite(d.cv.rho.n) && d.cv.rho.n > 1000);
    assert.ok(Array.isArray(d.groups) && d.groups.length === 3 && d.groups.reduce((n, g) => n + g.leagues.length, 0) === 4, JSON.stringify(d.groups));
    assert.ok(typeof d.reasonJa === "string" && /前向きの交差検証/.test(d.reasonJa));
    assert.ok(["start", "none"].includes(d.change), d.change);
    assert.deepStrictEqual(RUN1.log[0].drawByLeague, d, "調整の履歴に残っていない");
    // 挑戦者に渡す重み: 学習したキーの値だけ(小さい)。検定を通った回は全件で学習し直したもの、通らなかった回は最後の時期の検証に使ったもの
    assert.ok(o.ungated && Array.isArray(o.ungated.keys) && o.ungated.keys.length > 3 && ["full", "last_fold"].includes(o.ungated.source), JSON.stringify(o.ungated).slice(0, 200));
    assert.strictEqual(o.ungated.source, o.cv.passed ? "full" : "last_fold");
    assert.ok(Object.keys(o.ungated.weights).every((k) => o.ungated.keys.includes(k) && Number.isFinite(o.ungated.weights[k])));
    assert.ok(JSON.stringify(o.ungated).length < 1500, "挑戦者に渡す重みが大きすぎる");
    assert.ok(o.drawFittedTable === null || pm.isValidDrawTable(o.drawFittedTable), "今夜の表(挑戦者用)の形が崩れている");
  });
  await t("D2 保存: 引き分けの表が変わる回は、重みの採否に関わらず保存する(版が1つ進む)。変わらない回は保存し直さない。やめる回は表を外す", async () => {
    const d = RUN1.out.drawByLeague;
    if (d.change === "start") {
      assert.strictEqual(d.saved, true); assert.ok(pm.isValidDrawTable(RUN1.weightsAfter.drawByLeague), "重みに表が入っていない");
      assert.deepStrictEqual(RUN1.weightsAfter.drawByLeague.rhoOffset, d.rhoOffset); assert.deepStrictEqual(RUN1.weightsAfter.drawByLeague.band, d.band);
      assert.strictEqual(RUN1.weightsAfter.version, 34, "版が進んでいない");
    } else {
      assert.strictEqual(RUN1.weightsAfter.drawByLeague, undefined);
    }
    // いまの重み(表つき・表なしどちらでも)でもう一度まわす → 表が同じなら保存し直さない
    const again = await tuneWith(ROWS, RUN1.weightsAfter, { guardRecords: [] });
    const d2 = again.out.drawByLeague;
    assert.ok(["keep", "none", "update"].includes(d2.change), d2.change);
    if (d2.change === "keep" || d2.change === "none") {
      assert.ok(d2.saved === null || d2.saved === undefined, "変わらない回に保存している: " + d2.saved);
      if (!again.out.adopted) assert.strictEqual(again.weightsAfter.version, RUN1.weightsAfter.version, "何も変わらない回に版が進んでいる");
      assert.deepStrictEqual(again.weightsAfter.drawByLeague, RUN1.weightsAfter.drawByLeague);
    }
    // 設定で止めた回・壊れた表を抱えた重み: 落ちない・いまの値を変えない
    process.env.DRAW_BY_LEAGUE = "0";
    try {
      const off = await tuneWith(ROWS, RUN1.weightsAfter, { guardRecords: [] });
      assert.strictEqual(off.out.drawByLeague.ran, false); assert.deepStrictEqual(off.weightsAfter.drawByLeague, RUN1.weightsAfter.drawByLeague);
    } finally { delete process.env.DRAW_BY_LEAGUE; }
    // 従来の関門(CORPUS_GATE_MODE=legacy)では、引き分けの調整は学ばない(いまの値のまま)
    process.env.CORPUS_GATE_MODE = "legacy";
    try {
      const legacy = await tuneWith(ROWS, RUN1.weightsAfter, { guardRecords: [] });
      assert.ok(legacy.out.drawByLeague === null || legacy.out.drawByLeague.ran !== true, "従来の関門で引き分けの調整を学んでいる");
      assert.strictEqual(legacy.out.ungated, null);
    } finally { delete process.env.CORPUS_GATE_MODE; }
  });
  await t("D3 交差検証の部品(corpusCvGateStep): 採用するならその候補、しないなら現行の重みで期待得点を出して引き分けの調整を学ぶ。エラーでも重みの判定は続く", () => {
    const src = fs.readFileSync(path.join(S, "learning", "modelTuning.js"), "utf8");
    // v106.1: 本体は corpusCvGateStepGen(途中で止められる計算)になった。corpusCvGateStep は、それを最後まで走らせるだけの薄い関数
    const i0 = src.indexOf("function* corpusCvGateStepGen(a) {"), i1 = src.indexOf("\n}\n", i0);
    assert.ok(i0 > 0, "corpusCvGateStepGen が見つからない");
    assert.ok(/function corpusCvGateStep\(a\) \{\s*return breath\.runSync\(corpusCvGateStepGen\(a\)\);\s*\}/.test(src), "corpusCvGateStep が本体を最後まで走らせる形になっていない");
    const body = src.slice(i0, i1);
    assert.ok(/const wDraw = \{ \.\.\.candidateWeights \};\s*delete wDraw\.drawByLeague;/.test(body), "期待得点を出す重みから表を外していない");
    assert.ok(/drawLeague\.fitDrawByLeagueGen\(drawLeague\.compactRows\(res\.prepared, wDraw\)/.test(body));
    assert.ok(/prevTable: drawLeague\.drawTableOf\(base\)/.test(body) && /guardRecords, guardWeights: wDraw/.test(body));
    assert.ok(/catch \(e\) \{\s*const prevT = drawLeague\.drawTableOf\(base\);/.test(body), "エラーのときに、いまの表を保つ処理が無い");
    assert.ok(/drawStep, ungated,/.test(body));
    // 保存は「表が変わる回」だけ
    assert.ok(/const drawChange = !!\(drawStep && drawStep\.ran === true && \(drawStep\.change === "start" \|\| drawStep\.change === "update" \|\| drawStep\.change === "remove"\)\);/.test(src));
    assert.ok(/if \(drawStep\.table\) merged\.drawByLeague = drawStep\.table; else delete merged\.drawByLeague;/.test(src));
    // 過去試合の評価(従来と同じ測り方の成績)も、その試合の大会の値で測る
    const row = { homeCtx: { formScore: 1 }, awayCtx: { formScore: 0 }, h2h: null, leagueId: 39, actualWinner: "home" };
    const ev0 = mb.evaluate([row], W), ev1 = mb.evaluate([row], { ...W, drawByLeague: TBL });
    assert.ok(ev0.measurable && ev1.measurable && ev0.logLoss !== ev1.logLoss, "過去試合の評価に表が効いていない");
    assert.strictEqual(mb.evaluate([{ ...row, leagueId: 999 }], { ...W, drawByLeague: TBL }).logLoss, mb.evaluate([{ ...row, leagueId: 999 }], W).logLoss);
  });

  console.log("■ E. 予想への組み込み(runDailyLearning)");
  await t("E1 重みに表があると、その大会の試合の予想に「全体の ρ+群のずれ」と群の帯が効く。記録には効かせた値と群だけを残し、表は残さない。表に無い大会は従来どおり", async () => {
    const T0 = Date.now();
    const api = (leagueId, fixtureId) => async (endpoint, params) => {
      if (endpoint === "/teams") return { response: [{ team: { id: 100, name: params.search } }] };
      if (endpoint === "/fixtures" && params.next) return { response: [{ fixture: { id: fixtureId, date: new Date(T0 + 86400e3).toISOString(), status: { short: "NS" } }, teams: { home: { id: 100, name: "Home FC" }, away: { id: 2, name: "Away FC" } }, goals: { home: null, away: null }, league: { id: leagueId, name: "League " + leagueId, country: "England" } }] };
      if (endpoint === "/fixtures" && params.last) { const list = []; for (let i = 0; i < 10; i++) list.push({ fixture: { id: 1000 + i, date: new Date(T0 - (i + 1) * 86400e3).toISOString(), status: { short: "FT" } }, teams: { home: { id: 100 }, away: { id: 2 } }, goals: { home: i % 2, away: (i + 1) % 2 } }); return { response: list }; }
      return { response: [] };
    };
    const stored = { ...W, version: 40, drawByLeague: { ...TBL, band: [0.03, 0.1, 0.3] } };
    const run = async (leagueId, weights) => {
      const mock = createMockRedis(); mock.store.set("learn:weights", JSON.stringify(weights));
      const out = await dj.runDailyLearning({ callApiFootball: api(leagueId, 777000 + leagueId), resolveTeamId: async () => 100, upstashEnabled: true, ...mock, now: () => new Date(T0) });
      assert.strictEqual(out.ok, true, JSON.stringify(out.errors || []).slice(0, 300));
      const rec = mock.getJSON(`learn:ownpred:${777000 + leagueId}`);
      assert.ok(rec, "予想が保存されていない: " + JSON.stringify((out.errors || []).slice(0, 5)));
      return { rec, mock };
    };
    const inTable = await run(39, stored);
    const ws = inTable.rec.weightsSnapshot;
    assert.ok(Math.abs(ws.rho - (0.05 - 0.08)) < 1e-12, "記録の ρ が、その大会の値でない: " + ws.rho);
    assert.strictEqual(ws.drawBand, 0.3); assert.strictEqual(ws.drawGroup, 2);
    assert.ok(!("drawByLeague" in ws), "記録に表が残っている(記録が太る)");
    // 確率は、その大会の ρ で計算した値
    const p = pm.computeMatchProbabilitiesRaw(inTable.rec.homeLambda, inTable.rec.awayLambda, undefined, 0.05 - 0.08);
    assert.ok(Math.abs(inTable.rec.finalProbs.draw - p.draw) < 1e-4, `${inTable.rec.finalProbs.draw} / ${p.draw}`);
    const pGlobal = pm.computeMatchProbabilitiesRaw(inTable.rec.homeLambda, inTable.rec.awayLambda, undefined, 0.05);
    assert.ok(Math.abs(p.draw - pGlobal.draw) > 0.005, "この検査が空振りしている(ρ を変えても引き分けの確率がほぼ同じ)");
    // 勝敗は、その大会の帯で決める(オッズの無い試合)
    assert.strictEqual(inTable.rec.predictedWinner, pm.predictOutcomeV2(inTable.rec.features, ws).predictedWinner);
    // 表に無い大会: 表なしの重みで予想したときと、同じ記録
    const outTable = await run(555, stored);
    const plain = await run(555, { ...W, version: 40 });
    assert.deepStrictEqual(outTable.rec, plain.rec, "表に無い大会の記録が、表の有無で変わっている");
    assert.ok(!("drawByLeague" in outTable.rec.weightsSnapshot) && outTable.rec.weightsSnapshot.rho === 0.05 && outTable.rec.weightsSnapshot.drawGroup === undefined);
    // 保存済みの重み(表つき)は、予想では書き換えない
    assert.deepStrictEqual(inTable.mock.getJSON("learn:weights").drawByLeague, stored.drawByLeague);
  });
  await t("E2 変更履歴: 引き分けの調整を変えた回は「引き分けの調整(リーグ群別)」として、理由のまま表示する", () => {
    const d = pm.describeWeightsHistoryEntry({ date: "2026-12-08", adopted: true, method: "draw_by_league", gate: "cv", oldWeights: {}, newWeights: {}, oldLogLoss: 1.0396, newLogLoss: 1.0385, sampleSize: 33600, note: "過去試合42000件で、…。リーグ群別の引き分けの調整を採用しました。" });
    assert.strictEqual(d.methodLabelJa, "引き分けの調整(リーグ群別)"); assert.deepStrictEqual(d.bullets, ["✓ リーグ群別の引き分けの調整を更新しました"]);
    assert.ok(/採用しました。$/.test(d.reason), d.reason);
    const src = fs.readFileSync(path.join(S, "learning", "dailyJob.js"), "utf8");
    assert.ok(/method: "draw_by_league"/.test(src) && /modelTuning\.drawByLeague\.saved === true/.test(src), "保存した回だけ履歴に残す形になっていない");
    assert.ok(/drawByLeague: modelTuning\.drawByLeague \?\? null,/.test(src), "成長ログに引き分けの調整が無い");
  });

  console.log("■ F. 同梱の直し");
  await t("F1 自社記録での確認: 的中率は「公開している予想」(市場と合成したあとの勝敗)で測る。自前モデル単独の的中率は参考として残す", () => {
    const gate = mt.corpusGateOptions({});
    const rnd = rng(12); const withOdds = [], noOdds = [];
    for (let i = 0; i < 300; i++) {
      const features = { formDiff: (rnd() - 0.5) * 0.6 };
      const actual = rnd() < 0.62 ? "home" : rnd() < 0.5 ? "draw" : "away";
      const base = { features, actualWinner: actual, leagueId: 39 };
      withOdds.push({ ...base, marketImplied: { homePct: 62, drawPct: 22, awayPct: 16 } });
      noOdds.push({ ...base, marketImplied: null });
    }
    const baseW = { ...W0, homeBase: 1.35, awayBase: 1.15, sensitivity: 0.05, marketBlend: 0.8, drawBand: 0.03 };
    // 候補: 確率は同じで、引き分け帯だけが大きい(自前モデル単独の勝敗は「引き分け」が増えて的中が大きく下がる)
    const cand = { ...baseW, drawBand: 0.6 };
    const g1 = mt.ownRecordsGuard(withOdds, baseW, cand, gate);
    assert.strictEqual(g1.checked, true); assert.strictEqual(g1.accuracyBasis, "published");
    assert.ok(g1.modelOnlyAccDeltaPt < -10, "前提: 自前モデル単独の的中率は大きく下がる " + g1.modelOnlyAccDeltaPt);
    assert.strictEqual(g1.accDeltaPt, 0, "公開している予想(市場と合成)は変わらないはず"); assert.strictEqual(g1.ok, true, g1.reasonJa);
    assert.ok(/公開している予想の的中率の変化 \+0pt・自前モデル単独では -\d/.test(g1.reasonJa) && /悪化していません/.test(g1.reasonJa), g1.reasonJa);
    assert.ok(Number.isFinite(g1.publishedAccBasePct) && g1.publishedAccBasePct === g1.publishedAccCandPct);
    // オッズの無い記録では、公開している予想 = 自前モデル単独 → 下がれば採用しない(これまでと同じ)
    const g2 = mt.ownRecordsGuard(noOdds, baseW, cand, gate);
    assert.strictEqual(g2.accDeltaPt, g2.modelOnlyAccDeltaPt); assert.strictEqual(g2.ok, false);
    assert.ok(/悪化しました/.test(g2.reasonJa) && /公開している予想の的中率 −0\.5pt まで/.test(g2.reasonJa), g2.reasonJa);
    // LogLoss が許容を超えて悪くなる候補は、的中率が同じでも採用しない(従来どおり)
    const worse = mt.ownRecordsGuard(withOdds, baseW, { ...baseW, homeBase: 0.6, awayBase: 2.2 }, gate);
    assert.ok(worse.gain < -0.002 && worse.ok === false, JSON.stringify(worse));
    // 件数が足りなければ確認しない(従来どおり)
    const few = mt.ownRecordsGuard(withOdds.slice(0, 99), baseW, cand, gate);
    assert.strictEqual(few.checked, false); assert.strictEqual(few.ok, true);
  });
  await t("F2 関門の文の桁: 改善が下限のすぐ下のとき、「0.001 で、0.001 以上に達していません」と読めない形にする", () => {
    const base = { n: 2000, se: 0.0004, z: 2.5, accDeltaPt: 0.4, foldsWithCandidate: 5, positiveFolds: 4 };
    const d = cvg.decideCvGate({ ...base, gain: 0.00096 }, { minN: 100, minGain: 0.001, minZ: 1.64, accTolPt: 0.5 });
    assert.strictEqual(d.pass, false); assert.ok(/束ねた改善が0\.00096で、意味のある大きさ\(0\.001以上\)に達していません。/.test(d.reasonJa), d.reasonJa);
    const d2 = cvg.decideCvGate({ ...base, gain: 0.000999 }, { minN: 100, minGain: 0.001, minZ: 1.64, accTolPt: 0.5 });
    assert.ok(/束ねた改善が0\.00099で/.test(d2.reasonJa), d2.reasonJa);
    // ふつうの場合は、これまでどおり4桁
    const d3 = cvg.decideCvGate({ ...base, gain: 0.00041 }, { minN: 100, minGain: 0.001, minZ: 1.64, accTolPt: 0.5 });
    assert.ok(/束ねた改善が0\.0004で/.test(d3.reasonJa), d3.reasonJa);
    const d4 = cvg.decideCvGate({ ...base, gain: -0.0026 }, { minN: 100, minGain: 0.001, minZ: 1.64, accTolPt: 0.5 });
    assert.ok(/束ねた改善が-0\.0026で/.test(d4.reasonJa), d4.reasonJa);
  });
  await t("F3 確率の較正の学習: 公式の予想を直前版に差し替えた記録は、直前のオッズで作った確率なので「オッズあり」に入れる", () => {
    const pc = require(path.join(S, "learning", "probCalibration.js"));
    assert.strictEqual(pc.regimeOf({ marketImplied: null }), "noOdds");
    assert.strictEqual(pc.regimeOf({ marketImplied: { homePct: 50, drawPct: 25, awayPct: 25 } }), "odds");
    assert.strictEqual(pc.regimeOf({ marketImplied: null, promoted: { at: "x" }, preKick: { marketImplied: { homePct: 50, drawPct: 25, awayPct: 25 } } }), "odds");
    assert.strictEqual(pc.regimeOf({ marketImplied: null, preKick: { marketImplied: { homePct: 50, drawPct: 25, awayPct: 25 } } }), "noOdds", "差し替えていない記録は、朝のオッズの有無で決める");
  });

  console.log(`\n=== 結果: ${pass}件成功 / ${fail}件失敗 ===`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error("FATAL", e); process.exit(1); });
