"use strict";
/**
 * server/learning/predictedLineup.js
 * ------------------------------------------------
 * v105 L「予想スタメン」+ E「先発11人の評価点」(2026年12月・利用者の決定 11/12・11/14)。
 *
 * ■ 予想スタメンの作り方(推測で埋めない)
 *   1. 土台 = そのチームの直近の先発11人(答え合わせ・取り寄せた試合の応答の実際の先発。45日より古ければ使わない)。
 *      予想する試合と同じ大会の先発が45日以内にあれば、それを土台にする(国内リーグの試合の予想に、控え中心のカップ戦の先発を使わない)。
 *   2. その試合に出られない選手(/injuries の「欠場」。その試合の情報がまだ無ければ、直前の試合の負傷者)を外す。
 *   3. 空いた枠は、同じ役割(GK・DF・MF・FW)の選手で埋める:
 *        ① その前の試合(2つ前・3つ前)で先発していた選手(新しい試合を優先)
 *        ② 選手索引の、直近5試合の平均出場時間が長い選手(無ければ今季の出場時間)
 *      埋められなければ空けたまま(11人に満たない予想として出す。誰かを作り出さない)。
 *   4. 出場が不確か(「Questionable」)な選手は外さず、印を付ける。
 *
 * ■ 確かめ方
 *   答え合わせ(試合の応答に入っている実際の先発)・直前の観測(確定スタメン)と比べて「11人中◯人」を記録する。
 *
 * ■ 先発11人の評価点(E)
 *   予想スタメン(朝)・確定スタメン(直前)の11人の、選手索引の今季の平均評価点の平均。8人以上に評価点があるときだけ出す。
 *   予想のモデルの特徴量 xiRatingDiff(重み xiRatingSensitivity・既定0)。重みは自社の記録で学び、関門を通ったときだけ効く。
 *
 * ■ 守ること
 *   ・ここは計算だけ(保存先・外部APIに触れない純関数)。保存・取得は呼び出し側(dailyJob・lineupWatch)。
 */

const XI_KEY_PREFIX = "learn:xi:";   // チームごとの直近の先発(新しい順・最大 XI_KEEP 件)
const XI_KEEP = 3;
const XI_TTL_SECONDS = 120 * 86400;  // 4か月使われなければ消える(シーズンの中断をまたいでも残る長さ)
const XI_MAX_AGE_DAYS = 45;          // 土台にする先発は、キックオフの45日前まで(それより古い先発は今の先発の根拠にしない)
const XI_RATING_MIN_RATED = 8;       // 先発11人のうち、評価点のある選手がこれ未満なら評価点を出さない
const DAY_MS = 86400000;
const POS_OF_INDEX = { Goalkeeper: "G", Defender: "D", Midfielder: "M", Attacker: "F" };
const POS_JA = { G: "GK", D: "DF", M: "MF", F: "FW" };

const fin = (v) => Number.isFinite(v);
/** 選手の番号を取り出す(番号そのもの・[番号, …]・{id} のどれでも) */
const idOfAny = (x) => Number(typeof x === "number" ? x : Array.isArray(x) ? x[0] : (x && x.id));
const posOf = (p) => (p === "G" || p === "D" || p === "M" || p === "F" ? p : null);

/**
 * 試合の応答(/fixtures?id= ・?ids= の1件、または /fixtures/lineups の応答)から、両チームの先発を小さい形で取り出す。
 * 先発が11人そろい、全員の番号(選手ID)が分かるチームだけを返す。
 * @param {object} fx - API の試合1件({fixture, league, lineups})。lineupsOnly のときは /fixtures/lineups の response 配列
 * @returns {{fixtureId, date, leagueId, teams: Array<{teamId, teamName, formation, xi: Array<[id, pos, grid, name]>}>}|null}
 */
