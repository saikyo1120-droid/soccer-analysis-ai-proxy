"use strict";

/* ============================================================================
 * v105.1: 的中率の「切り分け表」(毎日の学習が、答え合わせ済みの記録から作る)
 * ----------------------------------------------------------------------------
 * 2026-12-16 の精査(「的中率が下がっている原因はどこか」)で、週ごとの保存データからは分からなかったことを、
 * 毎日の学習の中で数えて残す。どれも記録にある値をそのまま数えるだけ(推測・補完はしない)。
 *   ・同じ試合を「公開している予想」「AIだけ(自前モデルの確率)」「市場だけ(オッズの確率)」で採点した数
 *     → 下がったのが AI のせいか、試合が当てにくかった(市場も同じだけ外した)のかを分ける
 *   ・リーグの組ごと(元からの国内リーグ/v102 で足した国内リーグ/欧州の大会/それ以外)
 *   ・ホーム予想・アウェイ予想・引き分け予想ごとの当たり方と、そのときの自信度の平均
 *   ・材料ごとの「使えなかった」割合(外れた試合だけでなく、全部の予想で)
 *   ・予想に使った重みの版ごと
 *   ・順位を引くリーグの決め方(v105.1 の新しい決め方の記録か、それより前の記録か)
 * 期間は、試合の日で「直近7日」「直近30日」「記録の全部(直近およそ2,000件)」。
 *
 * 表の読み方(日次の報告 /api/learning/daily-report?only=diagnosis):
 *   periods.<期間>.withOdds … 同じ試合を3つの方法で採点できた試合(オッズあり)。pub = 公開している予想・ai = AIだけ・mkt = 市場だけ。
 *                             ◯Hits = 当たった数・◯HitPct = 的中率・◯Nll = 確率の外れ具合(小さいほど良い)
 *   periods.<期間>.noOdds   … オッズの無い試合(公開している予想 = AIだけ)
 *   periods.<期間>.unscored … オッズはあるが、3つの方法で採点するための値(予想した時点の期待得点・判定に使った最終の確率)が記録に無い試合。
 *                             別の値で代用しない(当たり外れだけを数える)。どの期間でも n = withOdds.n + noOdds.n + unscored.n
 *   byGroup … core = 元からの国内リーグ・added = v102 で足した国内リーグ・cup = 欧州の3大会・other = それ以外の大会
 *   picks   … 予想の向き(home・draw・away)ごとの数・当たり・自信度の平均
 *   missing … 材料ごとの「使えなかった」予想の数(n = 内訳を記録してある予想の数)。notApplicable = 取得の失敗ではないもの
 *   byWeightsVersion … 予想に使った重みの版ごと(数の多い順に8つまで・新しい版から)
 *   leagueRule … v2 = 新しい決め方(v105.1)で立てた予想・before = それより前の予想
 *   v106:
 *   byLeague(直近30日・記録の全部だけ)… リーグごと(試合の多い順に 20 まで・8試合以上)。withOdds の ai と mkt を比べると、
 *                             「このリーグだけ AI が市場よりずっと弱い」= そのリーグの材料に何か起きている、を早く見つけられる
 *                             (2026-12-16: J1 だけ、順位・選手の成績・過去試合が半年前のものだった)
 *   aiBelowMarket … 直近30日で、オッズありが 30試合以上あり、AIだけの的中率が市場だけより 8ポイント以上低く、
 *                             その差が偶然とは考えにくい(z が 2 以上。同じ試合での「AIだけ外れ」と「市場だけ外れ」の数を比べる)リーグの一覧。
 *                             偶然でも 40回に1回ほどは出るので「疑い」。続けて出るリーグは、材料を調べる
 * ========================================================================== */

const { computeMatchProbabilitiesRaw, FEATURE_WEIGHT_MAP } = require("./predictionModel");
const { DEFAULT_BACKFILL_LEAGUES, CORE_LEAGUE_IDS, VERIFY_LEAGUE_IDS } = require("./historicalBackfill");

