"use strict";
/**
 * server/learning/v105Checks.js
 * ------------------------------------------------
 * v105 L/N の答え合わせの集計(直近30日・答え合わせをした日で数える)。
 *   ・予想スタメン: 予想した11人のうち、実際に先発した人数の平均(チームごとに数える)
 *   ・得点しそうな選手: 出した選手(上位3人)のうち、実際に得点した選手がいた試合の割合・1人ずつの確率の Brier
 *     確率の当てはまり: 出した確率の平均と、実際に得点した割合(同じ選手たち)を並べる(確率が高すぎ/低すぎを見せる)
 *   ・先制点: 一番確率の高い側(ホーム/アウェイ/0−0)が当たった割合・Brier
 *   ・前半/後半: 1点以上入る確率の Brier
 * 記録にある答え合わせの数字(lineupCheck・scorerCheck)を数えるだけ(作り直さない・推測で埋めない)。
 */

const V105_CHECKS_KEY = "learn:v105:checks";
const WINDOW_DAYS = 30;
const DAY_MS = 86400000;
const r1 = (v) => Math.round(v * 10) / 10;
const r2 = (v) => Math.round(v * 100) / 100;
const r4 = (v) => Math.round(v * 10000) / 10000;
const fin = (v) => Number.isFinite(v);

/**
 * @param {Array<object>} records - 答え合わせ済みの記録(learn:ownpred:recent の中身)
 * @param {{nowMs:number, days?:number}} opts
 */
function summarizeV105Checks(records, opts) {
  const o = opts || {};
  const nowMs = fin(o.nowMs) ? o.nowMs : Date.now();
  const days = fin(o.days) && o.days > 0 ? o.days : WINDOW_DAYS;
  const since = nowMs - days * DAY_MS;
  const lu = { teams: 0, hits: 0, predicted: 0, full: 0 };
  const sc = { matches: 0, top3: 0, top1: 0, players: 0, brierSum: 0, pctSum: 0, scored: 0 };
  const fg = { n: 0, hit: 0, brierSum: 0 };
  const hv = { n: 0, brierFirstSum: 0, brierSecondSum: 0 };
  for (const r of records || []) {
    if (!r || !r.resolved) continue;
    const t = r.resolvedAt ? Date.parse(r.resolvedAt) : NaN;
    if (!fin(t) || t < since || t > nowMs + DAY_MS) continue;
    const lc = r.lineupCheck;
    if (lc && typeof lc === "object") {
      for (const side of ["home", "away"]) {
        const h = lc[side];
        if (!h || !fin(h.hits) || !fin(h.predicted) || h.predicted <= 0 || h.hits < 0 || h.hits > h.predicted) continue;
        lu.teams++; lu.hits += h.hits; lu.predicted += h.predicted;
        if (h.hits === 11 && h.predicted === 11) lu.full++;
      }
    }
    const ch = r.scorerCheck;
    if (ch && typeof ch === "object") {
      const s = ch.scorers;
      if (s && fin(s.n) && s.n > 0 && fin(s.brierSum)) {
        sc.matches++; sc.players += s.n; sc.brierSum += s.brierSum;
        if (s.top3 === 1) sc.top3++;
        if (s.top1 === 1) sc.top1++;
        if (Array.isArray(s.scored)) sc.scored += s.scored.length;
        const listed = r.scorers ? [...(r.scorers.home || []), ...(r.scorers.away || [])] : [];
        if (listed.length === s.n) sc.pctSum += listed.reduce((a, x) => a + (fin(x.pct) ? x.pct : 0), 0);
        else sc.pctSum = NaN; // 記録の形がそろっていない回がある → 確率の平均は出さない(でっち上げない)
      }
      const f = ch.firstGoal;
      if (f && fin(f.brier) && (f.hit === 0 || f.hit === 1)) { fg.n++; fg.hit += f.hit; fg.brierSum += f.brier; }
      const h = ch.halves;
      if (h && fin(h.brierFirst) && fin(h.brierSecond)) { hv.n++; hv.brierFirstSum += h.brierFirst; hv.brierSecondSum += h.brierSecond; }
    }
  }
  return {
    v: 1, days, builtAt: new Date(nowMs).toISOString(),
    lineup: lu.teams ? { teams: lu.teams, avgHits: r2(lu.hits / lu.teams), hitSharePct: r1((lu.hits / lu.predicted) * 100), fullElevenTeams: lu.full } : { teams: 0 },
    scorers: sc.matches ? {
      matches: sc.matches, players: sc.players,
      top3Pct: r1((sc.top3 / sc.matches) * 100), top1Pct: r1((sc.top1 / sc.matches) * 100),
      brier: r4(sc.brierSum / sc.players),
      // 当てはまり: 出した確率の平均(%)と、その選手たちが実際に得点した割合(%)
      meanPredPct: fin(sc.pctSum) ? r1(sc.pctSum / sc.players) : null,
      scoredPct: r1((sc.scored / sc.players) * 100),
    } : { matches: 0 },
    firstGoal: fg.n ? { n: fg.n, hitPct: r1((fg.hit / fg.n) * 100), brier: r4(fg.brierSum / fg.n) } : { n: 0 },
    halves: hv.n ? { n: hv.n, brierFirst: r4(hv.brierFirstSum / hv.n), brierSecond: r4(hv.brierSecondSum / hv.n) } : { n: 0 },
  };
}

module.exports = { V105_CHECKS_KEY, WINDOW_DAYS, summarizeV105Checks };
