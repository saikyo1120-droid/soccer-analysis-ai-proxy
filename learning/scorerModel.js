"use strict";
/**
 * server/learning/scorerModel.js
 * ------------------------------------------------
 * v105 N「得点者の予想 + 試合の流れ」(2026年12月・利用者の決定 11/14「L と N は v105 と一緒に」)。
 *
 * ■ 何を出すか(どれも、公開している予想と同じ期待得点 λ から計算する。別の物差しを作らない)
 *   ・得点しそうな選手(各チームの上位3人): その選手が1点以上取る確率
 *       選手の期待得点 = チームの期待得点 λ × (その選手の90分あたりの得点 × この試合の見込みの出場時間 ÷ 90)
 *                                          ÷ (チームの選手が1試合あたりに取っている得点)
 *       確率 = 1 − exp(−選手の期待得点)
 *     90分あたりの得点は、選手索引の今季の得点と出場時間。出場が少ない選手の値は偶然に大きく振れるので、同じ役割(GK・DF・MF・FW)の
 *     全体の平均へ寄せる。寄せる強さ(何試合ぶんの平均を足すか)も選手索引の実測から決める(役割ごとの「本当の差」の大きさと、
 *     偶然の振れの大きさの比。決め打ちしない。測れないときは PRIOR_MATCHES_FALLBACK)。
 *     予想スタメンに入っている選手だけを数える(控えの選手の確率は出さない)。
 *   ・先制点: ホームが先に取る / アウェイが先に取る / 0−0(両チームの λ から)
 *   ・前半・後半: それぞれの時間帯に1点以上入る確率。前半の得点の割合は、学習の材料(過去試合)のハーフタイムの得点で測った値
 *     (測れていなければ出さない)。
 *
 * ■ 確かめ方
 *   答え合わせ(試合の応答に入っている得点の記録)で、出した確率を採点する(Brier・上位1人/上位3人に得点者がいたか・先制点・前半/後半)。
 *
 * ■ 守ること
 *   ・計算だけ(保存先・外部APIに触れない純関数)。材料が足りないときは null(出さない)。推測で埋めない。
 */

const SCORER_TOP_N = 3;
const PRIOR_MATCHES_FALLBACK = 10;  // 寄せる強さを実測できなかったとき(役割の選手が少ない)に使う値(90分×10試合ぶん)
const PRIOR_MATCHES_MIN = 3, PRIOR_MATCHES_MAX = 40; // 実測した強さも、この範囲に収める(極端な値で、本人の実績を無視したり、まったく寄せなかったりしない)
const POS_RATE_MIN_MINUTES = 450;   // 役割ごとの平均を測るときに数える選手(450分 = 5試合ぶん以上)
const TEAM_MIN_GOALS = 5;           // チームの選手の得点の合計がこれ未満なら、取り分を出さない
const XI_MIN_KNOWN = 9;             // 予想スタメンのうち、選手索引に載っている選手がこれ未満なら出さない
const POS_OF_INDEX = { Goalkeeper: "G", Defender: "D", Midfielder: "M", Attacker: "F" };
const fin = (v) => Number.isFinite(v);
const r3 = (v) => Math.round(v * 1000) / 1000;
const r1 = (v) => Math.round(v * 10) / 10;

/**
 * 役割(GK・DF・MF・FW)ごとの、90分あたりの得点の平均と、出場が少ない選手を平均へ寄せる強さ(選手索引の全チームの実測)。
 *   寄せる強さ k(試合数)= 平均 ÷ 「本当の差」の分散。本当の差の分散 = 見かけの分散 − 偶然の振れの平均(ポアソン: 平均 ÷ 試合数)。
 * @param {Array} allPlayers - 選手索引の行(fromIndexRow の形)
 * @returns {{G:number|null, D, M, F, k:{G:number, D, M, F}}}
 */
