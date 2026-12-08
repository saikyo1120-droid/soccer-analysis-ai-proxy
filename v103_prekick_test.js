"use strict";
/**
 * v103(2026年12月)・★6「直前版の昇格」の検証
 * ----------------------------------------------------------------------------
 * 朝の予想と、キックオフ直前の再計算(確定スタメン+直前オッズ = 直前版)を同じ試合で採点してきた実測をもとに、
 * 直前版のほうが確率の質(Brier)が偶然でなく良く、的中も朝の予想より多い状態のときだけ、キックオフ前に公式の予想を直前版に差し替える。
 * ここで確かめること:
 *   A. 部品: 朝の版の取り出し・直前版の確率(小数4桁)・朝版 vs 直前版の採点(差し替えたあとも朝の版と比べる)
 *   B. 差し替え(純関数): 条件(未解決・キックオフ前・直前版あり)・置き換えるもの/変えないもの・朝の版の残し方・自信ランクの付け直し・較正
 *   C. 関門: 始める条件・続ける条件・止める条件・件数不足・設定で止める
 *   D. サーバー(直前の観測): 関門が開いているときだけ差し替える・対決のピックがある試合は変えない・関門が閉じていれば従来とまったく同じ
 *   E. 対決: ピックした時点の AI の予想を一緒に残し、採点はそれと比べる
 *   F. 毎日の学習: 関門を毎晩判定して保存する・差し替えた試合の採点(朝の版との比較・仮想収支・仮説)・日次の集計
 *   G. 画面に渡す形・同梱(保存先の使用量の文・リーグの番号)
 * 実行: node v103_prekick_test.js
 */
const assert = require("assert");
const path = require("path");
const fs = require("fs");
const S = process.env.SERVER_DIR || __dirname;
const pm = require(path.join(S, "learning", "predictionModel.js"));
const lw = require(path.join(S, "learning", "lineupWatch.js"));
const cvg = require(path.join(S, "learning", "cvGate.js"));
const acc = require(path.join(S, "learning", "accuracyTracker.js"));
const tiers = require(path.join(S, "learning", "confidenceTiers.js"));
const duel = require(path.join(S, "learning", "duelLeaderboard.js"));
const dj = require(path.join(S, "learning", "dailyJob.js"));

let pass = 0, fail = 0;
const t = async (name, fn) => { try { await fn(); pass++; console.log("  ✓ " + name); } catch (e) { fail++; console.log("  ✗ " + name + " — " + (e && e.stack ? e.stack.split("\n").slice(0, 4).join(" | ") : e)); } };
const W0 = { ...pm.EXTENDED_DEFAULT_WEIGHTS };
const WS = { ...W0, homeBase: 1.4, awayBase: 1.2, sensitivity: 0.2, marketBlend: 0.5, rho: 0.05, drawBand: 0.03, version: 35 };
const NOW = Date.parse("2026-12-08T12:00:00.000Z");
const r4 = (v) => Math.round(v * 10000) / 10000;

/** 朝の学習が作る形の予想の記録(オッズあり・市場ブレンド 50%) */
function morningRecord(over) {
  const homeLambda = 1.5, awayLambda = 1.3;
  const marketImplied = { homePct: 44, drawPct: 28, awayPct: 28 };
  const b = pm.applyMarketBlend(homeLambda, awayLambda, WS.rho, marketImplied, WS.marketBlend);
  const rec = {
    fixtureId: 9001, homeTeamEn: "Home FC", awayTeamEn: "Away FC", league: "Premier League", leagueId: 39, leagueCountry: "England",
    homeLambda, awayLambda, features: { formDiff: 0.4 }, weightsSnapshot: WS, weightsVersion: 35,
    predictedWinner: b.predictedWinner,
    finalProbs: { homeWin: r4(b.probs.home), draw: r4(b.probs.draw), awayWin: r4(b.probs.away), source: "market_blend" },
    blendUsed: b.blendUsed, apifbBlendUsed: null, apifbImplied: null,
    marketImplied, odds: { home: 2.2, draw: 3.4, away: 3.5, bookmakerCount: 5 }, marketEdgePt: 1.2, oddsSource: { kind: "single", provider: "api-football" },
    predictedScoreline: pm.mostLikelyScoreline(homeLambda, awayLambda, 6, undefined, b.predictedWinner),
    official: true, learnedCompetition: true,
    kickoff: new Date(NOW + 40 * 60 * 1000).toISOString(), loggedAt: new Date(NOW - 8 * 3600e3).toISOString(),
    resolved: false, actualWinner: null, correct: null, stateHypothesis: "ホームが優位という仮説", originTeamEn: "Home FC",
  };
  rec.tier = tiers.stampFor(rec, null, null);
  return { ...rec, ...(over || {}) };
}
const LINEUPS = { available: true, home: { formation: "4-3-3", startXI: Array.from({ length: 11 }, (_, i) => "H" + i) }, away: { formation: "4-4-2", startXI: Array.from({ length: 11 }, (_, i) => "A" + i) } };
/** 直前のオッズがアウェイ寄りに動いた(朝と勝敗が変わる)/ホーム寄りに動いた(勝敗は同じ) */
const SWING_AWAY = { homePct: 22, drawPct: 24, awayPct: 54 };
const FIRM_HOME = { homePct: 60, drawPct: 22, awayPct: 18 };
const withPreKick = (rec, implied, confirmed) => {
  const pk = lw.buildPreKick({ record: rec, lineups: confirmed === false ? { available: false } : LINEUPS, freshImplied: implied, oddsSource: { kind: "single", provider: "api-football" }, nowMs: NOW });
  return { ...rec, preKickTries: (rec.preKickTries || 0) + 1, preKick: pk };
};

function createMockRedis() {
  const store = new Map(); const calls = []; const state = { failOp: null, failKeyOp: null };
  async function upstashCmd(cmd) {
    const [op, ...a] = cmd; calls.push(cmd.slice());
    if (state.failOp && state.failOp === op) throw new Error("STORE_DOWN_TEST");
    if (state.failKeyOp && state.failKeyOp[0] === op && state.failKeyOp[1] === a[0]) throw new Error("STORE_DOWN_TEST");
    if (op === "GET") return store.has(a[0]) ? store.get(a[0]) : null;
    if (op === "MGET") return a.map((k) => (store.has(k) ? store.get(k) : null));
    if (op === "SET") { const [k, v, ...rest] = a; if (rest.includes("NX") && store.has(k)) return null; store.set(k, v); return "OK"; }
    if (op === "DEL") { let n = 0; for (const k of a) if (store.delete(k)) n++; return n; }
    if (op === "EXPIRE" || op === "PEXPIRE") return 1;
    if (op === "INCR") { const v = (parseInt(store.get(a[0]), 10) || 0) + 1; store.set(a[0], String(v)); return v; }
    if (op === "INCRBY") { const v = (parseInt(store.get(a[0]), 10) || 0) + (parseInt(a[1], 10) || 0); store.set(a[0], String(v)); return v; }
    if (op === "HGETALL") { const h = store.get(a[0]); return h ? Object.entries(h).flat() : []; }
    if (op === "HSET") { const h = store.get(a[0]) || {}; for (let i = 1; i + 1 < a.length; i += 2) h[a[i]] = a[i + 1]; store.set(a[0], h); return 1; }
    if (op === "HLEN") { const h = store.get(a[0]); return h ? Object.keys(h).length : 0; }
    if (op === "HDEL") { const h = store.get(a[0]) || {}; let n = 0; for (const f of a.slice(1)) { if (f in h) { delete h[f]; n++; } } return n; }
    if (op === "ZINCRBY" || op === "ZADD") return 1;
    if (op === "RPUSH" || op === "LPUSH") { const [k, ...vs] = a; const l = store.get(k) || []; for (const v of vs) { if (op === "RPUSH") l.push(v); else l.unshift(v); } store.set(k, l); return l.length; }
    if (op === "LLEN") return (store.get(a[0]) || []).length;
    if (op === "LRANGE") { const l = store.get(a[0]) || []; let s = parseInt(a[1], 10), e = parseInt(a[2], 10); if (s < 0) s = Math.max(0, l.length + s); if (e < 0) e = l.length + e; if (e >= l.length) e = l.length - 1; return (e < 0 || s > e) ? [] : l.slice(s, e + 1); }
    if (op === "LREM") { const l = store.get(a[0]) || []; store.set(a[0], l.filter((v) => v !== a[2])); return 1; }
    if (op === "LTRIM") { const l = store.get(a[0]) || []; let s = parseInt(a[1], 10), e = parseInt(a[2], 10); if (s < 0) s = Math.max(0, l.length + s); if (e < 0) e = l.length + e; store.set(a[0], l.slice(s, e + 1)); return "OK"; }
    return null;
  }
  const upstashGetJSON = async (k) => { try { const r = await upstashCmd(["GET", k]); return r === null ? null : JSON.parse(r); } catch (e) { return null; } };
  const upstashSetJSON = async (k, v) => { try { await upstashCmd(["SET", k, JSON.stringify(v)]); return true; } catch (e) { return false; } };
  const count = (op, key) => calls.filter((c) => c[0] === op && (key === undefined || c[1] === key)).length;
  const getJSON = (k) => (store.has(k) ? JSON.parse(store.get(k)) : null);
  const setJSON = (k, v) => store.set(k, JSON.stringify(v));
  return { store, calls, state, count, getJSON, setJSON, upstashCmd, upstashGetJSON, upstashSetJSON };
}

