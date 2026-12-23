"use strict";
/**
 * server/learning/ownElo.js
 * ------------------------------------------------
 * v105 G「自前Elo」(2026年12月・利用者の決定 11/12「E〜I は v103 の実装後に」)。
 *
 * ■ なぜ作るか
 *   これまでクラブの強さの「第二の意見」として clubelo.com の Elo を特徴量(clubEloDiff)に使っていたが、
 *   提供元が 8/30 から応答しなくなり(HTTP 502)、特徴量は全試合 0 のまま眠っている。
 *   学習の材料(過去試合・31大会×5シーズン・約4.2万試合)から、自分で Elo を計算する。
 *
 * ■ 何をするか
 *   ・過去試合を日付順に1回なめて、各試合の「試合前の Elo」を出す(その試合より前の結果だけを使う = 未来を見ない)。
 *   ・パラメータ(K・ホームの補正・シーズンの変わり目の戻し)は、決まった候補の中から、
 *     「前の 4割の試合」(最初の 15%は値が落ち着くまでの助走として採点しない)での予測の当たり具合
 *     (Elo の期待値の Brier)がいちばん良いものを選ぶ。
 *     後ろの 6割は選ぶのに使わない。予想のモデルの交差検証(古い順に5つの時期に分け、前の時期で学んで次の時期で確かめる)のうち、
 *     選ぶのに使った試合と重なるのは2つ目の時期(20〜40%)だけで、3〜5つ目の時期(40〜100%)は、選ぶのに一度も使っていない試合で測る。
 *   ・得点差が大きいほど少し大きく動かす(World Football Elo と同じ形の倍率)。
 *   ・新しく国内リーグに出てきたチーム(昇格など)は、そのリーグの平均より少し下から始める。
 *   ・最後の値(全試合のあと)を、翌日以降の予想が使う表として保存する。
 *
 * ■ 守ること
 *   ・ここは計算だけ(保存先・外部APIに触れない純関数)。
 *   ・試合数が少ないチーム(minMatches 未満)・長く試合の無いチーム(staleDays 超)は「Elo なし」(null)。
 *     推測で埋めない(特徴量は 0 = 予想に影響しない)。
 *   ・予想に効くかどうかは、予想のモデルの重み(ownEloSensitivity・既定 0)を交差検証の関門で学んで決める。
 *     Elo を計算しただけでは、予想は1ビットも変わらない。
 */

const breath = require("./breath"); // v106.1: 重い計算の合間に画面への返事をはさむ道具(計算の中身は変えない)

const ELO_KEY = "learn:ownelo";
const ELO_VERSION = 1;
const DEFAULTS = Object.freeze({
  base: 1500,          // 最初の値(データの最初にいたチーム)
  k: 20,               // 1試合で動く大きさの基準
  hfa: 60,             // ホームの補正(期待値の計算だけに使う)
  regress: 0.2,        // シーズンの変わり目に、リーグの平均へ戻す割合
  newTeamOffset: -50,  // 途中から国内リーグに出てきたチーム(昇格など)の出発点 = リーグの平均 + これ
  minMatches: 10,      // これより試合数の少ないチームは「Elo なし」
  staleDays: 120,      // 最後の試合からこれより長く空いたチームは「Elo なし」(古い値を今の強さとして使わない)
});
// パラメータの候補(決まった表から選ぶ。データを見て候補を増やさない)
const GRID = Object.freeze({ k: [15, 20, 25, 30], hfa: [40, 60, 80], regress: [0, 0.2, 0.33] });
const SELECT_FRACTION = 0.4;   // 前の 4割で選ぶ
const BURN_IN_FRACTION = 0.15; // そのうち最初の 15%は、値が落ち着くまでの助走(採点しない)
const DAY_MS = 86400000;

/** ホームの期待値(引き分け = 0.5 として数える) */
function expectedHome(rHome, rAway, hfa) {
  return 1 / (1 + Math.pow(10, -((rHome + (hfa || 0)) - rAway) / 400));
}
/** 得点差の倍率(World Football Elo の形): 1点差 1・2点差 1.5・3点差以上 (11+差)/8 */
function goalDiffMultiplier(gd) {
  const a = Math.abs(gd);
  if (a <= 1) return 1;
  if (a === 2) return 1.5;
  return (11 + a) / 8;
}

