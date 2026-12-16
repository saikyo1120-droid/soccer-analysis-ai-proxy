"use strict";

/* ============================================================================
 * v105.1: チームの「所属リーグ」(順位・得点ランキングを引くリーグ)の決め方
 * ----------------------------------------------------------------------------
 * ■ これまでの決め方(features.inferLeagueIdFromFixtures)で起きていたこと
 *   「直近の試合の一覧の、先頭の1試合の大会」を所属リーグにしていた。一覧は新しい順なので、
 *   直近の試合がカップ戦・大陸の大会だったチームは、
 *     ・欧州の大会     … その大会の順位表(リーグフェーズ)の勝点を「順位・勝点」に使っていた
 *     ・国内のカップ戦 … 順位表が無いので「分からない」になっていた
 *   学習の材料(過去試合の行・v102)は「そのチームの国内リーグの順位表」で作っている
 *   (カップ戦の行では、最後の国内リーグ戦から45日以内の国内リーグの表)。
 *   定義が食い違うので、過去試合で学んだ「順位・勝点」の重みが、本番の予想では意味のずれた値に掛かっていた
 *   (本番の実測: 国内カップの週のあとの 12/7 は、外れた試合の 44% で順位が未取得。12/14・12/15 は、
 *    過去試合では良くなる重みが、自社の記録では悪化して不採用)。
 *
 * ■ ここでの決め方(学習の材料と同じ定義)
 *   ・予想する試合がリーグ戦なら、両チームともその試合のリーグ(同じ順位表)
 *   ・カップ戦・大陸の大会・親善試合なら、それぞれのチームの国内リーグ
 *     (最後の国内リーグ戦から45日以内のときだけ。古い表を「今の勝点」として使わない)
 *   ・チームの国内リーグは、直近の試合の一覧から次の順で決める(一覧の並びには頼らず、日付の新しい順に見る):
 *       ① 学習している国内リーグの試合のうち、いちばん新しいもの(昇格・降格の直後も、新しいほうのリーグになる)
 *       ② 節の名前が「Regular Season」の試合のうち、いちばん新しいもの(学習していない国のリーグ)
 *       ③ 3試合以上ある大会のうち、試合数がいちばん多いもの(同数なら新しいほう)
 *     どれにも当たらなければ「分からない」(順位・得点ランキングは使わない。別の大会の表で代用しない)
 * ========================================================================== */

const { DEFAULT_BACKFILL_LEAGUES, isLeagueActive } = require("./historicalBackfill");

// 学習の材料に入っている大陸の大会(チャンピオンズリーグ・ヨーロッパリーグ・カンファレンスリーグ)。国内リーグの候補にしない
const KNOWN_CUP_IDS = new Set(DEFAULT_BACKFILL_LEAGUES.filter((l) => l.cup).map((l) => l.id));
// カップ戦の予想で国内リーグの表を使えるのは、最後の国内リーグ戦からこの日数以内(学習の材料 buildTrainingRows と同じ)
const DOMESTIC_FRESH_DAYS = 45;
const DOMESTIC_FRESH_MS = DOMESTIC_FRESH_DAYS * 24 * 60 * 60 * 1000;
// ③ で国内リーグと見なすのに必要な試合数(直近10試合のうち)
const MIN_COUNT = 3;
// 記録に残す「決め方の版」(これより前の記録は、先頭の1試合の大会で決めていた)
const LEAGUE_RULE_VERSION = 2;

const LEAGUE_ROUND_RE = /^regular season\b/i;
const FRIENDLY_NAME_RE = /friendl/i;

function isKnownCup(leagueId) { return KNOWN_CUP_IDS.has(Number(leagueId)); }
/** 学習している国内リーグか(照合に通って学習の材料に入っているもの。大陸の大会は含めない) */
function isKnownDomestic(leagueId) {
  const n = Number(leagueId);
  return Number.isFinite(n) && n > 0 && !KNOWN_CUP_IDS.has(n) && isLeagueActive(n);
}
/** 節の名前が、リーグ戦のもの(API-Football の「Regular Season - 12」など)か */
function isLeagueRound(round) { return typeof round === "string" && LEAGUE_ROUND_RE.test(round.trim()); }

