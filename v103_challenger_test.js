"use strict";
/**
 * v103(2026年12月)・D「挑戦者モデル」の検証
 * ----------------------------------------------------------------------------
 * 公開中の重み(王者)とは別に、毎晩の学習結果を関門なしで受け入れる「挑戦者」の重みを持ち、
 * 同じ試合を両方で予想して、答え合わせのたびに両方を採点する。直近30日で挑戦者が本当に上回ったときだけ交代する。
 * ここで確かめること:
 *   A. 部品: 予想の手順(王者と同じ)・同じ重みかの判定・記録に同居させる形・同じ試合での採点・束ね方・交代の判定
 *   B. 学習: 関門なしで学ぶ(軽い正則化・過去試合で学んだ値への引き寄せ・ブレンドの比率・壊れた結果は捨てる)
 *   C. 毎晩の手続き(保存先は模擬): 初めての晩・読めない晩・壊れた値・交代・交代しない条件・保存に失敗した晩・設定で止める
 *      +「本当に上回ったときだけ交代する」ことを、合成データで何度も試して確かめる
 *   D. 毎日の学習(runDailyLearning)への組み込み: 王者の記録は1ビットも変わらない・挑戦者の予想の同居・答え合わせでの採点・日次の集計
 *   E. 重みの変更履歴の表示・日次レポート(?only=)・黙った catch が無いこと
 * 実行: node v103_challenger_test.js
 */
const assert = require("assert");
const path = require("path");
const fs = require("fs");
const http = require("http");
const S = process.env.SERVER_DIR || __dirname;
const pm = require(path.join(S, "learning", "predictionModel.js"));
const ch = require(path.join(S, "learning", "challenger.js"));
const cvg = require(path.join(S, "learning", "cvGate.js"));
const acc = require(path.join(S, "learning", "accuracyTracker.js"));
const dj = require(path.join(S, "learning", "dailyJob.js"));

let pass = 0, fail = 0;
const t = async (name, fn) => { try { await fn(); pass++; console.log("  ✓ " + name); } catch (e) { fail++; console.log("  ✗ " + name + " — " + (e && e.stack ? e.stack.split("\n").slice(0, 4).join(" | ") : e)); } };

// ---- 再現できる乱数・合成データ ----
function rng(seed0) { let seed = seed0 >>> 0; return () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; }; }
const poisson = (rnd, lam) => { const L = Math.exp(-lam); let k = 0, p = 1; do { k++; p *= rnd(); } while (p > L); return k - 1; };
const gauss = (rnd) => Math.sqrt(-2 * Math.log(Math.max(1e-12, rnd()))) * Math.cos(2 * Math.PI * rnd());
const W0 = { ...pm.EXTENDED_DEFAULT_WEIGHTS };
const TRUE_W = { ...W0, homeBase: 1.5, awayBase: 1.1, sensitivity: 0.35, venueSensitivity: 0.3, standingsSensitivity: 0.2 };
const CHAMP = { ...W0, homeBase: 1.35, awayBase: 1.15, sensitivity: 0.1, marketBlend: 0.5, rho: 0.05, drawBand: 0.1, version: 33, updatedAt: "2026-10-15T00:00:00.000Z" };
/** 本当の重み trueW で結果が決まる、特徴量つきの答え合わせ済みの記録(古い順)。市場オッズは本当の確率に雑音を足したもの */
function makeRecords(n, trueW, seed, opts) {
  const o = opts || {};
  const rnd = rng(seed); const out = [];
  const hours = o.hoursPer || 6;
  const t0 = Date.parse(o.endIso || "2026-12-07T00:00:00Z") - n * 3600e3 * hours;
  for (let i = 0; i < n; i++) {
    const features = { formDiff: (rnd() - 0.5) * 4, venueDiff: (rnd() - 0.5) * 1.2, standingsDiff: (rnd() - 0.5) * 2 };
    const { homeLambda, awayLambda } = pm.predictOutcomeV2(features, trueW);
    const hg = poisson(rnd, homeLambda), ag = poisson(rnd, awayLambda);
    const tp = pm.computeMatchProbabilitiesRaw(homeLambda, awayLambda, undefined, 0);
    const noise = () => (rnd() - 0.5) * (o.marketNoise ?? 0.06);
    let mh = Math.max(0.03, tp.homeWin + noise()), md = Math.max(0.03, tp.draw + noise()), ma = Math.max(0.03, tp.awayWin + noise());
    const ms = mh + md + ma; mh /= ms; md /= ms; ma /= ms;
    const at = new Date(t0 + i * 3600e3 * hours).toISOString();
    out.push({
      resolved: true, fixtureId: (o.idBase || 100000) + i, features, leagueId: [39, 140, 78, 135, 61][i % 5],
      actualWinner: hg > ag ? "home" : hg < ag ? "away" : "draw", actualScore: { home: hg, away: ag },
      marketImplied: o.noOdds ? null : { homePct: Math.round(mh * 1000) / 10, drawPct: Math.round(md * 1000) / 10, awayPct: Math.round(ma * 1000) / 10 },
      kickoff: at, resolvedAt: at, loggedAt: at,
    });
  }
  return out;
}
/** 記録に、王者の予想(朝の版)を入れる */
function stampChampion(recs, champion) {
  for (const r of recs) {
    const p = ch.computePipeline(r.features, champion, { marketImplied: r.marketImplied, leagueId: r.leagueId });
    r.homeLambda = p.homeLambda; r.awayLambda = p.awayLambda; r.predictedWinner = p.predictedWinner;
    r.finalProbs = { ...p.probs, source: p.source }; r.weightsSnapshot = pm.stripWeightsExtras(champion);
    r.correct = r.predictedWinner === r.actualWinner;
  }
  return recs;
}
/** 記録に、挑戦者の予想を同居させて採点する */
function stampChallenger(recs, chalWeights) {
  for (const r of recs) {
    r.challenger = ch.entryFor(r.features, chalWeights, { marketImplied: r.marketImplied, leagueId: r.leagueId });
    r.marketScores = { ...(r.marketScores || {}), duel: ch.scoreDuel(r) };
  }
  return recs;
}
const withMeta = (w, gen, nights) => ({ ...w, challenger: { v: 1, gen, bornFromVersion: 33, nights: nights ?? 3, updatedAt: gen } });

