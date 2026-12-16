/**
 * server/learning/featureEngine.js
 * ------------------------------------------------
 * 2026年8月・ご指示③「同じ特徴量を二重管理しないでください」への対応。
 *
 * ご指示原文:
 *   「現在 Learning Engine と オンデマンド分析 で別々の特徴量生成になっている
 *     ように見えます。今後ズレが起きないよう特徴量生成を共通化してください。
 *     Feature Engine(共通特徴量生成)のような形にまとめられるなら
 *     その設計へ変更してください。」
 *
 * ■ なぜ必要だったか(監査で判明した実害)
 *   日次学習(dailyJob.js)は venueDiff / suspensionDiff / xgDiff / topScorerDiff へ
 *   実データを供給していましたが、利用者向けのオンデマンド分析(server.js)は
 *   同じ computeMatchFeatures を呼びながら**この4項目を渡していませんでした**。
 *   その結果、Learning Engineが学習した重みが、利用者の「今日どっちが勝つ?」
 *   という質問では**一切効いていませんでした**(常に0が入るため)。
 *
 *   原因は「同じ特徴量なのに、組み立てるコードが2箇所にあった」ことです。
 *   同じズレを二度と起こさないため、**チーム文脈(ctx)の組み立てを1箇所に集約**し、
 *   両方が必ずこの関数を通るようにします。
 *
 * ■ 設計方針
 *   ・値が取れなければ null のままにする(0にしない)。0は「その値が0だった」
 *     という別の意味を持ち、予測を歪めるため。
 *   ・この関数は純粋関数(API呼び出しをしない)。取得は呼び出し側の責務とし、
 *     取得済みの素材を渡してもらう。こうするとテストが容易になり、
 *     日次ジョブ/オンデマンドのどちらからでも同じ結果になることを保証できる。
 */
const { computeHomeAwaySplit } = require("./features");
const { computeMatchFeatures, computeFeatureAvailability, missingFeaturesOf } = require("./predictionModel");

/**
 * 片側チームの「予測モデルへ渡す文脈」を組み立てる共通関数。
 * これが Learning Engine とオンデマンド分析の唯一の入口になる。
 *
 * @param {object} src - 取得済みの素材
 *   - side: "home" | "away"(ホーム/アウェイどちら側として評価するか)
 *   - teamId: number
 *   - form: computeGoalRateFeatures/computeFatigueFeature の結果 + fixtures
 *   - injuries: computeInjuryCountFeature の結果
 *   - standings: computeStandingsFeature の結果
 *   - xg: fetchTeamXgAverage の結果(任意)
 *   - topScorer: fetchTeamTopScorer の結果(任意)
 */
function buildTeamContext(src) {
  const s = src || {};
  const form = s.form || {};
  const injuries = s.injuries || {};
  const standings = s.standings || {};
  const xg = s.xg || {};
  const topScorer = s.topScorer || {};

  const split = computeHomeAwaySplit(form.fixtures || [], s.teamId);
  // ホーム側は「ホームでの勝率」、アウェイ側は「アウェイでの勝率」で評価する。
  // 会場を区別しない formScore とは別の情報になる。
  const venueWinRate = s.side === "home" ? split.home.winRate : split.away.winRate;

  // 出場停止は「確実に出られない」ため、出場が不確実な負傷者とは分けて扱う。
  //
  // 第5次監査で発見した重大な欠陥の修正:
  //   これまでは `(injuries.suspendedPlayers || []).length` としていたため、
  //   /injuries の取得そのものに失敗した場合(予算切れ・5xx・タイムアウト)でも
  //   **「出場停止0人」と断定**していた。片側だけ失敗すると suspensionDiff に
  //   嘘の差が生まれ、実際に勝敗予想が反転しうる状態だった。
  //   取得できたかどうかは injuryCount が数値かどうかで判定できるので、
  //   取得できていなければ null(＝不明)のままにする。
  const injuriesFetched = Number.isFinite(injuries.injuryCount);
  const suspendedPlayers = injuries.suspendedPlayers || [];
  const suspensionCount = injuriesFetched ? suspendedPlayers.length : null;
  // 監査で判明した二重計上の修正: injuryCount は出場停止も含む合計人数なので、
  // suspensionDiff と両方に効いてしまっていた。純粋な負傷者数へ補正する。
  const rawInjuryCount = injuriesFetched ? injuries.injuryCount : null;
  const injuryOnlyCount = rawInjuryCount === null ? null : Math.max(0, rawInjuryCount - (suspensionCount || 0));

  return {
    // 第6次監査で発見した欠陥の修正:
    //   `?? 0` としていたため、直近試合が1件も取れなかったチーム
    //   (昇格直後・カップ戦のみ・APIの空応答など)が「フォームスコア0」と
    //   断定され、相手に一方的な差を与えていた。取れなければ不明(null)にする。
    formScore: form.currentFormScore ?? form.formScore ?? null,
    avgGoalsFor: form.avgGoalsFor ?? null,
    avgGoalsAgainst: form.avgGoalsAgainst ?? null,
    injuryCount: injuryOnlyCount,
    // 第6次監査で発見した欠陥の修正:
    //   `standings.points / standings.played` は、points が null のとき
    //   **null / 38 === 0** となり、「1試合あたり0勝点」という嘘の値になっていた。
    //   両方が数値であることを明示的に確認する。
    pointsPerGame: (Number.isFinite(standings.points) && Number.isFinite(standings.played) && standings.played > 0)
      ? (standings.points / standings.played)
      : null,
    matchesLast7Days: form.matchesLast7Days ?? null,
    // ---- 2026年8月・優先順位②で追加した4項目(ここが唯一の供給元) ----
    homeVenueWinRate: s.side === "home" ? venueWinRate : null,
    awayVenueWinRate: s.side === "away" ? venueWinRate : null,
    suspensionCount,
    xgNet: xg.xgNet ?? null,
    topScorerGoals: (topScorer && topScorer.player) ? topScorer.player.goals : null,
    // v50: チームの地力レーティング由来の期待得点(呼び出し側がteamRatings.jsで
    // 計算して渡す。無ければnull=特徴量0で影響なし)。
    ratingExpGoals: Number.isFinite(s.ratingExpGoals) ? s.ratingExpGoals : null,
    // v57: クラブElo(clubelo.com)。取れなければnull(=特徴量0で影響なし)
    clubElo: Number.isFinite(s.clubElo) ? s.clubElo : null,
    // v98: 主力選手(出場時間上位)の今季平均評価点(選手索引の実測。無ければnull=特徴量0で影響なし)
    squadRating: Number.isFinite(s.squadRating) ? s.squadRating : null,
    // ---- v105: 自前Elo・試合の事情・先発11人の評価点(呼び出し側が contextFeatures.liveMatchContext・予想スタメンで作って渡す) ----
    //   学習の材料(過去試合)と同じ定義で作った値だけを通す。無ければ null(特徴量 0 = 予想に影響しない)。
    ownElo: Number.isFinite(s.ownElo) ? s.ownElo : null,
    restDays: Number.isFinite(s.restDays) ? s.restDays : null,
    euroLoad: (s.euroLoad === 0 || s.euroLoad === 1) ? s.euroLoad : null,
    stakes: (s.stakes === 0 || s.stakes === 1) ? s.stakes : null,
    derby: (s.derby === 0 || s.derby === 1) ? s.derby : null,
    managerNew: (s.managerNew === 0 || s.managerNew === 1) ? s.managerNew : null,
    xiRating: Number.isFinite(s.xiRating) ? s.xiRating : null,
  };
}

