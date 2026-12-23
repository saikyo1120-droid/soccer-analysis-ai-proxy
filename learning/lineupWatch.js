/**
 * server/learning/lineupWatch.js
 * ------------------------------------------------
 * 2026年8月19日・v57「スタメン確定ウォッチ(直前情報)」(利用者のご要望①)。
 *
 * ■ 何をするか
 *   朝の学習で立てた予想は「誰が出るか」を知らない。キックオフの
 *   約10〜70分前になった対象試合について、
 *     ①確定スタメン(/fixtures/lineups)
 *     ②直前の市場オッズ(コンセンサス優先・無ければAPI-Football 1社)
 *   を取り、学習済みの市場ブレンド比率(w)で**直前版の判定**を計算して
 *   record.preKick に記録する。画面には「⚡ 直前情報」として表示する。
 *
 * ■ 一番大事な設計判断(公平性と学習の整合性)
 *   **朝の予想(record.predictedWinner)は絶対に書き換えない。**
 *   ・対決(Beat the AI)は「利用者が朝の予想と勝負する」遊びであり、
 *     ピック後にAIの答えが変わるのは後出しと同じ(構造的に禁止)。
 *   ・的中率・学習・ストリークもすべて朝の予想で測り続ける(測る対象が
 *     途中で変わると、学習の検証が壊れる)。
 *   直前情報はあくまで「追加のレイヤー」。ただし朝版と直前版の成績は
 *   答え合わせのたびに両方採点して learn:lineupwatch:score に貯める。
 *   直前版が実測で明確に上回る日が続けば、正式採用をデータで判断できる。
 *
 * ■ 上限と作法
 *   ・きっかけは利用者のアクセス(裏で実行・応答は1msも遅らせない=方針⑥)。
 *   ・3分に1回まで・1回の実行で最大5試合・1試合の試行は最大3回。
 *   ・スタメンが未発表の回は「未確定」を正直に記録して次の回に再挑戦。
 *
 * ■ v103(2026年12月)★6「直前版の昇格」
 *   朝版と直前版を同じ試合で採点してきた実測(直近30日)で、直前版のほうが確率の質(Brier)が偶然でなく良く、
 *   的中も朝版より多い状態のときだけ、キックオフ前に公式の予想を直前版に差し替える(evaluatePromotionGate が毎晩判定)。
 *   ・差し替えるのは、必ずキックオフ前。対決のピックが1件でも入っている試合は変えない(呼び出し側が確かめる)。
 *   ・朝の版は record.morning に残し、朝版 vs 直前版の採点はその後も続ける(直前版が良くなくなれば、差し替えをやめる)。
 *   ・差し替えたら、自信ランク(record.tier)・予想スコア・試合内容の見立ても、直前版の確率で作り直す。
 *   ・関門が閉じている間(いまの本番の実測ではこちら)は、従来どおり朝の予想のまま=1ビットも変わらない。
 */

const { applyMarketBlend, applySecondOpinionBlend, computeMatchProbabilitiesRaw, mostLikelyScoreline, predictOutcomeV2 } = require("./predictionModel");
const predictedLineup = require("./predictedLineup"); // v105 L/E: 確定スタメンと予想スタメンの照合・先発11人の評価点
const { namesMatch } = require("./oddsApi");
const { pairedStats } = require("./cvGate");
const probCalibration = require("./probCalibration");
const matchContent = require("./matchContent");
const confidenceTiers = require("./confidenceTiers");

const WINDOW_MIN_MS = 10 * 60 * 1000;   // キックオフ10分前まで(それ以降は市場も締まる)
const WINDOW_MAX_MS = 70 * 60 * 1000;   // 70分前から見始める(スタメン発表は通常60分前)
const MAX_TRIES = 3;
const MAX_PER_TICK = 5;
const SCORE_KEY = "learn:lineupwatch:score"; // { n, morningBrierSum, preKickBrierSum }
// v103 ★6: 差し替えの関門の状態(毎晩の学習が書き、直前の観測が読む)
const GATE_KEY = "learn:prekick:gate";
const GATE_DEFAULTS = { windowDays: 30, minN: 200, minZ: 1.64, keepAccTolPt: 0.5 };
const PROMOTED_NOTE_JA = "スタメン確定後の市場オッズで計算し直した予想です。キックオフ前に、公式の予想をこの内容に更新しました(朝の予想は記録に残し、比較を続けています)。";
// スタメンがまだ出ていない回(直前の市場オッズだけ更新できた回)に差し替えたとき
const PROMOTED_NOTE_ODDS_ONLY_JA = "直前の市場オッズで計算し直した予想です(スタメンはまだ未発表)。キックオフ前に、公式の予想をこの内容に更新しました(朝の予想は記録に残し、比較を続けています)。";
const r4 = (v) => Math.round(v * 10000) / 10000;