// ---- 保存先の模擬(Redis の必要な命令だけ) ----
function createMockRedis() {
  const store = new Map(); const calls = []; const state = { failGet: null, failSetKey: null };
  async function upstashCmd(cmd) {
    const [op, ...args] = cmd; calls.push(cmd.slice());
    if (op === "GET") { if (state.failGet && (state.failGet === true || state.failGet === args[0])) throw new Error("STORE_DOWN_TEST"); return store.has(args[0]) ? store.get(args[0]) : null; }
    if (op === "MGET") return args.map((k) => (store.has(k) ? store.get(k) : null));
    if (op === "SET") { const [k, v, ...rest] = args; if (rest.includes("NX") && store.has(k)) return null; store.set(k, v); return "OK"; }
    if (op === "EXPIRE") return store.has(args[0]) ? 1 : 0;
    if (op === "DEL") return store.delete(args[0]) ? 1 : 0;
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
    if (op === "HGETALL") { const h = store.get(args[0]); return h ? Object.entries(h).flat() : []; }
    if (op === "HSET") { const h = store.get(args[0]) || {}; for (let i = 1; i + 1 < args.length; i += 2) h[args[i]] = args[i + 1]; store.set(args[0], h); return 1; }
    if (op === "HLEN") { const h = store.get(args[0]); return h ? Object.keys(h).length : 0; }
    return null;
  }
  const upstashGetJSON = async (k) => { try { const raw = await upstashCmd(["GET", k]); return raw === null ? null : JSON.parse(raw); } catch (e) { return null; } };
  const upstashSetJSON = async (k, v) => { if (state.failSetKey && state.failSetKey === k) return false; await upstashCmd(["SET", k, JSON.stringify(v)]); return true; };
  const count = (op, key) => calls.filter((c) => c[0] === op && (key === undefined || c[1] === key)).length;
  const getJSON = (k) => (store.has(k) ? JSON.parse(store.get(k)) : null);
  const list = (k) => (store.get(k) || []).map((x) => JSON.parse(x));
  return { store, calls, state, count, getJSON, list, upstashCmd, upstashGetJSON, upstashSetJSON };
}
const depsOf = (mock, warns) => ({ upstashEnabled: true, upstashCmd: mock.upstashCmd, upstashSetJSON: mock.upstashSetJSON, warn: (m) => { if (warns) warns.push(String(m)); } });
const withEnv = async (env, fn) => {
  const saved = {};
  for (const k of Object.keys(env)) { saved[k] = process.env[k]; if (env[k] === null) delete process.env[k]; else process.env[k] = env[k]; }
  try { return await fn(); } finally { for (const k of Object.keys(saved)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }
};

(async () => {
  console.log("■ A. 部品");
  await t("A1 予想の手順: 期待得点 → ρ → 市場ブレンド → 2つ目の意見の順で、王者の予想と同じ関数・同じ丸めになる", () => {
    const rnd = rng(1);
    for (let i = 0; i < 300; i++) {
      const features = { formDiff: (rnd() - 0.5) * 6, venueDiff: (rnd() - 0.5) * 2, standingsDiff: (rnd() - 0.5) * 3, marketEdge: (rnd() - 0.5) };
      const w = { ...W0, homeBase: 1.1 + rnd() * 0.5, awayBase: 0.9 + rnd() * 0.5, sensitivity: rnd() * 0.4, venueSensitivity: rnd() * 0.3, rho: (rnd() - 0.5) * 0.2,
        drawBand: 0.03 + rnd() * 0.2, marketBlend: i % 3 === 0 ? 0 : Math.round(rnd() * 18) * 0.05, apifbBlend: i % 4 === 0 ? Math.round(rnd() * 10) * 0.05 : 0 };
      const a = Math.round(20 + rnd() * 50), b = Math.round(15 + rnd() * 20);
      const marketImplied = i % 5 === 0 ? null : { homePct: a, drawPct: b, awayPct: 100 - a - b };
      const apifbImplied = i % 2 === 0 ? { homePct: 45, drawPct: 25, awayPct: 30 } : null;
      // 王者の予想(dailyJob の ③)と同じ書き方で、手で組み立てる
      const mo = pm.predictOutcomeV2(features, w);
      let pick = mo.predictedWinner;
      const p0 = pm.computeMatchProbabilitiesRaw(mo.homeLambda, mo.awayLambda, undefined, w.rho);
      let probs = { homeWin: p0.homeWin, draw: p0.draw, awayWin: p0.awayWin }, src = "model", usedM = false;
      if (w.marketBlend > 0 && marketImplied) {
        const bl = pm.applyMarketBlend(mo.homeLambda, mo.awayLambda, w.rho, marketImplied, w.marketBlend);
        if (bl.blendUsed) { pick = bl.predictedWinner; usedM = true; probs = { homeWin: bl.probs.home, draw: bl.probs.draw, awayWin: bl.probs.away }; src = "market_blend"; }
      }
      if (w.apifbBlend > 0 && apifbImplied) {
        const b2 = pm.applySecondOpinionBlend({ homeLambda: mo.homeLambda, awayLambda: mo.awayLambda, rho: w.rho, marketImplied, marketW: usedM ? w.marketBlend : 0, apifbImplied, w: w.apifbBlend });
        if (b2.apifbBlendUsed) { pick = b2.predictedWinner; probs = { homeWin: b2.probs.home, draw: b2.probs.draw, awayWin: b2.probs.away }; src = "second_opinion_blend"; }
      }
      const r4 = (v) => Math.round(v * 10000) / 10000;
      const got = ch.computePipeline(features, w, { marketImplied, apifbImplied });
      assert.strictEqual(got.predictedWinner, pick, "勝敗が違う #" + i);
      assert.deepStrictEqual(got.probs, { homeWin: r4(probs.homeWin), draw: r4(probs.draw), awayWin: r4(probs.awayWin) }, "確率が違う #" + i);
      assert.strictEqual(got.source, src);
      assert.strictEqual(got.homeLambda, mo.homeLambda); assert.strictEqual(got.awayLambda, mo.awayLambda);
    }
    // オッズが無い試合は、期待得点の差と引き分け帯で勝敗を決める(自前モデル単独)
    const solo = ch.computePipeline({ formDiff: 0.01 }, { ...CHAMP, drawBand: 0.3 }, {});
    assert.strictEqual(solo.source, "model"); assert.strictEqual(solo.marketW, 0);
    assert.strictEqual(solo.predictedWinner, pm.predictOutcomeV2({ formDiff: 0.01 }, { ...CHAMP, drawBand: 0.3 }).predictedWinner);
  });
  await t("A2 同じ重みかの判定: 予想に効く値(学習するキー・ブレンド比・帯・形・引き分けの表)だけを見る。版の番号や日時は見ない", () => {
    assert.strictEqual(ch.sameModel(CHAMP, { ...CHAMP, version: 99, updatedAt: "x", challenger: { gen: "g" } }), true);
    assert.strictEqual(ch.sameModel(CHAMP, { ...CHAMP, sensitivity: CHAMP.sensitivity + 1e-6 }), false);
    assert.strictEqual(ch.sameModel(CHAMP, { ...CHAMP, marketBlend: 0.55 }), false);
    assert.strictEqual(ch.sameModel(CHAMP, { ...CHAMP, drawBand: 0.15 }), false);
    assert.strictEqual(ch.sameModel(CHAMP, { ...CHAMP, modelForm: "mult" }), false);
    const noBand = { ...CHAMP }; delete noBand.drawBand;
    assert.strictEqual(ch.sameModel(noBand, { ...CHAMP, drawBand: 0.15 }), true, "帯が未指定 = 既定の 0.15");
    const tbl = { v: 1, groups: { "39": 2 }, rhoOffset: [0, 0, -0.05], band: null };
    assert.strictEqual(ch.sameModel(CHAMP, { ...CHAMP, drawByLeague: tbl }), false);
    assert.strictEqual(ch.sameModel({ ...CHAMP, drawByLeague: tbl }, { ...CHAMP, drawByLeague: JSON.parse(JSON.stringify(tbl)) }), true);
    assert.strictEqual(ch.sameModel({ ...CHAMP, drawByLeague: tbl }, { ...CHAMP, drawByLeague: { ...tbl, rhoOffset: [0, 0, -0.06] } }), false);
    assert.strictEqual(ch.sameModel(null, CHAMP), false);
  });
  await t("A3 記録に同居させる形: 系統の番号(gen)・何晩めか(v)・勝敗・確率(小数4桁)・出どころ。管理用の欄の無い重みからは作らない", () => {
    const f = { formDiff: 1.2, venueDiff: 0.3 };
    const e = ch.entryFor(f, withMeta({ ...CHAMP, sensitivity: 0.3 }, "2026-12-01T03:00:00.000Z", 5), { marketImplied: { homePct: 50, drawPct: 26, awayPct: 24 }, leagueId: 39 });
    assert.deepStrictEqual(Object.keys(e).sort(), ["gen", "predictedWinner", "probs", "src", "v"]);
    assert.strictEqual(e.gen, "2026-12-01T03:00:00.000Z"); assert.strictEqual(e.v, 5); assert.strictEqual(e.src, "market_blend");
    for (const k of ["homeWin", "draw", "awayWin"]) assert.strictEqual(e.probs[k], Math.round(e.probs[k] * 10000) / 10000);
    assert.ok(Math.abs(e.probs.homeWin + e.probs.draw + e.probs.awayWin - 1) < 2e-4);
    assert.strictEqual(ch.entryFor(f, CHAMP, {}), null, "管理用の欄(challenger)が無い重みからは作らない");
    assert.ok(JSON.stringify(e).length < 160, "記録に足す量は小さいこと: " + JSON.stringify(e).length);
  });
  await t("A4 同じ試合での採点: 王者は「朝の版・較正の前」の確率と朝の勝敗で、挑戦者は同居させた確率と勝敗で採点する", () => {
    const rec = {
      actualWinner: "home", predictedWinner: "home",
      finalProbs: { homeWin: 0.6, draw: 0.25, awayWin: 0.15, source: "market_blend" },
      challenger: { gen: "g1", v: 2, predictedWinner: "draw", probs: { homeWin: 0.3, draw: 0.4, awayWin: 0.3 }, src: "model" },
    };
    const d = ch.scoreDuel(rec);
    assert.strictEqual(d.gen, "g1"); assert.strictEqual(d.champHit, true); assert.strictEqual(d.chalHit, false); assert.strictEqual(d.changed, true);
    assert.ok(Math.abs(d.champLogLoss - (-Math.log(0.6))) < 1e-4); assert.ok(Math.abs(d.chalLogLoss - (-Math.log(0.3))) < 1e-4);
    assert.ok(Math.abs(d.champBrier - (0.16 + 0.0625 + 0.0225)) < 1e-4); assert.ok(Math.abs(d.chalBrier - (0.49 + 0.16 + 0.09)) < 1e-4);
    // 較正を掛けた記録は、較正の前の確率(rawFinalProbs)で比べる
    const cal = ch.scoreDuel({ ...rec, rawFinalProbs: { homeWin: 0.5, draw: 0.3, awayWin: 0.2 } });
    assert.ok(Math.abs(cal.champLogLoss - (-Math.log(0.5))) < 1e-4);
    // 公式の予想を直前版に差し替えた記録は、朝の版(record.morning)で比べる
    const promoted = ch.scoreDuel({
      ...rec, predictedWinner: "away", finalProbs: { homeWin: 0.2, draw: 0.2, awayWin: 0.6, source: "prekick_blend" }, promoted: { at: "x" },
      morning: { predictedWinner: "home", finalProbs: { homeWin: 0.6, draw: 0.25, awayWin: 0.15 } },
    });
    assert.strictEqual(promoted.champHit, true, "朝の勝敗で採点していない"); assert.ok(Math.abs(promoted.champLogLoss - (-Math.log(0.6))) < 1e-4);
    // 採点できない記録
    assert.strictEqual(ch.scoreDuel({ ...rec, challenger: undefined }), null);
    assert.strictEqual(ch.scoreDuel({ ...rec, actualWinner: null }), null);
    assert.strictEqual(ch.scoreDuel({ ...rec, finalProbs: null }), null, "王者の確率が記録に無いときは、期待得点から作り直さない");
    assert.strictEqual(ch.scoreDuel({ ...rec, challenger: { ...rec.challenger, probs: { homeWin: NaN, draw: 0.4, awayWin: 0.3 } } }), null);
    // 確率の下限(0.005)は、ほかの採点と同じ
    const floor = ch.scoreDuel({ ...rec, challenger: { ...rec.challenger, probs: { homeWin: 0, draw: 0.5, awayWin: 0.5 } } });
    assert.ok(Math.abs(floor.chalLogLoss - (-Math.log(0.005))) < 1e-3);
  });
  await t("A5 束ね方: 期間(日数)と系統(gen)で絞り、試合ごとの LogLoss の差(王者 − 挑戦者)を対応のある差として束ねる", () => {
    const now = Date.parse("2026-12-08T03:00:00Z");
    const mk = (daysAgo, gen, cl, xl, cHit, xHit) => ({ resolvedAt: new Date(now - daysAgo * 86400e3).toISOString(), marketScores: { duel: { gen, champBrier: 0.6, chalBrier: 0.5, champLogLoss: cl, chalLogLoss: xl, champHit: cHit, chalHit: xHit, changed: cHit !== xHit } } });
    const recs = [mk(1, "g1", 1.0, 0.9, true, true), mk(2, "g1", 1.1, 0.8, false, true), mk(3, "g1", 0.9, 1.0, true, false), mk(40, "g1", 2, 0.1, false, true), mk(2, "g0", 2, 0.1, false, true), { resolvedAt: new Date(now).toISOString() }];
    const st = ch.duelStats(recs, { nowMs: now, days: 30, gen: "g1" });
    assert.strictEqual(st.n, 3, "30日より前・別の系統・採点の無い記録は数えない");
    const ps = cvg.pairedStats([0.1, 0.3, -0.1]);
    assert.ok(Math.abs(st.gainRaw - ps.gain) < 1e-9); assert.ok(Math.abs(st.zRaw - ps.z) < 1e-9);
    assert.strictEqual(st.champion.hits, 2); assert.strictEqual(st.challenger.hits, 2); assert.strictEqual(st.accDeltaPt, 0);
    assert.strictEqual(st.changed, 2); assert.strictEqual(st.changedChallengerHits, 1); assert.strictEqual(st.changedChampionHits, 1);
    assert.ok(Math.abs(st.champion.avgLogLoss - 1.0) < 1e-9); assert.ok(Math.abs(st.challenger.avgLogLoss - 0.9) < 1e-9);
    assert.strictEqual(ch.duelStats(recs, { nowMs: now, days: 30 }).n, 4, "系統を指定しなければ、期間内の全部");
    assert.strictEqual(ch.duelStats(recs, { nowMs: now, days: 60, gen: "g1" }).n, 4);
    const empty = ch.duelStats([], { nowMs: now, gen: "g1" });
    assert.strictEqual(empty.n, 0); assert.strictEqual(empty.logLossGain, null); assert.strictEqual(empty.accDeltaPt, null);
    const pub = ch.publicDuel(st);
    assert.ok(!("zRaw" in pub) && !("gainRaw" in pub) && !("accDeltaRaw" in pub)); assert.strictEqual(pub.n, 3);
  });
  await t("A6 交代の判定: 200試合以上・LogLoss の改善が z≥1.64・的中率の差が −0.5pt 以内、の3つをすべて満たしたときだけ", () => {
    const ok = { n: 400, gainRaw: 0.01, zRaw: 2.1, accDeltaRaw: -0.3 };
    const d = ch.decidePromotion(ok);
    assert.strictEqual(d.promote, true); assert.ok(/条件をすべて満たした/.test(d.reasonJa) && /新しい王者/.test(d.reasonJa), d.reasonJa);
    const cases = [
      [{ ...ok, n: 199 }, "enough", /199件/], [{ ...ok, n: 0 }, "enough", /まだありません/], [{ ...ok, zRaw: 1.63 }, "zOk", /偶然と区別/],
      [{ ...ok, gainRaw: -0.01, zRaw: -3 }, "zOk", /偶然と区別/], [{ ...ok, gainRaw: 0, zRaw: 0 }, "zOk", /偶然と区別/],
      [{ ...ok, accDeltaRaw: -0.6 }, "accOk", /許容幅/], [{ ...ok, zRaw: null, gainRaw: null }, "zOk", /測定不可/],
    ];
    for (const [st, key, re] of cases) { const x = ch.decidePromotion(st); assert.strictEqual(x.promote, false, key); assert.strictEqual(x.checks[key], false, key); assert.ok(re.test(x.reasonJa), key + ": " + x.reasonJa); }
    assert.strictEqual(ch.decidePromotion({ ...ok, accDeltaRaw: -0.5 }).promote, true, "ちょうど −0.5pt は通す");
    assert.strictEqual(ch.decidePromotion({ ...ok, n: 200, zRaw: 1.64 }).promote, true);
    assert.strictEqual(ch.decidePromotion({ ...ok, zRaw: Infinity }).promote, true);
    assert.strictEqual(ch.decidePromotion(null).promote, false);
    // 文は「。」で区切れる独立した文(画面は1文ずつ訳す)
    for (const st of [ok, ...cases.map((c) => c[0])]) assert.ok(/。$/.test(ch.decidePromotion(st).reasonJa));
    assert.deepStrictEqual([ch.DEFAULTS.windowDays, ch.DEFAULTS.minN, ch.DEFAULTS.minZ, ch.DEFAULTS.accTolPt], [30, 200, 1.64, 0.5]);
  });

  console.log("■ B. 学習(関門なし)");
  const TRAIN = stampChampion(makeRecords(600, TRUE_W, 7), CHAMP);
  const FRESH = stampChampion(makeRecords(500, TRUE_W, 99, { endIso: "2026-12-08T00:00:00Z", hoursPer: 1.2, idBase: 300000 }), CHAMP);
  await t("B1 自社記録の勾配降下で、王者より損失の小さい重みになる。学習に使っていない記録でも王者より良い", () => {
    const fit = ch.learnNightly({ ownRecords: TRAIN, start: CHAMP, champion: CHAMP });
    assert.strictEqual(fit.ok, true, JSON.stringify(fit.detail));
    assert.ok(fit.detail.lossAfter < fit.detail.lossBefore - 0.01, `損失が下がっていない: ${fit.detail.lossBefore}→${fit.detail.lossAfter}`);
    assert.strictEqual(fit.detail.records, 600); assert.strictEqual(fit.detail.anchorSource, "champion");
    const lossFresh = (w) => pm.computeNegativeLogLikelihood(FRESH, w);
    assert.ok(lossFresh(fit.weights) < lossFresh(CHAMP) - 0.005, "学習に使っていない記録で王者より良くない");
    assert.ok(pm.isSaneWeights(fit.weights));
    assert.ok(/LogLoss/.test(fit.detail.reasonJa) && /。$/.test(fit.detail.reasonJa));
    // 文は「学習に使った記録での値」だと断る(これだけで挑戦者のほうが良いと読めないように)
    assert.ok(/学習に使った記録での LogLoss\(自前モデル単独\)は[\d.]+→[\d.]+になりました\(王者は[\d.]+\)。学習に使った記録での値なので、優劣はこれからの試合での比較\(上の表\)で決めます。$/.test(fit.detail.reasonJa), fit.detail.reasonJa);
    // 記録が少ない晩は学ばない(理由つき)
    const few = ch.learnNightly({ ownRecords: TRAIN.slice(0, 29), start: CHAMP, champion: CHAMP });
    assert.strictEqual(few.ok, false); assert.ok(/29件/.test(few.detail.reasonJa));
  });
  await t("B2 軽い正則化: 強くすれば王者の値の近くにとどまり(どれだけ強くしても振動しない)、0 にすれば遠くまで動く(既定は 0.05)", async () => {
    const dist = (w) => Math.sqrt(pm.LEARNABLE_KEYS.reduce((s, k) => s + Math.pow((w[k] || 0) - (CHAMP[k] || 0), 2), 0));
    const free = ch.learnNightly({ ownRecords: TRAIN, start: CHAMP, champion: CHAMP, opts: { l2: 0 } });
    const light = ch.learnNightly({ ownRecords: TRAIN, start: CHAMP, champion: CHAMP });
    const heavy = ch.learnNightly({ ownRecords: TRAIN, start: CHAMP, champion: CHAMP, opts: { l2: 50 } });
    assert.ok(dist(heavy.weights) < dist(light.weights) && dist(light.weights) <= dist(free.weights) + 1e-9, `${dist(heavy.weights)} < ${dist(light.weights)} <= ${dist(free.weights)}`);
    assert.ok(dist(heavy.weights) < 0.05, "強い正則化でも王者から離れている: " + dist(heavy.weights));
    assert.strictEqual(light.detail.l2, 0.05); assert.ok(light.detail.penalty > 0);
    await withEnv({ CHALLENGER_L2: "0.2" }, async () => { assert.strictEqual(ch.optionsFromEnv().l2, 0.2); });
    await withEnv({ CHALLENGER_L2: "100000" }, async () => { assert.strictEqual(ch.optionsFromEnv().l2, 100, "上限は 100"); });
    await withEnv({ CHALLENGER_L2: "-3" }, async () => { assert.strictEqual(ch.optionsFromEnv().l2, 0); });
    // 設定できる上限でも、重みは保存してよい範囲にあり、王者のすぐ近くにいる
    const max = ch.learnNightly({ ownRecords: TRAIN, start: CHAMP, champion: CHAMP, opts: { l2: 100 } });
    assert.strictEqual(max.ok, true); assert.ok(dist(max.weights) < dist(heavy.weights) + 1e-12 && dist(max.weights) < 0.02, "上限の強さで王者から離れている: " + dist(max.weights));
  });
  await t("B3 過去試合で学んだ値への引き寄せ: 自社記録に材料の無い重みは、渡された値のほうへ動く。渡されない晩は、覚えている値を使う", () => {
    // 自社記録に clubEloDiff の値は無い(全部 0)→ 損失はこの重みで変わらない → 正則化だけが働く
    const corpus = { keys: ["clubEloSensitivity", "sensitivity"], weights: { clubEloSensitivity: 0.3, sensitivity: 0.2 } };
    const a = ch.learnNightly({ ownRecords: TRAIN, start: CHAMP, champion: CHAMP, corpus });
    assert.ok(a.weights.clubEloSensitivity > 0.01, "過去試合で学んだ値のほうへ動いていない: " + a.weights.clubEloSensitivity);
    assert.strictEqual(a.detail.anchorSource, "corpus_tonight");
    assert.deepStrictEqual(Object.keys(a.anchor).sort(), ["clubEloSensitivity", "sensitivity"]);
    const none = ch.learnNightly({ ownRecords: TRAIN, start: CHAMP, champion: CHAMP });
    assert.strictEqual(none.weights.clubEloSensitivity, CHAMP.clubEloSensitivity, "引き寄せる先が王者なら、材料の無い重みは1ビットも動かない");
    for (const k of ["xgSensitivity", "injurySensitivity", "squadRatingSensitivity"]) assert.strictEqual(none.weights[k], CHAMP[k], k + " が流れている");
    const kept = ch.learnNightly({ ownRecords: TRAIN, start: CHAMP, champion: CHAMP, anchorPrev: a.anchor });
    assert.strictEqual(kept.detail.anchorSource, "corpus_kept"); assert.ok(kept.weights.clubEloSensitivity > 0.01);
    // 学習するキーでないもの・数でないものは、引き寄せる先に入れない
    const junk = ch.learnNightly({ ownRecords: TRAIN, start: CHAMP, champion: CHAMP, corpus: { keys: ["marketBlend", "version", "rho"], weights: { marketBlend: 0.9, version: 5, rho: NaN } } });
    assert.deepStrictEqual(Object.keys(junk.anchor), []);
  });
  await t("B4 ブレンドの比率: 記録全体で LogLoss が最小の比率(0〜0.9)。市場が正確なら大きく、当てにならなければ 0。件数が足りなければ今の値のまま", () => {
    const sharp = stampChampion(makeRecords(400, TRUE_W, 3, { marketNoise: 0 }), CHAMP);
    const good = ch.bestMarketBlend(sharp, CHAMP);
    assert.ok(good.w >= 0.8, "市場が正確なのに比率が小さい: " + good.w); assert.strictEqual(good.samples, 400);
    const junk = sharp.map((r, i) => ({ ...r, marketImplied: [{ homePct: 80, drawPct: 10, awayPct: 10 }, { homePct: 10, drawPct: 10, awayPct: 80 }, { homePct: 10, drawPct: 80, awayPct: 10 }][i % 3] }));
    assert.strictEqual(ch.bestMarketBlend(junk, TRUE_W).w, 0, "当てにならない市場を混ぜている");
    assert.strictEqual(ch.bestMarketBlend(sharp.slice(0, 39), CHAMP).w, null, "40件未満では決めない");
    const noOdds = ch.learnNightly({ ownRecords: stampChampion(makeRecords(200, TRUE_W, 5, { noOdds: true }), CHAMP), start: CHAMP, champion: CHAMP });
    assert.strictEqual(noOdds.weights.marketBlend, CHAMP.marketBlend, "オッズつきの記録が無い晩は、比率を変えない");
    assert.ok(ch.bestMarketBlend(sharp, CHAMP).w <= 0.9, "上限は王者と同じ 0.9");
    assert.strictEqual(ch.bestApifbBlend(sharp, CHAMP, 0.5).w, null, "2つ目の意見の記録が無ければ決めない");
  });
  await t("B4a ブレンドの比率は、重みの学習に使っていない新しい記録で選ぶ(古い7割で学習した重みで、新しい3割を使う)。件数が足りない晩は今の値のまま", () => {
    const fit = ch.learnNightly({ ownRecords: TRAIN, start: CHAMP, champion: CHAMP });
    assert.strictEqual(fit.detail.blendBasis, "holdout"); assert.deepStrictEqual(fit.detail.blendSplit, { older: 420, newer: 180 });
    // 同じ手順を手で組み立てて、選ばれた比率が一致することを確かめる
    const ordered = TRAIN.map((r, i) => ({ r, i, t: Date.parse(r.resolvedAt) })).sort((x, y) => (x.t - y.t) || (x.i - y.i)).map((x) => x.r);
    const older = ordered.slice(0, 420), newer = ordered.slice(420);
    assert.ok(Date.parse(older[419].resolvedAt) <= Date.parse(newer[0].resolvedAt), "古い順に分けていない");
    const champFull = { ...W0, ...CHAMP };
    const fittedOlder = pm.fitWeightsGradientDescent(older, champFull, { iterations: 40, pull: { strength: 0.05, anchorOf: (k) => (Number.isFinite(champFull[k]) ? champFull[k] : 0) } });
    const want = ch.bestMarketBlend(newer, fittedOlder);
    assert.strictEqual(want.samples, 180); assert.strictEqual(fit.weights.marketBlend, want.w, "新しい記録で選んだ比率と違う");
    assert.deepStrictEqual(fit.detail.marketBlend, { from: 0.5, to: want.w, samples: 180 });
    // 順番をばらばらに渡しても、時刻の順に並べ直すので結果は同じ
    const shuffled = TRAIN.slice().reverse();
    const fit2 = ch.learnNightly({ ownRecords: shuffled, start: CHAMP, champion: CHAMP });
    assert.strictEqual(fit2.weights.marketBlend, fit.weights.marketBlend); assert.deepStrictEqual(fit2.detail.blendSplit, fit.detail.blendSplit);
    // 新しい記録が40件に満たない晩: 比率は今の値のまま(学習に使った記録の上では選ばない)
    const small = ch.learnNightly({ ownRecords: TRAIN.slice(0, 120), start: { ...CHAMP, marketBlend: 0.65 }, champion: CHAMP });
    assert.strictEqual(small.ok, true); assert.strictEqual(small.detail.blendBasis, "kept"); assert.deepStrictEqual(small.detail.blendSplit, { older: 84, newer: 36 });
    assert.strictEqual(small.weights.marketBlend, 0.65); assert.deepStrictEqual(small.detail.marketBlend, { from: 0.65, to: 0.65, samples: 0 });
    // 学習した記録の上で選ぶと自前モデルに甘くなる、という偏りが無いこと: 新しい記録で選んだ比率は、学習した記録の上で選んだ比率より小さくならない
    const inSample = ch.bestMarketBlend(TRAIN, fit.weights);
    assert.ok(fit.weights.marketBlend >= inSample.w - 1e-9, `新しい記録で選んだ比率(${fit.weights.marketBlend})が、学習した記録の上の比率(${inSample.w})より小さい`);
  });
  await t("B4c 挑戦者が自分では学ばない設定(引き分け帯・計算の形)は、いまの王者の値に合わせる(交代のときに、王者が直した値を戻さないため)", () => {
    const champNow = { ...CHAMP, drawBand: 0.05, modelForm: "add" };
    const stale = { ...CHAMP, drawBand: 0.2, sensitivity: 0.3 };
    const fit = ch.learnNightly({ ownRecords: TRAIN, start: stale, champion: champNow });
    assert.strictEqual(fit.ok, true); assert.strictEqual(fit.weights.drawBand, 0.05, "古い引き分け帯を持ち続けている"); assert.strictEqual(fit.weights.modelForm, "add");
    // 王者に値が無ければ、挑戦者も持たない(既定の扱いに任せる)
    const champNone = { ...CHAMP }; delete champNone.drawBand;
    assert.ok(!("drawBand" in ch.learnNightly({ ownRecords: TRAIN, start: stale, champion: champNone }).weights));
    // 自分で学ぶもの(重み・ブレンドの比率)は、王者の値に戻さない
    assert.ok(Math.abs(fit.weights.sensitivity - champNow.sensitivity) > 0.01);
  });
  await t("B4b 王者との違いが大きい重み: 違いの大きい順に出す。どの重みにも日本語の呼び名がある(内部の名前を画面に出さない)", () => {
    const keys = [...pm.LEARNABLE_KEYS, "marketBlend", "apifbBlend", "drawBand"];
    for (const k of keys) assert.ok(typeof ch.MOVE_LABELS_JA[k] === "string" && /[ぁ-んァ-ヶ一-龥]/.test(ch.MOVE_LABELS_JA[k]), k + " に呼び名が無い");
    const a = { ...W0 }, b = { ...W0 };
    keys.forEach((k, i) => { b[k] = (a[k] || 0) + 0.001 * (i + 1); });
    const all = ch.weightMoves(a, b, 99);
    assert.strictEqual(all.length, keys.length); assert.ok(all.every((m) => m.labelJa === ch.MOVE_LABELS_JA[m.key] && m.labelJa !== m.key));
    for (let i = 1; i < all.length; i++) assert.ok(Math.abs(all[i - 1].diff) >= Math.abs(all[i].diff), "違いの大きい順でない");
    assert.strictEqual(ch.weightMoves(a, b).length, 6, "既定は6つまで");
    assert.deepStrictEqual(ch.weightMoves(a, { ...a, sensitivity: a.sensitivity + 0.0004 }), [], "0.0005 未満の違いは出さない");
    const one = ch.weightMoves(a, { ...a, rho: (a.rho || 0) + 0.02 })[0];
    assert.deepStrictEqual([one.key, one.labelJa, one.diff], ["rho", "低スコアの補正(ρ)", 0.02]);
  });
  await t("B5 壊れた結果は受け入れない: 数として壊れた重みからは学ばず、挑戦者を動かさない。引き分けの表は、形の正しいものだけ受け入れる", () => {
    const bad = ch.learnNightly({ ownRecords: TRAIN, start: { ...CHAMP, homeBase: NaN }, champion: CHAMP });
    assert.strictEqual(bad.ok, false); assert.ok(/動かしていません/.test(bad.detail.reasonJa));
    const tbl = { v: 1, groups: { "39": 2, "140": 0 }, rhoOffset: [0.04, 0, -0.05], band: null, fittedAt: "x" };
    const withT = ch.learnNightly({ ownRecords: TRAIN, start: CHAMP, champion: CHAMP, drawTable: tbl });
    assert.deepStrictEqual(withT.weights.drawByLeague, tbl);
    const badT = ch.learnNightly({ ownRecords: TRAIN, start: { ...CHAMP, drawByLeague: tbl }, champion: CHAMP, drawTable: { groups: { x: 9 }, rhoOffset: [1, 2, 3] } });
    assert.strictEqual(badT.weights.drawByLeague, undefined, "形の崩れた表を受け入れている");
    const keepT = ch.learnNightly({ ownRecords: TRAIN, start: { ...CHAMP, drawByLeague: tbl }, champion: CHAMP });
    assert.deepStrictEqual(keepT.weights.drawByLeague, tbl, "表の学習が無かった晩(undefined)は、いまの表のまま");
    const drop = ch.learnNightly({ ownRecords: TRAIN, start: { ...CHAMP, drawByLeague: tbl }, champion: CHAMP, drawTable: null });
    assert.strictEqual(drop.weights.drawByLeague, undefined, "今夜の学習で表が要らないと出たら外す");
  });

  console.log("■ C. 毎晩の手続き(保存先は模擬)");
  const NIGHT1 = new Date("2026-12-08T03:00:00.000Z");
  await t("C1 初めての晩: 王者の写しから生まれて、その晩の学習を受け入れる。王者の重みには触らない。読み書きは GET 2回・SET 1回", async () => {
    const mock = createMockRedis(); const warns = [];
    mock.store.set("learn:weights", JSON.stringify(CHAMP));
    const rep = await ch.runNightly(depsOf(mock, warns), { runAt: NIGHT1, dateKey: "2026-12-08", recentRecords: TRAIN, stampedToday: 0, scoredToday: 0, pipelineChecked: 12, pipelineMismatch: 0 });
    assert.strictEqual(rep.available, true); assert.deepStrictEqual(warns, []);
    assert.strictEqual(rep.state.gen, NIGHT1.toISOString()); assert.strictEqual(rep.state.nights, 1); assert.strictEqual(rep.state.bornFromVersion, 33); assert.strictEqual(rep.state.championVersion, 33);
    assert.strictEqual(rep.decision.promote, false); assert.ok(/今回の学習でつくりました/.test(rep.decision.reasonJa) && !/今夜|あす/.test(rep.decision.reasonJa));
    assert.strictEqual(rep.learned.ran, true); assert.strictEqual(rep.learned.saved, true); assert.strictEqual(rep.learned.distinctFromChampion, true);
    assert.ok(Array.isArray(rep.learned.moves) && rep.learned.moves.length > 0 && rep.learned.moves[0].labelJa);
    assert.deepStrictEqual(rep.today, { stamped: 0, scored: 0, pipelineChecked: 12, pipelineMismatch: 0 });
    assert.deepStrictEqual(rep.rule, { windowDays: 30, minN: 200, minZ: 1.64, accTolPt: 0.5 });
    const saved = mock.getJSON(ch.CHALLENGER_KEY);
    assert.ok(saved && saved.challenger && saved.challenger.gen === NIGHT1.toISOString() && saved.challenger.bornReason === "first");
    assert.ok(!("version" in saved) && !("updatedAt" in saved), "版の番号・更新日時は王者のもの。挑戦者には持たせない");
    assert.ok(pm.isSaneWeights(saved));
    assert.deepStrictEqual(mock.getJSON("learn:weights"), CHAMP, "王者の重みが変わっている");
    assert.strictEqual(mock.count("GET"), 2); assert.strictEqual(mock.count("SET"), 1); assert.strictEqual(mock.calls.length, 3);
  });
  await t("C2 読めない晩: 保存先から読めなかったら、何も書かない(「無い」と取り違えて作り直さない)。王者の値が壊れている晩も同じ", async () => {
    const mock = createMockRedis(); const warns = [];
    mock.store.set("learn:weights", JSON.stringify(CHAMP)); mock.store.set(ch.CHALLENGER_KEY, JSON.stringify(withMeta({ ...CHAMP, sensitivity: 0.3 }, "g1")));
    mock.state.failGet = true;
    const rep = await ch.runNightly(depsOf(mock, warns), { runAt: NIGHT1, recentRecords: TRAIN });
    assert.strictEqual(rep.available, false); assert.strictEqual(rep.readFailed, true); assert.ok(/読み出せなかった/.test(rep.reasonJa));
    assert.strictEqual(mock.count("SET"), 0); assert.ok(warns.some((w) => /challenger_read_failed/.test(w)));
    mock.state.failGet = null; mock.store.set("learn:weights", "{broken json");
    const rep2 = await ch.runNightly(depsOf(mock, warns), { runAt: NIGHT1, recentRecords: TRAIN });
    assert.strictEqual(rep2.available, false); assert.strictEqual(mock.count("SET"), 0, "王者の値が壊れている晩に書き込んでいる");
    assert.strictEqual(mock.store.get("learn:weights"), "{broken json");
  });
  await t("C3 挑戦者の値が壊れている・形が違う・数として異常なとき: 王者から作り直す(痕跡を残す)", async () => {
    for (const bad of ["{oops", JSON.stringify({ ...CHAMP, sensitivity: 0.3 }), JSON.stringify(withMeta({ ...CHAMP, homeBase: -1 }, "g1"))]) {
      const mock = createMockRedis(); const warns = [];
      mock.store.set("learn:weights", JSON.stringify(CHAMP)); mock.store.set(ch.CHALLENGER_KEY, bad);
      const rep = await ch.runNightly(depsOf(mock, warns), { runAt: NIGHT1, recentRecords: TRAIN });
      assert.strictEqual(rep.available, true); assert.strictEqual(rep.state.gen, NIGHT1.toISOString(), "作り直していない");
      assert.strictEqual(mock.getJSON(ch.CHALLENGER_KEY).challenger.bornReason, "reset_invalid");
      assert.ok(warns.some((w) => /challenger_weights_invalid_reborn/.test(w)));
    }
  });
  // 挑戦者(1晩学んだもの)と、その予想を同居させた新しい記録
  const mock0 = createMockRedis(); mock0.store.set("learn:weights", JSON.stringify(CHAMP));
  await ch.runNightly(depsOf(mock0), { runAt: NIGHT1, recentRecords: TRAIN });
  const CHAL1 = mock0.getJSON(ch.CHALLENGER_KEY);
  const GEN1 = CHAL1.challenger.gen;
  // 的中率の差が許容の中に入る合成データ(交代の条件を満たす)を作る: 挑戦者の勝敗を王者と同じにする(確率だけが違う)
  const duelRecords = (n, seed, endIso, tweak) => {
    const recs = stampChampion(makeRecords(n, TRUE_W, seed, { endIso, hoursPer: 1.2, idBase: 500000 + seed * 1000 }), CHAMP);
    stampChallenger(recs, { ...W0, ...CHAL1 });
    for (const r of recs) { if (tweak) tweak(r); }
    return recs;
  };
  const samePick = (r) => { r.challenger.predictedWinner = r.predictedWinner; r.marketScores.duel = ch.scoreDuel(r); };
  await t("C4 交代: 条件を満たした晩に、挑戦者の重みを王者にする(版+1・変更履歴・交代の履歴)。挑戦者は新しい王者から学び直す(系統が変わる)", async () => {
    const mock = createMockRedis(); const warns = [];
    mock.store.set("learn:weights", JSON.stringify(CHAMP)); mock.store.set(ch.CHALLENGER_KEY, JSON.stringify(CHAL1));
    const fresh = duelRecords(450, 21, "2026-12-09T00:00:00Z", samePick);
    const NIGHT2 = new Date("2026-12-09T03:00:00.000Z");
    const st = ch.duelStats(fresh, { nowMs: NIGHT2.getTime(), gen: GEN1 });
    assert.ok(st.zRaw >= 1.64 && st.n === 450 && st.accDeltaRaw === 0, "前提: 合成データが条件を満たす " + JSON.stringify(ch.publicDuel(st)));
    const rep = await ch.runNightly(depsOf(mock, warns), { runAt: NIGHT2, dateKey: "2026-12-09", recentRecords: [...TRAIN, ...fresh] });
    assert.deepStrictEqual(warns, []);
    assert.strictEqual(rep.decision.promote, true); assert.ok(rep.promotedToday && rep.promotedToday.fromVersion === 33 && rep.promotedToday.toVersion === 34);
    const champNow = mock.getJSON("learn:weights");
    assert.strictEqual(champNow.version, 34); assert.strictEqual(champNow.updatedAt, NIGHT2.toISOString());
    assert.ok(!("challenger" in champNow), "王者に管理用の欄が写っている");
    assert.strictEqual(ch.sameModel(champNow, CHAL1), true, "王者が挑戦者の重みになっていない");
    assert.strictEqual(ch.sameModel(champNow, CHAMP), false);
    const hist = mock.list("learn:weights:history");
    assert.strictEqual(hist.length, 1); const h = hist[0];
    assert.strictEqual(h.method, "challenger_promoted"); assert.strictEqual(h.adopted, true); assert.strictEqual(h.gate, "duel"); assert.strictEqual(h.sampleSize, 450);
    assert.strictEqual(h.oldWeights.version, 33); assert.strictEqual(h.newWeights.version, 34); assert.ok(/新しい王者/.test(h.note));
    assert.ok(h.duel && h.duel.n === 450 && h.duel.days === 30 && typeof h.duel.z === "number");
    const promos = mock.list(ch.PROMOTIONS_KEY);
    assert.strictEqual(promos.length, 1); assert.strictEqual(promos[0].gen, GEN1); assert.strictEqual(promos[0].n, 450); assert.strictEqual(promos[0].date, "2026-12-09");
    // 挑戦者は新しい王者から学び直す
    const reborn = mock.getJSON(ch.CHALLENGER_KEY);
    assert.strictEqual(reborn.challenger.gen, NIGHT2.toISOString()); assert.strictEqual(reborn.challenger.nights, 0); assert.strictEqual(reborn.challenger.bornReason, "promoted");
    assert.strictEqual(reborn.challenger.bornFromVersion, 34); assert.strictEqual(ch.sameModel(reborn, champNow), true, "学び直しの出発点が新しい王者でない");
    assert.strictEqual(rep.state.gen, NIGHT2.toISOString()); assert.strictEqual(rep.state.championVersion, 34); assert.strictEqual(rep.learned, null, "交代した晩は学ばない");
    // 次の晩: 前の系統の成績(同じ記録)では、もう交代しない(根拠の使い回しをしない)
    const NIGHT3 = new Date("2026-12-10T03:00:00.000Z");
    const rep3 = await ch.runNightly(depsOf(mock, warns), { runAt: NIGHT3, dateKey: "2026-12-10", recentRecords: [...TRAIN, ...fresh] });
    assert.strictEqual(rep3.decision.promote, false); assert.strictEqual(rep3.duel30.n, 0, "前の系統の試合を数えている");
    assert.strictEqual(mock.getJSON("learn:weights").version, 34); assert.strictEqual(rep3.learned.ran, true); assert.strictEqual(rep3.state.nights, 1);
    const list = await ch.readPromotions({ upstashEnabled: true, upstashCmd: mock.upstashCmd }, 10);
    assert.strictEqual(list.available, true); assert.strictEqual(list.items.length, 1); assert.strictEqual(list.items[0].toVersion, 34);
  });
  await t("C5 交代しない: 200試合に届かない・30日より前の試合・的中率が許容を超えて低い・王者と同じ重み、のどれでも交代しない(その晩は学ぶ)", async () => {
    const NIGHT2 = new Date("2026-12-09T03:00:00.000Z");
    const run = async (recent, chal) => {
      const mock = createMockRedis();
      mock.store.set("learn:weights", JSON.stringify(CHAMP)); mock.store.set(ch.CHALLENGER_KEY, JSON.stringify(chal || CHAL1));
      const rep = await ch.runNightly(depsOf(mock), { runAt: NIGHT2, dateKey: "2026-12-09", recentRecords: recent });
      return { rep, mock };
    };
    const few = await run([...TRAIN, ...duelRecords(199, 22, "2026-12-09T00:00:00Z", samePick)]);
    assert.strictEqual(few.rep.decision.promote, false); assert.strictEqual(few.rep.decision.checks.enough, false); assert.ok(/199件/.test(few.rep.decision.reasonJa));
    assert.strictEqual(few.mock.getJSON("learn:weights").version, 33); assert.strictEqual(few.rep.learned.ran, true); assert.strictEqual(few.rep.state.nights, 2);
    assert.strictEqual(few.mock.getJSON(ch.CHALLENGER_KEY).challenger.gen, GEN1, "交代しない晩に系統が変わっている");
    const old = await run([...TRAIN, ...duelRecords(450, 23, "2026-11-01T00:00:00Z", samePick)]);
    assert.strictEqual(old.rep.duel30.n, 0, "30日より前の試合を数えている"); assert.strictEqual(old.rep.decision.promote, false);
    // 的中率: 挑戦者の勝敗を一部わざと外させる(確率は良いまま)
    let k = 0;
    const worseAcc = await run([...TRAIN, ...duelRecords(450, 24, "2026-12-09T00:00:00Z", (r) => { samePick(r); if (r.correct && k < 6) { k++; r.challenger.predictedWinner = r.actualWinner === "home" ? "away" : "home"; r.marketScores.duel = ch.scoreDuel(r); } })]);
    assert.strictEqual(worseAcc.rep.decision.checks.zOk, true); assert.strictEqual(worseAcc.rep.decision.checks.accOk, false);
    assert.strictEqual(worseAcc.rep.decision.promote, false); assert.ok(/許容幅/.test(worseAcc.rep.decision.reasonJa)); assert.strictEqual(worseAcc.mock.getJSON("learn:weights").version, 33);
    assert.strictEqual(worseAcc.mock.list("learn:weights:history").length, 0);
    // 王者と同じ重みの挑戦者(生まれた晩に学べなかったとき)は、成績の数字が何であれ交代しない
    const same = await run([...TRAIN, ...duelRecords(450, 25, "2026-12-09T00:00:00Z", samePick)], withMeta(CHAMP, GEN1, 0));
    assert.strictEqual(same.rep.decision.promote, false); assert.strictEqual(same.mock.getJSON("learn:weights").version, 33);
  });
  await t("C6 保存に失敗した晩: 王者の書き込みに失敗したら交代しない(成功と報告しない)。挑戦者の書き込みに失敗したら saved:false", async () => {
    const NIGHT2 = new Date("2026-12-09T03:00:00.000Z");
    const fresh = duelRecords(450, 21, "2026-12-09T00:00:00Z", samePick);
    const mock = createMockRedis(); const warns = [];
    mock.store.set("learn:weights", JSON.stringify(CHAMP)); mock.store.set(ch.CHALLENGER_KEY, JSON.stringify(CHAL1));
    mock.state.failSetKey = "learn:weights";
    const rep = await ch.runNightly(depsOf(mock, warns), { runAt: NIGHT2, recentRecords: [...TRAIN, ...fresh] });
    assert.strictEqual(rep.decision.promote, false); assert.strictEqual(rep.promotedToday, null); assert.ok(/保存に失敗/.test(rep.decision.reasonJa));
    assert.strictEqual(mock.getJSON("learn:weights").version, 33); assert.strictEqual(mock.list("learn:weights:history").length, 0); assert.strictEqual(mock.list(ch.PROMOTIONS_KEY).length, 0);
    assert.ok(warns.some((w) => /challenger_promotion_write_failed/.test(w)));
    assert.strictEqual(mock.getJSON(ch.CHALLENGER_KEY).challenger.gen, GEN1, "交代できなかったのに系統が変わっている");
    const mock2 = createMockRedis(); const warns2 = [];
    mock2.store.set("learn:weights", JSON.stringify(CHAMP)); mock2.state.failSetKey = ch.CHALLENGER_KEY;
    const rep2 = await ch.runNightly(depsOf(mock2, warns2), { runAt: NIGHT1, recentRecords: TRAIN });
    assert.strictEqual(rep2.learned.saved, false); assert.ok(warns2.some((w) => /challenger_write_failed/.test(w)));
    assert.strictEqual(mock2.store.has(ch.CHALLENGER_KEY), false);
  });
  await t("C7 設定で止める(CHALLENGER=0)・保存先が未設定: 何も読まず、何も書かない", async () => {
    const mock = createMockRedis(); mock.store.set("learn:weights", JSON.stringify(CHAMP));
    await withEnv({ CHALLENGER: "0" }, async () => {
      const rep = await ch.runNightly(depsOf(mock), { runAt: NIGHT1, recentRecords: TRAIN });
      assert.strictEqual(rep.available, false); assert.strictEqual(rep.enabled, false); assert.ok(/CHALLENGER=0/.test(rep.reasonJa));
    });
    assert.strictEqual(mock.calls.length, 0);
    const off = await ch.runNightly({ upstashEnabled: false }, { runAt: NIGHT1, recentRecords: TRAIN });
    assert.strictEqual(off.available, false); assert.ok(/未設定/.test(off.reasonJa));
  });
  await t("C8 本当に上回ったときだけ交代する: 力が同じ挑戦者はめったに交代せず、本当に良い挑戦者はほとんど交代する(合成データを40回ずつ)", () => {
    // 試合ごとの LogLoss の差を、平均 mu・標準偏差 0.25 で 400試合ぶん作る(実際の差のばらつきに近い大きさ)
    const trial = (mu, seed) => {
      const rnd = rng(seed); const recs = [];
      const now = Date.parse("2026-12-08T03:00:00Z");
      for (let i = 0; i < 400; i++) {
        const d = mu + 0.25 * gauss(rnd);
        recs.push({ resolvedAt: new Date(now - (i % 29) * 86400e3 - 3600e3).toISOString(), marketScores: { duel: { gen: "g", champBrier: 0.6, chalBrier: 0.6 - d / 2, champLogLoss: 1.0, chalLogLoss: 1.0 - d, champHit: i % 2 === 0, chalHit: i % 2 === 0, changed: false } } });
      }
      return ch.decidePromotion(ch.duelStats(recs, { nowMs: now, gen: "g" })).promote;
    };
    let same = 0, better = 0, worse = 0;
    for (let s = 1; s <= 40; s++) { if (trial(0, 1000 + s)) same++; if (trial(0.05, 2000 + s)) better++; if (trial(-0.03, 3000 + s)) worse++; }
    assert.ok(same <= 6, `力が同じなのに交代しすぎ: ${same}/40`);
    assert.ok(better >= 36, `本当に良いのに交代しない: ${better}/40`);
    assert.strictEqual(worse, 0, `悪い挑戦者が交代した: ${worse}/40`);
  });

  await t("C8b 自社予想の記録を読めなかった晩: 「0件」として判定・学習しない。保存先に何も書かず、読めなかったことを理由に書く", async () => {
    const mock = createMockRedis();
    mock.store.set("learn:weights", JSON.stringify(CHAMP));
    const before = JSON.stringify(withMeta({ ...CHAMP, sensitivity: 0.3 }, "2026-11-01T00:00:00.000Z", 9));
    mock.store.set(ch.CHALLENGER_KEY, before);
    const rep = await ch.runNightly({ upstashEnabled: true, upstashCmd: mock.upstashCmd, upstashSetJSON: mock.upstashSetJSON, warn: () => {} }, { runAt: new Date("2026-12-08T00:00:00Z"), dateKey: "2026-12-08", recentRecords: [], recordsReadFailed: true });
    assert.strictEqual(rep.available, false); assert.strictEqual(rep.readFailed, true);
    assert.ok(/自社予想の記録を読み出せなかったため、今回は挑戦者の判定も学習も行っていません\(記録が無いという意味ではありません\)。$/.test(rep.reasonJa), rep.reasonJa);
    assert.strictEqual(mock.calls.length, 0, "記録を読めなかった晩に、保存先に触っている: " + JSON.stringify(mock.calls.map((c) => c[0] + " " + c[1])));
    assert.strictEqual(mock.store.get(ch.CHALLENGER_KEY), before);
    // 読めた晩で本当に0件のときは、今までどおり(学習に必要な件数に足りない、と書く)
    const rep0 = await ch.runNightly({ upstashEnabled: true, upstashCmd: mock.upstashCmd, upstashSetJSON: mock.upstashSetJSON, warn: () => {} }, { runAt: new Date("2026-12-08T00:00:00Z"), dateKey: "2026-12-08", recentRecords: [] });
    assert.strictEqual(rep0.available, true); assert.ok(/0件で、挑戦者の学習に必要な30件に達していません/.test(rep0.learned.reasonJa), JSON.stringify(rep0.learned));
  });
  await t("C8c 同じ日に学習が2回走った日の合算: 状態・判定は実際に判定できた、あとの回の値。今日の件数(同居・採点・計算の確かめ)は合算する", () => {
    const run1 = { available: true, state: { nights: 3 }, decision: { promote: false }, today: { stamped: 12, scored: 20, pipelineChecked: 12, pipelineMismatch: 0 } };
    const run2 = { available: true, state: { nights: 4 }, decision: { promote: false }, today: { stamped: 3, scored: 1, pipelineChecked: 3, pipelineMismatch: 1 } };
    const m = dj.mergeChallengerToday(run1, run2);
    assert.deepStrictEqual(m.today, { stamped: 15, scored: 21, pipelineChecked: 15, pipelineMismatch: 1 }); assert.strictEqual(m.state.nights, 4);
    // あとの回が読めなかった(available: false)とき: 前の回の値を残す。件数は合算(あとの回の件数が無ければ、前の回のまま)
    const failed = { available: false, readFailed: true, reasonJa: "x", today: { stamped: 2, scored: null, pipelineChecked: 2, pipelineMismatch: 0 } };
    const m2 = dj.mergeChallengerToday(run1, failed);
    assert.strictEqual(m2.available, true); assert.strictEqual(m2.state.nights, 3); assert.deepStrictEqual(m2.today, { stamped: 14, scored: 20, pipelineChecked: 14, pipelineMismatch: 0 });
    assert.strictEqual(dj.mergeChallengerToday(null, run2), run2); assert.strictEqual(dj.mergeChallengerToday(run1, null), run1); assert.strictEqual(dj.mergeChallengerToday(null, null), null);
    assert.deepStrictEqual(dj.mergeChallengerToday({ available: true, today: { stamped: null, scored: null, pipelineChecked: null, pipelineMismatch: null } }, { available: true, today: { stamped: null, scored: 2, pipelineChecked: null, pipelineMismatch: null } }).today, { stamped: null, scored: 2, pipelineChecked: null, pipelineMismatch: null });
    // v103 より前の成長ログ(挑戦者の欄が無い)と合算しても壊れない
    const merged = dj.mergeGrowthLogs({ date: "2026-12-08", runsToday: 1 }, { date: "2026-12-08", challenger: run2 });
    assert.deepStrictEqual(merged.challenger, run2); assert.strictEqual(merged.preKickPromotion, null);
  });
  await t("C9 王者の計算の形(足し算/掛け算)が変わった晩: 挑戦者は王者から作り直す(系統も新しくする。重みの意味が合わないため)", async () => {
    const mock = createMockRedis();
    const champMult = { ...CHAMP, modelForm: "mult", version: 40 };
    mock.store.set("learn:weights", JSON.stringify(champMult));
    mock.store.set(ch.CHALLENGER_KEY, JSON.stringify(withMeta({ ...CHAMP, sensitivity: 0.3, modelForm: "add" }, "2026-11-01T00:00:00.000Z", 9)));
    const rep = await ch.runNightly({ upstashEnabled: true, upstashCmd: mock.upstashCmd, upstashSetJSON: mock.upstashSetJSON, warn: () => {} }, { runAt: new Date("2026-12-08T00:00:00Z"), dateKey: "2026-12-08", recentRecords: TRAIN });
    assert.strictEqual(rep.available, true); assert.strictEqual(rep.decision.promote, false);
    const saved = mock.getJSON(ch.CHALLENGER_KEY);
    assert.strictEqual(saved.modelForm, "mult", "王者と違う計算の形のまま学び続けている");
    assert.strictEqual(saved.challenger.gen, "2026-12-08T00:00:00.000Z", "系統が新しくなっていない"); assert.strictEqual(saved.challenger.bornReason, "champion_form_changed");
    assert.strictEqual(saved.challenger.bornFromVersion, 40); assert.strictEqual(rep.duel30, null, "前の系統の成績を持ち越している");
    assert.deepStrictEqual(mock.getJSON("learn:weights"), champMult, "王者に触っている");
  });

  console.log("■ D. 毎日の学習(runDailyLearning)への組み込み");
  // 日時は最初に1回だけ決める(2回の実行で、試合の日時が1ミリ秒でも違うと「王者の記録は同じ」を比べられない)
  const T0 = Date.now();
  const FX = (id, daysAhead) => ({ fixture: { id, date: new Date(T0 + daysAhead * 86400e3).toISOString(), status: { short: "NS" } }, teams: { home: { id: 100, name: "Home FC" }, away: { id: 2, name: "Away FC" } }, goals: { home: null, away: null }, league: { id: 39, name: "Premier League", country: "England" } });
  const apiWith = (fixtureId, resolved) => async (endpoint, params) => {
    if (endpoint === "/teams") return { response: [{ team: { id: 100, name: params.search } }] };
    if (endpoint === "/fixtures" && params.id) {
      const r = resolved && resolved[String(params.id)];
      return r ? { response: [{ fixture: { id: Number(params.id), status: { short: "FT" } }, goals: r, score: { fulltime: r }, teams: { home: { id: 100 }, away: { id: 2 } } }] } : { response: [] };
    }
    if (endpoint === "/fixtures" && params.next) return { response: [FX(fixtureId, 1)] };
    if (endpoint === "/fixtures" && params.last) {
      const list = []; for (let i = 0; i < 10; i++) list.push({ fixture: { id: 1000 + i, date: new Date(T0 - (i + 1) * 86400e3).toISOString(), status: { short: "FT" } }, teams: { home: { id: 100 }, away: { id: 2 } }, goals: { home: i < 5 ? 3 : 0, away: i < 5 ? 0 : 1 } });
      return { response: list };
    }
    return { response: [] };
  };
  const seedStore = (mock, champion, challenger) => {
    mock.store.set("learn:weights", JSON.stringify(champion));
    mock.store.set("learn:ownpred:recent", TRAIN.map((r) => JSON.stringify(r)));
    mock.store.set("learn:ownpred:resolved", String(TRAIN.length)); mock.store.set("learn:ownpred:correct", String(Math.round(TRAIN.length / 2)));
    if (challenger) mock.store.set(ch.CHALLENGER_KEY, JSON.stringify(challenger));
  };
  const RUN_AT = new Date(T0); // 実際の「いま」(キックオフはあす)
  let recPlain = null, recWith = null, growthWith = null, mockWith = null, championAfterPlain = null;
  await t("D1 挑戦者がまだ無い日: 王者だけで予想し、記録に挑戦者は同居しない。その晩に挑戦者が生まれる。王者の計算の確かめは食い違い0", async () => {
    const mock = createMockRedis(); seedStore(mock, CHAMP, null);
    const out = await dj.runDailyLearning({ callApiFootball: apiWith(424242), resolveTeamId: async () => 100, upstashEnabled: true, ...mock, now: () => RUN_AT });
    assert.strictEqual(out.ok, true, JSON.stringify(out.errors || []).slice(0, 300));
    recPlain = mock.getJSON("learn:ownpred:424242");
    championAfterPlain = mock.getJSON("learn:weights");
    assert.ok(recPlain, "予想が保存されていない: " + JSON.stringify((out.errors || []).slice(0, 5)));
    assert.ok(!("challenger" in recPlain), "挑戦者が無い日に同居している");
    const g = mock.getJSON("learn:growthlog:latest");
    assert.ok(g.challenger && g.challenger.available === true, "成長ログに挑戦者の欄が無い: " + JSON.stringify(g.challenger));
    assert.strictEqual(g.challenger.today.stamped, 0); assert.ok(g.challenger.today.pipelineChecked >= 1); assert.strictEqual(g.challenger.today.pipelineMismatch, 0, "王者の計算が、同じ手順の関数と食い違っている");
    assert.strictEqual(g.challenger.state.nights, 1); assert.ok(Array.isArray(g.challenger.promotions) && g.challenger.promotions.length === 0);
    const saved = mock.getJSON(ch.CHALLENGER_KEY);
    assert.ok(saved && saved.challenger && saved.challenger.nights === 1, "挑戦者が保存されていない");
    assert.ok(!(g.warnings && Array.isArray(g.warnings.items) && g.warnings.items.some((w) => /challenger/.test(JSON.stringify(w)))), "挑戦者まわりの痕跡が出ている: " + JSON.stringify(g.warnings));
  });
  await t("D2 挑戦者がある日: 同じ試合の記録に、挑戦者の勝敗・確率が同居する。王者の記録は、挑戦者が無い日と1ビットも違わない", async () => {
    const mock = createMockRedis(); seedStore(mock, CHAMP, CHAL1); mockWith = mock;
    const out = await dj.runDailyLearning({ callApiFootball: apiWith(424242), resolveTeamId: async () => 100, upstashEnabled: true, ...mock, now: () => RUN_AT });
    assert.strictEqual(out.ok, true, JSON.stringify(out.errors || []).slice(0, 300));
    recWith = mock.getJSON("learn:ownpred:424242");
    assert.ok(recWith && recWith.challenger, "挑戦者が同居していない");
    assert.strictEqual(recWith.challenger.gen, GEN1); assert.strictEqual(recWith.challenger.v, 1);
    assert.ok(["home", "draw", "away"].includes(recWith.challenger.predictedWinner));
    const want = ch.entryFor(recWith.features, { ...W0, ...CHAL1 }, { marketImplied: recWith.marketImplied, apifbImplied: recWith.apifbImplied, leagueId: recWith.leagueId });
    assert.deepStrictEqual(recWith.challenger, want, "同居している値が、挑戦者の重みで計算した値と違う");
    const strip = (r) => { const c = JSON.parse(JSON.stringify(r)); delete c.challenger; return c; };
    assert.deepStrictEqual(strip(recWith), strip(recPlain), "王者の記録が、挑戦者の有無で変わっている");
    growthWith = mock.getJSON("learn:growthlog:latest");
    assert.strictEqual(growthWith.challenger.today.stamped, 1); assert.strictEqual(growthWith.challenger.today.pipelineMismatch, 0);
    assert.strictEqual(growthWith.challenger.state.gen, GEN1); assert.strictEqual(growthWith.challenger.state.nights, 2, "その晩も学んで2晩めになる");
    assert.ok(growthWith.challenger.duel30 && growthWith.challenger.duel30.n === 0); assert.strictEqual(growthWith.challenger.decision.promote, false);
    // 王者そのもの(その晩のいつもの学習の結果)も、挑戦者の有無で1ビットも変わらない。挑戦者は王者の保存先に書かない
    assert.deepStrictEqual(mock.getJSON("learn:weights"), championAfterPlain, "王者の重みが、挑戦者の有無で変わっている");
    assert.ok(!("challenger" in mock.getJSON("learn:weights")), "王者の重みに挑戦者の印が付いている");
    const hist = mock.list("learn:weights:history");
    assert.ok(!hist.some((h) => h && h.method === "challenger_promoted"), "交代していないのに、交代の履歴がある");
    // 予想1件あたりの保存先のコマンドは増えない(挑戦者の読み出しは、予想のループの前に1回だけ)
    assert.strictEqual(mock.count("GET", ch.CHALLENGER_KEY), 2, "挑戦者の重みの GET は、予想の前の1回+毎晩の手続きの1回");
  });
  await t("D3 答え合わせ: 試合が終わると、王者と挑戦者を同じ試合で採点して記録に残し、その日の集計に積む", async () => {
    const mock = mockWith;
    // きのうの予想だったことにして(キックオフを3時間前に)、結果を返す
    const rec = mock.getJSON("learn:ownpred:424242");
    rec.kickoff = new Date(T0 - 3 * 3600e3).toISOString();
    mock.store.set("learn:ownpred:424242", JSON.stringify(rec));
    const later = new Date(T0 + 60 * 1000);
    const out = await dj.runDailyLearning({ callApiFootball: apiWith(525252, { "424242": { home: 2, away: 0 } }), resolveTeamId: async () => 100, upstashEnabled: true, ...mock, now: () => later });
    assert.strictEqual(out.ok, true, JSON.stringify(out.errors || []).slice(0, 300));
    const done = mock.getJSON("learn:ownpred:424242");
    assert.strictEqual(done.resolved, true); assert.strictEqual(done.actualWinner, "home");
    const d = done.marketScores && done.marketScores.duel;
    assert.ok(d, "採点結果に王者と挑戦者の比較が無い: " + JSON.stringify(done.marketScores && Object.keys(done.marketScores)));
    assert.deepStrictEqual(d, ch.scoreDuel(done));
    assert.strictEqual(d.gen, GEN1); assert.strictEqual(d.champHit, done.predictedWinner === "home"); assert.strictEqual(d.chalHit, done.challenger.predictedWinner === "home");
    assert.strictEqual(done.marketScores.leagueId, 39, "採点結果に大会の番号が無い");
    const dateKey = later.toISOString().slice(0, 10);
    const agg = mock.getJSON(`${acc.ACCURACY_KEY_PREFIX}${dateKey}`);
    assert.ok(agg && agg.oneX2 && agg.oneX2.duel && agg.oneX2.duel.n === 1, "日次の集計に積まれていない: " + JSON.stringify(agg && agg.oneX2 && agg.oneX2.duel));
    const sum = acc.summarizeAccuracy(agg).markets.oneX2.duel;
    assert.strictEqual(sum.measurable, true); assert.strictEqual(sum.n, 1);
    assert.ok(Math.abs(sum.champion.avgLogLoss - d.champLogLoss) < 1e-4 && Math.abs(sum.challenger.avgLogLoss - d.chalLogLoss) < 1e-4);
    const g = mock.getJSON("learn:growthlog:latest");
    assert.strictEqual(g.challenger.today.scored, 1);
    assert.strictEqual(g.challenger.duel30.n, 1, "直近30日・いまの系統の比較に入っていない");
    // 記録の写し(学習用の一覧)にも採点が入っている = 次の晩の判定が読める
    const recent = mock.list("learn:ownpred:recent");
    assert.ok(recent.some((r) => r.fixtureId === 424242 && r.marketScores && r.marketScores.duel), "学習用の一覧に採点が入っていない");
  });
  await t("D4 日次の集計: 合算・要約・z の計算が、試合ごとの差から計算した値と合う。v103 より前の集計と合算しても壊れない", () => {
    const mk = (cl, xl, cHit, xHit) => ({ markets: { oneX2: { hit: cHit, brier: 0.5, logLoss: cl, confidence: 0.5, predicted: "home", actual: cHit ? "home" : "away", probs: { homeWin: 0.5, draw: 0.3, awayWin: 0.2 } } }, league: "L", duel: { gen: "g", champBrier: 0.5, chalBrier: 0.45, champLogLoss: cl, chalLogLoss: xl, champHit: cHit, chalHit: xHit, changed: cHit !== xHit } });
    const day1 = acc.buildDailyAccuracy([mk(1.0, 0.9, true, true), mk(1.2, 0.8, false, true)]);
    const day2 = acc.buildDailyAccuracy([mk(0.9, 1.0, true, false), mk(1.1, 1.0, true, true), mk(0.7, 0.7, true, true)]);
    const old = acc.buildDailyAccuracy([{ markets: { oneX2: { hit: true, brier: 0.4, logLoss: 0.8, confidence: 0.6, predicted: "home", actual: "home", probs: { homeWin: 0.6, draw: 0.2, awayWin: 0.2 } } }, league: "L" }]);
    assert.strictEqual(old.oneX2.duel, undefined, "挑戦者の採点が無い日に、空の入れ物を作らない");
    const merged = acc.mergeDailyAccuracy(acc.mergeDailyAccuracy(day1, old), day2);
    assert.strictEqual(merged.oneX2.duel.n, 5); assert.strictEqual(merged.oneX2.n, 6);
    const s = acc.summarizeDuel(merged.oneX2.duel);
    const ps = cvg.pairedStats([0.1, 0.4, -0.1, 0.1, 0]);
    assert.ok(Math.abs(s.logLossGain - ps.gain) < 1e-5, `${s.logLossGain} vs ${ps.gain}`); assert.ok(Math.abs(s.z - ps.z) < 0.01, `${s.z} vs ${ps.z}`); assert.ok(Math.abs(s.se - ps.se) < 1e-5);
    assert.strictEqual(s.champion.hits, 4); assert.strictEqual(s.challenger.hits, 4); assert.strictEqual(s.accDeltaPt, 0); assert.strictEqual(s.changed, 2);
    assert.ok(Number.isFinite(s.champion.skill.logLossSkillPct) && Number.isFinite(s.challenger.skill.brierSkillPct), "技能スコアが無い");
    assert.strictEqual(acc.summarizeDuel(undefined).measurable, false); assert.ok(/v103/.test(acc.summarizeDuel(null).reasonJa));
    assert.strictEqual(acc.summarizeAccuracy(old).markets.oneX2.duel.measurable, false);
    assert.strictEqual(acc.summarizeDuel({ ...acc.emptyDuel(), n: 1, dLogLoss: 0.1, dLogLossSq: 0.01 }).z, null, "1試合では z を出さない");
  });

  console.log("■ E. 変更履歴の表示・日次レポート・書き方の決まり");
  await t("E1 重みの変更履歴: 交代は「挑戦者モデルとの交代」として、記録にある理由のまま表示する(的中率が上がったという文を作らない)", () => {
    const d = pm.describeWeightsHistoryEntry({ date: "2026-12-09", adopted: true, method: "challenger_promoted", gate: "duel", oldWeights: CHAMP, newWeights: { ...CHAMP, sensitivity: 0.37, marketBlend: 0.65, version: 34 }, oldAccuracy: 55, newAccuracy: 54.8, oldLogLoss: 0.98, newLogLoss: 0.96, sampleSize: 450, note: "直近30日の450試合で、挑戦者は LogLoss を0.02改善し(z=2.5)、的中率の差は-0.2ptでした。条件をすべて満たしたため、挑戦者を新しい王者にしました。" });
    assert.strictEqual(d.methodLabelJa, "挑戦者モデルとの交代"); assert.strictEqual(d.adopted, true);
    assert.ok(/新しい王者/.test(d.reason), d.reason); assert.ok(!/的中率が.*上がったため/.test(d.reason));
    assert.ok(d.bullets.some((b) => /フォーム/.test(b)) && d.bullets.some((b) => /市場ブレンド/.test(b)), JSON.stringify(d.bullets));
    const noNote = pm.describeWeightsHistoryEntry({ date: "x", adopted: true, method: "challenger_promoted", oldWeights: CHAMP, newWeights: CHAMP });
    assert.ok(/実測の比較/.test(noNote.reason));
    const sum = pm.buildLearningSummary([{ date: "2026-12-09", adopted: true, method: "challenger_promoted", oldWeights: CHAMP, newWeights: { ...CHAMP, sensitivity: 0.4 }, note: "理由。" }], 5);
    assert.strictEqual(sum.length, 1); assert.strictEqual(sum[0].methodLabelJa, "挑戦者モデルとの交代");
  });
  // ---- サーバー(日次レポート) ----
  process.env.PORT = "0"; // 空いている番号を選ばせる(ほかの検査・手元のサーバーとぶつからない)
  process.env.UPSTASH_REDIS_REST_URL = "http://127.0.0.1:1"; process.env.UPSTASH_REDIS_REST_TOKEN = "test";
  process.env.API_FOOTBALL_KEY = ""; process.env.ANTHROPIC_API_KEY = "";
  process.env.LINEUP_WATCH = "0"; process.env.SELF_HEAL_DAILY_LEARNING = "0";
  const srv = require(path.join(S, "server.js"));
  const sm = createMockRedis();
  srv.__setTestHooks({ upstashCmd: sm.upstashCmd, upstashGetJSON: sm.upstashGetJSON, upstashSetJSON: sm.upstashSetJSON, callApiFootball: async () => ({ response: [] }) });
  await new Promise((r) => setTimeout(r, 300));
  const port = () => srv.server.address().port;
  const req = (p) => new Promise((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port: port(), path: p, method: "GET" }, (res) => { let d = ""; res.on("data", (c) => d += c); res.on("end", () => { let j = null; try { j = JSON.parse(d); } catch (e) { /* JSON でない応答は body:null で返す */ } resolve({ status: res.statusCode, body: j, raw: d }); }); });
    r.on("error", reject); r.end();
  });
  await t("E2 日次レポート: challenger(状態・比較・判定・学習・交代の履歴)と preKickPromotion が載る。?only= で、その項目だけを取り出せる", async () => {
    const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
    sm.store.set("learn:growthlog:latest", JSON.stringify({ ...growthWith, date: today }));
    sm.store.set("learn:weights", JSON.stringify(CHAMP));
    const full = await req(`/api/learning/daily-report?t=${Date.now()}`);
    assert.strictEqual(full.status, 200); assert.strictEqual(full.body.ok, true);
    assert.ok(full.body.challenger && full.body.challenger.available === true, "challenger が無い");
    assert.strictEqual(full.body.challenger.state.gen, GEN1); assert.ok(full.body.challenger.decision && typeof full.body.challenger.decision.reasonJa === "string");
    assert.ok(full.body.challenger.rule && full.body.challenger.rule.minN === 200);
    assert.ok(full.body.preKickPromotion && full.body.preKickPromotion.gate && full.body.preKickPromotion.sinceBoot, "preKickPromotion が無い");
    assert.strictEqual(full.body.preKickPromotion.gate.on, false);
    const only = await req(`/api/learning/daily-report?only=challenger,weightsNow.version,accuracy.last30Days,nope.deep,preKickPromotion.gate.on&t=${Date.now()}`);
    assert.strictEqual(only.status, 200); assert.strictEqual(only.body.ok, true);
    assert.deepStrictEqual(only.body.only, ["challenger", "weightsNow.version", "accuracy.last30Days", "nope.deep", "preKickPromotion.gate.on"]);
    assert.deepStrictEqual(Object.keys(only.body).sort(), ["date", "degraded", "generatedAt", "isToday", "ok", "only", "parts"]);
    assert.deepStrictEqual(only.body.parts.challenger, full.body.challenger, "取り出した項目が全文と違う");
    assert.strictEqual(only.body.parts["weightsNow.version"], 33); assert.strictEqual(only.body.parts["nope.deep"], null); assert.strictEqual(only.body.parts["preKickPromotion.gate.on"], false);
    assert.ok("accuracy.last30Days" in only.body.parts);
    assert.ok(only.raw.length < full.raw.length / 2, `小さくなっていない: ${only.raw.length} / ${full.raw.length}`);
    // 形の違う指定は無視して全文を返す(エラーにしない)
    const junk = await req(`/api/learning/daily-report?only=${encodeURIComponent("../etc,<x>,a..b")}&t=${Date.now()}`);
    assert.strictEqual(junk.status, 200); assert.ok(junk.body.challenger && !junk.body.parts, "形の違う指定で全文が返っていない");
    const P = srv.__v103ForTest.pickDailyReportParts;
    assert.deepStrictEqual(P({ ok: true, a: { b: [1, 2] }, z: 0 }, ["a.b", "z", "a.b.c", "__proto__.x"]).parts, { "a.b": [1, 2], z: 0, "a.b.c": null, "__proto__.x": null });
  });
  await t("E3 書き方の決まり: 新しい学習の部品に黙った catch が無い。毎晩の手続きは、王者の学習がすべて終わったあと・成長ログの前に呼ばれる", () => {
    for (const f of ["learning/challenger.js", "learning/drawLeague.js", "learning/lineupWatch.js", "learning/dailyJob.js", "learning/modelTuning.js", "learning/predictionModel.js", "learning/cvGate.js", "learning/probCalibration.js", "learning/modelBacktest.js", "learning/duelLeaderboard.js", "learning/selfImprovement.js", "learning/leagueKnowledge.js"]) {
      const src = fs.readFileSync(path.join(S, f), "utf8");
      assert.strictEqual((src.match(/catch \(e\) \{ \/\*/g) || []).length, 0, f + " に黙った catch がある");
      assert.strictEqual((src.match(/catch \(e\) \{\s*\}/g) || []).length, 0, f + " に空の catch がある");
    }
    const src = fs.readFileSync(path.join(S, "learning", "dailyJob.js"), "utf8");
    const iTiers = src.indexOf("let confidenceTiersToday = null;"), iCh = src.indexOf("challengerMod.runNightly("), iStage5 = src.indexOf('await stage("⑤ 知識ベース更新と成長ログ");');
    assert.ok(iTiers > 0 && iCh > iTiers && iStage5 > iCh, "挑戦者の手続きの場所が違う");
    assert.ok(src.indexOf("apifbBlendFitToday = fitA;") < iCh && src.indexOf("modelTuning = await tuneModelOnHistory(") < iCh, "王者の学習より前に呼んでいる");
    // 挑戦者の重みの読み出しは、予想のループの前に1回だけ
    const iRead = src.indexOf('upstashCmd(["GET", challengerMod.CHALLENGER_KEY])'), iLoop = src.indexOf("for (const team of (storedWeightsReadError ? [] : predictionPool)) {");
    assert.ok(iRead > 0 && iRead < iLoop && src.indexOf("challengerMod.CHALLENGER_KEY", iRead + 60) === -1, "挑戦者の重みをループの中で読んでいる");
  });
  await t("E4 画面の形: 「王者と挑戦者」の比較の表と「群ごとの数字」は、スマホの幅でも横にはみ出さない作り(列の幅を割合で決める・数字は途中で折らない・横に動かす入れ物を使わない)", () => {
    // 実際のブラウザ(幅 390px)で、「差」の列が画面の外へ出ていた(表の中を横に動かさないと見えなかった)。作りを固定する
    const html = fs.readFileSync(path.join(S, "index.html"), "utf8");
    const i0 = html.indexOf("const chgDuel = (d, labelJa) => {"), i1 = html.indexOf("const chgMoves = ", i0);
    assert.ok(i0 > 0 && i1 > i0, "比較の表の部品が見つからない");
    const duel = html.slice(html.lastIndexOf("const chgTd = ", i0), i1);
    assert.ok(duel.includes("table-layout:fixed") && duel.includes("width:100%") && duel.includes("max-width:440px"), "表の幅が、割合で決まる形になっていない");
    assert.ok(/<colgroup>(<col style="width:\d+%">){4}<\/colgroup>/.test(duel), "4つの列の幅が決まっていない");
    const widths = (duel.match(/<col style="width:(\d+)%">/g) || []).map((x) => Number(x.match(/(\d+)%/)[1]));
    assert.strictEqual(widths.reduce((a, b) => a + b, 0), 100, "列の幅の合計が 100% でない");
    assert.ok(!duel.includes("overflow-x:auto"), "横に動かす入れ物を使っている(列が画面の外へ出る)");
    assert.ok(/const chgTd = [^\n]*white-space:nowrap;/.test(duel), "数字のマスが、途中で折れうる");
    assert.ok(/z=\$\{v3Z\(d\.z\)\}<\/div>/.test(duel), "z を、差の下の行に分けていない");
    // 群ごとの数字: 7列の表をやめて、群ごとに3行で出す
    const j0 = html.indexOf("<span>群ごとの数字を見る</span>"), j1 = html.indexOf("ρ のずれ・引き分け帯は、いま予想に使っている値です", j0);
    assert.ok(j0 > 0 && j1 > j0);
    const groups = html.slice(j0, j1);
    assert.ok(!groups.includes("<table") && !groups.includes("overflow-x:auto") && !groups.includes("white-space:nowrap"), "群ごとの数字が、横に長い表のまま");
    for (const label of ["大会の数", "試合数", "引分実際", "引分予想", "ρ のずれ(使用中)", "引き分け帯(使用中)"]) assert.ok(groups.includes(`<span>${label}</span>`), "項目が無い: " + label);
  });

  console.log(`\n=== 結果: ${pass}件成功 / ${fail}件失敗 ===`);
  try { srv.server.close(); } catch (e) { console.log("(サーバーの後片づけに失敗: " + (e && e.message) + ")"); }
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error("FATAL", e); process.exit(1); });
