"use strict";

/* ============================================================================
 * v105: シーズン(年)の数え方
 * ----------------------------------------------------------------------------
 * API-Football のシーズンは「始まった年」で数える。
 *   ・秋に始まるリーグ(欧州の多く) … 7月で切り替わる(2026年12月なら 2026 = 2026-27 シーズン)
 *   ・1月〜12月で1シーズンのリーグ(MLS・ブラジル・スウェーデン・ノルウェーなど) … 年が変わると切り替わる
 * これまで多くの場所が「7月で切り替わる」決まりだけで数えていたため、暦年のリーグでは 1〜6月に、
 * 終わった前のシーズンの順位・怪我人・成績を「今のもの」として取りに行っていた(例: 2027年4月の MLS で 2026 年の順位)。
 *
 * ここでは「実際のデータが言っているシーズン」を使う。決まりより新しい側にだけ動かし、前には戻さない
 * (= 秋に始まるリーグの答えはこれまでと同じ。劣化しない):
 *   ・試合の予想 … 予想する試合と同じリーグなら、その試合のシーズン。違えば、チームの直近の試合(そのリーグ)のシーズン
 *   ・試合の一覧が手元に無い処理 … 学習の材料(過去試合)で、そのリーグのいちばん新しい試合のシーズン(3日ごとに作り直す)
 *   ・日付で試合を引く処理 … 暦年のリーグの 1〜6月だけ、空ならほかの年でもう一度引く(その日の試合はどれか1つのシーズンにしか無い)
 *
 * v106(2026-12-16・本番の実測): **番号が「翌年」に進んでいるリーグがある(J1)**。
 *   提供元は、J1 の 2026年2〜6月の特別大会(百年構想リーグ)に 2026、8月に始まった 2026/27 シーズンに 2026 ではない番号(翌年の 2027)を付けている
 *   (本番で確かめたこと: league=98&season=2026 で今日の試合を引くと 0件・絞り込みなしの一覧には J1 の試合がある。
 *    season 2026 の順位表は「鹿島 1位・勝点45」= 特別大会の表。実際の 2026/27 は 9位・勝点25)。
 *   v105 までは「今年より先の番号はデータの誤り」として捨てていたため、J1 だけ、順位・得点ランキング・選手の成績・過去試合が
 *   半年前の特別大会のままになっていた。
 *   → 実際の試合が言っている番号なら「今年 + 1」まで採る(laterSeason)。暦年のリーグの 7〜12月は、翌年の番号も候補にする
 *     (過去試合の取り込み = historicalBackfill.seasonsForLeague・日付で引く処理 = seasonCandidatesForDate・選手の今季成績)。
 *     翌年の番号が無いリーグ(MLS・ブラジルなど)では、空の応答が返るだけ(これまでと同じ答え)。
 * ========================================================================== */

// 1月〜12月で1シーズンのリーグ(J1・ブラジル・MLS・スウェーデン・ノルウェー)。v102 で historicalBackfill に置いたものをここへ移した
//   v106: J1 は 2026/27 から秋に始まる形になったが、提供元の番号は「終わる年」(2026/27 = 2027)。
//   1〜6月は「その年」・7〜12月は「翌年」になるので、この一覧に置いたまま、7〜12月に翌年の番号も候補にする(下の nextLabelSeason)
const CALENDAR_YEAR_LEAGUE_IDS = new Set([98, 71, 253, 113, 103]);
// 番号として受け入れる上限: 今年 + これ(実際の試合・学習の材料が言っている番号に限る。それより先はデータの誤りとして捨てる)
const MAX_SEASON_AHEAD = 1;
// 学習の材料から作る「リーグごとの今のシーズン」の保存先(小さい表。サーバーもその場で読む)
const SEASON_NOW_KEY = "learn:seasonnow";
const SEASON_NOW_VERSION = 1;
// いちばん新しい試合がこれより古いリーグは、表を使わない(材料が古い・そのリーグをもう集めていない)
const SEASON_NOW_MAX_AGE_DAYS = 400;

function dateOf(runAt) {
  if (runAt instanceof Date) return runAt;
  const n = Number(runAt);
  return new Date(Number.isFinite(n) ? n : Date.now());
}

/** これまでの決まり: 7月以降はその年、6月まではその前の年(協定世界時) */
function monthRuleSeason(runAt) {
  const d = dateOf(runAt);
  const y = d.getUTCFullYear();
  return d.getUTCMonth() + 1 >= 7 ? y : y - 1;
}

/** シーズン(年)として読める値か(1990〜2100 の整数)。読めなければ null */
function toSeason(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isInteger(n) && n >= 1990 && n <= 2100 ? n : null;
}

/**
 * 新しい側へだけ動かす: 候補が決まり(base)より新しく、「今年 + 1」を超えないときだけ候補を採る。
 *   v106: 上限を「今年」から「今年 + 1」に広げた(J1 の 2026/27 は、2026年のうちから番号 2027)。
 *   候補は、実際の試合の一覧・学習の材料から取ったものだけを渡す(作った番号を渡さない)。
 */