const DIAGNOSIS_VERSION = 2; // v106: byLeague・aiBelowMarket を足した
const MAX_LEAGUES = 20;        // リーグごとの行の上限(試合の多い順)
const MIN_LEAGUE_N = 8;        // リーグごとの行に出す最小の試合数
const WEAK_MIN_ODDS_N = 30;    // 「AI が市場よりずっと弱いリーグ」を見る最小のオッズありの試合数
const WEAK_GAP_PT = 8;         // その差(ポイント)
const WEAK_MIN_Z = 2;          // その差の確かさ(同じ試合どうしの比べ方 = マクネマー検定の z)
const DAY_MS = 24 * 60 * 60 * 1000;
const CUP_IDS = new Set(DEFAULT_BACKFILL_LEAGUES.filter((l) => l.cup).map((l) => l.id));
const EPS = 1e-9;
const SIDES = ["home", "draw", "away"];
const GROUPS = ["core", "added", "cup", "other"];
const MAX_VERSIONS = 8;

const r4 = (v) => (Number.isFinite(v) ? Math.round(v * 10000) / 10000 : null);
const argmax = (p) => (p.home >= p.draw && p.home >= p.away ? "home" : p.away >= p.draw ? "away" : "draw");

/** 大会の番号から、リーグの組(元からの国内リーグ/足した国内リーグ/欧州の大会/それ以外) */
function groupOfLeague(leagueId) {
  const n = Number(leagueId);
  if (!Number.isFinite(n)) return "other";
  if (CUP_IDS.has(n)) return "cup";
  if (VERIFY_LEAGUE_IDS.has(n)) return "added";
  if (CORE_LEAGUE_IDS.has(n)) return "core";
  return "other";
}

/** 3つの確率(合計が1になる形)に直す。使えなければ null */
function probs3(home, draw, away) {
  if (![home, draw, away].every((v) => Number.isFinite(v) && v >= 0)) return null;
  const s = home + draw + away;
  if (!(s > 0)) return null;
  return { home: home / s, draw: draw / s, away: away / s };
}

/** 記録1件を、採点に使う小さな形にする(使えない記録は null) */
function sampleOf(r) {
  if (!r || !r.resolved || !SIDES.includes(r.actualWinner)) return null;
  if (r.official === false) return { excluded: "unofficial" };
  const t = Date.parse(r.kickoff || r.resolvedAt || "");
  if (!Number.isFinite(t)) return { excluded: "noDate" };
  const actual = r.actualWinner;
  // AIだけ: 予想した時点の期待得点(λ)と、そのときの ρ から出した確率(市場と混ぜる前)
  let ai = null;
  if (Number.isFinite(r.homeLambda) && Number.isFinite(r.awayLambda)) {
    const rho = Number.isFinite(r.weightsSnapshot && r.weightsSnapshot.rho) ? r.weightsSnapshot.rho : 0;
    const p = computeMatchProbabilitiesRaw(r.homeLambda, r.awayLambda, undefined, rho);
    if (p) ai = probs3(p.homeWin, p.draw, p.awayWin);
  }
  // 市場だけ: 予想した時点のオッズの確率
  const m = r.marketImplied;
  const mkt = m ? probs3(m.homePct / 100, m.drawPct / 100, m.awayPct / 100) : null;
  // 公開している予想: 判定に使った最終の確率と、記録してある勝敗。
  //   最終の確率が記録に無いとき … オッズの無い試合なら、AI の確率そのもの(市場と混ぜていない)。
  //   オッズのある試合では代用しない(市場と混ぜたあとの確率は、記録が無ければ分からない → 3つの方法の採点から外して unscored に数える)
  const fp = r.finalProbs;
  const pub = (fp ? probs3(fp.homeWin, fp.draw, fp.awayWin) : null) || (mkt ? null : ai);
  const pubPick = SIDES.includes(r.predictedWinner) ? r.predictedWinner : null;
  if (!pubPick) return { excluded: "noPick" };
  const supplied = (r.supplied && typeof r.supplied === "object") ? r.supplied : null;
  const lidNum = Number(r.leagueId);
  return {
    t, actual, group: groupOfLeague(r.leagueId),
    lid: Number.isFinite(lidNum) && lidNum > 0 ? lidNum : null, lg: typeof r.league === "string" ? r.league : null,
    pubPick, pubHit: pubPick === actual ? 1 : 0, pub,
    ai, aiHit: ai ? (argmax(ai) === actual ? 1 : 0) : null,
    mkt, mktHit: mkt ? (argmax(mkt) === actual ? 1 : 0) : null,
    conf: pub ? pub[pubPick] : null,
    supplied, notApplicable: Array.isArray(r.notApplicable) ? r.notApplicable : null,
    version: Number.isFinite(r.weightsSnapshot && r.weightsSnapshot.version) ? r.weightsSnapshot.version : null,
    leagueRuleV2: !!(r.leagueBasis && Number(r.leagueBasis.v) >= 2),
    leagueBasis: r.leagueBasis || null,
  };
}

