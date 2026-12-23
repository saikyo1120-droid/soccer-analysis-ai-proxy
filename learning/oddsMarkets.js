"use strict";
/**
 * learning/oddsMarkets.js — v107(2026年12月23日): 総得点(2.5点)と両チーム得点のオッズを取り出す
 * ----------------------------------------------------------------------------
 * 毎日の学習は、試合ごとに提供元(API-Football)の /odds を1回だけ呼んでいる(絞り込みなし = その試合の全部の賭け式が返る)。
 * これまでは、その応答から「勝ち・引き分け・負け」(Match Winner)だけを使っていた。
 * 同じ応答に入っている「総得点 2.5点の上/下」と「両チーム得点 あり/なし」も取り出して、記録に残す(問い合わせは1回も増えない)。
 *
 * ■ 何に使うか
 *   市場の「3点以上になる確率」から、その試合の総得点の見込みを逆算できる(learning/goalsModel.js totalFromOver25)。
 *   それを使ったスコアの分布が、実際のスコアを本当によく当てるかは、答え合わせが貯まってから毎晩確かめ、
 *   統計的に良いと言えたときだけ表示に使う(learning/matchContent.js decideMarket)。勝敗の予想(1X2)には使わない。
 *
 * ■ でっち上げ防止
 *   ・賭け式の名前と形は、提供元の資料を機械で読めなかったため、応答の中身で確かめる作りにしてある:
 *     名前が合うもの("Goals Over/Under"・"Both Teams Score")を優先し、無ければ番号(5・8)が合うものを見るが、
 *     どちらの場合も「Over 2.5 と Under 2.5 の両方に、1 より大きいオッズがある」形のときだけ使う。
 *   ・形が合わない・無い試合は null(架空のオッズは作らない)。何件の試合で取れたか・応答に入っていた賭け式の名前は、
 *     毎日の報告(oddsMarkets)に実測として残す。
 *   ・1社ごとに胴元の取り分を除いた確率(1/上 ÷ (1/上 + 1/下))を出し、社をまたいだ中央値を使う(1社の異常値に引きずられない)。
 */

const TOTALS_BET_NAMES = Object.freeze(["goals over/under"]);
const TOTALS_BET_ID = 5;
const BTTS_BET_NAMES = Object.freeze(["both teams score", "both teams to score"]);
const BTTS_BET_ID = 8;
// 2択の賭け式の「1/オッズ の合計」(胴元の取り分こみ)として、ふつうあり得る範囲。外れた社は使わない(線の取り違え・入力ミスを弾く)
const BOOK_SUM_MIN = 0.98, BOOK_SUM_MAX = 1.30;
const NAMES_KEEP = 12;

const round2 = (x) => Math.round(x * 100) / 100;
const round4 = (x) => Math.round(x * 10000) / 10000;

function median(values) {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}
function oddOf(values, test) {
  const hit = (values || []).find((x) => x && typeof x.value === "string" && test(x.value.trim().toLowerCase()));
  const n = hit ? parseFloat(hit.odd) : NaN;
  return Number.isFinite(n) && n > 1 ? n : null;
}
const isOver25 = (s) => /^over\s*2\.5$/.test(s);
const isUnder25 = (s) => /^under\s*2\.5$/.test(s);
const isYes = (s) => s === "yes";
const isNo = (s) => s === "no";

/** 1社の賭け式の一覧から、2択の賭け式(名前 → 番号の順に探す)の2つのオッズを取り出す。形が合わなければ null */
function pairFromBets(bets, names, id, testA, testB) {
  const list = Array.isArray(bets) ? bets.filter((b) => b && typeof b === "object") : [];
  const byName = list.find((b) => typeof b.name === "string" && names.includes(b.name.trim().toLowerCase()));
  const candidates = byName ? [byName] : list.filter((b) => Number(b.id) === id);
  for (const bet of candidates) {
    const a = oddOf(bet.values, testA), b = oddOf(bet.values, testB);
    if (a === null || b === null) continue;
    const sum = 1 / a + 1 / b;
    if (!(sum >= BOOK_SUM_MIN && sum <= BOOK_SUM_MAX)) continue;
    return { a, b, pA: (1 / a) / sum };
  }
  return null;
}

/**
 * /odds の応答から、総得点 2.5点の上/下・両チーム得点のオッズ(社をまたいだ中央値)と、胴元の取り分を除いた確率を取り出す。
 * どちらも取れなければ null。片方だけ取れたら、取れたほうだけ入れる。
 * @returns {{over25?:number, under25?:number, books?:number, pOver25?:number, bttsYes?:number, bttsNo?:number, bttsBooks?:number, pBtts?:number}|null}
 */
