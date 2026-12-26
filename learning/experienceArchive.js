"use strict";
/**
 * learning/experienceArchive.js — v108(2026年12月24日): 経験を捨てない(長い記憶)
 * ----------------------------------------------------------------------------
 * 利用者の指示(12/24):「副作用がなくてAIが賢くなるようなアップデート」「時間をかけて確実に賢くなり、未来では確実に点数まで
 *   当てれるような」「一切妥協はしないでください。どれだけ時間とリソースがかかっても良いです」。
 *
 * ■ 本番の実測で分かったこと(12/21 の学習記録)
 *   AI が学習に使える「自分の予想と結果」は、直近 2,000 試合ぶんだけだった(learn:ownpred:recent。9月に 300 → 2,000 に広げた窓)。
 *   この窓は 11/29 に満杯になり、それ以降は毎晩、古い順に学習から外れている(12/21 までに約800試合ぶん。覚えているのは 10/15 以降)。
 *   件数が 2,000 で止まっているかぎり、リーグごと・チームごとのような細かい学習は、いつまでも「2,000試合ぶんの細かさ」より先へ進めない。
 *
 * ■ この部品がすること
 *   答え合わせの済んだ予想を、1件あたり 1KB 前後の小さな行(欄がすべて入っても 1.5KB 未満。元の記録は 6〜11KB)にまとめて、
 *   消さずに残す(リスト learn:exp:v1 の末尾に足すだけ)。
 *     ・毎晩: 答え合わせ済みの一覧(直近 2,000件)のうち、まだ残していない試合を足す。
 *     ・一度だけ: 一覧から外れた古い記録を回収する。個別の記録(learn:ownpred:<試合の番号>)は答え合わせから 180日 残るので、
 *       保存先の鍵の一覧(SCAN)から探して読む。数晩に分けて進め、終わったら二度と走らない。
 *   読むのは毎晩1回(② 答え合わせの直後)。件数の要る学習(総得点のモデル・スコアの分布の関門・オッズの無い試合用の重みの判定・
 *   スコアの形の測定)が、直近 2,000件に加えて、ここから読んだ古い記録も使う。
 *     ・長く止めていた などで、長い記憶と一覧のあいだに「すき間」ができたときは、もう一度だけ探し直して拾う(一覧の記録が1件も長い記憶に入っていない晩)。
 *
 * ■ 約束
 *   ・この部品は、画面にも予想にも手を出さない(材料を増やすだけ)。増えた材料を使うのは、総得点のモデル・スコアの分布の関門・スコアの形の測定・
 *     オッズの無い試合用の重みの判定の4つで、どれも、結果を使うかどうかは、これまでどおりそれぞれの関門が決める。
 *     勝敗の予想の重みの学習(自社の記録での交差検証)には渡していない(これまでどおり、直近の一覧だけ)。
 *   ・メモリ: 読んだ行は抱えない。学習に渡すのは、一覧から外れた試合を新しい順に useMaxOlder 件まで、学習が読む欄だけの軽い形にしたもの
 *     (1件 約2KB。1万2千件で 約24MB。実測は v108_test.js の A11)。総得点の学習が終わったら手放す(呼び出し側 = dailyJob.js)。
 *   ・行には、記録に残っていた値をそのまま(または、記録に残っている値から、予想のときと同じ式で出し直した値を)入れる。推測で埋めない。
 *   ・読めなかった晩は足さない・使わない(= その晩は v107 と同じ、直近 2,000件だけの学習)。「読めなかった」と「0件」を取り違えない。
 *   ・EXPERIENCE_ARCHIVE=off で止められる(止めた晩は v107 と同じ動き)。
 *   ・行の形(ROW_VERSION = 1)と特徴量の並び(FEATURE_ORDER)は、後ろに足すだけにする(古い行が読めなくならないように)。
 */
const { applySecondOpinionBlend } = require("./predictionModel");

const LIST_KEY = "learn:exp:v1";
const STATE_KEY = "learn:exp:v1:state";
const ROW_VERSION = 1;
const STATE_VERSION = 1;
const DEFAULTS = Object.freeze({
  readChunk: 400,        // 1回の LRANGE で読む行数(1行 1KB 前後 → 1応答 0.5MB 前後)
  appendChunk: 100,      // 1回の RPUSH で足す行数
  keepMax: 80000,        // リストの上限(これを超えたら古い順に落とす。1日 70試合で 3年ぶん)
  useMaxOlder: 12000,    // 学習に渡す「一覧から外れた古い記録」の上限(新しい順に残す。メモリと計算時間を抑える)
  scanCount: 1000,       // SCAN の COUNT(1回の呼び出しで調べる鍵の数の目安)
  scanCallsPerNight: 400, // 1晩の SCAN の呼び出しの上限(回収が終わるまで。終われば 0)
  fetchCallsPerNight: 20, // 1晩の MGET の呼び出しの上限
  fetchSize: 40,         // 1回の MGET で読む記録の数(1件 6〜11KB → 1応答 0.5MB 未満)
  pendingMax: 20000,     // 回収待ちの試合の番号の上限(状態の鍵を太らせない)
});
// 特徴量の並び(行の ft の位置)。**後ろに足すだけ**(途中に入れない・消さない・並べ替えない)。
//   新しい特徴量が増えたら、末尾に足す(v108_test.js が、予想モデルの特徴量がすべてここに入っていることを確かめる)。
const FEATURE_ORDER = Object.freeze([
  "formDiff", "goalRateDiff", "injuryDiff", "standingsDiff", "headToHeadDiff", "fatigueDiff", "venueDiff", "suspensionDiff",
  "xgDiff", "topScorerDiff", "marketEdge", "ratingLambdaDiff", "clubEloDiff", "squadRatingDiff",
  "ownEloDiff", "restDiff", "euroLoadDiff", "stakesDiff", "managerNewDiff", "xiRatingDiff",
  "ratingLambdaSum", "attackSum", "concededSum", "fatigueSum", "xgSum", "derbySum",
]);
const OWN_KEY_RE = /^learn:ownpred:(\d+)$/;

const fin = (x) => typeof x === "number" && Number.isFinite(x);
const r4 = (x) => (fin(x) ? Math.round(x * 1e4) / 1e4 : null);
const r6 = (x) => (fin(x) ? Math.round(x * 1e6) / 1e6 : null);
const str = (x, n) => (typeof x === "string" && x ? x.slice(0, n) : null);
const secOf = (iso) => { const t = Date.parse(iso || ""); return Number.isFinite(t) ? Math.round(t / 1000) : null; };
const isoOf = (sec) => (fin(sec) ? new Date(sec * 1000).toISOString() : null);
const W3 = { home: "h", draw: "d", away: "a" };
const W3R = { h: "home", d: "draw", a: "away" };
const SRC = { model: "m", market_blend: "b", second_opinion_blend: "s" };
const SRCR = { m: "model", b: "market_blend", s: "second_opinion_blend" };
const DISP = { lambda: "l", final: "f", level: "v", market: "m" };
const DISPR = { l: "lambda", f: "final", v: "level", m: "market" };

function optionsOf(opts) {
  const o = { ...DEFAULTS, ...(opts || {}) };
  if (String(process.env.EXPERIENCE_ARCHIVE || "").toLowerCase() === "off") o.enabled = false; else o.enabled = o.enabled !== false;
  return o;
}