function emptyTriple() { return { n: 0, draws: 0, pubHits: 0, aiHits: 0, mktHits: 0, pubNllSum: 0, aiNllSum: 0, mktNllSum: 0 }; }
function addTriple(acc, s) {
  acc.n++; if (s.actual === "draw") acc.draws++;
  acc.pubHits += s.pubHit; acc.aiHits += s.aiHit; acc.mktHits += s.mktHit;
  acc.pubNllSum += -Math.log(Math.max(EPS, s.pub[s.actual]));
  acc.aiNllSum += -Math.log(Math.max(EPS, s.ai[s.actual]));
  acc.mktNllSum += -Math.log(Math.max(EPS, s.mkt[s.actual]));
}
function finishTriple(acc) {
  const pct = (h) => (acc.n ? Math.round((h / acc.n) * 1000) / 10 : null);
  return {
    n: acc.n, draws: acc.draws,
    pubHits: acc.pubHits, aiHits: acc.aiHits, mktHits: acc.mktHits,
    pubHitPct: pct(acc.pubHits), aiHitPct: pct(acc.aiHits), mktHitPct: pct(acc.mktHits),
    pubNll: acc.n ? r4(acc.pubNllSum / acc.n) : null, aiNll: acc.n ? r4(acc.aiNllSum / acc.n) : null, mktNll: acc.n ? r4(acc.mktNllSum / acc.n) : null,
  };
}