/**
 * v103: 記録の「朝の版」(毎朝の学習が立てた予想)。直前版に差し替えた記録では record.morning、それ以外は記録そのもの。
 * @returns {{predictedWinner, finalProbs, rawFinalProbs, blendUsed, tier, promoted:boolean}|null}
 */
function morningViewOf(record) {
  if (!record) return null;
  const m = (record.morning && typeof record.morning === "object") ? record.morning : null;
  if (m) {
    return {
      predictedWinner: m.predictedWinner || null, finalProbs: m.finalProbs || null, rawFinalProbs: m.rawFinalProbs || null,
      blendUsed: m.blendUsed || null, tier: m.tier || null, promoted: true,
    };
  }
  return {
    predictedWinner: record.predictedWinner || null, finalProbs: record.finalProbs || null, rawFinalProbs: record.rawFinalProbs || null,
    blendUsed: record.blendUsed || null, tier: record.tier || null, promoted: false,
  };
}
/** 3つの確率(homeWin/draw/awayWin)を {home, draw, away} にそろえる。使えなければ null */
function normProbs(src) {
  if (!src) return null;
  const h = src.homeWin, d = src.draw, a = src.awayWin;
  if (![h, d, a].every((v) => Number.isFinite(v) && v >= 0)) return null;
  const total = h + d + a;
  return total > 0 ? { home: h / total, draw: d / total, away: a / total } : null;
}
/** 直前版の確率。小数4桁の値(v103 以降)があればそれ、無ければ整数%の値 */
function blendedProbsOf(bl) {
  if (!bl) return null;
  const p = bl.probs;
  if (p && [p.home, p.draw, p.away].every((v) => Number.isFinite(v) && v >= 0) && (p.home + p.draw + p.away) > 0) {
    const t = p.home + p.draw + p.away;
    return { home: p.home / t, draw: p.draw / t, away: p.away / t };
  }
  const q = bl.probsPct;
  if (q && [q.homeWinPct, q.drawPct, q.awayWinPct].every((v) => Number.isFinite(v))) {
    return { home: q.homeWinPct / 100, draw: q.drawPct / 100, away: q.awayWinPct / 100 };
  }
  return null;
}

/** 監視対象の抽出(純関数)。kickoffが窓内・未解決・未確定・試行3回未満。 */
function findCandidates(records, nowMs, cap) {
  const out = [];
  for (const r of records || []) {
    if (!r || r.resolved) continue;
    const ko = r.kickoff ? Date.parse(r.kickoff) : NaN;
    if (!Number.isFinite(ko)) continue;
    const until = ko - nowMs;
    if (until < WINDOW_MIN_MS || until > WINDOW_MAX_MS) continue;
    if (r.preKick && r.preKick.confirmed) continue;      // 確定済みは再取得しない
    if ((r.preKickTries || 0) >= MAX_TRIES) continue;    // 試行上限(枠の保護)
    out.push(r);
    if (out.length >= (cap || MAX_PER_TICK)) break;
  }
  return out;
}

/**
 * /fixtures/lineups の応答からスタメンを取り出す(純関数)。
 * 側の特定: チームID → チーム名(表記ゆらぎ照合) → 応答の並び、の順で決める。
 */