const triple = (p, a, b, c, round) => (p && fin(p[a]) && fin(p[b]) && fin(p[c]) ? [round(p[a]), round(p[b]), round(p[c])] : null);
const lamTriple = (x) => (x && x.ok === true && fin(x.lh) && fin(x.la) && fin(x.rho) ? [r6(x.lh), r6(x.la), r6(x.rho)] : null);

/**
 * 記録に最終の勝敗確率(finalProbs。v97 から保存)が無いとき、記録に残っている材料から、予想のときと同じ式で出し直す。
 *   材料 = 素の期待得点・そのときの ρ(weightsSnapshot.rho)・市場の確率と混ぜた比率(blendUsed.w)・2つ目の意見と混ぜた比率(apifbBlendUsed.w)。
 *   材料が足りなければ null(推測で埋めない)。
 */
function reconstructFinalProbs(record) {
  const r = record || {};
  if (!fin(r.homeLambda) || !fin(r.awayLambda)) return null;
  const ws = r.weightsSnapshot || {};
  const marketW = r.blendUsed && fin(r.blendUsed.w) ? r.blendUsed.w : 0;
  const apifbW = r.apifbBlendUsed && fin(r.apifbBlendUsed.w) ? r.apifbBlendUsed.w : 0;
  let out;
  try {
    out = applySecondOpinionBlend({
      homeLambda: r.homeLambda, awayLambda: r.awayLambda, rho: fin(ws.rho) ? ws.rho : 0,
      marketImplied: r.marketImplied || null, marketW, apifbImplied: r.apifbImplied || null, w: apifbW,
    });
  } catch (e) { return null; }
  const p = out && out.probs;
  if (!p || !fin(p.home) || !fin(p.draw) || !fin(p.away)) return null;
  return { homeWin: r4(p.home), draw: r4(p.draw), awayWin: r4(p.away), source: apifbW > 0 && out.apifbBlendUsed ? "second_opinion_blend" : (marketW > 0 && r.marketImplied ? "market_blend" : "model") };
}

/**
 * 答え合わせ済みの記録1件を、小さな行にする(純関数)。答え合わせが済んでいない・試合の番号や結果が無い記録は null。
 */
