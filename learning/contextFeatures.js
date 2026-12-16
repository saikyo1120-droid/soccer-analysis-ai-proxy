"use strict";
/**
 * server/learning/contextFeatures.js
 * ------------------------------------------------
 * v105 F「試合の事情」(2026年12月・利用者の決定 11/12)。
 *   ・休養日数の差(restDiff)            … 前の試合から何日空いたか
 *   ・欧州カップ戦の疲れ(euroLoadDiff)   … キックオフ前 4日以内に UEFA の大会を戦ったか
 *   ・終盤の優勝・下位争い(stakesDiff)    … 終盤に、優勝争い/下位争いに関わっているか(何も懸かっていない試合との差)
 *   ・ダービー・伝統の一戦(derbySum)      … 決まった組み合わせの表(名前で書き、学習の材料のチーム名から番号を引く)
 *
 * ■ いちばん大事な決まり: 学習の材料(過去試合)と、本番の予想で、同じ関数・同じ定義で作る
 *   重みは過去試合で学ぶので、本番で違う定義の値を入れると、学んだ重みが別のものに掛かってしまう。
 *   ・休養日数・欧州カップ戦は「学習の材料に入っている大会(国内リーグ 31・UEFA の3大会)」の試合だけで数える
 *     (国内カップ戦は学習の材料に無いので、本番でも数えない)。
 *   ・終盤の判定に使う「1シーズンの試合数」は、学習の材料の前のシーズンの実測(リーグごと)。
 *
 * ■ 守ること
 *   ・計算だけ(保存先・外部APIに触れない純関数)。値が分からないときは null(特徴量 0 = 予想に影響しない)。推測で埋めない。
 *   ・予想に効くかどうかは、重み(既定 0)を過去試合の交差検証の関門で学んで決める。
 */

const CTX_META_KEY = "learn:ctxmeta";
const CTX_META_VERSION = 1;
const UEFA_CUP_IDS = Object.freeze([2, 3, 848]); // チャンピオンズリーグ・ヨーロッパリーグ・カンファレンスリーグ(学習の材料に入っている大陸の大会)
const DAY_MS = 86400000;
const REST_CAP_DAYS = 14;      // これより長い休養は 14日として数える(シーズンの初め・中断明けは、どちらも十分休めている)
const REST_LOOKBACK_DAYS = 30; // これより前の試合しか無いときは「分からない」(null)
const EURO_WINDOW_DAYS = 4;    // 中3日 = 4日以内
const LATE_SEASON_FRACTION = 0.85; // シーズンの 85% を過ぎたら「終盤」(38試合のリーグなら残り6試合ほど。それより前は、計算上まだ多くのチームに優勝の可能性が残る)
const DROP_SLOTS = 3;          // 下から何チームを「下位争い」とみなすか(降格の枠の数はリーグで違うので、決まった数で数える)
const DROP_MARGIN_PTS = 3;     // その境目から勝点3以内なら「下位争いに関わっている」

const round1 = (v) => Math.round(v * 10) / 10;
const clip = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/** 前の試合からの日数(小数1桁・上限 14日)。前の試合が分からなければ null */
function restDaysOf(lastMatchMs, kickoffMs) {
  if (!Number.isFinite(lastMatchMs) || !Number.isFinite(kickoffMs) || lastMatchMs >= kickoffMs) return null;
  const days = (kickoffMs - lastMatchMs) / DAY_MS;
  if (days > REST_LOOKBACK_DAYS) return REST_CAP_DAYS; // 長く空いている(シーズンの初め・中断明け)= 十分休めている
  return round1(Math.min(REST_CAP_DAYS, days));
}

/**
 * 直近の試合の一覧から、休養日数と欧州カップ戦の疲れを出す。
 * @param {Array<{t:number, leagueId:number}>} recent - そのチームのキックオフ前の試合(時刻 ms・大会の番号)
 * @param {number} kickoffMs
 * @param {Set<number>} competitionIds - 数える大会(学習の材料に入っている大会)。渡さなければ全部数える
 * @returns {{restDays:number|null, euroLoad:0|1|null}}
 */
