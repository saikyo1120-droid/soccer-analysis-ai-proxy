"use strict";

/* ============================================================================
 * v106: 毎日の自己点検(「予想しているリーグの最近の試合が、学習の材料に入っているか」)
 * ----------------------------------------------------------------------------
 * 2026-12-16 の精査で、J1 だけ、学習の材料(過去試合)が半年前で止まっていたことが分かった
 * (提供元が J1 の 2026/27 シーズンに「翌年」の番号を付けていて、取りに行く番号の一覧に入っていなかった)。
 * 予想は毎日出していたのに、そのリーグの今季の試合を1試合も学んでいなかった。どこにも警告が出なかった。
 *
 * 同じ種類の事故(番号の付け方の変更・大会の番号の付け替え・取り込みの失敗の見落とし)を、起きた翌日に見つけるための点検。
 *   ・学習の材料の中身を、リーグごとに数える(試合数・いちばん新しい試合の日・いちばん新しいシーズンと、その試合数)
 *   ・自社の予想の記録(答え合わせ済み)と比べて、「予想はしているのに、材料がそこまで来ていない」リーグを一覧にする
 * どれも、記録にある値を数えるだけ(推測・補完はしない)。文は作らない(数字と番号だけ。画面の言語に依らない)。
 * ========================================================================== */

const DAY_MS = 24 * 60 * 60 * 1000;
const FRESHNESS_VERSION = 1;
// 直近この日数に答え合わせ済みの予想があるリーグだけを見る(休みの期間のリーグを「遅れている」と数えない)
const RECENT_DAYS = 21;
// 見るのは、その期間の答え合わせ済みの予想がこの数以上あるリーグ(1〜2試合だけの大会で騒がない)
const MIN_RECORDS = 3;
// 「材料のいちばん新しい試合」が「予想の記録のいちばん新しい試合」より、この日数を超えて古いリーグを「遅れている」とする。
//   比べるのは、材料を作り直した時刻より十分前に終わった試合の記録だけ(下の SETTLE_HOURS)。そこまでは材料に入っているはずなので、
//   ふつうは 0日。延期・日程の組み替えなどで数日ずれることはあるので、余裕を見て 14日
const STALE_LAG_DAYS = 14;
// 材料を作り直した時刻の、この時間より前にキックオフした試合の記録だけを比べる(作り直しの時点で、まだ終わっていない・提供元に結果が出ていない試合を
//   「材料に入っていない」と数えない。シーズンの最初の節の翌朝など、材料の作り直し(3日ごと)がまだ来ていない日に騒がないため)
const SETTLE_HOURS = 36;
// 材料を作り直した時刻が分からないときに仮定する「作り直しからの日数」(作り直しは3日ごと)
const ASSUMED_REBUILD_AGE_DAYS = 3;

const dayKey = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * 学習の材料(過去試合の行)を、リーグごとに数える(純関数)。
 * @param {Array<{leagueId:number, date:string, season?:number}>} rows
 * @returns {Object<string,{n:number, to:string|null, season:number|null, seasonN:number}>}
 *   n = 試合数・to = いちばん新しい試合の日(協定世界時の日付)・season = いちばん新しいシーズンの番号・seasonN = そのシーズンの試合数
 */
function corpusByLeagueOf(rows) {
  const acc = new Map();
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r) continue;
    const lid = Number(r.leagueId);
    if (!Number.isFinite(lid) || lid <= 0) continue;
    const t = Date.parse(r.date || "");
    let e = acc.get(lid);
    if (!e) { e = { n: 0, toMs: null, seasons: new Map() }; acc.set(lid, e); }
    e.n++;
    if (Number.isFinite(t) && (e.toMs === null || t > e.toMs)) e.toMs = t;
    const s = Number(r.season);
    if (Number.isInteger(s)) e.seasons.set(s, (e.seasons.get(s) || 0) + 1);
  }
  const out = {};
  for (const [lid, e] of [...acc.entries()].sort((a, b) => a[0] - b[0])) {
    let season = null;
    for (const s of e.seasons.keys()) if (season === null || s > season) season = s;
    out[String(lid)] = { n: e.n, to: e.toMs === null ? null : dayKey(e.toMs), season, seasonN: season === null ? 0 : e.seasons.get(season) };
  }
  return out;
}