/**
 * 過去試合を日付順に1回なめる。
 * @param {Array<{id, date, leagueId, season, homeId, awayId, hg, ag, cup?:boolean}>} matches - 日付順でなくてもよい(中で並べる)
 * @param {object} params - { k, hfa, regress, base, newTeamOffset, minMatches }
 * @param {{scoreFrom?:number, scoreTo?:number, cupIds?:Set<number>}} [opts]
 *   scoreFrom/scoreTo: 採点する試合の範囲(並べたあとの番号。両チームとも minMatches 以上の試合だけ採点)
 * @returns {{pre: Map<number, number>(preOf で {home, away} に戻す), teams: Map<number, {r, n, last, leagueId, season}>,
 *            score: {n:number, brierSum:number}, ordered:number}}
 */
// 試合前の値は、メモリを節約するため2つの値を1つの整数にまとめて持つ(4万試合で約1MB。null は 0)。
//   Elo は 1〜4095 の範囲に収める(実際の値は 1000〜2200 程度。範囲外になることは無いが、念のため)。
const PRE_BASE = 4096;
function packPre(home, away) {
  const enc = (v) => (Number.isFinite(v) ? Math.max(1, Math.min(PRE_BASE - 1, Math.round(v))) : 0);
  return enc(home) * PRE_BASE + enc(away);
}
/** 試合前の値を取り出す(runElo の pre から)。無ければ {home:null, away:null} */
function preOf(pre, fixtureId) {
  const v = pre instanceof Map ? pre.get(fixtureId) : undefined;
  if (!Number.isFinite(v)) return { home: null, away: null };
  const h = Math.floor(v / PRE_BASE), a = v % PRE_BASE;
  return { home: h > 0 ? h : null, away: a > 0 ? a : null };
}

/** 使える試合だけを、日付順(同じ時刻は試合の番号順)に並べる。時刻は1回だけ読む */
function prepareMatches(matches) {
  const list = [];
  for (const m of matches || []) {
    if (!m || !Number.isFinite(m.homeId) || !Number.isFinite(m.awayId) || !Number.isFinite(m.hg) || !Number.isFinite(m.ag)) continue;
    const t = Date.parse(m.date);
    if (Number.isFinite(t)) list.push({ m, t });
  }
  list.sort((a, b) => (a.t - b.t) || ((a.m.id || 0) - (b.m.id || 0)));
  return list;
}