function compactOf(record) {
  const r = record;
  if (!r || typeof r !== "object" || r.resolved !== true) return null;
  const f = Number(r.fixtureId);
  if (!Number.isInteger(f) || f <= 0) return null;
  const aw = W3[r.actualWinner];
  if (!aw) return null;
  const row = { v: ROW_VERSION, f };
  const put = (k, v) => { if (v !== null && v !== undefined) row[k] = v; };
  put("kt", secOf(r.kickoff)); put("lt", secOf(r.loggedAt)); put("rt", secOf(r.resolvedAt));
  const lg = Number(r.leagueId);
  put("l", Number.isInteger(lg) && lg > 0 ? lg : null); put("ln", str(r.league, 48)); put("lc", str(r.leagueCountry, 24));
  put("hi", Number.isInteger(Number(r.homeTeamId)) && Number(r.homeTeamId) > 0 ? Number(r.homeTeamId) : null);
  put("ai", Number.isInteger(Number(r.awayTeamId)) && Number(r.awayTeamId) > 0 ? Number(r.awayTeamId) : null);
  put("hn", str(r.homeTeamEn, 40)); put("an", str(r.awayTeamEn, 40));
  row.of = r.official === false ? 0 : 1;
  if (r.learnedCompetition === true || r.learnedCompetition === false) row.lr = r.learnedCompetition ? 1 : 0;
  put("wv", fin(r.weightsVersion) ? r.weightsVersion : null);
  put("pw", W3[r.predictedWinner] || null);
  put("ps", typeof r.predictedScoreline === "string" && /^\d+-\d+$/.test(r.predictedScoreline) ? r.predictedScoreline : null);
  put("hl", r6(r.homeLambda)); put("al", r6(r.awayLambda));
  // 最終の勝敗確率(無い記録は、残っている材料から同じ式で出し直す。fr = 出し直した印)
  let fp = triple(r.finalProbs, "homeWin", "draw", "awayWin", r4);
  let fs = fp ? (SRC[r.finalProbs.source] || null) : null;
  if (!fp) {
    const re = reconstructFinalProbs(r);
    if (re) { fp = [re.homeWin, re.draw, re.awayWin]; fs = SRC[re.source] || null; row.fr = 1; }
  }
  put("fp", fp); put("fs", fs);
  put("rp", triple(r.rawFinalProbs, "homeWin", "draw", "awayWin", r4));
  if (r.probCalibration && typeof r.probCalibration === "object") {
    const pc = r.probCalibration;
    if (fin(pc.T)) put("pc", [str(pc.regime, 12), r4(pc.T)]);
  }
  put("mi", triple(r.marketImplied, "homePct", "drawPct", "awayPct", r4));
  put("od", triple(r.odds, "home", "draw", "away", r4));
  if (r.odds && fin(r.odds.bookmakerCount)) row.ob = r.odds.bookmakerCount;
  if (r.oddsSource && typeof r.oddsSource === "object") put("os", str(r.oddsSource.provider, 16));
  put("ap", triple(r.apifbImplied, "homePct", "drawPct", "awayPct", r4));
  if (r.blendUsed && fin(r.blendUsed.w)) row.bw = r4(r.blendUsed.w);
  if (r.apifbBlendUsed && fin(r.apifbBlendUsed.w)) row.aw2 = r4(r.apifbBlendUsed.w);
  const ws = r.weightsSnapshot;
  if (ws && fin(ws.rho)) row.r = r6(ws.rho);
  // 総得点・両チーム得点のオッズ(v107)
  const ot = r.oddsTotals;
  if (ot && typeof ot === "object") {
    const o = {};
    for (const [k, s] of [["over25", "o"], ["under25", "u"], ["books", "b"], ["pOver25", "po"], ["bttsYes", "y"], ["bttsNo", "n"], ["bttsBooks", "bb"], ["pBtts", "pb"]]) if (fin(ot[k])) o[s] = r4(ot[k]);
    if (Object.keys(o).length) row.ot = o;
  }
  // 特徴量(決まった並びの配列。数でない値は 0 = その記録で予想に効いていなかった値と同じ)
  if (r.features && typeof r.features === "object") {
    row.ft = FEATURE_ORDER.map((k) => { const v = r.features[k]; return fin(v) ? r6(v) : 0; });
    // 並びに無い名前の特徴量(将来の版が足したもの)は、名前つきで残す(落とさない)
    const extra = {};
    for (const k of Object.keys(r.features)) if (!FEATURE_ORDER.includes(k) && fin(r.features[k]) && r.features[k] !== 0) extra[k.slice(0, 32)] = r6(r.features[k]);
    if (Object.keys(extra).length) row.fx = extra;
  }
  // あとから補った特徴量(v105: 予想のときには無かった値を、同じ試合の学習の材料の行から補ったもの)の位置
  if (Array.isArray(r.ctxEnriched) && r.ctxEnriched.length) {
    const en = r.ctxEnriched.map((k) => FEATURE_ORDER.indexOf(k)).filter((i) => i >= 0);
    if (en.length) row.en = en;
  }
  // 材料が取れていたか(supplied)。1 = 取れていた / 0 = 取れていなかった / - = その記録に欄が無い
  if (r.supplied && typeof r.supplied === "object") {
    row.su = FEATURE_ORDER.map((k) => (r.supplied[k] === true ? "1" : r.supplied[k] === false ? "0" : "-")).join("");
  }
  if (r.featureTrust && fin(r.featureTrust.avgScore)) row.tr = r4(r.featureTrust.avgScore);
  // 結果
  // 実際のスコアは、0 以上の整数の「数」だけを残す(null・空の文字を Number() で 0 にして「0-0」と残さない)
  const sc = r.actualScore;
  const goalsOf = (v) => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);
  const scH = sc ? goalsOf(sc.home) : null, scA = sc ? goalsOf(sc.away) : null;
  if (scH !== null && scA !== null) row.as = [scH, scA];
  row.aw = aw;
  if (r.correct === true || r.correct === false) row.ok = r.correct ? 1 : 0;
  // 試合内容(分布の中身。表示していた分布・水準を合わせた分布・市場の総得点から逆算した分布)
  const c = r.content;
  if (c && typeof c === "object") {
    const cc = {};
    if (fin(c.v)) cc.v = c.v;
    if (DISP[c.disp]) cc.d = DISP[c.disp];
    if (fin(c.r0)) cc.r0 = r6(c.r0);
    if (c.fin && c.fin.ok === true && fin(c.fin.lh) && fin(c.fin.la)) cc.fn = [r6(c.fin.lh), r6(c.fin.la)];
    const lv = lamTriple(c.lvl); if (lv) { cc.lv = lv; if (fin(c.lvl.t)) cc.lt = r4(c.lvl.t); }
    const mk = lamTriple(c.mkt); if (mk) { cc.mk = mk; if (fin(c.mkt.t)) cc.mt = r4(c.mkt.t); if (fin(c.mkt.po)) cc.mp = r4(c.mkt.po); }
    if (c.sp && fin(c.sp.lh) && fin(c.sp.la) && fin(c.sp.rho)) cc.sp = [r6(c.sp.lh), r6(c.sp.la), r6(c.sp.rho)];
    if (c.cal && (fin(c.cal.ou) || fin(c.cal.btts))) cc.cl = [r4(c.cal.ou), r4(c.cal.btts)];
    for (const [side, s] of [["raw", "rw"], ["shown", "sh"]]) {
      const m = c[side];
      if (m && fin(m.ou25) && fin(m.btts)) cc[s] = [r4(m.ou25), r4(m.btts), r4(m.exp)];
    }
    if (typeof c.psl === "string" && /^\d+-\d+$/.test(c.psl)) cc.ps = c.psl;
    if (Object.keys(cc).length) row.c = cc;
  }
  // 自信ランク(刻印)
  if (r.tier && typeof r.tier === "object" && typeof r.tier.rank === "string") row.ti = [r.tier.rank.slice(0, 6), r4(r.tier.conf), r4(r.tier.rawConf)];
  // 挑戦者(同じ試合の裏の予想)
  const ch = r.challenger;
  if (ch && ch.probs) { const p = triple(ch.probs, "homeWin", "draw", "awayWin", r4); if (p) row.ch = [...p, W3[ch.predictedWinner] || null]; }
  // オッズの無い試合用の重み(v107 案3)
  if (r.noOdds && typeof r.noOdds === "object") {
    const no = { u: r.noOdds.used === true ? 1 : 0 };
    const alt = r.noOdds.alt;
    if (alt && typeof alt === "object") {
      const p = triple(alt.probs || alt, "homeWin", "draw", "awayWin", r4);
      if (p) no.a = [...p, W3[alt.predictedWinner] || null];
    }
    row.no = no;
  }
  // 朝の版(公式の予想を直前版に差し替えた試合だけ。朝の予想を残す)と、直前版(確定スタメン+直前のオッズでの参考の判定)
  if (r.morning && typeof r.morning === "object") {
    const mo = { w: W3[r.morning.predictedWinner] || null };
    const p = triple(r.morning.finalProbs, "homeWin", "draw", "awayWin", r4); if (p) mo.p = p;
    const q = triple(r.morning.rawFinalProbs, "homeWin", "draw", "awayWin", r4); if (q) mo.q = q;
    if (r.morning.tier && typeof r.morning.tier.rank === "string") mo.t = [r.morning.tier.rank.slice(0, 6), r4(r.morning.tier.conf), r4(r.morning.tier.rawConf)];
    if (typeof r.morning.predictedScoreline === "string" && /^\d+-\d+$/.test(r.morning.predictedScoreline)) mo.s = r.morning.predictedScoreline;
    row.mo = mo;
  }
  if (r.promoted && typeof r.promoted === "object") row.pr = r.promoted.changedPick === true ? 2 : 1; // 1 = 差し替えた(勝敗は同じ) / 2 = 勝敗も変わった
  const pk = r.preKick;
  if (pk && typeof pk === "object") {
    const o = { c: pk.confirmed === true ? 1 : 0 };
    const at = secOf(pk.at); if (at !== null) o.at = at;
    const mi = triple(pk.marketImplied, "homePct", "drawPct", "awayPct", r4); if (mi) o.mi = mi;
    const bl = pk.blended;
    if (bl && typeof bl === "object") {
      const p = triple(bl.probs, "home", "draw", "away", r4);
      if (p) { o.p = p; o.w = W3[bl.predictedWinner] || null; }
    }
    row.pk = o;
  }
  // 予想に使った素の値(自前Elo・休養日数・主力の評価点・先発の評価点)
  const mcx = r.matchContext;
  if (mcx && mcx.home && mcx.away) {
    const one = (s) => [fin(s.ownElo) ? Math.round(s.ownElo) : null, fin(s.restDays) ? r4(s.restDays) : null, fin(s.euroLoad) ? s.euroLoad : null, fin(s.stakes) ? s.stakes : null, fin(s.managerNew) ? s.managerNew : null];
    row.cx = [...one(mcx.home), ...one(mcx.away), fin(mcx.derby) ? mcx.derby : null];
  }
  if (r.squadRatings && (fin(r.squadRatings.home) || fin(r.squadRatings.away))) row.sq = [r4(r.squadRatings.home), r4(r.squadRatings.away)];
  if (r.xiRatings && (fin(r.xiRatings.home) || fin(r.xiRatings.away))) row.xi = [r4(r.xiRatings.home), r4(r.xiRatings.away)];
  return row;
}

/**
 * 特徴量の入れ物を、行の配列(ft)から作る。**最初から全部の欄を持つ形**で作る(1つずつ足して作ると、JavaScript のエンジンが「辞書」の形で持ち、
 *   1件あたり 2KB 近くになる。この形なら 0.5KB 前後 = 古い記録を 1万件 読み戻しても、メモリが小さい。実測は v108_test.js の A11)。
 *   欄の並びは FEATURE_ORDER の先頭26個と同じ(v108_test.js が確かめる)。27個め以降(将来の版が足したもの)は、下の expand が足す。
 */
