/**
 * server/learning/predictionModel.js
 * ------------------------------------------------
 * Prediction Engineの「v2」モデル。既存の server/learning/dailyJob.js の
 * predictOutcome/computeFormScore/backtestAccuracy(v1)は一切変更していない
 * (既存のテスト・既存の挙動を壊さないため)。このファイルはそれを置き換える
 * のではなく、特徴量を増やした上位互換のモデルを「追加」するもの。
 *
 * 設計上の安全策: 新しく追加した特徴量の重み(sensitivity系)は既定で全て0。
 * つまり「まだ何も学習していない」状態では、v2モデルはv1モデルと完全に
 * 同じ予測を返す(homeBase/awayBase/sensitivityの3つだけがフォームスコアに
 * 効き、他の特徴量は無視される)。実際にデータが溜まって重みが学習された
 * 場合にのみ、新しい特徴量が予測に影響し始める。
 *
 * 「重要度を学習する」の実装方法: 各特徴量の予測結果への的中率貢献を、
 * 実際に解決した自社予測の記録(learn:ownpred:recent)に対する負の対数尤度
 * (Poisson分布による勝敗確率のモデルに基づく)を損失関数とした、数値微分に
 * よる勾配降下法で最適化する。npm等の機械学習ライブラリは一切使わず、
 * 素のJavaScriptで実装している(zero-dependency方針を維持)。学習結果は
 * 必ずバックテスト(backtestAccuracyV2)で「今より的中率が上回る場合のみ」
 * 採用するゲートを通す(dailyJob.js側で既存のグリッドサーチと同じ安全策を適用)。
 */

// v106.1: 重い計算の合間に画面への返事をはさむ道具(計算の中身は変えない。learning/breath.js)
const breath = require("./breath");

// v63: 1チームの1試合期待得点として現実的な範囲。プロサッカーでこの外側の値が
//   起こることは事実上なく、外れた値は「モデルが表現できる範囲の外」を意味する。
const LAMBDA_MIN = 0.2;
const LAMBDA_MAX = 4.0;
const EXTENDED_DEFAULT_WEIGHTS = {
  homeBase: 1.35,
  awayBase: 1.15,
  sensitivity: 0.18, // フォーム差(v1から引き継ぎ)
  goalRateSensitivity: 0, // 得点力・失点率の差
  injurySensitivity: 0, // 負傷者数の差
  standingsSensitivity: 0, // 順位・勝点の差
  headToHeadSensitivity: 0, // 直接対戦成績の差
  fatigueSensitivity: 0, // 過密日程(疲労)の差
  // ---- 2026年8月・優先順位②(Proプラン移行に伴う特徴量の拡張) ----
  // 既存の重みと同じく、既定値は全て0。つまり追加した瞬間は予測結果が
  // 一切変わらず(＝既存の挙動を壊さず)、実データで学習して初めて効き始める。
  venueSensitivity: 0, // ホームでのホーム成績 と アウェイでのアウェイ成績 の差
  suspensionSensitivity: 0, // 出場停止者数の差(怪我とは分けて評価する)
  xgSensitivity: 0, // xG(期待得点)- xGA(期待失点)の差
  topScorerSensitivity: 0, // 各チームの得点ランキング上位選手の得点数の差
  // ---- λの独立化(2026年8月) ----
  // これらは「試合の総得点」を動かす。初期値0=旧モデルと完全に同一。
  attackSumSensitivity: 0,    // 両チームの得点力の合計
  concededSumSensitivity: 0,  // 両チームの失点しやすさの合計
  fatigueSumSensitivity: 0,   // 両チームの過密日程の合計(疲れた試合は点が減るか)
  xgSumSensitivity: 0,        // 両チームのxG収支の合計
  // ---- チームの地力レーティング(2026年8月18日・v50) ----
  // teamRatings.jsが過去試合から学習した攻撃力・守備力に基づく期待得点
  // (λ̂H・λ̂A)の差と和。既定値0 = レーティングが無い試合・学習前は影響しない。
  ratingSensitivity: 0,     // 地力の差(どちらが強いか)
  ratingSumSensitivity: 0,  // 地力ベースの点の入りやすさ(総得点)
  // ---- クラブElo(2026年8月19日・v57) ----
  // clubelo.com(無料の独立系Eloレーティング)の差。自前のDixon-Coles地力とは
  // 独立な「第二の意見」。既定値0 = 取得前・未学習では予測に一切影響しない。
  clubEloSensitivity: 0,
  // ---- 主力選手の評価(2026年11月5日・v98「選手の質」) ----
  // 毎晩の収集で貯めた選手の実測(API-Footballのシーズン平均評価点)から、
  // 出場時間上位14人の平均評価点の差を特徴量にする。既定値0 = 採用前は予測に
  // 一切影響しない。毎日の重み学習(ホールドアウト検証つき)が改善を実測した
  // ときだけ重みが付く(人手では決めない)。
  squadRatingSensitivity: 0,
  // ---- v105(2026年12月・利用者の決定 11/12「E〜I は v103 の実装後に」・11/14「L と N も一緒に」) ----
  // どれも既定値 0 = 関門(過去試合の交差検証・自社の記録の確認・挑戦者)で改善が確かめられて重みが付くまで、予想は1ビットも変わらない。
  ownEloSensitivity: 0,      // G: 自前Elo(学習の材料の過去試合から毎晩計算)の差
  restSensitivity: 0,        // F: 休養日数の差
  euroLoadSensitivity: 0,    // F: 欧州カップ戦(4日以内)の疲れ
  stakesSensitivity: 0,      // F: 終盤の優勝・下位争いに関わっているか
  managerNewSensitivity: 0,  // F: 監督が代わった直後(就任から60日以内)か
  xiRatingSensitivity: 0,    // E: 先発11人の評価点(朝は予想スタメン、直前は確定スタメン)
  derbySumSensitivity: 0,    // F: ダービー・伝統の一戦(和の特徴量 = 総得点の見込みを動かす)
  // ---- 市場オッズ(2026年8月18日・v47「予測モデルの根本強化」) ----
  // ブックメーカーのオッズから計算した「市場が見るホーム優位度」。
  // ブックメーカーの的中率(実測53〜55%)は現状の自前モデルより高いため、
  // これを1つの特徴量として学習させる(丸写しではなく、重みは実データで学習)。
  // 既定値0 = オッズを取れない試合・学習前は一切影響しない(劣化禁止)。
  marketSensitivity: 0, // 市場オッズが示すホーム優位度(取得できなければ0)
  // ---- Dixon-Coles の低スコア補正(2026年8月) ----
  // 0-0 / 1-0 / 0-1 / 1-1 は、独立ポアソンが仮定するより実際には
  // 起こりやすい/にくい(得点が互いに独立ではない)。ρで補正する。
  // **初期値0のときτ関数は恒等的に1**になり、素のポアソンと完全に一致する。
  rho: 0,
  // ---- 市場ブレンド(2026年8月18日・v50) ----
  // 最終確率 = (1−w)×自前モデル + w×市場(オッズの含意確率)。λモデルの外側の
  // 確率レイヤーで適用する。0 = 従来どおり自前モデルのみ(既定)。
  // 学習はfitMarketBlend(オッズ付きの答え合わせ済み記録・ホールドアウト関門つき)。
  marketBlend: 0,
  version: 0,
  updatedAt: null,
};

// ---- 2026年8月・共同開発者レビューを受けた構造改修(λの独立化) ----
//   旧モデルは単一スカラー score を λH に足し λA から引くだけだったため、
//     λH + λA = homeBase + awayBase = 2.50(定数)
//   となり、**予想総得点があらゆる試合で2.50に固定**されていた。
//   実測でも「互角」でも「わずかにホーム有利」でも合計2.50。
//   その結果、
//     ・スコア予想の精度に構造的な上限
//     ・Over/Under、BTTS(両チーム得点)が原理的に表現不能
//     ・引き分け確率はロースコアほど上がるのに、それを表現できない
//   という問題があった。
//   そこで「差(どちらが強いか)」と「和(どれだけ点が入る試合か)」を
//   分離し、λH と λA が独立に動けるようにする。
//   **Sum系の重みはすべて初期値0**なので、追加した時点では旧モデルと
//   完全に同一の出力になる(最終方針①「劣化禁止」の実装)。
const FEATURE_SUM_WEIGHT_MAP = {
  ratingLambdaSum: "ratingSumSensitivity",
  attackSum: "attackSumSensitivity",
  concededSum: "concededSumSensitivity",
  fatigueSum: "fatigueSumSensitivity",
  xgSum: "xgSumSensitivity",
  derbySum: "derbySumSensitivity", // v105 F: ダービー・伝統の一戦(1/0)
};

// 和の特徴量は「リーグ平均からのズレ」に直す。生の値のままだと
// homeBase/awayBase と役割が重なり、学習の収束が遅くなるため。
const SUM_CENTERS = {
  ratingLambdaSum: 2.6, // レーティング由来の期待総得点の平均目安(teamRatings.jsと揃える)
  attackSum: 2.8,    // 1チームあたり平均約1.4得点 × 2
  concededSum: 2.8,  // 同上(失点側)
  fatigueSum: 2.0,   // 直近7日の試合数の合計の目安
  xgSum: 0,          // xgNetは元々0中心
  derbySum: 0,       // v105: 1/0 の印(中心 0)
};

const FEATURE_WEIGHT_MAP = {
  formDiff: "sensitivity",
  goalRateDiff: "goalRateSensitivity",
  injuryDiff: "injurySensitivity",
  standingsDiff: "standingsSensitivity",
  headToHeadDiff: "headToHeadSensitivity",
  fatigueDiff: "fatigueSensitivity",
  venueDiff: "venueSensitivity",
  suspensionDiff: "suspensionSensitivity",
  xgDiff: "xgSensitivity",
  topScorerDiff: "topScorerSensitivity",
  marketEdge: "marketSensitivity",
  ratingLambdaDiff: "ratingSensitivity",
  clubEloDiff: "clubEloSensitivity", // v57: クラブElo(外部レーティング)の差
  squadRatingDiff: "squadRatingSensitivity", // v98: 主力選手の平均評価点(実測)の差
  // ---- v105 ----
  ownEloDiff: "ownEloSensitivity",         // G: 自前Elo の差
  restDiff: "restSensitivity",             // F: 休養日数の差
  euroLoadDiff: "euroLoadSensitivity",     // F: 欧州カップ戦の疲れ
  stakesDiff: "stakesSensitivity",         // F: 終盤の優勝・下位争い
  managerNewDiff: "managerNewSensitivity", // F: 監督が代わった直後
  xiRatingDiff: "xiRatingSensitivity",     // E: 先発11人の評価点
};
// v105: 新しい特徴量(まだ重みの付いていないあいだは「データが足りなかった」「軽視した」の外れ理由に数えない。下の説明を参照)
const V105_FEATURE_KEYS = Object.freeze(["ownEloDiff", "restDiff", "euroLoadDiff", "stakesDiff", "managerNewDiff", "xiRatingDiff"]);

const FEATURE_LABELS_JA = {
  formDiff: "直近フォーム",
  goalRateDiff: "得点力・失点率",
  injuryDiff: "怪我人",
  standingsDiff: "順位・勝点",
  headToHeadDiff: "過去対戦成績",
  fatigueDiff: "過密日程(疲労)",
  venueDiff: "ホーム/アウェイ別の成績",
  suspensionDiff: "出場停止",
  xgDiff: "xG(期待得点)の質",
  topScorerDiff: "エースの得点力",
  marketEdge: "市場オッズ(ブックメーカーの評価)",
  ratingLambdaDiff: "チームの地力(長期レーティング)",
  clubEloDiff: "クラブElo(独立の外部レーティング)",
  squadRatingDiff: "主力選手の評価点(今季の実測平均)", // v98
  ownEloDiff: "地力(自前Elo)", // v105 G
  restDiff: "休養日数", // v105 F(文のひな形が「◯◯の差」と足すので、名前に「差」を入れない)
  euroLoadDiff: "欧州カップ戦の疲れ", // v105 F
  stakesDiff: "終盤の優勝・下位争い", // v105 F
  managerNewDiff: "監督交代の直後", // v105 F
  xiRatingDiff: "先発11人の評価点", // v105 E
};

/**
 * @param {object} homeCtx - { formScore, avgGoalsFor, avgGoalsAgainst, injuryCount, pointsPerGame, matchesLast7Days }
 * @param {object} awayCtx - 同上(アウェイ側)
 * @param {object} h2h - computeHeadToHeadFeatureの戻り値
 */
// 2026年8月・第5次監査で発見した最重要欠陥の修正。
//
// これまで goalRateDiff / injuryDiff / standingsDiff / fatigueDiff / formDiff /
// headToHeadDiff / suspensionDiff は、片側ずつ `?? 0` を使っていた。すると
// 「片方のチームだけAPI取得に失敗した」場合に、失敗した側が0として扱われ、
// **取れなかっただけなのに「相手が圧倒的に有利」という嘘の差**が
// 予測モデルへ入っていた。
//
// 例) ホームの/injuriesが成功して「4人負傷」、アウェイが予算切れで失敗
//     → injuryDiff = 0 - 4 = -4 → 「アウェイの方が4人ぶん有利」と誤解する。
//     実際には「アウェイの負傷者数は不明」でしかない。
//     順位(standingsDiff)ではこれがさらに悪質で、リーグIDを特定できなかった
//     チームは「1試合あたり0勝点」扱いになり、相手に最大級の下駄を履かせていた。
//     しかも画面には「順位データは考慮されていません」と表示していたため、
//     **利用者への説明そのものが事実と違っていた**。
//
// featureEngine.js の設計方針(値が取れなければnullのままにする。0にしない)を
// 予測モデル側でも必ず守る。**両側が揃っているときだけ差を計算し、片側でも
// 欠けていれば0**にする。ここでの0は「差が無い」ではなく「この特徴量は今回
// 使わない」という意味になる(重みを掛けても寄与0、星も0になるため)。
function diffOrZero(a, b) {
  return (a ?? null) !== null && (b ?? null) !== null ? a - b : 0;
}

/**
 * 各特徴量について「実データが両側そろっていたか」を返す。
 * ご指示⑥「途中で0/null/undefinedになっていないことをログ付きで確認」の証拠、
 * および利用者向けの「このデータは取れなかったので考慮していません」という
 * 正直な注記(dataNotes)を出すために使う。
 */
function computeFeatureAvailability(homeCtx, awayCtx, h2h, market) {
  const h = homeCtx || {};
  const a = awayCtx || {};
  const both = (x, y) => (x ?? null) !== null && (y ?? null) !== null;
  const hGoalOk = both(h.avgGoalsFor, h.avgGoalsAgainst);
  const aGoalOk = both(a.avgGoalsFor, a.avgGoalsAgainst);
  return {
    formDiff: both(h.formScore, a.formScore),
    goalRateDiff: hGoalOk && aGoalOk,
    injuryDiff: both(h.injuryCount, a.injuryCount),
    standingsDiff: both(h.pointsPerGame, a.pointsPerGame),
    headToHeadDiff: !!(h2h && both(h2h.homeSideWins, h2h.awaySideWins)),
    fatigueDiff: both(h.matchesLast7Days, a.matchesLast7Days),
    venueDiff: both(h.homeVenueWinRate, a.awayVenueWinRate),
    suspensionDiff: both(h.suspensionCount, a.suspensionCount),
    xgDiff: both(h.xgNet, a.xgNet),
    topScorerDiff: both(h.topScorerGoals, a.topScorerGoals),
    // 市場オッズはチームではなく試合に紐づくため、第4引数で受け取る。
    marketEdge: !!(market && Number.isFinite(market.homePct) && Number.isFinite(market.awayPct)),
    ratingLambdaDiff: both(h.ratingExpGoals, a.ratingExpGoals),
    clubEloDiff: both(h.clubElo, a.clubElo),
    squadRatingDiff: both(h.squadRating, a.squadRating), // v98
    // v105
    ownEloDiff: both(h.ownElo, a.ownElo),
    restDiff: both(h.restDays, a.restDays),
    euroLoadDiff: both(h.euroLoad, a.euroLoad),
    stakesDiff: both(h.stakes, a.stakes),
    managerNewDiff: both(h.managerNew, a.managerNew),
    xiRatingDiff: both(h.xiRating, a.xiRating),
  };
}

// v98: 特徴量の可否(computeFeatureAvailability)から「使えなかった特徴量」の一覧を作る。
//   予想レコードに missingFeatures として残し、外れ理由(data_missing)・翌日の優先取得・
//   画面の「未取得: …」表示に使う。市場オッズ(marketEdge)は試合単位の外部データなので含める。
// ---- v105.1: 「データが足りなかった」の数え方の直し ----
//   これまで、外れた試合のほぼ全部に「予想時にデータが足りなかった」が付いていた(本番の実測: 12/14 は外れた34試合の34試合)。原因は2つ:
//     ・クラブElo … 提供元(clubelo.com)が 2026-08-30 から止まっていて、全試合で「取れなかった」に数えていた。
//                   止まっていなくても、提供元の表に載っていないクラブ(欧州以外など)は、取り直しても埋まらない。
//     ・エースの得点力 … リーグの得点ランキング上位の一覧に、そのチームの選手が1人もいないだけ(取得の失敗ではない)でも数えていた。
//   どちらも「翌日の収集で優先的に取りに行く」対象にならない(取りに行っても埋まらない)ので、「データ不足」から外す。
//   予想カードの「未取得のため考慮していないデータ」(supplied から作る)は、これまでどおり正直に出す。
const NOT_FETCHABLE_KEYS = Object.freeze(["clubEloDiff"]);
// v105.1 より前の記録の「データ不足」で、これだけが理由なら集計に数えないもの(当時は上の2つを区別できなかった)
const LEGACY_UNCOUNTED_MISSING_KEYS = Object.freeze(["clubEloDiff", "topScorerDiff"]);

/**
 * @param {object} supplied - computeFeatureAvailability の結果
 * @param {string[]} [notApplicable] - この試合では「取得の失敗ではない」と分かっている特徴量(例: 得点ランキングに該当の選手がいない)
 */
function missingFeaturesOf(supplied, notApplicable) {
  if (!supplied || typeof supplied !== "object") return [];
  const na = Array.isArray(notApplicable) ? notApplicable : [];
  // v105: 新しい特徴量(自前Elo・試合の事情・スタメンの強さ)は、チームのデータを取り直しても埋まらない
  //   (学習の材料に無いチーム・終盤でない試合・選手の記録の無いチームなど)。「未取得」「データが足りなかった」に数えない。
  return Object.keys(FEATURE_WEIGHT_MAP).filter((k) => supplied[k] === false
    && !V105_FEATURE_KEYS.includes(k) && !NOT_FETCHABLE_KEYS.includes(k) && !na.includes(k));
}