function positionRates(allPlayers) {
  const acc = { G: [], D: [], M: [], F: [] };
  for (const p of allPlayers || []) {
    const pos = p && POS_OF_INDEX[p.position];
    if (!pos || !fin(p.minutes) || p.minutes < POS_RATE_MIN_MINUTES || !fin(p.goals) || p.goals < 0) continue;
    acc[pos].push({ g: p.goals, n90: p.minutes / 90 });
  }
  const out = { k: {} };
  for (const pos of Object.keys(acc)) {
    const list = acc[pos];
    const n90 = list.reduce((s, x) => s + x.n90, 0);
    const mean = n90 >= 50 ? list.reduce((s, x) => s + x.g, 0) / n90 : null;
    out[pos] = mean;
    let k = PRIOR_MATCHES_FALLBACK;
    if (mean !== null && mean > 0 && list.length >= 30) {
      // 出場時間で重みを付けた見かけの分散と、偶然の振れ(平均 ÷ 試合数)の平均
      let varObs = 0, noise = 0;
      for (const x of list) { const r = x.g / x.n90; varObs += x.n90 * (r - mean) * (r - mean); noise += x.n90 * (mean / x.n90); }
      varObs /= n90; noise /= n90;
      const tau2 = varObs - noise;
      if (tau2 > 0) k = Math.max(PRIOR_MATCHES_MIN, Math.min(PRIOR_MATCHES_MAX, mean / tau2));
      else k = PRIOR_MATCHES_MAX; // 本当の差が見えないほど小さい = 平均へ強く寄せる
    }
    out.k[pos] = Math.round(k * 10) / 10;
  }
  return out;
}

/**
 * 1チームぶんの得点しそうな選手。
 * @param {object} a
 *   a.lambda: そのチームの期待得点(公開している予想と同じもの)
 *   a.xi: 予想スタメン(predictXI の xi = [{id, name, pos}])
 *   a.players: そのチームの選手索引の行
 *   a.posRates: positionRates の戻り値
 *   a.teamMatches: チームのその大会の試合数(順位表の played。無ければ選手の出場数の最大)
 * @returns {Array<{id, name, pos, pct, xg, goals, minutes}>|null}
 */
function teamScorers(a) {
  const o = a || {};
  if (!fin(o.lambda) || o.lambda <= 0 || !Array.isArray(o.xi) || !Array.isArray(o.players)) return null;
  const byId = new Map(o.players.filter((p) => p && fin(Number(p.id))).map((p) => [Number(p.id), p]));
  const known = o.xi.filter((x) => x && byId.has(Number(x.id)));
  if (known.length < XI_MIN_KNOWN) return null;
  const teamGoals = o.players.reduce((s, p) => s + (p && fin(p.goals) && p.goals > 0 ? p.goals : 0), 0);
  if (teamGoals < TEAM_MIN_GOALS) return null;
  const maxApps = o.players.reduce((m, p) => Math.max(m, p && fin(p.appearances) ? p.appearances : 0), 0);
  const matches = fin(o.teamMatches) && o.teamMatches > 0 ? o.teamMatches : maxApps;
  if (!(matches > 0)) return null;
  const T = teamGoals / matches; // チームの選手が1試合あたりに取っている得点
  const rates = o.posRates || {};
  const out = [];
  for (const x of known) {
    const p = byId.get(Number(x.id));
    const pos = x.pos || POS_OF_INDEX[p.position] || null;
    const g = fin(p.goals) && p.goals > 0 ? p.goals : 0;
    const m = fin(p.minutes) && p.minutes > 0 ? p.minutes : 0;
    const prior = pos && fin(rates[pos]) ? rates[pos] : null;
    if (prior === null && m < POS_RATE_MIN_MINUTES) continue; // 役割の平均も、本人の十分な出場も無い選手は数えない
    const kPrior = rates.k && fin(rates.k[pos]) ? rates.k[pos] : PRIOR_MATCHES_FALLBACK;
    const rate90 = prior === null ? g / (m / 90) : (g + kPrior * prior) / (m / 90 + kPrior);
    // この試合の見込みの出場時間: 先発1回あたりの出場時間(出場時間 ÷ 先発数。45〜90分に収める。分からなければ 75分)
    const starts = fin(p.lineups) && p.lineups > 0 ? p.lineups : null;
    const em = starts && m > 0 ? Math.max(45, Math.min(90, m / starts)) : 75;
    const xg = o.lambda * (rate90 * em / 90) / T;
    if (!(xg > 0)) continue;
    out.push({ id: Number(x.id), name: x.name || p.name || null, pos, pct: r1((1 - Math.exp(-xg)) * 100), xg: r3(xg), goals: g, minutes: m });
  }
  out.sort((u, v) => (v.xg - u.xg) || (u.id - v.id));
  return out.slice(0, SCORER_TOP_N);
}