function compactLineupsOf(fx, opts) {
  const o = opts || {};
  const lineups = Array.isArray(o.lineups) ? o.lineups : (fx && Array.isArray(fx.lineups) ? fx.lineups : null);
  if (!lineups || !lineups.length) return null;
  const teams = [];
  for (const lu of lineups) {
    const teamId = lu && lu.team ? Number(lu.team.id) : NaN;
    const start = lu && Array.isArray(lu.startXI) ? lu.startXI : [];
    if (!fin(teamId) || start.length !== 11) continue;
    const xi = [];
    for (const s of start) {
      const p = s && s.player;
      const id = p ? Number(p.id) : NaN;
      if (!fin(id)) break;
      xi.push([id, posOf(p.pos), typeof p.grid === "string" ? p.grid : null, String(p.name || "").slice(0, 60)]);
    }
    if (xi.length !== 11 || new Set(xi.map((x) => x[0])).size !== 11) continue;
    teams.push({ teamId, teamName: lu.team && lu.team.name ? String(lu.team.name).slice(0, 60) : null, formation: typeof lu.formation === "string" ? lu.formation.slice(0, 12) : null, xi });
  }
  if (!teams.length) return null;
  const f = fx && fx.fixture ? fx.fixture : {};
  return {
    fixtureId: fin(Number(f.id)) ? Number(f.id) : (fin(Number(o.fixtureId)) ? Number(o.fixtureId) : null),
    date: typeof f.date === "string" ? f.date : (typeof o.date === "string" ? o.date : null),
    leagueId: fx && fx.league && fin(Number(fx.league.id)) ? Number(fx.league.id) : (fin(Number(o.leagueId)) ? Number(o.leagueId) : null),
    teams,
  };
}

/** チームの保存用の1件(learn:xi:<チーム> の要素) */
function teamEntryOf(compact, teamId) {
  if (!compact || !Array.isArray(compact.teams)) return null;
  const t = compact.teams.find((x) => x.teamId === Number(teamId));
  if (!t || !fin(compact.fixtureId)) return null;
  return { f: compact.fixtureId, d: compact.date, l: compact.leagueId, fm: t.formation, xi: t.xi };
}

/** 保存してある一覧に1件を足す(新しい順・同じ試合は置き換え・最大 XI_KEEP 件) */
function mergeTeamLineups(prevList, entry) {
  const list = (Array.isArray(prevList) ? prevList : []).filter((e) => e && fin(e.f) && Array.isArray(e.xi) && (!entry || e.f !== entry.f));
  if (entry && fin(entry.f) && Array.isArray(entry.xi)) list.push(entry);
  list.sort((a, b) => (Date.parse(b.d) || 0) - (Date.parse(a.d) || 0) || (b.f - a.f));
  return list.slice(0, XI_KEEP);
}

/**
 * /injuries の応答から、その試合に出られない選手を出す。
 *   その試合の欠場情報があれば、それを使う(Missing Fixture = 欠場 / Questionable = 出場が不確か)。
 *   まだ無ければ、キックオフ前10日以内の直近の試合の負傷者(出場停止は除く = 消化済みのことがある)を「欠場の見込み」とする。
 * @returns {{out:Set<number>, doubtful:Set<number>, basis:"fixture"|"recent"|"none"}}
 */
function unavailableOf(injuriesResponse, fixtureId, kickoffMs) {
  const all = Array.isArray(injuriesResponse) ? injuriesResponse : [];
  const out = new Set(), doubtful = new Set();
  const forFixture = all.filter((r) => r && r.fixture && Number(r.fixture.id) === Number(fixtureId));
  const add = (r, suspensionsToo) => {
    const p = r && r.player;
    const id = p ? Number(p.id) : NaN;
    if (!fin(id)) return;
    const reason = String((p && p.reason) || "");
    const isSusp = /suspen(d|s)/i.test(reason);
    if (!suspensionsToo && isSusp) return;
    if (/questionable/i.test(String((p && p.type) || ""))) doubtful.add(id); else out.add(id);
  };
  if (forFixture.length) {
    for (const r of forFixture) add(r, true);
    for (const id of out) doubtful.delete(id);
    return { out, doubtful, basis: "fixture" };
  }
  const ko = fin(kickoffMs) ? kickoffMs : Date.now();
  const past = all.filter((r) => r && r.fixture && fin(Date.parse(r.fixture.date)) && Date.parse(r.fixture.date) < ko && ko - Date.parse(r.fixture.date) <= 10 * DAY_MS);
  if (!past.length) return { out, doubtful, basis: "none" };
  const lastT = Math.max(...past.map((r) => Date.parse(r.fixture.date)));
  for (const r of past) if (Date.parse(r.fixture.date) === lastT) add(r, false);
  for (const id of out) doubtful.delete(id);
  return { out, doubtful, basis: "recent" };
}