const numOr0 = (v) => (fin(v) ? v : 0);
function featuresFromArray(ft) {
  const n = numOr0;
  return {
    formDiff: n(ft[0]), goalRateDiff: n(ft[1]), injuryDiff: n(ft[2]), standingsDiff: n(ft[3]), headToHeadDiff: n(ft[4]), fatigueDiff: n(ft[5]), venueDiff: n(ft[6]), suspensionDiff: n(ft[7]),
    xgDiff: n(ft[8]), topScorerDiff: n(ft[9]), marketEdge: n(ft[10]), ratingLambdaDiff: n(ft[11]), clubEloDiff: n(ft[12]), squadRatingDiff: n(ft[13]),
    ownEloDiff: n(ft[14]), restDiff: n(ft[15]), euroLoadDiff: n(ft[16]), stakesDiff: n(ft[17]), managerNewDiff: n(ft[18]), xiRatingDiff: n(ft[19]),
    ratingLambdaSum: n(ft[20]), attackSum: n(ft[21]), concededSum: n(ft[22]), fatigueSum: n(ft[23]), xgSum: n(ft[24]), derbySum: n(ft[25]),
  };
}
const FEATURES_IN_LITERAL = 26;
/** 材料が取れていたかの印(su の文字列)を、入れ物に戻す("1" = true・"0" = false・"-" = その記録に欄が無い) */
function suppliedFromString(su) {
  const s = {};
  for (let i = 0; i < FEATURE_ORDER.length && i < su.length; i++) { const ch = su[i]; if (ch === "1") s[FEATURE_ORDER[i]] = true; else if (ch === "0") s[FEATURE_ORDER[i]] = false; }
  return s;
}

const t3 = (a, k1, k2, k3, extra) => (Array.isArray(a) && fin(a[0]) && fin(a[1]) && fin(a[2]) ? { [k1]: a[0], [k2]: a[1], [k3]: a[2], ...(extra || {}) } : null);
const lam3 = (a) => (Array.isArray(a) && fin(a[0]) && fin(a[1]) && fin(a[2]) ? { ok: true, lh: a[0], la: a[1], rho: a[2] } : null);

/**
 * 小さな行を、学習が読める「記録の形」に戻す(純関数)。戻すのは、行に残してある欄だけ(記録の全部ではない)。
 *   fromArchive: true の印を付ける。行の形が違う(v が 1 でない・試合の番号が無い)ものは null。
 *   opts.lean = true のときは、毎晩の学習(総得点のモデル・スコアの分布の関門・スコアの形の測定・オッズの無い試合用の重みの判定)が
 *   読む欄だけを戻す(メモリを抑えるため。1件あたりの大きさが半分以下になる)。戻す欄の中身は、lean でないときと同じ。
 *   lean で省く欄: チーム名・国・予想スコア・オッズそのもの・混ぜた比率・較正・重みの写し・自信ランク・挑戦者・直前版・試合の文脈・評価点・
 *     試合内容のうち採点用の数字(raw・shown・cal・psl・disp・総得点の見込みの値)・朝の版のうち勝敗と確率以外。
 */