function extractTotalsOdds(apiResponse) {
  const entry = apiResponse && Array.isArray(apiResponse.response) ? apiResponse.response[0] : null;
  if (!entry || !Array.isArray(entry.bookmakers)) return null;
  const ov = [], un = [], pOv = [], ye = [], no = [], pYe = [];
  for (const bm of entry.bookmakers) {
    if (!bm || typeof bm !== "object") continue;
    const t = pairFromBets(bm.bets, TOTALS_BET_NAMES, TOTALS_BET_ID, isOver25, isUnder25);
    if (t) { ov.push(t.a); un.push(t.b); pOv.push(t.pA); }
    const b = pairFromBets(bm.bets, BTTS_BET_NAMES, BTTS_BET_ID, isYes, isNo);
    if (b) { ye.push(b.a); no.push(b.b); pYe.push(b.pA); }
  }
  if (!ov.length && !ye.length) return null;
  const out = {};
  if (ov.length) { out.over25 = round2(median(ov)); out.under25 = round2(median(un)); out.books = ov.length; out.pOver25 = round4(median(pOv)); }
  if (ye.length) { out.bttsYes = round2(median(ye)); out.bttsNo = round2(median(no)); out.bttsBooks = ye.length; out.pBtts = round4(median(pYe)); }
  return out;
}

/** 応答に入っていた賭け式の名前(番号つき)を、重なりなく返す(毎日の報告で、提供元の実際の名前を確かめるため) */
function betNamesOf(apiResponse) {
  const entry = apiResponse && Array.isArray(apiResponse.response) ? apiResponse.response[0] : null;
  if (!entry || !Array.isArray(entry.bookmakers)) return [];
  const seen = new Set();
  for (const bm of entry.bookmakers) {
    for (const b of (bm && Array.isArray(bm.bets) ? bm.bets : [])) {
      if (!b || typeof b.name !== "string") continue;
      seen.add(`${Number.isFinite(Number(b.id)) ? Number(b.id) : "?"}:${b.name.trim().slice(0, 40)}`);
    }
  }
  return [...seen];
}

/** 1回の学習のあいだの数え役(何件の試合で取れたか・どんな賭け式が返っていたか) */
function newStats() {
  return { responses: 0, withBookmakers: 0, withTotals: 0, withBtts: 0, names: new Map() };
}
function noteResponse(stats, apiResponse, totals) {
  if (!stats) return;
  stats.responses++;
  const names = betNamesOf(apiResponse);
  if (names.length) stats.withBookmakers++;
  if (totals && Number.isFinite(totals.pOver25)) stats.withTotals++;
  if (totals && Number.isFinite(totals.pBtts)) stats.withBtts++;
  for (const n of names) stats.names.set(n, (stats.names.get(n) || 0) + 1);
}
/** 毎日の報告向けのまとめ(賭け式の名前は、多い順に上位だけ) */
function summarizeStats(stats) {
  if (!stats) return null;
  const names = [...stats.names.entries()].sort((a, b) => (b[1] - a[1]) || (a[0] < b[0] ? -1 : 1));
  return {
    responses: stats.responses, withBookmakers: stats.withBookmakers, withTotals: stats.withTotals, withBtts: stats.withBtts,
    betNamesTop: names.slice(0, NAMES_KEEP).map(([name, n]) => ({ name, n })), betNamesSeen: names.length,
    noteJa: stats.responses
      ? `オッズを問い合わせた${stats.responses}試合のうち、総得点(2.5点)のオッズが取れたのは${stats.withTotals}試合・両チーム得点は${stats.withBtts}試合(賭け式の入った応答は${stats.withBookmakers}試合)。`
      : "今回の学習では、オッズの問い合わせがありませんでした。",
  };
}
/** 同じ日の2回めの学習のまとめを、前のまとめに足す(件数は足し算・名前は多い順に並べ直す) */
function mergeSummaries(previous, current) {
  if (!previous) return current || null;
  if (!current) return previous;
  const names = new Map();
  for (const s of [previous, current]) for (const x of (s.betNamesTop || [])) names.set(x.name, (names.get(x.name) || 0) + (x.n || 0));
  const sorted = [...names.entries()].sort((a, b) => (b[1] - a[1]) || (a[0] < b[0] ? -1 : 1));
  const sum = (k) => (previous[k] || 0) + (current[k] || 0);
  const out = { responses: sum("responses"), withBookmakers: sum("withBookmakers"), withTotals: sum("withTotals"), withBtts: sum("withBtts") };
  return {
    ...out, betNamesTop: sorted.slice(0, NAMES_KEEP).map(([name, n]) => ({ name, n })), betNamesSeen: Math.max(previous.betNamesSeen || 0, current.betNamesSeen || 0),
    noteJa: out.responses
      ? `オッズを問い合わせた${out.responses}試合のうち、総得点(2.5点)のオッズが取れたのは${out.withTotals}試合・両チーム得点は${out.withBtts}試合(賭け式の入った応答は${out.withBookmakers}試合)。`
      : "今回の学習では、オッズの問い合わせがありませんでした。",
  };
}

module.exports = {
  TOTALS_BET_NAMES, TOTALS_BET_ID, BTTS_BET_NAMES, BTTS_BET_ID, BOOK_SUM_MIN, BOOK_SUM_MAX,
  extractTotalsOdds, betNamesOf, newStats, noteResponse, summarizeStats, mergeSummaries,
};