function laterSeason(base, candidate, runAt) {
  const c = toSeason(candidate);
  if (c === null) return base;
  if (c > dateOf(runAt).getUTCFullYear() + MAX_SEASON_AHEAD) return base; // それより先の番号は、データの誤り
  return c > base ? c : base;
}

/**
 * v106: 暦年のリーグの 7〜12月に、ためしに引く「翌年の番号」。それ以外は null。
 *   (番号が「終わる年」のリーグ = J1 では、8月に始まるシーズンが翌年の番号になる。ほかの暦年のリーグでは、まだ無い番号 = 空の応答)
 */
function nextLabelSeason(leagueId, runAt) {
  if (!isCalendarYearLeague(leagueId)) return null;
  const d = dateOf(runAt);
  return d.getUTCMonth() + 1 >= 7 ? d.getUTCFullYear() + 1 : null;
}

function isCalendarYearLeague(leagueId) {
  return CALENDAR_YEAR_LEAGUE_IDS.has(Number(leagueId));
}

/** 試合の一覧(API-Football の fixtures)のうち、そのリーグのいちばん新しい試合のシーズン。無ければ null */
function seasonFromFixtures(fixtures, leagueId) {
  const lid = Number(leagueId);
  if (!Number.isFinite(lid) || !Array.isArray(fixtures)) return null;
  let best = null;
  let bestT = -Infinity;
  for (const f of fixtures) {
    if (!f || !f.league || Number(f.league.id) !== lid) continue;
    const s = toSeason(f.league.season);
    if (s === null) continue;
    const t = Date.parse((f.fixture && f.fixture.date) || "");
    const tt = Number.isFinite(t) ? t : -Infinity;
    if (best === null || tt > bestT) { best = s; bestT = tt; }
  }
  return best;
}

/**
 * チームの「今のシーズン」(順位・怪我人・得点ランキングを引くとき)
 *   ① 予想する試合が同じリーグなら、その試合のシーズン(その試合のシーズンそのもの)
 *   ② チームの直近の試合(そのリーグ)のシーズン … 土台より新しいときだけ
 *   ③ 土台 = そのリーグの今のシーズン(leagueSeasonOf があれば。無ければ決まり = 7月で切り替え)
 * @param {{fixtures?:Array, leagueId?:number, matchLeagueId?:number, matchSeason?:number, runAt?:Date|number, leagueSeasonOf?:Function}} o
 */
function teamSeasonOf(o) {
  const x = o || {};
  const lid = Number(x.leagueId);
  const base = (typeof x.leagueSeasonOf === "function" && Number.isFinite(lid) && lid > 0)
    ? x.leagueSeasonOf(lid)
    : monthRuleSeason(x.runAt);
  if (Number.isFinite(lid) && lid > 0 && Number(x.matchLeagueId) === lid) {
    const ms = toSeason(x.matchSeason);
    if (ms !== null) return ms;
  }
  return laterSeason(base, seasonFromFixtures(x.fixtures, lid), x.runAt);
}

/**
 * v106: 実際の試合(API-Football の fixtures)が言っているシーズンの番号を、リーグごとに覚える。
 *   毎日の学習が、その日に見た試合(予想する試合・チームの直近の試合)を渡す。過去試合の取り込み(seasonsForLeague)が、
 *   ここで見た番号を取りに行く一覧に足す(提供元の番号の付け方が決まりと違っていても、試合がある限り取りこぼさない)。
 *   数えるのは、試合の日が「いまの前後」のものだけ(120日前〜14日先)。古い試合の番号は「いまのシーズン」の証拠にしない。
 * @param {Object<string, number[]>} target - リーグの番号 → 見た番号(小さい順・重複なし)。書き足して返す
 */
function noteSeasonsSeen(target, fixtures, nowMs) {
  const out = (target && typeof target === "object") ? target : {};
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  for (const f of Array.isArray(fixtures) ? fixtures : []) {
    if (!f || !f.league) continue;
    const lid = Number(f.league.id);
    const sn = toSeason(f.league.season);
    if (!Number.isFinite(lid) || lid <= 0 || sn === null) continue;
    const t = Date.parse((f.fixture && f.fixture.date) || "");
    if (!Number.isFinite(t) || now - t > 120 * 86400000 || t - now > 14 * 86400000) continue;
    const key = String(lid);
    const list = Array.isArray(out[key]) ? out[key] : (out[key] = []);
    if (!list.includes(sn)) { list.push(sn); list.sort((a, b) => a - b); }
  }
  return out;
}

/**
 * v106: 見た番号の一覧(noteSeasonsSeen の target)に、リーグごとの今のシーズンの表(learn:seasonnow)の番号も足す。
 *   表 = いま学習の材料にある、そのリーグのいちばん新しい試合のシーズン。いちど材料に入った今季は、次の取り直しでも取りに行く
 *   (「その日に見た番号」は、その日にそのリーグの試合が見えたときしか効かない。決まりにも翌年の番号にも当たらない番号のリーグが、
 *    取り直しの日によって材料に入ったり抜けたりするのを防ぐ)。
 *   足すのは、表が新しいリーグだけ(いちばん新しい試合が SEASON_NOW_MAX_AGE_DAYS より前のリーグ・形の違う行は足さない)。
 *   取りに行く一覧に実際に入るのは、決まりの一覧より新しく、今年 + 1 までの番号だけ(historicalBackfill.seasonsForLeague の observed と同じ扱い)。
 * @param {Object<string, number[]>} target - 書き足して返す
 * @param saved - 保存してある表({ v, byLeague: { リーグの番号: { s, d } } })
 */