function extractLineups(resp, homeTeamId, awayTeamId, homeName, awayName) {
  const list = (resp && resp.response) || [];
  const shape = (entry) => (entry ? {
    formation: entry.formation || null,
    startXI: (entry.startXI || []).map((p) => p && p.player && p.player.name).filter(Boolean),
    // v105: 選手の番号(11人そろって番号が分かるときだけ。予想スタメンとの照合・先発11人の評価点に使う)
    ids: (() => {
      const ids = (entry.startXI || []).map((p) => (p && p.player ? Number(p.player.id) : NaN));
      return ids.length === 11 && ids.every((v) => Number.isFinite(v)) && new Set(ids).size === 11 ? ids : null;
    })(),
  } : null);
  const findSide = (teamId, teamName, fallbackIndex) => {
    let entry = null;
    if (Number.isFinite(teamId)) entry = list.find((x) => x && x.team && x.team.id === teamId) || null;
    if (!entry && teamName) entry = list.find((x) => x && x.team && x.team.name && namesMatch(x.team.name, teamName)) || null;
    if (!entry && !Number.isFinite(teamId) && !teamName) entry = list[fallbackIndex] || null;
    return shape(entry);
  };
  const home = findSide(homeTeamId, homeName, 0);
  const away = findSide(awayTeamId, awayName, 1);
  const available = !!(home && home.startXI.length >= 7 && away && away.startXI.length >= 7);
  return { available, home, away };
}

/**
 * v105 L/E: 確定スタメンから、予想スタメンの当たり(11人中◯人)と、先発11人の評価点を出す(純関数)。
 *   先発11人の評価点の重み(記録の weightsSnapshot.xiRatingSensitivity)が 0 でなく、両チームの評価点が出せたときだけ、
 *   朝の特徴量の xiRatingDiff を確定スタメンの値に替えて期待得点を計算し直す(lambdas)。それ以外は lambdas:null(朝の期待得点のまま)。
 * @param {object} record
 * @param {{available:boolean, home:{ids}, away:{ids}}} lineups - extractLineups の戻り値
 * @param {Map<number, number>|null} ratingById - 選手の番号 → 今季の平均評価点(選手索引)
 */
function preKickXiOf(record, lineups, ratingById) {
  if (!record || !lineups || !lineups.available) return null;
  const hIds = lineups.home && Array.isArray(lineups.home.ids) ? lineups.home.ids : null;
  const aIds = lineups.away && Array.isArray(lineups.away.ids) ? lineups.away.ids : null;
  if (!hIds && !aIds) return null;
  const pl = record.predictedLineup || null;
  const hits = {};
  if (pl && pl.home && hIds) { const h = predictedLineup.lineupHits(pl.home.xi, hIds); if (h) hits.home = h; }
  if (pl && pl.away && aIds) { const h = predictedLineup.lineupHits(pl.away.xi, aIds); if (h) hits.away = h; }
  const ratings = {
    home: (hIds && ratingById instanceof Map) ? predictedLineup.xiRatingOf(hIds, ratingById) : null,
    away: (aIds && ratingById instanceof Map) ? predictedLineup.xiRatingOf(aIds, ratingById) : null,
  };
  let lambdas = null;
  const ws = record.weightsSnapshot || {};
  const wx = Number(ws.xiRatingSensitivity);
  if (Number.isFinite(wx) && Math.abs(wx) > 1e-12 && Number.isFinite(ratings.home) && Number.isFinite(ratings.away) && record.features && typeof record.features === "object") {
    const diff = Math.round(Math.max(-1.5, Math.min(1.5, ratings.home - ratings.away)) * 100) / 100;
    const out = predictOutcomeV2({ ...record.features, xiRatingDiff: diff }, ws);
    if (out && Number.isFinite(out.homeLambda) && Number.isFinite(out.awayLambda)) lambdas = { home: r4(out.homeLambda), away: r4(out.awayLambda), xiRatingDiff: diff };
  }
  return { hits: Object.keys(hits).length ? hits : null, ratings, lambdas };
}

/**
 * 直前情報レイヤーを組み立てる(純関数)。
 * 何も新しい材料が無ければ null(空のレイヤーは書かない)。
 * 朝の予想には一切触れない。
 */