function restAndEuroOf(recent, kickoffMs, competitionIds) {
  if (!Array.isArray(recent) || !Number.isFinite(kickoffMs)) return { restDays: null, euroLoad: null };
  let last = null;
  let euro = 0;
  for (const m of recent) {
    if (!m || !Number.isFinite(m.t) || m.t >= kickoffMs) continue;
    if (competitionIds instanceof Set && !competitionIds.has(Number(m.leagueId))) continue;
    if (last === null || m.t > last) last = m.t;
    if (UEFA_CUP_IDS.includes(Number(m.leagueId)) && kickoffMs - m.t <= EURO_WINDOW_DAYS * DAY_MS) euro = 1;
  }
  if (last === null) return { restDays: null, euroLoad: null };
  return { restDays: restDaysOf(last, kickoffMs), euroLoad: euro };
}

/**
 * 終盤の「懸かっているもの」(1 = 優勝争いか下位争いに関わっている / 0 = どちらにも関わっていない / null = 終盤でない・分からない)。
 * @param {{pts:number, played:number, rank:number}} team
 * @param {{teamCount:number, leaderPts:number, dropLinePts:number, seasonGames:number}} table
 *   dropLinePts: 下から DROP_SLOTS 番目のチーム(下位争いの境目)の勝点
 *   seasonGames: そのリーグの1シーズンの試合数(学習の材料の前のシーズンの実測)
 */
function stakesOf(team, table) {
  const t = team || {}, b = table || {};
  if (![t.pts, t.played, t.rank, b.teamCount, b.leaderPts, b.dropLinePts, b.seasonGames].every(Number.isFinite)) return null;
  if (b.teamCount < 6 || b.seasonGames < 10) return null;
  if (t.played < LATE_SEASON_FRACTION * b.seasonGames) return null; // 終盤ではない
  const remaining = b.seasonGames - t.played;
  if (remaining < 1) return null;
  const titleAlive = (b.leaderPts - t.pts) <= 3 * remaining;
  const dropZoneRank = b.teamCount - DROP_SLOTS + 1;   // 下から DROP_SLOTS 番目の順位
  const inDanger = t.rank >= dropZoneRank || (t.pts - b.dropLinePts) <= DROP_MARGIN_PTS;
  return (titleAlive || inDanger) ? 1 : 0;
}

/** 順位表(チームの勝点・得失点差・総得点・試合数)から、終盤の判定に要る値を作る(過去試合・本番で共通) */
function tableSummaryOf(rows) {
  const list = (rows || []).filter((r) => r && Number.isFinite(r.pts) && Number.isFinite(r.played));
  if (!list.length) return null;
  const sorted = list.slice().sort((a, b) => (b.pts - a.pts) || ((b.gd || 0) - (a.gd || 0)) || ((b.gf || 0) - (a.gf || 0)));
  const rankOf = new Map(sorted.map((r, i) => [r.teamId, i + 1]));
  const dropIdx = Math.max(0, sorted.length - DROP_SLOTS);
  return {
    teamCount: sorted.length,
    leaderPts: sorted[0].pts,
    dropLinePts: sorted[dropIdx].pts,
    rankOf,
  };
}