/** 1つの期間ぶんの表(opts.byLeague = true なら、リーグごとの行も付ける) */
function blockOf(samples, opts) {
  const wantLeagues = !!(opts && opts.byLeague);
  const leagues = new Map(); // リーグの番号 → { league, all, three }
  const all = { n: 0, hits: 0, draws: 0 };
  const three = emptyTriple();               // 3つとも採点できる試合(オッズあり・λあり)
  const noOdds = { n: 0, hits: 0, draws: 0 }; // オッズの無い試合(公開している予想 = AIだけ)
  const unscored = { n: 0, hits: 0, draws: 0 }; // オッズはあるが、3つの方法で採点する値が記録に無い試合
  const byGroup = {}; for (const g of GROUPS) byGroup[g] = { all: { n: 0, hits: 0, draws: 0 }, three: emptyTriple() };
  const picks = {}; for (const s of SIDES) picks[s] = { n: 0, hits: 0, confSum: 0, confN: 0 };
  const missing = { n: 0, byFeature: {}, notApplicable: {} };
  const versions = new Map();
  const leagueRule = { v2: 0, before: 0, matchLeague: 0, ownLeague: 0, unknownSide: 0 };
  for (const s of samples) {
    all.n++; all.hits += s.pubHit; if (s.actual === "draw") all.draws++;
    const g = byGroup[s.group];
    g.all.n++; g.all.hits += s.pubHit; if (s.actual === "draw") g.all.draws++;
    const pk = picks[s.pubPick];
    pk.n++; pk.hits += s.pubHit; if (Number.isFinite(s.conf)) { pk.confSum += s.conf; pk.confN++; }
    if (s.mkt && s.ai && s.pub) { addTriple(three, s); addTriple(g.three, s); }
    else if (!s.mkt) { noOdds.n++; noOdds.hits += s.pubHit; if (s.actual === "draw") noOdds.draws++; }
    else { unscored.n++; unscored.hits += s.pubHit; if (s.actual === "draw") unscored.draws++; }
    if (wantLeagues && s.lid !== null) {
      let L = leagues.get(s.lid);
      if (!L) { L = { league: s.lg, all: { n: 0, hits: 0, draws: 0 }, three: emptyTriple(), aiOnly: 0, mktOnly: 0 }; leagues.set(s.lid, L); }
      if (!L.league && s.lg) L.league = s.lg;
      L.all.n++; L.all.hits += s.pubHit; if (s.actual === "draw") L.all.draws++;
      if (s.mkt && s.ai && s.pub) {
        addTriple(L.three, s);
        // 同じ試合で、片方だけが当てた数(AI だけ当てた / 市場だけ当てた)
        if (s.aiHit === 1 && s.mktHit === 0) L.aiOnly++; else if (s.aiHit === 0 && s.mktHit === 1) L.mktOnly++;
      }
    }
    if (s.supplied) {
      missing.n++;
      for (const k of Object.keys(FEATURE_WEIGHT_MAP)) {
        if (s.supplied[k] === false) missing.byFeature[k] = (missing.byFeature[k] || 0) + 1;
      }
      for (const k of s.notApplicable || []) missing.notApplicable[k] = (missing.notApplicable[k] || 0) + 1;
    }
    if (s.version !== null) {
      const v = versions.get(s.version) || { version: s.version, n: 0, hits: 0, three: emptyTriple() };
      v.n++; v.hits += s.pubHit; if (s.mkt && s.ai && s.pub) addTriple(v.three, s);
      versions.set(s.version, v);
    }
    if (s.leagueRuleV2) {
      leagueRule.v2++;
      const b = s.leagueBasis || {};
      if (b.matchIsLeague) leagueRule.matchLeague++; else leagueRule.ownLeague++;
      if (b.home === null || b.away === null) leagueRule.unknownSide++;
    } else leagueRule.before++;
  }
  const pct = (h, n) => (n ? Math.round((h / n) * 1000) / 10 : null);
  const outGroups = {};
  for (const g of GROUPS) {
    const x = byGroup[g];
    outGroups[g] = { n: x.all.n, hits: x.all.hits, hitPct: pct(x.all.hits, x.all.n), draws: x.all.draws, withOdds: finishTriple(x.three) };
  }
  const outPicks = {};
  for (const s of SIDES) {
    const x = picks[s];
    outPicks[s] = { n: x.n, hits: x.hits, hitPct: pct(x.hits, x.n), avgConfPct: x.confN ? Math.round((x.confSum / x.confN) * 1000) / 10 : null };
  }
  // 重みの版: 予想の数が多い順に MAX_VERSIONS 個までを残し(長く使われた版が落ちないように)、新しい版から並べる
  const outVersions = [...versions.values()].sort((a, b) => (b.n - a.n) || (b.version - a.version)).slice(0, MAX_VERSIONS)
    .sort((a, b) => b.version - a.version)
    .map((v) => ({ version: v.version, n: v.n, hits: v.hits, hitPct: pct(v.hits, v.n), withOdds: finishTriple(v.three) }));
  // v106: リーグごとの行(試合の多い順・同数なら番号の小さい順)。確率の外れ具合は載せず、数と的中率だけ(表を小さく保つ)
  const outLeagues = wantLeagues
    ? [...leagues.entries()].filter(([, L]) => L.all.n >= MIN_LEAGUE_N).sort((a, b) => (b[1].all.n - a[1].all.n) || (a[0] - b[0])).slice(0, MAX_LEAGUES)
      .map(([lid, L]) => {
        const t3 = finishTriple(L.three);
        return {
          leagueId: lid, league: L.league, group: groupOfLeague(lid), n: L.all.n, hits: L.all.hits, hitPct: pct(L.all.hits, L.all.n), draws: L.all.draws,
          withOdds: { n: t3.n, pubHits: t3.pubHits, aiHits: t3.aiHits, mktHits: t3.mktHits, pubHitPct: t3.pubHitPct, aiHitPct: t3.aiHitPct, mktHitPct: t3.mktHitPct, aiOnly: L.aiOnly, mktOnly: L.mktOnly },
        };
      })
    : null;
  return {
    n: all.n, hits: all.hits, hitPct: pct(all.hits, all.n), draws: all.draws, drawPct: pct(all.draws, all.n),
    ...(outLeagues ? { byLeague: outLeagues } : {}),
    withOdds: finishTriple(three),
    noOdds: { n: noOdds.n, hits: noOdds.hits, hitPct: pct(noOdds.hits, noOdds.n), draws: noOdds.draws },
    unscored: { n: unscored.n, hits: unscored.hits, hitPct: pct(unscored.hits, unscored.n), draws: unscored.draws },
    byGroup: outGroups, picks: outPicks, missing, byWeightsVersion: outVersions, leagueRule,
  };
}