function runElo(matches, params, opts) {
  const p = { ...DEFAULTS, ...(params || {}) };
  const o = opts || {};
  const cupIds = o.cupIds instanceof Set ? o.cupIds : new Set();
  const list = Array.isArray(o.prepared) ? o.prepared : prepareMatches(matches);
  const keepPre = o.noPre !== true; // パラメータを選ぶときは試合ごとの値を残さない(メモリを使わない)
  const teams = new Map();      // teamId → { r, n, last, leagueId(最後の国内リーグ), season }
  const leagueSum = new Map();  // leagueId → { sum, count }(そのリーグを最後の国内リーグとするチームの合計)
  const pre = new Map();
  const score = { n: 0, brierSum: 0 };
  const from = Number.isFinite(o.scoreFrom) ? o.scoreFrom : Infinity;
  const to = Number.isFinite(o.scoreTo) ? o.scoreTo : -1;

  const leagueAdd = (lid, r) => { if (!Number.isFinite(lid)) return; const s = leagueSum.get(lid) || { sum: 0, count: 0 }; s.sum += r; s.count += 1; leagueSum.set(lid, s); };
  const leagueRemove = (lid, r) => { if (!Number.isFinite(lid)) return; const s = leagueSum.get(lid); if (!s) return; s.sum -= r; s.count -= 1; if (s.count <= 0) leagueSum.delete(lid); };
  const leagueMean = (lid) => { const s = leagueSum.get(lid); return s && s.count > 0 ? s.sum / s.count : null; };
  // シーズンの初めの基準: そのリーグのそのシーズンの最初の試合の時点の平均(= 前のシーズンの終わりの平均)を固定して使う。
  //   チームは1つずつ新しいシーズンに入ってくるので、毎回「いまの平均」を使うと、先に戻したチームの分だけ基準が動き、
  //   試合の順番で値が変わってしまう(リーグのチームが少ないほど大きくずれる)。
  const seasonStartMean = new Map();
  const meanAtSeasonStart = (lid, season) => {
    const key = `${lid}:${season}`;
    if (!seasonStartMean.has(key)) seasonStartMean.set(key, leagueMean(lid));
    return seasonStartMean.get(key);
  };

  /** 国内リーグの試合で、チームの「所属リーグ・シーズン」を更新する(シーズンの変わり目の戻し・新しいチームの出発点) */
  const enter = (teamId, m, isCup) => {
    let t = teams.get(teamId);
    if (!t) {
      // 初めて見るチーム: 国内リーグの試合なら、そのシーズンの初めのリーグの平均 + 出発点のずれ(リーグにまだ誰もいなければ base)
      const mean = isCup ? null : meanAtSeasonStart(m.leagueId, m.season ?? null);
      const r0 = mean === null ? p.base : mean + p.newTeamOffset;
      t = { r: r0, n: 0, last: null, leagueId: isCup ? null : m.leagueId, season: isCup ? null : (m.season ?? null) };
      teams.set(teamId, t);
      if (!isCup) leagueAdd(m.leagueId, t.r);
      return t;
    }
    if (isCup) return t;
    if (t.leagueId !== m.leagueId) {
      // 所属リーグが変わった(昇格・降格・初めての国内リーグ): リーグの平均の計算を付け替えるだけ(値は変えない)
      if (t.leagueId !== null) leagueRemove(t.leagueId, t.r);
      t.leagueId = m.leagueId; t.season = m.season ?? null;
      leagueAdd(t.leagueId, t.r);
      return t;
    }
    if ((m.season ?? null) !== t.season && p.regress > 0) {
      // 同じリーグの新しいシーズン: シーズンの初めのリーグの平均へ少し戻す(移籍・監督交代で強さが変わる分の不確かさ)
      const mean = meanAtSeasonStart(t.leagueId, m.season ?? null);
      if (mean !== null) {
        leagueRemove(t.leagueId, t.r);
        t.r = mean + (1 - p.regress) * (t.r - mean);
        leagueAdd(t.leagueId, t.r);
      }
    }
    t.season = m.season ?? null;
    return t;
  };

  for (let i = 0; i < list.length; i++) {
    const m = list[i].m;
    const t = list[i].t;
    const isCup = cupIds.has(m.leagueId) || m.cup === true;
    const h = enter(m.homeId, m, isCup);
    const a = enter(m.awayId, m, isCup);
    const ready = h.n >= p.minMatches && a.n >= p.minMatches;
    if (keepPre) pre.set(m.id, packPre(h.n >= p.minMatches ? Math.round(h.r) : null, a.n >= p.minMatches ? Math.round(a.r) : null));
    const e = expectedHome(h.r, a.r, p.hfa);
    const s = m.hg > m.ag ? 1 : m.hg < m.ag ? 0 : 0.5;
    if (ready && i >= from && i < to) { score.n++; score.brierSum += (e - s) * (e - s); }
    const delta = p.k * goalDiffMultiplier(m.hg - m.ag) * (s - e);
    // 所属する国内リーグの平均の計算も、値の変化に合わせて動かす(カップ戦で動いた分も)
    if (h.leagueId !== null) leagueRemove(h.leagueId, h.r);
    if (a.leagueId !== null) leagueRemove(a.leagueId, a.r);
    h.r += delta; a.r -= delta; h.n++; a.n++; h.last = t; a.last = t;
    if (h.leagueId !== null) leagueAdd(h.leagueId, h.r);
    if (a.leagueId !== null) leagueAdd(a.leagueId, a.r);
  }
  return { pre, teams, score, ordered: list.length };
}