/** 先制点(ホームが先 / アウェイが先 / 0−0)。λ が分からなければ null */
function firstGoalOf(lh, la) {
  if (!fin(lh) || !fin(la) || lh < 0 || la < 0 || lh + la <= 0) return null;
  const p0 = Math.exp(-(lh + la));
  return { homePct: r1((lh / (lh + la)) * (1 - p0) * 100), awayPct: r1((la / (lh + la)) * (1 - p0) * 100), nonePct: r1(p0 * 100) };
}

/** 前半・後半に1点以上入る確率と、それぞれの期待得点。前半の割合 share が測れていなければ null */
function halvesOf(lh, la, share) {
  if (!fin(lh) || !fin(la) || !fin(share) || share <= 0 || share >= 1) return null;
  const l = lh + la;
  return {
    share: r3(share),
    firstExp: r3(l * share), secondExp: r3(l * (1 - share)),
    firstGoalPct: r1((1 - Math.exp(-l * share)) * 100), secondGoalPct: r1((1 - Math.exp(-l * (1 - share))) * 100),
  };
}

/**
 * 1試合ぶんの「得点者 + 試合の流れ」。
 * @returns {{v, lh, la, src, home, away, firstGoal, halves}|null} home/away は teamScorers の戻り値(出せなければ null)
 */
function buildScorerView(a) {
  const o = a || {};
  if (!fin(o.lh) || !fin(o.la)) return null;
  const home = teamScorers({ lambda: o.lh, xi: o.homeXi, players: o.homePlayers, posRates: o.posRates, teamMatches: o.homeMatches });
  const away = teamScorers({ lambda: o.la, xi: o.awayXi, players: o.awayPlayers, posRates: o.posRates, teamMatches: o.awayMatches });
  const firstGoal = firstGoalOf(o.lh, o.la);
  const halves = halvesOf(o.lh, o.la, o.halftimeShare);
  if (!home && !away && !firstGoal && !halves) return null;
  return { v: 1, lh: r3(o.lh), la: r3(o.la), src: o.src || null, home, away, firstGoal, halves };
}

/**
 * 試合の応答の events から、得点の事実を取り出す(オウンゴール・PK失敗は選手の得点に数えない)。
 * @returns {{scorerIds:Set<number>, first:"home"|"away"|"none", firstHalfGoals:number, secondHalfGoals:number, goals:number}|null}
 */