/** 試合の一覧を、大会の番号つきの小さな行にして、新しい順に並べる(日付の無いものは、渡された並びのまま後ろ) */
function rowsOf(fixtures) {
  const rows = [];
  for (const f of Array.isArray(fixtures) ? fixtures : []) {
    const lg = f && f.league;
    const lid = lg ? Number(lg.id) : NaN;
    if (!Number.isFinite(lid) || lid <= 0) continue;
    const t = Date.parse((f.fixture && f.fixture.date) || "");
    rows.push({ lid, t: Number.isFinite(t) ? t : null, round: lg.round, name: typeof lg.name === "string" ? lg.name : "", idx: rows.length });
  }
  rows.sort((a, b) => {
    if (a.t !== null && b.t !== null && a.t !== b.t) return b.t - a.t;
    if (a.t === null && b.t !== null) return 1;
    if (a.t !== null && b.t === null) return -1;
    return a.idx - b.idx;
  });
  return rows;
}

/**
 * チームの国内リーグ(順位・得点ランキングを引くリーグ)を、直近の試合の一覧から決める。
 * @param {Array} fixtures - API-Football の fixtures(そのチームの直近の試合)
 * @returns {{leagueId:number|null, basis:"known"|"round"|"count"|"none", lastMs:number|null}}
 *   lastMs = そのリーグのいちばん新しい試合の時刻(分からなければ null)
 */
function teamLeagueOf(fixtures) {
  const rows = rowsOf(fixtures);
  if (!rows.length) return { leagueId: null, basis: "none", lastMs: null };
  const known = rows.find((r) => isKnownDomestic(r.lid));
  if (known) return { leagueId: known.lid, basis: "known", lastMs: known.t };
  const reg = rows.find((r) => !isKnownCup(r.lid) && isLeagueRound(r.round));
  if (reg) return { leagueId: reg.lid, basis: "round", lastMs: reg.t };
  const counts = new Map(); // 大会 → { n, first(新しい順での最初の行) }
  for (const r of rows) {
    if (isKnownCup(r.lid) || FRIENDLY_NAME_RE.test(r.name)) continue;
    const c = counts.get(r.lid);
    if (c) c.n++; else counts.set(r.lid, { n: 1, first: r });
  }
  let best = null;
  for (const c of counts.values()) {
    if (c.n < MIN_COUNT) continue;
    // 同数なら新しいほう(rows は新しい順なので、first の並びが前のもの)
    if (!best || c.n > best.n || (c.n === best.n && rows.indexOf(c.first) < rows.indexOf(best.first))) best = c;
  }
  if (best) return { leagueId: best.first.lid, basis: "count", lastMs: best.first.t };
  return { leagueId: null, basis: "none", lastMs: null };
}

/** チームの国内リーグの番号だけ(分からなければ null)。会話・クラブの調査のように「いまのリーグ」を知りたいだけの場所で使う */
function teamLeagueIdOf(fixtures) {
  return teamLeagueOf(fixtures).leagueId;
}