/**
 * パラメータを決まった候補から選ぶ(前の 4割の試合で、Elo の期待値の Brier が最小のもの)。
 * @returns {{params, brier, n, grid: Array<{k,hfa,regress,brier,n}>}}
 */
function chooseParams(matches, opts) {
  return breath.runSync(chooseParamsGen(matches, opts));
}
/** v106.1: chooseParams の本体(候補1つを採点するごとに切れ目。候補・順番・選び方は同じ) */
function* chooseParamsGen(matches, opts) {
  const o = opts || {};
  const prepared = prepareMatches(matches);
  const total = prepared.length;
  const scoreFrom = Math.floor(total * BURN_IN_FRACTION);
  const scoreTo = Math.floor(total * SELECT_FRACTION);
  const grid = [];
  let best = null;
  for (const k of GRID.k) for (const hfa of GRID.hfa) for (const regress of GRID.regress) {
    const run = runElo(null, { k, hfa, regress }, { scoreFrom, scoreTo, cupIds: o.cupIds, prepared, noPre: true });
    const brier = run.score.n > 0 ? run.score.brierSum / run.score.n : null;
    const row = { k, hfa, regress, brier: brier === null ? null : Math.round(brier * 100000) / 100000, n: run.score.n };
    grid.push(row);
    if (brier !== null && (!best || brier < best.brier - 1e-12)) best = { params: { k, hfa, regress }, brier, n: run.score.n };
    yield; // 切れ目(候補1つぶんの採点が終わったところ)
  }
  return {
    params: best ? best.params : { k: DEFAULTS.k, hfa: DEFAULTS.hfa, regress: DEFAULTS.regress },
    brier: best ? Math.round(best.brier * 100000) / 100000 : null,
    n: best ? best.n : 0,
    selectedOn: { from: scoreFrom, to: scoreTo, total },
    grid,
  };
}

/**
 * 保存する表(全試合のあとの値)。小さく保つ: { teamId: [Elo(整数), 試合数, 最後の試合の日付 "YYYY-MM-DD", 最後の国内リーグ] }
 */
function buildTable(run, ctx) {
  const c = ctx || {};
  const teams = {};
  for (const [id, t] of run.teams) {
    teams[id] = [Math.round(t.r), t.n, Number.isFinite(t.last) ? new Date(t.last).toISOString().slice(0, 10) : null, t.leagueId ?? null];
  }
  return {
    v: ELO_VERSION,
    builtAt: c.nowIso || new Date().toISOString(),
    params: c.params || null,
    choice: c.choice ? { brier: c.choice.brier, n: c.choice.n, selectedOn: c.choice.selectedOn } : null,
    matches: run.ordered,
    through: c.through || null,
    teams,
  };
}

/**
 * 予想に使う Elo(表から)。試合数が少ない・最後の試合から長く空いたチームは null(推測で埋めない)。
 * @param {object} table - buildTable の結果(保存したもの)
 * @param {number} teamId
 * @param {number} kickoffMs
 */
function eloForPrediction(table, teamId, kickoffMs, opts) {
  const o = { ...DEFAULTS, ...(opts || {}) };
  if (!table || table.v !== ELO_VERSION || !table.teams || !Number.isFinite(teamId)) return null;
  const e = table.teams[teamId];
  if (!Array.isArray(e) || !Number.isFinite(e[0]) || !Number.isFinite(e[1])) return null;
  if (e[1] < o.minMatches) return null;
  const last = e[2] ? Date.parse(`${e[2]}T00:00:00Z`) : NaN;
  if (!Number.isFinite(last)) return null;
  const ref = Number.isFinite(kickoffMs) ? kickoffMs : Date.now();
  if (ref - last > o.staleDays * DAY_MS) return null;
  return e[0];
}

module.exports = {
  ELO_KEY, ELO_VERSION, DEFAULTS, GRID, SELECT_FRACTION, BURN_IN_FRACTION,
  expectedHome, goalDiffMultiplier, prepareMatches, runElo, chooseParams, chooseParamsGen, buildTable, eloForPrediction, packPre, preOf, PRE_BASE,
};