function goalFactsOf(fx, homeId, awayId) {
  const events = fx && Array.isArray(fx.events) ? fx.events : null;
  if (!events) return null;
  const goals = events
    .filter((e) => e && String(e.type || "").toLowerCase() === "goal" && !/missed/i.test(String(e.detail || "")))
    .map((e) => ({
      teamId: e.team ? Number(e.team.id) : NaN,
      playerId: e.player ? Number(e.player.id) : NaN,
      own: /own goal/i.test(String(e.detail || "")),
      t: (e.time && fin(Number(e.time.elapsed)) ? Number(e.time.elapsed) : NaN),
      extra: (e.time && fin(Number(e.time.extra)) ? Number(e.time.extra) : 0),
    }))
    .filter((g) => fin(g.teamId) && fin(g.t) && g.t <= 90); // 延長戦の得点は数えない(予想は90分)
  const scorerIds = new Set(goals.filter((g) => !g.own && fin(g.playerId)).map((g) => g.playerId));
  const ordered = goals.slice().sort((x, y) => (x.t - y.t) || (x.extra - y.extra));
  const firstTeam = ordered.length ? ordered[0].teamId : null;
  const first = firstTeam === null ? "none" : (firstTeam === Number(homeId) ? "home" : (firstTeam === Number(awayId) ? "away" : null));
  if (first === null) return null;
  const firstHalfGoals = goals.filter((g) => g.t <= 45).length;
  return { scorerIds, first, firstHalfGoals, secondHalfGoals: goals.length - firstHalfGoals, goals: goals.length };
}

/**
 * 採点(1試合ぶん)。90分の得点の合計と events の得点の数が合わない試合は採点しない(記録の食い違い)。
 * @returns {{scorers:{n, brierSum, top1:0|1|null, top3:0|1|null, any:boolean}|null, firstGoal:{brier, hit}|null, halves:{brierFirst, brierSecond}|null}|null}
 */
function scoreScorerView(view, facts, actualGoals90) {
  if (!view || !facts) return null;
  if (fin(actualGoals90) && facts.goals !== actualGoals90) return null;
  const out = { scorers: null, firstGoal: null, halves: null };
  const listed = [...(view.home || []), ...(view.away || [])];
  if (listed.length) {
    let brierSum = 0;
    for (const s of listed) { const y = facts.scorerIds.has(s.id) ? 1 : 0; const p = s.pct / 100; brierSum += (p - y) * (p - y); }
    const topOf = (arr) => (arr && arr.length ? arr : null);
    const tops = [topOf(view.home), topOf(view.away)].filter(Boolean);
    const top1 = tops.length ? (tops.some((t) => facts.scorerIds.has(t[0].id)) ? 1 : 0) : null;
    const top3 = tops.length ? (tops.some((t) => t.some((s) => facts.scorerIds.has(s.id))) ? 1 : 0) : null;
    out.scorers = { n: listed.length, brierSum: r3(brierSum), top1, top3, scored: listed.filter((s) => facts.scorerIds.has(s.id)).map((s) => s.id) };
  }
  if (view.firstGoal) {
    const p = { home: view.firstGoal.homePct / 100, away: view.firstGoal.awayPct / 100, none: view.firstGoal.nonePct / 100 };
    const brier = ["home", "away", "none"].reduce((s, k) => s + (p[k] - (facts.first === k ? 1 : 0)) ** 2, 0);
    const pick = ["home", "away", "none"].reduce((b, k) => (p[k] > p[b] ? k : b), "home");
    out.firstGoal = { brier: r3(brier), hit: pick === facts.first ? 1 : 0, actual: facts.first };
  }
  if (view.halves) {
    const y1 = facts.firstHalfGoals > 0 ? 1 : 0, y2 = facts.secondHalfGoals > 0 ? 1 : 0;
    out.halves = { brierFirst: r3((view.halves.firstGoalPct / 100 - y1) ** 2), brierSecond: r3((view.halves.secondGoalPct / 100 - y2) ** 2), first: y1, second: y2 };
  }
  return out;
}

module.exports = {
  SCORER_TOP_N, PRIOR_MATCHES_FALLBACK, PRIOR_MATCHES_MIN, PRIOR_MATCHES_MAX, POS_RATE_MIN_MINUTES, TEAM_MIN_GOALS, XI_MIN_KNOWN,
  positionRates, teamScorers, firstGoalOf, halvesOf, buildScorerView, goalFactsOf, scoreScorerView,
};
