/**
 * server/learning/dailyJob.js
 * ------------------------------------------------
 * 「毎日学習エンジン(Learning Engine)」の本体。
 *
 * これは何をする仕組みか(正直な説明):
 *   このプロジェクトでLLM自体を毎日再学習させることは現実的ではありません
 *   (莫大な計算資源が必要で、Node.jsの単一プロキシサーバーで行えるものでは
 *   ありません)。代わりにここで実装しているのは、
 *     ①毎日、登録クラブの実際の試合結果をAPI-Footballから取得する
 *     ②そこから「事実」(客観的に計算できる数値の変化)を抽出して知識ベースに蓄積する
 *     ③このアプリ独自の勝敗予測モデル(自社モデル。API-Footballの/predictions
 *       エンドポイントを使うホーム画面の「AI予測の実績」とは別物です)が、
 *       登録クラブの試合について自分で予測を立てる
 *     ④試合が終わったら、その予測が本当に当たったかどうかを検証する
 *     ⑤十分な検証データが溜まったら、予測モデルの少数のパラメータ(ホーム
 *       アドバンテージの大きさ・フォーム差への感度)を、実際の的中率が
 *       「今までより良くなる場合に限り」更新する(悪化する変更は採用しない)
 *   という、透明で説明可能な「統計モデルの自己改善サイクル」です。ディープ
 *   ラーニングではありませんが、架空の数字ではなく実データに基づいて本当に
 *   動く仕組みです。
 *
 * なぜ既存の「AI予測の実績」(pred:*, handleAccuracyStats)と別扱いにしているか:
 *   既存の仕組みは、あえて「当たるかどうか分からない自作ロジック」を検証対象に
 *   せず、API-Footballが公表している本物の予測(/predictions)の的中率だけを
 *   記録する設計でした(server.js内のコメント参照)。この学習エンジンはその
 *   設計方針とは目的が異なり、「このアプリ自身の予測モデルを、実データで
 *   検証しながら育てる」ことが目的です。混同を避けるため、Redisキーの名前空間を
 *   完全に分け(pred:* ではなく learn:*)、ホーム画面でも「AI予測の実績」とは
 *   別の指標として明示的にラベルを分けて表示します。
 *
 * 依存はすべて呼び出し側から注入されます(server.js自身をrequireしない設計。
 * server/rag/knowledgeSource.js の createKnowledgeSource と同じ方針)。
 *
 * Stage E以降の変更点(リファクタリング):
 *   従来この学習エンジンは「事実」を learn:facts:* というアドホックなRedisの
 *   キーに直接読み書きしていました(重複排除も失効管理も無い簡易な実装)。
 *   Stage Eで実装した server/knowledge/knowledgeStore.js(Knowledge Engine)が
 *   同じ役割(事実/分析/意見の分離保存・重複排除・失効管理)をより正式に担うため、
 *   このファイルの「事実」保存はKnowledge Engine経由に置き換えました
 *   (学習エンジン自身をrequire("../knowledge/knowledgeStore")し、注入された
 *   Upstashの基本関数から自分でインスタンスを作る、既存のDI方針を踏襲)。
 *
 *   また、⑥として「Hypothesis Engine」を追加しました: 自社予測モデルが新しい
 *   予測を立てる際、「なぜその予測なのか」という状態仮説(stateHypothesis)を
 *   一緒に記録し、試合結果が出て予測を検証するタイミングで、その仮説が
 *   当たっていたかどうかも検証します。当たっていればKnowledge Engineに
 *   「検証済みの分析(analysis)」として昇格させ、外れていれば正直に破棄します
 *   (知識として保存しない)。
 */
const { REGISTERED_TEAMS } = require("./registeredTeams");

// ---- v99: LLMの失敗を記録するとき、コードだけでなく原因の手がかりも残す ----
//   本番実測(11/5・11/6): daily_view_failed:Barcelona:EMPTY_RESPONSE としか残らず、
//   v98.1 で用意した停止理由(stop_reason=…・blocks=…)がエラーメッセージ側にしか無いため
//   日次レポートから原因を読めなかった。コードの後ろに手がかりだけを短く添える。
function llmErrorTag(e) {
  const code = e && e.code ? String(e.code) : "";
  const msg = e && e.message ? String(e.message) : "";
  if (!code) return msg.slice(0, 160);
  const hint = msg.match(/stop_reason=[^,)]+(?:,\s*blocks=[^)]*)?/);
  const parts = [];
  if (hint) parts.push(hint[0]);
  if (e && e.retriedAfterEmpty) parts.push("再試行も空");
  // ---- v102(本番実測 11/17): HTTP の失敗は、状態コードと原因の種類も残す ----
  //   実測: 回答AIが HTTP 400 "Your credit balance is too low to access the Anthropic API." を返していたが、
  //   記録は「HTTP_ERROR」だけで、残高切れだと読み取れなかった(/api/diag/llm を叩いて初めて分かった)。
  //   鍵や本文は残さず、状態コードと、決まった種類の印だけを添える。
  if (code === "HTTP_ERROR") {
    if (Number.isFinite(e && e.httpStatus)) parts.push(`http=${e.httpStatus}`);
    const kind = llmHttpErrorKind(e);
    if (kind) parts.push(kind);
  }
  return parts.length ? `${code}(${parts.join("・")})` : code;
}
/** 回答AIの HTTP の失敗の種類(決まった印だけを返す。分からなければ null) */
function llmHttpErrorKind(e) {
  const text = `${(e && e.message) || ""} ${(e && e.bodyText) || ""}`;
  if (/credit balance is too low/i.test(text)) return "credit_balance_too_low"; // 利用料の残高不足
  if (e && e.httpStatus === 401) return "invalid_api_key";
  if (e && e.httpStatus === 429) return "rate_limited";
  if (e && e.httpStatus === 529) return "overloaded";
  return null;
}

// ---- 学習の全段階(自動QAが「完走したか」を判定するための唯一の正解表) ----
// ここを増やしたら stage() の呼び出しも同じ順序で増やすこと。
// 自動QA(autoQA.js)はこの配列と learn:progress を突き合わせて完走を判定する。
const LEARNING_STAGES = [
  "開始",
  "① 登録クラブの実結果から事実を抽出",
  "①-b 固定知識の自動補完",
  "①-c AIの見解を生成",
  "①-d 監督交代・補強の影響",
  "①-e リーグ知識の蓄積",
  "①-f 選手情報の日次更新",
  "② 自社予測の答え合わせ",
  "③ 新しい予測を立てる",
  "③-b TOP100クラブの収集(選手索引もここ)",
  "④ モデルの重み調整",
  "④-b 過去試合によるモデル調整(バックテスト)",
  "⑤ 知識ベース更新と成長ログ",
  "⑥ 知能メトリクスの計測",
];
const { createKnowledgeStore } = require("../knowledge/knowledgeStore");
// v77(集客①): サイトマップ用の軽量索引(予測保存時に1行RPUSHするだけ)
const seoPages = require("../knowledge/seoPages");
const { createMemoryStore } = require("../memory/memoryStore");
const { createRelationshipIndex } = require("../knowledge/relationshipIndex");
const { createClubProfileEngine } = require("../knowledge/clubProfileEngine");
const { summarizeTransfers } = require("../rag/knowledgeSource");
const { collectLeagueKnowledge } = require("./leagueKnowledge");
const { collectPlayerKnowledge, PLAYER_UPDATE_CAP_DEFAULT } = require("./playerDailyUpdate");
const { buildMatchFeatures } = require("./featureEngine");
const { createApiBudget, DEFAULT_DAILY_BUDGET, DEFAULT_USER_RESERVE } = require("./apiBudget");
// 2026年8月・優先順位⑫: 「何でも保存する」のをやめ、AI自身が学ぶ価値を判断する
const { assessImportance, summarizeImportance } = require("./importanceEngine");
// 2026年8月・「知識量を大幅に増やす」フェーズ: UEFA上位100クラブの日次収集
const { collectUniverse } = require("./universeCollector");
const { createClubDossier, slugOf: dossierSlugOf } = require("../knowledge/clubDossier");
const { buildDailySnapshot, saveDailyMetrics, compareSnapshots, METRICS_KEY_PREFIX } = require("./dailyMetrics");
const {
  computeGoalRateFeatures, computeFatigueFeature,
  fetchInjuryCountFeature, fetchStandingsFeature, fetchHeadToHeadFeature,
  computeHomeAwaySplit, fetchCoachCareer,
  fetchTeamXgAverage, fetchTeamTopScorer,
  currentCoachStartOf, // v105 F: 監督の就任日
} = require("./features");
const {
  EXTENDED_DEFAULT_WEIGHTS, computeMatchFeatures, predictOutcomeV2, isSaneWeights,
  applyMarketBlend, fitMarketBlend,
  fitSecondOpinionBlend, applySecondOpinionBlend, // v79(案6): 2つ目の意見の学習ブレンド
  computeFactorImportance, backtestAccuracyV2, fitWeightsGradientDescent,
  buildLearningSummary, classifyFailureReasons, summarizeFailureReasons, fetchableMissingOf,
  classifySuccessReasons, summarizeSuccessReasons, classifyContextualFailureReasons,
  computeFeatureEffectiveness, buildAblationCandidates, mostLikelyScoreline,
  introduceOneGen, // v108: 「新しい材料を1つ足す」候補
  classifyFixtureOfficial,
  computeMatchProbabilitiesRaw, // v97: 判定に使った最終確率(finalProbs)の記録用
  FEATURE_LABELS_JA, // v98: 学習計画の「データ不足」内訳の表示名
  computeNegativeLogLikelihood, decideWeightGate, // v100: 重み採否の関門(検証LogLoss)
  fitWeightsGradientDescentGen, computeFeatureEffectivenessGen, // v106.1: 合間に画面への返事をはさめる本体(計算の中身は同じ)
  effectiveWeightsFor, stripWeightsExtras, // v103 ★5: その大会で実際に使う重み(リーグ群別の ρ・引き分け帯)
  // v62: 学習した大会かどうかの判定は下の learnedComp を使う(requireは末尾にまとめる)
} = require("./predictionModel");
// ---- 2026年8月・「本当に毎日賢くなるAI」フェーズ ----
// ⑨ 予測精度の毎日測定(勝敗/BTTS/Over-Under、Brier・LogLoss・較正)
const { scorePrediction, buildDailyAccuracy, saveDailyAccuracy, getAccuracyTrend, confidenceOnPickOf } = require("./accuracyTracker");
// v92: 「黙って飲み込む失敗」に痕跡を残す(挙動は変えない。learning/warnings.js 参照)
const { noteWarning, summarizeWarnings, mergeWarningSummaries } = require("./warnings");
const { readManyJSON } = require("./storeRead"); // v97: 複数キーのまとめ読み(MGET)と「読めなかった」の区別
const { crossValidate, crossValidateGen, decideCvGate, summarizeCv } = require("./cvGate"); // v102(A): 重みの採否を交差検証+検定で決める
// v106.1: 重い計算の合間に、画面への返事をはさむ道具(同じサーバーで動く学習が、画面を止めないようにする。計算の中身は変えない)
const breath = require("./breath");
// ---- 2026年8月・AI知能計測ラウンド(ご指示①〜⑨) ----
// 考察の質・RAG使用率の日次保存、エンジン別成長率、Knowledgeの寄与ランキング、
// 精度低下の自己分析、そして毎日の自己評価「今日のAIは昨日より賢くなったか?」
const {
  flushIntelDaily, getIntelTrend, computeHypothesisStats, buildEngineGrowth,
  buildKnowledgeContributionRanking, buildAccuracyDiagnosis, buildSelfAssessment,
  collectAnswerabilityFromBuffer, processAnswerability,
  INTEL_KEY_PREFIX, INTEL_REPORT_KEY_PREFIX,
} = require("./intelligenceMetrics");
// ---- 2026年8月・精度証明ラウンド ----
// ② 較正に基づく自信の自動補正(実測のズレで翌日の表示勝率を補正)
const { buildCalibrationMap } = require("./calibrationCorrection");
// v101 ★4: 最終確率の較正(温度スケーリング。レジーム別・ホールドアウト関門つき)
const probCalibration = require("./probCalibration");
// v104 J: 試合内容の予測(勝敗確率と整合するスコア分布・2.5点以上/両チーム得点の較正・表示元の関門)
const matchContent = require("./matchContent");
// v107: 総得点の見込みを、実際の得点から学ぶ(試合内容 = 3点以上・両チーム得点・スコアの水準を合わせる。勝敗の予想には使わない)
const goalsModel = require("./goalsModel");
// v107: /odds の同じ応答から、総得点(2.5点)・両チーム得点のオッズも取り出す(問い合わせは増えない)
const oddsMarkets = require("./oddsMarkets");
// v107 案3: オッズの無い試合には、過去試合で学んだ重みを使う(自社の記録での比較が通ったときだけ)
const noOddsWeights = require("./noOddsWeights");
const experienceArchive = require("./experienceArchive"); // v108: 経験を捨てない(答え合わせ済みの予想を小さくまとめて全部残す)
const scoreShape = require("./scoreShape"); // v108: スコアの形の測定(見込みと実際を、スコアごとに比べる。測るだけ)
const xgHistory = require("./xgHistory"); // v108: xG(決定機の質)の過去ぶんを、毎晩少しずつ学習の材料に足す
const confidenceTiers = require("./confidenceTiers"); // v104.1 K: 確信ピック(自信ランクの刻印と実績)
// ⑤ オッズ比較・ROI(市場という最も厳しい採点者との毎日比較)
const { extractMatchWinnerOdds, impliedProbsPct, scoreRoiForRecord, emptyRoiDaily, saveDailyRoi, getRoiTrend, ROI_KEY_PREFIX } = require("./roiTracker");
// ① RAG強化(似たクラブ索引・似た試合の検索)
const { clubVectorFromDossier, clubTraitsFromDossier, buildClubSimilarityIndex, findSimilarResolvedMatches, summarizeSimilarMatchesJa, saveClubSimilarityIndex, SIMILAR_CLUBS_KEY } = require("./similarityIndex");
// 自己改善ループ: 診断→提案→安全な実行→効果測定→履歴
const {
  loadTuneConfig, saveTuneConfig, appendHistory,
  buildSelfDiagnosis, buildImprovementProposals, applyProposals, evaluateDueChanges,
  TUNABLE_KNOBS, EVAL_AFTER_DAYS,
  tuneConfigReadFailed, // v97
} = require("./selfImprovement");
const { computeMarketProbs } = require("./accuracyTracker");
const { CLUB_UNIVERSE, clubsForPrediction } = require("./clubUniverse");
// 2026年8月: 過去試合を使ったモデル調整(λの独立化・Dixon-Coles・採用ゲート)
const { tuneModelOnHistory, getTuningHistory, memorySnapshot, memoryLimits } = require("./modelTuning");
// v48「週間AIダイジェスト」(2026年8月18日・利用者の選択)
const { generateAndStoreWeeklyDigest } = require("./weeklyDigest");
// v50「チームの地力レーティング」(2026年8月18日・利用者の選択①)
const { expGoalsFromRatings, RATINGS_KEY } = require("./teamRatings");
// v54「対決の全国ランキング」(2026年8月18日・利用者の選択)
const { scoreFixtureDuels } = require("./duelLeaderboard");
// v62: 学習した大会/していない大会の判定(的中率を同じ条件どうしで比べるため)
const learnedComp = require("./learnedCompetitions");
// v57: 複数ブックメーカーのコンセンサスオッズ(The Odds API。キー未設定なら不活性)
const oddsApiMod = require("./oddsApi");
// v57: クラブElo(clubelo.com・無料の独立レーティング。取得失敗は特徴量0に倒す)
const clubEloMod = require("./clubElo");
// v57: xGの前向き収集(昨日の9リーグの試合統計から。上限つき・jobCall)
const xgCollectMod = require("./xgCollect");
// v57: スタメン確定ウォッチ(答え合わせ時に朝版vs直前版のBrierを両方採点)
const lineupWatchMod = require("./lineupWatch");
// v103 D: 挑戦者モデル(関門なしで学ぶ裏のモデルを、同じ試合で採点して比べる)
const challengerMod = require("./challenger");
const headlineStats = require("./headlineStats"); // v103.1: 見出しの的中率(直近30日・直近1週間・引き分けの割合)
const ownEloMod = require("./ownElo"); // v105 G: 自前Elo(④-b が保存した表を読んで予想に使う)
const contextFeatures = require("./contextFeatures"); // v105 F: 試合の事情(学習の材料と同じ定義・同じ関数)
const predictedLineupMod = require("./predictedLineup"); // v105 L/E: 予想スタメン・先発11人の評価点
const seasonRule = require("./seasonRule"); // v105: シーズンの数え方(暦年のリーグの 1〜6月に、終わった前のシーズンを取りに行かない)
const leagueRule = require("./leagueRule"); // v105.1: チームの所属リーグの決め方(学習の材料と同じ定義 = 国内リーグの順位表)
const diagnosisTable = require("./diagnosis"); // v105.1: 的中率の切り分け表
const sanityChecks = require("./sanityChecks"); // v106: 毎日の自己点検(学習の材料の鮮度)
const scorerModel = require("./scorerModel"); // v105 N: 得点者の予想・先制点・前半/後半
const v105Checks = require("./v105Checks"); // v105 L/N: 予想スタメン・得点者の答え合わせの集計(直近30日)
const { BACKFILL_META_KEY, activateFromMeta, activeLeagueIds } = require("./historicalBackfill"); // v102 ★2: 学習に実際に使っているリーグ
// ① 学習によって「予測がどう変わったか」の記録
const { computePredictionShift } = require("./predictionShift");
// ⑩ AIが自分で「次に何を学ぶか」を決める
const { buildLearningAgenda, priorityClubsOf, saveAgenda, loadLatestAgenda } = require("./learningAgenda");
// v98: 動的クラブ宇宙(見た試合・データが欠けた試合のクラブを翌日までに取り込む)
const { createDynamicUniverse } = require("./dynamicUniverse");
// ⑤ データの信頼度(出所×鮮度)。信頼度の高いデータほど強く学習する
const { sampleWeightOf, buildFeatureTrust } = require("./trustEngine");

// ---- 調整可能な上限(API-Football無料プランの1日100リクエスト枠を守るため) ----
// ---- 2026年8月・「TOP100の試合が漏れていないか」調査での引き上げ ----
// 旧値5は、API-Football無料プラン(1日100リクエスト)時代の名残り。
// 現在はProプラン(7,500件/日)で、日次学習の実測消費は約3,400件/日のため
// 4,000件以上の余力がある。予測1件あたりの実測コストは概ね10〜20リクエスト
// (次の試合・相手の直近10試合・怪我人×2・順位×2・過去対戦・xG・得点王)なので、
// 20件でも最大400件程度。最終方針③「精度>コスト。無駄だけ削る」に沿って
// **学習データの供給量を増やす**方向へ引き上げる。
// 予算が逼迫している日は下のループ内で apiBudget を見て自動的に止まる。
// ---- v80(2026年9月1日・利用者の指示): 公開前フルスロットルモード ----
//   「世間に公開するまではAPIを限界まで学習に充ててよい。公開時に調整できる形に」
//   との明示指示を受けた設定。既定はON。**公開するときはRenderの環境変数で
//   PRELAUNCH_LEARNING=0 を設定するだけ**で、予測対象・件数上限が従来の
//   控えめな値に戻る(利用者向けの余力を最優先する通常モード)。
//   フルスロットル中も、予算の安全弁(apiBudget)と40分アラームは従来どおり働く。
const PRELAUNCH_LEARNING = String(process.env.PRELAUNCH_LEARNING ?? "1") !== "0";
// ---- v102 C(2026年11月17日・利用者の決定 11/12): 自社予想の記録を増やす ----
//   学習リーグが最大31大会になると、週末は「今日・明日の全試合」だけで1日100件を超える。
//   上限が90のままだと、学習した大会の試合なのに予想が立たない(=答え合わせの材料が増えない)日が出る。
//   公開前モードの上限を 90 → 120(記録)・70 → 100(学習した大会の全試合の枠)に上げる。
//   答え合わせの上限は下の式で 135 → 180 になる(記録より多く消化できる関係は従来どおり)。
//   増える消費の見積り: 外部API は予想1件あたり10〜20リクエスト(最大で1日+約600。1日の枠 7,500 に対して余裕がある)、
//   保存先は予想1件あたり十数コマンド(最大で1日+約2,000。README のラウンド87に月の見通しを書いた)。
//   通常モード(PRELAUNCH_LEARNING=0)の値は変えていない。
const OWN_PREDICT_LOG_CAP = Number(process.env.OWN_PREDICT_LOG_CAP)
  || (PRELAUNCH_LEARNING ? 120 : 20); // 1回の実行で新しく記録する自社予測の件数上限(公開前は120。v101 までは90)
// v80(案8): 学習済み12大会の「全試合」を予測対象に加える際の1回あたり上限。
// 通常モードでは0(=従来どおり登録クラブの試合だけ)。
const EXTRA_FIXTURES_CAP = Number(process.env.EXTRA_FIXTURES_CAP)
  || (PRELAUNCH_LEARNING ? 100 : 0); // v102 C: 70 → 100
// 予測を1件立てるのに必要な最低リクエスト数の目安。これを下回ったら打ち切る。
const OWN_PREDICT_MIN_BUDGET = 25;
// ---- 2026年8月・上の引き上げと必ずセットで直す必要がある値 ----
// 記録を20件/日に増やしたのに解決が10件/日のままだと、保留キューが毎日
// 10件ずつ伸び続け、**答え合わせが永久に追いつかない**(正答率が古い試合の
// ものしか反映されなくなる)。記録上限を上回る値にし、溜まった分も消化できる
// ようにする。解決1件=/fixtures 1リクエストなので費用はごく小さい。
const OWN_PREDICT_RESOLVE_CAP = Math.max(30, OWN_PREDICT_LOG_CAP * 1.5); // 1回の実行で解決を試みる保留中予測の件数上限
const MIN_RESOLVED_FOR_RECALIBRATION = 10; // これ未満の検証データしかない場合は再調整しない(過学習防止)
const FORM_FACT_DELTA_THRESHOLD = 0.3; // このゲーム差分以上変化した場合だけ「事実」として記録する
// 2026年8月・監査で発見された「頭打ち」の直接原因のひとつを修正:
// 以前は30件固定だったため、試合を100件・1000件と積み重ねても、
// バックテスト(backtestAccuracy/backtestAccuracyV2)と重み学習
// (fitWeightsGradientDescent)は常に「直近30件」しか見ておらず、
// 古い検証結果は無条件で捨てられていた。これでは蓄積した実績が
// 統計的な確からしさの向上に一切つながらず、直近の少数データの
// ノイズに毎回振り回されるだけになる(=改善しているように見えて
// 実際には安定しない/頭打ちになる設計上のバグ)。300件に拡大し、
// 積み上がったデータが実際に学習の安定性・精度向上に寄与するようにする。
// ---- v86(2026年9月9日・利用者の指示「窓を2000に増やして」) ----
//   重み学習・似た試合検索・失敗学習が見る「採点済み自社予測」の窓を300→2000件へ。
//   効果: 学習用データが最大6.7倍、ホールドアウト検証が約600件になり
//   「たまたま当たっただけの改善」の誤採用が大きく減る。似た試合検索の母集団も拡大。
//   費用: 保存は+約4MB(Upstash無料枠256MBの2%以下)。新しいAPI取得は発生しない
//   (すでに作っている記録を捨てずに残すだけ)。過去の自社予測をさかのぼって
//   作ることはしない(でっち上げ禁止)ので、窓は毎日の答え合わせぶんだけ伸び、
//   満杯には約2〜3ヶ月かかる(その間も検証の信頼性は着実に上がる)。
//   必須の同時改修: 全件読み出しは lrangeAllChunked(分割読み出し)を使うこと。
//   一括のLRANGE 0..-1は、窓が伸びるとUpstash RESTの1応答の上限を超えて
//   毎日の学習が読み出しに失敗する恐れがある(300件の従来もきわどかった)。
const OWN_PRED_RECENT_KEEP = 2000;
// v108: 「新しい材料を1つ足す」手続きを、重みの交差検証に入れるか(INTRO_PROCEDURE=off なら入れない = v107 と同じ手続きだけ)
const INTRO_PROCEDURE_ENABLED = () => String(process.env.INTRO_PROCEDURE || "").toLowerCase() !== "off";

/**
 * v86: リストを100件ずつの分割で全件読み出す(Upstash RESTの1応答サイズ上限対策)。
 *   ・絶対インデックスの前進読みだけを使う(負のインデックスの端数挙動は実Redisと
 *     モックで食い違うことがあるため使わない)。
 *   ・途中のチャンクが失敗したら全体を失敗([])として返す(半端なデータで学習して
 *     「静かに劣化」するより、従来の全か無かの挙動を保つ方が正直)。
 *   ・読み出し中にリストが伸びる可能性はあるが、末尾に追記されるだけなので
 *     取りこぼしても「最新の数件が次回に回る」だけで、重複・欠落は起きない。
 *   weeklyDigest.js にも同じ実装の双子がある(循環requireを避けるための意図的な複製)。
 */
async function lrangeAllChunked(upstashCmdFn, key, chunkSize, state) {
  const size = Number.isFinite(chunkSize) && chunkSize > 0 ? chunkSize : 100;
  const out = [];
  try {
    for (let start = 0; ; start += size) {
      const part = (await upstashCmdFn(["LRANGE", key, String(start), String(start + size - 1)])) || [];
      for (const p of part) out.push(p);
      if (part.length < size) break;
    }
  } catch (e) {
    console.error(`[lrangeAllChunked] ${key} の分割読み出しに失敗しました(${out.length}件まで取得済みでしたが、半端な学習を避けるため全体を失敗として扱います):`, e.message);
    // v103: 「読めなかった」と「0件」を、呼び出し側が区別できるようにする(渡されたときだけ印を付ける。戻り値は今までどおり空)
    if (state && typeof state === "object") state.failed = true;
    return [];
  }
  return out;
}
// 2026年8月・「議論できるAI」強化フェーズ(ご要望②・Knowledge Engineの毎日成長):
// 監督交代・補強の確認(/coachs, /transfers)を全11クラブ毎日行うと+22リクエスト/日
// となり、既存の新規予測ロジック(最大約30リクエスト/日)と合わせてAPI-Football
// 無料枠(1日100リクエスト)を圧迫するリスクがあるため、日付ベースでずらした
// ローテーションで少数クラブずつ確認する(全クラブを数日かけて一巡する設計。
// Layer2プロフィール生成の「必要なクラブだけ」方式と同じ、予算重視の考え方)。
const COACH_TRANSFER_CHECK_CAP = 4;
// 移籍情報は「直近何日以内の移籍か」を区切って事実化する(既存のRAG層
// summarizeTransfersの既定と同じ180日ではなく、「今日追加した知識」欄が
// 埋もれないよう30日に絞る)。
const TRANSFER_FACT_WINDOW_DAYS = 30;

const DEFAULT_WEIGHTS = { homeBase: 1.35, awayBase: 1.15, sensitivity: 0.18, version: 0, updatedAt: null };

function outcomeFromScore(homeGoals, awayGoals) {
  if (homeGoals === null || homeGoals === undefined || awayGoals === null || awayGoals === undefined) return null;
  if (homeGoals > awayGoals) return "home";
  if (homeGoals < awayGoals) return "away";
  return "draw";
}

// 直近最大10試合の「得失点差」から、直近5試合 vs その前の5試合のフォーム変化を計算する。
// 全て実際の試合結果(goals.home/away)から算出する客観的な数値であり、AIの推測は含まない。
function computeFormScore(fixtures, teamId) {
  const withDiff = [...(fixtures || [])]
    .filter((f) => f && f.fixture && f.fixture.date && f.goals && f.goals.home !== null && f.goals.home !== undefined && f.goals.away !== null && f.goals.away !== undefined)
    .sort((a, b) => new Date(b.fixture.date) - new Date(a.fixture.date))
    .map((f) => {
      const isHome = f.teams && f.teams.home && f.teams.home.id === teamId;
      const gf = isHome ? f.goals.home : f.goals.away;
      const ga = isHome ? f.goals.away : f.goals.home;
      return gf - ga;
    });
  const avg = (arr) => (arr.length ? Math.round((arr.reduce((s, v) => s + v, 0) / arr.length) * 100) / 100 : null);
  const last5 = withDiff.slice(0, 5);
  const prev5 = withDiff.slice(5, 10);
  const last5Avg = avg(last5);
  const prev5Avg = avg(prev5);
  return {
    currentFormScore: last5Avg,
    delta: last5Avg !== null && prev5Avg !== null ? Math.round((last5Avg - prev5Avg) * 100) / 100 : null,
    sampleSize: withDiff.length,
  };
}

// 自社予測モデル: フォームスコア(得失点差の実データ)を根拠に、ホームアドバンテージと
// フォーム差への感度という、少数の解釈可能なパラメータだけで勝敗を予測する。
function predictOutcome(homeFormScore, awayFormScore, weights) {
  const w = weights || DEFAULT_WEIGHTS;
  const diff = (homeFormScore || 0) - (awayFormScore || 0);
  const homeLambda = Math.max(0.4, w.homeBase + diff * w.sensitivity);
  const awayLambda = Math.max(0.4, w.awayBase - diff * w.sensitivity);
  const lambdaDiff = homeLambda - awayLambda;
  // v78(案1): 引き分け帯はweights.drawBand(未指定は従来の0.15=完全後方互換)
  const drawBand = Number.isFinite(w.drawBand) ? w.drawBand : 0.15;
  let predictedWinner = "draw";
  if (lambdaDiff > drawBand) predictedWinner = "home";
  else if (lambdaDiff < -drawBand) predictedWinner = "away";
  return { homeLambda, awayLambda, predictedWinner };
}

// 実際に解決済みの過去記録(record.homeFormScore/awayFormScore/actualWinnerを保持)に対して、
// 与えられた重みでの的中率を計算する(=本物のバックテスト。架空の精度ではない)。
function backtestAccuracy(records, weights) {
  const usable = (records || []).filter((r) => r && r.actualWinner && typeof r.homeFormScore === "number" && typeof r.awayFormScore === "number");
  if (!usable.length) return null;
  const correct = usable.filter((r) => predictOutcome(r.homeFormScore, r.awayFormScore, weights).predictedWinner === r.actualWinner).length;
  return { accuracy: Math.round((correct / usable.length) * 1000) / 10, sampleSize: usable.length };
}

// Knowledge Engine Layer4(振り返り)の本文を機械的に組み立てる。LLMは使わない
// (試合結果と、予測時点で実際に使った特徴量・重みの数値だけから導出するため、
// でっち上げの余地がない)。
// 2026年8月・Failure Learning(ご要望①): 外れた場合はclassifyFailureReasons()の
// 出力(failureReasons)を必ず理由文に織り込む。「モデルが重視していた要素だけ
// では説明できませんでした」という曖昧な表現から、「過去対戦を重視しすぎた」
// 「怪我人を軽視した」のような具体的な原因の言語化に置き換える。
function buildReflectionText(record, weightsUsed, failureReasons) {
  const outcomeLabelJa = (w) => (w === "home" ? "ホームチームの勝利" : w === "away" ? "アウェイチームの勝利" : "引き分け");
  const importance = record && record.features ? computeFactorImportance(record.features, weightsUsed || EXTENDED_DEFAULT_WEIGHTS) : [];
  const weighted = importance.filter((i) => i.stars > 0);
  const top = weighted[0];

  if (record && record.correct) {
    const why = top
      ? `予想(${outcomeLabelJa(record.predictedWinner)})が的中しました。最も影響が大きかったと考えられる要素は「${top.labelJa}」です。`
      : `予想(${outcomeLabelJa(record.predictedWinner)})が的中しましたが、この予測が立てられた時点ではモデルはまだどの特徴量も強くは学習していませんでした(基本のフォーム差のみで判断)。`;
    const improvement = "この的中パターンを引き続きバックテストに使い、重みの再学習(fitWeightsGradientDescent)にも反映します。";
    return { why, improvement };
  }

  const reasons = failureReasons || [];
  const why = `予想は${outcomeLabelJa(record ? record.predictedWinner : null)}でしたが、実際は${outcomeLabelJa(record ? record.actualWinner : null)}でした。` +
    (reasons.length
      ? `外れた理由: ${reasons.map((r) => r.labelJa).join("、")}。`
      : weighted.length
      ? `モデルが重視していた要素(${weighted.map((i) => i.labelJa).join("、")})だけでは、この結果を十分に説明できませんでした。`
      : `この予測の時点ではモデルがどの特徴量も強く重視していなかった(学習データがまだ少ない)ため、精度が低い状態でした。`);
  const improvement = reasons.length
    ? `次回以降は、${reasons.map((r) => r.labelJa).join("・")}という傾向を踏まえて重みの再学習(fitWeightsGradientDescent)を行い、同じ理由で外れる頻度が下がるか検証します。`
    : "スタメン発表・直前の怪我人情報・監督采配など、現在のモデルにまだ組み込まれていない要因が結果に影響した可能性があります。継続してデータを蓄積し、重みの再学習で改善を試みます。";
  return { why, improvement };
}

// 2026年8月・本番で実際に発生したバグの修正(「今日追加した知識0件」の根本原因):
// Renderの無料プランはアクセスが無いとスリープし、起床に時間がかかる。
// GitHub Actions側のワークフロー(.github/workflows/daily-learning.yml)は
// 最初のリクエストがタイムアウトすると60秒待って自動的にもう一度呼び出す設計に
// なっており、かつ1回目のリクエストがクライアント側(GitHub Actions)ではタイム
// アウトしていても、Render側では処理が実際に最後まで完了していることがある。
// この場合、同じ日に学習エンジンが実質2回実行されることになる。
// 従来はrun-dailyを実行するたびにgrowthLog(learn:growthlog:*)をまるごと
// 上書きしていたため、1回目の実行で実際に新しい知識が保存されていても、
// 2回目の実行(内容は同じなので大半が「重複」と正しく判定される)の結果で
// 上書きされ、「今日追加した知識0件」という誤解を招く表示になっていた
// (Knowledge Engine自体の重複排除ロジックは正しく機能しており、データが
// 壊れていたわけではない。「その日の実行の合計」ではなく「直近1回の実行結果」
// を見せていた集計・表示側の設計ミス)。
// 同じ日付の既存ログがあれば、件数を合算し、一覧は内容(statement)で重複排除
// して連結し、モデルの状態を表す値(的中率・重み更新の有無等)だけは最新の
// 実行の値を使う。
// v99: 学習1回あたりの保存先コマンド数は「最新の実行の内訳」を見せつつ、同日の合計も持つ
function mergeStoreUsage(prev, cur) {
  if (!cur) return prev || null;
  const prevToday = prev && Number.isFinite(prev.commandsToday) ? prev.commandsToday
    : (prev && Number.isFinite(prev.commandsThisRun) ? prev.commandsThisRun : 0);
  const curRun = Number.isFinite(cur.commandsThisRun) ? cur.commandsThisRun : 0;
  return { ...cur, commandsToday: prevToday + curRun, runsCounted: ((prev && prev.runsCounted) || (prev ? 1 : 0)) + 1 };
}
// ---- v101: 同日再実行の合算規則(mergeGrowthLogs から使う小さな純関数) ----
function mergeOddsApiStats(a, b) {
  if (!a) return b || null; if (!b) return a;
  const sum = (k) => (a[k] || 0) + (b[k] || 0);
  return {
    enabled: !!(a.enabled || b.enabled),
    leaguesFetched: sum("leaguesFetched"), eventsTotal: sum("eventsTotal"), usedInPredictions: sum("usedInPredictions"),
    failures: Array.from(new Set([...(a.failures || []), ...(b.failures || [])])).slice(0, 5),
    fixturesConsidered: sum("fixturesConsidered"), fixturesOutOfScope: sum("fixturesOutOfScope"),
  };
}
function mergeXgCollect(a, b) {
  if (!a) return b || null; if (!b) return a;
  const out = { ...a, ...b };
  for (const k of Object.keys(out)) {
    if (k === "ran") { out.ran = !!(a.ran || b.ran); continue; }
    if (k === "errors") { out.errors = Array.from(new Set([...(a.errors || []), ...(b.errors || [])])).slice(0, 10); continue; }
    if (Number.isFinite(a[k]) && Number.isFinite(b[k])) out[k] = a[k] + b[k];
  }
  return out;
}
function mergeLineupWatch(a, b) {
  if (!a) return b || null; if (!b) return a;
  const n = (a.comparedToday || 0) + (b.comparedToday || 0);
  const avg = (ka, kb) => {
    const sa = (a.comparedToday || 0) * (Number.isFinite(a[ka]) ? a[ka] : 0);
    const sb = (b.comparedToday || 0) * (Number.isFinite(b[kb]) ? b[kb] : 0);
    return n ? Math.round(((sa + sb) / n) * 1000) / 1000 : null;
  };
  return {
    ...a, ...b,
    comparedToday: n,
    morningBrierAvgToday: avg("morningBrierAvgToday", "morningBrierAvgToday"),
    preKickBrierAvgToday: avg("preKickBrierAvgToday", "preKickBrierAvgToday"),
    morningHitsToday: (a.morningHitsToday || 0) + (b.morningHitsToday || 0),
    preKickHitsToday: (a.preKickHitsToday || 0) + (b.preKickHitsToday || 0),
    changedToday: (a.changedToday || 0) + (b.changedToday || 0),
    promotedToday: (a.promotedToday || 0) + (b.promotedToday || 0), // v103 ★6
    cumulative: b.cumulative || a.cumulative || null,
  };
}
// ---- v103: 同日再実行の合算(挑戦者・直前版の関門) ----
/** 挑戦者: 状態・比較・判定は「実際に判定できた、あとの回」の値。今日の件数(同居させた予想・採点・計算の確かめ)は合算する */
function mergeChallengerToday(previous, current) {
  const pick = (current && current.available) ? current : (previous || current || null);
  if (!pick || !previous || !current || !previous.today || !current.today) return pick;
  const add = (k) => {
    const a = Number.isFinite(previous.today[k]) ? previous.today[k] : null, b = Number.isFinite(current.today[k]) ? current.today[k] : null;
    return (a === null && b === null) ? null : (a || 0) + (b || 0);
  };
  return { ...pick, today: { stamped: add("stamped"), scored: add("scored"), pipelineChecked: add("pipelineChecked"), pipelineMismatch: add("pipelineMismatch") } };
}
/** 直前版の関門: 「実際に判定できた回」の値を残す(記録を読めず判定しなかった回の値で上書きしない)。今日答え合わせした更新済みの試合の件数は合算する */
function mergePreKickPromotion(previous, current) {
  const judged = (x) => !!(x && x.gate && x.gate.recordsReadFailed !== true);
  const pick = judged(current) ? current : (judged(previous) ? previous : (current || previous || null));
  if (!pick || !previous || !current || !previous.resolvedToday || !current.resolvedToday) return pick;
  const add = (k) => (previous.resolvedToday[k] || 0) + (current.resolvedToday[k] || 0);
  return { ...pick, resolvedToday: { promoted: add("promoted"), promotedPreKickHits: add("promotedPreKickHits"), promotedMorningHits: add("promotedMorningHits") } };
}
function pickFitRecord(a, b) {
  const has = (x) => x && ((Number.isFinite(x.samples) && x.samples > 0) || x.adopted === true || x.saved === true);
  if (has(b)) return b;
  if (has(a)) return a;
  return b || a || null;
}

/**
 * v106.1: 「サーバーが返事できなかった最長の時間」の、同じ日の合算。測れた記録のうち、最長が大きいほうを残す
 *   (その日のいちばん悪かった値を消さない)。どちらも測れていなければ、新しいほうをそのまま返す。
 */
function mergeLoopStats(previous, current) {
  const ok = (x) => !!(x && x.measured === true && Number.isFinite(x.maxMs));
  if (ok(previous) && ok(current)) return previous.maxMs > current.maxMs ? previous : current;
  if (ok(current)) return current;
  if (ok(previous)) return previous;
  return current || previous || null;
}

function mergeGrowthLogs(previous, current) {
  if (!previous || previous.date !== current.date) return { ...current, runsToday: 1, firstRanAt: current.ranAt, storeUsage: mergeStoreUsage(null, current.storeUsage) };
  const dedupeByStatement = (a, b) => {
    const seen = new Set((a || []).map((f) => f && f.statement));
    return [...(a || []), ...(b || []).filter((f) => !(f && seen.has(f.statement)))];
  };
  // 2026年8月・アップロード後の実機確認で判明: 同じ日に2回実行されると
  //   (日次学習は4:17と、取りこぼし用の8:43の2本立て)この合算処理が
  //   明示した項目しか引き継がないため、**新しく足した項目が消えていた**。
  //   予測カバー率と、無駄削減の実測値を引き継ぐ。
  const mergedFacts = dedupeByStatement(previous.facts, current.facts);
  const mergedOtherFacts = dedupeByStatement(previous.otherFactsToday, current.otherFactsToday);
  const mergedLeagueFacts = dedupeByStatement(previous.leagueFactsToday, current.leagueFactsToday);
  const mergedPlayerFacts = dedupeByStatement(previous.playerFactsToday, current.playerFactsToday);
  const sum = (a, b) => (a || 0) + (b || 0);
  // 優先順位⑦: 「更新できなかった理由」は、同じ選手・同じ項目の重複を除いて合算する
  // (同日に複数回実行しても同じ理由が並ぶだけなので)。
  const mergedUnavailable = (() => {
    const out = [];
    const seen = new Set();
    for (const row of [...(previous.playerUnavailableReasonsToday || []), ...(current.playerUnavailableReasonsToday || [])]) {
      if (!row) continue;
      const k = `${row.playerJa}|${row.fieldJa}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(row);
    }
    return out;
  })();
  return {
    ...current, // 的中率・重み更新有無などの「状態」は最新の実行の値をそのまま使う
    ranAt: current.ranAt,
    firstRanAt: previous.firstRanAt || previous.ranAt,
    runsToday: (previous.runsToday || 1) + 1,
    // 2026年8月・本番確認で気づいた取りこぼし: ...current の展開だけだと、
    //   2回目の実行でこれらが取れなかった日に前回の値まで消える。
    //   また実行中の重複削減の実測は「置き換え」ではなく「合算」が正しい。
    predictionCoverage: current.predictionCoverage || previous.predictionCoverage || null,
    // v99(本番実測 11/7): 同日2回目の実行は「本日実行済みのため見送り」(ran:false)の記録を持ち、
    //   それが1回目の本当の調整結果(採否・指標)を上書きして日次レポートから消していた。
    //   実際に走った方(ran:true)の記録を残す(両方とも見送りなら従来どおり最新)。
    modelTuning: (current.modelTuning && current.modelTuning.ran !== false) ? current.modelTuning
      : (previous.modelTuning && previous.modelTuning.ran !== false) ? previous.modelTuning
        : (current.modelTuning || previous.modelTuning || null),
    storeUsage: mergeStoreUsage(previous.storeUsage, current.storeUsage), // v99
    // v106.1: 返事できなかった最長の時間は、その日の実行のうち大きいほうを残す
    eventLoop: mergeLoopStats(previous.eventLoop, current.eventLoop),
    // ---- v101(本番実測 11/8): 同日2回目の実行が OddsAPI の統計を 0 件で上書きしていた ----
    //   (新規予想 48 件の日に oddsApi.fixturesConsidered が 0 と表示)。件数は合算・失敗一覧は重複排除。
    //   xgCollect(昨日の試合の xG 取得)も同じ型なので合算する。
    oddsApi: mergeOddsApiStats(previous.oddsApi, current.oddsApi),
    xgCollect: mergeXgCollect(previous.xgCollect, current.xgCollect),
    // 直前観測の比較: 今日の件数は合算・累計は最新(累計は保存先の同じキーに積まれる)
    lineupWatch: mergeLineupWatch(previous.lineupWatch, current.lineupWatch),
    // ブレンド比率・較正の学習結果: 記録のある方(samples>0 / fitted)を優先し、無ければ前回を残す
    marketBlendFit: pickFitRecord(previous.marketBlendFit, current.marketBlendFit),
    apifbBlendFit: pickFitRecord(previous.apifbBlendFit, current.apifbBlendFit),
    probCalibration: (current.probCalibration && current.probCalibration.fitted) ? { ...current.probCalibration, appliedToday: (previous.probCalibration && previous.probCalibration.appliedToday || 0) + (current.probCalibration.appliedToday || 0) }
      : (previous.probCalibration || current.probCalibration || null),
    // v104 J: 試合内容モデルの学習結果も同じ規則(今日作った件数は合算・学習結果は記録のある方)
    //   v107: 総得点の見込みを合わせた分布・市場の分布で作った件数(levelBuiltToday・marketBuiltToday)も合算
    matchContent: (current.matchContent && current.matchContent.fitted) ? {
      ...current.matchContent, builtToday: (previous.matchContent && previous.matchContent.builtToday || 0) + (current.matchContent.builtToday || 0),
      levelBuiltToday: (previous.matchContent && previous.matchContent.levelBuiltToday || 0) + (current.matchContent.levelBuiltToday || 0),
      marketBuiltToday: (previous.matchContent && previous.matchContent.marketBuiltToday || 0) + (current.matchContent.marketBuiltToday || 0),
    } : (previous.matchContent || current.matchContent || null),
    // v107: 総得点のモデルは、学習できた回(fitted)の記録を残す。オッズの賭け式の数え上げは合算
    goalsModel: (current.goalsModel && current.goalsModel.fitted) ? current.goalsModel : (previous.goalsModel || current.goalsModel || null),
    oddsMarkets: oddsMarkets.mergeSummaries(previous.oddsMarkets, current.oddsMarkets),
    // v107 案3: オッズ無しの試合用の重みは、判定できた回(evaluated)の記録を残す。今日その重みで立てた予想の数は合算
    noOddsWeights: (() => {
      const pn = previous.noOddsWeights || null, cn = current.noOddsWeights || null;
      const pick = (cn && cn.evaluated) ? cn : (pn && pn.evaluated) ? pn : (cn || pn);
      if (!pick) return null;
      const sumOf = (k) => ((pn && pn[k]) || 0) + ((cn && cn[k]) || 0);
      return { ...pick, usedToday: sumOf("usedToday"), altStampedToday: sumOf("altStampedToday"), blockedToday: sumOf("blockedToday") };
    })(),
    // v108: xG の過去ぶんは、実際に走った回(ran)の記録を残す。今夜の問い合わせの数・取れた数は合算
    xgHistory: (() => {
      const px = previous.xgHistory || null, cx = current.xgHistory || null;
      const pick = (cx && cx.ran) ? cx : (px && px.ran) ? px : (cx || px);
      if (!pick) return null;
      const sumOf = (k) => ((px && px[k]) || 0) + ((cx && cx[k]) || 0);
      return { ...pick, callsToday: sumOf("callsToday"), fetchedToday: sumOf("fetchedToday"), withXgToday: sumOf("withXgToday"), noXgToday: sumOf("noXgToday"),
        missingInResponse: sumOf("missingInResponse"), recheckedToday: sumOf("recheckedToday"), recheckFoundToday: sumOf("recheckFoundToday"), gaveUpToday: sumOf("gaveUpToday") };
    })(),
    // v108: スコアの形の測定は、測れた回(available)の記録を残す
    scoreShape: (current.scoreShape && current.scoreShape.available) ? current.scoreShape : (previous.scoreShape || current.scoreShape || null),
    // v108: 長い記憶は、読めた回(ok)の記録を残す。今夜足した件数・回収した件数は合算
    experience: (() => {
      const pe = previous.experience || null, ce = current.experience || null;
      const pick = (ce && ce.ok) ? ce : (pe && pe.ok) ? pe : (ce || pe);
      if (!pick) return null;
      const sumOf = (k) => ((pe && pe[k]) || 0) + ((ce && ce[k]) || 0);
      return { ...pick, appendedToday: sumOf("appendedToday"), recoveredToday: sumOf("recoveredToday") };
    })(),
    // v104.1 K: 確信ピックも同じ規則(今日刻印した件数はランクごとに合算・学習結果は記録のある方)
    confidenceTiers: (() => {
      const p = previous.confidenceTiers || null, c = current.confidenceTiers || null;
      const sumStamped = (a, b) => {
        if (!a && !b) return null;
        const out = {};
        for (const k of ["S", "A", "B", "skip", "none"]) out[k] = ((a && a[k]) || 0) + ((b && b[k]) || 0);
        return out;
      };
      const base = (c && c.fitted) ? c : (p || c);
      return base ? { ...base, stampedToday: sumStamped(p && p.stampedToday, c && c.stampedToday) } : null;
    })(),
    // v98 の採用記録: 2回目の実行で採用が0件でも、1回目の採用(名前つき)を消さない
    dynamicUniverse: (current.dynamicUniverse && Array.isArray(current.dynamicUniverse.adoptedNow) && current.dynamicUniverse.adoptedNow.length)
      ? current.dynamicUniverse
      : (previous.dynamicUniverse || current.dynamicUniverse || null),
    apiRunMemo: (() => {
      const a = previous.apiRunMemo, b = current.apiRunMemo;
      if (!a) return b || null;
      if (!b) return a;
      const hits = (a.hits || 0) + (b.hits || 0);
      return {
        hits, misses: (a.misses || 0) + (b.misses || 0), savedRequests: hits,
        entries: Math.max(Number(a.entries) || 0, Number(b.entries) || 0), // v102.1: 同じ日に複数回まわしたときは、多いほう(記憶は実行ごとに作り直すので足さない)
        noteJa: hits > 0
          ? `本日の実行で同じ問い合わせが${hits}回発生したため、APIリクエストを${hits}件節約しました(取得データの量・鮮度は変わりません)。`
          : "重複した問い合わせはありませんでした。",
      };
    })(),
    facts: mergedFacts,
    factsAddedToday: mergedFacts.length,
    otherFactsToday: mergedOtherFacts,
    coachChangesDetectedToday: sum(previous.coachChangesDetectedToday, current.coachChangesDetectedToday),
    transferFactsAddedToday: sum(previous.transferFactsAddedToday, current.transferFactsAddedToday),
    knowledgeItemsSavedToday: sum(previous.knowledgeItemsSavedToday, current.knowledgeItemsSavedToday),
    knowledgeItemsDuplicateToday: sum(previous.knowledgeItemsDuplicateToday, current.knowledgeItemsDuplicateToday),
    // 2026年8月・優先順位⑥: リーグ単位の日次蓄積も、同日複数回実行された場合は
    // 合算する(既存のcoachChangesDetectedToday等と同じ方針)。
    // 日付ベースのローテーションのため、同日に複数回実行しても対象リーグの
    // 顔ぶれは変わらない(=足し算すると二重計上になる)。実際に処理できた
    // リーグ数として、実行間の最大値を採用する。
    leaguesAnalyzedToday: Math.max(previous.leaguesAnalyzedToday || 0, current.leaguesAnalyzedToday || 0),
    mandatoryLeaguesAnalyzedToday: Math.max(previous.mandatoryLeaguesAnalyzedToday || 0, current.mandatoryLeaguesAnalyzedToday || 0),
    extendedLeaguesAnalyzedToday: Math.max(previous.extendedLeaguesAnalyzedToday || 0, current.extendedLeaguesAnalyzedToday || 0),
    leagueFactsAddedToday: mergedLeagueFacts.length,
    leagueFactsDuplicateToday: sum(previous.leagueFactsDuplicateToday, current.leagueFactsDuplicateToday),
    leagueFactsToday: mergedLeagueFacts,
    // 2026年8月・優先順位⑦: 選手の日次更新。対象選手は日付ベースのローテーションで
    // 決まるため、同日の再実行では顔ぶれが変わらない(=最大値を採用する)。
    // 事実の件数・項目数は、リーグと同じく重複排除したうえで数える。
    playersCheckedToday: Math.max(previous.playersCheckedToday || 0, current.playersCheckedToday || 0),
    playersUpdatedToday: Math.max(previous.playersUpdatedToday || 0, current.playersUpdatedToday || 0),
    playerFactsAddedToday: mergedPlayerFacts.length,
    playerFactsDuplicateToday: sum(previous.playerFactsDuplicateToday, current.playerFactsDuplicateToday),
    playerFactsToday: mergedPlayerFacts,
    playerFieldsUpdatedToday: Math.max(previous.playerFieldsUpdatedToday || 0, current.playerFieldsUpdatedToday || 0),
    playerFieldsPermanentlyUnavailable: Math.max(previous.playerFieldsPermanentlyUnavailable || 0, current.playerFieldsPermanentlyUnavailable || 0),
    playerFieldsRetryableToday: Math.max(previous.playerFieldsRetryableToday || 0, current.playerFieldsRetryableToday || 0),
    playerUnavailableReasonsToday: mergedUnavailable,
    matchesResolvedToday: sum(previous.matchesResolvedToday, current.matchesResolvedToday),
    // v97: 同日の再実行では同じ保留分を見送るため、最新の実行の値を採用する(足さない)
    pendingSkippedNotFinished: current.pendingSkippedNotFinished ?? previous.pendingSkippedNotFinished ?? 0,
    newPredictionsLogged: sum(previous.newPredictionsLogged, current.newPredictionsLogged),
    hypothesesConfirmed: sum(previous.hypothesesConfirmed, current.hypothesesConfirmed),
    hypothesesDiscarded: sum(previous.hypothesesDiscarded, current.hypothesesDiscarded),
    reflectionsSaved: sum(previous.reflectionsSaved, current.reflectionsSaved),
    profilesGenerated: sum(previous.profilesGenerated, current.profilesGenerated),
    // 第8次監査(Low)の修正: 「見解が変わった/変わらなかったクラブ数」は同じ11クラブを
    // 実行のたびに数え直すため、sumすると14回実行で154クラブ分に水増しされていた。
    // 同日の再実行では最大値を採用する(リーグ・選手と同じ規則)。
    aiViewsChanged: Math.max(previous.aiViewsChanged || 0, current.aiViewsChanged || 0),
    aiViewsUnchanged: Math.max(previous.aiViewsUnchanged || 0, current.aiViewsUnchanged || 0),
    // 第8次監査(Medium)の修正: 同日の1回目で重みが更新され(true)、2回目が更新なし(false)
    // だと、`...current`の上書きでtrueが消え、「重みを更新しました」の実績が
    // メトリクスとダッシュボードから消えていた。その日一度でも更新されていれば残す。
    weightsUpdated: !!(previous.weightsUpdated || current.weightsUpdated),
    weightsUpdatedV2: !!(previous.weightsUpdatedV2 || current.weightsUpdatedV2),
    v2AccuracyBefore: current.v2AccuracyBefore ?? previous.v2AccuracyBefore ?? null,
    v2AccuracyAfter: current.v2AccuracyAfter ?? previous.v2AccuracyAfter ?? null,
    // 第5次監査で発見した「成長ログの肥大化」の修正。
    //   この3項目だけが重複排除も上限も無いまま単純連結されていた。
    //   API-Footballが落ちている日は1回の実行で約100件のエラー文字列が出るため、
    //   同日に何度も実行されると learn:growthlog:<date> という**1つのJSON値**に
    //   千件以上の文字列が積み上がる。この値は実行のたびに読み込み→結合→
    //   2つのキーへ書き戻すため転送量が二乗で増え、さらに
    //   learn:growthlog:latest はトップページを開くたびに取得される。
    //   同じ内容を何度も並べても情報は増えないので、重複排除したうえで上限を設ける。
    failureReasonsToday: capList([...(previous.failureReasonsToday || []), ...(current.failureReasonsToday || [])]),
    successReasonsToday: capList([...(previous.successReasonsToday || []), ...(current.successReasonsToday || [])]),
    llmSkippedReasons: Array.from(new Set([...(previous.llmSkippedReasons || []), ...(current.llmSkippedReasons || [])])),
    // 優先順位⑫: 同日に複数回実行された場合、重要度の内訳は合算し、
    // 「今日いちばん学ぶ価値があったこと」は重要な方を残す。
    importanceSummary: mergeImportanceSummaries(previous.importanceSummary, current.importanceSummary),
    // 宇宙収集は輪番のため、同日の再実行では対象が同じ=最大値を採用する。
    // 変化の一覧は内容で重複排除する。
    universe: (() => {
      const p = previous.universe; const c = current.universe;
      if (!p) return c || null;
      if (!c) return p;
      const seen = new Set();
      const changes = [...(p.changesDetected || []), ...(c.changesDetected || [])]
        .filter((x) => { const k = `${x.club}|${x.changeJa}`; if (seen.has(k)) return false; seen.add(k); return true; })
        .slice(0, 20);
      return {
        coreClubsPlanned: Math.max(p.coreClubsPlanned || 0, c.coreClubsPlanned || 0),
        coreClubsUpdated: Math.max(p.coreClubsUpdated || 0, c.coreClubsUpdated || 0),
        squadsUpdated: Math.max(p.squadsUpdated || 0, c.squadsUpdated || 0),
        playersUpdated: Math.max(p.playersUpdated || 0, c.playersUpdated || 0),
        xgClubsUpdated: Math.max(p.xgClubsUpdated || 0, c.xgClubsUpdated || 0),
        standingsLeaguesUpdated: Math.max(p.standingsLeaguesUpdated || 0, c.standingsLeaguesUpdated || 0),
        changesDetected: changes,
        skipped: capList([...(p.skipped || []), ...(c.skipped || [])]),
        errors: capList([...(p.errors || []), ...(c.errors || [])]),
        errorCount: (p.errorCount || 0) + (c.errorCount || 0),
        playersIndexed: Math.max(p.playersIndexed || 0, c.playersIndexed || 0),
        playersFromSquadSync: Math.max(p.playersFromSquadSync || 0, c.playersFromSquadSync || 0),
        playersFromDetailStats: Math.max(p.playersFromDetailStats || 0, c.playersFromDetailStats || 0),
        agendaClubsApplied: Array.from(new Set([...(p.agendaClubsApplied || []), ...(c.agendaClubsApplied || [])])),
        unresolvedClubs: (() => {
          const seen = new Set(); const out = [];
          for (const u of [...(p.unresolvedClubs || []), ...(c.unresolvedClubs || [])]) {
            if (u && u.nameEn && !seen.has(u.nameEn)) { seen.add(u.nameEn); out.push(u); }
          }
          return out;
        })(),
        // v104.1: チームIDの本人確認。件数は実行ごとの合算、差し替えの記録はクラブごとに最後のものを残す
        identity: (p.identity || c.identity) ? (() => {
          const a = p.identity || {}, b = c.identity || {};
          const out = {};
          for (const k of ["checked", "verified", "healed", "cleared", "deferred", "suspectKept", "replaced"]) out[k] = (a[k] || 0) + (b[k] || 0);
          return out;
        })() : null,
        identityFixes: (() => {
          const byName = new Map();
          for (const f of [...(p.identityFixes || []), ...(c.identityFixes || [])]) if (f && f.nameEn) byName.set(f.nameEn, f);
          return [...byName.values()].slice(0, 30);
        })(),
        // v104.1(総点検): 名前が合わない疑い(直してはいない。クラブごとに最後のものを残す)・対応表の動的クラブの確認状況
        identitySuspects: (() => {
          const byName = new Map();
          for (const f of [...(p.identitySuspects || []), ...(c.identitySuspects || [])]) if (f && f.nameEn) byName.set(f.nameEn, f);
          return [...byName.values()].slice(0, 20);
        })(),
        teamMapDynamic: c.teamMapDynamic || p.teamMapDynamic || null,
        playerIndex: c.playerIndex || p.playerIndex || null,
      };
    })(),
    // ---- 2026年8月・「本当に毎日賢くなるAI」フェーズの項目の合算規則 ----
    // 答え合わせ件数は実行ごとに別の試合なので合算。予測変化・特徴量有効性・
    // 学習計画・学習証明は「その日最後に計算できた値」を残す(後の実行がnullでも
    // 前の実行の実測を消さない)。
    accuracyScoredToday: sum(previous.accuracyScoredToday, current.accuracyScoredToday),
    predictionShift: current.predictionShift || previous.predictionShift || null,
    featureEffectiveness: current.featureEffectiveness || previous.featureEffectiveness || null,
    learningAgenda: current.learningAgenda || previous.learningAgenda || null,
    agendaAppliedToday: current.agendaAppliedToday || previous.agendaAppliedToday || null,
    learningProof: current.learningProof || previous.learningProof || null,
    // v103: 挑戦者・直前版の関門は「その日、実際に判定できた回」の値を残す(後の実行が読めなかった回でも前の実測を消さない)
    challenger: mergeChallengerToday(previous.challenger, current.challenger),
    preKickPromotion: mergePreKickPromotion(previous.preKickPromotion, current.preKickPromotion),
    // v103.1: 見出しの集計は「保存できた回」の要約を残す(あとの実行が読めなかった回でも、前の回の実測を消さない)
    headline: (current.headline && current.headline.saved) ? current.headline : (previous.headline || current.headline || null),
    // v105.1: 切り分け表は「作れた回」の表を残す。順位を引くリーグの決め方の内訳(今日の新しい予想)は、実行ごとに別の試合なので合算する
    diagnosis: current.diagnosis || previous.diagnosis || null,
    // v106: 学習の材料の鮮度は、点検できた回のものを残す
    corpusFreshness: (current.corpusFreshness && current.corpusFreshness.checked) ? current.corpusFreshness : (previous.corpusFreshness || current.corpusFreshness || null),
    leagueRule: (() => {
      const p = previous.leagueRule, c = current.leagueRule;
      if (!p) return c || null;
      if (!c) return p;
      const out = { v: c.v ?? p.v ?? null };
      for (const k of ["predictions", "matchLeague", "ownLeague", "unknownHome", "unknownAway", "differsFromLegacy"]) out[k] = (p[k] || 0) + (c[k] || 0);
      return out;
    })(),
    // AI知能計測ラウンド(ご指示①〜⑨): 知能レポート(自己評価・成長率など)も
    // 「その日最後に計算できた値」を残す(後の実行がまだ計算していなくても
    // 前の実行の実測を消さない)。
    intelligence: current.intelligence || previous.intelligence || null,
    // 成長可視化ラウンド: カテゴリ別の学習内訳(その日最後に保存できた累計値)
    knowledgeByCategoryToday: current.knowledgeByCategoryToday || previous.knowledgeByCategoryToday || null,
    errors: capList([...(previous.errors || []), ...(current.errors || [])]),
    // v92: 同日再実行では件数を合算し、内訳は重複排除して上限内に収める
    warnings: mergeWarningSummaries(previous.warnings, current.warnings),
  };
}

// 依存を増やさない小さな安定ハッシュ(knowledgeStore.js の stableHash と同じ方式)。
// 「前回と根拠が1文字も変わっていないか」の比較だけに使う。
function stableTextHash(input) {
  const s = String(input || "");
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 + c + i, 0x85ebca6b) >>> 0;
  }
  return (h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0"));
}

// 優先順位⑫: 同じ日に複数回実行されたときの、重要度内訳の合算。
// 件数は足し算、ハイライトは重要度の高い順に最大5件だけ残す。
function mergeImportanceSummaries(prev, cur) {
  if (!prev) return cur || null;
  if (!cur) return prev;
  const IMP_ORDER = { critical: 4, high: 3, medium: 2, low: 1, routine: 0 };
  const counts = {};
  for (const k of ["critical", "high", "medium", "low", "routine"]) {
    counts[k] = ((prev.counts && prev.counts[k]) || 0) + ((cur.counts && cur.counts[k]) || 0);
  }
  const seen = new Set();
  const highlights = [...(prev.highlights || []), ...(cur.highlights || [])]
    .filter((h) => { const k = `${h.teamJa}|${h.statement}`; if (seen.has(k)) return false; seen.add(k); return true; })
    .sort((a, b) => (IMP_ORDER[b.level] || 0) - (IMP_ORDER[a.level] || 0))
    .slice(0, 5);
  const notableCount = counts.critical + counts.high;
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  return {
    counts, notableCount, highlights,
    summaryJa: notableCount > 0
      ? `本日学んだ${total}件のうち、${counts.critical}件が最重要、${counts.high}件が重要でした。`
      : `本日学んだ${total}件は、いずれも日常的な更新の範囲でした(特筆すべき変化はありませんでした)。`,
  };
}

// 成長ログに載せるリストの上限。重複を除いたうえで先頭N件だけ残し、
// 打ち切った場合は「何件省略したか」を正直に記す(黙って捨てない)。
//
// ■ 第6次監査(第5次の修正内容そのものの検証)で発見した2つの不具合の修正
//   (1) この関数は最初、文字列だけを想定して `typeof s === "string"` で
//       絞り込んでいた。ところが failureReasonsToday / successReasonsToday は
//       **オブジェクトの配列**({id, labelJa, detail, teamEn})である。
//       その結果、同じ日に2回目の実行が走ると、今日分析した失敗理由・成功理由が
//       **まるごと消える**という深刻な後退を招いていた
//       (Renderのスリープ復帰や6時間ごとのcronで、同日2回目は日常的に起きる)。
//   (2) 重複を「(N件)」と文面に書き足していたため、次の実行でその文字列を
//       もう一度この関数に通すと「(2件)(2件)」と入れ子になり、
//       件数そのものも誤りになっていた。
//   対策: 文字列でもオブジェクトでも扱えるようにし、件数は文面に書き足さず
//   別フィールド(occurrences)として持つ。文面は決して書き換えない。
const GROWTH_LOG_LIST_CAP = 60;
function capList(list, cap = GROWTH_LOG_LIST_CAP) {
  const items = (list || []).filter((v) => v !== null && v !== undefined && v !== "");
  // 同じ内容が何度出たかは残す価値があるので、内容をキーにまとめる。
  // 文字列はそのまま、オブジェクトはJSONを鍵にする(文面は一切変えない)。
  const COUNT_SUFFIX = /【(\d+)回】$/;
  const byKey = new Map();
  for (const v of items) {
    // 前回の実行で付けた「【N回】」を一度はがしてから数え直す。
    // これをしないと再実行のたびに入れ子になり、件数も誤りになる。
    const isStr = typeof v === "string";
    const m = isStr ? v.match(COUNT_SUFFIX) : null;
    const base = isStr ? (m ? v.slice(0, m.index) : v) : v;
    const n = m ? Number(m[1]) : (!isStr && v && Number.isFinite(v.occurrences) ? v.occurrences : 1);
    let bare = base;
    if (!isStr && base && typeof base === "object" && "occurrences" in base) {
      bare = { ...base }; delete bare.occurrences;
    }
    let key;
    try { key = isStr ? bare : JSON.stringify(bare); } catch (e) { key = String(bare); }
    const hit = byKey.get(key);
    if (hit) hit.occurrences += n;
    else byKey.set(key, { value: bare, occurrences: n });
  }
  const unique = Array.from(byKey.values()).map(({ value, occurrences }) => {
    if (occurrences <= 1) return value;
    // 文字列は別フィールドを持てないため、末尾に一度だけ回数を付ける。
    if (typeof value === "string") return `${value}【${occurrences}回】`;
    return { ...value, occurrences };
  });
  if (unique.length <= cap) return unique;
  return [...unique.slice(0, cap), `…ほか${unique.length - cap}種類を省略しました(表示件数の上限${cap}件)`];
}

// ---- v80(2026年9月1日・利用者の承認 案8): 学習済み大会の「全試合」を予測対象へ ----
//   これまで予測対象は登録クラブ(UEFA上位100+利用者登録)の次の試合だけだった。
//   学習の燃料は「答え合わせ済みの件数」なので、学習済み12大会の今日・明日の
//   全試合を対象に加えてサンプル供給量を数倍にする(公開前フルスロットルの中核)。
//   コスト設計: /fixtures?date=1回で全世界のその日の試合が取れるため、
//   一覧の取得は日付あたり1リクエストだけ。各試合の予測コストは従来と同じ
//   仕組み(チームごとのフォーム取得はteamFormCacheで実行内共有)。
//   でっち上げ禁止: 対象は実際にAPIが返した未開始(NS/TBD)の試合のみ。
async function buildExtraFixtureTeams(deps, opts) {
  const o = opts || {};
  const cap = Number.isFinite(o.cap) ? o.cap : 0;
  if (cap <= 0) return { teams: [], scanned: 0, totalEligible: 0, reasonJa: "通常モード(拡張なし)" };
  const learnedIds = o.learnedIds instanceof Set ? o.learnedIds : new Set(o.learnedIds || []);
  const out = [];
  const seen = new Set(o.excludeFixtureIds || []);
  let scanned = 0;
  for (const d of o.dates || []) {
    const res = await deps.callApiFootball("/fixtures", { date: d });
    for (const fx of (res && res.response) || []) {
      scanned++;
      const lid = fx && fx.league && Number(fx.league.id);
      const st = fx && fx.fixture && fx.fixture.status && fx.fixture.status.short;
      const fid = fx && fx.fixture && fx.fixture.id;
      if (!fid || seen.has(fid) || !learnedIds.has(lid)) continue;
      if (st !== "NS" && st !== "TBD") continue; // 開始済み・延期などは対象外
      if (!fx.teams || !fx.teams.home || !fx.teams.home.id || !fx.teams.away || !fx.teams.away.id) continue;
      seen.add(fid);
      // 予測ループの既存の本体をそのまま使えるよう「主体チーム」の形にして返す。
      // presetFixture: この試合を直接使う(次戦の再検索をしない=リクエスト節約)
      // apiTeamId: 名前からのID解決(resolveTeamId)を飛ばす(誤解決も防ぐ)
      out.push({
        nameEn: fx.teams.home.name, nameJa: fx.teams.home.name,
        apiTeamId: fx.teams.home.id, presetFixture: fx, synthetic: true,
      });
    }
  }
  // キックオフの近い順に採用(答え合わせが早く返る試合ほど学習が速く回るため)
  out.sort((a, b) => new Date(a.presetFixture.fixture.date) - new Date(b.presetFixture.fixture.date));
  return { teams: out.slice(0, cap), scanned, totalEligible: out.length };
}

async function runDailyLearning(deps) {
  // v106.1: 「サーバーが返事できなかった時間」の見張り(下の loopWatch。20ms ごとのタイマー)を、この関数がどう終わっても
  //   (最後まで走っても、途中で例外が出ても)必ず止める。そのために、関数の中身の全体を try { … } finally { … } で囲む。
  //   囲んだ中身の字下げは変えていない(差分を小さく保つため。行頭2文字の宣言を探す v92 の点検も、そのまま効く)。
  const loopWatchRef = { current: null };
  try {
  const {
    callApiFootball: rawCallApiFootball, resolveTeamId,
    upstashEnabled, upstashCmd, upstashGetJSON, upstashSetJSON,
    now, generateLLM, getApiPlanInfo, getSharedApiBudget,
    // 第7次監査で追加: 日付キーの基準となるタイムゾーンを呼び出し側から渡す。
    // これが無いとUTC基準になり、日本の利用者が「今朝動いた」と感じる実行が
    // 前日の記録として保存され、健康診断が一日中「実行記録がありません」と
    // 誤報していた。未指定なら従来通りUTC(既存のテストとの後方互換)。
    appDateKey: appDateKeyFn,
    // 2026年8月・優先順位⑲/⑳で追加(いずれも任意。未指定でも従来通り動く)
    //   knowledgeGraph  … クラブ→監督→戦術→選手→怪我→布陣→試合→分析→学習結果 を
    //                     相互に辿れる知識グラフ
    //   thoughtTimeline … 見立て→きっかけ→予測→結果→学び を1本の線として記録する
    knowledgeGraph, thoughtTimeline,
  } = deps;
  // ---- 2026年8月・全機能監査での実測にもとづく無駄の削減 ----
  //   1回の日次学習で同じAPIを同じ引数で何度も呼んでいた(実測: 1,063回のうち
  //   ユニークは832回 = **231回・22%が完全な重複**)。特に
  //   /standings は42回、/players/topscorers は22回、同一試合の
  //   /fixtures/statistics は各20回、同じ引数で呼ばれていた。
  //   予測対象をTOP100へ広げたことで、この重複はさらに増えていた。
  //
  //   1回の実行(数分)の中では、これらの応答は変化しない。
  //   **実行中だけ有効な記憶**を挟むことで、取得するデータ量・鮮度・
  //   更新頻度は一切減らさずに、無駄な通信だけを消す
  //   (最終方針③「精度>コスト。無駄だけ削る」に沿う)。
  const RUN_MEMO_ENDPOINTS = new Set([
    "/standings", "/players/topscorers", "/players/topassists",
    "/injuries", "/fixtures/statistics", "/fixtures/headtohead",
    "/teams", "/players/squads", "/leagues", "/coachs", "/fixtures/lineups",
    // /fixtures も1回の実行の中では変わらない(直近10試合・次の試合・特定ID)。
    // フォーム計算ループと予測ループが同じクラブを二度取りに行っていた。
    "/fixtures",
  ]);
  const RUN_MEMO_MAX = 4000; // 暴走時の安全弁(1回の実行でこれを超えることは無い想定)
  const runMemo = new Map();
  let runMemoHits = 0, runMemoMisses = 0;
  const callApiFootball = async (endpoint, params, opts) => {
    if (!RUN_MEMO_ENDPOINTS.has(endpoint) || runMemo.size >= RUN_MEMO_MAX) {
      return rawCallApiFootball(endpoint, params, opts);
    }
    const key = endpoint + "?" + JSON.stringify(params || {});
    if (runMemo.has(key)) { runMemoHits++; return runMemo.get(key); }
    runMemoMisses++;
    // 失敗はキャッシュしない(次の呼び出しでちゃんと再試行させる)
    const result = await rawCallApiFootball(endpoint, params, opts);
    runMemo.set(key, result);
    return result;
  };

  const nowFn = typeof now === "function" ? now : () => new Date();
  const runAt = nowFn();
  // v102: 学習を始めた時点の、この処理のメモリの実測(成長ログの processMemory に、終わりの値と並べて残す)
  const processMemoryAtStart = memorySnapshot();
  const dateKey = typeof appDateKeyFn === "function"
    ? appDateKeyFn(runAt)
    : runAt.toISOString().slice(0, 10); // YYYY-MM-DD(利用者のいる地域の「今日」)
  // 2026年8月・完全自動Learning Cycle ⑧「Learning Time」: 学習にかかった実時間を計測する。
  const learningStartedAtMs = Date.now();

  if (!upstashEnabled) {
    return { ok: false, reason: "NO_UPSTASH", message: "Upstash未設定のため学習エンジンは記録できません(.envのUPSTASH_REDIS_REST_URL/TOKENを確認してください)。" };
  }

  const knowledgeStore = createKnowledgeStore({ upstashEnabled, upstashCmd, upstashGetJSON, upstashSetJSON });
  // 2026年8月・優先順位⑫: その日に学んだ内容を「重要度つき」で集める。
  // 単に件数を数えるのではなく、何が最重要だったかを利用者へ伝えるため。
  const learnedWithImportance = [];
  // 実データから拾った手がかりを、クラブごとに集約しておく
  // (重要度の判定は、1つの事実だけでなく「そのクラブに今日何が起きたか」を
  //  まとめて見た方が正確になるため)。
  const teamSignals = new Map();
  const signalOf = (nameEn) => {
    if (!teamSignals.has(nameEn)) teamSignals.set(nameEn, {});
    return teamSignals.get(nameEn);
  };
  /**
   * 知識を保存し、同時に「なぜ学ぶ価値があると判断したか」を記録する。
   * 既存の saveKnowledgeItem をそのまま使うので、保存の挙動は変えていない。
   */
  // どのカテゴリの知識に、どの手がかりを使ってよいか。
  //
  // ■ 監査で発見した重大な欠陥の修正
  //   当初はクラブ単位で集めた手がかり(監督交代・移籍件数など)を、
  //   **そのクラブの全ての知識に無条件で適用**していた。その結果、
  //   「直近5試合の得失点差が上昇しました(+0.31)」という何でもない事実に対して
  //   「監督が交代しました。だから最優先で学ぶべきと判断しました」という
  //   **その項目とは無関係な理由**が付き、しかもそれが画面の最も目立つ場所に
  //   「AIがこれを学ぶべきと判断した理由」として表示されていた。
  //   理由が事実と食い違っている以上、これはでっち上げそのものだった。
  //   知識の種類ごとに、その項目について語ってよい手がかりだけを使う。
  const SIGNALS_ALLOWED_BY_CATEGORY = {
    coachChange: ["coachChanged"],
    transferImpact: ["transferCount"],
    injuries: ["injuryCount", "previousInjuryCount"],
    recentFormTrend: ["formDelta", "streak"],
    homeAway: ["formDelta"],
    matchReflection: ["predictionMissMargin"],
    predictionFailureReason: ["predictionMissMargin"],
    predictionContextualFailure: ["predictionMissMargin"],
    predictionSuccessReason: [],
  };
  const saveWithImportance = async (item, extraSignals) => {
    const result = await knowledgeStore.saveKnowledgeItem(item);
    if (result.saved) {
      const allowed = SIGNALS_ALLOWED_BY_CATEGORY[item.category] || [];
      const clubSignals = teamSignals.get(item.teamEn) || {};
      const picked = {};
      for (const k of allowed) if (clubSignals[k] !== undefined) picked[k] = clubSignals[k];
      const importance = assessImportance({
        category: item.category,
        ...picked,
        ...(extraSignals || {}),
      });
      learnedWithImportance.push({
        teamEn: item.teamEn, teamJa: item.teamJa || item.teamEn,
        category: item.category, statement: item.statement, importance,
      });
      // 重要度と判断理由は知識そのものにも書き戻す(後から検証できるように)
      // 監査の指摘への対応: 上限もTTLも無いまま書き続けていた。
      // 知識そのものの失効(最長60日)より長く残す意味は無いので、90日で消す。
      await upstashSetJSON(`knowledge:importance:${result.hash}`, {
        level: importance.level, score: importance.score,
        reasonJa: importance.reasonJa, signals: importance.signals,
        recordedAt: runAt.toISOString(),
      }).catch(() => {});
      await upstashCmd(["EXPIRE", `knowledge:importance:${result.hash}`, "7776000"]).catch(() => {});
    }
    return result;
  };
  // 2026年8月・優先順位⑦: APIリクエスト予算ガード。1日の上限に静かに突き当たって
  // 「エラーだらけで知識0件」になる事故(優先順位⑨のご指摘)を防ぐため、消費量を
  // 記録し、予算が尽きそうなときはオプション扱いの処理を理由つきで見送る。
  // 2026年8月・優先順位⑪: 1日の上限は、次の優先順位で決める。
  //   1. API-Footballのレスポンスヘッダーから自動判定した実際の契約プランの上限
  //      (Pro加入後にAPI_DAILY_BUDGETを設定し忘れても自動的に追従する)
  //   2. 環境変数 API_DAILY_BUDGET(自動判定より小さく抑えたい場合の手動指定)
  //   3. 既定値100(無料プラン想定)
  // 「自動判定より手動設定の方が大きい」場合は、実際には使えない量を使おうとして
  // 大量のエラーになるため、安全側(小さい方)を採用する。
  const detectedPlan = (typeof getApiPlanInfo === "function") ? getApiPlanInfo() : null;
  const detectedLimit = detectedPlan && detectedPlan.detectedDailyLimit;
  const manualLimit = Number(process.env.API_DAILY_BUDGET) || null;
  let effectiveDailyBudget;
  let budgetSourceJa;
  if (detectedLimit && manualLimit) {
    effectiveDailyBudget = Math.min(detectedLimit, manualLimit);
    budgetSourceJa = detectedLimit <= manualLimit
      ? `API-Footballから自動判定した実際の上限(${detectedLimit}件/日・${detectedPlan.planNameJa})を採用しました(API_DAILY_BUDGET=${manualLimit}は実際の上限を超えているため、安全のため自動判定値を使います)。`
      : `手動設定のAPI_DAILY_BUDGET=${manualLimit}件/日を採用しました(実際の契約上限は${detectedLimit}件/日・${detectedPlan.planNameJa})。`;
  } else if (detectedLimit) {
    effectiveDailyBudget = detectedLimit;
    budgetSourceJa = `API-Footballから自動判定した実際の上限(${detectedLimit}件/日・${detectedPlan.planNameJa})を採用しました。手動設定は不要です。`;
  } else if (manualLimit) {
    effectiveDailyBudget = manualLimit;
    budgetSourceJa = `手動設定のAPI_DAILY_BUDGET=${manualLimit}件/日を採用しました(まだAPI-Footballを呼べていないため、実際の契約プランは自動判定できていません)。`;
  } else {
    effectiveDailyBudget = DEFAULT_DAILY_BUDGET;
    budgetSourceJa = `既定値(${DEFAULT_DAILY_BUDGET}件/日・無料プラン想定)を採用しました。`;
  }
  // 2026年8月・API予算ガードの構造的修正:
  // 予算チェックは callApiFootball の内部へ移した(どこから呼んでも必ず通る)。
  // ここで別インスタンスを作ると二重計上になるため、server.js が持つ
  // 共有インスタンスを使う。注入されていない場合(単体テスト等)だけ自前で作る。
  const usingSharedBudget = (typeof getSharedApiBudget === "function");
  const apiBudget = usingSharedBudget
    ? await getSharedApiBudget()
    : createApiBudget({
      upstashEnabled, upstashGetJSON, upstashSetJSON,
      dailyBudget: effectiveDailyBudget,
      userReserve: Number(process.env.API_USER_RESERVE) || DEFAULT_USER_RESERVE,
    });
  if (typeof getSharedApiBudget !== "function") await apiBudget.init(dateKey);
  const memoryStore = createMemoryStore({ upstashEnabled, upstashCmd, upstashGetJSON, upstashSetJSON });
  const relationshipIndex = createRelationshipIndex({ upstashEnabled, upstashGetJSON, upstashSetJSON });
  const clubProfileEngine = createClubProfileEngine({ generateLLM, knowledgeStore, setRelation: relationshipIndex.setRelation });

  const errors = [];
  // v92: errors は「学習の本体が失敗した」記録。warnings は「付加的な処理が失敗したが本体は続行した」記録。
  //   後者はこれまで catch で黙って捨てられ、失敗した事実が誰にも見えなかった(クラブElo中継と同じ欠陥クラス)。
  const jobLog = { warnings: [], warningsDropped: 0 };
  const warn = (tag, e) => noteWarning(jobLog, tag, e);
  // 予算の初期化で黙って続行した失敗(旧形式の読み出し等)も合流させる
  try { for (const w of ((apiBudget.summary() || {}).initWarnings || [])) warn(`apibudget:${w}`); } catch (e) { warn("apibudget_summary_failed", e); }
  const factsToday = [];
  const failureReasonsToday = []; // Failure Learning(ご要望①): 今日外れた予測の理由一覧
  const successReasonsToday = []; // 2026年8月・完全自動Learning Cycle ⑧: 今日当たった予測の理由一覧
  let matchesResolvedToday = 0;
  let newPredictionsLogged = 0;
  let hypothesesConfirmed = 0; // Hypothesis Engine: 検証の結果、当たっていた状態仮説の件数
  let hypothesesDiscarded = 0; // Hypothesis Engine: 検証の結果、外れて破棄した状態仮説の件数
  const roiAggToday = emptyRoiDaily(); // 精度証明ラウンド⑤: 本日のROI集計(オッズつきの答え合わせ)
  let reflectionsSaved = 0; // Layer4: 当たり/外れ問わず「振り返り」を保存した件数
  const dataMissingTeams = []; // v98: 外れた試合でデータが欠けていたチーム(翌日の優先取得候補)
  let dynamicUniverseToday = null; // v98: 動的クラブ宇宙の今日の採用結果(成長ログへ開示)
  let profilesGenerated = 0; // Layer2: 新しく生成した固定知識(クラブプロフィール)の件数
  let aiViewsChanged = 0; // Layer3: 前日から見解が変わったクラブの件数
  let aiViewsUnchanged = 0;
  const llmSkippedReasons = [];

  // ============================================================================
  // 2026年8月7日・「学習が途中で止まっている」を突き止めるための進捗記録
  // ----------------------------------------------------------------------------
  // 本番の実測: 選手記録は922件→1,378件に増えたのに、成長ログ(この関数の最後で
  // 書かれる)は前日のまま。つまり **収集までは進んで、最後まで到達していない**。
  // どこで止まったのかが分からず、原因の切り分けができなかった。
  //
  // 各段階の入口で「今どこにいるか」を1件だけ保存する(1実行あたり十数回の書き込み)。
  // 次に止まったときは /api/learning/progress を見るだけで停止箇所が分かる。
  // ============================================================================
  // now は関数で渡されることがある(nowFn/runAt が正規化済みの値)
  const runStartedAt = runAt.toISOString();
  const stageLog = [];
  let stageIndex = 0;
  // ---- v99: 保存先(Upstash)コマンド数を段階ごとに実測する ----
  //   deps.storeCommandsSoFar() はプロセス起動からの累計(単調増加)。段階の切り替わりごとに
  //   差分を前の段階へ記録し、学習1回の合計と「どこで何件使ったか」を成長ログに残す。
  //   本番実測(11/6): 学習1回あたり約1.3万コマンド(推定)の内訳が分からず、削減の当たりが
  //   付けられなかった。でっち上げず、計れる環境(関数が渡された場合)でだけ数える。
  const storeCountFn = typeof deps.storeCommandsSoFar === "function" ? deps.storeCommandsSoFar : null;
  const storeCountNow = () => { try { const v = Number(storeCountFn()); return Number.isFinite(v) ? v : null; } catch (e) { warn("store_count_read_failed", e); return null; } };
  const storeCountAtStart = storeCountFn ? storeCountNow() : null;
  let storeCountAtStage = storeCountAtStart;
  const closeStageStoreCount = () => {
    if (storeCountAtStage === null || !stageLog.length) return;
    const now = storeCountNow();
    if (now === null) return;
    stageLog[stageLog.length - 1].storeCmds = Math.max(0, now - storeCountAtStage);
    storeCountAtStage = now;
  };
  const buildStoreUsage = () => {
    if (storeCountAtStart === null) {
      return { measured: false, commandsThisRun: null, byStage: [], noteJa: "保存先コマンド数の計測関数が渡されていないため、この実行では計測していません。" };
    }
    closeStageStoreCount();
    const now = storeCountNow();
    const total = now === null ? null : Math.max(0, now - storeCountAtStart);
    const byStage = stageLog
      .filter((s) => Number.isFinite(s.storeCmds) && s.storeCmds > 0)
      .map((s) => ({ name: s.name, storeCmds: s.storeCmds }))
      .sort((a, b) => b.storeCmds - a.storeCmds)
      .slice(0, 12);
    return {
      measured: true, commandsThisRun: total, byStage,
      noteJa: total === null
        ? "合計を確定できませんでした(計測関数が数値を返しませんでした)。"
        : `この実行で保存先(Upstash)へ送ったコマンドは${total.toLocaleString("en-US")}件です(段階別は多い順・上位12段階。学習の途中経過の記録・予算の書き戻しも含む実測)。`,
    };
  };
  // 成長ログを合算(mergeGrowthLogs)した後に、知能計測ぶんまで含めた最終値へ更新する
  const refreshStoreUsage = (merged) => {
    if (!merged || !merged.storeUsage || merged.storeUsage.measured !== true) return;
    const before = Number.isFinite(merged.storeUsage.commandsThisRun) ? merged.storeUsage.commandsThisRun : 0;
    const fresh = buildStoreUsage();
    const after = Number.isFinite(fresh.commandsThisRun) ? fresh.commandsThisRun : before;
    const today = Number.isFinite(merged.storeUsage.commandsToday) ? merged.storeUsage.commandsToday : before;
    merged.storeUsage = { ...fresh, commandsToday: Math.max(0, today - before + after), runsCounted: merged.storeUsage.runsCounted || 1 };
  };
  // ---- v106.1: 段階ごとに「サーバーが返事できなかった最長の時間」を実測する ----
  //   毎日の学習は、画面を配るサーバーと同じ1本の処理の中で動く。待ちを挟まない長い計算があると、その間サーバーは
  //   他の返事を一切できない(本番 12/17: 過去試合の交差検証のあいだ、推定で約10分)。重い計算には切れ目を入れた(learning/breath.js)が、
  //   それが効いているかを、推測ではなく数字で確かめられるようにする。段階の切り替わりごとに、その段階の最長の遅れ(ミリ秒)を
  //   進捗の記録(stages[].loopMaxMs)と成長ログ(eventLoop)に残す。測れない環境では measured:false(0 とは書かない)。
  let loopWatch = null;
  try { loopWatch = breath.startLoopWatch(); loopWatchRef.current = loopWatch; } catch (e) { warn("loop_watch_start_failed", e); }
  // 同じ日の前の実行が測った値(成長ログを合算するところで控える。この実行の最終値と比べ直すため)
  let loopStatsBeforeThisRun = null;
  const breathAtStart = breath.snapshot();
  breath.resetMaxStep();
  let loopBeforeFirstStageMs = 0; // 最初の段階が始まる前(準備のあいだ)の最長の遅れ
  const closeStageLoop = () => {
    if (!loopWatch) return;
    try {
      const v = loopWatch.mark();
      if (v === null) return; // 見張りを止めたあと(測っていない)
      if (stageLog.length) {
        const cur = stageLog[stageLog.length - 1];
        cur.loopMaxMs = Math.max(Number.isFinite(cur.loopMaxMs) ? cur.loopMaxMs : 0, v);
      } else {
        loopBeforeFirstStageMs = Math.max(loopBeforeFirstStageMs, v);
      }
    } catch (e) { warn("loop_watch_failed", e); loopWatch = null; }
  };
  const buildLoopStats = () => {
    if (!loopWatch) {
      return { measured: false, maxMs: null, worstStage: null, byStage: [], noteJa: "この実行では、サーバーが返事できなかった時間を測れませんでした(測る仕組みを使えない環境です)。0ミリ秒という意味ではありません。" };
    }
    closeStageLoop();
    const rows = stageLog.filter((x) => Number.isFinite(x.loopMaxMs)).map((x) => ({ name: x.name, maxMs: x.loopMaxMs }));
    // 最初の段階の前(準備のあいだ)に遅れがあった回は、それも1行として数える(取りこぼさない)
    if (loopBeforeFirstStageMs > 0) rows.push({ name: "準備(最初の段階の前)", maxMs: loopBeforeFirstStageMs });
    const worst = rows.reduce((m, x) => (!m || x.maxMs > m.maxMs ? x : m), null);
    const b = breath.snapshot();
    const maxMs = worst ? worst.maxMs : 0;
    return {
      measured: true, maxMs, worstStage: worst ? worst.name : null,
      byStage: rows.slice().sort((x, y) => y.maxMs - x.maxMs).slice(0, 8),
      // 計算の合間に返事をはさんだ回数(切れ目で時計を見た回数・実際に順番を返した回数)と、切れ目から次の切れ目までの最長の時間
      //   (maxStepMs が大きいときは、切れ目の置き方が粗い計算が残っている。片づけ(GC)が挟まった区切りも、ここに入る)
      breath: {
        enabled: breath.enabled(), budgetMs: breath.budgetMs(),
        safePoints: Math.max(0, b.safePoints - breathAtStart.safePoints), pauses: Math.max(0, b.pauses - breathAtStart.pauses), maxStepMs: b.maxStepMs,
      },
      noteJa: `この学習のあいだに、サーバーが他の返事を返せなかった時間は、最長で${maxMs.toLocaleString("en-US")}ミリ秒でした${worst ? `(段階: ${worst.name})` : ""}。段階ごとの最長を、長い順に上位8つまで載せています。`,
    };
  };
  // 成長ログを合算したあと、知能計測ぶんまで含めた最終値へ更新する(保存先コマンド数の refreshStoreUsage と同じ考え方)
  // 長い固まりが残っていた回は、痕跡(付加的な失敗の一覧)にも残す(日次の報告の updates.silentFailures で外から見える。公開の画面には出さない)
  const LOOP_BLOCK_WARN_MS = 3000;
  const refreshLoopStats = (merged) => {
    if (!merged) return;
    const mine = buildLoopStats();
    if (mine.measured === true && mine.maxMs >= LOOP_BLOCK_WARN_MS) {
      // 成長ログの痕跡の一覧は、この時点ではもう組み立て済み(同じ日の前の実行ぶんと合算済み)なので、この1件だけを足す
      const late = { warnings: [], warningsDropped: 0 };
      noteWarning(late, `loop_blocked:${mine.maxMs}ms:${mine.worstStage || "?"}`, new Error("event loop blocked"));
      merged.warnings = mergeWarningSummaries(merged.warnings || null, summarizeWarnings(late));
    }
    merged.eventLoop = mergeLoopStats(loopStatsBeforeThisRun, mine);
  };
  const stage = async (name) => {
    closeStageStoreCount();
    closeStageLoop(); // v106.1: 前の段階の「返事できなかった最長の時間」を確定する
    stageIndex++;
    const at = new Date().toISOString();
    stageLog.push({ n: stageIndex, name, at });
    if (!upstashEnabled) return;
    try {
      await upstashSetJSON("learn:progress", {
        date: dateKey, startedAt: runStartedAt, stage: name, stageIndex,
        at, elapsedSec: Math.max(0, Math.round((Date.now() - runAt.getTime()) / 1000)),
        finished: false, stages: stageLog.slice(-30),
      });
    } catch (e) { warn(`progress_save_failed:${name}`, e); } // 進捗の記録に失敗しても学習は止めない(v92: 痕跡は残す)
  };
  // ---- v102: 段階の途中の「心拍」 ----
  //   自己修復は「進捗が35分更新されなければ、その学習は落ちた」とみなして拾い直す(server.js)。
  //   学習リーグを増やして過去試合の取得と検証が長くなったので、長い段階(④-b)の途中でも進捗の時刻だけを更新して、
  //   動いている学習を「落ちた」と見誤らせない(段階の番号・一覧は変えない。保存先への書き込みは1回1コマンド)。
  let lastHeartbeatMs = 0;
  const heartbeat = async (detail) => {
    if (!upstashEnabled || !stageLog.length) return;
    const nowMs = Date.now();
    if (nowMs - lastHeartbeatMs < 60 * 1000) return; // 1分に1回まで
    lastHeartbeatMs = nowMs;
    const cur = stageLog[stageLog.length - 1];
    const beat = {
      date: dateKey, startedAt: runStartedAt, stage: cur.name, stageIndex,
      at: new Date(nowMs).toISOString(), elapsedSec: Math.max(0, Math.round((nowMs - runAt.getTime()) / 1000)),
      finished: false, stages: stageLog.slice(-30),
      ...(detail ? { detail: String(detail).slice(0, 80) } : {}),
    };
    // 心拍は長い計算の直後に打つことが多い。待機中に切れていた接続に当たって最初の1回だけ失敗することがあるので、
    // 少し待ってもう1回だけ試す(同じ内容を書くだけなので、2回書いても結果は同じ)。それでも駄目なら記録に残して先へ進む。
    try {
      let ok = false, firstError = null;
      try { ok = (await upstashSetJSON("learn:progress", beat)) !== false; } catch (e) { firstError = e; }
      if (!ok) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        const ok2 = (await upstashSetJSON("learn:progress", beat)) !== false;
        if (!ok2) throw (firstError || new Error("store_write_failed"));
      }
    } catch (e) { warn(`progress_heartbeat_failed:${cur.name}`, e); }
  };
  await stage("開始");

  // ---- v102 ★2: 「学習した大会」を、保存済みの過去試合データセットの中身に合わせる ----
  //   新しく足したリーグは、照合に通ってデータセットに入ったものだけを学習済みに数える。
  //   今日の予想(段階③)で「学習した大会か」を正しく判定するため、最初に目次を1回読む。
  //   読めなかったときは何もしない(いまの状態を保つ)。
  if (upstashEnabled) {
    try { activateFromMeta(await upstashGetJSON(BACKFILL_META_KEY)); }
    catch (e) { warn("backfill_meta_read_failed", e); }
  }
  // ---- v105: リーグごとの今のシーズン(④-b が学習の材料から作った表)。無い・読めない日は決まり(7月で切り替え)のまま ----
  let seasonNowSaved = null;
  if (upstashEnabled) {
    try { seasonNowSaved = await upstashGetJSON(seasonRule.SEASON_NOW_KEY); }
    catch (e) { warn("season_now_read_failed", e); }
  }
  const leagueSeasonOf = seasonRule.makeLeagueSeasonOf(seasonNowSaved, runAt);

  // ---- ① 登録クラブの実結果から「事実」を抽出(Layer1)+ v2特徴量の下地を計算 ----
  await stage("① 登録クラブの実結果から事実を抽出");
  const teamFormCache = new Map();
  // 2026年8月・優先順位②: 同じリーグ・同じチームの得点ランキング取得を
  // 1回の実行内で重複させないためのキャッシュ(APIリクエストの節約)。
  const teamTopScorerCache = new Map(); // nameEn -> { teamId, currentFormScore, sampleSize, avgGoalsFor, avgGoalsAgainst, matchesLast7Days, fixtures }
  for (const team of REGISTERED_TEAMS) {
    try {
      const teamId = await resolveTeamId(team.nameEn);
      if (!teamId) { errors.push(`team_not_found:${team.nameEn}`); continue; }
      const data = await callApiFootball("/fixtures", { team: teamId, last: 10 });
      const fixtures = (data && data.response) || [];
      const form = computeFormScore(fixtures, teamId);
      // Prediction Engine v2の追加特徴量のうち、既に取得済みのfixturesデータだけで
      // 計算できるもの(追加のAPI呼び出し無し)。
      const goalRates = computeGoalRateFeatures(fixtures, teamId);
      const fatigue = computeFatigueFeature(fixtures, runAt.getTime());
      teamFormCache.set(team.nameEn, { teamId, ...form, ...goalRates, ...fatigue, fixtures });
      if (form.delta !== null && Math.abs(form.delta) >= FORM_FACT_DELTA_THRESHOLD) {
        const direction = form.delta > 0 ? "上昇" : "低下";
        factsToday.push({
          date: dateKey,
          category: "フォーム",
          type: "fact",
          teamEn: team.nameEn,
          teamJa: team.nameJa,
          statement: `${team.nameJa}の直近5試合の1試合平均得失点差が、その前の5試合と比べて${direction}しました(${form.delta > 0 ? "+" : ""}${form.delta})。`,
          delta: form.delta,
          source: "API-Footballの実試合結果(直近10試合)から算出",
        });
      }

      // ---- 2026年8月・知識拡張フェーズ: ホーム/アウェイの差(実データ) ----
      // 既に取得済みのfixturesデータから追加のAPI呼び出し無しで計算できる。
      // 勝率差が明確な場合(20ポイント以上)だけ「事実」として記録する
      // (毎日ほぼ変わらない/僅差の場合まで記録すると知識ベースが埋もれるため)。
      const homeAway = computeHomeAwaySplit(fixtures, teamId);
      if (homeAway.home.sampleSize >= 2 && homeAway.away.sampleSize >= 2 && homeAway.home.winRate !== null && homeAway.away.winRate !== null) {
        const winRateDiff = homeAway.home.winRate - homeAway.away.winRate;
        if (Math.abs(winRateDiff) >= 0.2) {
          factsToday.push({
            date: dateKey,
            category: "ホームアウェイ差",
            type: "fact",
            teamEn: team.nameEn,
            teamJa: team.nameJa,
            statement: `${team.nameJa}は直近${homeAway.home.sampleSize}試合のホーム勝率${Math.round(homeAway.home.winRate * 100)}%に対し、直近${homeAway.away.sampleSize}試合のアウェイ勝率は${Math.round(homeAway.away.winRate * 100)}%と、${winRateDiff > 0 ? "ホームでの強さ" : "アウェイでの粘り強さ"}が目立ちます。`,
            source: "API-Footballの実試合結果(直近10試合、ホーム/アウェイ別集計)から算出",
          });
        }
      }
    } catch (e) {
      errors.push(`form_failed:${team.nameEn}:${e.message}`);
    }
  }

  await stage("①-b 固定知識の自動補完");
  // ---- ①-b Knowledge Engine Layer2(固定知識)の自動補完 ----
  // 既に有効なプロフィールがあるクラブはスキップされる(ensureClubProfile内部で
  // 判定)ため、実際にLLM呼び出しが発生するのは「まだプロフィールが無い/失効した」
  // クラブだけ(想定コストは低い。既定60日に1回程度)。
  for (const team of REGISTERED_TEAMS) {
    try {
      const cached = teamFormCache.get(team.nameEn);
      const groundingFacts = [];
      if (cached) {
        groundingFacts.push(`直近フォームスコア(得失点差): ${cached.currentFormScore ?? "不明"}`);
        groundingFacts.push(`直近試合の平均得点: ${cached.avgGoalsFor ?? "不明"}、平均失点: ${cached.avgGoalsAgainst ?? "不明"}`);
      }
      const result = await clubProfileEngine.ensureClubProfile(team.nameEn, team.nameJa, groundingFacts, runAt.toISOString());
      if (result.generated && result.saved) profilesGenerated++;
      if (result.reason === "LLM_NOT_CONFIGURED" && !llmSkippedReasons.includes("LLM_NOT_CONFIGURED")) {
        llmSkippedReasons.push("LLM_NOT_CONFIGURED");
      }
    } catch (e) {
      errors.push(`profile_failed:${team.nameEn}:${e.message}`);
    }
  }

  await stage("①-c AIの見解を生成");
  // ---- ①-c Knowledge Engine Layer3(AIの現在の見解)を毎日生成 ----
  // 「昨日何を考えていたか・今日何を考えているか・その理由」をMemory Engineに
  // 記録する(Memory Engineは変化検知・変化理由の保存を既に実装済みなので、
  // ここでは「今日の見解」をLLMに生成させて渡すだけでよい)。
  if (typeof generateLLM === "function") {
    for (const team of REGISTERED_TEAMS) {
      try {
        const cached = teamFormCache.get(team.nameEn);
        if (!cached) continue; // フォームデータが取れていないクラブは見解生成の根拠が無いためスキップ
        const previous = await memoryStore.getLastConclusion(`team:${team.nameEn}:dailyView`);
        const factsBlock = [
          `直近フォームスコア(得失点差): ${cached.currentFormScore ?? "不明"}`,
          `直近試合の平均得点: ${cached.avgGoalsFor ?? "不明"}、平均失点: ${cached.avgGoalsAgainst ?? "不明"}`,
          `直近7日間の試合数(過密日程の目安): ${cached.matchesLast7Days ?? "不明"}`,
        ].join("\n");

        // ---- 第5次監査で発見した「知識の水増し」への対策 ----
        //   LLMは同じ入力を与えても毎回わずかに違う文面を返す。Knowledge Engineの
        //   重複排除は文面のハッシュで判定するため、**実データがまったく
        //   変わっていない日でも「新しい知識を獲得した」と記録され続けていた**。
        //   さらに同日に複数回実行されると、その水増しが足し算されていた。
        //   結果として「昨日より賢くなりましたか?」という問いに、この仕組みは
        //   構造的に「はい」としか答えられなくなっていた。
        //
        //   対策: 根拠となる実データが前回と1文字も変わっていない場合は、
        //   LLMを呼ばずにスキップする。API/LLMのコストも同時に下がる。
        //   実データが動いた日にだけ見解を作り直すので、
        //   「知識が増えた=実際に何かが変わった」が成り立つようになる。
        const groundingKey = `learn:aiview:grounding:${team.nameEn}`;
        const groundingHash = stableTextHash(factsBlock);
        const prevGrounding = await upstashCmd(["GET", groundingKey]).catch(() => null);
        if (prevGrounding && String(prevGrounding) === groundingHash) {
          aiViewsUnchanged++;
          continue;
        }
        const systemPrompt = [
          "あなたはサッカークラブを毎日観察しているアナリストAIです。",
          "与えられた最新の実データだけを根拠に、このクラブについて今日のあなたの見解を1文(60文字以内)で述べてください。",
          "前回の見解(あれば)と比べて考えが変わった場合は、変わった理由も1文(60文字以内)で述べてください。",
          "さらに、直近の得点・失点の数値傾向から読み取れる、このクラブの得点パターン・失点パターン・プレースタイルについてのあなたの見解を1文(70文字以内)で述べてください。",
          "この見解はAPI-Footballの実データそのものではなく、あなた自身の分析であることが分かる書き方をしてください(数字を新しく作ってはいけません)。",
          '出力は次のJSON形式のみ: {"view": "...", "changeReason": "...", "playstyleNote": "..."}(変化が無い、または前回の見解が無い場合はchangeReasonは空文字列でよい)',
        ].join("\n");
        const userPrompt = [
          `クラブ: ${team.nameJa}`,
          `今日の実データ:\n${factsBlock}`,
          previous ? `前回(${previous.computedAt})の見解: ${previous.statement}` : "前回の見解: (まだありません)",
        ].join("\n\n");
        const { text } = await generateLLM({ systemPrompt, userPrompt, maxTokens: 260 });
        const start = text.indexOf("{");
        const end = text.lastIndexOf("}");
        if (start === -1 || end === -1) throw new Error("LLM出力がJSON形式ではありませんでした");
        const parsed = JSON.parse(text.slice(start, end + 1));
        const viewStatement = String(parsed.view || "").slice(0, 200).trim();
        if (!viewStatement) continue;
        // 実データが動いたので、次回の比較用に今回の根拠を記録しておく
        // (48時間で自動削除。復活しても最悪もう一度生成されるだけで害はない)
        await upstashCmd(["SET", groundingKey, groundingHash, "EX", "172800"]).catch(() => {});

        const saveResult = await memoryStore.saveConclusion(
          `team:${team.nameEn}:dailyView`,
          { statement: viewStatement, computedAt: runAt.toISOString(), reasoning: "毎日学習エンジンによる自動生成(実データを根拠にLLMが要約)" },
          String(parsed.changeReason || "").slice(0, 200) || null
        );
        if (saveResult.changed) aiViewsChanged++; else aiViewsUnchanged++;

        // Knowledge Engineにもミラーしておく(RAG・議論モードから検索できるように)。
        await knowledgeStore.saveKnowledgeItem({
          teamEn: team.nameEn, teamJa: team.nameJa, category: "dailyAiView", type: "opinion",
          statement: `【AIの現在の見解】${viewStatement}`, isAiGenerated: true,
          computedAt: runAt.toISOString(), source: "毎日学習エンジンが実データを根拠に生成したAIの主観的な見解",
        });

        // ---- ご要望②: 戦術・プレースタイル・得点パターン・失点パターン ----
        // API-Footballには「戦術」「プレースタイル」を表す実データが存在しない
        // ため、実データ(得点・失点の数値傾向)を根拠にAIが分析した見解として
        // 「AI見解」ラベル付きで保存する(取得できるものはAPI、取得できない
        // ものはAIの分析として保存、というご指示への対応)。
        const playstyleNote = String((parsed && parsed.playstyleNote) || "").slice(0, 200).trim();
        if (playstyleNote) {
          await knowledgeStore.saveKnowledgeItem({
            teamEn: team.nameEn, teamJa: team.nameJa, category: "playstyleAnalysis", type: "opinion",
            statement: `【AI見解・戦術/得点失点パターン】${playstyleNote}`, isAiGenerated: true,
            computedAt: runAt.toISOString(),
            source: "実データ(得点・失点の数値傾向)を根拠にしたAIの分析(API-Footballにこの項目自体は存在しません)",
          });
        }
      } catch (e) {
        errors.push(`daily_view_failed:${team.nameEn}:${llmErrorTag(e)}`); // v99: stop_reason 等の手がかりつき
      }
    }
  } else {
    llmSkippedReasons.push("LLM_NOT_CONFIGURED");
  }

  await stage("①-d 監督交代・補強の影響");
  // ---- ①-d Knowledge Engine: 監督交代・補強の影響を毎日確認する(ご要望②) ----
  // 「監督交代による変化」「補強の影響」はいずれもAPI-Footballの実データ
  // (/coachs, /transfers)で取得できるため、AIの推測ではなく事実として記録する。
  // 全11クラブを毎日確認すると+22リクエスト/日となりAPI予算を圧迫するため、
  // COACH_TRANSFER_CHECK_CAP件/日のローテーションで少しずつ全クラブを巡回する。
  const coachTransferStartOffset = Math.abs((dateKey.split("-").join("") * 7) % REGISTERED_TEAMS.length) || 0;
  const coachTransferRotated = REGISTERED_TEAMS.slice(coachTransferStartOffset).concat(REGISTERED_TEAMS.slice(0, coachTransferStartOffset));
  let coachChangesDetectedToday = 0;
  let transferFactsAddedToday = 0;
  const otherFactsToday = []; // growthLogの表示専用(factsToday/既存の保存ループとは別経路で保存済みのため二重保存しない)
  for (const team of coachTransferRotated.slice(0, COACH_TRANSFER_CHECK_CAP)) {
    try {
      const cached = teamFormCache.get(team.nameEn);
      const teamId = cached ? cached.teamId : await resolveTeamId(team.nameEn);
      if (!teamId) continue;

      // 監督交代の検知: Memory Engineに「現在の監督名」を保持し、前回との差分で判定する
      // (INITIAL=初回記録は「交代」とは扱わない。比較対象が無いため)。
      try {
        const coachInfo = await fetchCoachCareer(teamId, callApiFootball);
        if (coachInfo.currentCoachName) {
          const coachSaveResult = await memoryStore.saveConclusion(
            `team:${team.nameEn}:coachName`,
            { statement: coachInfo.currentCoachName, computedAt: runAt.toISOString(), reasoning: "毎日学習エンジンによる自動記録(API-Footballの実データ)" },
            "監督交代を検知しました(API-Footballの実データ)。"
          );
          if (coachSaveResult.changed && coachSaveResult.reason === "CHANGED") {
            coachChangesDetectedToday++;
            const statement = `${team.nameJa}の監督が交代しました: ${coachSaveResult.previousStatement} → ${coachInfo.currentCoachName}。`;
            signalOf(team.nameEn).coachChanged = true;
            await saveWithImportance({
              teamEn: team.nameEn, teamJa: team.nameJa, category: "coachChange", type: "fact",
              statement, computedAt: runAt.toISOString(), source: "API-Footballの実データ(/coachs)",
            });
            // 優先順位⑲: 知識グラフへ「クラブ→監督」の辺を張る(逆方向も辿れる)
            if (knowledgeGraph) {
              await knowledgeGraph.addEdge({
                fromType: "team", fromId: team.nameEn, fromLabelJa: team.nameJa,
                relation: "manager", toType: "coach", toId: coachInfo.currentCoachName,
                toLabelJa: coachInfo.currentCoachName, sinceAt: runAt.toISOString(),
                meta: { source: "API-Football /coachs" },
              }).catch(() => {});
            }
            otherFactsToday.push({ teamEn: team.nameEn, teamJa: team.nameJa, statement, category: "coachChange" });
          }
        }
      } catch (e) { errors.push(`coach_check_failed:${team.nameEn}:${e.message}`); }

      // 補強の影響: 直近30日以内の加入・退団をそのまま事実として記録する
      // (完全に同一内容の事実は knowledgeStore の重複排除により二重登録されない)。
      try {
        const transfersData = await callApiFootball("/transfers", { team: teamId });
        const sinceDate = new Date(runAt.getTime() - TRANSFER_FACT_WINDOW_DAYS * 24 * 60 * 60 * 1000);
        const recentTransfers = summarizeTransfers(transfersData && transfersData.response, teamId, 5, sinceDate);
        for (const t of recentTransfers) {
          const statement = `${team.nameJa}: ${t.playerName}が${t.counterpart || "不明"}${t.direction === "加入" ? "から加入" : "へ退団"}しました(${t.date ? t.date.slice(0, 10) : "日付不明"})。`;
          // 監査で発見した欠陥の修正:
          //   /transfers は直近30日ぶんを返すため、同じ移籍が30日間ずっと数えられ、
          //   「直近で3件の移籍がありました。最優先で学ぶべき」という判定が
          //   1か月間毎日続いていた。新しく保存できたもの(=初めて知ったもの)
          //   だけを数える。件数の加算は保存の成否が分かった後に行う。
          const sig = signalOf(team.nameEn);
          const saveResult = await saveWithImportance({
            teamEn: team.nameEn, teamJa: team.nameJa, category: "transferImpact", type: "fact",
            statement, computedAt: runAt.toISOString(), source: "API-Footballの実データ(/transfers)",
          });
          // 優先順位⑲: 「クラブ→加入/退団した選手」の辺(選手側から逆引きもできる)
          if (knowledgeGraph && t.playerName) {
            await knowledgeGraph.addEdge({
              fromType: "team", fromId: team.nameEn, fromLabelJa: team.nameJa,
              relation: t.direction === "加入" ? "transferredIn" : "transferredOut",
              toType: "player", toId: t.playerName, toLabelJa: t.playerName,
              sinceAt: t.date || null, meta: { counterpart: t.counterpart || null },
            }).catch(() => {});
          }
          if (saveResult.saved) {
            sig.transferCount = (sig.transferCount || 0) + 1;
            transferFactsAddedToday++;
            otherFactsToday.push({ teamEn: team.nameEn, teamJa: team.nameJa, statement, category: "transferImpact" });
          }
        }
      } catch (e) { errors.push(`transfer_check_failed:${team.nameEn}:${e.message}`); }
    } catch (e) {
      errors.push(`coach_transfer_check_failed:${team.nameEn}:${e.message}`);
    }
  }

  await stage("①-e リーグ知識の蓄積");
  // ---- ①-e 主要リーグのKnowledge Engine日次蓄積(2026年8月・優先順位⑥) ----
  // 登録クラブ単位(REGISTERED_TEAMS)とは別に、リーグ単位で順位表・得点/
  // アシストランキングを毎日取得し蓄積する。欧州5大リーグは毎日必ず、それ
  // 以外のご要望にあった5リーグはローテーションで確認する(詳細は
  // server/learning/leagueKnowledge.jsのコメント参照)。
  let leagueResult = { leaguesProcessed: 0, mandatoryLeaguesProcessed: 0, extendedLeaguesProcessed: 0, leagueFactsSavedToday: 0, leagueFactsDuplicateToday: 0, leagueFactsToday: [], errors: [] };
  try {
    leagueResult = await collectLeagueKnowledge({ callApiFootball, knowledgeStore, upstashEnabled, upstashGetJSON, upstashSetJSON, leagueSeasonOf }, runAt, dateKey);
    if (leagueResult.errors && leagueResult.errors.length) errors.push(...leagueResult.errors);
  } catch (e) {
    errors.push(`league_knowledge_failed:${e.message}`);
  }

  await stage("①-f 選手情報の日次更新");
  // ---- ①-f 選手情報の日次更新(2026年8月・優先順位⑦) ----
  // 「聞かれた時だけ取得」から「毎日更新」へ。16項目それぞれについて、
  // 取得できた値、または取得できなかった理由を必ず記録する
  // (詳細は server/learning/playerDailyUpdate.js のコメント参照)。
  let playerResult = {
    playersCheckedToday: 0, playersUpdatedToday: 0, playerFactsSavedToday: 0,
    playerFactsDuplicateToday: 0, playerFactsToday: [], fieldsUpdatedToday: 0,
    fieldsPermanentlyUnavailable: 0, fieldsRetryableToday: 0,
    unavailableReasonsToday: [], errors: [],
  };
  try {
    playerResult = await collectPlayerKnowledge({
      callApiFootball, knowledgeStore, upstashEnabled, upstashGetJSON, upstashSetJSON,
      apiBudget,
      playerUpdateCap: Number(process.env.PLAYER_UPDATE_CAP) || PLAYER_UPDATE_CAP_DEFAULT,
      searchLeagues: (process.env.SEARCH_LEAGUES || "").split(",").map((s) => parseInt(s.trim(), 10)).filter(Boolean),
      leagueSeasonOf, // v105: 暦年のリーグの選手は、そのリーグの今のシーズンで引き直す
    }, runAt, dateKey);
    if (playerResult.errors && playerResult.errors.length) errors.push(...playerResult.errors);
  } catch (e) {
    errors.push(`player_daily_update_failed:${e.message}`);
  }

  await stage("② 自社予測の答え合わせ");
  // ---- ② 保留中の自社予測を解決(試合が終わっていれば的中/不的中を確定) ----
  // 2026年8月・ご指示⑨: 解決した予測はその場で全市場(勝敗/BTTS/Over-Under/
  // スコア)の採点を行い、日次の精度記録(learn:accuracy:<date>)に積む。
  const resolvedScoredToday = [];
  let duelScoredToday = 0; // v54: 今日採点した対決ピック数(実測)
  // ---- v92.1(2026年9月19日): v57「スタメン確定ウォッチ」の集計変数を、使う場所より前で宣言する ----
  //   v92で「黙って飲み込む失敗」を記録し始めた初日に、本番で4件すべてが
  //   `lineup_prekick_score_failed: Cannot access 'lineupWatchScored' before initialization` だった。
  //   宣言が答え合わせループ(下)より後ろ(③の直前)にあり、const の一時的死角(TDZ)で
  //   毎回 ReferenceError → catch が握りつぶす → 集計は常に n:0。つまり v57(8月)以降、
  //   朝版 vs 直前版のBrier比較は**一度も成功していなかった**(学習・予測の本体には影響なし)。
  //   修正は宣言を前へ移すだけ(値・使い方は不変)。v92_ops_hardening_test ⑤ で固定。
  const lineupWatchScored = { n: 0, morningSum: 0, preKickSum: 0 }; // v57: 朝版vs直前版
  // v103 D: 挑戦者モデルの今日の実測(採点した件数・予想に同居させた件数・王者の計算の確かめ)
  let challengerScoredToday = 0, challengerStampedToday = 0, challengerPipelineChecked = 0, challengerPipelineMismatch = 0;
  // ---- v105 L: チームの直近の先発(learn:xi:<チーム>。新しい順に最大3試合) ----
  //   答え合わせ(②)の応答に入っている実際の先発で毎日増える。予想(③)の前に、チームの直近の終わった試合の先発が
  //   無ければ、その試合を1回だけ取り寄せる(大きい応答なので、実行中の記憶には入れない)。
  const xiListCache = new Map(); // teamId → 一覧(1回の実行の中では読み直さない)
  const xiStats = { fromResolve: 0, fetched: 0, fetchFailed: 0, saved: 0, saveFailed: 0, readFailed: 0 };
  async function readTeamLineups(teamId) {
    if (xiListCache.has(teamId)) return xiListCache.get(teamId);
    let list = [];
    if (upstashEnabled && Number.isFinite(teamId)) {
      try {
        const raw = await upstashCmd(["GET", predictedLineupMod.XI_KEY_PREFIX + teamId]);
        list = raw ? (typeof raw === "object" ? raw : JSON.parse(raw)) : [];
      } catch (e) { xiStats.readFailed++; warn(`xi_read_failed:${teamId}`, e); list = []; }
    }
    if (!Array.isArray(list)) list = [];
    xiListCache.set(teamId, list);
    return list;
  }
  async function saveTeamLineup(teamId, entry) {
    if (!entry || !Number.isFinite(teamId)) return;
    const merged = predictedLineupMod.mergeTeamLineups(await readTeamLineups(teamId), entry);
    xiListCache.set(teamId, merged);
    if (!upstashEnabled) return;
    try {
      await upstashCmd(["SET", predictedLineupMod.XI_KEY_PREFIX + teamId, JSON.stringify(merged), "EX", String(predictedLineupMod.XI_TTL_SECONDS)]);
      xiStats.saved++;
    } catch (e) { xiStats.saveFailed++; warn(`xi_save_failed:${teamId}`, e); }
  }
  async function saveLineupsOfFixture(fxObj) {
    const compact = predictedLineupMod.compactLineupsOf(fxObj);
    if (!compact) return null;
    for (const t of compact.teams) await saveTeamLineup(t.teamId, predictedLineupMod.teamEntryOf(compact, t.teamId));
    return compact;
  }
  async function ensureLatestLineup(teamId, formFixtures) {
    const list = await readTeamLineups(teamId);
    const finished = (formFixtures || [])
      .filter((f) => f && f.fixture && f.fixture.status && contextFeatures.FINISHED_STATUSES.includes(f.fixture.status.short) && Number.isFinite(Date.parse(f.fixture.date)))
      .sort((a, b) => Date.parse(b.fixture.date) - Date.parse(a.fixture.date));
    const latest = finished[0];
    if (!latest || list.some((e) => e && e.f === Number(latest.fixture.id))) return list;
    if (apiBudget && !apiBudget.canAfford(1)) return list;
    try {
      const data = await rawCallApiFootball("/fixtures", { id: latest.fixture.id });
      xiStats.fetched++;
      await saveLineupsOfFixture(data && data.response && data.response[0]);
    } catch (e) { xiStats.fetchFailed++; warn(`xi_fetch_failed:${teamId}:${latest.fixture.id}`, e); }
    return readTeamLineups(teamId);
  }
  // v105 N: 役割ごとの90分あたりの得点(選手索引の全チームの実測)。1回の実行で1回だけ計算する
  let posRatesOnce; // undefined = まだ
  async function positionRatesOnce() {
    if (posRatesOnce !== undefined) return posRatesOnce;
    posRatesOnce = null;
    try {
      const all = typeof deps.allIndexPlayers === "function" ? await deps.allIndexPlayers() : null;
      if (Array.isArray(all) && all.length) posRatesOnce = scorerModel.positionRates(all);
    } catch (e) { warn("v105_position_rates_failed", e); posRatesOnce = null; }
    return posRatesOnce;
  }
  // ---- v105 F「監督交代の直後」: いまの監督の就任日(learn:coachstart:<チーム>・3日間使い回す) ----
  const MANAGER_NEW_DAYS = 60;
  const coachStartCache = new Map();
  const managerStats = { known: 0, unknown: 0, fetched: 0, fetchFailed: 0 };
  async function managerNewOf(teamId, kickoffMs) {
    if (!Number.isFinite(teamId) || !Number.isFinite(kickoffMs)) return null;
    let info = coachStartCache.get(teamId);
    if (info === undefined) {
      info = null;
      const key = `learn:coachstart:${teamId}`;
      let cached = null;
      if (upstashEnabled) {
        try { const raw = await upstashCmd(["GET", key]); cached = raw ? (typeof raw === "object" ? raw : JSON.parse(raw)) : null; }
        catch (e) { warn(`coachstart_read_failed:${teamId}`, e); cached = null; }
      }
      if (cached && (cached.start || cached.none === true)) info = cached;
      else if (!apiBudget || apiBudget.canAfford(1)) {
        try {
          const d = await callApiFootball("/coachs", { team: teamId });
          managerStats.fetched++;
          const cur = currentCoachStartOf((d && d.response) || [], teamId);
          info = cur ? { start: cur.start, name: cur.name, at: runAt.toISOString() } : { none: true, at: runAt.toISOString() };
          if (upstashEnabled) await upstashCmd(["SET", key, JSON.stringify(info), "EX", String(3 * 86400)]).catch((e) => warn(`coachstart_save_failed:${teamId}`, e));
        } catch (e) { managerStats.fetchFailed++; warn(`coachstart_fetch_failed:${teamId}`, e); info = null; }
      }
      coachStartCache.set(teamId, info);
    }
    const t = info && info.start ? Date.parse(`${info.start}T00:00:00Z`) : NaN;
    if (!Number.isFinite(t) || t > kickoffMs) { managerStats.unknown++; return null; }
    managerStats.known++;
    return (kickoffMs - t) <= MANAGER_NEW_DAYS * 86400000 ? 1 : 0;
  }
  // v105: 予想スタメン・得点者の予想を作れた数(開示用)
  const v105LineupToday = { lineupBoth: 0, lineupOne: 0, xiRatingBoth: 0, scorers: 0, firstGoal: 0, halves: 0, lineupChecked: 0, scorerChecked: 0 };
  const pendingIds = (await upstashCmd(["LRANGE", "learn:ownpred:pending", "0", String(OWN_PREDICT_RESOLVE_CAP - 1)]).catch(() => [])) || [];
  // ---- v97(全体監査): 保留中の記録を MGET でまとめ読みし、「読めなかった」を区別する ----
  //   旧実装は1件ずつ upstashGetJSON(失敗→null)で読み、null なら「記録が無い」と見なして
  //   保留リストから LREM していた。保存先が一時的に読めないだけで、答え合わせ待ちの予想が
  //   **二度と答え合わせされずに消える**(正答率の母数が減る)欠陥。読めなかった ID は触らない。
  const pendingRead = await readManyJSON({ upstashCmd, upstashGetJSON }, pendingIds.map((id) => `learn:ownpred:${id}`));
  if (pendingRead.readFailed && pendingIds.length) warn(`pending_records_read_failed:${pendingRead.firstError || "store"}`);
  let pendingSkippedNotFinished = 0; // v97: キックオフ+2時間を過ぎていないため API を呼ばなかった件数(実測)
  let v105EmbeddedLineupsUsed = 0; // v105: 外れた試合の照合に、答え合わせの応答の先発を使えた数(/fixtures/lineups を取り直さなかった数)
  for (let pIdx = 0; pIdx < pendingIds.length; pIdx++) {
    const fixtureIdStr = pendingIds[pIdx];
    try {
      if (pendingRead.readFailed) break; // 保存先が読めない。LREM も API 消費もしない
      const record = pendingRead.values[pIdx];
      if (!record && pendingRead.partial) continue; // 読めなかった可能性があるので消さない
      if (!record || record.resolved) { await upstashCmd(["LREM", "learn:ownpred:pending", "0", fixtureIdStr]).catch(() => {}); continue; }
      // ---- v97(全体監査): まだ終わっているはずのない試合は API を呼ばない ----
      //   保留リストには数日先の試合も並ぶ(予想は「次の試合」に対して作るため)。
      //   旧実装はそれらにも毎日 /fixtures を1回ずつ呼び、「まだ終わっていない」で捨てていた
      //   (API予算と Upstash の SET NX ロックを毎日無駄に消費)。キックオフから2時間
      //   (90分+延長・PK・ロスタイム)経っていない試合は、結果が出ていないので見送る。
      const kickoffMs = record.kickoff ? new Date(record.kickoff).getTime() : NaN;
      if (Number.isFinite(kickoffMs) && nowFn().getTime() < kickoffMs + 2 * 60 * 60 * 1000) { pendingSkippedNotFinished++; continue; }
      // ---- 第8次監査(High)の修正: 解決処理の多重実行ロック ----
      // 再デプロイ時の新旧プロセス並走や実行ロック(10分)失効後の再突入で、
      // 同じ試合を2つのプロセスが同時に解決すると、resolved/correctカウンタの
      // 二重INCR・learn:ownpred:recentへの二重RPUSH(=学習データ汚染)・
      // 精度記録(learn:accuracy)の加算マージ倍加が起きていた。
      // server.js の pred:resolvelock(第7次監査)と同じ SET NX 方式で防ぐ。
      // Upstash障害時は可用性を優先して通す(既存の実行ロックと同じ方針)。
      const resolveLock = await upstashCmd(["SET", `learn:ownpred:resolvelock:${fixtureIdStr}`, runAt.toISOString(), "NX", "EX", "3600"]).catch(() => "OK");
      if (resolveLock !== "OK") continue; // 別プロセスが処理中
      const data = await callApiFootball("/fixtures", { id: fixtureIdStr });
      const fx = (data && data.response && data.response[0]) || null;
      // 2026年8月・総点検で発見した重大な欠陥の修正:
      // 従来は「FT(終了)以外は continue」だったため、延期(PST)・中止(CANC)・
      // 放棄(ABD)になった試合のIDが保留キューから**永久に削除されなかった**。
      // このキューは先頭10件しか見ないため、そうしたIDが10件たまると
      // 以降どの予測も検証されなくなり(matchesResolvedTodayが永久に0)、
      // 毎日10回ぶんのAPIリクエストを無駄に消費し続ける状態だった。
      const shortStatus = fx && fx.fixture && fx.fixture.status ? fx.fixture.status.short : null;
      const UNRESOLVABLE_STATUSES = ["PST", "CANC", "ABD", "AWD", "WO"]; // 延期・中止・放棄・裁定勝ち・不戦勝
      if (UNRESOLVABLE_STATUSES.includes(shortStatus)) {
        // この試合は結果が出ないので、検証対象から外して先頭詰まりを解消する
        await upstashCmd(["LREM", "learn:ownpred:pending", "0", fixtureIdStr]).catch(() => {});
        errors.push(`prediction_unresolvable:${fixtureIdStr}:${shortStatus}`);
        continue;
      }
      // 第5次監査で発見した「もう一つの先頭詰まり」の修正:
      //   上のステータス判定は fx が取れている場合しか働かない。
      //   /fixtures?id=… が**空の応答を返す**(試合IDが振り直された・
      //   シーズン移行で消えた等)場合、fx は null のまま下の continue に落ち、
      //   そのIDは保留キューから永久に消えなかった。これが10件たまると
      //   検証が完全に止まり、通算検証数が10件に届かないため
      //   **重みの学習が二度と実行されない**(=もう賢くならない)。
      //   しかも毎日10件のAPIリクエストを無駄に使い続ける。
      //   何度確認しても存在しない試合は、確認回数を記録したうえで打ち切る。
      if (!fx || !fx.fixture) {
        const attempts = (Number(record.resolveAttempts) || 0) + 1;
        record.resolveAttempts = attempts;
        await upstashSetJSON(`learn:ownpred:${fixtureIdStr}`, record);
        if (attempts >= 3) {
          await upstashCmd(["LREM", "learn:ownpred:pending", "0", fixtureIdStr]).catch(() => {});
          errors.push(`prediction_fixture_missing:${fixtureIdStr}:${attempts}回確認しても試合が見つからないため検証を打ち切りました`);
        } else {
          errors.push(`prediction_fixture_not_found:${fixtureIdStr}:${attempts}`);
        }
        continue;
      }
      // ---- 第8次監査(High)の修正: 延長(AET)・PK決着(PEN)の試合が永久に未解決だった ----
      // 従来は「FT以外はcontinue」だったため、カップ戦などで延長・PKまで行った
      // 試合はUNRESOLVABLE(中止等)にも該当せず、保留キューに永遠に残った。
      // キューは先頭10件しか処理しないため、PK決着が10件たまると**全予測の検証が
      // 恒久停止し、重み学習への新データ供給が止まる**(過去にPST/CANCで修正したのと
      // 同じバグクラスの残存。server.jsのFINISHED_STATUSES=FT/AET/PENと基準を揃える)。
      const FINISHED_SHORT_STATUSES = ["FT", "AET", "PEN"];
      if (!FINISHED_SHORT_STATUSES.includes(shortStatus)) continue; // まだ終わっていない
      // AET/PENは「90分時点のスコア」(score.fulltime)で採点する。勝敗予測は90分の
      // 結果を対象としており、延長・PKの決着を90分の勝敗として学習するとラベルが
      // 濁るため。fulltimeが取れない応答形式では正直にgoals(延長込み)を使う。
      const scoreForGrading = (shortStatus !== "FT"
        && fx.score && fx.score.fulltime
        && Number.isFinite(fx.score.fulltime.home) && Number.isFinite(fx.score.fulltime.away))
        ? fx.score.fulltime : fx.goals;
      const actualWinner = outcomeFromScore(scoreForGrading.home, scoreForGrading.away);
      if (!actualWinner) continue;
      record.resolved = true;
      record.actualWinner = actualWinner;
      record.correct = actualWinner === record.predictedWinner;
      record.resolvedAt = runAt.toISOString();
      if (shortStatus !== "FT") record.finishedStatus = shortStatus; // 延長/PK決着だったことを正直に残す
      // 2026年8月・ご指示⑨: 実スコアを保存する(BTTS・Over/Under・スコア一致の
      // 採点に必要。従来は勝敗しか残しておらず、市場別の精度が測れなかった)。
      record.actualScore = { home: scoreForGrading.home, away: scoreForGrading.away };
      // 全市場の採点(Brier・LogLoss・的中)。予測時のポアソンλから機械的に導出。
      try {
        record.marketScores = scorePrediction(record);
        if (record.marketScores) {
          // 公式戦かどうかを採点結果に添える(旧記録はflagが無いのでリーグ名から判定)
          record.marketScores.official = record.official !== undefined
            ? record.official !== false
            : classifyFixtureOfficial(record.league, record.homeTeamEn, record.awayTeamEn).official;
          // v100: リーグ別・学習済み/未学習別の内訳のため、大会名と学習済みかどうかを採点結果に添える
          //   (learnedCompetition は予想時に保存(v62)。無い旧記録は大会IDから再判定し、それも無ければ不明)
          record.marketScores.league = record.league || null;
          record.marketScores.leagueCountry = record.leagueCountry || null; // v101: 同名大会を国名で区別(v101 以降の記録にだけ入っている)
          record.marketScores.learned = typeof record.learnedCompetition === "boolean"
            ? record.learnedCompetition
            : (record.leagueId ? learnedComp.classifyLearnedCompetition(record.leagueId, record.league).learned : null);
          // v101①: 市場オッズと合成できた予想か(オッズなし=自前モデル単独)。予想時の実測から機械的に決まる
          // v103 ★6: 公式の予想を直前版に差し替えた記録は、直前の市場オッズで作った確率(朝はオッズが無かった試合でも「オッズあり」)
          const oddsForPublished = (record.promoted && record.preKick && record.preKick.marketImplied) || record.marketImplied;
          record.marketScores.oddsPresent = !!(oddsForPublished && Number.isFinite(oddsForPublished.homePct) && Number.isFinite(oddsForPublished.awayPct));
          // v103: 大会の番号(リーグ別の表で大会の印を出すため。番号の無い旧記録は null)
          record.marketScores.leagueId = (record.leagueId !== null && record.leagueId !== undefined && Number.isInteger(Number(record.leagueId)) && Number(record.leagueId) > 0) ? Number(record.leagueId) : null;
          // v104.1 K: 予想時に刻んだ自信ランク(刻印のある記録だけ。無い旧記録を後から分類しない)
          record.marketScores.tier = (record.tier && confidenceTiers.RANKS.includes(record.tier.rank)) ? record.tier.rank : null;
          resolvedScoredToday.push(record.marketScores);
        }
      } catch (e) { errors.push(`accuracy_scoring_failed:${fixtureIdStr}:${e.message}`); }

      // ---- v105 L/N: 実際の先発と得点の記録(答え合わせの応答に入っていれば。API の追加 0) ----
      //   ① 両チームの「直近の先発」として保存(翌日以降の予想スタメンの土台)
      //   ② 予想スタメンの答え合わせ(11人中◯人)  ③ 得点者・先制点・前半/後半の採点
      let compactActual = null;
      try {
        compactActual = await saveLineupsOfFixture(fx);
        if (compactActual) xiStats.fromResolve++;
        if (compactActual && record.predictedLineup) {
          const chk = {};
          for (const side of ["home", "away"]) {
            const pl = record.predictedLineup[side];
            const act = compactActual.teams.find((t) => t.teamId === Number(record[`${side}TeamId`]));
            const h = (pl && act) ? predictedLineupMod.lineupHits(pl.xi, act.xi) : null;
            if (h) chk[side] = h;
          }
          if (Object.keys(chk).length) { record.lineupCheck = chk; v105LineupToday.lineupChecked++; }
        }
        if (record.scorers) {
          const facts = scorerModel.goalFactsOf(fx, record.homeTeamId, record.awayTeamId);
          const sc = scorerModel.scoreScorerView(record.scorers, facts, Number(scoreForGrading.home) + Number(scoreForGrading.away));
          if (sc) { record.scorerCheck = sc; v105LineupToday.scorerChecked++; }
        }
      } catch (e) { warn(`v105_resolve_extras_failed:${fixtureIdStr}`, e); }

      // ---- v54「対決の全国ランキング」: この試合に登録された利用者ピックを採点する ----
      //   キックオフ前に登録された分だけが対象(後出し不可はAPI側で保証済み)。
      //   採点後はピックを削除するため二重採点は起こらない。失敗しても学習は止めない。
      try {
        // v103 ★6: 採点は、ピックに残した「選んだ時点の AI の予想」と比べる。残っていない古いピック(v103 より前の登録)の相手は、
        //   朝の予想(公式の予想を直前版に更新した試合では record.morning)→ 記録の予想 の順(端末の照合と同じ順)。
        const duelAiFallback = (record.morning && ["home", "draw", "away"].includes(record.morning.predictedWinner))
          ? record.morning.predictedWinner : record.predictedWinner;
        const duelRes = await scoreFixtureDuels(
          { upstashCmd, upstashGetJSON, upstashSetJSON },
          fixtureIdStr, duelAiFallback, actualWinner, runAt.getTime()
        );
        if (duelRes.scored > 0) duelScoredToday += duelRes.scored;
        duelRes.errors.slice(0, 3).forEach((e2) => errors.push(e2));
      } catch (e) { errors.push(`duel_scoring_failed:${fixtureIdStr}`); }

      // ---- v57「スタメン確定ウォッチ」: 朝版と直前版のBrierを両方採点する ----
      //   直前版が実測で朝版を上回り続けるかを、この累積だけで判断できるようにする
      //   (v102 まで: 直前情報レイヤーは表示のみで、公式の予想・学習は朝版のまま。v103 ★6 から: この累積で関門が開いている間だけ、
      //    キックオフ前に公式の予想を直前版に更新する。更新した試合も、朝の版(record.morning)と比べ続ける)。
      try {
        const pkScore = lineupWatchMod.scoreResolvedPreKick(record);
        if (pkScore) {
          lineupWatchScored.n++;
          lineupWatchScored.morningSum += pkScore.morningBrier;
          lineupWatchScored.preKickSum += pkScore.preKickBrier;
          // v101③: 的中・LogLoss も累計し、日次の精度集計(30日窓)にも同一試合の比較を残す
          lineupWatchScored.morningHits = (lineupWatchScored.morningHits || 0) + (pkScore.morningHit ? 1 : 0);
          lineupWatchScored.preKickHits = (lineupWatchScored.preKickHits || 0) + (pkScore.preKickHit ? 1 : 0);
          lineupWatchScored.changed = (lineupWatchScored.changed || 0) + (pkScore.changed ? 1 : 0);
          // v103 ★6: 公式の予想を直前版に差し替えた試合の数と、その的中(直前版 / 朝版)
          if (pkScore.promoted) {
            lineupWatchScored.promoted = (lineupWatchScored.promoted || 0) + 1;
            lineupWatchScored.promotedPreKickHits = (lineupWatchScored.promotedPreKickHits || 0) + (pkScore.preKickHit ? 1 : 0);
            lineupWatchScored.promotedMorningHits = (lineupWatchScored.promotedMorningHits || 0) + (pkScore.morningHit ? 1 : 0);
          }
          if (record.marketScores) record.marketScores.lineupCompare = pkScore;
        }
      } catch (e) { warn(`lineup_prekick_score_failed:${fixtureIdStr}`, e); } // 採点は付加情報。失敗しても答え合わせ本体は続行(v92: 痕跡は残す)

      // ---- v103 D「挑戦者モデル」: 王者と挑戦者を同じ試合で採点する(挑戦者の予想が同居している記録だけ) ----
      //   比べるのは朝の版・確率の較正の前どうし(公式の予想が直前版に差し替わっていても、朝の版で比べる)。
      try {
        const duelScore = challengerMod.scoreDuel(record);
        if (duelScore && record.marketScores) {
          record.marketScores.duel = duelScore;
          challengerScoredToday++;
        }
      } catch (e) { warn(`challenger_duel_score_failed:${fixtureIdStr}`, e); }

      // ---- Failure Learning(ご要望①): 外れた場合は「何故外れたのか」を分類して保存する ----
      // 従来は正解/不正解のカウントだけで、原因は一切記録していなかった。
      // 予測時点の特徴量(record.features)と重み(record.weightsSnapshot)だけを
      // 根拠に機械的に分類する(LLM不使用・でっち上げ防止)。
      const failureReasons = record.correct ? [] : classifyFailureReasons(record, record.weightsSnapshot);
      record.failureReasons = failureReasons;
      // v98: 外れた試合でデータが欠けていたチームは、翌日の収集で優先的に取りに行く候補にする
      //   v105.1: 取りに行っても埋まらないもの(止まっている提供元のクラブElo・得点ランキングに該当なし)と、
      //   チームのデータではないもの(市場オッズ・対戦成績)だけが欠けていた試合は、候補にしない
      //   (これまでは外れた試合のほぼ全部のチームが候補に入り、優先の意味が無くなっていた)。
      if (!record.correct && fetchableMissingOf(record).some((k) => k !== "marketEdge" && k !== "headToHeadDiff")) {
        for (const side of ["home", "away"]) {
          const tid = record[`${side}TeamId`];
          const nameEn = record[`${side}TeamEn`];
          if (Number.isFinite(tid) && nameEn) dataMissingTeams.push({ teamId: tid, nameEn, leagueId: record.leagueId || null, league: record.league || null });
        }
      }
      // 2026年8月・完全自動Learning Cycle ⑧: 当たった時も「なぜ当たったのか」を
      // 分析する(従来は外れた時しか言語化していなかった)。失敗分析と完全に
      // 対称な条件でのみ判定し、決め手が無ければ正直にそう返す。
      const successReasons = record.correct ? classifySuccessReasons(record, record.weightsSnapshot) : [];
      record.successReasons = successReasons;

      // ---- 2026年8月・優先順位③: モデルの外側にある原因を特定する ----
      // 監督交代・フォーメーション変更・スタメンの大幅入れ替えは、予測モデルの
      // 特徴量に入っていないため classifyFailureReasons では永久に
      // 「数値化していない要因」としか言えなかった。外れた試合に限って
      // /fixtures/lineups を1回だけ取得し、予測時点の文脈と突き合わせる
      // (当たった試合では取得しない=API予算の節約)。
      let contextualFailureReasons = [];
      if (!record.correct) {
        let resolvedContext = null;
        // 予算はcallApiFootball内で確保されるため、ここでは消費せず残量だけ確認する(二重計上の防止)
        const canSpendLineup = apiBudget ? apiBudget.canAfford(1) : true;
        // v105: 答え合わせの応答に監督・布陣・先発が入っていれば、それを使う(/fixtures/lineups を取り直さない)
        const embedded = (fx && Array.isArray(fx.lineups) && fx.lineups.length >= 2) ? fx.lineups : null;
        if (canSpendLineup || embedded) {
          try {
            const lu = embedded ? { response: embedded } : await callApiFootball("/fixtures/lineups", { fixture: fixtureIdStr });
            const rows0 = (lu && lu.response) || [];
            // 両チームの行は番号で見分ける(番号が分からない記録は、これまでどおり並び順)
            const byTeam = (tid) => (Number.isFinite(Number(tid)) ? rows0.find((r) => r && r.team && Number(r.team.id) === Number(tid)) : null) || null;
            const hB = byTeam(record.homeTeamId), aB = byTeam(record.awayTeamId);
            const rows = (hB && aB) ? [hB, aB] : rows0;
            if (embedded) v105EmbeddedLineupsUsed++;
            const homeRow = rows[0] || null;
            const awayRow = rows[1] || null;
            const names = (row) => (row && Array.isArray(row.startXI))
              ? row.startXI.map((p) => (p && p.player && p.player.name) || null).filter(Boolean)
              : null;
            resolvedContext = {
              homeCoachName: (homeRow && homeRow.coach && homeRow.coach.name) || null,
              awayCoachName: (awayRow && awayRow.coach && awayRow.coach.name) || null,
              homeFormation: (homeRow && homeRow.formation) || null,
              awayFormation: (awayRow && awayRow.formation) || null,
              homeLineupNames: names(homeRow),
              awayLineupNames: names(awayRow),
            };
          } catch (e) {
            errors.push(`lineup_fetch_failed:${fixtureIdStr}:${e.code || e.message}`);
          }
        } else {
          // 第8次監査(Low)の修正: 予算不足でラインナップ照合を見送った事実が
          // どこにも残らず、「監督交代を検出できなかった」のか「交代が無かった」のか
          // 区別できなかった。「黙って減らさない」方針(universeCollectorと同じ)に揃える。
          errors.push(`lineup_check_skipped_budget:${fixtureIdStr}:予算残量が少ないため、外れ原因の文脈照合(監督交代・スタメン入替)を見送りました`);
        }
        contextualFailureReasons = classifyContextualFailureReasons(record, resolvedContext);
        record.contextualFailureReasons = contextualFailureReasons;
        record.resolvedContext = resolvedContext;
      }
      // ---- v97(全体監査): 本体の保存が失敗したら、ここで止める ----
      //   旧実装は SET の結果を見ずに LREM(保留から除外)・INCR(解決数)・RPUSH(学習用の写し)
      //   へ進んでいたため、保存先が一瞬でも失敗すると「解決済みなのに本体は未解決のまま・
      //   保留からは消えた=二度と答え合わせされない」記録が生まれ、累計 resolved だけが増えた。
      //   保存できなかった試合はロックを外して次回の実行に委ねる(結果は消えない)。
      const savedResolved = await upstashSetJSON(`learn:ownpred:${fixtureIdStr}`, record);
      if (savedResolved === false) {
        await upstashCmd(["DEL", `learn:ownpred:resolvelock:${fixtureIdStr}`]).catch(() => {});
        errors.push(`prediction_resolve_save_failed:${fixtureIdStr}:答え合わせの結果を保存できなかったため、次回の実行でやり直します`);
        continue;
      }
      // 第8次監査(High)の修正: 解決済みの個別レコードは学習用の写し(learn:ownpred:recent)
      // に引き継がれるため、本体は180日で自動失効させる(Redisキーの無限成長を止める。
      // 未解決レコードは解決に必要なのでTTLを付けない)。
      await upstashCmd(["EXPIRE", `learn:ownpred:${fixtureIdStr}`, String(180 * 86400)]).catch(() => {});
      await upstashCmd(["LREM", "learn:ownpred:pending", "0", fixtureIdStr]).catch(() => {});
      await upstashCmd(["INCR", "learn:ownpred:resolved"]).catch(() => {});
      if (record.correct) await upstashCmd(["INCR", "learn:ownpred:correct"]).catch(() => {});
      // v105: 学習用の写しには、予想スタメンの名簿を入れない(答え合わせの数 lineupCheck は残す。写しを太らせない)
      const recentCopy = record.predictedLineup ? (() => { const c = { ...record }; delete c.predictedLineup; return c; })() : record;
      await upstashCmd(["RPUSH", "learn:ownpred:recent", JSON.stringify(recentCopy)]).catch(() => {});
      await upstashCmd(["LTRIM", "learn:ownpred:recent", String(-OWN_PRED_RECENT_KEEP), "-1"]).catch(() => {});
      matchesResolvedToday++;

      // ---- 精度証明ラウンド⑤: ROI採点(オッズが記録されている試合のみ) ----
      // 「AIの予想勝敗に毎回1単位を賭けたら」という仮想収支で市場と比較する。
      // オッズの無い試合は正直に集計外として件数だけ数える(でっち上げない)。
      // v103 ★6: 記録にあるオッズは朝のもの。公式の予想を直前版に差し替えた試合は、朝の予想で数える(朝のオッズと朝の予想の組にそろえる)
      const morningPickForRoi = record.morning && record.morning.predictedWinner;
      const roiScore = scoreRoiForRecord(morningPickForRoi
        ? { ...record, predictedWinner: morningPickForRoi, correct: morningPickForRoi === actualWinner }
        : record);
      if (roiScore) {
        roiAggToday.bets++;
        roiAggToday.staked++;
        roiAggToday.profitSum = Math.round((roiAggToday.profitSum + roiScore.profit) * 10000) / 10000;
        if (roiScore.win) roiAggToday.wins++;
        if (Number.isFinite(record.marketEdgePt)) { roiAggToday.edgeSumPt = Math.round((roiAggToday.edgeSumPt + record.marketEdgePt) * 10) / 10; roiAggToday.edgeN++; }
      } else {
        roiAggToday.oddsMissing++;
      }

      // ---- Hypothesis Engine: 予測を立てた時点の「状態仮説」を実際の結果で検証する ----
      // ご要望の「AI自身が毎日仮説を立てる→次の試合で検証→当たれば知識として採用、
      // 外れたら破棄」をこの自社予測モデルの枠組みで実装したもの。
      if (record.stateHypothesis && record.originTeamEn) {
        // v103 ★6: 仮説(どちらが優位か)は朝の予想について書いた文なので、朝の予想が当たったかで確かめる
        const hypothesisCorrect = (record.morning && record.morning.predictedWinner)
          ? record.morning.predictedWinner === actualWinner : record.correct;
        if (hypothesisCorrect) {
          try {
            await knowledgeStore.saveKnowledgeItem({
              teamEn: record.originTeamEn, category: "predictionHypothesis", type: "analysis",
              statement: `${record.stateHypothesis} → 実際の試合結果と一致し、この仮説は正しいことが確認されました。`,
              computedAt: runAt.toISOString(),
            });
            hypothesesConfirmed++;
          } catch (e) { errors.push(`hypothesis_promote_failed:${fixtureIdStr}:${e.message}`); }
        } else {
          // Layer4導入以前は、外れた仮説は「破棄してカウントするだけ」で、なぜ
          // 外れたかは一切記録していなかった(ご指摘の通りの実際のギャップ)。
          hypothesesDiscarded++;
        }
      }

      // ---- Knowledge Engine Layer4(振り返り): 当たった/外れた両方を記録する ----
      // 「予想→結果→何故当たったか/何故外れたか→改善点」を、当たり外れ問わず
      // 必ず保存する(以前はハズレた仮説を保存していなかった=正直な弱点だった)。
      // LLMを使わず、実際に計算した特徴量・重みから機械的に導く(でっち上げ防止)。
      try {
        const reflection = buildReflectionText(record, record.weightsSnapshot, failureReasons);
        const outcomeLabelJa = (w) => (w === "home" ? "ホーム勝利" : w === "away" ? "アウェイ勝利" : "引き分け");

        // ---- 優先順位⑫: 「大きく外した予測ほど学びが大きい」を数値で判定する ----
        // 予測時に、勝つと思っていた側へ何%の確率を与えていたか。
        // 自信を持っていたほど、外れたときの学びが大きい。
        // v97(全体監査): 旧実装は record.winProbability / record.probabilities を参照していたが、
        //   記録にはそのフィールドが存在しない(λ と finalProbs だけ)ため **常に null** で、
        //   「大きく外した予測ほど学びが大きい」の判定(missMargin)が一度も働いていなかった。
        //   採点と同じ関数で、予測した勝敗に与えていた確率を取り出す。
        const confidenceOnPick = confidenceOnPickOf(record);
        const missMargin = (!record.correct && Number.isFinite(confidenceOnPick)) ? confidenceOnPick : null;

        // ---- 優先順位⑳: 「予測 → 結果 → 答え合わせ → 学んだこと」を時系列へ ----
        // これまでは知識として1件保存するだけで、因果の並びは残っていなかった。
        if (thoughtTimeline && record.originTeamEn) {
          // 監査で発見した欠陥の修正:
          //   予測・結果・学びを「見立て」と同じキーへ書いていたため、
          //   1試合につき3件ずつ積まれ、上限60件で**過去の見立てが押し出されて
          //   消えていた**(約20試合で全滅)。そうなると「以前と比べて考えが
          //   変わった理由」が永久に説明できなくなる。試合の答え合わせは別の線にする。
          const tlKey = `team:${record.originTeamEn}:matches`;
          await thoughtTimeline.recordOutcome(tlKey, {
            predictionJa: `${record.homeTeamEn} vs ${record.awayTeamEn} は${outcomeLabelJa(record.predictedWinner)}と予測しました。`,
            resultJa: `実際は${outcomeLabelJa(record.actualWinner)}でした(${record.correct ? "的中" : "不的中"})。`,
            correct: record.correct,
            lessonJa: reflection.improvement,
            evidence: [reflection.why].filter(Boolean),
            at: runAt.toISOString(),
          }).catch(() => {});
        }
        const statement = [
          `【振り返り】${record.homeTeamEn} vs ${record.awayTeamEn}`,
          `予想: ${outcomeLabelJa(record.predictedWinner)} / 結果: ${outcomeLabelJa(record.actualWinner)}(${record.correct ? "的中" : "不的中"})`,
          `理由: ${reflection.why}`,
          `改善点: ${reflection.improvement}`,
        ].join(" ");
        await saveWithImportance({
          teamEn: record.originTeamEn || record.homeTeamEn, category: "matchReflection", type: "reflection",
          statement, detail: { predicted: record.predictedWinner, actual: record.actualWinner, correct: record.correct, failureReasons, ...reflection },
          computedAt: runAt.toISOString(), source: "試合結果と予測時点の特徴量・重みから機械的に生成(LLM不使用)",
        }, { predictionMissMargin: missMargin });
        // 優先順位⑲: 「クラブ→試合→分析」の連鎖を知識グラフへ張る
        if (knowledgeGraph && record.originTeamEn) {
          const matchId = `${record.homeTeamEn} vs ${record.awayTeamEn}#${fixtureIdStr}`;
          await knowledgeGraph.addEdge({
            fromType: "team", fromId: record.originTeamEn, relation: "playedMatch",
            toType: "match", toId: matchId, toLabelJa: `${record.homeTeamEn} vs ${record.awayTeamEn}`,
            sinceAt: runAt.toISOString(),
            meta: { predicted: record.predictedWinner, actual: record.actualWinner, correct: record.correct },
          }).catch(() => {});
          await knowledgeGraph.addEdge({
            fromType: "match", fromId: matchId, relation: "learnedFrom",
            toType: "lesson", toId: `${fixtureIdStr}:${record.correct ? "hit" : "miss"}`,
            toLabelJa: reflection.improvement ? String(reflection.improvement).slice(0, 60) : (record.correct ? "的中" : "不的中"),
            sinceAt: runAt.toISOString(),
          }).catch(() => {});
        }
        reflectionsSaved++;

        // ---- Failure Learning(ご要望①続き): 外れた理由を単独のKnowledge Engine
        // 項目(analysis)としても保存する。これにより議論モードの根拠プール
        // (evidencePool.js→ke.analyses)からも参照でき、「次回の予測へ反映」の
        // 一部として、同じクラブについて話す際にAIが過去の予測ミスの傾向を
        // 踏まえられるようになる(数値としては、この失敗パターンはfeatures/weights
        // 経由で勾配降下法による重み再学習にも既に反映されている。§④のv2重み更新参照)。
        if (record.correct && successReasons.length) {
          successReasonsToday.push(...successReasons.map((r) => ({ ...r, teamEn: record.originTeamEn || record.homeTeamEn })));
          try {
            await knowledgeStore.saveKnowledgeItem({
              teamEn: record.originTeamEn || record.homeTeamEn, category: "predictionSuccessReason", type: "analysis",
              statement: `【予測が当たった理由】${record.homeTeamEn} vs ${record.awayTeamEn}: ${successReasons.map((r) => r.labelJa).join("、")}。${successReasons[0].detail}`,
              detail: { fixtureId: fixtureIdStr, successReasons },
              computedAt: runAt.toISOString(), source: "予測時点の特徴量・重みから機械的に分類(LLM不使用)",
            });
          } catch (e) { errors.push(`success_reason_save_failed:${fixtureIdStr}:${e.message}`); }
        }
        if (!record.correct && contextualFailureReasons.length) {
          failureReasonsToday.push(...contextualFailureReasons.map((r) => ({ ...r, teamEn: record.originTeamEn || record.homeTeamEn })));
          try {
            await knowledgeStore.saveKnowledgeItem({
              teamEn: record.originTeamEn || record.homeTeamEn, category: "predictionContextualFailure", type: "analysis",
              statement: `【予測が外れた理由(モデル外の要因)】${record.homeTeamEn} vs ${record.awayTeamEn}: ${contextualFailureReasons.map((r) => r.labelJa).join("、")}。${contextualFailureReasons[0].detail}`,
              detail: { fixtureId: fixtureIdStr, contextualFailureReasons },
              computedAt: runAt.toISOString(),
              source: "予測時点に記録した文脈と、試合後に判明した事実(/fixtures/lineups)の突き合わせ",
            });
          } catch (e) { errors.push(`contextual_failure_save_failed:${fixtureIdStr}:${e.message}`); }
        }
        if (!record.correct && failureReasons.length) {
          failureReasonsToday.push(...failureReasons.map((r) => ({ ...r, teamEn: record.originTeamEn || record.homeTeamEn })));
          try {
            await knowledgeStore.saveKnowledgeItem({
              teamEn: record.originTeamEn || record.homeTeamEn, category: "predictionFailureReason", type: "analysis",
              statement: `【予測が外れた理由】${record.homeTeamEn} vs ${record.awayTeamEn}: ${failureReasons.map((r) => r.labelJa).join("、")}。${failureReasons[0].detail}`,
              detail: { fixtureId: fixtureIdStr, failureReasons },
              computedAt: runAt.toISOString(), source: "予測時点の特徴量・重みから機械的に分類(LLM不使用)",
            });
          } catch (e) { errors.push(`failure_reason_save_failed:${fixtureIdStr}:${e.message}`); }
        }

        // ---- Memory Engine(ご要望④続き): 「試合予測」自体を、前回の予測・結果・
        // 外れた理由・学んだこと・次回改善点まで含めて記憶する。
        // memoryStore.saveConclusion()は「前回の内容と異なれば、前回の内容を
        // memory:history:*へ退避してから今回の内容で上書きする」という既存の
        // 変化検知の仕組みをそのまま持っているため、対戦カードが変わるたびに
        // 自動的に「前回の予測」が履歴として保存されていく(新しい仕組みを
        // 増やさず、既存のMemory Engineの仕組みを再利用しただけ)。
        try {
          const predictionMemoryStatement = [
            `${record.homeTeamEn} vs ${record.awayTeamEn}: 予測は${outcomeLabelJa(record.predictedWinner)}`,
            `結果は${outcomeLabelJa(record.actualWinner)}(${record.correct ? "的中" : "不的中"})`,
            failureReasons.length ? `外れた理由: ${failureReasons.map((r) => r.labelJa).join("、")}` : null,
            `学んだこと: ${reflection.why}`,
            `次回改善点: ${reflection.improvement}`,
          ].filter(Boolean).join(" / ");
          await memoryStore.saveConclusion(
            `team:${record.originTeamEn || record.homeTeamEn}:predictionMemory`,
            {
              statement: predictionMemoryStatement, confidence: record.correct ? 1 : 0,
              reasoning: "毎日学習エンジンによる自動記録(試合結果と予測時点の特徴量・重みから機械的に生成)",
              computedAt: runAt.toISOString(),
            },
            null
          );
        } catch (e) { errors.push(`prediction_memory_failed:${fixtureIdStr}:${e.message}`); }
      } catch (e) { errors.push(`reflection_failed:${fixtureIdStr}:${e.message}`); }
    } catch (e) {
      errors.push(`resolve_failed:${fixtureIdStr}:${e.message}`);
    }
  }

  // ---- ②-b 今日答え合わせした予測の精度を市場別に記録する(ご指示⑨) ----
  // 的中率だけでなくBrier Score・Log Loss・較正の材料を日次で保存し、
  // 昨日・先週・先月との比較を可能にする。答え合わせが0件の日は保存しない
  // (存在しない測定値を作らない)。
  if (resolvedScoredToday.length) {
    try {
      const aggToday = buildDailyAccuracy(resolvedScoredToday);
      // v97: upstashCmd も渡す(既存記録の読み出し失敗を区別して、上書き消去を防ぐ)。保存できなかった事実は残す。
      const savedAcc = await saveDailyAccuracy({ upstashEnabled, upstashGetJSON, upstashSetJSON, upstashCmd }, dateKey, aggToday);
      if (savedAcc === false) errors.push(`accuracy_save_failed:${dateKey}:本日の採点(${resolvedScoredToday.length}件)を日次精度記録へ保存できませんでした(読み出し失敗時は上書きを避けて見送ります)`);
    } catch (e) { errors.push(`accuracy_save_failed:${e.message}`); }
  }

  // 2026年8月・「本当に毎日賢くなるAI」フェーズで追加した記録用の変数。
  let weightsMetaUsedToday = null; // 今日の予測が実際に使った重みのversion/更新時刻(ご指示①③④の証明)
  let featureEffectivenessToday = null; // ご指示⑧: 特徴量ごとの有効性の実測
  let predictionShiftToday = null; // ご指示①: 学習で予測がどう変わったか
  let agendaAppliedToday = null; // ご指示⑩: 前回の学習計画を今日の収集に反映した内容
  // 自己改善ループ③: AIが自分で調整した設定(安全な上下限つき)を読み、
  // 今日の収集(xG周期・選手詳細上限・優先クラブ数)へ実際に反映する。
  const selfTuneConfig = await loadTuneConfig({ upstashEnabled, upstashGetJSON, upstashCmd, noteWarning: warn }); // v92: 読めず既定値に戻った事実を記録 / v97: upstashCmd で失敗を区別(既定値での上書き保存を防ぐ)

  // 精度証明ラウンド: 直近の解決済み予測(似た試合の検索と重み学習で共有し、
  // 同一実行内で learn:ownpred:recent を二度読みしない。第8次監査の方針を維持)
  let recentRecordsShared = null;
  let recentRecordsReadFailed = false; // v103: 一覧を読めなかった回か(読めなかった回の一覧は空。「0件」とは区別する)
  let recentRecordsRawLength = null; // v103.1: 一覧そのものの件数(読めなかった行も数える。保存の上限に達しているかの判定に使う)
  // ---- v105 G/F: 自前Elo の表・事情の目次・記録に補う値の表(④-b で過去試合を作り直したときに保存したもの) ----
  //   1回の実行で1回だけ読む。まだ無い日・読めなかった日・形が違うものは null(予想の事情・Elo は null = 特徴量 0。記録にも補わない)。
  let v105StoreOnce; // undefined = まだ読んでいない
  async function loadV105Once() {
    if (v105StoreOnce !== undefined) return v105StoreOnce;
    v105StoreOnce = { elo: null, meta: null, feat: null, readFailed: [], invalid: [] };
    if (!upstashEnabled) return v105StoreOnce;
    const read = async (name, key, ok) => {
      let raw;
      try { raw = await upstashCmd(["GET", key]); }
      catch (e) { v105StoreOnce.readFailed.push(name); warn(`v105_read_failed:${name}`, e); return null; }
      if (raw === null || raw === undefined) return null;
      let v = null;
      try { v = typeof raw === "object" ? raw : JSON.parse(raw); }
      catch (e) { v105StoreOnce.invalid.push(name); warn(`v105_parse_failed:${name}`, e); return null; }
      if (!ok(v)) { v105StoreOnce.invalid.push(name); warn(`v105_invalid:${name}`); return null; }
      return v;
    };
    v105StoreOnce.elo = await read("elo", ownEloMod.ELO_KEY, (v) => v && v.v === ownEloMod.ELO_VERSION && v.teams && typeof v.teams === "object");
    v105StoreOnce.meta = await read("meta", contextFeatures.CTX_META_KEY, (v) => v && v.v === contextFeatures.CTX_META_VERSION);
    v105StoreOnce.feat = await read("feat", contextFeatures.CTX_FEAT_KEY, (v) => v && v.map && typeof v.map === "object");
    return v105StoreOnce;
  }
  let v105EnrichedRecords = 0; // v105: 一覧のうち、学習の材料の行から5つの特徴量を補った記録の数(開示用)
  let v1051StandingsRedefined = 0; // v105.1: そのうち、順位・勝点を学習の材料の値(国内リーグの順位表)に置き換えた記録の数(リーグの決め方を直す前の記録)
  async function loadRecentRecordsOnce() {
    if (recentRecordsShared) return recentRecordsShared;
    // v86: 窓が2000件になったため、一括読み(LRANGE 0..-1)ではなく分割読み出しを使う
    // (一括だと1応答が約4MBになり、Upstash RESTの応答上限を超えて失敗する恐れがある)。
    const readState = { failed: false };
    const raw = await lrangeAllChunked(upstashCmd, "learn:ownpred:recent", 100, readState);
    if (readState.failed) recentRecordsReadFailed = true;
    recentRecordsRawLength = raw.length;
    recentRecordsShared = raw.map((s) => { try { return JSON.parse(s); } catch (e) { return null; } }).filter(Boolean);
    // v105: v105 より前に立てた予想の記録には、自前Elo・試合の事情の5つの特徴量が無い。重みを学ぶ・確かめるときのために、
    //   同じ試合の学習の材料の行(その試合より前の情報だけで作った値)から補う。写しを返す(保存してある記録は書き換えない)。
    try {
      const v105 = await loadV105Once();
      if (v105.feat && v105.feat.map) {
        recentRecordsShared = recentRecordsShared.map((r) => contextFeatures.enrichRecordFeatures(r, v105.feat.map));
        v105EnrichedRecords = recentRecordsShared.filter((r) => r && Array.isArray(r.ctxEnriched)).length;
        v1051StandingsRedefined = recentRecordsShared.filter((r) => r && Array.isArray(r.ctxEnriched) && r.ctxEnriched.includes("standingsDiff")).length;
      }
    } catch (e) { warn("v105_enrich_failed", e); }
    return recentRecordsShared;
  }

  // ---- v103.1: 見出しの的中率(直近30日・直近1週間・引き分けの割合)を集計して保存する ----
  //   答え合わせ(②)が終わったあとの一覧(今日の答え合わせを含む)から数える(learning/headlineStats.js)。
  //   一覧は似た試合の検索・重みの学習と共有するので、保存先の読み出しは増えない。保存するのは小さな集計1つだけ。
  //   一覧を読めなかった回は保存しない(前回の集計のまま。「0件」と取り違えない)。予想・学習・採点は何も変えない。
  let headlineToday = null;
  if (upstashEnabled) {
    try {
      const recsForHeadline = await loadRecentRecordsOnce();
      if (recentRecordsReadFailed) {
        warn("headline_skipped_records_read_failed");
        headlineToday = { saved: false, reasonJa: "答え合わせの記録を読み出せなかったため、見出しの集計を見送りました(前回の集計のまま)。" };
      } else {
        const headlineDoc = headlineStats.buildHeadline(recsForHeadline, {
          todayKey: dateKey,
          dateKeyOf: (iso) => (typeof appDateKeyFn === "function" ? appDateKeyFn(new Date(iso)) : new Date(iso).toISOString().slice(0, 10)),
          listLength: Number.isFinite(recentRecordsRawLength) ? recentRecordsRawLength : recsForHeadline.length,
          keepLimit: OWN_PRED_RECENT_KEEP, nowIso: runAt.toISOString(), builtBy: "daily",
        });
        const headlineSaved = await upstashSetJSON(headlineStats.HEADLINE_KEY, headlineDoc);
        headlineToday = { saved: headlineSaved !== false, ...headlineStats.briefOf(headlineDoc) };
        if (headlineSaved === false) errors.push("headline_save_failed:見出しの集計(直近30日)を保存できませんでした(前回の集計のまま)");
      }
    } catch (e) {
      warn("headline_build_failed", e);
      headlineToday = { saved: false, reasonJa: "見出しの集計を作れませんでした(前回の集計のまま)。" };
    }
  }

  // ---- v105 L/N: 予想スタメン・得点者の答え合わせの集計(直近30日)。見出しと同じ一覧から数えて保存する ----
  //   一覧を読めなかった回は保存しない(前回の集計のまま。「0件」と取り違えない)。
  let v105ChecksToday = null;
  if (upstashEnabled) {
    try {
      const recsForChecks = await loadRecentRecordsOnce();
      if (recentRecordsReadFailed) {
        v105ChecksToday = { saved: false, reasonJa: "答え合わせの記録を読み出せなかったため、予想スタメン・得点者の集計を見送りました(前回の集計のまま)。" };
      } else {
        const doc = v105Checks.summarizeV105Checks(recsForChecks, { nowMs: runAt.getTime() });
        const okChecks = await upstashSetJSON(v105Checks.V105_CHECKS_KEY, doc);
        v105ChecksToday = { saved: okChecks !== false, lineupTeams: doc.lineup.teams, scorerMatches: doc.scorers.matches, firstGoalN: doc.firstGoal.n };
        if (okChecks === false) warn("v105_checks_save_failed");
      }
    } catch (e) { warn("v105_checks_failed", e); v105ChecksToday = { saved: false }; }
  }

  let clubEloBackfillResult = null; // v57: クラブElo履歴の一度きりバックフィル結果
  // (v92.1) lineupWatchScored の宣言は答え合わせループより前(下記②-a の直前)へ移動した。
  //   ここに置かれていたため、上の答え合わせ(1297行付近)で使う時点では未初期化
  //   (JavaScriptの一時的死角=TDZ)となり、ReferenceError が毎回 catch で握りつぶされていた。
  let xgCollectResult = null; // v57: xG前向き収集の実測
  let xgHistoryToday = null; // v108: xG の過去ぶんの取得の実測(成長ログ用)
  let xgForwardStats = null; // v108: 前向きに集めた xG のマップの中身の数(使える組・使えない組。成長ログ用)
  await stage("③ 新しい予測を立てる");
  // ---- v50: チーム別レーティング(前回の学習で保存済み)を1回だけ読み込む ----
  //   無ければnull=レーティング特徴量は0(影響なし)。ここで新しい計算はしない。
  const teamRatingsData = upstashEnabled ? await upstashGetJSON(RATINGS_KEY).catch(() => null) : null;
  // v55: 地力ランキングの表示用に、この巡回で確定した teamId→チーム名 を集める
  // (レーティングのIDに名前を紐づける最も確実な供給源。試合予定から実名を取る)
  const teamNamesCollected = new Map();
  // ---- v57「複数ブックメーカーのコンセンサスオッズ」(The Odds API) ----
  //   ODDS_API_KEY設定時のみ動く(未設定なら従来と完全同一)。リーグ単位で
  //   1回だけ取得(=1クレジット)し、その日の対象試合すべてで使い回す。
  //   照合できない試合は従来どおりAPI-Footballの1社オッズ。
  // ---- v57「クラブElo」: 日次一覧を1日1回だけ取得(保存を再利用) ----
  //   取れない日は7日以内の保存で継続(staleDaysを開示)。それも無ければ特徴量0。
  let clubEloDailyRows = [], clubEloByNormMap = null, clubEloMeta = null, clubEloUsedToday = 0;
  let squadRatingUsedToday = 0; // v98: 両チームの主力評価点が揃った予想の数(特徴量⑤の検証材料)
  // v105: 自前Elo・試合の事情が使えた予想の数(両チームとも値があった数。ダービー・欧州の疲れは印が付いた数)
  const v105UsedToday = { predictions: 0, ownElo: 0, rest: 0, euroLoad: 0, stakes: 0, derby: 0 };
  // v105.1: 順位・得点ランキングを引くリーグの決め方の内訳(その試合のリーグ/チームの国内リーグ/分からない)と、これまでの決め方と食い違った数
  const leagueRuleToday = { v: leagueRule.LEAGUE_RULE_VERSION, predictions: 0, matchLeague: 0, ownLeague: 0, unknownHome: 0, unknownAway: 0, differsFromLegacy: 0 };
  // v106: 今日見た実際の試合が言っているシーズンの番号(リーグごと)。過去試合の取り込み(④-b)が、取りに行く番号の一覧に足す
  //   (J1 の 2026/27 のように、提供元の番号が「翌年」に進んでいるリーグを取りこぼさない)
  const seasonsSeenToday = {};
  try {
    // v73: fetchFnの注入を外し、clubElo内蔵のNode標準トランスポート(https.request)を使う。
    //   接続タイムアウトを自由に制御でき、失敗時に生のエラーコード+所要msが試行ごとに残る。
    clubEloMeta = await clubEloMod.getDailyElo({ upstashGetJSON, upstashSetJSON }, runAt.getTime());
    clubEloDailyRows = clubEloMeta.rows || [];
    clubEloByNormMap = clubEloMod.buildEloByNorm(clubEloDailyRows);
    if (clubEloMeta.error && !clubEloDailyRows.length) errors.push(`clubelo_daily_failed:${clubEloMeta.error}`);
  } catch (e) {
    errors.push(`clubelo_daily_failed:${String((e && e.message) || e).slice(0, 40)}`);
  }
  const eloOfName = (name) => (clubEloByNormMap && clubEloDailyRows.length)
    ? clubEloMod.eloForTeamName(clubEloByNormMap, clubEloDailyRows, name) : null;
  const oddsConsensusByLeague = new Map(); // leagueId -> events[] | null(取得失敗)
  // v60: 「キーは設定済みなのに leaguesFetched が0」のとき、原因が
  //   「対象試合が無かった」のか「取得に失敗した」のかを外から見分けられるように、
  //   検討した試合数と対象外だった試合数も実測して残す(推測で語らないため)。
  const oddsApiStats = {
    enabled: oddsApiMod.isEnabled(process.env), leaguesFetched: 0, eventsTotal: 0, used: 0, failures: [],
    fixturesConsidered: 0, fixturesOutOfScope: 0,
    providerQuota: null, // v102: 提供元が応答ヘッダーで返した利用枠(最後に受け取ったもの)
  };
  async function consensusForFixture(fx) {
    if (!oddsApiStats.enabled) return null;
    oddsApiStats.fixturesConsidered++;
    const lgId = fx && fx.league ? Number(fx.league.id) : NaN;
    if (!Number.isFinite(lgId) || !oddsApiMod.SPORT_KEYS[lgId]) { oddsApiStats.fixturesOutOfScope++; return null; }
    if (!oddsConsensusByLeague.has(lgId)) {
      const r = await oddsApiMod.fetchLeagueConsensus(
        { fetchFn: (u, o) => fetch(u, o), upstashCmd: upstashEnabled ? upstashCmd : null, env: process.env },
        lgId, runAt.getTime());
      if (r && r.quota) oddsApiStats.providerQuota = r.quota;
      if (r && r.ok) {
        oddsApiStats.leaguesFetched++;
        oddsApiStats.eventsTotal += r.events.length;
        oddsConsensusByLeague.set(lgId, r.events);
      } else {
        if (r && r.reason) oddsApiStats.failures.push(`league${lgId}:${r.reason}`);
        oddsConsensusByLeague.set(lgId, null);
      }
    }
    const events = oddsConsensusByLeague.get(lgId);
    if (!events) return null;
    const hit = oddsApiMod.matchFixture(
      events,
      fx.teams && fx.teams.home && fx.teams.home.name,
      fx.teams && fx.teams.away && fx.teams.away.name,
      fx.fixture && fx.fixture.date);
    if (!hit) return null;
    return { implied: { homePct: hit.consensus.homePct, drawPct: hit.consensus.drawPct, awayPct: hit.consensus.awayPct }, nBooks: hit.nBooks };
  }
  // ---- ③ TOP100クラブの直近の試合について、新しく自社予測を立てる ----
  // 2026年8月の調査で修正: 旧実装はここを REGISTERED_TEAMS(11クラブ)で回して
  // いたため、知識収集は毎日100クラブ回っているのに **予測はTOP100のうち9クラブ
  // にしか立たない**(残り91クラブは構造上、永久に予測対象外)状態だった。
  // TOP100 + 利用者が登録した TOP100外クラブ を、日付で安定的に回転させる。
  // ---- v80(案8): 学習済み12大会の今日・明日の全試合を予測対象に追加 ----
  let extraFixturesMeta = null;
  let extraFixtureTeams = [];
  if (EXTRA_FIXTURES_CAP > 0) {
    try {
      const d0 = runAt.toISOString().slice(0, 10);
      const d1 = new Date(runAt.getTime() + 86400000).toISOString().slice(0, 10);
      const builtExtra = await buildExtraFixtureTeams({ callApiFootball }, {
        cap: EXTRA_FIXTURES_CAP, dates: [d0, d1],
        learnedIds: learnedComp.LEARNED_LEAGUE_IDS,
      });
      extraFixtureTeams = builtExtra.teams;
      extraFixturesMeta = {
        prelaunch: PRELAUNCH_LEARNING, capApplied: EXTRA_FIXTURES_CAP,
        scanned: builtExtra.scanned, eligible: builtExtra.totalEligible, queued: builtExtra.teams.length,
        noteJa: `学習済み大会の全試合拡張: 2日分${builtExtra.scanned}試合を走査し、対象${builtExtra.totalEligible}件のうち${builtExtra.teams.length}件をキックオフの近い順に予測キューへ追加しました(公開前フルスロットル)。`,
      };
    } catch (e) {
      errors.push(`allfixtures_failed:${String((e && e.message) || e).slice(0, 40)}`);
    }
  }
  const predictionPool = [...clubsForPrediction(dateKey, REGISTERED_TEAMS, OWN_PREDICT_LOG_CAP), ...extraFixtureTeams];
  const predictionClubsSeen = [];
  let predictionPoolScanned = 0;
  let predictionStoppedReason = null;
  // ---- v97(全体監査): 保存済みの重みは予測ループの前に1回だけ読む ----
  //   旧実装は予測対象クラブごと(1日最大160件)に同じ learn:weights を GET していた
  //   (内容は実行中に変わらない。重みの更新は後段の④で行われる)。
  //   読めなかった日は従来どおり「学習前の重みでの予測記録」を避けて予測を見送る。
  //   実行の途中で読み直すことはしない(1回の実行内で重みが混ざるのを防ぐ)。
  let storedWeightsOnce = null; // {} = キー未作成(初回)も正当な初期状態
  let storedWeightsReadError = null;
  try {
    const rawStr = await upstashCmd(["GET", "learn:weights"]); // 失敗時はthrowする生コマンドで読む
    storedWeightsOnce = rawStr ? JSON.parse(rawStr) : {};
  } catch (e) {
    storedWeightsReadError = String((e && e.message) || e).slice(0, 120);
    errors.push(`weights_read_failed_prediction_skipped:all:保存済みの重みを読み出せなかったため、学習前の重みでの予測記録を避けて本日の新規予測を見送りました(${storedWeightsReadError})`);
    predictionStoppedReason = "weights_unreadable";
  }
  // ---- v101 ★4: 確率の較正モデル(前夜の学習で保存。無ければ較正なし)もループの前に1回だけ読む ----
  //   読めなかった日は「較正なし」で予測する(較正は確率の質の調整であり、予測の可否を左右しない)。
  let calibrationModelOnce = null;
  let calibrationAppliedToday = 0;
  if (upstashEnabled && !storedWeightsReadError) {
    try {
      const rawCal = await upstashCmd(["GET", probCalibration.MODEL_KEY]);
      calibrationModelOnce = rawCal ? JSON.parse(rawCal) : null;
    } catch (e) { warn("calibration_model_read_failed", e); calibrationModelOnce = null; }
  }
  // ---- v104 J: 試合内容モデル(表示元の切り替え・2.5点以上/両チーム得点の較正)も1回だけ読む ----
  //   読めなかった日は既定(λ版・較正なし)で content を作る(勝敗の予想には一切影響しない)。
  let contentModelOnce = null;
  let contentModelReadFailed = false; // v107: 読めなかった晩は、表示の切り替えを判定しない(「前の晩は使っていなかった」と取り違えて、状態を変えてしまわないため)
  let contentBuiltToday = 0;
  if (upstashEnabled && !storedWeightsReadError) {
    try {
      const rawCm = await upstashCmd(["GET", matchContent.MODEL_KEY]);
      contentModelOnce = rawCm ? JSON.parse(rawCm) : null;
    } catch (e) { warn("content_model_read_failed", e); contentModelOnce = null; contentModelReadFailed = true; }
  }
  // ---- v107「総得点の見込みを、実際の得点から学ぶ」(learning/goalsModel.js)----
  //   本番の実測(11/22〜12/21 の 1,221試合): 3点以上の試合は実際 58.5%・AI の見込みの平均 44.0%(総得点が約0.5点 低い)。
  //   答え合わせ済みの記録(②の直後に読み込み済みの一覧 = 保存先の読み出しは増えない)から、総得点の見込みを毎晩学び直し、
  //   前向きの検証で「いまの作り方より良い」と統計的に言えたときだけ、今夜の予想の試合内容(3点以上・両チーム得点・スコア)に使う。
  //   ・土台の総得点は、記録の最終の勝敗確率を「今夜の予想に使う ρ」で解き直したもの(予想のときと同じ作り方。ρ は毎晩動くため)。
  //   ・表示を切り替えるかは、実際のスコアに与えていた確率(対数損失)の、試合ごとの差の検定で決める(matchContent.decideTodayGen)。
  //   ・勝敗の予想(1X2)・自信ランクには、一切さわらない。読めない・学習できない夜は、前の晩までのモデルのまま。
  // ---- v108「経験を捨てない」(learning/experienceArchive.js)----
  //   答え合わせ済みの一覧(直近 2,000件)は、11/29 に満杯になってから、毎晩 古い順に学習から外れていた(本番の実測)。
  //   ここで、答え合わせの済んだ予想を小さな行にして全部残し(リストの末尾に足すだけ)、一覧から外れた古い記録を読み戻す。
  //   古い記録を使うのは、件数の要る学習だけ(総得点のモデル・スコアの分布の関門・スコアの形の測定・オッズの無い試合用の重みの判定)。
  //   読めなかった晩・止めてある晩(EXPERIENCE_ARCHIVE=off)は、これまでどおり直近の一覧だけで学習する(v107 と同じ動き)。
  //   メモリ: 古い記録は、このあとの総得点の学習が終わったら手放す(オッズの無かった記録だけ、⑤ の判定まで持っておく)。
  let experienceToday = null;        // 成長ログ用
  let experienceOlderOnce = null;    // 一覧から外れた古い記録(記録の形・古い順)。今夜の総得点の学習と、表示の関門に使う
  let experienceOlderNoOdds = null;  // そのうち、市場オッズの無かった記録(⑤ のオッズ無し用の重みの判定に使う)
  if (upstashEnabled) {
    try {
      const recsForExp = await loadRecentRecordsOnce();
      let featMapForExp = null;
      try { const v105x = await loadV105Once(); featMapForExp = (v105x.feat && v105x.feat.map) || null; } catch (e) { warn("experience_feat_map_failed", e); }
      const sync = await experienceArchive.syncNightly({ upstashCmd, warn, breathe: breath.breathe }, {
        recentRecords: recsForExp, recentReadFailed: recentRecordsReadFailed, nowIso: runAt.toISOString(),
        // 回収した古い記録にも、一覧の記録と同じ下ごしらえ(v105 の特徴量を、同じ試合の学習の材料の行から補う)を掛ける
        prepare: featMapForExp ? (r) => contextFeatures.enrichRecordFeatures(r, featMapForExp) : null,
      });
      experienceToday = sync.summary;
      if (sync.enabled && sync.ok) {
        experienceOlderOnce = sync.older; // 一覧に入っていない試合だけ・新しい順に上限まで・学習が読む欄だけの軽い形(メモリを抑える)
        experienceOlderNoOdds = experienceOlderOnce.filter((r) => noOddsWeights.isNoOddsRecord(r));
        experienceToday.olderNoOdds = experienceOlderNoOdds.length;
      }
    } catch (e) {
      warn("experience_sync_failed", e);
      errors.push(`experience_sync_failed:${e && (e.code || e.message)}`);
      experienceOlderOnce = null; experienceOlderNoOdds = null;
      experienceToday = { enabled: true, ok: false, reasonJa: `長い記憶の同期に失敗しました(${String((e && e.message) || e).slice(0, 80)})。今夜は直近の一覧だけで学習します。` };
    }
  }
  let goalsModelOnce = null;          // 今夜の予想に使う総得点のモデル(採用していなければ、予想には効かない)
  let contentDecisionsOnce = null;    // 今夜の表示の切り替えの判定(⑥で、そのまま保存する)
  let contentModelToday = contentModelOnce; // 今夜の予想に使う試合内容モデル(保存してあるモデル + 今夜の判定)
  let goalsModelToday = null;         // 成長ログ用
  let scoreShapeToday = null;         // v108: スコアの形の測定(成長ログ用。測るだけ)
  let levelBuiltToday = 0, marketBuiltToday = 0;
  const oddsMarketStats = oddsMarkets.newStats();
  if (upstashEnabled && !storedWeightsReadError) {
    let prevGoals = null, prevGoalsReadOk = true;
    try {
      const rawGm = await upstashCmd(["GET", goalsModel.MODEL_KEY]);
      prevGoals = rawGm ? JSON.parse(rawGm) : null;
    } catch (e) { warn("goals_model_read_failed", e); prevGoalsReadOk = false; }
    goalsModelOnce = prevGoals;
    if (!prevGoalsReadOk) {
      goalsModelToday = { fitted: false, saved: false, available: false, reasonJa: "保存してある総得点のモデルを読み出せなかったため、今夜は学習を見送りました(今夜の試合内容は、これまでの作り方で出します)。" };
    } else {
      try {
        const recsRecentForGoals = await loadRecentRecordsOnce();
        if (recentRecordsReadFailed) {
          warn("goals_model_skipped_records_read_failed");
          goalsModelToday = { fitted: false, saved: false, ...goalsModel.summarizeModel(prevGoals), skippedReasonJa: "答え合わせの記録を読み出せなかったため、今夜は学習を見送りました(前の晩までのモデルのまま)。" };
        } else {
         // v108: 学習に渡す記録(recsForGoals)を引数にした(古い記録を足した学習が失敗したとき、一覧だけでやり直すため。下の「古い記録を足して学習する」)
         const learnGoalsWith = async (recsForGoals) => {
          const baseWeightsForRho = { ...EXTENDED_DEFAULT_WEIGHTS, ...storedWeightsOnce };
          const rhoOf = (lg) => { const w = effectiveWeightsFor(baseWeightsForRho, lg); return Number.isFinite(w.rho) ? w.rho : 0; };
          const bases = await breath.runAsync(matchContent.prepareBasesGen(recsForGoals, rhoOf));
          const fit = await breath.runAsync(goalsModel.fitGoalsModelGen(recsForGoals, {
            nowIso: runAt.toISOString(), prevModel: prevGoals,
            tBaseOf: (r) => { const b = bases.get(r); return b ? b.t : null; },
          }));
          // 表示の切り替えの判定は、保存してある試合内容モデル(前の晩の状態)が読めた晩だけ行う。読めなかった晩は、今夜は既定の作り方で出し、
          //   保存してある状態は変えない(⑥が、前の晩の状態を引き継ぐ)
          // v108: スコアの形の測定(比べた試合ごとに、いまの作り方の分布と、水準を合わせた分布の中身を受け取って、スコアごとに数える)
          const shapeAcc = scoreShape.create();
          const shapeHooks = { onPair: (r, cur, lvl, h, a) => { scoreShape.add(shapeAcc.current, cur.lh, cur.la, cur.rho, h, a); scoreShape.add(shapeAcc.level, lvl.lh, lvl.la, lvl.rho, h, a); } };
          const decisions = contentModelReadFailed ? null
            : await breath.runAsync(matchContent.decideTodayGen(recsForGoals, { prevModel: contentModelOnce, goals: fit, bases, hooks: shapeHooks }));
          try {
            // 水準を合わせた分布との比較が走らなかった晩(総得点のモデルが採用されていない・判定を見送った)は、いまの作り方だけを測る
            if (!shapeAcc.current.n) {
              const baseDisp = matchContent.baseDisplayOf(contentModelOnce);
              await breath.runAsync(scoreShape.addCurrentGen(shapeAcc, recsForGoals, bases, (r, b) => matchContent.currentParamsOf(r, b, baseDisp)));
            }
            await breath.runAsync(scoreShape.addShownGen(shapeAcc, recsForGoals));
            scoreShapeToday = scoreShape.summarize(shapeAcc, { nowIso: runAt.toISOString() });
          } catch (e) { warn("score_shape_failed", e); scoreShapeToday = null; }
          const okSave = await upstashSetJSON(goalsModel.MODEL_KEY, fit.model);
          if (okSave === false) errors.push("goals_model_save_failed"); // 今夜の予想には、今夜の学習の結果をそのまま使う(保存できなかったことは残す)
          goalsModelOnce = fit.model; contentDecisionsOnce = decisions;
          contentModelToday = matchContent.modelForToday(contentModelOnce, decisions);
          const skippedDecision = { use: false, changed: false, reasonJa: "保存してある試合内容モデルを読み出せなかったため、今夜は表示の切り替えを判定していません(保存してある状態は変えません)。", compare: null };
          const lv = decisions ? decisions.level : skippedDecision, mk = decisions ? decisions.market : skippedDecision;
          goalsModelToday = {
            fitted: true, saved: okSave !== false, basesBuilt: bases.size,
            recordsFromList: recsRecentForGoals.length, recordsFromExperience: recsForGoals.length - recsRecentForGoals.length, // v108: 学習に渡した記録の内訳
            ...goalsModel.summarizeModel(fit.model),
            level: { use: lv.use, changed: lv.changed, reasonJa: lv.reasonJa, compare: lv.compare },
            market: { use: mk.use, changed: mk.changed, reasonJa: mk.reasonJa, compare: mk.compare },
          };
         };
         // v108: 古い記録を足して学習する。一覧から外れた古い記録(長い記憶)を、前につなぐ(古い順)。読めていなければ、これまでどおり一覧だけ。
         //   古い記録を足した学習が失敗したら、一覧だけでやり直す(= v107 と同じ学習。古い記録のせいで、これまで動いていた学習を止めない)。
         //   一覧だけでも失敗したときは、これまでどおり外側で受ける(前の晩までのモデルのまま)。
         if (!(experienceOlderOnce && experienceOlderOnce.length)) await learnGoalsWith(recsRecentForGoals);
         else {
           try { await learnGoalsWith(experienceOlderOnce.concat(recsRecentForGoals)); }
           catch (e) {
             warn("goals_model_failed_with_experience", e);
             errors.push(`goals_model_failed_with_experience:${e && (e.code || e.message)}`);
             if (experienceToday) experienceToday.droppedForGoals = true;
             await learnGoalsWith(recsRecentForGoals);
           }
         }
        }
      } catch (e) {
        warn("goals_model_fit_failed", e);
        errors.push(`goals_model_fit_failed:${e && (e.code || e.message)}`);
        goalsModelOnce = prevGoals; contentDecisionsOnce = null; contentModelToday = contentModelOnce;
        goalsModelToday = { fitted: false, saved: false, ...goalsModel.summarizeModel(prevGoals), skippedReasonJa: `総得点のモデルの学習に失敗しました(${String((e && e.message) || e).slice(0, 80)})。前の晩までのモデルのまま予想します。` };
      }
    }
  }
  experienceOlderOnce = null; // v108: 総得点の学習が終わったので、古い記録は手放す(このあとの ③〜④-b のメモリを増やさない)
  // ---- v107 案3「オッズの無い試合には、過去試合で学んだ重みを使う」(learning/noOddsWeights.js)----
  //   前の晩の判定(learn:weights:noodds)を1回だけ読む。採用済みのときだけ、オッズの無い試合の予想にその重みを使う。
  //   読めなかった晩は使わない(= いまの重みのまま。オッズのある試合は、どの晩も1ビットも変わらない)。
  let noOddsStateOnce = null, noOddsStateReadFailed = false;
  let noOddsUsedToday = 0, noOddsAltStampedToday = 0, noOddsBlockedToday = 0;
  if (upstashEnabled && !storedWeightsReadError) {
    try {
      const rawNo = await upstashCmd(["GET", noOddsWeights.STATE_KEY]);
      noOddsStateOnce = rawNo ? JSON.parse(rawNo) : null;
    } catch (e) { warn("no_odds_weights_read_failed", e); noOddsStateOnce = null; noOddsStateReadFailed = true; }
  }
  // 候補の重みが、いまの重みと実質同じ晩(学習Bの重みが王者として採用済み)は、分けて扱わない(記録にも残さない)
  const noOddsEnabled = noOddsWeights.optionsOf().enabled
    && !!(noOddsStateOnce && noOddsStateOnce.v === noOddsWeights.VERSION && noOddsStateOnce.weights
      && Object.keys(noOddsWeights.pickLearnable(noOddsStateOnce.weights)).length
      && !noOddsWeights.sameAsMain({ ...EXTENDED_DEFAULT_WEIGHTS, ...storedWeightsOnce }, noOddsStateOnce.weights));
  // ---- v104.1 K「確信ピック」: ランクの境(前夜の学習が保存。無ければ既定)も1回だけ読む ----
  //   読めなかった日は既定の境で刻印する(ランクは見せ方と計測だけで、予想の可否・中身を左右しない)。
  //   自信は「予想カードに出す数字」と同じ計算にするため、表示用の較正マップも用意する。
  let tierModelOnce = null;
  let displayCalibrationMapOnce = null;
  const tiersStampedToday = { S: 0, A: 0, B: 0, skip: 0, none: 0 };
  if (upstashEnabled && !storedWeightsReadError) {
    try {
      const rawTm = await upstashCmd(["GET", confidenceTiers.MODEL_KEY]);
      tierModelOnce = rawTm ? JSON.parse(rawTm) : null;
    } catch (e) { warn("tier_model_read_failed", e); tierModelOnce = null; }
    // 画面は「今夜の学習の最後(⑥)に作り直される較正マップ」で自信を表示する。予想時に刻む自信が
    // 画面の数字と食い違わないよう、⑥と同じ材料(直近30日の実測・当日を含まない)から、ここで先に同じマップを組み立てる。
    // 材料を読み切れなかった日だけ、保存済みのマップ(前夜のもの)で代用する。
    try {
      const trendForMap = await getAccuracyTrend({ upstashEnabled, upstashCmd, upstashGetJSON }, dateKey);
      if (trendForMap && trendForMap.available === true && !trendForMap.partial) {
        const o1 = trendForMap.last30Days && trendForMap.last30Days.markets && trendForMap.last30Days.markets.oneX2;
        displayCalibrationMapOnce = buildCalibrationMap(o1 && o1.ece, runAt.toISOString());
      }
    } catch (e) { warn("display_calibration_map_build_failed", e); displayCalibrationMapOnce = null; }
    if (!displayCalibrationMapOnce) {
      try {
        const rawMap = await upstashCmd(["GET", "learn:calibration:map"]);
        displayCalibrationMapOnce = rawMap ? JSON.parse(rawMap) : null;
      } catch (e) { warn("display_calibration_map_read_failed", e); displayCalibrationMapOnce = null; }
    }
  }
  // ---- v103 D「挑戦者モデル」: 挑戦者の重みもループの前に1回だけ読む ----
  //   読めなかった日・まだ無い日・王者と同じ重みの日は、挑戦者の予想を記録に同居させない(王者の予想は何も変わらない)。
  let challengerWeightsOnce = null;
  if (upstashEnabled && !storedWeightsReadError && challengerMod.optionsFromEnv().enabled) {
    try {
      const rawCh = await upstashCmd(["GET", challengerMod.CHALLENGER_KEY]);
      const parsedCh = rawCh ? (typeof rawCh === "object" ? rawCh : JSON.parse(rawCh)) : null;
      if (parsedCh && challengerMod.metaOf(parsedCh) && isSaneWeights(parsedCh)) {
        const fullCh = { ...EXTENDED_DEFAULT_WEIGHTS, ...parsedCh };
        if (!challengerMod.sameModel(fullCh, { ...EXTENDED_DEFAULT_WEIGHTS, ...storedWeightsOnce })) challengerWeightsOnce = fullCh;
      } else if (parsedCh) {
        warn("challenger_weights_invalid_at_prediction");
      }
    } catch (e) { warn("challenger_weights_read_failed", e); challengerWeightsOnce = null; }
  }
  for (const team of (storedWeightsReadError ? [] : predictionPool)) {
    if (newPredictionsLogged >= OWN_PREDICT_LOG_CAP) { predictionStoppedReason = "cap"; break; }
    // 予算が尽きかけている日は、ここで打ち切って利用者向けの余力を守る
    if (apiBudget && !apiBudget.canAfford(OWN_PREDICT_MIN_BUDGET)) { predictionStoppedReason = "budget"; break; }
    predictionPoolScanned++;
    try {
      const cached = teamFormCache.get(team.nameEn);
      // v80(案8): 全試合拡張の項目はAPIのチームIDと試合を持って来るため、
      // 名前からのID解決も「次の試合」の再検索もしない(リクエスト節約+誤解決防止)。
      // IDを持っている場合はキャッシュより優先する: 表示名が同じ別クラブの
      // キャッシュを取り違えると、主体と相手が入れ替わる事故になるため。
      const teamId = team.apiTeamId || (cached ? cached.teamId : await resolveTeamId(team.nameEn));
      if (!teamId) continue;
      const upcoming = team.presetFixture
        ? { response: [team.presetFixture] }
        : await callApiFootball("/fixtures", { team: teamId, next: 1 });
      const fx = upcoming && upcoming.response && upcoming.response[0];
      if (!fx || !fx.fixture) continue;
      const fixtureId = fx.fixture.id;
      // ---- v97(全体監査): キックオフ後の試合に「予想」を作らない ----
      //   「次の試合」の応答に、すでに始まっている/終わっている試合が混じることがある
      //   (学習中に試合が始まった・提供元の next の解釈)。結果を知り得る時点で作った
      //   予想を「的中」と数えるのは不正直なので、開始時刻を過ぎた試合・NS/TBD 以外の
      //   状態の試合は対象外にする(新しい記録は作らず、理由を痕跡として残す)。
      const koMsForGuard = new Date(fx.fixture.date).getTime();
      const stShortForGuard = fx.fixture.status && fx.fixture.status.short;
      if ((Number.isFinite(koMsForGuard) && koMsForGuard <= nowFn().getTime())
        || (stShortForGuard && stShortForGuard !== "NS" && stShortForGuard !== "TBD")) {
        warn(`predict_skipped_already_started:${team.nameEn}:${fixtureId}:${stShortForGuard || "?"}`);
        continue;
      }
      // 冪等性: 既に記録済みなら重複させない。v97: 「読めなかった」ときは既存の記録を
      //   上書きしないよう、この試合は今回見送る(upstashGetJSON は失敗を null に潰すため)。
      const alreadyRead = await readManyJSON({ upstashCmd, upstashGetJSON }, [`learn:ownpred:${fixtureId}`]);
      if (alreadyRead.readFailed) { warn(`predict_skipped_store_read_failed:${team.nameEn}:${fixtureId}`); continue; }
      if (alreadyRead.values[0]) continue;

      const isHome = fx.teams.home.id === teamId;
      const opponentName = isHome ? fx.teams.away.name : fx.teams.home.name;
      const opponentId = isHome ? fx.teams.away.id : fx.teams.home.id;
      // ---- 2026年8月・第三者監査が発見した重大な欠陥の修正 ----
      //   teamFormCache は上流のループ①(REGISTERED_TEAMS=11クラブ)でしか
      //   埋められない。予測対象をTOP100へ広げた際、それ以外のクラブでは
      //   subjectForm が undefined のまま `.teamId` を参照して TypeError となり、
      //   loop の catch に飲まれていた。つまり
      //   **「TOP100に広げた」はずが、実際には11クラブのままだった**
      //   (しかも失敗するたびに /fixtures を2回ぶん無駄に消費していた)。
      //   相手チームと同じ方法で、対象クラブのフォームもその場で計算する。
      const formOf = async (name, id) => {
        // 検証での指摘: teamFormCache には「このアプリの英語名」と
        // 「API-Football側の表記」の2系統が入るため、表示名がたまたま同じで
        // 中身が別クラブ、という取り違えが起こり得る。IDまで一致した時だけ使う。
        const hit = teamFormCache.get(name);
        if (hit && hit.teamId === id) return hit;
        const data = await callApiFootball("/fixtures", { team: id, last: 10 });
        const list = (data && data.response) || [];
        const form = computeFormScore(list, id);
        const goalRates = computeGoalRateFeatures(list, id);
        const fatigue = computeFatigueFeature(list, runAt.getTime());
        const built = { teamId: id, ...form, ...goalRates, ...fatigue, fixtures: list };
        teamFormCache.set(name, built); // 同じ実行内で同じクラブを二度取りに行かない
        return built;
      };
      // v80(案8): キャッシュはIDまで一致した時だけ使う(formOf内の同名別クラブ
      // ガードと同じ規律を、この直接参照にも適用する)
      const subjectForm = (cached && cached.teamId === teamId) ? cached : await formOf(team.nameEn, teamId);
      const opponentForm = await formOf(opponentName, opponentId);
      if (!subjectForm || !opponentForm) {
        errors.push(`predict_skipped_no_form:${team.nameEn}`);
        continue;
      }
      const homeForm = isHome ? subjectForm : opponentForm;
      const awayForm = isHome ? opponentForm : subjectForm;
      // 第6次監査の修正: `|| 0` だと、実際に得失点差が0だった場合と
      // データが取れなかった場合を区別できず、後者を「0」として記録に残していた。
      // 記録には正直にnullを入れる(v1バックテストは typeof === "number" で
      // 絞り込むため、nullの記録は自動的に対象外になる)。
      const homeFormScore = (homeForm && Number.isFinite(homeForm.currentFormScore)) ? homeForm.currentFormScore : null;
      const awayFormScore = (awayForm && Number.isFinite(awayForm.currentFormScore)) ? awayForm.currentFormScore : null;

      // ---- Prediction Engine v2: 追加特徴量(怪我人・順位・過去対戦)を取得する ----
      // このループはOWN_PREDICT_LOG_CAP(既定20)件/回に絞られているため、ここで
      // 追加のAPI呼び出しが発生してもAPI-Footballの利用上限への影響は限定的。
      const homeTeamId = homeForm.teamId;
      const awayTeamId = awayForm.teamId;
      // ---- v105.1: 順位・得点ランキングを引くリーグは、学習の材料と同じ定義で決める ----
      //   リーグ戦の予想 … 両チームとも、その試合のリーグ(同じ順位表)
      //   カップ戦・大陸の大会 … それぞれのチームの国内リーグ(最後の国内リーグ戦から45日以内のときだけ)
      //   これまでは「直近の1試合の大会」で決めていたため、直近がカップ戦・欧州の大会だったチームは、
      //   別の大会の順位表の勝点を使うか、「分からない」になっていた(learning/leagueRule.js の説明)。
      const fxLeague = (fx && fx.league) || {};
      // v106: 予想する試合と、両チームの直近の試合が言っているシーズンの番号を覚える(④-b の過去試合の取り込みが使う)
      seasonRule.noteSeasonsSeen(seasonsSeenToday, [fx, ...(homeForm.fixtures || []), ...(awayForm.fixtures || [])], runAt.getTime());
      const lgPick = leagueRule.leaguesForMatch({
        matchLeagueId: fxLeague.id, matchRound: fxLeague.round,
        homeFixtures: homeForm.fixtures || [], awayFixtures: awayForm.fixtures || [], refMs: koMsForGuard,
        knownOnly: true, // カップ戦・大陸の大会では、学習している国内リーグのチームだけ(学習の材料と同じ)
      });
      const leagueId = lgPick.home;      // ホームのチームのリーグ(分からなければ null = 順位・得点ランキングは使わない)
      const awayLeagueId = lgPick.away;  // アウェイのチームのリーグ
      {
        // これまでの決め方と食い違った数を数える(開示用。どれくらいの予想で材料が変わるかを本番で測る)
        const legacyHome = leagueRule.legacyFirstLeagueOf(homeForm.fixtures || []) || leagueRule.legacyFirstLeagueOf(awayForm.fixtures || []);
        const legacyAway = leagueRule.legacyFirstLeagueOf(awayForm.fixtures || []) || legacyHome;
        leagueRuleToday.predictions++;
        if (lgPick.matchIsLeague) leagueRuleToday.matchLeague++; else leagueRuleToday.ownLeague++;
        if (leagueId === null) leagueRuleToday.unknownHome++;
        if (awayLeagueId === null) leagueRuleToday.unknownAway++;
        if (Number(legacyHome) !== Number(leagueId) || Number(legacyAway) !== Number(awayLeagueId)) leagueRuleToday.differsFromLegacy++;
      }
      // v105: シーズンはチームごとに数える(予想する試合と同じリーグならその試合のシーズン、違えばチームの直近の試合のシーズン。
      //   決まり(7月で切り替え)より新しい側にだけ動く = 暦年のリーグの 1〜6月に、終わった前のシーズンの怪我人・順位を取りに行かない)
      //   v105.1: シーズンを数えるリーグは、順位を引くリーグ。カップ戦・大陸の大会で順位を「わざと使わない」チーム(国内リーグ戦が45日より前・学習していないリーグ)は、
      //   チームの国内リーグで数える(順位には使わないが、今のシーズンは分かる。null のままだと決まり(7月で切り替え)に戻り、暦年のリーグのクラブの怪我人を前のシーズンで引いてしまう)
      const homeSeason = seasonRule.teamSeasonOf({ fixtures: homeForm.fixtures || [], leagueId: lgPick.homeSeasonLeague, matchLeagueId: fxLeague.id, matchSeason: fxLeague.season, runAt, leagueSeasonOf });
      const awaySeason = seasonRule.teamSeasonOf({ fixtures: awayForm.fixtures || [], leagueId: lgPick.awaySeasonLeague, matchLeagueId: fxLeague.id, matchSeason: fxLeague.season, runAt, leagueSeasonOf });
      const [homeInjuries, awayInjuries, homeStandings, awayStandings, h2h] = await Promise.all([
        fetchInjuryCountFeature(homeTeamId, homeSeason, callApiFootball),
        fetchInjuryCountFeature(awayTeamId, awaySeason, callApiFootball),
        // 第4次監査で発見した欠陥の修正: 両チームの順位を同じリーグIDで引いていたため、
        // アウェイチームがそのリーグの順位表に載っていない場合(別リーグ・カップ戦の
        // 相手など)に points/played が0扱いになり、standingsDiff が
        // 「ホームの勝点/試合 − 0」という誤った大きな差になっていた。
        // オンデマンド分析側(server.js)は既にチームごとにリーグIDを推定しているので、
        // 日次ジョブ側も同じ扱いに揃える。
        fetchStandingsFeature(leagueId, homeSeason, homeTeamId, callApiFootball),
        fetchStandingsFeature(awayLeagueId, awaySeason, awayTeamId, callApiFootball),
        fetchHeadToHeadFeature(homeTeamId, awayTeamId, callApiFootball),
      ]);
      // ---- 2026年8月・優先順位②: Proプラン移行に伴う特徴量の拡張 ----
      // 追加のAPI呼び出しを一切増やさずに使える情報を、まず確実に取り込む。
      //   ・ホーム/アウェイ別の成績 … 既に取得済みのfixtures(直近10試合)から算出
      //   ・出場停止者数           … 既に取得済みの/injuriesのレスポンスから算出
      //     (computeInjuryCountFeatureは以前からsuspendedPlayersを分離していたが、
      //      予測モデルには渡されておらず、負傷者と一緒くたにされていた)
      // 2026年8月・優先順位③: 監督名は①-dで既にMemory Engineへ保存済みなので、
      // それを読み出すだけ(追加のAPI呼び出しは発生しない)。試合後にもう一度
      // 照合することで「監督交代を考慮できなかった」を検出できるようにする。
      const readCoachName = async (teamEn) => {
        if (!teamEn) return null;
        try {
          const c = await memoryStore.getLastConclusion(`team:${teamEn}:coachName`);
          return (c && c.statement) || null;
        } catch (e) { return null; }
      };
      const homeCoachNameAtPrediction = await readCoachName(isHome ? team.nameEn : opponentName);
      const opponentCoachNameAtPrediction = await readCoachName(isHome ? opponentName : team.nameEn);

      // ---- 2026年8月・ご指示③: 共通Feature Engineで特徴量を組み立てる ----
      // オンデマンド分析(server.js)と同じ関数を通すことで、
      // 「片方だけ新特徴量が0」というズレが構造的に起きないようにする。
      const XG_SAMPLE_FIXTURES = Number(process.env.XG_SAMPLE_FIXTURES) || 5;
      const canSpendXg = () => (apiBudget ? apiBudget.canAfford(1) : true);
      const [homeXg, awayXg, homeTop, awayTop] = await Promise.all([
        fetchTeamXgAverage(homeForm.fixtures || [], homeTeamId, callApiFootball, { limit: XG_SAMPLE_FIXTURES, canSpend: canSpendXg }).catch(() => ({ xgNet: null })),
        fetchTeamXgAverage(awayForm.fixtures || [], awayTeamId, callApiFootball, { limit: XG_SAMPLE_FIXTURES, canSpend: canSpendXg }).catch(() => ({ xgNet: null })),
        (async () => {
          const key = `${leagueId}:${homeSeason}:${homeTeamId}`;
          if (teamTopScorerCache.has(key)) return teamTopScorerCache.get(key);
          const r = await fetchTeamTopScorer(leagueId, homeSeason, homeTeamId, callApiFootball).catch((e) => ({ player: null, error: String((e && e.message) || e).slice(0, 80) }));
          teamTopScorerCache.set(key, r); return r;
        })(),
        (async () => {
          // v105.1: 相手チームは、相手のリーグ・シーズンで引く(リーグ戦なら両チームとも同じリーグ。カップ戦・大陸の大会なら、それぞれの国内リーグ)。
          //   v105 までは、両チームとも予想する側のリーグで引いていた(別のリーグの相手は、いつも「該当なし」になっていた)。
          const key = `${awayLeagueId}:${awaySeason}:${awayTeamId}`;
          if (teamTopScorerCache.has(key)) return teamTopScorerCache.get(key);
          const r = await fetchTeamTopScorer(awayLeagueId, awaySeason, awayTeamId, callApiFootball).catch((e) => ({ player: null, error: String((e && e.message) || e).slice(0, 80) }));
          teamTopScorerCache.set(key, r); return r;
        })(),
      ]);
      // v92: xGの試合別統計が取れなかった件数を痕跡として残す(平均の計算は従来どおり=取れた分だけ)
      if (homeXg && homeXg.fetchFailures > 0) warn(`xg_fixture_stats_failed:${fixtureId}:home:${homeXg.fetchFailures}`);
      if (awayXg && awayXg.fetchFailures > 0) warn(`xg_fixture_stats_failed:${fixtureId}:away:${awayXg.fetchFailures}`);
      // ---- 第9次監査(v49)の修正: 重みの読み出しをオッズ取得の「前」へ移動 ----
      // v47でオッズ取得を予測の前へ移した際、重みの読み出し失敗→見送り(continue)の
      // 判定がオッズ取得の後ろに残っていた。そのため、Upstash障害の日は
      // 「見送る予測のためにオッズのAPI予算だけ消費する」無駄があった。
      // 見送り判定を先に行い、無駄なAPI呼び出しをなくす(挙動は他に一切変えない)。
      // ---- 第8次監査の修正: 重みの読み取り失敗を「学習前の初期重み」と区別する ----
      // upstashGetJSONは失敗を握りつぶしてnullを返すため、Upstash一時障害の日に
      // 初期重み(未学習状態)で予測が記録され、learningProofの「必ず反映されます」
      // という説明と食い違っていた。読み取れない日は正直に予測を見送る
      // (/api/match-analysis側の第5次修正と同じ方針)。
      // v97: 重みはループの前で1回だけ読んでいる(storedWeightsOnce)。読めなかった日はループ自体を回さない。
      const storedWeightsRaw = storedWeightsOnce;

      // ---- 精度証明ラウンド⑤ → v47で予測の「前」へ移動: オッズの取得 ----
      // 2026年8月18日・v47「予測モデルの根本強化」: これまでオッズは予測の後に
      // 「記録のためだけ」に取得していた。市場オッズを特徴量(marketEdge)として
      // 予測の入力に使うため、取得を予測の前へ移した(取得内容・件数は同じ)。
      // 取得できなければ正直にnull(架空のオッズは作らない。特徴量は0=影響なし)。
      let matchOdds = null, marketImplied = null, marketEdgePt = null, oddsSource = null;
      let oddsTotals = null; // v107: 同じ応答の中の、総得点(2.5点)・両チーム得点のオッズ(無ければ null。架空の値は作らない)
      try {
        const oddsData = await callApiFootball("/odds", { fixture: fixtureId });
        matchOdds = extractMatchWinnerOdds(oddsData);
        if (matchOdds) marketImplied = impliedProbsPct(matchOdds);
        try {
          oddsTotals = oddsMarkets.extractTotalsOdds(oddsData);
          oddsMarkets.noteResponse(oddsMarketStats, oddsData, oddsTotals);
        } catch (e) { warn(`odds_totals_failed:${fixtureId}`, e); oddsTotals = null; }
      } catch (e) {
        // 2026年8月・第三者監査の指摘: ここだけ例外を完全に捨てていたため、
        //   「この試合にオッズが無い」と「APIが失敗している/プランに含まれない」が
        //   区別できず、ROIの説明が永久に
        //   「オッズつきで答え合わせできた予測がまだありません」のままになる。
        //   他のステージと同じく理由を残す(件数は capList で抑制される)。
        errors.push(`odds_failed:${fixtureId}:${e.code || e.message}`);
      }
      // v57: 複数社コンセンサスが取れた試合は、そちらを市場確率として使う
      // (1社の声→市場の合意。どちらを使ったかは record.oddsSource で必ず開示)
      try {
        const cons = await consensusForFixture(fx);
        if (cons) {
          marketImplied = cons.implied;
          oddsSource = { kind: "consensus", provider: "the-odds-api", nBooks: cons.nBooks };
          oddsApiStats.used++;
        } else if (marketImplied) {
          oddsSource = { kind: "single", provider: "api-football" };
        }
      } catch (e) {
        errors.push(`oddsapi_failed:${fixtureId}:${String((e && e.message) || e).slice(0, 40)}`);
        if (marketImplied) oddsSource = { kind: "single", provider: "api-football" };
      }

      // v50: 地力レーティング由来の期待得点(両チームのレーティングがあるときだけ)
      // v87①: 実際の試合はリーグが分かるので、リーグ別ホームアドバンテージが
      // 学習・採用されている日はそのリーグの値が使われる(無ければ従来の全体値)
      const fxLeagueId = (fx.league && Number.isFinite(Number(fx.league.id))) ? Number(fx.league.id) : null;
      const ratingEg = expGoalsFromRatings(teamRatingsData, homeTeamId, awayTeamId, fxLeagueId);
      // v55: teamId→名前の採集(レーティング表示用)
      if (Number.isFinite(homeTeamId) && fx.teams && fx.teams.home && fx.teams.home.name) teamNamesCollected.set(homeTeamId, fx.teams.home.name);
      if (Number.isFinite(awayTeamId) && fx.teams && fx.teams.away && fx.teams.away.name) teamNamesCollected.set(awayTeamId, fx.teams.away.name);
      // v57: クラブElo(両チームぶん引けたときだけ特徴量になる。片方でも無ければ0)
      const homeClubElo = eloOfName(fx.teams && fx.teams.home && fx.teams.home.name);
      const awayClubElo = eloOfName(fx.teams && fx.teams.away && fx.teams.away.name);
      if (Number.isFinite(homeClubElo) && Number.isFinite(awayClubElo)) clubEloUsedToday++;
      // v98: 主力選手の平均評価点(選手索引の実測。信頼できる母数が無ければ null=特徴量0)
      //   外部APIは呼ばない(プロセス内の索引を引くだけ)。
      let homeSquadRating = null, awaySquadRating = null;
      if (typeof deps.squadRatingOf === "function") {
        try {
          [homeSquadRating, awaySquadRating] = await Promise.all([
            deps.squadRatingOf(homeTeamId, fx.teams && fx.teams.home && fx.teams.home.name),
            deps.squadRatingOf(awayTeamId, fx.teams && fx.teams.away && fx.teams.away.name),
          ]);
        } catch (e) { homeSquadRating = null; awaySquadRating = null; }
        if (Number.isFinite(homeSquadRating) && Number.isFinite(awaySquadRating)) squadRatingUsedToday++;
      }
      // ---- v105 L/E: 予想スタメンと、先発11人の評価点(選手索引の今季の平均評価点) ----
      //   直近の先発(保存してあるもの・無ければ直近の試合を1回取り寄せる)から、欠場の選手を外して作る。
      //   先発11人の評価点は特徴量 xiRatingDiff(重みは既定 0。自社の記録で学び、関門を通ったときだけ効く)。
      let lineupPred = { home: null, away: null }, playersH = null, playersA = null;
      const xiRatingsNow = { home: null, away: null };
      try {
        if (typeof deps.playersOfTeam === "function") {
          [playersH, playersA] = await Promise.all([
            deps.playersOfTeam(homeTeamId, fx.teams && fx.teams.home && fx.teams.home.name),
            deps.playersOfTeam(awayTeamId, fx.teams && fx.teams.away && fx.teams.away.name),
          ]);
        }
        const luH = await ensureLatestLineup(homeTeamId, homeForm.fixtures || []);
        const luA = await ensureLatestLineup(awayTeamId, awayForm.fixtures || []);
        // 欠場: 怪我人の特徴量と同じ問い合わせ(実行中の記憶から読むので、追加の取得はない)。取れなければ「分からない」
        const injOf = async (tid, seasonOfTeam) => {
          try { const d = await callApiFootball("/injuries", { team: tid, season: seasonOfTeam }); return (d && Array.isArray(d.response)) ? d.response : null; }
          catch (e) { warn(`v105_injuries_failed:${tid}`, e); return null; }
        };
        const [injH, injA] = await Promise.all([injOf(homeTeamId, homeSeason), injOf(awayTeamId, awaySeason)]);
        const unknownUn = { out: new Set(), doubtful: new Set(), basis: "unknown" };
        const predOf = (lu, inj, players) => predictedLineupMod.predictXI({
          lineups: lu, players, kickoffMs: koMsForGuard, leagueId: fxLeagueId,
          unavailable: inj ? predictedLineupMod.unavailableOf(inj, fixtureId, koMsForGuard) : unknownUn,
        });
        lineupPred = { home: predOf(luH, injH, playersH), away: predOf(luA, injA, playersA) };
        if (lineupPred.home && Array.isArray(playersH)) xiRatingsNow.home = predictedLineupMod.xiRatingOf(lineupPred.home.xi, predictedLineupMod.ratingMapOf(playersH));
        if (lineupPred.away && Array.isArray(playersA)) xiRatingsNow.away = predictedLineupMod.xiRatingOf(lineupPred.away.xi, predictedLineupMod.ratingMapOf(playersA));
        if (lineupPred.home && lineupPred.away) v105LineupToday.lineupBoth++; else if (lineupPred.home || lineupPred.away) v105LineupToday.lineupOne++;
        if (Number.isFinite(xiRatingsNow.home) && Number.isFinite(xiRatingsNow.away)) v105LineupToday.xiRatingBoth++;
      } catch (e) { warn(`v105_lineup_failed:${fixtureId}`, e); lineupPred = { home: null, away: null }; }
      // ---- v105 G/F: 自前Elo・試合の事情(学習の材料と同じ定義・同じ関数) ----
      //   表・目次が無い日(v105 の最初の過去試合の作り直しの前・読めなかった日)は null = 特徴量 0(予想は変わらない)。
      //   終盤の争いは、その試合のリーグ・シーズンの順位表(/standings。1回の実行の中では同じ応答を使い回す)から数える。
      let v105Ctx = { home: {}, away: {} };
      try {
        const v105 = await loadV105Once();
        const fxSeason = (fx.league && Number.isFinite(Number(fx.league.season))) ? Number(fx.league.season) : null;
        let stakesStandings = null;
        if (v105.meta && fxLeagueId !== null && fxSeason !== null && contextFeatures.STAKES_LEAGUE_IDS.includes(fxLeagueId)) {
          try {
            const sd = await callApiFootball("/standings", { league: fxLeagueId, season: fxSeason });
            stakesStandings = (sd && sd.response) || null;
          } catch (e) { warn(`v105_standings_failed:${fixtureId}`, e); stakesStandings = null; }
        }
        v105Ctx = contextFeatures.liveMatchContext({
          homeId: homeTeamId, awayId: awayTeamId, kickoffMs: koMsForGuard, leagueId: fxLeagueId, season: fxSeason,
          homeFixtures: homeForm.fixtures || [], awayFixtures: awayForm.fixtures || [], standingsResponse: stakesStandings,
          meta: v105.meta, eloTable: v105.elo, eloForPrediction: ownEloMod.eloForPrediction,
        });
      } catch (e) { warn(`v105_context_failed:${fixtureId}`, e); v105Ctx = { home: {}, away: {} }; }
      {
        const h = v105Ctx.home || {}, a = v105Ctx.away || {};
        v105UsedToday.predictions++;
        if (Number.isFinite(h.ownElo) && Number.isFinite(a.ownElo)) v105UsedToday.ownElo++;
        if (Number.isFinite(h.restDays) && Number.isFinite(a.restDays)) v105UsedToday.rest++;
        if (h.euroLoad === 1 || a.euroLoad === 1) v105UsedToday.euroLoad++;
        if ((h.stakes === 0 || h.stakes === 1) && (a.stakes === 0 || a.stakes === 1)) v105UsedToday.stakes++;
        if (h.derby === 1 && a.derby === 1) v105UsedToday.derby++;
      }
      // v105 F: 監督交代の直後(就任60日以内)。両チームとも分かるときだけ特徴量になる(片方だけなら差 0)
      let mgrH = null, mgrA = null;
      try { [mgrH, mgrA] = [await managerNewOf(homeTeamId, koMsForGuard), await managerNewOf(awayTeamId, koMsForGuard)]; }
      catch (e) { warn(`v105_manager_failed:${fixtureId}`, e); mgrH = null; mgrA = null; }
      if (mgrH === null || mgrA === null) { mgrH = null; mgrA = null; }
      const built = buildMatchFeatures(
        { teamId: homeTeamId, form: homeForm, injuries: homeInjuries, standings: homeStandings, xg: homeXg, topScorer: homeTop, ratingExpGoals: ratingEg ? ratingEg.home : null, clubElo: homeClubElo, squadRating: homeSquadRating, ...v105Ctx.home, xiRating: xiRatingsNow.home, managerNew: mgrH },
        { teamId: awayTeamId, form: awayForm, injuries: awayInjuries, standings: awayStandings, xg: awayXg, topScorer: awayTop, ratingExpGoals: ratingEg ? ratingEg.away : null, clubElo: awayClubElo, squadRating: awaySquadRating, ...v105Ctx.away, xiRating: xiRatingsNow.away, managerNew: mgrA },
        h2h,
        marketImplied, // v47: 市場オッズを特徴量 marketEdge として渡す(無ければ0)
        // v105.1: カップ戦・大陸の大会で、定義上「順位・得点ランキングを使わない」チーム(国内リーグ戦が45日より前・学習していないリーグ)がいる試合は、
        //   その2つを「データ不足」に数えない(取りに行っても埋まらない)
        { notApplicable: (leagueRule.isByDesignUnknown(lgPick.homeBasis) || leagueRule.isByDesignUnknown(lgPick.awayBasis)) ? ["standingsDiff", "topScorerDiff"] : [] }
      );
      const homeCtx = built.homeCtx;
      const awayCtx = built.awayCtx;
      const features = built.features;


      // v103 ★5: 重みにリーグ群別の引き分けの調整(表)が入っていれば、この試合の大会の群の ρ・引き分け帯を効かせる。
      //   記録(weightsSnapshot)には効かせた値を残し、表そのものは残さない(記録を太らせない)。
      //   表が無い・表に無い大会では、従来とまったく同じ重み(同じ記録)になる。
      // v107 案3: オッズの無い試合で、前の晩の判定が「過去試合で学んだ重みを使う」のときだけ、その値を重ねる(それ以外は、これまでと同じ式)。
      //   使わない場合も、候補の重みがあれば「もう一方の予想」として記録に残す(下)。あとで、これから起きた試合だけで比べるため。
      const mainFullForMatch = { ...EXTENDED_DEFAULT_WEIGHTS, ...storedWeightsRaw }; // 過去バージョンの重みにも新しいキーを補完
      const noOddsCandidate = (noOddsEnabled && !marketImplied) ? noOddsWeights.weightsWith(mainFullForMatch, noOddsStateOnce.weights) : null;
      //   リーグごとの安全弁: 前の晩の判定で「このリーグでは候補のほうが悪い」と出ているリーグでは使わない(いまの重みのまま。候補は「もう一方」として残す)。
      const noOddsAdoptedHere = !!noOddsCandidate && noOddsWeights.isUsableState(noOddsStateOnce) && isSaneWeights(noOddsCandidate);
      const noOddsBlockedHere = noOddsAdoptedHere && noOddsWeights.isBlockedLeague(noOddsStateOnce, fxLeagueId);
      const useNoOddsWeights = noOddsAdoptedHere && !noOddsBlockedHere;
      const weights = stripWeightsExtras(effectiveWeightsFor(useNoOddsWeights ? noOddsCandidate : mainFullForMatch, fxLeagueId));
      // 2026年8月・ご指示①③④の証明: 「昨日の学習が今日の予測に反映された」を
      // ログで示せるよう、今日の予測が実際に使った重みのversion/更新時刻を記録する。
      // 重みは予測のたびにストレージから読み直すため、昨日更新された重みは
      // 今日の最初の予測から必ず使われる(古い重みを使い続ける経路は存在しない)。
      weightsMetaUsedToday = { version: weights.version ?? 0, updatedAt: weights.updatedAt || null };
      const modelOut = predictOutcomeV2(features, weights);
      const homeLambda = modelOut.homeLambda, awayLambda = modelOut.awayLambda;
      // ---- v50「市場ブレンド」: 学習済みの比率wで、最終確率=(1−w)×自前+w×市場 ----
      //   ・w=0(既定)またはオッズ無しのときは従来の判定と1ビットも変わらない
      //   ・ブレンドで判定した場合は record.blendUsed に内訳を残し、画面で開示する
      let predictedWinner = modelOut.predictedWinner;
      let blendUsed = null;
      // ---- v97(全体監査): 判定に実際に使った「最終確率」を記録に残す(finalProbs) ----
      //   採点(Brier/LogLoss/較正)と画面の勝率表示は、以後この値を使う(無い旧記録は λ から)。
      //   混合が無い日は自前モデル(Dixon-Coles・学習済みρ)の確率そのもの。
      const rhoForProbs = Number.isFinite(weights.rho) ? weights.rho : 0;
      let finalProbs = (() => {
        const p = computeMatchProbabilitiesRaw(homeLambda, awayLambda, undefined, rhoForProbs);
        return p ? { homeWin: p.homeWin, draw: p.draw, awayWin: p.awayWin, source: "model" } : null;
      })();
      const blendW = Number.isFinite(weights.marketBlend) ? weights.marketBlend : 0;
      if (blendW > 0 && marketImplied) {
        const blended = applyMarketBlend(homeLambda, awayLambda,
          Number.isFinite(weights.rho) ? weights.rho : 0, marketImplied, blendW);
        if (blended.blendUsed) {
          predictedWinner = blended.predictedWinner;
          blendUsed = blended.blendUsed;
          if (blended.probs) finalProbs = { homeWin: blended.probs.home, draw: blended.probs.draw, awayWin: blended.probs.away, source: "market_blend" };
        }
      }

      // ---- v79(2026年9月1日・利用者の承認 案6): 「2つ目の意見」= API-Football予想 ----
      //   同じ試合へのAPI-Football側の予想確率を取得して記録する(1試合+1リクエスト・
      //   1日の予測数ぶんだけ。Proプラン予算内)。取得できない日は正直に「無し」。
      //   学習した混合比 w(weights.apifbBlend)が0の間は、記録されるだけで判定には
      //   1ビットも影響しない(市場ブレンドと同じ門番方式。v79導入後に記録が貯まり、
      //   検証で改善が実測できたときだけ毎晩の学習が w を採用する)。
      let apifbImplied = null;
      try {
        const pd = await callApiFootball("/predictions", { fixture: fixtureId }, { jobCall: true });
        const pct = pd && Array.isArray(pd.response) && pd.response[0]
          && pd.response[0].predictions && pd.response[0].predictions.percent;
        if (pct) {
          const h = parseInt(pct.home, 10), d = parseInt(pct.draw, 10), a2 = parseInt(pct.away, 10);
          if (Number.isFinite(h) && Number.isFinite(d) && Number.isFinite(a2)) {
            apifbImplied = { homePct: h, drawPct: d, awayPct: a2 };
          }
        }
      } catch (e) { warn(`apifb_prediction_fetch_failed:${fixtureId}`, e); } // 取得失敗は「無し」として続行(架空の値を作らない。v92: 痕跡は残す)
      let apifbBlendUsed = null;
      const apifbW = Number.isFinite(weights.apifbBlend) ? weights.apifbBlend : 0;
      if (apifbW > 0 && apifbImplied) {
        const b2 = applySecondOpinionBlend({
          homeLambda, awayLambda, rho: Number.isFinite(weights.rho) ? weights.rho : 0,
          marketImplied, marketW: blendUsed ? blendW : 0,
          apifbImplied, w: apifbW,
        });
        if (b2.apifbBlendUsed) {
          predictedWinner = b2.predictedWinner;
          apifbBlendUsed = b2.apifbBlendUsed;
          if (b2.probs) finalProbs = { homeWin: b2.probs.home, draw: b2.probs.draw, awayWin: b2.probs.away, source: "second_opinion_blend" };
        }
      }
      if (finalProbs) {
        const r4 = (v) => Math.round(v * 10000) / 10000;
        finalProbs = { homeWin: r4(finalProbs.homeWin), draw: r4(finalProbs.draw), awayWin: r4(finalProbs.awayWin), source: finalProbs.source };
      }
      // ---- v101 ★4「確率の鋭さ(較正)」: 最終確率に温度 T を適用する(採用済みのレジームだけ) ----
      //   p^(1/T) は単調変換なので最大確率の勝敗は変わらない(predictedWinner はそのまま=的中率は不変)。
      //   生の確率(rawFinalProbs)と T を併記し、数字のすり替えにならないようにする。
      //   較正モデルは前夜の学習が検証(関門)を通したときだけ採用されている(probCalibration.js)。
      let rawFinalProbs = null;
      let probCalibrationUsed = null;
      // v107 案3: 過去試合で学んだ重みで出した予想には掛けない(オッズ無しの試合用の温度は、いまの重みの確率で学んだもの)
      if (finalProbs && calibrationModelOnce && !useNoOddsWeights) {
        const regime = probCalibration.regimeOf({ marketImplied });
        const ap = probCalibration.applyCalibration({ home: finalProbs.homeWin, draw: finalProbs.draw, away: finalProbs.awayWin }, calibrationModelOnce, regime);
        if (ap.applied) {
          const r4 = (v) => Math.round(v * 10000) / 10000;
          rawFinalProbs = { ...finalProbs };
          finalProbs = { homeWin: r4(ap.probs.home), draw: r4(ap.probs.draw), awayWin: r4(ap.probs.away), source: finalProbs.source };
          probCalibrationUsed = { applied: true, regime, T: ap.T, fittedAt: calibrationModelOnce.fittedAt || null };
          calibrationAppliedToday++;
        }
      }
      const importance = computeFactorImportance(features, weights);
      const topFactor = importance.find((i) => i.stars > 0);

      // Hypothesis Engine: 「なぜこの予測なのか」を、実際に計算した特徴量の
      // 差から言語化しておく(予測ロジックそのものから導けるので、でっち上げではない)。
      // 試合終了後、この仮説が実際に当たっていたかどうかを検証する(上の②参照)。
      const favoredSide = predictedWinner === "home" ? (isHome ? team.nameJa : `${team.nameJa}の対戦相手`)
        : predictedWinner === "away" ? (isHome ? `${team.nameJa}の対戦相手` : team.nameJa)
        : null;
      // 第10次監査(v52)の修正: 市場ブレンドが勝敗判定を変えた予測なのに、仮説文が
      // 「特徴量の差から導いた」とだけ主張すると、判断根拠の説明として不正直になる。
      // ブレンド使用時はその旨を仮説文にも明記する。
      const blendNoteForHypothesis = blendUsed ? `(市場オッズ${blendUsed.marketPct}%+AI${blendUsed.aiPct}%の合成判定を含む)` : "";
      const stateHypothesis = favoredSide
        ? `${team.nameJa}(直近フォームスコア${(cached && cached.currentFormScore) ?? "不明"})と対戦相手の差(最も影響した要素: ${topFactor ? topFactor.labelJa : "フォーム"})から、${favoredSide}が優位という仮説${blendNoteForHypothesis}`
        : `${team.nameJa}と対戦相手は拮抗しており、互角(引き分けに近い)という仮説${blendNoteForHypothesis}`;

      // ---- 精度証明ラウンド⑤: 市場との差(エッジ)の記録 ----
      // オッズ自体は予測の前に取得済み(上)。ここでは「自前モデルの確率」と
      // 「市場の含意確率」の差だけを計算する(予測結果が必要なため予測の後)。
      if (marketImplied) {
        const probsForEdge = computeMarketProbs(homeLambda, awayLambda);
        if (probsForEdge) {
          const ourPct = predictedWinner === "home" ? probsForEdge.homeWin * 100 : predictedWinner === "away" ? probsForEdge.awayWin * 100 : probsForEdge.draw * 100;
          const mktPct = predictedWinner === "home" ? marketImplied.homePct : predictedWinner === "away" ? marketImplied.awayPct : marketImplied.drawPct;
          marketEdgePt = Math.round((ourPct - mktPct) * 10) / 10;
        }
      }

      // ---- 精度証明ラウンド①: 「似た試合」の検索(答え合わせ済みの実結果から) ----
      // 特徴量の距離で似た過去試合を探し、予測記録に添える(でっち上げ無しの実測)。
      let similarPast = [];
      try {
        const recentForSimilarity = await loadRecentRecordsOnce();
        similarPast = findSimilarResolvedMatches(features, recentForSimilarity, 3);
      } catch (e) { warn(`similar_search_failed:${fixtureId}`, e); } // 似た試合が無くても予測自体は記録する(v92: 痕跡は残す)

      // ---- v104 J: 試合内容の予測(λ版と、公開中の勝敗確率と整合する版の両方を保存して採点する) ----
      //   表示元・較正は前夜の学習が保存した learn:content:model に従う(無ければ λ版・較正なし)。
      //   v107: 総得点の見込みを合わせた分布(lvl)・市場の総得点から逆算した分布(mkt)も作る。表示に使うのは、今夜の判定が通ったときだけ。
      let contentBuilt = null;
      try {
        contentBuilt = matchContent.buildMatchContent({
          homeLambda, awayLambda, finalProbs, rho: Number.isFinite(weights.rho) ? weights.rho : 0, model: contentModelToday,
          goals: goalsModelOnce, features, supplied: built.supplied, leagueId: fxLeagueId, marketTotals: oddsTotals, predictedWinner,
        });
        if (contentBuilt) {
          contentBuiltToday++;
          if (contentBuilt.disp === "level") levelBuiltToday++; else if (contentBuilt.disp === "market") marketBuiltToday++;
        }
      } catch (e) { warn(`content_build_failed:${fixtureId}`, e); contentBuilt = null; }

      const record = {
        fixtureId, homeTeamEn: isHome ? team.nameEn : opponentName, awayTeamEn: isHome ? opponentName : team.nameEn,
        // 自己改善ループ①: リーグ別の精度診断のためにリーグ名も記録する
        league: (fx.league && fx.league.name) ? fx.league.name : null,
        // v57: 直前ウォッチがコンセンサスオッズをリーグ単位で引くためのID
        leagueId: (fx.league && Number.isFinite(Number(fx.league.id))) ? Number(fx.league.id) : null,
        // v101: 国名(同名大会=イタリアとブラジルの「Serie A」等をリーグ別の集計で区別するため)
        leagueCountry: (fx.league && fx.league.country) ? String(fx.league.country).slice(0, 40) : null,
        homeFormScore, awayFormScore, predictedWinner, // v1互換フィールド(既存のバックテスト・テストとの互換性のため維持)
        homeLambda, awayLambda, features, weightsSnapshot: weights, factorImportance: importance,
        // v97: 判定に実際に使った最終確率(採点・表示・較正はこれを優先する。source=model/market_blend/second_opinion_blend)
        //   v101: 較正(温度)を適用した日は較正後の値。生の値は rawFinalProbs に残す。
        finalProbs,
        ...(rawFinalProbs ? { rawFinalProbs, probCalibration: probCalibrationUsed } : {}),
        // ---- v98: 予想時に「どのデータが使えて、どれが欠けていたか」を記録する ----
        //   missingFeatures は外れ理由(data_missing)・翌日の優先取得・画面の「未取得」表示に使う。
        //   teamId は欠けたデータのチームを翌日の収集で特定するため(名前の推測を避ける)。
        homeTeamId: Number.isFinite(homeTeamId) ? homeTeamId : null,
        awayTeamId: Number.isFinite(awayTeamId) ? awayTeamId : null,
        supplied: built.supplied,
        missingFeatures: built.missingFeatures,
        // v105.1: 「取得の失敗ではない」と分かっている特徴量(得点ランキングに該当の選手がいない など)。missingFeatures には入れない
        notApplicable: built.notApplicable || [],
        squadRatings: { home: Number.isFinite(homeSquadRating) ? homeSquadRating : null, away: Number.isFinite(awaySquadRating) ? awaySquadRating : null },
        // v105.1: 順位・得点ランキングを引いたリーグと、その決め方(v=2: 学習の材料と同じ定義。これが無い記録は「直近の1試合の大会」で決めていた)
        leagueBasis: { v: leagueRule.LEAGUE_RULE_VERSION, home: leagueId, away: awayLeagueId, matchIsLeague: lgPick.matchIsLeague, homeBasis: lgPick.homeBasis, awayBasis: lgPick.awayBasis },
        // v105: 予想に使った自前Elo・試合の事情(値そのもの。特徴量は features の差。どれも無ければ記録しない)
        ...(() => {
          const pick = (c, mgr) => ({ ownElo: c.ownElo ?? null, restDays: c.restDays ?? null, euroLoad: c.euroLoad ?? null, stakes: c.stakes ?? null, managerNew: mgr });
          const h = pick(v105Ctx.home || {}, mgrH), a = pick(v105Ctx.away || {}, mgrA);
          const derby = (v105Ctx.home && v105Ctx.home.derby === 1) ? 1 : ((v105Ctx.home && v105Ctx.home.derby === 0) ? 0 : null);
          const any = [...Object.values(h), ...Object.values(a), derby].some((v) => v !== null);
          return any ? { matchContext: { home: h, away: a, derby } } : {};
        })(),
        // v105 L/E: 予想スタメン(各チーム。作れなかった側は null)と、先発11人の評価点
        ...((lineupPred.home || lineupPred.away) ? { predictedLineup: {
          home: predictedLineupMod.compactPrediction(lineupPred.home), away: predictedLineupMod.compactPrediction(lineupPred.away),
        } } : {}),
        ...((Number.isFinite(xiRatingsNow.home) || Number.isFinite(xiRatingsNow.away)) ? { xiRatings: { home: xiRatingsNow.home, away: xiRatingsNow.away } } : {}),
        // v63: 期待得点が現実的な範囲(0.2〜4.0)の外へ出たか。出た試合は
        //   モデルが表現できる範囲の外なので、画面で正直に断る材料として残す。
        lambdaClamped: modelOut.lambdaClamped === true,
        kickoff: fx.fixture.date, loggedAt: runAt.toISOString(),
        resolved: false, actualWinner: null, correct: null, resolvedAt: null,
        originTeamEn: team.nameEn, stateHypothesis,
        // 精度証明ラウンド: オッズ(市場比較・ROI用)と「似た試合」(RAG強化)
        odds: matchOdds, marketImplied, marketEdgePt,
        ...(oddsTotals ? { oddsTotals } : {}), // v107: 総得点(2.5点)・両チーム得点のオッズ(中央値)と、胴元の取り分を除いた確率
        // v79(案6): 2つ目の意見(API-Football予想)の実測値と、混合したかの開示
        apifbImplied, apifbBlendUsed,
        oddsSource, // v57: 市場確率の出典(consensus=複数社平均 / single=API-Football 1社)
        blendUsed, // v50: 市場ブレンドで判定した場合の内訳(nullなら純自前モデル)
        similarPast: similarPast.length ? similarPast : null,
        similarPastJa: summarizeSimilarMatchesJa(similarPast),
        // 2026年8月・ご指示⑨: 最終スコア予想(ポアソン分布の最頻値)も記録し、
        // 試合後にスコア一致まで採点できるようにする。
        // 2026年8月18日: 全体の最頻値だと「ホーム勝利(予想スコア1-1)」という
        // 自己矛盾が起こる(本番の反省画面で実際に発生)。予想した勝敗と
        // 整合するスコアの中での最頻値(条件付き最頻値)を保存する。
        // v107: 試合内容の表示が「総得点の見込みを合わせた分布」(または市場の総得点から逆算した分布)のときは、
        //   予想スコアも、その分布の中で予想した勝敗と合うスコアの最頻値にする(content.psl)。それ以外は、これまでどおり。
        predictedScoreline: (contentBuilt && contentBuilt.psl) || mostLikelyScoreline(homeLambda, awayLambda, 6, undefined, predictedWinner),
        // v104 J / v107: 試合内容の予測(上で作ったもの)
        content: contentBuilt,
        // 2026年8月18日: 公式戦かどうかを保存時に判定する(親善・2軍は参考扱い。
        // 予想は出し続けるが、的中率の主集計から分ける)。
        ...(() => {
          const cls = classifyFixtureOfficial(
            (fx.league && fx.league.name) || null,
            isHome ? team.nameEn : opponentName,
            isHome ? opponentName : team.nameEn
          );
          return { official: cls.official, officialReasonJa: cls.reasonJa };
        })(),
        // ---- v62: この大会をAIが学習しているかを保存する ----
        //   学習データは欧州12大会のみ。それ以外(ハンガリーNB I・MLS等)の予想も
        //   出し続けるが、実力を測る的中率とは分けて集計する(親善試合と同じ考え方)。
        ...(() => {
          const cls = learnedComp.classifyLearnedCompetition(
            fx.league && fx.league.id, (fx.league && fx.league.name) || null
          );
          return { learnedCompetition: cls.learned, learnedReasonJa: cls.reasonJa };
        })(),
        // ご指示③④の証明: この予測がどのversionの重みで行われたか。
        weightsVersion: weights.version ?? 0,
        // ご指示⑤: この予測に使ったデータの信頼度(出所×鮮度)。
        // 第8次監査の修正: 取得できなかったデータを「信頼度0.95で使った」と
        // 記録しないよう、両側の実値が取れている特徴量だけを計上する。
        featureTrust: buildFeatureTrust([
          ...((homeCtx.formScore ?? null) !== null && (awayCtx.formScore ?? null) !== null
            ? [{ key: "form", source: "derived", kind: "form", computedAt: runAt.toISOString() }] : []),
          ...((homeCtx.injuryCount ?? null) !== null && (awayCtx.injuryCount ?? null) !== null
            ? [{ key: "injuries", source: "api-football", kind: "injuries", computedAt: runAt.toISOString() }] : []),
          ...((homeCtx.pointsPerGame ?? null) !== null && (awayCtx.pointsPerGame ?? null) !== null
            ? [{ key: "standings", source: "api-football", kind: "standings", computedAt: runAt.toISOString() }] : []),
          ...(homeXg && homeXg.xgNet !== null && awayXg && awayXg.xgNet !== null
            ? [{ key: "xg", source: "api-football", kind: "xg", computedAt: runAt.toISOString() }] : []),
          // v47: 市場オッズも「実際に使えた場合だけ」信頼度に計上する(取得失敗時は載せない)
          ...(marketImplied
            ? [{ key: "odds", source: (oddsSource && oddsSource.provider) || "api-football", kind: "odds", computedAt: runAt.toISOString() }] : []),
        ], runAt.getTime()),
        // 2026年8月・優先順位③: モデルの外側にある原因(監督交代・スタメン変更等)を
        // 試合後に特定できるよう、予測時点の文脈を保存しておく。
        // ここでは追加のAPI呼び出しを増やさず、既に取得済みの情報だけを記録する
        // (フォーメーション・スタメンは解決時に/fixtures/lineupsで照合する)。
        predictionContext: {
          homeCoachName: (isHome ? homeCoachNameAtPrediction : opponentCoachNameAtPrediction) || null,
          awayCoachName: (isHome ? opponentCoachNameAtPrediction : homeCoachNameAtPrediction) || null,
          homeFormation: null, awayFormation: null,
          homeLineupNames: null, awayLineupNames: null,
          capturedAt: runAt.toISOString(),
        },
      };
      // ---- v103 D「挑戦者モデル」: 同じ試合を挑戦者の重みでも計算して、記録に同居させる(画面には出さない) ----
      //   ① 同じ手順の関数で王者も計算し直し、上で記録した勝敗・確率(較正の前)と食い違わないことを確かめる
      //      (食い違えば、挑戦者との比較が「同じ手順どうし」でなくなる。件数を記録に残す)
      //   ② 挑戦者の重みがあり、王者と中身が違う日だけ、挑戦者の勝敗・確率を残す(保存先のコマンドは増えない)
      try {
        const pipeCtx = { marketImplied, apifbImplied, leagueId: fxLeagueId };
        const selfCheck = challengerMod.computePipeline(features, weights, pipeCtx);
        const champRawProbs = rawFinalProbs || finalProbs;
        challengerPipelineChecked++;
        const samePipe = selfCheck.predictedWinner === predictedWinner && !!champRawProbs && !!selfCheck.probs
          && selfCheck.probs.homeWin === champRawProbs.homeWin && selfCheck.probs.draw === champRawProbs.draw && selfCheck.probs.awayWin === champRawProbs.awayWin;
        if (!samePipe) { challengerPipelineMismatch++; warn(`challenger_pipeline_mismatch:${fixtureId}`); }
        // v107 案3: 過去試合で学んだ重みで出した予想には、挑戦者を同居させない(王者が交代しても、その試合の予想は変わらないので、交代の判定に入れない)
        if (challengerWeightsOnce && !useNoOddsWeights) {
          const chEntry = challengerMod.entryFor(features, challengerWeightsOnce, pipeCtx);
          if (chEntry) { record.challenger = chEntry; challengerStampedToday++; }
        }
      } catch (e) { warn(`challenger_entry_failed:${fixtureId}`, e); }
      // ---- v107 案3: オッズの無い試合には、「使わなかったほう」の予想も記録に残す(画面には出さない) ----
      //   used = 過去試合で学んだ重みで予想を立てたか。alt = もう一方(used のときは、いまの重み + 較正 = これまで公開していた形。
      //   そうでないときは、過去試合で学んだ重み)。答え合わせのあと、これから起きた試合だけで2つを比べる(noOddsWeights.forwardStats)。
      if (useNoOddsWeights) { record.noOdds = { used: true }; noOddsUsedToday++; }
      if (noOddsBlockedHere) noOddsBlockedToday++;
      if (noOddsCandidate) {
        try {
          const altCtx = { apifbImplied, leagueId: fxLeagueId };
          const alt = useNoOddsWeights
            ? noOddsWeights.altEntry(features, mainFullForMatch, altCtx, calibrationModelOnce)
            : noOddsWeights.altEntry(features, noOddsCandidate, altCtx, null);
          if (alt) { record.noOdds = { used: useNoOddsWeights, alt }; noOddsAltStampedToday++; }
        } catch (e) { warn(`no_odds_alt_failed:${fixtureId}`, e); }
      }
      // ---- v104.1 K「確信ピック」: 予想を立てた時点の自信ランクを記録に刻む(後出しで変えない) ----
      //   自信=予想カードに出す数字(予想した勝敗の最終確率を、実測で補正した値)。公式戦かつ学習済みの大会だけが対象。
      //   対象外・確率なしのときは rank:null と理由を残す(ランクを付けなかったことも記録)。
      try {
        record.tier = confidenceTiers.stampFor(record, tierModelOnce, displayCalibrationMapOnce);
      } catch (e) { warn(`tier_stamp_failed:${fixtureId}`, e); record.tier = null; }
      // ---- v105 N: 得点しそうな選手・先制点・前半/後半(公開している予想と同じ期待得点から) ----
      //   期待得点は、画面の「試合内容の見立て」と同じもの(公開中の勝敗確率と整合する版を出している日はそちら)。
      //   v107: 総得点の見込みを合わせた分布(または市場の総得点から逆算した分布)を出している試合では、その分布の期待得点。
      try {
        const cont = record.content;
        const useLeveled = matchContent.isLeveled(cont);
        const useFin = !useLeveled && !!(cont && cont.disp === "final" && cont.fin && cont.fin.ok && Number.isFinite(cont.fin.lh) && Number.isFinite(cont.fin.la));
        const v105s = await loadV105Once();
        const sv = scorerModel.buildScorerView({
          lh: useLeveled ? cont.sp.lh : (useFin ? cont.fin.lh : homeLambda), la: useLeveled ? cont.sp.la : (useFin ? cont.fin.la : awayLambda),
          src: useLeveled ? cont.disp : (useFin ? "final" : "lambda"),
          homeXi: lineupPred.home ? lineupPred.home.xi : null, awayXi: lineupPred.away ? lineupPred.away.xi : null,
          homePlayers: playersH, awayPlayers: playersA, posRates: await positionRatesOnce(),
          halftimeShare: contextFeatures.halftimeShareFor(v105s.meta, fxLeagueId),
        });
        if (sv) {
          record.scorers = sv;
          if (sv.home || sv.away) v105LineupToday.scorers++;
          if (sv.firstGoal) v105LineupToday.firstGoal++;
          if (sv.halves) v105LineupToday.halves++;
        }
      } catch (e) { warn(`v105_scorers_failed:${fixtureId}`, e); }
      // v97(全体監査): 本体が保存できていないのに保留リスト・累計だけ増やさない
      //   (旧実装は SET の結果を見ずに進み、累計 total が水増しされ、保留に幽霊IDが残っていた)
      const savedPred = await upstashSetJSON(`learn:ownpred:${fixtureId}`, record);
      if (savedPred === false) { errors.push(`predict_save_failed:${team.nameEn}:${fixtureId}`); continue; }
      await upstashCmd(["RPUSH", "learn:ownpred:pending", String(fixtureId)]).catch(() => {});
      await upstashCmd(["INCR", "learn:ownpred:total"]).catch(() => {});
      // v77(集客①): 検索エンジン用サイトマップの軽量索引に1行追記(失敗しても予測処理は続行)
      await seoPages.recordMatchIndexEntry({ upstashCmd }, record).catch(() => {});
      newPredictionsLogged++;
      tiersStampedToday[(record.tier && record.tier.rank) || "none"]++; // v104.1 K
      predictionClubsSeen.push(team.nameEn);
      // 「どのクラブがいつ予測されたか」を残し、TOP100のカバー率を後から実測できるようにする
      // (説明責任: 「漏れていないか」を推測ではなく数字で答えられるようにするため)
      // v80(案8): 全試合拡張の任意クラブはTOP100台帳を汚さない(カバー率の意味を守る)
      if (!team.synthetic) await upstashCmd(["HSET", "learn:ownpred:clubcoverage", team.nameEn, dateKey]).catch(() => {});
    } catch (e) {
      errors.push(`predict_failed:${team.nameEn}:${e.message}`);
    }
  }

  // ---- 予測カバー率の実測(推測ではなく数字で説明できるようにする) ----
  let predictionCoverage = null;
  try {
    const cov = (await upstashCmd(["HGETALL", "learn:ownpred:clubcoverage"]).catch(() => null)) || [];
    // UpstashのHGETALLは [field, value, field, value, ...] 形式で返る
    const map = new Map();
    if (Array.isArray(cov)) {
      for (let i = 0; i + 1 < cov.length; i += 2) map.set(String(cov[i]), String(cov[i + 1]));
    } else if (cov && typeof cov === "object") {
      for (const k of Object.keys(cov)) map.set(k, String(cov[k]));
    }
    const top100Covered = CLUB_UNIVERSE.filter((c) => map.has(c.nameEn));
    const never = CLUB_UNIVERSE.filter((c) => !map.has(c.nameEn)).map((c) => c.nameEn);
    predictionCoverage = {
      poolSize: predictionPool.length,
      scannedToday: predictionPoolScanned,
      loggedToday: newPredictionsLogged,
      clubsToday: predictionClubsSeen,
      stoppedReason: predictionStoppedReason,
      top100Covered: top100Covered.length,
      top100Total: CLUB_UNIVERSE.length,
      top100CoveredPct: CLUB_UNIVERSE.length ? Math.round((top100Covered.length / CLUB_UNIVERSE.length) * 1000) / 10 : null,
      neverPredictedSample: never.slice(0, 10),
      neverPredictedCount: never.length,
      // v80(案8): 全試合拡張の実測(公開前フルスロットルの見える化)
      extraFixtures: extraFixturesMeta,
      noteJa: `予測の対象は全${predictionPool.length}件(UEFA上位100+登録クラブ${extraFixturesMeta ? `+学習済み大会の全試合${extraFixturesMeta.queued}件` : ""})。本日は${predictionPoolScanned}件を確認し${newPredictionsLogged}件を新規記録。上位100のうち${top100Covered.length}クラブは過去に1回以上予測済み(${never.length}クラブは未実施)。`,
    };
  } catch (e) {
    predictionCoverage = { error: e.message, noteJa: "予測カバー率を取得できませんでした(Upstashの読み出しに失敗)" };
  }

  // ---- v55: 採集した teamId→名前 を保存(既存とマージ・上限800件) ----
  //   地力ランキング(/api/ratings/rankings)が、名前対応表の無い旧レーティングでも
  //   ここから名前を補完できるようにする(表示の自己回復)。
  if (upstashEnabled && teamNamesCollected.size) {
    try {
      // v97(全体監査): 読めなかったのに {} と見なして上書きすると、採集済みの名前対応表
      //   (最大800件)が今日ぶんだけに縮む(地力ランキングが「チームID 211」に戻る)。
      //   読めなかった日は保存を見送る(名前は次回の採集で再び足される)。
      const namesRead = await readManyJSON({ upstashCmd, upstashGetJSON }, ["learn:teamnames"]);
      if (namesRead.readFailed) throw new Error("read_failed");
      const existingNames = namesRead.values[0] || {};
      for (const [id, name] of teamNamesCollected) existingNames[id] = name;
      const ids = Object.keys(existingNames);
      if (ids.length > 800) ids.slice(0, ids.length - 800).forEach((id) => delete existingNames[id]);
      await upstashSetJSON("learn:teamnames", existingNames);
    } catch (e) { errors.push("teamnames_save_failed"); }
  }

  await stage("③-b TOP100クラブの収集(選手索引もここ)");
  // ---- ③-b UEFA上位100クラブの知識収集(2026年8月・知識拡大フェーズ) ----
  // ご指示①②③: 上位100クラブとその選手の実データを、更新頻度の階層つきで
  // 毎日収集し、クラブ調査ファイル(kb:club:*)へ構造化して保存する。
  // 自社予測の記録・検証(②③)より後に置くのは、監査で判明した
  // 「学習の中核が予算切れで飢える」事故を繰り返さないため。
  let universeStats = null;
  try {
    const clubDossier = createClubDossier({ upstashEnabled, upstashCmd, upstashGetJSON, upstashSetJSON });
    // 2026年8月・ご指示⑩: 前回の学習計画(AIが自分で決めた「次に学ぶテーマ」)を
    // 読み、優先クラブを今日の収集で実際に優先させる(決めるだけで終わらせない)。
    let priorityClubs = [];
    try {
      const latestAgenda = await loadLatestAgenda({ upstashEnabled, upstashGetJSON });
      // 自己改善ループ③: 優先クラブ数の上限はAI自身が調整(3〜10の安全範囲)
      priorityClubs = priorityClubsOf(latestAgenda).slice(0, selfTuneConfig.priorityClubsMax);
      if (priorityClubs.length) {
        agendaAppliedToday = {
          generatedAt: latestAgenda.generatedAt || null,
          priorityClubs,
          noteJa: `前回の学習計画に基づき、${priorityClubs.length}クラブ(苦手と実測されたクラブ)を今日の収集で優先しました(優先枠の上限${selfTuneConfig.priorityClubsMax}はAIの自己改善ループが管理)。`,
        };
      }
    } catch (e) { warn("agenda_apply_failed", e); } // 計画が無ければ通常の輪番のみ(v92: 痕跡は残す)
    // ---- v98: 動的クラブ宇宙 ----
    //   ①外れた試合でデータが欠けていたチームを候補に記録(優先度最高)
    //   ②候補から今日の採用を決める(1日 UNIVERSE_DYNAMIC_PER_DAY・総数 UNIVERSE_DYNAMIC_MAX)
    //   ③採用済みのうち「新規」と「直近3日に試合があった」クラブを今日の収集対象へ
    let dynamicClubs = null;
    const dynamicUniverse = deps.dynamicUniverse || createDynamicUniverse({ upstashEnabled, upstashCmd });
    try {
      // 固定名簿の teamId(調査ファイルに保存済み)は候補・採用から除外する
      const staticIds = new Set();
      try {
        const dr = await clubDossier.getDossiers(CLUB_UNIVERSE.map((c) => c.nameEn));
        for (const d of dr.byName.values()) if (d && Number.isFinite(Number(d.teamId))) staticIds.add(Number(d.teamId));
      } catch (e) { warn("dynamic_static_ids_failed", e); }
      const staticNames = new Set(CLUB_UNIVERSE.map((c) => c.nameEn.toLowerCase()));
      // v104.1(総点検): 調査ファイルの保存キー(slug)が固定名簿のクラブと同じになる名前も除外する
      //   (大文字小文字だけでなく、記号や空白の違い "Al-Ahli" / "Al Ahli" でも同じファイルを共有してしまう)。
      //   提供元での表記(searchAs)も固定名簿のクラブ自身なので除外する。
      const staticSlugs = new Set();
      for (const c of CLUB_UNIVERSE) { staticSlugs.add(dossierSlugOf(c.nameEn)); if (c.searchAs) { staticSlugs.add(dossierSlugOf(c.searchAs)); staticNames.add(String(c.searchAs).toLowerCase()); } }
      // アクセント記号つきの提供元表記("Bayern München")も、固定名簿の表記("Bayern Munchen")と同じクラブとして扱う
      const foldName = (n) => String(n || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
      const staticFolded = new Set();
      for (const c of CLUB_UNIVERSE) { staticFolded.add(foldName(c.nameEn)); if (c.searchAs) staticFolded.add(foldName(c.searchAs)); }
      const isStaticTeam = (id, name) => staticIds.has(Number(id)) || staticNames.has(String(name || "").toLowerCase()) || staticSlugs.has(dossierSlugOf(name)) || staticFolded.has(foldName(name));
      if (dataMissingTeams.length) {
        const r = await dynamicUniverse.recordSeen(dataMissingTeams, { source: "data_missing", nowMs: runAt.getTime(), isStaticTeam });
        if (r && r.ok === false) warn("dynamic_record_missing_failed", new Error(r.reasonJa || "unknown"));
      }
      const perDay = Number.isFinite(selfTuneConfig.dynamicClubsPerDay) ? selfTuneConfig.dynamicClubsPerDay : undefined;
      const adopt = await dynamicUniverse.adoptForToday({ dateKey, nowMs: runAt.getTime(), isStaticTeam, perDay });
      for (const w of (adopt && adopt.warnings) || []) warn(`dynamic:${w}`); // 候補の掃除などの失敗は痕跡を残す
      if (adopt.ok) {
        const objs = dynamicUniverse.clubObjectsFor(adopt.adoptedAll, { dateKey, perDay, newlyAdoptedIds: new Set(adopt.adoptedNow.map((a) => a.teamId)) });
        dynamicClubs = { due: objs.due, all: objs.all };
        dynamicUniverseToday = {
          ok: true,
          candidates: adopt.candidates, adoptedToday: adopt.adoptedNow.map((a) => ({ teamId: a.teamId, nameEn: a.nameEn, reasonJa: a.reasonJa })),
          adoptedTotal: adopt.adoptedAll.length, dueToday: objs.due.length, skippedByCap: objs.skippedByCap,
          prunedSeen: adopt.prunedSeen, retired: adopt.retired, dataMissingTeams: dataMissingTeams.length,
          adoptedTodayBefore: adopt.adoptedTodayBefore ?? null, // v99 の同日上限の根拠(日次レポートが読む)
          // v104.1(総点検): 同じ名前の別クラブを採用しない(件数と先頭10件)
          nameCollisionSkipped: adopt.nameCollisionSkipped ?? 0, nameCollisionSkippedSample: adopt.nameCollisionSkippedSample || [],
          duplicateRetired: adopt.duplicateRetired ?? 0, duplicateRetiredSample: adopt.duplicateRetiredSample || [],
          retiredAsStatic: adopt.retiredAsStatic ?? 0,
          perDay: perDay ?? dynamicUniverse.DEFAULT_PER_DAY,
        };
      } else {
        dynamicUniverseToday = { ok: false, reasonJa: adopt.reasonJa || "動的クラブの採用を決められませんでした。" };
        warn("dynamic_adopt_failed", new Error(adopt.reasonJa || "unknown"));
      }
    } catch (e) { warn("dynamic_universe_failed", e); }
    universeStats = await collectUniverse({
      callApiFootball, apiBudget, clubDossier, knowledgeStore,
      knowledgeGraph, thoughtTimeline, computeFormScore,
      recordLearned: saveWithImportance,
      priorityClubs,
      dynamicClubs, dynamicUniverse, // v98
      // 自己改善ループ③: AIが調整した収集設定(xG周期・選手詳細上限)を反映
      tune: { xgRotationDays: selfTuneConfig.xgRotationDays, playerDetailCap: selfTuneConfig.playerDetailCap },
      // 第8次監査: 同日再実行ガード(kb:universe:ran:<date>)の読み書きに使う
      upstashCmd, upstashGetJSON, upstashSetJSON,
      heartbeat, // v102: 長い収集の途中でも進捗の時刻を更新する(動いている学習を「落ちた」と見誤らせない)
      leagueSeasonOf, // v105: クラブのリーグの今のシーズンで引く(暦年のリーグの 1〜6月)
    }, runAt, dateKey);
    if (universeStats.errors && universeStats.errors.length) errors.push(...universeStats.errors);
    // v92: 収集側で黙って続行した失敗も、成長ログの warnings に合流させる(内訳は universe: を前置)
    if (Array.isArray(universeStats.warnings)) for (const w of universeStats.warnings) warn(`universe:${w}`);
    if (Number.isFinite(universeStats.warningsDropped) && universeStats.warningsDropped > 0) warn(`universe:warnings_dropped:${universeStats.warningsDropped}`);
    // ---- v104.1: 照合先(チームID)の取り違えを直したクラブについて、別チームの実測から作った知識を根拠から外す ----
    //   調査ファイルは収集側で破棄済み。ここでは「日次の宇宙収集」が出典の知識(順位・フォーム・怪我・
    //   監督・移籍の変化)だけを消す(登録クラブの分析など、他の出典の知識には触らない)。
    for (const fix of (universeStats.identityFixes || [])) {
      // replaced = 動的クラブの調査ファイルが「同じ名前の別チーム」のものだったので作り直した(v104.1 総点検)
      if (!fix || !fix.nameEn || (fix.status !== "healed" && fix.status !== "cleared" && fix.status !== "replaced")) continue;
      try {
        const purged = await knowledgeStore.purgeKnowledgeForEntity(fix.nameEn, (it) => /日次の宇宙収集/.test(String((it && it.source) || "")));
        fix.knowledgePurged = purged.ok ? purged.removed : null;
        if (!purged.ok) warn(`identity_knowledge_purge_skipped:${fix.nameEn}`, new Error(purged.reasonJa || "unknown"));
        else if (purged.failed > 0) warn(`identity_knowledge_purge_partial:${fix.nameEn}`, new Error(`${purged.failed}件を消せませんでした(失効で外れます)`));
      } catch (e) { warn(`identity_knowledge_purge_failed:${fix.nameEn}`, e); }
    }
  } catch (e) {
    errors.push(`universe_collection_failed:${e.message}`);
  }

  await stage("④ モデルの重み調整");
  // ---- ④ 十分な検証データが溜まっていれば、モデルの重みを再調整する ----
  const totalResolvedRaw = await upstashCmd(["GET", "learn:ownpred:resolved"]).catch(() => null);
  const totalCorrectRaw = await upstashCmd(["GET", "learn:ownpred:correct"]).catch(() => null);
  const totalResolved = parseInt(totalResolvedRaw, 10) || 0;
  const totalCorrect = parseInt(totalCorrectRaw, 10) || 0;
  const ownAccuracyBefore = totalResolved > 0 ? Math.round((totalCorrect / totalResolved) * 1000) / 10 : null;
  let weightsUpdated = false;
  // 第5次監査で発見した「単位のすり替え」の修正。
  //   ownAccuracyBefore は**通算**の的中率(累計正解 ÷ 累計検証済み)である。
  //   ところが従来は、重みを更新した日にかぎって ownAccuracyAfter を
  //   **その日のバックテストの的中率**で上書きしていた。まったく別の指標なので、
  //   dailyMetrics が両者を引き算して「的中率がNポイント改善しました」と
  //   表示していた数字は、単位の違いによる見かけの変化でしかなかった。
  //   通算的中率は過去にさかのぼって良くなることはないので、重みの更新では
  //   動かさない。モデルの良し悪しは v2AccuracyBefore/After(バックテスト)で
  //   別枠で報告する。
  let ownAccuracyAfter = ownAccuracyBefore;
  let weightsUpdatedV2 = false; // Prediction Engine v2(拡張特徴量)の重みが更新されたか
  let v2AccuracyBefore = null;
  let v2AccuracyAfter = null;
  let v1BacktestReference = null; // 旧v1モデルの的中率(参考値。採否の判定には使わない)
  let weightGateToday = null; // v100: 重み採否の関門の実測(物差し・候補数・通過数・採用した関門)
  let aDeferredToday = null; // v105: ④-b のあとの実行で、A の採用を次の学習に持ち越した回の中身(持ち越さなかった回は null)
  const A_PENDING_KEY = "learn:weights:pendingA"; // v105: A が採用した変更の前の重み(④-b が過去試合で確かめるまで残す)
  let weightsMetaNow = null;  // v100: 本日の重み学習が読んだ保存済み重みの version / 最終更新

  // 2026年8月・第5次監査での設計変更(ご指示「より良い設計を積極的に提案・実装して
  // ください」に基づく)。
  //
  // ■ これまでの重大な設計上の誤り
  //   重みの学習は2段構えになっていた。
  //     ④-a グリッドサーチ(v1): sensitivity と homeBase を振ってみる
  //     ④-b 勾配降下法(v2): 拡張特徴量10項目の重みを学習する
  //   ところが両者は**同じ learn:weights キーへ書き込む**のに、
  //   ④-a の採否は「v1モデル(フォームスコアだけを見る旧モデル)」の的中率で
  //   判定していた。利用者に見えている予測は v2 モデルなのに、である。
  //   その結果、v1の物差しでだけ良く見える重みが v2 の予測へ無検証で流し込まれ、
  //   実測で**v2の的中率が 88.3% → 83.3% へ悪化した状態が、
  //   「重みを更新しました。的中率が改善しました」という表示とともに保存される**
  //   ことがシミュレーションで再現できた。
  //
  // ■ 変更後の設計
  //   1) 物差しを1本にする。採否の判定は**必ず利用者が見ている v2 モデル**
  //      (backtestAccuracyV2)で行う。v1の的中率は参考値としてのみ記録する。
  //   2) ホールドアウト検証を導入する。直近30%を検証用に取り置き、残り70%で
  //      学習・探索し、**検証用データでも改善している場合だけ採用**する。
  //      これまでは同じデータで探して同じデータで採点していたため、
  //      「改善」の多くは選択によるまぐれ(過学習)だった。
  //   3) 保存の直前に isSaneWeights() を必ず通す。NaN・発散した値を弾く。
  //   4) 書き込みの成否を確認してから「更新した」と報告する。
  //      これまでは Upstash への書き込みが失敗しても成功表示をしていた。
  //
  // ■ 全体を try/catch で包む理由
  //   このブロックが例外を投げると、後続の⑤(知識の保存)・成長ログ・
  //   メトリクスまで丸ごと失われ、外からは「その日はジョブが動かなかった」と
  //   しか見えなくなる(健康診断も「GitHub Actionsが動いていない可能性」と
  //   誤った原因を表示する)。学習に失敗しても、その日の知識は必ず残す。
  // 第8次監査: 二度読み防止 — recentRecordsSharedは上の予測ステージ(似た試合の
  // 検索)と共有(loadRecentRecordsOnce)。既に読み込み済みならそれを再利用する。
  // ---- v97(全体監査): 重みの読み出しは「読めなかった」を区別する ----
  //   旧実装は upstashGetJSON(失敗→null)で読んでいたため、保存先が一瞬でも失敗すると
  //   currentWeights が**初期重み(version 0)**になり、候補が初期重みより良ければ
  //   「採用」として version 1 を書き込み、**それまで学習してきた重み(version N)を上書きで消す**。
  //   学習の成果が失われる最悪級の欠陥なので、読めなかった日は調整を見送る。
  const readWeightsStrict = async () => {
    try {
      const raw = await upstashCmd(["GET", "learn:weights"]);
      return { ok: true, weights: raw ? JSON.parse(raw) : null };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e).slice(0, 120) };
    }
  };
  if (totalResolved >= MIN_RESOLVED_FOR_RECALIBRATION) {
    try {
      const recentRecords = await loadRecentRecordsOnce();
      const weightsRead = await readWeightsStrict();
      if (!weightsRead.ok) throw new Error(`weights_read_failed:${weightsRead.error}(保存済みの重みを読み出せなかったため、初期重みとの誤った比較・上書きを避けて本日の調整を見送りました)`);
      const storedWeights = weightsRead.weights;
      const currentWeights = { ...EXTENDED_DEFAULT_WEIGHTS, ...DEFAULT_WEIGHTS, ...(storedWeights || {}) };
      weightsMetaNow = { version: currentWeights.version || 0, updatedAt: currentWeights.updatedAt || null };
      // ---- v105: 今日の過去試合によるモデル調整(④-b)が、もう済んでいるか(1日2回の学習の2回目など) ----
      //   A の採用は、同じ実行の ④-b が過去試合でも確かめる。④-b が済んだあとの実行で採用すると、
      //   確かめないまま翌日の予想に使われるので、この実行での採用は次の学習に持ち越す(候補の計算と記録は行う)。
      let aDeferToday = false;
      if (upstashEnabled) {
        try {
          const tunedToday = await upstashGetJSON(`learn:modeltuning:ran:${dateKey}`);
          aDeferToday = !!(tunedToday && tunedToday.ranAt);
        } catch (e) { warn("a_defer_check_failed", e); aDeferToday = false; }
      }

      // ---- ホールドアウト分割(直近30%を検証用に取り置く) ----
      // learn:ownpred:recent は古い順に並んでいるため、末尾が新しい。
      // 「過去で学び、未来で検証する」という時系列的に正しい分割になる。
      const HOLDOUT_RATIO = 0.3;
      const usable = recentRecords.filter((r) => r && r.actualWinner && r.features);
      const holdoutSize = Math.floor(usable.length * HOLDOUT_RATIO);
      const canHoldout = holdoutSize >= 3 && usable.length - holdoutSize >= 5;
      // 第6次監査で発見した「見せかけのホールドアウト」の修正:
      //   検証用に取り置けるデータが足りないとき、従来は trainSet と validSet に
      //   **同じ配列**を入れていた。すると「学習用でも検証用でも改善した候補だけを
      //   採用する」という二重の関門が、実質1回の判定に潰れてしまう(過学習を
      //   まったく防げない)。それどころか採用理由には
      //   「取り置いた検証用N件でも改善したため採用しました」と書かれるため、
      //   **やっていない検証をやったと記録に残していた**。
      //   検証用データを用意できないなら、重みは変更しない。
      const validSet = canHoldout ? usable.slice(usable.length - holdoutSize) : [];
      const fitSet = canHoldout ? usable.slice(0, usable.length - holdoutSize) : usable;

      // 採否の判定に使う唯一の物差し(利用者が実際に見ているモデル)
      const scoreOn = (records, w) => (records && records.length ? backtestAccuracyV2(records, w) : null);
      const baseTrain = scoreOn(fitSet, currentWeights);
      const baseValid = scoreOn(validSet, currentWeights);
      // ---- v100(2026年11月8日・総点検): 採否の関門を「的中率が両方で厳密に上がる」から
      //      「検証LogLossが下がり、的中率は落とさない」へ ----
      //   本番実測: 重みは 10/15(version 33)から24日間一度も採用されず、毎晩「改善なし」。
      //   原因は関門の設計: 候補は LogLoss(確率の質)を最小化して作るのに、採否は
      //   **的中率(argmax)が学習用・検証用の両方で厳密に上がったときだけ**(同値も不採用)。
      //   小さな重み変更では予想の勝敗(argmax)はほとんど変わらないため、的中率は同値になり
      //   構造的に不採用が続いていた(学習の物差しと関門の物差しが違っていた)。
      //   README の主指標(LogLoss / Brier)に合わせ、次のどちらかで採用する:
      //     A) 従来どおり的中率が学習用・検証用の両方で厳密に改善(そのまま残す)
      //     B) 検証用LogLossが WEIGHT_GATE_MIN_LOGLOSS_GAIN(既定0.002)以上下がり、学習用LogLossも下がり、
      //        かつ的中率が学習用・検証用とも WEIGHT_GATE_ACCURACY_TOLERANCE_PT(既定0.5pt)以上は落ちない
      //   「劣化禁止」は B の的中率の下限で守る。WEIGHT_GATE_MODE=accuracy で従来の関門だけに戻せる。
      // ---- v102(2026年11月17日・A「関門の統計化」): 既定の関門を「5分割の交差検証+対応のある差の検定」へ ----
      //   本番実測(11/16): 重みは version 33 のまま32日間据え置き(候補5・通過0)。1回の 7:3 分割では、
      //   新しい3割(約480件)にたまたま合った/合わなかった差と本物の差を区別できず、検証に使える件数も少なかった。
      //   WEIGHT_GATE_MODE=cv(既定)では、記録を時系列の順のまま5つに分け、各かたまりを順に検証用に取り置いて、
      //   残りで候補を作る。検証用の試合1件ごとの「現行の損失 − 候補の損失」を全件ぶん束ねて、
      //   平均の改善・標準誤差・z を出す(learning/cvGate.js)。採用するのは、改善が WEIGHT_GATE_MIN_LOGLOSS_GAIN 以上・
      //   z が WEIGHT_GATE_MIN_Z 以上・ほぼ全部の折で改善・的中率が許容幅より落ちない、をすべて満たした手続きだけ。
      //   採用する重みは、通った手続きを全件で実行したもの。logloss / accuracy(v100 までの関門)もそのまま選べる。
      const gateModeRaw = String(process.env.WEIGHT_GATE_MODE || "cv").toLowerCase();
      const GATE_MODE = gateModeRaw === "accuracy" ? "accuracy" : gateModeRaw === "logloss" ? "logloss" : "cv";
      const GATE_MIN_LOGLOSS_GAIN = Number.isFinite(Number(process.env.WEIGHT_GATE_MIN_LOGLOSS_GAIN)) && process.env.WEIGHT_GATE_MIN_LOGLOSS_GAIN !== ""
        ? Number(process.env.WEIGHT_GATE_MIN_LOGLOSS_GAIN) : (GATE_MODE === "cv" ? 0.001 : 0.002);
      const envNum = (name, def) => (process.env[name] !== undefined && process.env[name] !== "" && Number.isFinite(Number(process.env[name])) ? Number(process.env[name]) : def);
      const CV_FOLDS = Math.max(3, Math.min(10, Math.floor(envNum("WEIGHT_GATE_CV_FOLDS", 5))));
      const CV_MIN_Z = envNum("WEIGHT_GATE_MIN_Z", 1.64);
      const CV_MIN_RECORDS = Math.max(CV_FOLDS * 20, Math.floor(envNum("WEIGHT_GATE_CV_MIN_RECORDS", 100)));
      const GATE_ACC_TOL = Number.isFinite(Number(process.env.WEIGHT_GATE_ACCURACY_TOLERANCE_PT)) ? Number(process.env.WEIGHT_GATE_ACCURACY_TOLERANCE_PT) : 0.5;
      // 参考値として旧v1モデルの的中率も残す(表示には使わない)
      const v1Reference = backtestAccuracy(recentRecords, currentWeights);

      // 2026年8月・ご指示⑤: 信頼度の高いデータで行った予測ほど強く学習する。
      const trustOpts = { sampleWeightOf };
      // 2026年8月・ご指示⑧: どの特徴量が当たりに寄与し、どれが不要かを実測する。
      // (重みを1つずつ0にしたときの損失変化 = その特徴量の実際の寄与)
      try {
        featureEffectivenessToday = await breath.runAsync(computeFeatureEffectivenessGen(usable, currentWeights, trustOpts)); // v106.1: 合間に返事をはさむ(中身は同じ)
        if (featureEffectivenessToday && featureEffectivenessToday.measurable) {
          await upstashSetJSON(`learn:features:report:${dateKey}`, featureEffectivenessToday).catch(() => {});
        }
      } catch (e) { errors.push(`feature_effectiveness_failed:${e.message}`); }

      const adopt = async (candidate, method, note, extra) => {
        // ---- v105: ④-b が済んだあとの実行では、採用を次の学習に持ち越す(過去試合で確かめてから使うため) ----
        if (aDeferToday) {
          const deferNoteJa = "候補は関門を通りましたが、今日の過去試合での確認(④-b)はすでに終わっているため、採用は次の学習に持ち越しました(自社の記録で学んだ重みは、過去試合でも悪化しないことを確かめてから使います)。";
          aDeferredToday = { method, noteJa: deferNoteJa };
          if (weightGateToday) { weightGateToday.deferred = true; weightGateToday.reasonJa = `${note || ""}${deferNoteJa}`; }
          await upstashCmd(["RPUSH", "learn:weights:history", JSON.stringify({
            date: dateKey, adopted: false, method, oldWeights: currentWeights, newWeights: null,
            oldAccuracy: baseValid ? baseValid.accuracy : null, newAccuracy: null, sampleSize: validSet.length,
            note: `${note || ""}${deferNoteJa}`, deferred: true, ...(extra || {}),
          })]).catch(() => {});
          return false;
        }
        // ---- 保存前の安全確認(第5次監査で追加) ----
        if (!isSaneWeights(candidate)) {
          errors.push(`weights_rejected_insane:${method}`);
          await upstashCmd(["RPUSH", "learn:weights:history", JSON.stringify({
            date: dateKey, adopted: false, method, oldWeights: currentWeights, newWeights: null,
            oldAccuracy: baseValid ? baseValid.accuracy : null, newAccuracy: null,
            sampleSize: validSet.length,
            note: "学習結果に数値として異常な値(NaNや発散)が含まれていたため、安全のため採用しませんでした。",
          })]).catch(() => {});
          return false;
        }
        const newWeights = { ...candidate, version: (currentWeights.version || 0) + 1, updatedAt: runAt.toISOString() };
        const written = await upstashSetJSON("learn:weights", newWeights);
        if (written === false) {
          // 書き込み失敗を「更新できた」と報告しない(第5次監査の指摘)
          errors.push(`weights_write_failed:${method}`);
          return false;
        }
        await upstashCmd(["RPUSH", "learn:weights:history", JSON.stringify({
          date: dateKey, adopted: true, method, oldWeights: currentWeights, newWeights,
          oldAccuracy: baseValid ? baseValid.accuracy : null,
          newAccuracy: scoreOn(validSet, newWeights) ? scoreOn(validSet, newWeights).accuracy : null,
          sampleSize: validSet.length,
          holdout: canHoldout, note,
          ...(extra || {}), // v100: oldLogLoss / newLogLoss / gate(検証LogLossの前後と、通った関門)
        })]).catch(() => {});
        // v105: 採用の前の重みを残す(このあとの ④-b が、過去試合でも悪化していないか確かめる。悪化していれば取り消す)
        try {
          await upstashCmd(["SET", A_PENDING_KEY, JSON.stringify({
            date: dateKey, at: runAt.toISOString(), method, preWeights: currentWeights, postVersion: newWeights.version,
          }), "EX", String(7 * 86400)]);
        } catch (e) { warn("a_pending_save_failed", e); }
        return true;
      };

      if (GATE_MODE === "cv") {
        // ---- v102(A): 交差検証の関門 ----
        const r4 = (x) => (Number.isFinite(x) ? Math.round(x * 10000) / 10000 : null);
        const cvRecords = usable; // 古い順(learn:ownpred:recent の並び)= 時系列のかたまりに分けられる
        weightGateToday = {
          mode: "cv", folds: CV_FOLDS, minLogLossGain: GATE_MIN_LOGLOSS_GAIN, minZ: CV_MIN_Z, accuracyTolerancePt: GATE_ACC_TOL,
          minRecords: CV_MIN_RECORDS, records: cvRecords.length,
          // 従来からある欄(日次レポート・学習計画が読む)。cv では「束ねた検証」の値を入れる
          fitSize: cvRecords.length, validSize: null,
          baseTrainLogLoss: null, baseValidLogLoss: null, baseTrainAccuracyPct: null, baseValidAccuracyPct: null,
          candidates: 0, passed: 0, adoptedGate: null, bestValidLogLoss: null, bestValidAccuracyPct: null,
          procedures: [], pooledGain: null, pooledSe: null, z: null, accDeltaPt: null,
        };
        if (cvRecords.length < CV_MIN_RECORDS) {
          const skipReason = !cvRecords.length
            ? { method: "skipped_no_v2_records", note: "予測の記録に拡張特徴量(features)がまだ含まれていないため、現在の予測モデルでの検証ができませんでした。新しい形式で記録された予測が溜まり次第、自動的に再開します。" }
            : { method: "skipped_insufficient_cv", note: `検証できる記録が${cvRecords.length}件で、交差検証で統計的に判断できる件数(${CV_MIN_RECORDS}件)に達していないため、重みは変更していません(少ない記録での「たまたまの改善」を採用しないため)。` };
          weightGateToday.reasonJa = skipReason.note;
          await upstashCmd(["RPUSH", "learn:weights:history", JSON.stringify({
            date: dateKey, adopted: false, method: skipReason.method,
            oldWeights: currentWeights, newWeights: null,
            oldAccuracy: v1Reference ? v1Reference.accuracy : null, newAccuracy: null,
            sampleSize: cvRecords.length, holdout: false, gate: "cv",
            note: skipReason.note,
          })]).catch(() => {});
        } else {
          // 1件の損失(学習の損失と同じ下限 0.005)と、的中(本番と同じ「引き分け帯」の判定)
          const lossOf = (rec, wIn) => {
            const w = effectiveWeightsFor(wIn, rec.leagueId); // v103 ★5(表が無ければ wIn そのもの)
            const po = predictOutcomeV2(rec.features, w);
            const rho = w && Number.isFinite(w.rho) ? w.rho : 0;
            const pr = computeMatchProbabilitiesRaw(po.homeLambda, po.awayLambda, undefined, rho);
            const pFrac = rec.actualWinner === "home" ? pr.homeWin : rec.actualWinner === "away" ? pr.awayWin : pr.draw;
            return { nll: -Math.log(Math.max(0.005, pFrac)), hit: po.predictedWinner === rec.actualWinner ? 1 : 0 };
          };
          const baseLossCache = new Map();
          const baseLossOf = (rec) => { let v = baseLossCache.get(rec); if (!v) { v = lossOf(rec, currentWeights); baseLossCache.set(rec, v); } return v; };
          const trainLossOf = (records, w) => computeNegativeLogLikelihood(records, w, trustOpts);
          // 学習用の折で、損失がいちばん小さい候補(現行より良いものだけ)。無ければ null(=その折は現行のまま)
          // v106.1: 候補づくり(pickBest と3つの手続き)の本体を function* にした(損失を1回計算するごとに切れ目。計算の中身・順番は同じ)。
          //   交差検証は breath.runAsync で走らせるので、計算の合間に画面への返事がはさまる(これまでは、この検証の間サーバーが返事できなかった)
          const pickBest = function* (train, cands) {
            const baseL = trainLossOf(train, currentWeights);
            yield; // 切れ目
            let bestC = null;
            for (const c of cands || []) {
              if (!c || !isSaneWeights(c.w)) continue;
              const l = trainLossOf(train, c.w);
              if (Number.isFinite(l) && Number.isFinite(baseL) && l < baseL - 1e-9 && (!bestC || l < bestC.l)) bestC = { ...c, l };
              yield; // 切れ目(候補1つぶんの損失を計算し終えたところ)
            }
            return bestC;
          };
          const gridOf = (w) => [
            { w: { ...w, sensitivity: w.sensitivity * 1.2 }, method: "grid_search_v1" },
            { w: { ...w, sensitivity: w.sensitivity * 0.8 }, method: "grid_search_v1" },
            { w: { ...w, homeBase: Math.min(3, w.homeBase + 0.1) }, method: "grid_search_v1" },
            { w: { ...w, homeBase: Math.max(0.8, w.homeBase - 0.1) }, method: "grid_search_v1" },
          ];
          // 候補の作り方(手続き)。どれも「渡された学習用の記録だけ」から候補を作る(検証用の記録は見ない)
          const procedures = [
            { name: "grid_search_v1", labelJa: "ホーム補正・フォーム感度の近傍",
              run: function* (train) { const b = yield* pickBest(train, gridOf(currentWeights)); return b ? { w: b.w, method: b.method } : null; } },
            { name: "gradient_descent_v2", labelJa: "勾配降下法(全特徴量の重み)",
              run: function* (train) { const w = yield* fitWeightsGradientDescentGen(train, currentWeights, trustOpts); return w ? { w, method: "gradient_descent_v2" } : null; } },
            { name: "ablation", labelJa: "有害と出た特徴量を外す",
              run: function* (train) { const eff = yield* computeFeatureEffectivenessGen(train, currentWeights, trustOpts); const b = yield* pickBest(train, buildAblationCandidates(eff, currentWeights)); return b ? { w: b.w, method: b.method } : null; } },
            // v108: 重みが 0 の材料を1つだけ動かして確かめる(どの材料にするかも、学習用の記録だけで決める)。INTRO_PROCEDURE=off で止められる
            ...(INTRO_PROCEDURE_ENABLED() ? [{ name: "introduce_one", labelJa: "新しい材料を1つ足す",
              run: function* (train) { const c = yield* introduceOneGen(train, currentWeights, trustOpts); return c ? { w: c.weights, method: `introduce_${c.feature}` } : null; } }] : []),
          ];
          let best = null, closest = null;
          for (const p of procedures) {
            const cv = await breath.runAsync(crossValidateGen(cvRecords, {
              folds: CV_FOLDS, scheme: "blocked", minValid: 20, minTrain: 20,
              procedure: function* (train) { const c = yield* p.run(train); return c ? c.w : null; },
              lossOf, baseLossOf,
            }));
            const decision = decideCvGate(cv, { minN: CV_MIN_RECORDS, minGain: GATE_MIN_LOGLOSS_GAIN, minZ: CV_MIN_Z, accTolPt: GATE_ACC_TOL });
            weightGateToday.procedures.push({ name: p.name, labelJa: p.labelJa, ...summarizeCv(cv, decision) });
            if (cv.foldsWithCandidate > 0) weightGateToday.candidates++;
            if (weightGateToday.baseValidLogLoss === null && cv.n) {
              weightGateToday.validSize = cv.n;
              weightGateToday.baseValidLogLoss = r4(cv.baseNll);
              weightGateToday.baseValidAccuracyPct = cv.accBasePct;
              v2AccuracyBefore = cv.accBasePct;
              v2AccuracyAfter = cv.accBasePct;
            }
            if (decision.pass) {
              weightGateToday.passed++;
              if (!best || cv.gain > best.cv.gain) best = { p, cv, decision };
            }
            if (cv.foldsWithCandidate > 0 && Number.isFinite(cv.z) && (!closest || cv.z > closest.cv.z)) closest = { p, cv, decision };
          }
          const shown = best || closest;
          if (shown) {
            weightGateToday.pooledGain = Number.isFinite(shown.cv.gain) ? Math.round(shown.cv.gain * 100000) / 100000 : null;
            weightGateToday.pooledSe = Number.isFinite(shown.cv.se) ? Math.round(shown.cv.se * 100000) / 100000 : null;
            weightGateToday.z = Number.isFinite(shown.cv.z) ? Math.round(shown.cv.z * 100) / 100 : null;
            weightGateToday.accDeltaPt = shown.cv.accDeltaPt;
            weightGateToday.shownProcedure = shown.p.name;
          }
          let adoptedNow = false;
          if (best) {
            // 採用する重み = 通った手続きを「全件」で実行したもの
            const finalC = await breath.runAsync(best.p.run(cvRecords));
            if (finalC && finalC.w) {
              weightGateToday.adoptedGate = "cv";
              weightGateToday.bestValidLogLoss = r4(best.cv.candNll);
              weightGateToday.bestValidAccuracyPct = best.cv.accCandPct;
              const ok = await adopt(finalC.w, finalC.method || best.p.name,
                `記録${best.cv.n}件を${CV_FOLDS}つに分けた交差検証で、「${best.p.labelJa}」の候補がLogLossを平均${r4(best.cv.gain)}下げました(${r4(best.cv.baseNll)}→${r4(best.cv.candNll)}・z=${Number.isFinite(best.cv.z) ? Math.round(best.cv.z * 100) / 100 : "∞"}・改善した区間${best.cv.positiveFolds}/${best.cv.foldsWithCandidate})。` +
                `的中率は${best.cv.accBasePct}%→${best.cv.accCandPct}%で許容幅(−${GATE_ACC_TOL}pt)の中に収まったため、同じ手続きを全件で実行した重みを採用しました。`,
                { oldLogLoss: r4(best.cv.baseNll), newLogLoss: r4(best.cv.candNll), gate: "cv",
                  oldAccuracy: best.cv.accBasePct, newAccuracy: best.cv.accCandPct, sampleSize: best.cv.n, holdout: true,
                  cv: { folds: CV_FOLDS, pooledGain: weightGateToday.pooledGain, pooledSe: weightGateToday.pooledSe, z: weightGateToday.z, accDeltaPt: best.cv.accDeltaPt, positiveFolds: best.cv.positiveFolds, foldsWithCandidate: best.cv.foldsWithCandidate } });
              if (ok) {
                adoptedNow = true;
                weightsUpdated = true;
                weightsUpdatedV2 = (finalC.method || best.p.name) === "gradient_descent_v2";
                v2AccuracyAfter = best.cv.accCandPct;
                try {
                  predictionShiftToday = computePredictionShift(usable.slice(-30), currentWeights, finalC.w);
                  if (predictionShiftToday) {
                    await upstashCmd(["RPUSH", "learn:weights:impact", JSON.stringify({
                      date: dateKey, at: runAt.toISOString(), method: finalC.method || best.p.name,
                      weightsVersionFrom: currentWeights.version || 0,
                      weightsVersionTo: (currentWeights.version || 0) + 1,
                      shift: predictionShiftToday,
                    })]).catch(() => {});
                    await upstashCmd(["LTRIM", "learn:weights:impact", "-30", "-1"]).catch(() => {});
                    if (thoughtTimeline) {
                      await thoughtTimeline.append("model:weights:beliefs", {
                        kind: "belief",
                        statementJa: predictionShiftToday.summaryJa,
                        evidence: [`重みversion ${(currentWeights.version || 0)}→${(currentWeights.version || 0) + 1}(${finalC.method || best.p.name}・交差検証)`],
                        at: runAt.toISOString(),
                      }).catch(() => {});
                    }
                  }
                } catch (e) { errors.push(`prediction_shift_failed:${e.message}`); }
              } else {
                weightGateToday.adoptedGate = null; // 保存できなかった(adopt が理由を errors に残している)
              }
            } else {
              weightGateToday.reasonJa = `交差検証は通りましたが、全件で同じ手続き(${best.p.labelJa})を実行したときに候補を作れなかったため、重みは変更していません。`;
            }
          }
          if (!adoptedNow) {
            // 理由は「1文ずつ独立した形」で並べる(画面は「。」で区切って1文ずつ訳す。区切りの記号でつながない)
            const parts = weightGateToday.procedures.map((x) => `「${x.labelJa}」の候補: ${x.reasonJa || "判定できませんでした。"}`);
            const noteJa = weightGateToday.reasonJa
              || `交差検証(${CV_FOLDS}分割・記録${cvRecords.length}件)で、どの手続きの候補も関門を通らなかったため、重みは変更しませんでした。` + parts.join("");
            weightGateToday.reasonJa = noteJa;
            await upstashCmd(["RPUSH", "learn:weights:history", JSON.stringify({
              date: dateKey, adopted: false, method: "cv_validated", oldWeights: currentWeights, newWeights: null,
              oldAccuracy: weightGateToday.baseValidAccuracyPct, newAccuracy: null, sampleSize: weightGateToday.validSize, holdout: true,
              oldLogLoss: weightGateToday.baseValidLogLoss, gate: "cv",
              cv: { folds: CV_FOLDS, pooledGain: weightGateToday.pooledGain, pooledSe: weightGateToday.pooledSe, z: weightGateToday.z, accDeltaPt: weightGateToday.accDeltaPt, procedure: weightGateToday.shownProcedure || null },
              note: noteJa.slice(0, 900),
            })]).catch(() => {});
          }
        }
      } else if (baseTrain && baseValid) {
        v2AccuracyBefore = baseValid.accuracy;
        v2AccuracyAfter = baseValid.accuracy;
        // v100: 関門の物差し(LogLoss)。計算できない場合は従来の的中率関門だけで判定する
        const lossOn = (records, w) => (records && records.length ? computeNegativeLogLikelihood(records, w, trustOpts) : null);
        const baseTrainLoss = lossOn(fitSet, currentWeights);
        const baseValidLoss = lossOn(validSet, currentWeights);
        weightGateToday = {
          mode: GATE_MODE, minLogLossGain: GATE_MIN_LOGLOSS_GAIN, accuracyTolerancePt: GATE_ACC_TOL,
          fitSize: fitSet.length, validSize: validSet.length,
          baseTrainLogLoss: Number.isFinite(baseTrainLoss) ? Math.round(baseTrainLoss * 10000) / 10000 : null,
          baseValidLogLoss: Number.isFinite(baseValidLoss) ? Math.round(baseValidLoss * 10000) / 10000 : null,
          baseTrainAccuracyPct: baseTrain.accuracy, baseValidAccuracyPct: baseValid.accuracy,
          candidates: 0, passed: 0, adoptedGate: null, bestValidLogLoss: null, bestValidAccuracyPct: null,
        };

        // ---- 候補①: ホーム補正と感度の近傍探索(旧グリッドサーチ) ----
        // 探索そのものは残すが、**採点はv2モデルで行う**。homeBase は
        // LEARNABLE_KEYS に含まれないため、これが唯一のホーム補正の調整手段になる。
        const gridCandidates = [
          { ...currentWeights, sensitivity: currentWeights.sensitivity * 1.2 },
          { ...currentWeights, sensitivity: currentWeights.sensitivity * 0.8 },
          { ...currentWeights, homeBase: Math.min(3, currentWeights.homeBase + 0.1) },
          { ...currentWeights, homeBase: Math.max(0.8, currentWeights.homeBase - 0.1) },
        ];
        // ---- 候補②: 勾配降下法で拡張特徴量の重みを学習する ----
        // ご指示⑤: 信頼度による加重(trustOpts)つき。信頼度の記録が無い
        // 古い記録は重み1.0として扱われるため、従来の挙動を壊さない。
        const fitted = fitWeightsGradientDescent(fitSet, currentWeights, trustOpts);

        // ---- 候補③(ご指示⑧): 実測で「有害」と出た特徴量を外した候補 ----
        // 第8次監査(Low)の修正: 候補の選定を全データ(検証用込み)で行うと、
        // 検証用でたまたま悪く見えた特徴量の0化候補が同じ検証用の関門を通り
        // やすくなる選択バイアスがあった。候補の選定は**学習用データのみ**で行い、
        // 検証用データは関門(採否判定)でだけ使う(表示用のレポートは全データのまま)。
        const effectivenessForCandidates = computeFeatureEffectiveness(fitSet, currentWeights, trustOpts);
        const ablationCandidates = buildAblationCandidates(effectivenessForCandidates, currentWeights);

        const allCandidates = [
          ...gridCandidates.map((w) => ({ w, method: "grid_search_v1" })),
          ...(fitted ? [{ w: fitted, method: "gradient_descent_v2" }] : []),
          ...ablationCandidates.map((c) => ({ w: c.w, method: c.method })),
        ];

        let best = null;
        weightGateToday.candidates = allCandidates.length;
        for (const c of allCandidates) {
          const trainScore = scoreOn(fitSet, c.w);
          const validScore = scoreOn(validSet, c.w);
          if (!trainScore || !validScore) continue;
          const trainLoss = lossOn(fitSet, c.w);
          const validLoss = lossOn(validSet, c.w);
          // 関門の判定は純関数(predictionModel.decideWeightGate)に切り出してテストする
          const gate = decideWeightGate({
            baseTrainAccuracy: baseTrain.accuracy, baseValidAccuracy: baseValid.accuracy,
            trainAccuracy: trainScore.accuracy, validAccuracy: validScore.accuracy,
            baseTrainLoss, baseValidLoss, trainLoss, validLoss,
            mode: GATE_MODE, minLogLossGain: GATE_MIN_LOGLOSS_GAIN, accuracyTolerancePt: GATE_ACC_TOL,
          });
          if (!gate) continue;
          weightGateToday.passed++;
          // 選び方: 検証LogLossが小さい順(測れなければ従来どおり検証的中率が高い順)
          const better = !best
            || (Number.isFinite(validLoss) && Number.isFinite(best.validLoss)
              ? (validLoss < best.validLoss - 1e-9 || (Math.abs(validLoss - best.validLoss) <= 1e-9 && validScore.accuracy > best.validScore.accuracy))
              : validScore.accuracy > best.validScore.accuracy);
          if (better) best = { ...c, trainScore, validScore, trainLoss, validLoss, gate };
        }

        if (best) {
          const r4 = (x) => (Number.isFinite(x) ? Math.round(x * 10000) / 10000 : null);
          weightGateToday.adoptedGate = best.gate;
          weightGateToday.bestValidLogLoss = r4(best.validLoss);
          weightGateToday.bestValidAccuracyPct = best.validScore.accuracy;
          const ok = await adopt(best.w, best.method,
            best.gate === "accuracy"
              ? `学習用${fitSet.length}件で${baseTrain.accuracy}%→${best.trainScore.accuracy}%、` +
                `取り置いた検証用${validSet.length}件でも${baseValid.accuracy}%→${best.validScore.accuracy}%と改善したため採用しました。`
              : `取り置いた検証用${validSet.length}件でLogLossが${r4(baseValidLoss)}→${r4(best.validLoss)}へ下がり(学習用${fitSet.length}件も${r4(baseTrainLoss)}→${r4(best.trainLoss)})、` +
                `的中率も検証用${baseValid.accuracy}%→${best.validScore.accuracy}%・学習用${baseTrain.accuracy}%→${best.trainScore.accuracy}%と許容幅(−${GATE_ACC_TOL}pt)の中に収まったため採用しました(確率の質を上げる更新)。`,
            { oldLogLoss: r4(baseValidLoss), newLogLoss: r4(best.validLoss), gate: best.gate });
          if (ok) {
            weightsUpdated = true;
            weightsUpdatedV2 = best.method === "gradient_descent_v2";
            v2AccuracyAfter = best.validScore.accuracy;
            // ---- 2026年8月・ご指示①: 「その学習によって予測がどう変わったか」 ----
            // 直近の検証済み試合に旧重み・新重みの両方で予測を計算し、
            // ホーム勝率±%・引き分け確率±%・期待得点±・自信±% の実測差を保存する。
            try {
              predictionShiftToday = computePredictionShift(usable.slice(-30), currentWeights, best.w);
              if (predictionShiftToday) {
                await upstashCmd(["RPUSH", "learn:weights:impact", JSON.stringify({
                  date: dateKey, at: runAt.toISOString(), method: best.method,
                  weightsVersionFrom: currentWeights.version || 0,
                  weightsVersionTo: (currentWeights.version || 0) + 1,
                  shift: predictionShiftToday,
                })]).catch(() => {});
                await upstashCmd(["LTRIM", "learn:weights:impact", "-30", "-1"]).catch(() => {});
                // Memory Engineの時系列にも「AIの判断が変わった」として残す
                if (thoughtTimeline) {
                  await thoughtTimeline.append("model:weights:beliefs", {
                    kind: "belief",
                    statementJa: predictionShiftToday.summaryJa,
                    evidence: [`重みversion ${(currentWeights.version || 0)}→${(currentWeights.version || 0) + 1}(${best.method})`],
                    at: runAt.toISOString(),
                  }).catch(() => {});
                }
              }
            } catch (e) { errors.push(`prediction_shift_failed:${e.message}`); }
          }
        } else {
          const r4 = (x) => (Number.isFinite(x) ? Math.round(x * 10000) / 10000 : null);
          await upstashCmd(["RPUSH", "learn:weights:history", JSON.stringify({
            date: dateKey, adopted: false, method: "holdout_validated", oldWeights: currentWeights, newWeights: null,
            oldAccuracy: baseValid.accuracy, newAccuracy: null, sampleSize: validSet.length, holdout: canHoldout,
            oldLogLoss: r4(baseValidLoss), gate: GATE_MODE, // v100: 据え置いた日も検証LogLossを残す(推移を追えるように)
            note: canHoldout
              ? `候補${allCandidates.length}件のいずれも関門(検証LogLossが${GATE_MIN_LOGLOSS_GAIN}以上改善し的中率を−${GATE_ACC_TOL}pt以上落とさない、または的中率が学習用・検証用の両方で改善)を通らなかったため、重みは変更しませんでした(検証用${validSet.length}件: LogLoss ${r4(baseValidLoss)}・的中率${baseValid.accuracy}%)。`
              : "検証用に取り置けるだけのデータがまだ無いため、慎重を期して重みは変更しませんでした。",
          })]).catch(() => {});
        }
      } else {
        // 重みを見直せなかった場合。黙って何もしないと「学習が動いていない」のか
        // 「動いた結果変更なし」なのか区別できないため、**本当の理由**を必ず残す。
        // 第6次監査の指摘への対応: 従来はどの理由でも一律に
        // 「拡張特徴量がまだ含まれていないため」と記録しており、
        // 健康診断の画面が誤った原因を表示していた。
        const skipReason = !usable.length
          ? { method: "skipped_no_v2_records", note: "予測の記録に拡張特徴量(features)がまだ含まれていないため、現在の予測モデルでの検証ができませんでした。新しい形式で記録された予測が溜まり次第、自動的に再開します。" }
          : !canHoldout
            ? { method: "skipped_insufficient_holdout", note: `検証用に取り置けるだけのデータがまだありません(検証可能な記録${usable.length}件)。同じデータで探して同じデータで採点すると「たまたま当たっただけ」を改善と誤認するため、慎重を期して重みは変更していません。` }
            : { method: "skipped_not_scorable", note: "検証データの採点ができなかったため、重みは変更していません。" };
        await upstashCmd(["RPUSH", "learn:weights:history", JSON.stringify({
          date: dateKey, adopted: false, method: skipReason.method,
          oldWeights: currentWeights, newWeights: null,
          oldAccuracy: v1Reference ? v1Reference.accuracy : null, newAccuracy: null,
          sampleSize: usable.length, holdout: canHoldout,
          note: skipReason.note,
        })]).catch(() => {});
      }
      if (v1Reference) {
        // 旧v1モデルの数字は参考値であることを記録に残す(表示には使わない)
        v1BacktestReference = v1Reference.accuracy;
      }
      await upstashCmd(["LTRIM", "learn:weights:history", "-30", "-1"]).catch(() => {});
    } catch (e) {
      // 学習に失敗しても、その日の知識・成長ログは必ず残す
      errors.push(`weight_learning_failed:${e && (e.code || e.message)}`);
    }
  }

  await stage("④-b 過去試合によるモデル調整(バックテスト)");
  // ---- ④-b 過去試合によるモデル調整(2026年8月・共同開発者レビュー対応) ----
  //   上の重み学習は「自社が予測した試合」だけを使うため、本番でも36件しか
  //   貯まらず、11特徴量のうち10個の重みが初期値0のままだった。
  //   モデルの学習に必要なのは「自分が予測したか」ではなく
  //   「特徴量と結果のペア」なので、過去シーズンの実試合を取得して使う
  //   (Backfill / Historical Training)。5リーグ×3シーズン=約15リクエストで
  //   数千試合。ここで λ の独立化(和の重み)と Dixon-Coles の ρ を学習し、
  //   **多指標のバックテストで改善したときだけ採用する。**
  let modelTuning = null;
  try {
    // ---- 2026年8月・検証で判明した二重実行の無駄への対処 ----
    //   本番の日次学習は1日2本(4:17と8:43)動き、どちらも同じ日付キーになる。
    //   このステージは3,800件のデータに対して64通りの総当たり探索を行うため、
    //   2回目は同じ答えを出すためだけに数秒のCPUと Redis 書き込みを使い、
    //   learn:modeltuning:log に同じ日付の記録が二重に積まれていた。
    //   1日1回だけ実行する(採用済みの重みはその日じゅう有効なので劣化しない)。
    const tunedKey = `learn:modeltuning:ran:${dateKey}`;
    // v57: クラブElo履歴バックフィルの結果(growthLogで開示)
    const alreadyTuned = upstashEnabled ? await upstashGetJSON(tunedKey).catch(() => null) : null;
    if (alreadyTuned && alreadyTuned.ranAt) {
      modelTuning = {
        ...alreadyTuned.result,
        ran: false, skippedSameDay: true,
        reasonJa: `本日${String(alreadyTuned.ranAt).slice(11, 16)}(UTC)に実行済みのため、過去試合によるモデル調整は再実行しませんでした(同じデータで同じ答えになるため)。`,
      };
    } else {
      // v97: 読めなかった日は初期重みを「現在の重み」と誤認して上書きしないよう、調整を見送る
      const tuneRead = await readWeightsStrict();
      if (!tuneRead.ok) throw new Error(`weights_read_failed:${tuneRead.error}(保存済みの重みを読み出せなかったため見送り)`);
      const storedForTune = tuneRead.weights;
      const baseForTune = { ...EXTENDED_DEFAULT_WEIGHTS, ...DEFAULT_WEIGHTS, ...(storedForTune || {}) };
      // ---- v57: xGの前向き収集(昨日ぶん)と、日付+チームIDで引くlookup ----
      try {
        const yesterday = new Date(runAt.getTime() - 86400000).toISOString().slice(0, 10);
        const seasonGuess = (runAt.getUTCMonth() + 1) >= 7 ? runAt.getUTCFullYear() : runAt.getUTCFullYear() - 1;
        xgCollectResult = await xgCollectMod.collectRecentXg(
          { callApiFootball, upstashGetJSON, upstashSetJSON, apiBudget, upstashCmd }, // v97: 読み出し失敗の区別用
          { leagueIds: activeLeagueIds(), season: seasonGuess, dateStr: yesterday, nowIso: runAt.toISOString(), // v102 ★2: 照合に通って学習に使っているリーグだけ
            // v105: リーグごとのシーズン(暦年のリーグの 1〜6月は、空ならほかの年でも引く。その日の試合はどれか1つのシーズンにしか無い)
            seasonsOf: (lg) => seasonRule.seasonCandidatesForDate(lg, Date.parse(`${yesterday}T12:00:00Z`), leagueSeasonOf) });
      } catch (e) {
        errors.push(`xg_collect_failed:${String((e && e.message) || e).slice(0, 40)}`);
      }
      let xgLookup = null;
      try {
        const xgMapSaved = upstashEnabled ? await upstashGetJSON(xgCollectMod.XG_MAP_KEY).catch(() => null) : null;
        if (xgMapSaved && xgMapSaved.entries && Object.keys(xgMapSaved.entries).length) {
          xgLookup = xgCollectMod.makeXgLookup(xgMapSaved);
          xgForwardStats = xgCollectMod.summarizeXgMap(xgMapSaved); // v108: 使えない組([0, 0] など)が何件あるかを残す(学習には使わない)
        }
      } catch (e) { warn("xg_lookup_failed", e); } // xGはあくまで追加材料。無くても学習は従来どおり進む(v92: 痕跡は残す)
      // ---- v57: クラブEloの履歴(一度きりのバックフィル)と、当時のEloを引くlookup ----
      //   名簿(レーティングのnamesById→learn:teamnames)が揃っていれば約190クラブの
      //   履歴CSVを一度だけ取得して保存する(150ms間隔・失敗クラブは正直に記録)。
      let clubEloLookup = null;
      try {
        let ceHist = upstashEnabled ? await upstashGetJSON(clubEloMod.HIST_KEY).catch(() => null) : null;
        if (!ceHist || !ceHist.byTeamId || !Object.keys(ceHist.byTeamId).length) {
          const teamsForElo = [];
          const nm = (teamRatingsData && teamRatingsData.namesById) || {};
          for (const id of Object.keys(nm)) teamsForElo.push({ id: Number(id), name: nm[id] });
          if (!teamsForElo.length && upstashEnabled) {
            const tn = (await upstashGetJSON("learn:teamnames").catch(() => null)) || {};
            for (const id of Object.keys(tn)) teamsForElo.push({ id: Number(id), name: tn[id] });
          }
          if (clubEloDailyRows.length === 0) {
            // v69: 日次一覧すら取れない日は、同じホストへの約190回の履歴取得も無駄
            //   (本番実測: 無応答ホストへの連続タイムアウトで朝の学習が62分に膨張)。
            clubEloBackfillResult = { ran: false, reasonJa: "日次のElo一覧が取得できない日(ホスト無応答)のため、履歴の取得は見送りました。回復した日に自動で試します。" };
          } else if (teamsForElo.length >= 20) {
            clubEloBackfillResult = await clubEloMod.backfillHistory(
              { upstashCmd, upstashGetJSON, upstashSetJSON }, // v73: 内蔵トランスポート使用

              teamsForElo, runAt.getTime() - Math.round(3.3 * 365 * 86400000), runAt.getTime());
            if (clubEloBackfillResult && clubEloBackfillResult.ran) {
              ceHist = await upstashGetJSON(clubEloMod.HIST_KEY).catch(() => null);
            }
          } else {
            clubEloBackfillResult = { ran: false, reasonJa: "チーム名簿がまだ無いため見送り(名簿が揃うと自動実行)。" };
          }
        }
        if (ceHist && ceHist.byTeamId) clubEloLookup = clubEloMod.makeHistoryLookup(ceHist);
      } catch (e) {
        errors.push(`clubelo_hist_failed:${String((e && e.message) || e).slice(0, 40)}`);
      }
      // v102(B): 過去試合で通った重みを、自社予想の記録(本番と同じ特徴量)でも悪化しないか確かめるために渡す
      let guardRecords = [];
      try { guardRecords = (await loadRecentRecordsOnce()).filter((r) => r && r.actualWinner && r.features); }
      catch (e) { warn("corpus_guard_records_read_failed", e); }
      // ---- v102.1(本番の実測 11/18 を受けた修正): ④-b には「実行中の記憶(runMemo)」を通さない呼び出しを渡す ----
      //   過去試合の取り直し(31大会×5シーズン = 155回の問い合わせ)とリーグの照合は、1回の実行の中で同じ問い合わせを繰り返さない。
      //   それなのに実行中の記憶が、取り直した全シーズンぶんの生の応答(本番 11/18 は 42,654試合。同じ形の合成データで測ると 約55MB)を学習の終わりまで抱えていた。
      //   取り直しの日(3日に1回)だけ、重みの検証の直前の使用量がそのぶん多かった(11/18 の本番: 検証の前に 152MB / 上限 268MB)。
      //   取得するデータ・回数・予算の数え方は変わらない(記憶を通さないだけ)。
      // ---- v105: A が採用した変更の前の重み(learn:weights:pendingA)。いま保存されている重みが、その採用のものであるときだけ使う ----
      //   A の採用のあとに別の変更(B・ブレンド・挑戦者)が入っていたら、A の変更だけを切り分けられないので確かめない(印は消す)。
      let preAForTune = null, aPending = null;
      if (upstashEnabled) {
        try {
          const rawP = await upstashCmd(["GET", A_PENDING_KEY]);
          aPending = rawP ? (typeof rawP === "object" ? rawP : JSON.parse(rawP)) : null;
        } catch (e) { warn("a_pending_read_failed", e); aPending = null; }
        if (aPending && aPending.preWeights && Number(aPending.postVersion) === Number(baseForTune.version || 0)) {
          preAForTune = { ...EXTENDED_DEFAULT_WEIGHTS, ...DEFAULT_WEIGHTS, ...aPending.preWeights };
        } else if (aPending) {
          warn(`a_pending_stale:${aPending.postVersion}:${baseForTune.version || 0}`);
          await upstashCmd(["DEL", A_PENDING_KEY]).catch((e) => warn("a_pending_del_failed", e));
          aPending = null;
        }
      }
      // ---- v108: xG の過去ぶん(learning/xgHistory.js)。④-b が学習の材料を読み込んだあとに、行の一覧を渡して呼ぶ ----
      //   保存してあるぶんを読み、足りない試合を今夜の上限まで取りに行き、「試合の番号で xG を引く関数」を返す(止めてある・読めなかった晩は null)。
      //   問い合わせは「実行中の記憶」を通さない(1回の応答が大きい。抱えたままにしない)。
      const xgHistoryDep = upstashEnabled ? async (rows) => {
        const out = await xgHistory.runNightly({ upstashCmd, callApiFootball: rawCallApiFootball, apiBudget, heartbeat, warn, breathe: breath.breathe }, rows, { forwardLookup: xgLookup, nowIso: runAt.toISOString() });
        xgHistoryToday = out.summary;
        return out.lookup;
      } : null;
      // v106: リーグごとの今のシーズンの表(= いま学習の材料にある、いちばん新しいシーズン)の番号も、その日に見た番号に足す
      //   (取り直しの日に、そのリーグの試合が1つも見えなくても、いちど材料に入った今季を取りこぼさない)
      seasonRule.noteSeasonsFromTable(seasonsSeenToday, seasonNowSaved, runAt);
      const tuneDeps = { upstashEnabled, upstashCmd, upstashGetJSON, upstashSetJSON, xgHistory: xgHistoryDep, callApiFootball: rawCallApiFootball, apiBudget, heartbeat, clubEloLookup, xgLookup, noteWarning: warn };
      modelTuning = await tuneModelOnHistory(tuneDeps, baseForTune, runAt, { dateKey, guardRecords, preA: preAForTune, observedSeasons: seasonsSeenToday });
      // v105: 確かめた(通った・取り消した)ら印を消す。確かめられなかった回(検証を見送った回など)は残し、次の ④-b で確かめる
      if (upstashEnabled && aPending && modelTuning && modelTuning.aCheck && modelTuning.aCheck.checked === true) {
        await upstashCmd(["DEL", A_PENDING_KEY]).catch((e) => warn("a_pending_del_failed", e));
      }
      if (modelTuning && modelTuning.aCheck) modelTuning.aCheck.method = aPending ? (aPending.method || null) : null;
      // v105: 取り消しを保存できた回は、重みの変更履歴にも残す(画面の「AIが実際に学習して変更した内容」に出す)
      const aRevertedSaved = !!(modelTuning && modelTuning.aCheck && modelTuning.aCheck.reverted && modelTuning.aCheck.saved === true);
      if (upstashEnabled && aRevertedSaved && !modelTuning.adopted) {
        try {
          const ac = modelTuning.aCheck;
          await upstashCmd(["RPUSH", "learn:weights:history", JSON.stringify({
            date: dateKey, adopted: true, method: "corpus_check_revert",
            oldWeights: baseForTune, newWeights: preAForTune,
            oldLogLoss: ac.postLogLoss ?? null, newLogLoss: ac.preLogLoss ?? null, oldAccuracy: ac.accPostPct ?? null, newAccuracy: ac.accPrePct ?? null,
            sampleSize: ac.n ?? null, holdout: true, source: "corpus", note: ac.reasonJa || null,
          })]);
          await upstashCmd(["LTRIM", "learn:weights:history", "-30", "-1"]);
        } catch (e) { warn("a_revert_history_failed", e); }
      }
      // ---- v102(B): 過去試合での採用を、重みの変更履歴にも残す ----
      //   これまで ④-b の採用は調整の履歴(learn:tuning:log)にしか残らず、画面の「AIが実際に学習して変更した内容」
      //   (learn:weights:history から作る)に出なかった。過去試合が主な教材になるので、同じ場所で見えるようにする。
      if (upstashEnabled && modelTuning && modelTuning.ran === true && modelTuning.adopted === true && modelTuning.newParams) {
        try {
          const cvS = modelTuning.cv || null;
          await upstashCmd(["RPUSH", "learn:weights:history", JSON.stringify({
            date: dateKey, adopted: true, method: modelTuning.method || "corpus_cv",
            // v105: A の変更を取り消した回は、取り消したあとの重みが土台(新しい重みも、その土台から学んだもの)
            oldWeights: baseForTune, newWeights: { ...((modelTuning.aCheck && modelTuning.aCheck.reverted && preAForTune) ? preAForTune : baseForTune), ...modelTuning.newParams },
            ...((modelTuning.aCheck && modelTuning.aCheck.reverted) ? { aReverted: true, aCheckNote: modelTuning.aCheck.reasonJa || null } : {}),
            oldAccuracy: cvS ? (cvS.accBasePct ?? null) : ((modelTuning.oldEval && modelTuning.oldEval.accuracyPct) ?? null),
            newAccuracy: cvS ? (cvS.accCandPct ?? null) : ((modelTuning.newEval && modelTuning.newEval.accuracyPct) ?? null),
            oldLogLoss: cvS ? (cvS.baseLogLoss ?? null) : ((modelTuning.oldEval && modelTuning.oldEval.logLoss) ?? null),
            newLogLoss: cvS ? (cvS.candLogLoss ?? null) : ((modelTuning.newEval && modelTuning.newEval.logLoss) ?? null),
            sampleSize: cvS ? (cvS.n ?? null) : (modelTuning.testSize ?? null),
            holdout: true, ...(cvS ? { gate: "cv", cv: { folds: cvS.folds, pooledGain: cvS.pooledGain, pooledSe: cvS.pooledSe, z: cvS.z, accDeltaPt: cvS.accDeltaPt, positiveFolds: cvS.positiveFolds, foldsWithCandidate: cvS.foldsWithCandidate } } : {}),
            source: "corpus", note: modelTuning.reasonJa || null,
          })]);
          await upstashCmd(["LTRIM", "learn:weights:history", "-30", "-1"]);
        } catch (e) { warn("corpus_weights_history_failed", e); }
      }
      // ---- v103 ★5: リーグ群別の引き分けの調整を変えた回(始めた・値を更新した・やめた)は、重みの変更履歴にも残す ----
      if (upstashEnabled && modelTuning && modelTuning.ran === true && modelTuning.drawByLeague && modelTuning.drawByLeague.saved === true) {
        try {
          const dl = modelTuning.drawByLeague;
          const cvR = (dl.cv && dl.cv.rho) || null;
          await upstashCmd(["RPUSH", "learn:weights:history", JSON.stringify({
            date: dateKey, adopted: true, method: "draw_by_league",
            oldWeights: {}, newWeights: {},
            oldLogLoss: cvR ? (cvR.baseLogLoss ?? null) : null, newLogLoss: cvR ? (cvR.candLogLoss ?? null) : null,
            sampleSize: cvR ? (cvR.n ?? null) : null, holdout: true, gate: "cv", source: "corpus",
            drawByLeague: { change: dl.change, rhoOffset: dl.rhoOffset, band: dl.band },
            note: dl.reasonJa || null,
          })]);
          await upstashCmd(["LTRIM", "learn:weights:history", "-30", "-1"]);
        } catch (e) { warn("draw_weights_history_failed", e); }
      }
      if (upstashEnabled) {
        await upstashCmd(["SET", tunedKey, JSON.stringify({
          ranAt: runAt.toISOString(),
          result: { adopted: !!(modelTuning && modelTuning.adopted), reasonJa: modelTuning && modelTuning.reasonJa },
        }), "EX", String(3 * 86400)]).catch(() => {});
      }
    }
  } catch (e) {
    errors.push(`model_tuning_failed:${e && (e.code || e.message)}`);
    modelTuning = { ran: false, adopted: false, reasonJa: `過去試合によるモデル調整でエラーが発生しました(${e && e.message})。` };
  }

  // ---- v50「市場ブレンド」の学習(オッズ付きの答え合わせ済み記録から) ----
  //   最終確率にどれだけ市場を混ぜるか(w)を、実測のホールドアウト検証で決める。
  //   関門を通らなければ w は変えない(以前採用したwが実測で不利になれば0へ戻す)。
  let marketBlendFitToday = null;
  try {
    const recentForBlend = await loadRecentRecordsOnce();
    // v102: 「いま使っている比率」を先に読んで、学習に渡す(迷ったら現状維持の基準にするため)。
    //   v97: 読めなかった日は {} と見なさない(他の重みが初期値で上書きされるため)。読めなかったら反映はしない
    let blendRead = null, blendReadError = null;
    if (upstashEnabled) {
      blendRead = await readWeightsStrict();
      if (!blendRead.ok) blendReadError = blendRead.error || "unknown";
    }
    const storedBeforeFit = (blendRead && blendRead.ok && blendRead.weights) || {};
    const fitB = fitMarketBlend(recentForBlend, { currentW: Number.isFinite(storedBeforeFit.marketBlend) ? storedBeforeFit.marketBlend : 0 });
    marketBlendFitToday = blendReadError
      ? { ...fitB, saved: false, reasonJa: `${fitB.reasonJa || ""}(保存済みの重みを読み出せなかったため、今回は反映していません)` }
      : fitB;
    const MIN_SAMPLES_FOR_BLEND_CHANGE = 40;
    // 従来どおり: 反映できる件数があるのに重みを読めなかった日は、失敗として記録に残す
    if (blendReadError && fitB && fitB.samples >= MIN_SAMPLES_FOR_BLEND_CHANGE) {
      throw new Error(`weights_read_failed:${blendReadError}(保存済みの重みを読み出せなかったため見送り)`);
    }
    if (upstashEnabled && !blendReadError && fitB && fitB.samples >= MIN_SAMPLES_FOR_BLEND_CHANGE) {
      const storedNow = storedBeforeFit;
      const currentW = Number.isFinite(storedNow.marketBlend) ? storedNow.marketBlend : 0;
      const newW = fitB.adopted ? fitB.w : 0;
      if (Math.abs(newW - currentW) >= 0.005) {
        const merged = { ...EXTENDED_DEFAULT_WEIGHTS, ...storedNow, marketBlend: newW, version: (storedNow.version || 0) + 1, updatedAt: runAt.toISOString() };
        if (isSaneWeights(merged)) {
          const okSave = await upstashSetJSON("learn:weights", merged);
          if (okSave !== false) {
            await upstashCmd(["RPUSH", "learn:weights:history", JSON.stringify({
              date: dateKey, adopted: true, method: "market_blend",
              oldWeights: { marketBlend: currentW }, newWeights: { marketBlend: newW },
              sampleSize: fitB.samples, note: fitB.reasonJa,
            })]).catch(() => {});
            marketBlendFitToday = { ...fitB, saved: true, fromW: currentW, toW: newW };
          } else {
            marketBlendFitToday = { ...fitB, saved: false, reasonJa: `${fitB.reasonJa || ""}(ただし保存に失敗したため反映されていません)` };
          }
        }
      }
    }
  } catch (e) {
    errors.push(`market_blend_fit_failed:${e && (e.code || e.message)}`);
  }

  // ---- v79(2026年9月1日・利用者の承認 案6): 「2つ目の意見」ブレンドの学習 ----
  //   API-Football予想つきで答え合わせ済みの記録から、混合比 w(weights.apifbBlend)を
  //   ホールドアウト検証で学習する。市場ブレンド(上)と完全に同じ門番方式:
  //   検証で改善しなければ w は変えない(以前採用した w が不利になれば0へ戻す)。
  let apifbBlendFitToday = null;
  try {
    const recentForApifb = await loadRecentRecordsOnce();
    const fitA = fitSecondOpinionBlend(recentForApifb);
    apifbBlendFitToday = fitA;
    const MIN_SAMPLES_FOR_APIFB_CHANGE = 40;
    if (upstashEnabled && fitA && fitA.samples >= MIN_SAMPLES_FOR_APIFB_CHANGE) {
      // v97: 読めなかった日は {} と見なさない(他の重みが初期値で上書きされるため)
      const apifbRead = await readWeightsStrict();
      if (!apifbRead.ok) throw new Error(`weights_read_failed:${apifbRead.error}(保存済みの重みを読み出せなかったため見送り)`);
      const storedNow = apifbRead.weights || {};
      const currentW = Number.isFinite(storedNow.apifbBlend) ? storedNow.apifbBlend : 0;
      const newW = fitA.adopted ? fitA.w : 0;
      if (Math.abs(newW - currentW) >= 0.005) {
        const merged = { ...EXTENDED_DEFAULT_WEIGHTS, ...storedNow, apifbBlend: newW, version: (storedNow.version || 0) + 1, updatedAt: runAt.toISOString() };
        if (isSaneWeights(merged)) {
          const okSave = await upstashSetJSON("learn:weights", merged);
          if (okSave !== false) {
            await upstashCmd(["RPUSH", "learn:weights:history", JSON.stringify({
              date: dateKey, adopted: true, method: "apifb_blend",
              oldWeights: { apifbBlend: currentW }, newWeights: { apifbBlend: newW },
              sampleSize: fitA.samples, note: fitA.reasonJa,
            })]).catch(() => {});
            apifbBlendFitToday = { ...fitA, saved: true, fromW: currentW, toW: newW };
          } else {
            apifbBlendFitToday = { ...fitA, saved: false, reasonJa: `${fitA.reasonJa || ""}(ただし保存に失敗したため反映されていません)` };
          }
        }
      }
    }
  } catch (e) {
    errors.push(`apifb_blend_fit_failed:${e && (e.code || e.message)}`);
  }

  // ---- v101 ★4「確率の鋭さ(較正)」の学習 ----
  //   答え合わせ済みの記録(生の最終確率と実結果)から、状況別(オッズあり/なし)の温度 T を
  //   ホールドアウト検証で学習し、関門(検証 LogLoss が 0.002 以上改善・偶然の範囲を超える)を
  //   通ったレジームだけ採用する。結果は毎晩保存し、翌日の予測(③)が読む。
  //   採用の有無にかかわらず、学習の経過(T・検証前後・理由)を成長ログに残す(開示)。
  let probCalibrationToday = null;
  let calibrationModelTonight = null; // v107 案3: 今夜学習した較正モデル(次の晩の予想が使うもの。オッズ無しの試合用の重みの判定で使う)
  try {
    const recentForCal = await loadRecentRecordsOnce();
    if (recentRecordsReadFailed) {
      // v107: 答え合わせの記録を読めなかった晩は、学習し直さない(読めなかった晩の一覧は空。空の一覧で学習すると「件数不足」になり、
      //   採用済みの温度を T=1 で上書きしてしまう)。保存してあるモデル(今夜の予想にも使ったもの)のまま。
      warn("calibration_fit_skipped_records_read_failed");
      calibrationModelTonight = calibrationModelOnce;
      probCalibrationToday = {
        fitted: false, saved: false, appliedToday: calibrationAppliedToday,
        ...probCalibration.summarizeModel(calibrationModelOnce),
        skippedReasonJa: "答え合わせの記録を読み出せなかったため、今夜は較正の学習を見送りました(前の晩までのモデルのまま)。",
      };
    } else {
      const calModel = probCalibration.fitCalibrationModel(recentForCal, { nowIso: runAt.toISOString() });
      calibrationModelTonight = calModel;
      let saved = false;
      if (upstashEnabled) {
        const okSave = await upstashSetJSON(probCalibration.MODEL_KEY, calModel);
        saved = okSave !== false;
        if (!saved) errors.push("calibration_model_save_failed");
      }
      probCalibrationToday = {
        fitted: true, saved, appliedToday: calibrationAppliedToday,
        ...probCalibration.summarizeModel(calModel),
      };
    }
  } catch (e) {
    errors.push(`calibration_fit_failed:${e && (e.code || e.message)}`);
    probCalibrationToday = { fitted: false, saved: false, appliedToday: calibrationAppliedToday, available: false, reasonJa: `較正の学習に失敗しました(${String((e && e.message) || e).slice(0, 80)})。` };
  }

  // ---- v104 J「試合内容の予測」の学習 ----
  //   答え合わせ済みの記録(content の λ版/整合版と実スコア)から、①表示元の切り替え(整合版が
  //   試合ごとの Brier 差の z 検定で本当に良いときだけ採用・悪化したら戻す) ②2.5点以上・両チーム
  //   得点の温度較正(v101 と同じ関門)を学習し、翌日の予測(③)が読む learn:content:model に保存する。
  let matchContentToday = null;
  try {
    const recentForContent = await loadRecentRecordsOnce();
    if (recentRecordsReadFailed) {
      // v107: 答え合わせの記録を読めなかった晩は、学習し直さない(読めなかった晩の一覧は空。空の一覧で学習すると「件数不足」になり、
      //   採用済みの温度を上書きしてしまう)。保存してあるモデル(表示元・温度・総得点の見込みの切り替えの状態)のまま、次の晩にやり直す。
      warn("content_fit_skipped_records_read_failed");
      matchContentToday = {
        fitted: false, saved: false, builtToday: contentBuiltToday, levelBuiltToday, marketBuiltToday, ...matchContent.summarizeModel(contentModelOnce),
        skippedReasonJa: "答え合わせの記録を読み出せなかったため、今夜は試合内容モデルの学習を見送りました(前の晩までのモデルのまま)。",
      };
    } else {
      let prevModel = null, prevUnknown = false;
      if (upstashEnabled) {
        try {
          const rawPrev = await upstashCmd(["GET", matchContent.MODEL_KEY]);
          prevModel = rawPrev ? JSON.parse(rawPrev) : null;
        } catch (e) { warn("content_model_prev_read_failed", e); prevModel = contentModelOnce; prevUnknown = contentModelReadFailed; }
      }
      if (prevUnknown) {
        // v107: ③の前にも、ここでも、前の晩のモデルを読めなかった晩は、学習し直して保存しない(前の晩の状態が分からないまま保存すると、
        //   表示元・総得点の見込みの切り替えの状態を「使っていない」で上書きしてしまう)。次の晩にやり直す。
        matchContentToday = {
          fitted: false, saved: false, builtToday: contentBuiltToday, levelBuiltToday, marketBuiltToday, available: false,
          skippedReasonJa: "保存してある試合内容モデルを読み出せなかったため、今夜は学習を見送りました(保存してあるモデルは変えません)。",
        };
      } else {
        // v107: 表示の切り替え(総得点の見込みを合わせた分布・市場の総得点)は、③の前に今夜すでに判定してある(contentDecisionsOnce)。
        //   それをそのまま保存する(予想に使った判定と、保存する判定を食い違わせない)。今夜判定していなければ、前の晩の状態を引き継ぐ。
        const cm = await breath.runAsync(matchContent.fitContentModelGen(recentForContent, { prevModel, nowIso: runAt.toISOString(), decisions: contentDecisionsOnce }));
        let saved = false;
        if (upstashEnabled) {
          const okSave = await upstashSetJSON(matchContent.MODEL_KEY, cm);
          saved = okSave !== false;
          if (!saved) errors.push("content_model_save_failed");
        }
        matchContentToday = { fitted: true, saved, builtToday: contentBuiltToday, levelBuiltToday, marketBuiltToday, ...matchContent.summarizeModel(cm) };
      }
    }
  } catch (e) {
    errors.push(`content_fit_failed:${e && (e.code || e.message)}`);
    matchContentToday = { fitted: false, saved: false, builtToday: contentBuiltToday, levelBuiltToday, marketBuiltToday, available: false, reasonJa: `試合内容モデルの学習に失敗しました(${String((e && e.message) || e).slice(0, 80)})。` };
  }

  // ---- v104.1 K「確信ピック」の学習 ----
  //   答え合わせ済み・対象内(公式戦かつ学習済みの大会)の記録から、S の境(その境以上の予想の的中率が
  //   目標75%に届く、いちばん低い境)を時系列ホールドアウトで選び、翌日の予測(③)が読む
  //   learn:tiers:model に保存する。境が動かなくても、今の境を過去に当てはめたランク別の実測(表)は毎晩更新する。
  let confidenceTiersToday = null;
  try {
    const recentForTiers = await loadRecentRecordsOnce();
    let prevTierModel = tierModelOnce;
    if (upstashEnabled) {
      try {
        const rawPrev = await upstashCmd(["GET", confidenceTiers.MODEL_KEY]);
        prevTierModel = rawPrev ? JSON.parse(rawPrev) : null;
      } catch (e) { warn("tier_model_prev_read_failed", e); prevTierModel = tierModelOnce; }
    }
    const tm = confidenceTiers.fitTierModel(recentForTiers, { prevModel: prevTierModel, nowIso: runAt.toISOString(), calibrationMap: displayCalibrationMapOnce });
    let saved = false;
    if (upstashEnabled) {
      const okSave = await upstashSetJSON(confidenceTiers.MODEL_KEY, tm);
      saved = okSave !== false;
      if (!saved) errors.push("tier_model_save_failed");
    }
    confidenceTiersToday = { fitted: true, saved, stampedToday: { ...tiersStampedToday }, ...confidenceTiers.summarizeModel(tm) };
  } catch (e) {
    errors.push(`tier_fit_failed:${e && (e.code || e.message)}`);
    confidenceTiersToday = { fitted: false, saved: false, stampedToday: { ...tiersStampedToday }, available: false, reasonJa: `自信ランクの学習に失敗しました(${String((e && e.message) || e).slice(0, 80)})。` };
  }

  // ---- v103 D「挑戦者モデル」: 交代の判定 → 交代、または今夜の学習(関門なし) ----
  //   王者の今夜の学習(④・④-b・ブレンド)がすべて終わったあとに行う。失敗しても、その日の知識・成長ログは必ず残す。
  let challengerToday = null;
  try {
    let recentForChallenger = [], challengerRecordsReadFailed = false;
    try { recentForChallenger = await loadRecentRecordsOnce(); }
    catch (e) { challengerRecordsReadFailed = true; warn("challenger_recent_records_read_failed", e); }
    if (recentRecordsReadFailed && !challengerRecordsReadFailed) { challengerRecordsReadFailed = true; warn("challenger_recent_records_read_failed"); }
    challengerToday = await challengerMod.runNightly(
      { upstashEnabled, upstashCmd, upstashSetJSON, warn },
      {
        runAt, dateKey, recentRecords: recentForChallenger, recordsReadFailed: challengerRecordsReadFailed, sampleWeightOf,
        corpus: (modelTuning && modelTuning.ungated) || null,
        drawTable: (modelTuning && modelTuning.ran === true) ? modelTuning.drawFittedTable : undefined,
        stampedToday: challengerStampedToday, scoredToday: challengerScoredToday,
        pipelineChecked: challengerPipelineChecked, pipelineMismatch: challengerPipelineMismatch,
      });
    if (challengerToday && challengerToday.promotedToday) weightsUpdated = true;
    if (challengerToday && challengerToday.available && upstashEnabled) {
      const prom = await challengerMod.readPromotions({ upstashEnabled, upstashCmd }, 10);
      challengerToday.promotions = prom.items;
      if (prom.readFailed) { challengerToday.promotionsReadFailed = true; warn("challenger_promotions_read_failed"); }
    }
  } catch (e) {
    errors.push(`challenger_failed:${e && (e.code || e.message)}`);
    challengerToday = { available: false, reasonJa: `挑戦者モデルの処理でエラーが発生しました(${String((e && e.message) || e).slice(0, 80)})。` };
  }

  // ---- v107 案3「オッズの無い試合には、過去試合で学んだ重みを使う」: 毎晩の判定(次の晩の予想 ③ が読む) ----
  //   王者の今夜の学習・挑戦者の交代がすべて終わったあとの重み(learn:weights)と、今夜の学習Bが交差検証を通した重みを、
  //   答え合わせ済みの「オッズの無かった試合」で比べる。前の晩の状態・記録・いまの重みのどれかを読めなかった晩は判定しない(前の状態のまま)。
  let noOddsToday = null;
  try {
    let recentForNoOdds = [], noOddsRecordsReadFailed = false;
    try { recentForNoOdds = await loadRecentRecordsOnce(); }
    catch (e) { noOddsRecordsReadFailed = true; warn("no_odds_records_read_failed", e); }
    // v108: 一覧から外れた古い記録のうち、オッズの無かった試合を前につなぐ(件数が増える = 判定と、リーグごとの安全弁が確かになる)
    let noOddsFromExperience = (!noOddsRecordsReadFailed && experienceOlderNoOdds && experienceOlderNoOdds.length) ? experienceOlderNoOdds.length : 0;
    const recentOnlyForNoOdds = recentForNoOdds; // 一覧だけ(古い記録を足した判定が失敗したときの、やり直し用)
    if (noOddsFromExperience) recentForNoOdds = experienceOlderNoOdds.concat(recentForNoOdds);
    if (recentRecordsReadFailed) noOddsRecordsReadFailed = true;
    let mainNow = null, mainReadFailed = false;
    if (upstashEnabled) {
      try {
        const rawW = await upstashCmd(["GET", "learn:weights"]);
        mainNow = rawW ? (typeof rawW === "object" ? rawW : JSON.parse(rawW)) : {};
      } catch (e) { mainReadFailed = true; warn("no_odds_main_weights_read_failed", e); }
    }
    const counts = { usedToday: noOddsUsedToday, altStampedToday: noOddsAltStampedToday, blockedToday: noOddsBlockedToday };
    if (!upstashEnabled) {
      noOddsToday = { evaluated: false, saved: false, ...counts, available: false, skippedReasonJa: "保存先が設定されていないため、オッズ無しの試合用の重みは判定していません。" };
    } else if (storedWeightsReadError || noOddsStateReadFailed || noOddsRecordsReadFailed || mainReadFailed) {
      noOddsToday = { evaluated: false, saved: false, ...counts, ...noOddsWeights.summarizeState(noOddsStateOnce),
        skippedReasonJa: "保存先から、前の晩の状態・自社予想の記録・いまの重みのどれかを読み出せなかったため、今夜はオッズ無しの試合用の重みを判定していません(前の晩の状態のまま)。" };
    } else {
      const corpusTonight = (modelTuning && modelTuning.ungated) || null;
      const evaluateNoOddsWith = (recs) => breath.runAsync(noOddsWeights.evaluateGen(recs, {
        main: mainNow, corpus: corpusTonight, corpusPassed: !!(corpusTonight && corpusTonight.source === "full"),
        prev: noOddsStateOnce, calibrationModel: calibrationModelTonight, nowIso: runAt.toISOString(),
      }));
      let state;
      if (!noOddsFromExperience) state = await evaluateNoOddsWith(recentForNoOdds);
      else {
        // v108: 古い記録を足した判定が失敗したら、一覧だけでやり直す(= v107 と同じ判定。古い記録のせいで、これまで動いていた判定を止めない)
        try { state = await evaluateNoOddsWith(recentForNoOdds); }
        catch (e) {
          warn("no_odds_failed_with_experience", e);
          errors.push(`no_odds_failed_with_experience:${e && (e.code || e.message)}`);
          noOddsFromExperience = 0;
          state = await evaluateNoOddsWith(recentOnlyForNoOdds);
        }
      }
      const okNo = await upstashSetJSON(noOddsWeights.STATE_KEY, state);
      if (okNo === false) errors.push("no_odds_weights_save_failed");
      noOddsToday = { evaluated: true, saved: okNo !== false, ...counts, recordsFromExperience: noOddsFromExperience, ...noOddsWeights.summarizeState(state) };
    }
  } catch (e) {
    errors.push(`no_odds_weights_failed:${e && (e.code || e.message)}`);
    noOddsToday = { evaluated: false, saved: false, usedToday: noOddsUsedToday, altStampedToday: noOddsAltStampedToday, blockedToday: noOddsBlockedToday, available: false };
  }

  // ---- v103 ★6「直前版の昇格」: 公式の予想を直前版に差し替えるかどうかの関門(毎晩判定して保存。直前の観測が読む) ----
  //   前の晩の状態を読めなかった晩は、判定の結果を保存しない(前の状態を、始める条件で上書きしないため)。
  let preKickGateToday = null;
  try {
    let prevGate = null, gateReadFailed = false;
    if (upstashEnabled) {
      try {
        const rawGate = await upstashCmd(["GET", lineupWatchMod.GATE_KEY]);
        prevGate = rawGate ? (typeof rawGate === "object" ? rawGate : JSON.parse(rawGate)) : null;
      } catch (e) { gateReadFailed = true; warn("prekick_gate_read_failed", e); }
    }
    let recentForGate = [], gateRecordsReadFailed = false;
    try { recentForGate = await loadRecentRecordsOnce(); }
    catch (e) { gateRecordsReadFailed = true; warn("prekick_gate_records_read_failed", e); }
    if (recentRecordsReadFailed && !gateRecordsReadFailed) { gateRecordsReadFailed = true; warn("prekick_gate_records_read_failed"); }
    // 記録を読めなかった晩は判定しない(「0件」として判定すると、開いている関門が件数不足で閉じてしまう)。前の状態のまま
    const gate = gateRecordsReadFailed
      ? (prevGate && typeof prevGate === "object" ? prevGate : null)
      : lineupWatchMod.evaluatePromotionGate(recentForGate, { nowMs: runAt.getTime(), prev: prevGate });
    let gateSaved = false;
    if (upstashEnabled && !gateReadFailed && !gateRecordsReadFailed) {
      const okGate = await upstashSetJSON(lineupWatchMod.GATE_KEY, gate);
      gateSaved = okGate !== false;
      if (!gateSaved) errors.push("prekick_gate_save_failed");
    }
    preKickGateToday = {
      ...(gateRecordsReadFailed ? { reasonJa: "保存先から自社予想の記録を読み出せなかったため、今回は直前版の関門を判定していません(前回の判定のままです)。" } : {}),
      gate: gate ? { ...gate, saved: gateSaved, ...(gateReadFailed ? { prevReadFailed: true } : {}), ...(gateRecordsReadFailed ? { recordsReadFailed: true } : {}) } : null,
      // 今日答え合わせした試合のうち、公式の予想を直前版に差し替えていた試合と、その的中(直前版 / 朝版)
      resolvedToday: {
        promoted: lineupWatchScored.promoted || 0,
        promotedPreKickHits: lineupWatchScored.promotedPreKickHits || 0,
        promotedMorningHits: lineupWatchScored.promotedMorningHits || 0,
      },
      noteJa: "朝の予想と直前版(確定スタメン+直前オッズ)を同じ試合で採点した直近30日の実測で決めます。始める条件: 200試合以上・Brier の差が偶然でない(z≥1.64)・的中率が朝の予想より高い。続ける条件: 200試合以上・Brier の差がプラス・的中率の差が −0.5pt 以内。差し替えは必ずキックオフ前で、対決のピックが入っている試合は変えません。",
    };
  } catch (e) {
    errors.push(`prekick_gate_failed:${e && (e.code || e.message)}`);
    preKickGateToday = { gate: null, reasonJa: `直前版の関門の判定でエラーが発生しました(${String((e && e.message) || e).slice(0, 80)})。` };
  }

  await stage("⑤ 知識ベース更新と成長ログ");
  // ---- ⑤ 今日の知識ベース更新と成長ログ ----
  // Stage E以降: 「事実」の保存先はKnowledge Engine(knowledgeStore.js)に一本化。
  // 重複した内容(前日と全く同じ事実)は正直に「重複」として扱われ、二重に
  // カウントしない(knowledgeStore.jsのハッシュベース重複排除による)。
  let knowledgeItemsSavedToday = 0;
  let knowledgeItemsDuplicateToday = 0;
  for (const f of factsToday) {
    try {
      // 第5次監査で発見した「事実の取り違え」の修正:
      //   factsToday には category:"フォーム" と category:"ホームアウェイ差" の
      //   2種類が入るのに、保存時に**全部 recentFormTrend で上書き**していた。
      //   そのためホーム/アウェイの得意不得意という事実が、推論エンジンでは
      //   「直近の調子」の根拠として数えられ、本来の
      //   「ホーム/アウェイ(home_away)」仮説の根拠には一切ならなかった。
      const KNOWLEDGE_CATEGORY_BY_FACT = {
        "ホームアウェイ差": "homeAway",
        "フォーム": "recentFormTrend",
      };
      const saveResult = await saveWithImportance({
        teamEn: f.teamEn, teamJa: f.teamJa,
        category: KNOWLEDGE_CATEGORY_BY_FACT[f.category] || "recentFormTrend", type: "fact",
        statement: f.statement, computedAt: runAt.toISOString(),
      }, { formDelta: Number.isFinite(f.delta) ? f.delta : null });
      if (saveResult.saved) knowledgeItemsSavedToday++;
      else if (saveResult.reason === "DUPLICATE" || saveResult.reason === "DUPLICATE_RELINKED") knowledgeItemsDuplicateToday++;
      // 第7次監査での追加: 保存先の読み取りに失敗した場合(第6次の修正で
      // 「新しい知識」として数えるのはやめたが)、そのまま黙って消えると
      // 「今日は変化が無かった」と区別がつかない。理由として残す。
      else if (saveResult.reason === "LOOKUP_FAILED") errors.push(`knowledge_lookup_failed:${f.teamEn}`);
    } catch (e) {
      errors.push(`knowledge_save_failed:${f.teamEn}:${e.message}`);
    }
  }
  // ①-d(監督交代・補強)、①-e(リーグ単位の順位表・ランキング)は既に個別に
  // 保存済みなので、ここでは「今日追加した知識」の合計件数にだけ加算する
  // (二重保存はしない)。
  knowledgeItemsSavedToday += transferFactsAddedToday + coachChangesDetectedToday + leagueResult.leagueFactsSavedToday + playerResult.playerFactsSavedToday;
  knowledgeItemsDuplicateToday += leagueResult.leagueFactsDuplicateToday + playerResult.playerFactsDuplicateToday;

  // ---- 「昨日より知識が増えていることが分かるようにする」ための集計 ----
  // 全登録クラブ横断で、今日新しく覚えた知識・更新された知識・古くなった
  // (失効した)知識の件数を数える(Knowledge Engine全体、Layer1〜4合算)。
  let knowledgeNewToday = 0;
  let knowledgeUpdatedToday = 0;
  let knowledgeStaleTotal = 0;
  for (const team of REGISTERED_TEAMS) {
    try {
      const diff = await knowledgeStore.getKnowledgeDiffForTeam(team.nameEn, dateKey, runAt.getTime());
      knowledgeNewToday += diff.newItems.length;
      knowledgeUpdatedToday += diff.updatedItems.length;
      knowledgeStaleTotal += diff.staleCount;
    } catch (e) { warn(`knowledge_diff_failed:${team.nameEn}`, e); } // v92: 痕跡は残す
  }

  // ---- Failure Learning(ご要望①): 直近の外れた理由を頻度順に集計する ----
  // 「今日」だけでなく直近の傾向も分かるよう、learn:ownpred:recent(既に
  // failureReasonsを保持している解決済みレコード)から機械的に集計する。
  let topFailureReasonsRecent = [];
  let diagnosisToday = null; // v105.1: 的中率の切り分け表(作れなかった回は null)
  let corpusFreshnessToday = null; // v106: 学習の材料の鮮度(点検できなかった回は null)
  let topSuccessReasonsRecent = []; // 2026年8月: 最近うまくいっている判断基準
  let agendaToday = null; // ご指示⑩: AIが自分で決めた「次に学ぶテーマ」
  try {
    // 第8次監査(Medium)の修正: learn:ownpred:recent(最大300件×数KB)を同一実行内で
    // 二度全件読みしていた。重み学習の段(④)で読んだ結果を再利用する。
    // 精度証明ラウンドで一本化: 共有ローダー(既に読み込み済みなら再利用)を使う
    const recentForFailures = await loadRecentRecordsOnce();
    topFailureReasonsRecent = summarizeFailureReasons(recentForFailures, 5);
    topSuccessReasonsRecent = summarizeSuccessReasons(recentForFailures, 5);
    // ---- v105.1: 的中率の切り分け表(公開している予想・AIだけ・市場だけ × リーグの組・予想の向き・材料の欠け・重みの版) ----
    //   記録にある値を数えるだけ(追加の読み出し・問い合わせはしない)。一覧を読めなかった回は作らない(「0件」と取り違えない)。
    try {
      diagnosisToday = recentRecordsReadFailed ? null : diagnosisTable.buildDiagnosis(recentForFailures, { nowMs: runAt.getTime() });
    } catch (e) { warn("diagnosis_build_failed", e); diagnosisToday = null; }
    // ---- v106: 自己点検「予想しているリーグの最近の試合が、学習の材料に入っているか」 ----
    //   材料の中身(④-b が数えたもの)と、答え合わせ済みの記録を比べる。遅れている・入っていないリーグがあれば、痕跡にも残す
    //   (2026-12-16: J1 の今季の試合が半年ぶん入っていなかったのに、どこにも出ていなかった)。
    try {
      if (!recentRecordsReadFailed && modelTuning && modelTuning.corpusByLeague) {
        corpusFreshnessToday = sanityChecks.corpusFreshness(modelTuning.corpusByLeague, recentForFailures, { nowMs: runAt.getTime(), learnedIds: activeLeagueIds() });
        if (corpusFreshnessToday.checked && (corpusFreshnessToday.stale.length || corpusFreshnessToday.missing.length)) {
          warn(`corpus_stale_leagues:${[...corpusFreshnessToday.stale, ...corpusFreshnessToday.missing].map((x) => x.leagueId).slice(0, 12).join(",")}`);
          // 利用者に見える記録(学習ダッシュボードの「本日の記録」)にも、リーグごとに1行残す。意味の説明は healthCheck.js の規則 corpusStale(影響あり)。
          //   痕跡(warnings)は公開の画面に出ない。J1 のときのように、誰も気づかないまま何か月も続くのを防ぐ
          for (const x of corpusFreshnessToday.stale.slice(0, 12)) errors.push(`corpus_stale_league:${x.leagueId}(${x.league || "-"}):lag=${x.lagDays}d:records=${x.recordsTo}:corpus=${x.corpusTo}`);
          for (const x of corpusFreshnessToday.missing.slice(0, 12)) errors.push(`corpus_missing_league:${x.leagueId}(${x.league || "-"}):records=${x.recordsTo}`);
        }
      }
    } catch (e) { warn("corpus_freshness_failed", e); corpusFreshnessToday = null; }
    // ---- 2026年8月・ご指示⑩: 次に何を学ぶかをAI自身が決める ----
    // 実測(どのクラブで外しているか・何が原因で外れているか)から優先順位つきの
    // 学習計画を作り、保存する。明日の収集(上の③-b)がこれを読んで実行する。
    try {
      // v100: 重みが最後に採用された日からの日数を渡す(「次回の重み学習で再評価」が何日続いているかを正直に書くため)
      let weightsMetaForAgenda = weightsMetaNow || weightsMetaUsedToday;
      try {
        // 市場ブレンド等の採用で version が進んでいることがあるため、計画を書く直前の保存済み重みを読み直す(GET 1回)
        const wNow = await readWeightsStrict();
        if (wNow.ok && wNow.weights) weightsMetaForAgenda = { version: wNow.weights.version || 0, updatedAt: wNow.weights.updatedAt || null };
      } catch (e) { warn("agenda_weights_read_failed", e); }
      const weightsUpdatedMs = weightsMetaForAgenda && weightsMetaForAgenda.updatedAt ? new Date(weightsMetaForAgenda.updatedAt).getTime() : NaN;
      const weightsState = {
        weightsUpdatedToday: weightsUpdated === true,
        daysSinceUpdate: Number.isFinite(weightsUpdatedMs) ? Math.max(0, Math.floor((runAt.getTime() - weightsUpdatedMs) / 86400000)) : null,
        gate: weightGateToday ? { mode: weightGateToday.mode, candidates: weightGateToday.candidates, passed: weightGateToday.passed, baseValidLogLoss: weightGateToday.baseValidLogLoss } : null,
      };
      agendaToday = buildLearningAgenda(recentForFailures, topFailureReasonsRecent, { nowIso: runAt.toISOString(), featureLabelsJa: FEATURE_LABELS_JA, weightsState }); // v98: データ不足の内訳に日本語名を使う / v100: 重みの据え置き日数
      await saveAgenda({ upstashEnabled, upstashSetJSON }, dateKey, agendaToday);
    } catch (e) { errors.push(`agenda_build_failed:${e.message}`); }
  } catch (e) { warn("failure_summary_failed", e); } // v92: 痕跡は残す

  // ---- 2026年8月18日・v48: 週間AIダイジェストの生成(週1回・Redis読み書きのみ) ----
  //   直前の完了週(月曜〜日曜 JST)のダイジェストが未生成のときだけ作る。
  //   API呼び出しゼロ・LLMゼロ。失敗しても学習全体は止めない(理由をerrorsへ)。
  let weeklyDigestResult = null;
  // (v54の対決採点数は答え合わせループ内で加算される)
  try {
    weeklyDigestResult = await generateAndStoreWeeklyDigest({ upstashEnabled, upstashCmd, upstashGetJSON, upstashSetJSON }, runAt);
    if (weeklyDigestResult && weeklyDigestResult.generated === false && /失敗/.test(weeklyDigestResult.reasonJa || "")) {
      errors.push(`weekly_digest_save_failed:${weeklyDigestResult.reasonJa}`);
    }
  } catch (e) {
    errors.push(`weekly_digest_failed:${e && (e.code || e.message)}`);
  }

  // v102: コンセンサスの月間クレジットの実測(自前のカウンター)。対象リーグを増やせるかを実測で判断する材料。
  let oddsCreditsUsedThisMonth = null;
  if (oddsApiStats.enabled) {
    oddsCreditsUsedThisMonth = await oddsApiMod.readCreditsUsed({ upstashCmd: upstashEnabled ? upstashCmd : null }, runAt.getTime());
  }
  const growthLog = {
    // v54: 今日採点した対決ピック数(全国ランキングへの反映数)
    duelPicksScoredToday: duelScoredToday,
    // v57: クラブEloの実測(取得可否・鮮度・予測で使えた試合数・バックフィル)
    clubElo: {
      dailyAvailable: clubEloDailyRows.length > 0,
      dailyDate: clubEloMeta ? clubEloMeta.date : null,
      staleDays: clubEloMeta ? clubEloMeta.staleDays : null,
      usedInPredictions: clubEloUsedToday,
      // v60: 取れなかった日は「なぜ取れなかったか」も残す(黙って0にしない)
      error: clubEloMeta ? (clubEloMeta.error || null) : null,
      backfill: clubEloBackfillResult,
    },
    // v57: スタメン確定ウォッチの実測(朝版vs直前版のBrier比較。低いほど良い)
    lineupWatch: await (async () => {
      let cum = null;
      try {
        if (upstashEnabled) {
          // v97: 累計は「読めなかった」のに 0 から始めて上書きしない(累計Brier比較が今日ぶんだけに戻る)
          const cumRead = await readManyJSON({ upstashCmd, upstashGetJSON }, [lineupWatchMod.SCORE_KEY]);
          if (cumRead.readFailed) throw new Error("read_failed");
          cum = cumRead.values[0] || { n: 0, morningBrierSum: 0, preKickBrierSum: 0 };
          if (lineupWatchScored.n > 0) {
            cum.n += lineupWatchScored.n;
            cum.morningBrierSum += lineupWatchScored.morningSum;
            cum.preKickBrierSum += lineupWatchScored.preKickSum;
            // v101③: 的中数も累計する(この項目は v101 以降の採点分だけ。nHits がその母数)
            cum.nHits = (cum.nHits || 0) + lineupWatchScored.n;
            cum.morningHits = (cum.morningHits || 0) + (lineupWatchScored.morningHits || 0);
            cum.preKickHits = (cum.preKickHits || 0) + (lineupWatchScored.preKickHits || 0);
            cum.changed = (cum.changed || 0) + (lineupWatchScored.changed || 0);
            await upstashSetJSON(lineupWatchMod.SCORE_KEY, cum);
          }
        }
      } catch (e) { errors.push("lineupwatch_score_save_failed"); }
      return {
        comparedToday: lineupWatchScored.n,
        morningBrierAvgToday: lineupWatchScored.n ? Math.round((lineupWatchScored.morningSum / lineupWatchScored.n) * 1000) / 1000 : null,
        preKickBrierAvgToday: lineupWatchScored.n ? Math.round((lineupWatchScored.preKickSum / lineupWatchScored.n) * 1000) / 1000 : null,
        // v101③: 今日の的中数(朝版 / 直前版)と、直前版が別の勝敗を選んだ試合数
        morningHitsToday: lineupWatchScored.morningHits || 0,
        preKickHitsToday: lineupWatchScored.preKickHits || 0,
        changedToday: lineupWatchScored.changed || 0,
        // v103 ★6: 公式の予想を直前版に差し替えていた試合(今日答え合わせした分)
        promotedToday: lineupWatchScored.promoted || 0,
        cumulative: cum ? {
          n: cum.n,
          morningBrierAvg: cum.n ? Math.round((cum.morningBrierSum / cum.n) * 1000) / 1000 : null,
          preKickBrierAvg: cum.n ? Math.round((cum.preKickBrierSum / cum.n) * 1000) / 1000 : null,
          // v101③: 的中率の比較(v101 以降に採点した分のみ。古い累計には無いので母数を別に持つ)
          hitCompare: (cum.nHits > 0) ? {
            n: cum.nHits,
            morningHitRatePct: Math.round((cum.morningHits / cum.nHits) * 1000) / 10,
            preKickHitRatePct: Math.round((cum.preKickHits / cum.nHits) * 1000) / 10,
            changed: cum.changed || 0,
          } : null,
        } : null,
        noteJa: "朝の予想と直前版(確定スタメン+直前オッズ)を同じ試合で両方採点した実測。公式の予想は、関門(preKickPromotion)が開いている間だけ、キックオフ前に直前版へ更新します。学習の材料(朝のオッズ・特徴量)は朝版のままです。的中率の比較は v101 以降の採点分から貯まります。",
      };
    })(),
    // v57: xG前向き収集の実測(何件見て・何件取得し・何件保存したか)
    xgCollect: xgCollectResult,
    // v57: コンセンサスオッズの実測(キー未設定ならenabled:false・使用0)
    oddsApi: {
      enabled: oddsApiStats.enabled,
      leaguesFetched: oddsApiStats.leaguesFetched,
      eventsTotal: oddsApiStats.eventsTotal,
      usedInPredictions: oddsApiStats.used,
      failures: oddsApiStats.failures.slice(0, 5),
      // v60: 「対象試合が無かった」のか「取得に失敗した」のかを見分けるための実測
      fixturesConsidered: oddsApiStats.fixturesConsidered,
      fixturesOutOfScope: oddsApiStats.fixturesOutOfScope,
      // v102: 今月ここまでの消費(朝の学習+直前ウォッチの合計。読めなければ null)と月の予算、提供元が返した残り
      creditsUsedThisMonth: oddsCreditsUsedThisMonth,
      monthlyBudget: oddsApiStats.enabled ? oddsApiMod.monthlyBudget(process.env) : null,
      providerQuota: oddsApiStats.providerQuota,
    },
    // v50: 市場ブレンドの学習結果(採否・w・検証NLL)を実測のまま残す
    marketBlendFit: marketBlendFitToday ? {
      adopted: !!marketBlendFitToday.adopted, w: marketBlendFitToday.w ?? 0,
      samples: marketBlendFitToday.samples ?? 0,
      saved: marketBlendFitToday.saved === true,
      validNllBase: marketBlendFitToday.validNllBase ?? null,
      validNllBest: marketBlendFitToday.validNllBest ?? null,
      // v102: 決め方(cv=時系列の前向き検証・既定 / holdout=v101 までの7:3)と、前向き検証の中身。
      //   cv のとき validNllBase / validNllBest は「区間2〜5を束ねた標本外の値」(AI単独 / 選んだ決め方)
      mode: marketBlendFitToday.mode || "holdout",
      cv: marketBlendFitToday.cv ?? null,
      decision: marketBlendFitToday.decision ?? null, currentW: marketBlendFitToday.currentW ?? null,
      reasonJa: marketBlendFitToday.reasonJa || null,
      // v101: 市場比率ごとの検証 LogLoss の曲線(w=1.0「市場単独」は診断用で採用対象外)。
      //   「AIを◯割にすると確率の質がどれだけ変わるか」を、推測ではなく実測で開示するため。
      curve: Array.isArray(marketBlendFitToday.curve) ? marketBlendFitToday.curve : null,
      marketAloneValidNll: marketBlendFitToday.marketAloneValidNll ?? null,
      curveNoteJa: marketBlendFitToday.curve ? "w=市場の比率。validNll が小さいほど検証データでの確率の質が良い。w=1.0 は市場単独(参考値・採用上限は 0.9)。" : null,
    } : null,
    // v101 ★4: 最終確率の較正(温度)の学習結果と、今日の予想への適用件数(実測のまま)
    probCalibration: probCalibrationToday,
    matchContent: matchContentToday, // v104 J
    // v107: 総得点のモデル(今夜の学習・前向きの検証・採否・表示の切り替えの判定)と、オッズの応答に入っていた賭け式の実測
    goalsModel: goalsModelToday,
    experience: experienceToday, // v108: 長い記憶(残してある件数・今夜足した件数・古い記録の回収の進み)
    scoreShape: scoreShapeToday, // v108: スコアの形の測定(スコアごとの見込みの合計と、実際に起きた数)
    // v108: xG の過去ぶん(今夜取りに行った数・材料のうち xG を持つ試合の割合・リーグとシーズンごとの進み)と、混ぜる割合(α)の判定
    xgHistory: xgHistoryToday ? { ...xgHistoryToday, forward: xgForwardStats, alpha: (modelTuning && modelTuning.xgAlphaDetail) ? { chosen: modelTuning.xgAlpha ?? null, xgRows: modelTuning.xgRows ?? null, detail: modelTuning.xgAlphaDetail } : null } : null,
    oddsMarkets: oddsMarkets.summarizeStats(oddsMarketStats),
    // v107 案3: オッズ無しの試合用の重み(今夜の判定・理由・今日その重みで立てた予想の数)
    noOddsWeights: noOddsToday,
    confidenceTiers: confidenceTiersToday, // v104.1 K
    // v103 D: 挑戦者モデル(状態・同じ試合での比較・交代の判定・今夜の学習・交代の履歴)
    challenger: challengerToday,
    // v103 ★6: 直前版の差し替えの関門(状態と理由)・今日答え合わせした差し替え済みの試合の成否
    preKickPromotion: preKickGateToday,
    // v103.1: 見出しの的中率(直近30日・直近1週間・引き分けの割合)の集計を保存できたか、と数字の要約
    headline: headlineToday,
    // v79(案6): 「2つ目の意見」(API-Football予想)ブレンドの学習結果(実測のまま)
    apifbBlendFit: apifbBlendFitToday ? {
      adopted: !!apifbBlendFitToday.adopted, w: apifbBlendFitToday.w ?? 0,
      samples: apifbBlendFitToday.samples ?? 0,
      saved: apifbBlendFitToday.saved === true,
      validNllBase: apifbBlendFitToday.validNllBase ?? null,
      validNllBest: apifbBlendFitToday.validNllBest ?? null,
      reasonJa: apifbBlendFitToday.reasonJa || null,
    } : null,
    // v48: 週間ダイジェストの生成結果(生成した週・見送り理由)を実測のまま残す
    weeklyDigest: weeklyDigestResult ? {
      generated: !!weeklyDigestResult.generated,
      weekKey: weeklyDigestResult.weekKey || null,
      reasonJa: weeklyDigestResult.reasonJa || null,
    } : null,
    date: dateKey,
    ranAt: runAt.toISOString(),
    teamsAnalyzed: REGISTERED_TEAMS.length,
    factsAddedToday: factsToday.length,
    facts: factsToday,
    // ②(ご要望②・Knowledge Engineの毎日成長): 監督交代・補強はfactsToday(フォーム系)
    // とは別経路で保存済みのため、表示専用の配列として別フィールドで返す。
    otherFactsToday, coachChangesDetectedToday, transferFactsAddedToday,
    knowledgeItemsSavedToday, knowledgeItemsDuplicateToday,
    // 2026年8月・優先順位⑥: リーグ単位(順位表・得点/アシストランキング)の日次蓄積。
    leaguesAnalyzedToday: leagueResult.leaguesProcessed,
    mandatoryLeaguesAnalyzedToday: leagueResult.mandatoryLeaguesProcessed,
    extendedLeaguesAnalyzedToday: leagueResult.extendedLeaguesProcessed,
    leagueFactsAddedToday: leagueResult.leagueFactsSavedToday,
    leagueFactsDuplicateToday: leagueResult.leagueFactsDuplicateToday,
    leagueFactsToday: leagueResult.leagueFactsToday,
    // 2026年8月・優先順位⑦: 選手情報の日次更新。「更新できなかった項目の理由」まで含めて返す。
    playersCheckedToday: playerResult.playersCheckedToday,
    playersUpdatedToday: playerResult.playersUpdatedToday,
    playerFactsAddedToday: playerResult.playerFactsSavedToday,
    playerFactsDuplicateToday: playerResult.playerFactsDuplicateToday,
    playerFactsToday: playerResult.playerFactsToday,
    playerFieldsUpdatedToday: playerResult.fieldsUpdatedToday,
    playerFieldsPermanentlyUnavailable: playerResult.fieldsPermanentlyUnavailable,
    playerFieldsRetryableToday: playerResult.fieldsRetryableToday,
    playerUnavailableReasonsToday: playerResult.unavailableReasonsToday,
    // 2026年8月・優先順位⑦: APIリクエスト予算の使用状況(優先順位⑨の診断用)。
    // 優先順位⑪: どうやってその予算値を決めたか(自動判定/手動設定/既定値)も併記する。
    // 欠陥Cの修正: 共有インスタンスを使う場合、ローカルで計算した
    // effectiveDailyBudget は採用されていない。実際に使われている値と
    // 食い違う説明を表示しないよう、共有時は実インスタンスの状態を正とする。
    apiBudget: {
      ...apiBudget.summary(),
      sourceJa: usingSharedBudget
        ? `サーバー共有の予算インスタンスを使用しています(実際の上限: ${apiBudget.summary().dailyBudget}件/日)。すべてのAPI呼び出しがこの1つの予算を通ります。`
        : budgetSourceJa,
      // 2026年8月・本番の表示ズレの修正: detectedPlan は実行開始時点(=まだ
      // 1度もAPIを呼んでいない時点)のスナップショットだったため、実際には
      // Proの7,500件/日で動いているのに「まだ判定できていません」と表示されて
      // いた。ログを書く時点で読み直し、実行中に判明した値を正しく残す。
      detectedPlan: ((typeof getApiPlanInfo === "function") ? getApiPlanInfo() : null) || detectedPlan || null,
    },
    matchesResolvedToday,
    // v97: キックオフ+2時間を過ぎていないため答え合わせの API を呼ばなかった保留件数(実測・節約の証跡)
    pendingSkippedNotFinished,
    newPredictionsLogged,
    // 2026年8月・「TOP100の試合が漏れていないか」への回答を、推測ではなく
    // 実測値で返すための集計(どのクラブが未予測かまで含む)
    predictionCoverage,
    // 過去試合を使ったモデル調整の結果(採用/不採用と、その理由・比較表)
    modelTuning: modelTuning ? {
      ran: modelTuning.ran, adopted: modelTuning.adopted, reasonJa: modelTuning.reasonJa,
      secondaryGains: modelTuning.secondaryGains ?? null, // v104.1(総点検): 副次的な予測の改善幅(日次レポートが表示する)
      datasetSize: modelTuning.datasetSize ?? null,
      datasetNoteJa: modelTuning.datasetNoteJa ?? null,
      trainSize: modelTuning.trainSize ?? null, testSize: modelTuning.testSize ?? null,
      oldEval: modelTuning.oldEval ?? null, newEval: modelTuning.newEval ?? null,
      comparisonJa: modelTuning.comparisonJa ?? null,
      // 共同開発者の追加要求: リーグ別の比較・統計的一貫性・基準モデルとの継続比較
      consistencyChecked: modelTuning.consistencyChecked ?? null,
      leagueTableJa: modelTuning.leagueTableJa ?? null,
      leaguesMeasured: modelTuning.leaguesMeasured ?? null,
      leaguesImproved: modelTuning.leaguesImproved ?? null,
      significantlyWorseLeagues: modelTuning.significantlyWorseLeagues ?? null,
      overallPairedLogLoss: modelTuning.overallPairedLogLoss ?? null,
      vsBaseline: modelTuning.vsBaseline ?? null,
      newParams: modelTuning.newParams ?? null,
      // v59: 派生指標(BTTS率・クリーンシート率・荒れやすさ)の集計結果(実測)
      teamStats: modelTuning.teamStats ?? null,
      // v102(B): 関門の種類・前向き交差検証の結果・自社予想の記録での確認・従来と同じ3割での現行の成績
      gateMode: modelTuning.gateMode ?? null,
      method: modelTuning.method ?? null,
      cv: modelTuning.cv ?? null,
      // v102: ④-b の安全弁の状態と、メモリの実測(本番の機械で足りているかを、数字で確かめるため)
      crashGuard: modelTuning.crashGuard ?? null,
      memoryCheck: modelTuning.memoryCheck ?? null,
      memory: modelTuning.memory ?? null,
      ownRecordsGuard: modelTuning.ownRecordsGuard ?? null,
      drawByLeague: modelTuning.drawByLeague ?? null, // v103 ★5: リーグ群別の引き分けの調整
      holdoutBaseEval: modelTuning.holdoutBaseEval ?? null,
      // v102 ★2: 新しく足したリーグの照合の結果と、実際に学習に使ったリーグの数
      leagueChecks: modelTuning.leagueChecks ?? null,
      leagueCheckErrors: modelTuning.leagueCheckErrors ?? null,
      leaguesInDataset: modelTuning.leaguesInDataset ?? null,
      droppedOldest: modelTuning.droppedOldest ?? null,
      learnedLeagueIds: activeLeagueIds(),
      // v106: 学習の材料の中身(リーグごとの試合数・いちばん新しい試合の日・いちばん新しいシーズンの番号と、その試合数)
      corpusByLeague: modelTuning.corpusByLeague ?? null,
      // v105: A(自社の記録)が採用した変更の、過去試合での確認(取り消したか)・自前Elo と試合の事情の状態
      aCheck: modelTuning.aCheck ?? null,
      v105: modelTuning.v105 ?? null,
    } : null,
    // v105: ④-b のあとの実行で、A の採用を次の学習に持ち越した回(持ち越さなかった回は null)
    aDeferred: aDeferredToday,
    // 実行中の重複APIをどれだけ削れたか(実測)。データ量は減らしていない。
    apiRunMemo: {
      hits: runMemoHits, misses: runMemoMisses,
      savedRequests: runMemoHits,
      entries: runMemo.size, // v102.1: 実行の終わりに記憶が抱えていた応答の数(メモリの実測と見比べるため)
      noteJa: runMemoHits > 0
        ? `1回の実行の中で同じ問い合わせが${runMemoHits}回発生したため、実際のAPIリクエストを${runMemoHits}件節約しました(取得したデータの量・鮮度は変わりません)。`
        : "実行中の重複した問い合わせはありませんでした。",
    },
    hypothesesConfirmed, hypothesesDiscarded,
    reflectionsSaved, // Layer4: 当たり/外れ問わず保存した振り返りの件数
    failureReasonsToday, // Failure Learning: 今日外れた予測それぞれの理由(配列)
    topFailureReasonsRecent, // Failure Learning: 直近の解決済み予測全体での頻出理由(頻度順)
    // v105.1: 的中率の切り分け表(直近7日・30日・記録の全部)。下がった理由が AI か、試合の当てにくさ(市場も同じだけ外した)かを分ける
    diagnosis: diagnosisToday,
    // v106: 学習の材料の鮮度(予想しているリーグの最近の試合が、材料に入っているか。stale = 遅れているリーグ・missing = 入っていないリーグ)
    corpusFreshness: corpusFreshnessToday,
    successReasonsToday, // 2026年8月: 今日当たった予測それぞれの理由(配列)
    topSuccessReasonsRecent, // 2026年8月: 最近うまくいっている判断基準(頻度順)
    profilesGenerated, // Layer2: 今日新しく生成した固定知識(クラブプロフィール)の件数
    aiViewsChanged, aiViewsUnchanged, // Layer3: AIの見解が変わった/変わらなかったクラブ数
    llmSkippedReasons, // Layer2/3がLLM未設定でスキップされた場合の理由(空配列なら正常実行)
    ownAccuracyBefore, ownAccuracyAfter,
    weightsUpdated, // v1(フォーム差のみ)モデルの重みが更新されたか
    weightsUpdatedV2, v2AccuracyBefore, v2AccuracyAfter, // v2(拡張特徴量)モデルの重みが更新されたか
    weightGate: weightGateToday, // v100: 採否の関門の実測(検証LogLoss・候補数・通過数・採用した関門)
    totalOwnPredictionsResolved: totalResolved,
    knowledgeNewToday, knowledgeUpdatedToday, knowledgeStaleTotal, // 「昨日より知識が増えている」ことの可視化用
    v1BacktestReference, // 旧v1モデルの的中率(参考値。採否の判定には使っていない)
    // ---- 2026年8月・優先順位⑫: 「何を、なぜ学ぶ価値があると判断したか」 ----
    // 「今日は知識が34件増えました」だけでは中身の重みが分からなかったため、
    // 重要度別の内訳と、その日いちばん学ぶ価値があった出来事を添える。
    importanceSummary: summarizeImportance(learnedWithImportance),
    // 知識拡大フェーズ: 上位100クラブの収集状況(何を更新し、何を見送ったか)
    universe: universeStats ? {
      coreClubsPlanned: universeStats.coreClubsPlanned,
      coreClubsUpdated: universeStats.coreClubsUpdated,
      squadsUpdated: universeStats.squadsUpdated,
      playersUpdated: universeStats.playersUpdated,
      xgClubsUpdated: universeStats.xgClubsUpdated,
      standingsLeaguesUpdated: universeStats.standingsLeaguesUpdated,
      changesDetected: (universeStats.changesDetected || []).slice(0, 20),
      skipped: universeStats.skipped || [],
      // ---- 2026年8月・全機能監査で判明した開示漏れ ----
      //   収集中に発生したエラー(universe_squad_failed など)は
      //   universeStats.errors に貯まっていたのに、**この報告に含まれておらず**
      //   利用者にも運用にも一切見えなかった。他のステージと同じく開示する。
      errors: (universeStats.errors || []).slice(0, 20),
      errorCount: (universeStats.errors || []).length,
      // 選手の内訳(自己改善ループの効果測定が名簿同期に埋もれないよう分離した値)
      playersIndexed: universeStats.playersIndexed ?? null,
      playersFromSquadSync: universeStats.playersFromSquadSync ?? null,
      playersFromDetailStats: universeStats.playersFromDetailStats ?? null,
      agendaClubsApplied: universeStats.agendaClubsApplied || [],
      // 本番エラー調査: 名前を照合できず収集できなかったクラブ(正直に開示)
      unresolvedClubs: universeStats.unresolvedClubs || [],
      // v98: 動的クラブ(見た試合のクラブ)の収集実績
      dynamic: universeStats.dynamic || null,
      teamMapSaved: universeStats.teamMapSaved ?? null,
      // v104.1: 保存済みチームIDの本人確認(取り違えの検出・照合し直し)と、選手索引の内訳
      identity: universeStats.identity || null,
      identityFixes: (universeStats.identityFixes || []).slice(0, 30),
      // v104.1(総点検): 提供元での登録名がクラブ名と合わない疑い(名前だけでは直さないので、開示して人が確かめられるようにする)
      identitySuspects: (universeStats.identitySuspects || []).slice(0, 20),
      teamMapDynamic: universeStats.teamMapDynamic || null,
      playerIndex: universeStats.playerIndex ? {
        built: universeStats.playerIndex.built ?? null,
        count: universeStats.playerIndex.count ?? null,
        newRows: universeStats.playerIndex.newRows ?? null,
        carriedOver: universeStats.playerIndex.carriedOver ?? null,
        droppedStale: universeStats.playerIndex.droppedStale ?? null,
        droppedWrongTeam: universeStats.playerIndex.droppedWrongTeam ?? null,
        reasonJa: universeStats.playerIndex.reasonJa || universeStats.playerIndex.saveReasonJa || null,
      } : null,
    } : null,
    // v98: 動的クラブ宇宙の今日の採用(候補数・採用・上限)。固定名簿の外のクラブがどれだけ増えたか
    dynamicUniverse: dynamicUniverseToday,
    // v98: 主力評価点(squadRatingDiff)が両チームぶん揃って予想に使えた件数(特徴量⑤の検証材料)
    squadRatingUsedToday,
    // v105.1: 順位・得点ランキングを引くリーグの決め方の内訳(今日の新しい予想)。differsFromLegacy = これまでの決め方(直近の1試合の大会)と違うリーグになった予想の数
    leagueRule: leagueRuleToday,
    // v105: 自前Elo・試合の事情が使えた予想の数と、表・目次の状態(どの夜の作り直しのものか・読めなかったか)
    v105Context: {
      ...v105UsedToday,
      eloBuiltAt: v105StoreOnce && v105StoreOnce.elo ? (v105StoreOnce.elo.builtAt || null) : null,
      eloThrough: v105StoreOnce && v105StoreOnce.elo ? (v105StoreOnce.elo.through || null) : null,
      metaBuiltAt: v105StoreOnce && v105StoreOnce.meta ? (v105StoreOnce.meta.builtAt || null) : null,
      enrichedRecords: v105EnrichedRecords,
      standingsRedefined: v1051StandingsRedefined, // v105.1
      lineup: { ...v105LineupToday, ...xiStats, embeddedLineupsUsed: v105EmbeddedLineupsUsed }, // v105 L/E/N
      checks: v105ChecksToday, // v105 L/N: 答え合わせの集計(直近30日)を保存できたか
      manager: managerStats, // v105 F: 監督の就任日が分かった数・問い合わせた数
      readFailed: v105StoreOnce ? v105StoreOnce.readFailed : [],
      invalid: v105StoreOnce ? v105StoreOnce.invalid : [],
    },
    // ---- 2026年8月・「本当に毎日賢くなるAI」フェーズ ----
    // ご指示⑨: 今日答え合わせして市場別に採点できた件数(詳細は learn:accuracy:<date>)
    accuracyScoredToday: resolvedScoredToday.length,
    // ご指示①: 学習によって予測がどう変わったか(採用があった日のみ。実計算の差分)
    predictionShift: predictionShiftToday,
    // ご指示⑧: 特徴量ごとの有効性の実測(有効/有害/未学習)
    featureEffectiveness: featureEffectivenessToday ? {
      measurable: featureEffectivenessToday.measurable,
      sampleSize: featureEffectivenessToday.sampleSize,
      reasonJa: featureEffectivenessToday.reasonJa || null,
      features: (featureEffectivenessToday.features || []).map((f) => ({ labelJa: f.labelJa, weight: f.weight, contribution: f.contribution, verdictJa: f.verdictJa })),
    } : null,
    // ご指示⑩: AIが自分で決めた「次に学ぶテーマ」と、前回の計画を今日反映した内容
    learningAgenda: agendaToday,
    agendaAppliedToday,
    // ご指示①③④の証明: 今日の予測が実際に使った重みのversion。
    // 昨日重みが更新されていれば、このversionが昨日より増えている=
    // 「昨日の学習が今日の予測に反映された」ことがこのログだけで確認できる。
    learningProof: weightsMetaUsedToday ? {
      weightsVersionUsedForTodaysPredictions: weightsMetaUsedToday.version,
      weightsLastUpdatedAt: weightsMetaUsedToday.updatedAt,
      noteJa: `本日の新規予測${newPredictionsLogged}件は、重みversion ${weightsMetaUsedToday.version}(最終更新: ${weightsMetaUsedToday.updatedAt || "初期値のまま"})を使用しました。予測のたびに保存済みの最新重みを読み直すため、前日までの学習は必ず当日の予測に反映されます。`,
    } : null,
    // 1回の実行ぶんでも、エラーが大量に出た日にログが肥大化しないよう上限を設ける
    errors: capList(errors),
    // v92: 黙って続行した付加処理の失敗(件数+内訳)。公開画面には出さず、日次レポートで確認する
    warnings: summarizeWarnings(jobLog),
    // v99: 学習1回あたりの保存先(Upstash)コマンド数(段階別の実測)。計れない環境では measured:false
    storeUsage: buildStoreUsage(),
    // v106.1: この学習のあいだに、サーバーが他の返事を返せなかった最長の時間(段階別の実測)。測れない環境では measured:false
    eventLoop: buildLoopStats(),
    // v102: この処理(サーバー)のメモリの実測。学習の開始時と、成長ログを作る時点(ほぼ終わり)の値。
    //   maxRssMb は起動してからの最大値、heapLimitMb は Node が自分に許している上限、constrainedMb は入れ物の上限(読めなければ null)。
    //   学習リーグを増やしたあとも、機械のメモリに余裕があるかを、推測ではなく数字で確かめるために残す。
    processMemory: { ...memoryLimits(), start: processMemoryAtStart, end: memorySnapshot() },
  };

  // 同じ日付の既存ログがあれば合算する(上のmergeGrowthLogsのコメント参照)。
  // これにより、Renderのスリープ起床待ち等で同じ日に複数回実行されても、
  // 「今日追加した知識」が最後の実行結果だけで上書きされて0件に見えてしまう
  // ことを防ぐ。
  // 2026年8月・優先順位⑦: 今回の実行で使ったAPIリクエスト数を確定保存する
  // (同じ日に複数回実行されても、1日の合計として正しく積み上がるようにするため)。
  await apiBudget.flush();

  // v97(全体監査): 同日の既存ログは「読めなかった」を区別して読む。読めなかった日は
  //   既存ログとの合算をあきらめて今回ぶんだけを保存するが、その事実を growthLog に残す
  //   (以前は失敗→null→「既存なし」と見なし、1回目の実行の知識件数などが黙って消えていた)。
  const existingTodayRead = await readManyJSON({ upstashCmd, upstashGetJSON }, [`learn:growthlog:${dateKey}`]);
  const existingToday = existingTodayRead.readFailed ? null : existingTodayRead.values[0];
  if (existingTodayRead.readFailed) {
    growthLog.errors = capList([...(growthLog.errors || []), `growthlog_merge_read_failed:${existingTodayRead.firstError || "store"}:同日の既存ログを読めなかったため、今回の実行ぶんだけを保存しました(同日の先の実行の件数は合算できていません)`]);
  }
  const mergedGrowthLog = mergeGrowthLogs(existingToday, growthLog);
  // v106.1: 同じ日の前の実行が測った「返事できなかった最長の時間」を控える(最後に、この実行の最終値と比べ直す。refreshLoopStats)
  loopStatsBeforeThisRun = existingToday && existingToday.date === growthLog.date ? (existingToday.eventLoop || null) : null;
  await upstashSetJSON(`learn:growthlog:${dateKey}`, mergedGrowthLog);
  await upstashSetJSON("learn:growthlog:latest", mergedGrowthLog);
  // 第8次監査(High)の修正: 日付つきキーは削除経路が無く無限成長していた。
  // 比較・履歴表示に十分な120日で自動失効させる(learn:*:latest は残す)。
  // (注: SETはTTLを消すため、EXPIREは必ず「そのキーの最後の書き込みの後」に置く。
  //  metricsはこの後で書くため、EXPIREも書き込み直後に別途行う)
  for (const k of [
    `learn:growthlog:${dateKey}`, `learn:accuracy:${dateKey}`,
    `learn:agenda:${dateKey}`, `learn:features:report:${dateKey}`,
  ]) {
    await upstashCmd(["EXPIRE", k, String(120 * 86400)]).catch(() => {});
  }

  // 2026年8月・完全自動Learning Cycle ⑧「毎日賢くなっていることを証明する」:
  // 日をまたいで比較できる軽量な指標だけを別キーに保存する。growthLogは項目が
  // 多く増減が読み取りにくいため、比較専用のスナップショットを分けている。
  // 2026年8月・総点検で発見した重大な欠陥の修正:
  // engineTotals は getGrowthLog() 側でしか組み立てられておらず、
  // runDailyLearning() が返す growthLog には含まれていなかった。そのため
  // buildDailySnapshot が読む knowledgeTotal / memoryTotal / predictionsTotal が
  // **毎日0のまま保存され**、「昨日より賢くなったか」の判定が永久に
  // 「変化がありませんでした」になっていた(このプロジェクトの最重要目標が
  // 数値で証明できない状態だった)。ここで実際の累計を読み出して同梱する。
  // v97(全体監査): 読めなかったカウンターは 0 ではなく null(不明)にする。0 で保存すると
  //   翌日の前日比が「知識が数百件減った=本物の後退」と誤判定され、自己評価が NO になる。
  //   3つの GET は MGET 1回にまとめる(対応しない保存先では1件ずつ)。
  let engineTotalsForMetrics = { knowledgeItemsTotal: null, memoryConclusionsTotal: null, predictionsTotal: null };
  try {
    const ctrRead = await readManyJSON({ upstashCmd }, ["knowledge:totalItemsSavedCounter", "memory:totalConclusionsSavedCounter", "learn:ownpred:total"]);
    const toCount = (v, failed) => (failed ? null : (parseInt(v, 10) || 0));
    if (ctrRead.readFailed) {
      warn("engine_totals_read_failed", new Error(ctrRead.firstError || "store"));
    } else {
      engineTotalsForMetrics = {
        knowledgeItemsTotal: toCount(ctrRead.values[0], ctrRead.partial && ctrRead.values[0] === null),
        memoryConclusionsTotal: toCount(ctrRead.values[1], ctrRead.partial && ctrRead.values[1] === null),
        predictionsTotal: toCount(ctrRead.values[2], ctrRead.partial && ctrRead.values[2] === null),
      };
    }
  } catch (e) { warn("engine_totals_read_failed", e); } // v92: 痕跡は残す
  const metricsSnapshot = buildDailySnapshot({ ...mergedGrowthLog, engineTotals: engineTotalsForMetrics }, {
    learningDurationMs: Date.now() - learningStartedAtMs,
  });
  await saveDailyMetrics({ upstashEnabled, upstashSetJSON }, metricsSnapshot);
  await upstashCmd(["EXPIRE", `learn:metrics:${dateKey}`, String(120 * 86400)]).catch(() => {});

  // 最終方針「Knowledge Engineは使用回数まで管理」: その日メモリに貯めた
  // 知識の使用回数を1日1回まとめて保存する(質問時にはRedisへ書かない設計)。
  try { await knowledgeStore.flushUsageCounters(); } catch (e) { warn("usage_counters_flush_failed", e); } // v92: 痕跡は残す

  await stage("⑥ 知能メトリクスの計測");
  // ---- 2026年8月・AI知能計測ラウンド(ご指示①〜⑨) ----
  // 1日の最後に「AIの脳」の測定をまとめて行う(重い読み書きはすべて夜間バッチの
  // ここで行い、利用者の質問時には一切行わない。最終方針⑥)。
  try {
    // v97: upstashCmd も渡す(getAccuracyTrend / getIntelTrend / getRoiTrend が MGET で
    //   まとめ読みできるように。無いと1日ずつ GET に落ちる=コマンド数が約40倍)。
    const intelDeps = { upstashEnabled, upstashGetJSON, upstashSetJSON, upstashCmd };
    // 成長可視化ラウンド⑥: 「答えられるようになった」台帳の更新。
    // フラッシュでバッファが消える前に、対象ごとの最高星を回収してから処理する。
    const answerabilitySubjects = collectAnswerabilityFromBuffer();
    await processAnswerability({ ...intelDeps, upstashCmd, noteWarning: warn }, answerabilitySubjects, runAt.toISOString());
    // ③⑤ 考察の質・RAG使用率: メモリ集計をその日のキーへ保存
    await flushIntelDaily(intelDeps, dateKey);
    await upstashCmd(["EXPIRE", `${INTEL_KEY_PREFIX}${dateKey}`, String(120 * 86400)]).catch(() => {});

    // 成長可視化ラウンド①②: 「今日なにを覚えたか」のカテゴリ別集計を保存し、
    // growthLogにも同梱する(何のカテゴリを何件採用・何件重複除外したか)。
    let knowledgeByCategoryToday = null;
    try {
      const catFlush = await knowledgeStore.flushCategoryCounters(dateKey);
      knowledgeByCategoryToday = catFlush.categories && Object.keys(catFlush.categories).length ? catFlush.categories : null;
      await upstashCmd(["EXPIRE", `learn:knowledge:categories:${dateKey}`, String(120 * 86400)]).catch(() => {});
    } catch (e) { warn("category_counters_flush_failed", e); } // v92: 痕跡は残す

    // ---- 精度証明ラウンド⑤: 本日のROIを保存(オッズつきの答え合わせがあった日のみ加算) ----
    if (roiAggToday.bets || roiAggToday.oddsMissing) {
      await saveDailyRoi(intelDeps, dateKey, roiAggToday);
      await upstashCmd(["EXPIRE", `${ROI_KEY_PREFIX}${dateKey}`, String(120 * 86400)]).catch(() => {});
    }

    // ---- 精度証明ラウンド①: 「似たクラブ」索引を毎晩再構築(実測ベクトルの距離) ----
    // 質問時はこの1キーを読むだけになる(重い計算は全部ここ=夜間バッチ)。
    try {
      const dossierForSim = createClubDossier({ upstashEnabled, upstashCmd, upstashGetJSON, upstashSetJSON });
      const clubsForSim = [];
      // v97: 172クラブを1件ずつ GET → MGET でまとめ読み。読み切れなかった日は索引を作り直さない
      //   (読めなかったクラブが「似たクラブ」候補から消え、翌日まで検索結果が偏るため)。
      const simRead = await dossierForSim.getDossiers(CLUB_UNIVERSE.map((c) => c.nameEn));
      if (simRead.readFailed || simRead.partial) throw new Error(`dossiers_read_${simRead.readFailed ? "failed" : "partial"}(前日の索引を維持)`);
      for (const c of CLUB_UNIVERSE) {
        const d = simRead.byName.get(c.nameEn) || null;
        if (d) clubsForSim.push({ teamEn: c.nameEn, teamJa: c.nameJa, vector: clubVectorFromDossier(d), traits: clubTraitsFromDossier(d) });
      }
      const simIndex = buildClubSimilarityIndex(clubsForSim, runAt.toISOString());
      await saveClubSimilarityIndex(intelDeps, simIndex);
    } catch (e) { errors.push(`similarity_index_failed:${e.message}`); }

    // 測定材料を読み出す(すべて保存済みの実測値)
    const yesterdayKey = new Date(new Date(`${dateKey}T00:00:00Z`).getTime() - 86400000).toISOString().slice(0, 10);
    const [accuracyTrendNow, intelTrendNow, yesterdayMetrics, topUsedNow] = await Promise.all([
      getAccuracyTrend(intelDeps, dateKey).catch(() => ({ available: false })),
      getIntelTrend(intelDeps, dateKey).catch(() => ({ available: false })),
      upstashGetJSON(`${METRICS_KEY_PREFIX}${yesterdayKey}`).catch(() => null),
      knowledgeStore.getTopUsedKnowledge(10).catch(() => []),
    ]);

    // ⑧ エンジン別の成長率(実測の前日差分のみ)
    const engineGrowth = buildEngineGrowth({
      todayMetrics: metricsSnapshot, yesterdayMetrics,
      accuracyTrend: accuracyTrendNow, intelTrend: intelTrendNow,
    });
    // ① Knowledgeの寄与ランキング(特徴量寄与の実測×知識の対応+使用実績)
    const knowledgeContribution = buildKnowledgeContributionRanking({
      featureEffectiveness: featureEffectivenessToday, topUsedKnowledge: topUsedNow,
    });
    // ⑦ 「最近精度が落ちている原因」の自己分析(実測シグナルからの機械的な特定)
    const accuracyDiagnosis = buildAccuracyDiagnosis({
      accuracyTrend: accuracyTrendNow, featureEffectiveness: featureEffectivenessToday, agenda: agendaToday,
    });
    // ⑨ 毎日の自己評価「今日のAIは昨日より賢くなったか?」(YES/NO/判定不能)
    const selfAssessment = buildSelfAssessment({
      accuracyTrend: accuracyTrendNow,
      metricsComparison: compareSnapshots(metricsSnapshot, yesterdayMetrics),
      intelTrend: intelTrendNow,
      agenda: agendaToday,
      hypothesisStats: computeHypothesisStats(hypothesesConfirmed, hypothesesDiscarded),
      weightsUpdated: !!(weightsUpdated || weightsUpdatedV2),
    });

    // ---- 精度証明ラウンド②: 較正マップ(自信の自動補正の材料)を毎晩更新 ----
    // 直近30日の実測ズレ(ECE)から作る。測定できない期間は「補正なし」を正直に保存。
    const calibrationMap = buildCalibrationMap(
      accuracyTrendNow && accuracyTrendNow.last30Days && accuracyTrendNow.last30Days.markets
        && accuracyTrendNow.last30Days.markets.oneX2 && accuracyTrendNow.last30Days.markets.oneX2.ece,
      runAt.toISOString()
    );
    await upstashSetJSON("learn:calibration:map", calibrationMap);

    // ---- 自己改善ループ: 診断 → 効果測定 → 提案 → 安全な実行 → 履歴 ----
    let selfImprovementReport = null;
    try {
      const budgetSummary = apiBudget.summary();
      const budgetUsagePct = (budgetSummary.dailyBudget > 0)
        ? Math.round((budgetSummary.totalSpent / budgetSummary.dailyBudget) * 1000) / 10 : null;
      // ① 自己診断(保存済みの実測のみ。deps.getApiCallStatsはserver経由の実行時だけ存在)
      const diagnosis = buildSelfDiagnosis({
        recentRecords: await loadRecentRecordsOnce(),
        featureEffectiveness: featureEffectivenessToday,
        apiCallStats: (typeof deps.getApiCallStats === "function") ? deps.getApiCallStats() : null,
        errors,
        accuracyTrend: accuracyTrendNow,
      });
      const xgGapEntry = (diagnosis.dataGaps || []).find((g) => g.key === "xg");
      const metricsNow = {
        xgMissingRatePct: xgGapEntry ? xgGapEntry.missingRatePct : null,
        // 2026年8月・第三者監査の指摘への対応:
        //   playersUpdated には「名簿同期(7日輪番で数百人)」が混ざるため、
        //   playerDetailCap という*詳細成績の上限*の効果を測る指標としては
        //   その日の輪番の当たり外れに完全に埋もれていた。
        //   効果測定には詳細成績ぶんの実測値だけを使う。
        playersUpdatedToday: universeStats
          ? (Number.isFinite(universeStats.playersFromDetailStats) ? universeStats.playersFromDetailStats : universeStats.playersUpdated)
          : null,
        budgetUsagePct,
        hit7dPct: diagnosis.hit7dPct,
      };
      // ④ まず「評価日が来た過去の変更」を効果測定する(悪化していれば自動差し戻し)
      const evaluations = evaluateDueChanges(selfTuneConfig, metricsNow, runAt.toISOString());
      // ② 提案 → ③ 安全な範囲で実行(1日最大2件・評価待ちのノブは触らない)
      const proposals = buildImprovementProposals(diagnosis, selfTuneConfig, { budgetUsagePct });
      const applied = applyProposals(selfTuneConfig, proposals, runAt.toISOString());
      // 新しく登録された評価待ちに、改善前の実測(基準値)を刻む
      for (const pe of selfTuneConfig.pendingEvaluations || []) {
        if (pe.baseline === null || pe.baseline === undefined) {
          pe.baseline = Number.isFinite(metricsNow[pe.metricName]) ? metricsNow[pe.metricName] : null;
        }
      }
      const tuneSaved = await saveTuneConfig(intelDeps, selfTuneConfig);
      if (tuneSaved === false) warn(`self_tune_config_not_saved:${tuneConfigReadFailed(selfTuneConfig) ? "read_failed_defaults_not_persisted" : "write_failed"}`);
      // ⑤ 履歴(診断→提案→変更→評価のすべてを記録)
      const historyEvents = [];
      historyEvents.push({
        at: runAt.toISOString(), type: "diagnosis",
        summaryJa: `診断: ${diagnosis.leagueAccuracy.length ? `最も弱いリーグ=${diagnosis.leagueAccuracy[0].league}(的中率${diagnosis.leagueAccuracy[0].hitRatePct}%)` : "リーグ別は判定不能"} / ${diagnosis.dataGaps.length ? `欠損最大=${diagnosis.dataGaps[0].labelJa}(${diagnosis.dataGaps[0].missingRatePct}%)` : "欠損率は判定不能"} / API成功率${diagnosis.apiFailures.successRatePct !== null ? diagnosis.apiFailures.successRatePct + "%" : "計測前"}`,
      });
      for (const p of proposals) {
        historyEvents.push({ at: runAt.toISOString(), type: "proposal", targetJa: p.targetJa, summaryJa: p.proposalJa, executed: applied.some((a) => p.action && a.knob === p.action.knob) });
      }
      for (const a of applied) {
        historyEvents.push({ at: runAt.toISOString(), type: "change", knob: a.knob, labelJa: a.labelJa, from: a.from, to: a.to, summaryJa: `${a.labelJa}を${a.from}→${a.to}へ変更(${EVAL_AFTER_DAYS}日後に効果測定)` });
      }
      for (const ev of evaluations) {
        historyEvents.push({ at: ev.at, type: ev.type, knob: ev.knob, verdict: ev.verdict, summaryJa: ev.detailJa });
      }
      await appendHistory({ upstashEnabled, upstashCmd, noteWarning: warn }, historyEvents);
      selfImprovementReport = {
        diagnosis: {
          overallHitPct: diagnosis.overallHitPct,
          worstLeague: diagnosis.leagueAccuracy[0] || null,
          leagueAccuracy: diagnosis.leagueAccuracy.slice(0, 5),
          leagueAccuracyNoteJa: diagnosis.leagueAccuracyNoteJa,
          // v78(案4): リーグ別の常設実測表(裏側タブに表として表示する)
          leagueTable: diagnosis.leagueTable || [],
          leagueTableNoteJa: diagnosis.leagueTableNoteJa || null,
          dataGaps: diagnosis.dataGaps,
          dataGapsNoteJa: diagnosis.dataGapsNoteJa,
          ineffectiveFeatures: diagnosis.ineffectiveFeatures,
          apiFailures: diagnosis.apiFailures,
        },
        proposals: proposals.map((p) => ({ targetJa: p.targetJa, proposalJa: p.proposalJa, executed: !!(p.action && applied.some((a) => a.knob === p.action.knob)) })),
        applied,
        evaluations,
        currentConfig: Object.fromEntries(Object.keys(TUNABLE_KNOBS).map((k) => [k, selfTuneConfig[k]])),
        noteJa: "AIが毎晩、自分の弱点を診断→改善を提案→安全な範囲(上下限つき・1日2件まで)で実行→数日後に改善前後を数値比較し、悪化していれば自動で差し戻します。全記録が履歴に残ります。",
      };
    } catch (e) {
      errors.push(`self_improvement_failed:${e.message}`);
    }

    const intelligenceReport = {
      date: dateKey,
      generatedAt: new Date().toISOString(),
      selfImprovement: selfImprovementReport, // 自己改善ループ(診断→提案→実行→効果測定)
      selfAssessment,                    // ⑨ 自己評価(数値の証明つき)
      engineGrowth,                      // ⑧ エンジン別成長率
      knowledgeContribution,             // ① 知識の寄与ランキング(方法論つき)
      accuracyDiagnosis,                 // ⑦ 精度低下の自己分析
      reasoningTrend: intelTrendNow,     // ③ 考察の質の推移・⑤ RAG使用率
      hypothesisStats: computeHypothesisStats(hypothesesConfirmed, hypothesesDiscarded), // 仮説的中率
      // 精度証明ラウンド: ROI(市場比較)と較正補正の状態
      roi: await getRoiTrend(intelDeps, dateKey).catch(() => ({ available: false })),
      calibration: { available: calibrationMap.available, reasonJa: calibrationMap.reasonJa || null, noteJa: calibrationMap.noteJa || null },
    };
    await upstashSetJSON(`${INTEL_REPORT_KEY_PREFIX}${dateKey}`, intelligenceReport);
    await upstashSetJSON("learn:intel:report:latest", intelligenceReport);
    await upstashCmd(["EXPIRE", `${INTEL_REPORT_KEY_PREFIX}${dateKey}`, String(120 * 86400)]).catch(() => {});

    // growthLogにも同梱して再保存する(daily-report/growth-logの両方から読めるように)。
    // 注: SETはTTLを消すため、日付つきキーは再保存の後で必ずEXPIREを付け直す。
    mergedGrowthLog.intelligence = intelligenceReport;
    mergedGrowthLog.knowledgeByCategoryToday = knowledgeByCategoryToday || mergedGrowthLog.knowledgeByCategoryToday || null;
    // v99: 知能計測・指標保存までを含めた最終の保存先コマンド数に更新する(同日の合算は維持)
    refreshStoreUsage(mergedGrowthLog);
    refreshLoopStats(mergedGrowthLog); // v106.1: 知能計測の段階まで含めた最終値にする
    await upstashSetJSON(`learn:growthlog:${dateKey}`, mergedGrowthLog);
    await upstashSetJSON("learn:growthlog:latest", mergedGrowthLog);
    await upstashCmd(["EXPIRE", `learn:growthlog:${dateKey}`, String(120 * 86400)]).catch(() => {});
  } catch (e) {
    // 知能計測は日次学習の成果を壊してはいけない(ベストエフォート)。
    // ただし黙って消えると「測定していないのに測定済みに見える」ため、errorsに残す。
    mergedGrowthLog.errors = capList([...(mergedGrowthLog.errors || []), `intelligence_report_failed:${e.message}`]);
    await upstashSetJSON(`learn:growthlog:${dateKey}`, mergedGrowthLog).catch(() => {});
    await upstashSetJSON("learn:growthlog:latest", mergedGrowthLog).catch(() => {});
    await upstashCmd(["EXPIRE", `learn:growthlog:${dateKey}`, String(120 * 86400)]).catch(() => {});
  }

  // 最後まで到達したことを記録する(途中で止まった場合は finished:false のまま残る)
  if (upstashEnabled) {
    try {
      closeStageStoreCount(); // v99: 最後の段階の実測も進捗の記録に残す
      closeStageLoop(); // v106.1: 最後の段階の「返事できなかった最長の時間」も残す
      const storeCountAtFinish = storeCountAtStart === null ? null : storeCountNow();
      await upstashSetJSON("learn:progress", {
        date: dateKey, startedAt: runStartedAt, stage: "完了", stageIndex: stageIndex + 1,
        at: new Date().toISOString(),
        elapsedSec: Math.max(0, Math.round((Date.now() - runAt.getTime()) / 1000)),
        finished: true, stages: stageLog.slice(-30),
        // v99: 学習1回の保存先コマンド数(合計)。成長ログの storeUsage と同じ物差し
        storeCommandsThisRun: storeCountAtStart === null || storeCountAtFinish === null ? null : Math.max(0, storeCountAtFinish - storeCountAtStart),
      });
    } catch (e) { warn("progress_finish_save_failed", e); } // v92: 痕跡は残す
  }
  return { ok: true, ...mergedGrowthLog };
  } finally {
    // v106.1: 見張りのタイマーを止める(最後まで走ったときも、途中で例外が出たときも、ここを通る。stop は例外を出さない)
    if (loopWatchRef.current) loopWatchRef.current.stop();
  }
}

// 「昨日の学習」ウィジェット用に、実際に採用された重み変更の履歴を人が読める
// 日本語の箇条書きに変換して添える(ご要望⑧への対応。実データからの機械的な
// 生成であり、LLMによるでっち上げではない)。重みが一度も更新されていない
// 場合は空配列を返す(「まだ検証データが足りません」も正直に区別できるよう、
// hasEnoughDataForLearningフラグも合わせて返す)。
async function getGrowthLog(deps) {
  const { upstashEnabled, upstashGetJSON, upstashCmd } = deps;
  if (!upstashEnabled) {
    return { configured: false, message: "Upstash未設定のため学習ログはまだありません(.envのUPSTASH_REDIS_REST_URL/TOKENを確認してください)。" };
  }
  // ---- v94: 「読めなかった」と「無かった」を区別する ----
  //   本番(2026年9月25〜26日)で保存先が月間上限で止まったとき、この読み出しが null になり
  //   画面は「学習エンジンはまだ一度も実行されていません」と**事実と違う表示**をしていた。
  //   GET の失敗はここで捕まえ、readFailed として正直に返す(ranYet は判定不能=null)。
  // ---- v97(全体監査): 5つの GET(最新記録・答え合わせ累計・3つの累計カウンター)を MGET 1回に ----
  //   まとめる(ホーム画面が開かれるたびに走る読み出しなので、Upstash コマンド数と往復を減らす)。
  //   MGET に対応しない保存先(テストのモック等)では readManyJSON が1件ずつ GET に落とす。
  //   読めなかったカウンターは 0 ではなく null(不明)にする(「無い=0」は正直な0だが、
  //   「読めなかった」を0と表示するとホーム画面が停止中に「知識0件・予測0件」と嘘をつく)。
  const KEYS = ["learn:growthlog:latest", "learn:ownpred:resolved", "knowledge:totalItemsSavedCounter", "memory:totalConclusionsSavedCounter", "learn:ownpred:total"];
  const many = await readManyJSON({ upstashCmd, upstashGetJSON }, KEYS);
  const failedAt = (idx) => many.readFailed || (many.partial && many.values[idx] === null);
  let latest = null;
  let latestReadError = null;
  if (failedAt(0)) {
    latestReadError = String(many.firstError || "store_read_failed").slice(0, 200);
  } else if (many.values[0] && typeof many.values[0] === "object") {
    latest = many.values[0];
  } else if (many.values[0] !== null && many.values[0] !== undefined) {
    latestReadError = "growthlog_parse_failed"; // 壊れた記録(JSONでない)
  }
  let learningSummary = [];
  let learningSummaryReadWarning = null; // v92: 読み出し側の失敗も黙らない(本体は従来どおり返す)
  if (latestReadError) {
    // v94: 読めなかった。「未実行」とは言わない。件数系も 0 ではなく null(不明)にする。
    //   残りの読み出しも同じ保存先なので、ここで打ち切る(無駄な失敗を重ねない)。
    return {
      configured: true, ranYet: null, readFailed: true, storeError: latestReadError,
      message: `保存先(Upstash)から学習の記録を読み出せませんでした(${latestReadError})。学習が実行されていないという意味ではありません。`,
      learningSummary, hasEnoughDataForLearning: null, totalOwnPredictionsResolvedSoFar: null,
      minResolvedForRecalibration: MIN_RESOLVED_FOR_RECALIBRATION,
      engineTotals: { knowledgeItemsTotal: null, memoryConclusionsTotal: null, predictionsTotal: null },
      learningSummaryReadWarning: "skipped_after_store_read_failure",
    };
  }
  try {
    const historyRaw = (await upstashCmd(["LRANGE", "learn:weights:history", "-10", "-1"]).catch(() => [])) || [];
    const historyEntries = historyRaw.map((s) => { try { return JSON.parse(s); } catch (e) { return null; } }).filter(Boolean);
    learningSummary = buildLearningSummary(historyEntries, 5);
  } catch (e) { learningSummaryReadWarning = `learning_summary_read_failed:${String((e && e.message) || e).slice(0, 200)}`; }
  // 読めなかった(通信失敗)カウンターは null、無い(キー未設定)は正直な 0
  const toCount = (idx) => (failedAt(idx) ? null : (parseInt(many.values[idx], 10) || 0));
  const totalResolved = toCount(1);
  const hasEnoughDataForLearning = totalResolved === null ? null : totalResolved >= MIN_RESOLVED_FOR_RECALIBRATION;

  // ---- 「AIの成長レポート」ウィジェット(ご要望⑦)向け: Knowledge/Prediction/
  // Memory各エンジンの累計件数。ホーム画面が読み込まれるたびに登録クラブ全件を
  // ループするのは重すぎるため(/debug.htmlの開発者向け集計とは別に)、
  // knowledgeStore.js/memoryStore.jsが保存の都度INCRしている軽量カウンターを
  // そのまま読むだけ(O(1))。失効しても減らない「累計保存件数」である点は
  // 呼び出し側(index.html)で正直にラベルする。
  const engineTotals = {
    knowledgeItemsTotal: toCount(2),
    memoryConclusionsTotal: toCount(3),
    predictionsTotal: toCount(4),
  };
  const countersReadFailed = [1, 2, 3, 4].some((idx) => failedAt(idx));

  if (!latest) {
    return {
      configured: true, ranYet: false, message: "学習エンジンはまだ一度も実行されていません。",
      learningSummary, hasEnoughDataForLearning, totalOwnPredictionsResolvedSoFar: totalResolved,
      minResolvedForRecalibration: MIN_RESOLVED_FOR_RECALIBRATION, engineTotals,
      learningSummaryReadWarning,
      countersReadFailed, // v97: 累計カウンターの一部が読めなかった(該当項目は null)
    };
  }
  return {
    configured: true, ranYet: true, ...latest,
    learningSummary, hasEnoughDataForLearning, totalOwnPredictionsResolvedSoFar: totalResolved,
    minResolvedForRecalibration: MIN_RESOLVED_FOR_RECALIBRATION, engineTotals,
    // v92: 読み出し時に学習要約が作れなかった場合、その事実を隠さない(null=正常)
    learningSummaryReadWarning,
    countersReadFailed,
  };
}

// RAG(gatherClubKnowledge)がこのクラブに関する「学習済みの事実」を回答の根拠に
// 使えるように、Knowledge Engineに蓄積されている当該クラブの「事実」だけを
// 取り出す(Stage E以降、learn:facts:* ではなくKnowledge Engine経由に統一)。
// 後方互換のため戻り値の形は従来通り { date, statement, teamEn, ... } の配列。
async function getRecentFactsForTeam(deps, teamNameEnglish) {
  const { upstashEnabled, upstashCmd, upstashGetJSON, upstashSetJSON } = deps;
  if (!upstashEnabled || !teamNameEnglish) return [];
  try {
    const knowledgeStore = createKnowledgeStore({ upstashEnabled, upstashCmd, upstashGetJSON, upstashSetJSON });
    const active = await knowledgeStore.getActiveKnowledge(teamNameEnglish);
    return active.facts
      .filter((f) => f.category === "recentFormTrend")
      .map((f) => ({
        date: f.firstSeenAt ? String(f.firstSeenAt).slice(0, 10) : null,
        category: f.category, type: f.type, teamEn: f.teamEn, teamJa: f.teamJa,
        statement: f.statement,
      }));
  } catch (e) {
    return [];
  }
}

module.exports = {
  runDailyLearning, getGrowthLog, getRecentFactsForTeam,
  llmErrorTag, mergeStoreUsage, // v99(テスト対象)
  mergeOddsApiStats, mergeXgCollect, mergeLineupWatch, pickFitRecord, // v101(テスト対象)
  mergeChallengerToday, mergePreKickPromotion, // v103(テスト対象)
  computeFormScore, predictOutcome, backtestAccuracy, outcomeFromScore,
  DEFAULT_WEIGHTS, REGISTERED_TEAMS, LEARNING_STAGES,
  buildReflectionText, mergeGrowthLogs,
  mergeLoopStats, // v106.1(テスト対象): 「返事できなかった最長の時間」の同じ日の合算
  MIN_RESOLVED_FOR_RECALIBRATION, OWN_PRED_RECENT_KEEP, OWN_PREDICT_LOG_CAP, lrangeAllChunked,
  // v80(案8): 全試合拡張(テスト対象)+公開前フルスロットルの状態
  buildExtraFixtureTeams, EXTRA_FIXTURES_CAP, PRELAUNCH_LEARNING, OWN_PREDICT_RESOLVE_CAP,
  llmHttpErrorKind, // v102: 回答AIの失敗の種類(テスト用に公開。llmErrorTag は上で公開済み)
  getTuningHistory,
};