// ---- ダービー・伝統の一戦(名前で書く。学習の材料・本番のチーム名と照らして番号を引く) ----
//   同じ街・地域のダービーと、国を代表する伝統の一戦。名前は API-Football の表記(別の書き方もあれば並べる)。
const DERBY_NAME_PAIRS = Object.freeze([
  // イングランド
  [["Arsenal"], ["Tottenham"]], [["Manchester United"], ["Manchester City"]], [["Liverpool"], ["Everton"]],
  [["Newcastle"], ["Sunderland"]], [["Sheffield Utd", "Sheffield United"], ["Sheffield Wednesday", "Sheffield Wed"]],
  [["Aston Villa"], ["Birmingham", "Birmingham City"]],
  // スペイン
  [["Real Madrid"], ["Atletico Madrid"]], [["Barcelona"], ["Espanyol"]], [["Sevilla"], ["Real Betis"]], [["Athletic Club"], ["Real Sociedad"]],
  [["Barcelona"], ["Real Madrid"]],
  // イタリア
  [["AC Milan"], ["Inter"]], [["AS Roma"], ["Lazio"]], [["Juventus"], ["Torino"]], [["Genoa"], ["Sampdoria"]], [["Inter"], ["Juventus"]],
  // ドイツ
  [["Borussia Dortmund"], ["Schalke 04", "FC Schalke 04"]], [["Hamburger SV"], ["FC St. Pauli", "St. Pauli"]],
  [["FC Koln", "1. FC Köln", "1. FC Koln"], ["Borussia Monchengladbach", "Borussia Mönchengladbach"]],
  [["Bayern Munich", "Bayern München"], ["Borussia Dortmund"]],
  // フランス
  [["Paris Saint Germain"], ["Marseille"]], [["Lyon"], ["Saint Etienne", "Saint-Etienne"]],
  // オランダ・ポルトガル・トルコ・スコットランド
  [["Ajax"], ["Feyenoord"]], [["Benfica"], ["Sporting CP"]], [["Porto", "FC Porto"], ["Benfica"]],
  [["Galatasaray"], ["Fenerbahce"]], [["Besiktas"], ["Galatasaray"]], [["Fenerbahce"], ["Besiktas"]],
  [["Celtic"], ["Rangers"]],
  // ほかの欧州
  [["Club Brugge", "Club Brugge KV"], ["Cercle Brugge"]], [["Anderlecht"], ["Standard Liege"]],
  [["Olympiakos Piraeus"], ["Panathinaikos"]], [["Sparta Praha"], ["Slavia Praha"]],
  [["Red Star Belgrade", "Crvena Zvezda"], ["FK Partizan", "Partizan"]], [["Dinamo Zagreb"], ["HNK Hajduk Split", "Hajduk Split"]],
  [["FC Copenhagen"], ["Brondby", "Brøndby"]], [["AIK Stockholm", "AIK"], ["Djurgardens IF"]], [["Djurgardens IF"], ["Hammarby FF"]], [["AIK Stockholm", "AIK"], ["Hammarby FF"]],
  [["FC Zurich"], ["Grasshoppers"]], [["Maccabi Tel Aviv"], ["Hapoel Tel Aviv"]], [["Ferencvarosi TC"], ["Ujpest"]],
  // 南米・アジア・北米
  [["Flamengo"], ["Fluminense"]], [["Flamengo"], ["Vasco DA Gama", "Vasco da Gama"]], [["Corinthians"], ["Palmeiras"]], [["Sao Paulo"], ["Corinthians"]],
  [["Gremio"], ["Internacional"]], [["Atletico-MG", "Atletico Mineiro"], ["Cruzeiro"]],
  [["Gamba Osaka"], ["Cerezo Osaka"]], [["Yokohama F. Marinos"], ["Kawasaki Frontale"]],
  [["LA Galaxy", "Los Angeles Galaxy"], ["Los Angeles FC"]],
]);