function buildPreKick({ record, lineups, freshImplied, oddsSource, nowMs, xi }) {
  const hasLineups = !!(lineups && lineups.available);
  const hasMarket = !!(freshImplied && Number.isFinite(freshImplied.homePct));
  if (!hasLineups && !hasMarket) return null;
  // v105 E: 確定スタメンの評価点で計算し直した期待得点があれば、それで直前版を作る(無ければ朝の期待得点)
  const lam = (xi && xi.lambdas) ? { home: xi.lambdas.home, away: xi.lambdas.away } : { home: record && record.homeLambda, away: record && record.awayLambda };
  const w = record && record.weightsSnapshot && Number.isFinite(record.weightsSnapshot.marketBlend)
    ? record.weightsSnapshot.marketBlend : 0;
  const rho = record && record.weightsSnapshot && Number.isFinite(record.weightsSnapshot.rho)
    ? record.weightsSnapshot.rho : 0;
  let blended = null;
  if (hasMarket && w > 0 && Number.isFinite(lam.home) && Number.isFinite(lam.away)) {
    const b = applyMarketBlend(lam.home, lam.away, rho, freshImplied, w);
    if (b && b.blendUsed) {
      let probs = b.probs, pick = b.predictedWinner;
      // v103: 朝の版が「2つ目の意見」も混ぜていた記録は、直前版も同じ比率で混ぜる(朝と同じ手順で比べる・差し替える)。
      //   混ぜていない記録(いまの本番は比率 0)では、ここを通らない = 従来と同じ値。
      const apifbW = record.apifbBlendUsed && Number.isFinite(record.apifbBlendUsed.w) ? record.apifbBlendUsed.w : 0;
      if (apifbW > 0 && record.apifbImplied) {
        const b2 = applySecondOpinionBlend({ homeLambda: lam.home, awayLambda: lam.away, rho, marketImplied: freshImplied, marketW: w, apifbImplied: record.apifbImplied, w: apifbW });
        if (b2 && b2.apifbBlendUsed && b2.probs) { probs = b2.probs; pick = b2.predictedWinner; }
      }
      // 「朝から変わったか」は、朝の版と比べる(すでに差し替えた記録では record.predictedWinner は直前版なので使わない)
      const morningPick = (morningViewOf(record) || {}).predictedWinner;
      blended = {
        predictedWinner: pick,
        probsPct: {
          homeWinPct: Math.round(probs.home * 100),
          drawPct: Math.round(probs.draw * 100),
          awayWinPct: Math.round(probs.away * 100),
        },
        // v103: 小数4桁の値(採点と差し替えは、整数%ではなくこの値を使う)
        probs: { home: r4(probs.home), draw: r4(probs.draw), away: r4(probs.away) },
        marketPct: b.blendUsed.marketPct,
        aiPct: b.blendUsed.aiPct,
        changedFromMorning: pick !== morningPick,
      };
    }
  }
  return {
    at: new Date(nowMs).toISOString(),
    confirmed: hasLineups,
    formations: hasLineups ? { home: lineups.home.formation, away: lineups.away.formation } : null,
    startXICount: hasLineups ? { home: lineups.home.startXI.length, away: lineups.away.startXI.length } : null,
    marketImplied: hasMarket ? freshImplied : null,
    oddsSource: hasMarket ? (oddsSource || null) : null,
    blended, // 学習済みブレンドで再計算した直前版の判定(w=0の環境ではnull)
    // v105 L/E: 予想スタメンの当たり(11人中◯人)・確定スタメンの先発11人の評価点・計算し直した期待得点(重みが 0 の間は null)
    ...(xi ? { xi: { hits: xi.hits || null, ratings: xi.ratings || null, lambdas: xi.lambdas || null } } : {}),
    noteJa: hasLineups
      ? "スタメン確定後の市場オッズで再計算した参考判定です。公式の予想(対決・的中率の対象)は朝の予想のまま変わりません。"
      : "スタメンはまだ未発表です(直前の市場オッズのみ更新)。公式の予想は朝の予想のまま変わりません。",
  };
}