/**
 * 予想スタメン。
 * @param {object} a
 *   a.lineups: そのチームの直近の先発(teamEntryOf の形の配列。新しい順)
 *   a.unavailable: unavailableOf の戻り値(無ければ誰も外さない)
 *   a.players: 選手索引の行(fromIndexRow の形。{id, name, position, minutes, recent5Minutes, injured})。無くてもよい
 *   a.kickoffMs
 *   a.leagueId: 予想する試合の大会(同じ大会の先発を土台にするため。無ければ直近の先発)
 * @returns {{xi: Array<{id, name, pos, doubtful?:true, from:"last"|"prev"|"index"}>, formation, basedOn:{fixtureId, date},
 *            replaced: Array<{outId, outName, inId, inName}>, unfilled:number, unavailableBasis}|null}
 */
function predictXI(a) {
  const o = a || {};
  const ko = fin(o.kickoffMs) ? o.kickoffMs : Date.now();
  const fresh = (e) => { const t = Date.parse(e.d); return fin(t) && t < ko && ko - t <= XI_MAX_AGE_DAYS * DAY_MS; };
  const all = (Array.isArray(o.lineups) ? o.lineups : []).filter((e) => e && Array.isArray(e.xi) && e.xi.length === 11 && fresh(e));
  if (!all.length) return null;
  all.sort((a, b) => (Date.parse(b.d) - Date.parse(a.d)) || (b.f - a.f));
  // 同じ大会の先発があれば、それを土台にする(無ければ直近の先発)。ほかの先発は、空いた枠を埋める候補(新しい順)
  const sameComp = fin(Number(o.leagueId)) ? all.find((e) => Number(e.l) === Number(o.leagueId)) : null;
  const base = sameComp || all[0];
  const lineups = [base, ...all.filter((e) => e !== base)];
  const un = o.unavailable || { out: new Set(), doubtful: new Set(), basis: "none" };
  const outSet = un.out instanceof Set ? un.out : new Set();
  const doubtSet = un.doubtful instanceof Set ? un.doubtful : new Set();
  const players = Array.isArray(o.players) ? o.players.filter((p) => p && fin(Number(p.id))) : [];
  const nameOf = new Map();
  for (const e of lineups) for (const x of e.xi) if (!nameOf.has(x[0]) && x[3]) nameOf.set(x[0], x[3]);
  for (const p of players) if (!nameOf.has(Number(p.id)) && p.name) nameOf.set(Number(p.id), String(p.name).slice(0, 60));

  const chosen = new Set();
  const xi = [];
  const replaced = [];
  let unfilled = 0;
  const pickReplacement = (pos) => {
    // ① 2つ前・3つ前の試合で、同じ役割で先発していた選手(新しい試合を優先)
    for (const e of lineups.slice(1)) {
      for (const x of e.xi) {
        if (x[1] === pos && !chosen.has(x[0]) && !outSet.has(x[0]) && !base.xi.some((b) => b[0] === x[0])) return { id: x[0], from: "prev" };
      }
    }
    // ② 選手索引: 同じ役割で、直近5試合の平均出場時間(無ければ今季の出場時間)が長い選手。負傷の印がある選手は使わない
    const cands = players
      .filter((p) => POS_OF_INDEX[p.position] === pos && !chosen.has(Number(p.id)) && !outSet.has(Number(p.id)) && p.injured !== true
        && !base.xi.some((b) => b[0] === Number(p.id)))
      .map((p) => ({ id: Number(p.id), r5: fin(p.recent5Minutes) ? p.recent5Minutes : -1, min: fin(p.minutes) ? p.minutes : 0 }))
      .filter((c) => c.r5 > 0 || c.min > 0)
      .sort((x, y) => (y.r5 - x.r5) || (y.min - x.min));
    return cands.length ? { id: cands[0].id, from: "index" } : null;
  };
  for (const x of base.xi) chosen.add(x[0]);
  for (const x of base.xi) {
    const [id, pos] = x;
    if (!outSet.has(id)) {
      xi.push({ id, name: nameOf.get(id) || null, pos: pos || null, from: "last", ...(doubtSet.has(id) ? { doubtful: true } : {}) });
      continue;
    }
    const rep = pos ? pickReplacement(pos) : null;
    if (rep) {
      chosen.add(rep.id);
      xi.push({ id: rep.id, name: nameOf.get(rep.id) || null, pos, from: rep.from, ...(doubtSet.has(rep.id) ? { doubtful: true } : {}) });
      replaced.push({ outId: id, outName: nameOf.get(id) || null, inId: rep.id, inName: nameOf.get(rep.id) || null });
    } else {
      unfilled++;
      replaced.push({ outId: id, outName: nameOf.get(id) || null, inId: null, inName: null });
    }
  }
  return {
    xi, formation: base.fm || null, basedOn: { fixtureId: base.f, date: base.d || null },
    replaced, unfilled, unavailableBasis: un.basis || "none",
  };
}