function expand(row, opts) {
  const x = row;
  if (!x || typeof x !== "object" || x.v !== ROW_VERSION || !Number.isInteger(x.f) || !W3R[x.aw]) return null;
  const lean = !!(opts && opts.lean);
  const rec = lean ? {
    fixtureId: x.f, fromArchive: true,
    kickoff: isoOf(x.kt),
    league: x.ln ?? null, leagueId: fin(x.l) ? x.l : null,
    official: x.of !== 0,
    predictedWinner: W3R[x.pw] || null,
    homeLambda: fin(x.hl) ? x.hl : null, awayLambda: fin(x.al) ? x.al : null,
    resolved: true, actualWinner: W3R[x.aw], correct: x.ok === 1 ? true : x.ok === 0 ? false : null,
    actualScore: Array.isArray(x.as) && fin(x.as[0]) && fin(x.as[1]) ? { home: x.as[0], away: x.as[1] } : null,
    marketImplied: t3(x.mi, "homePct", "drawPct", "awayPct"),
    apifbImplied: t3(x.ap, "homePct", "drawPct", "awayPct"),
  } : {
    fixtureId: x.f, fromArchive: true, archiveV: x.v,
    kickoff: isoOf(x.kt), loggedAt: isoOf(x.lt), resolvedAt: isoOf(x.rt),
    league: x.ln ?? null, leagueId: fin(x.l) ? x.l : null, leagueCountry: x.lc ?? null,
    homeTeamId: fin(x.hi) ? x.hi : null, awayTeamId: fin(x.ai) ? x.ai : null, homeTeamEn: x.hn ?? null, awayTeamEn: x.an ?? null,
    official: x.of !== 0, weightsVersion: fin(x.wv) ? x.wv : null,
    predictedWinner: W3R[x.pw] || null, predictedScoreline: x.ps ?? null,
    homeLambda: fin(x.hl) ? x.hl : null, awayLambda: fin(x.al) ? x.al : null,
    resolved: true, actualWinner: W3R[x.aw], correct: x.ok === 1 ? true : x.ok === 0 ? false : null,
    actualScore: Array.isArray(x.as) && fin(x.as[0]) && fin(x.as[1]) ? { home: x.as[0], away: x.as[1] } : null,
    marketImplied: t3(x.mi, "homePct", "drawPct", "awayPct"),
    apifbImplied: t3(x.ap, "homePct", "drawPct", "awayPct"),
    odds: t3(x.od, "home", "draw", "away", fin(x.ob) ? { bookmakerCount: x.ob } : null),
    blendUsed: fin(x.bw) ? { w: x.bw } : null,
    apifbBlendUsed: fin(x.aw2) ? { w: x.aw2 } : null,
  };
  if (lean && opts.shared instanceof Map && typeof rec.league === "string") {
    // リーグ名も使い回す(同じ名前の文字列を、記録の数だけ持たない)
    const key = "ln:" + rec.league;
    const hit = opts.shared.get(key);
    if (hit !== undefined) rec.league = hit; else if (opts.shared.size < 5000) opts.shared.set(key, rec.league);
  }
  // 時刻: キックオフが無い行は、答え合わせ・記録の時刻を残す(学習は、キックオフ → 答え合わせ → 記録 の順に時刻を探す)
  if (lean && rec.kickoff === null) { rec.resolvedAt = isoOf(x.rt); rec.loggedAt = isoOf(x.lt); }
  if (x.lr === 1 || x.lr === 0) rec.learnedCompetition = x.lr === 1;
  const fp = t3(x.fp, "homeWin", "draw", "awayWin", { source: SRCR[x.fs] || "model" });
  if (fp) { rec.finalProbs = fp; if (x.fr === 1) rec.finalProbsReconstructed = true; }
  if (!lean) {
    const rp = t3(x.rp, "homeWin", "draw", "awayWin");
    if (rp) rec.rawFinalProbs = rp;
    if (Array.isArray(x.pc) && fin(x.pc[1])) rec.probCalibration = { regime: x.pc[0] ?? null, T: x.pc[1] };
    if (x.os) rec.oddsSource = { provider: x.os };
    if (fin(x.r)) rec.weightsSnapshot = { rho: x.r, ...(fin(x.bw) ? { marketBlend: x.bw } : {}), ...(fin(x.aw2) ? { apifbBlend: x.aw2 } : {}) };
  }
  if (x.ot && typeof x.ot === "object") {
    const o = {};
    for (const [k, s] of [["over25", "o"], ["under25", "u"], ["books", "b"], ["pOver25", "po"], ["bttsYes", "y"], ["bttsNo", "n"], ["bttsBooks", "bb"], ["pBtts", "pb"]]) if (fin(x.ot[s])) o[k] = x.ot[s];
    rec.oddsTotals = o;
  }
  if (Array.isArray(x.ft)) {
    const f = featuresFromArray(x.ft);
    for (let i = FEATURES_IN_LITERAL; i < FEATURE_ORDER.length; i++) f[FEATURE_ORDER[i]] = numOr0(x.ft[i]);
    if (x.fx && typeof x.fx === "object") for (const k of Object.keys(x.fx)) if (fin(x.fx[k])) f[k] = x.fx[k];
    rec.features = f;
  }
  if (!lean && Array.isArray(x.en) && x.en.length) rec.ctxEnriched = x.en.map((i) => FEATURE_ORDER[i]).filter(Boolean);
  if (typeof x.su === "string") {
    // lean で、呼び出し側が「使い回しの表」(opts.shared)を渡したときは、同じ印の並びの記録どうしで、同じ入れ物(書き換えできない)を使い回す
    //   (印の並びは数十通りしか無い。1件ずつ作ると、1件あたり 1KB 近くになる)
    const shared = lean && opts.shared instanceof Map ? opts.shared : null;
    if (shared) {
      const key = "su:" + x.su;
      let s = shared.get(key);
      if (!s) { s = Object.freeze(suppliedFromString(x.su)); if (shared.size < 5000) shared.set(key, s); }
      rec.supplied = s;
    } else rec.supplied = suppliedFromString(x.su);
  }
  if (!lean && fin(x.tr)) rec.featureTrust = { avgScore: x.tr };
  if (x.c && typeof x.c === "object") {
    const c = x.c, out = {};
    if (fin(c.v)) out.v = c.v;
    if (!lean) out.disp = DISPR[c.d] || "lambda";
    if (fin(c.r0)) out.r0 = c.r0;
    if (Array.isArray(c.fn) && fin(c.fn[0]) && fin(c.fn[1])) out.fin = { ok: true, lh: c.fn[0], la: c.fn[1] };
    const lv = lam3(c.lv); if (lv) { out.lvl = lv; if (!lean && fin(c.lt)) out.lvl.t = c.lt; }
    const mk = lam3(c.mk); if (mk) { out.mkt = mk; if (!lean && fin(c.mt)) out.mkt.t = c.mt; if (!lean && fin(c.mp)) out.mkt.po = c.mp; }
    if (Array.isArray(c.sp) && fin(c.sp[0]) && fin(c.sp[1]) && fin(c.sp[2])) out.sp = { lh: c.sp[0], la: c.sp[1], rho: c.sp[2] };
    if (!lean) {
      out.cal = Array.isArray(c.cl) ? { ou: fin(c.cl[0]) ? c.cl[0] : 1, btts: fin(c.cl[1]) ? c.cl[1] : 1 } : null;
      for (const [side, s] of [["raw", "rw"], ["shown", "sh"]]) {
        if (Array.isArray(c[s]) && fin(c[s][0]) && fin(c[s][1])) out[side] = { ou25: c[s][0], btts: c[s][1], exp: fin(c[s][2]) ? c[s][2] : null };
      }
      if (c.ps) out.psl = c.ps;
    }
    out.compact = true; // スコア上位の一覧などは残していない(採点のやり直しには使えない)という印
    rec.content = out;
  }
  if (!lean && Array.isArray(x.ti) && typeof x.ti[0] === "string") rec.tier = { rank: x.ti[0], conf: fin(x.ti[1]) ? x.ti[1] : null, rawConf: fin(x.ti[2]) ? x.ti[2] : null };
  if (!lean && Array.isArray(x.ch) && fin(x.ch[0])) rec.challenger = { predictedWinner: W3R[x.ch[3]] || null, probs: { homeWin: x.ch[0], draw: x.ch[1], awayWin: x.ch[2] } };
  if (x.no && typeof x.no === "object") {
    rec.noOdds = { used: x.no.u === 1 };
    if (Array.isArray(x.no.a) && fin(x.no.a[0])) rec.noOdds.alt = { predictedWinner: W3R[x.no.a[3]] || null, probs: { homeWin: x.no.a[0], draw: x.no.a[1], awayWin: x.no.a[2] } };
  }
  if (x.mo && typeof x.mo === "object") {
    rec.morning = { predictedWinner: W3R[x.mo.w] || null };
    const p = t3(x.mo.p, "homeWin", "draw", "awayWin"); if (p) rec.morning.finalProbs = p;
    if (!lean) {
      const q = t3(x.mo.q, "homeWin", "draw", "awayWin"); if (q) rec.morning.rawFinalProbs = q;
      if (Array.isArray(x.mo.t) && typeof x.mo.t[0] === "string") rec.morning.tier = { rank: x.mo.t[0], conf: fin(x.mo.t[1]) ? x.mo.t[1] : null, rawConf: fin(x.mo.t[2]) ? x.mo.t[2] : null };
      if (x.mo.s) rec.morning.predictedScoreline = x.mo.s;
    }
  }
  if (x.pr === 1 || x.pr === 2) rec.promoted = { changedPick: x.pr === 2 };
  if (lean) return rec;
  if (x.pk && typeof x.pk === "object") {
    rec.preKick = { at: isoOf(x.pk.at), confirmed: x.pk.c === 1, marketImplied: t3(x.pk.mi, "homePct", "drawPct", "awayPct"), blended: null };
    const p = t3(x.pk.p, "home", "draw", "away");
    if (p) rec.preKick.blended = { predictedWinner: W3R[x.pk.w] || null, probs: p };
  }
  if (Array.isArray(x.cx) && x.cx.length >= 11) {
    const one = (o) => ({ ownElo: x.cx[o] ?? null, restDays: x.cx[o + 1] ?? null, euroLoad: x.cx[o + 2] ?? null, stakes: x.cx[o + 3] ?? null, managerNew: x.cx[o + 4] ?? null });
    rec.matchContext = { home: one(0), away: one(5), derby: x.cx[10] ?? null };
  }
  if (Array.isArray(x.sq)) rec.squadRatings = { home: x.sq[0] ?? null, away: x.sq[1] ?? null };
  if (Array.isArray(x.xi)) rec.xiRatings = { home: x.xi[0] ?? null, away: x.xi[1] ?? null };
  return rec;
}

const timeOfRow = (x) => (fin(x.kt) ? x.kt : fin(x.rt) ? x.rt : fin(x.lt) ? x.lt : 0);
/** 行を時刻(キックオフ。無ければ答え合わせ・記録の時刻)の順に並べる。同じ時刻は試合の番号の順 */
function sortRows(rows) {
  return rows.sort((a, b) => (timeOfRow(a) - timeOfRow(b)) || (a.f - b.f));
}

/**
 * 学習に渡す「古い記録」の入れ物。新しい順に keep 件だけを残す(メモリを抑えるため)。
 *   行は、入れた時点で学習用の軽い形(expand の lean)にして持つ(読んだ行そのものは抱えない)。同じ試合をもう一度入れたら、後のものに置き換える。
 */
function newWindow(keep) {
  const cap = Number.isFinite(keep) && keep > 0 ? Math.floor(keep) : 0;
  const slack = Math.max(100, Math.min(1000, Math.floor(cap / 8)));
  const items = new Map(); // 試合の番号 → { t, f, rec }
  const shared = new Map(); // 同じ中身の入れ物の使い回し(expand の opts.shared)
  const byTime = (a, b) => (a.t - b.t) || (a.f - b.f);
  const shrink = () => {
    if (items.size <= cap) return;
    const arr = [...items.values()].sort(byTime); // 古い順
    const cut = arr.length - cap;
    for (let i = 0; i < cut; i++) items.delete(arr[i].f);
  };
  return {
    put(row) {
      if (!cap) return false;
      const rec = expand(row, { lean: true, shared });
      if (!rec) return false;
      items.set(row.f, { t: timeOfRow(row), f: row.f, rec });
      if (items.size > cap + slack) shrink();
      return true;
    },
    /** 残した記録を、時刻の古い順に並べて返す(記録の形) */
    records() { shrink(); return [...items.values()].sort(byTime).map((x) => x.rec); },
  };
}