/** 答え合わせ時: 朝版と直前版のBrierを両方採点する(直前版が無い記録はnull)。 */
function scoreResolvedPreKick(record) {
  if (!record || !record.resolved || !record.actualWinner) return null;
  const pk = record.preKick;
  if (!pk || !pk.blended || !pk.blended.probsPct) return null;
  if (!Number.isFinite(record.homeLambda) || !Number.isFinite(record.awayLambda)) return null;
  const rho = record.weightsSnapshot && Number.isFinite(record.weightsSnapshot.rho) ? record.weightsSnapshot.rho : 0;
  // 朝版: v103 からは、朝の学習が記録した最終確率(較正の前。record.morning があればそちら)をそのまま使う。
  //   直前版に差し替えた記録でも、朝の版と比べ続けるため。最終確率の無い古い記録は、従来どおり λ+当時のブレンドから作る。
  const mv = morningViewOf(record);
  let morning = normProbs(mv.rawFinalProbs || mv.finalProbs);
  if (!morning) {
    const mBlend = mv.blendUsed;
    if (mBlend && record.marketImplied && Number.isFinite(mBlend.w)) {
      const b = applyMarketBlend(record.homeLambda, record.awayLambda, rho, record.marketImplied, mBlend.w);
      morning = b.probs;
    } else {
      const p = computeMatchProbabilitiesRaw(record.homeLambda, record.awayLambda, undefined, rho);
      morning = { home: p.homeWin, draw: p.draw, away: p.awayWin };
    }
  }
  const pre = blendedProbsOf(pk.blended);
  if (!pre) return null;
  const brier = (probs) => ["home", "draw", "away"].reduce((sum, o) => {
    const actual = record.actualWinner === o ? 1 : 0;
    const p = Number.isFinite(probs[o]) ? probs[o] : 1 / 3;
    return sum + Math.pow(p - actual, 2);
  }, 0);
  // v101: Brier だけでなく、的中(勝敗)と LogLoss も両方採点する(★6「直前版を公式に昇格するか」の判断材料。
  //   朝版の判定は record.predictedWinner(公式の予想)、直前版の判定は保存済みの pk.blended.predictedWinner)。
  const P_FLOOR = 0.005;
  const logLoss = (probs) => -Math.log(Math.max(P_FLOOR, Number.isFinite(probs[record.actualWinner]) ? probs[record.actualWinner] : 1 / 3));
  const preKickPick = pk.blended.predictedWinner
    || (pre.home >= pre.draw && pre.home >= pre.away ? "home" : pre.away >= pre.draw ? "away" : "draw");
  const morningPick = mv.predictedWinner;
  return {
    morningBrier: brier(morning), preKickBrier: brier(pre),
    morningLogLoss: logLoss(morning), preKickLogLoss: logLoss(pre),
    morningHit: morningPick ? morningPick === record.actualWinner : null,
    preKickHit: preKickPick === record.actualWinner,
    changed: !!morningPick && preKickPick !== morningPick,
    // v103: 公式の予想を直前版に差し替えた試合か(差し替えた試合の成否を分けて数える)
    ...(record.promoted ? { promoted: true } : {}),
  };
}

/* ============================================================================
 * v103 ★6: 公式の予想を直前版に差し替える(純関数。保存・対決のピックの確かめは呼び出し側)
 * ----------------------------------------------------------------------------
 *   条件: 未解決・キックオフ前・直前版(blended)がある。満たさなければ null(=何も変えない)。
 *   朝の版(勝敗・確率・較正・ブレンドの内訳・自信ランク・予想スコア・試合内容)は record.morning に残す(最初の1回だけ。
 *   同じ試合で直前版が2回更新されても、朝の版は朝のまま)。
 *   record.marketImplied・odds・features・weightsSnapshot は変えない(市場ブレンドの学習・重みの学習の材料は朝のまま)。
 * @param {object} record learn:ownpred:<id>(preKick を書き込んだあとの形)
 * @param {{nowMs:number, calibrationModel?:object, calibrationMap?:object, tierModel?:object, contentModel?:object, goalsModel?:object}} ctx
 * @returns {object|null} 差し替えた記録(新しいオブジェクト)
 * ========================================================================== */