const normName = (s) => String(s || "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/**
 * ダービーの表を、チームの番号の組にする(学習の材料のチーム名 namesById から引く)。
 * 名前が見つからない組は使わない(使えなかった組は unresolved として残す)。
 * @param {object} namesById - { teamId: "チーム名" }
 * @returns {{pairs: string[], unresolved: number}} pairs は "小さい番号-大きい番号"
 */
function resolveDerbyPairs(namesById) {
  const byName = new Map();
  for (const [id, name] of Object.entries(namesById || {})) {
    const n = normName(name);
    if (!n) continue;
    if (!byName.has(n)) byName.set(n, []);
    byName.get(n).push(Number(id));
  }
  const idsOf = (variants) => {
    const out = new Set();
    for (const v of variants) for (const id of byName.get(normName(v)) || []) if (Number.isFinite(id)) out.add(id);
    return [...out];
  };
  const pairs = new Set();
  let unresolved = 0;
  for (const [a, b] of DERBY_NAME_PAIRS) {
    const A = idsOf(a), B = idsOf(b);
    // 同じ名前のチームが複数(別の国の同名クラブ)あるときは使わない(取り違えない)
    if (A.length !== 1 || B.length !== 1 || A[0] === B[0]) { unresolved++; continue; }
    pairs.add(pairKey(A[0], B[0]));
  }
  return { pairs: [...pairs].sort(), unresolved };
}
function pairKey(a, b) { return a < b ? `${a}-${b}` : `${b}-${a}`; }
/** その組み合わせがダービーか(1/0)。表が無ければ null */
function derbyOf(homeId, awayId, pairSet) {
  if (!(pairSet instanceof Set) || !Number.isFinite(homeId) || !Number.isFinite(awayId)) return null;
  return pairSet.has(pairKey(homeId, awayId)) ? 1 : 0;
}

// v106: 「形が違うシーズン」を飛ばす境目。終わったシーズンの試合数(1チームの最多)が、その1つ前の終わったシーズンのこの割合より少なければ、
//   短い特別な大会・途中で打ち切られたシーズンとみなして、1つ前のシーズンの数を使う。
//   本番の実測(2026-12-16): J1 の番号 2026 は 2〜6月の特別大会(百年構想リーグ。1チーム 18〜20試合)。ふだんの J1 は 38試合。
//   これを「1シーズンの試合数」に使うと、38試合のシーズンの半分(第17節)から「終盤」と数え、第20節で「残り 0」になる。
//   ふつうの変更(38 → 34試合 = 0.89 など)は、これまでどおり、いちばん新しい終わったシーズンの数をそのまま使う。
const SHORT_SEASON_RATIO = 0.8;
/**
 * リーグごとの「1シーズンの試合数」(学習の材料の実測): そのリーグの、いちばん新しい「終わったシーズン」で、
 * 1チームがいちばん多く戦った試合数。カップ戦は対象外。
 *   v106: いちばん新しい終わったシーズンが「形が違う」(1つ前の SHORT_SEASON_RATIO 倍より少ない)ときは、1つ前へさかのぼる。
 * @param {Array<{leagueId, season, homeId, awayId}>} matches
 * @param {Set<number>} cupIds
 * @param {number|string} currentSeasonOf - (leagueId) → いま進行中のシーズン(これより前のシーズンから選ぶ)
 */
function seasonGamesByLeague(matches, cupIds, currentSeasonOf) {
  const played = new Map(); // "league:season" → Map(team → games)
  for (const m of matches || []) {
    if (!m || (cupIds instanceof Set && cupIds.has(m.leagueId))) continue;
    const key = `${m.leagueId}:${m.season}`;
    if (!played.has(key)) played.set(key, new Map());
    const t = played.get(key);
    t.set(m.homeId, (t.get(m.homeId) || 0) + 1);
    t.set(m.awayId, (t.get(m.awayId) || 0) + 1);
  }
  const done = new Map(); // リーグ → [{ season, maxGames }](終わったシーズン)
  for (const [key, t] of played) {
    const [lid, season] = key.split(":");
    const cur = typeof currentSeasonOf === "function" ? currentSeasonOf(Number(lid)) : null;
    if (cur !== null && cur !== undefined && String(season) === String(cur)) continue; // 進行中のシーズンは使わない
    const maxGames = Math.max(...t.values());
    if (!(maxGames >= 10)) continue;
    if (!done.has(lid)) done.set(lid, []);
    done.get(lid).push({ season: String(season), maxGames });
  }
  const out = {};
  for (const [lid, list] of done) {
    list.sort((a, b) => (a.season < b.season ? 1 : a.season > b.season ? -1 : 0)); // 新しい順
    let i = 0;
    while (i + 1 < list.length && list[i].maxGames < SHORT_SEASON_RATIO * list[i + 1].maxGames) i++; // 形が違うシーズンを飛ばす
    out[lid] = list[i].maxGames;
  }
  return out;
}

/** 特徴量: 休養日数の差(ホーム − アウェイ)を 7日で割って ±1 に収める。片方でも分からなければ null */
function restDiffOf(hRest, aRest) {
  if (!Number.isFinite(hRest) || !Number.isFinite(aRest)) return null;
  return Math.round(clip((hRest - aRest) / 7, -1, 1) * 1000) / 1000;
}

// ---- 終盤の争い(stakes)を数えるリーグ ----
//   1つの順位表で、全チームがホームとアウェイで1回ずつ当たり(2回戦総当たり)、下位が降格するリーグだけ。
//   ・途中で上位/下位の組に分かれるリーグ(ベルギー・スコットランド・デンマーク・イスラエル・ギリシャ・チェコ・スイス・セルビア)は、
//     組に分かれたあとの順位表(勝点の半減など)が、学習の材料で数える「そのシーズンの全試合の合計」と一致しないので数えない。
//   ・降格の無いリーグ(MLS)・当たる回数が2回より多いリーグ(クロアチア・ハンガリー・アゼルバイジャン)も数えない。
//   ・数えるリーグでも、そのシーズンに同じ組み合わせが3回以上あった(特別な大会が混じっているなど、形が違う)ときは数えない
//     (standardSeasonKeysOf。学習の材料の実測で決める)。
const STAKES_LEAGUE_IDS = Object.freeze([39, 140, 78, 135, 61, 88, 94, 203, 40, 71, 141, 79, 113, 103, 106, 98]);
const STAKES_MAX_MEETINGS = 2;
/**
 * 「形が普通のシーズン」(終盤の争いを数えてよいリーグ・シーズン)の一覧: "リーグ:シーズン"。
 * 数えるリーグ(STAKES_LEAGUE_IDS)のうち、同じ2チームの対戦がそのシーズンに STAKES_MAX_MEETINGS 回以下で、チームが10以上のもの。
 */
function standardSeasonKeysOf(matches) {
  const meet = new Map(); // "league:season" → { pairs: Map, teams: Set }
  for (const m of matches || []) {
    if (!m || !STAKES_LEAGUE_IDS.includes(Number(m.leagueId)) || !Number.isFinite(m.homeId) || !Number.isFinite(m.awayId)) continue;
    const key = `${m.leagueId}:${m.season}`;
    let e = meet.get(key);
    if (!e) { e = { pairs: new Map(), teams: new Set(), max: 0 }; meet.set(key, e); }
    const pk = pairKey(m.homeId, m.awayId);
    const c = (e.pairs.get(pk) || 0) + 1;
    e.pairs.set(pk, c);
    if (c > e.max) e.max = c;
    e.teams.add(m.homeId); e.teams.add(m.awayId);
  }
  const out = [];
  for (const [key, e] of meet) if (e.max <= STAKES_MAX_MEETINGS && e.teams.size >= 10) out.push(key);
  return out.sort();
}

/**
 * 本番: /standings の応答から、その試合のリーグの順位表をまとめて、そのチームの終盤の争いを出す(学習の材料と同じ定義)。
 *   組が1つの順位表で、同じチームが2回出てこないときだけ(組に分かれた表は、学習の材料の数え方と違うので使わない)。
 * @returns {1|0|null}
 */
function stakesFromStandings(standingsResponse, leagueId, season, teamId, meta) {
  const m = meta || {};
  if (!STAKES_LEAGUE_IDS.includes(Number(leagueId))) return null;
  const sKeys = Array.isArray(m.standardSeasons) ? m.standardSeasons : [];
  if (!sKeys.includes(`${leagueId}:${season}`)) return null;
  const sg = m.seasonGames ? Number(m.seasonGames[leagueId]) : NaN;
  if (!Number.isFinite(sg)) return null;
  const lg = (standingsResponse || []).map((r) => r && r.league).find((l) => l && Number(l.id) === Number(leagueId)
    && (season === undefined || season === null || String(l.season) === String(season)));
  if (!lg || !Array.isArray(lg.standings) || lg.standings.length !== 1 || !Array.isArray(lg.standings[0])) return null;
  const seen = new Set();
  const rows = [];
  for (const r of lg.standings[0]) {
    const id = r && r.team ? Number(r.team.id) : NaN;
    if (!Number.isFinite(id) || seen.has(id)) return null;
    seen.add(id);
    const all = r.all || {};
    const gf = all.goals && Number.isFinite(all.goals.for) ? all.goals.for : null;
    const ga = all.goals && Number.isFinite(all.goals.against) ? all.goals.against : null;
    if (!Number.isFinite(r.points) || !Number.isFinite(all.played)) return null;
    rows.push({ teamId: id, pts: r.points, played: all.played, gf: gf ?? 0, gd: (gf !== null && ga !== null) ? gf - ga : 0 });
  }
  const sum = tableSummaryOf(rows);
  const t = rows.find((r) => r.teamId === Number(teamId));
  if (!sum || !t) return null;
  return stakesOf({ pts: t.pts, played: t.played, rank: sum.rankOf.get(t.teamId) },
    { teamCount: sum.teamCount, leaderPts: sum.leaderPts, dropLinePts: sum.dropLinePts, seasonGames: sg });
}

/** 本番: API の /fixtures の配列 → 休養日数・欧州カップ戦の判定に使う形 [{t, leagueId}](終わった試合だけ) */
const FINISHED_STATUSES = Object.freeze(["FT", "AET", "PEN"]);
function recentFromApiFixtures(fixtures) {
  const out = [];
  for (const f of fixtures || []) {
    if (!f || !f.fixture || !f.league) continue;
    const st = f.fixture.status && f.fixture.status.short;
    if (st && !FINISHED_STATUSES.includes(st)) continue;
    const t = Date.parse(f.fixture.date);
    const lid = Number(f.league.id);
    if (Number.isFinite(t) && Number.isFinite(lid)) out.push({ t, leagueId: lid });
  }
  return out;
}

/**
 * 本番の予想(毎日の予想・その場の分析)で、両チームの「試合の事情」と自前Elo を作る(学習の材料と同じ定義・同じ関数)。
 *   学習の材料の目次(learn:ctxmeta)が無い日(v105 の最初の作り直しの前・読めなかった日)は、事情はすべて null(特徴量 0 = 予想に影響しない)。
 *   自前Elo の表(learn:ownelo)が無い・そのチームが表に無い/試合が少ない/長く試合が無いときも null。
 * @param {object} a
 *   a.homeId, a.awayId, a.kickoffMs, a.leagueId, a.season: 予想する試合
 *   a.homeFixtures / a.awayFixtures: 両チームの直近の試合(API の /fixtures の配列)
 *   a.standingsResponse: その試合のリーグ・シーズンの /standings の応答(無ければ終盤の争いは null)
 *   a.meta: learn:ctxmeta / a.eloTable: learn:ownelo / a.eloForPrediction: ownElo.eloForPrediction
 * @returns {{home:object, away:object}} 各側 { ownElo, restDays, euroLoad, stakes, derby }
 */
function liveMatchContext(a) {
  const o = a || {};
  const meta = o.meta && o.meta.v === CTX_META_VERSION ? o.meta : null;
  const elo = (id) => (typeof o.eloForPrediction === "function" && o.eloTable ? o.eloForPrediction(o.eloTable, id, o.kickoffMs) : null);
  const side = (id, fixtures) => {
    const out = { ownElo: null, restDays: null, euroLoad: null, stakes: null, derby: null };
    const e = elo(id);
    out.ownElo = Number.isFinite(e) ? e : null;
    if (!meta) return out;
    const comp = new Set((meta.competitionIds || []).map(Number));
    const re = restAndEuroOf(recentFromApiFixtures(fixtures), o.kickoffMs, comp.size ? comp : undefined);
    out.restDays = re.restDays; out.euroLoad = re.euroLoad;
    out.stakes = o.standingsResponse ? stakesFromStandings(o.standingsResponse, o.leagueId, o.season, id, meta) : null;
    return out;
  };
  const home = side(o.homeId, o.homeFixtures);
  const away = side(o.awayId, o.awayFixtures);
  if (meta && Array.isArray(meta.derbyPairs)) {
    const d = derbyOf(Number(o.homeId), Number(o.awayId), new Set(meta.derbyPairs));
    home.derby = d; away.derby = d;
  }
  // 休養日数・欧州の疲れは、両チームとも分かるときだけ使う(片方だけの値で差を作らない。学習の材料と同じ)
  if (home.restDays === null || away.restDays === null) { home.restDays = null; away.restDays = null; home.euroLoad = null; away.euroLoad = null; }
  return { home, away };
}

// ---- v105 N: 前半の得点の割合(学習の材料のハーフタイムの得点から測る。リーグごと・全体) ----
//   予想は「90分の期待得点 × 前半の割合」で前半/後半に分ける。割合はここで測った値だけを使う(測れていなければ出さない)。
const HALFTIME_MIN_MATCHES = 300; // リーグごとの割合は、これだけ試合があるときだけ使う(少なければ全体の値)
function halftimeShareOf(matches) {
  const byLeague = new Map();
  let goals = 0, firstHalf = 0, n = 0;
  for (const m of matches || []) {
    if (!m || !Number.isFinite(m.th) || !Number.isFinite(m.ta) || !Number.isFinite(m.hg) || !Number.isFinite(m.ag)) continue;
    const g = m.hg + m.ag, f = m.th + m.ta;
    if (f > g) continue; // 90分の得点より前半の得点が多い = 記録の誤り(数えない)
    n++; goals += g; firstHalf += f;
    const e = byLeague.get(m.leagueId) || { goals: 0, firstHalf: 0, n: 0 };
    e.goals += g; e.firstHalf += f; e.n++;
    byLeague.set(m.leagueId, e);
  }
  const share = (e) => (e.goals > 0 ? Math.round((e.firstHalf / e.goals) * 10000) / 10000 : null);
  const out = { overall: n > 0 ? { share: share({ goals, firstHalf }), goals, matches: n } : null, byLeague: {} };
  for (const [lid, e] of byLeague) if (e.n >= HALFTIME_MIN_MATCHES && e.goals > 0) out.byLeague[lid] = { share: share(e), matches: e.n };
  return out;
}
/** その試合の前半の割合(リーグの値があればそれ、無ければ全体の値。どちらも無ければ null = 出さない) */
function halftimeShareFor(meta, leagueId) {
  const h = meta && meta.halftime;
  if (!h) return null;
  const lg = h.byLeague && h.byLeague[leagueId];
  if (lg && Number.isFinite(lg.share)) return lg.share;
  return h.overall && Number.isFinite(h.overall.share) ? h.overall.share : null;
}

// ---- 自社の予想の記録に、学習の材料の行から v105 の特徴量を補う ----
//   v105 より前に立てた予想の記録には、この5つの値が無い(当時は計算していなかった)。
//   重みを自社の記録で学ぶ・確かめるとき(A・挑戦者・B の確認)に、同じ試合の学習の材料の値(その試合より前の情報だけで作ったもの)を補う。
//   保存してある記録そのものは書き換えない(写しを返す)。補った項目は ctxEnriched に名前を残す(本番で作った値と区別できる)。
const CTX_FEAT_KEY = "learn:ctxfeat:recent";
const CTX_FEAT_KEYS = Object.freeze(["ownEloDiff", "restDiff", "euroLoadDiff", "stakesDiff", "derbySum"]);
// ---- v105.1: 定義を直した特徴量(直す前の記録は、学習の材料の値に置き換える) ----
//   順位・勝点(standingsDiff): v105.1 より前の予想は、チームのリーグを「直近の1試合の大会」で決めていたため、直近がカップ戦・欧州の大会だった
//   チームでは、別の大会の順位表の勝点が入っているか、「分からない」(0)になっている(learning/leagueRule.js の説明)。
//   学習の材料の行は、はじめから国内リーグの順位表で作ってある。重みを自社の記録で学ぶ・確かめるときは、
//   直す前の記録(leagueBasis の印が無い記録)の順位・勝点を、同じ試合の学習の材料の値に置き換える
//   (これからの予想と同じ定義の値で学ぶため。保存してある記録そのものは書き換えない)。
const CTX_REDEFINED_KEYS = Object.freeze(["standingsDiff"]);
// 表の1行の並び(前の5つ = 無ければ補う/後ろ = 直す前の記録だけ置き換える)。v105 が作った表(5つだけ)も読める
const CTX_MAP_KEYS = Object.freeze([...CTX_FEAT_KEYS, ...CTX_REDEFINED_KEYS]);
const CTX_FEAT_DAYS = 150;
// 表の値は小数3桁に丸めて保存する(modelTuning.buildCtxFeatMap がこの関数を使う。数にならない値は 0)。
//   置き換えるのは、丸めの範囲(0.0005)を超えて違うときだけ(= 定義が違っていた記録だけ)。
//   丸めの違いしか無い記録(リーグを正しく決められていた記録)は、本番で作った値のまま使う(置き換えた数にも数えない)。
const CTX_MAP_SCALE = 1000;
const CTX_ROUND_TOL = 0.5 / CTX_MAP_SCALE + 1e-9;
function roundCtxValue(v) { return Number.isFinite(v) ? Math.round(v * CTX_MAP_SCALE) / CTX_MAP_SCALE : 0; }
/** リーグの決め方を直す前に立てた予想の記録か(v105.1 以降の記録には leagueBasis.v = 2 が付いている) */
function isBeforeLeagueRule(record) {
  return !(record && record.leagueBasis && Number(record.leagueBasis.v) >= 2);
}
/**
 * @param {object} record - 自社の予想の記録(features を持つ)
 * @param {object} featMap - { 試合の番号: [ownEloDiff, restDiff, euroLoadDiff, stakesDiff, derbySum, standingsDiff] }
 * @param {{replaceEnriched?:boolean}} [opts] - true なら、前に補った値(ctxEnriched)を、この表の値で置き換える
 * @returns {object} 補ったときは features を差し替えた写し・補う必要が無い/補えないときは元の記録
 */
function enrichRecordFeatures(record, featMap, opts) {
  if (!record || !record.features || typeof record.features !== "object" || !featMap) return record;
  const prev = Array.isArray(record.ctxEnriched) ? record.ctxEnriched : [];
  const replace = !!(opts && opts.replaceEnriched);
  const missing = (k) => record.features[k] === undefined || (replace && prev.includes(k));
  const old = isBeforeLeagueRule(record);
  const redo = (k) => old && (replace || !prev.includes(k));
  if (!CTX_FEAT_KEYS.some(missing) && !CTX_REDEFINED_KEYS.some(redo)) return record; // v105.1 以降の記録(本番で作った値がある)
  const row = featMap[record.fixtureId];
  if (!Array.isArray(row)) return record;
  const add = {};
  CTX_FEAT_KEYS.forEach((k, i) => { if (missing(k) && Number.isFinite(row[i])) add[k] = row[i]; });
  CTX_REDEFINED_KEYS.forEach((k, j) => {
    const v = row[CTX_FEAT_KEYS.length + j];
    const cur = record.features[k];
    const sameWithinRounding = Number.isFinite(cur) && Math.abs(cur - v) <= CTX_ROUND_TOL;
    if (redo(k) && Number.isFinite(v) && !sameWithinRounding) add[k] = v;
  });
  const keys = Object.keys(add);
  if (!keys.length) return record;
  return { ...record, features: { ...record.features, ...add }, ctxEnriched: [...new Set([...prev, ...keys])] };
}

module.exports = {
  CTX_META_KEY, CTX_META_VERSION, UEFA_CUP_IDS, REST_CAP_DAYS, REST_LOOKBACK_DAYS, EURO_WINDOW_DAYS,
  LATE_SEASON_FRACTION, DROP_SLOTS, DROP_MARGIN_PTS, DERBY_NAME_PAIRS, STAKES_LEAGUE_IDS, STAKES_MAX_MEETINGS, FINISHED_STATUSES,
  restDaysOf, restAndEuroOf, stakesOf, tableSummaryOf, resolveDerbyPairs, derbyOf, pairKey, seasonGamesByLeague, SHORT_SEASON_RATIO, restDiffOf, normName,
  standardSeasonKeysOf, stakesFromStandings, recentFromApiFixtures, liveMatchContext,
  HALFTIME_MIN_MATCHES, halftimeShareOf, halftimeShareFor,
  CTX_FEAT_KEY, CTX_FEAT_KEYS, CTX_REDEFINED_KEYS, CTX_MAP_KEYS, CTX_FEAT_DAYS, enrichRecordFeatures, isBeforeLeagueRule,
  CTX_MAP_SCALE, CTX_ROUND_TOL, roundCtxValue,
};