/**
 * 学習の材料の鮮度(純関数)。
 * @param {{byLeague?:object, partial?:boolean, builtAt?:string|null}|null} corpus - modelTuning が返す学習の材料の中身(corpusByLeague)。
 *   builtAt = 材料を作り直した時刻(この時刻より十分前に終わった試合は、材料に入っているはず)
 * @param {Array<object>} records - 自社の予想の記録(learn:ownpred:recent)
 * @param {{nowMs?:number, learnedIds?:Iterable<number>, recentDays?:number, minRecords?:number, staleLagDays?:number}} [opts]
 *   learnedIds = 学習している大会の番号(これに入っているのに材料に1試合も無いリーグは missing に数える)
 * @returns {{v:number, checked:boolean, reason?:string, builtAt:string|null, comparedUntil:string|null, leagues:number, ok:number, stale:Array, missing:Array, maxLagDays:number|null}}
 *   comparedUntil = 比べた記録の範囲(この時刻までにキックオフした試合)
 *   stale = [{leagueId, league, records, recordsTo, corpusTo, lagDays}](遅れの大きい順)
 */
function corpusFreshness(corpus, records, opts) {
  const o = opts || {};
  const nowMs = Number.isFinite(o.nowMs) ? o.nowMs : Date.now();
  const recentDays = Number.isFinite(o.recentDays) ? o.recentDays : RECENT_DAYS;
  const minRecords = Number.isFinite(o.minRecords) ? o.minRecords : MIN_RECORDS;
  const staleLag = Number.isFinite(o.staleLagDays) ? o.staleLagDays : STALE_LAG_DAYS;
  const base = { v: FRESHNESS_VERSION, checked: false, builtAt: null, comparedUntil: null, leagues: 0, ok: 0, stale: [], missing: [], maxLagDays: null };
  const byLeague = corpus && corpus.byLeague && typeof corpus.byLeague === "object" ? corpus.byLeague : null;
  if (!byLeague || !Object.keys(byLeague).length) return { ...base, reason: "no_corpus" };
  if (!Array.isArray(records)) return { ...base, reason: "no_records" };
  const learned = new Set([...(o.learnedIds || [])].map(Number).filter(Number.isFinite));
  // 比べる記録の範囲: 材料を作り直した時刻の SETTLE_HOURS 前までにキックオフした試合(作り直した時刻が分からなければ、3日前に作り直したと仮定する)
  const builtMsRaw = Date.parse((corpus && corpus.builtAt) || "");
  const builtKnown = Number.isFinite(builtMsRaw) && builtMsRaw <= nowMs + DAY_MS;
  const builtMs = builtKnown ? builtMsRaw : nowMs - ASSUMED_REBUILD_AGE_DAYS * DAY_MS;
  const untilMs = builtMs - SETTLE_HOURS * 60 * 60 * 1000;
  // 自社の予想の記録: 直近の答え合わせ済み・公式戦を、リーグごとに(いちばん新しい試合の日)
  const rec = new Map();
  for (const r of records) {
    if (!r || r.resolved !== true || r.official === false) continue;
    const lid = Number(r.leagueId);
    if (!Number.isFinite(lid) || lid <= 0) continue;
    const t = Date.parse(r.kickoff || "");
    if (!Number.isFinite(t) || t > untilMs || nowMs - t > recentDays * DAY_MS) continue;
    let e = rec.get(lid);
    if (!e) { e = { n: 0, toMs: t, league: typeof r.league === "string" ? r.league : null }; rec.set(lid, e); }
    e.n++;
    if (t > e.toMs) e.toMs = t;
  }
  const out = { ...base, checked: true, builtAt: builtKnown ? new Date(builtMsRaw).toISOString() : null, comparedUntil: new Date(untilMs).toISOString() };
  for (const [lid, e] of [...rec.entries()].sort((a, b) => a[0] - b[0])) {
    if (e.n < minRecords) continue;
    const c = byLeague[String(lid)];
    if (!c || !(c.n > 0) || !c.to) {
      // 材料に1試合も無い: 学習している大会なら「入っていない」(学習していない大会の予想は、ここでは見ない)
      if (learned.has(lid)) { out.leagues++; out.missing.push({ leagueId: lid, league: e.league, records: e.n, recordsTo: dayKey(e.toMs) }); }
      continue;
    }
    out.leagues++;
    const cMs = Date.parse(`${c.to}T00:00:00Z`);
    const rDayMs = Date.parse(`${dayKey(e.toMs)}T00:00:00Z`);
    const lagDays = Math.round((rDayMs - cMs) / DAY_MS);
    if (out.maxLagDays === null || lagDays > out.maxLagDays) out.maxLagDays = lagDays;
    if (lagDays > staleLag) out.stale.push({ leagueId: lid, league: e.league, records: e.n, recordsTo: dayKey(e.toMs), corpusTo: c.to, lagDays });
    else out.ok++;
  }
  out.stale.sort((a, b) => b.lagDays - a.lagDays || a.leagueId - b.leagueId);
  return out;
}

module.exports = {
  FRESHNESS_VERSION, RECENT_DAYS, MIN_RECORDS, STALE_LAG_DAYS, SETTLE_HOURS, ASSUMED_REBUILD_AGE_DAYS,
  corpusByLeagueOf, corpusFreshness,
};