function applyPromotion(record, ctx) {
  const c = ctx || {};
  if (!record || record.resolved) return null;
  const pk = record.preKick;
  const bl = pk && pk.blended;
  if (!bl || (bl.predictedWinner !== "home" && bl.predictedWinner !== "draw" && bl.predictedWinner !== "away")) return null;
  const probs = blendedProbsOf(bl);
  if (!probs) return null;
  const ko = record.kickoff ? Date.parse(record.kickoff) : NaN;
  const nowMs = Number.isFinite(c.nowMs) ? c.nowMs : Date.now();
  if (!Number.isFinite(ko) || !(nowMs < ko)) return null; // キックオフ後は変えない
  if (!Number.isFinite(record.homeLambda) || !Number.isFinite(record.awayLambda)) return null;
  const nowIso = new Date(nowMs).toISOString();
  const ws = record.weightsSnapshot || {};
  const rho = Number.isFinite(ws.rho) ? ws.rho : 0;
  const w = Number.isFinite(ws.marketBlend) ? ws.marketBlend : 0;
  const morning = (record.morning && typeof record.morning === "object") ? record.morning : {
    predictedWinner: record.predictedWinner || null,
    finalProbs: record.finalProbs || null,
    ...(record.rawFinalProbs ? { rawFinalProbs: record.rawFinalProbs, probCalibration: record.probCalibration || null } : {}),
    blendUsed: record.blendUsed || null,
    apifbBlendUsed: record.apifbBlendUsed || null,
    tier: record.tier || null,
    predictedScoreline: record.predictedScoreline || null,
    content: record.content || null,
    savedAt: nowIso,
  };
  const out = { ...record, morning };
  const issues = []; // 作り直せなかった部分の痕跡(黙って続行しない。record.promoted.issues に残す)
  out.predictedWinner = bl.predictedWinner;
  let finalProbs = { homeWin: r4(probs.home), draw: r4(probs.draw), awayWin: r4(probs.away), source: "prekick_blend" };
  delete out.rawFinalProbs;
  delete out.probCalibration;
  // 確率の較正(採用済みのときだけ。朝の学習と同じ扱い: 生の値を rawFinalProbs に残す)。直前版は市場オッズを使っているのでレジームは "odds"
  if (c.calibrationModel) {
    try {
      const ap = probCalibration.applyCalibration({ home: finalProbs.homeWin, draw: finalProbs.draw, away: finalProbs.awayWin }, c.calibrationModel, "odds");
      if (ap && ap.applied) {
        out.rawFinalProbs = { ...finalProbs };
        finalProbs = { homeWin: r4(ap.probs.home), draw: r4(ap.probs.draw), awayWin: r4(ap.probs.away), source: finalProbs.source };
        out.probCalibration = { applied: true, regime: "odds", T: ap.T, fittedAt: c.calibrationModel.fittedAt || null };
      }
    } catch (e) { issues.push("calibration_failed"); } // 較正できなければ生の値のまま(下の finalProbs)。予想そのものは作れている
  }
  out.finalProbs = finalProbs;
  const marketPct = Number.isFinite(bl.marketPct) ? bl.marketPct : Math.round(w * 100);
  const aiPct = Number.isFinite(bl.aiPct) ? bl.aiPct : Math.round((1 - w) * 100);
  out.blendUsed = { w, marketPct, aiPct, noteJa: `この予想は市場${marketPct}%+AI${aiPct}%の合成で判定しています(比率は実測で学習)。` };
  // 予想スコアは、予想した勝敗と合うスコアの中の最頻値(朝の学習と同じ決め方)
  // v105 E: 直前版の期待得点を確定スタメンで計算し直していれば、予想スコア・試合内容もその期待得点から作る
  const pkLam = (pk.xi && pk.xi.lambdas && Number.isFinite(pk.xi.lambdas.home) && Number.isFinite(pk.xi.lambdas.away)) ? pk.xi.lambdas : { home: record.homeLambda, away: record.awayLambda };
  out.predictedScoreline = mostLikelyScoreline(pkLam.home, pkLam.away, 6, undefined, out.predictedWinner);
  if (record.content) {
    try {
      // v107: 朝の予想と同じ材料(総得点のモデル・その試合の特徴量・総得点のオッズ)を渡す。表示が「総得点の見込みを合わせた分布」
      //   (または市場の総得点から逆算した分布)になる試合では、予想スコアも、その分布の中で直前版の勝敗と合うスコアの最頻値にする
      const rebuilt = matchContent.buildMatchContent({
        homeLambda: pkLam.home, awayLambda: pkLam.away, finalProbs, rho, model: c.contentModel || null,
        goals: c.goalsModel || null, features: record.features, supplied: record.supplied, leagueId: record.leagueId,
        marketTotals: record.oddsTotals || null, predictedWinner: out.predictedWinner,
      });
      if (rebuilt) { out.content = rebuilt; if (rebuilt.psl) out.predictedScoreline = rebuilt.psl; }
    } catch (e) { issues.push("content_rebuild_failed"); } // 作り直せなければ朝の見立てのまま
  }
  // 自信ランクを、直前版の自信で付け直す(ランク別の成績は、付け直したランクで採点される)
  try {
    const st = confidenceTiers.stampFor(out, c.tierModel || null, c.calibrationMap || null);
    out.tier = st ? { ...st, restamped: true } : (record.tier || null);
  } catch (e) { out.tier = record.tier || null; issues.push("tier_restamp_failed"); }
  out.promoted = {
    at: nowIso,
    changedPick: !!morning.predictedWinner && bl.predictedWinner !== morning.predictedWinner,
    confirmed: pk.confirmed === true,
    count: ((record.promoted && Number.isFinite(record.promoted.count)) ? record.promoted.count : 0) + 1,
    ...(issues.length ? { issues } : {}),
  };
  out.preKick = { ...pk, noteJa: pk.confirmed === true ? PROMOTED_NOTE_JA : PROMOTED_NOTE_ODDS_ONLY_JA };
  return out;
}