(async () => {
  console.log("■ A. 部品");
  await t("A1 朝の版: 差し替えていない記録は記録そのもの、差し替えた記録は record.morning(勝敗・確率・較正の前の確率・ブレンド・ランク)", () => {
    const rec = morningRecord();
    const v = lw.morningViewOf(rec);
    assert.strictEqual(v.predictedWinner, rec.predictedWinner); assert.strictEqual(v.finalProbs, rec.finalProbs); assert.strictEqual(v.promoted, false);
    const pro = { ...rec, predictedWinner: "away", finalProbs: { homeWin: 0.2, draw: 0.2, awayWin: 0.6 }, promoted: { at: "x" }, morning: { predictedWinner: "home", finalProbs: rec.finalProbs, rawFinalProbs: { homeWin: 0.5, draw: 0.3, awayWin: 0.2 }, tier: rec.tier } };
    const m = lw.morningViewOf(pro);
    assert.strictEqual(m.predictedWinner, "home"); assert.strictEqual(m.finalProbs, rec.finalProbs); assert.deepStrictEqual(m.rawFinalProbs, { homeWin: 0.5, draw: 0.3, awayWin: 0.2 }); assert.strictEqual(m.promoted, true);
    assert.strictEqual(lw.morningViewOf(null), null);
  });
  await t("A2 直前版: 確率を整数%のほかに小数4桁でも持つ。関門が閉じている間の値(勝敗・整数%・内訳)は v102 までと同じ", () => {
    const rec = morningRecord();
    const pk = lw.buildPreKick({ record: rec, lineups: LINEUPS, freshImplied: SWING_AWAY, oddsSource: { kind: "single", provider: "api-football" }, nowMs: NOW });
    const b = pm.applyMarketBlend(rec.homeLambda, rec.awayLambda, WS.rho, SWING_AWAY, WS.marketBlend);
    assert.strictEqual(pk.blended.predictedWinner, b.predictedWinner); assert.strictEqual(pk.blended.predictedWinner, "away");
    assert.deepStrictEqual(pk.blended.probsPct, { homeWinPct: Math.round(b.probs.home * 100), drawPct: Math.round(b.probs.draw * 100), awayWinPct: Math.round(b.probs.away * 100) });
    assert.deepStrictEqual(pk.blended.probs, { home: r4(b.probs.home), draw: r4(b.probs.draw), away: r4(b.probs.away) });
    assert.strictEqual(pk.blended.marketPct, 50); assert.strictEqual(pk.blended.aiPct, 50); assert.strictEqual(pk.blended.changedFromMorning, true);
    assert.strictEqual(pk.confirmed, true); assert.deepStrictEqual(pk.marketImplied, SWING_AWAY); assert.ok(/公式の予想\(対決・的中率の対象\)は朝の予想のまま/.test(pk.noteJa));
    assert.deepStrictEqual(lw.blendedProbsOf(pk.blended), { home: pk.blended.probs.home / (pk.blended.probs.home + pk.blended.probs.draw + pk.blended.probs.away), draw: pk.blended.probs.draw / (pk.blended.probs.home + pk.blended.probs.draw + pk.blended.probs.away), away: pk.blended.probs.away / (pk.blended.probs.home + pk.blended.probs.draw + pk.blended.probs.away) });
    // 古い記録(整数%だけ)は、整数%から
    assert.deepStrictEqual(lw.blendedProbsOf({ probsPct: { homeWinPct: 50, drawPct: 30, awayWinPct: 20 } }), { home: 0.5, draw: 0.3, away: 0.2 });
    assert.strictEqual(lw.blendedProbsOf({}), null); assert.strictEqual(lw.blendedProbsOf(null), null);
    // 市場ブレンドの比率が 0 の記録・オッズの無い回は、直前版の判定を作らない(従来どおり)
    assert.strictEqual(lw.buildPreKick({ record: { ...rec, weightsSnapshot: { ...WS, marketBlend: 0 } }, lineups: LINEUPS, freshImplied: SWING_AWAY, nowMs: NOW }).blended, null);
    assert.strictEqual(lw.buildPreKick({ record: rec, lineups: LINEUPS, freshImplied: null, nowMs: NOW }).blended, null);
    assert.strictEqual(lw.buildPreKick({ record: rec, lineups: { available: false }, freshImplied: null, nowMs: NOW }), null);
    // 朝の版が「2つ目の意見」も混ぜていた記録は、直前版も同じ比率で混ぜる(同じ手順)
    const apifbImplied = { homePct: 30, drawPct: 30, awayPct: 40 };
    const withApifb = lw.buildPreKick({ record: { ...rec, apifbImplied, apifbBlendUsed: { w: 0.3, pct: 30 } }, lineups: LINEUPS, freshImplied: FIRM_HOME, nowMs: NOW });
    const b2 = pm.applySecondOpinionBlend({ homeLambda: rec.homeLambda, awayLambda: rec.awayLambda, rho: WS.rho, marketImplied: FIRM_HOME, marketW: 0.5, apifbImplied, w: 0.3 });
    assert.deepStrictEqual(withApifb.blended.probs, { home: r4(b2.probs.home), draw: r4(b2.probs.draw), away: r4(b2.probs.away) });
  });
  await t("A3 朝版 vs 直前版の採点: 朝の版は記録した最終確率(較正の前)、直前版は小数4桁の確率で採点する。差し替えたあとも朝の版と比べ続ける", () => {
    const rec = withPreKick(morningRecord(), SWING_AWAY);
    const done = { ...rec, resolved: true, actualWinner: "away" };
    const s = lw.scoreResolvedPreKick(done);
    const brier = (p, a) => Math.pow(p.home - (a === "home" ? 1 : 0), 2) + Math.pow(p.draw - (a === "draw" ? 1 : 0), 2) + Math.pow(p.away - (a === "away" ? 1 : 0), 2);
    const mp = { home: rec.finalProbs.homeWin, draw: rec.finalProbs.draw, away: rec.finalProbs.awayWin };
    const mt = mp.home + mp.draw + mp.away;
    assert.ok(Math.abs(s.morningBrier - brier({ home: mp.home / mt, draw: mp.draw / mt, away: mp.away / mt }, "away")) < 1e-12);
    assert.ok(Math.abs(s.preKickBrier - brier(lw.blendedProbsOf(rec.preKick.blended), "away")) < 1e-12);
    assert.strictEqual(s.morningHit, false); assert.strictEqual(s.preKickHit, true); assert.strictEqual(s.changed, true); assert.ok(!("promoted" in s));
    assert.ok(Math.abs(s.preKickLogLoss - (-Math.log(lw.blendedProbsOf(rec.preKick.blended).away))) < 1e-12);
    // 差し替えた記録: 公式の予想は直前版になっているが、朝の版(record.morning)と比べる
    const promoted = lw.applyPromotion(rec, { nowMs: NOW });
    const s2 = lw.scoreResolvedPreKick({ ...promoted, resolved: true, actualWinner: "away" });
    assert.strictEqual(s2.promoted, true); assert.strictEqual(s2.morningHit, false, "朝の勝敗で採点していない"); assert.strictEqual(s2.preKickHit, true); assert.strictEqual(s2.changed, true);
    assert.ok(Math.abs(s2.morningBrier - s.morningBrier) < 1e-12, "差し替えたあと、朝の版の採点が変わっている"); assert.ok(Math.abs(s2.preKickBrier - s.preKickBrier) < 1e-12);
    // 較正を掛けた朝の予想は、較正の前の確率で比べる(直前版と同じ段)
    const cal = lw.scoreResolvedPreKick({ ...done, rawFinalProbs: { homeWin: 0.5, draw: 0.3, awayWin: 0.2 }, finalProbs: { homeWin: 0.55, draw: 0.27, awayWin: 0.18 } });
    assert.ok(Math.abs(cal.morningBrier - brier({ home: 0.5, draw: 0.3, away: 0.2 }, "away")) < 1e-12);
    // 最終確率の無い古い記録は、従来どおり λ と当時のブレンドから作る
    const old = { ...done }; delete old.finalProbs;
    const b = pm.applyMarketBlend(rec.homeLambda, rec.awayLambda, WS.rho, rec.marketImplied, rec.blendUsed.w);
    assert.ok(Math.abs(lw.scoreResolvedPreKick(old).morningBrier - brier(b.probs, "away")) < 1e-12);
    const oldPk = { ...done, preKick: { ...rec.preKick, blended: { ...rec.preKick.blended, probs: undefined } } };
    assert.ok(Math.abs(lw.scoreResolvedPreKick(oldPk).preKickBrier - brier({ home: rec.preKick.blended.probsPct.homeWinPct / 100, draw: rec.preKick.blended.probsPct.drawPct / 100, away: rec.preKick.blended.probsPct.awayWinPct / 100 }, "away")) < 1e-12);
    assert.strictEqual(lw.scoreResolvedPreKick({ ...done, preKick: { ...rec.preKick, blended: null } }), null);
    assert.strictEqual(lw.scoreResolvedPreKick(rec), null, "答え合わせ前の記録は採点しない");
  });

  console.log("■ B. 差し替え(純関数)");
  await t("B1 条件: 未解決・キックオフ前・直前版がある、のすべてを満たすときだけ。満たさなければ何も変えない(null)", () => {
    const rec = withPreKick(morningRecord(), SWING_AWAY);
    assert.ok(lw.applyPromotion(rec, { nowMs: NOW }));
    const ko = Date.parse(rec.kickoff);
    assert.strictEqual(lw.applyPromotion(rec, { nowMs: ko }), null, "キックオフちょうどは変えない");
    assert.strictEqual(lw.applyPromotion(rec, { nowMs: ko + 1 }), null, "キックオフ後は変えない");
    assert.ok(lw.applyPromotion(rec, { nowMs: ko - 1 }));
    assert.strictEqual(lw.applyPromotion({ ...rec, resolved: true }, { nowMs: NOW }), null);
    assert.strictEqual(lw.applyPromotion({ ...rec, kickoff: null }, { nowMs: NOW }), null); assert.strictEqual(lw.applyPromotion({ ...rec, kickoff: "こわれた日時" }, { nowMs: NOW }), null);
    assert.strictEqual(lw.applyPromotion(morningRecord(), { nowMs: NOW }), null, "直前情報の無い記録");
    assert.strictEqual(lw.applyPromotion({ ...rec, preKick: { ...rec.preKick, blended: null } }, { nowMs: NOW }), null, "直前版の判定が無い(スタメンだけ)");
    assert.strictEqual(lw.applyPromotion({ ...rec, preKick: { ...rec.preKick, blended: { ...rec.preKick.blended, predictedWinner: "x" } } }, { nowMs: NOW }), null);
    assert.strictEqual(lw.applyPromotion({ ...rec, homeLambda: null }, { nowMs: NOW }), null);
    assert.strictEqual(lw.applyPromotion(null, { nowMs: NOW }), null);
  });
  await t("B2 置き換えるもの: 勝敗・確率(出どころ prekick_blend)・ブレンドの内訳・予想スコア・自信ランク。朝の版は record.morning に残る。元の記録は書き換えない", () => {
    const rec = withPreKick(morningRecord(), SWING_AWAY);
    const before = JSON.stringify(rec);
    const p = lw.applyPromotion(rec, { nowMs: NOW });
    assert.strictEqual(JSON.stringify(rec), before, "渡した記録を書き換えている");
    assert.strictEqual(p.predictedWinner, "away");
    assert.deepStrictEqual(p.finalProbs, { homeWin: rec.preKick.blended.probs.home, draw: rec.preKick.blended.probs.draw, awayWin: rec.preKick.blended.probs.away, source: "prekick_blend" });
    assert.deepStrictEqual(p.blendUsed, { w: 0.5, marketPct: 50, aiPct: 50, noteJa: "この予想は市場50%+AI50%の合成で判定しています(比率は実測で学習)。" });
    assert.strictEqual(p.predictedScoreline, pm.mostLikelyScoreline(rec.homeLambda, rec.awayLambda, 6, undefined, "away"));
    assert.strictEqual(pm.scorelineOutcome(p.predictedScoreline), "away", "予想スコアが予想した勝敗と合っていない");
    // 朝の版
    assert.deepStrictEqual(p.morning, { predictedWinner: rec.predictedWinner, finalProbs: rec.finalProbs, blendUsed: rec.blendUsed, apifbBlendUsed: null, tier: rec.tier, predictedScoreline: rec.predictedScoreline, content: null, savedAt: new Date(NOW).toISOString() });
    assert.deepStrictEqual(p.promoted, { at: new Date(NOW).toISOString(), changedPick: true, confirmed: true, count: 1 });
    assert.strictEqual(p.preKick.noteJa, lw.PROMOTED_NOTE_JA); assert.ok(/公式の予想をこの内容に更新しました/.test(p.preKick.noteJa)); assert.deepStrictEqual(p.preKick.blended, rec.preKick.blended);
    // 自信ランク: 直前版の自信で付け直す(付け直した印つき)
    const want = tiers.stampFor({ ...rec, predictedWinner: "away", finalProbs: p.finalProbs }, null, null);
    assert.deepStrictEqual(p.tier, { ...want, restamped: true });
    assert.ok(Math.abs(p.tier.rawConf - p.finalProbs.awayWin) < 1e-4, "ランクの自信が、直前版の勝敗の確率でない");
    assert.notDeepStrictEqual(p.tier.conf, rec.tier.conf, "この検査が空振りしている(自信が朝と同じ)");
  });
  await t("B3 変えないもの: 朝のオッズ・市場確率・特徴量・重みの控え・期待得点・大会・試合の日時など(学習の材料は朝のまま)", () => {
    const rec = withPreKick(morningRecord(), SWING_AWAY);
    const p = lw.applyPromotion(rec, { nowMs: NOW });
    for (const k of ["fixtureId", "homeTeamEn", "awayTeamEn", "league", "leagueId", "homeLambda", "awayLambda", "features", "weightsSnapshot", "weightsVersion", "marketImplied", "odds", "marketEdgePt", "oddsSource", "kickoff", "loggedAt", "resolved", "official", "learnedCompetition", "stateHypothesis", "originTeamEn", "preKickTries", "apifbImplied"]) {
      assert.deepStrictEqual(p[k], rec[k], k + " が変わっている");
    }
    // 値が変わった項目は、これだけ(ブレンドの内訳は、同じ比率で作り直すので値は朝と同じ)
    const changed = Object.keys(p).filter((k) => JSON.stringify(p[k]) !== JSON.stringify(rec[k])).sort();
    assert.deepStrictEqual(changed, ["finalProbs", "morning", "preKick", "predictedScoreline", "predictedWinner", "promoted", "tier"].sort(), "置き換えた項目が想定と違う: " + changed);
    assert.deepStrictEqual(p.blendUsed, rec.blendUsed);
  });
  await t("B4 同じ試合で直前版が2回更新されても、朝の版は朝のまま(最初に残したもの)。回数だけが増える", () => {
    const rec = withPreKick(morningRecord(), FIRM_HOME, false);
    const p1 = lw.applyPromotion(rec, { nowMs: NOW });
    assert.strictEqual(p1.predictedWinner, "home"); assert.strictEqual(p1.promoted.changedPick, false); assert.strictEqual(p1.promoted.confirmed, false);
    // スタメンがまだ出ていない回(オッズだけ更新)に差し替えたときは、断り書きもそのとおりに書く(「スタメン確定後」とは書かない)
    assert.strictEqual(p1.preKick.noteJa, lw.PROMOTED_NOTE_ODDS_ONLY_JA);
    assert.ok(/スタメンはまだ未発表/.test(p1.preKick.noteJa) && !/スタメン確定後/.test(p1.preKick.noteJa) && /公式の予想をこの内容に更新しました/.test(p1.preKick.noteJa), p1.preKick.noteJa);
    const again = withPreKick(p1, SWING_AWAY, true);
    assert.strictEqual(again.preKick.blended.changedFromMorning, true, "2回めの「朝から変わったか」は、朝の版と比べる");
    const p2 = lw.applyPromotion(again, { nowMs: NOW + 5 * 60 * 1000 });
    assert.strictEqual(p2.predictedWinner, "away"); assert.deepStrictEqual(p2.morning, p1.morning, "朝の版が2回めで書き換わっている");
    assert.strictEqual(p2.preKick.noteJa, lw.PROMOTED_NOTE_JA); assert.ok(/スタメン確定後/.test(p2.preKick.noteJa));
    assert.strictEqual(p2.morning.predictedWinner, rec.predictedWinner); assert.strictEqual(p2.promoted.count, 2); assert.strictEqual(p2.promoted.changedPick, true); assert.strictEqual(p2.promoted.confirmed, true);
    // 2回めが朝と同じ勝敗に戻った場合
    const back = lw.applyPromotion(withPreKick(p2, FIRM_HOME, true), { nowMs: NOW + 8 * 60 * 1000 });
    assert.strictEqual(back.predictedWinner, "home"); assert.strictEqual(back.promoted.changedPick, false); assert.strictEqual(back.promoted.count, 3);
  });
  await t("B5 確率の較正・試合内容の見立て: 採用済みの較正があれば掛けて、生の値を rawFinalProbs に残す。試合内容は直前版の確率で作り直す。作り直せない部分は痕跡を残す", () => {
    const base = morningRecord({ rawFinalProbs: { homeWin: 0.4, draw: 0.3, awayWin: 0.3, source: "market_blend" }, probCalibration: { applied: true, regime: "odds", T: 0.9, fittedAt: "old" }, content: { v: 1, shown: "lambda" } });
    const rec = withPreKick(base, SWING_AWAY);
    const model = { version: 1, fittedAt: "2026-12-07T22:00:00Z", anyAdopted: true, regimes: { odds: { adopted: true, T: 0.8 }, noOdds: { adopted: false, T: 1 } } };
    const p = lw.applyPromotion(rec, { nowMs: NOW, calibrationModel: model });
    const raw = rec.preKick.blended.probs;
    assert.deepStrictEqual(p.rawFinalProbs, { homeWin: raw.home, draw: raw.draw, awayWin: raw.away, source: "prekick_blend" });
    assert.deepStrictEqual(p.probCalibration, { applied: true, regime: "odds", T: 0.8, fittedAt: "2026-12-07T22:00:00Z" });
    assert.ok(p.finalProbs.awayWin > raw.away, "T<1 なら最大の確率は上がる"); assert.strictEqual(p.finalProbs.source, "prekick_blend");
    assert.deepStrictEqual(p.morning.rawFinalProbs, base.rawFinalProbs); assert.deepStrictEqual(p.morning.probCalibration, base.probCalibration);
    // 較正が採用されていなければ、朝の較正の欄は公式の予想から外れる(朝の版には残る)
    const p0 = lw.applyPromotion(rec, { nowMs: NOW, calibrationModel: { regimes: { odds: { adopted: false, T: 1 } } } });
    assert.ok(!("rawFinalProbs" in p0) && !("probCalibration" in p0)); assert.ok(p0.morning.rawFinalProbs);
    // 試合内容: 作り直したもの(直前版の確率と合う)。朝の見立ては朝の版に残る
    assert.ok(p.content && p.content !== base.content, "試合内容を作り直していない"); assert.deepStrictEqual(p.morning.content, base.content);
    // 作り直せなかった部分は痕跡を残して、予想そのものは差し替える
    const broken = lw.applyPromotion(rec, { nowMs: NOW, calibrationModel: { get regimes() { throw new Error("こわれた較正"); } } });
    assert.strictEqual(broken.predictedWinner, "away"); assert.ok(Array.isArray(broken.promoted.issues) && broken.promoted.issues.includes("calibration_failed"), JSON.stringify(broken.promoted));
  });

  console.log("■ C. 関門(直近30日・朝版と直前版の両方を採点した試合)");
  /**
   * n 試合ぶんの採点。gainMean = Brier の差の平均(朝 − 直前)、changedWin / changedLose = 勝敗が変わった試合のうち直前版が当たり/朝が当たり。
   * 差は gainMean ± spread/2 を交互に置く(偶数件なら平均はちょうど gainMean、標準誤差は spread/(2√n)。乱数に頼らない)。
   */
  function gateRecords(n, gainMean, changedWin, changedLose, opts) {
    const o = opts || {}; const out = [];
    for (let i = 0; i < n; i++) {
      const d = gainMean + (i % 2 === 0 ? 0.5 : -0.5) * (o.spread ?? 0.08);
      let morningHit = i % 2 === 0, preKickHit = morningHit, changed = false;
      if (i < changedWin) { morningHit = false; preKickHit = true; changed = true; }
      else if (i < changedWin + changedLose) { morningHit = true; preKickHit = false; changed = true; }
      out.push({ resolvedAt: new Date(NOW - ((o.daysAgo ?? 0) + (i % 28)) * 86400e3 - 3600e3).toISOString(), marketScores: { lineupCompare: { morningBrier: 0.6, preKickBrier: 0.6 - d, morningLogLoss: 1, preKickLogLoss: 1 - d, morningHit, preKickHit, changed, ...(o.promoted ? { promoted: true } : {}) } } });
    }
    return out;
  }
  await t("C1 始める条件: 200試合以上・Brier の差が偶然でない(z≥1.64)・的中が朝の予想より多い、のすべて。1つでも欠ければ朝のまま", () => {
    const ok = lw.evaluatePromotionGate(gateRecords(300, 0.01, 6, 3), { nowMs: NOW, prev: null });
    assert.strictEqual(ok.on, true, ok.reasonJa); assert.strictEqual(ok.decision, "start"); assert.strictEqual(ok.since, new Date(NOW).toISOString());
    assert.strictEqual(ok.n, 300); assert.ok(ok.z >= 1.64 && ok.brierGain > 0); assert.strictEqual(ok.accDeltaPt, 1); assert.strictEqual(ok.changed, 9); assert.strictEqual(ok.changedPreKickHits, 6); assert.strictEqual(ok.changedMorningHits, 3);
    assert.ok(/キックオフ前に公式の予想を直前版に更新します。$/.test(ok.reasonJa), ok.reasonJa);
    const ps = cvg.pairedStats(gateRecords(300, 0.01, 6, 3).map((r) => r.marketScores.lineupCompare.morningBrier - r.marketScores.lineupCompare.preKickBrier));
    assert.ok(Math.abs(ok.brierGain - ps.gain) < 1e-5 && Math.abs(ok.z - ps.z) < 0.01);
    const cases = [
      [gateRecords(199, 0.01, 6, 3), /199件で、判断に必要な200件に達していない/],
      [gateRecords(300, 0.0005, 6, 3, { spread: 0.4 }), /偶然と区別できる水準\(1\.64以上\)に達していない/],
      [gateRecords(300, -0.01, 6, 3), /偶然と区別できる水準/],
      [gateRecords(300, 0.01, 3, 3), /的中率が朝の予想を上回らなかった/],
      [gateRecords(300, 0.01, 2, 5), /的中率が朝の予想を上回らなかった/],
    ];
    for (const [recs, re] of cases) { const g = lw.evaluatePromotionGate(recs, { nowMs: NOW, prev: null }); assert.strictEqual(g.on, false, g.reasonJa); assert.strictEqual(g.decision, "stay_off"); assert.strictEqual(g.since, null); assert.ok(re.test(g.reasonJa), g.reasonJa); assert.ok(/公式の予想は朝のままにしています。$/.test(g.reasonJa)); }
    assert.deepStrictEqual([lw.GATE_DEFAULTS.windowDays, lw.GATE_DEFAULTS.minN, lw.GATE_DEFAULTS.minZ, lw.GATE_DEFAULTS.keepAccTolPt], [30, 200, 1.64, 0.5]);
    assert.strictEqual(lw.GATE_KEY, "learn:prekick:gate");
  });
  await t("C2 続ける条件: 200試合以上・Brier の差がプラス・的中率の差が −0.5pt 以内。満たさなくなったら止める(朝のままに戻す)", () => {
    const prev = { on: true, since: "2026-12-01T03:00:00.000Z" };
    // z は足りないが、差はプラス・的中は同じ → 続ける
    const cont = lw.evaluatePromotionGate(gateRecords(300, 0.002, 3, 3, { spread: 0.4 }), { nowMs: NOW, prev });
    assert.strictEqual(cont.on, true, cont.reasonJa); assert.strictEqual(cont.decision, "continue"); assert.strictEqual(cont.since, prev.since, "始めた日時が変わっている"); assert.ok(/扱いを続けます。$/.test(cont.reasonJa));
    // 的中率 −0.33pt(300試合で1つ負け越し)→ 続ける / −0.67pt → 止める
    assert.strictEqual(lw.evaluatePromotionGate(gateRecords(300, 0.01, 2, 3), { nowMs: NOW, prev }).decision, "continue");
    const stopAcc = lw.evaluatePromotionGate(gateRecords(300, 0.01, 2, 4), { nowMs: NOW, prev });
    assert.strictEqual(stopAcc.on, false); assert.strictEqual(stopAcc.decision, "stop"); assert.strictEqual(stopAcc.since, null); assert.ok(/公式の予想を朝のままに戻します。$/.test(stopAcc.reasonJa), stopAcc.reasonJa);
    // Brier の差が 0 以下 → 止める
    assert.strictEqual(lw.evaluatePromotionGate(gateRecords(300, -0.001, 5, 3), { nowMs: NOW, prev }).decision, "stop");
    // 件数が 200 を切った → 止める(根拠が足りない間は朝のまま)
    const few = lw.evaluatePromotionGate(gateRecords(150, 0.01, 6, 3), { nowMs: NOW, prev });
    assert.strictEqual(few.on, false); assert.strictEqual(few.decision, "stop");
    assert.ok(/150件になり、判断に必要な200件を下回ったため、キックオフ前の更新をやめて、公式の予想を朝のままに戻します。$/.test(few.reasonJa), few.reasonJa);
    // ずっと閉じていたときの文とは別(「戻します」とは書かない)
    const fewOff = lw.evaluatePromotionGate(gateRecords(150, 0.01, 6, 3), { nowMs: NOW, prev: { on: false } });
    assert.strictEqual(fewOff.decision, "stay_off"); assert.ok(/150件で、判断に必要な200件に達していないため、公式の予想は朝のままにしています。$/.test(fewOff.reasonJa), fewOff.reasonJa);
    // 止まったあと、もう一度始めるには「始める条件」が要る
    assert.strictEqual(lw.evaluatePromotionGate(gateRecords(300, 0.002, 3, 3, { spread: 0.4 }), { nowMs: NOW, prev: { on: false } }).on, false);
  });
  await t("C3 数える範囲: 直近30日に答え合わせした試合だけ。採点の欠けた記録は数えない。設定(PREKICK_PROMOTION=0)で止められる", () => {
    const old = gateRecords(300, 0.01, 6, 3, { daysAgo: 31 });
    assert.strictEqual(lw.evaluatePromotionGate(old, { nowMs: NOW, prev: null }).n, 0);
    const mixed = [...gateRecords(300, 0.01, 6, 3), { resolvedAt: new Date(NOW).toISOString(), marketScores: {} }, { resolvedAt: new Date(NOW).toISOString(), marketScores: { lineupCompare: { morningBrier: 0.5, preKickBrier: 0.4, morningHit: null, preKickHit: true } } }, { marketScores: { lineupCompare: { morningBrier: 0.5, preKickBrier: 0.4, morningHit: true, preKickHit: true } } }, null];
    assert.strictEqual(lw.evaluatePromotionGate(mixed, { nowMs: NOW, prev: null }).n, 300);
    assert.strictEqual(lw.evaluatePromotionGate(gateRecords(300, 0.01, 6, 3, { promoted: true }), { nowMs: NOW, prev: null }).promotedN, 300);
    process.env.PREKICK_PROMOTION = "0";
    try {
      const off = lw.evaluatePromotionGate(gateRecords(300, 0.01, 6, 3), { nowMs: NOW, prev: { on: true, since: "x" } });
      assert.strictEqual(off.on, false); assert.ok(/PREKICK_PROMOTION=0/.test(off.reasonJa));
    } finally { delete process.env.PREKICK_PROMOTION; }
    const empty = lw.evaluatePromotionGate([], { nowMs: NOW });
    assert.strictEqual(empty.on, false); assert.strictEqual(empty.n, 0); assert.strictEqual(empty.brierGain, null); assert.strictEqual(empty.accDeltaPt, null);
  });

  console.log("■ D. サーバー(直前の観測)");
  process.env.PORT = "0"; // 空いている番号を選ばせる(ほかの検査・手元のサーバーとぶつからない)
  process.env.UPSTASH_REDIS_REST_URL = "http://127.0.0.1:1"; process.env.UPSTASH_REDIS_REST_TOKEN = "test";
  process.env.API_FOOTBALL_KEY = "k"; process.env.ANTHROPIC_API_KEY = "";
  process.env.LINEUP_WATCH = "0"; process.env.SELF_HEAL_DAILY_LEARNING = "0";
  delete process.env.ODDS_API_KEY;
  const srv = require(path.join(S, "server.js"));
  const ST = srv.__storeForTest, V = srv.__v103ForTest;
  const m = createMockRedis();
  const api = { lineups: true, odds: { home: "4.60", draw: "4.10", away: "1.72" } };
  const callApiFootball = async (endpoint) => {
    if (endpoint === "/fixtures/lineups") return api.lineups ? { response: [{ team: { id: 100, name: "Home FC" }, formation: "4-3-3", startXI: Array.from({ length: 11 }, (_, i) => ({ player: { name: "H" + i } })) }, { team: { id: 2, name: "Away FC" }, formation: "4-4-2", startXI: Array.from({ length: 11 }, (_, i) => ({ player: { name: "A" + i } })) }] } : { response: [] };
    if (endpoint === "/odds") return api.odds ? { response: [{ bookmakers: [{ bets: [{ id: 1, name: "Match Winner", values: [{ value: "Home", odd: api.odds.home }, { value: "Draw", odd: api.odds.draw }, { value: "Away", odd: api.odds.away }] }] }] }] } : { response: [] };
    return { response: [] };
  };
  srv.__setTestHooks({ upstashCmd: m.upstashCmd, upstashGetJSON: m.upstashGetJSON, upstashSetJSON: m.upstashSetJSON, callApiFootball });
  await new Promise((r) => setTimeout(r, 300));
  const GATE_ON = { v: 1, on: true, decision: "start", since: "2026-12-01T03:00:00.000Z", n: 300 };
  /** 窓の中(40分後にキックオフ)の予想を1件置いて、直前の観測を1回まわす */
  async function tick(setup) {
    m.store.clear(); m.calls.length = 0; ST.resetForTest();
    const rec = morningRecord({ fixtureId: 9001, kickoff: new Date(Date.now() + 40 * 60 * 1000).toISOString() });
    m.setJSON("learn:ownpred:9001", rec); m.store.set("learn:ownpred:pending", ["9001"]);
    if (setup) setup(rec);
    process.env.LINEUP_WATCH = "1";
    try { await srv.maybeWatchLineups(); } finally { process.env.LINEUP_WATCH = "0"; }
    return { before: rec, after: m.getJSON("learn:ownpred:9001") };
  }
  let OFF_AFTER = null;
  await t("D1 関門が閉じている(または無い)とき: 直前情報は記録するが、公式の予想は朝のまま(v102 までと同じ動き)", async () => {
    const { before, after } = await tick();
    OFF_AFTER = after;
    assert.ok(after.preKick && after.preKick.blended, "直前版が記録されていない: " + JSON.stringify(after.preKick));
    assert.strictEqual(after.preKick.blended.predictedWinner, "away", "前提: 直前のオッズで勝敗が変わる");
    assert.strictEqual(after.predictedWinner, before.predictedWinner); assert.deepStrictEqual(after.finalProbs, before.finalProbs); assert.deepStrictEqual(after.tier, before.tier);
    assert.ok(!("promoted" in after) && !("morning" in after)); assert.ok(/朝の予想のまま/.test(after.preKick.noteJa));
    assert.strictEqual(m.count("HLEN"), 0, "関門が閉じているのに、対決のピックを数えている");
    const closed = await tick(() => { m.setJSON(lw.GATE_KEY, { v: 1, on: false, decision: "stay_off" }); });
    assert.deepStrictEqual({ ...closed.after, preKick: { ...closed.after.preKick, at: null } }, { ...after, kickoff: closed.after.kickoff, preKick: { ...after.preKick, at: null } });
    assert.strictEqual(V.preKickPromotionStats.promoted, 0);
  });
  await t("D2 関門が開いているとき: キックオフ前に公式の予想を直前版に差し替える。朝の版は記録に残る。読み出しは MGET 1回+ピックの数え 1回が増えるだけ", async () => {
    const { before, after } = await tick(() => { m.setJSON(lw.GATE_KEY, GATE_ON); });
    assert.ok(after.promoted && after.promoted.changedPick === true && after.promoted.confirmed === true, "差し替えていない: " + JSON.stringify(after.promoted));
    assert.strictEqual(after.predictedWinner, "away"); assert.strictEqual(after.finalProbs.source, "prekick_blend");
    assert.strictEqual(after.morning.predictedWinner, before.predictedWinner); assert.deepStrictEqual(after.morning.finalProbs, before.finalProbs); assert.deepStrictEqual(after.morning.tier, before.tier);
    assert.strictEqual(after.tier.restamped, true); assert.deepStrictEqual(after.marketImplied, before.marketImplied); assert.deepStrictEqual(after.odds, before.odds);
    assert.strictEqual(after.preKick.noteJa, lw.PROMOTED_NOTE_JA);
    // 関門を閉じた回と比べて、直前版そのもの(preKick.blended)は同じ
    assert.deepStrictEqual(after.preKick.blended, OFF_AFTER.preKick.blended);
    assert.strictEqual(m.count("HLEN", "duel:picks:9001"), 1);
    assert.strictEqual(m.calls.filter((c) => c[0] === "MGET" && c.includes(lw.GATE_KEY)).length, 1, "関門とモデルの読み出しは MGET 1回");
    assert.strictEqual(V.preKickPromotionStats.promoted, 1); assert.ok(V.preKickPromotionStats.lastPromotedAt);
    // 採用済みの較正・自信ランクの境が保存されていれば、それを使う
    const cal = await tick(() => { m.setJSON(lw.GATE_KEY, GATE_ON); m.setJSON("learn:calibration:model", { version: 1, fittedAt: "f", anyAdopted: true, regimes: { odds: { adopted: true, T: 0.8 }, noOdds: { adopted: false, T: 1 } } }); });
    assert.ok(cal.after.probCalibration && cal.after.probCalibration.T === 0.8 && cal.after.rawFinalProbs, JSON.stringify(cal.after.probCalibration));
  });
  await t("D3 対決のピックが1件でも入っている試合は変えない(ピックの数を読めなかったときも変えない)。差し替えなかった理由を記録に残す", async () => {
    const withPick = await tick((rec) => { m.setJSON(lw.GATE_KEY, GATE_ON); m.store.set("duel:picks:9001", { "player-abcdefgh": JSON.stringify({ p: "home", n: "テスト", a: rec.predictedWinner }) }); });
    assert.ok(!("promoted" in withPick.after), "対決のピックがあるのに差し替えた"); assert.strictEqual(withPick.after.predictedWinner, withPick.before.predictedWinner);
    assert.strictEqual(withPick.after.preKick.promotionSkipped, "duel_picks"); assert.ok(withPick.after.preKick.blended);
    assert.strictEqual(V.preKickPromotionStats.skippedDuelPicks, 1); assert.strictEqual(V.preKickPromotionStats.promoted, 0);
    const failed = await tick(() => { m.setJSON(lw.GATE_KEY, GATE_ON); m.state.failOp = "HLEN"; });
    m.state.failOp = null;
    assert.ok(!("promoted" in failed.after), "ピックの数を読めなかったのに差し替えた"); assert.ok(failed.after.preKick && failed.after.preKick.blended, "直前情報の記録まで失われている");
    assert.strictEqual(V.preKickPromotionStats.skippedOther, 1); assert.ok(/promotion_failed/.test(V.preKickPromotionStats.lastError));
  });
  await t("D4 関門を読めなかった回・直前版の判定が無い回(オッズなし)・設定で止めた回は、朝のまま", async () => {
    const unread = await tick(() => { m.setJSON(lw.GATE_KEY, GATE_ON); m.store.set(lw.GATE_KEY, "{こわれている"); });
    assert.ok(!("promoted" in unread.after)); assert.ok(unread.after.preKick);
    api.odds = null;
    const noOdds = await tick(() => { m.setJSON(lw.GATE_KEY, GATE_ON); });
    api.odds = { home: "4.60", draw: "4.10", away: "1.72" };
    assert.ok(noOdds.after.preKick && noOdds.after.preKick.confirmed === true && noOdds.after.preKick.blended === null); assert.ok(!("promoted" in noOdds.after));
    assert.strictEqual(m.count("HLEN"), 0);
    process.env.PREKICK_PROMOTION = "0";
    let off;
    try { off = await tick(() => { m.setJSON(lw.GATE_KEY, GATE_ON); }); } finally { delete process.env.PREKICK_PROMOTION; }
    assert.ok(!("promoted" in off.after) && off.after.preKick.blended);
  });
  await t("D6 観測の読み出し: 窓の中の試合の記録は MGET でまとめて読む(1件ずつ GET しない)。1回に観測するのは上限(5試合)まで・登録の順。見る範囲(保留の一覧の後ろ60件)は v102 までと同じ", async () => {
    m.store.clear(); m.calls.length = 0; ST.resetForTest();
    const own = (c) => String(c[1]).startsWith("learn:ownpred:");
    const mgetSizes = () => m.calls.filter((c) => c[0] === "MGET" && own(c)).map((c) => c.length - 1);
    const perKeyGets = () => m.calls.filter((c) => c[0] === "GET" && own(c)).length;
    const run = async () => { process.env.LINEUP_WATCH = "1"; try { await srv.maybeWatchLineups(); } finally { process.env.LINEUP_WATCH = "0"; } };
    const soon = new Date(Date.now() + 40 * 60 * 1000).toISOString(), later = new Date(Date.now() + 180 * 60 * 1000).toISOString();
    // 窓の中に8試合(どれも40分後にキックオフ)
    const many = Array.from({ length: 8 }, (_, i) => String(7200 + i));
    many.forEach((id) => m.setJSON(`learn:ownpred:${id}`, morningRecord({ fixtureId: Number(id), kickoff: soon })));
    m.store.set("learn:ownpred:pending", many.slice());
    await run();
    assert.deepStrictEqual(mgetSizes(), [8, 8], "一覧の読み直し(8件)+窓の中(8件)の2回になっていない");
    assert.strictEqual(perKeyGets(), 0, "記録を1件ずつ GET している");
    const tried = () => many.filter((id) => m.getJSON(`learn:ownpred:${id}`).preKickTries === 1);
    assert.deepStrictEqual(tried(), many.slice(0, lw.MAX_PER_TICK), "1回に観測する数・順番が違う");
    assert.ok(many.slice(0, lw.MAX_PER_TICK).every((id) => { const r = m.getJSON(`learn:ownpred:${id}`); return r.preKick && r.preKick.confirmed === true && r.preKick.blended; }));
    assert.deepStrictEqual(V.lineupWatchRewind({}).ids, many, "登録の順のまま持っていない");
    // 3分たっていない回: 保存先を読まない
    m.calls.length = 0; await run();
    assert.strictEqual(m.calls.length, 0, "3分たっていないのに保存先を読んでいる");
    // 3分後(30分はたっていない): 一覧は読み直さず、窓の中の記録を MGET 1回。確定済みの5試合は飛ばし、残りの3試合を観測する
    m.calls.length = 0; m.store.delete("learn:lineupwatch:tick"); V.lineupWatchRewind({ tick: true });
    await run();
    assert.strictEqual(m.count("LRANGE"), 0, "30分たっていないのに一覧を読み直している");
    assert.deepStrictEqual(mgetSizes(), [8]); assert.strictEqual(perKeyGets(), 0);
    assert.deepStrictEqual(tried(), many, "残りの試合が観測されていない(または、確定済みの試合をもう一度観測している)");
    // 見る範囲は、保留の一覧の後ろ60件(v102 までと同じ。広げると、複数社のオッズの月の枠を朝の学習と取り合うため、この版では変えていない)
    m.store.clear(); m.calls.length = 0; ST.resetForTest();
    const ids = Array.from({ length: 100 }, (_, i) => String(7000 + i));
    ids.forEach((id, i) => m.setJSON(`learn:ownpred:${id}`, morningRecord({ fixtureId: Number(id), kickoff: (i === 0 || i === 40) ? soon : later })));
    m.store.set("learn:ownpred:pending", ids.slice());
    await run();
    assert.deepStrictEqual(m.calls.filter((c) => c[0] === "LRANGE" && c[1] === "learn:ownpred:pending").map((c) => [c[2], c[3]]), [["-60", "-1"]]);
    assert.deepStrictEqual(mgetSizes(), [60, 1]); assert.strictEqual(perKeyGets(), 0);
    assert.ok(m.getJSON("learn:ownpred:7040").preKick, "範囲の中の試合が観測されていない");
    assert.ok(!m.getJSON("learn:ownpred:7000").preKick, "範囲の外の試合を観測している(範囲を変えたなら、オッズの枠の扱いを決めてから)");
  });
  await t("D5 窓の外(キックオフまで10分を切った試合・始まった試合)は、観測も差し替えもしない", async () => {
    for (const mins of [9, 0, -5, 71]) {
      m.store.clear(); m.calls.length = 0; ST.resetForTest();
      const rec = morningRecord({ fixtureId: 9001, kickoff: new Date(Date.now() + mins * 60 * 1000).toISOString() });
      m.setJSON("learn:ownpred:9001", rec); m.store.set("learn:ownpred:pending", ["9001"]); m.setJSON(lw.GATE_KEY, GATE_ON);
      process.env.LINEUP_WATCH = "1";
      try { await srv.maybeWatchLineups(); } finally { process.env.LINEUP_WATCH = "0"; }
      assert.deepStrictEqual(m.getJSON("learn:ownpred:9001"), rec, `キックオフ ${mins}分前の記録が変わっている`);
    }
    const src = fs.readFileSync(path.join(S, "server.js"), "utf8");
    const i0 = src.indexOf("async function maybeWatchLineups() {"), i1 = src.indexOf("\nconst LINEUP_WATCH_SELF_TICK_MS", i0);
    const body = src.slice(i0, i1);
    assert.ok(/pstate\.gate && pstate\.gate\.on === true && pstate\.models/.test(body), "関門が開いているときだけ、の条件が無い");
    assert.ok(/if \(pickCount === 0 \|\| pickCount === "0"\)/.test(body), "対決のピックが0件のときだけ、の条件が無い");
    assert.ok(body.indexOf("lineupWatchLib.applyPromotion(") > body.indexOf('upstashCmd(["HLEN"'), "ピックを数える前に差し替えている");
  });

  console.log("■ E. 対決(ピックした時点の AI の予想)");
  await t("E1 ピックの登録: その時点の AI の公式の予想を一緒に残す。採点は、残した予想と比べる(残っていない古いピックは、記録の予想と比べる)", async () => {
    const mk = createMockRedis();
    await duel.storePick({ upstashCmd: mk.upstashCmd }, { playerId: "player-aaaaaaaa", nickname: "朝に選んだ人", fixtureId: "9001", pick: "home", nowMs: NOW, aiPick: "home" });
    await duel.storePick({ upstashCmd: mk.upstashCmd }, { playerId: "player-bbbbbbbb", nickname: "更新後に選んだ人", fixtureId: "9001", pick: "home", nowMs: NOW, aiPick: "away" });
    await duel.storePick({ upstashCmd: mk.upstashCmd }, { playerId: "player-cccccccc", nickname: "古い形", fixtureId: "9001", pick: "home", nowMs: NOW });
    await duel.storePick({ upstashCmd: mk.upstashCmd }, { playerId: "player-dddddddd", nickname: "おかしな値", fixtureId: "9001", pick: "home", nowMs: NOW, aiPick: "x" });
    const h = mk.store.get("duel:picks:9001");
    assert.strictEqual(JSON.parse(h["player-aaaaaaaa"]).a, "home"); assert.strictEqual(JSON.parse(h["player-bbbbbbbb"]).a, "away");
    assert.ok(!("a" in JSON.parse(h["player-cccccccc"])) && !("a" in JSON.parse(h["player-dddddddd"])));
    // 結果はホーム勝ち。記録の(差し替え後の)予想はアウェイ
    const res = await duel.scoreFixtureDuels({ upstashCmd: mk.upstashCmd, upstashGetJSON: mk.upstashGetJSON, upstashSetJSON: mk.upstashSetJSON }, "9001", "away", "home", NOW);
    assert.strictEqual(res.scored, 4);
    const pl = (id) => mk.getJSON(`duel:player:${id}`);
    assert.deepStrictEqual([pl("player-aaaaaaaa").w, pl("player-aaaaaaaa").d, pl("player-aaaaaaaa").aiHits], [0, 1, 1], "朝に選んだ人: AI(朝の予想 = ホーム)も当たり → 引き分け");
    assert.deepStrictEqual([pl("player-bbbbbbbb").w, pl("player-bbbbbbbb").aiHits], [1, 0], "更新後に選んだ人: AI(更新後 = アウェイ)は外れ → 勝ち");
    assert.deepStrictEqual([pl("player-cccccccc").w, pl("player-cccccccc").aiHits], [1, 0], "古い形: 記録の予想(アウェイ)と比べる");
    assert.deepStrictEqual([pl("player-dddddddd").w], [1]);
    const src = fs.readFileSync(path.join(S, "server.js"), "utf8");
    assert.ok(/aiPick: duelRecord \? duelRecord\.predictedWinner : null,/.test(src), "ピックの登録で AI の予想を渡していない");
    assert.ok(/aiPickMorning: \(rec\.morning && rec\.morning\.predictedWinner\) \|\| null,/.test(src), "対決の照合に朝の予想が無い");
  });
  await t("E2 登録の応答: サーバーが残した AI の予想を返す(端末の控えをこれに合わせる)。残せなかったときは返さない。古いピックの相手は、朝の予想 → 記録の予想の順", async () => {
    const mk = createMockRedis();
    const ok1 = await duel.storePick({ upstashCmd: mk.upstashCmd }, { playerId: "player-aaaaaaaa", nickname: "あ", fixtureId: "9002", pick: "home", nowMs: NOW, aiPick: "draw" });
    assert.strictEqual(ok1.ok, true); assert.strictEqual(ok1.aiPick, "draw");
    const ok2 = await duel.storePick({ upstashCmd: mk.upstashCmd }, { playerId: "player-bbbbbbbb", nickname: "い", fixtureId: "9002", pick: "home", nowMs: NOW });
    assert.strictEqual(ok2.ok, true); assert.strictEqual(ok2.aiPick, null);
    const ok3 = await duel.storePick({ upstashCmd: mk.upstashCmd }, { playerId: "player-cccccccc", nickname: "う", fixtureId: "9002", pick: "home", nowMs: NOW, aiPick: "<script>" });
    assert.strictEqual(ok3.aiPick, null, "おかしな値を返している");
    const src = fs.readFileSync(path.join(S, "server.js"), "utf8");
    assert.ok(src.includes("...(stored.aiPick ? { aiPick: stored.aiPick } : {})"), "登録の応答に AI の予想が無い");
    // 毎日の学習: 古いピック(AI の予想が残っていない)の相手は、朝の予想があればそれ
    const dj = fs.readFileSync(path.join(S, "learning", "dailyJob.js"), "utf8");
    assert.ok(/const duelAiFallback = \(record\.morning && \["home", "draw", "away"\]\.includes\(record\.morning\.predictedWinner\)\)\s+\? record\.morning\.predictedWinner : record\.predictedWinner;/.test(dj), "古いピックの相手が朝の予想になっていない");
    assert.ok(/fixtureIdStr, duelAiFallback, actualWinner, runAt\.getTime\(\)/.test(dj), "採点に渡していない");
    // 画面: 登録できたら、サーバーの値に控えを合わせる(答え合わせ済みの記録は変えない)
    const html = fs.readFileSync(path.join(S, "index.html"), "utf8");
    assert.ok(html.includes("if (mineNow && mineNow.pick === pick && !mineNow.res && mineNow.ai !== res.aiPick) { mineNow.ai = res.aiPick; duelSavePicks(picksNow); }"), "画面が、サーバーの残した AI の予想に合わせていない");
  });

  console.log("■ F. 毎日の学習(関門の判定・差し替えた試合の採点)");
  await t("F1 関門は毎晩判定して保存する(成長ログにも残る)。前の晩の状態を読めなかった晩は、保存しない(状態を上書きしない)", async () => {
    const mk = createMockRedis();
    const recs = gateRecords(300, 0.01, 6, 3).map((r, i) => ({ ...r, resolved: true, fixtureId: 5000 + i, actualWinner: "home", features: { formDiff: 0.1 }, resolvedAt: new Date(Date.now() - (i % 28) * 86400e3 - 3600e3).toISOString() }));
    mk.store.set("learn:ownpred:recent", recs.map((r) => JSON.stringify(r))); mk.store.set("learn:ownpred:resolved", "300"); mk.store.set("learn:ownpred:correct", "150");
    mk.setJSON("learn:weights", WS);
    const out = await dj.runDailyLearning({ callApiFootball: async () => ({ response: [] }), resolveTeamId: async () => null, upstashEnabled: true, ...mk, now: () => new Date() });
    assert.strictEqual(out.ok, true, JSON.stringify(out.errors || []).slice(0, 300));
    const gate = mk.getJSON(lw.GATE_KEY);
    assert.ok(gate && gate.on === true && gate.decision === "start" && gate.n === 300, "関門が保存されていない: " + JSON.stringify(gate));
    const g = mk.getJSON("learn:growthlog:latest");
    assert.ok(g.preKickPromotion && g.preKickPromotion.gate && g.preKickPromotion.gate.on === true && g.preKickPromotion.gate.saved === true);
    assert.deepStrictEqual(g.preKickPromotion.resolvedToday, { promoted: 0, promotedPreKickHits: 0, promotedMorningHits: 0 });
    assert.ok(/必ずキックオフ前/.test(g.preKickPromotion.noteJa));
    // 次の晩: 続ける条件で判定される(始めた日時は変わらない)
    const out2 = await dj.runDailyLearning({ callApiFootball: async () => ({ response: [] }), resolveTeamId: async () => null, upstashEnabled: true, ...mk, now: () => new Date(Date.now() + 86400e3) });
    assert.strictEqual(out2.ok, true);
    const gate2 = mk.getJSON(lw.GATE_KEY);
    assert.strictEqual(gate2.decision, "continue"); assert.strictEqual(gate2.since, gate.since);
    // 前の晩の状態を読めなかった晩
    const mk2 = createMockRedis();
    mk2.store.set("learn:ownpred:recent", recs.map((r) => JSON.stringify(r))); mk2.store.set("learn:ownpred:resolved", "300"); mk2.setJSON("learn:weights", WS);
    mk2.store.set(lw.GATE_KEY, "{こわれている");
    await dj.runDailyLearning({ callApiFootball: async () => ({ response: [] }), resolveTeamId: async () => null, upstashEnabled: true, ...mk2, now: () => new Date() });
    assert.strictEqual(mk2.store.get(lw.GATE_KEY), "{こわれている", "読めなかった状態を上書きしている");
    const g2 = mk2.getJSON("learn:growthlog:latest");
    assert.strictEqual(g2.preKickPromotion.gate.saved, false); assert.strictEqual(g2.preKickPromotion.gate.prevReadFailed, true);
  });
  await t("F1b 自社予想の記録を読めなかった晩: 関門を判定しない(開いている関門を「0件」で閉じない)。保存先の状態はそのまま・読めなかったことを理由に書く", async () => {
    const mk = createMockRedis();
    const gateOn = { v: 1, on: true, decision: "continue", since: "2026-12-01T03:00:00.000Z", n: 260, reasonJa: "前の晩の判定の文。" };
    mk.setJSON(lw.GATE_KEY, gateOn); mk.setJSON("learn:weights", WS);
    mk.store.set("learn:ownpred:recent", [JSON.stringify({ resolved: true, fixtureId: 1, actualWinner: "home", features: { formDiff: 0.1 } })]);
    mk.state.failKeyOp = ["LRANGE", "learn:ownpred:recent"];
    const out = await dj.runDailyLearning({ callApiFootball: async () => ({ response: [] }), resolveTeamId: async () => null, upstashEnabled: true, ...mk, now: () => new Date() });
    mk.state.failKeyOp = null;
    assert.strictEqual(out.ok, true, JSON.stringify(out.errors || []).slice(0, 300));
    assert.deepStrictEqual(mk.getJSON(lw.GATE_KEY), gateOn, "記録を読めなかった晩に、関門の状態を書き換えている");
    assert.strictEqual(mk.count("SET", lw.GATE_KEY), 0, "記録を読めなかった晩に、関門を保存している");
    const g = mk.getJSON("learn:growthlog:latest");
    assert.ok(g.preKickPromotion && g.preKickPromotion.gate, JSON.stringify(g.preKickPromotion));
    assert.strictEqual(g.preKickPromotion.gate.on, true); assert.strictEqual(g.preKickPromotion.gate.recordsReadFailed, true); assert.strictEqual(g.preKickPromotion.gate.saved, false);
    assert.ok(/自社予想の記録を読み出せなかったため、今回は直前版の関門を判定していません\(前回の判定のままです\)。$/.test(g.preKickPromotion.reasonJa), g.preKickPromotion.reasonJa);
    // 挑戦者も同じ晩は何もしない(「0件」とは書かない)
    assert.strictEqual(g.challenger.available, false); assert.strictEqual(g.challenger.readFailed, true); assert.ok(/記録が無いという意味ではありません/.test(g.challenger.reasonJa));
    assert.strictEqual(mk.store.has("learn:weights:challenger"), false, "記録を読めなかった晩に、挑戦者をつくっている");
    // 読めた晩で本当に0件のとき(開いていた関門): 件数不足として閉じる(従来の判定)
    const mk2 = createMockRedis(); mk2.setJSON(lw.GATE_KEY, gateOn); mk2.setJSON("learn:weights", WS);
    await dj.runDailyLearning({ callApiFootball: async () => ({ response: [] }), resolveTeamId: async () => null, upstashEnabled: true, ...mk2, now: () => new Date() });
    assert.strictEqual(mk2.getJSON(lw.GATE_KEY).on, false); assert.strictEqual(mk2.getJSON(lw.GATE_KEY).decision, "stop");
  });
  await t("F1c 同じ日に学習が2回走った日の合算: 関門は実際に判定できた回の値。今日答え合わせした更新済みの試合の件数は合算する", () => {
    const judged = { gate: { on: true, decision: "continue", n: 240, saved: true }, resolvedToday: { promoted: 3, promotedPreKickHits: 2, promotedMorningHits: 1 }, noteJa: "n" };
    const again = { gate: { on: true, decision: "continue", n: 241, saved: true }, resolvedToday: { promoted: 1, promotedPreKickHits: 1, promotedMorningHits: 1 }, noteJa: "n" };
    const m = dj.mergePreKickPromotion(judged, again);
    assert.strictEqual(m.gate.n, 241); assert.deepStrictEqual(m.resolvedToday, { promoted: 4, promotedPreKickHits: 3, promotedMorningHits: 2 });
    // あとの回が記録を読めなかった(判定していない)とき: 前の回の判定を残す。件数は合算
    const unread = { reasonJa: "読めなかった", gate: { on: true, n: 240, saved: false, recordsReadFailed: true }, resolvedToday: { promoted: 0, promotedPreKickHits: 0, promotedMorningHits: 0 } };
    const m2 = dj.mergePreKickPromotion(judged, unread);
    assert.strictEqual(m2.gate.saved, true); assert.ok(!("reasonJa" in m2)); assert.deepStrictEqual(m2.resolvedToday, judged.resolvedToday);
    // 前の回が判定していなくて、あとの回が判定できたとき: あとの回
    assert.strictEqual(dj.mergePreKickPromotion(unread, judged).gate.saved, true);
    // どちらも判定していないとき: あとの回(読めなかったことが分かる)
    assert.strictEqual(dj.mergePreKickPromotion(unread, { ...unread, reasonJa: "2回め" }).reasonJa, "2回め");
    assert.strictEqual(dj.mergePreKickPromotion(null, judged), judged); assert.strictEqual(dj.mergePreKickPromotion(judged, null), judged); assert.strictEqual(dj.mergePreKickPromotion(null, null), null);
    // 朝版 vs 直前版の今日の件数も合算する(更新した試合の件数を含む)
    const lwm = dj.mergeLineupWatch({ comparedToday: 2, morningBrierAvgToday: 0.6, preKickBrierAvgToday: 0.5, morningHitsToday: 1, preKickHitsToday: 2, changedToday: 1, promotedToday: 2 }, { comparedToday: 2, morningBrierAvgToday: 0.4, preKickBrierAvgToday: 0.3, morningHitsToday: 1, preKickHitsToday: 1, changedToday: 0, promotedToday: 1 });
    assert.strictEqual(lwm.promotedToday, 3); assert.strictEqual(lwm.comparedToday, 4); assert.strictEqual(lwm.morningBrierAvgToday, 0.5);
    assert.strictEqual(dj.mergeLineupWatch({ comparedToday: 1 }, { comparedToday: 1 }).promotedToday, 0, "v103 より前の記録と合算しても壊れない");
  });
  await t("F2 差し替えた試合の答え合わせ: 公式の成績は直前版で数え、朝版との比較・仮想収支・仮説の確かめは朝の版で行う。ランク別の成績は付け直したランクで", async () => {
    const mk = createMockRedis();
    const base = morningRecord({ fixtureId: 8101, kickoff: new Date(Date.now() - 3 * 3600e3).toISOString() });
    const promoted = lw.applyPromotion(withPreKick({ ...base, kickoff: new Date(NOW + 40 * 60 * 1000).toISOString() }, SWING_AWAY), { nowMs: NOW });
    promoted.kickoff = base.kickoff;
    assert.strictEqual(promoted.predictedWinner, "away"); assert.strictEqual(promoted.morning.predictedWinner, "home");
    mk.setJSON("learn:ownpred:8101", promoted); mk.store.set("learn:ownpred:pending", ["8101"]);
    mk.setJSON("learn:weights", WS);
    const apiDone = async (endpoint, params) => {
      if (endpoint === "/fixtures" && params.id) return { response: [{ fixture: { id: 8101, status: { short: "FT" } }, goals: { home: 2, away: 0 }, score: { fulltime: { home: 2, away: 0 } }, teams: { home: { id: 100 }, away: { id: 2 } } }] };
      return { response: [] };
    };
    const out = await dj.runDailyLearning({ callApiFootball: apiDone, resolveTeamId: async () => null, upstashEnabled: true, ...mk, now: () => new Date() });
    assert.strictEqual(out.ok, true, JSON.stringify(out.errors || []).slice(0, 300));
    const done = mk.getJSON("learn:ownpred:8101");
    assert.strictEqual(done.resolved, true); assert.strictEqual(done.actualWinner, "home");
    assert.strictEqual(done.correct, false, "公式の成績は、差し替えた予想(アウェイ)で数える");
    const lc = done.marketScores.lineupCompare;
    assert.ok(lc && lc.promoted === true && lc.morningHit === true && lc.preKickHit === false && lc.changed === true, JSON.stringify(lc));
    assert.strictEqual(done.marketScores.tier, promoted.tier.rank, "ランク別の成績が、付け直したランクでない");
    assert.strictEqual(done.marketScores.oddsPresent, true); assert.strictEqual(done.marketScores.leagueId, 39);
    assert.strictEqual(done.marketScores.markets.oneX2.hit, false); assert.strictEqual(done.marketScores.markets.oneX2.predicted, "away");
    const g = mk.getJSON("learn:growthlog:latest");
    assert.deepStrictEqual(g.preKickPromotion.resolvedToday, { promoted: 1, promotedPreKickHits: 0, promotedMorningHits: 1 });
    assert.strictEqual(g.lineupWatch.promotedToday, 1); assert.strictEqual(g.lineupWatch.comparedToday, 1); assert.strictEqual(g.lineupWatch.morningHitsToday, 1); assert.strictEqual(g.lineupWatch.preKickHitsToday, 0);
    // 仮説(朝の予想について書いた文)は、朝の予想が当たったかで確かめる → 当たり(ホーム勝ち)
    assert.strictEqual(g.hypothesesConfirmedToday ?? g.hypothesesConfirmed, 1, "仮説の確かめが朝の予想でない: " + JSON.stringify({ c: g.hypothesesConfirmedToday, d: g.hypothesesDiscardedToday }));
    // 仮想収支: 朝のオッズ(ホーム 2.2)と朝の予想(ホーム)の組 → 的中 +1.2
    const dateKey = new Date().toISOString().slice(0, 10);
    const roi = mk.getJSON(`learn:roi:${dateKey}`);
    assert.ok(roi && roi.bets === 1 && roi.wins === 1 && Math.abs(roi.profitSum - 1.2) < 1e-9, "仮想収支が朝の予想で数えられていない: " + JSON.stringify(roi));
    // 日次の集計
    const agg = mk.getJSON(`${acc.ACCURACY_KEY_PREFIX}${dateKey}`);
    assert.strictEqual(agg.oneX2.lineup.promoted, 1); assert.strictEqual(agg.oneX2.lineup.promotedMorningHits, 1); assert.strictEqual(agg.oneX2.lineup.promotedPreKickHits, 0); assert.strictEqual(agg.oneX2.lineup.dN, 1);
    assert.strictEqual(agg.oneX2.byLeague["Premier League(England)"].leagueId, 39);
  });
  await t("F3 日次の集計: Brier の差の和と2乗和から出した z が、試合ごとの差から計算した値と合う。v103 より前の集計と合算しても壊れない。リーグの番号は、混ざった行には付けない", () => {
    const mk1 = (mB, pB, mHit, pHit, extra) => ({ markets: { oneX2: { hit: pHit, brier: pB, logLoss: 1, confidence: 0.5, predicted: "home", actual: "home", probs: { homeWin: 0.5, draw: 0.3, awayWin: 0.2 } } }, league: "L", leagueCountry: "X", ...(extra || {}), lineupCompare: { morningBrier: mB, preKickBrier: pB, morningLogLoss: 1, preKickLogLoss: 0.9, morningHit: mHit, preKickHit: pHit, changed: mHit !== pHit, ...(extra && extra.promotedFlag ? { promoted: true } : {}) } });
    const d1 = acc.buildDailyAccuracy([mk1(0.6, 0.5, true, true, { leagueId: 39 }), mk1(0.7, 0.72, false, true, { leagueId: 39, promotedFlag: true })]);
    const d2 = acc.buildDailyAccuracy([mk1(0.5, 0.45, true, false, { leagueId: 39, promotedFlag: true }), mk1(0.55, 0.5, true, true, { leagueId: 39 })]);
    const oldLineup = { n: 3, morningHits: 2, preKickHits: 2, morningBrierSum: 1.8, preKickBrierSum: 1.7, morningLogLossSum: 3, preKickLogLossSum: 2.9, changed: 0, changedPreKickHits: 0, changedMorningHits: 0 };
    const old = { ...acc.emptyDailyAccuracy() }; old.oneX2 = { ...old.oneX2, n: 3, hits: 2, brierSum: 1.7, logLossSum: 3, lineup: oldLineup, byLeague: { "L(X)": { n: 3, hits: 2 } } };
    const merged = acc.mergeDailyAccuracy(acc.mergeDailyAccuracy(d1, old), d2);
    const L = merged.oneX2.lineup;
    assert.strictEqual(L.n, 7); assert.strictEqual(L.dN, 4, "差を積んだ試合数は、v103 以降の分だけ"); assert.strictEqual(L.promoted, 2); assert.strictEqual(L.promotedPreKickHits, 1); assert.strictEqual(L.promotedMorningHits, 1);
    const s = acc.summarizeLineupCompare(L);
    const ps = cvg.pairedStats([0.1, -0.02, 0.05, 0.05]);
    assert.strictEqual(s.paired.n, 4); assert.ok(Math.abs(s.paired.gain - ps.gain) < 1e-5 && Math.abs(s.paired.z - ps.z) < 0.01 && Math.abs(s.paired.se - ps.se) < 1e-5, JSON.stringify(s.paired) + " / " + JSON.stringify(ps));
    assert.deepStrictEqual(s.promoted, { n: 2, preKickHits: 1, morningHits: 1, preKickHitRatePct: 50, morningHitRatePct: 50 });
    assert.strictEqual(s.n, 7); assert.ok(Number.isFinite(s.deltaBrier));
    const sOld = acc.summarizeLineupCompare(oldLineup);
    assert.deepStrictEqual(sOld.paired, { n: 0, gain: null, se: null, z: null }); assert.strictEqual(sOld.promoted.n, 0); assert.strictEqual(sOld.promoted.preKickHitRatePct, null);
    // リーグの番号
    assert.strictEqual(merged.oneX2.byLeague["L(X)"].leagueId, 39);
    assert.strictEqual(acc.summarizeByLeague(merged.oneX2.byLeague).rows[0].leagueId, 39);
    const mixed = acc.mergeDailyAccuracy(merged, acc.buildDailyAccuracy([mk1(0.6, 0.5, true, true, { leagueId: 71 })]));
    assert.strictEqual(mixed.oneX2.byLeague["L(X)"].leagueId, undefined, "別の番号が混ざった行に番号を付けている"); assert.strictEqual(mixed.oneX2.byLeague["L(X)"].leagueIdMixed, true);
    assert.ok(!("leagueId" in acc.summarizeByLeague(mixed.oneX2.byLeague).rows[0]));
    const again = acc.mergeDailyAccuracy(mixed, acc.buildDailyAccuracy([mk1(0.6, 0.5, true, true, { leagueId: 39 })]));
    assert.strictEqual(again.oneX2.byLeague["L(X)"].leagueId, undefined, "いちど混ざった行は、あとから番号を付け直さない");
    for (const bad of [null, undefined, "", true, 0, -3, 1.5, "abc"]) { const b = { n: 1, hits: 0 }; acc.noteLeagueId(b, bad); assert.ok(!("leagueId" in b), String(bad)); }
  });

  console.log("■ G. 画面に渡す形・同梱");
  await t("G1 予想の一覧: 差し替えた試合には、差し替えた事実と朝の予想(勝敗・確率・ランク)を添える。差し替えていない試合には付けない", () => {
    const rec = withPreKick(morningRecord(), SWING_AWAY);
    const p = lw.applyPromotion(rec, { nowMs: NOW });
    const fx = { id: 9001, date: rec.kickoff, status: "NS", league: "Premier League", leagueId: 39, home: { id: 100, name: "Home FC" }, away: { id: 2, name: "Away FC" }, score: null };
    const e = V.buildTodayPredictionEntry(fx, p, null, null, null);
    assert.strictEqual(e.predictedWinner, "away"); assert.strictEqual(e.probs.awayWinPct, Math.round(p.finalProbs.awayWin * 100));
    assert.deepStrictEqual(e.promoted, { at: p.promoted.at, changedPick: true, morning: { predictedWinner: "home", winnerPct: Math.round(rec.finalProbs.homeWin * 100), rank: rec.tier.rank } });
    assert.strictEqual(e.preKick.noteJa, lw.PROMOTED_NOTE_JA); assert.strictEqual(e.tier.rank, p.tier.rank);
    // 朝の時点の「市場との差」(朝の予想の勝敗について、朝のオッズと比べた値)は、更新した予想には出さない。市場の出どころは、判定に使った直前のもの
    assert.strictEqual(e.market.edgePt, null, "更新した予想に、朝の時点の市場との差を出している"); assert.deepStrictEqual(e.market.impliedPct, rec.marketImplied);
    assert.deepStrictEqual(e.oddsSource, p.preKick.oddsSource);
    assert.strictEqual(pm.scorelineOutcome(e.predictedScoreline), "away");
    const plain = V.buildTodayPredictionEntry(fx, rec, null, null, null);
    assert.strictEqual(plain.promoted, null); assert.strictEqual(plain.predictedWinner, rec.predictedWinner);
    assert.strictEqual(plain.market.edgePt, 1.2, "更新していない予想の市場との差が消えている(劣化)"); assert.deepStrictEqual(plain.oddsSource, rec.oddsSource);
  });
  await t("G1b 今日のベスト予想: 行われない試合(延期・中止・放棄・裁定勝ち・不戦勝)と、始まった試合・終わった試合は選ばない。まだ始まっていない試合の中で勝率が最も高い1試合", () => {
    const mk = (id, status, pct, extra) => ({ fixtureId: id, status, predictedWinner: "home", probs: { homeWinPct: pct, drawPct: 20, awayWinPct: 100 - 20 - pct }, calibrated: null, resolved: false, ...(extra || {}) });
    // 勝率がいちばん高いのは延期の試合(90%)。次が中止(85)・放棄(84)・裁定勝ち(83)・不戦勝(82)・試合中(81)・終了(80)。まだ始まっていない試合は 61% と 55%
    const list = [mk(1, "PST", 90), mk(2, "CANC", 85), mk(3, "ABD", 84), mk(4, "AWD", 83), mk(5, "WO", 82), mk(6, "1H", 81), mk(7, "FT", 80), mk(8, "NS", 55), mk(9, "NS", 61), mk(10, "NS", 70, { resolved: true })];
    const best = V.selectBestPickForToday(list);
    assert.strictEqual(best.fixtureId, 9, "行われない試合・始まった試合を選んでいる"); assert.strictEqual(best.confidencePct, 61); assert.strictEqual(best.calibrated, false);
    assert.ok(/61%/.test(best.reasonJa));
    // 時刻が未定(TBD)の試合は、まだ始まっていない試合として候補に残る。補正後の勝率があれば、そちらで比べる
    const best2 = V.selectBestPickForToday([mk(11, "TBD", 58), mk(12, "NS", 57, { calibrated: { calibratedPct: 64 } })]);
    assert.strictEqual(best2.fixtureId, 12); assert.strictEqual(best2.confidencePct, 64); assert.strictEqual(best2.calibrated, true);
    assert.strictEqual(V.selectBestPickForToday([mk(11, "TBD", 58)]).fixtureId, 11);
    // 候補が無い日・勝率が数字でない予想: 選ばない(作らない)
    assert.strictEqual(V.selectBestPickForToday([mk(1, "PST", 90), mk(7, "FT", 80)]), null);
    assert.strictEqual(V.selectBestPickForToday([]), null); assert.strictEqual(V.selectBestPickForToday(null), null);
    assert.strictEqual(V.selectBestPickForToday([{ fixtureId: 20, status: "NS", predictedWinner: "home", probs: null, calibrated: null }, { fixtureId: 21, status: "NS", predictedWinner: "home", probs: null, calibrated: { calibratedPct: undefined } }]), null);
    // 予想の一覧の作りが、この関数を使っている
    const src = fs.readFileSync(path.join(S, "server.js"), "utf8");
    assert.ok(src.includes("const bestPick = selectBestPickForToday(predictions);"), "予想の一覧が、この選び方を使っていない");
  });
  await t("G2 保存先の使用量: 再起動の直後(保存済みの今月ぶんを読み戻す前)は、その旨を文と印で伝える。読み戻したあとは今までどおり", async () => {
    ST.resetForTest();
    const before = V.upstashUsageSnapshot();
    assert.strictEqual(before.monthEstimateBasis, "process-only"); assert.strictEqual(before.provisional, true);
    assert.ok(/まだ読み戻していません/.test(before.noteJa) && /今月の合計ではありません/.test(before.noteJa), before.noteJa);
    const src = fs.readFileSync(path.join(S, "server.js"), "utf8");
    assert.ok(/provisional: UPSTASH_ENABLED && stored === null,/.test(src));
    assert.ok(/: !limit\s*\n\s*\? `今月の推定使用量/.test(src), "読み戻したあとの文(従来の文)が残っていない");
  });
  await t("G3 リーグの番号: 自己診断のリーグ別の表・主要リーグの日次分析の行に、大会の番号が付く(別の番号が混ざった名前には付けない)", () => {
    const si = require(path.join(S, "learning", "selfImprovement.js"));
    const recs = [];
    for (let i = 0; i < 4; i++) recs.push({ resolved: true, actualWinner: "home", predictedWinner: "home", correct: true, league: "Serie A", leagueCountry: "Italy", leagueId: 135 });
    for (let i = 0; i < 3; i++) recs.push({ resolved: true, actualWinner: "home", predictedWinner: "away", correct: false, league: "Cup", leagueCountry: "World", leagueId: i === 0 ? 2 : 3 });
    for (let i = 0; i < 3; i++) recs.push({ resolved: true, actualWinner: "draw", predictedWinner: "home", correct: false, league: "Old League", leagueCountry: "Japan" });
    const d = si.buildSelfDiagnosis({ recentRecords: recs });
    const row = (n) => d.leagueTable.find((r) => r.league === n);
    assert.strictEqual(row("Serie A(Italy)").leagueId, 135);
    assert.ok(!("leagueId" in row("Cup")), "番号が混ざった行に付けている"); assert.ok(!("leagueId" in row("Old League(Japan)")), "番号の無い記録だけの行に付けている");
    const lk = fs.readFileSync(path.join(S, "learning", "leagueKnowledge.js"), "utf8");
    assert.strictEqual((lk.match(/leagueFactsToday\.push\(\{ leagueJa: league\.nameJa, leagueId: /g) || []).length, 3);
  });

  console.log(`\n=== 結果: ${pass}件成功 / ${fail}件失敗 ===`);
  try { srv.server.close(); } catch (e) { console.log("(サーバーの後片づけに失敗: " + (e && e.message) + ")"); }
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error("FATAL", e); process.exit(1); });