/**
 * 切り分け表を作る(純関数)。
 * @param {Array} records - 答え合わせ済みの自社の予想の記録(古い順でも新しい順でもよい)
 * @param {{nowMs?:number}} [opts]
 */
function buildDiagnosis(records, opts) {
  const nowMs = Number.isFinite(opts && opts.nowMs) ? opts.nowMs : Date.now();
  const samples = [];
  const excluded = { unofficial: 0, noDate: 0, noPick: 0, unresolved: 0 };
  for (const r of Array.isArray(records) ? records : []) {
    const s = sampleOf(r);
    if (!s) { excluded.unresolved++; continue; }
    if (s.excluded) { excluded[s.excluded]++; continue; }
    samples.push(s);
  }
  const within = (days) => samples.filter((s) => nowMs - s.t <= days * DAY_MS && s.t <= nowMs + DAY_MS);
  let from = null, to = null;
  for (const s of samples) { if (from === null || s.t < from) from = s.t; if (to === null || s.t > to) to = s.t; }
  const last30 = blockOf(within(30), { byLeague: true });
  // v106: 直近30日で、AIだけの的中率が市場だけよりずっと低いリーグ(そのリーグの材料・学習に何か起きている疑い)
  const zOf = (L) => { const d = L.withOdds.aiOnly + L.withOdds.mktOnly; return d > 0 ? (L.withOdds.mktOnly - L.withOdds.aiOnly) / Math.sqrt(d) : 0; };
  const aiBelowMarket = (last30.byLeague || [])
    .filter((L) => L.withOdds.n >= WEAK_MIN_ODDS_N && L.withOdds.aiHitPct !== null && L.withOdds.mktHitPct !== null
      && (L.withOdds.aiHits - L.withOdds.mktHits) * 100 <= -WEAK_GAP_PT * L.withOdds.n && zOf(L) >= WEAK_MIN_Z)
    .map((L) => ({ leagueId: L.leagueId, league: L.league, n: L.withOdds.n, aiHitPct: L.withOdds.aiHitPct, mktHitPct: L.withOdds.mktHitPct,
      gapPt: Math.round((L.withOdds.aiHitPct - L.withOdds.mktHitPct) * 10) / 10, z: Math.round(zOf(L) * 100) / 100 }));
  return {
    v: DIAGNOSIS_VERSION,
    builtAt: new Date(nowMs).toISOString(),
    records: samples.length, excluded,
    from: from === null ? null : new Date(from).toISOString().slice(0, 10),
    to: to === null ? null : new Date(to).toISOString().slice(0, 10),
    periods: { last7Days: blockOf(within(7)), last30Days: last30, all: blockOf(samples, { byLeague: true }) },
    aiBelowMarket,
  };
}

module.exports = { DIAGNOSIS_VERSION, MAX_LEAGUES, MIN_LEAGUE_N, WEAK_MIN_ODDS_N, WEAK_GAP_PT, WEAK_MIN_Z, groupOfLeague, sampleOf, blockOf, buildDiagnosis };