/**
 * 1試合ぶん: ホーム・アウェイそれぞれの「順位・得点ランキングを引くリーグ」。
 * @param {{matchLeagueId?:number, matchRound?:string, homeFixtures?:Array, awayFixtures?:Array, refMs?:number, knownOnly?:boolean}} o
 *   matchLeagueId/matchRound = 予想する試合の大会と節(試合が決まっていない分析では渡さない)
 *   refMs = 「45日以内」を数える基準の時刻(予想する試合のキックオフ。無ければ、鮮度は確かめない)
 *   knownOnly = true なら、リーグ戦でない試合では「学習している国内リーグ」のチームだけに順位を使う(学習の材料と同じ。
 *               学習の材料のカップ戦の行は、国内リーグが材料に無いチームの勝点を「分からない」にしている)
 * @returns {{home:number|null, away:number|null, matchIsLeague:boolean, homeBasis:string, awayBasis:string, homeSeasonLeague:number|null, awaySeasonLeague:number|null}}
 *   basis: "match"(試合のリーグ)/"known"・"round"・"count"(チームの国内リーグ)/
 *          "stale"(国内リーグ戦が45日より前)/"unlearned"(学習していないリーグ。knownOnly のとき)/"none"(分からない)
 *   homeSeasonLeague/awaySeasonLeague = 「今のシーズン」(怪我人などを引く年)を数えるリーグ。順位を引くリーグと同じ。
 *     ただし、順位を「わざと使わない」(stale・unlearned)チームは、チームの国内リーグ(順位には使わないが、今のシーズンは分かる)。
 *     国内リーグも分からなければ、予想する試合の大会(それも無ければ null = 決まり(7月で切り替え)のまま)。
 *     ※ これを null のままにすると、暦年のリーグのクラブが欧州の大会に出る 1〜6月に、終わった前のシーズンの怪我人を取りに行ってしまう。
 */
function leaguesForMatch(o) {
  const x = o || {};
  const mid = Number(x.matchLeagueId);
  const hasMatch = Number.isFinite(mid) && mid > 0;
  const home = teamLeagueOf(x.homeFixtures);
  const away = teamLeagueOf(x.awayFixtures);
  const matchIsLeague = hasMatch && !isKnownCup(mid)
    && (isKnownDomestic(mid) || isLeagueRound(x.matchRound) || (home.leagueId === mid && away.leagueId === mid));
  if (matchIsLeague) return { home: mid, away: mid, matchIsLeague: true, homeBasis: "match", awayBasis: "match", homeSeasonLeague: mid, awaySeasonLeague: mid };
  const ref = Number.isFinite(x.refMs) ? x.refMs : null;
  const knownOnly = x.knownOnly === true;
  const pick = (r) => {
    if (!r.leagueId) return { id: null, basis: "none" };
    if (knownOnly && r.basis !== "known") return { id: null, basis: "unlearned" };
    // 最後の国内リーグ戦が古い(冬の中断・シーズンの変わり目)ときは、その表を「今の勝点」として使わない(学習の材料と同じ)
    if (ref !== null && r.lastMs !== null && ref - r.lastMs > DOMESTIC_FRESH_MS) return { id: null, basis: "stale" };
    return { id: r.leagueId, basis: r.basis };
  };
  const h = pick(home), a = pick(away);
  const seasonLeague = (picked, own) => picked.id ?? own.leagueId ?? (hasMatch ? mid : null);
  return {
    home: h.id, away: a.id, matchIsLeague: false, homeBasis: h.basis, awayBasis: a.basis,
    homeSeasonLeague: seasonLeague(h, home), awaySeasonLeague: seasonLeague(a, away),
  };
}

/** 決め方の結果が「わざと使わない」(材料と同じ定義では値が無い)か。取得の失敗(データ不足)とは分けて数える */
function isByDesignUnknown(basis) { return basis === "stale" || basis === "unlearned"; }

/** これまでの決め方(一覧の先頭の1試合の大会)。新しい決め方と食い違った数を数えるためだけに残す */
function legacyFirstLeagueOf(fixtures) {
  const f = (Array.isArray(fixtures) ? fixtures : []).find((x) => x && x.league && x.league.id);
  return f ? f.league.id : null;
}

module.exports = {
  KNOWN_CUP_IDS, DOMESTIC_FRESH_DAYS, DOMESTIC_FRESH_MS, MIN_COUNT, LEAGUE_RULE_VERSION,
  isKnownCup, isKnownDomestic, isLeagueRound,
  teamLeagueOf, teamLeagueIdOf, leaguesForMatch, legacyFirstLeagueOf, isByDesignUnknown,
};