/** 開示用のまとめを、行を1つずつ足して作る(行を抱えずに数えるため) */
function newStats() { return { total: 0, withScore: 0, withFinal: 0, reconstructed: 0, noOdds: 0, oldest: null, newest: null, byMonth: {} }; }
function addStats(st, x) {
  st.total++;
  const t = fin(x.kt) ? x.kt : fin(x.rt) ? x.rt : null;
  if (t !== null) {
    const m = new Date(t * 1000).toISOString().slice(0, 7);
    st.byMonth[m] = (st.byMonth[m] || 0) + 1;
    if (st.oldest === null || t < st.oldest) st.oldest = t;
    if (st.newest === null || t > st.newest) st.newest = t;
  }
  if (Array.isArray(x.as)) st.withScore++;
  if (Array.isArray(x.fp)) st.withFinal++;
  if (x.fr === 1) st.reconstructed++;
  if (!Array.isArray(x.mi)) st.noOdds++;
}
function statsOut(st) {
  return {
    total: st.total, withScore: st.withScore, withFinalProbs: st.withFinal, finalProbsReconstructed: st.reconstructed, withoutMarketOdds: st.noOdds,
    oldestKickoff: isoOf(st.oldest), newestKickoff: isoOf(st.newest),
    byMonth: Object.fromEntries(Object.entries(st.byMonth).sort((a, b) => (a[0] < b[0] ? -1 : 1))),
  };
}

/**
 * リストを全部読む。途中の読み出しが1回でも失敗したら、全体を「読めなかった」として返す(半端な材料で学習しない)。
 *   メモリを抑えるため、読んだ行は抱えない: 試合の番号(重複の見分け用)と、まとめの数字と、学習に渡す古い記録(新しい順に useMaxOlder 件まで)だけを持つ。
 * @param {object} deps { upstashCmd, breathe?(合間にサーバーへ順番を返す関数。learning/breath.js の breathe) }
 * @param {object} [opts] readChunk・useMaxOlder
 * @param {object} [sel] { excludeIds: Set<number> } = 学習に渡す古い記録から除く試合(直近の一覧に入っている試合。一覧の記録そのものを使うため)
 * @returns {{ok:boolean, older:Array, window:object, ids:Set<number>, stats:object, listLength:number, duplicates:number, invalid:number, commands:number, approxBytes:number, eligible:number, reasonJa?:string}}
 *   older = 学習に渡す古い記録(記録の形・時刻の古い順。同じ試合が2回入っていたら、後ろのものだけ)/ ids = 形の正しい行の、試合の番号の集合
 *   eligible = 一覧に入っていない試合の数(older は、このうち新しい順に useMaxOlder 件まで)
 */
async function loadAll(deps, opts, sel) {
  const o = optionsOf(opts);
  const cmd = deps && deps.upstashCmd;
  const exclude = sel && sel.excludeIds instanceof Set ? sel.excludeIds : null;
  const out = { ok: false, older: [], window: null, ids: new Set(), stats: newStats(), listLength: 0, duplicates: 0, invalid: 0, commands: 0, approxBytes: 0, eligible: 0 };
  if (typeof cmd !== "function") return { ...out, reasonJa: "保存先が使えません。" };
  const pause = deps && typeof deps.breathe === "function" ? deps.breathe : null; // 合間に、サーバーに順番を返す(渡されたときだけ)
  const win = newWindow(o.useMaxOlder);
  try {
    for (let start = 0; ; start += o.readChunk) {
      const part = (await cmd(["LRANGE", LIST_KEY, String(start), String(start + o.readChunk - 1)])) || [];
      out.commands++;
      for (const s of part) {
        out.listLength++;
        if (typeof s === "string") out.approxBytes += s.length;
        let x = null;
        try { x = typeof s === "object" ? s : JSON.parse(s); } catch (e) { x = null; }
        if (!x || x.v !== ROW_VERSION || !Number.isInteger(x.f) || !W3R[x.aw]) { out.invalid++; continue; }
        const dup = out.ids.has(x.f);
        if (dup) out.duplicates++;
        else { out.ids.add(x.f); addStats(out.stats, x); }
        if (exclude && exclude.has(x.f)) continue;
        if (!dup) out.eligible++; // 学習に渡せる古い記録(一覧に入っていない試合)の数
        win.put(x);
      }
      if (pause) await pause(); // 切れ目(1回の読み出しぶんを処理し終えたところ)
      if (part.length < o.readChunk) break;
    }
  } catch (e) {
    return { ...out, ids: new Set(), stats: newStats(), eligible: 0, reasonJa: `長い記憶(${LIST_KEY})を読み出せませんでした(${String((e && e.message) || e).slice(0, 80)})。` };
  }
  out.window = win;
  out.older = win.records();
  out.ok = true;
  return out;
}

/**
 * 行をリストの末尾に足す(appendChunk 行ずつ)。途中で失敗したら、そこで止める(足せた数を返す)。
 * @returns {{ok:boolean, appended:number, commands:number}}
 */
async function appendRows(deps, rows, opts) {
  const o = optionsOf(opts);
  const cmd = deps && deps.upstashCmd;
  const out = { ok: true, appended: 0, commands: 0 };
  const list = (rows || []).filter(Boolean);
  if (!list.length) return out;
  if (typeof cmd !== "function") return { ...out, ok: false };
  for (let i = 0; i < list.length; i += o.appendChunk) {
    const chunk = list.slice(i, i + o.appendChunk);
    try {
      await cmd(["RPUSH", LIST_KEY, ...chunk.map((x) => JSON.stringify(x))]);
      out.commands++;
      out.appended += chunk.length;
    } catch (e) { out.ok = false; break; }
  }
  return out;
}

function freshState(nowIso) {
  return {
    v: STATE_VERSION,
    scan: { cursor: "0", started: false, done: false, calls: 0, keysSeen: 0, matched: 0, errors: 0, restarts: 0, startedAt: nowIso || null, doneAt: null },
    pending: [], fetched: 0, recovered: 0,
    skipped: { missing: 0, unresolved: 0, invalid: 0, known: 0 },
    done: false, doneAt: null,
  };
}
function isState(s) {
  return !!(s && s.v === STATE_VERSION && s.scan && typeof s.scan === "object" && Array.isArray(s.pending) && s.skipped && typeof s.skipped === "object");
}

/**
 * 一覧から外れた古い記録の回収を、1晩ぶんだけ進める(保存はしない。足す行と、進めたあとの状態を返す)。
 *   ① 鍵の一覧(SCAN)から、個別の記録の鍵(learn:ownpred:<試合の番号>)を探し、まだ残していない試合の番号を「回収待ち」に積む。
 *   ② 回収待ちの記録を MGET で読み、答え合わせ済みのものを小さな行にする。
 *   SCAN は同じ鍵を2回返すことがある・COUNT は目安(Upstash の説明のとおり)→ 番号の集合で重複を落とす。
 * @param {object} deps { upstashCmd }
 * @param {object} state 前の晩までの状態(無ければ freshState)
 * @param {Set<number>} knownIds すでに残してある(または今夜足す)試合の番号
 * @param {object} [opts] 上限(scanCallsPerNight・fetchCallsPerNight・fetchSize・scanCount・pendingMax)と nowIso
 * @returns {Promise<{rows:Array, state:object, commands:number, scanError:string|null, fetchError:string|null}>}
 */