/**
 * 記録の「取りに行けば埋まるはずだった、欠けていたデータ」(外れた理由の「データ不足」・翌日の優先取得・学習計画が使う)。
 *   v105.1 以降の記録(notApplicable の欄がある)は、予想時に分けて記録してある。
 *   それより前の記録は、得点ランキングの「該当なし」と「取得の失敗」を区別できないので、エースの得点力は数えない。
 */
function fetchableMissingOf(record, list) {
  const src = Array.isArray(list) ? list : (record && Array.isArray(record.missingFeatures) ? record.missingFeatures : []);
  const na = record && Array.isArray(record.notApplicable) ? record.notApplicable : null;
  return src.filter((k) => FEATURE_LABELS_JA[k] && !NOT_FETCHABLE_KEYS.includes(k)
    && (na ? !na.includes(k) : !LEGACY_UNCOUNTED_MISSING_KEYS.includes(k)));
}

/**
 * 外れた理由を、集計(よく外す理由の順位)に数えるか。
 *   v105.1 より前に付けた「データ不足」は、止まっている提供元(クラブElo)・得点ランキングに該当なし、だけが理由のものを含む → それは数えない。
 */
function isCountableFailureReason(reason) {
  if (!reason) return false;
  if (reason.id !== "data_missing") return true;
  if (Number(reason.basis) >= 2) return true;
  const mf = Array.isArray(reason.missingFeatures) ? reason.missingFeatures : null;
  if (!mf) return true; // 内訳を持たない形は、そのまま数える(判断できないものを勝手に消さない)
  return mf.some((k) => !LEGACY_UNCOUNTED_MISSING_KEYS.includes(k));
}
/** 外れた理由の一覧から、集計・表示に使うものだけを残す(一覧でなければ空) */
function countableFailureReasons(list) {
  return (Array.isArray(list) ? list : []).filter(isCountableFailureReason);
}

function computeMatchFeatures(homeCtx, awayCtx, h2h, market) {
  const h = homeCtx || {};
  const a = awayCtx || {};
  const bothOk = (x, y) => (x ?? null) !== null && (y ?? null) !== null;
  // 得点力は「得点平均 - 失点平均」。片方でも欠けていればそのチームの値は不明。
  const hGoalNet = bothOk(h.avgGoalsFor, h.avgGoalsAgainst) ? h.avgGoalsFor - h.avgGoalsAgainst : null;
  const aGoalNet = bothOk(a.avgGoalsFor, a.avgGoalsAgainst) ? a.avgGoalsFor - a.avgGoalsAgainst : null;
  return {
    formDiff: diffOrZero(h.formScore, a.formScore),
    goalRateDiff: diffOrZero(hGoalNet, aGoalNet),
    // 相手の負傷者が多いほど自チームに有利、なので符号は「相手 - 自分」。
    injuryDiff: diffOrZero(a.injuryCount, h.injuryCount),
    standingsDiff: diffOrZero(h.pointsPerGame, a.pointsPerGame),
    headToHeadDiff: h2h ? diffOrZero(h2h.homeSideWins, h2h.awaySideWins) : 0,
    fatigueDiff: diffOrZero(a.matchesLast7Days, h.matchesLast7Days),
    // ---- 2026年8月・優先順位②で追加した特徴量 ----
    // どれも「値が取れなければ0(＝予測に影響しない)」とする。存在しない
    // データを推測で埋めない(このプロジェクトの一貫した方針)。
    //
    // venueDiff: 「ホームチームがホームでどれだけ勝てているか」と
    //   「アウェイチームがアウェイでどれだけ勝てているか」の差。
    //   既存のformDiffは会場を区別しない全体の調子なので、別の情報になる。
    venueDiff: diffOrZero(h.homeVenueWinRate, a.awayVenueWinRate),
    // suspensionDiff: 出場停止は「確実に出られない」ため、出場が不確実な
    //   負傷者(injuryDiff)とは分けて学習させる。符号は相手 - 自分。
    //   第5次監査の修正: 以前は `?? 0` だったため、/injuries の取得に失敗した
    //   側が「出場停止0人」と断定され、勝敗予想そのものが反転していた。
    suspensionDiff: diffOrZero(a.suspensionCount, h.suspensionCount),
    // xgDiff: xG(期待得点) - xGA(期待失点) の差。実際の得点(goalRateDiff)は
    //   運に左右されるが、xGは「チャンスの質」を表すため、実力の指標として
    //   より安定するとされる。取得できないリーグでは0のままになる。
    xgDiff: diffOrZero(h.xgNet, a.xgNet),
    // topScorerDiff: 各チームのリーグ得点ランキング上位選手の得点数の差。
    //   「エースがいるか」を数値化する(架空のキーマン診断はしない)。
    topScorerDiff: diffOrZero(h.topScorerGoals, a.topScorerGoals),
    // marketEdge: 市場オッズの含意確率(オーバーラウンド除去済み%)の
    //   「ホーム − アウェイ」を-1〜+1へ正規化した値。2026年8月18日・v47。
    //   オッズが取れない試合は0(=影響しない)。推測で埋めない。
    marketEdge: market && Number.isFinite(market.homePct) && Number.isFinite(market.awayPct)
      ? (market.homePct - market.awayPct) / 100
      : 0,
    // ratingLambdaDiff/Sum: チームの地力レーティング(v50)。teamRatings.jsが
    //   過去試合から学習した期待得点(ctx.ratingExpGoals)の差と和。
    //   どちらかのレーティングが無ければ0(=影響しない。推測で埋めない)。
    ratingLambdaDiff: diffOrZero(h.ratingExpGoals, a.ratingExpGoals),
    ratingLambdaSum: sumOrZero(h.ratingExpGoals, a.ratingExpGoals, SUM_CENTERS.ratingLambdaSum),
    // clubEloDiff: clubelo.com のEloの差を約±1.5に正規化(Elo400差 = 1.0)。
    //   どちらかのEloが無ければ0(=影響しない。推測で埋めない)。v57。
    clubEloDiff: (Number.isFinite(h.clubElo) && Number.isFinite(a.clubElo))
      ? Math.max(-1.5, Math.min(1.5, (h.clubElo - a.clubElo) / 400))
      : 0,
    // squadRatingDiff: 主力選手(出場時間上位14人)の今季平均評価点の差(v98)。
    //   評価点は 6.0〜8.0 付近に集まるため差は概ね ±0.6。どちらかに実測が無ければ0(推測で埋めない)。
    squadRatingDiff: (Number.isFinite(h.squadRating) && Number.isFinite(a.squadRating))
      ? Math.max(-1.5, Math.min(1.5, h.squadRating - a.squadRating))
      : 0,
    // ---- v105(2026年12月) ----
    // ownEloDiff: 自前Elo(学習の材料の過去試合から計算)の差。clubEloDiff と同じく Elo 400 の差 = 1.0、±1.5 に収める。
    ownEloDiff: (Number.isFinite(h.ownElo) && Number.isFinite(a.ownElo))
      ? Math.max(-1.5, Math.min(1.5, (h.ownElo - a.ownElo) / 400))
      : 0,
    // restDiff: 休養日数の差(ホーム − アウェイ。7日 = 1.0、±1 に収める)。どちらかが分からなければ 0
    restDiff: (Number.isFinite(h.restDays) && Number.isFinite(a.restDays))
      ? Math.round(Math.max(-1, Math.min(1, (h.restDays - a.restDays) / 7)) * 1000) / 1000
      : 0,
    // euroLoadDiff: 4日以内に欧州カップ戦を戦ったか(1/0)の差(ホーム − アウェイ)。向きは学習で決まる
    euroLoadDiff: diffOrZero(h.euroLoad, a.euroLoad),
    // stakesDiff: 終盤に優勝・下位争いに関わっているか(1/0)の差。終盤でない試合・カップ戦は 0
    stakesDiff: diffOrZero(h.stakes, a.stakes),
    // managerNewDiff: 監督が代わって60日以内か(1/0)の差
    managerNewDiff: diffOrZero(h.managerNew, a.managerNew),
    // xiRatingDiff: 先発11人の平均評価点の差(朝は予想スタメン、直前は確定スタメン)。±1.5 に収める
    xiRatingDiff: (Number.isFinite(h.xiRating) && Number.isFinite(a.xiRating))
      ? Math.max(-1.5, Math.min(1.5, Math.round((h.xiRating - a.xiRating) * 1000) / 1000))
      : 0,
    // derbySum: ダービー・伝統の一戦(両チームの文脈に同じ印 1 が付いているときだけ 1)。和の特徴量 = 総得点の見込みを動かす
    derbySum: (h.derby === 1 && a.derby === 1) ? 1 : 0,
    // ---- 和の特徴量(λの独立化。2026年8月) ----
    // 「どちらが強いか」ではなく「どれだけ点が入る試合か」を表す。
    // 片方でも欠けていれば0(=総得点を動かさない)。推測で埋めない。
    attackSum: sumOrZero(h.avgGoalsFor, a.avgGoalsFor, SUM_CENTERS.attackSum),
    concededSum: sumOrZero(h.avgGoalsAgainst, a.avgGoalsAgainst, SUM_CENTERS.concededSum),
    fatigueSum: sumOrZero(h.matchesLast7Days, a.matchesLast7Days, SUM_CENTERS.fatigueSum),
    xgSum: sumOrZero(h.xgNet, a.xgNet, SUM_CENTERS.xgSum),
  };
}

/** 両方の値が取れている場合だけ「合計 − 中心値」を返す。片方でも欠ければ0。 */
function sumOrZero(x, y, center) {
  if ((x ?? null) === null || (y ?? null) === null) return 0;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return 0;
  return (x + y) - (center || 0);
}

// ---- v102: 学習の損失の計算だけで使う、期待得点(λ)の速い計算 ----
//   predictOutcomeV2 と同じ順番で、同じ足し算・掛け算・範囲の丸めを行う(答えは同じ)。違いは、
//   特徴量の一覧を毎回作り直さないことと、表示用の付帯情報(丸めた生値など)を作らないことだけ。
//   学習はこれを数百万回呼ぶ。返す入れ物は使い回すので、呼び出し側はすぐに値を取り出すこと。
const FEATURE_WEIGHT_ENTRIES = Object.entries(FEATURE_WEIGHT_MAP);
const FEATURE_SUM_WEIGHT_ENTRIES = Object.entries(FEATURE_SUM_WEIGHT_MAP);
const lambdaPairScratch = { homeLambda: 0, awayLambda: 0 };
function lambdaPairFast(features, weights) {
  const w = weights || EXTENDED_DEFAULT_WEIGHTS;
  const f = features || {};
  let score = 0;
  for (let i = 0; i < FEATURE_WEIGHT_ENTRIES.length; i++) {
    const e = FEATURE_WEIGHT_ENTRIES[i];
    score += (f[e[0]] || 0) * (w[e[1]] || 0);
  }
  let openness = 0;
  for (let i = 0; i < FEATURE_SUM_WEIGHT_ENTRIES.length; i++) {
    const e = FEATURE_SUM_WEIGHT_ENTRIES[i];
    openness += (f[e[0]] || 0) * (w[e[1]] || 0);
  }
  const isMult = w.modelForm === "mult";
  const hb = (w.homeBase ?? EXTENDED_DEFAULT_WEIGHTS.homeBase);
  const ab = (w.awayBase ?? EXTENDED_DEFAULT_WEIGHTS.awayBase);
  const rawHome = isMult ? hb * Math.exp(score + openness) : hb + score + openness;
  const rawAway = isMult ? ab * Math.exp(-score + openness) : ab - score + openness;
  lambdaPairScratch.homeLambda = Math.max(LAMBDA_MIN, Math.min(LAMBDA_MAX, rawHome));
  lambdaPairScratch.awayLambda = Math.max(LAMBDA_MIN, Math.min(LAMBDA_MAX, rawAway));
  return lambdaPairScratch;
}

function predictOutcomeV2(features, weights) {
  const w = weights || EXTENDED_DEFAULT_WEIGHTS;
  const f = features || {};
  // 差: どちらが強いか(λHを上げ、λAを下げる)
  let score = 0;
  for (const [fKey, wKey] of Object.entries(FEATURE_WEIGHT_MAP)) {
    score += (f[fKey] || 0) * (w[wKey] || 0);
  }
  // 和: どれだけ点が入る試合か(λHとλAを**同じ向きに**動かす)。
  // これが無いと λH+λA が定数になり、総得点を一切表現できない。
  let openness = 0;
  for (const [fKey, wKey] of Object.entries(FEATURE_SUM_WEIGHT_MAP)) {
    openness += (f[fKey] || 0) * (w[wKey] || 0);
  }
  // ---- v63「極端な確率の是正」(本番実測での欠陥への根治) ----
  //   λは特徴量の**線形和**なので、原理的に負にもなれば青天井にもなる。
  //   本番実測では λH が下限に張り付き(0.15)、λA が3を超えた結果、
  //   「アウェイ勝利93%」という現実には出ない確率が表示されていた。
  //   同じ試合をAI自身の較正(実測)にかけると46%であり、モデルの生値が
  //   壊れていることは自分の実測データからも分かっていた。
  //
  //   プロサッカーで1チームの1試合期待得点が0.2未満・4.0超になることは事実上ない。
  //   この範囲を外れた値は「モデルが表現できる範囲の外」であり、数字として
  //   意味を持たない。範囲で丸めたうえで、**丸めたという事実を必ず持ち帰る**
  //   (黙って丸めると、壊れた推定が自信満々の確率として表示され続ける)。
  const lo = LAMBDA_MIN, hi = LAMBDA_MAX;
  // ---- v66「乗法モデル」(モデル本体の構造改善①) ----
  //   加法形 λ = base + score は、特徴量の効果を「得点の絶対量」で足すため、
  //   原理的に負や青天井が起こる(v63で範囲を入れて症状は止めたが、構造は残る)。
  //   統計の標準形はポアソン回帰の対数リンク:
  //     λH = homeBase × exp(+score + openness)
  //     λA = awayBase × exp(−score + openness)
  //   ・λは常に正(構造的に壊れない)
  //   ・効果が「割合」で効く(強豪の+10%と弱小の+10%が同じ意味になる)
  //   ・score=0 なら λ=base で加法形と完全一致
  //   どちらの形を使うかは weights.modelForm("mult")で決まり、**未指定は従来の
  //   加法形のままビット同一**(劣化禁止)。乗法形は毎日の学習ゲートが
  //   ホールドアウト検証で勝ったときにだけ採用される(人手では切り替えない)。
  const isMult = w.modelForm === "mult";
  const hb = (w.homeBase ?? EXTENDED_DEFAULT_WEIGHTS.homeBase);
  const ab = (w.awayBase ?? EXTENDED_DEFAULT_WEIGHTS.awayBase);
  const rawHome = isMult ? hb * Math.exp(score + openness) : hb + score + openness;
  const rawAway = isMult ? ab * Math.exp(-score + openness) : ab - score + openness;
  const homeLambda = Math.max(lo, Math.min(hi, rawHome));
  const awayLambda = Math.max(lo, Math.min(hi, rawAway));
  const clampedHome = rawHome < lo || rawHome > hi;
  const clampedAway = rawAway < lo || rawAway > hi;
  const lambdaDiff = homeLambda - awayLambda;
  // ---- v78(2026年9月1日・利用者の承認 案1): 引き分け帯を学習パラメータへ ----
  //   従来の±0.15はハードコードで一度も学習されていなかった(サッカーは約1/4が
  //   引き分けなのに、ここだけ勘のままだった)。weights.drawBand が学習で採用
  //   されたときだけ変わり、未指定なら従来の0.15(過去の保存済み
  //   weightsSnapshotとの完全な後方互換=劣化禁止)。
  const drawBand = Number.isFinite(w.drawBand) ? w.drawBand : 0.15;
  let predictedWinner = "draw";
  if (lambdaDiff > drawBand) predictedWinner = "home";
  else if (lambdaDiff < -drawBand) predictedWinner = "away";
  return {
    homeLambda, awayLambda, predictedWinner, score,
    // v63: 推定が現実的な範囲の外へ出たか(出た試合は表示で正直に断る)
    lambdaClamped: clampedHome || clampedAway,
    lambdaRaw: { home: Math.round(rawHome * 1000) / 1000, away: Math.round(rawAway * 1000) / 1000 },
  };
}

// ---- Dixon-Coles(1997)の低スコア補正 ----
//   独立ポアソンは、実際のサッカーでは 0-0 / 1-0 / 0-1 / 1-1 の頻度を
//   系統的に外す(両チームの得点は完全には独立ではない)。
//   τ関数でその4マスだけを補正する。文献ではρ≈-0.13前後。
//   **ρ=0のときτは恒等的に1**になり、素のポアソンと完全に一致するため、
//   導入した時点では既存の挙動を1ミリも変えない(最終方針①「劣化禁止」)。
function dixonColesTau(x, y, lambda, mu, rho) {
  if (!rho) return 1; // ρ=0(既定)なら補正なし
  if (x === 0 && y === 0) return 1 - lambda * mu * rho;
  if (x === 0 && y === 1) return 1 + lambda * rho;
  if (x === 1 && y === 0) return 1 + mu * rho;
  if (x === 1 && y === 1) return 1 - rho;
  return 1;
}

function poissonPmf(k, lambda) {
  if (lambda <= 0) return k === 0 ? 1 : 0;
  let logP = -lambda + k * Math.log(lambda);
  for (let i = 2; i <= k; i++) logP -= Math.log(i);
  return Math.exp(logP);
}

// ポアソン分布に基づく、実際の点差確率分布からの勝敗確率(生の小数値)算出。
// (単純にlambdaの大小だけで「勝ち/引き分け/負け」を決めるのではなく、
// 実際に起こりうるスコアの組み合わせを網羅して確率化する、標準的な手法)。
// 丸め処理はしない(下のcomputeMatchProbabilitiesが表示用に丸める)。理由:
// 勾配降下法(fitWeightsGradientDescent)は微小な重みの変化(既定epsilon=0.001)
// による確率の微小な変化を検出する必要があり、小数点1桁への丸めを挟むと
// その変化が丸め誤差に埋もれて勾配が常に0になってしまう(実際に発生した
// バグ。テストで発見・修正済み)。
/**
 * スコア(h,a)の同時確率の格子を返す。Dixon-Colesのτ補正を掛けたうえで
 * 全体を1に正規化する(τは総和を1からわずかにずらすため)。
 * rhoを渡さなければ従来どおりの独立ポアソン。
 */