/**
 * v103 ★6: 差し替えの関門(毎晩・純関数)。直近30日に答え合わせした記録のうち、朝版と直前版の両方を採点できたものを束ねる。
 *   始める条件: n≥200・Brier の差(朝 − 直前)が偶然でない(z≥1.64)・的中が朝版より多い
 *   続ける条件: n≥200・Brier の差がプラス・的中率の差が −0.5pt 以内
 *   (始めるには確かな差が要る。続けるには、朝版を下回っていないことが要る。満たさなくなれば止める)
 * @param {Array} records 答え合わせ済みの記録(marketScores.lineupCompare があるものだけ使う)
 * @param {{nowMs:number, prev?:object, windowDays?, minN?, minZ?, keepAccTolPt?}} opts prev = 前の晩の状態(learn:prekick:gate)
 */
function evaluatePromotionGate(records, opts) {
  const o = { ...GATE_DEFAULTS, ...(opts || {}) };
  const nowMs = Number.isFinite(o.nowMs) ? o.nowMs : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const disabled = String(process.env.PREKICK_PROMOTION || "1") === "0";
  const prevOn = !!(o.prev && o.prev.on === true) && !disabled;
  const since = nowMs - o.windowDays * 86400000;
  const diffs = [];
  let n = 0, morningHits = 0, preKickHits = 0, changed = 0, changedPreKickHits = 0, changedMorningHits = 0, promotedN = 0;
  for (const r of records || []) {
    const lc = r && r.marketScores && r.marketScores.lineupCompare;
    if (!lc || !Number.isFinite(lc.morningBrier) || !Number.isFinite(lc.preKickBrier)) continue;
    if (typeof lc.morningHit !== "boolean" || typeof lc.preKickHit !== "boolean") continue;
    const t = r.resolvedAt ? Date.parse(r.resolvedAt) : NaN;
    if (!Number.isFinite(t) || t < since) continue;
    n++;
    diffs.push(lc.morningBrier - lc.preKickBrier); // プラス = 直前版のほうが良い
    if (lc.morningHit) morningHits++;
    if (lc.preKickHit) preKickHits++;
    if (lc.changed) { changed++; if (lc.preKickHit) changedPreKickHits++; if (lc.morningHit) changedMorningHits++; }
    if (lc.promoted) promotedN++;
  }
  const st = pairedStats(diffs);
  const gain = st.gain, z = st.z;
  const accDelta = n ? ((preKickHits - morningHits) / n) * 100 : null;
  const enough = n >= o.minN;
  const startOk = enough && gain !== null && gain > 0 && z !== null && z >= o.minZ && preKickHits > morningHits;
  const keepOk = enough && gain !== null && gain > 0 && accDelta !== null && accDelta >= -o.keepAccTolPt - 1e-9;
  const on = disabled ? false : (prevOn ? keepOk : startOk);
  const decision = on ? (prevOn ? "continue" : "start") : (prevOn ? "stop" : "stay_off");
  const pct = (h) => (n ? Math.round((h / n) * 1000) / 10 : null);
  const r2 = (v) => Math.round(v * 100) / 100;
  const r1 = (v) => Math.round(v * 10) / 10;
  const gTxt = gain === null ? "測定不可" : String(r4(gain));
  const zTxt = z === null ? "測定不可" : (Number.isFinite(z) ? String(r2(z)) : (z > 0 ? "∞" : "−∞"));
  const aTxt = accDelta === null ? "測定不可" : `${accDelta >= 0 ? "+" : ""}${r1(accDelta)}`;
  const mP = pct(morningHits), pP = pct(preKickHits);
  let reasonJa;
  if (disabled) reasonJa = "直前版への差し替えは、設定(PREKICK_PROMOTION=0)で止めてあります。公式の予想は朝のままです。";
  else if (!enough) reasonJa = prevOn
    ? `朝の予想と直前版の両方を採点できた試合が直近${o.windowDays}日で${n}件になり、判断に必要な${o.minN}件を下回ったため、キックオフ前の更新をやめて、公式の予想を朝のままに戻します。`
    : `朝の予想と直前版の両方を採点できた試合が直近${o.windowDays}日で${n}件で、判断に必要な${o.minN}件に達していないため、公式の予想は朝のままにしています。`;
  else if (decision === "start") reasonJa = `直近${o.windowDays}日の${n}試合で、直前版は Brier が平均${gTxt}良く(z=${zTxt})、的中率も朝の予想より高かった(${pP}%・朝は${mP}%)ため、キックオフ前に公式の予想を直前版に更新します。`;
  else if (decision === "continue") reasonJa = `直近${o.windowDays}日の${n}試合で、直前版は Brier が平均${gTxt}良く、的中率の差は${aTxt}ptでした。キックオフ前に公式の予想を直前版に更新する扱いを続けます。`;
  else if (decision === "stop") reasonJa = `直近${o.windowDays}日の${n}試合で、直前版の Brier の差は${gTxt}・的中率の差は${aTxt}ptになり、続ける条件(Brier が良い・的中率が −${o.keepAccTolPt}pt 以内)を満たさなくなったため、公式の予想を朝のままに戻します。`;
  else if (!(gain !== null && gain > 0 && z !== null && z >= o.minZ)) reasonJa = `直近${o.windowDays}日の${n}試合で、直前版の Brier の差は${gTxt}・z=${zTxt}で、偶然と区別できる水準(${o.minZ}以上)に達していないため、公式の予想は朝のままにしています。`;
  else reasonJa = `直近${o.windowDays}日の${n}試合で、直前版は Brier では良かったものの(z=${zTxt})、的中率が朝の予想を上回らなかった(${pP}%・朝は${mP}%)ため、公式の予想は朝のままにしています。`;
  return {
    v: 1, on, decision,
    since: on ? ((prevOn && o.prev && o.prev.since) ? o.prev.since : nowIso) : null,
    evaluatedAt: nowIso,
    windowDays: o.windowDays, n, minN: o.minN, minZ: o.minZ, keepAccTolPt: o.keepAccTolPt,
    brierGain: gain === null ? null : Math.round(gain * 100000) / 100000,
    se: st.se === null ? null : Math.round(st.se * 100000) / 100000,
    z: z === null ? null : (Number.isFinite(z) ? r2(z) : (z > 0 ? "Infinity" : "-Infinity")),
    morningHitRatePct: mP, preKickHitRatePct: pP,
    accDeltaPt: accDelta === null ? null : r1(accDelta),
    changed, changedPreKickHits, changedMorningHits, promotedN,
    reasonJa,
  };
}

module.exports = {
  WINDOW_MIN_MS, WINDOW_MAX_MS, MAX_TRIES, MAX_PER_TICK, SCORE_KEY,
  findCandidates, extractLineups, buildPreKick, scoreResolvedPreKick, preKickXiOf, // v105
  // v103 ★6
  GATE_KEY, GATE_DEFAULTS, PROMOTED_NOTE_JA, PROMOTED_NOTE_ODDS_ONLY_JA, morningViewOf, blendedProbsOf, applyPromotion, evaluatePromotionGate,
};