function noteSeasonsFromTable(target, saved, runAt) {
  const out = (target && typeof target === "object") ? target : {};
  const table = (saved && saved.v === SEASON_NOW_VERSION && saved.byLeague && typeof saved.byLeague === "object") ? saved.byLeague : null;
  if (!table) return out;
  const nowMs = dateOf(runAt).getTime();
  for (const [key, e] of Object.entries(table)) {
    const lid = Number(key);
    const sn = e ? toSeason(e.s) : null;
    const t = (e && typeof e.d === "string") ? Date.parse(e.d) : NaN;
    if (!Number.isFinite(lid) || lid <= 0 || sn === null) continue;
    if (!Number.isFinite(t) || nowMs - t > SEASON_NOW_MAX_AGE_DAYS * 86400000) continue; // 古い表は使わない
    const k = String(lid);
    const have = Array.isArray(out[k]) ? out[k] : (out[k] = []);
    if (!have.includes(sn)) { have.push(sn); have.sort((a, b) => a - b); }
  }
  return out;
}

/**
 * 学習の材料(過去試合 { leagueId, season, date })から、リーグごとに「いちばん新しい試合のシーズンと日付」を作る。
 * @returns {{ v:number, builtAt:string|null, byLeague: Object<string,{s:number,d:string}> }}
 */
function seasonNowFromMatches(matches, builtAtIso) {
  const byLeague = {};
  for (const m of matches || []) {
    if (!m || !Number.isFinite(m.leagueId) || typeof m.date !== "string") continue;
    const s = toSeason(m.season);
    if (s === null) continue;
    const d = m.date.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
    const key = String(m.leagueId);
    const cur = byLeague[key];
    if (!cur || d > cur.d || (d === cur.d && s > cur.s)) byLeague[key] = { s, d };
  }
  return { v: SEASON_NOW_VERSION, builtAt: builtAtIso || null, byLeague };
}

/**
 * 保存した表から「そのリーグの今のシーズン」を返す関数を作る。
 * 表が無い・形が違う・そのリーグが無い・古すぎる → 決まり(7月で切り替え)のまま。決まりより新しい側にだけ動く。
 */
function makeLeagueSeasonOf(saved, runAt) {
  const at = dateOf(runAt);
  const base = monthRuleSeason(at);
  const nowMs = at.getTime();
  const table = (saved && saved.v === SEASON_NOW_VERSION && saved.byLeague && typeof saved.byLeague === "object") ? saved.byLeague : null;
  return (leagueId) => {
    if (!table) return base;
    const e = table[String(Number(leagueId))];
    if (!e || typeof e.d !== "string") return base;
    const t = Date.parse(e.d);
    if (!Number.isFinite(t) || nowMs - t > SEASON_NOW_MAX_AGE_DAYS * 86400000) return base;
    return laterSeason(base, e.s, at);
  };
}

/**
 * 日付で試合を引くときのシーズンの候補(前から順に試し、応答が空なら次)。
 *   いつもは1つ(そのリーグの今のシーズン)。暦年のリーグの 1〜6月だけ、その年と前の年を足す
 *   (新しいシーズンが始まった直後で、学習の材料がまだ追いついていない日も取りこぼさない)。
 *   v106: 暦年のリーグの 7〜12月は、翌年の番号も足す(J1 の 2026/27 = 2027。リーグの今のシーズンの表がまだ無い日も取りこぼさない)。
 * @param leagueId
 * @param atMs 引く日(その日の正午など)
 * @param leagueSeasonOf makeLeagueSeasonOf の結果(無ければ決まり)
 */
function seasonCandidatesForDate(leagueId, atMs, leagueSeasonOf) {
  const at = dateOf(atMs);
  const first = typeof leagueSeasonOf === "function" ? leagueSeasonOf(leagueId) : monthRuleSeason(at);
  const out = [first];
  if (isCalendarYearLeague(leagueId) && at.getUTCMonth() + 1 <= 6) {
    const y = at.getUTCFullYear();
    for (const s of [y, y - 1]) if (!out.includes(s)) out.push(s);
  }
  const next = nextLabelSeason(leagueId, at);
  if (next !== null && !out.includes(next)) out.push(next);
  return out;
}

module.exports = {
  CALENDAR_YEAR_LEAGUE_IDS, SEASON_NOW_KEY, SEASON_NOW_VERSION, SEASON_NOW_MAX_AGE_DAYS, MAX_SEASON_AHEAD,
  monthRuleSeason, toSeason, laterSeason, isCalendarYearLeague, nextLabelSeason,
  seasonFromFixtures, teamSeasonOf, seasonNowFromMatches, makeLeagueSeasonOf, seasonCandidatesForDate, noteSeasonsSeen, noteSeasonsFromTable,
};