function scoreGrid(homeLambda, awayLambda, maxGoals, rho) {
  const cap = maxGoals || 8;
  const grid = [];
  let total = 0;
  for (let h = 0; h <= cap; h++) {
    grid[h] = [];
    for (let a = 0; a <= cap; a++) {
      const p = poissonPmf(h, homeLambda) * poissonPmf(a, awayLambda)
        * dixonColesTau(h, a, homeLambda, awayLambda, rho);
      const safe = p > 0 ? p : 0; // τが負を作りうる極端なρでも確率を壊さない
      grid[h][a] = safe;
      total += safe;
    }
  }
  if (total > 0) {
    for (let h = 0; h <= cap; h++) for (let a = 0; a <= cap; a++) grid[h][a] /= total;
  }
  return grid;
}

// ---- v102(2026年11月17日): 同じ答えを、少ない計算で出す ----
//   以前はここで scoreGrid を呼び、81マス(9×9)のそれぞれで poissonPmf を2回ずつ=162回計算していた。
//   重みの学習はこの関数を1回の学習で数百万回呼ぶため、過去試合の学習(④-b)の時間のほとんどがここだった
//   (本番実測 11/16: 21,824試合で391秒)。学習リーグを増やす(v102)と件数が約2倍になり、そのままでは12分を超える。
//   ポアソンの値はチームごとに 9個(0〜8点)しかないので、先に9個ずつ計算してから掛け合わせる。
//   **掛ける順番・足す順番・割る順番は scoreGrid と同じ**にしてあるので、結果は1ビットも変わらない
//   (v102_speed_identity_test.js が、以前の計算と完全に一致することを乱数で確かめる)。
const PROB_SCRATCH_MAX = 16;
const probScratchH = new Float64Array(PROB_SCRATCH_MAX + 1);
const probScratchA = new Float64Array(PROB_SCRATCH_MAX + 1);
const probScratchCells = new Float64Array((PROB_SCRATCH_MAX + 1) * (PROB_SCRATCH_MAX + 1));
function computeMatchProbabilitiesRaw(homeLambda, awayLambda, maxGoals, rho) {
  const cap = maxGoals || 8;
  // scoreGrid の繰り返しは「0 から cap 以下の整数まで」。同じ範囲を n 個(0〜n-1)として持つ
  const n = cap >= 0 ? Math.floor(cap) + 1 : 0;
  // 上限が大きい呼び出し(通常は無い)は、作業用の配列をその場で用意する
  const small = n <= PROB_SCRATCH_MAX + 1;
  const ph = small ? probScratchH : new Float64Array(n);
  const pa = small ? probScratchA : new Float64Array(n);
  const cells = small ? probScratchCells : new Float64Array(n * n);
  for (let k = 0; k < n; k++) { ph[k] = poissonPmf(k, homeLambda); pa[k] = poissonPmf(k, awayLambda); }
  let gridTotal = 0;
  for (let h = 0; h < n; h++) {
    for (let a = 0; a < n; a++) {
      // ρ=0 のとき τ は 1(掛けても値は変わらない)なので、呼び出しごと省く
      const p = rho ? ph[h] * pa[a] * dixonColesTau(h, a, homeLambda, awayLambda, rho) : ph[h] * pa[a];
      const safe = p > 0 ? p : 0; // τが負を作りうる極端なρでも確率を壊さない(scoreGrid と同じ)
      cells[h * n + a] = safe;
      gridTotal += safe;
    }
  }
  let pHome = 0;
  let pDraw = 0;
  let pAway = 0;
  for (let h = 0; h < n; h++) {
    for (let a = 0; a < n; a++) {
      const p = gridTotal > 0 ? cells[h * n + a] / gridTotal : cells[h * n + a];
      if (h > a) pHome += p;
      else if (h < a) pAway += p;
      else pDraw += p;
    }
  }
  const total = pHome + pDraw + pAway || 1;
  return { homeWin: pHome / total, draw: pDraw / total, awayWin: pAway / total };
}

// 表示用(人間が読む%表記に丸めたもの)。
function computeMatchProbabilities(homeLambda, awayLambda, maxGoals, rho) {
  const raw = computeMatchProbabilitiesRaw(homeLambda, awayLambda, maxGoals, rho);
  return {
    homeWinPct: Math.round(raw.homeWin * 1000) / 10,
    drawPct: Math.round(raw.draw * 1000) / 10,
    awayWinPct: Math.round(raw.awayWin * 1000) / 10,
  };
}

// 最も確率の高いスコアライン(「2-1」のような最終予想スコア)をポアソン分布の
// 格子から総当たりで探す。架空の数字ではなく、実際に計算した確率分布の最頻値。
function mostLikelyScoreline(homeLambda, awayLambda, maxGoals, rho, consistentWith) {
  // 2026年8月: Dixon-Colesのτ補正を反映する。ρ=0(既定)なら従来と同一の結果。
  //
  // ---- 2026年8月18日・本番の「AIの反省」画面で見つかった自己矛盾の修正 ----
  //   実例: 「AIの予想: Zalaegerszegi TE勝利(予想スコア 1-1)」
  //   全体の勝率(勝ち/分け/負けの合計確率)ではホーム勝利が最有力でも、
  //   単一スコアの最頻値は1-1(引き分け)になることが数学的に起こる
  //   (勝ちスコアは2-1,1-0,2-0…と分散するが、引き分けは1-1に集中するため)。
  //   正しい統計だが、1行の表示では「勝つと言いながらスコアは引き分け」という
  //   矛盾にしか読めない。
  //   → consistentWith("home"|"away"|"draw")を渡すと、**予想した勝敗と
  //     整合するスコアの中での最頻値** を返す。これも明確に定義された統計であり、
  //     数字のでっち上げではない(条件付きの最頻値)。
  //   渡さなければ従来どおり全体の最頻値(互換性維持)。
  const cap = maxGoals || 6;
  const grid = scoreGrid(homeLambda, awayLambda, cap, rho);
  const matches = (h, a) => {
    if (consistentWith === "home") return h > a;
    if (consistentWith === "away") return a > h;
    if (consistentWith === "draw") return h === a;
    return true;
  };
  let best = { h: 0, a: 0, p: -1 };
  for (let h = 0; h <= cap; h++) {
    for (let a = 0; a <= cap; a++) {
      if (!matches(h, a)) continue;
      if (grid[h][a] > best.p) best = { h, a, p: grid[h][a] };
    }
  }
  return `${best.h}-${best.a}`;
}

/* ============================================================================
 * 2026年8月18日・「AIが賢いと思えない」の原因の一つへの対処
 * ----------------------------------------------------------------------------
 * 本番実測: 的中率の集計に、親善試合(Friendlies Clubs)や2軍(Club Brugge II等)が
 * 混ざっていた。親善試合は主力を休ませ交代も自由なため、プロでも当てられない。
 * 当たらない試合を予想して正直に「外れ」と数え続けた結果、
 * 「常にホーム勝ちと言うだけ(約45%)」を下回る42%という数字になっていた。
 *
 * 対処: 予想は今までどおり出す(隠さない)が、**公式戦とそれ以外を分けて集計**する。
 * 画面の主表示は公式戦の的中率。親善等は「参考」と明記する。
 * ========================================================================== */