async function recoverStep(deps, state, knownIds, opts) {
  const o = optionsOf(opts);
  const cmd = deps.upstashCmd;
  const nowIso = (opts && opts.nowIso) || new Date().toISOString();
  const st = isState(state) ? JSON.parse(JSON.stringify(state)) : freshState(nowIso);
  const known = knownIds instanceof Set ? knownIds : new Set();
  const prepare = opts && typeof opts.prepare === "function" ? opts.prepare : null;
  const warnFn = opts && typeof opts.warn === "function" ? opts.warn : () => {};
  const out = { rows: [], state: st, commands: 0, scanError: null, fetchError: null };
  if (st.done) return out;
  const pendingSet = new Set(st.pending);
  // ① 鍵の一覧から探す
  if (!st.scan.done) {
    if (!st.scan.startedAt) st.scan.startedAt = nowIso;
    for (let i = 0; i < o.scanCallsPerNight && !st.scan.done; i++) {
      let res;
      try {
        res = await cmd(["SCAN", String(st.scan.cursor), "MATCH", "learn:ownpred:*", "COUNT", String(o.scanCount)]);
        out.commands++;
      } catch (e) {
        out.scanError = String((e && e.message) || e).slice(0, 120);
        st.scan.errors++;
        // 続きの位置(cursor)が古くなって使えないことがある → 2回続けて失敗したら、最初からやり直す(番号の集合で重複は落ちる)
        if (String(st.scan.cursor) !== "0" && st.scan.errors >= 2) { st.scan.cursor = "0"; st.scan.errors = 0; st.scan.restarts++; }
        break;
      }
      const next = Array.isArray(res) ? res[0] : null;
      const keys = Array.isArray(res) && Array.isArray(res[1]) ? res[1] : null;
      if (next === null || next === undefined || !keys) { out.scanError = "SCAN の応答の形が違います"; st.scan.errors++; break; }
      st.scan.errors = 0;
      st.scan.started = true;
      st.scan.calls++;
      st.scan.keysSeen += keys.length;
      for (const k of keys) {
        const m = OWN_KEY_RE.exec(String(k));
        if (!m) continue;
        const id = Number(m[1]);
        if (!Number.isInteger(id) || id <= 0) continue;
        if (known.has(id)) { continue; }
        if (pendingSet.has(id)) continue;
        if (st.pending.length >= o.pendingMax) continue;
        pendingSet.add(id); st.pending.push(id); st.scan.matched++;
      }
      st.scan.cursor = String(next);
      if (String(next) === "0") { st.scan.done = true; st.scan.doneAt = nowIso; }
    }
  }
  // ② 回収待ちを読む(すでに残してある番号は読まない)
  for (let i = 0; i < o.fetchCallsPerNight && st.pending.length; i++) {
    const ids = [];
    while (ids.length < o.fetchSize && st.pending.length) {
      const id = st.pending.shift();
      if (known.has(id)) { st.skipped.known++; continue; }
      ids.push(id);
    }
    if (!ids.length) break;
    let vals;
    try {
      vals = await cmd(["MGET", ...ids.map((id) => `learn:ownpred:${id}`)]);
      out.commands++;
    } catch (e) {
      out.fetchError = String((e && e.message) || e).slice(0, 120);
      st.pending.unshift(...ids); // 読めなかった番号は、回収待ちに戻す(次の晩にやり直す)
      break;
    }
    if (!Array.isArray(vals) || vals.length !== ids.length) { out.fetchError = "MGET の応答の形が違います"; st.pending.unshift(...ids); break; }
    for (let j = 0; j < ids.length; j++) {
      st.fetched++;
      const raw = vals[j];
      if (raw === null || raw === undefined) { st.skipped.missing++; continue; } // 期限切れ・削除済み
      let rec = null;
      try { rec = typeof raw === "object" ? raw : JSON.parse(raw); } catch (e) { rec = null; }
      if (!rec || typeof rec !== "object") { st.skipped.invalid++; continue; }
      if (rec.resolved !== true) { st.skipped.unresolved++; continue; } // まだ答え合わせの済んでいない予想(毎晩の追記が、済んだあとに拾う)
      // 一覧の記録と同じ下ごしらえ(v105 の特徴量を、学習の材料の行から補う)を、呼び出し側が渡したときだけ掛ける
      if (prepare) { try { rec = prepare(rec) || rec; } catch (e) { warnFn("experience_prepare_failed", e); } } // 補えなければ、記録のまま残す
      const row = compactOf(rec);
      if (!row || row.f !== ids[j]) { st.skipped.invalid++; continue; }
      known.add(row.f);
      out.rows.push(row);
      st.recovered++;
    }
  }
  if (st.scan.done && !st.pending.length) { st.done = true; st.doneAt = nowIso; }
  return out;
}

/** 月ごとの件数など、開示用のまとめ(純関数) */
function summarizeRows(rows) {
  const st = newStats();
  for (const x of rows || []) if (x && typeof x === "object") addStats(st, x);
  return statsOut(st);
}

/**
 * 毎晩の同期(② 答え合わせの直後に1回)。読む → 新しい答え合わせを足す → 古い記録の回収を1晩ぶん進める。
 * @param {object} deps { upstashCmd, warn?, breathe?(合間にサーバーへ順番を返す関数) }
 * @param {object} p { recentRecords(答え合わせ済みの一覧), recentReadFailed, nowIso, opts,
 *   prepare(回収した記録に掛ける下ごしらえ。一覧の記録に掛けているのと同じもの = v105 の特徴量の補い) }
 * @returns {Promise<{enabled:boolean, ok:boolean, older:Array, summary:object}>}
 *   older = 学習に渡す「一覧から外れた古い記録」(記録の形・時刻の古い順・新しい順に useMaxOlder 件まで。今夜回収したぶんも入る)
 */