/**
 * 1試合ぶんの特徴量を、両チームの素材から一気に組み立てる。
 * Learning Engine もオンデマンド分析も、必ずこの関数を通す。
 * @param {{notApplicable?:string[]}} [opts] - v105.1: 呼び出し側が「定義上この試合では使わない」と決めた特徴量(値が無いときだけ notApplicable に入る)
 * @returns {{features, homeCtx, awayCtx, supplied, missingFeatures, notApplicable}} supplied は
 *   「4つの新特徴量に実際に値が入ったか」の検査結果(ご指示⑥の証明用)。
 */
function buildMatchFeatures(homeSrc, awaySrc, h2h, market, opts) {
  const homeCtx = buildTeamContext({ ...homeSrc, side: "home" });
  const awayCtx = buildTeamContext({ ...awaySrc, side: "away" });
  // market(第4引数): 市場オッズの含意確率 {homePct, drawPct, awayPct}。
  // v47で追加。渡さなければ marketEdge=0 で従来と完全に同じ挙動(劣化禁止)。
  const features = computeMatchFeatures(homeCtx, awayCtx, h2h, market);

  // ご指示⑥「途中で0/null/undefinedになっていないことをログ付きで確認」のための
  // 自己申告。値が入らなかった項目は、なぜ入らなかったかを追跡できるようにする。
  //
  // 第5次監査での改善: これまでは新しい4項目しか検査していなかったため、
  // 「順位データが取れず0を入れてしまっていた」といった**古い特徴量の
  // でっち上げを誰も検知できなかった**。10項目すべてを検査する。
  const supplied = computeFeatureAvailability(homeCtx, awayCtx, h2h, market);
  // v105.1: 「取得の失敗ではない」と分かっている特徴量(この試合では当てはまらないだけ)。
  //   エースの得点力 … 両チームとも得点ランキングの取得には成功していて、上位の一覧にそのチームの選手がいないだけ。
  const topScorerSettled = (src) => {
    const t = src && src.topScorer;
    return !!(t && !t.error && (t.player || t.notListed === true));
  };
  const notApplicable = [];
  if (supplied.topScorerDiff === false && topScorerSettled(homeSrc) && topScorerSettled(awaySrc)) notApplicable.push("topScorerDiff");
  //   呼び出し側が「この試合では、定義上この材料を使わない」と決めたもの(例: カップ戦で、国内リーグ戦が45日より前のチームの順位)
  for (const k of (opts && Array.isArray(opts.notApplicable)) ? opts.notApplicable : []) {
    if (supplied[k] === false && !notApplicable.includes(k)) notApplicable.push(k);
  }
  // v98: 使えなかった特徴量の一覧(予想レコードへ保存 → 外れ理由・翌日の優先取得)。v105.1: 取りに行っても埋まらないものは含めない
  const missingFeatures = missingFeaturesOf(supplied, notApplicable);
  return { features, homeCtx, awayCtx, supplied, missingFeatures, notApplicable };
}

module.exports = { buildTeamContext, buildMatchFeatures };