const UNOFFICIAL_LEAGUE_PATTERNS = [
  /friendl/i,            // Friendlies Clubs / Club Friendlies / International Friendlies
  /pre-?season/i,
  /テストマッチ|親善/,
];
const RESERVE_TEAM_PATTERNS = [
  /\s(II|III|B)$/,       // "Club Brugge II" "Barcelona B"
  /\s(II|III|B)\s*\(/,   // v97: "Real Madrid II (Castilla)" のような括弧付き表記
  /\bU-?(17|18|19|20|21|23)\b/i, // v97: U20 を追加
  /reserves?$/i,
  /\bYouth\b/i,
  // v97(全体監査): 各国の2軍表記。"Castilla"(レアル)・"Atlètic"(バルサB)はクラブ固有名なので入れない(誤爆防止)
  /\b(Amateure|Amateurs|Jong|Espoirs|Primavera|Juvenil)\b/i, // 独・蘭(Jong Ajax)・仏(Espoirs)・伊(Primavera)・西(Juvenil)
  /\s2$/,                // "Bayer Leverkusen 2" のような末尾の 2
];
/**
 * この試合を「公式戦」として的中率の主集計に入れてよいかを判定する。
 * @returns {{ official: boolean, reasonJa: string|null }}
 */
function classifyFixtureOfficial(leagueName, homeName, awayName) {
  const league = String(leagueName || "");
  for (const p of UNOFFICIAL_LEAGUE_PATTERNS) {
    if (p.test(league)) return { official: false, reasonJa: "親善試合のため参考扱い(主力を休ませる試合はプロでも予測が難しく、公式集計から分けています)" };
  }
  for (const name of [homeName, awayName]) {
    const n = String(name || "");
    for (const p of RESERVE_TEAM_PATTERNS) {
      if (p.test(n)) return { official: false, reasonJa: "2軍・ユースチームの試合のため参考扱い(編成が読めないため公式集計から分けています)" };
    }
  }
  return { official: true, reasonJa: null };
}

/** スコア文字列("2-1")の勝敗が、予想した勝敗と整合しているか。 */
function scorelineOutcome(scoreline) {
  const m = String(scoreline || "").match(/^(\d+)-(\d+)$/);
  if (!m) return null;
  const h = Number(m[1]); const a = Number(m[2]);
  return h > a ? "home" : a > h ? "away" : "draw";
}

/** スコア予想の上位N件(Top1/Top3の精度計測に使う)。 */
function topScorelinesFrom(homeLambda, awayLambda, maxGoals, rho, n) {
  const cap = maxGoals || 6;
  const grid = scoreGrid(homeLambda, awayLambda, cap, rho);
  const all = [];
  for (let h = 0; h <= cap; h++) for (let a = 0; a <= cap; a++) all.push({ scoreline: `${h}-${a}`, p: grid[h][a] });
  all.sort((x, y) => y.p - x.p);
  return all.slice(0, n || 3);
}

/** 総得点2.5超(Over)と、両チーム得点(BTTS)の確率。λが独立でないと表現できない指標。 */
function marketProbabilities(homeLambda, awayLambda, maxGoals, rho) {
  const cap = maxGoals || 8;
  const grid = scoreGrid(homeLambda, awayLambda, cap, rho);
  let over25 = 0, btts = 0;
  for (let h = 0; h <= cap; h++) {
    for (let a = 0; a <= cap; a++) {
      const p = grid[h][a];
      if (h + a > 2.5) over25 += p;
      if (h > 0 && a > 0) btts += p;
    }
  }
  return { over25, under25: 1 - over25, btts, noBtts: 1 - btts };
}

/* ----------------------------------------------------------------------------
 * 2026年8月19日・v59「派生指標」(利用者のご要望③)。
 * marketProbabilities と同じスコア格子から、表示用の指標をまとめて取り出す。
 *   ・btts        … 両チーム得点
 *   ・over25      … 合計3点以上
 *   ・homeCleanSheet / awayCleanSheet … その側が無失点で終わる確率
 *   ・expTotalGoals … 期待合計得点(格子の期待値。λH+λAとτ補正の反映後)
 * いずれも「モデルが計算した確率」であって、外部から持ってきた数字でも
 * 人手で決めた数字でもない(既存の勝敗確率と同一の分布から取り出している)。
 * -------------------------------------------------------------------------- */
function derivedMatchMetrics(homeLambda, awayLambda, maxGoals, rho) {
  if (!Number.isFinite(homeLambda) || !Number.isFinite(awayLambda)) return null;
  const cap = maxGoals || 8;
  const grid = scoreGrid(homeLambda, awayLambda, cap, rho);
  let over25 = 0, btts = 0, homeCs = 0, awayCs = 0, expTotal = 0;
  for (let h = 0; h <= cap; h++) {
    for (let a = 0; a <= cap; a++) {
      const p = grid[h][a];
      if (h + a > 2.5) over25 += p;
      if (h > 0 && a > 0) btts += p;
      if (a === 0) homeCs += p; // ホームが無失点
      if (h === 0) awayCs += p; // アウェイが無失点
      expTotal += (h + a) * p;
    }
  }
  return {
    btts, noBtts: 1 - btts,
    over25, under25: 1 - over25,
    homeCleanSheet: homeCs, awayCleanSheet: awayCs,
    expTotalGoals: expTotal,
  };
}

// この試合において、どの特徴量がどれだけ予測に効いたか(★1〜5)。
// 重みが0(＝まだ学習されていない特徴量)は★0とし、「まだ学習していない
// ため考慮していません」と正直に区別する(でっち上げの重要度を出さない)。
function computeFactorImportance(features, weights) {
  const w = weights || EXTENDED_DEFAULT_WEIGHTS;
  const f = features || {};
  const items = [
    { key: "homeAdvantage", labelJa: "ホームアドバンテージ", contribution: Math.abs((w.homeBase ?? 0) - (w.awayBase ?? 0)) },
  ];
  for (const [fKey, wKey] of Object.entries(FEATURE_WEIGHT_MAP)) {
    items.push({
      key: fKey,
      labelJa: FEATURE_LABELS_JA[fKey],
      contribution: Math.abs((f[fKey] || 0) * (w[wKey] || 0)),
    });
  }
  const maxC = Math.max(...items.map((i) => i.contribution), 0);
  return items
    .map((i) => ({ ...i, stars: i.contribution > 0 && maxC > 0 ? Math.max(1, Math.round((i.contribution / maxC) * 5)) : 0 }))
    .sort((a, b) => b.contribution - a.contribution);
}

/* ============================================================================
 * v103 ★5「引き分けの扱い」: リーグ群別の ρ のずれ・引き分け帯を、重みから引く
 * ----------------------------------------------------------------------------
 *   重みに drawByLeague(表)が入っているときだけ働く。入っていなければ、ここを通っても
 *   値は今までと1ビットも変わらない(rho・drawBand をそのまま返す)。
 *     drawByLeague = { v:1, groups: { "<大会の番号>": 0|1|2 }, rhoOffset: [群0, 群1, 群2], band: [群0, 群1, 群2] | null, fittedAt }
 *     群 0 = 引き分けが予想より少ない大会 / 1 = ふつう / 2 = 引き分けが予想より多い大会
 *   効かせる値: ρ = 全体の ρ + その群のずれ、引き分け帯 = その群の帯(帯の表が無ければ全体の帯)。
 *   表は learning/drawLeague.js が過去試合の前向き交差検証で作り、関門を通ったときだけ重みに入る。
 *   表に無い大会(学習していない大会・番号の無い記録)は、全体の値のまま。
 * ========================================================================== */
const DRAW_RHO_OFFSET_MAX = 0.2;  // 群ごとの ρ のずれの上限(これを超える表は壊れているとみなす)
const DRAW_BAND_MIN = 0.02, DRAW_BAND_MAX = 0.4;
const DRAW_TABLE_MAX_LEAGUES = 400;
function isValidDrawTable(t) {
  if (!t || typeof t !== "object" || Array.isArray(t)) return false;
  if (!t.groups || typeof t.groups !== "object" || Array.isArray(t.groups)) return false;
  const ro = t.rhoOffset;
  if (!Array.isArray(ro) || ro.length !== 3 || !ro.every((x) => Number.isFinite(x) && Math.abs(x) <= DRAW_RHO_OFFSET_MAX)) return false;
  if (t.band !== null && t.band !== undefined) {
    if (!Array.isArray(t.band) || t.band.length !== 3 || !t.band.every((x) => Number.isFinite(x) && x >= DRAW_BAND_MIN && x <= DRAW_BAND_MAX)) return false;
  }
  const ids = Object.keys(t.groups);
  if (ids.length > DRAW_TABLE_MAX_LEAGUES) return false;
  for (const k of ids) {
    if (!/^\d{1,7}$/.test(k)) return false;
    const g = t.groups[k];
    if (g !== 0 && g !== 1 && g !== 2) return false;
  }
  return true;
}
const drawTableChecked = new WeakMap(); // 表(オブジェクト)→ 検査の結果。損失の計算は何万回も引くので、検査は表ごとに1回
function drawTableOf(w) {
  const t = w && w.drawByLeague;
  if (!t || typeof t !== "object") return null;
  let ok = drawTableChecked.get(t);
  if (ok === undefined) { ok = isValidDrawTable(t); drawTableChecked.set(t, ok); }
  return ok ? t : null;
}
/** その大会の群(0/1/2)。表が無い・表に無い大会は null */
function drawGroupOf(w, leagueId) {
  const t = drawTableOf(w);
  if (!t || leagueId === null || leagueId === undefined || leagueId === "") return null;
  const g = t.groups[String(leagueId)];
  return (g === 0 || g === 1 || g === 2) ? g : null;
}
/** その大会で使う ρ(表が無ければ全体の ρ) */
function rhoFor(w, leagueId) {
  const base = w && Number.isFinite(w.rho) ? w.rho : 0;
  const g = drawGroupOf(w, leagueId);
  return g === null ? base : base + w.drawByLeague.rhoOffset[g];
}
/** その大会で使う引き分け帯(表が無ければ全体の帯。未指定は従来どおり 0.15) */
function drawBandFor(w, leagueId) {
  const base = w && Number.isFinite(w.drawBand) ? w.drawBand : 0.15;
  const g = drawGroupOf(w, leagueId);
  if (g === null) return base;
  const band = w.drawByLeague.band;
  return Array.isArray(band) ? band[g] : base;
}
const effectiveWeightsCache = new WeakMap(); // 重み(オブジェクト)→ Map(群 → 効かせた重み)
/**
 * その大会で実際に使う重み。調整が無い大会では、渡された重みそのもの(同じオブジェクト)を返す。
 * 調整がある大会では、rho・drawBand を効かせた値に置き換えた写しを返す(表は外す=二重に効かせない。drawGroup に群を残す)。
 */
function effectiveWeightsFor(w, leagueId) {
  const g = drawGroupOf(w, leagueId);
  if (g === null) return w;
  let byGroup = effectiveWeightsCache.get(w);
  if (!byGroup) { byGroup = new Map(); effectiveWeightsCache.set(w, byGroup); }
  let eff = byGroup.get(g);
  if (!eff) {
    const t = w.drawByLeague;
    eff = { ...w, rho: (Number.isFinite(w.rho) ? w.rho : 0) + t.rhoOffset[g], drawGroup: g };
    if (Array.isArray(t.band)) eff.drawBand = t.band[g];
    delete eff.drawByLeague;
    byGroup.set(g, eff);
  }
  return eff;
}
/** 記録に残す・王者へ写すときに外すもの(引き分けの表・挑戦者の管理用の欄)。どちらも無ければ同じオブジェクトを返す */
function stripWeightsExtras(w) {
  if (!w || typeof w !== "object") return w;
  if (w.drawByLeague === undefined && w.challenger === undefined) return w;
  const c = { ...w };
  delete c.drawByLeague;
  delete c.challenger;
  return c;
}

function backtestAccuracyV2(records, weights) {
  const usable = (records || []).filter((r) => r && r.actualWinner && r.features && typeof r.features === "object");
  if (!usable.length) return null;
  // v103 ★5: 引き分け帯は、その記録の大会の群の値で判定する(表が無ければ従来と同じ重みがそのまま渡る)
  const correct = usable.filter((r) => predictOutcomeV2(r.features, effectiveWeightsFor(weights, r.leagueId)).predictedWinner === r.actualWinner).length;
  return { accuracy: Math.round((correct / usable.length) * 1000) / 10, sampleSize: usable.length };
}

// 負の対数尤度(NLL)。実際に起きた結果に、モデルがどれだけ高い確率を
// 割り当てられていたかを損失として測る(低いほど良い)。
//
// 2026年8月・「本当に毎日賢くなるAI」フェーズ(ご指示⑤)での拡張:
// opts.sampleWeightOf(record) を渡すと、記録ごとの重み(=その予測に使った
// データの信頼度)つきの加重平均になる。信頼度の高いデータで行った予測の
// 結果ほど強く学習し、古い・信頼度の低いデータでの予測は学習への影響を
// 弱める。opts無しの呼び出しは従来と完全に同じ動作(既存テストを壊さない)。
// v106.1: 行のかたまりごとに進められる形にした(1行ぶんの計算も、足していく順番も、以前と同じ = 答えは1ビットも変わらない)。
//   computeNegativeLogLikelihood     … 全部の行を一度に計算する(これまでと同じ)
//   computeNegativeLogLikelihoodGen  … NLL_CHUNK 行ごとに切れ目(yield)を置く。重みの学習が、合間に画面への返事をはさめるようにするため
const NLL_CHUNK = 2048;
function nllBegin(records, weights, opts) {
  const usable = (records || []).filter((r) => r && r.actualWinner && r.features);
  if (!usable.length) return null;
  return {
    usable,
    weightOf: opts && typeof opts.sampleWeightOf === "function" ? opts.sampleWeightOf : null,
    drawTable: drawTableOf(weights), // v103 ★5: 表があるときだけ、記録の大会で ρ を引く
    total: 0,
    totalWeight: 0,
  };
}
/** st.usable の from 番目から to 番目の手前までを、合計(st.total・st.totalWeight)に足す */
function nllAdd(st, weights, from, to) {
  const usable = st.usable, weightOf = st.weightOf, drawTable = st.drawTable;
  let total = st.total;
  let totalWeight = st.totalWeight;
  for (let i = from; i < to; i++) {
    const r = usable[i];
    // v102: 期待得点は速い計算で求める(predictOutcomeV2 と同じ値。v102_speed_identity_test.js で固定)
    const lam = lambdaPairFast(r.features, weights);
    const homeLambda = lam.homeLambda, awayLambda = lam.awayLambda;
    // ---- 2026年8月・検証で判明した「ρが絶対に学習されない」欠陥の修正 ----
    //   ρ(Dixon-Colesの低スコア補正)は学習対象のパラメータに入っていたのに、
    //   この尤度計算だけが ρ を渡していなかった。そのため
    //     NLL(ρ=0) === NLL(ρ=-0.13) === NLL(ρ=+0.5)
    //   が **ビット単位で同一** になり、数値微分の勾配が厳密に0。
    //   ρ は初期値のまま永久に動かなかった(9日間の実行で実測)。
    //   ρ は 0-0/1-0/0-1/1-1 の確率を動かし、引き分け確率に直接効くので、
    //   尤度に反映されないのは明確な誤りだった。
    const rho = weights && Number.isFinite(weights.rho) ? weights.rho : 0;
    const probs = computeMatchProbabilitiesRaw(homeLambda, awayLambda, undefined, drawTable ? rhoFor(weights, r.leagueId) : rho);
    const pFrac = r.actualWinner === "home" ? probs.homeWin : r.actualWinner === "away" ? probs.awayWin : probs.draw;
    const pClamped = Math.max(0.005, pFrac); // log(0)回避のための下限クランプ
    const sw = weightOf ? weightOf(r) : 1;
    const swSafe = Number.isFinite(sw) && sw > 0 ? sw : 1; // 異常な重みで学習を壊さない
    total += -Math.log(pClamped) * swSafe;
    totalWeight += swSafe;
  }
  st.total = total;
  st.totalWeight = totalWeight;
}
function computeNegativeLogLikelihood(records, weights, opts) {
  const st = nllBegin(records, weights, opts);
  if (!st) return null;
  nllAdd(st, weights, 0, st.usable.length);
  return st.totalWeight > 0 ? st.total / st.totalWeight : null;
}
function* computeNegativeLogLikelihoodGen(records, weights, opts) {
  const st = nllBegin(records, weights, opts);
  if (!st) return null;
  const n = st.usable.length;
  for (let from = 0; from < n; from += NLL_CHUNK) {
    nllAdd(st, weights, from, Math.min(n, from + NLL_CHUNK));
    yield; // 切れ目(かたまり1つぶんを足し終えたところ)
  }
  return st.totalWeight > 0 ? st.total / st.totalWeight : null;
}

// ---- 2026年8月・「本当に毎日賢くなるAI」フェーズ(ご指示⑧) ----
// 「どの特徴量が当たりやすいか・どの特徴量が不要か」を自動分析する。
// 方法: 各特徴量について「その重みだけを0にしたモデル」のNLLを実測し、
//   contribution = NLL(その特徴量なし) - NLL(現在)
// を計算する。正の値=その特徴量を外すと損失が増える=役に立っている。
// 負の値=外した方が良い=有害(過学習など)。ゼロ重みの特徴量は「未学習」。
// すべて実データ(検証済み予測)に対する実測で、推測は入らない。
function computeFeatureEffectiveness(records, weights, opts) {
  return breath.runSync(computeFeatureEffectivenessGen(records, weights, opts));
}
/** v106.1: computeFeatureEffectiveness の本体(損失の計算のかたまりごとに切れ目がある。中身は同じ) */
function* computeFeatureEffectivenessGen(records, weights, opts) {
  const usable = (records || []).filter((r) => r && r.actualWinner && r.features);
  if (usable.length < 5) {
    return { measurable: false, sampleSize: usable.length, reasonJa: `検証済みの予測が${usable.length}件しかないため、特徴量ごとの有効性はまだ測定できません(5件以上で測定します)。`, features: [] };
  }
  const base = yield* computeNegativeLogLikelihoodGen(usable, weights, opts);
  if (base === null) return { measurable: false, sampleSize: usable.length, reasonJa: "損失を計算できませんでした。", features: [] };
  const features = [];
  for (const [fKey, wKey] of Object.entries(FEATURE_WEIGHT_MAP)) {
    const w = weights[wKey] || 0;
    if (Math.abs(w) < 1e-6) {
      features.push({ key: fKey, labelJa: FEATURE_LABELS_JA[fKey], weight: 0, contribution: null, verdictJa: "未学習(重み0のため予測に使われていません)" });
      continue;
    }
    const ablated = { ...weights, [wKey]: 0 };
    const without = yield* computeNegativeLogLikelihoodGen(usable, ablated, opts);
    const contribution = without === null ? null : Math.round((without - base) * 10000) / 10000;
    features.push({
      key: fKey, labelJa: FEATURE_LABELS_JA[fKey],
      weight: Math.round(w * 1000) / 1000,
      contribution,
      verdictJa: contribution === null ? "測定不能"
        : contribution > 0.002 ? "有効(この特徴量を外すと予測が悪化します)"
        : contribution < -0.002 ? "有害の疑い(外した方が損失が下がります。次回の重み学習で0化候補になります)"
        : "影響は小さい(あっても無くても損失がほぼ変わりません)",
    });
  }
  features.sort((a, b) => (b.contribution ?? -Infinity) - (a.contribution ?? -Infinity));
  return { measurable: true, sampleSize: usable.length, baseLoss: Math.round(base * 10000) / 10000, features };
}

// ---- v100(2026年11月8日・総点検): 重み候補の採否の関門(純関数) ----
//   本番実測: 重みは 10/15(version 33)から24日間一度も採用されなかった。候補は LogLoss を
//   最小化して作るのに、採否は「的中率(argmax)が学習用・検証用の両方で厳密に上がる」だけ
//   (同値も不採用)だったため、小さな重みの変化=勝敗の入れ替わり無し=同値=不採用、が
//   構造的に続いていた(学習の物差しと関門の物差しの不一致)。
//   採用条件(どちらかを満たせば通す):
//     A) "accuracy": 的中率が学習用・検証用の両方で厳密に改善(従来の関門。そのまま残す)
//     B) "logloss" : 検証LogLossが minLogLossGain 以上下がり、学習用LogLossも下がり、
//                    かつ的中率が学習用・検証用とも accuracyTolerancePt 以上は落ちない(劣化禁止の下限)
//   mode が "accuracy" のときは A だけで判定する(従来の挙動へ戻す逃げ道)。
//   戻り値: 通った関門の名前("accuracy" / "logloss")。通らなければ null。
function decideWeightGate(input) {
  const i = input || {};
  const num = (v) => (Number.isFinite(v) ? v : null);
  const bTA = num(i.baseTrainAccuracy), bVA = num(i.baseValidAccuracy), tA = num(i.trainAccuracy), vA = num(i.validAccuracy);
  if (bTA === null || bVA === null || tA === null || vA === null) return null;
  if (tA > bTA && vA > bVA) return "accuracy";
  const mode = String(i.mode || "logloss").toLowerCase() === "accuracy" ? "accuracy" : "logloss";
  if (mode !== "logloss") return null;
  const bTL = num(i.baseTrainLoss), bVL = num(i.baseValidLoss), tL = num(i.trainLoss), vL = num(i.validLoss);
  if (bTL === null || bVL === null || tL === null || vL === null) return null;
  const minGain = Number.isFinite(i.minLogLossGain) ? Math.max(0, i.minLogLossGain) : 0.002;
  const tol = Number.isFinite(i.accuracyTolerancePt) ? Math.max(0, i.accuracyTolerancePt) : 0.5;
  const lossOk = vL <= bVL - minGain && tL < bTL;
  const accOk = vA >= bVA - tol && tA >= bTA - tol;
  return lossOk && accOk ? "logloss" : null;
}

// 有害と実測された特徴量を0にした候補を作る(ご指示⑧「不要な特徴量は重みを
// 減らす」の実行部)。候補は必ず既存のホールドアウト関門(学習用・検証用の
// 両方で改善した場合のみ採用)を通るため、誤検出で予測が悪化することはない。
function buildAblationCandidates(effectivenessReport, currentWeights) {
  if (!effectivenessReport || !effectivenessReport.measurable) return [];
  return effectivenessReport.features
    .filter((f) => f.contribution !== null && f.contribution < -0.002)
    .map((f) => ({
      w: { ...currentWeights, [FEATURE_WEIGHT_MAP[f.key]]: 0 },
      method: `ablation_${f.key}`,
      noteJa: `実測で「${f.labelJa}」が予測を悪化させていた(寄与${f.contribution})ため、この特徴量を外す候補を試しました。`,
    }));
}

// 2026年8月・優先順位②の実装中に、重みの学習シミュレーションで発見した重大な
// 実装漏れの修正: 新しく追加した特徴量の重みをこの配列に入れ忘れていたため、
// 勾配降下法の対象外となり「永遠に0のまま=その特徴量が一生使われない」状態に
// なっていた。特徴量を追加するときは、必ずこの配列にも追加すること。
/* ----------------------------------------------------------------------------
 * v61「ホーム有利を学習できるようにする」(本番実測での欠陥への根治)
 * ----------------------------------------------------------------------------
 * ■ 見つかった欠陥
 *   本番実測(2026年8月20日)で、自社モデルの的中率は37.2%。
 *   「常にホームが勝つと言うだけ」の約45%を8ポイント下回っていた。
 *   外れた理由の1位は「直近フォームを重視しすぎた」で69件と圧倒的。
 *
 * ■ 原因
 *   サッカーで最も安定して効く要素である**ホーム有利(homeBase/awayBase)が
 *   学習対象キーに入っていなかった**。ノイズの多い特徴量(フォーム・直近得点等)は
 *   すべて学習対象なのに、一番頼りになる土台だけが固定値だったため、
 *   モデルはノイズ側へ引っ張られる一方で、そこから戻る手段を持っていなかった。
 *   ・実測の裏づけ: 外れた試合の多くが「アウェイ寄りに予想 → 実際はホーム勝ち」。
 *   ・市場ブレンドが w=0.90(市場90%+AI10%)まで上がっていたのも同じ症状で、
 *     採用時の検証NLLは 1.9188(=当てずっぽうの ln3≒1.0986 より悪い)だった。
 *
 * ■ 対処
 *   homeBase / awayBase を学習対象に加える。値は過去試合15,000件から
 *   勾配降下法が決める(人手で数字を決めるのではなく、データに決めさせる)。
 *   併せて、キーごとに妥当な可動範囲を持たせる。従来は全キー一律 [-1, 1] に
 *   丸めていたため、そのまま追加すると **homeBase 1.35 が黙って 1.0 に潰される**
 *   (この落とし穴があるので、範囲の導入と同時でなければ追加してはいけない)。
 * -------------------------------------------------------------------------- */
/** 学習中に各キーが取りうる範囲(未指定は従来どおり [-1, 1]) */
const WEIGHT_BOUNDS = {
  homeBase: [0.2, 4],   // 1試合の期待得点。ポアソンの平均なので正の値のみ
  awayBase: [0.2, 4],
};
const LEARNABLE_KEYS = [
  // v61: サッカーで最も効く土台。固定値のままでは学習が是正できなかった
  "homeBase", "awayBase",
  "sensitivity", "goalRateSensitivity", "injurySensitivity",
  "standingsSensitivity", "headToHeadSensitivity", "fatigueSensitivity",
  "venueSensitivity", "suspensionSensitivity", "xgSensitivity", "topScorerSensitivity",
  "marketSensitivity", // 市場オッズ(v47)。特徴量が全件0のデータでは勾配0=動かない
  "ratingSensitivity", "ratingSumSensitivity", // チームの地力(v50)
  "clubEloSensitivity", // クラブElo(v57)。特徴量が全件0のデータでは勾配0=動かない
  "squadRatingSensitivity", // 主力選手の評価点(v98)。特徴量が全件0のデータでは勾配0=動かない
  // v105: 自前Elo・試合の事情・スタメンの強さ・ダービー(特徴量が全件0のデータでは勾配0=動かない)
  "ownEloSensitivity", "restSensitivity", "euroLoadSensitivity", "stakesSensitivity", "managerNewSensitivity", "xiRatingSensitivity", "derbySumSensitivity",
  // λの独立化(和の重み)と Dixon-Coles の低スコア補正も学習対象にする
  "attackSumSensitivity", "concededSumSensitivity", "fatigueSumSensitivity", "xgSumSensitivity",
  "rho",
];

// 数値微分(有限差分法)による勾配降下法。各パラメータをごくわずかに動かして
// 損失(NLL)がどう変化するかを直接測るシンプルな方法(データ件数が少ない
// うちはこれで十分堅牢に動く。TensorFlow等の外部ライブラリは使わない)。
function fitWeightsGradientDescent(records, initialWeights, opts) {
  return breath.runSync(fitWeightsGradientDescentGen(records, initialWeights, opts));
}
/**
 * v106.1: fitWeightsGradientDescent の本体。損失の計算のかたまり(NLL_CHUNK 行)ごとに切れ目がある。
 *   計算の中身・順番は以前の fitWeightsGradientDescent と同じ(答えは1ビットも変わらない)。
 *   学習の中では breath.runAsync(…Gen(…)) か、ほかの function* の中の yield* で使う(合間に画面への返事をはさめる)。
 */
function* fitWeightsGradientDescentGen(records, initialWeights, opts) {
  const usable = (records || []).filter((r) => r && r.actualWinner && r.features);
  if (usable.length < 5) return null; // データが少なすぎる場合は学習を試みない(過学習防止)

  let weights = { ...EXTENDED_DEFAULT_WEIGHTS, ...(initialWeights || {}) };
  const lr = (opts && opts.learningRate) || 0.08;
  const iterations = (opts && opts.iterations) || 40;
  const epsilon = 1e-3;
  // v47: 学習対象キーを制限できるようにする(過去試合データセットには存在しない
  // 特徴量=常に0の特徴量は勾配が厳密に0で動かないため、計算を省くのは
  // 結果を1ビットも変えない純粋な高速化。省略時は従来どおり全キー)。
  const keys = (opts && Array.isArray(opts.keys) && opts.keys.length)
    ? opts.keys.filter((k) => LEARNABLE_KEYS.includes(k))
    : LEARNABLE_KEYS;
  // 2026年8月・ご指示⑤: 信頼度の高いデータで行った予測ほど強く学習する
  // (opts.sampleWeightOf経由。渡さなければ従来どおり全件同じ重み)。
  const nllOpts = opts && opts.sampleWeightOf ? { sampleWeightOf: opts.sampleWeightOf } : undefined;
  // v103 D: アンカーへ軽く引く学習(挑戦者モデルの「軽い正則化」)。opts.pull = { strength, anchorOf(キー) → 数 }。
  //   損失に strength×Σ(重み − アンカー)² を足したときと同じ場所へ向かうが、引く力は「陰的」に掛ける:
  //     u = 勾配で動かした値 → u + s×(アンカー − u)、 s = c/(1+c)、 c = 2×学習率×strength
  //   こうする理由は2つ。(a) strength をどれだけ大きくしても振動も発散もしない(罰則を損失に足して同じ学習率で
  //   下ると、c が 2 を超えたところで値が可動範囲の端まで飛ぶ)。(b) 記録に材料の無い重み(勾配が厳密に 0)は、
  //   アンカーの上にあるなら1ビットも動かない(罰則を数値微分に混ぜると、前進差分の癖で毎回 ε/2 のほうへ流れる)。
  //   渡さなければ下の更新は従来の式そのもの = 従来と1ビットも変わらない。
  const pull = (opts && opts.pull && typeof opts.pull.anchorOf === "function"
    && Number.isFinite(opts.pull.strength) && opts.pull.strength > 0) ? opts.pull : null;
  const pullS = pull ? (2 * lr * pull.strength) / (1 + 2 * lr * pull.strength) : 0;

  for (let iter = 0; iter < iterations; iter++) {
    const baseLoss = yield* computeNegativeLogLikelihoodGen(usable, weights, nllOpts);
    if (baseLoss === null) break;
    const grad = {};
    for (const k of keys) {
      const bumped = { ...weights, [k]: weights[k] + epsilon };
      const bumpedLoss = yield* computeNegativeLogLikelihoodGen(usable, bumped, nllOpts);
      grad[k] = bumpedLoss === null ? 0 : (bumpedLoss - baseLoss) / epsilon;
    }
    const next = { ...weights };
    for (const k of keys) {
      let updated = weights[k] - lr * grad[k];
      if (pull) {
        const anchor = pull.anchorOf(k);
        if (Number.isFinite(anchor) && Number.isFinite(updated)) updated = updated + pullS * (anchor - updated);
      }
      // 2026年8月・第5次監査で発見した「NaN汚染」の修正。
      // Math.max(-1, Math.min(1, NaN)) は NaN をそのまま通してしまう。
      // 保存された1件の記録に数値でない特徴量が混ざっているだけで、損失が
      // NaN → 勾配が NaN → 重みが NaN となり、しかも predictOutcomeV2 の
      // `(w[wKey] || 0)` が NaN を静かに0へ落とすため、**その特徴量が
      // 二度と使われない状態が永久に続く**(エラーも出ない)。
      // 有限な数値でなければ、その回の更新を捨てて直前の値を維持する。
      // v61: キーごとの可動範囲。homeBase/awayBase は1〜1.5前後の値を取るため、
      //   従来の一律 [-1, 1] のままでは初期値が黙って潰れてしまう。
      const bound = WEIGHT_BOUNDS[k] || [-1, 1];
      next[k] = Number.isFinite(updated) ? Math.max(bound[0], Math.min(bound[1], updated)) : weights[k];
    }
    weights = next;
  }
  // 最終防衛線: 万一どこかでNaN/Infinityが残っていたら学習結果を採用しない。
  // (「壊れた重みを保存する」より「今日は学習しなかった」の方が正直で安全)
  if (!isSaneWeights(weights)) return null;
  return weights;
}

/* ============================================================================
 * v108(2026年12月24日): 「新しい材料を1つ足す」候補
 * ----------------------------------------------------------------------------
 * ■ 本番の実測(12/21)
 *   v105 で足した7つの材料(自前Elo・休養日数・欧州カップ戦の疲れ・終盤の争い・監督交代の直後・先発11人の評価点・ダービー)の重みは、
 *   どれも 0 のままだった。自社の記録での候補の作り方が「全部の重みを一度に動かす(勾配降下法)」「ホーム補正・フォーム感度の近傍」
 *   「有害と出た特徴量を外す」の3つで、「重みが 0 の材料を1つだけ動かして確かめる」作り方が無かった。
 *   全部を一度に動かす候補は、動かす数(約30個)のぶん、たまたまの当たり外れが大きい(12/14 は合格・12/21 は悪化)。
 *
 * ■ ここですること
 *   いまの重みが 0 の特徴量を1つずつ取り上げ、**その重みだけ**を動かして、学習用の記録の損失がいちばん小さくなる値を探す
 *   (1次元の探索。ほかの重みは一切動かさない)。いちばん損失が下がった特徴量1つだけを動かした重みを、候補として返す。
 *   候補を作るのは学習用の記録だけ。採用するかは、呼び出し側の交差検証の関門が、ほかの手続きと同じ条件で決める
 *   (どの特徴量を選ぶかも折ごとにやり直すので、「たくさん試して、たまたま良かったものを選ぶ」ぶんの割り引きは、検証の数字に入る)。
 *   どの特徴量でも損失が下がらなければ null(= その折は、いまの重みのまま)。
 * ========================================================================== */
const INTRODUCE_DEFAULTS = Object.freeze({
  minRows: 40,          // 学習用の記録の下限・その特徴量が 0 でない記録の下限
  minShare: 0.05,       // その特徴量が 0 でない記録の割合の下限(材料がほとんど無い特徴量は試さない)
  coarse: Object.freeze([-0.6, -0.3, -0.1, 0.1, 0.3, 0.6]), // 粗い探索の点(0 は、いまの重み = 土台の損失)
  maxAbs: 1,            // 探す範囲(重みの絶対値の上限)。粗い探索の端の点が最良のときは、ここまで詰める
  refineSteps: 9,       // 粗い探索の最良の点のまわりを、黄金分割で詰める回数
  minTrainGain: 1e-5,   // 学習用の記録での損失の下がり幅が、これ以下なら「下がっていない」
});
/** 途中で止められる計算(損失を1回計算するごとに切れ目)。@returns {{weights, key, feature, value, trainLoss, baseLoss, trainGain, tried, skipped}|null}
 *   tried = 試した特徴量ごとの結果・skipped = 記録が少なくて試さなかった特徴量の数 */
function* introduceOneGen(records, currentWeights, opts) {
  const o = { ...INTRODUCE_DEFAULTS, ...(opts || {}) };
  const usable = (records || []).filter((r) => r && r.actualWinner && r.features);
  // (記録が minRows 件より少ないときは、下の「その特徴量が 0 でない記録の数」の条件で、どの特徴量も試さない = 候補なし)
  const base = { ...EXTENDED_DEFAULT_WEIGHTS, ...(currentWeights || {}) };
  const nllOpts = opts && opts.sampleWeightOf ? { sampleWeightOf: opts.sampleWeightOf } : undefined;
  const baseLoss = yield* computeNegativeLogLikelihoodGen(usable, base, nllOpts);
  if (!Number.isFinite(baseLoss)) return null;
  const GOLD = (Math.sqrt(5) - 1) / 2;
  const tried = [];
  let best = null, skipped = 0;
  const pairs = [...Object.entries(FEATURE_WEIGHT_MAP), ...Object.entries(FEATURE_SUM_WEIGHT_MAP)];
  for (const [fKey, wKey] of pairs) {
    if (!LEARNABLE_KEYS.includes(wKey)) continue;
    if (Math.abs(Number(base[wKey]) || 0) > 1e-12) continue; // すでに重みの付いている材料は、ほかの手続きの持ち場
    let nonZero = 0;
    for (const r of usable) { const v = r.features[fKey]; if (typeof v === "number" && Number.isFinite(v) && v !== 0) nonZero++; }
    if (nonZero < Math.max(o.minRows, o.minShare * usable.length)) { skipped++; continue; } // この特徴量が入っている記録が少ない
    const bound = [-Math.abs(o.maxAbs), Math.abs(o.maxAbs)];
    const lossAt = function* (v) {
      const l = yield* computeNegativeLogLikelihoodGen(usable, { ...base, [wKey]: v }, nllOpts);
      return Number.isFinite(l) ? l : Infinity;
    };
    // 粗い探索(0 = いまの重みの損失は baseLoss)
    const pts = [{ v: 0, l: baseLoss }];
    for (const v of o.coarse) { if (v < bound[0] || v > bound[1]) continue; pts.push({ v, l: yield* lossAt(v) }); }
    pts.sort((a, b) => a.v - b.v);
    let bi = 0; for (let i = 1; i < pts.length; i++) if (pts[i].l < pts[bi].l) bi = i;
    // 最良の点の両隣を端にして、黄金分割で詰める(端の点が最良なら、可動範囲の端まで)
    let lo = bi > 0 ? pts[bi - 1].v : bound[0], hi = bi < pts.length - 1 ? pts[bi + 1].v : bound[1];
    let bestV = pts[bi].v, bestL = pts[bi].l;
    let x1 = hi - GOLD * (hi - lo), x2 = lo + GOLD * (hi - lo);
    let l1 = yield* lossAt(x1), l2 = yield* lossAt(x2);
    for (let i = 0; i < o.refineSteps; i++) {
      if (l1 < bestL) { bestL = l1; bestV = x1; }
      if (l2 < bestL) { bestL = l2; bestV = x2; }
      if (l1 <= l2) { hi = x2; x2 = x1; l2 = l1; x1 = hi - GOLD * (hi - lo); l1 = yield* lossAt(x1); }
      else { lo = x1; x1 = x2; l1 = l2; x2 = lo + GOLD * (hi - lo); l2 = yield* lossAt(x2); }
    }
    if (l1 < bestL) { bestL = l1; bestV = x1; }
    if (l2 < bestL) { bestL = l2; bestV = x2; }
    const value = Math.round(bestV * 1e6) / 1e6;
    const gain = baseLoss - bestL;
    tried.push({ key: wKey, feature: fKey, nonZero, value, trainGain: Math.round(gain * 1e6) / 1e6 });
    if (value !== 0 && gain > o.minTrainGain && (!best || bestL < best.trainLoss)) best = { key: wKey, feature: fKey, value, trainLoss: bestL };
  }
  if (!best) return null;
  const weights = { ...base, [best.key]: best.value };
  if (!isSaneWeights(weights)) return null;
  return { weights, key: best.key, feature: best.feature, value: best.value, trainLoss: best.trainLoss, baseLoss, trainGain: baseLoss - best.trainLoss, tried, skipped };
}
function introduceOne(records, currentWeights, opts) { return breath.runSync(introduceOneGen(records, currentWeights, opts)); }

/**
 * 重みオブジェクトが「保存してよい状態か」を検査する。
 * 第5次監査の指摘への対応: これまで学習結果を無条件に Upstash へ書いていたため、
 * NaN が1つ混ざるだけで以降の予測が恒久的に壊れる設計だった。
 * 保存の直前に必ずこれを通す。
 */
function isSaneWeights(w) {
  if (!w || typeof w !== "object") return false;
  const numericKeys = [...LEARNABLE_KEYS, "homeBase", "awayBase"];
  for (const k of numericKeys) {
    const v = w[k];
    if (v === undefined) continue; // 既定値で補われるキーは許容する
    if (!Number.isFinite(v)) return false;
    // 学習で動きうる範囲を大きく超えた値は、計算が破綻した証拠とみなす。
    if (Math.abs(v) > 10) return false;
  }
  // 基礎得点はポアソン分布の平均なので、負やゼロはあり得ない。
  for (const k of ["homeBase", "awayBase"]) {
    if (w[k] !== undefined && !(w[k] > 0 && w[k] <= 5)) return false;
  }
  // v50: 市場ブレンドは0〜0.95(1.0=完全に市場の受け売り、は許可しない)
  if (w.marketBlend !== undefined && !(Number.isFinite(w.marketBlend) && w.marketBlend >= 0 && w.marketBlend <= 0.95)) return false;
  // v79(案6): 2つ目の意見(API-Football予想)の混合比も同じ範囲制限
  if (w.apifbBlend !== undefined && !(Number.isFinite(w.apifbBlend) && w.apifbBlend >= 0 && w.apifbBlend <= 0.95)) return false;
  // v66: モデルの形は "add" / "mult" / 未指定 の3通りだけ(壊れた値を保存しない)
  if (w.modelForm !== undefined && w.modelForm !== "add" && w.modelForm !== "mult") return false;
  // v103 ★5: 引き分けの表(drawByLeague)は、ここでは検査しない。形の崩れた表が保存されていても、読む側(drawTableOf)が
  //   「表なし」として扱うので予想は壊れない。ここで弾くと、その表を抱えた重みは以後どの学習も保存できなくなる(学習が止まる)。
  //   表を書く側(learning/drawLeague.js・challenger.js)が、書く前に isValidDrawTable で確かめる。
  return true;
}

// ---- 2026年8月・知識拡張フェーズ: 「利用者にも学習内容を見えるようにする」----
// learn:weights:history の1件(dailyJob.jsが保存する{adopted, method, oldWeights,
// newWeights, oldAccuracy, newAccuracy, sampleSize, note})を、ユーザーの要望に
// あった「✓ ホーム補正を少し弱めました / 理由: ...」という形式の日本語文へ
// 機械的に変換する。LLMは使わない(実際に変化した数値そのものから導くため、
// 「賢くなったように見せかける」でっち上げの余地がない。変化が無ければ
// 「更新なし」と正直に返す)。
const WEIGHT_LABELS_JA = {
  homeBase: "ホームチームの基礎的な強さ",
  awayBase: "アウェイチームの基礎的な強さ",
  sensitivity: "フォーム(直近の調子)の重要度",
  goalRateSensitivity: "得点力・失点率の重要度",
  injurySensitivity: "怪我人の影響の重要度",
  standingsSensitivity: "順位・勝点の重要度",
  headToHeadSensitivity: "過去対戦成績の重要度",
  fatigueSensitivity: "過密日程(疲労)の影響の重要度",
  venueSensitivity: "ホーム/アウェイ別の成績の重要度",
  suspensionSensitivity: "出場停止の影響の重要度",
  xgSensitivity: "xG(期待得点)の重要度",
  topScorerSensitivity: "エースの得点力の重要度",
  marketSensitivity: "市場オッズ(ブックメーカーの評価)の重要度",
  ratingSensitivity: "チームの地力(長期レーティング)の重要度",
  ratingSumSensitivity: "地力ベースの総得点予想の重要度",
  clubEloSensitivity: "クラブElo(独立の外部レーティング)の重要度",
  marketBlend: "市場ブレンド比率(最終確率にオッズをどれだけ混ぜるか)",
  // v105
  ownEloSensitivity: "地力(自前Elo)の重要度",
  restSensitivity: "休養日数の差の重要度",
  euroLoadSensitivity: "欧州カップ戦の疲れの重要度",
  stakesSensitivity: "終盤の優勝・下位争いの重要度",
  managerNewSensitivity: "監督交代の直後の重要度",
  xiRatingSensitivity: "先発11人の評価点の重要度",
  derbySumSensitivity: "ダービー・伝統の一戦の総得点への影響",
};
const WEIGHT_CHANGE_THRESHOLD = 0.005; // これ未満の変化は「実質変化なし」として無視する

function describeOneWeightChange(key, oldVal, newVal) {
  const label = WEIGHT_LABELS_JA[key];
  if (!label) return null;
  const before = typeof oldVal === "number" ? oldVal : 0;
  const after = typeof newVal === "number" ? newVal : 0;
  const diff = after - before;
  if (Math.abs(diff) < WEIGHT_CHANGE_THRESHOLD) return null;
  // homeBase/awayBaseは「大きさそのもの」、sensitivity系は「重要度(絶対値)」の
  // 増減として説明する(符号が逆向きに振れても、モデルへの影響力という意味では
  // 「強めた」ことになるため、絶対値の変化で判定する)。
  const beforeMag = key === "homeBase" || key === "awayBase" ? before : Math.abs(before);
  const afterMag = key === "homeBase" || key === "awayBase" ? after : Math.abs(after);
  const magDiff = afterMag - beforeMag;
  if (Math.abs(magDiff) < WEIGHT_CHANGE_THRESHOLD) return null;
  const direction = magDiff > 0 ? "強めました" : "弱めました";
  const magnitude = Math.abs(magDiff) >= 0.15 ? "大きく" : Math.abs(magDiff) >= 0.05 ? "" : "少し";
  return `✓ ${label}を${magnitude}${direction}`;
}

/**
 * @param {object} entry - learn:weights:historyの1件
 * @returns {{date, method, adopted, bullets: string[], reason: string|null, sampleSize}}
 */
function describeWeightsHistoryEntry(entry) {
  if (!entry) return null;
  const methodName = String(entry.method || "");
  const methodLabelJa = methodName === "gradient_descent_v2" ? "拡張特徴量モデル(v2)"
    : methodName === "market_blend" ? "市場ブレンド(最終確率のオッズ配合)" // v50
    : methodName === "corpus_cv" ? "過去試合の学習(前向きの交差検証)" // v102(B)
    : methodName === "history_gradient_descent" ? "過去試合の勾配学習(v47)" // v47採用分の表示名
    : methodName === "grid_search" ? "過去試合のグリッド探索"
    // v102: これまで下の「基本モデル」の名前で出ていた2つに、実態に合う名前を付けた
    : methodName === "apifb_blend" ? "2つ目の意見のブレンド(API-Football予想の配合)"
    : methodName === "challenger_promoted" ? "挑戦者モデルとの交代" // v103 D
    : methodName === "draw_by_league" ? "引き分けの調整(リーグ群別)" // v103 ★5
    : methodName === "corpus_check_revert" ? "自社の記録で学んだ重みの取り消し(過去試合で悪化)" // v105
    : methodName.indexOf("ablation_") === 0 ? "有害と出た特徴量の見直し"
    : methodName.indexOf("introduce_") === 0 ? "新しい材料を1つ足す" // v108
    : "基本モデル(v1・フォーム差のみ)";
  if (!entry.adopted) {
    return {
      date: entry.date, method: entry.method, methodLabelJa, adopted: false,
      bullets: [],
      reason: entry.note || `${methodLabelJa}の重みを見直しましたが、直近${entry.sampleSize ?? "?"}件の検証結果では既存の重みを上回らなかったため、更新を見送りました。`,
      sampleSize: entry.sampleSize ?? null,
      oldAccuracy: entry.oldAccuracy ?? null, newAccuracy: entry.newAccuracy ?? null,
    };
  }
  const oldW = entry.oldWeights || {};
  const newW = entry.newWeights || {};
  const keys = Object.keys(WEIGHT_LABELS_JA);
  const bullets = keys.map((k) => describeOneWeightChange(k, oldW[k], newW[k])).filter(Boolean);
  // v66: モデルの形(加法/乗法)が切り替わった日は、それを最初に開示する
  const formOf = (w) => (w && w.modelForm === "mult" ? "mult" : "add");
  if (formOf(oldW) !== formOf(newW)) {
    bullets.unshift(formOf(newW) === "mult"
      ? "✓ 予測の計算の形を「掛け算(乗法)モデル」へ切り替えました(検証データで従来の足し算モデルを上回ったため。効果が割合で効く統計の標準形です)"
      : "✓ 予測の計算の形を「足し算(加法)モデル」へ戻しました(検証データでこちらが上回ったため)");
  }
  const accUp = typeof entry.oldAccuracy === "number" && typeof entry.newAccuracy === "number";
  // ---- v102: 採用の理由は、実際に通った関門に合わせて書く ----
  //   v100 の関門(検証 LogLoss)と v102 の関門(交差検証)は「確率の質(LogLoss)の改善」で採用を決める。
  //   的中率は「下がりすぎていないこと」を見るだけなので、横ばい・微減でも採用され得る。
  //   そのとき従来の文(「的中率が◯%→◯%に上がったため」)を出すと、事実と違うことを書いてしまう。
  //   LogLoss の前後が記録にある採用は、LogLoss を理由に書き、的中率は事実として添える。
  const llOk = typeof entry.oldLogLoss === "number" && typeof entry.newLogLoss === "number";
  const accNoteJa = accUp ? `的中率は${entry.oldAccuracy}%→${entry.newAccuracy}%でした。` : "";
  let reason;
  if (methodName === "corpus_check_revert") {
    // v105: 取り消しは「過去試合で悪化した」ことが理由。記録にある理由(note)をそのまま出す
    reason = entry.note || `自社の記録で学んだ重みが、過去試合で悪化したため取り消しました(${methodLabelJa})。`;
  } else if (entry.gate === "cv" && llOk && methodName !== "challenger_promoted" && methodName !== "draw_by_league") {
    reason = `検証${entry.sampleSize ?? "?"}件の交差検証で、確率の質を表す LogLoss(小さいほど良い)が${entry.oldLogLoss}→${entry.newLogLoss}に改善したため(${methodLabelJa})。${accNoteJa}`;
  } else if (entry.gate === "logloss" && llOk) {
    reason = `検証${entry.sampleSize ?? "?"}件で、確率の質を表す LogLoss(小さいほど良い)が${entry.oldLogLoss}→${entry.newLogLoss}に改善したため(${methodLabelJa})。${accNoteJa}`;
  } else if (methodName === "market_blend" || methodName === "apifb_blend") {
    // ブレンドの比率の変更は、的中率ではなく検証の NLL で決めている。記録にある理由(note)をそのまま出す
    reason = entry.note || `検証の結果、こちらの比率の方が確率の質が良かったため(${methodLabelJa})。`;
  } else if (methodName === "challenger_promoted" || methodName === "draw_by_league") {
    // v103: 交代・引き分けの調整は、実測の比較で決めている。記録にある理由(note)をそのまま出す
    reason = entry.note || `実測の比較で、こちらの方が確率の質が良かったため。`;
  } else {
    reason = accUp
      ? `直近${entry.sampleSize ?? "?"}試合の検証結果で、的中率が${entry.oldAccuracy}%→${entry.newAccuracy}%に上がったため(${methodLabelJa})。`
      : `直近の検証結果でこちらの重みの方が的中率が高かったため(${methodLabelJa})。`;
  }
  return {
    date: entry.date, method: entry.method, methodLabelJa, adopted: true,
    bullets: bullets.length ? bullets
      : methodName === "draw_by_league" ? ["✓ リーグ群別の引き分けの調整を更新しました"]
      : ["✓ 重みの数値を微調整しました(表示閾値未満の小さな変化)"],
    reason,
    sampleSize: entry.sampleSize ?? null,
    oldAccuracy: entry.oldAccuracy ?? null, newAccuracy: entry.newAccuracy ?? null,
  };
}

// weights:historyの配列(古い→新しい順を想定。RPUSHで積んでいるためRedisの
// LRANGEはそのまま古い→新しい順になる)から、実際に採用された(adopted:true)
// 変更だけを新しい順に抽出して返す。「昨日の学習」ウィジェット用。
function buildLearningSummary(historyEntries, limit) {
  const list = (historyEntries || []).map(describeWeightsHistoryEntry).filter(Boolean);
  const adopted = list.filter((e) => e.adopted).reverse();
  return adopted.slice(0, limit || 5);
}

// ---- 2026年8月・Failure Learning(ご要望①): 「何故外れたのか」を分類する ----
// 従来のサイクル(試合終了→正解/不正解→重み更新)は、外れた事実を数として
// 数えるだけで「何が原因で外れたのか」を一切言語化していなかった(正直な
// ギャップ)。ここでは、その予測を行った時点で実際に計算されていた特徴量
// (features)と、その時点で使っていた重み(weightsSnapshot)だけを根拠に、
// 機械的に(LLMを使わず)原因を分類する。でっち上げを避けるため、判定は
// 次の2パターンのみに限定する:
//   ①「重視しすぎた」: その特徴量が予測した方向に強く効いていた(重みが
//     一定以上ある)のに、実際の結果はその方向ではなかった。
//   ②「軽視した」: 実際の結果の方向を示す特徴量の値はあったのに、その
//     特徴量の重みがほぼ0(＝まだ学習で重視されていなかった)ため、
//     予測に反映されていなかった。
// どちらにも当てはまらない場合(v1のみの古いレコード等、拡張特徴量が無い場合を
// 含む)は、正直に「セットプレー・スタメン発表・審判の判定など、現在の
// モデルが数値化していない要因の影響」という限界を明示する(存在しない
// 原因をでっち上げない)。
const FAILURE_REASON_LABELS_JA = {
  home_bonus_overweighted: "ホーム補正が強すぎた",
  data_missing: "予想時にデータが足りなかった", // v98
  squadRatingDiff_overweighted: "主力選手の評価点を重視しすぎた",
  squadRatingDiff_underweighted: "主力選手の評価点を軽視した",
  formDiff_overweighted: "直近フォームを重視しすぎた",
  formDiff_underweighted: "直近フォームを軽視した",
  goalRateDiff_overweighted: "得点力・失点率を重視しすぎた",
  goalRateDiff_underweighted: "得点力・失点率を軽視した",
  injuryDiff_overweighted: "怪我人を重視しすぎた",
  injuryDiff_underweighted: "怪我人を軽視した",
  standingsDiff_overweighted: "順位・勝点を重視しすぎた",
  standingsDiff_underweighted: "順位・勝点を軽視した",
  headToHeadDiff_overweighted: "過去対戦を重視しすぎた",
  headToHeadDiff_underweighted: "過去対戦を軽視した",
  fatigueDiff_overweighted: "過密日程を重視しすぎた",
  fatigueDiff_underweighted: "過密日程を軽視した",
  venueDiff_overweighted: "ホーム/アウェイ別の成績を重視しすぎた",
  venueDiff_underweighted: "ホーム/アウェイ別の成績を軽視した",
  suspensionDiff_overweighted: "出場停止者を重視しすぎた",
  suspensionDiff_underweighted: "出場停止者を軽視した",
  xgDiff_overweighted: "xG(期待得点)を重視しすぎた",
  xgDiff_underweighted: "xG(期待得点)との差を見逃した",
  topScorerDiff_overweighted: "エースの得点力を重視しすぎた",
  topScorerDiff_underweighted: "エースの得点力を軽視した",
  // v105(重みが付いたあとにだけ出る。下の classifyFailureReasons を参照)
  ownEloDiff_overweighted: "地力(自前Elo)を重視しすぎた",
  ownEloDiff_underweighted: "地力(自前Elo)を軽視した",
  restDiff_overweighted: "休養日数の差を重視しすぎた",
  restDiff_underweighted: "休養日数の差を軽視した",
  euroLoadDiff_overweighted: "欧州カップ戦の疲れを重視しすぎた",
  euroLoadDiff_underweighted: "欧州カップ戦の疲れを軽視した",
  stakesDiff_overweighted: "終盤の優勝・下位争いを重視しすぎた",
  stakesDiff_underweighted: "終盤の優勝・下位争いを軽視した",
  managerNewDiff_overweighted: "監督交代の直後を重視しすぎた",
  managerNewDiff_underweighted: "監督交代の直後を軽視した",
  xiRatingDiff_overweighted: "先発11人の評価点を重視しすぎた",
  xiRatingDiff_underweighted: "先発11人の評価点を軽視した",
  unmodeled_factors: "セットプレー・スタメン発表・審判の判定など、現在のモデルが数値化していない要因の影響",
};

const OUTCOME_SIGN = { home: 1, away: -1, draw: 0 };

/**
 * @param {object} record - learn:ownpred:<fixtureId> の1件(resolved済み・resultが確定済み)
 * @param {object} weightsUsed - その予測を行った時点の重み(record.weightsSnapshot)
 * @returns {Array<{id, labelJa, detail}>} 的中していれば空配列
 */
function classifyFailureReasons(record, weightsUsed) {
  if (!record || record.correct || !record.actualWinner || !record.predictedWinner) return [];
  const weights = weightsUsed || record.weightsSnapshot || EXTENDED_DEFAULT_WEIGHTS;
  const predictedSign = OUTCOME_SIGN[record.predictedWinner] ?? 0;
  const actualSign = OUTCOME_SIGN[record.actualWinner] ?? 0;
  const outcomeLabelJa = (w) => (w === "home" ? "ホーム勝利" : w === "away" ? "アウェイ勝利" : "引き分け");
  const reasons = [];

  const homeBiasMag = (weights.homeBase ?? 0) - (weights.awayBase ?? 0);
  if (predictedSign > 0 && actualSign <= 0 && homeBiasMag >= 0.3) {
    reasons.push({
      id: "home_bonus_overweighted",
      labelJa: FAILURE_REASON_LABELS_JA.home_bonus_overweighted,
      detail: `ホームアドバンテージ(基礎値の差+${homeBiasMag.toFixed(2)})の影響でホームチーム優位と予想しましたが、実際は${outcomeLabelJa(record.actualWinner)}でした。`,
    });
  }

  const features = record.features;
  if (features && typeof features === "object") {
    for (const [fKey, wKey] of Object.entries(FEATURE_WEIGHT_MAP)) {
      const fVal = features[fKey] || 0;
      const wVal = weights[wKey] || 0;
      const contributionSign = Math.sign(fVal * wVal);
      const featureSign = Math.sign(fVal);
      const labelJa = FEATURE_LABELS_JA[fKey];

      if (contributionSign !== 0 && contributionSign === predictedSign && predictedSign !== actualSign && Math.abs(wVal) >= 0.05) {
        reasons.push({
          id: `${fKey}_overweighted`,
          labelJa: FAILURE_REASON_LABELS_JA[`${fKey}_overweighted`] || `${labelJa}を重視しすぎた`,
          detail: `${labelJa}の差(${fVal.toFixed(2)})を根拠に予想しましたが、実際の結果(${outcomeLabelJa(record.actualWinner)})はそれを裏付けませんでした。`,
        });
      }
      // v105: 新しい特徴量は、関門で重みが付くまで(重みがちょうど 0 のあいだ)「軽視した」に数えない。
      //   重み 0 は「まだ採用を確かめていない」という意味で、「学んだ結果、軽く見た」ではないため(よく外す理由が、新しい特徴量で埋まらないように)。
      if (V105_FEATURE_KEYS.includes(fKey) && wVal === 0) continue;
      if (featureSign !== 0 && featureSign === actualSign && actualSign !== predictedSign && Math.abs(wVal) < 0.03) {
        reasons.push({
          id: `${fKey}_underweighted`,
          labelJa: FAILURE_REASON_LABELS_JA[`${fKey}_underweighted`] || `${labelJa}を軽視した`,
          detail: `${labelJa}の差(${fVal.toFixed(2)})は実際の結果(${outcomeLabelJa(record.actualWinner)})の方向を示していましたが、モデルはこの要素をまだ十分に学習していませんでした。`,
        });
      }
    }
  }

  // ---- v98: 予想時に欠けていたデータを「外れ理由」として正式に扱う ----
  //   missingFeatures(v98以降のレコードに保存)に1つでも特徴量があれば、
  //   「データが足りなかった」を理由に加える。翌日の学習計画(learningAgenda)が
  //   この理由を集計し、欠けていたチームのデータ取得を優先する。
  //   v105.1: 取りに行っても埋まらないもの(止まっている提供元のクラブElo・得点ランキングに該当の選手がいない)は数えない。
  const missing = fetchableMissingOf(record);
  if (missing.length) {
    const labels = missing.map((k) => FEATURE_LABELS_JA[k]);
    reasons.push({
      id: "data_missing",
      labelJa: FAILURE_REASON_LABELS_JA.data_missing,
      basis: 2, // v105.1 の数え方で付けた印(集計が、これより前の数え方のものと区別する)
      missingFeatures: missing.slice(),
      detail: `${labels.join("・")}のデータが予想時に取得できておらず、これらを考慮せずに予想していました(欠けていたデータは翌日の収集で優先的に取りに行きます)。`,
    });
  }

  if (!reasons.length) {
    reasons.push({
      id: "unmodeled_factors",
      labelJa: FAILURE_REASON_LABELS_JA.unmodeled_factors,
      detail: "セットプレーの流れ・審判の判定・スタメン発表直前の変更など、現在のモデルが数値化していない要因が結果に影響した可能性があります。",
    });
  }

  // v98: 「データ不足」は上位3件の枠とは別に必ず残す(翌日の取得計画の材料になるため)
  const primary = reasons.filter((r) => r.id !== "data_missing").slice(0, 3);
  const dataMissing = reasons.find((r) => r.id === "data_missing");
  return dataMissing ? [...primary, dataMissing] : primary;
}

// ---- 2026年8月・優先順位③「Failure Learningを本格化してください」 ----
// ご要望原文: 「ホーム補正が強すぎた/怪我を軽視した/スタメン変更を見逃した/
// フォーメーション相性を考慮しなかった/監督交代を考慮しなかった/xGとの差を
// 見逃した など、必ず原因を分析してください」。
//
// classifyFailureReasons は「モデルが持っている特徴量の重み」からしか原因を
// 出せないため、モデルに入っていない事情(監督交代・スタメン変更など)は
// 永久に "unmodeled_factors"(数値化していない要因)としか言えなかった。
// そこで、予測時点に記録しておいた文脈(predictionContext)と、試合後に判明した
// 事実(resolvedContext)を突き合わせて、モデルの外側の原因を特定する関数を追加する。
//
// でっち上げ防止の原則(重要):
//   ・「予測時点で分かっていたこと」と「試合後に判明したこと」が
//     実際に食い違っている場合にだけ理由を立てる。
//   ・文脈が記録されていない(古いレコード等)場合は、無理に推測せず何も返さない。
const CONTEXTUAL_FAILURE_LABELS_JA = {
  xg_goal_gap_missed: "xG(チャンスの質)との食い違いを見逃した",
  coach_change_ignored: "監督交代を考慮できなかった",
  formation_change_missed: "フォーメーション変更を見逃した",
  lineup_disruption_missed: "スタメンの大幅な入れ替わりを見逃した",
};

/**
 * モデルの外側にある原因を、予測時点の文脈と試合後の事実の差から特定する。
 * @param {object} record - resolved済みのlearn:ownpredレコード
 * @param {object} resolved - 試合後に判明した文脈
 *   { homeCoachName, awayCoachName, homeFormation, awayFormation, homeLineupNames, awayLineupNames }
 * @returns {Array<{id, labelJa, detail}>} 当たっていた場合・文脈が無い場合は空配列
 */
function classifyContextualFailureReasons(record, resolved) {
  if (!record || record.correct !== false) return [];
  const reasons = [];
  const ctx = record.predictionContext || null;
  const after = resolved || null;

  // ① xGとの食い違い(モデル内の特徴量だけで判定できるので、文脈が無くても使える)
  //    実際の得点力(goalRateDiff)とxG(xgDiff)が逆を向いていたのに、
  //    得点力の方を信じて外した場合。「最近よく点が入っていたのは幸運で、
  //    チャンスの質は伴っていなかった」という典型的な読み違い。
  const f = record.features || {};
  const goalSign = Math.sign(f.goalRateDiff || 0);
  const xgSign = Math.sign(f.xgDiff || 0);
  const predSign = record.predictedWinner === "home" ? 1 : record.predictedWinner === "away" ? -1 : 0;
  if (goalSign !== 0 && xgSign !== 0 && goalSign !== xgSign && predSign === goalSign) {
    reasons.push({
      id: "xg_goal_gap_missed",
      labelJa: CONTEXTUAL_FAILURE_LABELS_JA.xg_goal_gap_missed,
      detail: `実際の得点力の差(${(f.goalRateDiff || 0).toFixed(2)})とxG(チャンスの質)の差(${(f.xgDiff || 0).toFixed(2)})が逆を向いていましたが、実際の得点の方を信じて予想し、外れました。得点が続いていたのは一時的な幸運だった可能性があります。`,
    });
  }

  if (!ctx || !after) return reasons.slice(0, 3);

  // ② 監督交代: 予測時点の監督名と、試合時点の監督名が違う
  for (const side of ["home", "away"]) {
    const before = ctx[`${side}CoachName`];
    const now = after[`${side}CoachName`];
    if (before && now && before !== now) {
      reasons.push({
        id: "coach_change_ignored",
        labelJa: CONTEXTUAL_FAILURE_LABELS_JA.coach_change_ignored,
        detail: `${side === "home" ? "ホーム" : "アウェイ"}チームの監督が予測時点の「${before}」から試合時点では「${now}」に代わっていました。監督交代直後はチームの戦い方が大きく変わることがありますが、予測モデルはこれを数値として扱えていません。`,
      });
      break; // 同じ理由を両チーム分並べない
    }
  }

  // ③ フォーメーション変更: 予測時点に想定していた布陣と、実際の布陣が違う
  for (const side of ["home", "away"]) {
    const before = ctx[`${side}Formation`];
    const now = after[`${side}Formation`];
    if (before && now && before !== now) {
      reasons.push({
        id: "formation_change_missed",
        labelJa: CONTEXTUAL_FAILURE_LABELS_JA.formation_change_missed,
        detail: `${side === "home" ? "ホーム" : "アウェイ"}チームの布陣が、直近の${before}から実際の試合では${now}に変わっていました。`,
      });
      break;
    }
  }

  // ④ スタメンの大幅な入れ替わり: 予測時点の主力と実際の先発の重なりが少ない
  for (const side of ["home", "away"]) {
    const before = ctx[`${side}LineupNames`];
    const now = after[`${side}LineupNames`];
    if (Array.isArray(before) && Array.isArray(now) && before.length >= 5 && now.length >= 5) {
      const nowSet = new Set(now);
      const kept = before.filter((n) => nowSet.has(n)).length;
      const changed = before.length - kept;
      if (changed >= Math.ceil(before.length / 2)) {
        reasons.push({
          id: "lineup_disruption_missed",
          labelJa: CONTEXTUAL_FAILURE_LABELS_JA.lineup_disruption_missed,
          detail: `${side === "home" ? "ホーム" : "アウェイ"}チームの先発が、直近の試合から${changed}人入れ替わっていました(${before.length}人中)。主力を温存するターンオーバーは結果を大きく変えることがあります。`,
        });
        break;
      }
    }
  }

  return reasons.slice(0, 3);
}

// ---- 2026年8月・完全自動Learning Cycle ⑧「成功した理由も分析」 ----
// これまでは「外した理由」しか言語化しておらず、当たった時は数を数えるだけだった。
// 人間のアナリストは当たった時も「なぜ当たったのか」を確認して自分の判断基準を
// 強化するため、同じことをAIにもさせる。
//
// でっち上げ防止: 失敗分析と完全に対称な条件だけで判定する。
//   「その特徴量が予測した方向に効いていて(重みが一定以上)、実際の結果も
//     その方向だった」場合のみ「正しく評価できた要因」とみなす。
// 該当が1つも無い場合は、無理に理由を作らず「単一の決定的な要因は特定できない
// (モデル全体の総合判断が当たった)」と正直に返す。
const SUCCESS_REASON_LABELS_JA = {
  home_bonus_worked: "ホームアドバンテージを正しく評価できた",
  formDiff_worked: "直近フォームの差を正しく評価できた",
  goalRateDiff_worked: "得点力・失点率の差を正しく評価できた",
  injuryDiff_worked: "怪我人の影響を正しく評価できた",
  standingsDiff_worked: "順位・勝点の差を正しく評価できた",
  headToHeadDiff_worked: "過去対戦の傾向を正しく評価できた",
  fatigueDiff_worked: "過密日程(疲労)の影響を正しく評価できた",
  venueDiff_worked: "ホーム/アウェイ別の成績を正しく評価できた",
  suspensionDiff_worked: "出場停止者の影響を正しく評価できた",
  xgDiff_worked: "xG(期待得点)の質を正しく評価できた",
  topScorerDiff_worked: "エースの得点力を正しく評価できた",
  // v105
  ownEloDiff_worked: "地力(自前Elo)の差を正しく評価できた",
  restDiff_worked: "休養日数の差を正しく評価できた",
  euroLoadDiff_worked: "欧州カップ戦の疲れを正しく評価できた",
  stakesDiff_worked: "終盤の優勝・下位争いを正しく評価できた",
  managerNewDiff_worked: "監督交代の直後の影響を正しく評価できた",
  xiRatingDiff_worked: "先発11人の評価点の差を正しく評価できた",
  overall_judgement: "モデル全体の総合判断が当たった(単一の決定的な要因は特定できません)",
};

/**
 * 的中した予測について「なぜ当たったのか」を分類する。
 * @param {object} record - resolved済みのlearn:ownpredレコード
 * @param {object} weightsUsed - 予測時点の重み
 * @returns {Array<{id, labelJa, detail}>} 外れていれば空配列
 */
function classifySuccessReasons(record, weightsUsed) {
  if (!record || record.correct !== true || !record.actualWinner || !record.predictedWinner) return [];
  const weights = weightsUsed || record.weightsSnapshot || EXTENDED_DEFAULT_WEIGHTS;
  const actualSign = OUTCOME_SIGN[record.actualWinner] ?? 0;
  const outcomeLabelJa = (w) => (w === "home" ? "ホーム勝利" : w === "away" ? "アウェイ勝利" : "引き分け");
  const reasons = [];

  const homeBiasMag = (weights.homeBase ?? 0) - (weights.awayBase ?? 0);
  if (actualSign > 0 && homeBiasMag >= 0.3) {
    reasons.push({
      id: "home_bonus_worked",
      labelJa: SUCCESS_REASON_LABELS_JA.home_bonus_worked,
      detail: `ホームアドバンテージ(基礎値の差+${homeBiasMag.toFixed(2)})を見込んでホーム優位と予想し、実際に${outcomeLabelJa(record.actualWinner)}になりました。`,
    });
  }

  const features = record.features;
  if (features && typeof features === "object") {
    for (const [fKey, wKey] of Object.entries(FEATURE_WEIGHT_MAP)) {
      const fVal = features[fKey] || 0;
      const wVal = weights[wKey] || 0;
      const contributionSign = Math.sign(fVal * wVal);
      const labelJa = FEATURE_LABELS_JA[fKey];
      // 失敗分析の「重視しすぎた」と対称: 予測方向に効いていて、結果もその方向だった
      if (contributionSign !== 0 && contributionSign === actualSign && Math.abs(wVal) >= 0.05) {
        reasons.push({
          id: `${fKey}_worked`,
          labelJa: SUCCESS_REASON_LABELS_JA[`${fKey}_worked`] || `${labelJa}を正しく評価できた`,
          detail: `${labelJa}の差(${fVal.toFixed(2)})を根拠に予想し、実際の結果(${outcomeLabelJa(record.actualWinner)})もその方向でした。`,
        });
      }
    }
  }

  if (!reasons.length) {
    reasons.push({
      id: "overall_judgement",
      labelJa: SUCCESS_REASON_LABELS_JA.overall_judgement,
      detail: "個々の要素では決め手を特定できませんでしたが、複数要素を総合した予測が結果と一致しました。",
    });
  }
  return reasons.slice(0, 3);
}

// 成功理由も失敗理由と同じ形式で頻度集計する(「最近うまくいっている判断基準」)。
function summarizeSuccessReasons(records, limit) {
  const counts = new Map();
  for (const r of records || []) {
    if (!r || r.correct !== true || !Array.isArray(r.successReasons)) continue;
    for (const reason of r.successReasons) {
      if (!reason || !reason.id) continue;
      const cur = counts.get(reason.id) || { id: reason.id, labelJa: reason.labelJa, count: 0 };
      cur.count++;
      counts.set(reason.id, cur);
    }
  }
  return [...counts.values()].sort((a, b) => b.count - a.count).slice(0, limit || 5);
}

// 直近の解決済み予測(learn:ownpred:recentなど)の failureReasons を横断集計し、
// 「最近よく外れる原因」を頻度順に返す(AIの成長レポート・議論モードの根拠に使う)。
function summarizeFailureReasons(records, limit) {
  const counts = new Map();
  for (const r of records || []) {
    if (!r || r.correct !== false || !Array.isArray(r.failureReasons)) continue;
    for (const reason of countableFailureReasons(r.failureReasons)) { // v105.1: 古い数え方の「データ不足」(クラブElo・得点ランキングだけ)は数えない
      if (!reason || !reason.id) continue;
      const prev = counts.get(reason.id) || { id: reason.id, labelJa: reason.labelJa, count: 0 };
      prev.count += 1;
      counts.set(reason.id, prev);
    }
  }
  return Array.from(counts.values()).sort((a, b) => b.count - a.count).slice(0, limit || 5);
}

// ---- 2026年8月18日・v50「市場ブレンド」(利用者の選択②) ----
// 最終確率 = (1−w)×自前モデルの確率 + w×市場(オッズ)の含意確率。
// wは「オッズ付きで答え合わせ済みの自前記録」から学習する。市場は実測53〜55%
// 当てるため、混ぜるほど的中率は市場へ近づく。その分「市場の受け売り」に
// 近づくので、wと内訳は必ず画面で開示する(呼び出し側の責務)。

/** 記録から (自前確率, 市場確率, 実際の結果) の組を取り出す。使えない記録はnull。 */
function blendSampleOf(r) {
  if (!r || !r.resolved || !r.actualWinner || !r.marketImplied) return null;
  if (!Number.isFinite(r.homeLambda) || !Number.isFinite(r.awayLambda)) return null;
  const m = r.marketImplied;
  if (!Number.isFinite(m.homePct) || !Number.isFinite(m.drawPct) || !Number.isFinite(m.awayPct)) return null;
  const p = computeMatchProbabilitiesRaw(r.homeLambda, r.awayLambda, undefined,
    Number.isFinite(r.weightsSnapshot && r.weightsSnapshot.rho) ? r.weightsSnapshot.rho : 0);
  return {
    model: { home: p.homeWin, draw: p.draw, away: p.awayWin },
    market: { home: m.homePct / 100, draw: m.drawPct / 100, away: m.awayPct / 100 },
    actual: r.actualWinner,
  };
}

/** wを混ぜた確率(正規化済み)。marketが無ければmodelをそのまま返す。 */
function blendProbs(model, market, w) {
  if (!market || !w) return { ...model };
  const home = (1 - w) * model.home + w * market.home;
  const draw = (1 - w) * model.draw + w * market.draw;
  const away = (1 - w) * model.away + w * market.away;
  const total = home + draw + away || 1;
  return { home: home / total, draw: draw / total, away: away / total };
}

/**
 * 市場ブレンド比 w を学習する。
 * ・時系列で前70%を学習・後30%を検証に分け、検証NLLが w=0 を上回った場合だけ採用
 *   (既存の重み学習と同じ「迷ったら現状維持」の関門)。
 * ・グリッド探索(0〜0.9・0.05刻み)。データが少なければ正直に見送る。
 */
function fitMarketBlendHoldout(records, opts) {
  const MIN_SAMPLES = (opts && opts.minSamples) || 40;
  const samples = (records || []).map(blendSampleOf).filter(Boolean);
  if (samples.length < MIN_SAMPLES) {
    return { adopted: false, w: 0, samples: samples.length, reasonJa: `オッズ付きで答え合わせ済みの記録が${samples.length}件で、ブレンド学習に必要な${MIN_SAMPLES}件に達していません(記録が貯まれば自動で学習します)。` };
  }
  const split = Math.floor(samples.length * 0.7);
  const train = samples.slice(0, split);
  const valid = samples.slice(split);
  if (valid.length < 10) {
    return { adopted: false, w: 0, samples: samples.length, reasonJa: `検証用が${valid.length}件で不足しています。` };
  }
  const EPS = 1e-9;
  const nllOf = (set, w) => set.reduce((s, x) =>
    s - Math.log(Math.max(EPS, blendProbs(x.model, x.market, w)[x.actual])), 0) / set.length;
  let bestW = 0, bestTrainNll = nllOf(train, 0);
  for (let w = 0.05; w <= 0.901; w += 0.05) {
    const nll = nllOf(train, w);
    if (nll < bestTrainNll) { bestTrainNll = nll; bestW = Math.round(w * 100) / 100; }
  }
  const validBase = nllOf(valid, 0);
  const validBest = nllOf(valid, bestW);
  const accOf = (set, w) => set.filter((x) => {
    const p = blendProbs(x.model, x.market, w);
    const pick = p.home >= p.draw && p.home >= p.away ? "home" : p.away >= p.draw ? "away" : "draw";
    return pick === x.actual;
  }).length / set.length;
  // ---- v101: 市場比率ごとの正確さの曲線(開示用) ----
  //   「AIの比率を上げると確率の質がどれだけ落ちるか/上がるか」を推測ではなく実測で見せる。
  //   w=1.0(市場単独)は参考値として載せる(採用の上限は従来どおり 0.9。AIを混ぜない予想は出さない)。
  const r4 = (v) => Math.round(v * 10000) / 10000;
  const curve = [];
  for (let w10 = 0; w10 <= 10; w10++) {
    const w = w10 / 10;
    curve.push({ w, trainNll: r4(nllOf(train, w)), validNll: r4(nllOf(valid, w)), validAccPct: Math.round(accOf(valid, w) * 1000) / 10 });
  }
  const marketAloneValidNll = r4(nllOf(valid, 1));
  if (bestW === 0 || validBest >= validBase) {
    return {
      adopted: false, w: 0, samples: samples.length, bestTrainW: bestW,
      validNllBase: Math.round(validBase * 10000) / 10000, validNllBest: Math.round(validBest * 10000) / 10000,
      curve, marketAloneValidNll,
      reasonJa: bestW === 0
        ? "学習データ上も自前モデル単独が最良だったため、ブレンドは使いません。"
        : `検証データでブレンド(w=${bestW})が自前モデル単独を上回らなかったため、採用を見送りました(迷ったら現状維持)。`,
    };
  }
  return {
    adopted: true, w: bestW, samples: samples.length,
    validNllBase: Math.round(validBase * 10000) / 10000,
    validNllBest: Math.round(validBest * 10000) / 10000,
    validAccBasePct: Math.round(accOf(valid, 0) * 1000) / 10,
    validAccBestPct: Math.round(accOf(valid, bestW) * 1000) / 10,
    curve, marketAloneValidNll,
    reasonJa: `検証${valid.length}件でブレンド(市場${Math.round(bestW * 100)}%+AI${Math.round((1 - bestW) * 100)}%)がNLL ${Math.round(validBase * 10000) / 10000}→${Math.round(validBest * 10000) / 10000}へ改善したため採用しました。`,
  };
}

/* ============================================================================
 * v102(2026年11月17日): 市場ブレンドの比率 w を「時系列の前向き検証」で決める
 * ----------------------------------------------------------------------------
 * ■ v101 までの決め方(上の fitMarketBlendHoldout)で起きていたこと(本番実測)
 *   古い7割で最良の w を選び、新しい3割で「AI単独より良いか」だけを確かめていた。
 *   実測では、古い7割の最良は w=0.9、新しい3割の最良は w=0.5 と食い違ったまま 0.9 が使われ続けていた。
 *   「どの w が良いか」を、1回きりの分け方の片側だけで決めていたのが原因。
 *
 * ■ ここでの決め方
 *   記録を時系列の順に5つの区間に分ける。w には学習するものが無い(確率は予想時点のものを使う)ので、
 *   「過去の区間で最良だった w を、次の区間で試す」を4回くり返して束ねれば、決め方そのものの成績が標本外で測れる。
 *   ① 決め方A(全部の過去で選ぶ)と、決め方B(直近の2区間だけで選ぶ)を、同じ試合で比べる。
 *      B が A より z≥2.33 で良いとき(=最近は市場と AI の力関係が変わった、とはっきり言えるとき)だけ B を使う。ふだんは A。
 *   ② 選んだ決め方の束ねた成績を、AI単独(w=0)と比べる。「迷ったら現状維持」を、いまの状態を基準にして当てはめる:
 *        いまブレンドしていない(w=0)  … 改善が z≥1.64 で確かめられたときだけ、ブレンドを始める
 *        いまブレンドしている(w>0)    … 悪化が z≤−1.64 で確かめられるまではやめない。
 *                                       比率は、改善が見えているかどうかに関わらず、下の③の値に更新する
 *                                       (「いまの比率」に固定しない。いまの比率そのものが悪い場合に居座らせないため)
 *      (v101 までは、新しい3割でたまたま負けた日に w が 0 に戻り得た。予想の出方が1日で大きく変わるのを防ぐ)
 *   ③ 実際に使う w は、選んだ決め方を全部の記録に当てたもの(A=全件で最良の w/B=直近の2区間で最良の w)。上限は 0.9 のまま。
 *      ただし、いまの比率との差がごく小さい(同じ記録での NLL の差が 0.0005 未満)ときは、いまの比率を変えない
 *      (隣り合う比率のあいだを日ごとに行ったり来たりさせない。v71 の減衰率・v87 のホーム有利と同じ幅)。
 *   開示用の曲線(curve)は v101 と同じ形(古い7割・新しい3割)で残し、全件での値(allNll)を足す。
 * ========================================================================== */
function fitMarketBlendCv(records, opts) {
  const o = opts || {};
  const MIN_SAMPLES = o.minSamples || 40;
  const FOLDS = 5;
  const MIN_Z = Number.isFinite(o.minZ) ? o.minZ : 1.64;               // ブレンドを始める/やめるのに必要な確からしさ
  const MIN_Z_RECENT = Number.isFinite(o.minZRecent) ? o.minZRecent : 2.33; // 「直近だけで選ぶ」に切り替えるのに必要な確からしさ
  const currentW = Number.isFinite(o.currentW) && o.currentW > 0 ? Math.min(0.9, o.currentW) : 0; // いま使っている比率(分からなければ 0)
  const samples = (records || []).map(blendSampleOf).filter(Boolean);
  if (samples.length < MIN_SAMPLES) {
    return { adopted: false, w: 0, samples: samples.length, mode: "cv", reasonJa: `オッズ付きで答え合わせ済みの記録が${samples.length}件で、ブレンド学習に必要な${MIN_SAMPLES}件に達していません(記録が貯まれば自動で学習します)。` };
  }
  const n = samples.length;
  const EPS = 1e-9;
  const r4 = (v) => Math.round(v * 10000) / 10000;
  const GRID = [];
  for (let g = 0; g <= 18; g++) GRID.push(Math.round(g * 5) / 100); // 0, 0.05, …, 0.9(採用の上限は 0.9)
  const lossOf = (x, w) => -Math.log(Math.max(EPS, blendProbs(x.model, x.market, w)[x.actual]));
  // 損失の表: loss[g][i] = 比率 GRID[g] で i 番めの試合を予想したときの損失
  const loss = GRID.map((w) => samples.map((x) => lossOf(x, w)));
  const meanOver = (g, from, to) => { let sum = 0; for (let i = from; i < to; i++) sum += loss[g][i]; return to > from ? sum / (to - from) : Infinity; };
  // 同点なら小さい w(市場を混ぜすぎない側)を選ぶ。従来と同じ
  const argminOver = (from, to) => { let best = 0, bestV = meanOver(0, from, to); for (let g = 1; g < GRID.length; g++) { const v = meanOver(g, from, to); if (v < bestV) { bestV = v; best = g; } } return best; };
  const blocks = [];
  for (let k = 0; k < FOLDS; k++) blocks.push([Math.floor((n * k) / FOLDS), Math.floor((n * (k + 1)) / FOLDS)]);
  const pooled = (diffs) => {
    const m = diffs.length;
    if (!m) return { n: 0, gain: null, z: null };
    let sum = 0; for (const d of diffs) sum += d;
    const mean = sum / m;
    let ss = 0; for (const d of diffs) ss += (d - mean) * (d - mean);
    const se = m > 1 ? Math.sqrt(ss / (m - 1) / m) : 0;
    return { n: m, gain: mean, z: se > 0 ? mean / se : (mean > 0 ? Infinity : 0) };
  };
  // ---- 前向きの検証(区間2〜5) ----
  const dAiVsA = [], dAiVsB = [], dAVsB = [];
  let sumAi = 0, sumA = 0, sumB = 0;
  const perBlock = [];
  for (let k = 1; k < FOLDS; k++) {
    const [vs, ve] = blocks[k];
    const gA = argminOver(0, vs);
    const gB = argminOver(blocks[Math.max(0, k - 2)][0], vs);
    for (let i = vs; i < ve; i++) {
      const lAi = loss[0][i], lA = loss[gA][i], lB = loss[gB][i];
      dAiVsA.push(lAi - lA); dAiVsB.push(lAi - lB); dAVsB.push(lA - lB);
      sumAi += lAi; sumA += lA; sumB += lB;
    }
    perBlock.push({ block: k + 1, size: ve - vs, wFromAllPast: GRID[gA], wFromRecent: GRID[gB], bestWInBlock: GRID[argminOver(vs, ve)] });
  }
  const nOof = dAiVsA.length;
  const stRecent = pooled(dAVsB);
  const useRecent = stRecent.gain !== null && stRecent.gain > 0 && stRecent.z >= MIN_Z_RECENT;
  const stAi = pooled(useRecent ? dAiVsB : dAiVsA);
  const oofBase = nOof ? sumAi / nOof : null;
  const oofBest = nOof ? (useRecent ? sumB : sumA) / nOof : null;
  // ---- 実際に使う w(選んだ決め方を、全部の記録に当てる) ----
  const gFinal = useRecent ? argminOver(blocks[FOLDS - 2][0], n) : argminOver(0, n);
  const bestW = GRID[gFinal];
  // ---- 開示用の曲線(v101 と同じ形: 古い7割・新しい3割。+ 全件) ----
  const split = Math.floor(n * 0.7);
  const train = samples.slice(0, split), valid = samples.slice(split);
  const nllOf = (set, w) => (set.length ? set.reduce((acc, x) => acc + lossOf(x, w), 0) / set.length : null);
  const accOf = (set, w) => (set.length ? set.filter((x) => {
    const p = blendProbs(x.model, x.market, w);
    const pick = p.home >= p.draw && p.home >= p.away ? "home" : p.away >= p.draw ? "away" : "draw";
    return pick === x.actual;
  }).length / set.length : null);
  const curve = [];
  for (let w10 = 0; w10 <= 10; w10++) {
    const w = w10 / 10;
    curve.push({ w, trainNll: r4(nllOf(train, w)), validNll: r4(nllOf(valid, w)), validAccPct: Math.round(accOf(valid, w) * 1000) / 10, allNll: r4(nllOf(samples, w)) });
  }
  const marketAloneValidNll = r4(nllOf(valid, 1));
  const cv = {
    folds: FOLDS, n: nOof,
    procedure: useRecent ? "recent" : "allPast",
    gainVsAiOnly: stAi.gain === null ? null : r4(stAi.gain), zVsAiOnly: Number.isFinite(stAi.z) ? Math.round(stAi.z * 100) / 100 : (stAi.z === Infinity ? "Infinity" : null),
    recentVsAllPast: { gain: stRecent.gain === null ? null : r4(stRecent.gain), z: Number.isFinite(stRecent.z) ? Math.round(stRecent.z * 100) / 100 : (stRecent.z === Infinity ? "Infinity" : null), minZ: MIN_Z_RECENT, used: useRecent },
    perBlock,
    bestWAll: GRID[argminOver(0, n)], bestWRecent: GRID[argminOver(blocks[FOLDS - 2][0], n)],
    noteJa: "区間2〜5のそれぞれで「それより前の区間で最良だった比率」を試し、束ねた値。allPast=それより前の全部で選ぶ/recent=直前の2区間だけで選ぶ。",
  };
  const common = {
    samples: n, mode: "cv", cv, curve, marketAloneValidNll,
    validNllBase: oofBase === null ? null : r4(oofBase), validNllBest: oofBest === null ? null : r4(oofBest),
  };
  // ---- いまの比率との差がごく小さいときは変えない(比べるのは、w を選んだのと同じ範囲の記録) ----
  const KEEP_MARGIN = 0.0005;
  const selFrom = useRecent ? blocks[FOLDS - 2][0] : 0;
  const nllSel = (w) => { let sum = 0; for (let i = selFrom; i < n; i++) sum += lossOf(samples[i], w); return sum / (n - selFrom); };
  const keepCurrent = currentW > 0 && bestW > 0 && Math.abs(bestW - currentW) >= 0.005 && (nllSel(currentW) - nllSel(bestW)) < KEEP_MARGIN;
  const useW = keepCurrent ? currentW : bestW;
  const keptNoteJa = keepCurrent
    ? `最良の比率は市場${Math.round(bestW * 100)}%でしたが、いまの比率(市場${Math.round(currentW * 100)}%)との差がごく小さい(NLL の差${r4(nllSel(currentW) - nllSel(bestW))})ため、いまの比率を変えません。`
    : "";
  const gain = stAi.gain, z = stAi.z;
  const zTxt = Number.isFinite(z) ? String(Math.round(z * 100) / 100) : (z === Infinity ? "∞" : "測定不可");
  const accBase = Math.round(accOf(valid, 0) * 1000) / 10;
  const adoptedOut = (w, reasonJa, extra) => ({
    adopted: true, w, ...common, currentW,
    validAccBasePct: accBase, validAccBestPct: Math.round(accOf(valid, w) * 1000) / 10,
    reasonJa, ...(extra || {}),
  });
  const notAdoptedOut = (reasonJa, extra) => ({ adopted: false, w: 0, bestTrainW: bestW, ...common, currentW, reasonJa, ...(extra || {}) });
  // A: 全件で見ても AI 単独が最良
  if (bestW === 0) return notAdoptedOut("学習データ上も自前モデル単独が最良だったため、ブレンドは使いません。", { decision: "ai_only_best" });
  if (gain !== null && gain > 0) {
    // B: 改善している。いまブレンドしていないときは、確かめられたときだけ始める
    if (currentW > 0 || z >= MIN_Z) {
      return adoptedOut(useW, `検証${nOof}件でブレンド(市場${Math.round(useW * 100)}%+AI${Math.round((1 - useW) * 100)}%)がNLL ${r4(oofBase)}→${r4(oofBest)}へ改善したため採用しました。${keptNoteJa}`,
        { decision: currentW > 0 ? (keepCurrent ? "continue_kept_ratio" : (Math.abs(useW - currentW) < 0.005 ? "continue_same" : "continue_updated")) : "start", bestW });
    }
    // C: 改善は見えるが、偶然と区別できない(いまはブレンドしていない → 始めない)
    return notAdoptedOut(`検証${nOof}件でブレンド(w=${bestW})の改善は${r4(gain)}・z=${zTxt}で、偶然と区別できる水準(${MIN_Z}以上)に達していないため、採用を見送りました(迷ったら現状維持)。`, { decision: "not_started" });
  }
  // 改善していない
  if (currentW > 0 && !(z <= -MIN_Z)) {
    // D: いまブレンドしていて、悪化も確かめられない → ブレンドは続ける。比率は全件で最良の値にする
    return adoptedOut(useW, keepCurrent
      ? `検証${nOof}件ではブレンドと自前モデル単独の差が誤差の範囲(改善${gain === null ? "測定不可" : r4(gain)}・z=${zTxt})だったため、ブレンドは続けます。${keptNoteJa}`
      : `検証${nOof}件ではブレンドと自前モデル単独の差が誤差の範囲(改善${gain === null ? "測定不可" : r4(gain)}・z=${zTxt})だったため、ブレンドは続け、比率は記録の中で最良の値(市場${Math.round(bestW * 100)}%)にしました。`,
      { decision: keepCurrent ? "continue_kept_ratio" : "continue_no_clear_gain", bestW });
  }
  // E: ブレンドしていない、または悪化が確かめられた → 使わない
  return notAdoptedOut(`検証データでブレンド(w=${bestW})が自前モデル単独を上回らなかったため、採用を見送りました(迷ったら現状維持)。`, { decision: currentW > 0 ? "stopped" : "not_started" });
}

/**
 * 市場ブレンド比 w を学習する(入口)。
 * 既定は v102 の「時系列の前向き検証」。MARKET_BLEND_FIT_MODE=holdout(または opts.mode="holdout")で v101 までの決め方に戻せる。
 */
function fitMarketBlend(records, opts) {
  const modeRaw = String((opts && opts.mode) || process.env.MARKET_BLEND_FIT_MODE || "cv").toLowerCase();
  if (modeRaw === "holdout") return { ...fitMarketBlendHoldout(records, opts), mode: "holdout" };
  return fitMarketBlendCv(records, opts);
}

// ============================================================================
// v79(2026年9月1日・利用者の承認 案6): 「2つ目の意見」= API-Football予想の学習ブレンド
// ----------------------------------------------------------------------------
// サイトは以前からAPI-Football側の試合予想(percent)を取得・採点してきたが、
// 表示専用で自前予想には使われていなかった。市場ブレンド(v50)と同じ
// 「ホールドアウト検証の門番を通ったときだけ混ぜる」方式で、この2つ目の
// 意見を学習ブレンドする。w(weights.apifbBlend)が0の間は1ビットも影響しない。
// 混合の土台(baseline)は「その予測が実際に使った確率」= 自前モデル
// +(市場ブレンドが効いていた場合は)市場ブレンド後の確率。学習も適用も
// 同じ土台を使う(学習と本番で条件が食い違う事故を作らない)。
// ============================================================================

/** ブレンドの土台となる確率(自前モデル+適用済み市場ブレンド)を再現する */
function baselineProbsOf(homeLambda, awayLambda, rho, marketImplied, marketW) {
  const p = computeMatchProbabilitiesRaw(homeLambda, awayLambda, undefined, rho || 0);
  const model = { home: p.homeWin, draw: p.draw, away: p.awayWin };
  const usableMarket = Number.isFinite(marketW) && marketW > 0 && marketImplied
    && Number.isFinite(marketImplied.homePct) && Number.isFinite(marketImplied.drawPct) && Number.isFinite(marketImplied.awayPct);
  if (!usableMarket) return model;
  return blendProbs(model, { home: marketImplied.homePct / 100, draw: marketImplied.drawPct / 100, away: marketImplied.awayPct / 100 }, marketW);
}

function secondOpinionSampleOf(r) {
  if (!r || !r.resolved || !r.actualWinner || !r.apifbImplied) return null;
  if (!Number.isFinite(r.homeLambda) || !Number.isFinite(r.awayLambda)) return null;
  const a = r.apifbImplied;
  if (!Number.isFinite(a.homePct) || !Number.isFinite(a.drawPct) || !Number.isFinite(a.awayPct)) return null;
  const rho = Number.isFinite(r.weightsSnapshot && r.weightsSnapshot.rho) ? r.weightsSnapshot.rho : 0;
  // その予測が実際に使った市場ブレンド比(record.blendUsed.w)をそのまま再現する
  const marketW = (r.blendUsed && Number.isFinite(r.blendUsed.w)) ? r.blendUsed.w : 0;
  return {
    model: baselineProbsOf(r.homeLambda, r.awayLambda, rho, r.marketImplied || null, marketW),
    market: { home: a.homePct / 100, draw: a.drawPct / 100, away: a.awayPct / 100 },
    actual: r.actualWinner,
  };
}

/**
 * API-Football予想の混合比 w を学習する(fitMarketBlendと同じ門番方式)。
 * 検証NLLが w=0(混ぜない)を上回らなければ採用しない=劣化ゼロ設計。
 */
function fitSecondOpinionBlend(records, opts) {
  const MIN_SAMPLES = (opts && opts.minSamples) || 40;
  const samples = (records || []).map(secondOpinionSampleOf).filter(Boolean);
  if (samples.length < MIN_SAMPLES) {
    return { adopted: false, w: 0, samples: samples.length, reasonJa: `API-Football予想つきで答え合わせ済みの記録が${samples.length}件で、学習に必要な${MIN_SAMPLES}件に達していません(v79導入後の予測から自動で貯まります)。` };
  }
  const split = Math.floor(samples.length * 0.7);
  const train = samples.slice(0, split);
  const valid = samples.slice(split);
  if (valid.length < 10) {
    return { adopted: false, w: 0, samples: samples.length, reasonJa: `検証用が${valid.length}件で不足しています。` };
  }
  const EPS = 1e-9;
  const nllOf = (set, w) => set.reduce((s, x) =>
    s - Math.log(Math.max(EPS, blendProbs(x.model, x.market, w)[x.actual])), 0) / set.length;
  let bestW = 0, bestTrainNll = nllOf(train, 0);
  for (let w = 0.05; w <= 0.901; w += 0.05) {
    const nll = nllOf(train, w);
    if (nll < bestTrainNll) { bestTrainNll = nll; bestW = Math.round(w * 100) / 100; }
  }
  const validBase = nllOf(valid, 0);
  const validBest = nllOf(valid, bestW);
  if (bestW === 0 || validBest >= validBase) {
    return {
      adopted: false, w: 0, samples: samples.length, bestTrainW: bestW,
      validNllBase: Math.round(validBase * 10000) / 10000, validNllBest: Math.round(validBest * 10000) / 10000,
      reasonJa: bestW === 0
        ? "学習データ上も「混ぜない」が最良だったため、API-Football予想は判定に使いません。"
        : `検証データで混合(w=${bestW})が「混ぜない」を上回らなかったため、採用を見送りました(迷ったら現状維持)。`,
    };
  }
  return {
    adopted: true, w: bestW, samples: samples.length,
    validNllBase: Math.round(validBase * 10000) / 10000,
    validNllBest: Math.round(validBest * 10000) / 10000,
    reasonJa: `検証${valid.length}件で「2つ目の意見」の混合(API-Football${Math.round(bestW * 100)}%)がNLL ${Math.round(validBase * 10000) / 10000}→${Math.round(validBest * 10000) / 10000}へ改善したため採用しました。`,
  };
}

/**
 * 予測時に「2つ目の意見」を混合する。w=0またはデータ無しなら何も変えない。
 * @returns {{ probs, predictedWinner, apifbBlendUsed }} apifbBlendUsed=null なら不変。
 */
function applySecondOpinionBlend(input) {
  const i = input || {};
  const base = baselineProbsOf(i.homeLambda, i.awayLambda, i.rho || 0, i.marketImplied || null,
    Number.isFinite(i.marketW) ? i.marketW : 0);
  const a = i.apifbImplied;
  const usable = Number.isFinite(i.w) && i.w > 0 && a
    && Number.isFinite(a.homePct) && Number.isFinite(a.drawPct) && Number.isFinite(a.awayPct);
  if (!usable) {
    const pick = base.home >= base.draw && base.home >= base.away ? "home" : base.away >= base.draw ? "away" : "draw";
    return { probs: base, predictedWinner: pick, apifbBlendUsed: null };
  }
  const probs = blendProbs(base, { home: a.homePct / 100, draw: a.drawPct / 100, away: a.awayPct / 100 }, i.w);
  const pick = probs.home >= probs.draw && probs.home >= probs.away ? "home" : probs.away >= probs.draw ? "away" : "draw";
  return {
    probs, predictedWinner: pick,
    apifbBlendUsed: {
      w: i.w, pct: Math.round(i.w * 100),
      noteJa: `この予想は「2つ目の意見」(API-Football予想)を${Math.round(i.w * 100)}%混合して判定しています(比率は実測で学習・毎晩見直し)。`,
    },
  };
}

/**
 * 予測時にブレンドを適用する(オッズが無ければ自前モデルのまま)。
 * @returns {{ probs, predictedWinner, blendUsed }} blendUsed=null なら純自前。
 */
function applyMarketBlend(homeLambda, awayLambda, rho, marketImplied, w) {
  const p = computeMatchProbabilitiesRaw(homeLambda, awayLambda, undefined, rho || 0);
  const model = { home: p.homeWin, draw: p.draw, away: p.awayWin };
  const usable = w > 0 && marketImplied
    && Number.isFinite(marketImplied.homePct) && Number.isFinite(marketImplied.drawPct) && Number.isFinite(marketImplied.awayPct);
  if (!usable) {
    const pick = model.home >= model.draw && model.home >= model.away ? "home" : model.away >= model.draw ? "away" : "draw";
    return { probs: model, predictedWinner: pick, blendUsed: null };
  }
  const market = { home: marketImplied.homePct / 100, draw: marketImplied.drawPct / 100, away: marketImplied.awayPct / 100 };
  const probs = blendProbs(model, market, w);
  const pick = probs.home >= probs.draw && probs.home >= probs.away ? "home" : probs.away >= probs.draw ? "away" : "draw";
  return {
    probs,
    predictedWinner: pick,
    blendUsed: {
      w,
      marketPct: Math.round(w * 100),
      aiPct: Math.round((1 - w) * 100),
      noteJa: `この予想は市場${Math.round(w * 100)}%+AI${Math.round((1 - w) * 100)}%の合成で判定しています(比率は実測で学習)。`,
    },
  };
}

module.exports = {
  introduceOneGen, introduceOne, INTRODUCE_DEFAULTS, // v108: 新しい材料を1つ足す候補
  missingFeaturesOf, // v98
  V105_FEATURE_KEYS, // v105
  NOT_FETCHABLE_KEYS, LEGACY_UNCOUNTED_MISSING_KEYS, fetchableMissingOf, isCountableFailureReason, countableFailureReasons, // v105.1
  decideWeightGate, // v100: 重み採否の関門(純関数)
  // v103 ★5: リーグ群別の引き分けの調整を引く / 記録・交代のときに外す
  isValidDrawTable, drawTableOf, drawGroupOf, rhoFor, drawBandFor, effectiveWeightsFor, stripWeightsExtras,
  DRAW_RHO_OFFSET_MAX, DRAW_BAND_MIN, DRAW_BAND_MAX,
  lambdaPairFast,
  EXTENDED_DEFAULT_WEIGHTS,
  FEATURE_WEIGHT_MAP,
  FEATURE_SUM_WEIGHT_MAP,
  FEATURE_LABELS_JA,
  LEARNABLE_KEYS, WEIGHT_BOUNDS,
  LAMBDA_MIN, LAMBDA_MAX,
  WEIGHT_LABELS_JA,
  FAILURE_REASON_LABELS_JA,
  computeMatchFeatures,
  computeFeatureAvailability,
  isSaneWeights,
  predictOutcomeV2,
  poissonPmf,
  dixonColesTau, scoreGrid,
  computeMatchProbabilitiesRaw,
  computeMatchProbabilities,
  mostLikelyScoreline, scorelineOutcome, classifyFixtureOfficial, topScorelinesFrom, marketProbabilities,
  derivedMatchMetrics,
  computeFactorImportance,
  backtestAccuracyV2,
  computeNegativeLogLikelihood,
  computeNegativeLogLikelihoodGen, fitWeightsGradientDescentGen, computeFeatureEffectivenessGen, NLL_CHUNK, // v106.1: 合間に返事をはさめる本体
  computeFeatureEffectiveness,
  buildAblationCandidates,
  fitWeightsGradientDescent,
  fitMarketBlend, fitMarketBlendCv, fitMarketBlendHoldout, applyMarketBlend, blendProbs,
  fitSecondOpinionBlend, applySecondOpinionBlend, secondOpinionSampleOf, baselineProbsOf, // v79(案6)
  describeWeightsHistoryEntry,
  buildLearningSummary,
  classifyFailureReasons,
  summarizeFailureReasons,
  classifySuccessReasons,
  summarizeSuccessReasons,
  classifyContextualFailureReasons,
  CONTEXTUAL_FAILURE_LABELS_JA,
  SUCCESS_REASON_LABELS_JA,
};