/**
 * 先発11人の評価点(E): 選手索引の今季の平均評価点の平均。評価点のある選手が XI_RATING_MIN_RATED 人以上のときだけ。
 * @param {Array<number>|Array<{id}>|Array<[id]>} xi
 * @param {Map<number, number>} ratingById
 */
function xiRatingOf(xi, ratingById) {
  if (!Array.isArray(xi) || !(ratingById instanceof Map)) return null;
  const ids = xi.map(idOfAny).filter(fin);
  const rated = ids.map((id) => ratingById.get(id)).filter((r) => fin(r) && r > 0);
  if (rated.length < XI_RATING_MIN_RATED) return null;
  return Math.round((rated.reduce((s, r) => s + r, 0) / rated.length) * 100) / 100;
}

/** 選手索引の行から、評価点の表(選手ID → 今季の平均評価点) */
function ratingMapOf(players) {
  const m = new Map();
  for (const p of players || []) {
    const id = p ? Number(p.id) : NaN;
    if (fin(id) && fin(p.rating) && p.rating > 0) m.set(id, p.rating);
  }
  return m;
}

/** 答え合わせ: 予想した選手のうち、実際に先発した人数 */
function lineupHits(predXi, actualXi) {
  if (!Array.isArray(predXi) || !Array.isArray(actualXi) || actualXi.length !== 11) return null;
  const act = new Set(actualXi.map(idOfAny).filter(fin));
  if (act.size !== 11) return null;
  const pred = predXi.map(idOfAny).filter(fin);
  return { hits: pred.filter((id) => act.has(id)).length, predicted: pred.length };
}

/** 記録に残す小さい形: { xi: [[id, pos, from(l/p/i), doubtful(0/1)]], fm, base:{f, d}, rep: n, unf: n, ub } */
function compactPrediction(pred) {
  if (!pred || !Array.isArray(pred.xi)) return null;
  const fromCode = { last: "l", prev: "p", index: "i" };
  return {
    xi: pred.xi.map((p) => [p.id, p.pos || null, fromCode[p.from] || null, p.doubtful ? 1 : 0, p.name || null]),
    fm: pred.formation || null,
    base: { f: pred.basedOn ? pred.basedOn.fixtureId : null, d: pred.basedOn ? pred.basedOn.date : null },
    rep: pred.replaced ? pred.replaced.filter((r) => r.inId !== null).length : 0,
    unf: pred.unfilled || 0,
    ub: pred.unavailableBasis || "none",
  };
}

module.exports = {
  XI_KEY_PREFIX, XI_KEEP, XI_TTL_SECONDS, XI_MAX_AGE_DAYS, XI_RATING_MIN_RATED, POS_JA,
  compactLineupsOf, teamEntryOf, mergeTeamLineups, unavailableOf, predictXI, xiRatingOf, ratingMapOf, lineupHits, compactPrediction,
};