async function syncNightly(deps, p) {
  const a = p || {};
  const o = optionsOf(a.opts);
  const nowIso = a.nowIso || new Date().toISOString();
  const warn = (deps && typeof deps.warn === "function") ? deps.warn : () => {};
  const summary = { enabled: o.enabled, ok: false, at: nowIso, appendedToday: 0, recoveredToday: 0, commands: 0, readFailed: false, reasonJa: null, recovery: null };
  if (!o.enabled) return { enabled: false, ok: false, older: [], summary: { ...summary, reasonJa: "長い記憶は止めてあります(EXPERIENCE_ARCHIVE=off)。直近の一覧だけで学習します。" } };
  if (a.recentReadFailed) {
    return { enabled: true, ok: false, older: [], summary: { ...summary, readFailed: true, reasonJa: "答え合わせの記録を読み出せなかったため、今夜は長い記憶を読まず・足さず、何も変えていません。" } };
  }
  // 直近の一覧に入っている試合(学習には、一覧の記録そのものを使う。長い記憶から読み戻すのは、一覧から外れた試合だけ)
  const inRecent = new Set();
  for (const r of a.recentRecords || []) { const id = Number(r && r.fixtureId); if (Number.isInteger(id)) inRecent.add(id); }
  const loaded = await loadAll(deps, o, { excludeIds: inRecent });
  summary.commands += loaded.commands;
  if (!loaded.ok) {
    warn("experience_read_failed");
    return { enabled: true, ok: false, older: [], summary: { ...summary, readFailed: true, reasonJa: loaded.reasonJa || "長い記憶を読み出せませんでした。今夜は直近の一覧だけで学習します。" } };
  }
  const known = loaded.ids, stats = loaded.stats, win = loaded.window;
  let eligible = loaded.eligible;
  // ① 新しい答え合わせを足す(一覧にあって、まだ残していない試合)
  const fresh = [];
  const pause = deps && typeof deps.breathe === "function" ? deps.breathe : null;
  let overlap = 0; // 一覧の答え合わせ済みの記録のうち、すでに残してあった数
  for (const r of a.recentRecords || []) {
    if (!r || r.resolved !== true) continue;
    const id = Number(r.fixtureId);
    if (!Number.isInteger(id)) continue;
    if (known.has(id)) { overlap++; continue; }
    const row = compactOf(r);
    if (!row) continue;
    known.add(row.f); fresh.push(row);
    if (pause && fresh.length % 100 === 0) await pause(); // 切れ目(最初の晩は、一覧の全部 = 2,000件を行にする)
  }
  let appendOk = true;
  if (fresh.length) {
    const ap = await appendRows(deps, fresh, o);
    summary.commands += ap.commands;
    summary.appendedToday = ap.appended;
    appendOk = ap.ok;
    for (let i = 0; i < ap.appended; i++) addStats(stats, fresh[i]);
    if (!ap.ok) { warn("experience_append_failed"); for (let i = ap.appended; i < fresh.length; i++) known.delete(fresh[i].f); }
  }
  // ② 古い記録の回収(終わるまで。状態を読めない晩は進めない)
  let st = null, stateReadOk = true;
  try {
    const raw = await deps.upstashCmd(["GET", STATE_KEY]);
    summary.commands++;
    st = raw ? (typeof raw === "object" ? raw : JSON.parse(raw)) : null;
  } catch (e) { stateReadOk = false; warn("experience_state_read_failed", e); }
  // 回収が終わったあとに、長い記憶と一覧のあいだに「すき間」ができたとき(長く止めていた・リストを消した など)は、もう一度だけ探し直す。
  //   一覧は答え合わせの順に並んでいるので、一覧の記録が1件でも長い記憶に入っていれば、すき間は無い(それより後の答え合わせは、まだ全部 一覧に残っている)。
  //   1件も入っていないのに、今夜足す記録がある = 前の同期から、一覧がまるごと入れ替わるだけの間があいた。個別の記録は 180日 残るので、探し直せば拾える。
  if (stateReadOk && appendOk && isState(st) && st.done && overlap === 0 && fresh.length > 0) {
    const again = freshState(nowIso);
    again.rescans = (fin(st.rescans) ? st.rescans : 0) + 1;
    again.recovered = fin(st.recovered) ? st.recovered : 0; // 回収した数は、通算で数える
    again.fetched = fin(st.fetched) ? st.fetched : 0;
    warn("experience_gap_rescan");
    st = again;
  }
  if (stateReadOk && appendOk && !(isState(st) && st.done)) {
    let step = null;
    try { step = await recoverStep(deps, st, known, { ...o, nowIso, prepare: a.prepare, warn }); }
    catch (e) { warn("experience_recover_failed", e); step = null; }
    if (step) {
      summary.commands += step.commands;
      if (step.scanError) warn(`experience_scan_failed:${step.scanError}`);
      if (step.fetchError) warn(`experience_fetch_failed:${step.fetchError}`);
      let ok = true;
      if (step.rows.length) {
        const ap = await appendRows(deps, step.rows, o);
        summary.commands += ap.commands;
        summary.recoveredToday = ap.appended;
        // 回収した記録は、一覧から外れた古い記録(今夜の学習から使う)
        for (let i = 0; i < ap.appended; i++) { addStats(stats, step.rows[i]); if (!inRecent.has(step.rows[i].f)) { eligible++; win.put(step.rows[i]); } }
        ok = ap.ok;
        if (!ap.ok) warn("experience_recover_append_failed");
      }
      // 足せたときだけ、進めた状態を保存する(足せなかった晩は、前の状態のまま = 次の晩に同じところからやり直す)
      if (ok) {
        try { await deps.upstashCmd(["SET", STATE_KEY, JSON.stringify(step.state)]); summary.commands++; st = step.state; }
        catch (e) { warn("experience_state_save_failed", e); }
      }
    }
  }
  // リストが上限を超えたら、古い順に落とす(ふつうは起きない)
  if (loaded.listLength + summary.appendedToday + summary.recoveredToday > o.keepMax) {
    try { await deps.upstashCmd(["LTRIM", LIST_KEY, String(-o.keepMax), "-1"]); summary.commands++; summary.trimmed = true; } catch (e) { warn("experience_trim_failed", e); }
  }
  summary.ok = true;
  summary.listLength = loaded.listLength + summary.appendedToday + summary.recoveredToday;
  summary.duplicates = loaded.duplicates; summary.invalid = loaded.invalid;
  summary.approxBytes = loaded.approxBytes; // 今夜読んだリストの大きさ(文字数の合計。今夜足したぶんは含まない)
  summary.recovery = isState(st) ? {
    done: st.done === true, doneAt: st.doneAt || null, scanDone: st.scan.done === true, scanCalls: st.scan.calls, keysSeen: st.scan.keysSeen,
    found: st.scan.matched, pending: st.pending.length, fetched: st.fetched, recovered: st.recovered, skipped: st.skipped, restarts: st.scan.restarts,
    rescans: fin(st.rescans) ? st.rescans : 0,
  } : (stateReadOk ? { done: false, scanDone: false, pending: 0, recovered: 0 } : null);
  Object.assign(summary, statsOut(stats));
  const older = win.records();
  summary.olderForLearning = older.length;
  summary.olderNotUsed = Math.max(0, eligible - older.length); // 上限(useMaxOlder)のために、学習に渡さなかった古い記録の数(リストには残っている)
  return { enabled: true, ok: true, older, summary };
}

/**
 * 小さな行の並びから、学習に渡す「一覧から外れた古い記録」を作る(純関数。毎晩の同期が中でしているのと同じ選び方)。
 *   一覧に入っている試合は除く(一覧の記録そのものを使うため)。新しい順に useMaxOlder 件まで残し、時刻の古い順に並べて返す(記録の形)。
 */
function olderRecordsOf(rows, recentRecords, opts) {
  const o = optionsOf(opts);
  const inRecent = new Set();
  for (const r of recentRecords || []) { const id = Number(r && r.fixtureId); if (Number.isInteger(id)) inRecent.add(id); }
  const win = newWindow(o.useMaxOlder);
  for (const x of rows || []) {
    if (!x || typeof x !== "object" || x.v !== ROW_VERSION || !Number.isInteger(x.f) || !W3R[x.aw] || inRecent.has(x.f)) continue;
    win.put(x);
  }
  return win.records();
}

module.exports = {
  LIST_KEY, STATE_KEY, ROW_VERSION, STATE_VERSION, DEFAULTS, FEATURE_ORDER,
  optionsOf, compactOf, expand, reconstructFinalProbs, sortRows, newWindow, loadAll, appendRows,
  freshState, isState, recoverStep, summarizeRows, syncNightly, olderRecordsOf,
};
