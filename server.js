/**
 * soccer-analysis-ai-proxy (依存ライブラリ一切なし版)
 * ------------------------------------------------
 * 「世界一分かりやすいサッカー分析AI」を有料API(API-Football / api-sports.io)に
 * 接続するための、最小限のバックエンドプロキシです。
 *
 * なぜこれが必要か:
 *   このプロトタイプはこれまで単一のHTMLファイルだけで動いていました。しかし
 *   API-FootballのAPIキーをHTML/JSに直接書いてしまうと、ページのソースを見れば
 *   誰でもキーを盗み見・悪用できてしまいます。このサーバーはキーを.env(サーバー側
 *   のみ)に保持し、フロントエンドからは「/api/...」という自前のエンドポイントだけを
 *   呼ばせることで、キーを一切外部に露出させずに実データを取得できるようにします。
 *
 * npm install が不要な理由:
 *   express や dotenv を使わず、Node.js に標準搭載されている http / fs / url だけで
 *   書いています。Node.js(18以上)さえ入っていれば、他に何もインストールせず
 *   そのまま `node server.js` で起動できます。
 *
 * 使い方:
 *   1) .env.example を .env にコピーし、API_FOOTBALL_KEY を設定
 *   2) node server.js
 *   3) ブラウザで http://localhost:8787/ を開く(index.html も自動で配信されます)
 */

const http = require("http");
const fs = require("fs");
const path = require("path");
const { URL } = require("url");
const { AsyncLocalStorage } = require("async_hooks");
const crypto = require("crypto"); // v93: Skill鍵の定時間比較

// Stage C: 対話エンジン(議論モード)関連。実体は server/rag/ ・ server/discuss/ ・
// server/llm/ にあり、ここではモジュールとして読み込むだけ(利用箇所は下の方の
// 「Stage C」セクションを参照)。
const { createKnowledgeSource } = require("./rag/knowledgeSource");
// v47「会話を多段思考に」(2026年8月18日・利用者の選択③)
const discussMultiStep = require("./discuss/multiStep");
// v50「チームの地力レーティング」
const { expGoalsFromRatings, RATINGS_KEY } = require("./learning/teamRatings");
// v54「対決の全国ランキング」
const duelLb = require("./learning/duelLeaderboard");
// v57「スタメン確定ウォッチ」: 直前情報レイヤー(朝の予想は凍結)
const lineupWatchLib = require("./learning/lineupWatch");
const oddsApiLib = require("./learning/oddsApi");
const { extractMatchWinnerOdds: extractMatchWinnerOddsLW, impliedProbsPct: impliedProbsPctLW } = require("./learning/roiTracker");
const { planInformationNeeds } = require("./discuss/planner");
const { generateLLM, generateConversation, providerCapabilities, currentProviderName } = require("./llm");
// ---- v104(2026年11月12日): 会話の改良(質問の種類・道具・主題の解決・聞き返し・流れる表示・記憶) ----
const discussIntent = require("./discuss/intent");
const subjectResolver = require("./discuss/subjectResolver");
const discussTools = require("./discuss/tools");
const discussToolLoop = require("./discuss/toolLoop");

// Stage E: Knowledge Engine / Memory Engine / Reasoning Engine(Hypothesis
// Generator + Evidence Ranking)。実体は server/knowledge/・server/memory/・
// server/reasoning/ にある(利用箇所は下の方の「Stage E」セクションを参照)。
const { createKnowledgeStore } = require("./knowledge/knowledgeStore");
const { createRelationshipIndex } = require("./knowledge/relationshipIndex");
const { createMemoryStore } = require("./memory/memoryStore");
const { createAutoQA } = require("./learning/autoQA");
const { createClubProfileEngine } = require("./knowledge/clubProfileEngine");
const { buildEvidencePool, buildPlayerEvidencePool } = require("./reasoning/evidencePool");
// v78(案2): 選手の質問にも6段階の熟考を拡張(選手用の観点・データ種別)
const { PLAYER_HYPOTHESIS_FACTORS } = require("./reasoning/hypothesisGenerator");
const { PLAYER_DATA_SPECS } = require("./reasoning/deliberation");
const { assembleReasoning, formatReasoningForPrompt } = require("./reasoning/reasoningEngine");
// 2026年8月・優先順位④: 6段階の熟考(必要データ取得→仮説生成→仮説比較→反対意見→根拠評価→最終結論)。
const { deliberate } = require("./reasoning/deliberation");

// 毎日学習エンジン(Learning Engine)。実体は server/learning/dailyJob.js。
// 依存(callApiFootball/resolveTeamId/Upstashアクセス関数)は、このファイル自身が
// 定義した後にまとめて注入する(利用箇所は下の方の「Stage D」セクションを参照)。
let { runDailyLearning } = require("./learning/dailyJob");   // テストで差し替えられるよう let
const { getGrowthLog, getRecentFactsForTeam, computeFormScore, LEARNING_STAGES, OWN_PREDICT_LOG_CAP: OWN_PREDICT_LOG_CAP_DISPLAY } = require("./learning/dailyJob");
const dailyJobLib = require("./learning/dailyJob"); // v100: 過去試合によるモデル調整の履歴(getTuningHistory)を日次レポートへ
// 2026年8月・優先順位⑨: 「今日追加した知識0件」が正常な0件(前回から変化なし)
// なのか、異常な0件(未実行・キー未設定・予算切れ等)なのかを実データから判定する。
const { diagnoseZeroKnowledge, diagnoseZeroVerification, getRunHistory, buildEngineStatuses, classifyLearnErrors } = require("./learning/healthCheck");
// 2026年8月・ご指示③: 特徴量生成の共通化(日次学習とオンデマンド分析でズレを起こさない)
const { buildMatchFeatures } = require("./learning/featureEngine");
const ownEloLib = require("./learning/ownElo"); // v105 G: 自前Elo(毎晩の過去試合の作り直しで保存した表)
const contextFeaturesLib = require("./learning/contextFeatures"); // v105 F: 試合の事情(ダービーの印)
const predictedLineupLib = require("./learning/predictedLineup"); // v105 L/E: 予想スタメン・先発11人の評価点(直前の観測・画面)
const seasonRuleLib = require("./learning/seasonRule"); // v105: シーズンの数え方(暦年のリーグの 1〜6月に、終わった前のシーズンを取りに行かない)
const leagueRuleLib = require("./learning/leagueRule"); // v105.1: チームの所属リーグの決め方(直近がカップ戦・欧州の大会でも、国内リーグの順位表を引く)
const v105ChecksLib = require("./learning/v105Checks"); // v105 L/N: 答え合わせの集計(直近30日)
// 2026年8月・優先順位⑤: 予測評価が「変わった時だけ」Memory Engineへ記録する。
const { recordPredictionEvaluation, buildComparisonForResponse } = require("./memory/predictionMemory");
// 2026年8月・完全自動Learning Cycle ⑧: 「本当に昨日より賢くなったのか」を数値で示す。
const { getMetricsTrend } = require("./learning/dailyMetrics");
// 2026年8月・「本当に毎日賢くなるAI」フェーズ(ご指示②⑨⑩):
// 予測精度の毎日測定・学習計画・信頼度の説明をダッシュボードへ返す
const { getAccuracyTrend, computeMarketProbs, oneX2ProbsOf } = require("./learning/accuracyTracker"); // v97: oneX2ProbsOf(最終確率の優先)
// 2026年8月・精度証明ラウンド②: 較正(実測のズレ)に基づく表示勝率の自動補正
const { applyCalibration } = require("./learning/calibrationCorrection");
const probCalibrationLib = require("./learning/probCalibration"); // v101 ★4: 最終確率の温度較正(開示用)
const matchContentLib = require("./learning/matchContent"); // v104 J: 試合内容の予測(表示・開示・会話の道具)
const goalsModelLib = require("./learning/goalsModel"); // v107: 総得点の見込みを、実際の得点から学ぶ(開示・直前版の差し替え)
const noOddsWeightsLib = require("./learning/noOddsWeights"); // v107 案3: オッズの無い試合用の重み(開示)
const confidenceTiersLib = require("./learning/confidenceTiers"); // v104.1 K: 確信ピック(自信ランクと実績)
const { readManyJSON } = require("./learning/storeRead"); // v104.1: 日次レポートのモデル3つ+数字の裏取りを MGET 1回で読む
const discussGrounding = require("./discuss/grounding"); // v104.1 M: 数字の裏取り(回答の数字を取得データと照合)
// 自己改善ループ⑤: 「この1か月でAIが何を改善してきたか」の履歴読み出し
const { getSelfImprovementHistory } = require("./learning/selfImprovement");
// 2026年8月・AI知能計測ラウンド(ご指示③⑤): 考察の質とRAG使用率を、質問時は
// メモリ集計のみ(応答速度への影響ゼロ)で記録する。日次保存はdailyJobが行う。
const intelligenceMetrics = require("./learning/intelligenceMetrics");
const { loadLatestAgenda } = require("./learning/learningAgenda");
const { SOURCE_TRUST, HALF_LIFE_HOURS } = require("./learning/trustEngine");
// /debug診断ページが「毎日学習エンジンが対象にしている全クラブ」を横断して
// Knowledge Engine / Memory Engineの件数を集計するために使う一覧(新機能ではなく
// 既存のクラブ一覧を読み取り専用で再利用するだけ)。
const { REGISTERED_TEAMS } = require("./learning/registeredTeams");

// Prediction Engine v2(拡張特徴量)。/api/match-analysis(AIマッチ分析カード)が
// 「毎日学習エンジンが自動で立てる予測」とは別に、利用者が指定した任意の2クラブに
// ついて、その場で(オンデマンドで)同じロジックを使って分析するために使う。
const {
  computeGoalRateFeatures, computeFatigueFeature,
  fetchInjuryCountFeature, fetchStandingsFeature, fetchHeadToHeadFeature,
  computeHomeAwaySplit, fetchCoachCareer,
  fetchLatestFormation, fetchTeamTopScorer, fetchTeamXgAverage,
} = require("./learning/features");
// リーグの知識(順位表・得点/アシストランキング)をクラブの質問から引くために使う
const _LEAGUE_CFG = require("./learning/leagueConfig");
const {
  EXTENDED_DEFAULT_WEIGHTS, computeMatchFeatures, computeFeatureAvailability, predictOutcomeV2,
  computeMatchProbabilities, mostLikelyScoreline, scorelineOutcome, computeFactorImportance,
  classifyFixtureOfficial,
  // v59: スコアシナリオ上位5件と派生指標(同じスコア分布から取り出す)
  topScorelinesFrom, derivedMatchMetrics,
} = require("./learning/predictionModel");
const predictionModel = require("./learning/predictionModel"); // v98: 特徴量の日本語名(根拠の表示)
// v59「どんな対戦でも1行で分析」: クラブ名の解決と分析の組み立て(外部通信なし)
const matchupLib = require("./learning/matchupAnalysis");
// v62: 学習した大会 / していない大会 の判定(的中率を同じ条件どうしで比べるため)
const learnedComp = require("./learning/learnedCompetitions");
const historicalBackfillLib = require("./learning/historicalBackfill"); // v102 ★2: 保存済みデータセットに入っている学習リーグの反映
const headlineStatsLib = require("./learning/headlineStats"); // v103.1: 見出しの的中率(直近30日・直近1週間・引き分けの割合)
const { TEAM_STATS_KEY, combineVolatility: _combineVolatility } = require("./learning/teamStats");
const { buildEloByNorm: buildEloByNormMU, DAILY_KEY: CLUBELO_DAILY_KEY } = require("./learning/clubElo");
const clubEloDiag = require("./learning/clubElo"); // v73: 診断エンドポイント用(probeDaily)
// 選手個人の実データ統計(2026年8月・知識拡張フェーズ)。
const { computePlayerRealStats, filterMensStatEntries } = require("./learning/playerFeatures");
const { createPlayerProfileEngine } = require("./knowledge/playerProfileEngine");

// ---- .env を自前で読み込む(dotenvパッケージ不使用) ----
function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  const lines = fs.readFileSync(filePath, "utf8").split("\n");
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = val;
  }
}
loadEnvFile(path.join(__dirname, ".env"));

const PORT = process.env.PORT || 8787;
const API_KEY = process.env.API_FOOTBALL_KEY || "";
const VIA_RAPIDAPI = String(process.env.API_FOOTBALL_VIA_RAPIDAPI || "false") === "true";
const DEFAULT_LEAGUES = (process.env.DEFAULT_LEAGUES || "39,140,78,135,61")
  .split(",").map((s) => s.trim()).filter(Boolean);

// ---- AI予測の的中率を「本物の記録」として残すためのUpstash Redis接続設定 ----
// なぜ必要か: このファイルの少し下にある「インメモリキャッシュ」はサーバーメモリ上に
// あるだけなので、Renderの無料プランでは再起動・再デプロイ・スリープ復帰のたびに
// 消えてしまいます。「AIの予測正答率」は消えてはいけない実績データなので、無料で
// 使える外部の永続ストレージ(Upstash Redis)にJSON形式で記録します。
// 未設定でもアプリ全体は普通に動作します(記録機能だけが無効になり、ホーム画面には
// 「記録を開始していません」という正直な表示になります)。
const UPSTASH_URL = String(process.env.UPSTASH_REDIS_REST_URL || "").replace(/\/$/, "");
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || "";
const UPSTASH_ENABLED = !!(UPSTASH_URL && UPSTASH_TOKEN);

const API_HOST = "v3.football.api-sports.io";
// v88: テストがモックAPIサーバーへ向け替えられるように環境変数で上書き可能にする
// (v85でAnthropic側に導入した ANTHROPIC_API_BASE と同じ仕組み。本番では未設定=従来どおり)
const API_BASE = process.env.API_FOOTBALL_API_BASE || `https://${API_HOST}`;

// index.html がどこに置かれているかは、デプロイ方法によって2パターンある:
//   (a) このファイル(server.js)と同じフォルダに index.html を置く
//       (例: GitHubリポジトリの直下に server.js と index.html を一緒に置く構成)
//   (b) このファイルを "server/" のようなサブフォルダに置き、index.html は
//       1つ上のフォルダに置く(ローカル開発時のフォルダ構成)
// 実際にindex.htmlが存在する方を自動的に選ぶことで、どちらの配置でも
// 「トップページが404になる」という事態を避ける。
function resolveStaticRoot() {
  const candidates = [__dirname, path.join(__dirname, "..")];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "index.html"))) return dir;
  }
  return candidates[0]; // index.htmlがどちらにも無い場合(APIプロキシ専用デプロイ)。今まで通り404になるだけで、APIエンドポイントの動作には影響しない
}
const STATIC_ROOT = resolveStaticRoot();

// ---- ごく簡易なインメモリキャッシュ(TTL付き) ----
// 2026年8月・本番で実際に発見されたバグの修正: 以前はキャッシュに「無い」場合も
// cacheGetがnullを返していたため、resolveTeamId/resolvePlayerIdが「本当に
// 見つからなかった」結果をcacheSet(key, null, ...)で意図的にキャッシュしても、
// 呼び出し側の`if (cached !== null) return cached;`という判定では「キャッシュに
// 無い(=null)」のか「キャッシュされた正しい結果がnullだった」のかを区別できず、
// 負のキャッシュが実質的に一度も機能していなかった(常にAPIへ再フェッチしていた)。
// 「エントリが無い」場合はundefinedを返すよう変更し、呼び出し側は`!== undefined`
// で判定することで、null自体を正しくキャッシュできるようにする。
const cache = new Map();
// /api/learning/run-daily をfire-and-forget化(下記参照)したことに伴う、
// 二重起動防止用のフラグ。
let dailyLearningRunning = false;
// ============================================================================
// 2026年8月・最終方針「必ず提出するもの」対応: 性能の常時計測。
// 応答時間(エンドポイント別の平均/p95)・キャッシュヒット率・プロセスの
// CPU/メモリを、追加コストほぼゼロ(メモリ上のカウンタのみ)で常時計測し、
// /api/debug-status で実測値として提出できるようにする。
// 「実装しました」ではなく実測値で示すための土台。
// ============================================================================
const perfStats = {
  startedAt: Date.now(),
  cacheHits: 0,
  cacheMisses: 0,
  endpoints: new Map(), // pathGroup -> { count, totalMs, ring: number[](最新200件) }
};
const PERF_RING_SIZE = 200;
function recordPerf(pathGroup, ms) {
  let e = perfStats.endpoints.get(pathGroup);
  if (!e) {
    if (perfStats.endpoints.size >= 50) return; // 未知のパスの氾濫でメモリを食わない
    e = { count: 0, totalMs: 0, ring: [] };
    perfStats.endpoints.set(pathGroup, e);
  }
  e.count++;
  e.totalMs += ms;
  e.ring.push(ms);
  if (e.ring.length > PERF_RING_SIZE) e.ring.shift();
}
function percentileOf(arr, p) {
  if (!arr.length) return null;
  const sorted = [...arr].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}
function perfSnapshot() {
  const mem = process.memoryUsage();
  const cpu = process.cpuUsage();
  const totalCache = perfStats.cacheHits + perfStats.cacheMisses;
  return {
    uptimeSec: Math.round((Date.now() - perfStats.startedAt) / 1000),
    cache: {
      hits: perfStats.cacheHits, misses: perfStats.cacheMisses,
      hitRatePct: totalCache ? Math.round((perfStats.cacheHits / totalCache) * 1000) / 10 : null,
    },
    memory: { rssMb: Math.round(mem.rss / 1048576), heapUsedMb: Math.round(mem.heapUsed / 1048576) },
    cpu: { userMs: Math.round(cpu.user / 1000), systemMs: Math.round(cpu.system / 1000) },
    endpoints: [...perfStats.endpoints.entries()].map(([path, e]) => ({
      path, count: e.count,
      avgMs: Math.round(e.totalMs / e.count),
      p95Ms: percentileOf(e.ring, 95),
    })).sort((a, b) => b.count - a.count),
    // AI知能計測ラウンド: まだ日次保存されていない考察サンプル数(メモリ集計中)。
    // 質問時にRedisへ書かない設計が本番でも動いていることを外から確認できる。
    intelligenceBuffer: { pendingSamples: intelligenceMetrics.pendingSampleCount() },
    // 成長可視化ラウンド②: API成功率(プロセス起動からの実測)
    apiCalls: apiCallStatsSnapshot(),
  };
}

function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) { perfStats.cacheMisses++; return undefined; }
  if (Date.now() > hit.expires) { cache.delete(key); perfStats.cacheMisses++; return undefined; }
  perfStats.cacheHits++;
  return hit.data;
}
// 第7次監査で発見した欠陥の修正:
//   このMapは「同じ鍵をもう一度読んだとき」にしか期限切れを削除しないため、
//   二度と読まれない鍵(例: 存在しない試合IDでの /api/fixtures/analysis)は
//   永久に残り続けた。認証不要のGETで毎分30件まで積めるため、1日あたり
//   4万件以上がメモリに居座り、Renderの無料プランでは落ちる。
//   保存件数に上限を設け、超えたら期限切れを一掃し、それでも多ければ
//   古いものから捨てる(JavaScriptのMapは挿入順を保つ)。
const CACHE_MAX_ENTRIES = Number(process.env.CACHE_MAX_ENTRIES) || 5000;
function sweepCache() {
  const now = Date.now();
  for (const [k, v] of cache) if (now > v.expires) cache.delete(k);
  if (cache.size <= CACHE_MAX_ENTRIES) return;
  const overflow = cache.size - CACHE_MAX_ENTRIES;
  let removed = 0;
  for (const k of cache.keys()) { cache.delete(k); if (++removed >= overflow) break; }
}
function cacheSet(key, data, ttlMs) {
  if (cache.size >= CACHE_MAX_ENTRIES) sweepCache();
  cache.set(key, { data, expires: Date.now() + ttlMs });
}

// 第7次監査で発見した「鍵の衝突」の修正:
//   `resolve:${name}|${teamHint}|...` のように、利用者が入力した文字列を
//   区切り文字で連結して鍵にしていた。name="A", team="B|C" と
//   name="A|B", team="C" がまったく同じ鍵になるため、**ある選手の成績が
//   別の選手の質問に対して返る**ことが起こりうる。各部品を符号化して連結する。
function cacheKeyOf(prefix, parts) {
  return prefix + ":" + (parts || []).map((v) => encodeURIComponent(String(v ?? ""))).join("|");
}

// ---- v97(全体監査): 「ある利用者だけの失敗」を全員向けキャッシュに入れない ----
//   IP_DAILY_LIMIT(1端末あたりの重い処理の上限)はその利用者だけの状態なのに、以前は
//   他の失敗と同じく {found:false, reason:"IP_DAILY_LIMIT"} を共有キーに5分キャッシュしていた。
//   上限に達した人が1回検索すると、同じ選手・試合を見た**全員**が5分間「見つかりません
//   (上限)」になる。利用者固有の失敗はキャッシュせず、その人にだけ返す。
function isPerClientError(e) {
  return !!(e && e.code === "IP_DAILY_LIMIT");
}
function cacheSetUnlessPerClient(key, payload, ttlMs, e) {
  if (isPerClientError(e)) return;
  cacheSet(key, payload, ttlMs);
}

// 2026年8月・本番調査で発見された不具合の修正(GitHub Actionsの手動実行が
// exit code 28(curlのタイムアウト)で7分前後失敗し続けた件): これまで
// fetch()の呼び出しには一切タイムアウトを設定していなかったため、外部API
// (サッカーデータAPI・Upstash・LLM)のどれか1つでも応答が返ってこない状態に
// 陥ると、そのリクエストは永遠に(Node/Renderがプロセスを強制終了するまで)
// 待ち続けてしまい、日次学習ジョブ全体がフリーズしてしまう構造的な弱点が
// あった。resolveTeamIdの再試行ロジック自体は正しく動作していても、個々の
// fetch呼び出しに時間の上限が無ければ「一時的な障害」を検知すること自体が
// できない。すべてのfetch呼び出しに明示的なタイムアウトを設け、外部APIが
// 応答しない場合は決められた時間で確実にエラーとして扱われるようにする
// (エラーになれば、既存の再試行・キャッシュしない、というロジックが正しく
// 機能する)。テスト・デバッグ用に環境変数で上限時間を上書きできるようにしておく
// (自動テストでは短い値に設定し、実際に何秒も待たずにタイムアウト動作を検証する)。
const API_FOOTBALL_TIMEOUT_MS = parseInt(process.env.API_FOOTBALL_TIMEOUT_MS, 10) || 20000;
const UPSTASH_TIMEOUT_MS = parseInt(process.env.UPSTASH_TIMEOUT_MS, 10) || 15000;
function fetchWithTimeout(url, options = {}, timeoutMs = 20000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { ...options, signal: controller.signal })
    .catch((e) => {
      if (e && e.name === "AbortError") {
        // ---- 2026年8月7日のセキュリティ監査の指摘 ----
        //   ここでURL全体をメッセージに入れており、そのメッセージが
        //   /api/* の共通catchでHTTP応答本文にそのまま返っていた。
        //   Upstashがタイムアウトすると **保存先のホスト名が外部に漏れる**。
        //   識別に必要なのはホスト名までなので、パスとクエリは落とす。
        //   ホスト名そのものも出さない。保存先(Upstash)のホスト名は
        //   それ自体が当てにいける情報なので、**用途の名前** だけを返す。
        let where = "外部サービス";
        try {
          const u = new URL(typeof url === "string" ? url : url.toString());
          const h = u.hostname;
          if (/upstash/i.test(h)) where = "保存先(データベース)";
          else if (/api-sports|api-football|rapidapi/i.test(h)) where = "サッカーデータAPI";
          else if (/anthropic/i.test(h)) where = "AI(文章生成)";
          else if (/openligadb/i.test(h)) where = "OpenLigaDB";
          else if (/thesportsdb/i.test(h)) where = "TheSportsDB";
          else if (/wikipedia/i.test(h)) where = "Wikipedia";
        } catch (e2) { /* URLとして読めなければ何も書かない */ }
        const err = new Error(`リクエストがタイムアウトしました(${timeoutMs}ms・接続先: ${where})`);
        err.code = "TIMEOUT";
        err.hostname = where;
        throw err;
      }
      throw e;
    })
    .finally(() => clearTimeout(timer));
}

// ---- Upstash Redis REST APIへの薄いラッパー ----
// Upstashは「1コマンド1リクエスト」のシンプルなREST APIを提供している。ここでは
// 汎用の「コマンド配列をそのままPOSTする」形式(例: ["SET","key","value"])を使う。
// これにより GET/SET だけでなく、INCR(正答数などの原子的なカウンター増加)や
// RPUSH/LRANGE/LREM/LTRIM(未解決の予測一覧・直近の記録一覧)もすべて同じ関数で
// 呼び出せる。値の中身(JSON文字列)にどんな文字が含まれていても、リクエスト自体を
// JSON化して送るので壊れる心配がない。
// ============================================================================
// v94(2026年9月26日)・本番事故からの修正: 保存先(Upstash)の健全性と使用量
// ----------------------------------------------------------------------------
// 実測(9/25〜9/26): 無料プランの月間上限(50万コマンド)に達し、全コマンドが
//   「ERR max requests limit exceeded」で拒否された。すると
//   ① 自己修復(maybeSelfHealDailyLearning)が「学習の記録が読めない(null)」を
//      「学習が古い」と誤判定し、
//   ② 実行ロックの確認(tryAcquireDailyRunLock)は失敗時に「許可」へ倒れていたため、
//   **約15分ごとに毎日の学習が繰り返し起動**した。保存できないので成果はゼロのまま、
//   API-Football(Pro・1日7,500件)を 9/26 04:13 UTC の時点で利用者予約分の20件まで
//   使い切っていた(x-ratelimit-requests-remaining=20 を実測)。
//
// 対策(このブロック+各呼び出し側):
//   ・保存先の直近の成否をここで一元的に記録する(storeHealth)。
//   ・「読めなかった」と「無かった」を区別する読み出し(upstashGetJSONOrThrow)。
//   ・保存先が止まっている間は、保存できない重い処理(学習・監視・自己修復)を
//     **始めない**(fail-closed)。保存できない学習は成果が残らず費用だけかかる。
//   ・コマンド使用量を数え、月間上限に近づいたら日次レポート等で警告する。
// ============================================================================
const STORE_DOWN_WINDOW_MS = Number(process.env.STORE_DOWN_WINDOW_MS) || 60 * 1000;
const STORE_DOWN_CONSECUTIVE = Number(process.env.STORE_DOWN_CONSECUTIVE) || 3;
// 上限超過を見たら、最低この時間は「止まっている」扱いを続ける。
// 実測(9/26)では上限中でも稀に通るコマンドがあり、1回の成功で解除すると
// 空回りが再開してしまうため(テストでは 0 を指定して即時解除にできる)。
const STORE_QUOTA_STICKY_MS = Number.isFinite(Number(process.env.STORE_QUOTA_STICKY_MS))
  ? Number(process.env.STORE_QUOTA_STICKY_MS) : 10 * 60 * 1000;
const storeHealth = {
  consecutiveErrors: 0, totalErrors: 0, lastErrorAt: 0, lastErrorMessage: null,
  lastOkAt: 0, quotaExceeded: false, quotaExceededAt: 0, downSince: 0,
};
function isQuotaExceededMessage(msg) {
  return /max requests limit exceeded/i.test(String(msg || ""));
}
function noteStoreOk() {
  const now = Date.now();
  storeHealth.lastOkAt = now;
  storeHealth.consecutiveErrors = 0;
  // 上限超過の解除は、最後に上限エラーを見てから STORE_QUOTA_STICKY_MS 経過後の成功で行う
  if (storeHealth.quotaExceeded && (now - storeHealth.quotaExceededAt) >= STORE_QUOTA_STICKY_MS) {
    storeHealth.quotaExceeded = false;
    console.log("[store] 保存先(Upstash)の上限超過が解除されたと判定しました(成功を観測)");
  }
  if (!storeHealth.quotaExceeded) storeHealth.downSince = 0;
}
function noteStoreError(e) {
  const now = Date.now();
  const msg = String((e && e.message) || e || "").slice(0, 200);
  storeHealth.consecutiveErrors++;
  storeHealth.totalErrors++;
  storeHealth.lastErrorAt = now;
  storeHealth.lastErrorMessage = msg;
  if (isQuotaExceededMessage(msg)) { storeHealth.quotaExceeded = true; storeHealth.quotaExceededAt = now; }
  if (!storeHealth.downSince && (storeHealth.quotaExceeded || storeHealth.consecutiveErrors >= STORE_DOWN_CONSECUTIVE)) {
    storeHealth.downSince = now;
    console.error("[store] 保存先(Upstash)が応答しない状態と判定しました:", msg);
  }
}
// 保存先が「いま止まっている」か。
//   ・上限超過のエラーを直近に見た → 止まっている(成功が観測されるまで)
//   ・連続 N 回失敗し、最後の失敗が直近 STORE_DOWN_WINDOW_MS 以内 → 止まっている
function storeIsDown() {
  if (!UPSTASH_ENABLED) return false;
  const now = Date.now();
  if (storeHealth.quotaExceeded) return true;
  return storeHealth.consecutiveErrors >= STORE_DOWN_CONSECUTIVE
    && (now - storeHealth.lastErrorAt) < STORE_DOWN_WINDOW_MS;
}
function storeStatusSnapshot() {
  const down = storeIsDown();
  return {
    configured: UPSTASH_ENABLED,
    down,
    quotaExceeded: storeHealth.quotaExceeded,
    consecutiveErrors: storeHealth.consecutiveErrors,
    totalErrorsThisProcess: storeHealth.totalErrors,
    lastErrorAt: storeHealth.lastErrorAt ? new Date(storeHealth.lastErrorAt).toISOString() : null,
    lastErrorMessage: storeHealth.lastErrorMessage,
    lastOkAt: storeHealth.lastOkAt ? new Date(storeHealth.lastOkAt).toISOString() : null,
    downSince: storeHealth.downSince ? new Date(storeHealth.downSince).toISOString() : null,
    noteJa: !UPSTASH_ENABLED
      ? "保存先(Upstash)が未設定です。"
      : down
        ? (storeHealth.quotaExceeded
          ? "保存先(Upstash)が月間コマンド上限に達しており、読み書きが拒否されています。上限が戻るか、プランを切り替えるまで学習・記録は保存できません。"
          : "保存先(Upstash)への接続が連続して失敗しています。復旧するまで学習・記録は保存できません。")
        : "保存先(Upstash)は応答しています。",
  };
}

// ---- 使用量カウンター(コマンド数) ----
//   Upstashの課金・上限は「コマンド数」(まとめ送りは中のコマンド数ぶん)。
//   MGET/MSET/DEL などの複数キーコマンドが何コマンド扱いになるかは公式に確認できて
//   いないため、コマンド数(1)として数えたうえで、複数キーの引数総数を別に出す
//   (実際の請求がどちら寄りかを利用者が照合できるようにする)。
//   月をまたいだら数え直す。プロセス再起動で消えないよう、1時間に1回だけ
//   INCRBY で保存先に積み上げる(=月720コマンド。保存先が止まっている間は送らない)。
const UPSTASH_MONTHLY_LIMIT = Number.isFinite(Number(process.env.UPSTASH_MONTHLY_LIMIT))
  ? Number(process.env.UPSTASH_MONTHLY_LIMIT) : 500000; // 無料プランの月間上限。従量制なら 0 で「上限なし」
const UPSTASH_MONTHLY_WARN = Number.isFinite(Number(process.env.UPSTASH_MONTHLY_WARN))
  ? Number(process.env.UPSTASH_MONTHLY_WARN) : 400000;
const UPSTASH_USAGE_FLUSH_MS = Number(process.env.UPSTASH_USAGE_FLUSH_MS) || 60 * 60 * 1000;
const MULTI_KEY_COMMANDS = new Set(["MGET", "MSET", "DEL", "UNLINK", "EXISTS", "TOUCH"]);
function utcMonthKey(d) { return (d || new Date()).toISOString().slice(0, 7); }
function utcDayKey(d) { return (d || new Date()).toISOString().slice(0, 10); }
const upstashUsage = {
  monthKey: utcMonthKey(), monthCommands: 0, monthMultiKeyArgs: 0,
  dayKey: utcDayKey(), dayCommands: 0,
  byKind: { single: 0, pipeline: 0, multiKey: 0 },
  failedCommands: 0,
  unflushed: 0, storedMonthTotal: null, lastFlushAt: 0, flushFailures: 0, flushInFlight: false,
  processStartedAt: new Date().toISOString(),
  // v99: このプロセスが起動してからの累計(月替わりでも0に戻さない)。
  //   学習1回が保存先コマンドを何件使ったかを「開始時と終了時の差」で測るための物差し。
  //   月間カウンターは月替わりで0に戻るため、月をまたぐ学習で差がマイナスになる。
  processCommands: 0,
};
function rolloverUsageIfNeeded() {
  const m = utcMonthKey();
  if (m !== upstashUsage.monthKey) {
    upstashUsage.monthKey = m; upstashUsage.monthCommands = 0; upstashUsage.monthMultiKeyArgs = 0;
    upstashUsage.byKind = { single: 0, pipeline: 0, multiKey: 0 };
    upstashUsage.unflushed = 0; upstashUsage.storedMonthTotal = null;
  }
  const d = utcDayKey();
  if (d !== upstashUsage.dayKey) { upstashUsage.dayKey = d; upstashUsage.dayCommands = 0; }
}
function countUpstashCommand(commandArray, kind) {
  rolloverUsageIfNeeded();
  upstashUsage.monthCommands++;
  upstashUsage.dayCommands++;
  upstashUsage.unflushed++;
  upstashUsage.processCommands++; // v99
  upstashUsage.byKind[kind === "pipeline" ? "pipeline" : "single"]++;
  const name = Array.isArray(commandArray) && commandArray.length ? String(commandArray[0]).toUpperCase() : "";
  if (MULTI_KEY_COMMANDS.has(name) && commandArray.length > 2) {
    upstashUsage.byKind.multiKey++;
    upstashUsage.monthMultiKeyArgs += (commandArray.length - 1);
  }
}
function upstashUsageSnapshot() {
  rolloverUsageIfNeeded();
  const stored = Number.isFinite(upstashUsage.storedMonthTotal) ? upstashUsage.storedMonthTotal : null;
  // 推定月間使用量 = 保存先に積み上げ済みの合計(他プロセス分も含む) + まだ積み上げていない分
  const monthEstimate = stored !== null ? stored + upstashUsage.unflushed : upstashUsage.monthCommands;
  const limit = UPSTASH_MONTHLY_LIMIT > 0 ? UPSTASH_MONTHLY_LIMIT : null;
  const pct = limit ? Math.round((monthEstimate / limit) * 1000) / 10 : null;
  const level = !limit ? "none" : monthEstimate >= limit ? "exceeded" : monthEstimate >= UPSTASH_MONTHLY_WARN ? "warn" : "ok";
  return {
    monthKey: upstashUsage.monthKey,
    monthEstimate,
    monthEstimateBasis: stored !== null ? "store+process" : "process-only",
    monthCommandsThisProcess: upstashUsage.monthCommands,
    monthMultiKeyArgsThisProcess: upstashUsage.monthMultiKeyArgs,
    todayCommandsThisProcess: upstashUsage.dayCommands,
    byKindThisProcess: { ...upstashUsage.byKind },
    failedCommandsThisProcess: upstashUsage.failedCommands,
    monthlyLimit: limit, warnAt: limit ? UPSTASH_MONTHLY_WARN : null, pctOfLimit: pct, level,
    processStartedAt: upstashUsage.processStartedAt,
    lastFlushAt: upstashUsage.lastFlushAt ? new Date(upstashUsage.lastFlushAt).toISOString() : null,
    flushFailures: upstashUsage.flushFailures,
    // v103(本番実測 12/2): 再起動の直後(保存済みの今月ぶんを読み戻す前)は、再起動のあとに送った分だけの小さい数になる。
    //   「今月は10コマンド」と読めてしまうので、読み戻す前であることを文と印(provisional)で伝える。
    provisional: UPSTASH_ENABLED && stored === null,
    noteJa: (UPSTASH_ENABLED && stored === null)
      ? `保存済みの今月ぶんの合計を、まだ読み戻していません(再起動の直後、または保存先から読めなかったとき)。この数(${monthEstimate.toLocaleString("en-US")}コマンド)は、起動のあとにこのサーバーが送った分だけで、今月の合計ではありません。`
      : !limit
      ? `今月の推定使用量 ${monthEstimate.toLocaleString("en-US")}コマンド(上限なし・従量制の設定)。`
      : level === "exceeded"
        ? `今月の推定使用量 ${monthEstimate.toLocaleString("en-US")}コマンドで、月間上限(${limit.toLocaleString("en-US")})に達しています。`
        : level === "warn"
          ? `今月の推定使用量 ${monthEstimate.toLocaleString("en-US")}コマンド(上限${limit.toLocaleString("en-US")}の${pct}%)。上限に近づいています。`
          : `今月の推定使用量 ${monthEstimate.toLocaleString("en-US")}コマンド(上限${limit.toLocaleString("en-US")}の${pct}%)。`,
    countingNoteJa: "サーバーが送ったコマンド数の実測です(まとめ送りは中のコマンド数ぶん、複数キーのコマンドは1として数え、引数総数は別欄)。サーバー以外(GitHub Actions等)からの直接アクセスは含みません。",
  };
}
// 1時間に1回、まだ積み上げていない分を保存先へ加算する(保存先が止まっていれば送らない)
// v98: 本番実測(11/5)で、再デプロイが続くと「起動から1時間未満のプロセスが数えた分」
//   (約5,000コマンド)が積み上げ前に消え、月間推定が実際より小さくなっていた。
//   ①未積み上げが UPSTASH_USAGE_FLUSH_MAX(既定2,000)を超えたら時間を待たずに積み上げる
//   ②プロセス終了(SIGTERM/beforeExit)時に必ず積み上げる(flushUpstashUsageOnExit)
const UPSTASH_USAGE_FLUSH_MAX = Math.max(100, Number(process.env.UPSTASH_USAGE_FLUSH_MAX) || 2000);
async function maybeFlushUpstashUsage(opts) {
  const force = !!(opts && opts.force);
  if (!UPSTASH_ENABLED || upstashUsage.flushInFlight) return;
  const now = Date.now();
  const dueByTime = now - upstashUsage.lastFlushAt >= UPSTASH_USAGE_FLUSH_MS;
  const dueBySize = upstashUsage.unflushed >= UPSTASH_USAGE_FLUSH_MAX;
  if (!force && !dueByTime && !dueBySize) return;
  if (storeIsDown()) return;
  const n = upstashUsage.unflushed;
  if (n <= 0) { if (dueByTime) upstashUsage.lastFlushAt = now; return; }
  upstashUsage.flushInFlight = true;
  try {
    const key = `ops:upstash:usage:${upstashUsage.monthKey}`;
    // INCRBY 自身も1コマンド。送る前に数える(送った後に失敗しても数は残す)
    const total = await upstashCmd(["INCRBY", key, String(n + 1)]);
    upstashUsage.unflushed = Math.max(0, upstashUsage.unflushed - (n + 1));
    if (Number.isFinite(Number(total))) upstashUsage.storedMonthTotal = Number(total);
    upstashUsage.lastFlushAt = Date.now();
    // 初回だけ寿命をつける(40日で自動削除。月キーなので翌月には不要になる)
    if (Number(total) === n + 1) await upstashCmd(["EXPIRE", key, String(40 * 86400)]).catch(() => {});
  } catch (e) {
    upstashUsage.flushFailures++;
    upstashUsage.lastFlushAt = Date.now(); // 失敗しても連打しない(次は1時間後)
  } finally {
    upstashUsage.flushInFlight = false;
  }
}
// v98: プロセス終了時の積み上げ(再デプロイで数えた分が消えないように)。
//   終了を遅らせないよう最長 UPSTASH_USAGE_EXIT_FLUSH_MS(既定2.5秒)で打ち切る。
const UPSTASH_USAGE_EXIT_FLUSH_MS = Math.max(500, Number(process.env.UPSTASH_USAGE_EXIT_FLUSH_MS) || 2500);
async function flushUpstashUsageOnExit() {
  if (!UPSTASH_ENABLED || upstashUsage.unflushed <= 0) return false;
  let timer = null;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve("timeout"), UPSTASH_USAGE_EXIT_FLUSH_MS); });
  try {
    const r = await Promise.race([maybeFlushUpstashUsage({ force: true }).then(() => "done"), timeout]);
    return r === "done";
  } catch (e) { return false; } finally { if (timer) clearTimeout(timer); }
}
// 起動時に、保存先に積み上げ済みの今月合計を1回だけ読む(再起動で推定がゼロに戻らないように)
let upstashUsageBootLoaded = false;
async function loadUpstashUsageFromStoreOnce() {
  if (upstashUsageBootLoaded || !UPSTASH_ENABLED) return;
  upstashUsageBootLoaded = true;
  try {
    const raw = await upstashCmd(["GET", `ops:upstash:usage:${upstashUsage.monthKey}`]);
    if (raw !== null && raw !== undefined && Number.isFinite(Number(raw))) upstashUsage.storedMonthTotal = Number(raw);
    else upstashUsage.storedMonthTotal = 0;
  } catch (e) { /* 読めなければ process-only の推定のまま(嘘をつかない) */ }
}

async function upstashCmd(commandArray) {
  if (!UPSTASH_ENABLED) {
    const err = new Error("Upstash未設定(.envのUPSTASH_REDIS_REST_URL/TOKENを確認してください)");
    err.code = "NO_UPSTASH";
    throw err;
  }
  countUpstashCommand(commandArray, "single");
  let json;
  try {
    const res = await fetchWithTimeout(UPSTASH_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${UPSTASH_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify(commandArray),
    }, UPSTASH_TIMEOUT_MS);
    json = await res.json();
  } catch (e) {
    upstashUsage.failedCommands++;
    noteStoreError(e);
    throw e;
  }
  if (json && json.error) {
    const err = new Error("Upstash error: " + json.error);
    upstashUsage.failedCommands++;
    noteStoreError(err);
    throw err;
  }
  noteStoreOk();
  return json ? json.result : null;
}
// 「読めなかった(通信・上限などの失敗)」と「無かった(null)」を区別する読み出し。
//   upstashGetJSON は両方を null に潰すため、「記録が無い=一度も動いていない」と
//   誤判定する場所(自己修復・成長ログ・健康診断)ではこちらを使う。
async function upstashGetJSONOrThrow(key) {
  const raw = await upstashCmd(["GET", key]);
  if (raw === null || raw === undefined) return null;
  return JSON.parse(raw);
}
// 複数キーを1コマンドで読む(往復を減らす)。失敗時は1件ずつに落として必ず返す。
//   戻り値は keys と同じ長さの配列(読めなかった/無かった要素は null)。
async function upstashMGetJSON(keys) {
  const list = (keys || []).filter(Boolean);
  if (!list.length) return { values: [], readMode: "none" };
  try {
    const raw = await upstashCmd(["MGET", ...list]);
    if (Array.isArray(raw) && raw.length === list.length) {
      return {
        readMode: "mget",
        values: raw.map((v) => { if (v === null || v === undefined) return null; try { return JSON.parse(v); } catch (e) { return null; } }),
      };
    }
  } catch (e) { /* 下で1件ずつに落とす */ }
  const values = [];
  for (const k of list) values.push(await upstashGetJSON(k));
  return { readMode: "per-key", values };
}
// v97(全体監査): 「読めなかった」を握り潰さない複数キー読み出し。
//   upstashMGetJSON は失敗時に1件ずつの GET へ落とし、それも失敗すると null を返すため、
//   呼び出し側は「保存先が落ちている」のか「本当に無い」のかを区別できなかった
//   (トップページの各カードが停止中に「予想はありません」「データなし」と断定して
//   5〜30分キャッシュしていた)。こちらは失敗をそのまま投げるので、呼び出し側で
//   readFailed を立てて短いキャッシュ(60秒)にできる。
//   ・最大100キーずつに分けて MGET(1回のリクエストが大きくなりすぎないように)
//   ・戻り値は keys と同じ長さの配列(無かった要素は null)
async function upstashMGetJSONStrict(keys, { chunk = 100 } = {}) {
  const list = (keys || []).filter(Boolean);
  if (!list.length) return [];
  if (storeIsDown()) {
    const err = new Error("STORE_UNAVAILABLE");
    err.code = "STORE_UNAVAILABLE";
    throw err;
  }
  const out = [];
  const parse = (v) => { if (v === null || v === undefined) return null; if (typeof v === "object") return v; try { return JSON.parse(v); } catch (e) { return null; } };
  for (let i = 0; i < list.length; i += chunk) {
    const part = list.slice(i, i + chunk);
    const raw = await upstashCmd(["MGET", ...part]); // 失敗はそのまま投げる(呼び出し側で readFailed)
    if (!Array.isArray(raw) || raw.length !== part.length) {
      // MGET に対応しない保存先(テストのフック等): 1件ずつ GET(こちらも失敗は投げる)
      for (const k of part) out.push(parse(await upstashCmd(["GET", k])));
      continue;
    }
    for (const v of raw) out.push(parse(v));
  }
  return out;
}
// ============================================================================
// 2026年8月8日・「正答率の更新が遅い」の実測と対処
// ----------------------------------------------------------------------------
// 実測(scripts/resolve_profile_test.js):
//   保留60件を答え合わせする1回の処理の内訳
//     保存先(Upstash)  37,040ms / 614往復  … 全体の 97%
//     サッカーAPI        1,000ms /   4回   … 全体の  3%
//     アプリ内の計算        30ms            … 全体の  0%
//   1件の答え合わせに、Upstashと 10.2往復 していた。
//
// 原因は「1コマンド = 1回のHTTPS往復」だったこと。取得している内容でも、
// 計算量でもなく、**純粋に往復回数** が時間を決めていた。
//
// Upstashは複数コマンドを1回のリクエストにまとめる /pipeline に対応している。
// 送る内容も、実行順も、結果もまったく同じで、往復回数だけが減る。
// つまり **精度・データ量・APIコストに一切影響しない高速化** ができる。
let upstashPipeline = async function upstashPipelineImpl(commands) {
  if (!UPSTASH_ENABLED) {
    const err = new Error("Upstash未設定(.envのUPSTASH_REDIS_REST_URL/TOKENを確認してください)");
    err.code = "NO_UPSTASH";
    throw err;
  }
  const list = (commands || []).filter(Boolean);
  if (!list.length) return [];
  // 1回のリクエストが大きくなりすぎないように分割する(タイムアウトを避ける)
  const CHUNK = Number(process.env.UPSTASH_PIPELINE_CHUNK) || 50;
  const out = [];
  for (let i = 0; i < list.length; i += CHUNK) {
    const chunk = list.slice(i, i + CHUNK);
    chunk.forEach((c) => countUpstashCommand(c, "pipeline")); // v94: 使用量は中のコマンド数ぶん
    let json;
    try {
      const res = await fetchWithTimeout(`${UPSTASH_URL.replace(/\/$/, "")}/pipeline`, {
        method: "POST",
        headers: { Authorization: `Bearer ${UPSTASH_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify(chunk),
      }, UPSTASH_TIMEOUT_MS);
      json = await res.json();
    } catch (e) {
      upstashUsage.failedCommands += chunk.length;
      noteStoreError(e);
      throw e;
    }
    if (!Array.isArray(json)) {
      const err = new Error("Upstash pipeline error: " + JSON.stringify(json && json.error ? json.error : json).slice(0, 200));
      err.code = "PIPELINE_ERROR";
      upstashUsage.failedCommands += chunk.length;
      noteStoreError(err);
      throw err;
    }
    // まとめ送りでは、個々のコマンドの失敗は要素ごとの error として返る
    // (上限超過は全要素が error になる)。1つでも成功があれば保存先は生きている。
    const anyOk = json.some((r) => r && Object.prototype.hasOwnProperty.call(r, "result"));
    const allErr = json.length > 0 && json.every((r) => r && r.error);
    if (allErr) {
      // 全要素が失敗 = 保存先側の障害(上限超過など)。呼び出し側が「無かった(null)」と
      // 取り違えないよう、まとめ送り全体の失敗として投げる(1件ずつの経路と同じ扱い)。
      upstashUsage.failedCommands += chunk.length;
      const err = new Error("Upstash error: " + String(json[0].error).slice(0, 200));
      err.code = "PIPELINE_ALL_FAILED";
      noteStoreError(err);
      throw err;
    } else if (anyOk) {
      noteStoreOk();
    }
    json.forEach((r) => out.push(r && Object.prototype.hasOwnProperty.call(r, "result") ? r.result : null));
  }
  return out;
};

// まとめて送るが、まとめ送りが使えない環境でも必ず動く(1件ずつに落とす)。
// 「速くするために動かなくなる」ことが無いようにするための保険。
// v94: 以前は一度失敗すると **プロセスが生きている限り** 1件ずつのままだった。
//   保存先の一時的な障害(上限超過・タイムアウト)でもそうなり、復旧後も遅いまま
//   だったため、切り替えは一定時間(既定10分)で自動的に元に戻す。
const PIPELINE_DISABLE_MS = Number(process.env.PIPELINE_DISABLE_MS) || 10 * 60 * 1000;
let pipelineDisabledUntil = 0;
function pipelineDisabledNow() { return Date.now() < pipelineDisabledUntil; }
let upstashHooksActive = false; // テストが保存先を差し替えているか
async function upstashCmdBatch(commands) {
  const list = (commands || []).filter(Boolean);
  if (!list.length) return [];
  if (!pipelineDisabledNow() && !upstashHooksActive) {
    try { return await upstashPipeline(list); }
    catch (e) {
      pipelineDisabledUntil = Date.now() + PIPELINE_DISABLE_MS;
      console.error(`[upstash] まとめ送りが失敗したため、${Math.round(PIPELINE_DISABLE_MS / 60000)}分間は1件ずつに切り替えます:`, e && e.message);
      // 保存先そのものが止まっているなら、1件ずつ送っても同じ失敗を繰り返すだけ
      if (storeIsDown()) return list.map(() => null);
    }
  }
  const out = [];
  for (const c of list) out.push(await upstashCmd(c).catch(() => null));
  return out;
}

// ---- 「判定できなかった」と「判定できて偽だった」を区別できる版 ----
//   二重計上を防ぐ鍵では、この2つの意味がまったく違う。
//     結果が null       = 既に鍵がある = 数えてはいけない
//     判定できなかった   = 通信が失敗した = **数える側に倒す**
//                          (取りこぼしを永久化させないため。従来からの方針)
//   まとめて送る形にしたとき、両方が null になって区別できなくなり、
//   通信が失敗した試合が二度と数えられなくなっていた(検証で発見)。
async function upstashCmdBatchDetailed(commands) {
  const list = (commands || []).filter(Boolean);
  if (!list.length) return [];
  if (!pipelineDisabledNow() && !upstashHooksActive) {
    try {
      const results = await upstashPipeline(list);
      return results.map((r) => ({ determined: true, result: r }));
    } catch (e) {
      pipelineDisabledUntil = Date.now() + PIPELINE_DISABLE_MS;
      console.error(`[upstash] まとめ送りが失敗したため、${Math.round(PIPELINE_DISABLE_MS / 60000)}分間は1件ずつに切り替えます:`, e && e.message);
      // 保存先そのものが止まっているなら「判定できなかった」を即時に返す(同じ失敗を繰り返さない)
      if (storeIsDown()) return list.map(() => ({ determined: false, result: null }));
    }
  }
  const out = [];
  for (const c of list) {
    try { out.push({ determined: true, result: await upstashCmd(c) }); }
    catch (e) { out.push({ determined: false, result: null }); }
  }
  return out;
}

async function upstashGetJSON(key) {
  try {
    const raw = await upstashCmd(["GET", key]);
    if (raw === null || raw === undefined) return null;
    return JSON.parse(raw);
  } catch (e) {
    return null;
  }
}
async function upstashSetJSON(key, value) {
  try {
    await upstashCmd(["SET", key, JSON.stringify(value)]);
    return true;
  } catch (e) {
    return false;
  }
}

// ---- 2026年8月・第7次監査で発見した時差の欠陥への対応 ----
//
// このアプリの利用者は日本にいますが、日付キーはすべてUTCで作られていました。
// 実害が2つありました。
//
//  (1) 日次学習ジョブは GitHub Actions の cron "0 19 * * *"(UTC19時=日本時間の
//      翌朝4時)に走ります。日本の利用者が「今朝動いた」と感じる実行が、
//      **前日のUTC日付**のキーへ保存されます。一方で健康診断は
//      「今日(UTC)の記録があるか」を見るため、日本時間の朝9時から翌朝4時まで
//      ——つまり日本人が起きているあいだ中ずっと——
//      「本日は実行記録がありません。GitHub Actionsが動いていない可能性があります」
//      と表示していました。**毎日賢くなっていることを証明するはずの画面が、
//      毎日ほぼ一日中「壊れています」と嘘をついていた**ことになります。
//
//  (2) 「📡 本日の実際の試合」も同じで、日本時間の0時〜9時のあいだは
//      前日の試合が「本日の試合」として表示されていました。
//
// 学習の記録キーは「日本時間の日付」に統一します(利用者にとっての1日と、
// 記録上の1日を一致させるため)。既存のUTCキーは自然に置き換わります。
const APP_TIMEZONE_OFFSET_HOURS = Number(process.env.APP_TIMEZONE_OFFSET_HOURS ?? 9); // 既定=日本時間(UTC+9)
function appDateKey(date) {
  const d = date ? new Date(date) : new Date();
  return new Date(d.getTime() + APP_TIMEZONE_OFFSET_HOURS * 60 * 60 * 1000).toISOString().slice(0, 10);
}

// ---- 2026年8月・第7次監査で発見した欠陥への対応(利用者の識別) ----
//   これまでは `req.headers["x-forwarded-for"]` をそのまま鍵にしていた。
//   このヘッダーは誰でも自由に書ける値なので、リクエストごとに違う値を送るだけで
//   「1分30回まで」の制限も「AI考察1日10回まで」の制限も**完全に無効化**できた。
//   さらに、その値ごとにMapのエントリが増え続け、掃除もされていなかった。
//
//   Renderのようなプロキシ配下では、X-Forwarded-For の**最も右側**が
//   直前のプロキシ、**左端**が自称の値になる。信頼できるのはプロキシが付け足した
//   部分なので、左端(自己申告)ではなく、実際の接続元も併せて鍵にする。
//   完全な対策ではないが、ヘッダーを1つ書き換えるだけで無制限になる状態は解消できる。
function clientKeyFromRequest(req) {
  const socketIp = (req.socket && req.socket.remoteAddress) || "unknown";
  const xff = String(req.headers["x-forwarded-for"] || "");
  // 一番右(=直前のプロキシが実際に観測した接続元)を使う
  const rightMost = xff.split(",").map((v) => v.trim()).filter(Boolean).pop() || "";
  // 実接続元も鍵に含めることで、ヘッダーだけを変えても鍵が無限に増えないようにする
  return `${socketIp}|${rightMost}`.slice(0, 100);
}

// ---- ごく簡易なレート制限(IPごと・1分あたり30リクエストまで) ----
const rateBuckets = new Map();
// 第7次監査での追加: このMapは一度も掃除されていなかったため、
// 鍵が増え続けるとメモリを圧迫した。古くなったバケツを定期的に捨てる。
const RATE_BUCKETS_MAX = 5000;
// 上限は環境変数で調整できるようにする(既定30。検証用に一時的に緩めたい場合に使う)
const RATE_LIMIT_PER_MINUTE = Number(process.env.RATE_LIMIT_PER_MINUTE) || 30;
// ---- v97(全体監査): 「軽い読み出し」と「重い処理」で1分あたりの枠を分ける ----
//   ホーム画面は1回の表示で約15〜18本の API を呼ぶ(すべてサーバー側キャッシュ/保存先の読み出しで、
//   利用者の操作で API-Football を呼ぶものではない)。従来は全部が同じ「1IP=1分30回」の枠だったため、
//   1分以内に2回開き直す・タブを2つ開く・家族で同じ回線、といった普通の使い方で後半の呼び出しが
//   429 になり、カードが「取得できませんでした」に化けていた(重い処理の保護という本来の目的と無関係)。
//   軽い読み出し専用の枠(既定90回/分・IP別)を設け、重い処理(考察・分析・選手検索等)は従来どおり30回/分。
const LIGHT_RATE_LIMIT_PER_MINUTE = Number(process.env.LIGHT_RATE_LIMIT_PER_MINUTE) || Math.max(90, RATE_LIMIT_PER_MINUTE * 3); // 既定90(RATE_LIMIT_PER_MINUTE を大きくした環境ではその3倍)
// v104.4: 中身の決まった静的ファイル(言語パック・sw.js・robots.txt)の枠。/api/ の枠とは別に数える(既定120回/分・IP別)
const STATIC_RATE_LIMIT_PER_MINUTE = Number(process.env.STATIC_RATE_LIMIT_PER_MINUTE) || 120;
const LIGHT_API_PATHS = new Set([
  "/api/health", "/api/predictions/today", "/api/accuracy-stats", "/api/reflections", "/api/growth-log",
  "/api/learning/daily-report", "/api/learning/metrics", "/api/learning/health", "/api/learning/progress",
  "/api/qa/latest", "/api/daily-diff", "/api/digest/latest", "/api/ratings/rankings", "/api/knowledge/scouting",
  "/api/knowledge/coverage", "/api/duel/leaderboard", "/api/duel/results", "/api/duel/pick", "/api/club/summary",
  "/api/players/highlights", "/api/players/recommend", "/api/players/suggest", "/api/knowledge/player-facets",
  "/api/knowledge/players", "/api/knowledge/club-players", "/api/knowledge/player", "/api/fixtures/today",
  "/api/growth/traffic",
]);

// ---- v93(2026年9月24日): 正規のSkill呼び出し(Capafy等)のための「専用の枠」 ----
//   Capafy の Run Online は利用者全員が同じ出口IPを共有する可能性が高い。上の「1IP=1分30回」
//   と「1IP=1日の重い呼び出し枠」をそのまま当てると、利用者が増えた瞬間に全員がまとめて
//   制限に当たる(公開前の確認で判明)。そこで、環境変数 SKILL_API_KEY と一致する
//   `X-Skill-Key` ヘッダーを持つ呼び出しだけを、IPではなく1本の専用レーンで数える。
//   ・鍵は Render の環境変数と Capafy コンソールの認証情報にだけ置く(Skillのファイルには書かない)
//   ・鍵が未設定なら機能そのものが無効(ヘッダーは無視=従来と完全に同じ挙動)
//   ・鍵が違う場合は「一致しなかった」と数えるだけで、従来どおりIPの枠で扱う(鍵の有無を外に漏らさない)
//   ・比較は定時間(timingSafeEqual)。鍵の値はログにも診断にも出さない
const SKILL_API_KEY = String(process.env.SKILL_API_KEY || "");
const SKILL_RATE_LIMIT_PER_MINUTE = Number(process.env.SKILL_RATE_LIMIT_PER_MINUTE) || 120;
const SKILL_HEAVY_CALLS_PER_DAY = parseInt(process.env.SKILL_HEAVY_CALLS_PER_DAY, 10) || 1000;
const SKILL_LANE_KEY = "skill-lane"; // rateBuckets / heavy budget の中で使う専用の鍵(IPと衝突しない形)
if (SKILL_API_KEY && SKILL_API_KEY.length < 16) {
  console.warn("[skill-lane] SKILL_API_KEY が短すぎます(16文字以上を推奨)。値は表示しません。");
}
let skillLaneStats = { day: null, requests: 0, limited: 0, heavyLimited: 0, mismatched: 0, lastRequestAt: null, lastMismatchAt: null };
function skillLaneStatsToday() {
  const today = appDateKey();
  if (skillLaneStats.day !== today) skillLaneStats = { day: today, requests: 0, limited: 0, heavyLimited: 0, mismatched: 0, lastRequestAt: null, lastMismatchAt: null };
  return skillLaneStats;
}
function skillKeyMatches(provided) {
  if (!SKILL_API_KEY || typeof provided !== "string" || !provided) return false;
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(SKILL_API_KEY, "utf8");
  if (a.length !== b.length) return false;
  try { return crypto.timingSafeEqual(a, b); } catch (e) { return false; }
}
/** 要求がSkill専用レーンに乗るかを判定する。戻り値: { dedicated, key?, mismatched?, ignored? } */
function skillLaneFor(req) {
  const raw = req && req.headers ? req.headers["x-skill-key"] : undefined;
  if (raw === undefined) return { dedicated: false };
  if (!SKILL_API_KEY) return { dedicated: false, ignored: true }; // 未設定=機能無効(従来どおり)
  const provided = Array.isArray(raw) ? raw.join(",") : String(raw);
  if (skillKeyMatches(provided)) return { dedicated: true, key: SKILL_LANE_KEY };
  const st = skillLaneStatsToday();
  st.mismatched++; st.lastMismatchAt = new Date().toISOString();
  return { dedicated: false, mismatched: true };
}

function rateLimited(ip, limitOverride) {
  const now = Date.now();
  const windowMs = 60 * 1000;
  // v93: Skill専用レーンは別の上限で数える(未指定なら従来の値)
  const limit = (Number.isFinite(limitOverride) && limitOverride > 0) ? limitOverride : RATE_LIMIT_PER_MINUTE;
  const bucket = rateBuckets.get(ip) || [];
  const fresh = bucket.filter((t) => now - t < windowMs);
  fresh.push(now);
  rateBuckets.set(ip, fresh);
  if (rateBuckets.size > RATE_BUCKETS_MAX) {
    for (const [k, v] of rateBuckets) {
      if (!v.length || now - v[v.length - 1] >= windowMs) rateBuckets.delete(k);
    }
    // それでも多い場合は、古いものから捨てる(Mapは挿入順を保つ)
    let over = rateBuckets.size - RATE_BUCKETS_MAX;
    if (over > 0) for (const k of rateBuckets.keys()) { rateBuckets.delete(k); if (--over <= 0) break; }
  }
  return fresh.length > limit;
}

// ---- 2026年8月・優先順位⑪: 契約プランの自動判定 ----
// API-Footballの公式ドキュメント("HOW RATELIMIT WORKS")に記載されている
// レスポンスヘッダーから、そのAPIキーの実際の1日あたり上限と残量を読み取る。
//   x-ratelimit-requests-limit     … 契約プランの1日あたり上限(無料=100, Pro=7500 等)
//   x-ratelimit-requests-remaining … 本日の残り
// RapidAPI経由の場合はヘッダー名が異なる(x-ratelimit-requests-limit は同じだが
// 提供されないことがある)ため、取れなかった場合は正直にnullのままにする。
let lastRateLimit = { dailyLimit: null, remaining: null, observedAt: null };

// ============================================================================
// 2026年8月7日・有料プラン移行の直後に本番で発生した HTTP 429 への対処
// ----------------------------------------------------------------------------
// 実測(本番の成長レポート): 12件のエラーのうち8件が
//   predict_failed:Real Madrid:API-Football HTTP 429
//   predict_failed:Bayern Munich:API-Football HTTP 429  … 計8クラブ
// つまり **その日の新しい予測が、登録11クラブ中8クラブぶん作れていなかった**。
//
// 原因: API-Football には1日の上限(Pro=7,500)とは別に
//       **1分あたりの上限(Pro=300回・毎秒5回)** がある。
//       Renderを 0.1 CPU → 0.5 CPU にした結果、学習の所要時間が
//       約40分 → 17分に縮み、同じ回数のリクエストをより短時間で
//       撃つようになった。遅かったから偶然守れていた制限に、
//       速くなった瞬間に当たった。
//       (公式の説明: 少しの超過は待たされるが、続くと429、
//        さらに続くとIPやAPIキーが一時的に遮断される)
//
// 対処: 取得量は1回も減らさず、**間隔だけを空ける**(最終方針③に適合)。
//   ・直近60秒の呼び出し回数を数え、上限に近づいたら自動で待つ
//   ・実際の上限はレスポンスヘッダー X-RateLimit-Limit から読み取る
//   ・429が返ったときは、少し待ってから最大3回まで再試行する
const API_RATE_SAFETY = Number(process.env.API_RATE_SAFETY) || 0.6; // 上限の何割まで使うか(デプロイ重なり等の余裕)
const API_RATE_FALLBACK_PER_MIN = Number(process.env.API_RATE_PER_MIN) || 300; // Proの既定値
const API_RETRY_ON_429 = Number.isFinite(Number(process.env.API_RETRY_ON_429)) ? Number(process.env.API_RETRY_ON_429) : 3;
let observedPerMinuteLimit = null;   // ヘッダーから読み取った実際の毎分上限
const apiCallTimestamps = [];        // 直近60秒の呼び出し時刻
let apiRateWaitTotalMs = 0;          // 待った合計(証拠として提出する)
let apiRate429Count = 0;

function currentPerMinuteCap() {
  const base = observedPerMinuteLimit || API_RATE_FALLBACK_PER_MIN;
  return Math.max(5, Math.floor(base * API_RATE_SAFETY));
}
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- 2026年8月8日・429が消えなかった本当の理由 ----
//   前回、直近60秒の回数だけを見て制御した。ところが API-Football の上限は
//   「300回/分」であると同時に **「毎秒5回」** でもある(公式の表記が
//   "300 requests/minute (5/second)")。
//   学習ジョブは1試合ぶんの特徴量を Promise.all でまとめて取りに行くため、
//     ・怪我/順位/直接対戦        …  5本同時
//     ・xG(直近5試合ぶん)×2クラブ … 最大10本同時
//   のように **一瞬で10〜15本** が飛ぶ。1分の合計は上限に遠く届かないのに、
//   その一瞬だけ毎秒5回を超えるため429になっていた。
//   「1分の合計」だけを見ていた前回の対策では、この山を平らにできていなかった。
//
//   → 呼び出しを **等間隔に並べる**。同時に来ても、順番に枠を予約させる。
//     JavaScriptは1つずつしか処理しないので、awaitより前で枠を確定させれば
//     取り合いは起きない。
let nextSlotAt = 0;
function minGapMs() {
  // 上限(回/分)から、1回あたりの最小間隔を出す。既定では 180回/分 = 約3回/秒
  //(公式の毎秒5回に対して余裕を持たせる)
  return Math.ceil(60000 / Math.max(1, currentPerMinuteCap()));
}

// 誰であっても、1秒間にこの本数を超えて外部APIを呼ばない。
// API-Footballの上限は「300回/分 = 毎秒5回」と、分と秒が連動している。
// なので毎秒の上限も、実際に使う毎分の上限から機械的に決める(1分の1/60)。
//   Pro(300回/分)→ 安全率0.6で180回/分 → 毎秒3回
// こうしておけば、プランが変わっても、テストで上限を緩めても、
// 分と秒の判定が食い違わない。
function hardPerSecond() {
  if (process.env.API_HARD_PER_SECOND) return Number(process.env.API_HARD_PER_SECOND);
  return Math.max(1, Math.floor(currentPerMinuteCap() / 60));
}

/**
 * 毎分・毎秒の上限を超えないように、必要なぶんだけ待ってから通す。
 *
 * ---- 2026年8月18日・検証で見つかった自分の劣化 ----
 *   等間隔(334ミリ秒)を全部の呼び出しに掛けたところ、
 *   **利用者が待っている処理まで遅くなった**。
 *   試合分析は最大11回APIを呼ぶので、それだけで+3.7秒。
 *   429を出していたのは学習ジョブの一斉呼び出し(Promise.allで10〜15本)であって、
 *   利用者のリクエストではなかった。同じ扱いにする理由が無い。
 *
 *   → 裏の処理は今までどおり等間隔に並べる(429の直接の対策)。
 *     利用者の処理は「直近1秒に余裕があれば待たない」。
 *     どちらの場合も、毎秒5回の上限は超えない。
 */
async function waitForApiSlot(opts) {
  const isJob = !!(opts && opts.jobCall);
  const prune = (t) => { while (apiCallTimestamps.length && t - apiCallTimestamps[0] > 60000) apiCallTimestamps.shift(); };
  const inLastSecond = (t) => apiCallTimestamps.reduce((n, x) => (t - x < 1000 ? n + 1 : n), 0);

  // ---- ① 裏の処理だけは等間隔に並べる ----
  //   429を出していたのは学習ジョブの一斉呼び出し(Promise.allで10〜15本)。
  //   ここを平らにするのが直接の対策。利用者の処理は対象にしない
  //   (全部に掛けたら試合分析が+3.7秒遅くなった。自分で入れた劣化だった)。
  if (isJob) {
    const now = Date.now();
    const slot = Math.max(now, nextSlotAt);
    nextSlotAt = slot + minGapMs();   // await より前に確定させるので、同時呼び出しでも重ならない
    const gapWait = slot - now;
    if (gapWait > 0) { apiRateWaitTotalMs += gapWait; await sleepMs(gapWait); }
  }

  // ---- ② 誰であっても「1秒間に HARD_PER_SECOND 本まで」を必ず守る ----
  //   実際に使う毎分の上限の1/60(Proなら毎秒3回)。
  //   利用者の処理は、空きがあれば待たずに通り、混んでいる時だけ短く待つ。
  for (let guard = 0; guard < 200; guard++) {
    const t = Date.now();
    prune(t);
    if (inLastSecond(t) < hardPerSecond() && apiCallTimestamps.length < currentPerMinuteCap()) {
      apiCallTimestamps.push(t);
      return;
    }
    // 直近1秒がいっぱい → いちばん古い1本が1秒を抜けるまで待つ(通常250ミリ秒以下)
    const oldestInWindow = apiCallTimestamps.find((x) => t - x < 1000);
    const perMinuteFull = apiCallTimestamps.length >= currentPerMinuteCap();
    const waitMs = perMinuteFull
      ? Math.max(50, 60000 - (t - apiCallTimestamps[0]) + 20)
      : Math.max(30, 1000 - (t - oldestInWindow) + 15);
    apiRateWaitTotalMs += waitMs;
    await sleepMs(waitMs);
  }
  apiCallTimestamps.push(Date.now()); // 念のための脱出(待ち続けない)
}

function apiRateSnapshot() {
  const now = Date.now();
  const recent = apiCallTimestamps.filter((t) => now - t <= 60000).length;
  return {
    perMinuteCapUsed: currentPerMinuteCap(),
    minGapMs: minGapMs(),
    hardPerSecond: hardPerSecond(),
    perMinuteLimitObserved: observedPerMinuteLimit,
    callsLastMinute: recent,
    waitedTotalMs: apiRateWaitTotalMs,
    retriedOn429: apiRate429Count,
    noteJa: `1分あたり・毎秒どちらの上限にも当たらないよう、呼び出しを${minGapMs()}ミリ秒ずつ等間隔に並べています(取得する件数は減らしていません)。`,
  };
}

function recordRateLimitHeaders(res) {
  try {
    if (!res || !res.headers || typeof res.headers.get !== "function") return;
    const limit = parseInt(res.headers.get("x-ratelimit-requests-limit"), 10);
    const remaining = parseInt(res.headers.get("x-ratelimit-requests-remaining"), 10);
    // 1分あたりの上限(X-RateLimit-Limit)も読む。契約プランごとに違う
    // (無料=10 / Pro=300 / Ultra=450 / Mega=900)ので、決め打ちにしない。
    const perMin = parseInt(res.headers.get("x-ratelimit-limit"), 10);
    if (Number.isFinite(perMin) && perMin > 0 && perMin !== observedPerMinuteLimit) {
      observedPerMinuteLimit = perMin;
      console.log(`[api-rate] 1分あたりの上限を検出: ${perMin}回/分 → 実際に使うのは ${currentPerMinuteCap()}回/分まで`);
    }
    if (Number.isFinite(limit) && limit > 0) {
      const isNew = lastRateLimit.dailyLimit !== limit;
      lastRateLimit = {
        dailyLimit: limit,
        remaining: Number.isFinite(remaining) ? remaining : null,
        observedAt: new Date().toISOString(),
      };
      // ---- 2026年8月・本番の健康診断出力から発見した重大な問題への対応 ----
      //   契約プランの自動判定はプロセス内のメモリにしか無かった。
      //   Renderの無料プランは15分アクセスが無いとスリープするため、
      //   **起動のたびに「プランが分からない」状態に戻り、予算が既定の
      //   1日100件で始まってしまう**。日次学習は
      //   クラブ→監督/移籍→リーグ→選手 の順に処理するため、
      //   100件(うち20件は利用者用に確保)ではクラブと監督/移籍で尽き、
      //   **リーグと選手には一度も到達しない**。
      //   実際、本番の記録は3日連続で「0リーグ・0選手」でした。
      //   一度分かったプランはUpstashへ保存し、次の起動時に読み直す。
      if (isNew && UPSTASH_ENABLED) {
        upstashSetJSON("learn:apiplan", {
          dailyLimit: limit, observedAt: lastRateLimit.observedAt,
        }).catch(() => {});
      }
    }
  } catch (e) { /* ヘッダーが読めなくても本処理は続行する(ベストエフォート) */ }
}

// 保存済みのプラン判定を読み戻す(プロセス起動時に1回だけ)。
// これが無いと、スリープ復帰のたびに予算が100件から始まってしまう。
let planRestorePromise = null;
async function restoreDetectedPlan() {
  if (!UPSTASH_ENABLED) return null;
  if (lastRateLimit.dailyLimit) return lastRateLimit.dailyLimit;
  if (!planRestorePromise) {
    planRestorePromise = (async () => {
      try {
        const stored = await upstashGetJSON("learn:apiplan");
        if (stored && Number.isFinite(stored.dailyLimit) && stored.dailyLimit > 0 && !lastRateLimit.dailyLimit) {
          lastRateLimit = {
            dailyLimit: stored.dailyLimit,
            remaining: null, // 残量は今日の実測でしか分からないので復元しない
            observedAt: stored.observedAt || null,
            restoredFromStorage: true,
          };
        }
        return lastRateLimit.dailyLimit;
      } catch (e) { return null; }
    })();
  }
  return planRestorePromise;
}
// 上限値から契約プラン名を推定する。API-Footballの公開価格表の数値に対応させる。
// 一致しない場合は推測でプラン名をでっち上げず、正直に「不明」と返す。
function planNameFromDailyLimit(limit) {
  if (!Number.isFinite(limit)) return null;
  if (limit <= 100) return "Free(無料)";
  if (limit <= 7500) return "Pro($19/月)";
  if (limit <= 75000) return "Ultra($29/月)";
  if (limit <= 150000) return "Mega($39/月)";
  return "Custom(カスタム)";
}
function getApiPlanInfo() {
  const detected = lastRateLimit.dailyLimit;
  return {
    detectedDailyLimit: detected,
    detectedRemaining: lastRateLimit.remaining,
    observedAt: lastRateLimit.observedAt,
    planNameJa: detected ? planNameFromDailyLimit(detected) : null,
    // 自動判定できていない場合に、なぜできていないのかを正直に伝える
    // 復元した値なのか、今のプロセスで実際に観測した値なのかを区別して伝える
    restoredFromStorage: !!lastRateLimit.restoredFromStorage,
    noteJa: detected
      ? (lastRateLimit.restoredFromStorage
        ? `以前の実行で判定した契約プラン(1日${detected}件)を保存先から読み戻しています。次にAPIを呼んだ時点で最新の値へ更新されます。`
        : "API-Footballのレスポンスヘッダーから実際の契約プランを自動判定しました。")
      : "まだAPI-Footballを1度も呼べていないため、契約プランを自動判定できていません(APIキー未設定、またはサーバー起動直後の可能性があります)。",
  };
}

// ---- 2026年8月: 日次学習ジョブの多重起動を防ぐロック ----
// プロセス内フラグ(dailyLearningRunning)は再デプロイ・スリープ復帰で失われるため、
// Upstash上に期限つきのロックを置いてプロセスをまたいで保護する。
// SET key value NX EX <秒> は「まだ無いときだけ書き込む」ため、
// これが失敗した=直近に別の実行が始まっている、と判断できる。
// 第8次監査(Medium)の修正: Proプラン予算では1回のジョブが数百APIリクエスト+
// LLM呼び出しで10分を超え得るため、既定10分ではロック失効後に別プロセスと
// 並走し得た(解決の二重実行の引き金)。既定を30分に延長する。
// ---- 2026年8月7日・本番実測で判明した「学習が完走しない」の修正 ----
//   実測: /api/learning/progress が「まだ進捗の記録がありません」のまま
//   (= runDailyLearning が1度も開始できていない)。一方で選手の収集
//   (自己修復)は動いており、索引は 1,433人 → 1,818人 に増えていた。
//   つまり「短い処理は通るが、長い処理だけが通らない」状態だった。
//
//   原因は2つ重なっていた。
//     (1) 実行ロックの寿命(30分)が、学習の所要時間(約40分)より短い。
//         学習の途中でロックが切れ、別のリクエストが二重に学習を始められた。
//         逆に、学習が数秒で失敗したときはロックが30分残り、その間は
//         再試行が一切できなかった。
//     (2) Renderの無料プランは、外から来るリクエストが15分ほど無いと
//         インスタンスを停止する。学習は裏で40分走るが、その間
//         誰もアクセスしなければ **途中で丸ごと落とされる**。
//         短い処理(索引づくり0.1秒・収集12秒)だけが生き残っていたのは、
//         これが理由。
const DAILY_RUN_LOCK_SECONDS = Number(process.env.DAILY_RUN_LOCK_SECONDS) || 5400; // 既定90分(学習の所要時間+余裕)
// このプロセスのこの起動を識別する値(実行ロックの持ち主判定に使う)
const PROCESS_RUN_ID = `${process.pid}-${Math.floor(Date.now() / 1000)}-${String(process.hrtime.bigint() % 100000000n)}`;
let dailyRunLockToken = null;

// 第7次監査で発見した欠陥への対応:
//   AUTO_COLLECT_SECRET を設定していない場合(手順書での既定)、
//   `GET /api/learning/run-daily?force=1&sync=1` を繰り返し呼ぶだけで
//   多重起動の保護をすり抜けて学習ジョブを何度でも起動でき、
//   1回あたり数十〜100件のAPIリクエストを消費できてしまった。
//   デバッグ用の逃げ道は残したいので、禁止ではなく回数制限にする。
const UNPROTECTED_FORCE_RUN_MAX = Number(process.env.UNPROTECTED_FORCE_RUN_MAX) || 3;
let unprotectedForceRuns = { day: null, count: 0 };
// 第8次監査(Medium)の修正: カウンタがプロセス内メモリだけだと、Render無料プランの
// スリープ(15分)や再デプロイのたびに0へ戻り、「1日3回まで」が実質無制限だった。
// Upstashへ永続化する(障害時はメモリ側のみで判断=可用性優先)。
async function consumeUnprotectedForceRun() {
  const today = appDateKey();
  if (unprotectedForceRuns.day !== today) unprotectedForceRuns = { day: today, count: 0 };
  if (unprotectedForceRuns.count >= UNPROTECTED_FORCE_RUN_MAX) return false;
  if (UPSTASH_ENABLED) {
    try {
      const n = await upstashCmd(["INCR", `learn:forceruns:${today}`]);
      if (Number(n) === 1) await upstashCmd(["EXPIRE", `learn:forceruns:${today}`, "172800"]).catch(() => {});
      if (Number(n) > UNPROTECTED_FORCE_RUN_MAX) return false;
    } catch (e) { /* 永続側が読めない場合はメモリ側のみで判断 */ }
  }
  unprotectedForceRuns.count++;
  return true;
}
async function tryAcquireDailyRunLock() {
  if (!UPSTASH_ENABLED) {
    // Upstashが無い環境では、従来どおりプロセス内フラグだけで保護する
    // (できないことを黙って「できたこと」にしない)。
    return { acquired: true, skipped: true, reasonJa: "Upstash未設定のため、プロセスをまたいだ多重起動の防止はできません。" };
  }
  try {
    const key = `learn:runlock:${appDateKey()}`;
    // ---- 監査の指摘: ロックに持ち主の印が無く、誰でも消せた ----
    //   デプロイで2つのインスタンスが重なった瞬間に、新しい方が
    //   「止まっている」と誤判定して **走行中のロックを消して** 二重起動できた。
    //   このプロセスのこの実行だけが分かる印を書き込み、外すときに突き合わせる。
    const token = `${PROCESS_RUN_ID}:${Date.now()}`;
    const result = await upstashCmd(["SET", key, token, "NX", "EX", String(DAILY_RUN_LOCK_SECONDS)]);
    // Upstashは取得成功で "OK"、既に存在して書き込まなかった場合は null を返す
    const acquired = result === "OK" || result === true;
    if (acquired) dailyRunLockToken = token;
    return { acquired, skipped: false, token: acquired ? token : null };
  } catch (e) {
    // ---- v94(2026年9月26日)・本番事故からの方針転換: fail-closed ----
    //   以前は「ロックの取得可否が判断できない場合は実行を許可」(可用性優先)だった。
    //   しかし本番で保存先(Upstash)が月間上限で止まったとき、この許可が
    //   自己修復(15分ごと)と組み合わさって学習を**繰り返し起動**させ、
    //   保存できない学習が API-Football の1日枠(7,500件)を4時間で使い切った。
    //   保存先が確認できない状態では、学習しても成果が残らない(保存できない)ため、
    //   実行しない方が正しい。一時的な失敗なら、次の確認(15分後・翌日の定期実行)で
    //   自然に再開する。
    return {
      acquired: false, skipped: true, storeUnavailable: true,
      reasonJa: `保存先(Upstash)に接続できないため、学習を見送りました(${String(e.message || e).slice(0, 160)})。保存できない学習は成果が残らず、外部APIの枠だけを消費するためです。保存先が復旧すると自動的に再開します。`,
    };
  }
}

// 学習が終わったら実行ロックを外す。
// 自分が取ったロックだけを外す(他のプロセスの走行中のロックを消さない)。
// force=true は「前の実行が落ちたまま残った印を片づける」場合だけに使う。
async function releaseDailyRunLock(opts) {
  if (!UPSTASH_ENABLED) return { released: false, reasonJa: "Upstash未設定" };
  const key = `learn:runlock:${appDateKey()}`;
  const force = !!(opts && opts.force);
  try {
    if (!force) {
      // v97: 持ち主の確認に失敗したら外さない(旧実装は失敗→null→「空いている」と見なして
      //   別プロセスのロックを DEL していた=二重学習の穴)。寿命で自動的に消える。
      let cur;
      try { cur = await upstashCmd(["GET", key]); }
      catch (e) { return { released: false, reasonJa: "ロックの持ち主を確認できなかったため、外しませんでした(寿命で自動的に消えます)。" }; }
      if (cur && dailyRunLockToken && String(cur) !== String(dailyRunLockToken)) {
        // 別のプロセスが持っているロックなので触らない
        return { released: false, reasonJa: "このロックは別の実行が持っているため、外しませんでした。" };
      }
    }
    await upstashCmd(["DEL", key]);
    dailyRunLockToken = null;
    return { released: true };
  } catch (e) { return { released: false, reasonJa: "ロックを外せませんでした(寿命で自動的に消えます)。" }; }
}

// ---- Renderの無料プランでの「途中で落とされる」対策 ----
// 外から来るリクエストが一定時間無いとインスタンスが停止するため、
// 長い処理(学習)が走っている間だけ、自分自身の公開URLを定期的に叩いて
// 「使われている」状態を保つ。外部APIは1回も使わない。
// 走るのは学習中だけ・最大時間つき(暴走しない)。
const KEEP_AWAKE_INTERVAL_MS = Number(process.env.KEEP_AWAKE_INTERVAL_MS) || 4 * 60 * 1000;
const KEEP_AWAKE_MAX_MS = Number(process.env.KEEP_AWAKE_MAX_MS) || 100 * 60 * 1000;
function startKeepAwake(labelJa) {
  const base = process.env.RENDER_EXTERNAL_URL || process.env.PUBLIC_BASE_URL || "";
  if (!base) {
    console.log("[keep-awake] 公開URLが分からないため実行しません(RENDER_EXTERNAL_URLが未設定)。");
    return () => {};
  }
  const startedAt = Date.now();
  let pings = 0;
  const timer = setInterval(() => {
    if (Date.now() - startedAt > KEEP_AWAKE_MAX_MS) { clearInterval(timer); return; }
    pings++;
    fetchWithTimeout(`${base.replace(/\/$/, "")}/api/health?keepawake=1`, {}, 10000)
      .catch(() => { /* 失敗しても本処理には影響しない */ });
  }, KEEP_AWAKE_INTERVAL_MS);
  if (typeof timer.unref === "function") timer.unref();
  console.log(`[keep-awake] start (${labelJa})`);
  return () => {
    clearInterval(timer);
    console.log(`[keep-awake] stop (${labelJa}) pings=${pings} elapsedMin=${Math.round((Date.now() - startedAt) / 60000)}`);
  };
}

// ============================================================================
// 2026年8月・API予算ガードの構造的修正(最優先のご指示)
// ----------------------------------------------------------------------------
// これまでは「APIを呼ぶ箇所それぞれで tryReserve() を呼ぶ」設計だったため、
// 呼び忘れた箇所(リーグ知識取得・クラブフォーム取得など大部分)が
// 予算を通らずに直接APIを叩いており、totalSpent が実消費と一致しなかった。
//
// 呼び出し側の規律に依存する設計そのものが原因なので、**予算チェックを
// callApiFootball の内部へ移す**。これにより、どこから呼んでも必ず
// 予算を通ることが構造的に保証され、「通らない呼び出し」が原理的に作れなくなる。
//
// 予算が尽きた場合は BUDGET_EXHAUSTED エラーを投げる。各呼び出し側は既に
// try/catch でAPIエラーを扱っているため、黙って失敗するのではなく
// 「予算不足で見送った」という理由付きのエラーとして伝わる。
// ============================================================================
const { createApiBudget: _createApiBudget, DEFAULT_DAILY_BUDGET: _DEF_BUDGET, DEFAULT_USER_RESERVE: _DEF_RESERVE } = require("./learning/apiBudget");

let globalApiBudget = null;
let globalApiBudgetDate = null;
// 第3次監査で発見した欠陥の修正: 同時に複数の呼び出しが来ると、
// init() の完了前に別の呼び出しが新しいインスタンスを作ってしまい、
// **前回までの消費(spentBefore)を読み込む前に予算を使えてしまう**
// (=1日の上限を超過しうる)。インスタンスではなく「生成中のPromise」を
// 共有することで、同時呼び出しでも必ず1つだけになるようにする。
let globalApiBudgetPromise = null;

async function getApiBudget() {
  const today = new Date().toISOString().slice(0, 10);
  if (globalApiBudget && globalApiBudgetDate === today) return globalApiBudget;
  if (globalApiBudgetPromise && globalApiBudgetDate === today) return globalApiBudgetPromise;
  // 第5次監査で発見した「日付またぎ(UTC 0時)の取り違え」の修正。
  //   これまでは globalApiBudgetDate だけを新しい日付へ書き換え、
  //   **前日のインスタンスが入ったままの globalApiBudget を消していなかった**。
  //   その結果:
  //     (1) init() の完了を待っている数百ミリ秒の間に来た呼び出しが、
  //         1行目の判定に一致して「前日のインスタンス」を受け取り、
  //         消費が前日のキーへ書き込まれる(新しい日の集計から消える)。
  //     (2) 23:59:59 と 00:00:00 の呼び出しが競合すると、後から解決した
  //         前日ぶんのPromiseが globalApiBudget を上書きし、日付は今日・
  //         中身は昨日という状態が**そのプロセスが生きている間ずっと続く**。
  //         前日に使い切っていれば、新しい日なのに1日中APIが使えなくなる。
  //   .github/workflows/predictions-auto-collect.yml は cron "0 */6 * * *"、
  //   つまりちょうどUTC 0時に発火するため、これは現実に起きうる。
  //   対策: 古いインスタンスを必ず捨て、init() 完了後にもう一度日付を確認してから
  //   共有変数へ格納する。
  globalApiBudget = null;
  globalApiBudgetDate = today;
  const creating = (async () => {
    // 保存済みのプラン判定があれば先に読み戻す(スリープ復帰対策)。
    // これをしないと、起動直後の予算が既定の100件になり、
    // 日次学習がリーグ・選手まで到達できない。
    await restoreDetectedPlan().catch(() => null);
    const detected = getApiPlanInfo();
    const manual = Number(process.env.API_DAILY_BUDGET) || null;
    // 実際の契約プランの上限を優先し、手動設定がそれを超える場合は安全側を採る
    const dailyBudget = (detected.detectedDailyLimit && manual)
      ? Math.min(detected.detectedDailyLimit, manual)
      : (detected.detectedDailyLimit || manual || _DEF_BUDGET);
    const instance = _createApiBudget({
      // upstashCmd を渡すと、予算カウンターが SET(上書き)ではなく
      // INCRBY(原子的な加算)で記録されるようになる。第5次監査で発見した
      // 「2プロセスが同時に書き戻すと片方の消費が消える」問題への対策。
      upstashEnabled: UPSTASH_ENABLED, upstashGetJSON, upstashSetJSON, upstashCmd,
      dailyBudget,
      userReserve: Number(process.env.API_USER_RESERVE) || _DEF_RESERVE,
    });
    await instance.init(today);
    // 生成中にさらに日付が変わっていたら、この結果は共有変数へ入れない
    // (古い日のインスタンスで新しい日を汚さないため)。呼び出し元へは返す。
    if (globalApiBudgetDate === today) {
      globalApiBudget = instance;
      lastFlushedBudget = instance;
    }
    return instance;
  })();
  globalApiBudgetPromise = creating;
  return creating;
}

// 予算の消費を定期的にUpstashへ書き戻す(毎回書くとUpstashへの負荷が高いため、
// 一定件数ごとにまとめて書く)。
// 欠陥Dの修正: 5回に1回しか書き戻さないと、プロセスが落ちた際に最大4件の
// 消費が記録から失われ、totalSpentが実消費より少なくなる(過小報告)。
// 書き戻し間隔を短くしつつ、直近の未書き戻し分がある場合は
// プロセス終了時にも必ず書き戻す。
let budgetWritesPending = 0;
let lastFlushedBudget = null;
// v97(全体監査): 書き戻しの間隔。
//   以前は「API呼び出し2件ごと」に書き戻していたため、日次学習(1日約3,000〜3,400件の
//   API呼び出し)だけで Upstash コマンドを約3,000/日消費していた(9月の無料枠枯渇の一因)。
//   消費の正確さは別の仕組みで守られている:
//     ・API-Football の全応答ヘッダー x-ratelimit-requests-remaining で毎回「本家の残数」に
//       合わせ直す(reconcileFromRemaining。過小報告は次の1件で必ず補正される)
//     ・プロセス終了(SIGTERM/beforeExit)時に必ず書き戻す(flushBudgetOnExit)
//   そのため「25件ごと、または前回の書き戻しから60秒経過」で十分であり、
//   Upstash コマンドは API呼び出し1件あたり約1 → 約0.04〜0.08 に減る。
const BUDGET_FLUSH_EVERY = Math.max(1, Number(process.env.API_BUDGET_FLUSH_EVERY) || 25);
const BUDGET_FLUSH_INTERVAL_MS = Math.max(1000, Number(process.env.API_BUDGET_FLUSH_INTERVAL_MS) || 60_000);
let lastBudgetFlushAt = Date.now();
async function maybeFlushBudget(budget) {
  lastFlushedBudget = budget;
  budgetWritesPending++;
  const due = budgetWritesPending >= BUDGET_FLUSH_EVERY
    || (Date.now() - lastBudgetFlushAt) >= BUDGET_FLUSH_INTERVAL_MS;
  if (due) {
    // 第5次監査の修正: これまでは flush() を呼ぶ前に未書き戻し件数を0へ
    // リセットしていたため、**Upstashが一時的に落ちて書き戻しに失敗しても
    // 「書き戻し済み」扱いになり、終了時の再書き戻しも行われなかった**。
    // 成功したときだけリセットする。
    const ok = await budget.flush().catch(() => false);
    if (ok !== false) { budgetWritesPending = 0; lastBudgetFlushAt = Date.now(); }
  }
}
// プロセス終了時の取りこぼし防止。
// 第3次監査で発見した欠陥の修正: SIGTERM/SIGINT にハンドラを登録すると
// Nodeの既定の終了動作を上書きしてしまい、**プロセスが終了しなくなる**
// (Render の再デプロイやスリープで SIGKILL 待ちになる)。
// シグナルを握る場合は、書き戻し後に必ず自分で終了させる。
async function flushBudgetOnExit() {
  if (lastFlushedBudget && budgetWritesPending > 0) {
    const ok = await lastFlushedBudget.flush().catch(() => false);
    if (ok !== false) budgetWritesPending = 0;
  }
}
// v98: 使用量カウンター(upstashUsage)も終了時に積み上げる(再デプロイで消えていた分の根治)
process.on("beforeExit", () => { flushBudgetOnExit(); flushUpstashUsageOnExit(); });
// v102: 過去試合によるモデル調整(④-b)の最中に終了の合図を受けたら、「実行中の印」を消してから終わる。
//   印が残っていると、次の実行は「前回は途中で処理ごと落ちた」とみなして、数日のあいだ軽い設定に切り替わる。
//   配備(デプロイ)や再起動での終了は、メモリが足りずに落ちたのとは違うので、印を残さない。
//   保存先が応答しないときに終了を引き延ばさないよう、3秒で打ち切る(打ち切ったときは印が残る = 安全側)。
const SHUTDOWN_MARKER_RELEASE_TIMEOUT_MS = 3000;
async function releaseTuningMarkerOnExit() {
  try {
    const { releaseInflightMarkerOnShutdown } = require("./learning/modelTuning");
    let timer = null;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve("timeout"), SHUTDOWN_MARKER_RELEASE_TIMEOUT_MS); });
    const result = await Promise.race([releaseInflightMarkerOnShutdown(), timeout]);
    if (timer) clearTimeout(timer);
    return result;
  } catch (e) {
    console.warn("[shutdown] tuning_marker_release_failed:", (e && e.message) || e);
    return false;
  }
}
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, async () => {
    await Promise.all([flushBudgetOnExit(), flushUpstashUsageOnExit(), releaseTuningMarkerOnExit()]);
    process.exit(0); // 既定動作を上書きした以上、自分で確実に終了する
  });
}

// ---- 2026年8月・成長可視化ラウンド②: API成功率の常時計測 ----
// すべてのAPI-Football呼び出しがcallApiFootballを通るため、ここで成功/失敗を
// 数えるだけで正確なAPI成功率が出る(メモリカウンタのみ=負荷ゼロ。プロセス
// 起動からの累計で、perf欄とdaily-reportの学習品質パネルに実測値として出す)。
const apiCallStats = { attempts: 0, failures: 0, byCode: {} };
function recordApiCallOutcome(ok, code) {
  apiCallStats.attempts++;
  if (!ok) {
    apiCallStats.failures++;
    const key = code || "unknown";
    apiCallStats.byCode[key] = (apiCallStats.byCode[key] || 0) + 1;
  }
}
function apiCallStatsSnapshot() {
  return {
    attempts: apiCallStats.attempts,
    failures: apiCallStats.failures,
    successRatePct: apiCallStats.attempts ? Math.round(((apiCallStats.attempts - apiCallStats.failures) / apiCallStats.attempts) * 1000) / 10 : null,
    failuresByCode: { ...apiCallStats.byCode },
  };
}

/**
 * v88(2026年9月9日・利用者の実機報告「今回もKylian Mbappéの実成績データを取得できず」の根治)
 * ------------------------------------------------------------------------------
 * API-Footballの検索(search=)は**アクセント付き文字を受け付けない**ことが本番実測で確定した:
 *   /api/player-season-stats?name=Kylian Mbappé → 毎回 TRANSIENT_ERROR
 *   /api/player-season-stats?name=Kylian Mbappe → 即ヒット(出場4・4得点まで取得)
 * 先方はHTTP 200+errors(「only alpha characters」系のパラメータ検証)を返し、こちらは
 * API_ERROR=一時障害と分類するため、「一時的な障害」という表示のまま**恒久的に**失敗していた。
 * 登録選手のうち約25名(Mbappé・Ødegaard・Rüdiger・Díaz・Vinícius等)が該当し、全員の
 * 実成績取得・毎日の選手知識更新が失敗し続けていた(実成績が取れないと考察も軽量モデルに
 * 落ちる仕様のため、回答の質まで下がっていた)。
 * 対処: searchパラメータをASCIIへ畳んでから送る(é→e、ø→o等)。先方の検索は
 * アクセント無しでアクセント付きの登録名にヒットする(上の実測で確認済み)。
 * 呼び出し箇所ごとではなく全API呼び出しの通り道(この関数)で畳む=直し漏れが構造的に出ない。
 */
function foldSearchAscii(s) {
  let out = String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "");
  // NFD分解では消えない文字の個別対応(登録名簿に実在する文字+定番のみ。無関係な文字は触らない)
  const MAP = { "ø": "o", "Ø": "O", "đ": "d", "Đ": "D", "ł": "l", "Ł": "L", "ß": "ss", "æ": "ae", "Æ": "AE", "œ": "oe", "Œ": "OE", "ı": "i" };
  return out.replace(/[øØđĐłŁßæÆœŒı]/g, (c) => MAP[c] || c);
}

async function callApiFootball(endpoint, params, opts) {
  if (!API_KEY) {
    const err = new Error("API_FOOTBALL_KEY が設定されていません(.envを確認してください)");
    err.code = "NO_KEY";
    throw err;
  }
  const url = new URL(API_BASE + endpoint);
  Object.entries(params || {}).forEach(([k, v]) => {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, v);
  });
  // v88: searchパラメータのアクセント畳み込み(上のfoldSearchAscii参照)。
  // 畳んだ結果が完全なASCIIになった場合だけ差し替える(日本語名などの非ラテン文字は
  // 畳んでも直らないため従来どおり送る=挙動不変。ASCIIの名前も従来どおり=挙動不変)。
  if (url.searchParams.has("search")) {
    const rawSearch = url.searchParams.get("search");
    const folded = foldSearchAscii(rawSearch);
    if (folded !== rawSearch && /^[\x20-\x7E]+$/.test(folded)) url.searchParams.set("search", folded);
  }

  const headers = VIA_RAPIDAPI
    ? { "X-RapidAPI-Key": API_KEY, "X-RapidAPI-Host": API_HOST }
    : { "x-apisports-key": API_KEY };

  // ---- 1端末あたりの上限(すべてのAPI呼び出しがここを必ず通る) ----
  // 受付時の判定だけに頼ると、まだ一度も観測していない画面をすり抜けられる。
  // 契約枠を実際に使う直前が、最も確実に止められる場所。
  {
    const store = heavyCtx.getStore();
    if (store && !store.jobOnly && !(opts && opts.jobCall) && store.ip && heavyBudgetExceeded(store.ip, store.heavyLimit)) {
      const err = new Error(heavyLimitMessageJa(store.heavyLimit)); // v93: レーン別の上限(未設定なら従来値)
      err.code = "IP_DAILY_LIMIT";
      err.messageJa = heavyLimitMessageJa(store.heavyLimit);
      throw err;
    }
  }
  // ---- 予算ガード(すべてのAPI呼び出しがここを必ず通る) ----
  const budget = await getApiBudget();
  // 欠陥Aの修正: 利用者のリクエストは「利用者用の予約枠」を含む全体から確保する。
  // 日次ジョブ(バッチ)だけが予約枠を残す側になる。opts.jobCall で区別する。
  const isJobCall = !!(opts && opts.jobCall);
  const reservation = isJobCall
    ? budget.tryReserve(1, `${endpoint}`)
    : budget.tryReserveUser(1, `${endpoint}`);
  if (!reservation.allowed) {
    const err = new Error(reservation.reason);
    err.code = "BUDGET_EXHAUSTED";
    err.budgetReasonJa = reservation.reason;
    throw err;
  }
  // ここから先は必ず外部へ1回出る。利用者のリクエストであれば、その1回を
  // 「いま処理中のリクエスト」の実測値として数える(裏の学習・答え合わせは除く)。
  if (!isJobCall) { try { noteHeavyApiCall(); } catch (e) { /* 計測は本処理を妨げない */ } }

  // 第5次監査で発見した欠陥の修正:
  //   これまでは fetch が例外(タイムアウト・ネットワーク断)を投げると、
  //   その下の maybeFlushBudget まで到達せず、**予約した1件が
  //   「未書き戻し件数」にすら数えられなかった**。API-Football側の障害で
  //   30件連続タイムアウトすると、30件ぶんの消費が記録から丸ごと消え、
  //   次のプロセスが古い値を読んで上限を超過する。予約は既に消費済みなので、
  //   成功・失敗にかかわらず必ず書き戻し対象に含める。
  //   (タイムアウトしたリクエストもAPI-Football側では消費として数えられるため、
  //    「失敗したら返却する」ではなく「数える」のが安全側の判断)
  // 1分あたり・毎秒の上限を超えないよう、必要なときだけ待つ(取得件数は減らさない)
  await waitForApiSlot({ jobCall: isJobCall });

  let res;
  try {
    res = await fetchWithTimeout(url.toString(), { headers }, API_FOOTBALL_TIMEOUT_MS);
    // ---- 429(1分あたりの上限超過)は「失敗」ではなく「待てば通る」 ----
    //   公式の説明どおり、少し待って出し直せば成功する。ここで諦めると
    //   その日の予測がクラブ単位で丸ごと欠ける(本番で8クラブ欠けた)。
    //   予算は既に1回ぶん確保しているので、再試行ぶんも正しく数える。
    let attempt = 0;
    while (res && res.status === 429 && attempt < API_RETRY_ON_429) {
      attempt++;
      apiRate429Count++;
      // 429が出た = まだ速すぎる。以後の間隔を広げて、同じことを繰り返さない。
      // (次の枠を1秒ぶん後ろへずらす。上限の検出値そのものは変えない)
      nextSlotAt = Math.max(nextSlotAt, Date.now() + 1000);
      const retryAfterSec = parseInt(res.headers && typeof res.headers.get === "function" ? res.headers.get("retry-after") : null, 10);
      const waitMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0
        ? Math.min(60000, retryAfterSec * 1000)
        : Math.min(30000, 2000 * Math.pow(2, attempt - 1)); // 2秒 → 4秒 → 8秒
      console.log(`[api-rate] HTTP 429。${Math.round(waitMs / 1000)}秒待って再試行します(${attempt}/${API_RETRY_ON_429}・${endpoint})`);
      apiRateWaitTotalMs += waitMs;
      await sleepMs(waitMs);
      // 再試行ぶんも1回として数える(予算とレート制限の両方に正しく計上する)
      const again = isJobCall ? budget.tryReserve(1, `${endpoint}#retry`) : budget.tryReserveUser(1, `${endpoint}#retry`);
      if (!again.allowed) break;
      if (!isJobCall) { try { noteHeavyApiCall(); } catch (e2) { /* 計測は本処理を妨げない */ } }
      await waitForApiSlot({ jobCall: isJobCall });
      res = await fetchWithTimeout(url.toString(), { headers }, API_FOOTBALL_TIMEOUT_MS);
    }
  } catch (e) {
    recordApiCallOutcome(false, e.code || "network"); // 成長可視化ラウンド②: 失敗を数える
    throw e;
  } finally {
    await maybeFlushBudget(budget);
  }
  // 2026年8月・優先順位⑪: API-Footballは全レスポンスに、そのAPIキーの
  // 「1日の上限」と「本日の残り」をヘッダーで返してくる。これを読んでおけば、
  // 契約プラン(無料100/日・Pro7500/日など)をアプリ自身が自動判定できるため、
  // 利用者がAPI_DAILY_BUDGETを手で設定する必要が無くなる(設定し忘れ・
  // 設定間違いによる予算超過事故を根本的に防げる)。
  recordRateLimitHeaders(res);
  // 欠陥Bの修正: 契約プランの上限は最初のAPI応答で初めて分かる。
  // 予算インスタンスは既定値(100)で作られているため、判明した実際の上限を反映する
  // (これをしないと、Proに加入していても1日100件として扱われ続けていた)。
  const planNow = getApiPlanInfo();
  const detectedNow = planNow.detectedDailyLimit;
  if (detectedNow) {
    const manual = Number(process.env.API_DAILY_BUDGET) || null;
    budget.updateDailyBudget(manual ? Math.min(detectedNow, manual) : detectedNow);
    // 第5次監査での改善: API-Football自身が「本日の残り」を毎回返してくれる。
    // 自前のカウンターは、タイムアウト・別プロセスの消費・強制終了などで
    // 必ず実態からズレるため、本家の数字で上書き補正する(増やす方向のみ)。
    // これにより予算ガードが自己修復するようになる。
    if (typeof budget.reconcileFromRemaining === "function" && !manual) {
      budget.reconcileFromRemaining(planNow.detectedRemaining);
    }
  }
  if (!res.ok) {
    recordApiCallOutcome(false, `http_${res.status}`);
    const err = new Error(res.status === 429
      ? `API-Football HTTP 429(1分あたりの上限に当たりました。${API_RETRY_ON_429}回待って出し直しましたが解消しませんでした)`
      : `API-Football HTTP ${res.status}`);
    err.code = res.status === 429 ? "RATE_LIMITED" : "HTTP_ERROR";
    err.httpStatus = res.status;
    throw err;
  }
  const json = await res.json();
  const errCount = Array.isArray(json.errors) ? json.errors.length : Object.keys(json.errors || {}).length;
  if (errCount) {
    recordApiCallOutcome(false, "api_error");
    const err = new Error("API-Football error: " + JSON.stringify(json.errors));
    err.code = "API_ERROR";
    throw err;
  }
  recordApiCallOutcome(true, null);
  return json;
}

function guessSeason() {
  const d = new Date();
  const m = d.getMonth() + 1; // 欧州シーズンは7月開始想定
  return m >= 7 ? d.getFullYear() : d.getFullYear() - 1;
}

// API-Football's /players endpoint rejects a bare `search` param: it requires
// `league` or `team` (a numeric ID, not a name) to be supplied alongside it
// ("The League or Team field is required with the Search field."). Since our
// registered players' club names are in Japanese and we don't maintain a
// name->numeric-team-ID mapping, the practical fix is to loop the search across
// a set of known league IDs instead. This covers the vast majority of a typical
// roster (top-5 European leagues); leagues outside this list (MLS, Saudi Pro
// League, etc.) can be added via the SEARCH_LEAGUES env var (comma-separated
// league IDs) if a player isn't being found.
const SEARCH_LEAGUES = (process.env.SEARCH_LEAGUES || (DEFAULT_LEAGUES.join(",") + ",253,307"))
  .split(",").map((s) => s.trim()).filter(Boolean);

// API-Football's player "name" field is typically a short form like "B. Saka"
// (built from lastname, sometimes with a first-initial), not the full "Bukayo
// Saka" we have registered — confirmed via /api/debug/raw-search in production:
// searching the full name returned 0 results, but searching "Saka" alone found
// him immediately. So we search by surname (the last whitespace-separated token)
// first, since that's what actually matches API-Football's indexing, and fall
// back to the full name afterward in case some player IS indexed that way.
function searchTermVariants(name) {
  const trimmed = (name || "").trim();
  const parts = trimmed.split(/\s+/).filter(Boolean);
  const variants = [];
  const push = (v) => { if (v && !variants.includes(v)) variants.push(v); };
  const surname = parts.length > 1 ? parts[parts.length - 1] : trimmed;
  if (parts.length > 1) push(surname); // surname
  // ---- v88.2(2026年9月9日・本番照合で発見したøの残件) ----
  // é等の合成アクセントはASCII畳み込み(callApiFootballのfoldSearchAscii)で先方の
  // 検索にヒットするが、ø・đ・łのような「独立した特殊文字」は畳んでも合わないことが
  // 本番実測で確定した: search=Odegaard → 0件 / search=degaard → M. Ødegaard にヒット
  // (先方の検索は部分一致なので、特殊文字を避けたASCII連続部分なら届く)。
  // 特殊文字を含む姓は「最長のASCII英字連続部分」(4文字以上)も候補に加える。
  // 対象は登録名簿では Ødegaard・Nørgaard の2名(ø)。ASCII名の挙動は不変。
  if (/[^\x00-\x7F]/.test(surname)) {
    const runs = surname.split(/[^A-Za-z]+/).filter((r) => r.length >= 4).sort((a, b) => b.length - a.length);
    if (runs[0]) push(runs[0]);
  }
  push(trimmed); // full name, as a fallback
  return variants;
}

// Resolves an English club/team name (e.g. "Vissel Kobe") to API-Football's
// numeric team ID via the /teams search endpoint. This lets us find a player
// on ANY club worldwide without having to pre-register that club's league ID
// in SEARCH_LEAGUES — we just ask API-Football "which team is this" directly.
// Cached for 30 days since a team's ID never changes.
// 2026年8月・本番で実際に発生したバグの修正(team_not_found:Al-Nassr):
// 従来はAPI-Football呼び出しが「本当に該当チームが無かった(空の検索結果)」
// のか「一時的なネットワーク障害・API側のタイムアウトなどで例外が発生した」
// のかを区別せず、どちらもtry/catchでまとめてnullにして24時間キャッシュして
// いた。後者(一時的な障害)まで24時間「見つからなかった」ことにしてしまうと、
// 次にそのクラブを扱おうとする処理(毎日学習エンジン・議論エンジン等)が
// 丸1日ずっと失敗し続けることになる。この関数はその2つを明確に区別し、
// 「本当に見つからなかった場合」だけを(それでも24時間ではなく、日をまたげば
// 確実に再挑戦されるよう短めの)キャッシュ対象にし、「一時的な障害」の場合は
// 1回だけ短い間隔を空けて自動再試行したうえで、それでも失敗すればキャッシュ
// せずにnullを返す(次の呼び出しで再挑戦できるようにする)。
const TEAM_NOT_FOUND_CACHE_MS = 3 * 60 * 60 * 1000; // 3時間(以前は24時間固定だった)
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function searchTeamsWithRetry(name, attempts = 2, delayMs = 400, opts) {
  let lastError = null;
  for (let i = 0; i < attempts; i++) {
    try {
      const data = await callApiFootball("/teams", { search: name }, opts);
      return { list: data.response || [], error: null };
    } catch (e) {
      // 2026年8月・再監査で発見した欠陥Eの修正:
      // 予算切れ(BUDGET_EXHAUSTED)まで再試行して握り潰していたため、
      // 利用者には「クラブが特定できませんでした(team_not_found)」という
      // **まったく誤った理由**が表示されていた。予算切れは再試行しても
      // 解決しないので、そのまま上位へ伝えて正しい理由を出す。
      if (e && e.code === "BUDGET_EXHAUSTED") throw e;
      lastError = e;
      if (i < attempts - 1) await sleep(delayMs);
    }
  }
  return { list: [], error: lastError };
}

// 第3次監査で発見した欠陥の修正: 日次ジョブが呼ぶ resolveTeamId は
// jobCall フラグを持たないため、/teams の検索(再試行含む)が利用者の予約枠から
// 消費されていた。予約枠を守る意味が無くなるので、opts を最後まで通す。
async function resolveTeamId(teamNameEnglish, opts) {
  const name = (teamNameEnglish || "").trim();
  if (!name) return null;
  const cacheKey = `team-id:${name.toLowerCase()}`;
  const cached = cacheGet(cacheKey);
  if (cached !== undefined) return cached;

  // ---- v104.1(2026年11月14日・本番実測で判明した欠陥の根治) ----
  //   追跡クラブ(172クラブ)は、提供元と表記が違うクラブがある(例: このアプリは "Bayern Munich"、
  //   提供元は "Bayern München")。"Bayern Munich" で検索すると男子トップチームが返らず、
  //   「クラブが見つからない」になって、登録クラブとしての毎日の分析・所属選手の更新が
  //   3か月間ずっと空振りしていた。追跡クラブについては:
  //     ① 毎晩の収集が本人確認したチームID(調査ファイル)をそのまま使う(検索しない=API 0回)
  //     ② まだ確認済みIDが無いときは、別名(searchAs)・特徴語を含む検索語を順に試し、
  //        収集と同じ選び方(女子・2軍・ユースを採用しない/過去に取り違えたIDを採用しない)で選ぶ
  //   追跡クラブ以外の名前は、従来どおりの照合(下)をそのまま使う。
  const uniClub = clubUniverseLib.findClub(name);
  if (uniClub) {
    let rejectTeamIds = [];
    if (UPSTASH_ENABLED) {
      try {
        const d = await clubDossier.getDossier(uniClub.nameEn);
        const idn = d && d.identity && typeof d.identity === "object" ? d.identity : null;
        if (idn && Array.isArray(idn.rejected)) rejectTeamIds = idn.rejected.map((x) => Number(x && x.teamId)).filter(Number.isFinite);
        if (d && d.teamId && idn && idn.verifiedAt && Number(idn.teamId) === Number(d.teamId)) {
          cacheSet(cacheKey, Number(d.teamId), 24 * 60 * 60 * 1000);
          return Number(d.teamId);
        }
      } catch (e) { /* 調査ファイルを読めないときは検索で照合する(下) */ }
    }
    let sawSearch = false;
    let transient = false;
    for (const term of clubUniverseLib.searchVariantsOf(uniClub)) {
      const r = await searchTeamsWithRetry(term, 2, 400, opts);
      if (!r.list.length && r.error) { transient = true; continue; }
      sawSearch = true;
      const row = clubUniverseLib.pickBestTeamMatch(r.list, uniClub, { rejectTeamIds });
      if (row && row.team && row.team.id) {
        // 検索で選んだID(まだ本人確認されていない)は6時間だけ覚える。
        // 毎晩の収集が確認済みIDを書いたら、次の問い合わせからそちら(①)を使う。
        cacheSet(cacheKey, row.team.id, 6 * 60 * 60 * 1000);
        return row.team.id;
      }
    }
    // 一時的な障害だけで終わった場合はキャッシュしない(次回また挑戦できるようにする)
    if (sawSearch || !transient) cacheSet(cacheKey, null, TEAM_NOT_FOUND_CACHE_MS);
    return null;
  }

  let list = [];
  let hadTransientError = false;

  const first = await searchTeamsWithRetry(name, 2, 400, opts);
  list = first.list;
  if (!list.length && first.error) hadTransientError = true;

  // 実際に確認された不具合(team_not_found:Al-Nassr): API-Football側の表記が
  // ハイフンの有無で揺れている場合、検索文字列をそのまま渡すとヒットしない
  // ことがある。ハイフンを空白に置き換えた表記・完全に取り除いた表記でも
  // 追加で試す(既存の成功しているクラブの挙動には影響しない=最初の検索で
  // ヒットすればそのまま使うだけ)。
  if (!list.length && name.includes("-")) {
    const variants = [name.replace(/-/g, " "), name.replace(/-/g, "")];
    for (const variant of variants) {
      const retry = await searchTeamsWithRetry(variant, 2, 400, opts);
      list = retry.list;
      if (list.length) { hadTransientError = false; break; }
      if (retry.error) hadTransientError = true;
    }
  }

  if (!list.length) {
    // 一時的な障害(例外)が原因で空だった場合は、キャッシュに残さず次回また
    // 挑戦できるようにする(=でっち上げの「見つからなかった」を記録しない)。
    if (!hadTransientError) cacheSet(cacheKey, null, TEAM_NOT_FOUND_CACHE_MS);
    return null;
  }
  const exact = list.find((r) => (r.team && r.team.name || "").toLowerCase() === name.toLowerCase());
  // ---- v74(2026年9月1日・利用者の指摘): 女子・ユース・2軍チームへの化けを防ぐ ----
  //   /teams検索は男子トップチームと一緒に女子(〜W)・U19・IIなども返す。
  //   完全一致が無いときに従来は先頭(list[0])を採用しており、これが
  //   「選手検索に女子選手が混ざる」混入経路だった(化けたチームIDで名簿を
  //   取得すると、そのクラブの索引が丸ごと女子選手になる)。
  //   検索した名前自体が女子等を指定していない限り、変種チームは候補から外す。
  let pick = exact || null;
  if (!pick) {
    const wantsVariant = matchupLib.SQUAD_VARIANT_RE.test(name);
    const pool = wantsVariant ? list : list.filter((r) => !matchupLib.SQUAD_VARIANT_RE.test((r.team && r.team.name) || ""));
    pick = pool[0] || null;
    if (!pick) {
      // 男子トップチームが1件も無い場合は正直に「見つからない」扱い(でっち上げ照合をしない)
      cacheSet(cacheKey, null, TEAM_NOT_FOUND_CACHE_MS);
      return null;
    }
  }
  const id = pick.team.id;
  cacheSet(cacheKey, id, 30 * 24 * 60 * 60 * 1000);
  return id;
}

async function resolvePlayerId(name, teamHint, season, birthHint, teamEnglishHint) {
  const cacheKey = cacheKeyOf("resolve", [name, teamHint, season, birthHint || "", teamEnglishHint || ""]);
  const cached = cacheGet(cacheKey);
  if (cached !== undefined) return cached;

  let results = [];
  // 第6次監査での追加: 一時的な障害があったかどうかを覚えておき、
  // 「本当に見つからない」場合だけ結果をキャッシュする(resolveTeamIdと同じ設計)。
  let hadTransientError = false;

  // Preferred path: if we know the club's English name (set when a player is
  // registered), resolve it straight to a team ID and search within that team.
  // This works for ANY club in ANY league/country — no need to maintain a list
  // of known league IDs at all — so it's the most future-proof way to find a
  // player, especially for leagues we haven't specifically added support for.
  if (teamEnglishHint) {
    const teamId = await resolveTeamId(teamEnglishHint);
    if (teamId) {
      outerTeam:
      for (const term of searchTermVariants(name)) {
        try {
          const data = await callApiFootball("/players", { search: term, team: teamId, season });
          results = data.response || [];
          if (results.length) break outerTeam;
        } catch (e) {
          // 第4次監査で発見した欠陥の修正: 予算切れは名前の綴り違いではないので
          // 次の候補を試しても意味がなく、「選手が見つからない」という誤った理由に
          // 化けたうえ6時間キャッシュされてしまう(キャッシュ汚染)。そのまま伝播させる。
          if (e && e.code === "BUDGET_EXHAUSTED") throw e;
          // 第6次監査で発見した同種の欠陥: タイムアウトや5xxも「見つからない」に
          // 化けて1時間キャッシュされていた。resolveTeamId(下記)は既に
          // hadTransientError を見て「見つからない」をキャッシュしない設計に
          // なっているのに、選手側にはその仕組みが無かった。
          hadTransientError = true;
          // try the next name variant
        }
      }
    }
  }

  // Fallback path: loop across our known major-league IDs (also used when no
  // English club name was supplied, e.g. for players registered before this
  // feature existed).
  if (!results.length) {
    outer:
    for (const term of searchTermVariants(name)) {
      for (const leagueId of SEARCH_LEAGUES) {
        try {
          const data = await callApiFootball("/players", { search: term, league: leagueId, season });
          results = data.response || [];
          if (results.length) break outer;
        } catch (e) {
          if (e && e.code === "BUDGET_EXHAUSTED") throw e; // 同上(予算切れは再試行で解決しない)
          // リーグIDがそのシーズンに存在しない等の「正常な空振り」と、
          // タイムアウト等の一時障害を区別する(後者は「見つからない」と
          // 断定してキャッシュしてはいけない)。
          // 第8次監査(High)の修正: API_ERROR(API-Footballのクォータ超過等は
          // HTTP 200+errorsで返るためこのコードになる)とNO_KEY(キー未設定)が
          // 一時障害の判定から漏れており、「クォータを使い切った日の午後は実在の
          // 選手が全員6時間『見つかりません』とキャッシュされる」状態だった。
          // どちらも選手の不存在を意味しないので、断定キャッシュを禁止する。
          if (e && (e.code === "TIMEOUT" || e.code === "HTTP_ERROR" || e.code === "API_ERROR" || e.code === "NO_KEY" || /timeout|network|fetch/i.test(e.message || ""))) {
            hadTransientError = true;
          }
          // this league/season combo errored (e.g. league id not valid for this season) — try the next one
        }
      }
    }
  }
  if (!results.length) {
    // 第6次監査で発見した欠陥の修正:
    //   一時的な通信障害で1件も取れなかった場合まで「この選手は存在しない」と
    //   確定させ、1時間キャッシュしていた(さらに呼び出し元が
    //   reason:"player_not_found" として6時間キャッシュするため、最大で
    //   数時間ものあいだ実在する選手が「見つかりません」と表示され続けた)。
    //   一時障害のときはキャッシュせず、次のリクエストでやり直せるようにする。
    if (hadTransientError) {
      const err = new Error("選手情報の取得中に一時的な障害が発生しました(時間をおいて再度お試しください)。");
      err.code = "TRANSIENT_ERROR";
      throw err;
    }
    cacheSet(cacheKey, null, 60 * 60 * 1000);
    return null;
  }
  let picked = results[0];
  // Surname-based search can legitimately return several unrelated players (e.g.
  // searching "Saka" also matched "Wan-Bissaka", since it's a substring match).
  // A birthdate is a near-unique fingerprint, so prefer that when we have one —
  // it's far more reliable than comparing a Japanese club name string against
  // API-Football's English team names, which almost never share a substring.
  if (birthHint) {
    const match = results.find((r) => r.player && r.player.birth && r.player.birth.date === birthHint);
    if (match) picked = match;
  } else if (teamHint) {
    const hintLower = teamHint.toLowerCase();
    // 第7次監査で発見した欠陥の修正:
    //   API側のチーム名が空文字だと `hintLower.includes("")` が常にtrueになり、
    //   同姓の無関係な選手が「クラブ名が一致した」として選ばれていた。
    const match = results.find((r) =>
      (r.statistics || []).some((st) => {
        const teamName = ((st.team && st.team.name) || "").toLowerCase();
        if (!teamName || !hintLower) return false;
        return teamName.includes(hintLower) || hintLower.includes(teamName);
      })
    );
    if (match) picked = match;
  }
  const resolved = { id: picked.player.id, name: picked.player.name, photo: picked.player.photo };
  cacheSet(cacheKey, resolved, 30 * 24 * 60 * 60 * 1000);
  return resolved;
}

async function handlePlayerSeasonStats(query) {
  const name = String(query.get("name") || "").trim();
  const team = String(query.get("team") || "").trim();
  const teamEn = String(query.get("teamEn") || "").trim(); // English club name, e.g. "Vissel Kobe" — used to look the club up directly via /teams, so we don't need that club's league ID pre-registered
  const birth = String(query.get("birth") || "").trim(); // YYYY-MM-DD, used to disambiguate same-surname players
  // 第7次監査で発見した欠陥の修正:
  //   ?season= に範囲の検査が無かったため、`?season=99999` のような値でも
  //   鍵が変わり、そのたびに21〜42件の選手検索APIが走った(認証不要のGETから
  //   API予算を焼き切れる状態)。実在しうる範囲に収める。
  // 2026年8月・150問検証で発見した問題への対応:
  //   応答に利用者の入力(選手名)をそのまま反射していた。画面側では
  //   escapeHtml しているため現時点で実害は無いが、このAPIを別の場所で
  //   使ったときに危険になる。サーバー側でも記号を落としてから返す。
  //   (検索そのものには元の文字列を使い、応答へ載せる名前だけを清書する)
  const safeEcho = (v) => String(v || "").replace(/[<>"'`&]/g, "").slice(0, 60);
  const seasonRaw = parseInt(query.get("season"), 10);
  const nowYear = new Date().getUTCFullYear();
  const seasonExplicit = Number.isFinite(seasonRaw) && seasonRaw >= 2000 && seasonRaw <= nowYear + 1; // v105: シーズンを指定された問い合わせか
  const season = String(seasonExplicit
    ? seasonRaw
    : guessSeason());
  if (!name) return { status: 400, body: { found: false, error: "name is required" } };
  // 名前の長さにも上限を設ける(異常に長い文字列で鍵を無限に増やせないように)
  if (name.length > 60) return { status: 400, body: { found: false, error: "name is too long" } };

  const cacheKey = cacheKeyOf("season-stats", [name, team, teamEn, birth, season, seasonExplicit ? "explicit" : "auto"]); // v105: 指定の有無で答えが変わりうる
  const cached = cacheGet(cacheKey);
  if (cached) return { status: 200, body: cached };

  // Try the requested season, then fall back to the previous season(s). This matters
  // a lot in the off-season (roughly June-August in Europe): the brand-new season has
  // 0 official appearances for almost everyone yet, so without this fallback the tool
  // would report "no data" for most players for weeks at a time even though last
  // season's real stats are readily available and far more useful to show.
  const seasonBase = parseInt(season, 10) || guessSeason();
  const candidateSeasons = [seasonBase, seasonBase - 1, seasonBase - 2];

  try {
    let player = null;
    for (const s of candidateSeasons) {
      player = await resolvePlayerId(name, team, s, birth, teamEn);
      if (player) break;
    }
    if (!player) {
      const payload = { found: false, reason: "player_not_found", name: safeEcho(name), season: seasonBase };
      cacheSet(cacheKey, payload, 6 * 60 * 60 * 1000);
      return { status: 200, body: payload };
    }

    let statsBlock = null, usedSeason = null;
    let sawWomensOnly = false; // v89: どのシーズンも女子大会の成績しか無かった場合の正直な理由分け
    // v105: 1シーズンぶんを調べる中身を関数にした(男子のクラブの成績のうち、出場のいちばん多いもの。無ければ null)。
    //   判定はこれまでの繰り返しの中身と同じ(暦年のリーグの「その年」をもう1回確かめるのに同じ判定を使うため)
    const clubBestOf = async (s) => {
      const data = await callApiFootball("/players", { id: player.id, season: s });
      const entry = (data.response || [])[0];
      if (!entry || !entry.statistics || !entry.statistics.length) return null;

      // ---- v89(2026年9月9日・利用者の指摘「まだ女性の選手が混ざっています」) ----
      // 提供元がクラブの男子チームIDに女子部門の成績を紐づけている選手が本番で実測された。
      // 成績エントリーの中身(実際の出場大会名)で判定し、女子大会のエントリーは
      // 表示・考察の対象から外す(このサイトは男子サッカー専用)。
      const womensSplit = filterMensStatEntries(entry.statistics);
      if (womensSplit.womensOnly) { sawWomensOnly = true; return null; }
      entry.statistics = womensSplit.mens;

      // A player's statistics array can contain BOTH club-level entries (e.g. Arsenal)
      // AND national-team entries (e.g. England), one per competition they appeared in
      // that season. This app is club-centric, so we prefer club entries. We detect a
      // national-team entry by comparing its team name against the player's nationality
      // (both are plain English strings from the same API-Football response, so this
      // comparison is reliable even though the club name shown to the user is Japanese).
      // Confirmed via live production data (2026, a World Cup year): a player's club may
      // not have ANY statistics entry yet this season while the national team already has
      // several (e.g. summer friendlies/World Cup matches) - in that case clubStats ends up
      // empty. We must NOT fall back to the national-team entries here, or we'd show
      // country stats mislabeled/mixed in as if they were club form; instead we skip this
      // season entirely and let the loop try an earlier season that has real club data.
      const nationality = (entry.player && entry.player.nationality) || null;
      const clubStats = nationality
        ? entry.statistics.filter((st) => !(st.team && st.team.name === nationality))
        : entry.statistics;
      if (!clubStats.length) return null; // this season only has national-team entries - keep looking at earlier seasons

      return clubStats.reduce(
        (acc, cur) => ((cur.games.appearences || 0) > (acc.games.appearences || 0) ? cur : acc),
        clubStats[0]
      );
    };
    for (const s of candidateSeasons) {
      const best = await clubBestOf(s);
      if (!best) continue;
      if ((best.games.appearences || 0) > 0) { statsBlock = best; usedSeason = s; break; }
      if (!statsBlock) { statsBlock = best; usedSeason = s; } // keep as a fallback candidate, but keep looking for a season with actual appearances
    }
    // v105: 暦年のリーグ(MLS・ブラジルなど)は、年が変わればその年が「今季」。シーズンを指定されていない問い合わせで、
    //   見つけた成績が暦年のリーグのものなら、今年の成績を1回だけ確かめ、出場があればそちらを見せる
    //   (1〜6月に、終わった前の年の成績を「今季」と言わない。確かめられなかったときは、見つけた成績のまま)
    // v106: 7〜12月は、翌年の番号も1回だけ確かめる(J1 の 2026/27 は、提供元の番号が 2027。番号 2026 は 2〜6月の特別大会で、
    //   これまでは J1 の選手に、半年前の特別大会の成績を「今季」と見せていた)。翌年の番号が無いリーグでは、見つけた成績のまま
    const yearNow = new Date().getUTCFullYear();
    if (statsBlock && !seasonExplicit && statsBlock.league && seasonRuleLib.isCalendarYearLeague(statsBlock.league.id)) {
      const newer = [];
      if (yearNow > Number(usedSeason)) newer.push(yearNow);
      const nextLabel = seasonRuleLib.nextLabelSeason(statsBlock.league.id, new Date());
      if (nextLabel !== null && nextLabel > Number(usedSeason) && !newer.includes(nextLabel)) newer.push(nextLabel);
      for (const ys of newer) {
        try {
          const bestNow = await clubBestOf(ys);
          if (bestNow && (bestNow.games.appearences || 0) > 0) { statsBlock = bestNow; usedSeason = ys; }
        } catch (e) {
          console.warn("[season-stats] calendar_year_check_failed:", (e && (e.code || e.message)) || e);
        }
      }
    }

    if (!statsBlock) {
      // v89: 女子大会の成績しか見つからなかった選手は、理由を偽らず明示する
      // (「成績が無い」のではなく「男子サッカー専用のため対象外」)。
      const payload = sawWomensOnly
        ? { found: false, reason: "womens_football_not_covered", noteJa: "このサイトは男子サッカー専用のため、女子サッカーの成績は扱っていません。", name: safeEcho(name), season: seasonBase }
        : { found: false, reason: "no_statistics", name: safeEcho(name), season: seasonBase };
      cacheSet(cacheKey, payload, 6 * 60 * 60 * 1000);
      return { status: 200, body: payload };
    }

    // 2026年8月・知識拡張フェーズ: これまでは出場数・得点・アシスト・カードのみ
    // 抽出していたが、実はAPI-Footballの同じレスポンスにキーパス・パス成功率・
    // ドリブル成功率・守備指標・デュエル勝率も含まれていることが分かったため、
    // 追加のAPI呼び出し無しでそのまま抽出する(server/learning/playerFeatures.js)。
    const extendedStats = computePlayerRealStats(statsBlock) || {};
    const payload = {
      found: true,
      source: "API-Football",
      season: usedSeason,
      requestedSeason: seasonBase,
      fetchedAt: new Date().toISOString(),
      player: { id: player.id, name: player.name, photo: player.photo },
      team: statsBlock.team ? statsBlock.team.name : null,
      stats: {
        appearances: statsBlock.games.appearences,
        minutes: statsBlock.games.minutes,
        avgRating: statsBlock.games.rating ? Math.round(parseFloat(statsBlock.games.rating) * 100) / 100 : null,
        goals: statsBlock.goals ? statsBlock.goals.total : null,
        assists: statsBlock.goals ? statsBlock.goals.assists : null,
        yellowCards: statsBlock.cards ? statsBlock.cards.yellow : null,
        redCards: statsBlock.cards ? statsBlock.cards.red : null,
        // NEW(2026年8月): 実データのみ。取得できない項目はnull(捏造しない)。
        position: extendedStats.position,
        keyPasses: extendedStats.keyPasses,
        passAccuracyPct: extendedStats.passAccuracyPct,
        dribbleSuccessRatePct: extendedStats.dribbleSuccessRatePct,
        dribbleAttempts: extendedStats.dribbleAttempts,
        defensiveActions: extendedStats.defensiveActions,
        duelWinRatePct: extendedStats.duelWinRatePct,
      },
    };
    cacheSet(cacheKey, payload, 6 * 60 * 60 * 1000);
    return { status: 200, body: payload };
  } catch (e) {
    const payload = { found: false, reason: e.code || "error", error: e.message };
    cacheSetUnlessPerClient(cacheKey, payload, 5 * 60 * 1000, e); // v97: 利用者固有の上限エラーは共有キャッシュに入れない
    return { status: 200, body: payload };
  }
}

// ---- AI予測の「本物の記録」システム ----
// 目的: ホーム画面に表示する「予測正答率」が架空の数字にならないよう、実際に
// 予測を記録し、試合終了後に本当に当たったかどうかを検証して積み上げる。
// 「AIの予測」の中身は、このアプリが独自に発明した非公開の計算式ではなく、
// API-Footballが提供する実際の統計に基づく本物の予測エンドポイント
// (/predictions?fixture=...)をそのまま採用する。これにより「当たるかどうか
// 分からない自作ロジック」ではなく「実データに基づく予測」を検証できる。
// 記録はUpstash Redisに保存するため、Renderが再起動してもリセットされない。
function outcomeFromScore(homeGoals, awayGoals) {
  if (homeGoals === null || homeGoals === undefined || awayGoals === null || awayGoals === undefined) return null;
  if (homeGoals > awayGoals) return "home";
  if (homeGoals < awayGoals) return "away";
  return "draw";
}

// 試合開始前に一度だけ、API-Footballの本物の予測(勝率%)を取得して記録する。
// 既に記録済みなら再取得・再カウントせず、そのまま既存の記録を返す(冪等性を担保)。
// 予測データが取得できない(新規昇格チームなどでAPI側にデータが無い)場合は、
// 架空の値を作らずnullを返し、その試合は正答率の集計対象にしない。
async function getOrLogPrediction(fixtureId, meta, opts) {
  const key = `pred:${fixtureId}`;
  if (!UPSTASH_ENABLED) return null;
  // v97(全体監査): 「読めなかった」を「未記録」と取り違えない。旧実装は upstashGetJSON(失敗→null)
  //   だったため、保存先が一瞬でも失敗すると既存の記録(答え合わせ済みのものも)を新しい記録で
  //   **上書き**し(resolved:false に戻る→二重に答え合わせされる)、API も1回無駄に消費していた。
  let existing = null;
  try {
    existing = await upstashGetJSONOrThrow(key);
  } catch (e) {
    return null; // 読めない間は記録しない(次の自動収集で改めて)
  }
  if (existing) return existing;
  try {
    // 第8次監査(Medium)の修正: cron(auto-collect)からの呼び出しはjobCallとして計上する
    const data = await callApiFootball("/predictions", { fixture: fixtureId }, { jobCall: !!(opts && opts.jobCall) });
    const entry = (data.response || [])[0];
    const pct = entry && entry.predictions && entry.predictions.percent;
    if (!pct || !pct.home || !pct.draw || !pct.away) return null;
    const homePct = parseInt(pct.home, 10);
    const drawPct = parseInt(pct.draw, 10);
    const awayPct = parseInt(pct.away, 10);
    if (!Number.isFinite(homePct) || !Number.isFinite(drawPct) || !Number.isFinite(awayPct)) return null;

    let predictedWinner = "draw";
    if (homePct >= drawPct && homePct >= awayPct) predictedWinner = "home";
    else if (awayPct >= drawPct && awayPct >= homePct) predictedWinner = "away";

    const record = {
      fixtureId, league: meta.league || null, home: meta.homeName || null, away: meta.awayName || null,
      leagueId: leagueIdOrNull(meta.leagueId), // v104.5: 大会の番号(印を出すため。これより前の記録には無い)
      homeId: teamIdOrNull(meta.homeId), awayId: teamIdOrNull(meta.awayId), // v104.6: クラブの番号(印を出すため。これより前の記録には無い)
      kickoff: meta.kickoff || null, homePct, drawPct, awayPct, predictedWinner,
      loggedAt: new Date().toISOString(), resolved: false, actualWinner: null, correct: null, resolvedAt: null,
    };
    // ---- 2026年8月・調査で見つけた二重計上の穴 ----
    //   upstashGetJSON は「まだ無い」ときも「読み出しに失敗した」ときも
    //   同じ null を返す。つまりUpstashが一瞬詰まった隙に同じ試合をもう一度
    //   記録し、pred:total を二重に数え、pred:pending にも同じIDが2つ並んでいた。
    //   「この試合を数えてよいのは最初の1回だけ」を SET NX で保証する
    //   (resolvePrediction 側の pred:resolvelock と同じ考え方)。
    // ---- 検証で発見した順序の誤りの修正 ----
    //   従来は「本体を保存 → NXで印を付ける」の順だった。ところが
    //   upstashSetJSON は失敗しても false を返すだけ(例外を投げない)なので、
    //   本体の保存に一度でも失敗すると
    //     ・pred:logged の印だけが残り(TTLも無い)
    //     ・pred:total(正答率の分母)だけが増え
    //     ・次に同じ試合を記録できても firstTime=false のため
    //       **pred:pending に二度と載らず、永久に答え合わせされない**
    //   という、分母だけが水増しされる最悪の状態になっていた。
    //   本体が確実に保存できたときだけ数える順序に直し、印にもTTLを付ける。
    const savedOk = (await upstashSetJSON(key, record)) !== false;
    if (!savedOk) return null; // 保存できていないものを「記録した」とは数えない
    let firstTime = true;
    try {
      // 印は90日で自然に消える(試合の記録より長く残す意味は無い)
      const claim = await upstashCmd(["SET", `pred:logged:${fixtureId}`, record.loggedAt, "NX", "EX", "7776000"]);
      firstTime = claim === "OK" || claim === true;
    } catch (e) { firstTime = true; } // 判定できない場合は記録する側に倒す
    if (firstTime) {
      await upstashCmd(["RPUSH", "pred:pending", String(fixtureId)]).catch(() => {});
      await upstashCmd(["INCR", "pred:total"]).catch(() => {});
      await upstashCmd(["SET", "pred:since", record.loggedAt, "NX"]).catch(() => {});
    } else {
      // 印はあるのに保留リストに載っていない = 過去の障害の取り残し。ここで復旧する。
      try {
        const pending = (await upstashCmd(["LRANGE", "pred:pending", "0", "-1"])) || [];
        if (!pending.includes(String(fixtureId))) {
          await upstashCmd(["RPUSH", "pred:pending", String(fixtureId)]).catch(() => {});
        }
      } catch (e) { /* 復旧は best effort。失敗しても本体の記録は残る */ }
    }
    return record;
  } catch (e) {
    return null; // API側で予測データが無い/エラー時は、架空の予測を作らず記録しない
  }
}

// 試合終了後、記録しておいた予測と実際の結果を突き合わせて的中/不的中を確定する。
// 既に解決済み、またはそもそも記録が無い(=AIが予測していなかった)試合は何もしない。
async function resolvePrediction(fixtureId, homeGoals, awayGoals, opts) {
  if (!UPSTASH_ENABLED) return null;
  const o = opts || {};
  const key = `pred:${fixtureId}`;
  // 2026年8月8日: 呼び出し側が既に読み込んでいる場合は、同じ記録をもう一度
  // 読みに行かない(往復を1回減らす。読む内容はまったく同じ)。
  const record = o.record !== undefined && o.record !== null ? o.record : await upstashGetJSON(key);
  if (!record || record.resolved) return null;
  const actualWinner = outcomeFromScore(homeGoals, awayGoals);
  if (!actualWinner) return null;

  const correct = actualWinner === record.predictedWinner;

  // ---- 2026年8月・第7次監査で発見した二重計上の修正 ----
  //   「読む→resolvedか確認する→カウンターを増やす」の間に await が挟まるため、
  //   同じ試合に対して3つの入口(/api/fixtures/today の一括検証・
  //   /api/fixtures/analysis・6時間ごとのcron)が同時に走ると、
  //   両方が `record.resolved === false` を見て**両方ともカウンターを増やして**
  //   いた。ホーム画面の「AI予測の正答率」——このアプリで唯一の
  //   「でっち上げていない数字」——が水増しされ、pred:recent にも同じ試合が
  //   二重に並ぶ状態だった。
  //   Redisの SET ... NX(まだ無いときだけ書ける)を鍵にして、
  //   **カウンターを増やしてよいのは最初の1つだけ**にする。
  // 2026年8月・正答率が更新されない調査での修正:
  //   従来は「ロックのSETが例外を投げたら数えない(mayCount=false)」としつつ、
  //   その直後で record.resolved = true を保存し、pred:pending からも削除していた。
  //   つまりUpstashが一瞬詰まっただけで、その試合は**二度と数えられない**
  //   (次回は resolved=true で早期returnする)。正答率が動かない原因の一つ。
  //   自社予測側(dailyJob.js)は既に .catch(() => "OK") で「取りこぼすより
  //   二重計上を避ける」ではなく「数える側」に倒しており、そちらに揃える。
  let mayCount = true;
  if (o.mayCount !== undefined) {
    // 呼び出し側がまとめて鍵を取っている場合は、その結果をそのまま使う
    // (鍵の意味は変えない。往復をまとめただけ)
    mayCount = o.mayCount;
  } else {
    try {
      const claim = await upstashCmd(["SET", `pred:resolvelock:${fixtureId}`, new Date().toISOString(), "NX", "EX", "86400"]);
      mayCount = claim === "OK" || claim === true;
    } catch (e) {
      mayCount = true; // ロックの可否を判定できない=数える側に倒す(恒久的な取りこぼしを防ぐ)
    }
  }

  record.resolved = true;
  record.actualWinner = actualWinner;
  record.correct = correct;
  record.resolvedAt = new Date().toISOString();

  // ---- 2026年8月8日・「正答率の更新が遅い」の実測を受けた変更 ----
  //   ここは以前、1件の答え合わせで最大6回、保存先と往復していた。
  //   実測ではこの往復が処理時間の97%を占めていた。
  //   **書く内容も順序もまったく同じまま**、1回のリクエストにまとめる。
  //   (Upstashのpipelineは受け取った順に実行するので、意味は変わらない)
  //   まとめ送りが使えない環境では、自動で1件ずつに落ちる。
  const writes = [
    ["SET", key, JSON.stringify(record)],
    ["LREM", "pred:pending", "0", String(fixtureId)],
  ];
  if (mayCount) {
    writes.push(["INCR", "pred:resolved"]);
    if (correct) writes.push(["INCR", "pred:correct"]);
    writes.push(["RPUSH", "pred:recent", JSON.stringify(record)]);
    writes.push(["LTRIM", "pred:recent", "-20", "-1"]);
  }
  await upstashCmdBatch(writes);
  return record;
}

// ホーム画面に表示する「AI予測の実績」の集計値を返す。Upstash未設定の場合は
// 正直に「記録なし」を返す(架空の数字は絶対に出さない)。
/* ============================================================================
   2026年8月7日・「昨日と今日で何が変わったのか、利用者に伝わらない」への対処
   ----------------------------------------------------------------------------
   ご指摘:
     > Knowledge が増えた / Memory が増えた / RAG を実装した と言われても
     > 利用者からすると「だから何？」という状態です。

   まったくその通りで、これまで画面に出していたのは **内部の件数** だけだった。
   件数をいくら出しても「賢くなった」は伝わらない。

   ここで返すのは、利用者が **自分で確かめられる具体的な変化** に限る:
     ・答え合わせできた試合(実際のスコアと、AIの予想が当たったか外れたか)
     ・検索できる選手が何人増えたか(増えた選手の名前つき)
     ・平均評価が上がった/下がった選手(実測の数値差つき)
     ・クラブに起きた変化(移籍・怪我・調子。実測の差分から検知したものだけ)
     ・予測モデルの重みが更新されたか(されていないならその理由)

   計算できないものは「計算できません」と理由つきで返す(でっち上げない)。

   比較の土台となる「その日のスナップショット」は、この画面が開かれたときに
   1日1回だけ保存する(毎日の学習が途中で止まっても比較が続けられるように、
   学習ジョブとは切り離してある)。
   ============================================================================ */
async function buildDailySnapshot() {
  // v97(全体監査): 読めなかった値を 0 として「今日のスナップショット」に固定保存しない。
  //   旧実装は失敗→null→0 で保存し(その日は二度と作り直されない)、翌日の「昨日との比較」が
  //   「検索できる選手が3,000人減った」のような嘘になっていた。1つでも読めなかったら
  //   incomplete:true を返し、呼び出し側は保存せず短いキャッシュで返す。
  const idx = await loadPlayerIndex(false).catch(() => null);
  const rows = (idx && idx.rows) || [];
  const indexIncomplete = !idx || idx.partial === true;
  const C = playerSearch.COL;
  let countersFailed = false;
  const [totalRaw, resolvedRaw, correctRaw, knowledgeRaw] = await Promise.all([
    upstashCmd(["GET", "pred:total"]).catch(() => { countersFailed = true; return null; }),
    upstashCmd(["GET", "pred:resolved"]).catch(() => { countersFailed = true; return null; }),
    upstashCmd(["GET", "pred:correct"]).catch(() => { countersFailed = true; return null; }),
    upstashCmd(["GET", "learn:knowledge:total"]).catch(() => { countersFailed = true; return null; }),
  ]);
  const resolved = parseInt(resolvedRaw, 10) || 0;
  const correct = parseInt(correctRaw, 10) || 0;
  return {
    incomplete: indexIncomplete || countersFailed,
    incompleteReasonJa: (indexIncomplete || countersFailed)
      ? `${indexIncomplete ? "選手索引を完全に読み出せませんでした" : ""}${indexIncomplete && countersFailed ? "・" : ""}${countersFailed ? "予測の累計を読み出せませんでした" : ""}(この結果は保存せず、1分後に読み直します)`
      : null,
    at: new Date().toISOString(),
    dateKey: appDateKey(),
    playerIndexCount: rows.length,
    playerIndexClubs: new Set(rows.map((r) => r[C.teamEn]).filter(Boolean)).size,
    playerIndexWithRating: rows.filter((r) => r[C.rating] !== null && r[C.rating] !== undefined).length,
    // 名前は先頭2,000人ぶんだけ持つ(比較のためだけなので、これで十分)
    playerIds: rows.slice(0, 2000).map((r) => Number(r[C.id])),
    predTotal: parseInt(totalRaw, 10) || 0,
    predResolved: resolved,
    predCorrect: correct,
    accuracyPct: resolved > 0 ? Math.round((correct / resolved) * 1000) / 10 : null,
    knowledgeTotal: parseInt(knowledgeRaw, 10) || null,
  };
}

async function handleDailyDiff() {
  if (!UPSTASH_ENABLED) {
    return { status: 200, body: { ok: true, available: false, reasonJa: "保存先(Upstash)が未設定のため、昨日との比較ができません。" } };
  }
  const cached = cacheGet("daily:diff");
  if (cached) return { status: 200, body: { ...cached, cached: true } };

  const todayKey = appDateKey();
  const yKey = appDateKey(new Date(Date.now() - 86400000));
  const snapKey = (k) => `kb:daily:snapshot:${k}`;

  // ---- 今日のスナップショット(無ければ作って保存する) ----
  // v97: 今日・昨日のスナップショットは MGET 1回で読み、「読めなかった」を区別する
  //   (読めなかったのに「今日の分が無い」と見なして作り直し・上書きしない)。
  let today = null, yesterday = null;
  try {
    const snaps = await upstashMGetJSONStrict([snapKey(todayKey), snapKey(yKey)]);
    today = snaps[0]; yesterday = snaps[1];
  } catch (e) {
    const body = { ok: true, available: false, readFailed: true, generatedAt: new Date().toISOString(), reasonJa: "保存先(Upstash)から昨日との比較用の記録を読み出せませんでした(記録が無いという意味ではありません)。1分ほど待って再読み込みしてください。" };
    cacheSet("daily:diff", body, 60 * 1000);
    return { status: 200, body };
  }
  const freshlyCreated = !today;
  let snapshotIncomplete = false;
  if (!today) {
    today = await buildDailySnapshot();
    if (today.incomplete) {
      snapshotIncomplete = true; // 保存しない(読めなかった値を今日の確定値にしない)
    } else {
      await upstashSetJSON(snapKey(todayKey), today).catch(() => {});
      await upstashCmd(["EXPIRE", snapKey(todayKey), String(30 * 86400)]).catch(() => {});
    }
  }

  const idx = await loadPlayerIndex(false).catch(() => null);
  const rows = (idx && idx.rows) || [];
  const C = playerSearch.COL;
  const clubIdOf = await loadClubIdByName(); // v104.6: クラブの英語名 → 番号(クラブ名の前に印を出すため。分からなければ null)

  /* ---- ① 答え合わせできた試合(実際のスコアつき) ---- */
  const recentRaw = (await upstashCmd(["LRANGE", "pred:recent", "-40", "-1"]).catch(() => [])) || [];
  const recent = recentRaw.map((s) => { try { return JSON.parse(s); } catch (e) { return null; } }).filter(Boolean);
  const since = Date.now() - 36 * 3600 * 1000;
  const resolvedRecently = recent
    .filter((r) => r && r.resolved && r.resolvedAt && new Date(r.resolvedAt).getTime() >= since)
    .sort((a, b) => String(b.resolvedAt).localeCompare(String(a.resolvedAt)))
    .slice(0, 8)
    .map((r) => ({
      home: r.home, away: r.away, league: r.league,
      leagueId: leagueIdOrNull(r.leagueId), // v104.5: 大会の番号(v104.5 より前の記録は null)
      homeId: teamIdOrNull(r.homeId), awayId: teamIdOrNull(r.awayId), // v104.6: クラブの番号(v104.6 より前の記録は null)
      kickoff: r.kickoff, resolvedAt: r.resolvedAt,
      score: (r.homeGoals !== undefined && r.awayGoals !== undefined && r.homeGoals !== null)
        ? `${r.homeGoals}-${r.awayGoals}` : null,
      predictedWinnerJa: r.predictedWinner === "home" ? `${r.home}勝利`
        : r.predictedWinner === "away" ? `${r.away}勝利` : "引き分け",
      actualWinnerJa: r.actualWinner === "home" ? `${r.home}勝利`
        : r.actualWinner === "away" ? `${r.away}勝利` : "引き分け",
      correct: r.correct === true,
    }));

  const accBefore = yesterday && yesterday.accuracyPct !== null && yesterday.accuracyPct !== undefined ? yesterday.accuracyPct : null;
  const accAfter = today.accuracyPct;
  const predictions = {
    available: resolvedRecently.length > 0,
    items: resolvedRecently,
    resolvedCount: resolvedRecently.length,
    hitCount: resolvedRecently.filter((x) => x.correct).length,
    accuracyBefore: accBefore, accuracyAfter: accAfter,
    accuracyDeltaPt: (accBefore !== null && accAfter !== null) ? Math.round((accAfter - accBefore) * 10) / 10 : null,
    reasonJa: resolvedRecently.length ? null
      : "この36時間で答え合わせできた試合がありません(試合が終わり次第、自動で反映されます)。",
  };

  /* ---- ② 検索できる選手が何人増えたか ---- */
  const prevIds = new Set((yesterday && yesterday.playerIds) || []);
  const newlySearchable = prevIds.size
    ? rows.filter((r) => !prevIds.has(Number(r[C.id]))).slice(0, 12)
      .map((r) => ({ id: r[C.id], name: r[C.name], teamJa: r[C.teamJa] || r[C.teamEn], teamEn: r[C.teamEn] || null, teamId: clubIdOf(r[C.teamEn]) })) // teamEn: 日本語以外の画面用(v104.1 総点検)・teamId: クラブの印(v104.6)
    : [];
  const playerIndexDiff = {
    countToday: today.playerIndexCount,
    countYesterday: yesterday ? yesterday.playerIndexCount : null,
    delta: yesterday ? today.playerIndexCount - yesterday.playerIndexCount : null,
    clubsToday: today.playerIndexClubs,
    clubsYesterday: yesterday ? yesterday.playerIndexClubs : null,
    newlySearchable,
    reasonJa: yesterday ? null : "昨日のスナップショットがまだありません(この画面を1日1回開くと、翌日から差分が出せます)。",
  };

  /* ---- ③ 平均評価が上がった/下がった選手(索引の実測差) ---- */
  const withDelta = rows
    .map((r) => ({ row: r, g: playerSearch.growthOf(r) }))
    .filter((x) => x.g && x.g.measurable && Math.abs(x.g.delta) >= 0.05);
  const toItem = (x) => ({
    id: x.row[C.id], name: x.row[C.name], teamJa: x.row[C.teamJa] || x.row[C.teamEn], teamEn: x.row[C.teamEn] || null,
    teamId: clubIdOf(x.row[C.teamEn]), // v104.6
    from: x.g.baseRating, to: x.g.currentRating, delta: x.g.delta, days: x.g.days,
  });
  const playerForm = {
    available: withDelta.length > 0,
    up: withDelta.filter((x) => x.g.delta > 0).sort((a, b) => b.g.delta - a.g.delta).slice(0, 5).map(toItem),
    down: withDelta.filter((x) => x.g.delta < 0).sort((a, b) => a.g.delta - b.g.delta).slice(0, 5).map(toItem),
    measuredCount: withDelta.length,
    reasonJa: withDelta.length ? null
      : (rows.length
        ? "平均評価の変化を測れる選手がまだいません(同じ選手を2日以上続けて取得できると測れるようになります)。"
        : "選手の索引がまだ作られていないため、評価の変化を測れません。"),
    methodJa: "毎日取得している平均評価の実測値どうしの差です。推定値や独自スコアではありません。",
  };

  /* ---- ④ クラブ・選手に起きた変化(実測の差分から検知したものだけ) ---- */
  const feed = await clubDossier.getScoutFeed(40).catch(() => ({ items: [] }));
  const feedSince = Date.now() - 48 * 3600 * 1000;
  const changes = (feed.items || [])
    .filter((it) => it && it.at && new Date(it.at).getTime() >= feedSince)
    .slice(0, 10)
    .map((it) => ({
      type: it.type, name: it.name, teamJa: it.teamJa || it.teamEn, teamEn: it.teamEn || null,
      teamId: clubIdOf(it.teamEn), // v104.6
      labelJa: it.labelJa, detailJa: it.detailJa, at: it.at,
    }));
  const clubChanges = {
    available: changes.length > 0,
    items: changes,
    reasonJa: changes.length ? null
      : "この48時間で検知した移籍・調子の急変はありません(実測値が動いたときにだけ記録します)。",
  };

  /* ---- ⑤ AIの見解が昨日から変わったクラブ(AI自身の言葉での差分) ----
     ご指摘「AI回答が昨日より賢くなったのか分からない」への直接の答え。
     この記録(見解・変わった理由)は以前から毎日保存されていたのに、
     **画面から読む経路が1本も無かった**。ここで初めて表に出す。 */
  const viewChanges = [];
  const viewSince = Date.now() - 72 * 3600 * 1000;
  for (const team of REGISTERED_TEAMS.slice(0, 11)) {
    try {
      const key = `team:${team.nameEn}:dailyView`;
      const [cur, hist] = await Promise.all([
        memoryStore.getLastConclusion(key),
        memoryStore.getConclusionHistory(key, 3),
      ]);
      if (!cur || !cur.statement) continue;
      const prev = (hist || [])[0];
      if (!prev || !prev.statement) continue;
      const changedAt = prev.supersededAt || cur.computedAt;
      if (!changedAt || new Date(changedAt).getTime() < viewSince) continue;
      viewChanges.push({
        teamJa: team.nameJa, teamEn: team.nameEn,
        teamId: clubIdOf(team.nameEn), // v104.6
        before: prev.statement, after: cur.statement,
        changeReasonJa: prev.changeReason || cur.changeReason || null,
        changedAt,
      });
    } catch (e) { /* 1クラブ読めなくても他を止めない */ }
    if (viewChanges.length >= 4) break;
  }
  const aiViews = {
    available: viewChanges.length > 0,
    items: viewChanges,
    reasonJa: viewChanges.length ? null
      : "この72時間で、AIのクラブ評価が変わったものはありません(見解が変わったときにだけ記録します。毎日の学習が2回以上完了している必要があります)。",
    methodJa: "AI自身がその日の実測値をもとに書いた「このクラブをどう見ているか」の文章です。変わったときだけ、前の文章と並べて出しています。",
  };

  /* ---- ⑥ 予測モデルの重み ---- */
  const growth = await upstashGetJSON("learn:growthlog:latest").catch(() => null);
  const model = {
    lastLearnedDate: growth && growth.date ? growth.date : null,
    weightsUpdated: growth ? (growth.weightsUpdatedV2 === true || growth.weightsUpdated === true) : null,
    reasonJa: !growth ? "学習の記録がまだありません。"
      : (growth.weightsUpdatedV2 === true || growth.weightsUpdated === true)
        ? "検証で改善が確認できたため、予測の重みを更新しました。"
        : "検証で改善が確認できなかったため、重みは更新していません(悪化させないための仕組みです)。",
  };

  /* ---- ⑥ 学習そのものが動いているか ---- */
  const progress = await upstashGetJSON("learn:progress").catch(() => null);
  const learningRun = {
    lastDate: growth && growth.date ? growth.date : null,
    isTodayDone: !!(growth && growth.date === todayKey),
    lastStage: progress ? progress.stage : null,
    lastStageAt: progress ? progress.at : null,
    finished: progress ? progress.finished === true : null,
    reasonJa: !growth ? "毎日の学習がまだ一度も完了していません。"
      : growth.date === todayKey ? "本日の学習は完了しています。"
        : `最後に完了した学習は ${growth.date} 分です。${progress && !progress.finished ? `本日の学習は「${progress.stage}」の段階で止まっています。` : "本日分はまだ完了していません。"}`,
  };

  /* ---- 総合判定: 利用者から見て「昨日と変わったか」 ---- */
  const evidence = [];
  if (predictions.resolvedCount > 0) {
    evidence.push(`試合の答え合わせが${predictions.resolvedCount}件進みました(的中${predictions.hitCount}件)`);
  }
  if (playerIndexDiff.delta !== null && playerIndexDiff.delta > 0) {
    evidence.push(`検索できる選手が${playerIndexDiff.delta}人増えました`);
  }
  if (playerForm.up.length || playerForm.down.length) {
    evidence.push(`平均評価が動いた選手を${playerForm.measuredCount}人検知しました`);
  }
  if (clubChanges.items.length) {
    evidence.push(`移籍・調子の変化を${clubChanges.items.length}件検知しました`);
  }
  if (viewChanges.length) {
    evidence.push(`AIのクラブ評価が${viewChanges.length}件変わりました`);
  }
  const verdictJa = evidence.length
    ? `昨日から次の変化がありました: ${evidence.join("、")}。`
    : "昨日と比べて、利用者から見える変化はまだ検知できていません。" +
      (learningRun.isTodayDone ? "" : "毎日の学習が本日まだ完了していないことが原因の可能性があります。");

  const body = {
    ok: true, available: true,
    date: todayKey, comparedWith: yesterday ? yKey : null,
    firstDayJa: yesterday ? null
      : "昨日のスナップショットがまだ無いため、今回は「今日の状態」だけを表示しています。明日から本当の差分が出ます。",
    snapshotCreatedNow: freshlyCreated && !snapshotIncomplete,
    // v97: 読めなかった値を含むスナップショットは保存していない(翌日の差分を嘘にしないため)
    snapshotIncomplete,
    snapshotIncompleteReasonJa: snapshotIncomplete ? (today.incompleteReasonJa || null) : null,
    verdictJa: snapshotIncomplete ? `${verdictJa}(※今日の状態の一部を読み出せなかったため、数字は不完全です)` : verdictJa,
    evidenceCount: evidence.length,
    predictions, playerIndex: playerIndexDiff, playerForm, clubChanges, aiViews, model, learningRun,
    honestyJa: "ここに出しているのは、すべて実測値の差分です。件数だけの指標(Knowledge件数・Memory件数など)は、利用者が確かめられないためこの欄には出していません。",
    generatedAt: new Date().toISOString(),
  };
  cacheSet("daily:diff", body, snapshotIncomplete ? 60 * 1000 : 5 * 60 * 1000);
  return { status: 200, body };
}

async function handleAccuracyStats() {
  if (!UPSTASH_ENABLED) {
    // 2026年8月・全機能監査の指摘: 0を返すだけで**理由が付いていなかった**。
    // 「まだ0件」と「保存先が無いので永久に0」を利用者が区別できない。
    return {
      status: 200,
      body: {
        configured: false, total: 0, resolved: 0, correct: 0, accuracyPct: null,
        since: null, pending: null, lastResolvedAt: null, recent: [],
        reasonJa: "予測の記録先(Upstash Redis)が設定されていないため、AI予測の実績を記録・集計できません。Renderの環境変数 UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN を設定すると記録が始まります。",
      },
    };
  }
  try {
    const [totalRaw, resolvedRaw, correctRaw, since, recentRaw, pendingRaw] = await Promise.all([
      upstashCmd(["GET", "pred:total"]),
      upstashCmd(["GET", "pred:resolved"]),
      upstashCmd(["GET", "pred:correct"]),
      upstashCmd(["GET", "pred:since"]),
      upstashCmd(["LRANGE", "pred:recent", "-10", "-1"]),
      // 2026年8月の調査で追加: 「正答率が何日も動かない」ときに、
      // 答え合わせ待ちの行列が伸び続けているのかどうかを外から確認できるようにする。
      upstashCmd(["LLEN", "pred:pending"]).catch(() => null),
    ]);
    // ---- 2026年8月・「正答率が何日も動かない」への回答責任 ----
    //   これまで、外から見て分かるのは「保留15件」だけだった。
    //   ・自動照合(6時間ごとのcron)がそもそも走っているのか
    //   ・保留の試合はまだ終わっていないのか、終わったのに照合できないのか
    //   が誰にも分からず、「正常です」としか答えられない状態だった。
    //   実行の記録と、保留リストの中身の内訳を返す。
    const lastRun = await upstashGetJSON("pred:autocollect:lastrun").catch(() => null);
    let pendingDetail = null;
    try {
      const ids = (await upstashCmd(["LRANGE", "pred:pending", "0", "40"])) || [];
      const now = Date.now();
      let awaitingKickoff = 0, dueForCheck = 0, unreadable = 0, oldestKickoff = null;
      // v94: 保留41件を1件ずつ読んでいた(=表示1回で約48コマンド)→ MGET 1コマンドに
      //   (失敗時は従来どおり1件ずつに落ちる。読む内容は同じ)
      const { values: pendingRecs, readMode: pendingReadMode } = await upstashMGetJSON(ids.map((idStr) => `pred:${idStr}`));
      for (const rec of pendingRecs) {
        if (!rec) { unreadable++; continue; }
        const ko = rec.kickoff ? new Date(rec.kickoff).getTime() : null;
        if (ko && (!oldestKickoff || ko < oldestKickoff)) oldestKickoff = ko;
        if (ko && (now - ko) < AUTO_COLLECT_RESOLVE_MIN_AGE_MS) awaitingKickoff++;
        else dueForCheck++;
      }
      pendingDetail = {
        sampled: ids.length,
        awaitingKickoff,     // まだ試合中・未開催(照合できなくて当然)
        dueForCheck,         // 試合は終わっているはずなのに照合されていない
        unreadable,          // 記録本体が読めない(3回で自動的に外れる)
        oldestKickoff: oldestKickoff ? new Date(oldestKickoff).toISOString() : null,
        resolveCapPerRun: AUTO_COLLECT_RESOLVE_CAP,
        readMode: pendingReadMode, // v94: "mget" | "per-key"(実測の開示)
      };
    } catch (e) { pendingDetail = { error: e.message }; }
    const total = parseInt(totalRaw, 10) || 0;
    const resolved = parseInt(resolvedRaw, 10) || 0;
    const correct = parseInt(correctRaw, 10) || 0;
    const pending = Number.isFinite(Number(pendingRaw)) ? Number(pendingRaw) : null;
    const accuracyPct = resolved > 0 ? Math.round((correct / resolved) * 1000) / 10 : null;
    const recent = (recentRaw || [])
      .map((s) => { try { return JSON.parse(s); } catch (e) { return null; } })
      .filter(Boolean)
      .reverse();
    const lastResolvedAt = recent.length ? (recent[0].resolvedAt || null) : null;
    // 「なぜ数字が動かないのか」を、推測ではなく実測から言い切る
    // 時計のずれや未来日時で「-2時間前」のような表示にならないよう0で止める
    const hoursSince = (iso) => {
      if (!iso) return null;
      const t = new Date(iso).getTime();
      if (!Number.isFinite(t)) return null;
      return Math.max(0, Math.round((Date.now() - t) / 3600000));
    };
    const sinceLastRunH = lastRun ? hoursSince(lastRun.at) : null;
    let stalledReasonJa = null;
    if (!lastRun) {
      stalledReasonJa = "自動照合が一度も実行を記録していません。サイトを開くと1時間ごとに自動で走る仕組みですが、それも記録が無い状態です(保存先への接続をご確認ください)。";
    } else if (sinceLastRunH !== null && sinceLastRunH >= 3) {
      stalledReasonJa = `自動照合の最後の実行が${sinceLastRunH}時間前です(サイトを開くと1時間ごとに自動で走ります)。しばらく誰もサイトを開いていないか、定期実行が止まっている可能性があります。`;
    } else if (pendingDetail && pendingDetail.dueForCheck === 0 && pending > 0) {
      stalledReasonJa = "答え合わせ待ちの試合はすべて『まだ終わっていない』状態です。試合が終われば自動的に正答率へ反映されます(異常ではありません)。";
    } else if (pendingDetail && pendingDetail.dueForCheck > 0 && sinceLastRunH !== null && sinceLastRunH < 3) {
      // 直前の実行で「見たのに1件も解決しなかった」場合は、その理由を状態別に出す
      const tally = (lastRun && lastRun.statusTally) || null;
      const sawNothingResolvable = lastRun && lastRun.resolved === 0 && lastRun.evicted === 0
        && tally && Object.keys(tally).length > 0;
      if (sawNothingResolvable) {
        const parts = Object.entries(tally).map(([k, v]) => `${STATUS_LABELS_JA[k] || k} ${v}件`).join(" / ");
        stalledReasonJa = `直前の自動照合で${parts}を確認しましたが、まだ結果が確定していないため答え合わせできませんでした`
          + `(日程変更などで「未開始」に戻った試合が含まれます)。変更後の日程を記録に反映したので、次回は別の試合を確認します。`;
      } else {
        stalledReasonJa = `終了しているはずの試合が${pendingDetail.dueForCheck}件、答え合わせ待ちのまま残っています。1回の実行で照合できるのは${AUTO_COLLECT_RESOLVE_CAP}件までのため、順次消化されます。`;
      }
    }
    return {
      status: 200,
      body: {
        configured: true, total, resolved, correct, accuracyPct, since: since || null,
        pending, lastResolvedAt, recent,
        lastAutoCollect: lastRun || null,
        statusLabelsJa: STATUS_LABELS_JA,
        hoursSinceLastAutoCollect: sinceLastRunH,
        hoursSinceLastResolved: hoursSince(lastResolvedAt),
        pendingDetail,
        stalledReasonJa,
        noteJa: "この正答率は API-Football が提供する予測の的中率です(自社モデルの実力ではありません)。自社モデルの検証結果は「AIの反省」をご覧ください。", // v104.4: 画面に「学習ダッシュボード」という名前の場所は無かった(実際の見出しは「AIの反省」)
      },
    };
  } catch (e) {
    return { status: 200, body: { configured: true, error: e.message, reasonJa: `予測実績の読み出しに失敗しました(${e.message})。0件という意味ではなく、集計できなかったという意味です。`, store: storeStatusSnapshot(), total: 0, resolved: 0, correct: 0, accuracyPct: null, since: null, pending: null, lastResolvedAt: null, recent: [] } };
  }
}
// ---- v94: 実績表示のキャッシュ ----
//   /api/accuracy-stats はホーム画面を開くたびに呼ばれ、キャッシュ無しで毎回 約48コマンド
//   (v94で約8コマンドに削減)を保存先へ送っていた。答え合わせは1時間ごとの自動照合で
//   しか進まないため、10分キャッシュしても表示の鮮度は変わらない。
//   読み出しに失敗した結果は60秒だけキャッシュする(壊れている間に連打されても
//   保存先へ失敗を積み上げない・復旧は1分以内に画面へ反映される)。
const ACCURACY_STATS_CACHE_MS = Number(process.env.ACCURACY_STATS_CACHE_MS) || 10 * 60 * 1000;
const ACCURACY_STATS_FAIL_CACHE_MS = Number(process.env.ACCURACY_STATS_FAIL_CACHE_MS) || 60 * 1000;
async function handleAccuracyStatsCached() {
  const hit = cacheGet("accuracy-stats");
  if (hit) return { status: 200, body: { ...hit, cached: true } };
  const r = await handleAccuracyStats();
  if (r && r.status === 200 && r.body) {
    const failed = !!r.body.error;
    cacheSet("accuracy-stats", { ...r.body, cachedAt: new Date().toISOString(), cacheTtlSec: Math.round((failed ? ACCURACY_STATS_FAIL_CACHE_MS : ACCURACY_STATS_CACHE_MS) / 1000) },
      failed ? ACCURACY_STATS_FAIL_CACHE_MS : ACCURACY_STATS_CACHE_MS);
  }
  return r;
}

// ============================================================================
// v95(2026年9月28日)・利用者の指示「どこから何人・どれだけ残ったかを数える機能」
// ----------------------------------------------------------------------------
// 設計(方針⑥「質問した瞬間に重い処理をしない」・10万人スケール・保存先のコマンド節約):
//   ・画面(index.html)が、開いたとき(land)と「残った」と分かったとき(engage=45秒以上いた、
//     または何か操作した)に、小さな JSON を POST /api/visit へ送る(ビーコン)。
//   ・「どこから」は URL の ?from=x / ?from=youtube のような印(無ければ referrer のドメインから
//     推定、それも無ければ direct)。「新規/再訪」は端末側の localStorage に「初回の日と経路」を
//     持たせ、端末が自分で申告する(サーバーは訪問者ごとの記録を**一切持たない**=匿名・集計のみ)。
//   ・サーバーはプロセス内のカウンター(日 × 経路 × 種類)を増やすだけ(O(1))。1時間に1回、
//     増えたぶんだけを HINCRBY でまとめて保存先に足す(0の項目は送らない・保存先が止まって
//     いれば送らず持ち越す)。再起動で失うのは最大1時間ぶん(正直に開示)。
//   ・「どれだけ残ったか」= 到着日(コホート)ごとの「翌日以降にまた来た人」。端末は
//     初回の日と経路を毎回添えるので、サーバーは c:<初回日>|<初回経路> を今日の分として数える。
//     同じ端末が1日に何度来ても1回(端末側で「今日はもう送った」を持つ)。
//   ・限界(でっち上げない): localStorage を消した/別の端末 = 新規に数える。JS が動かない
//     訪問者・ボットは数えない。時刻は日本時間の日付で切る(端末側も同じ計算)。
// ============================================================================
const TRAFFIC_SOURCE_RE = /^[a-z0-9_-]{1,24}$/;
const TRAFFIC_MAX_SOURCES_PER_DAY = 40;      // 経路名の種類が増えすぎないよう、超えたら "other"
const TRAFFIC_COHORT_MAX_AGE_DAYS = 60;      // 初回がこれより古い再訪は "older" にまとめる
// 増分を保存先へ足す間隔。Render無料枠はアクセスが15分無いとプロセスが止まる(=メモリの増分が消える)ため、
// 1時間ではなく60秒にする。1回の積み上げは「増えた項目数」ぶんのコマンド(小さいサイトなら2〜6件)。
// 最後のビーコンのあと誰も来なくても、タイマーで60秒後に必ず1回積み上げる(取りこぼしを最小にする)。
const TRAFFIC_FLUSH_MS = Number(process.env.TRAFFIC_FLUSH_MS) || 60 * 1000;
const TRAFFIC_KEEP_DAYS = Number(process.env.TRAFFIC_KEEP_DAYS) || 100;
const TRAFFIC_MAX_BODY_BYTES = 2048;
const TRAFFIC_PENDING_MAX_DAYS = 3;
// v96: ビーコン専用の1分枠(IP別)。画面1回で land+engage の2件なので、12件/分で十分かつ乱射は防げる
const TRAFFIC_BEACON_PER_MINUTE = Number(process.env.TRAFFIC_BEACON_PER_MINUTE) || 12;
const traffic = {
  pending: new Map(),        // dayKey -> Map<field, delta>(まだ保存先に足していない増分)
  knownDayKeys: new Set(),   // EXPIRE を付け終えた日キー
  lastFlushAt: Date.now(), flushInFlight: false, flushFailures: 0, flushedCommands: 0,
  flushTimer: null,          // 最後のビーコンから TRAFFIC_FLUSH_MS 後に1回積み上げるタイマー
  accepted: 0, rejected: 0, lastAcceptedAt: null,
  // v96: 「届いたか」を切り分けるための受信側の内訳(本番で受信0の原因を特定するため)
  http: { received: 0, rateLimited: 0, methodNotAllowed: 0, tooLarge: 0, badBody: 0, lastReceivedAt: null },
};
function scheduleTrafficFlush() {
  if (traffic.flushTimer) return;
  traffic.flushTimer = setTimeout(() => {
    traffic.flushTimer = null;
    runInBackgroundCtx(() => maybeFlushTraffic(false).catch(() => {}));
  }, TRAFFIC_FLUSH_MS + 50);
  if (typeof traffic.flushTimer.unref === "function") traffic.flushTimer.unref(); // プロセス終了を妨げない
}
const TRAFFIC_KEY = (day) => `growth:traffic:${day}`;
function trafficNormalizeSource(v) {
  const s = String(v == null ? "" : v).trim().toLowerCase();
  if (!s) return "direct";
  return TRAFFIC_SOURCE_RE.test(s) ? s : "other";
}
function trafficDayMap(day) {
  let m = traffic.pending.get(day);
  if (!m) {
    m = new Map();
    traffic.pending.set(day, m);
    // 古い日の増分は最大3日ぶんまで(保存先が長く止まっているときにメモリを食い続けない。捨てた事実は flushFailures に残る)
    while (traffic.pending.size > TRAFFIC_PENDING_MAX_DAYS) {
      const oldest = [...traffic.pending.keys()].sort()[0];
      traffic.pending.delete(oldest);
      traffic.flushFailures++;
    }
  }
  return m;
}
function trafficBump(day, field, n) {
  const m = trafficDayMap(day);
  m.set(field, (m.get(field) || 0) + (n || 1));
}
function trafficSourcesInDay(m) {
  const set = new Set();
  for (const f of m.keys()) { const mm = /^[lnre]:(.+)$/.exec(f); if (mm) set.add(mm[1]); }
  return set;
}
/** ビーコン1件を集計に加える。戻り値は {ok, reason}。訪問者の情報は何も保存しない。 */
function recordVisit(body) {
  if (!body || typeof body !== "object") return { ok: false, reason: "invalid_body" };
  const type = body.type === "land" ? "land" : body.type === "engage" ? "engage" : null;
  if (!type) return { ok: false, reason: "invalid_type" };
  const day = appDateKey();
  const m = trafficDayMap(day);
  let src = trafficNormalizeSource(body.from);
  if (!trafficSourcesInDay(m).has(src) && trafficSourcesInDay(m).size >= TRAFFIC_MAX_SOURCES_PER_DAY) src = "other";
  if (type === "engage") { trafficBump(day, `e:${src}`); traffic.accepted++; traffic.lastAcceptedAt = new Date().toISOString(); return { ok: true, src, type }; }
  trafficBump(day, `l:${src}`);
  if (body.isNew === true) {
    trafficBump(day, `n:${src}`);
  } else if (body.returning === true) {
    trafficBump(day, `r:${src}`);
    // コホート(到着日 × 初回経路)への再訪。初回日が読めない/未来/今日なら数えない(でっち上げない)
    const firstDay = String(body.firstDay || "");
    if (/^\d{4}-\d{2}-\d{2}$/.test(firstDay) && firstDay < day) {
      const ageDays = Math.round((new Date(`${day}T00:00:00Z`).getTime() - new Date(`${firstDay}T00:00:00Z`).getTime()) / 86400000);
      const cohortDay = Number.isFinite(ageDays) && ageDays <= TRAFFIC_COHORT_MAX_AGE_DAYS ? firstDay : "older";
      const firstSrc = trafficNormalizeSource(body.firstFrom);
      trafficBump(day, `c:${cohortDay}|${firstSrc}`);
    }
  }
  traffic.accepted++;
  traffic.lastAcceptedAt = new Date().toISOString();
  return { ok: true, src, type };
}
/** 1時間に1回、増えたぶんだけを保存先へ足す(HINCRBY・まとめ送り)。失敗したぶんは持ち越す。 */
async function maybeFlushTraffic(force) {
  if (!UPSTASH_ENABLED || traffic.flushInFlight) return { sent: 0, skipped: "disabled_or_inflight" };
  const now = Date.now();
  if (!force && now - traffic.lastFlushAt < TRAFFIC_FLUSH_MS) return { sent: 0, skipped: "interval" };
  if (storeIsDown()) return { sent: 0, skipped: "store_down" };
  const cmds = []; const meta = [];
  for (const [day, m] of traffic.pending) {
    for (const [field, delta] of m) {
      if (!delta) continue;
      cmds.push(["HINCRBY", TRAFFIC_KEY(day), field, String(delta)]);
      meta.push({ day, field, delta });
    }
    if (!traffic.knownDayKeys.has(day) && m.size) { cmds.push(["EXPIRE", TRAFFIC_KEY(day), String(TRAFFIC_KEEP_DAYS * 86400)]); meta.push({ day, expire: true }); }
  }
  traffic.lastFlushAt = now;
  if (!cmds.length) return { sent: 0, skipped: "nothing" };
  traffic.flushInFlight = true;
  try {
    const results = await upstashCmdBatch(cmds); // 失敗した要素は null で返る(1件ずつの経路でも同じ)
    let sent = 0;
    results.forEach((r, i) => {
      const mt = meta[i];
      if (mt.expire) { if (r !== null && r !== undefined) traffic.knownDayKeys.add(mt.day); return; }
      if (r === null || r === undefined) return; // 失敗 → 増分を残す(次回に持ち越し)
      const m = traffic.pending.get(mt.day);
      if (m) { const left = (m.get(mt.field) || 0) - mt.delta; if (left > 0) m.set(mt.field, left); else m.delete(mt.field); }
      sent++;
    });
    traffic.flushedCommands += sent;
    if (sent < meta.filter((x) => !x.expire).length) traffic.flushFailures++;
    for (const [day, m] of traffic.pending) if (!m.size) traffic.pending.delete(day);
    // 保存先へ足したので、レポート用の「保存先の値」キャッシュは捨てる(足した直後に数字が減って見えないように)
    if (sent) for (const k of [...cache.keys()]) if (String(k).startsWith("growth:traffic:stored:")) cache.delete(k);
    return { sent };
  } catch (e) {
    traffic.flushFailures++;
    return { sent: 0, error: String((e && e.message) || e).slice(0, 120) };
  } finally {
    traffic.flushInFlight = false;
  }
}
function trafficParseHash(flat) {
  const out = new Map();
  if (Array.isArray(flat)) {
    for (let i = 0; i + 1 < flat.length; i += 2) out.set(String(flat[i]), Number(flat[i + 1]) || 0);
  } else if (flat && typeof flat === "object") {
    for (const [k, v] of Object.entries(flat)) out.set(k, Number(v) || 0);
  }
  return out;
}
/** 直近N日の「どこから何人・どれだけ残ったか」(保存先の値 + まだ送っていない増分)。 */
// 保存先の値(HGETALL×日数)は5分キャッシュする。未保存の増分(pending)は毎回その場で足すので、
// 見えている数字は常に最新(キャッシュは保存先の往復を減らすためだけ)。
const TRAFFIC_STORED_CACHE_MS = Number(process.env.TRAFFIC_STORED_CACHE_MS) || 5 * 60 * 1000;
async function readTrafficStored(dayKeys) {
  const ck = `growth:traffic:stored:${dayKeys[0]}:${dayKeys.length}`;
  const hit = cacheGet(ck);
  if (hit) return hit;
  const stored = new Map(); let readMode = "none"; let readFailures = 0;
  if (UPSTASH_ENABLED && !storeIsDown()) {
    try {
      const results = await upstashCmdBatch(dayKeys.map((d) => ["HGETALL", TRAFFIC_KEY(d)]));
      results.forEach((r, i) => { if (r === null || r === undefined) readFailures++; stored.set(dayKeys[i], trafficParseHash(r)); });
      readMode = "store";
    } catch (e) { readFailures = dayKeys.length; readMode = "store"; }
  } else if (UPSTASH_ENABLED) { readFailures = dayKeys.length; readMode = "store_down"; }
  const out = { stored, readMode, readFailures, readAt: new Date().toISOString() };
  // 読めなかった日があるときは短く(60秒)、全部読めたら5分
  if (readMode === "store") cacheSet(ck, out, readFailures ? 60 * 1000 : TRAFFIC_STORED_CACHE_MS);
  return out;
}
async function buildTrafficReport(days) {
  const n = Math.max(1, Math.min(60, Number(days) || 14));
  const today = appDateKey();
  const base = new Date(`${today}T00:00:00Z`).getTime();
  const dayKeys = []; for (let i = 0; i < n; i++) dayKeys.push(new Date(base - i * 86400000).toISOString().slice(0, 10));
  const { stored, readMode, readFailures, readAt } = await readTrafficStored(dayKeys);
  // 保存先の値に、まだ送っていない増分を足す(送った分は保存先に入っているので二重にならない)
  const perDay = new Map();
  for (const d of dayKeys) {
    const m = new Map(stored.get(d) || []);
    const pend = traffic.pending.get(d);
    if (pend) for (const [f, v] of pend) m.set(f, (m.get(f) || 0) + v);
    perDay.set(d, m);
  }
  const sourceTotals = new Map();
  const daysOut = [];
  for (const d of dayKeys) {
    const m = perDay.get(d);
    const bySource = {};
    for (const [f, v] of m) {
      const mm = /^([lnre]):(.+)$/.exec(f); if (!mm) continue;
      const src = mm[2];
      const row = bySource[src] || (bySource[src] = { landings: 0, newVisitors: 0, returning: 0, engaged: 0 });
      const tot = sourceTotals.get(src) || { landings: 0, newVisitors: 0, returning: 0, engaged: 0 };
      const key = mm[1] === "l" ? "landings" : mm[1] === "n" ? "newVisitors" : mm[1] === "r" ? "returning" : "engaged";
      row[key] += v; tot[key] += v; sourceTotals.set(src, tot);
    }
    daysOut.push({ date: d, sources: bySource, landings: Object.values(bySource).reduce((a, r) => a + r.landings, 0) });
  }
  // 定着(コホート): 到着日Dの新規(経路S)のうち、D+1 / D+3 / D+7 に来た人と、7日以内の再訪の延べ人日
  const retention = [];
  for (const d of dayKeys) {
    if (d === today) continue;
    const mD = perDay.get(d);
    const sizes = {};
    for (const [f, v] of mD) { const mm = /^n:(.+)$/.exec(f); if (mm) sizes[mm[1]] = v; }
    const dMs = new Date(`${d}T00:00:00Z`).getTime();
    const dayPlus = (k) => new Date(dMs + k * 86400000).toISOString().slice(0, 10);
    const returnsOn = (k, src) => { const m = perDay.get(dayPlus(k)); return m ? (m.get(`c:${d}|${src}`) || 0) : null; };
    const rows = [];
    for (const [src, size] of Object.entries(sizes)) {
      const d1 = returnsOn(1, src), d3 = returnsOn(3, src), d7 = returnsOn(7, src);
      let within7 = 0, within7Known = false;
      for (let k = 1; k <= 7; k++) { const v = returnsOn(k, src); if (v !== null) { within7 += v; within7Known = true; } }
      const pct = (x) => (x === null || !size) ? null : Math.round((x / size) * 1000) / 10;
      rows.push({ source: src, size, d1, d1Pct: pct(d1), d3, d3Pct: pct(d3), d7, d7Pct: pct(d7), returnVisitDays7: within7Known ? within7 : null });
    }
    if (rows.length) retention.push({ cohortDate: d, rows });
  }
  const sources = [...sourceTotals.entries()].map(([source, t]) => ({
    source, ...t,
    engagedPct: t.landings ? Math.round((t.engaged / t.landings) * 1000) / 10 : null,
  })).sort((a, b) => b.landings - a.landings);
  const total = sources.reduce((a, s) => ({ landings: a.landings + s.landings, newVisitors: a.newVisitors + s.newVisitors, returning: a.returning + s.returning, engaged: a.engaged + s.engaged }), { landings: 0, newVisitors: 0, returning: 0, engaged: 0 });
  const summaryJa = [];
  summaryJa.push(`直近${n}日(〜${today}・日本時間): 到着${total.landings}回 / 新規${total.newVisitors}人 / 再訪${total.returning}回 / 残った(45秒以上か操作あり)${total.engaged}回${total.landings ? `(${Math.round((total.engaged / total.landings) * 1000) / 10}%)` : ""}`);
  for (const s of sources.slice(0, 12)) {
    summaryJa.push(`${s.source}: 到着${s.landings} / 新規${s.newVisitors} / 再訪${s.returning} / 残った${s.engaged}${s.engagedPct !== null ? `(${s.engagedPct}%)` : ""}`);
  }
  if (!sources.length) summaryJa.push("まだ計測データがありません(この機能を入れた後に開かれた画面から数え始めます)。");
  return {
    ok: true, generatedAt: new Date().toISOString(), days: n, today,
    readMode, readFailures, storedReadAt: readAt,
    total, sources, byDay: daysOut, retention,
    pendingUnflushed: [...traffic.pending.values()].reduce((a, m) => a + [...m.values()].reduce((x, y) => x + y, 0), 0),
    counters: {
      accepted: traffic.accepted, rejected: traffic.rejected, lastAcceptedAt: traffic.lastAcceptedAt,
      flushedCommands: traffic.flushedCommands, flushFailures: traffic.flushFailures, lastFlushAt: traffic.lastFlushAt ? new Date(traffic.lastFlushAt).toISOString() : null,
      // v96: 受信側の内訳(このプロセスが起動してから)。received が0なら「ブラウザから届いていない」、
      //   received>0 で accepted が0なら「届いたが弾かれた/拒否した」と切り分けられる。
      http: { ...traffic.http },
      noteJa: "counters はいま動いているサーバープロセスが起動してからの件数です(再起動で0に戻ります)。",
    },
    summaryJa,
    definitionsJa: {
      landings: "到着: 画面が開かれた回数(同じ人が2回開けば2)",
      newVisitors: "新規: その端末で初めて開いた(localStorage に記録が無かった)",
      returning: "再訪: 初回とは別の日にもう一度来た(1日に何度来ても1と数える)",
      engaged: "残った: 45秒以上画面にいた、または何かを操作した(1回の到着につき最大1)",
      retention: "定着: 到着日(コホート)ごとの新規人数に対して、1日後・3日後・7日後に来た人数と割合。returnVisitDays7 は7日以内の再訪の延べ人日",
      source: "経路: URL の ?from=〜(英数字・_・- で24文字まで)。無ければ参照元ドメインから推定(x / youtube / tiktok / instagram / note / reddit / discord / search / referral)。何も無ければ direct",
    },
    limitsJa: [
      "端末側の localStorage を消した/別の端末から来た場合は新規として数えます。",
      "JavaScript が動かない訪問者・ボットは数えません(ビーコンを送らないため)。",
      "サーバー再起動の直前1時間ぶんの増分は失われることがあります(pendingUnflushed が未保存の件数)。",
      "保存先(Upstash)が止まっている間は保存できず、復旧後にまとめて足します。",
    ],
  };
}
// 管理用の一覧ページ(データは /api/growth/traffic から取る。公開設定は同じ)
function growthPageHtml() {
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>どこから何人・どれだけ残ったか</title>
<style>
body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;margin:16px;color:#1b2430;background:#f6f7f9}
h1{font-size:1.15rem;margin:0 0 8px}h2{font-size:1rem;margin:18px 0 6px}
table{border-collapse:collapse;width:100%;background:#fff;font-size:.9rem}th,td{border:1px solid #dfe3e8;padding:6px 8px;text-align:right}th:first-child,td:first-child{text-align:left}
th{background:#eef1f5}.note{color:#5a6472;font-size:.85rem}.warn{color:#b3541e}.ok{color:#1e8449}
input{padding:6px 8px;font-size:.95rem;width:min(100%,360px)}button{padding:6px 12px;font-size:.95rem}
</style></head><body>
<h1>📈 どこから何人・どれだけ残ったか</h1>
<div class="note">日本時間の日付で集計。「残った」= 45秒以上いた、または何か操作した。数字は保存先の値+まだ保存していない増分(いま見えている値が最新)。</div>
<div id="keyBox" style="display:none;margin:10px 0"><span class="note">このページは鍵で保護されています。Render の環境変数 AUTO_COLLECT_SECRET の値を入れてください(この端末に保存します)。</span><br><input id="keyInput" type="password" placeholder="AUTO_COLLECT_SECRET"> <button id="keyBtn" type="button">表示する</button></div>
<div style="margin:10px 0"><label>期間: <select id="days"><option value="7">7日</option><option value="14" selected>14日</option><option value="30">30日</option><option value="60">60日</option></select></label> <button id="reload" type="button">更新</button> <span id="status" class="note"></span></div>
<h2>経路ごとの合計</h2><div id="sources"></div>
<h2>日ごとの到着</h2><div id="byDay"></div>
<h2>定着(到着日ごと)</h2><div class="note">size=その日の新規人数。d1/d3/d7=1日後/3日後/7日後にまた来た人数(割合)。— は「その日がまだ来ていない」。</div><div id="retention"></div>
<h2>届いているかの確認(v96)</h2>
<div id="diag" class="note"></div>
<h2>この計測の限界</h2><ul id="limits" class="note"></ul>
<script>
(function(){
  var esc=function(s){return String(s==null?"":s).replace(/[&<>"]/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c];});};
  var key=null; try{key=localStorage.getItem("growthViewKey");}catch(e){}
  // この端末(同じサイトなので localStorage を共有)が最後に送ったビーコンの結果と、初回の記録
  function renderDiag(d){
    var att=null, last=null; try{att=JSON.parse(localStorage.getItem("visitAttribution")||"null"); last=JSON.parse(localStorage.getItem("visitBeaconLast")||"null");}catch(e){}
    var h=d&&d.counters&&d.counters.http? d.counters.http : null;
    var lines=[];
    if(h){ lines.push("サーバー側(いまのプロセス起動以降): 受信 "+h.received+" / 受理 "+(d.counters.accepted||0)+" / 専用枠で制限 "+h.rateLimited+" / 本文不正 "+h.badBody+" / 大きすぎ "+h.tooLarge+" / POST以外 "+h.methodNotAllowed+(h.lastReceivedAt?" / 最後の受信 "+new Date(h.lastReceivedAt).toLocaleString("ja-JP"):"")); }
    // v104.1: 送信結果を、記号ではなく意味の分かる言葉で出す(画面側は fetch を先に使い、サーバーの応答をそのまま記録する)
    var RES={ok:"届きました",http_error:"サーバーが受け取りを断りました",queued:"送信待ちに入れました(届いたかどうかは、上の「受信」の数で確かめます)",failed:"送れませんでした(広告ブロックや通信の制限で止められた可能性があります)",failed_then_queued:"1回目は送れず、別の方法で送り直しました(届いたかどうかは、上の「受信」の数で確かめます)",exception:"送る準備の途中で失敗しました"};
    var TYP={land:"開いた",engage:"残った"};
    lines.push(last? ("この端末の最後の送信: 「"+esc(TYP[last.type]||last.type||"?")+"」の知らせ → <b class='"+(last.result==="ok"?"ok":(last.result==="queued"?"":"warn"))+"'>"+esc(RES[last.result]||last.result||"?")+"</b>"+(last.status?" (HTTP "+esc(last.status)+")":"")+(last.error?" [理由: "+esc(last.error)+"]":"")+" / 方法: "+esc(last.via||"")+" / "+new Date(last.at).toLocaleString("ja-JP")) : "この端末からの送信記録はまだありません(トップページを新しく開くと記録されます)。");
    lines.push(att? ("この端末の初回: "+esc(att.first)+" 経路 "+esc(att.from)+" / 来訪 "+(att.visits||0)+"回 / 最後に来た日 "+esc(att.lastDay||"-")) : "この端末の初回記録はまだありません。");
    document.getElementById("diag").innerHTML=lines.map(function(x){return "<div>"+x+"</div>";}).join("");
  }
  function load(){
    var days=document.getElementById("days").value; var st=document.getElementById("status"); st.textContent="読み込み中…";
    var url="/api/growth/traffic?days="+encodeURIComponent(days)+(key?"&key="+encodeURIComponent(key):"");
    fetch(url,{cache:"no-store"}).then(function(r){ if(r.status===403){document.getElementById("keyBox").style.display="block"; st.textContent="鍵が必要です。"; return null;} return r.json(); }).then(function(d){
      if(!d) return; if(!d.ok){st.textContent="取得できませんでした"; return;}
      st.textContent="更新: "+new Date(d.generatedAt).toLocaleString("ja-JP")+(d.readMode==="store_down"?"(保存先が停止中: いま動いているサーバーの増分だけ表示)":"")+(d.pendingUnflushed?"(未保存の増分 "+d.pendingUnflushed+"件を含む)":"");
      var t='<table><tr><th>経路</th><th>到着</th><th>新規</th><th>再訪</th><th>残った</th><th>残った%</th></tr>';
      t+='<tr><td><b>合計</b></td><td><b>'+d.total.landings+'</b></td><td><b>'+d.total.newVisitors+'</b></td><td><b>'+d.total.returning+'</b></td><td><b>'+d.total.engaged+'</b></td><td><b>'+(d.total.landings?Math.round(d.total.engaged/d.total.landings*1000)/10+"%":"—")+'</b></td></tr>';
      d.sources.forEach(function(s){t+='<tr><td>'+esc(s.source)+'</td><td>'+s.landings+'</td><td>'+s.newVisitors+'</td><td>'+s.returning+'</td><td>'+s.engaged+'</td><td>'+(s.engagedPct===null?"—":s.engagedPct+"%")+'</td></tr>';});
      t+='</table>'; if(!d.sources.length) t='<div class="note">まだ計測データがありません。</div>'; document.getElementById("sources").innerHTML=t;
      var b='<table><tr><th>日付</th><th>到着</th><th>内訳(経路: 到着/新規/残った)</th></tr>';
      d.byDay.forEach(function(x){ var parts=Object.keys(x.sources).sort(function(a,c){return x.sources[c].landings-x.sources[a].landings;}).map(function(k){var r=x.sources[k];return esc(k)+": "+r.landings+"/"+r.newVisitors+"/"+r.engaged;}); b+='<tr><td>'+esc(x.date)+'</td><td>'+x.landings+'</td><td style="text-align:left">'+(parts.join(" ・ ")||"—")+'</td></tr>'; });
      b+='</table>'; document.getElementById("byDay").innerHTML=b;
      var r='<table><tr><th>到着日</th><th>経路</th><th>size</th><th>d1</th><th>d3</th><th>d7</th><th>7日以内の再訪(延べ)</th></tr>';
      var any=false; d.retention.forEach(function(c){ c.rows.forEach(function(row){ any=true; var f=function(v,p){return v===null?"—":v+(p===null?"":" ("+p+"%)");}; r+='<tr><td>'+esc(c.cohortDate)+'</td><td>'+esc(row.source)+'</td><td>'+row.size+'</td><td>'+f(row.d1,row.d1Pct)+'</td><td>'+f(row.d3,row.d3Pct)+'</td><td>'+f(row.d7,row.d7Pct)+'</td><td>'+(row.returnVisitDays7===null?"—":row.returnVisitDays7)+'</td></tr>'; }); });
      r+='</table>'; if(!any) r='<div class="note">まだ定着を測れる到着日がありません(新規が来た翌日から表示されます)。</div>'; document.getElementById("retention").innerHTML=r;
      document.getElementById("limits").innerHTML=(d.limitsJa||[]).map(function(x){return "<li>"+esc(x)+"</li>";}).join("");
      renderDiag(d);
    }).catch(function(){ document.getElementById("status").textContent="取得できませんでした(サーバー起動待ちの可能性)。"; renderDiag(null); });
  }
  document.getElementById("reload").addEventListener("click",load);
  document.getElementById("days").addEventListener("change",load);
  document.getElementById("keyBtn").addEventListener("click",function(){ key=document.getElementById("keyInput").value.trim(); try{localStorage.setItem("growthViewKey",key);}catch(e){} document.getElementById("keyBox").style.display="none"; load(); });
  load();
})();
</script></body></html>`;
}

// Leagues/competitions to hide from "today's real fixtures" even though
// API-Football includes them in an unrestricted /fixtures?date=... response —
// youth, reserve, and women's competitions clutter a fan-facing app whose
// registered players are all senior men's footballers.
// 2026年8月・「TOP100の試合が漏れていないか」調査で発見した誤検出の修正:
//   `ii` を単独の語として除外していたため、"Liga II"(ルーマニア2部)、
//   "II liga"(ポーランド3部)、"Prva II HNL" など**トップリーグ直下の
//   実在リーグが丸ごと消えていた**。除外したかったのは "Arsenal II" のような
//   リザーブチーム表記なので、チーム名側で判定する(SECONDARY_SQUAD_REと同じ考え方)。
//   リーグ名の除外からは `ii` を外す。
const FIXTURE_NAME_DENYLIST = /\b(u1[5-9]|u2[0-3]|women|female|femenina|feminine|reserve|reserves|youth|academy|futsal|beach soccer)\b/i;
// チーム名の末尾が " II" / " B" のものはリザーブ(2軍)。リーグ名ではなくチーム名で判定する。
const FIXTURE_TEAM_RESERVE_RE = /(\bII\b|\bB\b)\s*$/;
// ---- v104.1(総点検): 女子・年代別の試合を「本日の実際の試合」に出さない ----
//   上の大会名の除外語には "women" "femenina" などしか無く、名前に「女子」を示す語が入らない
//   女子リーグ(本番実測 11/14: 日本の WE League 4試合・ドイツの Frauen Bundesliga 1試合)や、
//   大会名に年代が入らない年代別の試合("Friendlies" の U21 対 U23、南アフリカの "Diski Challenge" の U23 同士)が
//   一覧に出ていた。このアプリは男子のトップチームが対象なので、次のどれかに当たる試合は一覧に出さない:
//     ・大会名が女子の大会(提供元の表記で判定: FA WSL・NWSL・WE League・Frauen・Féminine・Femenil など)
//     ・どちらかのチーム名が女子チーム(末尾の " W"・"(W)"・Frauen・Femenino など)
//     ・どちらかのチーム名が年代別(U14〜U23・Sub-20・Primavera など)
//   2軍("II" "B")は男子の下部リーグに参加しているので、従来どおり「両方が2軍」の試合だけ外す。
function isWomensOrYouthFixture(f) {
  const lg = String((f && f.league && f.league.name) || "");
  const h = String((f && f.teams && f.teams.home && f.teams.home.name) || "");
  const a = String((f && f.teams && f.teams.away && f.teams.away.name) || "");
  if (clubUniverseLib.womensCompetitionName(lg)) return true;
  if (clubUniverseLib.looksWomensTeamName(h) || clubUniverseLib.looksWomensTeamName(a)) return true;
  if (clubUniverseLib.looksYouthTeamName(h) || clubUniverseLib.looksYouthTeamName(a)) return true;
  return false;
}

async function handleFixturesTodayUncached(query, opts) {
  // 第8次監査(Medium)の修正×2:
  //  (1) auto-collect(cron)から呼ばれた場合は jobCall として予算計上し、
  //      利用者用の予約枠(USER_REQUEST_RESERVE)をcronが食い潰さないようにする。
  //  (2) API-Footballの date= はUTC解釈のため、従来は「UTCでその日付」の窓
  //      (JST 9:00〜翌8:59)になっており、日本の1日と一致していなかった。
  //      timezone=Asia/Tokyo を併用して「日本時間のその日」の試合を取得する。
  const fxCallOpts = { jobCall: !!(opts && opts.jobCall) };
  // A previous version of this looped over a fixed list of 5 European top-flight
  // leagues (DEFAULT_LEAGUES). That silently returns nothing for weeks at a time
  // during Europe's summer off-season (roughly June-August), since none of those
  // 5 leagues are playing then — even though real football is happening every day
  // elsewhere (MLS, Brazil, J-League, pre-season friendlies, international
  // tournaments, etc.). API-Football's /fixtures endpoint accepts `date` on its
  // own with no league restriction required, and returns everything scheduled
  // that day worldwide — so we query it unrestricted and only apply an optional
  // narrowing filter if the caller explicitly asks for specific league IDs via
  // ?leagues=.
  // 第7次監査で発見した欠陥の修正:
  //   ?leagues= は件数の上限も数値かどうかの検査も無く、そのまま
  //   Promise.all で1つずつAPIを呼んでいた。`?leagues=1,2,...,500` という
  //   認証不要のGET1本で、500件のAPIリクエストを一度に発生させられた
  //   (無料プランの1日分の5倍)。件数を絞り、数値のみを受け付ける。
  const MAX_LEAGUES_PARAM = 12;
  const leaguesParam = String(query.get("leagues") || "")
    .split(",").map((v) => v.trim())
    .filter((v) => /^\d{1,6}$/.test(v))
    .slice(0, MAX_LEAGUES_PARAM);
  // 第7次監査で発見した時差の欠陥の修正:
  //   「📡 本日の実際の試合」がUTCの日付を使っていたため、日本時間の
  //   0時〜9時のあいだは**前日の試合**が「本日の試合」として表示されていた。
  const today = appDateKey();

  const cacheKey = `fixtures:${today}:${leaguesParam.join(",")}`;
  const cached = cacheGet(cacheKey);
  if (cached) return { status: 200, body: cached };

  try {
    let all = [];
    if (leaguesParam.length) {
      // Caller explicitly narrowed to specific league IDs — honor that (loop is
      // only needed because /fixtures takes one league ID at a time).
      const season = guessSeason();
      const results = await Promise.all(leaguesParam.map(async (leagueId) => {
        try {
          // v105: 暦年のリーグの 1〜6月は、空ならほかの年でも引く(その日の試合はどれか1つのシーズンにしか無い。それ以外のリーグは1回だけ)
          const seasonList = seasonRuleLib.seasonCandidatesForDate(leagueId, Date.parse(`${today}T12:00:00Z`), () => season);
          for (const s of seasonList) {
            const data = await callApiFootball("/fixtures", { date: today, league: leagueId, season: s, timezone: "Asia/Tokyo" }, fxCallOpts);
            if (data && Array.isArray(data.response) && data.response.length) return data.response;
          }
          return [];
        } catch (e) {
          return [];
        }
      }));
      all = results.flat();
    } else {
      // Default: no league restriction at all — get everything scheduled today.
      const data = await callApiFootball("/fixtures", { date: today, timezone: "Asia/Tokyo" }, fxCallOpts);
      all = data.response || [];
    }

    // v104.7: リーグごとの表示のための情報(学習している大会か・表示の順番・日本語名)と、追いかけている固定名簿のクラブかどうか
    const fxLeagueInfo = buildFixtureLeagueInfo(historicalBackfillLib.activeBackfillLeagues());
    const isTrackedTeamId = await loadTrackedTeamCheck();
    const clubJaOfId = clubJaNameLookup(); // v104.7: 日本語のクラブ名(検索用。照合表にあるクラブだけ)
    const mapped = all
      .filter((f) => !FIXTURE_NAME_DENYLIST.test((f.league && f.league.name) || ""))
      .filter((f) => !isWomensOrYouthFixture(f)) // v104.1(総点検): 女子・年代別(大会名に出ないものも)
      // リザーブ(2軍)チーム同士の試合はチーム名で除外する。
      // リーグ名の `ii` 除外を外した代わりの、より正確な判定。
      .filter((f) => !(f.teams && f.teams.home && f.teams.away
        && FIXTURE_TEAM_RESERVE_RE.test(String(f.teams.home.name || ""))
        && FIXTURE_TEAM_RESERVE_RE.test(String(f.teams.away.name || ""))))
      .map((f) => {
        const fxLeagueId = (f.league && Number.isFinite(Number(f.league.id))) ? Number(f.league.id) : null;
        const fxLg = fxLeagueId !== null ? (fxLeagueInfo.get(fxLeagueId) || null) : null;
        return {
        id: f.fixture.id,
        date: f.fixture.date,
        status: f.fixture.status ? f.fixture.status.short : null,
        venue: f.fixture.venue ? f.fixture.venue.name : null,
        league: f.league ? f.league.name : null,
        leagueId: fxLeagueId, // v98
        leagueLogo: leagueLogoOf(f.league), // v104.5: 大会の印(提供元の URL。無ければ null)
        country: f.league ? f.league.country : null,
        // v104.7: learned = AIが学習している大会か / leagueRank = リーグの一覧での順番(学習していなければ null)/ leagueJa = 日本語名(学習している大会だけ)
        //         tracked = どちらかが、AIが追いかけている固定名簿のクラブか(番号で確かめる。照合表が無ければ false)
        learned: !!fxLg, leagueRank: fxLg ? fxLg.rank : null, leagueJa: fxLg ? fxLg.ja : null,
        tracked: isTrackedTeamId(f.teams && f.teams.home ? f.teams.home.id : null) || isTrackedTeamId(f.teams && f.teams.away ? f.teams.away.id : null),
        // v98: teamId を添える(試合カードの知識照合・動的クラブの候補記録に使う。名前の推測をしない)
        home: { id: f.teams.home.id ?? null, name: f.teams.home.name, logo: teamLogoOf(f.teams.home), winner: f.teams.home.winner }, // v104.6: 印の URL は形を確かめて通す
        away: { id: f.teams.away.id ?? null, name: f.teams.away.name, logo: teamLogoOf(f.teams.away), winner: f.teams.away.winner },
        // v104.7: 日本語のクラブ名(照合表にあるクラブだけ。無ければ null。画面の検索が使う)。home / away の中身は変えない
        homeJa: clubJaOfId(f.teams.home.id), awayJa: clubJaOfId(f.teams.away.id),
        score: f.goals ? { home: f.goals.home, away: f.goals.away } : null,
        };
      });
    // 利用者目線ラウンドで発見した欠陥の修正:
    //   従来は「キックオフの早い順に80件」で切っていたため、世界で80試合を超える
    //   忙しい日は、日本時間の夕方〜夜の**まだ始まっていない試合が黙って消え**、
    //   「本日は終了した試合しかない」ように見えていた(表示の嘘に相当)。
    //   ライブ・これから、を必ず優先して残し、枠の残りに終了済み(新しい順)を
    //   入れる。省略した件数は正直に返す(prioritizeFixturesForDisplay参照)。
    // v104.7: 主な試合(学習している大会・追いかけているクラブの試合)は、状態によらず先に残す(上の prioritizeFixturesForDisplay)
    const prioritized = prioritizeFixturesForDisplay(mapped, FIXTURES_DISPLAY_CAP, { isPriority: (f) => f.learned === true || f.tracked === true });
    const fixtures = prioritized.fixtures;

    // 「ながら解決」: 今日の試合一覧を取得したついでに、記録済みだが未解決のまま
    // だったAI予測を解決できないか確認する。一覧に既にスコアと試合状況が含まれて
    // いるため、追加のAPIリクエストを一切消費せずに済む(無料プランの上限に優しい)。
    if (UPSTASH_ENABLED) {
      try {
        const pendingIds = await upstashCmd(["LRANGE", "pred:pending", "0", "-1"]);
        if (pendingIds && pendingIds.length) {
          const pendingSet = new Set(pendingIds.map(String));
          for (const f of fixtures) {
            if (pendingSet.has(String(f.id)) && FINISHED_STATUSES.has(f.status) && f.score) {
              await resolvePrediction(f.id, f.score.home, f.score.away);
            }
          }
        }
      } catch (e) {
        // ベストエフォート: この掃除処理が失敗しても「今日の試合」表示自体は続行する
      }
    }

    // ---- v98: 「見た試合のクラブは翌日までに取り込む」の候補記録 ----
    //   表示される試合(最大80)と、AIが予想している大会(学習している大会。v102 から数は保存済みデータセットで決まる)の全試合のチームを
    //   候補として記録する(まとめ書き1回・外部APIは呼ばない)。固定名簿のクラブは除外される。
    //   取り込み(収集)そのものは毎晩の学習が行う(方針⑥)。
    runInBackgroundCtx(async () => {
      try {
        const learnedIds = learnedComp.LEARNED_LEAGUE_IDS;
        const seenTeams = [];
        const pushTeam = (f, side) => {
          const t = f && f[side];
          if (t && Number.isFinite(Number(t.id)) && t.name) seenTeams.push({ teamId: Number(t.id), nameEn: t.name, leagueId: f.leagueId, league: f.league, country: f.country });
        };
        for (const f of fixtures) { pushTeam(f, "home"); pushTeam(f, "away"); }
        for (const f of mapped) { if (f.leagueId && learnedIds.has(f.leagueId)) { pushTeam(f, "home"); pushTeam(f, "away"); } }
        await dynamicUniverse.recordSeen(seenTeams, { source: "fixtures", learnedLeagueIds: learnedIds, isStaticTeam: (id, name) => isStaticUniverseTeam(id, name) });
      } catch (e) { /* 候補の記録はベストエフォート(表示には影響しない) */ }
    });
    const payload = {
      found: true, source: "API-Football", date: today, fetchedAt: new Date().toISOString(), fixtures,
      // 正直な開示: この日に実際に存在した試合数と、表示枠(80)の都合で省略した件数
      totalToday: prioritized.totalToday,
      omittedCount: prioritized.omittedCount,
      // 未終了(ライブ中・これから)の試合を切り捨てた件数。通常は0だが、
      // 大会が重なる日は0にならない。画面はこの値を見て文言を変える。
      omittedUnfinishedCount: prioritized.omittedUnfinishedCount || 0,
      // v104.7: 主な試合(学習している大会・追いかけているクラブ)の数と、そのうち上限で省いた数(ふつうは 0)
      priorityCount: prioritized.priorityCount || 0,
      omittedPriorityCount: prioritized.omittedPriorityCount || 0,
    };
    cacheSet(cacheKey, payload, 15 * 60 * 1000);
    return { status: 200, body: payload };
  } catch (e) {
    const payload = { found: false, reason: e.code || "error", error: e.message };
    cacheSetUnlessPerClient(cacheKey, payload, 5 * 60 * 1000, e); // v97: 利用者固有の上限エラーは共有キャッシュに入れない
    return { status: 200, body: payload };
  }
}
// ---- v104.7: 同じ時刻に重なった「本日の試合」の取得を、1回にまとめる ----
//   画面は、開いたときに /api/fixtures/today と /api/predictions/today をほぼ同時に呼ぶ(予想の側も、中で同じ一覧を取りに行く。自己修復の収集も同じ)。
//   これまでは、一覧が控え(15分)に入るまでの間に重なると、それぞれが提供元の API を呼んでいた(同じ一覧を2〜3回。候補の記録も重なった)。
//   先に走っている取得があれば、その結果を待って使う。上の処理(handleFixturesTodayUncached)の中身は変えていない。
//   先の取得が失敗していたとき(その利用者だけの上限など)は、自分の分として取りに行く(他人の失敗を、自分の結果として受け取らない)。
const fixturesTodayInFlight = new Map(); // 控えの鍵 → 走っている取得
/** 控えの鍵(上の処理と同じ作り方: 日本時間の日付 + ?leagues= の数字12個まで) */
function fixturesTodayCacheKey(query) {
  const leaguesParam = String((query && typeof query.get === "function" && query.get("leagues")) || "")
    .split(",").map((v) => v.trim())
    .filter((v) => /^\d{1,6}$/.test(v))
    .slice(0, 12);
  return `fixtures:${appDateKey()}:${leaguesParam.join(",")}`;
}
async function handleFixturesToday(query, opts) {
  const key = fixturesTodayCacheKey(query);
  const cached = cacheGet(key);
  if (cached) return { status: 200, body: cached };
  const running = fixturesTodayInFlight.get(key);
  if (running) {
    let r = null;
    try { r = await running; } catch (e) { r = null; }
    if (r && r.body && r.body.found === true) return r;
    // 先の取得が失敗していた → 下で、自分の分として取りに行く(失敗が控えに入っていれば、上の処理がそれを返す)
  }
  const p = handleFixturesTodayUncached(query, opts);
  fixturesTodayInFlight.set(key, p);
  try { return await p; }
  finally { if (fixturesTodayInFlight.get(key) === p) fixturesTodayInFlight.delete(key); }
}

/**
 * 「本日の試合」の表示上限(cap)適用を、状態の優先順位つきで行う純関数。
 *   優先1: ライブ中 / 優先2: これから(未開始・延期等) / 残り枠: 終了済み(新しい順に残す)
 * これにより「まだ始まっていない試合が表示枠の都合で消える」ことは起こらない
 * (ライブ+これからだけで枠を超える日は理論上あり得るが、その場合も
 *  omittedCountで正直に開示される)。
 */
// ---- v104.5(2026年12月3日・利用者の依頼「各リーグにそのリーグのアイコンを」): 大会の印 ----
//   API-Football は、試合の応答に league.logo(その大会の印の画像の URL)を入れて返す。これまでは画面に渡していなかった。
//   画面は <img> でその URL を表示するだけ(画像そのものは、このサーバーにもリポジトリにも置かない)。
//   通すのは、提供元の画像置き場(media.api-sports.io)にある「大会の印」の URL だけ(それ以外の文字は null にして、画面に渡さない)。
//   画面は、URL が無いときは大会の番号(leagueId)から同じ置き場の URL を作り、それも読めなければ共通の形を出す。
const LEAGUE_LOGO_RE = /^https:\/\/media(?:-\d+)?\.api-sports\.io\/football\/leagues\/\d{1,7}\.(?:png|svg)$/;
function leagueLogoOf(league) {
  const u = league && typeof league.logo === "string" ? league.logo.trim() : "";
  return LEAGUE_LOGO_RE.test(u) ? u : null;
}
/** 大会の番号を、正の整数か null にそろえる(保存済みの記録の値は、数字の文字列のこともある) */
function leagueIdOrNull(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}
// ---- v104.6(2026年12月3日・利用者の依頼「これにプラスでクラブチームのアイコンも」): クラブの印 ----
//   API-Football は、試合の応答に teams.home.logo / teams.away.logo(クラブの印の画像の URL)を入れて返す。
//   試合の一覧では v98 から画面に渡していたが(画面は使っていなかった)、形を確かめていなかった。大会の印と同じく、
//   提供元の画像置き場(media.api-sports.io)にある「クラブの印」の URL だけを通す(それ以外は null)。
//   記録から作る応答(反省・マイクラブなど)には、クラブの番号を足す。画面は、番号から同じ置き場の URL を作る。
//   画像そのものは、このサーバーにもリポジトリにも置かない(見る人のブラウザが、提供元から直接読む)。
const TEAM_LOGO_RE = /^https:\/\/media(?:-\d+)?\.api-sports\.io\/football\/teams\/\d{1,8}\.(?:png|svg)$/;
function teamLogoOf(team) {
  const u = team && typeof team.logo === "string" ? team.logo.trim() : "";
  return TEAM_LOGO_RE.test(u) ? u : null;
}
/** クラブの番号を、正の整数か null にそろえる(大会の番号と同じ決まり) */
const teamIdOrNull = leagueIdOrNull;

// ---- v104.7(2026年12月8日・利用者の依頼「試合の絞り込みと検索をわかりやすく・リーグごとに分けて」) ----
//   これまでの上限は「始まっていない試合を、時刻の早い順に80件」で、大会の重みを見ていなかった。
//   本番の実測(12/8 昼): この日の 147試合のうち表示は80試合・28リーグで、全部が小さなリーグだった(始まっていない7試合も落ちていた)。
//   試合の多い日(週末)は、同じ決まりで、夜にある主なリーグの試合が一覧から落ちる。「今日のAI予想」も同じ一覧から予想を探すので、一緒に落ちる。
//   → 主な試合(AIが学習している大会・追いかけている固定名簿のクラブの試合)は、状態によらず先に残す。そのほかの試合は、これまでの決まりで残りの枠に入れる。
const FIXTURES_DISPLAY_CAP = 80;    // ふだんの上限(これまでと同じ)
const FIXTURES_PRIORITY_CAP = 150;  // 主な試合の上限(安全のため。ふつうは届かない)
const FIXTURES_MIN_OTHERS = 20;     // 主な試合が多い日でも、そのほかの試合に残す枠
/**
 * @param {Array} fixtures
 * @param {number} cap - 上限(主な試合の指定が無いときは、全体の上限。あるときは「主な試合 + そのほか」の、ふだんの合計)
 * @param {{isPriority?: (f) => boolean, priorityCap?: number, minOthers?: number}} [opts] - 省略すると、これまでと同じ動き
 */
function prioritizeFixturesForDisplay(fixtures, cap, opts) {
  const byDate = (a, b) => new Date(a.date) - new Date(b.date);
  // 状態の優先順位つきの上限(これまでの決まり): 試合中・これからを時刻の早い順に → 枠が余れば、終了済みを新しい順に
  const pick = (list, room) => {
    const live = [], upcoming = [], finished = [];
    for (const f of list) {
      if (LIVE_STATUSES.has(f.status)) live.push(f);
      else if (FINISHED_STATUSES.has(f.status)) finished.push(f);
      else upcoming.push(f);
    }
    live.sort(byDate); upcoming.sort(byDate); finished.sort(byDate);
    const lim = Math.max(0, room);
    let kept = [...live, ...upcoming].slice(0, lim);
    // 2026年8月の調査で発見: 画面には「ライブ中・これからの試合は省略されません」と
    // 断言していたが、未終了の試合が上限(80)を超える日はここで実際に切り捨てていた。
    // 何件切ったかを数えて返し、画面が嘘をつかないようにする。
    const unfinishedCut = Math.max(0, live.length + upcoming.length - kept.length);
    const rest = lim - kept.length;
    if (rest > 0 && finished.length) kept = kept.concat(finished.slice(-rest)); // 終了済みは新しい(遅い)ものを優先して残す
    return { kept, unfinishedCut };
  };
  const all = fixtures || [];
  const isPriority = opts && typeof opts.isPriority === "function" ? opts.isPriority : null;
  const total = all.length;
  if (!isPriority) {
    const r = pick(all, cap);
    r.kept.sort(byDate); // 表示は従来どおり時系列
    return { fixtures: r.kept, totalToday: total, omittedCount: Math.max(0, total - r.kept.length), omittedUnfinishedCount: r.unfinishedCut };
  }
  const pri = [], oth = [];
  for (const f of all) { let is = false; try { is = !!isPriority(f); } catch (e) { is = false; } (is ? pri : oth).push(f); }
  const priorityCap = opts && Number.isInteger(opts.priorityCap) && opts.priorityCap >= 0 ? opts.priorityCap : FIXTURES_PRIORITY_CAP;
  const minOthers = opts && Number.isInteger(opts.minOthers) && opts.minOthers >= 0 ? opts.minOthers : FIXTURES_MIN_OTHERS;
  const rp = pick(pri, priorityCap);
  const ro = pick(oth, Math.max(minOthers, cap - rp.kept.length));
  const kept = rp.kept.concat(ro.kept);
  kept.sort(byDate);
  return {
    fixtures: kept, totalToday: total, omittedCount: Math.max(0, total - kept.length),
    omittedUnfinishedCount: rp.unfinishedCut + ro.unfinishedCut,
    priorityCount: rp.kept.length, omittedPriorityCount: pri.length - rp.kept.length,
  };
}
/** v104.7: リーグの一覧で、学習している大会を並べる順番の頭(5大リーグ → J1 → 欧州カップ)。残りは、学習の一覧(historicalBackfill)の順 */
const FIXTURE_LEAGUE_DISPLAY_HEAD = [39, 140, 78, 135, 61, 98, 2, 3, 848];
/**
 * v104.7: いま学習している大会(保存済みデータセットに入っているもの)の「表示の順番」と「日本語名」の表を作る(純関数)。
 * @param {Array<{id:number, nameJa?:string}>} activeLeagues - historicalBackfill.activeBackfillLeagues()
 * @returns {Map<number, {rank:number, ja:(string|null)}>}
 */
function buildFixtureLeagueInfo(activeLeagues) {
  const list = (Array.isArray(activeLeagues) ? activeLeagues : []).filter((l) => l && Number.isInteger(l.id));
  const ids = [];
  for (const id of FIXTURE_LEAGUE_DISPLAY_HEAD) if (list.some((l) => l.id === id) && !ids.includes(id)) ids.push(id);
  for (const l of list) if (!ids.includes(l.id)) ids.push(l.id);
  const out = new Map();
  ids.forEach((id, i) => { const l = list.find((x) => x.id === id); out.set(id, { rank: i, ja: l && typeof l.nameJa === "string" && l.nameJa ? l.nameJa : null }); });
  return out;
}

// ---- 2026年8月・利用者目線ラウンド: 「今日のAI予想」を開いた瞬間に見せる ----
// 「このサイトの一番の価値はAIによる試合予想」というご指摘への対応。
// 予想は毎朝の日次学習でAI自身のモデル(学習済みの重み)が生成・保存した
// learn:ownpred レコードをそのまま読むだけで、このエンドポイントが新しい
// 予測計算やAPI-Football呼び出しを発生させることはない(最終方針⑥:
// 「利用者が質問した瞬間に重い処理を行う設計は禁止」)。
// 試合一覧は handleFixturesToday の既存キャッシュを共有する。

/** 今日の試合1件 + 保存済みのAI予測レコード → 画面表示用の1行(純関数・テスト対象) */
/**
 * v59: 保存済みの予測記録から「スコアシナリオ上位5件」と「派生指標」を作る(純関数)。
 * λが記録されていない古い記録では、どちらも null(でっち上げない)。
 */
function buildScenarioFields(record) {
  if (!record || !Number.isFinite(record.homeLambda) || !Number.isFinite(record.awayLambda)) {
    return { scenarios: null, derived: null };
  }
  // ---- v107: 試合内容を「総得点の見込みを合わせた分布」(または市場の総得点から逆算した分布)で出している記録 ----
  //   スコアの可能性(上位5件)と派生指標も、その分布から作る(🧪 試合内容の見立ての行・予想スコアと、数字の出どころをそろえる)。
  //   派生指標は、見立ての行と同じ値(record.content.shown)。それ以外の記録は、これまでどおり(下)。
  if (matchContentLib.isLeveled(record.content)) {
    const sp = record.content.sp, sh = record.content.shown;
    const pctOf = (v) => (Number.isFinite(v) ? Math.round(v * 100) : null);
    return {
      scenarios: topScorelinesFrom(sp.lh, sp.la, 8, sp.rho, 5).map((s) => ({ scoreline: s.scoreline, pct: Math.round(s.p * 1000) / 10 })),
      derived: [sh.btts, sh.ou25, sh.hcs, sh.acs, sh.exp].every((v) => Number.isFinite(v)) ? {
        bttsPct: pctOf(sh.btts), over25Pct: pctOf(sh.ou25), homeCleanSheetPct: pctOf(sh.hcs), awayCleanSheetPct: pctOf(sh.acs),
        expTotalGoals: Math.round(sh.exp * 100) / 100,
      } : null,
    };
  }
  const rho = (record.weightsSnapshot && Number.isFinite(record.weightsSnapshot.rho))
    ? record.weightsSnapshot.rho : 0;
  const scenarios = topScorelinesFrom(record.homeLambda, record.awayLambda, 6, rho, 5)
    .map((s) => ({ scoreline: s.scoreline, pct: Math.round(s.p * 1000) / 10 }));
  const d = derivedMatchMetrics(record.homeLambda, record.awayLambda, 8, rho);
  return {
    scenarios,
    derived: d ? {
      bttsPct: Math.round(d.btts * 100),
      over25Pct: Math.round(d.over25 * 100),
      homeCleanSheetPct: Math.round(d.homeCleanSheet * 100),
      awayCleanSheetPct: Math.round(d.awayCleanSheet * 100),
      expTotalGoals: Math.round(d.expTotalGoals * 100) / 100,
    } : null,
  };
}

// ---- v98: 予想の「根拠」をレコードから組み立てる(画面の全カードで同じ形を使う) ----
//   factors: 効いた要素の上位(★)/ used: 実データが両チームぶん揃って使えた要素 /
//   missing: 揃わず「使わなかった」要素(v98以降の記録は supplied から。旧記録は featureTrust から推定)
function buildPredictionBasis(record) {
  if (!record) return null;
  const labels = predictionModel.FEATURE_LABELS_JA || {};
  const factors = (Array.isArray(record.factorImportance) ? record.factorImportance : [])
    .filter((f) => f && f.stars > 0)
    .sort((a, b) => (b.stars || 0) - (a.stars || 0))
    .slice(0, 3)
    .map((f) => ({ key: f.key || null, labelJa: f.labelJa || labels[f.key] || f.key, stars: f.stars }));
  let used = null, missing = null, basisKind = "unknown";
  if (record.supplied && typeof record.supplied === "object") {
    used = Object.keys(record.supplied).filter((k) => record.supplied[k] === true && labels[k]).map((k) => ({ key: k, labelJa: labels[k] }));
    missing = Object.keys(record.supplied).filter((k) => record.supplied[k] === false && labels[k]).map((k) => ({ key: k, labelJa: labels[k] }));
    basisKind = "measured";
  } else if (Array.isArray(record.featureTrust) && record.featureTrust.length) {
    const kindToLabel = { form: "直近フォーム", injuries: "怪我人", standings: "順位・勝点", xg: "xG(期待得点)の質", odds: "市場オッズ(ブックメーカーの評価)" };
    used = record.featureTrust.map((t) => t && kindToLabel[t.kind]).filter(Boolean).map((l) => ({ key: null, labelJa: l }));
    missing = null; // 旧記録では「欠けていた」を断定できない(推測で埋めない)
    basisKind = "legacy";
  }
  return {
    factors, used, missing, basisKind,
    weightsVersion: Number.isFinite(record.weightsVersion) ? record.weightsVersion : null,
    loggedAt: record.loggedAt || null,
    squadRatings: record.squadRatings || null,
    predictedWinner: record.predictedWinner || null,
    learnedCompetition: learnedComp.isLearnedRecord(record),
  };
}

// ---- v105 L/N: 予想スタメン・得点者の予想(記録にあるものだけ。無い記録は null = 画面に出さない) ----
//   選手の名前は提供元(API-Football)の表記のまま。確率・人数はすべて記録した値(作り直さない)。
function lineupViewOf(record) {
  const pl = record && record.predictedLineup;
  const pk = record && record.preKick && record.preKick.xi;
  if (!pl && !(pk && pk.hits)) return null;
  const side = (x) => (x && Array.isArray(x.xi) ? {
    formation: typeof x.fm === "string" ? x.fm : null,
    basedOn: x.base && typeof x.base.d === "string" ? x.base.d.slice(0, 10) : null,
    replaced: Number.isFinite(x.rep) ? x.rep : 0, unfilled: Number.isFinite(x.unf) ? x.unf : 0,
    unavailableBasis: ["fixture", "recent", "none", "unknown"].includes(x.ub) ? x.ub : "none",
    players: x.xi.map((p) => ({ name: typeof p[4] === "string" ? p[4] : null, pos: ["G", "D", "M", "F"].includes(p[1]) ? p[1] : null, doubtful: p[3] === 1, from: ["l", "p", "i"].includes(p[2]) ? p[2] : null })),
  } : null);
  const chk = record.lineupCheck || null;
  const hitsOf = (h) => (h && Number.isFinite(h.hits) && Number.isFinite(h.predicted) ? { hits: h.hits, predicted: h.predicted } : null);
  return {
    home: pl ? side(pl.home) : null, away: pl ? side(pl.away) : null,
    // 試合後(答え合わせ)・キックオフ前(確定スタメンの発表後)の「11人中◯人」
    check: chk ? { home: hitsOf(chk.home), away: hitsOf(chk.away) } : null,
    confirmed: (pk && pk.hits) ? { home: hitsOf(pk.hits.home), away: hitsOf(pk.hits.away) } : null,
  };
}
function scorersViewOf(record) {
  const sv = record && record.scorers;
  if (!sv || sv.v !== 1) return null;
  const list = (arr) => (Array.isArray(arr) ? arr.map((s) => ({ name: typeof s.name === "string" ? s.name : null, pos: ["G", "D", "M", "F"].includes(s.pos) ? s.pos : null, pct: Number.isFinite(s.pct) ? s.pct : null, id: Number.isFinite(s.id) ? s.id : null })) : null);
  const sc = record.scorerCheck || null;
  return {
    home: list(sv.home), away: list(sv.away),
    firstGoal: sv.firstGoal && Number.isFinite(sv.firstGoal.homePct) ? { homePct: sv.firstGoal.homePct, awayPct: sv.firstGoal.awayPct, nonePct: sv.firstGoal.nonePct } : null,
    halves: sv.halves && Number.isFinite(sv.halves.firstGoalPct) ? { firstGoalPct: sv.halves.firstGoalPct, secondGoalPct: sv.halves.secondGoalPct, firstExp: sv.halves.firstExp, secondExp: sv.halves.secondExp } : null,
    // 期待得点の出どころ: final = 公開している勝敗確率と整合する版 / lambda = モデルの期待得点
    //   v107: level = 総得点の見込みを実際の得点に合わせた版 / market = 市場の総得点のオッズから逆算した版
    src: ["final", "level", "market"].includes(sv.src) ? sv.src : "lambda",
    check: sc ? {
      scored: sc.scorers && Array.isArray(sc.scorers.scored) ? sc.scorers.scored : null,
      top3: sc.scorers && (sc.scorers.top3 === 0 || sc.scorers.top3 === 1) ? sc.scorers.top3 : null,
      firstGoal: sc.firstGoal ? { actual: sc.firstGoal.actual, hit: sc.firstGoal.hit } : null,
    } : null,
  };
}
function buildTodayPredictionEntry(fixture, record, calibrationMap, contentModel, tierModel) {
  if (!fixture || !record) return null;
  // ---- v104.1 K: 自信ランク(S/A/B/自信なし)とそのランクの実績 ----
  //   予想時に刻んだランク(record.tier)をそのまま出す(後出しで変えない)。刻印の無い旧記録は、
  //   今の境と今の補正で導いた参考値(stamped:false)。公式戦・学習済みの大会以外は rank:null と理由。
  const tierView = (() => {
    try { return confidenceTiersLib.viewFor(record, tierModel || null, calibrationMap || null); }
    catch (e) { return null; }
  })();
  // ---- v104 J: 試合内容の見立て(記録に content がある v104 以降の予想だけ。旧記録は null=でっち上げない) ----
  const contentView = (() => {
    if (!record.content) return null;
    try {
      const cal = contentModel && contentModel.calibration;
      const samples = cal && cal.over25 ? ((cal.over25.nTrain || 0) + (cal.over25.nValid || 0)) : null;
      return matchContentLib.describeContent(record.content, { calibrationSamples: Number.isFinite(samples) ? samples : undefined });
    } catch (e) { return null; }
  })();
  // v97(全体監査): 画面の勝率は「判定に実際に使った最終確率」(record.finalProbs。市場混合・
  //   2つ目の意見を含む)を優先する。以前は λ だけから計算し直していたため、混合で判定した
  //   試合では表示の勝率と判定の根拠が食い違っていた。旧記録(finalProbs 無し)は従来どおり λ から。
  const probs = oneX2ProbsOf(record);
  const pct = (v) => Math.round(v * 100);
  const topFactor = Array.isArray(record.factorImportance) && record.factorImportance.length
    ? (record.factorImportance.find((f) => f && f.stars > 0) || record.factorImportance[0]) : null;
  // 精度証明ラウンド②: 実測のズレ(較正マップ)による表示勝率の補正。
  // 補正できる実測が無ければnull(生の値だけを表示。数字をでっち上げない)。
  const rawWinnerPct = probs
    ? (record.predictedWinner === "home" ? probs.homeWin * 100 : record.predictedWinner === "away" ? probs.awayWin * 100 : probs.draw * 100)
    : null;
  // ---- v101 ★4: 予想時に温度較正を適用済みの記録(record.probCalibration.applied)には、表示側の帯補正を重ねない ----
  //   finalProbs は既に較正後の値。帯補正(較正マップ)まで掛けると二重に補正される。
  //   生の値は record.rawFinalProbs にあるので、「モデル生値」としてそちらを併記する。
  const tempCal = (record.probCalibration && record.probCalibration.applied === true && record.rawFinalProbs) ? record.probCalibration : null;
  const calibrated = (rawWinnerPct !== null && !tempCal) ? applyCalibration(rawWinnerPct, calibrationMap) : null;
  // ---- v63「極端な確率の是正」 ----
  //   本番実測で「アウェイ勝利93%」が表示されていたが、AI自身の較正
  //   (同じ自信帯の実測)では46%だった。実測でズレが分かっているのに
  //   生の値を主役にして出し続けるのは、利用者に対して不誠実である。
  //   主表示は**実績で較正した確率**にし、モデル生値は必ず併記する
  //   (数字のすり替えではなく、より正しい方を前に出す)。
  const rawWinnerPctRounded = (rawWinnerPct !== null) ? Math.round(rawWinnerPct) : null;
  const tempRawPct = (() => {
    if (!tempCal) return null;
    const rf = record.rawFinalProbs;
    const v = record.predictedWinner === "home" ? rf.homeWin : record.predictedWinner === "away" ? rf.awayWin : rf.draw;
    return Number.isFinite(v) ? Math.round(v * 100) : null;
  })();
  const confidence = (rawWinnerPctRounded === null) ? null : (tempCal ? {
    // 温度較正済み: 主表示は較正後(finalProbs)、生値は較正前(rawFinalProbs)
    displayPct: rawWinnerPctRounded,
    rawPct: tempRawPct !== null ? tempRawPct : rawWinnerPctRounded,
    calibrated: true,
    method: "temperature",
    temperature: Number.isFinite(tempCal.T) ? tempCal.T : null,
    regime: tempCal.regime || null,
    basisN: null,
    gapPt: tempRawPct !== null ? (rawWinnerPctRounded - tempRawPct) : null,
    outOfRange: record.lambdaClamped === true,
  } : {
    displayPct: calibrated ? calibrated.calibratedPct : rawWinnerPctRounded,
    rawPct: rawWinnerPctRounded,
    calibrated: !!calibrated,
    method: calibrated ? "bin" : null,
    basisN: calibrated ? calibrated.basisN : null,
    gapPt: calibrated ? (calibrated.calibratedPct - rawWinnerPctRounded) : null,
    // 生値が範囲外に振り切れた予測(λが上限・下限に張り付いた)かどうか
    outOfRange: record.lambdaClamped === true,
  });
  return {
    // 精度証明ラウンド: 較正補正・市場比較(オッズ)・似た試合(RAG強化)
    calibrated,
    // v63: 画面に出す「1つの数字」。較正できるときは実績側を主役にする。
    confidence,
    market: record.odds ? {
      odds: record.odds,
      impliedPct: record.marketImplied || null,
      // v103 ★6: 直前版に更新した予想では、朝の時点の差(朝の予想の勝敗について、朝のオッズと比べた値)は出さない
      //   (いまカードに出している予想とは、別の時点・場合によっては別の勝敗の数字になるため)
      edgePt: (!record.promoted && Number.isFinite(record.marketEdgePt)) ? record.marketEdgePt : null,
    } : null,
    similarPastJa: record.similarPastJa || null,
    fixtureId: fixture.id,
    league: fixture.league || record.league || null,
    leagueId: leagueIdOrNull(fixture.leagueId) ?? leagueIdOrNull(record.leagueId), // v104.5: 大会の番号(印を出すため)
    leagueLogo: (typeof fixture.leagueLogo === "string" && LEAGUE_LOGO_RE.test(fixture.leagueLogo)) ? fixture.leagueLogo : null, // v104.5
    country: fixture.country || null,
    kickoff: fixture.date || record.kickoff || null,
    status: fixture.status || null,
    home: fixture.home || null,
    away: fixture.away || null,
    score: fixture.score || null,
    predictedWinner: record.predictedWinner || null,
    probs: probs ? { homeWinPct: pct(probs.homeWin), drawPct: pct(probs.draw), awayWinPct: pct(probs.awayWin) } : null,
    // 2026年8月18日: 予想勝敗と矛盾する旧スコア(ホーム勝利なのに1-1等)は出さない
    predictedScoreline: (record.predictedScoreline
      && scorelineOutcome(record.predictedScoreline) === record.predictedWinner)
      ? record.predictedScoreline : null,
    topFactorJa: topFactor ? topFactor.labelJa : null,
    // ---- v59: スコアシナリオ上位5件と派生指標(利用者のご要望②③) ----
    //   すでに記録済みのλ(期待得点)と学習済みρから、既存の予想と**同一の
    //   スコア分布**を取り出すだけ。新しい推定も外部データも足していない。
    //   画面では折りたたみ1行に収める(情報過多を避けるため)。
    ...buildScenarioFields(record),
    // v104 J: 試合内容の見立て(合計得点・2.5点以上・両チーム得点・スコア上位3・一言の見立て・較正の状態)
    content: contentView,
    // v105 L/N: 予想スタメン・得点しそうな選手・先制点・前半/後半(記録にあるものだけ)と答え合わせ
    lineup: lineupViewOf(record),
    scorers: scorersViewOf(record),
    // v104.1 K: 自信ランクと、そのランクの実績(実測)
    tier: tierView,
    // v50: 市場ブレンドで判定した予想は、その内訳(市場◯%+AI◯%)を必ず開示する
    blend: record.blendUsed ? {
      marketPct: record.blendUsed.marketPct, aiPct: record.blendUsed.aiPct,
      noteJa: record.blendUsed.noteJa || null,
    } : null,
    // v79(案6): 「2つ目の意見」(API-Football予想)を混合した予想は、その旨を必ず開示する
    apifbBlend: record.apifbBlendUsed ? {
      pct: record.apifbBlendUsed.pct ?? null,
      noteJa: record.apifbBlendUsed.noteJa || null,
    } : null,
    // v57: 市場確率の出典(コンセンサス=複数社平均かどうか)を開示する
    //   v103 ★6: 直前版に更新した予想は、判定に使った直前のオッズの出典を出す
    oddsSource: (record.promoted && record.preKick && record.preKick.oddsSource) ? record.preKick.oddsSource : (record.oddsSource || null),
    // v62: この大会をAIが学習しているか。していない大会は画面で1行だけ正直に断る。
    learnedCompetition: learnedComp.isLearnedRecord(record),
    // v98: 根拠(効いた要素・使えたデータ・欠けたデータ)。全カードで表示する
    basis: buildPredictionBasis(record),
    // v103 ★6: キックオフ前に公式の予想を直前版へ更新した試合は、その事実と朝の予想を添える(画面の断り書き用)
    promoted: record.promoted ? (() => {
      const m = (record.morning && typeof record.morning === "object") ? record.morning : {};
      const mp = oneX2ProbsOf({ finalProbs: m.finalProbs || null, homeLambda: record.homeLambda, awayLambda: record.awayLambda });
      const mw = m.predictedWinner || null;
      const mPct = (mp && mw) ? Math.round((mw === "home" ? mp.homeWin : mw === "away" ? mp.awayWin : mp.draw) * 100) : null;
      return {
        at: record.promoted.at || null,
        changedPick: record.promoted.changedPick === true,
        morning: { predictedWinner: mw, winnerPct: mPct, rank: (m.tier && confidenceTiersLib.RANKS.includes(m.tier.rank)) ? m.tier.rank : null },
      };
    })() : null,
    // v57「直前情報」: スタメン確定・直前オッズによる参考判定(朝の予想は不変)
    preKick: record.preKick ? {
      at: record.preKick.at || null,
      confirmed: record.preKick.confirmed === true,
      formations: record.preKick.formations || null,
      oddsSource: record.preKick.oddsSource || null,
      blended: record.preKick.blended || null,
      noteJa: record.preKick.noteJa || null,
    } : null,
    // 成長可視化ラウンド⑤: 判断根拠のスコア(この予測に実際に影響した要素と影響度)。
    // 予測記録のfactorImportance(モデルの重み×特徴量の実計算)から機械的に出す。
    // 注(v47で更新): 市場オッズはv47から特徴量(marketEdge)としても予測に入る。
    // 重みが学習で動けば、ここの要素一覧にも「市場オッズ」が自動的に現れる。
    factors: Array.isArray(record.factorImportance)
      ? record.factorImportance.filter((f) => f && f.stars > 0).slice(0, 5).map((f) => ({ labelJa: f.labelJa, stars: f.stars }))
      : [],
    // 「学習v◯の重みで予測」— 重みが更新されるたびにこの数字が上がる=
    // AIが学習しながら予想していることが利用者にも見える
    weightsVersion: Number.isFinite(record.weightsVersion) ? record.weightsVersion : null,
    loggedAt: record.loggedAt || null,
    resolved: !!record.resolved,
    correct: record.resolved ? record.correct : null,
    actualWinner: record.resolved ? (record.actualWinner || null) : null,
  };
}

/**
 * 保留中の予測記録から「次の試合」として表示できるものを選ぶ(純関数・テスト対象)。
 * 監査での指摘への対応:
 *   ・中止された試合の保留分が残り続けるため、直近14日以内に限定する
 *   ・日付が壊れている記録(パースできない)は除外する
 *   ・答え合わせ済みは対象外。キックオフの近い順・最大5件。
 */
const UPCOMING_WINDOW_DAYS = 14;
const UPCOMING_MAX = 5;
function selectUpcomingPredictionRecords(records, nowMs) {
  return (records || [])
    .filter((r) => {
      if (!r || r.resolved || !r.kickoff) return false;
      const t = new Date(r.kickoff).getTime();
      return Number.isFinite(t) && t > nowMs && t < nowMs + UPCOMING_WINDOW_DAYS * 86400000;
    })
    .sort((a, b) => new Date(a.kickoff).getTime() - new Date(b.kickoff).getTime())
    .slice(0, UPCOMING_MAX);
}

/**
 * v104.1 K: 画面・会話に渡す「自信ランク」の共通情報(境・ランク別の実績)。
 *   実績は2種類を区別して返す:
 *     forward  … 予想を出した時点のランクのまま数えた実績(v104.1 以降の予想だけ。後出しなし)
 *     backtest … 今の境を、答え合わせ済みの過去の予想に当てはめた実測(導入直後から見られる)
 *   件数が少ないランクは件数ごと返す(割合だけを独り歩きさせない)。
 */
function buildTiersPayload(tierModel) {
  const sm = confidenceTiersLib.summarizeModel(tierModel || null);
  const rowsOf = (tbl) => (tbl ? confidenceTiersLib.RANKS.map((r) => ({
    rank: r, labelJa: confidenceTiersLib.RANK_LABELS_JA[r],
    n: tbl[r] ? tbl[r].n : 0, hits: tbl[r] ? tbl[r].hits : 0, hitPct: tbl[r] ? tbl[r].hitPct : null,
    avgConfPct: tbl[r] ? tbl[r].avgConfPct : null, sharePct: tbl[r] ? tbl[r].sharePct : null,
  })) : null);
  const group = (g) => (g ? { last30: rowsOf(g.last30), all: rowsOf(g.all), totalLast30: g.last30 ? g.last30.total : 0, totalAll: g.all ? g.all.total : 0 } : null);
  return {
    available: sm.available === true,
    thresholds: { sPct: Math.round(sm.thresholds.tS * 1000) / 10, aPct: Math.round(sm.thresholds.tA * 100), skipPct: Math.round(sm.thresholds.tSkip * 100) },
    ranks: confidenceTiersLib.RANKS.map((r) => ({ rank: r, labelJa: confidenceTiersLib.RANK_LABELS_JA[r], meaningJa: confidenceTiersLib.RANK_MEANING_JA[r] })),
    fittedAt: sm.fittedAt || null,
    targetPct: sm.targetPct ?? null,
    decisionJa: sm.reasonJa || null,
    backtest: group(sm.table),
    forward: group(sm.forward),
    minForDisplay: confidenceTiersLib.DEFAULT_OPTS.minForwardForDisplay,
    noteJa: "ランクは、予想カードに出している自信の数字(AIが予想した勝敗に与えた確率を実測で補正した値)で決めています。対象は公式戦で、AIが学習している大会の試合だけです。「自信なし」は予想をやめる印ではなく、自信が低いことを正直に伝える印です。",
  };
}

/**
 * v104.1: 日次レポートが読む「保存済みモデル3つ」と「数字の裏取りの集計(今日+その前の7日)」を、MGET 1回でまとめて読む。
 *   v104 までは較正モデル(v101)と試合内容モデル(v104)を GET で1つずつ読んでいた。ここに自信ランクのモデル(K)と
 *   裏取りの集計(M)を足すと往復が2回増えるため、4つを1往復に束ねた(日次レポート1回あたりの往復は v104 より1回少ない)。
 *   読めなかったときはモデルを null(従来の GET 失敗時と同じ扱い)、裏取りは readFailed として正直に返す。
 *   MGET に対応しない保存先では1件ずつの GET に落ちる(結果は同じ)。
 */
async function readDailyReportModels() {
  const todayKey = appDateKey();
  // v107: 総得点のモデル・オッズ無しの試合用の重みの状態も、同じ MGET で読む(往復は増やさない)
  const modelKeys = [probCalibrationLib.MODEL_KEY, matchContentLib.MODEL_KEY, confidenceTiersLib.MODEL_KEY, goalsModelLib.MODEL_KEY, noOddsWeightsLib.STATE_KEY];
  const empty = { calibrationModel: null, contentModel: null, tierModel: null, goalsModel: null, noOddsState: null };
  if (!UPSTASH_ENABLED) return { ...empty, grounding: intelligenceMetrics.groundingTrendFromValues(todayKey, { upstashEnabled: false }), readMode: "none" };
  const groundingKeys = intelligenceMetrics.groundingTrendKeys(todayKey);
  let r;
  try {
    r = await readManyJSON({ upstashCmd, upstashGetJSON }, [...modelKeys, ...groundingKeys]);
  } catch (e) {
    r = { values: [], readFailed: true, firstError: String((e && e.message) || e).slice(0, 160), readMode: "failed" };
  }
  const v = Array.isArray(r.values) ? r.values : [];
  const failed = !!r.readFailed;
  return {
    calibrationModel: failed ? null : (v[0] || null),
    contentModel: failed ? null : (v[1] || null),
    tierModel: failed ? null : (v[2] || null),
    goalsModel: failed ? null : (v[3] || null),
    noOddsState: failed ? null : (v[4] || null),
    grounding: intelligenceMetrics.groundingTrendFromValues(todayKey, { values: v.slice(modelKeys.length), readFailed: failed, firstError: r.firstError }),
    readMode: r.readMode || null, readFailed: failed,
  };
}

/** v103: 日次レポートから、指定した項目だけを取り出す(?only=)。点でつないだ名前は、その中の項目(無ければ null) */
function pickDailyReportParts(full, keys) {
  const parts = {};
  for (const k of keys) {
    let cur = full;
    for (const seg of k.split(".")) {
      if (cur === null || cur === undefined || typeof cur !== "object" || !Object.prototype.hasOwnProperty.call(cur, seg)) { cur = null; break; }
      cur = cur[seg];
    }
    parts[k] = cur === undefined ? null : cur;
  }
  return {
    ok: !!(full && full.ok), generatedAt: (full && full.generatedAt) || null, date: (full && full.date) || null,
    isToday: full ? full.isToday === true : null, degraded: full ? full.degraded === true : null,
    only: keys, parts,
  };
}

/**
 * 「今日のベスト予想」を選ぶ(純関数)。まだ始まっていない試合のうち、(補正後があれば補正後の)勝率が最も高い1試合。
 *   v103: 行われない状態の試合(延期 PST・中止 CANC・放棄 ABD・裁定勝ち AWD・不戦勝 WO)は候補にしない
 *   (これまでは「終了」「試合中」だけを外していたため、延期になった試合がベスト予想に出うる作りだった)。
 */
function selectBestPickForToday(predictions) {
  let bestPick = null;
  for (const p of (Array.isArray(predictions) ? predictions : [])) {
    if (!p || p.resolved || FINISHED_STATUSES.has(p.status) || LIVE_STATUSES.has(p.status) || UNRESOLVABLE_STATUSES.has(p.status)) continue;
    const conf = p.calibrated ? p.calibrated.calibratedPct
      : (p.probs ? (p.predictedWinner === "home" ? p.probs.homeWinPct : p.predictedWinner === "away" ? p.probs.awayWinPct : p.probs.drawPct) : null);
    if (conf === null || conf === undefined || !Number.isFinite(Number(conf))) continue;
    if (!bestPick || conf > bestPick.confidencePct) {
      bestPick = {
        fixtureId: p.fixtureId,
        confidencePct: conf,
        calibrated: !!p.calibrated,
        reasonJa: `本日のAI予想の中で${p.calibrated ? "補正後の" : ""}勝率が最も高い試合です(${conf}%${p.topFactorJa ? `・最重要要素: ${p.topFactorJa}` : ""})。`,
      };
    }
  }
  return bestPick;
}

async function handlePredictionsToday() {
  const cacheKey = `predictions-today:${appDateKey()}`;
  const cached = cacheGet(cacheKey);
  if (cached) return { status: 200, body: cached };

  const { body: fx } = await handleFixturesToday(new URLSearchParams(), {});
  if (!fx || !fx.found) {
    const payload = {
      found: false, reason: (fx && fx.reason) || "fixtures_unavailable",
      noteJa: "本日の試合一覧を取得できなかったため、AI予想を表示できません(サーバー起動直後やAPI利用上限時に起こります。しばらくして再読み込みしてください)。",
    };
    cacheSet(cacheKey, payload, 2 * 60 * 1000);
    return { status: 200, body: payload };
  }
  const fixtures = fx.fixtures || [];
  let predictions = [];
  let calibrationMap = null;
  let contentModelForToday = null; // v104 J
  let tierModelForToday = null;    // v104.1 K
  // v97(全体監査): 読めなかった(保存先停止・通信失敗)ことを「予想が無い」に潰さない。
  //   旧実装は1試合1 GET(最大80回)+失敗時 null だったため、9月の Upstash 停止中は
  //   「本日の試合の中にAIが予想を保存している試合はまだありません」と断定して
  //   5分キャッシュしていた。読めなかったときは readFailed を立て、60秒だけキャッシュする。
  let readFailed = false;
  if (UPSTASH_ENABLED && fixtures.length) {
    // 監査での指摘: 一覧は最大80件返るのに予想の照合は先頭60件だけだったため、
    // 夜の試合が61番目以降に来た日は「本日は対象試合がない」と誤って断定していた。
    // 表示上限と揃える。v97: 80回の GET → 較正マップ込みで MGET 1〜2回(往復・コマンド数の削減)。
    // v104.7: 一覧は時刻の順。先頭から80件で切ると、主な試合の多い日に、あとの時刻の試合の予想が落ちていた。
    //   予想があるのは「学習している大会の試合」と「追いかけているクラブの試合」なので、それを先に並べてから選ぶ(一覧の上限の中なので、ふつうは全部が入る)。
    const isMainFixture = (f) => f && (f.learned === true || f.tracked === true);
    const target = [...fixtures.filter(isMainFixture), ...fixtures.filter((f) => !isMainFixture(f))].slice(0, FIXTURES_PRIORITY_CAP + FIXTURES_MIN_OTHERS);
    try {
      // v104 J: 試合内容モデル(較正の件数の開示用)も同じ MGET で読む(+1キー・往復は増えない)
      // v104.1 K: 自信ランクの学習結果(境と実績)も同じ MGET で読む(+1キー)
      const values = await upstashMGetJSONStrict(["learn:calibration:map", matchContentLib.MODEL_KEY, confidenceTiersLib.MODEL_KEY, ...target.map((f) => `learn:ownpred:${f.id}`)]);
      calibrationMap = values[0] || null;
      contentModelForToday = values[1] || null;
      tierModelForToday = values[2] || null;
      const records = values.slice(3);
      predictions = target.map((f, i) => buildTodayPredictionEntry(f, records[i], calibrationMap, contentModelForToday, tierModelForToday)).filter(Boolean);
      predictions.sort((a, b) => new Date(a.kickoff || 0) - new Date(b.kickoff || 0));
    } catch (e) {
      readFailed = true;
    }
  }
  if (readFailed) {
    const payload = {
      found: true, date: fx.date, generatedAt: new Date().toISOString(),
      totalFixturesToday: fixtures.length,
      predictions: [], upcomingPredictions: [], bestPick: null, calibrationAvailable: false,
      readFailed: true,
      noteJa: "保存先(Upstash)から予想を読み出せなかったため、本日のAI予想を表示できません(予想が無いのではなく、読めなかった状態です)。1分ほど待って再読み込みしてください。",
    };
    cacheSet(cacheKey, payload, 60 * 1000);
    return { status: 200, body: payload };
  }
  // ---- 2026年8月・利用者からの指摘への対応: 「今日のAI予想が空」問題 ----
  //   予想はAIが追跡しているクラブの「次の試合」に対して作られるため、その試合が
  //   今日でない日(オフシーズンは特に多い)はカードが空になっていた。
  //   本来AIは予想を持っているのに何も見えないのは、利用者にとって
  //   「AIが何もしていない」ように見える。今日の対象試合が無い日は、
  //   AIが予想している「次の試合」を代わりに表示する(でっち上げではなく、
  //   すでに保存済みの予想をそのまま出すだけ)。
  //   コスト: 今日ぶんが空のときだけ、保留リストの読み出し+最大40件のGET。
  let upcomingPredictions = [];
  let upcomingReadFailed = false;
  if (!predictions.length && UPSTASH_ENABLED) {
    try {
      const pendingIds = (await upstashCmd(["LRANGE", "learn:ownpred:pending", "-40", "-1"])) || [];
      // v97: 40回の GET → MGET 1回。calibrationMapは上で取得済みの場合がある(未取得のときだけ読む)
      const keys = pendingIds.map((id) => `learn:ownpred:${id}`);
      const values = await upstashMGetJSONStrict(fixtures.length ? keys : ["learn:calibration:map", matchContentLib.MODEL_KEY, confidenceTiersLib.MODEL_KEY, ...keys]);
      let recs = values;
      if (!fixtures.length) { calibrationMap = values[0] || null; contentModelForToday = values[1] || null; tierModelForToday = values[2] || null; recs = values.slice(3); }
      upcomingPredictions = selectUpcomingPredictionRecords(recs, Date.now())
        .map((r) => buildTodayPredictionEntry({
          id: r.fixtureId, date: r.kickoff, status: "NS", league: r.league || null,
          home: { id: teamIdOrNull(r.homeTeamId), name: r.homeTeamEn }, away: { id: teamIdOrNull(r.awayTeamId), name: r.awayTeamEn }, score: null, // v104.6: クラブの番号(印を出すため)
        }, r, calibrationMap, contentModelForToday, tierModelForToday))
        .filter(Boolean);
    } catch (e) {
      // 付加情報。失敗しても本日ぶんの表示は返すが、v97: 「読めなかった」は痕跡を残し、
      // 「次の試合も無い」と5分間断定しないよう短いキャッシュにする(下の cacheSet 参照)。
      upcomingReadFailed = true;
    }
  }

  // ---- 精度証明ラウンド③: 今日のベスト予想 ----
  // まだ始まっていない試合のうち、(補正後があれば補正後の)勝率が最も高い1試合。
  // 機械的な選定であり、選定基準もそのまま開示する。該当が無ければ出さない。
  const bestPick = selectBestPickForToday(predictions);
  const payload = {
    found: true,
    date: fx.date,
    generatedAt: new Date().toISOString(),
    totalFixturesToday: fixtures.length,
    predictions,
    // 今日の対象試合が無い日に表示する「AIが予想している次の試合」
    upcomingPredictions,
    bestPick,
    // v104.1 K: 自信ランクの境と、ランク別の実績(実測)。カードの注記と「ランク別の成績」に使う
    tiers: buildTiersPayload(tierModelForToday),
    calibrationAvailable: !!(calibrationMap && calibrationMap.available),
    // 予想が無い日も、その理由を正直に表示する(推測で予想をでっち上げない)
    noteJa: predictions.length
      ? "AI自身の予測モデル(実データで毎日学習した重み)による予想です。予想は毎朝の学習時に生成・保存され、試合終了後に必ず答え合わせされて学習に使われます。"
      : (upcomingPredictions.length
        ? `本日はAIが追跡しているクラブの試合がないため、AIがすでに予想している「次の試合」を表示しています(${upcomingPredictions.length}件)。予想は毎朝の学習で生成・保存され、試合終了後に必ず答え合わせされます。`
        : (fixtures.length
          // 2026年8月の調査で修正: 旧文言は「AIが毎日追跡しているクラブ」とだけ書いており、
          // 知識収集の対象(UEFA上位100クラブ)全部で予想が出ると読めた。
          // 実際には1回の学習で新規記録するのは上限件数までなので、
          // 「今日は順番が回ってこなかった」場合があることを正直に書く。
          ? `本日の試合${fixtures.length}件の中に、AIが予想を保存している試合はまだありません。AIは追跡172クラブ(欧州上位100+J1・5大リーグ全部)+登録クラブを日替わりの順番で回り、毎朝の学習で1回あたり最大${OWN_PREDICT_LOG_CAP_DISPLAY}件の予想を新しく作ります。そのため「今日はまだ順番が回っていない」ことがあります。オフシーズン中は対象試合そのものが少ないのも正常です。`
          : "本日は対象となる試合がありません。シーズン中は毎朝の学習で、ここにAI予想が並びます。")),
  };
  if (!predictions.length && upcomingReadFailed) {
    payload.upcomingReadFailed = true;
    payload.noteJa = "本日ぶんの予想はありませんでした。AIが予想している「次の試合」は、保存先(Upstash)から読み出せなかったため表示できません(1分ほど待って再読み込みしてください)。";
  }
  cacheSet(cacheKey, payload, upcomingReadFailed ? 60 * 1000 : 5 * 60 * 1000);
  return { status: 200, body: payload };
}

// ---- 2026年8月・精度証明ラウンド④: 学習状態の週次バックアップ出力 ----
// AIの「脳」= 作り直せない学習状態(重み・精度履歴・較正・使用実績・知能レポート)
// をJSONで出力する。GitHub Actions(weekly-backup.yml)が週1回これを取得して
// リポジトリへ保存する。知識アイテム本体は含めない(APIから数日で再収集できる
// 派生データであり、容量が大きいため。この選択も応答に明記して開示する)。
// ---- v101(2026年11月9日): バックアップの「読めなかった」を黙って null にしない ----
//   本番実測: 10/25 の週次バックアップ(リポジトリ backups/)は weights・weightsHistory・calibration・
//   growthLogLatest・agendaLatest が null、精度履歴は30日のうち15日欠落なのに ok:true で保存されていた。
//   原因は読み出し失敗を catch(() => null) で飲み込み、常に ok:true を返していたこと(Actions 側の合格判定は
//   "ok":true の有無だけ)。さらに 11/1 分はコミット自体が無い。
//   直し: ① 読み出しは失敗を投げる MGET(129回の個別 GET → 2〜3回)で行い、失敗したら ok:false ② 中核の
//   キー(重み・成長ログ最新)が無い=空のバックアップは partial:true かつ ok:false で返す(復元に使えないものを
//   「成功」と呼ばない) ③ 何が欠けたかを missing に列挙する。Actions 側(weekly-backup.yml)は partial を失敗
//   扱いにして1回だけ再試行する。
const BACKUP_CORE_KEYS = ["learn:weights", "learn:growthlog:latest"];
async function handleBackupExport() {
  if (!UPSTASH_ENABLED) return { status: 200, body: { ok: false, reasonJa: "Upstash未設定のためバックアップ対象がありません。" } };
  const todayKey = appDateKey();
  const base = new Date(`${todayKey}T00:00:00Z`).getTime();
  const days = [];
  for (let i = 0; i < 30; i++) days.push(new Date(base - i * 86400000).toISOString().slice(0, 10));
  const scalarKeys = ["learn:weights", "learn:apiplan", "learn:calibration:map", "kb:similar:clubs", "knowledge:usage", "learn:growthlog:latest", "learn:intel:report:latest", "learn:agenda:latest", "learn:calibration:model", "learn:weights:challenger", "learn:prekick:gate"];
  const perDayPrefixes = ["learn:accuracy:", "learn:metrics:", "learn:roi:", "learn:intel:"];
  const dayKeys = [];
  for (const prefix of perDayPrefixes) for (const d of days) dayKeys.push(`${prefix}${d}`);
  let scalars, dayValues, weightsHistoryRaw;
  const missing = [];
  try {
    [scalars, dayValues] = await Promise.all([
      upstashMGetJSONStrict(scalarKeys),
      upstashMGetJSONStrict(dayKeys),
    ]);
  } catch (e) {
    const msg = String((e && (e.code || e.message)) || e).slice(0, 120);
    return {
      status: 200,
      body: {
        ok: false, partial: true, error: msg,
        exportedAt: new Date().toISOString(), version: 2,
        reasonJa: `保存先(Upstash)からの読み出しに失敗したため、バックアップを作れませんでした(${msg})。空のバックアップを「成功」として保存しないよう ok:false で返しています。`,
      },
    };
  }
  try {
    weightsHistoryRaw = await upstashCmd(["LRANGE", "learn:weights:history", "-50", "-1"]);
    if (!Array.isArray(weightsHistoryRaw)) weightsHistoryRaw = [];
  } catch (e) { weightsHistoryRaw = null; missing.push("learn:weights:history"); }
  const byKey = {};
  scalarKeys.forEach((k, i) => { byKey[k] = scalars[i] ?? null; });
  const perDay = (prefix) => {
    const out = {};
    const offset = perDayPrefixes.indexOf(prefix) * days.length;
    days.forEach((d, i) => { const v = dayValues[offset + i]; if (v) out[d] = v; });
    return out;
  };
  for (const k of BACKUP_CORE_KEYS) if (byKey[k] === null) missing.push(k);
  const partial = missing.length > 0;
  return {
    status: 200,
    body: {
      ok: !partial,
      partial,
      missing,
      exportedAt: new Date().toISOString(),
      version: 2,
      noteJa: "AIの学習状態(重み・精度/ROI/知能の履歴30日・較正・似たクラブ索引・知識使用実績)のバックアップです。知識アイテム本体は含みません(APIから再収集できる派生データのため。消失時は数日で自動再収集されます)。",
      ...(partial ? { reasonJa: `中核の保存値(${missing.join(" / ")})が読めなかった、または存在しないため、このバックアップは不完全です(ok:false)。保存先の状態を確認してください。` } : {}),
      data: {
        weights: byKey["learn:weights"],
        weightsHistory: Array.isArray(weightsHistoryRaw) ? weightsHistoryRaw.map((s) => { try { return typeof s === "string" ? JSON.parse(s) : s; } catch (e) { return null; } }).filter(Boolean) : null,
        apiplan: byKey["learn:apiplan"], calibration: byKey["learn:calibration:map"],
        calibrationModel: byKey["learn:calibration:model"], // v101 ★4
        challengerWeights: byKey["learn:weights:challenger"], preKickGate: byKey["learn:prekick:gate"], // v103(まだ無ければ null)
        similarClubs: byKey["kb:similar:clubs"], knowledgeUsage: byKey["knowledge:usage"],
        growthLogLatest: byKey["learn:growthlog:latest"], intelReportLatest: byKey["learn:intel:report:latest"], agendaLatest: byKey["learn:agenda:latest"],
        accuracyByDay: perDay("learn:accuracy:"), metricsByDay: perDay("learn:metrics:"), roiByDay: perDay("learn:roi:"), intelByDay: perDay("learn:intel:"),
      },
    },
  };
}

// 2026年8月・優先順位⑤: 「今日の試合検索」で監督名からもチームを検索できる
// ようにするための軽量エンドポイント。今日の試合一覧に登場する全チーム(最大
// 160チーム分)の監督データを毎回先読みするとAPI予算(月間上限あり)を圧迫する
// ため、そうはせず、API-Football自身のサーバー側名前検索(/coachs?search=)を
// クエリが変わるたびオンデマンドで(フロントエンド側でデバウンスした上で)呼ぶ。
// 現所属チームが分かった監督だけを返し、実際にそのチームが今日の試合に含まれる
// かどうかの突き合わせはフロントエンド(mergeCoachMatchedFixtures)側で行う。
async function handleCoachSearch(query) {
  const name = String(query.get("name") || "").trim();
  if (!name || name.length < 2) return { status: 200, body: { found: false, coaches: [] } };

  const cacheKey = `coach-search:${name.toLowerCase()}`;
  const cached = cacheGet(cacheKey);
  if (cached !== undefined) return { status: 200, body: cached };

  try {
    const data = await callApiFootball("/coachs", { search: name });
    const list = data.response || [];
    // API-Footballの/coachsは監督ごとにフラットな{name, photo, career:[...]}を返す
    // (server/learning/features.jsのcomputeCoachCareerで既に確認済みの実際のスキーマ。
    // ネストされた"coach"キーは無い)。career配列の中でendが無いエントリが在任中=現所属。
    const coaches = list
      .map((c) => {
        const career = Array.isArray(c.career) ? c.career : [];
        const current = career.find((entry) => entry && entry.team && !entry.end) || null;
        return {
          name: c.name || null,
          photo: c.photo || null,
          team: current && current.team ? current.team.name : null,
        };
      })
      .filter((c) => c.name && c.team); // 現所属が不明な監督は今日の試合検索には使えないため除外する
    const payload = { found: coaches.length > 0, coaches };
    cacheSet(cacheKey, payload, 60 * 60 * 1000); // 監督の異動は頻繁ではないため1時間キャッシュ
    return { status: 200, body: payload };
  } catch (e) {
    const payload = { found: false, reason: e.code || "error", error: e.message, coaches: [] };
    cacheSetUnlessPerClient(cacheKey, payload, 5 * 60 * 1000, e); // v97
    return { status: 200, body: payload };
  }
}

// Statuses API-Football uses to mark a fixture as fully finished (as opposed to
// not-yet-started, in-play, postponed, cancelled, etc.).
const FINISHED_STATUSES = new Set(["FT", "AET", "PEN"]);
// 結果(スコア)が永久に確定しない状態。保留キューに残すと先頭詰まりの原因になる。
// 延期・中止・放棄・裁定勝ち・不戦勝。dailyJob.js の UNRESOLVABLE_STATUSES と同じ基準。
const UNRESOLVABLE_STATUSES = new Set(["PST", "CANC", "ABD", "AWD", "WO"]);
// 画面に「なぜ答え合わせできないのか」を日本語で出すための対応表
const STATUS_LABELS_JA = {
  NS: "未開始", TBD: "日時未定", "1H": "前半", HT: "ハーフタイム", "2H": "後半",
  ET: "延長", BT: "延長前の休憩", P: "PK戦", SUSP: "一時中断", INT: "中断",
  LIVE: "進行中", FT: "終了", AET: "延長終了", PEN: "PK戦終了",
  PST: "延期", CANC: "中止", ABD: "放棄", AWD: "裁定勝ち", WO: "不戦勝",
  unknown: "状態不明",
};
// 2026年8月・優先順位④: 試合中(ライブ)のステータス一覧。フロントエンド
// (index.html)のFIXTURE_LIVE_STATUSESと意味を揃えてある。
const LIVE_STATUSES = new Set(["1H", "HT", "2H", "ET", "BT", "P", "SUSP", "INT", "LIVE"]);

// Real "before the match" / "after the match" analysis for a specific fixture,
// requested on demand (only when the user clicks to analyze that one match) —
// unlike the today-list, this deliberately does NOT run for every fixture eagerly,
// to keep API quota usage sane (each analysis costs 1-3 extra API-Football calls).
async function handleFixtureAnalysis(query) {
  const id = String(query.get("id") || "").trim();
  if (!id) return { status: 400, body: { found: false, error: "id is required" } };

  const cacheKey = `fixture-analysis:${id}`;
  const cached = cacheGet(cacheKey);
  if (cached) return { status: 200, body: cached };

  try {
    const fixtureData = await callApiFootball("/fixtures", { id });
    const entry = (fixtureData.response || [])[0];
    if (!entry) {
      const payload = { found: false, reason: "fixture_not_found", id };
      cacheSet(cacheKey, payload, 15 * 60 * 1000);
      return { status: 200, body: payload };
    }

    const statusShort = entry.fixture.status ? entry.fixture.status.short : null;
    const base = {
      found: true,
      source: "API-Football",
      fetchedAt: new Date().toISOString(),
      fixture: {
        id: entry.fixture.id,
        date: entry.fixture.date,
        status: statusShort,
        venue: entry.fixture.venue ? entry.fixture.venue.name : null,
        league: entry.league ? entry.league.name : null,
        leagueId: (entry.league && Number.isFinite(Number(entry.league.id))) ? Number(entry.league.id) : null, // v98
        leagueLogo: leagueLogoOf(entry.league), // v104.5: 大会の印
        home: { id: entry.teams.home.id ?? null, name: entry.teams.home.name, logo: teamLogoOf(entry.teams.home) }, // v104.6
        away: { id: entry.teams.away.id ?? null, name: entry.teams.away.name, logo: teamLogoOf(entry.teams.away) },
        score: entry.goals ? { home: entry.goals.home, away: entry.goals.away } : null,
      },
    };
    // ---- v98: サーバーの知識(クラブ宇宙172+動的クラブ)で試合カードの選手データを組み立てる ----
    //   画面内の手書き名簿(11クラブ)をやめ、両チームの調査ファイル(MGET 1回)と選手索引
    //   (プロセス内)から「主力の実測」「怪我」「監督・布陣」「直近5試合」を返す。
    //   外部APIは呼ばない(方針⑥)。追跡対象外のクラブは tracked:false で正直に返し、
    //   候補(view)として記録して翌日以降の夜間収集で取り込む。
    let knowledge = null;
    try {
      await ensurePlayerIndexLoaded(); // v104.1(総点検): 再起動直後でも選手索引を読み込んでから組み立てる
      knowledge = await teamKnowledge.knowledgeForFixture(
        { id: entry.teams.home.id, name: entry.teams.home.name },
        { id: entry.teams.away.id, name: entry.teams.away.name }
      );
    } catch (e) { knowledge = { home: null, away: null, readFailed: true, error: String((e && e.message) || e).slice(0, 80) }; }
    runInBackgroundCtx(async () => {
      try {
        const untracked = [];
        for (const side of ["home", "away"]) {
          const k = knowledge && knowledge[side];
          const t = entry.teams[side];
          // v104.1(総点検): 候補に記録するのは「まだ追跡していないクラブ」だけ(2軍・女子・ユースと、
          //   追跡中の別クラブと同じ名前のチームは候補にしない。画面にもその理由を出す)
          if (k && k.tracked === false && (k.reason === "untracked" || !k.reason) && t && Number.isFinite(Number(t.id)) && t.name) {
            untracked.push({ teamId: Number(t.id), nameEn: t.name, leagueId: base.fixture.leagueId, league: base.fixture.league, country: entry.league ? entry.league.country : null });
          }
        }
        if (untracked.length) await dynamicUniverse.recordSeen(untracked, { source: "view", learnedLeagueIds: learnedComp.LEARNED_LEAGUE_IDS, isStaticTeam: (tid, name) => isStaticUniverseTeam(tid, name) });
      } catch (e) { /* ベストエフォート */ }
    });
    // v98: この試合にAI自身の予想があれば、その根拠(効いた要素・使えたデータ・欠けたデータ)を添える
    let ownBasis = null;
    if (UPSTASH_ENABLED) {
      try {
        const rec = await upstashGetJSON(`learn:ownpred:${entry.fixture.id}`);
        if (rec) ownBasis = buildPredictionBasis(rec);
      } catch (e) { ownBasis = null; }
    }
    base.knowledge = knowledge;
    // v104.1(総点検): 知識(調査ファイル・選手索引)を読み切れなかった応答は長くキャッシュしない。
    //   終了した試合のカードは最長7日キャッシュされるため、一時的な読み出し失敗のまま7日間
    //   「選手データなし」で出続けることがあった。読み切れなかったときは1分で作り直す。
    const knowledgeIncomplete = !!(knowledge && (knowledge.readFailed || knowledge.indexUnavailable));
    const ttlOf = (ms) => (knowledgeIncomplete ? Math.min(ms, 60 * 1000) : ms);
    base.ownBasis = ownBasis;

    if (!FINISHED_STATUSES.has(statusShort) && !LIVE_STATUSES.has(statusShort)) {
      // Not started yet (also covers postponed/cancelled/etc.) — no real
      // in-match or post-match data exists yet, so there is nothing more to
      // fetch from API-Football here. The frontend builds the pre-match preview
      // itself (using our own registered player database for either club, if we
      // have one registered) since there's no reliable real "predicted lineup"
      // feed. We DO, however, log AI-Football's real prediction percentages here
      // so that once this match finishes we can honestly verify whether the
      // AI's prediction was correct (see "AI予測の「本物の記録」システム" above).
      const aiPrediction = await getOrLogPrediction(entry.fixture.id, {
        league: entry.league ? entry.league.name : null,
        leagueId: entry.league ? entry.league.id : null, // v104.5
        homeName: entry.teams.home.name,
        awayName: entry.teams.away.name,
        homeId: entry.teams.home.id ?? null, awayId: entry.teams.away.id ?? null, // v104.6
        kickoff: entry.fixture.date,
      });
      const payload = {
        ...base,
        phase: "upcoming",
        aiPrediction: aiPrediction
          ? {
              homePct: aiPrediction.homePct,
              drawPct: aiPrediction.drawPct,
              awayPct: aiPrediction.awayPct,
              predictedWinner: aiPrediction.predictedWinner,
              loggedAt: aiPrediction.loggedAt,
            }
          : null,
      };
      cacheSet(cacheKey, payload, ttlOf(5 * 60 * 1000)); // short TTL: status can change (kickoff, postponement, etc.)
      return { status: 200, body: payload };
    }

    // 試合中・終了後のどちらも、選手の実評価・実際のイベント(得点・カード等)を
    // 取得する処理は共通(API-Footballは試合中でも部分的な実データを返す)。
    // 2026年8月・優先順位④: 以前は「終了」扱いの場合のみこの実データ取得を行い、
    // 試合中は「これから」と同じ(予想のみ)扱いだった。これを改め、試合中は
    // その時点までの実際の得点・イベント・出場選手の評価を見られるようにする。
    const isFinished = FINISHED_STATUSES.has(statusShort);
    // 第6次監査で発見した欠陥への対応:
    //   この .catch はタイムアウトも予算切れも「空の応答」に化けさせていた。
    //   その結果、**選手評価もイベントも空っぽの「試合後の振り返り」カード**が
    //   完成品として1週間キャッシュされ、その間ずっと再取得できなかった。
    //   取得できたかどうかを覚えておき、キャッシュの寿命と表示に反映する。
    let subFetchFailed = false;
    const [playersData, eventsData] = await Promise.all([
      callApiFootball("/fixtures/players", { fixture: id }).catch(() => { subFetchFailed = true; return { response: [] }; }),
      callApiFootball("/fixtures/events", { fixture: id }).catch(() => { subFetchFailed = true; return { response: [] }; }),
    ]);

    function buildTeamPlayers(teamBlock) {
      if (!teamBlock) return [];
      return (teamBlock.players || [])
        .map((p) => {
          const s = (p.statistics || [])[0] || {};
          const rating = s.games && s.games.rating ? Math.round(parseFloat(s.games.rating) * 100) / 100 : null;
          return {
            name: p.player.name,
            photo: p.player.photo,
            position: s.games ? s.games.position : null,
            minutes: s.games ? s.games.minutes : null,
            rating,
            goals: s.goals ? s.goals.total : null,
            assists: s.goals ? s.goals.assists : null,
            yellowCards: s.cards ? s.cards.yellow : null,
            redCards: s.cards ? s.cards.red : null,
          };
        })
        .filter((p) => p.minutes !== null && p.minutes > 0) // exclude unused substitutes (no real data to show)
        .sort((a, b) => (b.rating || 0) - (a.rating || 0));
    }
    const teams = playersData.response || [];
    const homeTeamBlock = teams.find((t) => t.team && t.team.name === entry.teams.home.name) || teams[0];
    const awayTeamBlock = teams.find((t) => t.team && t.team.name === entry.teams.away.name) || teams[1];
    const homePlayers = buildTeamPlayers(homeTeamBlock);
    const awayPlayers = buildTeamPlayers(awayTeamBlock);

    // 利用者目線ラウンド: 「選手評価データがありません」だけでは、待てば出るのか
    // 永遠に出ないのか利用者に分からない。空である理由を機械的に区別して添える。
    //   ・取得失敗(予算切れ・通信) → 開き直せば再取得される(dataIncompleteNoteJaも参照)
    //   ・取得成功なのに空 → API-Football側がこの試合の選手統計を提供していない
    //     (親善試合・一部の大会では提供されない。提供され次第自動で表示される)
    const playersUnavailableReasonJa = (!homePlayers.length && !awayPlayers.length)
      ? (subFetchFailed
        ? "選手評価の取得に失敗しました(APIの利用上限・通信の問題)。時間をおいてこの画面を開き直すと自動で再取得します。"
        : "データ提供元(API-Football)がこの試合の選手評価を提供していません。親善試合や一部の大会では選手のレーティングが提供されないことがあり、これは蓄積不足ではなくデータ提供元側の範囲の問題です。主要リーグの公式戦では提供されます。")
      : null;

    const events = (eventsData.response || []).map((e) => ({
      minute: e.time ? e.time.elapsed : null,
      extra: e.time ? e.time.extra : null,
      team: e.team ? e.team.name : null,
      player: e.player ? e.player.name : null,
      assist: e.assist ? e.assist.name : null,
      type: e.type,
      detail: e.detail,
    }));

    if (!isFinished) {
      // 試合中: あくまで「今まさに分かっている実データ」であり、最終結果では
      // ないため、AI予測の答え合わせ(resolvePrediction)はまだ行わない。
      // 状況が刻々と変わるため、キャッシュも60秒と短くする。
      const payload = {
        ...base,
        phase: "live",
        homePlayers,
        awayPlayers,
        events,
        elapsed: entry.fixture.status ? entry.fixture.status.elapsed : null,
        playersUnavailableReasonJa,
      };
      cacheSet(cacheKey, payload, ttlOf(60 * 1000));
      return { status: 200, body: payload };
    }

    // If we logged a real prediction for this fixture while it was still upcoming,
    // resolve it now against the real final score (honest win/draw/loss check).
    // If it was already resolved (e.g. via the "今日の試合"一覧 sweep) or was never
    // logged at all, this just returns the existing/absent record — no double counting.
    const scoreForResolve = entry.goals || {};
    await resolvePrediction(entry.fixture.id, scoreForResolve.home, scoreForResolve.away);
    const predictionRecord = await upstashGetJSON(`pred:${entry.fixture.id}`);

    const payload = {
      ...base,
      phase: "finished",
      homePlayers,
      awayPlayers,
      events,
      playersUnavailableReasonJa,
      motmHome: homePlayers[0] || null,
      motmAway: awayPlayers[0] || null,
      aiPredictionResult: predictionRecord && predictionRecord.resolved
        ? {
            predictedWinner: predictionRecord.predictedWinner,
            actualWinner: predictionRecord.actualWinner,
            correct: predictionRecord.correct,
            homePct: predictionRecord.homePct,
            drawPct: predictionRecord.drawPct,
            awayPct: predictionRecord.awayPct,
          }
        : null,
    };
    // 第6次監査での修正:
    //   「終了した試合のデータは変わらないので長期キャッシュしてよい」は、
    //   **データが完全に取れている場合にだけ**成り立つ。選手評価やイベントの
    //   取得に失敗したまま1週間キャッシュすると、その間ずっと中身が空の
    //   振り返りカードが出続け、再取得の機会が無い。
    //   取得に失敗していたら短いキャッシュにして、次のアクセスでやり直す。
    if (subFetchFailed) {
      payload.dataIncomplete = true;
      payload.dataIncompleteNoteJa = "選手評価・試合イベントの取得に失敗したため、この振り返りは一部が欠けています(時間をおいて開き直すと再取得します)。";
      cacheSet(cacheKey, payload, ttlOf(5 * 60 * 1000));
    } else {
      cacheSet(cacheKey, payload, ttlOf(7 * 24 * 60 * 60 * 1000));
    }
    return { status: 200, body: payload };
  } catch (e) {
    const payload = { found: false, reason: e.code || "error", error: e.message };
    cacheSetUnlessPerClient(cacheKey, payload, 5 * 60 * 1000, e); // v97: 利用者固有の上限エラーは共有キャッシュに入れない
    return { status: 200, body: payload };
  }
}

// ---- ユーザーがサイトを訪れなくても学習が進むための「自動収集」エンドポイント ----
// なぜ必要か: これまでの予測の記録・解決は「誰かが実際にそのページを開いた時」に
// しか動かない(ユーザーのアクセスがトリガー)。しかし「ログインしなくても自動で
// 記録が貯まってほしい」という要望に応えるには、誰も見ていなくても定期的に
// 「今日の未記録の試合を記録する」「終わっているはずの試合を確認して確定する」を
// 実行してくれる仕組みが要る。このエンドポイントを外部の無料cronサービス(または
// このセッションのスケジュール機能)から定期的に叩いてもらうことで、Renderの
// サーバー自体に常駐タイマーを置かなくても実現できる(無料プランはアイドル時に
// スリープするため、こうして外部から定期的にアクセスされること自体がスリープ
// 復帰のきっかけにもなり好都合)。
// API-Footballの無料枠(1日100リクエスト)を使い切らないよう、1回の実行あたりの
// 新規記録・解決チェック件数には上限を設けている。
// ============================================================================
// 2026年8月7日のセキュリティ監査で判明した「コスト攻撃」への対処
// ----------------------------------------------------------------------------
//   /api/match-analysis は1リクエストで最大11回、/api/fixtures/analysis は3回、
//   /api/coach-search は4回、API-Football を呼ぶ。
//   レート制限は30回/分/IPしかないため、1つのIPが10秒ほどで300回超を発生させられ、
//   1日の契約枠(7,500)を短時間で使い切らせることができた。
//   「取得量を減らす」のではなく、**1つのIPが1日に使える回数** に上限を設ける。
//   通常の利用者は1日にこの数を超えない(超えたら理由を日本語で返す)。
const PER_IP_HEAVY_CALLS_PER_DAY = parseInt(process.env.PER_IP_HEAVY_CALLS_PER_DAY, 10) || 120;

// ---- 2026年8月7日・第6次監査での作り直し(見積り課金 → 実測課金) ----
//   最初の実装は「/api/match-analysis は11回ぶん」のように **固定の見積り** を
//   前払いさせるものだった。これには3つの実害があった。
//     (1) クラブ名が空・同一クラブ・長すぎるなど **外部APIを1回も呼ばない
//         入力エラー** でも11回ぶん引かれる。利用者が打ち間違えを11回すると
//         その日の分析ができなくなる(100問検証で実際に3問が弾かれた)。
//     (2) キャッシュに当たって外部APIを1回も呼ばない場合も11回ぶん引かれる。
//     (3) 逆に、見積りに入れ忘れたエンドポイントは何回呼んでも0として扱われる。
//   「見積り」はでっち上げの一種なので、**実際に外部APIを何回呼んだかを数えて、
//   終わってから引く** 方式に作り直した。取得量は1回も減らしていない
//   (最終方針③「精度>コスト・取得量の削減は禁止」に適合)。
//
//   仕組み: リクエスト処理の全体を AsyncLocalStorage の中で走らせ、
//   callApiFootball が呼ばれるたびに、そのリクエストの箱の中で1つ数える。
//   応答を返し終わった時点で、その実測値をIPごとの本日の使用量に足す。
//   裏で走る学習・答え合わせ(jobCall)は利用者の負担にしない。
const heavyCtx = new AsyncLocalStorage();
let heavyIpDailyBudget = { day: null, counts: new Map() };
function heavyBudgetToday() {
  const today = appDateKey();
  if (heavyIpDailyBudget.day !== today) heavyIpDailyBudget = { day: today, counts: new Map() };
  return heavyIpDailyBudget.counts;
}
// 外部APIを1回使ったことを、いま処理中のリクエストに記録する(利用者の呼び出しのみ)
// ---- v97(全体監査): 処理中(未課金)の回数も上限判定に含める ----
//   課金は「応答を返し終わってから」なので、同じ端末が同時に多数のリクエストを投げると、
//   どれもまだ課金されておらず全部が上限判定を通り抜けていた(30回/分 × 最大11回 = 1分で
//   300回超の契約枠消費が可能)。処理中の回数を端末ごとに持ち、判定ではこれも足す。
const heavyInflight = new Map(); // 端末キー -> 処理中(未課金)の外部API回数
function noteHeavyApiCall() {
  const store = heavyCtx.getStore();
  if (store && !store.jobOnly) {
    store.apiCalls++;
    if (store.ip) heavyInflight.set(store.ip, (heavyInflight.get(store.ip) || 0) + 1);
  }
}
// どのエンドポイントが実際に外部APIを使ったかは、決め打ちの表ではなく **実測で覚える**。
// (表を手で維持すると必ず古くなる。実測なら、後から足した画面も自動で対象になる)
const heavyPathObserved = new Map(); // pathname -> これまでに観測した最大の外部API回数
function isObservedHeavyPath(pathname) {
  return (heavyPathObserved.get(pathname) || 0) > 0;
}
function heavyLimitMessageJa(limit) {
  const cap = (Number.isFinite(limit) && limit > 0) ? limit : PER_IP_HEAVY_CALLS_PER_DAY; // v93: レーン別の上限を文面にも反映
  return `この端末からの外部データ取得が本日の上限(${cap}回)に達しました。`
    + `翌日(日本時間0時)に自動で戻ります。1人の利用で契約枠を使い切ってしまうと、`
    + `他の方の分析も止まってしまうための保護です。`;
}
function heavyBudgetExceeded(ip, limit) {
  const counts = heavyBudgetToday();
  const cap = (Number.isFinite(limit) && limit > 0) ? limit : PER_IP_HEAVY_CALLS_PER_DAY; // v93
  const key = ip || "unknown";
  return (counts.get(key) || 0) + (heavyInflight.get(key) || 0) >= cap; // v97: 処理中の回数も含める
}
// 受付時の判定: すでに本日の上限に達していて、かつ **実際に外部APIを使う画面** のときだけ断る。
// 前払いはしないので、入力エラーやキャッシュ命中では1回も引かれない。
// 軽い画面(/api/health など)は巻き添えで止めない。
function heavyBudgetPrecheck(ip, pathname, limit) {
  const counts = heavyBudgetToday();
  const used = (counts.get(ip || "unknown") || 0) + (heavyInflight.get(ip || "unknown") || 0); // v97: 処理中も含める
  const cap = (Number.isFinite(limit) && limit > 0) ? limit : PER_IP_HEAVY_CALLS_PER_DAY; // v93: レーン別の上限
  if (used >= cap && isObservedHeavyPath(pathname)) {
    return {
      allowed: false,
      usedToday: used,
      messageJa: heavyLimitMessageJa(cap),
    };
  }
  return { allowed: true, usedToday: used };
}
// 裏で走る処理(自己修復・毎日の学習・答え合わせ)は、利用者の使用量に数えない。
// 呼び出し元がリクエスト処理の中でも、専用の箱に入れ替えて走らせる。
function runInBackgroundCtx(fn) {
  return heavyCtx.run({ apiCalls: 0, jobOnly: true, ip: null }, () => {
    try { return Promise.resolve(fn()).catch(() => {}); } catch (e) { return Promise.resolve(); }
  });
}
// 応答を返し終わってから、実際に使った回数だけ引く
const HEAVY_BUDGET_MAX_IPS = 20000; // このファイルの他の表(rateBuckets等)と同じ考え方の上限
function chargeHeavyBudget(ip, calls, pathname) {
  // v97: 処理中として数えていたぶんを解放してから、確定した使用量として足す
  if (ip && calls > 0) {
    const left = (heavyInflight.get(ip) || 0) - calls;
    if (left <= 0) heavyInflight.delete(ip); else heavyInflight.set(ip, left);
  }
  if (!calls || calls <= 0) return;
  const counts = heavyBudgetToday();
  const key = ip || "unknown";
  counts.set(key, (counts.get(key) || 0) + calls);
  // 監査の指摘: この表だけ上限が無く、10万人が来た日は日付が変わるまで
  // 全員ぶんを持ち続けていた(512MBのメモリに対して無視できない)。
  // あふれたら、使用量の少ない順に捨てる(上限に近い人ほど守る価値がある)。
  if (counts.size > HEAVY_BUDGET_MAX_IPS) {
    const sorted = [...counts.entries()].sort((a, b) => a[1] - b[1]);
    const drop = counts.size - Math.floor(HEAVY_BUDGET_MAX_IPS * 0.9);
    for (let i = 0; i < drop; i++) counts.delete(sorted[i][0]);
  }
  if (pathname) heavyPathObserved.set(pathname, Math.max(heavyPathObserved.get(pathname) || 0, calls));
}

const AUTO_COLLECT_LOG_CAP = 3; // 1回の実行で新規に記録する試合数の上限
// ---- 2026年8月7日・本番実測で判明した「答え合わせが追いつかない」の修正 ----
//   実測: pending 18件 → 22件、resolved 0、45時間ぶん1件も答え合わせされていない。
//   照合枠8件をすべて「日程変更でNSに戻った試合」に食われ、その後ろに並ぶ
//   終了済みの試合に一度も到達していなかった。しかも1回の実行で3件を新規記録
//   するため、**列は縮むどころか毎回伸びていた**。
//
//   API-Football の /fixtures は ids=1-2-3... で **1リクエストに20件** まとめて
//   問い合わせできる。1件1リクエストをやめれば、同じAPI消費のまま照合できる
//   件数を8件→60件に増やせる(最終方針③「精度>コスト・取得量は減らさない」に適合)。
const AUTO_COLLECT_RESOLVE_CAP = Number(process.env.AUTO_COLLECT_RESOLVE_CAP) || 60; // 1回の実行で照合を試みる件数
const AUTO_COLLECT_IDS_PER_CALL = 20; // /fixtures?ids= に一度に渡せる試合ID数(APIの仕様上限)
const AUTO_COLLECT_RESOLVE_MIN_AGE_MS = 2 * 60 * 60 * 1000; // キックオフから2時間経っていない試合は「まだ終わっていない可能性が高い」としてスキップ
// 記録上のキックオフからこれだけ経っても結果が確定しない試合は諦める
// (延期の繰り返し・データ提供元での取り消しなど。列に永久に居座らせない)
const PENDING_MAX_AGE_MS = Number(process.env.PENDING_MAX_AGE_MS) || 14 * 24 * 60 * 60 * 1000;

async function handleAutoCollectPredictions(opts) {
  if (!UPSTASH_ENABLED) {
    return { status: 200, body: { ok: true, upstashConfigured: false, logged: 0, resolved: 0, note: "Upstash未設定のため何もしていません" } };
  }

  let logged = 0;
  let resolved = 0;
  let evicted = 0;
  let skippedNoData = 0;
  let pendingLenBefore = null;
  let pendingLenAfter = null;
  let rotated = 0;
  const statusTally = {};   // どの状態の試合が何件あったか(なぜ解決しないのかの証拠)
  const notes = [];
  const startedAt = new Date().toISOString();

  // フェーズ1: 保留中(まだ結果が確定していない)の予測を、実際の試合結果と突き合わせる。
  // 「今日の試合」一覧のスイープでは対応できない“前日以前にキックオフした試合”もここで拾える。
  //
  // ---- 2026年8月7日・本番実測で判明した構造的な詰まりの修正 ----
  //   旧実装は「列の先頭から1件ずつ、1件1リクエスト、最大8件」だった。
  //   実測ではその8件がすべて「日程変更でNSに戻った試合」で埋まり、
  //   後ろに並ぶ **終了済みの試合に一度も到達していなかった**(45時間0件)。
  //   さらに1回の実行で3件を新規記録するため、列は毎回伸びていた。
  //
  //   直し方(推測ではなく、実測した詰まり方に対する構造的な対処):
  //     ① 先頭から順ではなく、**キックオフが古い順**に見る
  //        (=終わっている可能性が最も高いものから照合する)
  //     ② キックオフがまだ先の試合は、APIを呼ばずに最初から除外する
  //        (日程変更を反映済みなので、ここで枠を1つも使わない)
  //     ③ /fixtures?ids=a-b-c で **20件を1リクエスト** にまとめる
  //        (同じAPI消費で照合できる件数が8件→60件になる)
  try {
    const pendingIds = (await upstashCmd(["LRANGE", "pred:pending", "0", "-1"])) || [];
    pendingLenBefore = pendingIds.length;

    // ---- ①②: 記録を読み、照合すべきものだけを「古い順」に並べる ----
    // 2026年8月8日: 保留中の記録を **1件ずつ読んでいた** ため、
    // 60件で60往復していた(実測で処理時間の97%が往復に消えていた)。
    // 読む内容は同じまま、まとめて1回で読む。
    const preloaded = new Map();
    if (pendingIds.length) {
      const rows = await upstashCmdBatch(pendingIds.map((id) => ["GET", `pred:${id}`]));
      pendingIds.forEach((id, i) => {
        const raw = rows[i];
        let parsed = null;
        // 検証で判明: まとめ読みの戻り値は、環境によって
        // 「JSON文字列」のことも「すでに解釈済みのオブジェクト」のこともある。
        // JSON.parse だけを前提にすると、後者の環境で全件が「記録なし」に見え、
        // 答え合わせが1件も進まなくなる(upstashGetJSON は両方を扱えていた)。
        if (raw !== null && raw !== undefined) {
          if (typeof raw === "object") parsed = raw;
          else { try { parsed = JSON.parse(raw); } catch (e) { parsed = null; } }
        }
        preloaded.set(String(id), parsed);
      });
    }
    const candidates = [];
    let awaitingKickoff = 0;
    // まとめ読みで解決済みだった分は、まとめて待ち行列から外す(往復を増やさない)
    const evictCmds = [];
    for (const idStr of pendingIds) {
      const record = preloaded.has(String(idStr))
        ? preloaded.get(String(idStr))
        : await upstashGetJSON(`pred:${idStr}`);
      if (record && record.resolved) {
        // 解決済みなのに残っている=LREMの取りこぼし。ここで確実に外す(APIは使わない)
        evictCmds.push(["LREM", "pred:pending", "0", String(idStr)]);
        evicted++;
        notes.push(`pending evicted (fixture ${idStr} already resolved)`);
        continue;
      }
      if (!record) {
        // 本体が読めない。Upstashの一時的な失敗でも null が返るため、
        // 即座には消さず「連続で読めなかった回数」を数え、3回でようやく諦める。
        const missKey = `pred:pendingmiss:${idStr}`;
        let miss = 0;
        try {
          miss = Number(await upstashCmd(["INCR", missKey])) || 0;
          await upstashCmd(["EXPIRE", missKey, "604800"]).catch(() => {});
        } catch (e) { miss = 0; }
        if (miss >= 3) {
          await upstashCmd(["LREM", "pred:pending", "0", String(idStr)]).catch(() => {});
          await upstashCmd(["DEL", missKey]).catch(() => {});
          evicted++;
          notes.push(`pending evicted (fixture ${idStr} record missing ${miss}x)`);
        }
        continue;
      }
      // 検証での指摘: 「連続で読めなかった回数」と書きながら、成功しても
      //   カウンターを消していなかった。数週間おきの一時的な失敗が3回積もるだけで、
      //   健全な予測が保留リストから外され、二度と答え合わせされなくなる。
      //   読めた時点で必ず消す(=本当に「連続」でのみ諦める)。
      evictCmds.push(["DEL", `pred:pendingmiss:${idStr}`]);
      const kickMs = record.kickoff ? Date.parse(record.kickoff) : NaN;
      if (Number.isFinite(kickMs) && (Date.now() - kickMs) < AUTO_COLLECT_RESOLVE_MIN_AGE_MS) {
        awaitingKickoff++;   // まだ試合中/開始前。APIを1回も使わずに見送る
        continue;
      }
      candidates.push({ idStr: String(idStr), record, kickMs: Number.isFinite(kickMs) ? kickMs : 0 });
    }
    // まとめて出せる後片づけを、ここで1回にまとめて送る
    if (evictCmds.length) await upstashCmdBatch(evictCmds);
    // 古い試合ほど「もう終わっている」ので、そこから照合する
    candidates.sort((a, b) => a.kickMs - b.kickMs);
    if (candidates.length > AUTO_COLLECT_RESOLVE_CAP) {
      notes.push(`resolve cap reached (${AUTO_COLLECT_RESOLVE_CAP} / due ${candidates.length})`);
    }
    const targets = candidates.slice(0, AUTO_COLLECT_RESOLVE_CAP);
    notes.push(`due for check ${candidates.length} / awaiting kickoff ${awaitingKickoff}`);

    // ---- ③: 20件ずつまとめて問い合わせる ----
    for (let i = 0; i < targets.length; i += AUTO_COLLECT_IDS_PER_CALL) {
      const chunk = targets.slice(i, i + AUTO_COLLECT_IDS_PER_CALL);
      let entries = null;
      try {
        const data = chunk.length === 1
          ? await callApiFootball("/fixtures", { id: chunk[0].idStr }, { jobCall: true })
          : await callApiFootball("/fixtures", { ids: chunk.map((c) => c.idStr).join("-") }, { jobCall: true });
        entries = data.response || [];
      } catch (e) {
        notes.push(`resolve batch failed (${chunk.length} fixtures): ${e.message}`);
        if (e && e.code === "BUDGET_EXHAUSTED") { notes.push("API budget exhausted; stopping resolve phase"); break; }
        continue;   // このかたまりは次回に回す(列の順番は変えない)
      }
      const byId = new Map();
      for (const en of entries) {
        if (en && en.fixture && en.fixture.id !== undefined) byId.set(String(en.fixture.id), en);
      }
      // ---- 二重計上を防ぐ鍵を、このチャンクぶんまとめて取る ----
      //   1件ずつ SET NX していたため、60件で60往復していた。
      //   鍵の意味(最初に取れた1つだけが数えてよい)は変えていない。
      const claimedLocks = new Set();
      {
        const finished = chunk.filter((c) => {
          const e = byId.get(String(c.idStr));
          const st = e && e.fixture && e.fixture.status ? e.fixture.status.short : null;
          return e && FINISHED_STATUSES.has(st) && e.goals;
        });
        if (finished.length) {
          const nowIso = new Date().toISOString();
          const claims = await upstashCmdBatchDetailed(finished.map((c) =>
            ["SET", `pred:resolvelock:${c.idStr}`, nowIso, "NX", "EX", "86400"]));
          finished.forEach((c, i) => {
            const cl = claims[i] || { determined: false, result: null };
            // 判定できた: "OK" なら自分が最初 → 数える / null なら既にある → 数えない
            // 判定できなかった: 通信が失敗した → 数える側に倒す(永久な取りこぼしを防ぐ)
            const may = cl.determined ? (cl.result === "OK" || cl.result === true) : true;
            if (may) claimedLocks.add(String(c.idStr));
          });
        }
      }
      for (const c of chunk) {
        const idStr = c.idStr;
        const record = c.record;
        const entry = byId.get(idStr);
        try {
          // ---- 先頭詰まりの修正(2/3): APIから消えた試合ID ----
          //   シーズン移行やID振り直しで /fixtures?id=… が空になる試合がある。
          //   従来はここで continue するだけで、そのIDは永久に先頭に居座っていた。
          if (!entry || !entry.fixture) {
            const attempts = (Number(record.resolveAttempts) || 0) + 1;
            record.resolveAttempts = attempts;
            await upstashSetJSON(`pred:${idStr}`, record).catch(() => {});
            if (attempts >= 3) {
              await upstashCmd(["LREM", "pred:pending", "0", String(idStr)]).catch(() => {});
              evicted++;
              notes.push(`pending evicted (fixture ${idStr} not found ${attempts}x)`);
            } else {
              notes.push(`fixture ${idStr} not found (${attempts}/3)`);
            }
            continue;
          }
          const statusShort = entry.fixture.status ? entry.fixture.status.short : null;
          // ---- 先頭詰まりの修正(3/3): 結果が永久に出ない試合 ----
          //   延期(PST)・中止(CANC)・放棄(ABD)・裁定勝ち(AWD)・不戦勝(WO)は
          //   スコアが出ないため FINISHED_STATUSES に入らず、永久に残っていた。
          if (UNRESOLVABLE_STATUSES.has(statusShort)) {
            await upstashCmd(["LREM", "pred:pending", "0", String(idStr)]).catch(() => {});
            evicted++;
            notes.push(`pending evicted (fixture ${idStr} ${statusShort})`);
            continue;
          }
          statusTally[statusShort || "unknown"] = (statusTally[statusShort || "unknown"] || 0) + 1;
          if (FINISHED_STATUSES.has(statusShort) && entry.goals) {
            // 2026年8月8日: 記録は既に読み込み済みなので渡す(往復を1回減らす)。
            // 二重計上を防ぐ鍵も、このチャンクぶんをまとめて取ってある。
            const r = await resolvePrediction(idStr, entry.goals.home, entry.goals.away, {
              record,
              mayCount: claimedLocks.has(String(idStr)),
            });
            if (r) resolved++;
            continue;
          }
          // まだ終わっていない試合。日程変更を記録に反映しておけば、
          // 次回はキックオフ前として **APIを1回も使わずに** 見送れる。
          const apiDate = entry.fixture.date ? Date.parse(entry.fixture.date) : NaN;
          const recordedKick = record.kickoff ? Date.parse(record.kickoff) : NaN;
          if (Number.isFinite(apiDate) && Number.isFinite(recordedKick) && apiDate > recordedKick + 60 * 1000) {
            record.kickoff = entry.fixture.date;
            await upstashSetJSON(`pred:${idStr}`, record).catch(() => {});
            notes.push(`fixture ${idStr} rescheduled to ${entry.fixture.date} (${statusShort})`);
          }
          const ageMs = Number.isFinite(recordedKick) ? Date.now() - recordedKick : 0;
          if (ageMs > PENDING_MAX_AGE_MS) {
            await upstashCmd(["LREM", "pred:pending", "0", String(idStr)]).catch(() => {});
            evicted++;
            notes.push(`pending evicted (fixture ${idStr} still ${statusShort} after ${Math.round(ageMs / 86400000)} days)`);
            continue;
          }
          // 最後尾へ回す。古い順に見る方式でも、同じ試合ばかり先に来ないようにする。
          await upstashCmd(["LREM", "pred:pending", "0", String(idStr)]).catch(() => {});
          await upstashCmd(["RPUSH", "pred:pending", String(idStr)]).catch(() => {});
          rotated++;
        } catch (e) {
          notes.push(`resolve check failed for fixture ${idStr}: ${e.message}`);
        }
      }
    }
  } catch (e) {
    notes.push("resolve phase error: " + e.message);
  }

  // フェーズ2: 今日の試合一覧から、まだ記録していない今後の試合を少数だけ新規に記録する。
  // handleFixturesToday()を再利用することで、キャッシュ・除外リーグ(ユース/女子など)の
  // ロジックを重複させない。
  try {
    const todayResult = await handleFixturesToday(new URLSearchParams(), { jobCall: true });
    // 2026年8月の調査で発見: found:false(APIキー未設定・取得失敗)でも
    // fixtures が空配列として扱われ、「何も記録できなかった」ことが
    // 成功と区別できないまま ok:true で返っていた。理由を残す。
    if (todayResult.body && todayResult.body.found === false) {
      notes.push("log phase skipped: 今日の試合一覧を取得できませんでした" + (todayResult.body.noteJa ? ` (${todayResult.body.noteJa})` : ""));
    }
    const fixtures = (todayResult.body && todayResult.body.fixtures) || [];
    const upcoming = fixtures.filter((f) => f.status === "NS");
    let attempted = 0;
    for (const f of upcoming) {
      if (attempted >= AUTO_COLLECT_LOG_CAP) { notes.push(`log cap reached (${AUTO_COLLECT_LOG_CAP})`); break; }
      const existing = await upstashGetJSON(`pred:${f.id}`);
      if (existing) continue; // 既に記録済み
      // 2026年8月の調査で発見した「毎回同じ3試合で枠を使い切る」問題の修正:
      //   親善試合など API-Football が /predictions を持たない試合は
      //   getOrLogPrediction が null を返し、**何も保存されない**。
      //   そのため次回の実行でも同じ試合が先頭に来て再び枠(1日最大12件)を
      //   使い切り、後ろの試合は永久に記録されなかった。
      //   「データが無かった」ことを短期の目印として残し、当日は再挑戦しない。
      const noData = await upstashCmd(["GET", `pred:nodata:${f.id}`]).catch(() => null);
      if (noData) { skippedNoData++; continue; }
      attempted++;
      const rec = await getOrLogPrediction(f.id, {
        league: f.league || null,
        leagueId: f.leagueId ?? null, // v104.5
        homeName: f.home ? f.home.name : null,
        awayName: f.away ? f.away.name : null,
        homeId: f.home ? (f.home.id ?? null) : null, awayId: f.away ? (f.away.id ?? null) : null, // v104.6
        kickoff: f.date,
      }, { jobCall: true });
      if (rec) logged++;
      else {
        await upstashCmd(["SET", `pred:nodata:${f.id}`, new Date().toISOString(), "EX", "72000"]).catch(() => {});
        notes.push(`no prediction data from API for fixture ${f.id}`);
      }
    }
  } catch (e) {
    notes.push("log phase error: " + e.message);
  }

  try {
    pendingLenAfter = Number(await upstashCmd(["LLEN", "pred:pending"]));
    if (!Number.isFinite(pendingLenAfter)) pendingLenAfter = null;
  } catch (e) { pendingLenAfter = null; }

  // 第6次監査で発見した誤りの修正:
  //   両方のフェーズが例外で落ちても ok:true を返していたため、
  //   これを叩くcronの監視から見ると「毎回成功している」ようにしか見えず、
  //   障害が何日でも見過ごされる状態だった。エラーが起きたかどうかを
  //   ok に反映し、監視が気づけるようにする。
  // 第7次監査で発見した、第6次の修正そのものの行き過ぎを是正:
  //   `/error/i` は個々の試合の注記(「resolve check failed for fixture …」)にも
  //   一致するため、8件中1件だけAPIが失敗して残り7件は正常に処理できた日でも
  //   ok:false になっていた。呼び出し元のGitHub Actionsはこれを致命的失敗として
  //   **エンドポイントをもう一度叩き**(さらにAPIを消費し)、最後は失敗通知を出す。
  //   ここで報告すべきは「処理そのものが立ち上がらなかった」ことだけにする。
  //   個々の試合の失敗は notes に残るので、情報が消えるわけではない。
  const hadFatalError = notes.some((n) => /^(resolve|log) phase error:/.test(n));
  // ---- 2026年8月・「正答率が何日も動かない」への回答責任 ----
  //   これまで、この処理が実際に走ったかどうかを外から確かめる方法が
  //   まったく無かった(GitHub Actionsのログを見るしかない)。
  //   実行のたびに記録を残し、/api/accuracy-stats から見えるようにする。
  //   これで「cronが止まっている」のか「試合がまだ終わっていない」のかを
  //   推測ではなく実測で区別できる。
  const runRecord = {
    at: new Date().toISOString(), startedAt,
    trigger: opts && opts.trigger ? opts.trigger : "request",
    ok: !hadFatalError, logged, resolved, evicted, skippedNoData, rotated,
    // どの状態の試合を何件見たか。これが無かったせいで
    //「8件見て0件解決」の理由を突き止めるのに丸1往復かかった。
    statusTally,
    pendingLenBefore, pendingLenAfter,
    notes: notes.slice(0, 20),
  };
  await upstashSetJSON("pred:autocollect:lastrun", runRecord).catch(() => {});
  cache.delete("accuracy-stats"); // v94: 答え合わせが進んだ直後は実績表示のキャッシュを捨てる(次の表示で最新に)
  await upstashCmd(["LPUSH", "pred:autocollect:log", JSON.stringify(runRecord)]).catch(() => {});
  await upstashCmd(["LTRIM", "pred:autocollect:log", "0", "29"]).catch(() => {});
  return {
    status: 200,
    body: {
      ok: !hadFatalError, upstashConfigured: true, logged, resolved,
      // 2026年8月の調査で追加した可観測性。「正答率が動かない」ときに
      // 保留キューが詰まっているのかどうかを、外から数字で確認できるようにする。
      evicted, skippedNoData, rotated, statusTally, pendingLenBefore, pendingLenAfter,
      ranAt: runRecord.at,
      notes,
    },
  };
}

// ============================================================================
// 2026年8月7日・予測の答え合わせを GitHub Actions に依存させないための自己修復
// ----------------------------------------------------------------------------
// 実際に起きたこと:
//   手動実行した Predictions Auto-Collect が
//     「The job was not acquired by Runner of type hosted even after
//       multiple attempts」
//     「Internal server error. Correlation ID: ...」
//   で15分待たされた末に失敗した。**GitHub側で実行機が確保できなかった**ため、
//   ワークフローの中身(curl)は一行も動いていない。
//   設定ミスでもコードのバグでもなく、こちらから直せない外部要因である。
//
// つまり「毎日必ず起きなければならない処理」を、こちらで制御できない
// 外部のスケジューラ1本に預けていたことが、そもそもの設計上の弱点だった。
// (これ以前にも、定時実行が3時間42分遅れた実測がある)
//
// 対処: サーバー自身が「最後に答え合わせをしてから何時間経ったか」を見て、
// 古すぎる場合だけ、利用者のリクエストのついでに **裏で** 実行する。
//   ・利用者を待たせない(応答を返してから走る)
//   ・1回あたりの処理量は従来と同じ上限(照合8件・記録3件)なのでAPI消費は増えない
//   ・複数インスタンスでも二重に走らないよう Redis の NX ロックで守る
//   ・GitHub Actions が動いている間は「まだ新しい」ので何もしない(二重実行しない)
// ============================================================================
let autoSweepInFlight = false;
let autoSweepLastCheckedAt = 0;
// 何分おきに「古くなっていないか」を確認するか(Redis読み出しを増やしすぎない)
const AUTO_SWEEP_CHECK_INTERVAL_MS = Number.isFinite(Number(process.env.AUTO_SWEEP_CHECK_INTERVAL_MS))
  ? Number(process.env.AUTO_SWEEP_CHECK_INTERVAL_MS) : 10 * 60 * 1000;
// ---- 2026年8月7日・本番実測を受けた見直し ----
//   実測: 直前の自動照合の trigger が "self-heal" だった=**GitHub Actions は
//   9時間以上まったく動いていなかった**。9時間に1回では、1回の実行で新規記録
//   3件・照合0件という日には列が伸びる一方になる。
//   自己修復の間隔を1時間に縮める(NXロックも1時間なので二重には走らない)。
//   1回の処理量は照合の問い合わせ数回・記録3件で、APIの1日予算(7,500)に対して
//   十分小さい。取得量を減らすのではなく、**動く回数を増やして追いつかせる**。
const AUTO_SWEEP_STALE_MS = Number(process.env.AUTO_SWEEP_STALE_MS) || 60 * 60 * 1000;

// ================================================================
// 2026年8月19日・v57「スタメン確定ウォッチ」
//   利用者のアクセスをきっかけに、キックオフ10〜70分前の対象試合について
//   ①確定スタメン ②直前の市場オッズ を取り、学習済みブレンド比率で
//   「直前版の判定」を record.preKick に記録する(裏で実行・応答は遅らせない)。
//   **朝の予想は書き換えない**(対決の公平性と学習の整合性。lineupWatch.js参照)。
//   Redisコマンド節約: キックオフ表は30分ごとに1回だけ作り直し、
//   窓内の試合が無い時間帯は1コマンドも使わない。
// ================================================================
// ---- v75(2026年9月1日・利用者の指示「直前オッズ効果の計測が0件のまま」への修正) ----
//   根本原因: この観測は「利用者のアクセス」だけがきっかけだった(下のフックは
//   リクエスト時のみ)。キックオフ前にサイトを誰も開かない日は、サーバーが
//   起きていても観測が一度も走らず、2週間 n=0 のままだった。
//   対策②: 起きている間はサーバー自身が3分ごとに観測を試みる(リクエスト不要)。
//   対策①(matchday-ping.yml)が試合時間帯にサーバーを起こし続けるので、
//   この自走タイマーが窓内の試合を確実に拾う。unref()でテスト・終了処理を妨げない。
//   (maybeWatchLineups自体に3分スロットルがあるため、リクエスト起動と重複しても安全)
let lineupWatchLastTickMs = 0;
const lineupKickoffCache = { at: 0, byId: new Map() };
const LINEUP_WATCH_MGET_CHUNK = 60; // v103: 窓の中の記録を、1回の MGET で読む数(一覧の読み直しの1回ぶんと同じ大きさ)
// ---- v103 ★6「直前版の昇格」 ----
//   毎晩の学習が決めた関門(learn:prekick:gate)が開いているときだけ、直前版(確定スタメン+直前オッズで計算し直した予想)を
//   公式の予想にする。差し替えは必ずキックオフ前(観測の窓は開始70〜10分前)。対決のピックが1件でも入っている試合は変えない。
//   関門と、差し替えに使う保存済みのモデル(較正・自信ランク・試合内容)は、窓の中に試合がある回に30分に1回だけ読む(MGET 1回)。
//   関門が閉じている間は、従来とまったく同じ動き(朝の予想のまま)。PREKICK_PROMOTION=0 で止められる。
const PREKICK_MODELS_TTL_MS = 30 * 60 * 1000;
const preKickPromotionCache = { at: 0, gate: null, models: null };
const preKickPromotionStats = { promoted: 0, skippedDuelPicks: 0, skippedOther: 0, lastPromotedAt: null, lastError: null };
async function readPreKickPromotionState(nowMs) {
  if (preKickPromotionCache.at && nowMs - preKickPromotionCache.at < PREKICK_MODELS_TTL_MS) return preKickPromotionCache;
  // 読めなかった回は「閉じている」として扱う(朝の予想のまま=安全な側)。次の回にもう一度読む
  try {
    // v107: 総得点のモデル(learn:goals:model)も同じ1回の MGET で読む(差し替えた予想の試合内容・予想スコアを、朝の予想と同じ作り方にするため)
    const v = await upstashMGetJSONStrict([lineupWatchLib.GATE_KEY, probCalibrationLib.MODEL_KEY, "learn:calibration:map", confidenceTiersLib.MODEL_KEY, matchContentLib.MODEL_KEY, goalsModelLib.MODEL_KEY]);
    preKickPromotionCache.gate = v[0] || null;
    preKickPromotionCache.models = { calibrationModel: v[1] || null, calibrationMap: v[2] || null, tierModel: v[3] || null, contentModel: v[4] || null, goalsModel: v[5] || null };
    preKickPromotionCache.at = nowMs;
  } catch (e) {
    preKickPromotionCache.gate = null; preKickPromotionCache.models = null; preKickPromotionCache.at = 0;
    preKickPromotionStats.lastError = `state_read_failed:${String((e && e.message) || e).slice(0, 80)}`;
  }
  return preKickPromotionCache;
}
async function maybeWatchLineups() {
  try {
    if (process.env.LINEUP_WATCH === "0" || !UPSTASH_ENABLED || !API_KEY) return;
    const nowMs = Date.now();
    if (nowMs - lineupWatchLastTickMs < 3 * 60 * 1000) return;
    lineupWatchLastTickMs = nowMs;
    if (storeIsDown()) return; // v94: 保存先が止まっている間は観測しても記録できない
    if (nowMs - lineupKickoffCache.at > 30 * 60 * 1000) {
      const ids = (await upstashCmd(["LRANGE", "learn:ownpred:pending", "-60", "-1"]).catch(() => [])) || [];
      // v94: 60件を1件ずつ読んでいた(61コマンド/30分)→ MGET で1コマンドに(失敗時は従来どおり1件ずつ)
      const { values: recs } = await upstashMGetJSON(ids.map((id) => `learn:ownpred:${id}`));
      lineupKickoffCache.byId = new Map();
      recs.forEach((r, i) => {
        if (r && !r.resolved && r.kickoff) lineupKickoffCache.byId.set(String(ids[i]), Date.parse(r.kickoff));
      });
      lineupKickoffCache.at = nowMs;
    }
    const inWindow = [...lineupKickoffCache.byId.entries()].filter(([, ko]) =>
      Number.isFinite(ko)
      && (ko - nowMs) >= lineupWatchLib.WINDOW_MIN_MS
      && (ko - nowMs) <= lineupWatchLib.WINDOW_MAX_MS);
    if (!inWindow.length) return;
    // 多重実行の防止(3分ロック)。取れなければ他が実行中
    const lock = await upstashCmd(["SET", "learn:lineupwatch:tick", "1", "NX", "EX", "170"]).catch(() => null);
    if (lock !== "OK") return;
    // v103(同梱): 窓の中の試合の記録は、MGET でまとめて読み直す(これまでは1件ずつ GET = 3分ごとに、窓の中の試合の数だけコマンドを使っていた)。
    //   読む記録・順番は同じ。MGET が使えない保存先では、upstashMGetJSON が1件ずつの読み出しに落とす。読めなかった記録は、この回は見送る。
    const fresh = [];
    for (let i = 0; i < inWindow.length; i += LINEUP_WATCH_MGET_CHUNK) {
      const part = inWindow.slice(i, i + LINEUP_WATCH_MGET_CHUNK);
      const { values } = await upstashMGetJSON(part.map(([id]) => `learn:ownpred:${id}`)).catch(() => ({ values: [] }));
      for (const v of (values || [])) fresh.push(v || null);
    }
    const candidates = lineupWatchLib.findCandidates(fresh.filter(Boolean), nowMs);
    if (!candidates.length) return;
    const consensusCache = new Map(); // leagueId -> events | null
    let updatedAny = false;
    for (const rec of candidates) {
      try {
        // ① 確定スタメン(未発表なら未確定のまま次の機会に)
        let lineups = { available: false, home: null, away: null };
        try {
          const resp = await callApiFootball("/fixtures/lineups", { fixture: rec.fixtureId }, { jobCall: true });
          // v105: チームの番号が記録にあれば番号で見分ける(無ければ、これまでどおり名前)
          lineups = lineupWatchLib.extractLineups(resp, Number.isFinite(Number(rec.homeTeamId)) ? Number(rec.homeTeamId) : NaN, Number.isFinite(Number(rec.awayTeamId)) ? Number(rec.awayTeamId) : NaN, rec.homeTeamEn, rec.awayTeamEn);
        } catch (e) { /* 未発表・失敗は「未確定」として正直に扱う */ }
        // ② 直前オッズ: コンセンサス(設定時)→ API-Football 1社
        let freshImplied = null, oddsSource = null;
        const lgId = Number(rec.leagueId);
        if (oddsApiLib.isEnabled(process.env) && Number.isFinite(lgId) && oddsApiLib.SPORT_KEYS[lgId]) {
          if (!consensusCache.has(lgId)) {
            const r = await oddsApiLib.fetchLeagueConsensus(
              { fetchFn: (u, o) => fetch(u, o), upstashCmd, env: process.env }, lgId, nowMs); // v97: タイムアウト用の signal を通す
            consensusCache.set(lgId, r && r.ok ? r.events : null);
          }
          const events = consensusCache.get(lgId);
          const hit = events ? oddsApiLib.matchFixture(events, rec.homeTeamEn, rec.awayTeamEn, rec.kickoff) : null;
          if (hit) {
            freshImplied = { homePct: hit.consensus.homePct, drawPct: hit.consensus.drawPct, awayPct: hit.consensus.awayPct };
            oddsSource = { kind: "consensus", provider: "the-odds-api", nBooks: hit.nBooks };
          }
        }
        if (!freshImplied) {
          try {
            const oddsData = await callApiFootball("/odds", { fixture: rec.fixtureId }, { jobCall: true });
            const mo = extractMatchWinnerOddsLW(oddsData);
            if (mo) { freshImplied = impliedProbsPctLW(mo); oddsSource = { kind: "single", provider: "api-football" }; }
          } catch (e) { /* オッズ無しでも(スタメンが取れていれば)記録する */ }
        }
        // v105 L/E: 確定スタメンと予想スタメンの照合・先発11人の評価点(選手索引の今季の平均評価点。外部APIなし)
        let xiPk = null;
        try {
          if (lineups && lineups.available) {
            await ensurePlayerIndexLoaded();
            const [ph, pa] = await Promise.all([
              teamKnowledge.playersForTeam(Number(rec.homeTeamId), rec.homeTeamEn).catch(() => null),
              teamKnowledge.playersForTeam(Number(rec.awayTeamId), rec.awayTeamEn).catch(() => null),
            ]);
            const ratingById = new Map([...predictedLineupLib.ratingMapOf(ph || []), ...predictedLineupLib.ratingMapOf(pa || [])]);
            xiPk = lineupWatchLib.preKickXiOf(rec, lineups, ratingById);
          }
        } catch (e) { xiPk = null; console.log(`[lineupwatch] xi_failed fixture=${rec.fixtureId}: ${String((e && e.message) || e).slice(0, 80)}`); }
        const preKick = lineupWatchLib.buildPreKick({ record: rec, lineups, freshImplied, oddsSource, nowMs, xi: xiPk });
        let updated = { ...rec, preKickTries: (rec.preKickTries || 0) + 1, ...(preKick ? { preKick } : {}) };
        // ---- v103 ★6: 関門が開いているときだけ、公式の予想を直前版に差し替える ----
        let promotedNow = false;
        if (preKick && preKick.blended && process.env.PREKICK_PROMOTION !== "0") {
          try {
            const pstate = await readPreKickPromotionState(nowMs);
            if (pstate.gate && pstate.gate.on === true && pstate.models) {
              // 対決のピックが1件でも入っている試合は変えない(件数を読めなかったときも変えない)
              const pickCount = await upstashCmd(["HLEN", `${duelLb.PICKS_KEY_PREFIX}${rec.fixtureId}`]);
              if (pickCount === 0 || pickCount === "0") {
                const promoted = lineupWatchLib.applyPromotion(updated, { nowMs: Date.now(), ...pstate.models });
                if (promoted) {
                  updated = promoted; promotedNow = true;
                  preKickPromotionStats.promoted++; preKickPromotionStats.lastPromotedAt = new Date().toISOString();
                } else { preKickPromotionStats.skippedOther++; }
              } else {
                preKickPromotionStats.skippedDuelPicks++;
                updated = { ...updated, preKick: { ...updated.preKick, promotionSkipped: "duel_picks" } };
              }
            }
          } catch (e) {
            preKickPromotionStats.skippedOther++;
            preKickPromotionStats.lastError = `promotion_failed:${String((e && e.message) || e).slice(0, 80)}`;
            console.log(`[lineupwatch] promotion skipped fixture=${rec.fixtureId}: ${String((e && e.message) || e).slice(0, 80)}`);
          }
        }
        await upstashSetJSON(`learn:ownpred:${rec.fixtureId}`, updated);
        if (preKick) updatedAny = true;
        if (promotedNow) cacheSet(`duel:res:${rec.fixtureId}`, undefined, 1); // 対決の照合の控えも作り直す
        console.log(`[lineupwatch] fixture=${rec.fixtureId} confirmed=${preKick ? preKick.confirmed : false} market=${freshImplied ? (oddsSource && oddsSource.kind) : "none"}${promotedNow ? " promoted=true" : ""}`);
      } catch (e) {
        console.log(`[lineupwatch] failed fixture=${rec && rec.fixtureId}: ${String((e && e.message) || e).slice(0, 80)}`);
      }
    }
    // 直前情報がついたら「今日のAI予想」のキャッシュを破棄(次のアクセスで表示される)
    if (updatedAny) cacheSet(`predictions-today:${appDateKey()}`, undefined, 1);
  } catch (e) { /* 監視は付加機能。本体のリクエスト処理に影響させない */ }
}
const LINEUP_WATCH_SELF_TICK_MS = Number(process.env.LINEUP_WATCH_SELF_TICK_MS) || 3 * 60 * 1000;
if (process.env.LINEUP_WATCH !== "0") {
  const lineupSelfTimer = setInterval(() => { runInBackgroundCtx(() => maybeWatchLineups()); }, LINEUP_WATCH_SELF_TICK_MS);
  if (lineupSelfTimer && typeof lineupSelfTimer.unref === "function") lineupSelfTimer.unref(); // プロセス終了を妨げない
}

async function maybeSelfHealAutoCollect() {
  if (!UPSTASH_ENABLED) return;
  if (autoSweepInFlight) return;
  const now = Date.now();
  if (now - autoSweepLastCheckedAt < AUTO_SWEEP_CHECK_INTERVAL_MS) return;
  autoSweepLastCheckedAt = now;
  if (storeIsDown()) return; // v94: 保存できない収集は始めない(ロックは元から fail-closed)
  try {
    const last = await upstashGetJSON("pred:autocollect:lastrun").catch(() => null);
    const lastMs = last && last.at ? new Date(last.at).getTime() : null;
    const age = Number.isFinite(lastMs) ? now - lastMs : Infinity;
    if (age < AUTO_SWEEP_STALE_MS) return; // まだ新しい(cronが動いている)
    // 複数プロセス・複数インスタンスで同時に走らせない(NXロック・1時間)
    const gotLock = await upstashCmd([
      "SET", "pred:autocollect:selfheallock", new Date().toISOString(), "NX", "EX", "3600",
    ]).catch(() => null);
    if (!gotLock) return;
    autoSweepInFlight = true;
    // 応答は既に返しているので、ここから先は利用者を待たせない
    handleAutoCollectPredictions({ trigger: "self-heal" })
      .then((r) => {
        const b = (r && r.body) || {};
        console.log("[self-heal auto-collect]", JSON.stringify({
          logged: b.logged, resolved: b.resolved, evicted: b.evicted,
          pendingLenBefore: b.pendingLenBefore, pendingLenAfter: b.pendingLenAfter,
        }));
      })
      .catch((e) => console.error("[self-heal auto-collect failed]", e && e.message))
      .finally(() => { autoSweepInFlight = false; });
  } catch (e) {
    autoSweepInFlight = false;
  }
}

// ============================================================================
// 2026年8月7日・毎日の学習も GitHub Actions に依存させない
// ----------------------------------------------------------------------------
// 実際に起きたこと(本番の実測):
//   ・最後の学習記録は 2026-08-06T09:50Z(手動実行ぶん)。
//     定刻(日本時間4:17=前日19:17Z)の実行記録が **存在しない**。
//   ・同じ時間帯、自動照合の trigger も "self-heal" だった。
//     = 2本のワークフローがどちらも動いていない。
//
// 影響は正答率だけではない。**選手検索の索引は毎日の学習でしか作られない**ため、
// 学習が走らない限り「選手が1人も出てこない」状態が永久に続く。
// つまり、この1点が止まるとアプリの主要機能がまとめて止まる。
//
// 対処: 自動照合と同じ考え方で、最後の学習から26時間以上経っていたら、
// 利用者のリクエストのついでに **裏で** 学習を走らせる。
//   ・応答を返してから走るので、利用者は1ミリ秒も待たない(最終方針⑥)
//   ・Redis の NX ロック(既存の tryAcquireDailyRunLock)で二重起動を防ぐ
//   ・GitHub Actions が動いていれば「まだ新しい」ので何もしない
//   ・1日1回ぶんの処理量しか走らない(APIの取得量は増えも減りもしない)
// ============================================================================
let learnSweepLastCheckedAt = 0;
// 0 を指定できるようにする(`||` だと 0 が既定値に落ちて、設定が黙って無視される)
const LEARN_SWEEP_CHECK_INTERVAL_MS = Number.isFinite(Number(process.env.LEARN_SWEEP_CHECK_INTERVAL_MS))
  ? Number(process.env.LEARN_SWEEP_CHECK_INTERVAL_MS) : 15 * 60 * 1000;
// 1日1回の処理なので、24時間+余裕の26時間で「明らかに止まっている」と判断する
const LEARN_SWEEP_STALE_MS = Number(process.env.LEARN_SWEEP_STALE_MS) || 26 * 60 * 60 * 1000;
// 学習の進捗がこれだけ更新されなければ「途中で落ちた」とみなして拾い直す。
// (1つの段階が長くても十数分なので、35分止まっていれば生きていない)
const LEARN_STALLED_MS = Number(process.env.LEARN_STALLED_MS) || 35 * 60 * 1000;
// 止まった学習を拾い直せる回数の上限(1日あたり)。
// 壊れていて何度やっても完走しない場合に、無限に走り続けないため。
const LEARN_STALLED_RETRY_CAP_PER_DAY = Number(process.env.LEARN_STALLED_RETRY_CAP_PER_DAY) || 2;

// 逃げ道: 自動起動を止めたい環境(テスト・検証用の複製など)では 0 を指定する
const SELF_HEAL_DAILY_LEARNING = process.env.SELF_HEAL_DAILY_LEARNING !== "0";

// 選手検索が使える状態かを確認し、足りない分だけを裏で埋める。
//   ・索引がまったく無い       → 保存済みデータから作り直す(外部API 0回)
//   ・索引はあるがクラブが不足 → 25クラブぶんずつ収集して追いつかせる
// どちらも応答を返したあとに走るので、利用者は待たされない。
async function maybeRepairPlayerIndex() {
  try {
    const idx = await loadPlayerIndex(false).catch(() => null);
    if (!idx) return;
    const rowCount = (idx.rows || []).length;
    const neverBuilt = idx.metaFound === false && rowCount === 0;
    if (neverBuilt) {
      // 索引づくりは外部APIを1回も使わないので、これだけを走らせる
      // (以前は「毎日の学習まるごと」を走らせようとして重すぎ、完走しなかった)
      const got = await upstashCmd([
        "SET", "kb:player:index:rebuildlock", new Date().toISOString(), "NX", "EX", "1800",
      ]).catch(() => null);
      if (got) rebuildPlayerIndexNow({ trigger: "self-heal" }).catch(() => {});
      return;
    }
    if (rowCount === 0) return;
    // ---- 索引はあるが主要クラブが入っていない場合(2026年8月7日の実測) ----
    //   索引1,401人・42クラブで Arsenal/Barcelona/Bayern などが丸ごと不在だった。
    const clubsInIndex = idx.facets && idx.facets.clubs ? idx.facets.clubs.length : 0;
    if (clubsInIndex >= Math.floor(CLUB_UNIVERSE.length * 0.8)) return;
    const got = await upstashCmd([
      "SET", "kb:universe:playercollectlock", new Date().toISOString(), "NX", "EX", "900",
    ]).catch(() => null);
    if (!got) return;
    console.log("[player-collect] self-heal start", JSON.stringify({ clubsInIndex, target: CLUB_UNIVERSE.length }));
    collectPlayersNow({ trigger: "self-heal" }).catch(() => {});
  } catch (e) { /* 修復に失敗しても本体は止めない */ }
}

let selfHealSkippedForStore = { count: 0, lastAt: 0, lastReason: null }; // v94: 見送りの記録(診断で開示)
// 止まった学習の拾い直しは、1日に決まった回数まで(壊れていて何度やっても完走しない場合の暴走防止)。
// v102: 「最後の完走から26時間以上」の経路でも同じ回数制限を使うため、関数にした(中身は従来と同じ)。
async function stalledRetryAllowed() {
  try {
    const rk = `learn:stalledretry:${appDateKey()}`;
    const n = await upstashCmd(["INCR", rk]);
    await upstashCmd(["EXPIRE", rk, "172800"]).catch(() => {});
    if (Number(n) > LEARN_STALLED_RETRY_CAP_PER_DAY) {
      console.log(`[self-heal daily-learning] stalled retry cap reached (${LEARN_STALLED_RETRY_CAP_PER_DAY}/day)`);
      return false;
    }
  } catch (e) { /* 数えられない場合は従来どおり許可する */ }
  return true;
}
async function maybeSelfHealDailyLearning() {
  if (!SELF_HEAL_DAILY_LEARNING) return;
  if (!UPSTASH_ENABLED) return;
  if (dailyLearningRunning) return;
  const now = Date.now();
  if (now - learnSweepLastCheckedAt < LEARN_SWEEP_CHECK_INTERVAL_MS) return;
  learnSweepLastCheckedAt = now;
  // ---- v94: 保存先が止まっている間は自己修復を始めない ----
  //   保存できない学習は成果が残らない。しかも以前は「記録が読めない(null)」を
  //   「学習が古い」と誤判定して起動していた(本番で15分ごとに空回り)。
  if (storeIsDown()) {
    selfHealSkippedForStore = { count: selfHealSkippedForStore.count + 1, lastAt: now, lastReason: "store_down" };
    return;
  }
  try {
    // 「読めなかった」と「無かった」を区別する(v94)。読めなかったら何もしない。
    let latest = null;
    try {
      latest = await upstashGetJSONOrThrow("learn:growthlog:latest");
    } catch (e) {
      selfHealSkippedForStore = { count: selfHealSkippedForStore.count + 1, lastAt: now, lastReason: `read_failed:${String((e && e.message) || e).slice(0, 120)}` };
      return;
    }
    const ranMs = latest && latest.ranAt ? new Date(latest.ranAt).getTime() : null;
    const age = Number.isFinite(ranMs) ? now - ranMs : Infinity;
    let reason = age >= LEARN_SWEEP_STALE_MS ? "stale" : null;
    // ---- 2026年8月7日追加: 「始まったのに終わっていない」学習を拾い直す ----
    //   Renderの無料プランでインスタンスが停止させられると、学習は途中で
    //   消える。growthlog は更新されないので上の判定では拾えるが、26時間も
    //   待つことになる。進捗(learn:progress)の最終更新が止まっていれば、
    //   それは落ちた証拠なので、待たずに拾い直す。
    if (!reason) {
      const prog = await upstashGetJSON("learn:progress").catch(() => null);
      if (prog && prog.finished === false && prog.at) {
        const sinceStage = now - new Date(prog.at).getTime();
        // ---- 2026年8月7日・監査で見つかった誤判定 ----
        //   この分岐に来るのは「growthlogが新しい」= 直近に学習が完走した証拠が
        //   ある場合だけ。完走したのに最後の進捗の書き込みだけ失敗すると
        //   (Upstashの一時的な失敗・書き込みの直後に再デプロイ)、
        //   進捗は finished:false のまま残る。旧実装はそれを「止まっている」と
        //   判定し、**完走した学習をもう一度まるごと走らせて** いた
        //   (API-Footballの消費が倍になる)。しかも回数の上限が無かった。
        //   進捗の開始時刻より後に完走の記録があるなら、それは完走している。
        const progStartedMs = prog.startedAt ? new Date(prog.startedAt).getTime() : null;
        const finishedAfterThisRun = Number.isFinite(ranMs) && Number.isFinite(progStartedMs) && ranMs >= progStartedMs;
        // ---- v99: 今日ぶんの完走記録があるなら、止まっている進捗は「今日2回目の実行の残骸」 ----
        //   (完走済みの日にもう一度走らせても成果は増えず、保存先・外部API・LLMの消費だけが増える。
        //    本番実測 11/6: 同日2回の学習で Upstash 約2.9万コマンド/日)
        const completedToday = recordIsToday(latest, "ranAt");
        if (finishedAfterThisRun || completedToday) {
          // 完走の記録の方が新しい = 進捗の書き込みだけが失敗した。走らせ直さない。
          console.log("[self-heal daily-learning] progress looks stale but growth log is newer or today's run is complete; treating as finished");
        } else if (Number.isFinite(sinceStage) && sinceStage >= LEARN_STALLED_MS) {
          // 1日に何度も拾い直さない(壊れていて何度やっても完走しない場合の暴走防止)
          const allowed = await stalledRetryAllowed();
          if (allowed) {
            reason = "stalled";
            console.log("[self-heal daily-learning] stalled run detected", JSON.stringify({
              stage: prog.stage, stalledMin: Math.round(sinceStage / 60000),
            }));
            // 落ちた実行が握ったままの印を片づけてから取り直す
            await releaseDailyRunLock({ force: true });
          }
        }
      }
    }
    // 索引まわりの修復は、学習が古いかどうかとは無関係に必ず確認する
    // (「学習が古い」ときにだけ見ていると、学習が新しい日に索引が欠けたままになる)
    await maybeRepairPlayerIndex();
    // ---- 2026年8月7日・本番実測を受けた追加条件 ----
    //   実測: 選手記録は922件あるのに索引は1度も作られておらず、画面の
    //   「選手検索」が全機能停止していた。索引は毎日の学習でしか作られないため、
    //   「まだ24時間経っていないから待つ」では主要機能が丸1日止まったままになる。
    //   索引が **一度も作られていない** ときは、時間を待たずに学習を始める。
    //   (作れなかった場合に無限に走らないよう、専用の3時間ロックで抑える)
    if (!reason) return; // 定期実行は生きている(索引の修復は上で確認済み)
    // 二重起動の防止は既存のロックをそのまま使う(プロセスをまたいで効く)
    let lock = await tryAcquireDailyRunLock();
    // ---- v102(本番実測 11/17 を受けた修正): 「最後の完走から26時間以上」の経路でも、止まった実行の印を片づける ----
    //   実測: 自己修復で始まった学習が、デプロイの再起動で途中(③-b)で消えた。印(90分)は残ったままなので、
    //   次の確認では「印が取れない」で終わり、印が切れるまで学習が始まらなかった。
    //   上の「止まっている」の分岐は、完走の記録が新しい(26時間未満)ときしか通らないので、この場合を拾えない。
    //   印が取れず、進捗が「未完了」のまま35分以上更新されていなければ、その実行は生きていない
    //   (v102 から、長い段階でも1分おきに進捗の時刻を更新している)。回数の上限は「止まっている」の分岐と共通。
    if (!lock.acquired && !lock.storeUnavailable && reason === "stale") {
      let prog = null;
      try { prog = await upstashGetJSONOrThrow("learn:progress"); }
      catch (e) { prog = null; } // 読めなかったら何もしない(印を外さない)
      const sinceStage = prog && prog.finished === false && prog.at ? now - new Date(prog.at).getTime() : NaN;
      if (Number.isFinite(sinceStage) && sinceStage >= LEARN_STALLED_MS && await stalledRetryAllowed()) {
        console.log("[self-heal daily-learning] stale + dead run lock detected", JSON.stringify({
          stage: prog.stage, stalledMin: Math.round(sinceStage / 60000),
        }));
        await releaseDailyRunLock({ force: true });
        lock = await tryAcquireDailyRunLock();
        if (lock.acquired) reason = "stalled";
      }
    }
    if (!lock.acquired) return;
    dailyLearningRunning = true;
    noteRunDailyCall("self-heal", "started", { reason });
    console.log("[self-heal daily-learning] starting", JSON.stringify({
      reason, reasonJa: reason === "stalled" ? "前回の学習が途中で止まっていたため拾い直します" : "最後の学習から時間が経っているため実行します",
      lastRanAt: latest && latest.ranAt ? latest.ranAt : null,
      hoursSince: Number.isFinite(age) ? Math.round(age / 3600000) : null,
    }));
    // 応答は既に返しているので、ここから先は利用者を待たせない
    runDailyLearningThenQA(learningDeps)
      .then((r) => {
        console.log("[self-heal daily-learning] done", JSON.stringify({
          ok: r && r.ok, date: r && r.date,
          playersIndexed: r && r.universe ? r.universe.playersIndexed : null,
        }));
      })
      .catch((e) => console.error("[self-heal daily-learning failed]", e && e.message))
      .finally(() => { dailyLearningRunning = false; });
  } catch (e) {
    dailyLearningRunning = false;
  }
}

// ---- v99(2026年11月6日): 「今日の学習はもう完走したか」を保存先で判定する(全入口で共通) ----
//   本番実測(11/6): 学習が同じ日に2回まるごと走っていた(09:15 JST と 12:38 JST。10/24・10/25 も2回)。
//   原因: GitHub Actions の定期実行が「本番 04:17 JST」と「保険 08:43 JST」の2本立てで、
//   二重起動の防止が「実行ロック(90分で失効)」だけだったため、保険の方は毎回ロックが
//   消えた後に来て、まるごともう一度走っていた(予想・モデル調整・クラブの核は「本日実行済み」で
//   飛ばすが、LLMの見解・選手詳細の輪番・最近の試合の取り込み・保存先の読み書きは再実行)。
//   その結果 Upstash が約2.9万コマンド/日(10月ペースと同じ)で、月間上限50万に 11/22 ごろ達する計算だった。
//
//   完走の印 = learn:progress(date=今日・finished=true) または learn:growthlog:latest(date=今日)。
//   growthlog は学習本体が終わった後にしか書かれないため、今日の日付で存在すれば本体は完走している。
//   「読めなかった」は「完走していない」と区別して返す(判断できないときは従来の経路に任せる。
//   保存先が落ちていれば実行ロックの取得(fail-closed)が学習を止める)。
//   記録の日付(date)と実行時刻(ranAt / at)の両方が今日を指すときだけ「今日完走」とみなす
//   (日付だけ今日で時刻が2日前のような食い違った記録は信用しない。古い記録は自己修復の
//    「古い(26時間)」判定に任せる)。
// ---- v103(同梱): 毎日の学習の「呼び出しの記録」 ----
//   本番実測(12/2): 予定の実行(GitHub Actions・04:17 と 08:43 JST)で学習が始まらず、前回の開始から26時間たった 15:02 JST に
//   自己修復が動かした。サーバーは「始まらなかった呼び出し」をどこにも残していなかったため、GitHub 側が呼ばなかったのか、
//   呼ばれたのにサーバーが断った(完走済み・実行中・保存先を確認できない)のかを、あとから区別できなかった。
//   学習を始める入口(予定の実行と手動 = endpoint / 自己修復 = self-heal / 自動点検からの起動し直し = auto-qa-repair)が
//   呼ばれるたびに「時刻・入口・結果」を1行だけ残す(直近30件・保存先のコマンドは1回あたり2つ)。秘密の値・IP は残さない。
//   鍵が合わない呼び出し・回数の上限で断った呼び出しは、数だけ数えて保存先には書かない(外からの連打で保存先を使わせないため)。
const RUN_CALLS_KEY = "learn:runcalls";
const RUN_CALLS_KEEP = 30;
const runCallsRecent = []; // このサーバーが起動してから受けた分(新しい順)。保存先を読めないときの予備
const runCallsStats = { noted: 0, unauthorized: 0, lastUnauthorizedAt: null, forceLimited: 0, persistFailed: 0, lastPersistError: null };
function noteRunDailyCall(via, outcome, extra, persist) {
  const entry = { at: new Date().toISOString(), date: appDateKey(), via: String(via), outcome: String(outcome), ...(extra || {}) };
  runCallsRecent.unshift(entry);
  if (runCallsRecent.length > RUN_CALLS_KEEP) runCallsRecent.length = RUN_CALLS_KEEP;
  runCallsStats.noted++;
  if (persist === false || !UPSTASH_ENABLED) return entry;
  // 学習の開始や応答を待たせない(待たずに書く)。書けなかった回は数えておく(日次レポートの sinceBoot に出る)
  Promise.resolve()
    .then(() => upstashCmd(["LPUSH", RUN_CALLS_KEY, JSON.stringify(entry)]))
    .then(() => upstashCmd(["LTRIM", RUN_CALLS_KEY, "0", String(RUN_CALLS_KEEP - 1)]))
    .catch((e) => { runCallsStats.persistFailed++; runCallsStats.lastPersistError = String((e && e.message) || e).slice(0, 120); });
  return entry;
}
/** 呼び出しの記録を読む(新しい順)。保存先を読めなかったときは、このサーバーが起動してから受けた分だけを返す(その旨を添える) */
async function readRunDailyCalls() {
  const noteJa = "毎日の学習を始める入口が呼ばれた時刻と結果の記録です(新しい順・直近30件)。via は入口(endpoint=予定の実行と手動 / self-heal=自己修復 / auto-qa-repair=自動点検からの起動し直し)、outcome は結果(started=学習を開始 / already_completed=本日は完走済みのため何もしない / already_running=実行中のため何もしない / store_unavailable=保存先を確認できないため開始しない)です。予定の時刻のあとに行が無い日は、呼び出しがサーバーに届いていません。";
  const sinceBoot = { ...runCallsStats };
  if (!UPSTASH_ENABLED) return { available: false, source: "process", items: runCallsRecent.slice(), sinceBoot, noteJa, reasonJa: "保存先が未設定のため、このサーバーが起動してから受けた分だけを表示しています。" };
  try {
    const raw = (await upstashCmd(["LRANGE", RUN_CALLS_KEY, "0", String(RUN_CALLS_KEEP - 1)])) || [];
    const items = [];
    let broken = 0;
    for (const x of raw) {
      try { const v = typeof x === "object" ? x : JSON.parse(x); if (v && typeof v === "object") items.push(v); else broken++; }
      catch (e) { broken++; }
    }
    return { available: true, source: "store", items, ...(broken ? { brokenItems: broken } : {}), sinceBoot, noteJa };
  } catch (e) {
    return { available: false, readFailed: true, source: "process", items: runCallsRecent.slice(), sinceBoot, noteJa, reasonJa: "保存先から呼び出しの記録を読み出せなかったため、このサーバーが起動してから受けた分だけを表示しています(記録が無いという意味ではありません)。" };
  }
}
function recordIsToday(rec, timeField) {
  if (!rec || rec.date !== appDateKey()) return false;
  const ts = rec[timeField];
  if (!ts) return true; // 時刻の記録が無い古い形式は日付だけで判定
  const ms = new Date(ts).getTime();
  return !Number.isFinite(ms) ? true : appDateKey(ms) === appDateKey();
}
async function dailyLearningCompletedToday() {
  if (!UPSTASH_ENABLED) return { completed: false, reason: "store_not_configured" };
  const today = appDateKey();
  let prog = null, latest = null;
  try {
    const got = await upstashMGetJSONStrict(["learn:progress", "learn:growthlog:latest"]);
    prog = got[0]; latest = got[1];
  } catch (e) {
    return { completed: false, readFailed: true, reason: `read_failed:${String((e && e.message) || e).slice(0, 120)}` };
  }
  if (prog && prog.finished === true && recordIsToday(prog, "at")) {
    return { completed: true, source: "progress", date: today, completedAt: prog.at || null };
  }
  if (recordIsToday(latest, "ranAt")) {
    return { completed: true, source: "growthlog", date: today, completedAt: latest.ranAt || null, runsToday: latest.runsToday || 1 };
  }
  return { completed: false, date: today };
}
function alreadyCompletedTodayResponse(done) {
  return {
    ok: true, started: false, skipped: true, alreadyCompleted: true, reason: "ALREADY_COMPLETED_TODAY",
    date: done.date || appDateKey(), completedAt: done.completedAt || null, source: done.source || null,
    messageJa: `本日(${done.date || appDateKey()})の学習はすでに完走しています(${done.completedAt ? `完了 ${done.completedAt}` : "完了記録あり"})。同じ日にもう一度まるごと走らせても成果は増えず、保存先(Upstash)・外部API・LLMの消費だけが増えるため見送りました。意図的に再実行したい場合は ?force=1 を付けてください。`,
  };
}

// ---- 2026年8月7日・ご指示: 毎日の学習が終わった直後に、必ず自動QAを走らせる ----
// 学習の入口が複数(GitHub Actions / 自己修復 / 手動)あるため、
// **すべての入口がこの関数を通る**ようにして、走らせ忘れを構造的に無くす。
// 自動QAが失敗しても学習の結果は返す(QAは学習の成果を壊してはいけない)。
async function runDailyLearningThenQA(deps, opts) {
  // ---- v99: 全入口に共通の「今日はもう完走した」ガード(?force=1 のときだけ素通し) ----
  //   run-daily は応答前にも同じ判定をするが、自己修復・自動QAからの起動もここを通るため、
  //   最後の砦としてここでも判定する(入口ごとに判定が分かれてズレるのを防ぐ)。
  if (!(opts && opts.force)) {
    const done = await dailyLearningCompletedToday();
    if (done.completed) {
      console.log("[daily-learning] skipped: already completed today", JSON.stringify({ date: done.date, completedAt: done.completedAt, source: done.source }));
      return alreadyCompletedTodayResponse(done);
    }
  }
  // Renderの無料プランで途中停止させられないよう、学習中だけ自分を起こしておく
  // 自動QA(索引の作り直し・追加収集を含む)が終わるまで起こしておく
  const stopKeepAwake = startKeepAwake("毎日の学習と自動QA");
  let result;
  try {
    result = await runDailyLearning(deps);
  } catch (e) {
    // ---- 失敗した場合だけロックを外す ----
    //   失敗した日にロックが90分残ると、その間まったく再試行できない。
    //   成功した場合は外さない: ロックは「今日はもう走った」という印なので、
    //   GitHub Actions の再送(curl --retry)で二重に走らせないために残す。
    //   (途中で落ちて外せなかった場合は、進捗が35分止まったのを見て
    //    maybeSelfHealDailyLearning が外す)
    await releaseDailyRunLock();
    stopKeepAwake();
    throw e;
  }
  // v97: 学習が終わった直後に、ホーム画面の学習系キャッシュ(5分)を捨てる。
  //   学習記録は1日1回しか変わらないのでキャッシュは長くてよいが、変わった瞬間だけは
  //   次のアクセスで新しい記録を見せる(「学習したのに画面が古い」を作らない)。
  for (const k of Array.from(cache.keys())) if (k.startsWith("learn:")) cache.delete(k);
  // v103 ★6: 直前版の関門と、差し替えに使うモデル(較正・自信ランク・試合内容)は学習で変わる。30分の控えを捨てて、次の観測で読み直す
  //   (関門が閉じた直後に、古い控えのまま公式の予想を更新しないため)
  preKickPromotionCache.at = 0; preKickPromotionCache.gate = null; preKickPromotionCache.models = null;
  // v98: 学習で動的クラブ・teamId対応表が変わるので、試合カード用の照合表も次回に作り直す
  try { teamKnowledge.invalidate(); } catch (e) { /* noop */ }
  try {
    const qa = await runAutoQANow({ repairRounds: 2 });
    console.log("[autoQA] after learning", JSON.stringify({
      ok: qa && qa.ok,
      finished: qa && qa.learning ? qa.learning.finished : null,
      newFacts: qa && qa.answers && qa.answers.diff ? qa.answers.diff.newFactTotal : null,
      anomalies: qa && qa.anomalies ? qa.anomalies.remainingCount : null,
    }));
    if (result && typeof result === "object") result.autoQA = { ok: qa && qa.ok, verdictJa: qa && qa.verdictJa };
  } catch (e) {
    console.error("[autoQA failed]", e && e.message);
    if (result && typeof result === "object") result.autoQA = { ok: false, errorJa: `自動QAの実行に失敗しました: ${e.message}` };
  } finally {
    stopKeepAwake();
  }
  return result;
}

// 自動QAが「学習が完走していない」を検知したときに呼ぶ、学習の再起動。
// 二重起動の防止は既存のロックをそのまま使う(新しい経路は作らない)。
// 学習は数分かかるため、ここでは起動だけして待たない。
const QA_LEARNING_RESTART_CAP_PER_DAY = 2;
async function triggerDailyLearningForRepair() {
  if (dailyLearningRunning) return { started: false, reasonJa: "学習は既に実行中です。" };
  // 無限ループ防止: 学習 → 自動QA → 学習を再起動 → 自動QA … と回り続けないよう、
  // 自動QAから学習を起動できる回数を1日あたりで制限する。
  // (学習が壊れていて何度やっても完走しない場合、回し続けても直らないため)
  // ---- 監査の指摘: 実行権を取れないときにも1日の回数だけ消費していた ----
  //   GitHub Actionsが学習中だと、自動QAは1度も起動していないのに
  //   「本日はすでに2回起動し直しました」になり、その日は本当に必要な
  //   再起動ができなくなっていた。**先に実行権を取ってから数える**。
  const lock = await tryAcquireDailyRunLock();
  if (!lock.acquired) {
    // v94: 保存先が確認できない場合は、その理由をそのまま伝える(「別のプロセス」ではない)
    return { started: false, reasonJa: lock.storeUnavailable ? lock.reasonJa : "別のプロセスが学習の実行権を持っています。" };
  }
  if (UPSTASH_ENABLED) {
    const key = `qa:repair:learning:${appDateKey()}`;
    const n = await upstashCmd(["INCR", key]).catch(() => null);
    await upstashCmd(["EXPIRE", key, "172800"]).catch(() => {});
    if (Number(n) > QA_LEARNING_RESTART_CAP_PER_DAY) {
      // 取った実行権は返す(他の経路が使えるように)
      await releaseDailyRunLock({ force: true });
      return { started: false, reasonJa: `本日はすでに${QA_LEARNING_RESTART_CAP_PER_DAY}回、自動で学習を起動し直しました。それでも完走していないため、これ以上は自動で繰り返しません(人による確認が必要です)。` };
    }
  }
  dailyLearningRunning = true;
  noteRunDailyCall("auto-qa-repair", "started", null);
  runInBackgroundCtx(() => runDailyLearningThenQA(learningDeps)
    .then((r) => console.log("[autoQA repair daily-learning] done", JSON.stringify({ ok: r && r.ok })))
    .catch((e) => console.error("[autoQA repair daily-learning failed]", e && e.message))
    .finally(() => { dailyLearningRunning = false; }));
  return { started: true, reasonJa: "毎日の学習を起動しました(完走までは時間がかかります)。" };
}

// ---- 試合分析AI: 予測ロジックAPI化(Stage B) ----
// これまでフロントエンド(index.html)の中でその場で計算していた「試合分析AI」の
// 予測ロジック(予想スコア・AI確信度・ボール支配率予想・勝因/弱点分析・試合の流れ・
// ターニングポイント/MVP予想・攻撃方向予想・危険エリア・予想布陣/フォーメーション)を、
// このサーバー側の関数として1対1で移植したもの。
//
// 設計方針:
//   - 「何を予測するか(AIの判断)」はサーバーで計算する。
//   - 「どう見せるか(SVGの描画・CSS変数を使った配色など)」はフロントエンドに残す。
//   これにより、この先モデルを本物の機械学習に差し替える際も、フロントエンドの
//   見た目やレンダリング処理には一切手を入れずに済む(判断ロジックの入れ替えだけで完結する)。
//
// データの持ち方について: 選手データ(PLAYERS)自体は今回まだフロントエンド側に
// 残しており(Stage C「データ蓄積」で本格的に扱う範囲)、リクエストごとに必要な
// 選手データをフロントエンドから送ってもらう形にしている。これにより、この
// エンドポイントの入出力インターフェースを変えずに、将来「選手データもサーバー側
// DBから取得する」という変更を裏側だけで行えるようにしてある。
const ATTR_LABELS_SRV = { attack: "攻撃力", shooting: "シュート", dribbling: "ドリブル", passing: "パス", tactical: "戦術理解", speed: "スピード", physical: "フィジカル", defense: "守備" };
const ATTR_KEYS_SRV = Object.keys(ATTR_LABELS_SRV);

function positionGroupSrv(pos) {
  if (!pos || pos === "-") return "不明";
  const first = String(pos).split(/[\/\s]/)[0].toUpperCase();
  if (first.indexOf("GK") !== -1) return "GK";
  if (["CB", "RB", "LB", "SB", "WB", "DF"].some((t) => first.indexOf(t) !== -1)) return "DF";
  if (["RW", "LW", "CF", "ST", "FW", "SS"].some((t) => first.indexOf(t) !== -1)) return "FW";
  if (["DM", "CM", "AM", "MF"].some((t) => first.indexOf(t) !== -1)) return "MF";
  return "その他";
}

function teamAvgSrv(players, attr) {
  if (!players.length) return 62;
  return players.reduce((s, p) => s + (attr === "overall" ? p.overall : (p.attrs ? p.attrs[attr] : 0)), 0) / players.length;
}

function computeAttrAveragesSrv(players) {
  const out = {};
  ATTR_KEYS_SRV.forEach((k) => { out[k] = teamAvgSrv(players, k); });
  return out;
}

function pickLikelyXISrv(players) {
  const buckets = { GK: [], DF: [], MF: [], FW: [] };
  players.forEach((p) => { const g = positionGroupSrv(p.position); if (buckets[g]) buckets[g].push(p); });
  Object.keys(buckets).forEach((g) => buckets[g].sort((a, b) => b.overall - a.overall));
  const counts = { GK: 1, DF: 4, MF: 4, FW: 2 };
  const xi = [];
  Object.keys(counts).forEach((g) => xi.push(...buckets[g].slice(0, counts[g])));
  return xi.length ? xi : players.slice().sort((a, b) => b.overall - a.overall).slice(0, Math.min(11, players.length));
}

function formationStringSrv(xi) {
  return `${xi.filter((p) => positionGroupSrv(p.position) === "DF").length}-${xi.filter((p) => positionGroupSrv(p.position) === "MF").length}-${xi.filter((p) => positionGroupSrv(p.position) === "FW").length}`;
}

function pickStandoutPlayerSrv(players) {
  if (!players || !players.length) return null;
  return players.slice().sort((a, b) => b.overall - a.overall)[0];
}

function fmtSrv(n, digits) {
  return Number(n).toFixed(digits != null ? digits : 1);
}

function buildWinLossFactorsSrv(homeLabel, awayLabel, homeAvg, awayAvg, homeOverall, awayOverall) {
  const homeWins = homeOverall >= awayOverall;
  const winner = homeWins ? homeLabel : awayLabel;
  const loser = homeWins ? awayLabel : homeLabel;
  const winnerAvg = homeWins ? homeAvg : awayAvg;
  const loserAvg = homeWins ? awayAvg : homeAvg;
  const winKey = ATTR_KEYS_SRV.slice().sort((a, b) => (winnerAvg[b] - loserAvg[b]) - (winnerAvg[a] - loserAvg[a]))[0];
  const loseKey = ATTR_KEYS_SRV.slice().sort((a, b) => loserAvg[a] - loserAvg[b])[0];
  const winFactor = `${winner}は${ATTR_LABELS_SRV[winKey]}で相手を上回っており(平均${fmtSrv(winnerAvg[winKey])} 対 ${fmtSrv(loserAvg[winKey])})、ここが試合を優位に進める鍵になるとAIは予想しています。`;
  const loseFactor = `${loser}は${ATTR_LABELS_SRV[loseKey]}がチーム内で相対的に弱く(平均${fmtSrv(loserAvg[loseKey])})、ここを突かれると苦しい展開になり得ます。`;
  return { winFactor, loseFactor, winner, loser };
}

function buildTurningPointAndMvpSrv(homeLabel, awayLabel, homeP, awayP, winnerLabel) {
  const winnerPlayers = winnerLabel === homeLabel ? homeP : awayP;
  const standout = pickStandoutPlayerSrv(winnerPlayers) || pickStandoutPlayerSrv(homeP.concat(awayP));
  // 第7次監査で発見した欠陥の修正:
  //   `8 + Math.floor(Math.random() * 82)` で作った分数を
  //   「後半67分前後に流れを引き寄せる場面を作ると予想されます」と、
  //   あたかも分析結果であるかのように提示していた。
  //   根拠がゼロの数字なので、分数そのものを出さない。
  const turningPoint = standout
    ? `${standout.nameJa}が試合の流れを引き寄せる場面を作れるかどうかが鍵になると予想されます(具体的な時間帯を予測できる根拠はありません)。`
    : `試合中盤にどちらかのチームがギアを上げるタイミングが訪れると予想されます。`;
  return { turningPoint, mvp: standout ? { key: standout.key, nameJa: standout.nameJa, emoji: standout.emoji, overall: standout.overall } : null };
}

function buildAttackDirectionDecisionSrv(homeAvg, awayAvg) {
  const dirFor = (avg) => (avg.speed + avg.dribbling > avg.passing + avg.tactical) ? "サイドを起点にした攻撃" : "中央からの組み立て";
  return { homeDir: dirFor(homeAvg), awayDir: dirFor(awayAvg) };
}

function buildMatchFlowDecisionSrv(diff) {
  const phaseCount = 5;
  const lean = Math.max(-1, Math.min(1, diff / 30));
  const segments = [];
  for (let i = 0; i < phaseCount; i++) segments.push(((lean + (Math.random() - 0.5) * 1.1) >= 0 ? "home" : "away"));
  return segments;
}

function buildDangerZonesDecisionSrv(players) {
  const attackers = players.slice().sort((a, b) => ((b.attrs ? b.attrs.shooting : 0) + (b.attrs ? b.attrs.dribbling : 0)) - ((a.attrs ? a.attrs.shooting : 0) + (a.attrs ? a.attrs.dribbling : 0))).slice(0, 3);
  const agg = {};
  attackers.forEach((p) => (p.zones || []).forEach(([zoneLabel, n]) => { agg[zoneLabel] = Math.max(agg[zoneLabel] || 0, n); }));
  return Object.entries(agg).map(([zoneLabel, n]) => ({ zoneLabel, n }));
}

function poissonishSrv(lambda) {
  let n = 0, p = Math.exp(-lambda), cum = p, r = Math.random();
  while (cum < r && n < 8) { n++; p *= lambda / n; cum += p; }
  return n;
}

// 選手データ(1人分)の最低限のバリデーション。number/string型が壊れていると
// 以降の計算がNaN/例外になり得るため、ここで弾いておく。
function isValidPredictPlayer(p) {
  if (!p || typeof p !== "object") return false;
  if (typeof p.overall !== "number" || !Number.isFinite(p.overall)) return false;
  if (!p.attrs || typeof p.attrs !== "object") return false;
  if (!ATTR_KEYS_SRV.every((k) => typeof p.attrs[k] === "number" && Number.isFinite(p.attrs[k]))) return false;
  return true;
}

const MAX_PREDICT_PLAYERS_PER_SIDE = 60; // 悪用防止(登録選手数の実際の最大は40台なので十分な余裕を持たせた上限)

async function handlePredictMatch(body) {
  if (!body || typeof body !== "object") return { status: 400, body: { ok: false, error: "invalid JSON body" } };
  const { homeLabel, awayLabel, homePlayers, awayPlayers } = body;
  if (typeof homeLabel !== "string" || typeof awayLabel !== "string") {
    return { status: 400, body: { ok: false, error: "homeLabel and awayLabel (string) are required" } };
  }
  if (!Array.isArray(homePlayers) || !Array.isArray(awayPlayers)) {
    return { status: 400, body: { ok: false, error: "homePlayers and awayPlayers must be arrays" } };
  }
  if (homePlayers.length > MAX_PREDICT_PLAYERS_PER_SIDE || awayPlayers.length > MAX_PREDICT_PLAYERS_PER_SIDE) {
    return { status: 400, body: { ok: false, error: `too many players per side (max ${MAX_PREDICT_PLAYERS_PER_SIDE})` } };
  }
  const homeP = homePlayers.filter(isValidPredictPlayer);
  const awayP = awayPlayers.filter(isValidPredictPlayer);
  if (homeP.length !== homePlayers.length || awayP.length !== awayPlayers.length) {
    return { status: 400, body: { ok: false, error: "one or more player entries are malformed (missing/invalid overall or attrs)" } };
  }
  // 第6次監査で発見した欠陥の修正:
  //   選手が0人の側があると teamAvgSrv が**固定値62**を返すため、
  //   「◯◯は攻撃力で相手を上回っており(平均62.0 対 62.0)」という、
  //   定数から作った(しかも両者同値の)比較文が生成されていた。
  //   0 === 0 なので既存の長さ検証も素通りしていた。比較する材料が無いことを
  //   正直に伝えて断る(架空の平均値で比較文を作らない)。
  if (!homeP.length || !awayP.length) {
    return {
      status: 400,
      body: {
        ok: false,
        error: "each side needs at least one player",
        messageJa: "登録選手が1人もいないチームがあるため、能力値の比較ができません(架空の平均値で比較することはしません)。",
      },
    };
  }

  const homeOverall = teamAvgSrv(homeP, "overall"), awayOverall = teamAvgSrv(awayP, "overall");
  const homeAvg = computeAttrAveragesSrv(homeP), awayAvg = computeAttrAveragesSrv(awayP);
  const diff = homeOverall - awayOverall;

  // 予想スコア(ポワソン分布ベース、毎回ランダム再生成 = 「分析する」を押すたびに新しいAI予測)
  const homeLambda = Math.max(0.4, 1.35 + diff / 28);
  const awayLambda = Math.max(0.4, 1.15 - diff / 28);
  const homeGoals = poissonishSrv(homeLambda), awayGoals = poissonishSrv(awayLambda);
  const confidence = Math.round(50 + Math.min(38, Math.abs(diff) * 2.6));

  // ボール支配率予想(パス・戦術理解の平均差から算出)
  const homePossPctRaw = 50 + (homeAvg.passing + homeAvg.tactical - awayAvg.passing - awayAvg.tactical) / 6;
  const possessionHomePct = Math.max(30, Math.min(70, Math.round(homePossPctRaw)));

  // スタイル分析テキスト
  const homeStyle = homeAvg.passing + homeAvg.tactical > homeAvg.speed + homeAvg.shooting ? "ボール保持を軸にした組み立て" : "スピードと決定力を活かした縦への速さ";
  const awayStyle = awayAvg.passing + awayAvg.tactical > awayAvg.speed + awayAvg.shooting ? "ボール保持を軸にした組み立て" : "スピードと決定力を活かした縦への速さ";
  const styleText = `${homeLabel}は${homeStyle}が持ち味、対する${awayLabel}は${awayStyle}が持ち味とAIは分析しています。${Math.abs(diff) < 2 ? "登録選手の平均能力値はほぼ互角で、拮抗した展開が予想されます。" : (diff > 0 ? homeLabel + "がやや優勢という分析です。" : awayLabel + "がやや優勢という分析です。")}`;

  const { winFactor, loseFactor } = buildWinLossFactorsSrv(homeLabel, awayLabel, homeAvg, awayAvg, homeOverall, awayOverall);
  const matchFlowSegments = buildMatchFlowDecisionSrv(diff);
  const winnerLabelForTp = homeOverall >= awayOverall ? homeLabel : awayLabel;
  const { turningPoint, mvp } = buildTurningPointAndMvpSrv(homeLabel, awayLabel, homeP, awayP, winnerLabelForTp);
  const { homeDir, awayDir } = buildAttackDirectionDecisionSrv(homeAvg, awayAvg);
  const homeDangerZones = buildDangerZonesDecisionSrv(homeP.length ? homeP : []);
  const awayDangerZones = buildDangerZonesDecisionSrv(awayP.length ? awayP : []);

  const homeXIFull = pickLikelyXISrv(homeP), awayXIFull = pickLikelyXISrv(awayP);
  const toXIEntry = (p) => ({ key: p.key, nameJa: p.nameJa, emoji: p.emoji, overall: p.overall, position: p.position });
  const homeXI = homeXIFull.map(toXIEntry), awayXI = awayXIFull.map(toXIEntry);
  const homeFormation = formationStringSrv(homeXIFull), awayFormation = formationStringSrv(awayXIFull);

  return {
    status: 200,
    body: {
      ok: true,
      homeGoals, awayGoals, confidence, possessionHomePct,
      homeOverall, awayOverall,
      styleText, winFactor, loseFactor,
      matchFlowSegments, turningPoint, mvp,
      attackDirection: { homeText: homeDir, awayText: awayDir },
      homeXI, awayXI, homeFormation, awayFormation,
      dangerZones: { home: homeDangerZones, away: awayDangerZones },
    },
  };
}

// ============================================================
// Stage C: 対話エンジン(議論モード) ― RAG + LLM推論
// ============================================================
// 全体の流れ: 質問 →(フロントエンド側で議論トリガーを検出)→ Planner(この質問に
// 必要な情報を決定)→ RAG(知識ベース=API-Footballの実データから事実だけ取得)→
// LLM推論(取得した事実だけを根拠に考察)→ ①事実②統計③根拠④考察⑤結論⑥信頼度
// の6部構成で返す。
//
// 設計方針:
//  - 単純な質問(選手データ・順位・試合結果など)はこのAPIを一切使わず、これまで
//    通りフロントエンドのルールベースで即答する(コスト最適化)。このAPIは
//    フロントエンドが「議論トリガー」を検出したときだけ呼ばれる。
//  - ①事実②統計はRAGで取得した実データをサーバー側でそのまま整形する(LLMには
//    生成させない)。LLMが担当するのは③根拠④考察⑤結論とフォローアップ質問だけ。
//    これにより、LLMが数字や固有名詞を作ってしまうリスクを最小化する。
//  - ⑥信頼度はLLMの自己申告ではなく、実際にRAGで取得できたデータの充足率から
//    機械的に算出する(信頼度自体がハルシネーションしないように)。
//  - 監督コメント・采配評価は、現状のデータソース(API-Football)では取得できない
//    ため、常に「取得できていない」ことを明示する(信頼度の理由欄にも反映)。

// ---- 毎日学習エンジン(Learning Engine)への依存注入 ----
// server/learning/dailyJob.js 自身はこのファイル(server.js)をrequireしない設計
// なので、必要な関数(API-Football呼び出し・Upstashアクセス)をここでまとめて渡す。
// ---- 2026年8月・優先順位⑲: Knowledge Graph(相互に辿れる知識の構造化) ----
// 既存の relationshipIndex は「1つの関係に1つの相手」しか持てず、逆方向の探索も
// できなかった(そのファイル冒頭に正直な制約として書かれていたとおり)。
// クラブ→監督→戦術→選手→怪我→布陣→試合→分析→学習結果 を相互に辿るには
// 出る辺・入る辺の両方の索引が必要なため、本物の有向グラフとして作り直した。
// relationshipIndex は既存の呼び出し元との互換のためそのまま残している。
const { createKnowledgeGraph } = require("./knowledge/knowledgeGraph");
const knowledgeGraph = createKnowledgeGraph({
  upstashEnabled: UPSTASH_ENABLED, upstashCmd, upstashGetJSON, upstashSetJSON,
});
// ---- 2026年8月・優先順位⑳: 考えの変化を1本の線として記録する ----
// 見立て → 変わったきっかけ → 新しい見立て → 予測 → 結果 → 学び
const { createThoughtTimeline } = require("./memory/thoughtTimeline");
const thoughtTimeline = createThoughtTimeline({
  upstashEnabled: UPSTASH_ENABLED, upstashCmd, upstashGetJSON, upstashSetJSON,
});
// ---- 2026年8月・知識拡大フェーズ: クラブ調査ファイル(UEFA上位100の構造化知識) ----
// 日次収集(universeCollector)が書き、予測・議論・マッチ分析が読む。
// これにより「APIが今この瞬間失敗した=データ不足」ではなく、
// 「直近の実測値で補い、いつのデータかを明示する」動きになる。
const { createClubDossier } = require("./knowledge/clubDossier");
const clubDossier = createClubDossier({
  upstashEnabled: UPSTASH_ENABLED,
  // v92: 関数の参照を写し取らず、呼び出し時点の入口を通す(本番の挙動は同一。
  //   テストが保存先を差し替えたとき、ここだけ本物へ素通りしていた穴を塞ぐ)
  upstashCmd: (cmd) => upstashCmd(cmd),
  upstashGetJSON: (key) => upstashGetJSON(key),
  upstashSetJSON: (key, value) => upstashSetJSON(key, value),
});

// ---- 2026年8月・選手スカウティングの全面刷新(ご要望①〜⑩) ----
// 夜間バッチ(universeCollector)が作った索引を、サーバー起動後に一度だけ読み、
// 以後はメモリ上で検索する。最終方針⑥「利用者が質問した瞬間に重い処理を
// 行う設計は禁止」に従い、検索1回あたりの Redis / API アクセスは 0 回。
const playerSearch = require("./knowledge/playerSearch");
// v77(2026年9月1日・集客①): 試合個別ページ+サイトマップ(保存済みレコードの読み出しのみ)
const seoPages = require("./knowledge/seoPages");
const { CLUB_UNIVERSE } = require("./learning/clubUniverse");
const clubUniverseLib = require("./learning/clubUniverse"); // v104.1: resolveTeamId が収集と同じ照合を使う
const { collectClubPlayersBatch } = require("./learning/universeCollector");
const playerSearchDeps = {
  upstashEnabled: UPSTASH_ENABLED,
  // v100: clubDossier(v92)と同じく、関数の参照を写し取らず呼び出し時点の入口を通す(本番の挙動は同一。
  //   テストが保存先を差し替えたとき、選手索引の読み書きだけ本物へ素通りしていた穴を塞ぐ)
  upstashCmd: (cmd) => upstashCmd(cmd),
  upstashGetJSON: (key) => upstashGetJSON(key),
  upstashSetJSON: (key, value) => upstashSetJSON(key, value),
};
// ---- v98(2026年11月5日・利用者の指摘「登録選手データがない試合が多い」) ----
//   動的クラブ宇宙(見た試合のクラブを翌日までに取り込む)と、試合カード用のチーム知識
//   (teamId→クラブの照合・選手索引からの主力実測・調査ファイルの要約)。
//   どちらも「利用者の操作の瞬間に外部APIを呼ばない」(方針⑥)。
const { createDynamicUniverse } = require("./learning/dynamicUniverse");
const dynamicUniverse = createDynamicUniverse({ upstashEnabled: UPSTASH_ENABLED, upstashCmd: (cmd) => upstashCmd(cmd) });
const { createTeamKnowledge } = require("./knowledge/teamKnowledge");
// 選手索引(配列の行)をオブジェクトへ展開したものを、索引の読み込み時刻ごとに1回だけ作って使い回す
const playerObjectsCache = { loadedAt: -1, players: [] };
function getPlayerObjectsForKnowledge() {
  const st = playerIndexState;
  // まだ一度も読み込めていない/読み出しに失敗した(=「選手がいない」のではなく「分からない」)ときは players:null を返す。
  //   呼び出し側(teamKnowledge)は「取り込み中」ではなく「読み出せなかった」として扱う。
  if (!st || !st.loadedAt || (st.available === false && !(Array.isArray(st.rows) && st.rows.length))) return { players: null, builtAt: null, unavailable: true };
  if (!Array.isArray(st.rows) || !st.rows.length) return { players: [], builtAt: null };
  if (playerObjectsCache.loadedAt !== st.loadedAt) {
    playerObjectsCache.players = st.rows.map((r) => { try { return playerSearch.fromIndexRow(r); } catch (e) { return null; } }).filter(Boolean);
    playerObjectsCache.loadedAt = st.loadedAt;
  }
  return { players: playerObjectsCache.players, builtAt: (st.meta && st.meta.builtAt) || null };
}
// ---- v104.1(総点検): 選手索引を「使う前に必ず読み込む」 ----
//   選手索引はプロセス内メモリにあり、選手検索などが呼ばれたときに初めて保存先から読み込まれる。
//   試合カード・対戦分析・毎日の学習(主力の平均評価点)は、読み込みを待たずにメモリを直接見ていたため、
//   サーバーの再起動(反映のたびに起きる)の直後は「選手0人」として組み立てられ、試合カードには
//   「このクラブはまだ取り込み中です」と出ていた。しかもその結果がカードごとにキャッシュされる
//   (開始前5分・終了後は最長7日)。読み込み済みなら何もしない(30分に1回・保存先の読み出し3回程度)。
async function ensurePlayerIndexLoaded() {
  try { await loadPlayerIndex(false); } catch (e) { /* 読めなければ「読めなかった」として扱う(下の getPlayerObjectsForKnowledge) */ }
}
const teamKnowledge = createTeamKnowledge({
  CLUB_UNIVERSE, clubDossier, dynamicUniverse,
  isSecondaryName: dynamicUniverse.isSecondaryName, // v104.1(総点検): 2軍・女子・ユースは「候補にしない」と正直に返す
  getPlayerRows: getPlayerObjectsForKnowledge,
  upstashEnabled: UPSTASH_ENABLED, upstashCmd: (cmd) => upstashCmd(cmd), upstashGetJSON: (key) => upstashGetJSON(key),
});
// 固定名簿のチームか(候補記録から除外するため)。照合表が未構築なら裏で作り始め、名前で判定する
function isStaticUniverseTeam(teamId, name) {
  try { teamKnowledge.ensureMap(false).catch(() => {}); } catch (e) { /* noop */ }
  return teamKnowledge.isStaticTeamSync(teamId, name);
}
// ---- v104.6(クラブの印): クラブの英語名から、提供元(API-Football)のクラブ番号を引く ----
//   選手の画面・「きのうからの変化」は、クラブを名前(このアプリの英語表記)でしか持っていない。印を出すには番号が要るので、
//   照合表(kb:universe:teammap = 固定名簿 + 毎日の収集が「その番号で実際に集めた」と確かめた動的クラブ)から引く。
//   ・名前は完全一致だけ(似た名前の別クラブの印を出さない)。照合表は「1つの名前に1つの番号」しか載せていない(teamKnowledge の作り方)。
//     それでも同じ名前に別の番号が見つかったら、その名前は引かない(どちらの印も出さない)。
//   ・まだ確かめられていない動的クラブ・照合表に無い名前は null(印は出ない=名前だけ)。
//   ・照合表は teamKnowledge が6時間ごとに作り直す(ここが保存先を読むのは、そのときだけ)。読めなければ、前の表のまま(無ければ、全部 null)。
//   ・作り直しが遅いとき(保存先の調子が悪いとき)は、1.5秒で待つのをやめて、前の表で答える(印のために、応答を遅らせない。作り直しは裏で続く)。
const CLUB_ID_LOOKUP_WAIT_MS = 1500;
function buildClubIdByName(byTeamId) {
  const m = new Map();
  if (!byTeamId || typeof byTeamId.values !== "function") return m;
  for (const e of byTeamId.values()) {
    if (!e || typeof e.nameEn !== "string" || !e.nameEn || e.unverified) continue;
    const id = teamIdOrNull(e.teamId);
    if (id === null) continue;
    if (m.has(e.nameEn)) { if (m.get(e.nameEn) !== id) m.set(e.nameEn, null); continue; }
    m.set(e.nameEn, id);
  }
  return m;
}
const clubIdByNameState = { src: null, map: new Map() };
/** @returns {Promise<(nameEn: string) => (number|null)>} クラブの英語名 → 番号(分からなければ null)を引く関数 */
async function loadClubIdByName() {
  let byId = null, timer = null;
  try {
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve(null), CLUB_ID_LOOKUP_WAIT_MS); if (timer && typeof timer.unref === "function") timer.unref(); });
    byId = await Promise.race([teamKnowledge.ensureMap(false), late]);
  } catch (e) { console.warn("[club-id] team_map_failed:", (e && (e.code || e.message)) || e); }
  finally { if (timer) clearTimeout(timer); }
  if (byId && byId !== clubIdByNameState.src) {
    // 作り直した表が空(保存先を読めなかったときの形)で、前の表に中身があるなら、前の表を使い続ける(クラブが一度に全部消えることはない)
    const next = buildClubIdByName(byId);
    if (next.size > 0 || clubIdByNameState.map.size === 0) clubIdByNameState.map = next;
    if (byId.size > 0 || !clubIdByNameState.byId) clubIdByNameState.byId = byId; // v104.7: 中身のある照合表そのものも覚えておく(下の loadTrackedTeamCheck)
    clubIdByNameState.src = byId;
  }
  const m = clubIdByNameState.map;
  return (nameEn) => { const v = typeof nameEn === "string" ? m.get(nameEn) : undefined; return v === undefined ? null : v; };
}
/**
 * v104.7: クラブの番号が「AIが追いかけている固定名簿のクラブ」かを確かめる関数を返す。
 *   照合表(番号 → クラブ)にあって、あとから自動で足した動的クラブでないもの。名前では判定しない(同じ名前の別クラブを拾わない)。
 *   照合表がまだ無い・読めないときは、どの番号も false(=「学習している大会かどうか」だけで主な試合を決める)。
 */
async function loadTrackedTeamCheck() {
  await loadClubIdByName(); // 照合表を用意する(待つのは 1.5 秒まで。読めなければ、前の表のまま)
  const byId = clubIdByNameState.byId || null;
  return (id) => {
    if (!byId || id === null || id === undefined || id === "" || typeof id === "boolean") return false;
    const n = Number(id);
    if (!Number.isFinite(n)) return false;
    const e = byId.get(n);
    return !!(e && !e.dynamic);
  };
}
/**
 * v104.7: クラブの番号から、日本語のクラブ名を引く関数を返す(試合の一覧を、日本語のクラブ名で検索できるようにするため)。
 *   照合表は、直前の loadTrackedTeamCheck が用意したものを使う(ここでは待たない)。
 *   照合表に無い・番号がまだ確かめられていない(unverified)・日本語の文字を含む名前を持っていないクラブは null
 *   (あとから自動で足したクラブは、日本語名の欄に英語名が入っていることがある。それは日本語名として渡さない)。
 */
function clubJaNameLookup() {
  const byId = clubIdByNameState.byId || null;
  return (id) => {
    if (!byId || id === null || id === undefined || id === "" || typeof id === "boolean") return null;
    const n = Number(id);
    if (!Number.isFinite(n)) return null;
    const e = byId.get(n);
    if (!e || e.unverified || typeof e.nameJa !== "string" || !e.nameJa) return null;
    return /[\u3040-\u30ff\u3400-\u9fff]/.test(e.nameJa) ? e.nameJa : null;
  };
}

// ============================================================================
// 2026年8月7日・「データはあるのに検索できない」の構造的な対処
// ----------------------------------------------------------------------------
// 本番の実測: 選手記録1,378件・名簿42クラブが保存済みなのに、索引は0人。
// 索引づくりが長い毎日の学習ジョブの最後にあり、そこまで到達していなかった。
// 索引づくりは外部APIを1回も使わない(保存済みの材料だけで完結する)ので、
// 長いジョブから切り離し、単体で作り直せるようにする。
// ============================================================================
let indexRebuildInFlight = false;
let lastIndexRebuild = null;   // 直前の実行結果(画面と調査のために持つ)
let playerCollectInFlight = false;
let lastPlayerCollect = null;

// ---- 2026年8月7日・「索引はできたが主要クラブが入っていない」への対処 ----
//   実測: 索引1,401人だが42クラブぶんしかなく、Arsenal/Barcelona/Bayern/
//   Man City/Liverpool/PSG が丸ごと不在。国籍Spainは2人、平均評価は354人だけ。
//   全100クラブの選手を成績つきで取る処理が、長い学習ジョブの後半にあり、
//   そこへ到達する前に学習が終わっていたため。
//   索引づくりと同じく、この収集も切り離して単体で回せるようにする。
async function collectPlayersNow(opts) {
  if (playerCollectInFlight) {
    return { ok: false, alreadyRunning: true, reasonJa: "選手データの収集は既に実行中です。" };
  }
  playerCollectInFlight = true;
  const t0 = Date.now();
  try {
    const r = await collectClubPlayersBatch({
      callApiFootball: (endpoint, params) => callApiFootball(endpoint, params, { jobCall: true }),
      clubDossier, apiBudget: await getApiBudget().catch(() => null),
      upstashGetJSON, upstashSetJSON, upstashCmd,
    }, {
      nowMs: Date.now(),
      clubLimit: Number(process.env.PLAYER_COLLECT_CLUB_LIMIT) || 25,
      trigger: (opts && opts.trigger) || "manual",
    });
    const out = { ...r, tookMs: Date.now() - t0, trigger: (opts && opts.trigger) || "manual" };
    lastPlayerCollect = out;
    await upstashSetJSON("kb:universe:lastplayercollect", out).catch(() => {});
    if (out.ok) await loadPlayerIndex(true).catch(() => {});
    console.log("[player-collect]", JSON.stringify({
      ok: out.ok, clubsFetched: out.clubsFetched, playersFetched: out.playersFetched,
      apiRequests: out.apiRequests, indexCount: out.indexCount, indexClubs: out.indexClubs,
      cursor: `${out.cursorBefore}->${out.cursorAfter}`, tookMs: out.tookMs, reasonJa: out.reasonJa,
    }));
    return out;
  } catch (e) {
    const out = { ok: false, reasonJa: `選手データの収集に失敗しました: ${e.message}`, tookMs: Date.now() - t0 };
    lastPlayerCollect = out;
    console.error("[player-collect failed]", e && e.message);
    return out;
  } finally {
    playerCollectInFlight = false;
  }
}

// ---- v100(2026年11月8日・総点検): 作り直したばかりの索引を、また全件読み直して作り直さない ----
//   本番実測: 毎晩の収集が索引を作った数分後に、自動QAが「昨日は言えたことが1件言えない
//   (ANSWER_REGRESSION)」の修復としてこの関数を呼び、保存先の選手記録6,000件以上を読み直していた
//   (1回約6,200コマンド・学習のたび=1日約1.2万コマンド。Upstash 消費の最大項目で、直せる異常でもなかった)。
//   直近 INDEX_REBUILD_MIN_INTERVAL_MS(既定6時間)以内に作られた索引があるときは、理由を返して見送る。
//   force:true(手動・索引が無い場合の自己修復)は従来どおり作り直す。
const INDEX_REBUILD_MIN_INTERVAL_MS = Number(process.env.INDEX_REBUILD_MIN_INTERVAL_MS) || 6 * 60 * 60 * 1000;
async function rebuildPlayerIndexNow(opts) {
  if (indexRebuildInFlight) {
    return { ok: false, alreadyRunning: true, reasonJa: "索引の作り直しは既に実行中です。" };
  }
  if (!(opts && opts.force)) {
    try {
      // 保存先の最新の索引メタ(builtAt)で判定する(プロセス内の30分キャッシュは収集前の古い内容のことがある)
      const idx = await loadPlayerIndex(true).catch(() => null);
      const builtMs = idx && idx.meta && idx.meta.builtAt ? new Date(idx.meta.builtAt).getTime() : NaN;
      const ageMs = Number.isFinite(builtMs) ? Date.now() - builtMs : NaN;
      if (Number.isFinite(ageMs) && ageMs >= 0 && ageMs < INDEX_REBUILD_MIN_INTERVAL_MS && (idx.rows || []).length > 0) {
        return {
          ok: false, skippedFresh: true, count: null, apiCalls: 0, redisReads: 0,
          builtAt: idx.meta.builtAt, ageMinutes: Math.round(ageMs / 60000), trigger: (opts && opts.trigger) || "manual",
          reasonJa: `選手索引は${Math.round(ageMs / 60000)}分前(${idx.meta.builtAt})に作られたばかりのため、作り直しを見送りました(保存先の読み出し約${(idx.rows || []).length.toLocaleString("en-US")}件を省きます。${Math.round(INDEX_REBUILD_MIN_INTERVAL_MS / 3600000)}時間以上たっていれば作り直します)。`,
        };
      }
    } catch (e) { /* 鮮度の確認に失敗したら従来どおり作り直す(作り直さない方が危険) */ }
  }
  indexRebuildInFlight = true;
  const t0 = Date.now();
  try {
    const r = await playerSearch.rebuildIndexFromStore(playerSearchDeps, {
      clubDossier,
      clubs: CLUB_UNIVERSE,
      nowMs: Date.now(),
      dateKey: appDateKey(),
      playerRecordCap: Number(process.env.INDEX_REBUILD_RECORD_CAP) || 6000,
    });
    const out = { ...r, tookMs: Date.now() - t0, at: new Date().toISOString(), trigger: (opts && opts.trigger) || "manual" };
    lastIndexRebuild = out;
    await upstashSetJSON("kb:player:index:lastrebuild", out).catch(() => {});
    // 作り直した内容をすぐ画面に反映する
    if (out.ok) await loadPlayerIndex(true).catch(() => {});
    console.log("[player-index rebuild]", JSON.stringify({
      ok: out.ok, count: out.count, fromSquads: out.fromSquads, fromRecords: out.fromRecords,
      redisReads: out.redisReads, tookMs: out.tookMs, reasonJa: out.reasonJa,
    }));
    return out;
  } catch (e) {
    const out = { ok: false, reasonJa: `索引の作り直しに失敗しました: ${e.message}`, tookMs: Date.now() - t0, at: new Date().toISOString() };
    lastIndexRebuild = out;
    console.error("[player-index rebuild failed]", e && e.message);
    return out;
  } finally {
    indexRebuildInFlight = false;
  }
}
// 索引の再読み込み間隔。夜間バッチは1日1回しか索引を書き換えないため、
// 30分ごとに確認すれば十分(それでもRedis読み出しは1日150回程度で収まる)。
const PLAYER_INDEX_TTL_MS = Number(process.env.PLAYER_INDEX_TTL_MS) || 30 * 60 * 1000;
// 読み出しに失敗したときまで30分待つと、一瞬の通信断で機能が30分止まる。
// 失敗したときだけ短い間隔で再挑戦する。
const PLAYER_INDEX_RETRY_MS = Number(process.env.PLAYER_INDEX_RETRY_MS) || 60 * 1000;
const playerIndexState = {
  rows: [], meta: null, loadedAt: 0, loading: null,
  available: false, reasonJa: null, loadMs: null, facets: null,
  partial: false, lastError: null,
};

async function loadPlayerIndex(force) {
  const now = Date.now();
  const ttl = (playerIndexState.available && !playerIndexState.partial) ? PLAYER_INDEX_TTL_MS : PLAYER_INDEX_RETRY_MS;
  if (!force && playerIndexState.loadedAt && (now - playerIndexState.loadedAt) < ttl) {
    return playerIndexState;
  }
  // 同時アクセスで多重に読み込まないよう、進行中の読み込みを共有する
  if (playerIndexState.loading) return playerIndexState.loading;
  playerIndexState.loading = (async () => {
    const t0 = Date.now();
    try {
      const r = await playerSearch.loadIndex(playerSearchDeps);
      const gotRows = (r.rows || []).length;
      // ---- 2026年8月の監査で発見した2つの穴への対処 ----
      // ① 一部のブロックだけ読めなかったとき、以前は「少ない件数の完全な結果」
      //    として返していた。不完全であることを必ず伝える。
      // ② 一時的な失敗で0件になったとき、以前は手元の正しい索引を捨てて
      //    「索引はまだ作られていません」と答えていた。前回読めた内容を保持する。
      if (gotRows === 0 && playerIndexState.rows.length > 0 && r.available !== true) {
        playerIndexState.partial = true;
        playerIndexState.lastError = r.reasonJa || "索引の読み出しに失敗しました。";
        playerIndexState.reasonJa = `索引の再読み込みに失敗したため、前回読み込んだ${playerIndexState.rows.length}人ぶんの内容を表示しています(${r.reasonJa || "原因不明"})。`;
      } else {
        // ---- v74(2026年9月1日・利用者の指摘): 読み込み時にも女子・ユース等を弾く ----
        //   索引の作り直しは夜間なので、保存済みの索引に混入が残っている間も
        //   画面には出さない(即日で直る防波堤)。外した件数は隠さず記録する。
        // ---- v91(2026年9月10日): 同じ防波堤を「選手IDの記憶」にも広げる ----
        //   v89でチーム名による判定を入れたが、提供元がクラブの**男子チームID**に
        //   女子部門の成績を紐づけている選手は、行のチーム名が男子クラブ名のため
        //   この名前フィルタでは構造的に弾けない(M. Tanikawaが実際にそうだった)。
        //   毎晩の学習が記録する kb:player:womensexcluded を読み、IDでも弾く。
        let womensIds = null;
        try {
          const wk = UPSTASH_ENABLED ? await upstashGetJSON("kb:player:womensexcluded").catch(() => null) : null;
          if (wk && wk.ids) womensIds = new Set(Object.keys(wk.ids).map(Number));
        } catch (e) { /* 読めなくても名前フィルタは効く(劣化しない) */ }
        const allRows = r.rows || [];
        const VAR_RE = matchupLib.SQUAD_VARIANT_RE;
        const CI = playerSearch.COL;
        playerIndexState.rows = allRows.filter((row) => !VAR_RE.test(String(row[CI.teamEn] || ""))
          && !VAR_RE.test(String(row[CI.teamJa] || ""))
          && !(womensIds && womensIds.has(Number(row[CI.id]))));
        playerIndexState.droppedVariantRows = allRows.length - playerIndexState.rows.length;
        playerIndexState.meta = r.meta || null;
        // 「目次があるのか無いのか」は原因の切り分けに直結するので必ず持ち回す
        playerIndexState.metaFound = r.metaFound !== undefined ? r.metaFound : !!r.meta;
        playerIndexState.expectedCount = r.expectedCount ?? null;
        playerIndexState.available = r.available !== false;
        playerIndexState.partial = r.partial === true;
        playerIndexState.reasonJa = r.reasonJa || null;
        playerIndexState.lastError = r.partial ? r.reasonJa : null;
        playerIndexState.facets = playerIndexState.rows.length ? playerSearch.facetsOf(playerIndexState.rows) : null;
      }
    } catch (e) {
      playerIndexState.available = false;
      playerIndexState.partial = true;
      playerIndexState.lastError = e.message;
      playerIndexState.reasonJa = `選手索引の読み出しに失敗しました: ${e.message}`;
    }
    playerIndexState.loadMs = Date.now() - t0;
    playerIndexState.loadedAt = Date.now();
    playerIndexState.loading = null;
    return playerIndexState;
  })();
  return playerIndexState.loading;
}

// ---- 詳細画面用の補助データ(直近5試合・移籍履歴・怪我履歴)----
// 検索には使わないので、**選手を1人開いたときに初めて**読み、以後キャッシュする。
const playerDetailStores = { recent5: null, transfers: null, injuries: null, loadedAt: 0, loading: null };
const DETAIL_STORE_TTL_MS = Number(process.env.DETAIL_STORE_TTL_MS) || 30 * 60 * 1000;
async function loadPlayerDetailStores() {
  const now = Date.now();
  if (playerDetailStores.loadedAt && (now - playerDetailStores.loadedAt) < DETAIL_STORE_TTL_MS) return playerDetailStores;
  if (playerDetailStores.loading) return playerDetailStores.loading;
  playerDetailStores.loading = (async () => {
    try {
      const [r5, tr, inj] = await Promise.all([
        playerSearch.loadShardedMap(playerSearchDeps, playerSearch.DETAIL_KEYS.recent5).catch(() => ({ map: {} })),
        playerSearch.loadShardedMap(playerSearchDeps, playerSearch.DETAIL_KEYS.transfers).catch(() => ({ map: {} })),
        playerSearch.loadShardedMap(playerSearchDeps, playerSearch.DETAIL_KEYS.injuries).catch(() => ({ map: {} })),
      ]);
      playerDetailStores.recent5 = r5.map || {};
      playerDetailStores.transfers = tr.map || {};
      playerDetailStores.injuries = inj.map || {};
    } catch (e) {
      playerDetailStores.recent5 = playerDetailStores.recent5 || {};
      playerDetailStores.transfers = playerDetailStores.transfers || {};
      playerDetailStores.injuries = playerDetailStores.injuries || {};
    }
    playerDetailStores.loadedAt = Date.now();
    playerDetailStores.loading = null;
    return playerDetailStores;
  })();
  return playerDetailStores.loading;
}

// ---- 人気検索・急上昇(⑤)----
// 検索されるたびに数えるが、Redisへの書き込みは**まとめて**行う
// (1検索1書き込みにすると、無料枠をすぐ使い切る)。
const searchTally = new Map();          // playerId -> 今日の検索回数(メモリ上)
let searchTallyFlushedAt = 0;
const SEARCH_FLUSH_INTERVAL_MS = Number(process.env.SEARCH_FLUSH_INTERVAL_MS) || 10 * 60 * 1000;
const SEARCH_TALLY_MAX = 2000;
// 「今日の注目・人気・急上昇」は選手検索タブを開くたびに呼ばれる。
// 中身は1日単位でしか変わらないので、数分キャッシュしてRedisへの往復を防ぐ。
const HIGHLIGHTS_CACHE_MS = Number(process.env.HIGHLIGHTS_CACHE_MS) || 5 * 60 * 1000;
// 選手詳細の本文キャッシュ。索引は1日1回しか変わらないので数分で十分。
// (索引が入れ替わったときは loadPlayerIndex 側で作り直されるため、
//   古い内容が長く残ることはない)
const PLAYER_DETAIL_CACHE_MS = Number(process.env.PLAYER_DETAIL_CACHE_MS) || 5 * 60 * 1000;
function notePlayerViewed(id) {
  if (!id) return;
  if (searchTally.size >= SEARCH_TALLY_MAX && !searchTally.has(id)) return;
  searchTally.set(id, (searchTally.get(id) || 0) + 1);
}
async function flushSearchTally() {
  if (!UPSTASH_ENABLED || searchTally.size === 0) return;
  const now = Date.now();
  if (now - searchTallyFlushedAt < SEARCH_FLUSH_INTERVAL_MS) return;
  searchTallyFlushedAt = now;
  const todayKey = appDateKey();
  const snapshot = [...searchTally.entries()];
  searchTally.clear();
  try {
    const prev = (await upstashGetJSON(`kb:player:views:${todayKey}`).catch(() => null)) || {};
    for (const [id, n] of snapshot) prev[id] = (prev[id] || 0) + n;
    // 上位500人だけ残す(無制限に増やさない)
    const trimmed = Object.fromEntries(
      Object.entries(prev).sort((a, b) => b[1] - a[1]).slice(0, 500)
    );
    await upstashSetJSON(`kb:player:views:${todayKey}`, trimmed);
    await upstashCmd(["EXPIRE", `kb:player:views:${todayKey}`, String(14 * 86400)]).catch(() => {});
  } catch (e) {
    // ベストエフォート。失敗しても検索は止めない。
    // ただし数えた回数を黙って捨てると「人気」が実態より少なく出るので、
    // メモリへ戻して次回の書き込みに合流させる。
    for (const [id, n] of snapshot) {
      if (searchTally.size >= SEARCH_TALLY_MAX && !searchTally.has(id)) break;
      searchTally.set(id, (searchTally.get(id) || 0) + n);
    }
    searchTallyFlushedAt = 0;   // 次のリクエストで再試行できるようにする
  }
}

/** クエリ文字列 → playerSearch が理解する検索条件 */
function parsePlayerQuery(sp) {
  const num = (k) => {
    const v = sp.get(k);
    if (v === null || v === "") return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };
  // 監査での指摘: 上限が無いと、URLいっぱいに詰めたリスト(数千件)と
  // 索引の全行の総当たりになり、1リクエストでイベントループを数百ミリ秒占有できる。
  const MAX_LIST_ITEMS = 60;
  const list = (k) => {
    const v = sp.get(k);
    if (!v) return [];
    return v.split(",").map((x) => x.trim()).filter(Boolean).slice(0, MAX_LIST_ITEMS);
  };
  const injuredRaw = sp.get("injured");
  return {
    name: (sp.get("name") || sp.get("q") || "").trim(),
    club: (sp.get("club") || "").trim(),
    clubs: list("clubs"),
    nationality: (sp.get("nationality") || "").trim(),
    nationalities: list("nationalities"),
    leagueIds: list("leagues"),
    positions: list("positions"),
    detailedPositions: list("detailedPositions"),
    injured: injuredRaw === "true" ? true : injuredRaw === "false" ? false : undefined,
    ageMin: num("ageMin"), ageMax: num("ageMax"),
    heightMin: num("heightMin"), heightMax: num("heightMax"),
    minutesMin: num("minutesMin"), minutesMax: num("minutesMax"),
    goalsMin: num("goalsMin"), goalsMax: num("goalsMax"),
    assistsMin: num("assistsMin"), assistsMax: num("assistsMax"),
    ratingMin: num("ratingMin"), ratingMax: num("ratingMax"),
    formMin: num("formMin"), formMax: num("formMax"),
    // 2026年8月・「選手検索」統合で追加
    startRateMin: num("startRateMin"), startRateMax: num("startRateMax"),
    minutesPerAppMin: num("minutesPerAppMin"), minutesPerAppMax: num("minutesPerAppMax"),
    recent5Min: num("recent5Min"), recent5Max: num("recent5Max"),
    sort: sp.get("sort") || "rating",
    order: sp.get("order") === "asc" ? "asc" : "desc",
  };
}

const PLAYER_NOT_INCLUDED_JA = "総合点・能力値・ヒートマップはAPI-Footballでは提供されないため、収集済みデータには含まれません(実測の出場・得点・アシスト・平均評価などのみ)。";

/** 索引が空のときに返す、正直な理由つきの応答 */
function playerIndexUnavailableBody(state) {
  return {
    ok: true,
    available: false,
    indexedCount: 0,
    reasonJa: state.reasonJa
      || "選手の検索索引がまだ作られていません。毎日の学習(日次ジョブ)が次に実行されたときに作成され、その直後から検索できるようになります。",
    players: [], items: [], total: 0, page: 1, perPage: 24, totalPages: 1, hasNext: false, hasPrev: false,
    notIncludedJa: PLAYER_NOT_INCLUDED_JA,
    unavailableFieldsJa: playerSearch.UNAVAILABLE_SEARCH_FIELDS_JA,
  };
}

/**
 * 新しい索引がまだ無い間(=このコードを上げてから夜間バッチが1回走るまで)、
 * 旧世代の名前索引(kb:player:searchIndex)で従来どおり名前検索ができるようにする。
 * 最終方針①「劣化禁止」への対応: 新機能を入れた日に、既にできていたことが
 * 一時的にでもできなくなるのを避ける。
 */
async function legacyPlayerNameSearch(query, limit) {
  const found = await clubDossier.searchPlayers(query, { limit });
  const players = [];
  for (const hit of found.results || []) {
    const rec = await clubDossier.getPlayer(hit.id);
    if (!rec) {
      players.push({ ...hit, recordUnavailableJa: "選手記録の読み出しに失敗しました(索引にはあります)。" });
      continue;
    }
    // 記録ファイルは stats を入れ子で持つが、画面は索引と同じ「平ら」な形を期待する。
    // ここで揃えないと、値があるのに全部「未取得」と表示される(監査での指摘)。
    const st = rec.stats || {};
    players.push({
      ...rec,
      matchedName: hit.name,
      positionJa: playerSearch.BROAD_POSITION_JA[rec.position] || rec.position || null,
      heightCm: playerSearch.parseHeightCm(rec.height),
      appearances: st.appearances ?? null,
      minutes: st.minutes ?? null,
      goals: st.goals ?? null,
      assists: st.assists ?? null,
      rating: st.rating ?? null,
      keyPasses: st.keyPasses ?? null,
      passAccuracyPct: st.passAccuracyPct ?? null,
      dribbleSuccessRatePct: st.dribbleSuccessRatePct ?? null,
      defensiveActions: st.defensiveActions ?? null,
      duelWinRatePct: st.duelWinRatePct ?? null,
      injured: false,
      injuryChecked: false,
      injuryNoteJa: "旧方式の名前検索では怪我の有無を判定していません。",
      formDelta: null,
      detailedPosition: null, detailedPositionJa: null,
      photo: rec.id ? `https://media.api-sports.io/football/players/${rec.id}.png` : null,
    });
  }
  return {
    ok: true,
    available: found.available !== false,
    legacyIndex: true,
    reasonJa: found.reasonJa || null,
    noteJa: "新しい複数条件の索引はまだ作られていないため、従来の名前検索(前日までに収集した名簿)で応答しています。次の日次学習が走ると、複数条件での絞り込みが使えるようになります。",
    query, indexedCount: found.indexedCount ?? null,
    players, items: players,
    total: players.length, page: 1, perPage: limit, totalPages: 1, hasNext: false, hasPrev: false,
    tookMs: null,
    notIncludedJa: PLAYER_NOT_INCLUDED_JA,
    unavailableFieldsJa: playerSearch.UNAVAILABLE_SEARCH_FIELDS_JA,
    sourceJa: "毎日の学習でAPI-Footballから収集し保存した実測値です。",
  };
}

const learningDeps = {
  // 2026年8月・欠陥Aの修正: 日次ジョブ(バッチ)の呼び出しであることを明示し、
  // 利用者用の予約枠を食い潰さないようにする。
  callApiFootball: (endpoint, params) => callApiFootball(endpoint, params, { jobCall: true }),
  // 自己改善ループ①: API成功率の実測(自己診断の材料)
  getApiCallStats: apiCallStatsSnapshot,
  // (自己改善履歴の読み出しはdaily-report側で行う)
  resolveTeamId: (name) => resolveTeamId(name, { jobCall: true }),
  upstashEnabled: UPSTASH_ENABLED, upstashCmd, upstashGetJSON, upstashSetJSON,
  // Knowledge Engine Layer2(固定知識の自動生成)・Layer3(AIの毎日の見解)は
  // LLMを使う。未設定(APIキー無し)の環境でも安全に動く(dailyJob.js側で
  // generateLLMが無い場合は正直にスキップし、llmSkippedReasonsに記録する)。
  generateLLM,
  // 2026年8月・優先順位⑪: 契約プランの1日あたり上限を自動判定するための関数。
  // これを渡しておくと、日次ジョブがAPI_DAILY_BUDGETの手動設定に頼らず、
  // 実際の契約プランに合わせて自動的に予算を決められる。
  getApiPlanInfo,
  // 2026年8月: 予算インスタンスを共有し、日次ジョブ側で二重計上しないようにする
  getSharedApiBudget: getApiBudget,
  // 第7次監査で追加: 学習の記録キーを、利用者のいる地域(既定=日本)の日付に合わせる。
  // これが無いとUTC基準になり、日本の利用者が「今朝動いた」と感じる実行が
  // 前日の記録として保存され、健康診断が一日中「実行記録がありません」と誤報していた。
  appDateKey,
  // 優先順位⑲/⑳: 知識グラフと、考えの変化の時系列
  knowledgeGraph, thoughtTimeline,
  // ---- v98 ----
  // 主力選手の平均評価点(特徴量 squadRatingDiff)。プロセス内の選手索引だけを引く(外部APIなし)
  // v104.1(総点検): 毎日の学習でも、選手索引を読み込んでから主力の平均評価点を引く(再起動直後の学習で特徴量が欠けない)
  squadRatingOf: async (teamId, nameHint) => { await ensurePlayerIndexLoaded(); return teamKnowledge.squadRatingForFeature(teamId, nameHint); },
  // v105 L/E/N: 予想スタメン・先発11人の評価点・得点者の予想に使う選手索引(プロセス内の索引を引くだけ。外部APIなし)
  playersOfTeam: async (teamId, nameHint) => { await ensurePlayerIndexLoaded(); return teamKnowledge.playersForTeam(teamId, nameHint); },
  allIndexPlayers: async () => { await ensurePlayerIndexLoaded(); const r = getPlayerObjectsForKnowledge(); return Array.isArray(r.players) ? r.players : null; },
  // 動的クラブ宇宙(候補の記録・今日の採用・収集日の記録)
  dynamicUniverse,
  // ---- v99 ----
  // 保存先(Upstash)コマンドの、このプロセス起動からの累計(単調増加)。
  // 学習が段階ごとに「開始時との差」を取り、1回の学習でどこが何件使うかを実測・開示する。
  storeCommandsSoFar: () => upstashUsage.processCommands,
};

// ---- Stage E: Knowledge Engine / Memory Engine / Knowledge Graph への依存注入 ----
// これらもUpstash Redisだけを永続化先とするため、既存のupstashCmd/GetJSON/SetJSON
// をそのまま注入する(新しいデータベースを別途用意する必要はない)。Upstash未設定の
// 環境では、すべて「正直に何もしない」フォールバックとして動作する(既存パターンを踏襲)。
const knowledgeStore = createKnowledgeStore({
  upstashEnabled: UPSTASH_ENABLED, upstashCmd, upstashGetJSON, upstashSetJSON,
});
const relationshipIndex = createRelationshipIndex({
  upstashEnabled: UPSTASH_ENABLED, upstashGetJSON, upstashSetJSON,
});
const memoryStore = createMemoryStore({
  upstashEnabled: UPSTASH_ENABLED, upstashCmd, upstashGetJSON, upstashSetJSON,
});

// ---- 2026年8月7日・ご指示: 毎日の学習が終わった直後に、サーバー自身が
//      「本当に昨日より賢くなったか」を自動で検証する(autoQA.js)。
//      異常を見つけたら直せるものはその場で直し、直した後にもう一度測る。
const autoQA = createAutoQA({
  upstashEnabled: UPSTASH_ENABLED, upstashCmd, upstashGetJSON, upstashSetJSON,
  appDateKey,
  memoryStore, clubDossier, playerSearch,
  loadPlayerIndex: (forceFresh) => loadPlayerIndex(forceFresh),
  learningStages: LEARNING_STAGES,
  registeredTeams: CLUB_UNIVERSE,
  // 自己修復で呼べる処理。いずれも既存の仕組みをそのまま使う(新しい経路は作らない)。
  repair: {
    rebuildPlayerIndex: () => rebuildPlayerIndexNow({ reason: "autoQA" }),
    collectPlayers: () => collectPlayersNow({ reason: "autoQA" }),
    resolvePredictions: () => handleAutoCollectPredictions({ jobCall: true }).then((r) => (r && r.body) || r),
    // 学習そのものの再実行は、二重実行を防ぐロックを持つ既存の入口を通す
    runDailyLearning: () => triggerDailyLearningForRepair(),
  },
  now: () => Date.now(),
});
// 画面が実際に使う分だけを取り出して返す(応答を小さくするため)。
// 「今日の答えの全文」「学習の全段階ログ」「反映確認の内訳」は
// 調査用であって、カードは読まない。/api/qa/run では全部返す。
function buildPublicQaReport(rep) {
  const diff = (rep.answers && rep.answers.diff) || {};
  const an = rep.anomalies || {};
  const lr = rep.learning || {};
  return {
    ok: rep.ok === true,
    available: true,
    dateKey: rep.dateKey || null,
    comparedWith: rep.comparedWith || null,
    finishedAt: rep.finishedAt || null,
    learning: {
      ok: lr.ok === true, available: lr.available === true, finished: lr.finished === true,
      date: lr.date || null, expectedStageCount: lr.expectedStageCount ?? null,
      reachedStageCount: lr.reachedStageCount ?? null, stoppedAtJa: lr.stoppedAtJa || null,
      reasonJa: lr.reasonJa || null,
    },
    answers: {
      diff: {
        hasYesterday: diff.hasYesterday === true,
        grew: diff.grew === undefined ? null : diff.grew,
        newFactTotal: diff.newFactTotal || 0,
        changedFactTotal: diff.changedFactTotal || 0,
        lostFactTotal: diff.lostFactTotal || 0,
        newlyAnswerableCount: diff.newlyAnswerableCount || 0,
        countingNoteJa: diff.countingNoteJa || null,
        verdictJa: diff.verdictJa || null,
        items: (diff.items || []).map((i) => ({
          id: i.id, questionJa: i.questionJa, subjectJa: i.subjectJa || null,
          volatile: i.volatile === true, churn: i.churn || null, churnNoteJa: i.churnNoteJa || null,
          hadYesterday: i.hadYesterday, canAnswerToday: i.canAnswerToday, newlyAnswerable: i.newlyAnswerable,
          factCountToday: i.factCountToday, factCountYesterday: i.factCountYesterday,
          newFacts: (i.newFacts || []).slice(0, 5),
          changedFacts: (i.changedFacts || []).slice(0, 5),
          lostFacts: (i.lostFacts || []).slice(0, 3),
          aiWordsToday: i.aiWordsToday || null, aiWordsYesterday: i.aiWordsYesterday || null,
          aiWordsChanged: i.aiWordsChanged === true,
          reasonJa: i.reasonJa || null,
        })),
      },
    },
    growth: {
      hasYesterday: (rep.growth && rep.growth.hasYesterday) === true,
      increasedCount: (rep.growth && rep.growth.increasedCount) || 0,
      droppedCount: (rep.growth && rep.growth.droppedCount) || 0,
      dropReasonJa: (rep.growth && rep.growth.dropReasonJa) || null,
      items: ((rep.growth && rep.growth.items) || []).filter((i) => i.delta !== null && i.delta !== 0),
    },
    anomalies: {
      foundCount: an.foundCount || 0, fixedCount: an.fixedCount || 0, remainingCount: an.remainingCount || 0,
      remaining: (an.remaining || []).slice(0, 8),
      repairLog: (an.repairLog || []).map((r) => ({
        round: r.round,
        actions: (r.actions || []).map((a) => ({ ok: a.ok, labelJa: a.labelJa, resultJa: a.resultJa })),
      })),
    },
    storageFailedJa: rep.storageFailedJa || null,
    verdictJa: rep.verdictJa || null,
    honestyJa: rep.honestyJa || null,
  };
}

let autoQAInFlight = false;
async function runAutoQANow(opts) {
  if (autoQAInFlight) return { ok: false, alreadyRunning: true, reasonJa: "自動QAは既に実行中です。" };
  autoQAInFlight = true;
  try {
    const rep = await autoQA.runAutoQA(opts || {});
    // ---- 検証で見つかった不具合 ----
    //   /api/qa/latest はRedisの無料枠を守るためキャッシュしている。
    //   新しい結果が出たときに入れ替えないと、学習が完走した直後でも
    //   画面には「まだ走っていません」が最大10分出続けていた。
    //   出来たてを直接入れ替える(Redisは1回も追加で使わない)。
    try { if (rep && rep.available) cacheSet("qa:latest:public", buildPublicQaReport(rep), 10 * 60 * 1000); } catch (e) { /* 表示の都合なので失敗しても続行 */ }
    return rep;
  } finally { autoQAInFlight = false; }
}

// ---- 2026年8月・知識拡張フェーズ: クラブ/選手のLayer2固定知識を「議論モードで
// 実際に質問されたとき」にもオンデマンドで生成・キャッシュできるようにする
// (これまでは毎日学習エンジンの登録11クラブ限定だった。RAG経路にも同じ
// エンジンを共有することで、"主要リーグ全クラブ・全選手"に対応する現実的な
// 方法として、質問されたクラブ・選手から知識が蓄積されていく設計にする)。
// v97(全体監査): 質問時のオンデマンド生成(クラブ/選手プロフィール)も、サイト全体の1日LLM予算を
//   必ず通す。以前は予算の外で呼ばれており、新しい選手・クラブが質問されるたびに「数えていない」
//   LLM呼び出しが1回増えていた(実費の天井が守られない)。予算が無い日は生成を見送る
//   (エンジン側はベストエフォートなので、回答自体は実成績だけで返る)。失敗時は返金する。
async function generateLLMMetered(args) {
  if (!(await tryConsumeLlmBudget())) {
    const err = new Error("本日のサイト全体のAI利用予算が上限のため、プロフィールの生成を見送りました");
    err.code = "LLM_BUDGET";
    throw err;
  }
  try {
    return await generateLLM(args);
  } catch (e) {
    await refundLlmBudget().catch(() => {});
    throw e;
  }
}
const clubProfileEngine = createClubProfileEngine({
  generateLLM: generateLLMMetered, knowledgeStore, setRelation: relationshipIndex.setRelation,
});
const playerProfileEngine = createPlayerProfileEngine({
  generateLLM: generateLLMMetered, knowledgeStore, setRelation: relationshipIndex.setRelation,
  // 選手は登録クラブのような固定リストが無い(オンデマンドで増えていく)ため、
  // 「累計で何人の選手について知識を持つようになったか」を/api/debug-statusで
  // 可視化できるよう、軽量なカウンターだけ別途記録する。
  onProfileGenerated: () => {
    if (UPSTASH_ENABLED) upstashCmd(["INCR", "knowledge:trackedPlayerProfiles"]).catch(() => {});
  },
});

const knowledgeSource = createKnowledgeSource({
  callApiFootball, resolveTeamId, guessSeason,
  getRecentFacts: (teamNameEnglish) => getRecentFactsForTeam(learningDeps, teamNameEnglish),
  getActiveKnowledge: (teamNameEnglish) => knowledgeStore.getActiveKnowledge(teamNameEnglish),
  setRelation: (...args) => relationshipIndex.setRelation(...args),
  ensureClubProfile: (...args) => clubProfileEngine.ensureClubProfile(...args),
  fetchCoachCareer: (...args) => fetchCoachCareer(...args),
  saveKnowledgeItem: (...args) => knowledgeStore.saveKnowledgeItem(...args),
  // 2026年8月・「議論できるAI」強化フェーズ(ご要望③): Reasoning Engineが
  // 「順位・置かれた状況」の仮説を実データで裏付けられるように、Prediction
  // Engine v2で既に使っているのと同じ実データ取得関数をそのまま注入する
  // (新しいAPI呼び出しロジックを増やさず、既存の信頼できる関数を再利用)。
  fetchStandingsFeature: (...args) => fetchStandingsFeature(...args),
  // v105.1: 会話の「順位」「所属リーグの知識」「怪我人のシーズン」も、チームの国内リーグで引く
  //   (これまでは直近の1試合の大会。直近が欧州の大会だったクラブは、その大会の順位を「リーグの順位」として答えていた)。
  inferLeagueIdFromFixtures: (fixtures) => leagueRuleLib.teamLeagueIdOf(fixtures),
  // ---- 第5次監査で発見した「書きっぱなしの知識」の修正 ----
  //   優先順位⑥で毎日ためている順位表・得点/アシストランキングは
  //   knowledge:byTeam:league:◯◯ という別の名前空間へ保存されるが、
  //   **それを読み出す処理が本番コードに1つも無かった**(テストからしか
  //   呼ばれていなかった)。つまり毎日APIを消費して集めたリーグの知識は、
  //   議論モードでも予測でも一度も使われていなかった。
  //   クラブが所属するリーグの知識も、そのクラブの根拠として読めるようにする。
  getActiveKnowledgeForLeague: (leagueEn) => knowledgeStore.getActiveKnowledgeForLeague(leagueEn),
  // 第6次監査での修正: 静的な設定にIDを持たない4リーグ(ブラジル・
  // チャンピオンシップ・ポルトガル・トルコ)は、実行時に解決してUpstashへ
  // キャッシュしたIDでしか照合できない。そのキャッシュも見て逆引きする
  // (見ていなかったため、その4リーグの知識は毎日集めているのに
  //  一度も読み出されていなかった)。
  leagueEntityKeyFromId: (leagueId) => _LEAGUE_CFG.leagueEntityKeyFromId(leagueId, {
    upstashGetJSON, upstashEnabled: UPSTASH_ENABLED,
  }),
});

// ============================================================
// 「AIマッチ分析」カード ― /api/match-analysis
// ============================================================
// ご要望(第一段階の最後の項目): 「試合予想では単なる勝敗ではなく、AIが試合を
// 読むようにしてください」への回答。毎日学習エンジン(dailyJob.js)が登録クラブの
// “次の試合”について自動で行っている予測ロジック(Prediction Engine v2 =
// server/learning/predictionModel.js + server/learning/features.js)を、この
// エンドポイントでは「利用者が指定した任意の2クラブ」に対して、その場
// (オンデマンド)で同じロジックを使って実行する。
//
// 正直な設計上の注意点:
//   ①この分析は毎日学習エンジンの自動予測ループ(learn:ownpred:*)とは独立している。
//     つまりこのエンドポイントを呼んでも学習データとしては記録されない(実際の
//     試合結果と突き合わせて「当たったか」を検証できるのは、あくまで毎日学習
//     エンジンが自動登録した“実際の次の試合”に対する予測だけ)。任意の2クラブの
//     組み合わせ(まだ対戦カードが組まれていない場合など)は「検証しようがない」
//     ため、この区別は意図的なもの。
//   ②怪我人・順位・過去対戦などはAPI-Footballの実データ、確率(勝率)はポワソン
//     分布に基づく計算、重要度(★)は学習済みの重み(learn:weights、無ければ既定値)
//     に基づく――すべて実データ・実計算であり、LLMは「試合展開の文章化」だけを
//     担当する(数字自体はLLMに作らせない。既存の議論モードと同じ設計方針)。
// v104.1(総点検): 追跡中クラブ(固定名簿172+別名表)の日本語名・英語名も、このアプリの表記へ解決する。
//   旧コードは登録クラブ(11クラブ)だけを見ていたため、会話の道具「対戦分析」に回答AIが日本語のクラブ名
//   (「ポルト」「ベンフィカ」など)を渡すと、その文字列のまま提供元を検索して「クラブが特定できませんでした」
//   で終わっていた(同じ名前で「クラブの現状」の道具は使えるのに、対戦分析だけ使えない)。
let matchTeamJaMap = null;
async function resolveMatchTeamLabel(nameRaw) {
  const raw = String(nameRaw || "").trim();
  const hit = REGISTERED_TEAMS.find(
    (t) => t.nameJa === raw || t.nameEn.toLowerCase() === raw.toLowerCase()
  );
  if (hit) return { nameEn: hit.nameEn, nameJa: hit.nameJa };
  try {
    if (!matchTeamJaMap) matchTeamJaMap = matchupLib.buildJaMap(CLUB_UNIVERSE);
    const uni = matchTeamJaMap.get(matchupLib.jaKey(raw)) || clubUniverseLib.findClub(raw) || null;
    if (uni && uni.nameEn) return { nameEn: uni.nameEn, nameJa: uni.nameJa || uni.nameEn };
  } catch (e) { /* 解決できなければ従来どおり、渡された文字列で検索する */ }
  // 提供元の表記("FC Porto" "Bayern München")で渡された追跡中クラブも、このアプリの表記へ引き直す
  //   (名前の索引でチームIDを特定 → 保存済みの対応表でこのアプリでの名前へ。保存先の読み出しは10分キャッシュ)。
  //   引き直さないと、確認済みのチームIDも調査ファイルも使われず、毎回検索からやり直していた。
  try {
    const ctx = await loadMatchupContext();
    const r = matchupLib.resolveClub(raw, ctx);
    if (r && r.ok && r.trackedNameEn) return { nameEn: r.trackedNameEn, nameJa: r.trackedNameJa || r.nameJa || r.trackedNameEn };
  } catch (e) { /* 引き直せなければ、渡された文字列のまま */ }
  return { nameEn: raw, nameJa: raw };
}

async function gatherTeamMatchContext(teamId, nowMs) {
  const data = await callApiFootball("/fixtures", { team: teamId, last: 10 });
  const fixtures = (data && data.response) || [];
  const form = computeFormScore(fixtures, teamId);
  const goalRates = computeGoalRateFeatures(fixtures, teamId);
  const fatigue = computeFatigueFeature(fixtures, nowMs);
  return { teamId, fixtures, ...form, ...goalRates, ...fatigue };
}

function starsDisplay(stars) {
  const s = Math.max(0, Math.min(5, stars || 0));
  return "★".repeat(s) + "☆".repeat(5 - s);
}

/* ============================================================================
 * 2026年8月19日・v59「どんな対戦でも1行で分析」(利用者のご要望①)
 * ----------------------------------------------------------------------------
 * 「レアル・マドリード vs バルセロナ」の1行から、今日の試合予定に無い対戦でも
 * AIの中身(地力レーティング・学習済みρ・クラブElo・実測の傾向)で分析を返す。
 *
 * ■ 設計上の約束
 *   ・**外部APIを1件も呼ばない**。読むのは毎朝の学習が保存したデータだけ
 *     (方針⑥: 質問した瞬間に重い処理を行う設計は禁止。10万人規模でも成立する)。
 *   ・Redis読み出しは10分キャッシュ+対戦ごとの結果キャッシュ。
 *   ・クラブ名が1つに定まらない/レーティングが無い場合は、
 *     推測せずに理由を返す(でっち上げ禁止)。
 * ========================================================================== */
const MATCHUP_CTX_TTL_MS = 10 * 60 * 1000;

/** 分析に必要な保存済みデータ(レーティング・名前索引・重み・派生指標・Elo)をまとめて読む */
async function loadMatchupContext() {
  const cached = cacheGet("matchup:ctx");
  if (cached !== undefined && cached !== null) return cached;
  const ctx = {
    ratings: null, weights: null, teamStats: null,
    index: [], jaMap: matchupLib.buildJaMap(CLUB_UNIVERSE), ratedIds: new Set(),
    elo: null,
    trackedIdByNorm: new Map(), // v104.1(総点検): 追跡中クラブの名前 → 保存済みチームID(同名の別クラブと取り違えない)
    trackedNameById: new Map(), // v104.1(総点検): チームID → このアプリでの名前(提供元の表記のまま知識を引かない)
  };
  if (UPSTASH_ENABLED) {
    const [ratings, teamNames, teamStats, weightsRaw, eloDaily, teamMapRaw] = await Promise.all([
      upstashGetJSON(RATINGS_KEY).catch(() => null),
      upstashGetJSON("learn:teamnames").catch(() => null),
      upstashGetJSON(TEAM_STATS_KEY).catch(() => null),
      upstashCmd(["GET", "learn:weights"]).catch(() => null),
      upstashGetJSON(CLUBELO_DAILY_KEY).catch(() => null),
      // v104 ⑥: 動的クラブ宇宙(v98)の日本語名も名寄せの辞書に加える(学習で増えた292クラブ)。GET 1回(10分キャッシュ)
      upstashGetJSON("kb:universe:teammap").catch(() => null),
    ]);
    try {
      const extra = (teamMapRaw && Array.isArray(teamMapRaw.clubs)) ? teamMapRaw.clubs.filter((c) => c && c.nameEn && c.nameJa).map((c) => ({ nameEn: c.nameEn, nameJa: c.nameJa })) : [];
      if (extra.length) ctx.jaMap = matchupLib.buildJaMap([...CLUB_UNIVERSE, ...extra]);
    } catch (e) { /* 辞書の拡張は付加機能。失敗しても従来の辞書で続ける */ }
    try { ctx.trackedIdByNorm = matchupLib.buildTrackedIdMap((teamMapRaw && teamMapRaw.clubs) || [], CLUB_UNIVERSE); }
    catch (e) { ctx.trackedIdByNorm = new Map(); /* 無くても従来の名前照合で続ける */ }
    // v104.1(総点検): チームID → このアプリでの名前(会話の対象・道具のクラブを、知識の保存名で渡すため)
    try { ctx.trackedNameById = matchupLib.buildTrackedNameMap((teamMapRaw && teamMapRaw.clubs) || []); }
    catch (e) { ctx.trackedNameById = new Map(); }
    ctx.ratings = ratings || null;
    ctx.teamStats = teamStats || null;
    try { ctx.weights = weightsRaw ? { ...EXTENDED_DEFAULT_WEIGHTS, ...JSON.parse(weightsRaw) } : EXTENDED_DEFAULT_WEIGHTS; }
    catch (e) { ctx.weights = EXTENDED_DEFAULT_WEIGHTS; }
    // 名前索引: レーティング付属の名前 → 日次巡回の採集名簿 の順に統合
    ctx.index = matchupLib.buildNameIndex((ratings && ratings.namesById) || {}, teamNames || {});
    if (ratings && ratings.byTeam) ctx.ratedIds = new Set(Object.keys(ratings.byTeam).map(Number));
    // クラブElo: その日ぶんが保存されているときだけ使う(ここでは取得しない)
    if (eloDaily && Array.isArray(eloDaily.list) && eloDaily.list.length) {
      const rows = eloDaily.list.map(([club, country, elo]) => ({ club, country, elo }));
      ctx.elo = { byNorm: buildEloByNormMU(rows), rows, date: eloDaily.date || null };
    }
  }
  cacheSet("matchup:ctx", ctx, MATCHUP_CTX_TTL_MS);
  return ctx;
}

async function handleMatchup(query) {
  const qRaw = (query.get("q") || "").trim();
  let homeRaw = (query.get("home") || "").trim();
  let awayRaw = (query.get("away") || "").trim();
  if (!homeRaw && !awayRaw && qRaw) {
    const parsed = matchupLib.parseMatchupText(qRaw);
    if (!parsed) {
      return { status: 200, body: { ok: true, available: false, reason: "unparsed", messageJa: "「クラブA vs クラブB」の形で教えていただけると分析できます(例: レアル・マドリード vs バルセロナ)。" } };
    }
    homeRaw = parsed.home; awayRaw = parsed.away;
  }
  if (!homeRaw || !awayRaw) {
    return { status: 400, body: { ok: false, error: "home and away (or q) are required" } };
  }
  if (homeRaw.length > matchupLib.MAX_SIDE_LEN || awayRaw.length > matchupLib.MAX_SIDE_LEN) {
    return { status: 400, body: { ok: false, error: "club name is too long" } };
  }
  const ckey = cacheKeyOf("matchup", [homeRaw.toLowerCase(), awayRaw.toLowerCase()]);
  const hit = cacheGet(ckey);
  if (hit) return { status: 200, body: hit };

  const ctx = await loadMatchupContext();
  if (!UPSTASH_ENABLED || !ctx.index.length) {
    return { status: 200, body: { ok: true, available: false, reason: "not_ready", messageJa: "学習データ(地力レーティング)がまだ読み込めないため、この対戦は分析できません。毎朝の学習のあとに再度お試しください。" } };
  }
  const home = matchupLib.resolveClub(homeRaw, ctx);
  const away = matchupLib.resolveClub(awayRaw, ctx);
  const failed = !home.ok ? { side: "home", raw: homeRaw, r: home } : (!away.ok ? { side: "away", raw: awayRaw, r: away } : null);
  if (failed) {
    const messageJa = failed.r.reason === "ambiguous"
      ? `「${failed.raw}」はどのクラブか1つに絞れませんでした(候補: ${(failed.r.candidates || []).join(" / ")})。正式名称で教えてください。`
      : `「${failed.raw}」に一致するクラブが、AIが学習しているクラブの中に見つかりませんでした。学習対象は${learnedComp.clubScopeJa()}に出場したクラブです。`;
    const body = { ok: true, available: false, reason: failed.r.reason, side: failed.side, queryJa: failed.raw, candidates: failed.r.candidates || null, messageJa };
    cacheSet(ckey, body, MATCHUP_CTX_TTL_MS);
    return { status: 200, body };
  }
  const result = matchupLib.buildMatchup({
    home, away, ratings: ctx.ratings, weights: ctx.weights, teamStats: ctx.teamStats, elo: ctx.elo,
  });
  if (!result.available) {
    const messageJa = result.reason === "same_club"
      ? "同じクラブ同士の対戦は分析できません。"
      : result.reason === "no_rating"
        ? `${(result.missing || []).join("・")}は、AIが学習した実試合の数がまだ足りないため、地力レーティングがありません(推測値は作りません)。`
        : "この対戦はまだ分析できません。";
    const body = { ok: true, available: false, reason: result.reason, messageJa };
    cacheSet(ckey, body, MATCHUP_CTX_TTL_MS);
    return { status: 200, body };
  }
  const body = { ok: true, ...result };
  cacheSet(ckey, body, MATCHUP_CTX_TTL_MS);
  return { status: 200, body };
}

async function handleMatchAnalysis(query, clientIp, opts) {
  // v104 ②: 会話の道具から呼ぶときは LLM の作文(narrative)を省く(データだけ欲しい。費用と待ち時間を掛けない)
  const skipLlm = !!(opts && opts.skipLlm);
  const homeRaw = (query.get("home") || "").trim();
  const awayRaw = (query.get("away") || "").trim();
  // v82(2026年9月5日・多言語): LLMが書く4欄(narrative等)だけ利用者の言語で
  // 生成する。定型文はこれまでどおり日本語で返し、画面側の辞書が翻訳する
  // (事実の文言はサーバー保存の原文のまま=翻訳で事実が変質しない設計)。
  const maLang = normalizeAppLang(query.get("lang"));
  if (!homeRaw || !awayRaw) return { status: 400, body: { ok: false, error: "home and away (club name) are required" } };
  if (homeRaw.toLowerCase() === awayRaw.toLowerCase()) return { status: 400, body: { ok: false, error: "home and away must be different clubs" } };
  // 第7次監査で発見した欠陥への対応:
  //   この処理は1回あたり約23件のAPIリクエストを消費するのに、
  //   キャッシュが一切なく、home/awayは任意の文字列だった。
  //   認証不要のGETを5回投げるだけで、無料プラン(1日100件)の枠を
  //   使い切れる状態だった。文字列の長さを制限し、結果をキャッシュする。
  if (homeRaw.length > 60 || awayRaw.length > 60) {
    return { status: 400, body: { ok: false, error: "club name is too long" } };
  }
  // 分析の中身は1日のうちに大きくは変わらない(直近10試合・順位・怪我人)。
  // 同じ対戦の連打で毎回23件のAPIを使わないよう、30分キャッシュする。
  // v82: 言語もキーに含める(言語別にLLM文が異なるため。日本語利用者のキーは
  // "ja"が付くだけで、ヒット率・費用のふるまいは従来と同じ)
  const maCacheKey = cacheKeyOf("match-analysis", [homeRaw.toLowerCase(), awayRaw.toLowerCase(), maLang, appDateKey(), skipLlm ? "data" : "full"]);
  const maCached = cacheGet(maCacheKey);
  if (maCached) return { status: 200, body: maCached };

  const [home, away] = await Promise.all([resolveMatchTeamLabel(homeRaw), resolveMatchTeamLabel(awayRaw)]);

  let homeTeamId, awayTeamId;
  try {
    [homeTeamId, awayTeamId] = await Promise.all([resolveTeamId(home.nameEn), resolveTeamId(away.nameEn)]);
  } catch (e) {
    return { status: 200, body: { ok: false, reason: "team_lookup_failed", message: e.message } };
  }
  if (!homeTeamId || !awayTeamId) {
    return {
      status: 200,
      body: {
        ok: false, reason: "team_not_found",
        message: `クラブが特定できませんでした(${!homeTeamId ? home.nameJa : away.nameJa})。クラブ名の表記をご確認ください。`,
      },
    };
  }

  const nowMs = Date.now();
  let homeForm, awayForm;
  try {
    [homeForm, awayForm] = await Promise.all([
      gatherTeamMatchContext(homeTeamId, nowMs),
      gatherTeamMatchContext(awayTeamId, nowMs),
    ]);
  } catch (e) {
    return { status: 200, body: { ok: false, reason: "fixtures_fetch_failed", message: e.message } };
  }

  const season = guessSeason();
  // 2026年8月・本番監査での修正: 以前はhomeとawayで同じ1つのleagueIdを使い
  // 回していたため、両クラブが異なるリーグ所属の場合(例: セリエAのナポリ
  // vs ラ・リーガのバルセロナ)、アウェイ側の順位が誤ったリーグで検索され
  // 「見つからない」扱いになっていた。それぞれ自分自身のfixturesから
  // 推定したリーグIDを使うよう分離する。
  // v105.1: 所属リーグは、チームの国内リーグ(毎日の学習の予想・学習の材料と同じ決め方。learning/leagueRule.js)。
  //   これまでは「直近の1試合の大会」だったため、直近がカップ戦・欧州の大会だったクラブは、別の大会の順位表を引くか、見つからなかった。
  //   この分析は「どの大会の試合か」が決まっていないので、それぞれの国内リーグで引く
  //   (中断期間・シーズンの変わり目でも、これまでどおり最後の順位表を見せる。毎日の学習のカップ戦の予想だけが「45日以内」を確かめる)。
  const lgPick = leagueRuleLib.leaguesForMatch({ homeFixtures: homeForm.fixtures || [], awayFixtures: awayForm.fixtures || [] });
  const homeLeagueId = lgPick.home;
  const awayLeagueId = lgPick.away;
  // v105: チームごとのシーズン(直近の試合が言っているシーズンが決まりより新しければ、そちら = 暦年のリーグの 1〜6月)
  const homeSeason = Math.max(season, seasonRuleLib.teamSeasonOf({ fixtures: homeForm.fixtures || [], leagueId: homeLeagueId, runAt: new Date(nowMs) }));
  const awaySeason = Math.max(season, seasonRuleLib.teamSeasonOf({ fixtures: awayForm.fixtures || [], leagueId: awayLeagueId, runAt: new Date(nowMs) }));
  const [homeInjuries, awayInjuries, homeStandings, awayStandings, h2h, homeFormationInfo, awayFormationInfo, homeTopScorerInfo, awayTopScorerInfo] = await Promise.all([
    fetchInjuryCountFeature(homeTeamId, homeSeason, callApiFootball),
    fetchInjuryCountFeature(awayTeamId, awaySeason, callApiFootball),
    fetchStandingsFeature(homeLeagueId, homeSeason, homeTeamId, callApiFootball),
    fetchStandingsFeature(awayLeagueId, awaySeason, awayTeamId, callApiFootball),
    fetchHeadToHeadFeature(homeTeamId, awayTeamId, callApiFootball),
    // 2026年8月・本番監査(⑦情報拡張)対応: 「フォーメーション相性」「勝敗を
    // 左右する選手」への追加。いずれも実データのみ(取得できなければnull)。
    fetchLatestFormation(homeForm.fixtures, homeTeamId, callApiFootball),
    fetchLatestFormation(awayForm.fixtures, awayTeamId, callApiFootball),
    fetchTeamTopScorer(homeLeagueId, homeSeason, homeTeamId, callApiFootball),
    fetchTeamTopScorer(awayLeagueId, awaySeason, awayTeamId, callApiFootball),
  ]);

  const dataNotes = [];
  if (!homeLeagueId) dataNotes.push(`${home.nameJa}のリーグIDを特定できなかったため、順位・得点ランキングデータは考慮されていません。`);
  if (!awayLeagueId) dataNotes.push(`${away.nameJa}のリーグIDを特定できなかったため、順位・得点ランキングデータは考慮されていません。`);
  if (homeInjuries.error) dataNotes.push(`${home.nameJa}の負傷者情報の取得に失敗しました。`);
  if (awayInjuries.error) dataNotes.push(`${away.nameJa}の負傷者情報の取得に失敗しました。`);
  if (h2h.sampleSize === 0) dataNotes.push("過去の直接対戦データが見つかりませんでした。");
  if (!homeFormationInfo.formation) dataNotes.push(`${home.nameJa}の直近フォーメーション情報は取得できませんでした。`);
  if (!awayFormationInfo.formation) dataNotes.push(`${away.nameJa}の直近フォーメーション情報は取得できませんでした。`);

  // ---- 2026年8月・ご指示②③: 共通Feature Engineで特徴量を組み立てる ----
  // 監査で「日次学習側は4つの新特徴量へ実データを供給しているのに、
  // 利用者向けのこの分析では常に0だった」ことが判明した。原因は特徴量の
  // 組み立てが2箇所にあったこと。buildMatchFeatures に一本化し、
  // 両方が必ず同じ経路を通るようにする(二重管理の解消)。
  // 第7次監査での修正: xGの取得は1チームあたり最大5件のAPIを使う(両チームで10件)。
  // 日次ジョブ側は残量を見て見送る仕組み(canSpend)を持っているのに、
  // 利用者向けのこちらには無かったため、無料プランでは9回の分析で枠が尽きた。
  // 残量が十分にあるときだけ取得する。
  const XG_SAMPLE = Number(process.env.XG_SAMPLE_FIXTURES) || 5;
  const maBudget = await getApiBudget().catch(() => null);
  const canSpendXg = maBudget ? maBudget.remainingForUser() > XG_SAMPLE * 2 + 5 : true;
  const [homeXgInfo, awayXgInfo] = canSpendXg
    ? await Promise.all([
      fetchTeamXgAverage(homeForm.fixtures || [], homeTeamId, callApiFootball, { limit: XG_SAMPLE }).catch(() => ({ xgNet: null })),
      fetchTeamXgAverage(awayForm.fixtures || [], awayTeamId, callApiFootball, { limit: XG_SAMPLE }).catch(() => ({ xgNet: null })),
    ])
    : [{ xgNet: null }, { xgNet: null }];
  if (!canSpendXg) dataNotes.push("本日のAPIリクエストの残りが少ないため、xG(チャンスの質)の取得は見送りました。");
  // ---- 2026年8月・知識拡大フェーズ(ご指示⑤「データ不足を極力無くす」) ----
  //   これまでは「今この瞬間のAPI呼び出しが失敗した=データ不足」だった。
  //   日次収集が蓄えたクラブ調査ファイル(kb:club:*)に直近の実測値があれば
  //   それで補い、**いつ取得したデータかを必ず明示**する。
  //   鮮度の上限: 怪我・フォームは72時間、順位・xG・得点王は7日。
  //   それより古いものは使わない(古い実測で新しい試合を語るのは不正確なため)。
  const dossierFill = async (side, sideJa, src) => {
    const d = await clubDossier.getDossier(side.nameEn).catch(() => null);
    if (!d || !d.sections) return src;
    const ageHours = (sec) => {
      const t = sec && sec.computedAt ? new Date(sec.computedAt).getTime() : NaN;
      return Number.isFinite(t) ? Math.round((Date.now() - t) / 3600000) : null;
    };
    const out = { ...src };
    const fills = [];
    // 怪我(72時間以内の実測があれば)
    const injSec = d.sections.injuries;
    const injAge = ageHours(injSec);
    if ((src.injuries.error || !Number.isFinite(src.injuries.injuryCount)) && injSec && injAge !== null && injAge <= 72) {
      out.injuries = { injuryCount: injSec.injuryCount, injuredPlayers: injSec.injuredPlayers || [], suspendedPlayers: injSec.suspendedPlayers || [] };
      fills.push(`負傷者情報(${injAge}時間前に取得)`);
      // 第8次監査(Low)の修正: 上流で積んだ「取得に失敗しました」と、ここで積む
      // 「蓄積した実測値を使用しています」が同時に表示されて矛盾していた。
      // 代打が効いた場合は失敗ノートを取り下げる(取り下げ後の注記が実態)。
      const failNoteIdx = dataNotes.indexOf(`${sideJa}の負傷者情報の取得に失敗しました。`);
      if (failNoteIdx !== -1) dataNotes.splice(failNoteIdx, 1);
    }
    // 順位(7日以内)
    const stSec = d.sections.standings;
    const stAge = ageHours(stSec);
    if ((!src.standings || src.standings.position === null || src.standings.position === undefined) && stSec && stAge !== null && stAge <= 168) {
      out.standings = { position: stSec.position, points: stSec.points, played: stSec.played, goalsForAvg: stSec.goalsForAvg, goalsAgainstAvg: stSec.goalsAgainstAvg };
      fills.push(`順位(${Math.round(stAge / 24)}日前に取得)`);
    }
    // xG(7日以内)
    const xgSec = d.sections.xg;
    const xgAge = ageHours(xgSec);
    if ((!src.xg || src.xg.xgNet === null || src.xg.xgNet === undefined) && xgSec && xgAge !== null && xgAge <= 168 && xgSec.xgNet !== null) {
      out.xg = { xgNet: xgSec.xgNet };
      fills.push(`xG(${Math.round(xgAge / 24)}日前に取得)`);
    }
    // フォーム(直近試合の取得に失敗した場合のみ・72時間以内)
    const formSec = d.sections.form;
    const formAge = ageHours(formSec);
    if ((!src.form || !Array.isArray(src.form.fixtures) || !src.form.fixtures.length) && formSec && formAge !== null && formAge <= 72) {
      out.form = {
        currentFormScore: formSec.currentFormScore, avgGoalsFor: formSec.avgGoalsFor,
        avgGoalsAgainst: formSec.avgGoalsAgainst, matchesLast7Days: formSec.matchesLast7Days,
        fixtures: [],
      };
      // ホーム/アウェイ勝率は fixtures から計算できないため、実測値を直接持ち込む
      out.venueRates = { homeWinRate: formSec.homeWinRate ?? null, awayWinRate: formSec.awayWinRate ?? null };
      fills.push(`直近フォーム(${formAge}時間前に取得)`);
    }
    if (fills.length) {
      dataNotes.push(`${sideJa}の${fills.join("・")}は、毎日の学習で事前に蓄積した実測値を使用しています。`);
    }
    return out;
  };
  // ---- v50: チームの地力レーティング(毎晩の学習で保存済み)を注入する ----
  //   読み出しは10分キャッシュ(Redis 1キー)。レーティングが無いチームは
  //   null=特徴量0で従来と同一(重み0の間はいずれにせよ挙動不変)。
  let ratingEgAnalysis = null;
  try {
    const ratingsCacheKey = "ratings:v1:cache";
    let ratingsData = cacheGet(ratingsCacheKey);
    if (ratingsData === undefined) {
      ratingsData = UPSTASH_ENABLED ? await upstashGetJSON(RATINGS_KEY).catch(() => null) : null;
      cacheSet(ratingsCacheKey, ratingsData || null, 10 * 60 * 1000);
    }
    // v87①の注記: マッチ分析は利用者が任意の2チームを選ぶ(仮想対戦を含む)ため、
    // 「この試合のリーグ」を断定できない。リーグ別ホームアドバンテージは使わず
    // 全体共通値で計算する(でっち上げ禁止。実際の試合の予測記録は毎日の学習側で
    // リーグ別の値を使う)。
    ratingEgAnalysis = expGoalsFromRatings(ratingsData, homeTeamId, awayTeamId);
  } catch (e) { /* レーティングは付加情報。無くても分析は返す */ }
  // v98: 主力選手の平均評価点(選手索引の実測)。日次学習と同じ入口(featureEngine)へ渡す
  //   =「同じ特徴量を二重管理しない」原則。索引に信頼できる母数が無ければ null(特徴量0)。
  let homeSquadRatingA = null, awaySquadRatingA = null;
  try {
    await ensurePlayerIndexLoaded(); // v104.1(総点検)
    [homeSquadRatingA, awaySquadRatingA] = await Promise.all([
      teamKnowledge.squadRatingForFeature(homeTeamId, home.nameEn),
      teamKnowledge.squadRatingForFeature(awayTeamId, away.nameEn),
    ]);
  } catch (e) { homeSquadRatingA = null; awaySquadRatingA = null; }
  // ---- v105 G/F: 自前Elo とダービーの印(毎日の予想と同じ関数。表・目次は10分キャッシュ) ----
  //   その場の分析は日程(キックオフ)と大会が決まっていない(仮想の対戦を含む)ので、
  //   休養日数・欧州カップ戦の疲れ・終盤の争いは使わない(null = 特徴量 0)。表が無い日も null。
  let v105A = { home: {}, away: {} };
  try {
    const v105Cache = "v105:analysis:cache";
    let v105Data = cacheGet(v105Cache);
    if (v105Data === undefined) {
      const [eloT, ctxM] = UPSTASH_ENABLED
        ? await Promise.all([upstashGetJSON(ownEloLib.ELO_KEY).catch(() => null), upstashGetJSON(contextFeaturesLib.CTX_META_KEY).catch(() => null)])
        : [null, null];
      v105Data = { elo: eloT && eloT.v === ownEloLib.ELO_VERSION ? eloT : null, meta: ctxM && ctxM.v === contextFeaturesLib.CTX_META_VERSION ? ctxM : null };
      cacheSet(v105Cache, v105Data, 10 * 60 * 1000);
    }
    v105A = contextFeaturesLib.liveMatchContext({
      homeId: homeTeamId, awayId: awayTeamId, kickoffMs: nowMs, leagueId: null, season: null,
      homeFixtures: [], awayFixtures: [], standingsResponse: null,
      meta: v105Data.meta, eloTable: v105Data.elo, eloForPrediction: ownEloLib.eloForPrediction,
    });
  } catch (e) { v105A = { home: {}, away: {} }; console.warn("[match-analysis] v105_context_failed:", (e && e.message) || e); }
  const v105Of = (c) => ({ ownElo: c.ownElo ?? null, derby: c.derby ?? null });
  const homeSrcRaw = { teamId: homeTeamId, form: homeForm, injuries: homeInjuries, standings: homeStandings, xg: homeXgInfo, topScorer: homeTopScorerInfo, ratingExpGoals: ratingEgAnalysis ? ratingEgAnalysis.home : null, squadRating: homeSquadRatingA, ...v105Of(v105A.home || {}) };
  const awaySrcRaw = { teamId: awayTeamId, form: awayForm, injuries: awayInjuries, standings: awayStandings, xg: awayXgInfo, topScorer: awayTopScorerInfo, ratingExpGoals: ratingEgAnalysis ? ratingEgAnalysis.away : null, squadRating: awaySquadRatingA, ...v105Of(v105A.away || {}) };
  const [homeSrc, awaySrc] = await Promise.all([
    dossierFill(home, home.nameJa, homeSrcRaw),
    dossierFill(away, away.nameJa, awaySrcRaw),
  ]);
  const built = buildMatchFeatures(homeSrc, awaySrc, h2h);
  // 調査ファイル由来のホーム/アウェイ勝率を反映(fixturesが無い場合の補完)。
  // ctxを直したら、特徴量と供給判定も必ず作り直す(直さないと0のままになる)。
  let venueFilled = false;
  if (homeSrc.venueRates && built.homeCtx.homeVenueWinRate === null && homeSrc.venueRates.homeWinRate !== null) {
    built.homeCtx.homeVenueWinRate = homeSrc.venueRates.homeWinRate; venueFilled = true;
  }
  if (awaySrc.venueRates && built.awayCtx.awayVenueWinRate === null && awaySrc.venueRates.awayWinRate !== null) {
    built.awayCtx.awayVenueWinRate = awaySrc.venueRates.awayWinRate; venueFilled = true;
  }
  if (venueFilled) {
    built.features = computeMatchFeatures(built.homeCtx, built.awayCtx, h2h);
    built.supplied = computeFeatureAvailability(built.homeCtx, built.awayCtx, h2h);
  }
  const homeCtx = built.homeCtx;
  const awayCtx = built.awayCtx;
  const features = built.features;
  // ご指示⑥の証明用: どの特徴量に実際に値が入ったかを記録する。
  //
  // 第5次監査での拡張: これまでは新しく追加した3項目しか申告していなかった。
  // 順位・怪我人・出場停止などの古い項目は、片側のデータが取れないと
  // **0で埋められて嘘の差が生まれる**状態だったうえ、その事実が
  // どこにも表示されていなかった(順位に至っては「考慮されていません」と
  // 表示しながら、実際には大きな下駄を履かせていた)。
  // 予測モデル側で0埋めをやめたので、ここでは10項目すべてについて
  // 「今回この要素は使えたのか」を正直に伝える。
  const FEATURE_NOTE_JA = {
    formDiff: "直近フォーム",
    goalRateDiff: "得点力・失点率",
    injuryDiff: "怪我人の数",
    standingsDiff: "順位・勝点",
    headToHeadDiff: "過去の直接対戦成績",
    fatigueDiff: "過密日程(疲労)",
    venueDiff: "ホーム/アウェイ別の成績",
    suspensionDiff: "出場停止者の数",
    xgDiff: "xG(チャンスの質)",
    topScorerDiff: "エースの得点力",
  };
  const unusableFeatures = Object.keys(FEATURE_NOTE_JA).filter((k) => !built.supplied[k]);
  if (unusableFeatures.length) {
    dataNotes.push(
      `次のデータは両チーム分そろわなかったため、今回の予測には使っていません(推測で0を入れることはしていません): ${unusableFeatures.map((k) => FEATURE_NOTE_JA[k]).join("・")}。`
    );
  }

  // 第5次監査で発見した「黙って学習前の状態に戻る」問題の修正:
  //   upstashGetJSON は失敗時に null を返す(例外を投げない)ため、Upstashが
  //   一時的に落ちていると **学習済みの重みが読めず、全部0の初期状態のモデル**で
  //   予測しながら、利用者にはいつもと変わらない自信満々の回答を返していた。
  //   本文にも注記にも一切現れず、weightsInfo.version が0になるだけだった。
  //   学習結果が読めなかったことは、利用者に必ず伝える。
  let weights = EXTENDED_DEFAULT_WEIGHTS;
  if (UPSTASH_ENABLED) {
    // upstashGetJSON は失敗を握りつぶして null を返すため、
    // 「まだ学習していない」と「読み込みに失敗した」を区別できない。
    // ここでは生のコマンドを直接使い、例外として受け取る。
    try {
      const raw = await upstashCmd(["GET", "learn:weights"]);
      const stored = (raw === null || raw === undefined) ? null : JSON.parse(raw);
      if (stored) weights = { ...EXTENDED_DEFAULT_WEIGHTS, ...stored };
    } catch (e) {
      dataNotes.push("学習済みの予測モデル(重み)を読み込めなかったため、今回は学習前の初期設定で計算しています。時間をおいて再度お試しください。");
    }
  }

  // v47: 市場オッズ特徴量はfixture(実際の試合日程)に紐づくため、任意の2チームを
  // 比較できるこのオンデマンド分析では使わない(でっち上げたオッズを入れない)。
  // 学習でオッズの重みが実際に効き始めた後は、その差を利用者に正直に伝える。
  if (Math.abs(weights.marketSensitivity || 0) >= 0.005) {
    dataNotes.push("毎日の事前予測では市場オッズも参考にしていますが、この対戦分析は特定の試合日程を前提としないため、オッズは使わずに計算しています。");
  }
  const { homeLambda, awayLambda, predictedWinner } = predictOutcomeV2(features, weights);
  const winProbability = computeMatchProbabilities(homeLambda, awayLambda);
  const predictedScoreline = mostLikelyScoreline(homeLambda, awayLambda);
  const importanceRaw = computeFactorImportance(features, weights);
  const totalContribution = importanceRaw.reduce((s, i) => s + i.contribution, 0) || 1;
  const keyFactors = importanceRaw.map((i) => ({
    key: i.key, labelJa: i.labelJa, stars: i.stars, starsDisplay: starsDisplay(i.stars),
    weightPct: Math.round((i.contribution / totalContribution) * 1000) / 10,
  }));
  const topFactor = keyFactors.find((f) => f.stars > 0) || null;

  const winnerLabelJa = predictedWinner === "home" ? home.nameJa : predictedWinner === "away" ? away.nameJa : null;
  const confidenceStars = Math.max(1, Math.min(5, Math.round(Math.max(winProbability.homeWinPct, winProbability.drawPct, winProbability.awayWinPct) / 20)));

  // ---- 決定論的な(LLMを使わない)フォールバック用の試合展開予想・逆シナリオ ----
  // 実データ(疲労・怪我人・順位・過去対戦)から機械的に文章を組み立てる。
  // LLM未設定/予算超過の場合でも「試合を読む」機能自体は動く(正直な設計)。
  function buildDeterministicNarrative() {
    const parts = [];
    if (topFactor) parts.push(`AIが最も重視したのは「${topFactor.labelJa}」です(寄与度${topFactor.weightPct}%)。`);
    if (homeForm.matchesLast7Days >= 3) parts.push(`${home.nameJa}は直近7日間で${homeForm.matchesLast7Days}試合とやや過密日程です。`);
    if (awayForm.matchesLast7Days >= 3) parts.push(`${away.nameJa}は直近7日間で${awayForm.matchesLast7Days}試合とやや過密日程です。`);
    const homeInjuredNames = (homeInjuries.injuredPlayers || []).slice(0, 3).join("・");
    const awayInjuredNames = (awayInjuries.injuredPlayers || []).slice(0, 3).join("・");
    if (homeInjuries.injuryCount) parts.push(`${home.nameJa}には現在${homeInjuries.injuryCount}名の負傷・出場停止者がいます${homeInjuredNames ? `(${homeInjuredNames}等)` : ""}。`);
    if (awayInjuries.injuryCount) parts.push(`${away.nameJa}には現在${awayInjuries.injuryCount}名の負傷・出場停止者がいます${awayInjuredNames ? `(${awayInjuredNames}等)` : ""}。`);
    if (homeFormationInfo.formation && awayFormationInfo.formation) parts.push(`直近の採用フォーメーションは${home.nameJa}が${homeFormationInfo.formation}、${away.nameJa}が${awayFormationInfo.formation}です。`);
    if (homeTopScorerInfo.player) parts.push(`${home.nameJa}は${homeTopScorerInfo.player.name}(今季${homeTopScorerInfo.player.goals}得点)の得点力に注目です。`);
    if (awayTopScorerInfo.player) parts.push(`${away.nameJa}は${awayTopScorerInfo.player.name}(今季${awayTopScorerInfo.player.goals}得点)の得点力に注目です。`);
    parts.push(winnerLabelJa ? `総合的に見て${winnerLabelJa}がやや優位という予想です。` : "両者の実力は拮抗しており、僅差の展開が予想されます。");
    return parts.join(" ");
  }
  function buildDeterministicReverseScenario() {
    const underdog = predictedWinner === "home" ? away.nameJa : predictedWinner === "home" ? null : predictedWinner === "away" ? home.nameJa : null;
    if (!underdog) return "両者拮抗のため、わずかなミス・セットプレー・退場者の有無などで試合展開が大きく変わり得ます。";
    return `もし${underdog}が試合序盤を無失点で乗り切れれば、${h2h.sampleSize ? "過去の対戦成績も踏まえ、" : ""}終盤にかけて流れが変わる可能性があります。`;
  }
  // 2026年8月・「議論できるAI」強化フェーズ(ご要望⑥・⑦戦術相性): フォーメーション
  // 単体の並記だけでは「相性」の判断になっていなかった(正直なギャップ)。
  // 両フォーメーションが揃っている場合のみ、素朴な戦術知識(サイドの数的優位・
  // 中盤の枚数差)から相性の見立てを機械的に組み立てる。これはAPI-Footballの
  // 実データそのものではなく「AIの見解」であるため、必ずその旨を明示する。
  function buildDeterministicTacticalCompatibility() {
    const hf = homeFormationInfo.formation;
    const af = awayFormationInfo.formation;
    if (!hf || !af) return "両クラブの直近フォーメーションが揃わなかったため、戦術相性の見立ては省略します。";
    const wingCount = (f) => { const parts = String(f).split("-").map((n) => parseInt(n, 10)); return parts.length >= 3 ? (parts[1] || 0) : 0; };
    const midCount = (f) => { const parts = String(f).split("-").map((n) => parseInt(n, 10)); return parts.length >= 3 ? parts.slice(1, parts.length - 1).reduce((s, n) => s + n, 0) : 0; };
    const backCount = (f) => { const parts = String(f).split("-").map((n) => parseInt(n, 10)); return parts[0] || 0; };
    const hMid = midCount(hf), aMid = midCount(af);
    const hBack = backCount(hf), aBack = backCount(af);
    if (hMid !== aMid) {
      const stronger = hMid > aMid ? home.nameJa : away.nameJa;
      const weaker = hMid > aMid ? away.nameJa : home.nameJa;
      return `${home.nameJa}(${hf}) vs ${away.nameJa}(${af}): 中盤の人数は${stronger}が上回っており(${Math.max(hMid, aMid)}人 対 ${Math.min(hMid, aMid)}人)、${weaker}は中盤でボールを奪われやすくなる可能性があります(AI見解・フォーメーション上の一般論に基づく簡易的な見立てです)。`;
    }
    if (hBack !== aBack) {
      return `${home.nameJa}(${hf}) vs ${away.nameJa}(${af}): 最終ラインの人数が異なるため(${hBack}枚 対 ${aBack}枚)、少ない方は裏のスペースを使われるリスクがあります(AI見解・簡易的な見立てです)。`;
    }
    return `${home.nameJa}(${hf}) vs ${away.nameJa}(${af}): 両者とも似た構造のフォーメーションのため、個々の選手の質やコンディションが試合の分かれ目になりそうです(AI見解・簡易的な見立てです)。`;
  }
  // ⑩この試合最大の見どころ: 実データの中から最も「話題性」が高そうな1点を
  // 機械的に選ぶ(でっち上げず、実際に取得できたデータの中から選ぶだけ)。
  function buildDeterministicBiggestHighlight() {
    const candidates = [];
    if (h2h.sampleSize >= 3) candidates.push({ score: h2h.sampleSize, text: `過去${h2h.sampleSize}試合の直接対戦成績(${home.nameJa}${h2h.homeSideWins}勝-${h2h.draws}分-${h2h.awaySideWins}勝${away.nameJa})が、今回もどちらに転ぶか。` });
    if (homeTopScorerInfo.player && awayTopScorerInfo.player) candidates.push({ score: 5, text: `両チームの得点源、${homeTopScorerInfo.player.name}(今季${homeTopScorerInfo.player.goals}得点)と${awayTopScorerInfo.player.name}(今季${awayTopScorerInfo.player.goals}得点)、どちらが仕事をするか。` });
    if ((homeInjuries.injuryCount || 0) + (awayInjuries.injuryCount || 0) >= 3) candidates.push({ score: 4, text: `両クラブ合わせて${(homeInjuries.injuryCount || 0) + (awayInjuries.injuryCount || 0)}名の負傷・出場停止者を抱える中、主力不在の穴をどう埋めるか。` });
    if (homeStandings.position && awayStandings.position) candidates.push({ score: 3, text: `${homeStandings.position}位の${home.nameJa}と${awayStandings.position}位の${away.nameJa}、順位差を覆せるか。` });
    if (!candidates.length) return topFactor ? `AIが最も重視した「${topFactor.labelJa}」の差が、実際の試合でどう出るか。` : "両者拮抗のカードで、僅かな差がどちらに転ぶか。";
    candidates.sort((a, b) => b.score - a.score);
    return candidates[0].text;
  }

  let narrative = { text: buildDeterministicNarrative(), source: "deterministic" };
  let reverseScenario = { text: buildDeterministicReverseScenario(), source: "deterministic" };
  let tacticalCompatibility = { text: buildDeterministicTacticalCompatibility(), source: "deterministic" };
  let biggestHighlight = { text: buildDeterministicBiggestHighlight(), source: "deterministic" };

  // v85.1(2026年9月8日・監査で発見した予算の取りこぼし): 以前の版は「全体枠を先に
  // 消費 → per-IP を後で確認」という順序だった。この順序だと per-IP の上限に達した
  // 利用者のリクエストで、全体枠を1つ消費したのに per-IP で弾かれ、LLMを呼ばないまま
  // 全体枠が減り続ける(返金も無い)。/api/discuss と同じ正しい順序に統一する:
  //   ①per-IP を先に消費(弾かれたら全体枠は一切減らさない)
  //   ②全体枠を消費(弾かれたら、直前に消費した per-IP の1枠を返金する)
  if (skipLlm) {
    // v104 ②: 会話の道具からの呼び出し。作文(narrative)は要らないので LLM 予算を一切使わない(下の決定論的な文が入る)
  } else if (typeof generateLLM === "function" && tryConsumeLlmBudgetForIp(clientIp)) {
   if (await tryConsumeLlmBudget()) {
    try {
      const systemPrompt = [
        "あなたはサッカーの試合展開を予想するアナリストAIです。",
        "与えられた実データ・計算済みの数値だけを根拠にしてください。数字を新しく作らないでください。",
        "出力は次のJSON形式のみ: {\"narrative\": \"...\", \"reverseScenario\": \"...\", \"tacticalCompatibility\": \"...\", \"biggestHighlight\": \"...\"}",
        // v82(多言語): 利用者が日本語以外を選んでいる場合は、4欄の本文を
        // その言語で書かせる(JSONのキー名・データの扱いは一切変えない)。
        ...(maLang !== "ja" ? [
          `【言語】4つの欄の本文は必ず${APP_LANG_NAMES_JA[maLang]}で書いてください(利用者がその言語を選択しています)。クラブ名・選手名はその言語で一般的な表記を使ってください。`,
        ] : []),
        maLang === "ja"
          ? "narrativeは試合展開の予想を100〜160文字程度の日本語で。reverseScenarioは予想が外れる場合の代替シナリオを80〜140文字程度の日本語で。"
          : "narrativeは試合展開の予想を2〜3文で。reverseScenarioは予想が外れる場合の代替シナリオを2〜3文で。",
        // 第7次監査で発見した欠陥の修正:
        //   両チームのフォーメーションが「不明」と渡されているのに、
        //   「戦術相性の見立てを80〜140文字で」と無条件に要求していた。
        //   知らないと伝えた事柄について確信的な文章を書かせるのは、
        //   本プロジェクトの「でっち上げない」原則に反する。
        //   データが無い場合は空文字を返させ、決定論的な「省略します」を残す。
        maLang === "ja"
          ? "tacticalCompatibilityは両者のフォーメーション・戦術面の相性についての見立てを80〜140文字程度の日本語で(あなたの見解であることが伝わる書き方をしてください)。"
          : "tacticalCompatibilityは両者のフォーメーション・戦術面の相性についての見立てを2〜3文で(あなたの見解であることが伝わる書き方をしてください)。",
        "ただし、与えられた情報の中でフォーメーションが「不明」となっている場合は、tacticalCompatibilityを必ず空文字(\"\")にしてください。推測で戦術相性を書いてはいけません。",
        maLang === "ja"
          ? "biggestHighlightはこの試合で最も注目すべき1点を60〜100文字程度の日本語で挙げてください(与えられた情報から言えることに限り、根拠が乏しい場合は空文字にしてください)。"
          : "biggestHighlightはこの試合で最も注目すべき1点を1〜2文で挙げてください(与えられた情報から言えることに限り、根拠が乏しい場合は空文字にしてください)。",
        "取得できなかった項目については、決して推測で埋めないでください。",
      ].join("\n");
      const userPrompt = [
        `${home.nameJa}(ホーム) vs ${away.nameJa}(アウェイ)`,
        `AI勝率: ${home.nameJa}${winProbability.homeWinPct}% / 引き分け${winProbability.drawPct}% / ${away.nameJa}${winProbability.awayWinPct}%`,
        `予想スコア: ${predictedScoreline}`,
        `重要度が高い要素: ${keyFactors.filter((f) => f.stars > 0).map((f) => `${f.labelJa}(${f.starsDisplay})`).join("、") || "(まだ強く学習された要素はありません)"}`,
        `${home.nameJa}: 直近7日${homeForm.matchesLast7Days}試合、負傷者${homeInjuries.injuryCount ?? "不明"}名${(homeInjuries.injuredPlayers || []).length ? `(${homeInjuries.injuredPlayers.slice(0, 3).join("・")}等)` : ""}、順位${homeStandings.position ?? "不明"}位、フォーメーション${homeFormationInfo.formation || "不明"}、注目選手${homeTopScorerInfo.player ? `${homeTopScorerInfo.player.name}(今季${homeTopScorerInfo.player.goals}得点)` : "特になし"}`,
        `${away.nameJa}: 直近7日${awayForm.matchesLast7Days}試合、負傷者${awayInjuries.injuryCount ?? "不明"}名${(awayInjuries.injuredPlayers || []).length ? `(${awayInjuries.injuredPlayers.slice(0, 3).join("・")}等)` : ""}、順位${awayStandings.position ?? "不明"}位、フォーメーション${awayFormationInfo.formation || "不明"}、注目選手${awayTopScorerInfo.player ? `${awayTopScorerInfo.player.name}(今季${awayTopScorerInfo.player.goals}得点)` : "特になし"}`,
        h2h.sampleSize > 0
          ? `過去対戦: ${h2h.sampleSize}試合中 ${home.nameJa}側${h2h.homeSideWins}勝 ${away.nameJa}側${h2h.awaySideWins}勝 ${h2h.draws}分`
          : "過去対戦: データを取得できませんでした(この観点には触れないでください)",
        // 第7次監査での追加: 「何が取得できなかったか」をモデルにも必ず伝える。
        // これまで dataNotes(正直な欠落一覧)はプロンプトに入っておらず、
        // モデルは欠落を知らないまま断定的な文章を書かされていた。
        dataNotes.length ? `【重要】今回取得できなかったデータ: ${dataNotes.join(" / ")}\nこれらについては推測で書かず、触れないでください。` : "",
      ].filter(Boolean).join("\n");
      const { text } = await generateLLM({ systemPrompt, userPrompt, maxTokens: 500 });
      const start = text.indexOf("{");
      const end = text.lastIndexOf("}");
      if (start !== -1 && end !== -1) {
        const parsed = JSON.parse(text.slice(start, end + 1));
        if (parsed.narrative) narrative = { text: String(parsed.narrative).slice(0, 400), source: "ai_generated" };
        if (parsed.reverseScenario) reverseScenario = { text: String(parsed.reverseScenario).slice(0, 400), source: "ai_generated" };
        if (parsed.tacticalCompatibility) tacticalCompatibility = { text: String(parsed.tacticalCompatibility).slice(0, 400), source: "ai_generated" };
        if (parsed.biggestHighlight) biggestHighlight = { text: String(parsed.biggestHighlight).slice(0, 300), source: "ai_generated" };
      }
    } catch (e) {
      console.error("[match-analysis] generateLLM failed, falling back to deterministic narrative:", e.code || "(no code)", "-", e.message);
      // フォールバック(上で既に決定論的な文章をセット済み)のまま続行する。
      // v97: AIの文章は得られなかったので、消費した個人・全体の1回ぶんを返す(discussと同じ扱い)
      refundLlmBudgetForIp(clientIp);
      await refundLlmBudget().catch(() => {});
    }
   } else {
     // 全体枠が尽きていた: LLMを呼べないので、直前に消費した per-IP の1枠を返金する
     // (呼べなかったのに利用者の残り回数だけ減るのは不公平。discussと同じ扱い)。
     refundLlmBudgetForIp(clientIp);
   }
  }
  // v85.1(多言語): 非日本語表示で、LLMが埋めなかった定性文の欄は「決定論的な日本語」の
  // ままになる(LLM未使用の日・空文字を返した欄)。日本語をそのまま出すと非日本語利用者に
  // 日本語が漏れるため、埋まらなかった(source==="deterministic")欄は空にする。
  // 事実の数値・ラベルは別途多言語で表示しているので、この定性的な作文だけを空にする。
  if (maLang !== "ja") {
    if (narrative.source === "deterministic") narrative = { text: "", source: "omitted_non_ja" };
    if (reverseScenario.source === "deterministic") reverseScenario = { text: "", source: "omitted_non_ja" };
    if (tacticalCompatibility.source === "deterministic") tacticalCompatibility = { text: "", source: "omitted_non_ja" };
    if (biggestHighlight.source === "deterministic") biggestHighlight = { text: "", source: "omitted_non_ja" };
  }

  // 2026年8月・本番監査で発見・修正: 以前は「予想勝者」(勝率の内訳から判定)と
  // 「最も可能性の高い1点刻みのスコア」(ポワソン分布の格子上の最頻値)を
  // 単純に組み合わせていたため、「1-1でナポリの勝利」のような自己矛盾した
  // 文章になることがあった(ポワソン分布モデルの性質上、優勢な側がいても
  // 単独最頻値スコアが引き分けスコアになることは普通に起こる)。実際に発生を
  // 確認したため、スコアが引き分け目の場合は「優勢だが接戦」という正直な
  // 表現に分ける。
  const [scoreHomeGoals, scoreAwayGoals] = predictedScoreline.split("-").map((n) => parseInt(n, 10));
  const scorelineIsDraw = scoreHomeGoals === scoreAwayGoals;
  const conclusion = winnerLabelJa
    ? (scorelineIsDraw
        ? `AIは${winnerLabelJa}がやや優勢と予想しますが、最も可能性が高い正確なスコアは${predictedScoreline}の接戦です。`
        : `AIは${predictedScoreline}で${winnerLabelJa}の勝利と予想します。`)
    : `AIは${predictedScoreline}の引き分けに近い、拮抗した試合と予想します。`;

  // 2026年8月・本番監査(⑦情報拡張)対応: 「怪我人の影響」「フォーメーション
  // 相性」「勝敗を左右する選手」。すべて実データのみ(取得できない場合は
  // 正直にnull/空配列を返し、AIが作った文章では埋めない)。
  const injuries = {
    home: { count: homeInjuries.injuryCount ?? null, injured: homeInjuries.injuredPlayers || [], suspended: homeInjuries.suspendedPlayers || [] },
    away: { count: awayInjuries.injuryCount ?? null, injured: awayInjuries.injuredPlayers || [], suspended: awayInjuries.suspendedPlayers || [] },
  };
  const formation = {
    home: homeFormationInfo.formation || null,
    away: awayFormationInfo.formation || null,
    note: (homeFormationInfo.formation && awayFormationInfo.formation)
      ? `直近の実試合で採用したフォーメーション(${home.nameJa}: ${homeFormationInfo.formation} ・ ${away.nameJa}: ${awayFormationInfo.formation})です。次の試合の先発フォーメーションは試合直前まで確定しないため、参考値としてご覧ください。`
      : "直近試合のフォーメーションを一部取得できませんでした。",
  };
  const keyPlayers = {
    home: homeTopScorerInfo.player ? { ...homeTopScorerInfo.player, note: "今シーズンの得点ランキング上位選手(実データ)" } : null,
    away: awayTopScorerInfo.player ? { ...awayTopScorerInfo.player, note: "今シーズンの得点ランキング上位選手(実データ)" } : null,
  };

  // ---- 2026年8月・優先順位⑤: Memory Engineを試合予測にも使う ----
  // ご指示どおり「評価が変わった時だけ」記録し、「必要な時だけ」比較を表示する。
  // 比較の生成は読み出し1回+計算のみ(LLMも書き込みも無い)ため、
  // レスポンス速度に影響しない。記録の方は結果を待たない(fire-and-forget)。
  const evaluationForMemory = {
    predictedWinner, homeWinPct: winProbability.homeWinPct,
    features, computedAt: new Date().toISOString(),
    // 第6次監査での追加: どの特徴量に実データが入っていたか・どのバージョンの
    // 重みを使ったかも記録する。これが無いと次回の比較で
    // 「データが取れなくなっただけ」を「サッカー的に状況が変わった」と
    // 誤って説明してしまう(実際にそうなっていた)。
    supplied: built.supplied,
    weightsVersion: Number.isFinite(weights.version) ? weights.version : null,
  };
  let memoryComparison = null;
  try {
    memoryComparison = await buildComparisonForResponse({ memoryStore }, home.nameEn, away.nameEn, evaluationForMemory);
  } catch (e) { /* 付加情報なので失敗しても予測は返す */ }
  recordPredictionEvaluation({ memoryStore }, home.nameEn, away.nameEn, evaluationForMemory)
    .catch(() => { /* ベストエフォート */ });

  const maResult = {
    status: 200,
    body: {
      ok: true,
      home, away,
      winProbability: { ...winProbability, confidenceStars, confidenceStarsDisplay: starsDisplay(confidenceStars) },
      predictedScoreline,
      keyFactors,
      mostImportantFactor: topFactor ? topFactor.labelJa : "(まだ強く学習された要素はありません)",
      // 優先順位⑤: 前回から評価が変わった時だけ入る(変化が無ければnull)。
      memoryComparison,
      narrative, reverseScenario, conclusion,
      // 2026年8月・「議論できるAI」強化フェーズ(ご要望⑥): ⑦戦術相性の明示的な
      // 見立てと、⑩この試合最大の見どころ。11項目のうち、④鍵になる時間帯だけは
      // 現時点で正直に未実装(README「AIマッチ分析の11項目」参照: /fixtures/events
      // をこのオンデマンドAPI呼び出し内で全クラブ分取得するとAPI-Football無料枠
      // (1日100リクエスト)を容易に超えるため、理由と代替案を明記した上で見送り)。
      tacticalCompatibility, biggestHighlight,
      injuries, formation, keyPlayers,
      featuresUsed: features,
      weightsInfo: { version: weights.version || 0, updatedAt: weights.updatedAt || null },
      dataNotes,
      note: "この分析は毎日学習エンジンの自動予測ループとは独立した、都度(オンデマンド)分析です。実際の試合結果との答え合わせ・学習は毎日学習エンジンが自動登録した予測に対してのみ行われます。",
      generatedAt: new Date().toISOString(),
    },
  };
  // 第7次監査での追加: 1回あたり約23件のAPIを消費するため、30分キャッシュする。
  // memoryComparison(前回との違い)は本来リクエストごとに変わりうるが、
  // 同じ対戦を30分以内に何度も開いた場合に「前回との違い」が毎回出るのは
  // むしろノイズなので、まとめてキャッシュしてよい。
  cacheSet(maCacheKey, maResult.body, 30 * 60 * 1000);
  return maResult;
}

// ---- 開発者向け自己診断ページ(/debug.html)用のデータ集計 ----
// 目的: 「コード上は実装されている」ではなく「本番で実際に動いているか」を、
// 実際にRedis/API-Footballへ接続確認しに行った上で開発者(Sai)自身が一目で
// 確認できるようにする。一般利用者向けの新しいAI機能ではなく、既存の各エンジンの
// 状態を読み取り専用で可視化するだけの運用ツール。
// AUTO_COLLECT_SECRETが設定されている場合、そのキー一致を要求する(内部の
// 学習件数・知識件数などをむやみに一般公開しないため。既存のrun-daily/
// auto-collectエンドポイントと同じ保護パターン)。
/**
 * 2026年8月・優先順位⑨「Learning Engineを総点検してください」。
 *
 * ご要望の「GitHub Actions / cron / Render / Upstash / Prediction / Learning /
 * Knowledge / Memory / Hypothesis すべてログを確認し、毎日正常に動くことを
 * 実証してください」に対する回答となるエンドポイント。
 *
 * 私(AI)からはGitHub ActionsやRenderの管理画面へ直接ログインできないため、
 * 「私が確認しました」で終わらせずに、アプリ自身が毎日の実行ログを実データとして
 * 読み出し、Saiさん自身がいつでも確認できる形にしています。
 * 過去N日分の実行履歴(learn:growthlog:YYYY-MM-DD)がそのまま
 * 「毎日動いている/動いていない」の証拠になります(欠けている日は推測で
 * 埋めず、正直に「実行記録なし」と表示します)。
 *
 * このエンドポイントは一般利用者にも見せる前提です(AIの健全性を隠さない方針)が、
 * debug-statusのような内部件数の詳細までは返しません。
 */
// v97(全体監査): 健康診断の結果を5分キャッシュする(読めなかった結果は60秒)。
//   1回の診断で成長ログ(MGET 1)+実行履歴(MGET 1)+重み履歴(LRANGE 1)+指標7日(MGET 1)+
//   正答率(キャッシュ共有)を読む。学習記録は1日1回しか変わらないため、アクセスのたびに
//   読み直す必要はない。プロセス内の生の値(保存先の状態・使用量・実行中フラグ)は
//   キャッシュから返すときも毎回その時点の値に差し替える(古い状態を見せない)。
function learningHealthLiveFields() {
  return {
    store: storeStatusSnapshot(),
    upstashUsage: upstashUsageSnapshot(),
    selfHeal: { skippedForStore: selfHealSkippedForStore.count, lastSkipAt: selfHealSkippedForStore.lastAt ? new Date(selfHealSkippedForStore.lastAt).toISOString() : null, lastSkipReason: selfHealSkippedForStore.lastReason, learningRunningNow: dailyLearningRunning },
    // v98: 試合カード用の teamId→クラブ照合表(固定/動的クラブ数・作成時刻・出所)
    teamKnowledge: teamKnowledge.snapshot(),
    apiPlan: getApiPlanInfo(),
  };
}
async function handleLearningHealth(searchParams) {
  const days = Math.max(1, Math.min(60, parseInt((searchParams && searchParams.get("days")) || "14", 10) || 14));
  const lhKey = `learn:health|${days}|${appDateKey()}`;
  const lhCached = cacheGet(lhKey);
  if (lhCached) {
    return { status: 200, body: { ...lhCached, ...learningHealthLiveFields(), servedFromCache: true } };
  }
  const built = await buildLearningHealth(days);
  cacheSet(lhKey, built.body, built.degraded ? 60 * 1000 : 5 * 60 * 1000);
  return { status: 200, body: built.body };
}
async function buildLearningHealth(days) {
  const generatedAt = new Date().toISOString();
  // v94: 例外時も「未実行(ranYet:false)」ではなく「読めなかった」として扱う
  const growthLog = await getGrowthLog(learningDeps).catch((e) => ({ ranYet: null, readFailed: true, storeError: String((e && e.message) || e).slice(0, 160) }));
  const todayDateKey = appDateKey();
  // v94: 成長ログが読めなかった(=保存先が止まっている)ときは、14日ぶんの読み出しを
  //   行わず「読めない」と返す(読めない日を「実行記録なし」と誤表示しない・無駄な失敗を重ねない)。
  //   判定は「いま実際に読めたか」で行う(storeIsDown() は上限解除後も最長10分は down を返すため、
  //   それを使うと復旧直後に「確認できません」を出し続けてしまう)。
  const storeDownNow = !!growthLog.readFailed;
  const runHistory = await getRunHistory(learningDeps, days, todayDateKey, { storeDown: storeDownNow })
    .catch(() => ({ available: false, reasonJa: "実行履歴の読み出しに失敗しました。", days: [] }));

  // 第6次監査での追加: 重みを更新しなかった「本当の理由」は
  // learn:weights:history に記録されている。健康診断が理由を推測しないよう、
  // 実際に記録された理由を読み出して渡す。
  if (!storeDownNow) {
    try {
      // v102: 「更新しなかった理由」は、今日の記録のうち「更新しなかった」もの(新しい順)から取る。
      //   従来は最後の1件をそのまま使っていたため、同じ日に別の種類の採用(市場ブレンドの比率・過去試合での採用)が
      //   後ろに入ると、その採用の説明が「更新していない理由」として出てしまう。
      const hist = (await upstashCmd(["LRANGE", "learn:weights:history", "-6", "-1"])) || [];
      for (let hi = hist.length - 1; hi >= 0; hi--) {
        let entry = null;
        try { entry = JSON.parse(hist[hi]); } catch (eParse) { entry = null; }
        if (entry && entry.date === todayDateKey && entry.adopted === false && entry.note) { growthLog.weightsHistoryNoteJa = entry.note; break; }
      }
    } catch (e) { /* 読めなくても健康診断自体は返す(その場合は理由を推測しない) */ }
  }

  const metricsTrend = storeDownNow ? null : await getMetricsTrend(learningDeps, 7, todayDateKey).catch(() => null);
  const zeroKnowledge = diagnoseZeroKnowledge(growthLog);
  const zeroVerification = diagnoseZeroVerification(growthLog);
  // 2026年8月・「正答率が何日も変わらない」調査を受けて追加:
  // ホーム画面に出る「AI予測の正答率」(pred:* 系)の詰まりを自動で検出させる。
  const predictionAccuracy = await handleAccuracyStatsCached() // v94: 表示用と同じキャッシュを使う
    .then((r) => r.body).catch(() => null);
  const storeNow = storeStatusSnapshot();
  const engines = buildEngineStatuses({
    growthLog,
    runHistory,
    predictionAccuracy,
    store: storeNow, // v94
    upstashEnabled: UPSTASH_ENABLED,
    apiKeyConfigured: !!API_KEY,
    llmConfigured: !!process.env.ANTHROPIC_API_KEY,
    engineTotals: growthLog.engineTotals,
    // 優先順位⑪: 契約プランと、現在の設定値。有料プラン向けの設定のまま
    // 無料プランへ戻ってしまった場合を検出するために両方を渡す。
    apiPlan: getApiPlanInfo(),
    configuredCaps: {
      playerUpdateCap: Number(process.env.PLAYER_UPDATE_CAP) || null,
      extendedLeagueCap: Number(process.env.EXTENDED_LEAGUE_CAP) || null,
    },
  });

  const errorCount = engines.filter((e) => e.status === "error").length;
  const warnCount = engines.filter((e) => e.status === "warn").length;
  // 第6次監査で発見した誤りの修正:
  //   buildEngineStatuses は "unknown"(確認できなかった)という状態も返すのに、
  //   集計では error でも warn でもないため無視され、**確認できていない項目が
  //   あるのに「すべての構成要素が正常に動作しています」**と表示していた。
  //   Renderの無料プランは15分でスリープし、起床直後は契約プランの自動判定が
  //   unknown になるため、これは日常的に起きる状態だった。
  const unknownCount = engines.filter((e) => e.status === "unknown").length;
  const overall = errorCount > 0 ? "error" : warnCount > 0 ? "warn" : unknownCount > 0 ? "unknown" : "ok";
  const overallMessageJa = storeDownNow && UPSTASH_ENABLED
    // v94: 保存先が読めない日は「N件の重大な問題」ではなく、原因を1文で言う
    ? `保存先(Upstash)に接続できないため、学習・記録の状態を確認できません(${storeNow.quotaExceeded ? "月間コマンド上限に達しています" : "接続が失敗しています"})。学習が止まっているという意味ではなく、復旧すると記録は再び表示されます。`
    : errorCount > 0
      ? `${errorCount}件の重大な問題が見つかりました(下の一覧の❌印を確認してください)。`
      : warnCount > 0
        ? `重大な問題はありませんが、${warnCount}件の注意点があります。`
        : unknownCount > 0
          ? `異常は見つかりませんでしたが、${unknownCount}件は現時点で状態を確認できていません(下の一覧を確認してください)。`
          : "すべての構成要素が正常に動作しています。";

  return {
    degraded: storeDownNow || !!(runHistory && runHistory.storeDown) || !!(growthLog && growthLog.countersReadFailed),
    body: {
      ok: true, generatedAt, overall, overallMessageJa,
      // v94: 保存先の健全性・使用量・空回り防止の実測(プロセス内の値)
      ...learningHealthLiveFields(),
      zeroKnowledge, zeroVerification, engines, runHistory,
      // 2026年8月: 「昨日より賢くなったか」を数値の差分で示す(⑧のご要望)。
      growthComparison: metricsTrend ? metricsTrend.comparison : null,
      metricsAvailable: !!(metricsTrend && metricsTrend.available),
      apiBudget: growthLog.apiBudget || null,
      // 2026年8月・優先順位⑪: 現在の契約プランの自動判定結果(apiPlan)は
      // learningHealthLiveFields() で毎回その時点の値を入れる。
      // 「Proに加入したはずだが本当に反映されているか」をこの画面だけで確認できる。
      // 2026年8月: 「Renderの環境変数をちゃんと設定できたのか」を、
      // Renderの管理画面を開かなくてもこの画面だけで確認できるようにする。
      // 環境変数は一度設定すれば再デプロイしても保持されるため、設定作業は1回だけ。
      settings: {
        extendedLeagueCap: Number(process.env.EXTENDED_LEAGUE_CAP) || null,
        playerUpdateCap: Number(process.env.PLAYER_UPDATE_CAP) || null,
        apiDailyBudgetManual: Number(process.env.API_DAILY_BUDGET) || null,
        noteJa: (Number(process.env.EXTENDED_LEAGUE_CAP) && Number(process.env.PLAYER_UPDATE_CAP))
          ? `有料プラン向けの設定が反映されています(拡張リーグ${process.env.EXTENDED_LEAGUE_CAP}件/日・選手${process.env.PLAYER_UPDATE_CAP}名/日)。追加の設定作業は不要です。`
          : "Render側の環境変数 EXTENDED_LEAGUE_CAP / PLAYER_UPDATE_CAP がまだ設定されていません(未設定の場合は無料プラン向けの既定値、拡張リーグ2件・選手3名で動作します)。設定は1回だけで、以後は再デプロイしても保持されます。",
      },
    },
  };
}

async function handleDebugStatus() {
  const generatedAt = new Date().toISOString();

  // ---- Redis(Upstash)への実接続確認(設定の有無だけでなく、実際にPINGが通るか) ----
  const redisInfo = { configured: UPSTASH_ENABLED, reachable: false, error: null };
  if (UPSTASH_ENABLED) {
    try {
      const pong = await upstashCmd(["PING"]);
      redisInfo.reachable = !!pong;
      redisInfo.raw = pong;
    } catch (e) {
      redisInfo.reachable = false;
      redisInfo.error = e.message;
    }
  }

  // ---- API-Footballへの実接続確認(/status は認証確認用の軽量エンドポイント) ----
  const apiFootballInfo = { configured: !!API_KEY, viaRapidApi: VIA_RAPIDAPI, reachable: false, error: null };
  if (API_KEY) {
    try {
      const status = await callApiFootball("/status");
      apiFootballInfo.reachable = true;
      // 第8次監査(Medium)の修正: /status応答には契約者の氏名・メールアドレスが
      // 含まれ、AUTO_COLLECT_SECRET未設定(手順書の既定)だと誰でも閲覧できた。
      // 診断に必要なプラン情報・リクエスト上限だけを返し、個人情報は返さない。
      const acct = status && status.response ? status.response : null;
      apiFootballInfo.accountInfo = acct ? {
        subscription: acct.subscription ? { plan: acct.subscription.plan ?? null, end: acct.subscription.end ?? null, active: acct.subscription.active ?? null } : null,
        requests: acct.requests ? { current: acct.requests.current ?? null, limit_day: acct.requests.limit_day ?? null } : null,
        noteJa: "個人情報(氏名・メール)は表示しません(第8次監査での修正)。",
      } : null;
    } catch (e) {
      apiFootballInfo.reachable = false;
      apiFootballInfo.error = e.message;
    }
  }

  // ---- LLM(Anthropic等)の実接続確認 ----
  // 以前は「APIキーが設定されているか」しか見ておらず、これでは「キーはある
  // ものの実際の呼び出しは失敗し続けている」状態(本番で実際に発生した不具合)を
  // 検知できなかった。これが「/debug.htmlはOKと出るのに、実際にAIに質問すると
  // 失敗する」というズレの直接原因だった。ここで極小トークン数(5)の実際のテスト
  // 呼び出しを1回行い、生の成功/失敗と、失敗時は実際のHTTPステータス・エラー本文
  // をそのまま返す(このページ自体がAUTO_COLLECT_SECRETで保護されているため、
  // 一般公開はされない)。コストはほぼゼロ(入力十数トークン・出力5トークン程度)。
  const llmInfo = {
    provider: process.env.LLM_PROVIDER || "anthropic",
    configured: !!process.env.ANTHROPIC_API_KEY,
    note: "「実接続テスト」は、このページを開くたびに実際にごく小さいテスト呼び出しを1回行います(コストはごくわずかですが、ゼロではありません)。",
  };
  if (llmInfo.configured) {
    try {
      const testStart = Date.now();
      const { text } = await generateLLM({
        systemPrompt: "あなたは接続テスト用です。「OK」とだけ返してください。",
        userPrompt: "テスト",
        maxTokens: 5,
      });
      llmInfo.testCall = { attempted: true, ok: true, tookMs: Date.now() - testStart, sampleResponse: text };
    } catch (e) {
      llmInfo.testCall = {
        attempted: true,
        ok: false,
        code: e.code || null,
        error: e.message || String(e),
      };
    }
  } else {
    llmInfo.testCall = { attempted: false, ok: false, error: "APIキーが未設定のためテスト呼び出しをスキップしました。" };
  }

  // ---- Learning Engine(既存のgetGrowthLogをそのまま再利用) ----
  const learning = await getGrowthLog(learningDeps);

  // ---- Knowledge Engine: 登録済みクラブ全体を横断して件数を集計 ----
  // 4層構造(Layer1事実/Layer2固定知識/Layer3見解/Layer4振り返り)導入後は、
  // 単なる合計件数だけでなく層ごとの件数も出す(「本当に増えているか」を
  // 種類別に確認できるようにするため)。
  let knowledgeTotalActive = 0;
  let knowledgeTotalStored = 0;
  let layerFactsCount = 0, layerAnalysesCount = 0, layerOpinionsCount = 0, layerProfilesCount = 0, layerReflectionsCount = 0;
  const knowledgeByTeam = [];
  if (UPSTASH_ENABLED) {
    for (const team of REGISTERED_TEAMS) {
      try {
        const active = await knowledgeStore.getActiveKnowledge(team.nameEn);
        knowledgeTotalActive += active.totalActive;
        knowledgeTotalStored += active.totalStored;
        layerFactsCount += active.facts.length;
        layerAnalysesCount += active.analyses.length;
        layerOpinionsCount += active.opinions.length;
        layerProfilesCount += active.profiles.length;
        layerReflectionsCount += active.reflections.length;
        if (active.totalStored > 0) {
          knowledgeByTeam.push({
            teamEn: team.nameEn, teamJa: team.nameJa, active: active.totalActive, stored: active.totalStored,
            layer1Facts: active.facts.length, layer2Profiles: active.profiles.length,
            layer3Opinions: active.opinions.length, layer4Reflections: active.reflections.length,
          });
        }
      } catch (e) {
        // ベストエフォート: 1クラブ分の集計に失敗しても他クラブの集計は続行する
      }
    }
  }
  // ---- 選手のKnowledge Engine(2026年8月〜: オンデマンド生成のため固定リストが
  // 無く、登録クラブのように横断集計できない。累計生成数だけ軽量カウンターで追う) ----
  let trackedPlayerProfiles = 0;
  if (UPSTASH_ENABLED) {
    try {
      trackedPlayerProfiles = parseInt((await upstashCmd(["GET", "knowledge:trackedPlayerProfiles"])) || "0", 10) || 0;
    } catch (e) { /* ベストエフォート */ }
  }

  const knowledgeEngineInfo = {
    totalActiveItems: knowledgeTotalActive,
    totalStoredItems: knowledgeTotalStored,
    registeredTeamsChecked: REGISTERED_TEAMS.length,
    byLayer: {
      layer1Facts: layerFactsCount,
      layer2Profiles: layerProfilesCount,
      layer3Opinions: layerOpinionsCount,
      layer4Reflections: layerReflectionsCount,
      analysesPromotedFromHypotheses: layerAnalysesCount,
    },
    byTeam: knowledgeByTeam,
    // 2026年8月・知識拡張フェーズ: 議論モードで質問された選手について、累計何人分の
    // Layer2プロフィール(プレースタイル等)を生成済みか(クラブと違い固定リストが
    // 無いオンデマンド方式のため、個別内訳ではなく累計数のみ)。
    onDemandPlayerProfilesGenerated: trackedPlayerProfiles,
  };

  // ---- Memory Engine: 現状「team:<英名>:leadingFactor」という1クラブ1サブジェクトのみ運用中 ----
  let memorySubjectsWithConclusion = 0;
  const memoryDetails = [];
  if (UPSTASH_ENABLED) {
    for (const team of REGISTERED_TEAMS) {
      try {
        const subjectKey = `team:${team.nameEn}:leadingFactor`;
        const conclusion = await memoryStore.getLastConclusion(subjectKey);
        if (conclusion) {
          memorySubjectsWithConclusion++;
          memoryDetails.push({
            teamEn: team.nameEn, teamJa: team.nameJa,
            statement: conclusion.statement, revision: conclusion.revision,
            computedAt: conclusion.computedAt, lastConfirmedAt: conclusion.lastConfirmedAt || null,
          });
        }
      } catch (e) {
        // ベストエフォート
      }
    }
  }
  const memoryEngineInfo = {
    subjectsWithConclusion: memorySubjectsWithConclusion,
    registeredTeamsChecked: REGISTERED_TEAMS.length,
    details: memoryDetails,
  };

  // ---- Prediction Engine(自前の学習モデル。learn:ownpred:* / learn:weights) ----
  const predictionEngineInfo = {
    totalOwnPredictions: 0, resolved: 0, correct: 0, accuracyPct: null, currentWeights: null, weightsLastUpdatedAt: null,
    // v2(拡張特徴量: 怪我人・順位・過去対戦・過密日程・得失点率)がすでに学習を
    // 始めているか(=既定値の0から動いたか)を一目で分かるようにする。
    v2ExtendedFeaturesLearning: { started: false, nonZeroWeights: [] },
    weightsHistoryRecent: [],
  };
  if (UPSTASH_ENABLED) {
    try {
      const [totalRaw, resolvedRaw, correctRaw, weights, weightsHistoryRaw] = await Promise.all([
        upstashCmd(["GET", "learn:ownpred:total"]),
        upstashCmd(["GET", "learn:ownpred:resolved"]),
        upstashCmd(["GET", "learn:ownpred:correct"]),
        upstashGetJSON("learn:weights"),
        upstashCmd(["LRANGE", "learn:weights:history", "-5", "-1"]),
      ]);
      const resolved = parseInt(resolvedRaw, 10) || 0;
      const correct = parseInt(correctRaw, 10) || 0;
      predictionEngineInfo.totalOwnPredictions = parseInt(totalRaw, 10) || 0;
      predictionEngineInfo.resolved = resolved;
      predictionEngineInfo.correct = correct;
      predictionEngineInfo.accuracyPct = resolved > 0 ? Math.round((correct / resolved) * 1000) / 10 : null;
      predictionEngineInfo.currentWeights = weights || null;
      if (weights) {
        const extendedKeys = ["goalRateSensitivity", "injurySensitivity", "standingsSensitivity", "headToHeadSensitivity", "fatigueSensitivity"];
        const nonZero = extendedKeys.filter((k) => typeof weights[k] === "number" && Math.abs(weights[k]) > 0.0001);
        predictionEngineInfo.v2ExtendedFeaturesLearning = { started: nonZero.length > 0, nonZeroWeights: nonZero };
      }
      if (weightsHistoryRaw && weightsHistoryRaw.length) {
        const parsedHistory = weightsHistoryRaw.map((s) => { try { return JSON.parse(s); } catch (e) { return null; } }).filter(Boolean);
        predictionEngineInfo.weightsHistoryRecent = parsedHistory.map((h) => ({
          date: h.date, method: h.method, adopted: h.adopted, oldAccuracy: h.oldAccuracy, newAccuracy: h.newAccuracy, sampleSize: h.sampleSize,
        }));
        const last = parsedHistory[parsedHistory.length - 1];
        if (last) predictionEngineInfo.weightsLastUpdatedAt = (last.newWeights && last.newWeights.updatedAt) || null;
      }
    } catch (e) {
      predictionEngineInfo.error = e.message;
    }
  }

  return {
    status: 200,
    body: {
      generatedAt,
      redis: redisInfo,
      apiFootball: apiFootballInfo,
      llm: llmInfo,
      learningEngine: learning,
      knowledgeEngine: knowledgeEngineInfo,
      memoryEngine: memoryEngineInfo,
      predictionEngine: predictionEngineInfo,
      // 最終方針「必ず提出するもの」: 応答時間・キャッシュヒット率・CPU/メモリの実測
      perf: perfSnapshot(),
    },
  };
}

// ---- Memory Engine強化: 「AIは昨日何を考えていたか・今日何を考えているか・
// その理由」を実際に確認できるようにする(2026年8月・知識拡張フェーズ)。
// 仕組み自体(getConclusionHistory)はStage Eから既に実装されていたが、これまで
// どのエンドポイントからも呼ばれておらず、実質的に検証不可能だった(正直な
// ギャップ)。ここで初めて公開する。
async function handleTeamViewHistory(query) {
  const teamEn = String(query.get("team") || "").trim();
  if (!teamEn) return { status: 400, body: { ok: false, error: "team (English club name) is required" } };
  if (!UPSTASH_ENABLED) {
    return { status: 200, body: { ok: false, reason: "NO_UPSTASH", message: "Upstash未設定のためMemory Engineの記録はありません。" } };
  }
  const subjectKey = `team:${teamEn}:dailyView`;
  // ---- 2026年8月・第三者監査が発見した「書きっぱなし」の解消 ----
  //   日次学習は次の2つも毎日書いていたのに、**読み出すコードが1つも無かった**。
  //     ・team:<X>:predictionMemory … その日の予測の要点
  //     ・memory:timeline:team:<X>:matches … 予測→結果→学びの因果の連なり
  //   どちらも「AIが何を考え、どう外し、何を学んだか」の中核なので、
  //   ここから読めるようにする(件数だけを増やして中身が見えない状態を解消)。
  const [current, history, predictionMemory, matchTimeline] = await Promise.all([
    memoryStore.getLastConclusion(subjectKey),
    memoryStore.getConclusionHistory(subjectKey, 30),
    memoryStore.getLastConclusion(`team:${teamEn}:predictionMemory`).catch(() => null),
    thoughtTimeline.getTimelineForDisplay(`team:${teamEn}:matches`, 12).catch(() => null),
  ]);
  return {
    status: 200,
    body: {
      ok: true,
      team: teamEn,
      today: current ? { statement: current.statement, computedAt: current.computedAt, revision: current.revision } : null,
      predictionMemory: predictionMemory
        ? { statement: predictionMemory.statement, computedAt: predictionMemory.computedAt, revision: predictionMemory.revision }
        : null,
      predictionMemoryNoteJa: predictionMemory ? null : "このクラブの予測に関する記憶はまだありません(予測を1件以上立てた翌日から記録されます)。",
      matchTimeline: matchTimeline || null,
      matchTimelineNoteJa: matchTimeline && matchTimeline.length ? null : "予測→結果→学びの記録はまだありません(答え合わせが済んだ試合から作られます)。",
      // history[0]が直近の変化(=多くの場合「昨日の見解」)。それぞれ
      // 「その時点の見解」「変化理由」「いつ何に置き換わったか」を含む。
      history: history.map((h) => ({
        statement: h.statement, computedAt: h.computedAt,
        changeReason: h.changeReason, supersededAt: h.supersededAt, supersededBy: h.supersededBy,
      })),
      note: history.length === 0
        ? "見解の変化履歴はまだありません(毎日学習エンジンが2回以上実行され、かつ見解が変わった場合に記録されます)。"
        : null,
    },
  };
}

// LLM呼び出しは実費が発生するため、暴走・悪用でコストが青天井にならないよう
// 2段階の上限を設ける(世界中の誰でも使える公開サービスを想定した設計)。
//   ①IPごとの1日あたり上限(既定10回): 一人(または悪意あるアクセス)がその日の
//     予算を独り占めして、他の利用者が誰も使えなくなる事態を防ぐ。
//   ②サイト全体の1日あたり上限(既定2000回): ①をすり抜けるような異常アクセス
//     (IPを分散させた大量アクセス等)からサービス全体を守る、最後の安全弁。
// どちらも.envで調整可能。またAnthropic Console側(platform.claude.com)の
// 「使用量上限」設定も、アプリのバグ等に依存しない最終的な安全弁として
// 別途設定しておくことを強く推奨する(server/README.md参照)。
const PER_IP_LLM_CALLS_PER_DAY = parseInt(process.env.PER_IP_LLM_CALLS_PER_DAY, 10) || 10;
const MAX_LLM_CALLS_PER_DAY = parseInt(process.env.MAX_LLM_CALLS_PER_DAY, 10) || 2000;
let llmDailyBudget = { day: null, count: 0 };
let llmIpDailyBudget = { day: null, counts: new Map() };

// 第8次監査(Medium)の修正×2:
//  (1) 日付キーがUTCのままで、per-IP側(appDateKey)と基準がずれていた取り残しを修正。
//  (2) プロセス内メモリだけではRenderスリープのたびに上限がリセットされ、LLM実費の
//      上限として機能しない時間帯が常態化していたため、Upstashへ永続化する
//      (障害時はメモリ側のみで判断=可用性優先)。per-IP側はキーの数が多いため
//      従来どおりメモリ管理(全体上限が永続化されていれば実費の天井は守られる)。
async function tryConsumeLlmBudget() {
  const today = appDateKey();
  if (llmDailyBudget.day !== today) llmDailyBudget = { day: today, count: 0 };
  if (llmDailyBudget.count >= MAX_LLM_CALLS_PER_DAY) return false;
  if (UPSTASH_ENABLED) {
    try {
      const n = await upstashCmd(["INCR", `llm:budget:${today}`]);
      if (Number(n) === 1) await upstashCmd(["EXPIRE", `llm:budget:${today}`, "172800"]).catch(() => {});
      if (Number(n) > MAX_LLM_CALLS_PER_DAY) return false;
    } catch (e) { /* 永続側が読めない場合はメモリ側のみで判断 */ }
  }
  llmDailyBudget.count += 1;
  return true;
}

// IPは末尾の1件のみ厳密照合はせず、既存の簡易レート制限(rateLimited関数)と
// 同じ抽出方法をそのまま踏襲する(x-forwarded-forの先頭が実クライアントIPである
// Renderの構成を想定。プロキシ構成が変わる場合は要調整)。
function tryConsumeLlmBudgetForIp(ip) {
  // 第7次監査での修正: 日本の利用者から見た「1日」に合わせる
  // (UTC基準だと日本時間の朝9時に上限がリセットされていた)
  const today = appDateKey();
  if (llmIpDailyBudget.day !== today) llmIpDailyBudget = { day: today, counts: new Map() };
  const key = ip || "unknown";
  const current = llmIpDailyBudget.counts.get(key) || 0;
  if (current >= PER_IP_LLM_CALLS_PER_DAY) return false;
  llmIpDailyBudget.counts.set(key, current + 1);
  return true;
}

// v51: 多段思考の player_stats アクション用 — 選手名から実成績の事実行を作る。
// 中身は既存の handlePlayerSeasonStats(検索+シーズン成績)そのまま。見つからなければ
// found:false(推測で埋めない)。
async function fetchPlayerStatsFactsForMultiStep(playerName) {
  try {
    const q = new URLSearchParams({ name: playerName });
    const { body: statsBody } = await handlePlayerSeasonStats(q);
    if (!statsBody || !statsBody.found) return { found: false };
    const s = statsBody.stats || {};
    const nm = (statsBody.player && statsBody.player.name) || playerName;
    const facts = [
      `${nm}の${statsBody.season}シーズン実成績: 出場${s.appearances ?? "不明"}試合・${s.goals ?? "不明"}得点・${s.assists ?? "不明"}アシスト・平均レーティング${s.avgRating ?? "不明"}`,
    ];
    const extras = [];
    if (s.keyPasses !== null && s.keyPasses !== undefined) extras.push(`キーパス${s.keyPasses}本`);
    if (s.passAccuracyPct !== null && s.passAccuracyPct !== undefined) extras.push(`パス成功率${s.passAccuracyPct}%`);
    if (s.dribbleSuccessRatePct !== null && s.dribbleSuccessRatePct !== undefined) extras.push(`ドリブル成功率${s.dribbleSuccessRatePct}%`);
    if (s.duelWinRatePct !== null && s.duelWinRatePct !== undefined) extras.push(`デュエル勝率${s.duelWinRatePct}%`);
    if (extras.length) facts.push(`${nm}の追加実成績: ${extras.join("・")}`);
    return { found: true, facts };
  } catch (e) {
    return { found: false };
  }
}

// 第9次監査(v49): 全体上限で回答を返せなかったときに個人の1回を返す(上の修正とセット)
// ---- v54: 対決ピック登録のIP別上限(1日60件。スパムとUpstash枠の保護) ----
let duelPickIpDaily = { day: null, counts: new Map() };
const DUEL_PICKS_PER_IP_PER_DAY = parseInt(process.env.DUEL_PICKS_PER_IP_PER_DAY, 10) || 60;
function tryConsumeDuelPickForIp(ip) {
  const today = appDateKey();
  if (duelPickIpDaily.day !== today) duelPickIpDaily = { day: today, counts: new Map() };
  const key = ip || "unknown";
  const cur = duelPickIpDaily.counts.get(key) || 0;
  if (cur >= DUEL_PICKS_PER_IP_PER_DAY) return false;
  if (duelPickIpDaily.counts.size > 20000 && !duelPickIpDaily.counts.has(key)) return false; // メモリ保護
  duelPickIpDaily.counts.set(key, cur + 1);
  return true;
}

function refundLlmBudgetForIp(ip) {
  const today = appDateKey();
  if (llmIpDailyBudget.day !== today) return; // 日付が変わっていたら返す意味がない
  const key = ip || "unknown";
  const current = llmIpDailyBudget.counts.get(key) || 0;
  if (current > 0) llmIpDailyBudget.counts.set(key, current - 1);
}
// v97(全体監査): AI呼び出しが失敗して回答を返せなかったとき、サイト全体の1日予算も返す。
//   以前は失敗(タイムアウト・提供元の5xx/429・キー不正)でも消費したままで、障害の日に
//   「回答ゼロなのに予算だけ尽きる」状態になり得た。永続側(Upstash)は DECR で戻す(ベストエフォート)。
async function refundLlmBudget() {
  const today = appDateKey();
  if (llmDailyBudget.day !== today) return;
  if (llmDailyBudget.count > 0) llmDailyBudget.count -= 1;
  if (UPSTASH_ENABLED) {
    try {
      const n = await upstashCmd(["DECR", `llm:budget:${today}`]);
      if (Number(n) < 0) await upstashCmd(["SET", `llm:budget:${today}`, "0", "EX", "172800"]).catch(() => {});
    } catch (e) { /* 永続側へ戻せなくても、メモリ側は戻っている */ }
  }
}

function formatClubFacts(knowledge, needs) {
  const facts = [];
  const needSet = new Set(needs);
  if (needSet.has("recentForm")) {
    if (knowledge.recentForm.length) {
      const w = knowledge.recentForm.filter((m) => m.result === "勝ち").length;
      const d = knowledge.recentForm.filter((m) => m.result === "分け").length;
      const l = knowledge.recentForm.filter((m) => m.result === "負け").length;
      facts.push(`直近${knowledge.recentForm.length}試合: ${w}勝${d}分${l}敗`);
      knowledge.recentForm.slice(0, 5).forEach((m) => {
        const dateStr = m.date ? new Date(m.date).toISOString().slice(0, 10) : "";
        facts.push(`${dateStr} ${m.competition || ""} ${m.opponent}(${m.homeAway}) ${m.goalsFor}-${m.goalsAgainst} ${m.result}`);
      });
    } else if (knowledge.errors.includes("recent_form_failed")) {
      facts.push("直近の試合結果は取得できませんでした。");
    }
  }
  if (needSet.has("coach")) {
    facts.push(knowledge.coachName ? `現在の監督: ${knowledge.coachName}` : "監督名を取得できませんでした。");
  }
  if (needSet.has("formation")) {
    facts.push(knowledge.formation ? `直近試合の基本フォーメーション: ${knowledge.formation}` : "フォーメーション情報は取得できませんでした。");
  }
  if (needSet.has("injuries")) {
    if (knowledge.errors.includes("injuries_failed")) {
      facts.push("負傷者情報は取得できませんでした。");
    } else if (knowledge.injuries.length) {
      facts.push(`負傷・出場停止: ${knowledge.injuries.map((i) => `${i.playerName}(${i.reason || i.type || "詳細不明"})`).join("、")}`);
    } else {
      facts.push("現在報告されている負傷・出場停止者は見当たりません。");
    }
  }
  if (needSet.has("transfers")) {
    if (knowledge.errors.includes("transfers_failed")) {
      facts.push("移籍情報は取得できませんでした。");
    } else if (knowledge.transfers.length) {
      facts.push(`直近の移籍: ${knowledge.transfers.map((t) => `${t.playerName}(${t.direction}・${t.counterpart || ""})`).join("、")}`);
    } else {
      facts.push("直近180日以内の目立った移籍情報は見当たりません。");
    }
  }
  // 毎日学習エンジンが日々蓄積している「変化」の事実(Redisに保存済みのもの)。
  // 質問の種類に関わらず、あれば根拠として渡す(API-Football呼び出しを追加で
  // 発生させないため、needsに含まれるかどうかに関係なく無料で使える)。
  if (knowledge.learnedFacts && knowledge.learnedFacts.length) {
    knowledge.learnedFacts.slice(0, 5).forEach((f) => facts.push(`[学習エンジン ${f.date}] ${f.statement}`));
  }
  // 2026年8月・知識拡張フェーズ: 監督遍歴(実データ)・Layer2固定知識(AI推定の
  // 戦術傾向)も、質問の種類に関わらずあれば根拠として渡す(coachName)・
  // needsに関係なく利用可能)。
  if (knowledge.managerCareer && knowledge.managerCareer.career && knowledge.managerCareer.career.length) {
    const prev = knowledge.managerCareer.career.find((c) => c.end);
    if (prev) facts.push(`[監督遍歴] ${knowledge.managerCareer.currentCoachName || knowledge.coachName}監督の前職: ${prev.teamName}(${prev.start || "不明"}〜${prev.end})`);
  }
  if (knowledge.clubProfile && knowledge.clubProfile.statement) {
    facts.push(knowledge.clubProfile.statement);
  }
  return facts;
}

function formatClubStats(knowledge, needs) {
  const stats = {};
  if (needs.includes("recentForm") && knowledge.goalsForTrend && knowledge.goalsForTrend.length) {
    stats.goalsForTrend = knowledge.goalsForTrend;
    stats.goalsAgainstTrend = knowledge.goalsAgainstTrend;
    stats.avgGoalsFor = Number((knowledge.goalsForTrend.reduce((a, b) => a + b, 0) / knowledge.goalsForTrend.length).toFixed(2));
    stats.avgGoalsAgainst = Number((knowledge.goalsAgainstTrend.reduce((a, b) => a + b, 0) / knowledge.goalsAgainstTrend.length).toFixed(2));
  }
  return stats;
}

// 信頼度(⑥)はLLMに聞くのではなく、実際にRAGで取得できたデータの充足率から
// 機械的に算出する。理由をつけて返すことで「AIっぽさ」ではなく根拠のある評価にする。
function computeClubConfidence(knowledge, needs) {
  if (knowledge.errors.includes("team_not_found")) {
    return { stars: 1, reasonJa: "クラブの実データを特定できなかったため、一般的な知識のみに基づく考察です。" };
  }
  const checks = [];
  if (needs.includes("recentForm")) checks.push({ ok: knowledge.recentForm.length > 0, label: "直近の試合結果" });
  if (needs.includes("coach")) checks.push({ ok: !!knowledge.coachName, label: "監督名" });
  if (needs.includes("formation")) checks.push({ ok: !!knowledge.formation, label: "フォーメーション" });
  if (needs.includes("injuries")) checks.push({ ok: !knowledge.errors.includes("injuries_failed"), label: "負傷者情報" });
  if (needs.includes("transfers")) checks.push({ ok: !knowledge.errors.includes("transfers_failed"), label: "移籍情報" });
  const okLabels = checks.filter((c) => c.ok).map((c) => c.label);
  const missing = checks.filter((c) => !c.ok).map((c) => c.label);
  const ratio = checks.length ? okLabels.length / checks.length : 0;
  const stars = Math.max(1, Math.min(5, Math.round(ratio * 5) || 1));
  let reasonJa = missing.length === 0
    ? `${okLabels.join("・")}が一致して取得できているため。`
    : `${missing.join("・")}が取得できておらず、推測に基づく部分があります(取得できたのは: ${okLabels.join("・") || "なし"})。`;
  if (needs.includes("coach")) reasonJa += ` また、${knowledge.managerQuoteUnavailableReason}`;
  return { stars, reasonJa };
}

// 2026年8月・「議論できるAI」強化フェーズ(ご要望⑤): 「検索AIのように事実を
// 並べるだけ」ではなく、①世の中の一般論 ②AI独自の意見 ③反対意見(あえて逆側
// から見た視点) ④最終結論 ⑤今後の見通し、という「議論の型」を毎回踏ませる。
// さらにご要望④(Memory Engineの活用)に対応し、②AI独自の意見の中で、前回との
// 評価の変化(あれば)に必ず触れさせる(userPromptに前回結論を渡すreasoning
// PromptBlock/previousConclusionと連動。formatReasoningForPrompt参照)。
// ---- v56: 言語設定(初回起動時に選択・あとから変更可能) ----
//   対応言語はこの4つだけ(白名単)。不明な値は必ず日本語に倒す=既存動作と完全一致。
//   見出しマーカー(###一般論###など)は画面の解析に使う「機械の目印」なので、
//   どの言語でも日本語のまま出力させ、本文だけを利用者の言語で書かせる。
const APP_LANGS = new Set(["ja", "en", "zh", "es"]);
const APP_LANG_NAMES_JA = { en: "英語(English)", zh: "簡体字中国語(简体中文)", es: "スペイン語(Español)" };
function normalizeAppLang(v) {
  const s = String(v || "").toLowerCase().trim();
  return APP_LANGS.has(s) ? s : "ja";
}

// ---- v104: 会話の設定(環境変数で止められる。既定はすべて有効) ----
const DISCUSS_TOOLS_ENABLED = String(process.env.DISCUSS_TOOLS || "1") !== "0";          // ② 道具つきの会話
const DISCUSS_RESOLVE_SUBJECT = String(process.env.DISCUSS_RESOLVE_SUBJECT || "1") !== "0"; // ⑥ 主題の解決
const DISCUSS_TOOL_MAX_ROUNDS = Math.max(1, parseInt(process.env.DISCUSS_TOOL_MAX_ROUNDS, 10) || 3);
const DISCUSS_TOOL_MAX_CALLS = Math.max(1, parseInt(process.env.DISCUSS_TOOL_MAX_CALLS, 10) || 5);

// ---- v104.2: 会話の経路の実績(このプロセスの起動後)。/api/diag/llm で開示する ----
//   回答AIを 5.5 世代へ上げたあと、「道具つきの会話が本当に通っているか」「従来の1往復へ戻っていないか」を
//   本番の外から確かめられるようにする(質問文・鍵は含めない。エラー文は Anthropic の応答の先頭だけ)。
const discussPathStats = { toolPathOk: 0, toolPathFellBackToLegacy: 0, legacyOnlyOk: 0, failed: 0, lastToolPathErrors: [] };
function noteToolPathError(e) {
  discussPathStats.lastToolPathErrors.push({
    at: new Date().toISOString(), code: (e && e.code) || null, httpStatus: (e && e.httpStatus) || null,
    message: String((e && e.message) || e).slice(0, 240), primaryModelError: (e && e.primaryModelError) || null,
  });
  while (discussPathStats.lastToolPathErrors.length > 5) discussPathStats.lastToolPathErrors.shift();
}
/** LLM プロバイダーの内部状態(既定モデル・戻り先・切り替えの実績・回答の見送りの記録・考える深さの設定・実測の使用量)。Anthropic 以外は null */
function llmProviderDiagnostics() {
  try {
    if (currentProviderName() !== "anthropic") return null;
    const prov = require("./llm/providers/anthropic");
    return typeof prov.diagnostics === "function" ? prov.diagnostics() : null;
  } catch (e) { return null; }
}

/* ----------------------------------------------------------------------------
 * v104.2: 回答AIの「深い自己診断」(/api/diag/llm?deep=1)
 *   回答AIの版を上げると、要求の決まりが変わる(考えた跡のブロック・道具の往復の返し方など)。
 *   手元の模擬APIでは決まりどおりに作って確かめてあるが、本物の API での最終確認は本番でしかできない。
 *   そこで、本番の実呼び出しで次の5つを順に試し、1つずつ結果(成功/失敗・使われたモデル・応答の
 *   ブロックの種類・使ったトークン・エラー文)を返す:
 *     1. 軽量モデルの1往復   2. 上位モデルの1往復
 *     3. 道具つきの会話(まとめて受け取る)  4. 道具つきの会話(流れる表示)
 *     5. 道具つきの会話+上位モデルの仕上げ
 *   道具は診断専用の1つ(毎回ちがう確認コードを返す)。最終回答にそのコードが入っていれば、
 *   「道具の結果が回答AIに届いている」と実測で言える(入っていなければ ok:false)。
 *   費用: 1回の診断で小さな呼び出しが9回前後。結果は30分キャッシュし、実行中の重複起動もしない。
 *   鍵なしで開ける入口なので、費用の保護として実行は1日 LLM_DEEP_DIAG_MAX_PER_DAY 回(既定6回)まで
 *   (超えたら実行せず、直近の結果を「1日の上限」と明記して返す。数え直しは日付(UTC)が変わったとき)。
 *   時間がかかるので裏で実行し、最初の呼び出しには「実行中」を返す(30〜60秒後にもう一度開くと結果が出る)。
 * -------------------------------------------------------------------------- */
const LLM_DEEP_DIAG_TTL_MS = 30 * 60 * 1000;
const LLM_DEEP_DIAG_MAX_PER_DAY = Math.max(1, parseInt(process.env.LLM_DEEP_DIAG_MAX_PER_DAY, 10) || 6);
const llmDeepDiagState = { running: false, startedAt: null, result: null, finishedAtMs: 0, day: null, runsToday: 0 };
async function runLlmDeepDiagnostic() {
  const steps = [];
  const short = (v, n) => String(v == null ? "" : v).slice(0, n || 300);
  const runStep = async (name, fn) => {
    const t0 = Date.now();
    const st = { step: name, ok: false };
    try { Object.assign(st, await fn()); }
    catch (e) {
      st.ok = false; st.code = (e && e.code) || null; st.httpStatus = (e && e.httpStatus) || null;
      st.error = short((e && e.message) || e); if (e && e.primaryModelError) st.primaryModelError = short(e.primaryModelError);
    }
    st.ms = Date.now() - t0;
    steps.push(st);
  };
  const single = (tier) => async () => {
    const r = await generateLLM({ systemPrompt: "接続確認のテストです。「OK」とだけ返してください。", userPrompt: "接続確認", maxTokens: 20, tier, timeoutMs: 45000, truncateRetry: false });
    return { ok: !!(r && r.text), model: r.model || null, tier: r.tier || null, fallbackFrom: r.modelFallbackFrom || null, textPreview: short(r.text, 40), truncated: !!r.truncated };
  };
  const toolRun = (opts) => async () => {
    const code = 1000 + Math.floor(Math.random() * 9000);
    const rounds = [];
    const gen = async (args) => {
      const r = await generateConversation(args);
      rounds.push({
        model: r.model || null, tier: r.tier || null, stopReason: r.stopReason || null,
        blocks: (Array.isArray(r.rawContent) ? r.rawContent : (r.content || [])).map((b) => b && b.type).filter(Boolean),
        usage: r.usage ? { input: r.usage.input_tokens ?? null, output: r.usage.output_tokens ?? null } : null,
        fallbackFrom: r.fallbackFrom || null, fallbackReason: r.fallbackReason || null, toolsSent: Array.isArray(args.tools) ? args.tools.length : 0, messagesSent: Array.isArray(args.messages) ? args.messages.length : 0,
      });
      return r;
    };
    let deltas = 0;
    const run = await discussToolLoop.runToolLoop({
      systemPrompt: "接続確認のためのテストです。必ず最初に道具 get_check_code を1回だけ呼び、返ってきた確認コードを「確認コード: 1234」の形でそのまま答えてください。ほかのことは書かないでください。",
      userContent: "確認コードを教えてください。",
      tools: [{ name: "get_check_code", description: "接続確認用。確認コード(4桁の数字)を返す。入力は不要。", input_schema: { type: "object", properties: {}, additionalProperties: false } }],
      execute: async () => ({ ok: true, resultJson: JSON.stringify({ ok: true, code }), summaryJa: "確認コード", elapsedMs: 0 }),
      generateConversation: gen, tier: "light", finalTier: opts.finalTier || null, fallbackTier: "light",
      stream: !!opts.stream, emit: (ev) => { if (ev && ev.t === "delta") deltas++; },
      maxRounds: 2, maxCalls: 2, maxTokens: 200, timeoutMs: 40000, finalTimeoutMs: 60000, finalMaxTokens: 200, fallbackTimeoutMs: 25000,
      finalInstruction: "上の下書きと取得済みのデータをもとに、確認コードを「確認コード: 1234」の形でそのまま答えてください。ほかのことは書かないでください。",
    });
    const toolCalled = run.calls >= 1;
    const codeEchoed = String(run.text || "").includes(String(code));
    return {
      ok: toolCalled && codeEchoed, toolCalled, codeEchoed, stream: !!opts.stream, finalTier: opts.finalTier || null,
      model: run.model || null, loopRounds: run.rounds, exhausted: !!run.exhausted, deltas: opts.stream ? deltas : null,
      modelFallbacks: run.modelFallbacks || [], timeoutFallbackFrom: run.fallbackFrom || null, rounds, textPreview: short(run.text, 60),
    };
  };
  await runStep("1_light_single", single("light"));
  await runStep("2_heavy_single", single("heavy"));
  const caps = providerCapabilities();
  if (caps.tools) {
    await runStep("3_tools_nonstream", toolRun({ stream: false }));
    if (caps.streaming) await runStep("4_tools_stream", toolRun({ stream: true }));
    await runStep("5_tools_heavy_final", toolRun({ stream: false, finalTier: "heavy" }));
  }
  return {
    ok: steps.length > 0 && steps.every((x) => x.ok), deep: true, provider: currentProviderName(), configured: !!process.env.ANTHROPIC_API_KEY,
    generatedAt: new Date().toISOString(), steps, providerDiagnostics: llmProviderDiagnostics(), conversation: discussPathStats,
    noteJa: "本番からの実呼び出しで、1往復・道具つきの会話(まとめて/流れる表示)・上位モデルの仕上げを順に試した結果です。steps の各行が1つの試験で、model が実際に答えたモデルです(30分キャッシュ)。",
  };
}
const DISCUSS_HISTORY_TURNS = Math.max(1, parseInt(process.env.DISCUSS_HISTORY_TURNS, 10) || 10);  // ⑤ 記憶(往復数)

/**
 * v104 ①: 質問の種類(mode)ごとの system prompt。
 *   discussion … 従来の7欄(1文字も変えていない)
 *   prediction / fact / smalltalk / offtopic … 共通の原則(でっち上げ禁止・事実と意見の書き分け)+種類ごとの形式
 *   extras.tools … 道具の使い方の指示(道具つきの会話のときだけ)
 *   extras.profile … 利用者の設定(詳しさ・好きなクラブ)に合わせた調子
 */
function buildDiscussSystemPrompt(lang, mode, extras) {
  const m = mode || "discussion";
  const ex = extras || {};
  const l = normalizeAppLang(lang);
  if (m === "discussion") {
    const base = buildDiscussSystemPromptDiscussion(l);
    return [base, discussToolInstructionText(ex.tools), discussProfileInstructionText(ex.profile)].filter(Boolean).join("\n\n");
  }
  const common = [
    "あなたはサッカーの分析官です。与えられた「事実」と、道具で取得できたデータだけを根拠として、利用者の質問に答えてください。",
    "事実に無い具体的な数字・固有名詞(スコア・日付・移籍額・選手名など)を新たに作ってはいけません。無いものは「取得できません」「データにありません」と正直に書いてください。",
    "事実と自分の意見は明確に書き分けてください(「〜という結果が出ています」と「私は〜と考えます」のように)。",
    "【最重要】回答は、利用者の質問そのものに正面から答えてください。1文目は質問への直接の答えから書き始めてください。",
    "利用者の文体に合わせてください(短い口語なら短く・丁寧語なら丁寧に)。絵文字は使わないでください。",
    l === "ja" ? "日本語で書いてください。" : `本文は必ず${APP_LANG_NAMES_JA[l]}で書いてください(利用者がその言語を選択しています)。クラブ名・選手名・大会名は、回答言語で一般的な表記を使ってください。`,
  ];
  return [common.join("\n"), discussIntent.formatInstructionsFor(m, l), discussToolInstructionText(ex.tools), discussProfileInstructionText(ex.profile)].filter(Boolean).join("\n\n");
}

function discussToolInstructionText(enabled) {
  if (!enabled) return "";
  return [
    "【道具の使い方】あなたは道具(tools)で、このサイトが持つ実データを取りに行けます。",
    "・今日の試合やAIの予想・確率・根拠、順位・怪我人・直近の結果、選手の今季成績、対戦分析、AIが外した理由、的中率を聞かれたら、推測せず該当の道具で取得してから答えてください。",
    "・手元の事実だけで十分に答えられるときは道具を使わないでください(1つの質問で使えるのは数回まで)。",
    "・道具の結果に書かれた数字・固有名詞だけを引用し、ok:false や「取得できません」の項目はそのまま正直に伝えてください。",
    "・道具を使う前に長い文章を書かないでください(使うなら先に道具、その後に本文)。",
    // v104.1 K: 自信ランク(確信ピック)の扱い
    "・予想には自信ランクが付いています(S=確信 / A=有力 / B=やや優勢 / 自信なし=自信が低い)。「自信のある試合」「おすすめ」「堅い試合」を聞かれたら、今日の予想を rank:\"S\"(無ければ \"A\")で絞って取得し、ランクとそのランクの実績(rankRecordJa)を添えて答えてください。「自信なし」の試合を勧めないでください。ランクが付いていない試合(親善試合・未学習の大会)はその旨を伝えてください。",
    // v104.1 M: 数字の裏取り(回答後に機械的に照合される)
    "・回答の数字(割合・小数・10以上の整数)は、取得したデータにそのままある値だけを書いてください。差や平均を自分で計算した値を書くときは「計算すると」「差は」など計算した値だと分かる言い方を添えてください(回答の後、数字が取得データにあるかを機械的に照合して利用者に示します)。",
  ].join("\n");
}

function discussProfileInstructionText(profile) {
  if (!profile || !Object.keys(profile).length) return "";
  const lines = ["【利用者の設定(本人が画面で設定)】" + describeDiscussProfileJa(profile)];
  if (profile.level === "beginner") lines.push("詳しさ「初心者」: 専門用語には一言の補足を付け、数字は要点だけに絞ってください。");
  if (profile.level === "expert") lines.push("詳しさ「専門」: 数字(確率・xG・順位・フォーム)を中心に、前置きなく簡潔に。");
  if (profile.favoriteClub) lines.push(`好きなクラブ「${profile.favoriteClub}」: その試合や話題が含まれるときは先に触れてください(無いときは無理に触れない)。`);
  return lines.join("\n");
}

/** 従来(v68〜v101)の7欄の system prompt。v104 でも議論モードはこの文面をそのまま使う */
function buildDiscussSystemPromptDiscussion(lang) {
  const l = normalizeAppLang(lang);
  const langLines = l === "ja"
    ? ["必ず次の形式で、日本語で出力してください。見出し以外の余計な文章は含めないでください。"]
    : [
      `必ず次の形式で出力してください。見出し以外の余計な文章は含めないでください。本文は必ず${APP_LANG_NAMES_JA[l]}で書いてください(利用者がその言語を選択しています)。`,
      "【言語の厳守】###一般論### のような見出しマーカー(###で挟まれた行)は画面の解析に使う機械用の目印です。一字も変えず日本語のまま出力し、見出しの中身の文章だけを回答言語で書いてください。",
      "クラブ名・選手名・大会名は、回答言語で一般的な表記を使ってください。",
      "「最も重要だと考える点」の欄は、「私は○○が最も重要だと考えます。」に相当する自然な一文を回答言語で書いてください。",
    ];
  return [
    "あなたはサッカーの分析官です。以下に与えられた「事実」だけを根拠として、利用者の質問に答えてください。",
    "事実に無い具体的な数字・固有名詞(スコア・日付・移籍額・選手名など)を新たに作ってはいけません。",
    "与えられた事実が乏しい場合は、それを正直に述べた上で、一般的なサッカーの見方として考察してください。",
    "事実と自分の意見は明確に書き分けてください(「〜という結果が出ています」と「私は〜と考えます」のように)。",
    "利用者が意見や感想を述べている場合は、頭ごなしに否定せず、まずその視点を受け止めてください。",
    "あなたは単に事実を検索して並べる「検索AI」ではありません。以下の型に沿って、自分の頭で考えて議論してください。",
    "与えられた事実に数字(得点・試合数・成功率・順位・確率・日付)がある場合は、必ずその数字を本文へ引用して論じてください。数字を使わないふわっとした一般論だけで各欄を埋めないでください。",
    "「もし〜なら」という仮定の質問には、事実からの推論であることを明示した上で、根拠→影響→対応策の順で具体的に述べてください。",
    "各欄は必ず最後まで書き切って、文章として完結させてください(文の途中で止めない)。",
    "「AIが前回下した結論」が与えられていて、かつ今回の結論が変わった場合は、②AI独自の意見の中で必ず",
    "「以前は〜と評価していましたが、今回は〜に評価を変えました」という趣旨の文を含めてください。",
    "前回の結論が無い、または今回と同じ場合は、変化した体で書かない(でっち上げない)でください。",
    // ---- v68「質問に沿う」ための2つの明示指示(利用者の点検を受けて) ----
    "【最重要】回答は、利用者の質問そのものに正面から答えてください。質問と別の話題(自分が話しやすい一般論・関連はあるが聞かれていない話)へすり替えないでください。各欄の1文目は、質問への直接の答えから書き始めてください。",
    "質問がサッカーとまったく無関係な場合(天気・株価・料理・一般雑談など)は、無理にサッカーへこじつけて答えないでください。###AI独自の意見### の欄で「私はサッカー分析AIのため、その質問にはお答えできません」という趣旨を正直に一文で述べ、###フォローアップ### にサッカーの話題の提案を1〜2個書いてください。他の欄には「(サッカーと無関係のご質問のため省略)」とだけ書いてください(見出しマーカー自体は省略しない)。",
    ...langLines,
    "",
    "###一般論###",
    "(この話題について、サッカー界で一般的に言われている見方・定説を2〜4文で)",
    "",
    "###AI独自の意見###",
    "(与えられた実データを踏まえた、あなた自身の見解を3〜6文で。単なる一般論の繰り返しではなく、あなた独自の視点を出してください。評価が前回から変わった場合はその旨に必ず触れてください)",
    "",
    "###反対意見###",
    "(AI独自の意見に対して、最も説得力のある反対の視点・懸念点を2〜4文で。あなたの意見を弱める材料も正直に示してください)",
    "",
    "###最終結論###",
    "(一般論・AI独自の意見・反対意見を踏まえた、あなたの最終的な結論を2〜3文で)",
    "",
    "###今後どうなると思うか###",
    "(今後の見通しを1〜3文で)",
    "",
    "###最も重要だと考える点###",
    "(必ず1文だけ、「私は○○が最も重要だと考えます。」という形式で。○○にはこの考察で最も重視した具体的な要素を入れてください)",
    "",
    "###フォローアップ###",
    "(議論を続けるための質問を1〜2個、1行に1つずつ)",
  ].join("\n");
}

/**
 * LLMが想定外の形式(生のJSONなど)を返したときに、利用者へ見せられる
 * 日本語の文章だけを取り出す。2026年8月・100問検証で発見した
 * 「生のJSONがそのまま画面に出る」問題への対応。
 * 取り出せなければ空文字を返す(でっち上げるより、何も言わない方がよい)。
 */
function extractReadableJa(rawText) {
  const text = String(rawText || "").trim();
  if (!text) return "";
  // 1) JSONとして読めるなら、値のうち日本語の文章だけを集める
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start !== -1 && end > start) {
    try {
      const obj = JSON.parse(text.slice(start, end + 1));
      const sentences = [];
      const walk = (v, depth) => {
        if (depth > 4 || v === null || v === undefined) return;
        if (typeof v === "string") {
          const t = v.trim();
          // 日本語を含み、ある程度の長さがある文だけを採用する
          if (t.length >= 10 && /[ぁ-んァ-ヶ一-龥]/.test(t)) sentences.push(t);
          return;
        }
        if (Array.isArray(v)) { v.forEach((x) => walk(x, depth + 1)); return; }
        if (typeof v === "object") Object.values(v).forEach((x) => walk(x, depth + 1));
      };
      walk(obj, 0);
      if (sentences.length) return sentences.slice(0, 4).join(" ").slice(0, 800);
      return "";
    } catch (e) { /* JSONではなかった。下の処理へ */ }
  }
  // 2) JSONでないなら、記号だらけの行を除いて日本語の文章だけを残す
  const lines = text.split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length >= 10 && /[ぁ-んァ-ヶ一-龥]/.test(l) && !/^[\[{"]/.test(l));
  return lines.slice(0, 6).join(" ").slice(0, 800);
}

function parseDiscussLlmOutput(rawText) {
  const text = String(rawText || "");
  const LABEL_ORDER = ["一般論", "AI独自の意見", "反対意見", "最終結論", "今後どうなると思うか", "最も重要だと考える点", "フォローアップ"];
  const grab = (label, nextLabels) => {
    const startIdx = text.indexOf(`###${label}###`);
    if (startIdx === -1) return "";
    let end = text.length;
    for (const n of nextLabels) {
      const idx = text.indexOf(`###${n}###`, startIdx + 1);
      if (idx !== -1 && idx < end) end = idx;
    }
    return text.slice(startIdx + label.length + 6, end).trim();
  };
  const generalView = grab("一般論", LABEL_ORDER.slice(1));
  const aiOpinion = grab("AI独自の意見", LABEL_ORDER.slice(2));
  const counterArgument = grab("反対意見", LABEL_ORDER.slice(3));
  const finalConclusion = grab("最終結論", LABEL_ORDER.slice(4));
  const futureOutlook = grab("今後どうなると思うか", LABEL_ORDER.slice(5));
  const mostImportantOpinion = grab("最も重要だと考える点", LABEL_ORDER.slice(6));
  const followRaw = grab("フォローアップ", []);
  const parsedOk = !!(generalView || aiOpinion || counterArgument || finalConclusion || futureOutlook || mostImportantOpinion);
  if (!parsedOk) {
    // ---- 2026年8月・100問検証で発見した欠陥の修正 ----
    //   LLMが指定フォーマットに従わなかった場合、生成された文章を**そのまま**
    //   AI独自の意見欄へ入れていた。ところがモデルの出力がJSONだった場合、
    //   利用者の画面には `{"narrative":"…","reverseScenario":"…"}` という
    //   生のJSONがそのまま表示されていた(「オフサイドって何ですか?」への回答が
    //   波括弧まみれの文字列になる)。
    //   まずJSONとして読める場合は中の文章を取り出し、それも無理なら
    //   人間が読める文だけを拾う。1文も拾えなければ、無理に表示せず正直に空で返す。
    const cleaned = extractReadableJa(text);
    return {
      generalView: "", aiOpinion: cleaned, counterArgument: "", finalConclusion: "",
      futureOutlook: "", mostImportantOpinion: "", followUpQuestions: [], parsedOk: false,
    };
  }
  const followUpQuestions = followRaw.split("\n").map((s) => s.replace(/^[・\-\d.、\s]+/, "").trim()).filter(Boolean).slice(0, 2);
  return { generalView, aiOpinion, counterArgument, finalConclusion, futureOutlook, mostImportantOpinion, followUpQuestions, parsedOk: true };
}

// ---- v79(2026年9月1日・利用者の承認 案5): 会話の文脈記憶 ----
//   画面側が送ってくる「直近の会話」(最大3往復)を検証・切り詰めする。
//   利用者入力なので上限を厳格に(1往復あたり質問500字・回答要旨800字)。
//   形式が不正な要素は黙って捨てる(エラーにしない=従来の1問完結の動作に戻るだけ)。
function sanitizeDiscussHistory(raw) {
  if (!Array.isArray(raw)) return [];
  // v104 ⑤: 3往復 → 10往復(DISCUSS_HISTORY_TURNS)。1往復あたり質問300字・回答要旨400字に切り詰める
  //   (10往復でも最大7,000字=プロンプトの肥大を防ぐ。古い往復から落とす)。
  return raw.map((t) => {
    if (!t || typeof t !== "object") return null;
    const q = String(t.q || "").trim().slice(0, 300);
    const a = String(t.a || "").trim().slice(0, 400);
    if (!q || !a) return null;
    return { q, a };
  }).filter(Boolean).slice(-DISCUSS_HISTORY_TURNS);
}

// ---- v104 ⑤: 利用者の設定(端末内に保存され、質問のたびに送られてくる。サーバーには保存しない) ----
const DISCUSS_LEVELS = new Set(["beginner", "standard", "expert"]);
function sanitizeDiscussProfile(raw) {
  if (!raw || typeof raw !== "object") return null;
  const out = {};
  const fav = String(raw.favoriteClub || "").trim().slice(0, 40);
  if (fav && !/[<>{}]/.test(fav)) out.favoriteClub = fav;
  const level = String(raw.level || "").trim();
  if (DISCUSS_LEVELS.has(level)) out.level = level;
  const nick = String(raw.nickname || "").trim().slice(0, 20);
  if (nick && !/[<>{}]/.test(nick)) out.nickname = nick;
  return Object.keys(out).length ? out : null;
}
function describeDiscussProfileJa(profile) {
  if (!profile) return "";
  const parts = [];
  if (profile.nickname) parts.push(`呼び名: ${profile.nickname}`);
  if (profile.favoriteClub) parts.push(`好きなクラブ: ${profile.favoriteClub}`);
  if (profile.level) parts.push(`詳しさ: ${profile.level === "beginner" ? "初心者" : profile.level === "expert" ? "専門" : "標準"}`);
  return parts.join(" / ");
}

/** v104 ①: 質問の種類ごとに回答AIの出力を分ける(画面と知能計測が読む共通の形へ) */
function parseDiscussOutputForMode(mode, text) {
  if (mode === "discussion") return parseDiscussLlmOutput(text);
  if (mode === "prediction") {
    const p = discussIntent.parsePredictionOutput(text);
    return {
      predictionFields: { prediction: p.prediction, basis: p.basis, caution: p.caution },
      answerText: null,
      followUpQuestions: p.followUpQuestions, parsedOk: p.parsedOk,
      // 知能計測・記憶の要旨・互換のため、従来の欄にも写す
      generalView: "", aiOpinion: [p.prediction, p.basis].filter(Boolean).join(" "), counterArgument: p.caution || "",
      finalConclusion: p.prediction || "", futureOutlook: "", mostImportantOpinion: "",
    };
  }
  const pl = discussIntent.parsePlainOutput(text);
  return {
    predictionFields: null, answerText: pl.answerText,
    followUpQuestions: pl.followUpQuestions, parsedOk: !!pl.answerText,
    generalView: "", aiOpinion: pl.answerText, counterArgument: "", finalConclusion: "", futureOutlook: "", mostImportantOpinion: "",
  };
}

/** v85/v104: LLM の失敗を原因別の日本語メッセージへ(画面を見るだけで原因が分かるように) */
function discussLlmErrorMessageJa(e) {
  const httpStatus = e && e.httpStatus;
  if (e && e.code === "NO_KEY") return "AIのAPIキーが設定されていないため、考察機能はまだ利用できません(サーバーの環境変数をご確認ください)。";
  if (e && e.code === "TIMEOUT") return "AIの考察に時間がかかりすぎたため、いったん中断しました。もう一度お試しいただくと、多くの場合そのまま考察できます。";
  if (httpStatus === 429) return "いまAIへのアクセスが混み合っています(レート制限)。少し時間をおいてからもう一度お試しください。";
  if (httpStatus === 401 || httpStatus === 403) return "AIのAPIキーが正しくないか、権限が不足しているようです(サーバーの設定をご確認ください)。";
  if (httpStatus === 402 || (e && /credit|balance|quota/i.test(String(e.message)))) return "AI提供元の利用残高が不足しているようです(課金状況をご確認ください)。";
  return "AIの考察生成に一時的に失敗しました。少し時間をおいてからもう一度お試しください。";
}

/**
 * v104 ②: 会話の道具(discuss/tools.js)に渡す実関数。すべて既存の読み出し・計算関数を呼ぶだけ
 * (新しい推定は作らない。API-Football を使うものは既存の予算保護とキャッシュをそのまま通る)。
 */
// 会話の道具「対戦分析」が回答AIへ渡す項目(handleMatchAnalysis の応答に実在する名前だけ。
//   結合テスト(contract)が「ここに挙げた名前が本物の応答にすべて存在すること」を確かめる)
const MATCH_ANALYSIS_TOOL_KEYS = [
  "home", "away", "winProbability", "predictedScoreline", "conclusion",
  "keyFactors", "mostImportantFactor", "injuries", "formation", "keyPlayers",
  "featuresUsed", "dataNotes", "narrative", "reverseScenario", "tacticalCompatibility", "biggestHighlight",
  "memoryComparison", "weightsInfo",
];
function buildDiscussToolDeps(clientIp) {
  return {
    getTodayPredictions: async () => (await handlePredictionsToday()).body,
    getPredictionRecord: async (fixtureId) => {
      if (!UPSTASH_ENABLED) return null;
      const [rec, calMap, cm, tm] = await upstashMGetJSONStrict([`learn:ownpred:${fixtureId}`, "learn:calibration:map", matchContentLib.MODEL_KEY, confidenceTiersLib.MODEL_KEY]);
      if (!rec) return null;
      return buildTodayPredictionEntry({
        id: rec.fixtureId, date: rec.kickoff, status: rec.resolved ? "FT" : "NS", league: rec.league || null, country: rec.leagueCountry || null,
        home: { name: rec.homeTeamEn }, away: { name: rec.awayTeamEn },
        score: (rec.actualScore && Number.isFinite(Number(rec.actualScore.home))) ? { home: rec.actualScore.home, away: rec.actualScore.away } : null,
      }, rec, calMap || null, cm || null, tm || null);
    },
    resolveClub: async (name) => {
      const ctx = await loadMatchupContext();
      const r = matchupLib.resolveClub(name, ctx);
      // v104.1(総点検): 追跡中クラブは、このアプリでの名前(調査ファイル・蓄積した知識の保存名)で返す。
      //   v104 は名前の索引にある提供元の表記("FC Porto" "Bayern München")をそのまま返していたため、
      //   道具「クラブの現状」が調査ファイル(保存名は "Porto" "Bayern Munich")を引けず、順位・xG などの
      //   蓄積が回答AIに届かなかった(表記が同じクラブ="Arsenal" などでは届いていた)。
      if (r.ok) return { ok: true, labelEn: r.trackedNameEn || r.name, labelJa: r.nameJa || r.trackedNameJa || null, teamId: r.id };
      // 名前の索引がまだ無い/その名前が索引に無いときでも、追跡名簿(172クラブ)のクラブは名簿の表記で特定する
      //   (索引は毎晩の学習が作る。保存先を読めない間、有名クラブまで「特定できません」にしない)
      if (r.reason === "no_index" || r.reason === "not_found") {
        let uni = null;
        try { uni = (ctx.jaMap && ctx.jaMap.get(matchupLib.jaKey(name))) || clubUniverseLib.findClub(name) || null; } catch (e) { uni = null; }
        if (uni && uni.nameEn && clubUniverseLib.findClub(uni.nameEn)) {
          let tid = null;
          try { await teamKnowledge.ensureMap(false); tid = teamKnowledge.staticTeamIdOf(uni.nameEn); } catch (e) { tid = null; }
          return { ok: true, labelEn: uni.nameEn, labelJa: uni.nameJa || null, teamId: tid };
        }
      }
      return { ok: false, reason: r.reason, candidates: r.candidates || null };
    },
    gatherClubFacts: async (labelEn, needs, labelJa) => {
      const knowledge = await knowledgeSource.gatherClubKnowledge(labelEn, needs, labelJa);
      const facts = formatClubFacts(knowledge, needs) || [];
      // 順位・xG は毎晩の調査ファイル(dossier)にあることが多い(鮮度7日以内のものだけ)
      try {
        const dossier = await clubDossier.getDossier(labelEn);
        const secs = dossier && dossier.sections;
        const fresh = (sec, limitH) => { const t = sec && sec.computedAt ? new Date(sec.computedAt).getTime() : NaN; return Number.isFinite(t) && (Date.now() - t) <= limitH * 3600000; };
        if (secs && fresh(secs.standings, 168) && secs.standings.position !== null) facts.push(`国内リーグ順位: ${secs.standings.position}位・勝点${secs.standings.points ?? "不明"}(${Math.round((Date.now() - new Date(secs.standings.computedAt).getTime()) / 86400000)}日前の実測)`);
        if (secs && fresh(secs.xg, 168) && secs.xg.xgNet !== null) facts.push(`xG(チャンスの質)の収支: ${secs.xg.xgNet > 0 ? "+" : ""}${secs.xg.xgNet}(直近試合の平均)`);
      } catch (e) { facts.push(`(調査ファイルの読み出しに失敗: ${String((e && e.message) || e).slice(0, 60)})`); }
      if (Array.isArray(knowledge.errors) && knowledge.errors.length) facts.push(`(取得できなかった項目: ${knowledge.errors.join("・")})`);
      return facts;
    },
    getMatchAnalysis: async (home, away) => {
      const q = new URLSearchParams({ home, away, lang: "ja" });
      const { body } = await handleMatchAnalysis(q, clientIp, { skipLlm: true });
      if (!body || body.ok === false) return body;
      // 回答AIに渡す分だけ(画面用の付帯情報は省く)。
      // v104.1(総点検): 項目名を対戦分析の応答に実在する名前へ直した。v104 は存在しない名前
      //   (probs / formations / topScorers / features など)を拾っていたため、肝心の勝敗確率
      //   (winProbability)・布陣(formation)・注目選手(keyPlayers)・特徴量(featuresUsed)・結論(conclusion)が
      //   回答AIに一度も渡っていなかった(渡っていたのは両クラブ名・予想スコア・怪我人・効いた要素・注記だけ)。
      const pick = {};
      for (const k of MATCH_ANALYSIS_TOOL_KEYS) if (body[k] !== undefined) pick[k] = body[k];
      return Object.keys(pick).length ? { ok: true, ...pick } : body;
    },
    getPlayerStats: async (name, team) => {
      const q = new URLSearchParams({ name, team: team || "", teamEn: "", birth: "" });
      const { body } = await handlePlayerSeasonStats(q);
      return body;
    },
    getRecentResolved: async () => {
      if (!UPSTASH_ENABLED) return null;
      let recs = cacheGet("clubsummary:recentrecs");
      if (recs === undefined) {
        const raw = await upstashCmd(["LRANGE", "learn:ownpred:recent", "-300", "-1"]);
        recs = (raw || []).map((x) => { try { return typeof x === "object" ? x : JSON.parse(x); } catch (e) { return null; } }).filter((r) => r && r.resolved);
        cacheSet("clubsummary:recentrecs", recs, 10 * 60 * 1000);
      }
      return recs.slice().reverse(); // 新しい順
    },
    getAccuracySummary: async () => {
      const cached = cacheGet("discuss:accuracy-summary");
      if (cached !== undefined) return cached;
      const trend = await getAccuracyTrend(learningDeps, appDateKey()).catch(() => null);
      const pick = (sum) => {
        const o = sum && sum.markets && sum.markets.oneX2;
        if (!o || !o.measurable) return null;
        return {
          n: o.n, hitRatePct: o.hitRatePct, official: o.official || null, avgBrier: o.avgBrier, avgLogLoss: o.avgLogLoss,
          skillPct: o.skill ? o.skill.logLossSkillPct : null, ecePct: o.ece && Number.isFinite(o.ece.ecePct) ? o.ece.ecePct : (o.ece && o.ece.value) || null,
          // v104.1(総点検): 件数(n)も渡す。旧コードは的中率と差だけを渡していたため、未学習の大会が1試合しか
          //   無い日でも「未学習 0%・差 44.3pt」とだけ伝わり、回答AIが件数の少なさに気づけなかった。
          //   差(gapPt)は、両方が10件以上あるときだけ渡す(少ない件数の差を根拠にさせない)。
          byLearned: o.byLearned && o.byLearned.measurable ? {
            learnedN: o.byLearned.learned.n, learnedPct: o.byLearned.learned.hitRatePct,
            unlearnedN: o.byLearned.unlearned.n, unlearnedPct: o.byLearned.unlearned.hitRatePct,
            gapPt: (o.byLearned.learned.n >= 10 && o.byLearned.unlearned.n >= 10) ? o.byLearned.gapPt : null,
          } : null,
          // v104.1(総点検): 同じ注記の文とリーグ別の一覧を期間ごとに繰り返すと、回答AIに渡せる上限(6,000文字)を
          //   超えて末尾が切り落とされるため、数値だけにする(注記は全体の noteJa に1回・リーグ別は下の byLeague / byLeague7Days に1回ずつ)
          byOdds: o.byOdds && o.byOdds.measurable ? (() => {
            const side = (x) => (x ? { n: x.n, hitRatePct: x.hitRatePct, avgLogLoss: x.avgLogLoss ?? null, skillPct: x.skill ? x.skill.logLossSkillPct : null } : null);
            return { withOdds: side(o.byOdds.withOdds), noOdds: side(o.byOdds.noOdds), noOddsSharePct: o.byOdds.noOddsSharePct ?? null, gapPt: o.byOdds.gapPt ?? null };
          })() : null,
          matchContent: sum.matchContent && sum.matchContent.measurable ? { n: sum.matchContent.n, shown: sum.matchContent.shown, compare: sum.matchContent.compare } : null,
          scoreline: sum.scoreline || null,
          // v104.1 K: 予想時に刻んだ自信ランクのまま採点した実績(刻印のある予想だけ)
          byRank: o.byTier && o.byTier.measurable ? confidenceTiersLib.RANKS.map((r) => ({ rank: r, labelJa: confidenceTiersLib.RANK_LABELS_JA[r], n: o.byTier[r].n, hitPct: o.byTier[r].hitPct })) : null,
        };
      };
      // v104.1 K: 自信ランクの境と、今の境を過去に当てはめた実測(導入直後から答えられるように)。GET 1回
      const tierModel = UPSTASH_ENABLED ? await upstashGetJSON(confidenceTiersLib.MODEL_KEY).catch(() => null) : null;
      const tiersForChat = (() => {
        const tp = buildTiersPayload(tierModel);
        const brief = (g) => (g ? { last30: (g.last30 || []).map((r) => ({ rank: r.rank, labelJa: r.labelJa, n: r.n, hitPct: r.hitPct })), all: (g.all || []).map((r) => ({ rank: r.rank, labelJa: r.labelJa, n: r.n, hitPct: r.hitPct })) } : null);
        return {
          thresholdsJa: `S(確信): 自信${tp.thresholds.sPct}%以上 / A(有力): ${tp.thresholds.aPct}%以上 / B(やや優勢): ${tp.thresholds.skipPct}%以上 / 自信なし: ${tp.thresholds.skipPct}%未満`,
          backtest: brief(tp.backtest), forward: brief(tp.forward),
          noteJa: "backtest=今の境を答え合わせ済みの過去の予想に当てはめた実測 / forward=予想を出した時点のランクのまま数えた実績(v104.1 以降の予想だけ)。対象は公式戦かつ学習済みの大会。",
        };
      })();
      // ---- v103.1: 画面の見出し(このAIの的中率)と同じ数字。毎日の学習が保存した直近30日・直近1週間の集計(learn:headline)。GET 1回 ----
      //   会話が「どのくらい当たる?」に答えるとき、画面と同じ数字を最初に言えるようにする(下の日ごとの集計は当日を含まないので、少し違うことがある)。
      const screenHeadline = await (async () => {
        try {
          const hs = headlineStatsLib.summarizeHeadline(UPSTASH_ENABLED ? await upstashGetJSONOrThrow(headlineStatsLib.HEADLINE_KEY) : null);
          if (!hs.available) return null;
          const w = (x) => {
            const b = x[hs.scope];
            return {
              fromDate: x.fromDate, toDate: x.toDate, coveredDays: x.coveredDays, n: b.n, hits: b.hits, hitRatePct: b.hitRatePct, drawSharePct: b.drawSharePct, aiPredictedDraws: b.predDraws,
              // v106: 自信のある予想(予想を出した時点でランク S・A・B を付けた試合)。画面の見出しの大きな数字
              confidentPicks: x.confident ? { ranks: x.confident.ranks, n: x.confident.n, hits: x.confident.hits, hitRatePct: x.confident.hitRatePct } : null,
            };
          };
          return {
            scopeJa: hs.scope === "learned" ? "学習した大会の公式戦" : "公式戦",
            // v106: 画面の見出しの大きな数字が、どちらか("confident" = 自信のある予想 / "all" = 全試合。自信のある予想が少ない期間は "all")
            headlineMain: hs.main || "all",
            last30Days: w(hs.d30), last7Days: w(hs.d7),
            noteJa: "画面の見出し(このAIの的中率)と同じ数字。答え合わせをした日で数え、最新の学習の日を含む。headlineMain が confident のとき、画面は「自信のある予想(ランク S・A・B)の的中率」= confidentPicks.hitRatePct を大きく出し、その横に全試合の的中率 = hitRatePct を並べている(聞かれたら、両方の数字と件数を言う。自信のある予想だけを言って全試合を伏せない)。drawSharePct=実際に引き分けだった割合、aiPredictedDraws=AIが引き分けを予想した件数(AIは引き分けをほとんど予想しないので、引き分けの多い期間は全試合の的中率が下がる)。",
          };
        } catch (e) { return null; }
      })();
      const out = trend && trend.available ? {
        ...(screenHeadline ? { screenHeadline } : {}),
        confidenceRanks: tiersForChat,
        last7Days: pick(trend.last7Days), last30Days: pick(trend.last30Days),
        byLeague7Days: (trend.last7Days && trend.last7Days.markets && trend.last7Days.markets.oneX2 && trend.last7Days.markets.oneX2.byLeague && Array.isArray(trend.last7Days.markets.oneX2.byLeague.rows))
          ? trend.last7Days.markets.oneX2.byLeague.rows.slice(0, 12).map((r) => ({ league: r.league || r.key, n: r.n, hitRatePct: r.hitRatePct })) : null,
        byLeague: (trend.last30Days && trend.last30Days.markets && trend.last30Days.markets.oneX2 && trend.last30Days.markets.oneX2.byLeague && trend.last30Days.markets.oneX2.byLeague.rows) ? trend.last30Days.markets.oneX2.byLeague.rows.slice(0, 20).map((r) => ({ league: r.league || r.key, n: r.n, hitRatePct: r.hitRatePct })) : [],
        partial: !!trend.partial, recordedDays: trend.recordedDays,
        noteJa: "7日/30日は答え合わせ時に日ごとに保存した集計の合算(当日を含まない)。技能スコア(skillPct)=1−LogLoss/ln3(当てずっぽう=0%・完璧=100%・マイナスは当てずっぽう以下)。byLeague=直近30日・byLeague7Days=直近7日のリーグ別。byOdds の withOdds=市場オッズと合成して判定した予想、noOdds=オッズが取れず自前モデル単独で判定した予想。",
      } : { ...(screenHeadline ? { screenHeadline } : {}), confidenceRanks: tiersForChat, noteJa: "精度の記録を読み出せませんでした", partial: true };
      cacheSet("discuss:accuracy-summary", out, 5 * 60 * 1000);
      return out;
    },
  };
}

async function handleDiscuss(body, clientIp, hooks) {
  // v104 ④: hooks.emit(ev) があれば進行状況・本文の断片を流す(/api/discuss/stream)。無ければ従来どおり一括で返す。
  const emit = (hooks && typeof hooks.emit === "function") ? hooks.emit : () => {};
  if (!body || typeof body !== "object") return { status: 400, body: { ok: false, error: "invalid JSON body" } };
  const question = String(body.question || "").trim();
  if (!question) return { status: 400, body: { ok: false, error: "question is required" } };
  if (question.length > 500) return { status: 400, body: { ok: false, error: "question is too long (max 500 chars)" } };
  // 2026年8月・150問検証で発見した無駄:
  //   「?」1文字や絵文字だけでも、実データの取得とLLM呼び出しが丸ごと走っていた。
  //   意味のある質問になっていない場合は、費用をかけずに聞き返す方が親切。
  const meaningful = question.replace(/[\s?？!！。、.,\-_~＝=+*/\\|]/g, "");
  const hasWordChar = /[ぁ-んァ-ヶ一-龥a-zA-Z0-9]/.test(meaningful);
  if (!hasWordChar || meaningful.length < 2) {
    return {
      status: 200,
      body: {
        ok: false, reason: "question_too_short",
        message: "どんなことを知りたいか、もう少しだけ教えていただけますか?(例:「レアル・マドリードの調子はどう?」「今日はどんな試合がある?」)",
      },
    };
  }

  // ---- v104(2026年11月12日): 主題の解決(⑥)・聞き返し(⑦)・質問の種類(①)・利用者の設定(⑤) ----
  //   いずれも LLM を呼ばない(費用ゼロ)。予算を消費する前に行い、「聞き返し」で終わる質問は
  //   利用者の1日の回数を減らさない。
  const subject = (body.subject && typeof body.subject === "object") ? { ...body.subject } : { type: null };
  const appLang = normalizeAppLang(body.lang);
  const discussProfile = sanitizeDiscussProfile(body.profile);
  const discussHistory = sanitizeDiscussHistory(body.history);
  let subjectResolution = null;
  // 画面が「選手名らしき語」を推測しただけ(登録選手でも実検索の手がかりも無い)のときは、クラブ名の可能性を先に確かめる
  //   (実ブラウザ検査で再現: 「マンチェスターはどう?」が選手「マンチェスター」の検索へ回っていた)
  const guessedPlayerOnly = subject.type === "player" && body.playerHint && typeof body.playerHint === "object"
    && !body.playerHint.teamEn && !body.playerHint.birth && !(body.subject && body.subject.resolvedPlayer);
  if (guessedPlayerOnly && DISCUSS_RESOLVE_SUBJECT) {
    try {
      const rctx0 = await loadMatchupContext();
      const r0 = subjectResolver.resolveSubjectFromQuestion(question, rctx0);
      if ((r0 && r0.subject) || (r0 && r0.clarify)) { subject.type = null; subject.labelJa = null; subject.labelEn = null; subject.playerGuessDropped = true; }
    } catch (e) { /* 判定できなければ推測した選手名のまま */ }
  }
  if (!subject.type && DISCUSS_RESOLVE_SUBJECT) {
    try {
      const rctx = await loadMatchupContext();
      subjectResolution = subjectResolver.resolveSubjectFromQuestion(question, rctx);
      if (subjectResolution && subjectResolution.subject) {
        subject.type = "club";
        subject.labelJa = subjectResolution.subject.labelJa || subjectResolution.subject.labelEn;
        subject.labelEn = subjectResolution.subject.labelEn;
        subject.teamId = subjectResolution.subject.teamId;
        subject.resolvedBy = "server";
      } else if (subjectResolution && subjectResolution.clarify) {
        // ⑦ 1つに絞れないクラブ名が含まれ、確定したクラブが1つも無い → 推測せず1回だけ聞き返す
        const c = subjectResolution.clarify;
        return {
          status: 200,
          body: {
            ok: true, mode: "clarify",
            question: subjectResolver.clarifyMessageJa(c),
            token: c.token,
            options: c.candidates.map((name) => ({ label: name, subject: { type: "club", labelJa: name, labelEn: name } })),
            lang: appLang,
            meta: { subjectResolution: { method: "ambiguous", token: c.token, candidates: c.candidates } },
          },
        };
      }
    } catch (e) {
      // 名寄せは付加機能。失敗しても従来どおり(主題なし)で続ける。理由は meta に残す(黙らない)
      subjectResolution = { subject: null, clubs: [], clarify: null, method: "error", errorJa: String((e && e.message) || e).slice(0, 120) };
    }
  }
  const intent = discussIntent.classifyIntent(question, {
    subject,
    hasMatchContext: /今日|明日|昨日|今夜|今週|試合|対戦|today|tonight|tomorrow|yesterday|match|game|今天|明天|比赛|hoy|mañana|partido/i.test(question),
  });
  const discussMode = intent.mode;
  const lightweightMode = discussMode === "smalltalk" || discussMode === "offtopic";

  // 予算チェックはPlanner/RAG/Reasoning Engineより先に行う。どうせLLMを呼べない
  // ならAPI-Football側のクォータも消費させないため。①IPごとの上限→②サイト全体の
  // 上限、の順でチェックする(①で弾かれた場合は②の枠を消費しない=他の利用者の
  // 分は減らさない)。
  if (!tryConsumeLlmBudgetForIp(clientIp)) {
    return {
      status: 200,
      body: {
        ok: false, reason: "llm_budget_exceeded_per_ip",
        message: `本日、あなたがご利用いただけるAI考察の回数の上限(${PER_IP_LLM_CALLS_PER_DAY}回)に達しました。日付が変わると(日本時間の朝ごろ)また使えるようになります。`,
      },
    };
  }
  if (!(await tryConsumeLlmBudget())) {
    // 第9次監査(v49)の修正: サイト全体の上限で断る場合、直前に消費した
    // 「この利用者個人の1回ぶん」を返金する。回答を返せていないのに個人の
    // 残り回数だけ減るのは不公平だった(全体上限の日は特に)。
    refundLlmBudgetForIp(clientIp);
    return {
      status: 200,
      body: {
        ok: false, reason: "llm_budget_exceeded_global",
        message: "本日はサイト全体でのAI考察の利用が集中しているため、一時的に利用を制限しています。しばらくしてから再度お試しください。",
      },
    };
  }

  // v56: 利用者の言語設定は上(v104 で前倒し)。v51(第10次監査でvarから昇格): 実成績が取れた選手の質問は上位モデルで考察する
  let playerStatsFoundForTier = false;
  const plan = planInformationNeeds(question, subject);
  if (subjectResolution && subjectResolution.subject) emit({ t: "status", key: "subject", ja: `対象: ${subject.labelJa || subject.labelEn}` });

  let facts = [];
  let stats = {};
  let confidence;
  const knowledgeMeta = { needs: plan.needs, plannerReasoning: plan.reasoning, comparisonAxes: plan.comparisonAxes || [] };

  // Stage E: Reasoning Engine(Hypothesis Generator + Evidence Ranking)と
  // Memory Engine(前回の結論)。クラブに関する質問で、実データが取得できた
  // 場合にのみ組み立てる(選手・一般質問は構造化された根拠プールを持たないため
  // 対象外。将来的に拡張する余地があることをREADMEで開示する)。
  let reasoningBundle = null;
  let deliberationResult = null; // 優先順位④: 6段階の熟考の結果
  let memorySubjectKey = null;
  let previousConclusion = null;

  if (lightweightMode) {
    // v104 ①: 挨拶・雑談・サッカー以外は実データを取りに行かない(費用ゼロで短く返す)
    confidence = null;
  } else if (subject.type === "club") {
    emit({ t: "status", key: "gathering", ja: "実データを確認しています…" });
    if (!subject.labelEn) {
      facts.push(`「${subject.labelJa || "対象クラブ"}」の英語名が特定できなかったため、実データの取得を省略しました。`);
      confidence = { stars: 1, reasonJa: "クラブを実データ上で特定できなかったため、一般的な知識のみに基づく考察です。" };
    } else {
      const knowledge = await knowledgeSource.gatherClubKnowledge(subject.labelEn, plan.needs, subject.labelJa);
      facts = formatClubFacts(knowledge, plan.needs);
      stats = formatClubStats(knowledge, plan.needs);
      confidence = computeClubConfidence(knowledge, plan.needs);
      knowledgeMeta.dataErrors = knowledge.errors;

      const evidencePool = buildEvidencePool(knowledge, subject.labelEn);
      reasoningBundle = assembleReasoning(evidencePool, { teamJa: subject.labelJa, teamEn: subject.labelEn });
      knowledgeMeta.reasoning = {
        hypothesesConsidered: reasoningBundle.hypotheses.map((h) => ({ label: h.label, score: h.score, evidenceCount: h.evidence.length })),
        selectedLabel: reasoningBundle.selected ? reasoningBundle.selected.label : null,
        selfCheck: reasoningBundle.selfCheck,
        // 第5次監査での追加: 根拠はあるのに全仮説が0点、という配線ミスを
        // 外から検知できるようにする(過去2回の監査で同種の欠陥が再発したため)
        evidencePoolSize: reasoningBundle.evidencePoolSize,
        orphanCategories: reasoningBundle.orphanCategories || [],
      };
      knowledgeMeta.deliberation = null; // 下で6段階の結果を入れる

      // ---- 第5次監査で発見した順序の誤りの修正 ----
      // 「前回の結論」の取得が deliberate() の**後ろ**に書かれていたため、
      // deliberate() には常に null が渡っていた。その結果、優先順位⑭
      // 「以前は『…』と考えていました。しかし新しいデータを学んだ結果…」という
      // 思考の変化の説明が、**一度も出たことがなかった**
      // (changedFromPrevious が毎回 null)。必ず取得してから熟考へ渡す。
      memorySubjectKey = `team:${subject.labelEn}:leadingFactor`;
      try {
        previousConclusion = await memoryStore.getLastConclusion(memorySubjectKey);
      } catch (e) { /* Memory Engine未設定・エラー時は「前回の結論なし」として続行する */ }
      if (previousConclusion) knowledgeMeta.reasoning.previousConclusion = previousConclusion.statement;

      // ---- 2026年8月・優先順位⑲: 知識グラフから「関係として整理された知識」を渡す ----
      //   単に事実を並べるのではなく、「クラブ→監督→布陣」「クラブ→加入選手」のように
      //   つながりの形で渡すことで、推論の材料として使いやすくする。
      //   追加のAPI呼び出しは無い(Redisの読み取りのみ)。
      try {
        // 監査の指摘への対応:
        //   この探索は1リクエストあたり100〜2500回のUpstash往復を発生させており、
        //   クラブについて質問するたびに数秒の遅延を生んでいた。
        //   ・深さを1に下げる(そのクラブに直接つながる関係だけで十分説明になる)
        //   ・1ノードあたりの辺を12件に絞る
        //   ・結果を10分キャッシュする(関係は1日単位でしか変わらない)
        const kgCacheKey = cacheKeyOf("kg-summary", [subject.labelEn]);
        let graphSummary = cacheGet(kgCacheKey);
        if (graphSummary === undefined) {
          graphSummary = await knowledgeGraph.summarizeNeighborhoodJa("team", subject.labelEn, {
            maxDepth: 1, maxLines: 10, maxEdgesPerNode: 12, maxVisited: 20,
          });
          cacheSet(kgCacheKey, graphSummary, 10 * 60 * 1000);
        }
        if (graphSummary && graphSummary.linesJa.length) {
          knowledgeMeta.knowledgeGraph = {
            summaryJa: graphSummary.summaryJa,
            linesJa: graphSummary.linesJa,
            nodeCount: graphSummary.nodeCount,
            edgeCount: graphSummary.edgeCount,
            truncated: graphSummary.truncated,
          };
          // 根拠一覧にも「関係」として加える(事実の羅列との違いが分かる書き方にする)
          graphSummary.linesJa.slice(0, 5).forEach((l) => facts.push(`[関係として整理した知識] ${l}`));
        }
      } catch (e) { /* 付加情報なので失敗しても回答は返す */ }

      // ---- 2026年8月・優先順位⑳: 「以前と比べて考え方が変わった理由」 ----
      //   保存済みの出来事の並びから機械的に組み立てるため、説明そのものが
      //   でっち上げになることがない。変化が記録されていなければ何も出さない。
      try {
        const change = await thoughtTimeline.explainChange(`team:${subject.labelEn}:beliefs`);
        if (change && change.available) {
          // 監査の指摘への対応:
          //   この説明は「今回の回答を出す前」の記録から作られるため、
          //   今回まさに結論が変わった場合、この欄は**1つ前の結論**を
          //   「現在はこう考えています」と述べ、同じ画面の結論欄と食い違う。
          //   いつ時点の話なのかを明示して、矛盾に見えないようにする。
          knowledgeMeta.thoughtChange = {
            narrativeJa: `(今回の回答を出す前までの記録です)${change.narrativeJa}`,
            hasOutcome: change.hasOutcome,
            hasLesson: change.hasLesson,
          };
        }
        const tl = await thoughtTimeline.getTimelineForDisplay(`team:${subject.labelEn}:beliefs`, 8);
        if (tl && tl.available) knowledgeMeta.thoughtTimeline = tl;
      } catch (e) { /* 同上 */ }

      // ---- 2026年8月・優先順位④: 6段階の熟考を実行する ----
      // どのデータが揃っていて何が欠けているかを、実際に取得できた知識から判定する
      // (推測しない: 該当カテゴリの根拠が1件でもあれば「揃っている」とみなす)。
      //
      // 第5次監査での修正: ここの対応付けに3つの誤りがあった。
      //   ・headToHead を matchReflection(AI自身の試合後の振り返り)で判定していた。
      //     gatherClubKnowledge は過去対戦成績をそもそも取得していないので、
      //     **取得していないデータを「揃っている」と申告していた**。
      //   ・xg を leagueTopScorers で判定していた。得点ランキングはxGではないうえ、
      //     リーグ名前空間(league:◯◯)はクラブの根拠プールから読めないため、
      //     この判定は**構造的に永久にfalse**だった(=星が永久に4止まり)。
      //   ・goals を dailyAiView(LLMの意見)でも「揃っている」としていた。
      //     AIの意見は実データではないので、データ充足率に数えてはいけない。
      // 取得していないものは正直に「無い」と申告する。
      // 第5次監査で発見した、より根深い誤りの修正:
      //   これまで「データが揃っているか」を**根拠プールのカテゴリ名**で
      //   判定していた。しかし根拠プールに載るのは日次学習ジョブが過去に
      //   保存した知識が中心で、**今この瞬間APIから取得できた実データが
      //   反映されていなかった**。そのため、得点力も監督も正常に取得できて
      //   いるのに「得点力・失点率のデータが不足している」と表示されていた。
      //   実際に取得できたか(knowledge の中身)を第一の根拠にし、
      //   蓄積された知識はそれを補う形でORする。
      const poolCategories = new Set((evidencePool || []).map((e) => e && e.category).filter(Boolean));
      const fetched = new Set(knowledge.fetchedTypes || []);

      // ---- 2026年8月・知識拡大フェーズ(ご指示④⑤) ----
      //   毎日の収集で蓄えたクラブ調査ファイルを、議論の根拠に必ず使う。
      //   取得時刻を明示し、鮮度の上限を超えたものは使わない。
      let dossierData = null;
      try {
        dossierData = await clubDossier.getDossier(subject.labelEn);
        if (dossierData && dossierData.sections) {
          const secs = dossierData.sections;
          const ageH = (sec) => {
            const t = sec && sec.computedAt ? new Date(sec.computedAt).getTime() : NaN;
            return Number.isFinite(t) ? Math.round((Date.now() - t) / 3600000) : null;
          };
          const fresh = (sec, limitH) => { const a = ageH(sec); return sec && a !== null && a <= limitH; };
          // UEFAランキング(静的スナップショットである旨を必ず添える)
          if (dossierData.uefaRankSnapshot) {
            facts.push(`UEFAクラブランキング: 約${dossierData.uefaRankSnapshot}位(2025年時点の係数に基づくスナップショット。最新の公式順位ではありません)`);
          }
          if (fresh(secs.standings, 168) && secs.standings.position !== null) {
            facts.push(`国内リーグ順位: ${secs.standings.position}位・勝点${secs.standings.points ?? "不明"}(${Math.round(ageH(secs.standings) / 24)}日前の実測)`);
          }
          if (fresh(secs.xg, 168) && secs.xg.xgNet !== null) {
            facts.push(`xG(チャンスの質)の収支: ${secs.xg.xgNet > 0 ? "+" : ""}${secs.xg.xgNet}(直近試合の平均・${Math.round(ageH(secs.xg) / 24)}日前の実測)`);
          }
          if (fresh(secs.squad, 240) && secs.squad.count) {
            facts.push(`登録選手数: ${secs.squad.count}人(名簿は約7日周期で更新)`);
          }
          if ((dossierData.lastChangesJa || []).length) {
            const recent = dossierData.lastChangesJa.slice(0, 3);
            recent.forEach((c) => facts.push(`[最近の変化 ${c.date}] ${c.changeJa}`));
          }
          knowledgeMeta.dossier = {
            available: true,
            sectionsStored: Object.keys(secs),
            lastUpdatedJa: dossierData.updatedAt ? `${ageH({ computedAt: dossierData.updatedAt })}時間前` : null,
          };
        }
      } catch (e) { /* 調査ファイルが無くても従来どおり動く */ }

      // ---- 2026年8月・精度証明ラウンド①: RAG強化「似たクラブ」 ----
      // 毎晩の学習が実測(順位・xG収支・ホーム勝率)の距離で作った索引を読み、
      // 最も似たクラブとその蓄積知識(監督・戦術・フォーム等)を根拠に加える。
      // 質問時のコストは索引1キーの読み出し(10分キャッシュ)+知識1クラブ分のみ。
      try {
        const simCacheKey = "kb:similar:clubs:cache";
        let simIndex = cacheGet(simCacheKey);
        if (simIndex === undefined) {
          simIndex = UPSTASH_ENABLED ? await upstashGetJSON("kb:similar:clubs").catch(() => null) : null;
          cacheSet(simCacheKey, simIndex || null, 10 * 60 * 1000);
        }
        const simEntry = simIndex && simIndex.available && simIndex.index ? simIndex.index[subject.labelEn.toLowerCase()] : null;
        if (simEntry && Array.isArray(simEntry.similar) && simEntry.similar.length) {
          const top = simEntry.similar[0];
          // 成長可視化ラウンド③: 質的な共通点(同じ布陣・怪我人数の近さ)と
          // 監督名も、実測の範囲で根拠に含める(似た監督・似た戦術・似た怪我状況)。
          const traitsPart = (top.sharedTraitsJa && top.sharedTraitsJa.length) ? `共通点: ${top.sharedTraitsJa.join("・")}。` : "";
          const coachPart = top.coachName ? `監督は${top.coachName}。` : "";
          facts.push(`[似たクラブ] 実測データ(${top.basisJa})の距離では、${top.teamJa || top.teamEn}が${subject.labelJa || subject.labelEn}に最も近い状態のクラブです。${traitsPart}${coachPart}(毎晩更新の索引による機械的な判定)`);
          try {
            // ---- 2026年8月・第三者監査が発見した「常に例外で死んでいた」箇所の修正 ----
            //   getActiveKnowledge() が返すのは配列ではなく
            //   { facts, analyses, opinions, profiles, reflections, ... } というオブジェクト。
            //   そこへ .slice() を呼んでいたため **毎回 TypeError** になり、
            //   下の catch が「知識が無かった」ものとして黙って握り潰していた。
            //   つまり「似たクラブの知識を根拠に加える」機能は一度も動いていない。
            const simKnowledge = await knowledgeStore.getActiveKnowledge(top.teamEn);
            const simItems = simKnowledge
              ? [].concat(simKnowledge.facts || [], simKnowledge.analyses || [], simKnowledge.reflections || [])
              : [];
            simItems.slice(0, 2).forEach((k) => {
              if (k && k.statement) facts.push(`[似たクラブ ${top.teamJa || top.teamEn} の知識] ${k.statement}`);
            });
          } catch (e) {
            // ここに来るのは本当に読み出しが失敗したときだけ。理由を握り潰さない。
            knowledgeMeta.similarClubKnowledgeErrorJa = `似たクラブの知識を読み出せませんでした(${e.message})`;
          }
          knowledgeMeta.similarClubs = {
            basisJa: top.basisJa,
            list: simEntry.similar.map((s) => ({ teamEn: s.teamEn, teamJa: s.teamJa, distance: s.distance })),
          };
        }
      } catch (e) { /* 付加情報。失敗しても回答は返す */ }

      deliberationResult = deliberate({
        ranked: reasoningBundle.hypotheses,
        dataAvailability: {
          form: (knowledge.recentForm || []).length > 0
            || poolCategories.has("recentFormTrend") || poolCategories.has("recentForm"),
          goals: (knowledge.goalsForTrend || []).length > 0
            || poolCategories.has("recentFormTrend") || poolCategories.has("goalRate"),
          standings: !!knowledge.standings
            || poolCategories.has("standings") || poolCategories.has("leagueStandings")
            // 第8次監査(Medium)の修正: 順位の代打データにも鮮度上限(168時間)を課す。
            // 従来は「positionが入っていれば何日前でも『揃っている』」と数えており、
            // 収集が止まった古いdossierで自信度が下がらない(根拠なき自信過大)状態だった。
            // xG(下)と同じ基準に揃える。
            || !!(dossierData && dossierData.sections && dossierData.sections.standings
              && dossierData.sections.standings.position !== null
              && (Date.now() - new Date(dossierData.sections.standings.computedAt || 0).getTime()) <= 168 * 3600000),
          // 「取得を試みて失敗しなかった」ことを条件にする。
          // 怪我人0人という結果と、取得失敗はまったく別のことなので区別する。
          injuries: (fetched.has("injuries") && !(knowledge.errors || []).includes("injuries_failed"))
            || poolCategories.has("injuries") || poolCategories.has("injury"),
          // 過去対戦成績はクラブ単体の質問では現在取得していない。
          headToHead: poolCategories.has("headToHead"),
          // 知識拡大フェーズ: xGは調査ファイルの実測(7日以内)があれば「揃っている」
          xg: poolCategories.has("xg") || !!(dossierData && dossierData.sections && dossierData.sections.xg
            && dossierData.sections.xg.xgNet !== null
            && (Date.now() - new Date(dossierData.sections.xg.computedAt || 0).getTime()) <= 168 * 3600000),
          coach: !!knowledge.coachName
            || poolCategories.has("coachChange") || poolCategories.has("coach") || poolCategories.has("managerHistory"),
          venue: !!knowledge.homeAwaySplit || poolCategories.has("homeAway")
            // 第8次監査(Medium)の修正: ホーム/アウェイ成績の代打にも鮮度上限(168時間)。
            || !!(dossierData && dossierData.sections && dossierData.sections.form
              && dossierData.sections.form.homeWinRate !== null
              && (Date.now() - new Date(dossierData.sections.form.computedAt || 0).getTime()) <= 168 * 3600000),
        },
        // 第5次監査での修正: 質問に応じて「本当に必要なデータ」だけを点検する。
        //   従来は質問内容にかかわらず8種類すべてを必須としていたため、
        //   クラブ単体の質問では取得しない xG・過去対戦成績が必ず「不足」と
        //   判定され、**どれだけ完璧にデータが揃っても自信度が★4止まり**に
        //   なっていた。Plannerが「この質問にはこれが必要」と判断した項目を
        //   そのまま使う(取得していない項目は summaryJa で別枠に正直に示す)。
        requiredKeys: (() => {
          const NEED_TO_DATA_KEY = {
            recentForm: ["form", "goals"],
            injuries: ["injuries"],
            coach: ["coach"],
            standings: ["standings"],
            formation: [],   // 布陣は8種類の点検項目には含まれない
            transfers: [],   // 移籍も同様(別途 facts として提示される)
          };
          const keys = new Set();
          for (const n of plan.needs || []) (NEED_TO_DATA_KEY[n] || []).forEach((k) => keys.add(k));
          // ホーム/アウェイ別成績は追加のAPI呼び出し無しで常に算出できるため、
          // クラブの質問では常に必要項目に含める(揃っていなければ正直に減点される)。
          keys.add("venue");
          return Array.from(keys);
        })(),
        previousConclusion,
      });
      knowledgeMeta.deliberation = {
        stages: deliberationResult.stages,
        finalConclusionJa: deliberationResult.finalConclusionJa,
        counterArgumentJa: deliberationResult.counterArgumentJa,
        confidence: deliberationResult.confidence,
        factorBreakdown: deliberationResult.factorBreakdown,
        changedFromPrevious: deliberationResult.changedFromPrevious,
      };

      // ---- 第5次監査で発見した「自信度が上限を無視していた」問題の修正 ----
      // deliberate() は「必要な8種類のデータのうち1つでも欠けていれば★4止まり」
      // という上限を正しく計算していたが、**画面に出ていたのは
      // computeClubConfidence() が別に計算した上限なしの星**だった。
      // そのため「xGや過去対戦のデータが不足しています」と本文で述べながら
      // 星は★5、という矛盾した表示が起きうる状態だった。厳しい方(小さい方)を採る。
      // 星は厳しい方(小さい方)を採り、理由は**両方**を残す。
      // computeClubConfidence には「監督コメントは取得できない」といった
      // このシステム固有の正直な断り書きが含まれており、これを失いたくないため。
      if (deliberationResult && deliberationResult.confidence
          && Number.isFinite(deliberationResult.confidence.stars)
          && confidence && Number.isFinite(confidence.stars)) {
        const dStars = deliberationResult.confidence.stars;
        const dReason = deliberationResult.confidence.reasonJa || "";
        confidence = {
          stars: Math.min(dStars, confidence.stars),
          reasonJa: [dReason, confidence.reasonJa].filter(Boolean).join(" "),
        };
      }
    }
  } else if (subject.type === "player") {
    const hint = (body.playerHint && typeof body.playerHint === "object") ? body.playerHint : {};
    const q = new URLSearchParams({ name: hint.name || "", team: hint.team || "", teamEn: hint.teamEn || "", birth: hint.birth || "" });
    const { body: statsBody } = await handlePlayerSeasonStats(q);
    if (statsBody.found) {
      playerStatsFoundForTier = true;
      // v78(案2): 選手用の根拠プール組み立てのため、この分岐内で実際に取得できた
      // ものだけを控えておく(取得できなかった項目は控えない=でっち上げ防止)
      let playerReasonProfileStatement = null;
      const playerReasonClubItems = [];
      const s = statsBody.stats || {};
      const playerName = (statsBody.player && statsBody.player.name) || hint.name || "対象選手";
      facts.push(`${playerName}の${statsBody.season}シーズン実成績: 出場${s.appearances ?? "不明"}試合・${s.goals ?? "不明"}得点・${s.assists ?? "不明"}アシスト・平均レーティング${s.avgRating ?? "不明"}`);
      // 2026年8月・知識拡張フェーズ: キーパス・パス成功率・ドリブル成功率・
      // 守備指標・デュエル勝率も、取得できたものだけ事実として渡す(いずれも実データ)。
      const extraParts = [];
      if (s.keyPasses !== null && s.keyPasses !== undefined) extraParts.push(`キーパス${s.keyPasses}本`);
      if (s.passAccuracyPct !== null && s.passAccuracyPct !== undefined) extraParts.push(`パス成功率${s.passAccuracyPct}%`);
      if (s.dribbleSuccessRatePct !== null && s.dribbleSuccessRatePct !== undefined) extraParts.push(`ドリブル成功率${s.dribbleSuccessRatePct}%(${s.dribbleAttempts}回試行)`);
      if (s.defensiveActions !== null && s.defensiveActions !== undefined) extraParts.push(`守備指標(タックル+インターセプト)${s.defensiveActions}回`);
      if (s.duelWinRatePct !== null && s.duelWinRatePct !== undefined) extraParts.push(`デュエル(競り合い)勝率${s.duelWinRatePct}%`);
      if (extraParts.length) facts.push(`${playerName}の追加実成績: ${extraParts.join("・")}`);
      stats = { appearances: s.appearances, goals: s.goals, assists: s.assists, avgRating: s.avgRating, keyPasses: s.keyPasses, passAccuracyPct: s.passAccuracyPct, dribbleSuccessRatePct: s.dribbleSuccessRatePct, defensiveActions: s.defensiveActions, duelWinRatePct: s.duelWinRatePct };
      confidence = { stars: 4, reasonJa: "今シーズンの実成績データが取得できているため。ただし直近の調子や怪我の詳細までは反映されていません。" };

      // ---- Knowledge Engine Layer2(選手プロフィール)をオンデマンドで生成・
      // キャッシュする(既に有効なプロフィールがあれば内部でスキップされる)。
      // 「主要リーグ全選手」への現実的な対応方法: 質問された選手から知識が
      // 蓄積されていく設計(クラブと同じ思想。README参照)。
      if (statsBody.player && statsBody.player.id) {
        const playerKey = `player:${statsBody.player.id}`;
        try {
          const groundingFacts = extraParts.length ? [`実成績: 出場${s.appearances ?? "不明"}試合・${s.goals ?? "不明"}得点・${s.assists ?? "不明"}アシスト`, ...extraParts] : [`実成績: 出場${s.appearances ?? "不明"}試合・${s.goals ?? "不明"}得点・${s.assists ?? "不明"}アシスト`];
          const playerProfileResult = await playerProfileEngine.ensurePlayerProfile(
            playerKey, playerName, hint.teamEn || null, groundingFacts, new Date().toISOString(), hint.teamEn || null
          );
          if (playerProfileResult && playerProfileResult.profile && playerProfileResult.profile.statement) {
            facts.push(playerProfileResult.profile.statement);
            playerReasonProfileStatement = playerProfileResult.profile.statement; // v78(案2)
          }
        } catch (e) { /* ベストエフォート: プロフィール生成に失敗しても選手の実成績自体は回答に使う */ }

        // 実成績スナップショットをLayer1事実として保存(「昨日より知識が増えている」
        // 追跡・重複排除の対象にするため。knowledgeStoreのteamEnフィールドを
        // 選手用の主体キーとして流用している点はplayerProfileEngine.js冒頭の
        // コメントの通り)。
        try {
          await knowledgeStore.saveKnowledgeItem({
            teamEn: playerKey, teamJa: playerName, category: "playerSeasonStats", type: "fact",
            statement: `${playerName}の${statsBody.season}シーズン実成績: 出場${s.appearances ?? "不明"}試合・${s.goals ?? "不明"}得点・${s.assists ?? "不明"}アシスト${extraParts.length ? "・" + extraParts.join("・") : ""}`,
            computedAt: new Date().toISOString(), source: "API-Footballの実データ(/players)",
          });
        } catch (e) { /* ベストエフォート */ }
      }
      // ---- v51: 所属クラブの状況を根拠に加える(Redis読み出しのみ・失敗しても続行) ----
      //   「怪我で離脱したら影響は?」のような質問は、選手個人の成績だけでなく
      //   所属クラブの現在の状態が根拠として必要になる。毎晩の学習で蓄積済みの
      //   知識から最大2件だけ加える(新しいAPI呼び出しはしない)。
      if (hint.teamEn) {
        try {
          const clubK = await knowledgeStore.getActiveKnowledge(hint.teamEn);
          const clubItems = clubK ? [].concat(clubK.facts || [], clubK.analyses || []) : [];
          clubItems.slice(0, 2).forEach((k) => {
            if (k && k.statement) {
              facts.push(`[所属クラブの状況] ${k.statement}`);
              playerReasonClubItems.push(k.statement); // v78(案2): 根拠プールにも同じ実データを使う
            }
          });
        } catch (e) { /* 無ければ無いで続行 */ }
      }

      // ---- v78(2026年9月1日・利用者の承認 案2): 選手にも6段階の熟考を拡張 ----
      //   これまで仮説生成→根拠ランキング→反論検討→結論(Stage E)と6段階の
      //   熟考はクラブの質問だけに配線されていた(READMEに正直に開示済みの制限)。
      //   選手でも、この分岐で実際に取得できた実データだけから根拠プールを組み、
      //   選手用の観点(PLAYER_HYPOTHESIS_FACTORS)・選手用のデータ種別
      //   (PLAYER_DATA_SPECS)で同じ工程を回す。新しい外部API呼び出しは無し
      //   (追加はKnowledge Engineの読み出し1回だけ)。失敗しても回答は返す。
      if (statsBody.player && statsBody.player.id) {
        try {
          const pKey = `player:${statsBody.player.id}`;
          const pName = (statsBody.player && statsBody.player.name) || hint.name || "対象選手";
          let playerStoredKnowledge = null;
          try { playerStoredKnowledge = await knowledgeStore.getActiveKnowledge(pKey); } catch (e) { /* 蓄積が無くても続行 */ }
          const playerPool = buildPlayerEvidencePool({
            playerKey: pKey, season: statsBody.season || null,
            stats: statsBody.stats || {},
            clubItems: playerReasonClubItems,
            profileStatement: playerReasonProfileStatement,
            playerKnowledge: playerStoredKnowledge,
          });
          reasoningBundle = assembleReasoning(playerPool, { teamJa: pName, teamEn: pKey }, { factors: PLAYER_HYPOTHESIS_FACTORS });
          knowledgeMeta.reasoning = {
            hypothesesConsidered: reasoningBundle.hypotheses.map((h) => ({ label: h.label, score: h.score, evidenceCount: h.evidence.length })),
            selectedLabel: reasoningBundle.selected ? reasoningBundle.selected.label : null,
            selfCheck: reasoningBundle.selfCheck,
            evidencePoolSize: reasoningBundle.evidencePoolSize,
            orphanCategories: reasoningBundle.orphanCategories || [],
          };
          memorySubjectKey = `${pKey}:leadingFactor`;
          try {
            previousConclusion = await memoryStore.getLastConclusion(memorySubjectKey);
          } catch (e) { /* Memory Engine未設定・エラー時は「前回の結論なし」 */ }
          if (previousConclusion) knowledgeMeta.reasoning.previousConclusion = previousConclusion.statement;
          const ps = statsBody.stats || {};
          const hasV = (v) => v !== null && v !== undefined;
          deliberationResult = deliberate({
            ranked: reasoningBundle.hypotheses,
            dataAvailability: {
              playerScoring: hasV(ps.goals) || hasV(ps.assists),
              playerOpportunity: hasV(ps.appearances),
              playerRating: hasV(ps.avgRating),
              playerCreation: hasV(ps.keyPasses) || hasV(ps.passAccuracyPct) || hasV(ps.dribbleSuccessRatePct),
              playerDefense: hasV(ps.defensiveActions) || hasV(ps.duelWinRatePct),
              playerClubContext: playerReasonClubItems.length > 0,
            },
            // 選手の質問で本当に必要なのはこの4種類。創造性・守備指標はポジションに
            // よって提供元にデータが無いことがあるため、必須には数えない(正直な減点を
            // 「仕様上取れない項目」にまで広げない)。
            requiredKeys: ["playerScoring", "playerOpportunity", "playerRating", "playerClubContext"],
            dataSpecs: PLAYER_DATA_SPECS,
            previousConclusion,
          });
          knowledgeMeta.deliberation = {
            stages: deliberationResult.stages,
            finalConclusionJa: deliberationResult.finalConclusionJa,
            counterArgumentJa: deliberationResult.counterArgumentJa,
            confidence: deliberationResult.confidence,
            factorBreakdown: deliberationResult.factorBreakdown,
            changedFromPrevious: deliberationResult.changedFromPrevious,
          };
          // クラブと同じ方針: 星は厳しい方(小さい方)を採り、理由は両方を残す
          if (deliberationResult && deliberationResult.confidence
              && Number.isFinite(deliberationResult.confidence.stars)
              && confidence && Number.isFinite(confidence.stars)) {
            confidence = {
              stars: Math.min(deliberationResult.confidence.stars, confidence.stars),
              reasonJa: [deliberationResult.confidence.reasonJa || "", confidence.reasonJa].filter(Boolean).join(" "),
            };
          }
        } catch (e) {
          // 熟考の組み立てに失敗しても、従来どおりの選手回答(実成績ベース)は返す
          knowledgeMeta.playerReasoningErrorJa = `選手の熟考工程でエラーが発生したため、従来形式で回答しました(${e.message})`;
        }
      }
    } else {
      facts.push(`${hint.name || "対象選手"}の実成績データは見つかりませんでした(${statsBody.reason || "不明"})。`);
      confidence = { stars: 1, reasonJa: "実成績データを取得できなかったため、一般的な知識のみに基づく考察です。" };
    }
  } else {
    facts.push("特定のクラブ・選手データには基づかない、一般的なサッカーの知識に基づく考察です。");
    confidence = { stars: 2, reasonJa: "特定の実データによる裏付けができないため、確信度は控えめにしています。" };
  }

  // ---- 2026年8月18日・v47「会話を多段思考に」(利用者の選択③) ----
  // ステージ1(計画・軽量LLM)→ステージ2(許可済みデータ取得・最大2件)を実行し、
  // 追加の実データを最終回答(ステージ3)へ渡す。設計はdiscuss/multiStep.js参照。
  //   ・比較の質問でも、これまでは片方のクラブの実データしか渡っていなかった。
  //   ・計画の失敗(JSONが壊れている等)は従来の1段構成へのフォールバック。
  //   ・追加のLLM呼び出しはサイト全体の日次予算へ正直に計上する(利用者ごとの
  //     回数は「質問1回=1回」のまま数える。二重に取らない)。
  //   ・DISCUSS_MULTISTEP=0 で完全無効化(従来と同一動作)。
  let multiStepMeta = null;
  // v51: 選手の質問でも多段思考を使う(選手比較・所属クラブの状況の追加取得)
  const msSubject = subject.type === "player"
    ? { ...subject, playerName: (body.playerHint && body.playerHint.name) || null }
    : subject;
  // v104 ②: 道具つきの会話が使える(プロバイダー対応+有効+事実/予想/議論の質問)ときは、
  //   回答AI自身が必要なデータを取りに行くので、計画AI(多段思考)は使わない(二重取得と費用を避ける)。
  const discussCaps = providerCapabilities();
  const useToolLoop = DISCUSS_TOOLS_ENABLED && discussCaps.tools && !lightweightMode;
  if (!useToolLoop && discussMultiStep.isMultiStepEnabled() && (subject.type === "club" || subject.type === "player" || !subject.type)) {
    // 「最後の1枠」を計画に使わないための予約ルール:
    //   計画の呼び出し(+1)をしても、他の誰かの回答用に最低1枠が残る場合だけ
    //   多段思考を実行する。残り予算が少ない日は、多段思考より「より多くの
    //   質問に答えること」を優先する(全体の体験を守る)。
    const budgetLeavesRoom = (llmDailyBudget.day !== appDateKey())
      || (llmDailyBudget.count + 2 <= MAX_LLM_CALLS_PER_DAY);
    if (!budgetLeavesRoom || !(await tryConsumeLlmBudget())) {
      multiStepMeta = { enabled: true, ran: false, reasonJa: "本日のサイト全体のAI利用予算が残り少ないため、多段思考を省略して通常の1段構成で回答しました。" };
    } else {
      const factHeadings = facts.slice(0, 12).map((f) => String(f).slice(0, 48));
      const msPlan = await discussMultiStep.planExtraDataNeeds({ question, subject: msSubject, factHeadings, generateLLM });
      if (!msPlan.ok) {
        multiStepMeta = { enabled: true, ran: false, reasonJa: "調査計画の生成に失敗したため、通常の1段構成で回答しました(壊れた計画を無理に実行することはしません)。", planError: msPlan.reason };
      } else {
        const exec = await discussMultiStep.executePlannedActions(msPlan.actions, {
          gatherClubKnowledge: (en, needs, ja) => knowledgeSource.gatherClubKnowledge(en, needs, ja),
          formatClubFacts,
          // 追加クラブに対しても「元の質問が求めている種類のデータ」を取得する
          // (比較の質問なら、両クラブに同じ観点のデータが揃うのが筋)。
          defaultNeeds: plan.needs,
          upstashCmd: UPSTASH_ENABLED ? upstashCmd : null,
          // v51: 選手比較用(実成績を1〜3行の事実にして返す)
          fetchPlayerStatsFacts: fetchPlayerStatsFactsForMultiStep,
        });
        if (exec.addedFacts.length) facts.push(...exec.addedFacts);
        multiStepMeta = {
          enabled: true, ran: true,
          // v97: player_stats 行動には club が無い(playerName だけ)。旧コードは a.club.nameJa で
          //   TypeError になり、選手比較の多段思考が成功していても応答全体が500になっていた。
          plannedActions: msPlan.actions.map((a) => ({ type: a.type, clubJa: a.club ? a.club.nameJa : (a.playerName || null) })),
          focusJa: msPlan.focusJa,
          executed: exec.executed,
          extraFacts: exec.addedFacts.length,
          noteJa: msPlan.actions.length
            ? `多段思考: 調査計画AIが追加データ${msPlan.actions.length}件を要求し、実データ${exec.addedFacts.length}件を追加取得しました。`
            : "多段思考: 調査計画AIは「追加データは不要」と判断しました(手元の実データで十分)。",
        };
      }
    }
  } else if (!discussMultiStep.isMultiStepEnabled()) {
    multiStepMeta = { enabled: false };
  }
  knowledgeMeta.multiStep = multiStepMeta;

  let reasoningPromptBlock = reasoningBundle ? formatReasoningForPrompt(reasoningBundle, previousConclusion) : "";
  // v47: 計画AIが特定した論点を、回答AIへ明示的に渡す(多段思考の連結)
  if (multiStepMeta && multiStepMeta.ran && multiStepMeta.focusJa) {
    reasoningPromptBlock += `\n\n【調査計画AIが特定した、この質問で最も重視すべき論点】${multiStepMeta.focusJa}`;
  }
  // 優先順位④: 6段階の検討結果をLLMへ渡し、「私は○○が最も重要だと考えます」で
  // 締めることを明示的に指示する(テンプレート化を避けるため、根拠の状況に
  // 応じて内容が毎回変わる内部メモをそのまま添える)。
  // v104: 「最後は必ず〜で締める」は7欄の議論モードだけ(事実・予想の短い回答には付けない。熟考の結果自体は
  //   reasoningBundle 経由で渡っている)
  if (deliberationResult && discussMode === "discussion") {
    reasoningPromptBlock += `\n\n${deliberationResult.promptNote}\n` +
      `【必ず守ること】最後は必ず「${deliberationResult.stages.step6_finalConclusion.headlineJa}」という趣旨の一文で締めてください。` +
      (appLang !== "ja" ? "(この趣旨を、利用者が選択した回答言語で自然に述べてください)" : "") +
      `根拠が不足している場合は、無理に断定せず不足していることを正直に述べてください。`;
  }
  // ---- v79(案5): 直前の会話を文脈としてLLMへ渡す ----
  //   これまでAI会話は1問ごとに記憶を失っていた(「じゃあ彼の弱点は?」の
  //   「彼」が誰か分からなかった)。画面が送る直近の往復(最大3)を参考情報
  //   として添える。LLM呼び出し回数は従来どおり1回のまま。
  knowledgeMeta.historyTurns = discussHistory.length;
  knowledgeMeta.mode = discussMode;
  knowledgeMeta.intentReasonJa = intent.reasonJa;
  knowledgeMeta.subjectResolution = subjectResolution ? { method: subjectResolution.method, clubs: (subjectResolution.clubs || []).map((c) => c.labelEn), errorJa: subjectResolution.errorJa || null } : null;
  knowledgeMeta.profileUsed = discussProfile ? Object.keys(discussProfile) : [];
  const userPrompt = [
    ...(discussProfile && Object.keys(discussProfile).length ? [
      `利用者について(本人が画面で設定した内容。回答の調子と例の選び方に使う): ${describeDiscussProfileJa(discussProfile)}`,
      "",
    ] : []),
    ...(discussHistory.length ? [
      "直前の会話(参考情報。「彼」「その選手」などの指す相手はこの文脈で解釈してください。ただし事実の根拠としては、この下の「取得できた事実」を優先すること):",
      ...discussHistory.map((t, i) => `- 質問${i + 1}: ${t.q}\n  回答${i + 1}(要旨): ${t.a}`),
      "",
    ] : []),
    `利用者の質問: 「${question}」`,
    "",
    // 第7次監査で発見した誤りの修正:
    //   facts には、実データだけでなく【AIによる推定】で始まるクラブ/選手
    //   プロフィールも混ざっている。これを一律「取得できた事実」として渡し、
    //   同じプロンプトで「この事実だけを根拠にしてください」と指示していたため、
    //   AI自身の推定が実データと同じ重みの根拠としてモデルへ渡っていた。
    //   採点側(evidenceRanking)はわざわざ推定を軽く扱うようにしたのに、
    //   プロンプト側でそれが台無しになっていた。見出しで明確に区別する。
    "取得できた事実(【AIによる推定】と書かれている項目は実データではなくAIの推測です。実データと同列に扱わず、断定の根拠にしないでください):",
    facts.length ? facts.map((f) => `- ${f}`).join("\n") : "(取得できた事実はありません)",
    ...(reasoningPromptBlock ? ["", reasoningPromptBlock] : []),
  ].join("\n");

  // ---- 2026年8月・精度証明ラウンド⑥: AIモデルの自動切替 ----
  // 機械的なルールで振り分ける(LLM自身に選ばせない):
  //   実データの根拠が十分(6件以上)に揃ったクラブ考察 → 高性能モデル(深い分析に価値がある)
  //   それ以外(一般質問・選手・根拠の薄い質問) → 軽量モデル(コストを抑える)
  // 使ったモデルはmetaで開示する。LLM_TIER_ROUTING=off で全て既定モデルに戻せる。
  const realFactCountForTier = facts.filter((f) => !String(f).startsWith("【AIによる推定】")).length;
  // v51: 選手の質問も、実成績が取得できていれば上位モデルで考察する
  // (「返信が曖昧」という利用者の指摘への対応。選手は常に軽量モデルだった。
  //  実成績1〜2件でも「その選手の実データで考える」価値があるため、件数ではなく
  //  「実成績が取れたか」で判定する)。
  const llmTier = ((subject.type === "club" && subject.labelEn && realFactCountForTier >= 6)
    || (subject.type === "player" && playerStatsFoundForTier)) ? "heavy" : "light";

  let llmOut;
  let llmModelUsed = null, llmTierUsed = null, llmWasTruncated = false;
  let discussRun = null; // v104: 道具の往復の記録(開示用)
  let groundingToolTexts = []; // v104.1 M: 道具が返した結果の文字列(数字の裏取りの照合先)
  // v104 ①: 質問の種類ごとの出力指示。議論(discussion)は従来の7欄をそのまま使う
  const systemPromptForMode = buildDiscussSystemPrompt(appLang, discussMode, { tools: useToolLoop, profile: discussProfile });
  try {
    if (useToolLoop) {
      // ---- v104 ②④: 道具つきの会話ループ(軽量モデルで道具を往復 → 重い質問は上位モデルで仕上げ) ----
      //   予算: 2往復目以降はサイト全体の予算を1回ずつ消費する(個人の回数は質問1回=1回のまま)。
      const toolDeps = buildDiscussToolDeps(clientIp);
      const tools = discussTools.toolDefinitions(toolDeps);
      const loopTier = "light";
      const finalTier = llmTier === "heavy" ? "heavy" : null;
      emit({ t: "status", key: "thinking", ja: "AIが考えています…" });
      const run = await discussToolLoop.runToolLoop({
        systemPrompt: systemPromptForMode, userContent: userPrompt, tools,
        execute: (name, input) => discussTools.executeTool(name, input, toolDeps),
        generateConversation, tier: loopTier, finalTier, fallbackTier: "light",
        stream: !!(hooks && hooks.stream), emit,
        maxRounds: DISCUSS_TOOL_MAX_ROUNDS, maxCalls: DISCUSS_TOOL_MAX_CALLS,
        maxTokens: discussMode === "discussion" ? 1400 : (discussMode === "prediction" ? 900 : 700),
        timeoutMs: 40000, finalTimeoutMs: 60000, finalMaxTokens: 1400, fallbackTimeoutMs: 25000,
        canAffordRound: async () => tryConsumeLlmBudget(),
        finalInstruction: "上の下書きと取得済みのデータをもとに、指定の形式で最終回答を書き直してください。数字・固有名詞は取得済みの事実にあるものだけを使い、無いものは「取得できません」と書くこと。",
      });
      discussRun = { rounds: run.rounds, calls: run.calls, toolCalls: run.toolCalls, exhausted: run.exhausted, streamed: !!(hooks && hooks.stream), finalSkippedForBudget: !!run.finalSkippedForBudget,
        // v104.2: 別の版のモデルが答えた往復(新しい版が使えなかった・回答を見送った)があれば、理由つきで開示する(無ければ空配列)
        modelFallbacks: Array.isArray(run.modelFallbacks) ? run.modelFallbacks : [] };
      groundingToolTexts = discussGrounding.toolResultTextsOf(run.messages);
      llmTierUsed = run.tier || loopTier;
      llmModelUsed = run.model || null;
      llmWasTruncated = !!run.truncated;
      discussPathStats.toolPathOk++;
      if (run.fallbackFrom) console.error(`[discuss] heavyモデルが時間切れのため、${run.model}で回答しました`);
      if (run.modelFallbacks && run.modelFallbacks.length) console.error("[discuss] 別の版のモデルが答えた往復があります(新しい版が使えなかった・回答を見送った等。理由つき):", JSON.stringify(run.modelFallbacks).slice(0, 400));
      llmOut = parseDiscussOutputForMode(discussMode, run.text);
    } else {
      // ---- 従来の1往復(道具なし。他プロバイダー・DISCUSS_TOOLS=0・挨拶や雑談) ----
      const isHeavy = llmTier === "heavy" && !lightweightMode;
      emit({ t: "status", key: "thinking", ja: "AIが考えています…" });
      const { text, tier: usedTier, model: usedModel, truncated: llmTruncated, modelFallbackFrom } = await generateLLM({
        systemPrompt: systemPromptForMode, userPrompt,
        maxTokens: lightweightMode ? 300 : (isHeavy ? 1400 : 1100), tier: isHeavy ? "heavy" : "light",
        timeoutMs: isHeavy ? 60000 : 30000,
        truncateRetry: false,
        timeoutFallbackToLight: isHeavy,       // heavyが時間切れなら軽量モデルへ1回だけ切替
        timeoutFallbackTimeoutMs: 25000,
        timeoutFallbackMaxTokens: 1000,        // 切替後は少し短めにして確実に完成させる
      });
      llmTierUsed = usedTier || null;
      llmModelUsed = usedModel || null;
      llmWasTruncated = !!llmTruncated;
      if (modelFallbackFrom) {
        // v104.2: 切り替えの理由は「時間切れ」か「新しい版が使えなかった」のどちらか(プロバイダーが決める)
        console.error(`[discuss] モデル(${modelFallbackFrom})の代わりに、${usedModel}で回答しました(時間切れ、または新しい版が使えなかったため)`);
      }
      llmOut = parseDiscussOutputForMode(discussMode, text);
      discussPathStats.legacyOnlyOk++;
    }
  } catch (e) {
    // これまでここでエラーの中身(実際のAnthropic APIのHTTPステータス・応答本文)を
    // 一切ログに残していなかったため、本番で「AIの考察生成に失敗しました」が
    // 続いても原因(APIキー不正・クレジット不足・レート制限・モデル名不正 等)を
    // 特定する手段がなかった。Renderの「Logs」タブで実際の原因が読めるようにする。
    console.error("[discuss] generateLLM failed:", e.code || "(no code)", "-", e.message);
    // ---- v104: 道具つきの往復が「リクエストが不正(400)」や「道具が未対応」で失敗したときは、従来の1往復で1回だけやり直す ----
    //   (道具の定義や会話形式の問題で会話全体が止まらないようにする。何が起きたかは meta.tools に残す)
    //   v104.2: 本文も道具の呼び出しも無い空の応答(EMPTY_RESPONSE)も、従来の1往復で1回だけやり直す
    //   (空の応答では本文の断片が1つも流れていないので、流れる表示が二重になることはない)。
    const toolPathFailed = useToolLoop && e && (e.code === "TOOLS_UNSUPPORTED" || e.code === "EMPTY_RESPONSE" || (e.code === "HTTP_ERROR" && e.httpStatus === 400));
    if (useToolLoop) noteToolPathError(e);
    if (toolPathFailed) {
      try {
        emit({ t: "reset" });
        emit({ t: "status", key: "fallback", ja: "道具つきの会話に失敗したため、従来の方式で答え直しています…" });
        const isHeavy2 = llmTier === "heavy";
        const r2 = await generateLLM({
          systemPrompt: buildDiscussSystemPrompt(appLang, discussMode, { tools: false, profile: discussProfile }), userPrompt,
          maxTokens: isHeavy2 ? 1400 : 1100, tier: isHeavy2 ? "heavy" : "light", timeoutMs: isHeavy2 ? 60000 : 30000,
          truncateRetry: false, timeoutFallbackToLight: isHeavy2, timeoutFallbackTimeoutMs: 25000, timeoutFallbackMaxTokens: 1000,
        });
        llmTierUsed = r2.tier || null; llmModelUsed = r2.model || null; llmWasTruncated = !!r2.truncated;
        llmOut = parseDiscussOutputForMode(discussMode, r2.text);
        discussRun = { rounds: 0, calls: 0, toolCalls: [], exhausted: false, streamed: false, fallbackReasonJa: `道具つきの会話が失敗(${e.code || "?"}${e.httpStatus ? ` HTTP ${e.httpStatus}` : ""})したため、従来の1往復で回答` };
        console.error("[discuss] tool path failed, answered with the legacy single call:", e.code || "(no code)", "-", String(e.message).slice(0, 200));
        discussPathStats.toolPathFellBackToLegacy++;
      } catch (e2) {
        console.error("[discuss] legacy fallback also failed:", e2.code || "(no code)", "-", e2.message);
        discussPathStats.failed++;
        refundLlmBudgetForIp(clientIp);
        await refundLlmBudget().catch(() => {});
        return { status: 200, body: { ok: false, reason: e2.code || (e2 && e2.httpStatus ? `http_${e2.httpStatus}` : "llm_error"), message: discussLlmErrorMessageJa(e2), mode: discussMode } };
      }
    } else {
      discussPathStats.failed++;
      // v97: 回答を返せなかったので、この利用者の1回ぶんとサイト全体の1回ぶんを返す
      //   (利用者の責任ではない失敗で残り回数が減るのは不公平。多段思考ぶんの計画呼び出しは
      //    実際に実行されているので返さない)。
      refundLlmBudgetForIp(clientIp);
      await refundLlmBudget().catch(() => {});
      const message = discussLlmErrorMessageJa(e);
      return {
        status: 200,
        body: { ok: false, reason: e.code || (e && e.httpStatus ? `http_${e.httpStatus}` : "llm_error"), message, mode: discussMode },
      };
    }
  }

  // ---- Stage E: Memory Engineへの結論の保存 + Knowledge Engineへの分析の昇格 ----
  // 「AIは昨日こう考えていたが、今日はこう考える」を成立させるための書き込み。
  // Redisへの書き込みのみでLLM呼び出しを追加しないため、失敗しても回答は返す
  // (ベストエフォート。既存のUpstash利用パターンと同じ方針)。
  if (reasoningBundle && reasoningBundle.selected && memorySubjectKey) {
    try {
      const nowIso = new Date().toISOString();
      const selected = reasoningBundle.selected;
      // ---- v78(案2): このStage Eはクラブ専用だったため、主体キーがクラブ名
      // (subject.labelEn)に直書きされていた。選手にも熟考を拡張したので、
      // 記録先の主体を memorySubjectKey から機械的に導く(クラブは従来と
      // 1文字も変わらないキー・保存先になることをテストで固定)。
      const stageEIsPlayer = memorySubjectKey.startsWith("player:");
      const stageEEntityEn = stageEIsPlayer
        ? memorySubjectKey.replace(/:leadingFactor$/, "")
        : subject.labelEn;
      const stageEEntityJa = stageEIsPlayer
        ? ((body.playerHint && body.playerHint.name) || stageEEntityEn)
        : (subject.labelJa || subject.labelEn);
      const stageETimelineKey = stageEIsPlayer
        ? `${stageEEntityEn}:beliefs`
        : `team:${subject.labelEn}:beliefs`;
      const changeReason = selected.evidence.length
        ? `新しい根拠(${selected.evidence.slice(0, 3).map((e) => e.statement).join(" / ")})に基づき判断が更新されました。`
        : "根拠が変化したため判断が更新されました。";
      const memoryResult = await memoryStore.saveConclusion(
        memorySubjectKey,
        { statement: selected.statement, confidence: selected.score, reasoning: reasoningBundle.selfCheck.verdict, computedAt: nowIso },
        changeReason
      );
      knowledgeMeta.reasoning.memory = { saved: memoryResult.saved, changed: memoryResult.changed, revision: memoryResult.revision };

      // 根拠が実際にあった仮説だけを「AI自身の分析」としてKnowledge Engineに
      // 昇格させる(根拠0件の仮説を知識として保存すると、でっち上げた知識に
      // なってしまうため保存しない)。
      // 第5次監査で発見した「自己肯定ループ」の修正:
      //   これまでは category に**仮説のID(recent_form 等)をそのまま**入れていた。
      //   仮説IDのうち coach / fatigue / standings は、偶然そのまま
      //   知識カテゴリ名としても使われているため、**AI自身が昨日出した結論が、
      //   翌日その同じ仮説を支持する「根拠」として読み込まれる**状態だった。
      //   しかも根拠の重みは analysis(1.5) > fact(1.0) と、実データより高い。
      //   これは「でっち上げない」という本プロジェクトの原則に真っ向から反する。
      //
      //   結論は根拠から導いたものであって、新しい根拠ではない。したがって
      //   どの仮説の relevantCategories にも属さない専用カテゴリへ保存し、
      //   AI生成であることを明記する。履歴として残るので利用者は読めるが、
      //   次の推論の根拠には数えられない。
      // 優先順位⑳: 今回の見立てを時系列にも書き足す(変化があったときだけ)。
      // 「きっかけ」は、根拠として実際に使った実データの文言をそのまま入れる。
      if (memoryResult && memoryResult.changed && selected.score > 0) {
        const factualEvidence = (selected.evidence || [])
          .filter((e) => e && (e.type === "fact" || e.type === "analysis") && !e.isAiGenerated)
          .map((e) => e.statement).slice(0, 3);
        if (factualEvidence.length) {
          await thoughtTimeline.append(stageETimelineKey, {
            kind: "trigger",
            statementJa: `${stageEEntityJa}について新しい実データが入りました`,
            evidence: factualEvidence, at: nowIso,
          }).catch(() => {});
        }
        await thoughtTimeline.append(stageETimelineKey, {
          kind: "belief", statementJa: selected.statement,
          causeJa: factualEvidence.length ? null : "変化のきっかけとなる実データは特定できていません。",
          evidence: factualEvidence, at: nowIso,
        }).catch(() => {});
      }

      if (selected.score > 0) {
        await knowledgeStore.saveKnowledgeItem({
          teamEn: stageEEntityEn, category: "aiLeadingFactor", type: "analysis",
          statement: `【AIの結論】${selected.statement}`,
          isAiGenerated: true,
          computedAt: nowIso,
        });
      }
    } catch (e) { /* ベストエフォート: Memory/Knowledge Engineへの保存失敗は回答自体に影響させない */ }
  }

  // ---- 2026年8月・AI知能計測ラウンド(ご指示③⑤) ----
  // 考察の質(機械的ルーブリック0〜100点)とRAG使用率(取得した知識のうち
  // 実際に回答へ使われた割合)を測定する。ここで行うのはメモリ上の文字列照合
  // (数ミリ秒)と配列への追加だけで、Redisへの書き込みは日次学習ジョブが
  // 1日1回まとめて行う(最終方針⑥「質問した瞬間に重い処理を行う設計は禁止」)。
  let intelligenceForMeta = null;
  // v104: 「考察の質」の計測は従来どおり議論(7欄)の回答だけで行う(事実・予想の短い回答を混ぜると
  //   質スコアの推移が別物になり、v84 以降の計測と比べられなくなるため)。
  if (discussMode !== "discussion") {
    intelligenceForMeta = { reasoningQualityScore: null, noteJa: `質問の種類「${discussMode}」の回答は考察の質スコアの対象外(議論モードだけを計測)`, ragUtilization: null };
  } else try {
    const quality = intelligenceMetrics.scoreReasoningQuality({
      facts,
      answerFields: {
        generalView: llmOut.generalView, aiOpinion: llmOut.aiOpinion,
        counterArgument: llmOut.counterArgument, finalConclusion: llmOut.finalConclusion,
        futureOutlook: llmOut.futureOutlook, mostImportantOpinion: llmOut.mostImportantOpinion,
      },
      confidenceStars: confidence && confidence.stars,
      confidenceReasonJa: confidence && confidence.reasonJa,
    });
    intelligenceMetrics.recordDiscussSample({
      at: new Date().toISOString(),
      subjectType: subject.type || "general",
      // 成長可視化ラウンド⑥: 「以前は答えられなかった質問に今は答えられる」台帳用。
      // 対象を特定できる質問(クラブ・選手)だけ記録する(一般質問は対象外)。
      subjectKey: subject.type === "club" && subject.labelEn ? `club:${subject.labelEn}`
        : (subject.type === "player" && body.playerHint && body.playerHint.name ? `player:${body.playerHint.name}` : null),
      subjectJa: subject.type === "club" ? (subject.labelJa || subject.labelEn)
        : (subject.type === "player" && body.playerHint ? body.playerHint.name : null),
      parsedOk: !!llmOut.parsedOk,
      score: quality.total,
      components: quality.components,
      ragPool: quality.rag.poolCount,
      ragUsed: quality.rag.usedCount,
      // Memory Engineが結線されているのはクラブの質問だけ(上のStage E参照)。
      // 「対象外の質問でメモリが使われなかった」ことを利用率の低下に数えないよう、
      // 対象の質問かどうかを分けて記録する。
      // v78(案2): 選手にもMemory Engineを結線したため、選手の質問(実成績あり)も
      // 「メモリ対象」に数える(利用率の分母の定義変更。計測の正直さを保つため注記)
      memoryEligible: (subject.type === "club" && !!subject.labelEn) || (subject.type === "player" && !!memorySubjectKey),
      memoryAttached: !!previousConclusion,
      stars: confidence && Number.isFinite(confidence.stars) ? confidence.stars : null,
    });
    intelligenceForMeta = {
      reasoningQualityScore: quality.total,
      components: quality.components,
      ragUtilization: {
        poolCount: quality.rag.poolCount, usedCount: quality.rag.usedCount,
        unusedCount: quality.rag.unusedCount, utilizationPct: quality.rag.utilizationPct,
      },
      noteJa: quality.noteJa,
    };
  } catch (e) { /* 計測は付加情報。失敗しても回答は返す */ }

  // ---- v104.1 M「数字の裏取り」: 回答に出てくる数字を、今回AIに渡した実データと機械的に照合する ----
  //   LLMを追加で呼ばない(文字列の照合だけ=数ミリ秒)。挨拶・雑談・対象外の回答は照合しない。
  //   数字の出どころを3つに分けて渡す(混ぜない。理由と仕分けの中身は discuss/grounding.js の冒頭と buildSources):
  //     D 取得したデータ … 取得できた事実(AIの推定プロフィール・AIの結論は実データではないので除く)・
  //                         推論の材料(事実から規則で組み立てた観点・検討メモ)・道具が返した結果・画面に出す実成績(stats)
  //     Q 利用者の言葉   … 今回の質問・これまでの質問・利用者の設定(ここにある数字はAIの主張ではないので照合しない)
  //     H これまでの回答 … 直前までのAIの回答の要旨と、記憶にある「AIが前回下した結論」
  //                         (ここにしか無い数字は「前の回答の繰り返し」と伝える。今回のデータではないため)
  //   dataUsed: 実データ(AIの推定ではない事実)か道具の結果を1件でも使えたか。使えていない回答は
  //           「一致/不一致」と呼ばず、「一般知識にもとづく数字」と伝える。
  let grounding = null;
  if (discussMode === "fact" || discussMode === "prediction" || discussMode === "discussion") {
    try {
      const answerTexts = discussMode === "prediction"
        ? [llmOut.predictionFields && llmOut.predictionFields.prediction, llmOut.predictionFields && llmOut.predictionFields.basis, llmOut.predictionFields && llmOut.predictionFields.caution]
        : discussMode === "fact"
          ? [llmOut.answerText]
          : [llmOut.generalView, llmOut.aiOpinion, llmOut.counterArgument, llmOut.finalConclusion, llmOut.futureOutlook, llmOut.mostImportantOpinion];
      const toolOk = !!(discussRun && Array.isArray(discussRun.toolCalls) && discussRun.toolCalls.some((c) => c && c.ok));
      // 実データの事実だけを数える(AIによる推定・「取得できません」「一般知識に基づく考察です」等の断り書きは数えない)
      const realFacts = facts.filter((f) => intelligenceMetrics.isRealDataFact(f)).length;
      const sources = discussGrounding.buildSources({
        facts, reasoningBlock: reasoningPromptBlock, toolTexts: groundingToolTexts, stats,
        question, history: discussHistory, profileText: describeDiscussProfileJa(discussProfile),
        previousConclusion: (previousConclusion && previousConclusion.statement) ? String(previousConclusion.statement) : "",
      });
      grounding = discussGrounding.checkGrounding({
        answerTexts,
        ...sources,
        dataUsed: toolOk || realFacts > 0 || !!(stats && typeof stats === "object" && Object.keys(stats).length > 0),
      });
      intelligenceMetrics.recordGroundingSample(grounding);
    } catch (e) { grounding = null; /* 照合は付加情報。失敗しても回答は返す */ }
  }

  return {
    status: 200,
    body: {
      ok: true,
      // ---- v104: 質問の種類と、種類ごとの本文 ----
      //   mode: smalltalk / offtopic / fact / prediction / discussion
      //   answerText: fact・smalltalk・offtopic の本文(見出し無し) / prediction: {prediction, basis, caution}
      //   discussion は従来どおり generalView〜mostImportantOpinion の7欄。
      mode: discussMode,
      answerText: llmOut.answerText || null,
      prediction: llmOut.predictionFields || null,
      resolvedSubject: (subject && subject.type) ? { type: subject.type, labelJa: subject.labelJa || null, labelEn: subject.labelEn || null, resolvedBy: subject.resolvedBy || "client" } : null,
      facts,
      stats,
      // 2026年8月・「議論できるAI」強化フェーズ(ご要望⑤): 検索AIのような
      // 「事実の要約」ではなく、一般論→AI独自の意見→反対意見→最終結論→
      // 今後どうなるか、という「議論の型」をそのままフィールドとして返す。
      // ---- 2026年8月・100問検証で発見した欠陥の修正 ----
      //   LLMが指定した見出し形式で返さなかった場合(parsedOk=false)、
      //   6つの欄のうち「AI独自の意見」だけに全文が入り、残り5つが空のまま
      //   利用者へ返っていた。画面には見出しだけが並び、しかも
      //   「なぜ他の欄が空なのか」はどこにも書かれていなかった。
      //   何が起きたのかを正直に伝える(でっち上げて欄を埋めることはしない)。
      formatNoteJa: llmOut.parsedOk ? null
        : (discussMode !== "discussion"
          ? (llmOut.answerText || (llmOut.predictionFields && llmOut.predictionFields.prediction) ? null : "AIの回答をうまく受け取れなかったため、今回はお答えできませんでした。お手数ですが、もう一度お試しください。")
          : (llmOut.aiOpinion
            ? "AIの回答を、いつもの6つの観点(一般論/AIの意見/反対意見/最終結論/今後の見通し/最も重要な点)に整えることができませんでした。以下はAIが述べた内容そのものです。"
            : "AIの回答をうまく受け取れなかったため、今回はお答えできませんでした。お手数ですが、もう一度お試しください。")),
      generalView: llmOut.generalView,
      aiOpinion: llmOut.aiOpinion,
      counterArgument: llmOut.counterArgument,
      finalConclusion: llmOut.finalConclusion,
      futureOutlook: llmOut.futureOutlook,
      mostImportantOpinion: llmOut.mostImportantOpinion,
      confidence,
      followUpQuestions: llmOut.followUpQuestions,
      // v104.1 M: 数字の裏取り(verdict: all_supported / partial / general_knowledge / repeated_only / none。照合しない種類の回答は null)
      grounding,
      // v51: 2回試しても切れた場合だけ、正直に注記する(黙って尻切れを見せない)
      truncatedNoteJa: llmWasTruncated ? "※ 回答が長くなり、文字数上限のため末尾が一部省略されています。" : null,
      lang: appLang, // v56: どの言語設定で回答したか(既定はja)
      meta: { ...knowledgeMeta, llmProvider: currentProviderName(), llmTier: llmTierUsed, llmModel: llmModelUsed, llmTruncated: llmWasTruncated, parsedOk: llmOut.parsedOk, intelligence: intelligenceForMeta, tools: discussRun ? { rounds: discussRun.rounds, calls: discussRun.calls, calls_list: discussRun.toolCalls, exhausted: discussRun.exhausted, finalSkippedForBudget: !!discussRun.finalSkippedForBudget, fallbackReasonJa: discussRun.fallbackReasonJa || null, modelFallbacks: discussRun.modelFallbacks || [] } : { rounds: 0, calls: 0, calls_list: [], exhausted: false, reasonJa: useToolLoop ? null : (lightweightMode ? "挨拶・雑談のため道具は使わない" : (DISCUSS_TOOLS_ENABLED ? "このLLMプロバイダーは道具つきの会話に未対応(従来の1往復)" : "DISCUSS_TOOLS=0 のため従来の1往復")) } },
    },
  };
}

// ---- 静的ファイル配信(index.htmlなど。npmパッケージなしの簡易実装) ----
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  // v77(集客④・PWA): マニフェストの正しいMIME(拡張子自体は以前から公開許可済み)
  ".webmanifest": "application/manifest+json; charset=utf-8",
};
// ---- 2026年8月・全機能監査で実際に再現したソース流出の修正 ----
//   従来のガードは `filePath.startsWith(STATIC_ROOT)` だけだった。ところが
//   本番は「リポジトリのルートで node server.js を動かす」フラット配置のため、
//   STATIC_ROOT はリポジトリのルート**そのもの**になる。
//   つまり /server.js や /learning/dailyJob.js は「STATIC_ROOTの内側」であり、
//   ガードを素通りして **サーバーのソースコードがそのまま配信されていた**
//   (監査では `GET /../server/server.js` で実際に中身が返ることを確認。
//    URLの正規化で `..` が落ちるため、従来のガードには一度も引っかからない)。
//   ソースが読めると、内部のキー名・エンドポイント・レート制限の抜け道が
//   すべて明らかになる。公開してよいものだけを明示的に許可する方式へ変える。
const PUBLIC_STATIC_EXT = new Set([".html", ".css", ".png", ".jpg", ".jpeg", ".gif", ".svg", ".ico", ".webp", ".txt", ".webmanifest"]);
// 万一 .html などの拡張子でも、置き場所として公開してはいけないもの
const PRIVATE_PATH_RE = /(^|[\\/])(\.[^\\/]*|node_modules|server|learning|knowledge|memory|rag|reasoning|discuss|llm|scripts|backups)([\\/]|$)/i;
// ---- 2026年8月7日のセキュリティ監査の指摘 ----
//   拡張子が .html というだけで、開発用の資料が誰でも読める状態だった
//   (実測: /debug.html, /StageC反映手順.html などが200で配信されていた)。
//   内部の設計・エンドポイント一覧・運用手順が公開されるのは望ましくない。
//   公開してよいのは index.html だけに絞る(必要なら PUBLIC_HTML_EXTRA で追加)。
const PUBLIC_HTML_ALLOW = new Set(
  ["index.html"].concat(String(process.env.PUBLIC_HTML_EXTRA || "").split(",").map((x) => x.trim()).filter(Boolean))
);

function serveStatic(req, res, pathname) {
  const rel = pathname === "/" ? "/index.html" : pathname;
  let decoded;
  try { decoded = decodeURIComponent(rel); } catch (e) { res.writeHead(400); res.end("Bad request"); return; }
  if (decoded.includes("\0")) { res.writeHead(400); res.end("Bad request"); return; }

  const filePath = path.normalize(path.join(STATIC_ROOT, decoded));
  // ①従来どおり、正規化後にSTATIC_ROOTの外へ出ていないこと
  if (filePath !== STATIC_ROOT && !filePath.startsWith(STATIC_ROOT + path.sep)) {
    res.writeHead(403); res.end("Forbidden"); return;
  }
  const relFromRoot = path.relative(STATIC_ROOT, filePath);
  // ②サーバー側のフォルダ・隠しファイルは配信しない
  if (PRIVATE_PATH_RE.test(relFromRoot)) { res.writeHead(404); res.end("Not found"); return; }
  // ③公開してよい拡張子だけ(.js/.json/.yml/.md/.env などは一切配信しない)
  const ext = path.extname(filePath).toLowerCase();
  if (!PUBLIC_STATIC_EXT.has(ext)) { res.writeHead(404); res.end("Not found"); return; }
  // .html は許可リストにあるものだけ(開発用の資料を公開しない)
  if (ext === ".html") {
    const base = decoded.split("/").pop();
    if (!PUBLIC_HTML_ALLOW.has(base)) { res.writeHead(404); res.end("Not found"); return; }
  }

  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); res.end("Not found"); return; }
    res.writeHead(200, {
      "Content-Type": MIME[ext] || "application/octet-stream",
      // ソース流出と同じ轍を踏まないための最低限のセキュリティヘッダ
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "strict-origin-when-cross-origin",
      // v96: 画面(.html)は毎回サーバーに鮮度を確認させる(更新した画面が古いキャッシュに隠れないように)
      ...(ext === ".html" ? { "Cache-Control": "no-cache" } : {}),
    });
    res.end(data);
  });
}

// POST本文(JSON)を読み取るためのヘルパー(npmパッケージ不使用のため自前実装)。
// 想定外に巨大なリクエストでメモリを圧迫されないよう、上限バイト数を超えたら
// 読み取りを中断してエラーにする。
const MAX_POST_BODY_BYTES = 2 * 1024 * 1024; // 2MB(選手データ数十人分でも十分すぎる余裕)
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let received = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      received += chunk.length;
      if (received > MAX_POST_BODY_BYTES) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (received === 0) { resolve(null); return; }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (e) {
        reject(new Error("invalid JSON in request body"));
      }
    });
    req.on("error", reject);
  });
}

// v87④: 生テキストのPOST本文を読む(clubElo中継のCSV用。上限はJSONと同じ2MB)
function readTextBody(req) {
  return new Promise((resolve, reject) => {
    let received = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      received += chunk.length;
      if (received > MAX_POST_BODY_BYTES) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const server = http.createServer((req, res) => {
  // 実測課金のため、1リクエストの処理全体を専用の箱の中で走らせる。
  // 引き落としは「処理が最後まで終わったとき」に必ず1回だけ行う
  // (利用者が途中で接続を切っても、サーバー側の処理は最後まで走るため)。
  heavyCtx.run({ apiCalls: 0, jobOnly: false, ip: null, pathname: null }, () => {
    const store = heavyCtx.getStore();
    const settle = () => {
      try { chargeHeavyBudget(store.ip, store.apiCalls, store.pathname); } catch (e) { /* 計測は本処理を妨げない */ }
    };
    handleHttpRequest(req, res).then(settle, (e) => {
      settle();
      try {
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ found: false, error: "internal error" }));
        } else { res.end(); }
      } catch (e2) { /* 応答が既に壊れている場合は何もできない */ }
      console.error("[request failed]", (e && e.stack) || e);
    });
  });
});

async function handleHttpRequest(req, res) {
  // 最終方針: 全リクエストの応答時間を常時計測(perfSnapshotで提出)。
  {
    const perfT0 = Date.now();
    const perfPath = String(req.url || "").split("?")[0].split("/").slice(0, 3).join("/") || "/";
    res.on("finish", () => { try { recordPerf(perfPath, Date.now() - perfT0); } catch (e) { /* 計測は本処理を妨げない */ } });
  }
  // v97(全体監査): 壊れた Host ヘッダー・不正な URL は 500(内部エラー扱い・スタックをログへ)ではなく
  //   400 で静かに返す(利用者側の入力の問題。ログも1行の警告に留める)。
  let parsed;
  try {
    parsed = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  } catch (e) {
    try {
      parsed = new URL(req.url, "http://localhost"); // Host だけが壊れている場合は補って続行
    } catch (e2) {
      res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: "bad request" }));
      return;
    }
  }
  const pathname = parsed.pathname;

  if (pathname.startsWith("/api/")) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Skill-Key"); // v93: Skill鍵ヘッダーを許可
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }
    const ip = clientKeyFromRequest(req);
    // ---- v93: 正規のSkill呼び出しは、IPではなく専用レーンで数える(上の skillLaneFor 参照) ----
    const lane = skillLaneFor(req);
    const budgetKey = lane.dedicated ? lane.key : ip;
    const perMinuteLimit = lane.dedicated ? SKILL_RATE_LIMIT_PER_MINUTE : undefined;
    const heavyLimit = lane.dedicated ? SKILL_HEAVY_CALLS_PER_DAY : PER_IP_HEAVY_CALLS_PER_DAY;
    if (lane.dedicated) { const st = skillLaneStatsToday(); st.requests++; st.lastRequestAt = new Date().toISOString(); }
    res.setHeader("X-Skill-Lane", lane.dedicated ? "dedicated" : "shared"); // 動作確認用(鍵の値は出さない)
    // ---- v96: 流入計測のビーコンは共有の1分枠に数えない ----
    //   画面1回の表示で十数回のAPI通信が走るため、同じ枠で数えるとビーコン(通信の最後に出る)だけが
    //   429で弾かれうる(本番で「開いたのに受信0」の候補)。専用の緩い枠(既定12回/分・IP別)で守る。
    const isBeaconPath = pathname === "/api/visit" || pathname === "/api/came-from";
    if (isBeaconPath) {
      traffic.http.received++;
      traffic.http.lastReceivedAt = new Date().toISOString();
      if (rateLimited(`beacon|${ip}`, TRAFFIC_BEACON_PER_MINUTE)) {
        traffic.http.rateLimited++;
        res.writeHead(429, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "too many beacons" }));
        return;
      }
    } else {
      // v97: 軽い読み出しは専用の緩い枠(IP別)。Skill専用レーンは従来どおり1本で数える。
      const isLightPath = !lane.dedicated && LIGHT_API_PATHS.has(pathname);
      const limited = isLightPath
        ? rateLimited(`light|${budgetKey}`, LIGHT_RATE_LIMIT_PER_MINUTE)
        : rateLimited(budgetKey, perMinuteLimit);
      if (limited) {
        if (lane.dedicated) skillLaneStatsToday().limited++;
        res.writeHead(429, { "Content-Type": "application/json; charset=utf-8", "Retry-After": "30" });
        res.end(JSON.stringify({ found: false, error: "レート制限に達しました。しばらく待ってから再試行してください。", rateLimited: true }));
        return;
      }
    }
    // 外部APIを多く消費する利用者を、1日の実測回数で制限する。
    // 前払いではないので、入力エラーやキャッシュ命中(外部API 0回)では1回も引かれない。
    const heavy = heavyBudgetPrecheck(budgetKey, pathname, heavyLimit);
    if (!heavy.allowed) {
      if (lane.dedicated) skillLaneStatsToday().heavyLimited++;
      res.writeHead(429, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ found: false, ok: false, error: "daily quota reached", messageJa: heavy.messageJa }));
      return;
    }
    // ---- 2026年8月7日・監査で見つかった課金逃れの穴 ----
    //   応答の finish / close で引いていたが、Nodeは利用者が接続を切っても
    //   処理を止めない。`curl -m 0.3` で切断し続けると、close が
    //   「まだ外部APIを0回しか呼んでいない時点」で発火して確定してしまい、
    //   そのあと11回呼んでも1回も引かれなかった。
    //   → 引くのは「処理が最後まで終わったとき」に統一する
    //     (handleHttpRequest を包んでいる側で必ず実行される)。
    {
      const store = heavyCtx.getStore();
      // v93: 実測課金の宛先もレーンに揃える(専用レーンの呼び出しはIPではなくレーンに引く)
      if (store) { store.ip = budgetKey; store.pathname = pathname; store.heavyLimit = heavyLimit; }
    }
    // 答え合わせと毎日の学習が止まっていないかを確認する(古すぎる場合だけ裏で走る)。
    // await しない = 利用者のリクエストは1ミリ秒も遅くならない。
    // 裏で走る処理は「利用者の箱」の外(専用の箱)で走らせる。
    // これをしないと、たまたま自己修復の引き金を引いた利用者に
    // 学習ぶんの外部API回数まで課金されてしまう。
    runInBackgroundCtx(() => maybeSelfHealAutoCollect());
    runInBackgroundCtx(() => maybeSelfHealDailyLearning());
    // v57: キックオフ直前の試合のスタメン・直前オッズを裏で確認(3分に1回まで)
    runInBackgroundCtx(() => maybeWatchLineups());
    // v94: 保存先の使用量カウンター(起動時に今月分を1回読む・1時間に1回積み上げる)
    runInBackgroundCtx(() => loadUpstashUsageFromStoreOnce().then(() => maybeFlushUpstashUsage()));

    try {
      if (pathname === "/api/health") {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        // v93: skillLane は「専用レーンの鍵が設定されているか」だけを示す(値も長さも出さない)
        // v94: store(保存先の健全性)と upstashUsage(コマンド使用量)を同梱(どちらもプロセス内の値・保存先を読まない)
        const storeNow = storeStatusSnapshot();
        const usageNow = upstashUsageSnapshot();
        res.end(JSON.stringify({
          ok: true, hasKey: !!API_KEY, viaRapidApi: VIA_RAPIDAPI, skillLane: SKILL_API_KEY ? "configured" : "off",
          store: { configured: storeNow.configured, down: storeNow.down, quotaExceeded: storeNow.quotaExceeded, downSince: storeNow.downSince, lastErrorAt: storeNow.lastErrorAt, noteJa: storeNow.noteJa },
          upstashUsage: { monthKey: usageNow.monthKey, monthEstimate: usageNow.monthEstimate, monthEstimateBasis: usageNow.monthEstimateBasis, monthlyLimit: usageNow.monthlyLimit, level: usageNow.level, noteJa: usageNow.noteJa },
          learningRunning: dailyLearningRunning,
          selfHealSkippedForStore: selfHealSkippedForStore.count,
          trafficBeacons: { ...traffic.http, accepted: traffic.accepted }, // v96: ビーコンの受信内訳(プロセス起動以降)
        }));
        return;
      }
      if (pathname === "/api/visit" || pathname === "/api/came-from") {
        // ---- v95: 流入の計測ビーコン(匿名・集計のみ。訪問者の情報は保存しない) ----
        //   画面が「開いた(land)」「残った(engage)」を小さなJSONで知らせる。応答は 204。
        //   外部APIも保存先も触らない(プロセス内のカウンターを増やすだけ=方針⑥)。
        //   v96: /api/came-from を正式な送り先にする(「visit」は広告計測と見なして止める
        //   コンテンツブロッカーがあり得るため)。/api/visit は古い画面のために残す。
        if (req.method !== "POST") {
          traffic.http.methodNotAllowed++;
          res.writeHead(405, { "Content-Type": "application/json; charset=utf-8", "Allow": "POST" });
          res.end(JSON.stringify({ ok: false, error: "POST only" }));
          return;
        }
        const declared = Number(req.headers["content-length"]);
        if (Number.isFinite(declared) && declared > TRAFFIC_MAX_BODY_BYTES) {
          traffic.rejected++; traffic.http.tooLarge++;
          res.writeHead(413, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: "body too large" }));
          return;
        }
        let body = null;
        try { body = await readJsonBody(req); } catch (e) { body = null; }
        if (typeof body === "string") { try { body = JSON.parse(body); } catch (e) { body = null; } } // sendBeacon が text/plain で送る場合に備える
        if (body && JSON.stringify(body).length > TRAFFIC_MAX_BODY_BYTES) body = null;
        const r = recordVisit(body);
        if (!r.ok) {
          traffic.rejected++; traffic.http.badBody++;
          res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: r.reason }));
          return;
        }
        runInBackgroundCtx(() => maybeFlushTraffic(false).catch(() => {}));
        scheduleTrafficFlush(); // 誰も来なくなっても60秒後に1回は積み上げる
        res.writeHead(204, { "Cache-Control": "no-store" });
        res.end();
        return;
      }
      if (pathname === "/api/growth/traffic") {
        // ---- v95: 「どこから何人・どれだけ残ったか」の集計(個人情報なし・件数のみ) ----
        //   既定では公開(集計値だけなので)。隠したい場合は Render の環境変数
        //   GROWTH_REPORT_PUBLIC=0 にすると、他の診断と同じ ?key=AUTO_COLLECT_SECRET が必要になる。
        const requiredSecret = process.env.AUTO_COLLECT_SECRET || "";
        if (process.env.GROWTH_REPORT_PUBLIC === "0" && requiredSecret && parsed.searchParams.get("key") !== requiredSecret) {
          res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: "invalid or missing key" }));
          return;
        }
        const daysReq = Math.max(1, Math.min(60, parseInt(parsed.searchParams.get("days") || "14", 10) || 14));
        // 保存先の読み出し(HGETALL×日数)は buildTrafficReport 内で5分キャッシュ。未保存の増分は毎回その場で足す。
        const report = await buildTrafficReport(daysReq);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(JSON.stringify(report));
        return;
      }
      if (pathname === "/api/diag/skill-lane") {
        // ---- v93: Skill専用レーンの診断(本日の件数・制限回数・鍵の不一致回数) ----
        //   公開前の確認と公開後の見守り用。AUTO_COLLECT_SECRET が設定されていれば他の診断と同じ ?key= 保護。
        //   鍵の値・長さ・利用者のIPは一切出さない。
        const requiredSecret = process.env.AUTO_COLLECT_SECRET || "";
        if (requiredSecret && parsed.searchParams.get("key") !== requiredSecret) {
          res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: "invalid or missing key" }));
          return;
        }
        const st = skillLaneStatsToday();
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({
          ok: true,
          configured: !!SKILL_API_KEY,
          keyLooksStrong: SKILL_API_KEY.length >= 16,
          limits: { perMinute: SKILL_RATE_LIMIT_PER_MINUTE, heavyCallsPerDay: SKILL_HEAVY_CALLS_PER_DAY, sharedPerMinute: RATE_LIMIT_PER_MINUTE, sharedHeavyCallsPerDay: PER_IP_HEAVY_CALLS_PER_DAY },
          today: { date: st.day, requests: st.requests, limited: st.limited, heavyLimited: st.heavyLimited, mismatchedKey: st.mismatched, lastRequestAt: st.lastRequestAt, lastMismatchAt: st.lastMismatchAt },
          heavyUsedToday: heavyBudgetToday().get(SKILL_LANE_KEY) || 0,
          stateJa: !SKILL_API_KEY
            ? "SKILL_API_KEY が未設定のため、専用レーンは無効です(X-Skill-Key ヘッダーは無視され、従来どおりIPごとの枠で扱います)。"
            : (st.requests > 0
              ? `本日、専用レーンの呼び出しが${st.requests}件ありました(分あたり制限${st.limited}回・日次上限${st.heavyLimited}回・鍵の不一致${st.mismatched}回)。`
              : `専用レーンは有効ですが、本日はまだ呼び出しがありません(鍵の不一致${st.mismatched}回)。`),
        }));
        return;
      }
      if (pathname === "/api/diag/clubelo") {
        // ---- v73(2026年8月29日): クラブElo接続の診断エンドポイント ----
        //   Renderのシェルには入れないため、「本番サーバー自身がclubeloへ接続した
        //   実測結果(試行ごとの生エラーコード・所要ms)」をこのGETで見られるようにする。
        //   ・10分キャッシュ: 外から連打されても実際の接続試行は10分に1回だけ
        //     (能動的に外部へ接続する endpoint なので、悪用時の影響を抑える)
        //   ・保存は一切しない(読み取り専用の診断)
        const diagCached = cacheGet("diag:clubelo");
        if (diagCached) {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ...diagCached, cached: true }));
          return;
        }
        let savedDaily = null;
        try {
          const sd = UPSTASH_ENABLED ? await upstashGetJSON(CLUBELO_DAILY_KEY).catch(() => null) : null;
          // v87④: source は「どの経路で届いたか」の開示(gh-relay=GitHub Actions中継 / 無印=直接取得)
          if (sd && sd.date) savedDaily = { date: sd.date, rowCount: Array.isArray(sd.list) ? sd.list.length : null, source: sd.source || "direct", ingestedAt: sd.ingestedAt || null };
        } catch (e) { /* 保存の有無は付加情報 */ }
        // v91: 中継(GitHub Actions)の最終試行を読む。これが無かったために、11日間
        //   「中継が動いていないのか、提供元が落ちているのか」を判別できなかった。
        let lastRelayAttempt = null;
        try {
          const ra = UPSTASH_ENABLED ? await upstashGetJSON("learn:clubelo:relay:last").catch(() => null) : null;
          if (ra && ra.at) lastRelayAttempt = ra;
        } catch (e) { /* 付加情報 */ }
        const probe = await clubEloDiag.probeDaily({ timeoutMs: 8000 });
        // v91: 3つの実測(保存・中継の最終試行・たった今の直接接続)から、状態を1行の
        //   日本語で言い切る。推測は書かない(材料が無い項目は「不明」と正直に言う)。
        const stateJa = (() => {
          const relayJa = !lastRelayAttempt
            ? "中継(GitHub Actions)からの報告は一度もありません(中継が動いていないか、報告機能の配備前です)"
            : (lastRelayAttempt.ok
              ? `中継は${String(lastRelayAttempt.at).slice(0, 16)}に成功しています`
              : `中継は${String(lastRelayAttempt.at).slice(0, 16)}に動きましたが失敗しました(${lastRelayAttempt.messageJa || "理由不明"})`);
          const probeJa = probe && probe.ok
            ? "本番サーバーからの直接接続はいま成功しています"
            : "本番サーバーからの直接接続はいま失敗しています";
          const savedJa = savedDaily
            ? `保存されている最新データは${savedDaily.date}(${savedDaily.rowCount}件・経路=${savedDaily.source})`
            : "保存されているデータがありません";
          return `${savedJa}。${probeJa}。${relayJa}。`;
        })();
        const body = {
          ok: true,
          generatedAt: new Date().toISOString(),
          probe,
          savedDaily,
          lastRelayAttempt, // v91: 中継の最終試行(成功・失敗の別、段階、HTTPコード)
          stateJa,          // v91: 上の3点から導いた状態の要約(実測のみ)
          noteJa: "probe.attempts が「本番サーバーからclubeloへ実際に接続した結果」、lastRelayAttempt が「GitHub Actions中継の最終試行」です。10分キャッシュされます。",
        };
        cacheSet("diag:clubelo", body, 10 * 60 * 1000);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(body));
        return;
      }
      if (pathname === "/api/diag/llm") {
        // ---- v74(2026年9月1日): AI考察(LLM)接続の診断エンドポイント ----
        //   「AIの考察機能に接続できませんでした」の原因を外から特定できるように、
        //   ごく小さい実呼び出しを1回だけ行い、成功/失敗と実際のエラー文(鍵は含まれない)
        //   ・所要msを返す。10分キャッシュ(連打されても実呼び出しは10分に1回。
        //   1回あたりのコストは入力十数トークン+出力数トークンでごくわずか)。
        // ---- v104.2: ?deep=1 で、道具つきの会話まで含めた深い自己診断(裏で実行・30分キャッシュ) ----
        if (parsed.searchParams.get("deep") === "1") {
          const st = llmDeepDiagState;
          const fresh = st.result && (Date.now() - st.finishedAtMs) < LLM_DEEP_DIAG_TTL_MS;
          let payload;
          if (fresh) {
            payload = { ...st.result, cached: true };
          } else if (st.running) {
            payload = { ok: null, deep: true, status: "running", startedAt: st.startedAt, noteJa: "深い自己診断を実行中です。30〜60秒後にもう一度開いてください。" };
          } else if ((() => { const today = new Date().toISOString().slice(0, 10); if (st.day !== today) { st.day = today; st.runsToday = 0; } return st.runsToday >= LLM_DEEP_DIAG_MAX_PER_DAY; })()) {
            // 1日の上限(費用の保護): 実行せず、直近の結果(あれば)をそのまま返す
            payload = { ...(st.result || { ok: null, deep: true }), cached: !!st.result, status: "daily_limit", runsToday: st.runsToday, maxPerDay: LLM_DEEP_DIAG_MAX_PER_DAY,
              noteJa: `深い自己診断の実行は1日${LLM_DEEP_DIAG_MAX_PER_DAY}回までです(費用の保護)。${st.result ? "直近の結果を返しています(generatedAt が実行した時刻)。" : "今日はもう実行できません。"}` };
          } else {
            st.runsToday++;
            st.running = true; st.startedAt = new Date().toISOString();
            runLlmDeepDiagnostic()
              .then((r) => { st.result = r; })
              .catch((e) => { st.result = { ok: false, deep: true, generatedAt: new Date().toISOString(), errorJa: "深い自己診断そのものが失敗しました。", errorDetail: String((e && e.message) || e).slice(0, 300) }; })
              .then(() => { st.finishedAtMs = Date.now(); st.running = false; });
            payload = { ok: null, deep: true, status: "started", startedAt: st.startedAt, noteJa: "深い自己診断を開始しました。30〜60秒後にもう一度開いてください。" };
          }
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(payload));
          return;
        }
        const llmDiagCached = cacheGet("diag:llm");
        if (llmDiagCached) {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          // v104.2: 切り替えの実績は「いま」の値を添える(キャッシュした時点の値ではなく)
          res.end(JSON.stringify({ ...llmDiagCached, cached: true, providerDiagnostics: llmProviderDiagnostics(), conversation: discussPathStats }));
          return;
        }
        const t0 = Date.now();
        const out = {
          ok: false, provider: currentProviderName(), configured: !!process.env.ANTHROPIC_API_KEY,
          generatedAt: new Date().toISOString(),
        };
        try {
          const r = await generateLLM({
            systemPrompt: "テスト呼び出しです。「OK」とだけ返してください。",
            userPrompt: "接続確認",
            maxTokens: 8,
          });
          out.ok = true;
          out.model = r && r.model ? r.model : null;
          out.modelFallbackFrom = (r && r.modelFallbackFrom) || null; // v104.2: 別の版で答えたときだけ、元の版の名前
          out.ms = Date.now() - t0;
          out.noteJa = "LLMへの実呼び出しに成功しました(この結果は10分キャッシュされます)。";
        } catch (e) {
          out.ms = Date.now() - t0;
          out.errorJa = "LLMへの実呼び出しに失敗しました。";
          out.errorDetail = String((e && e.message) || e).slice(0, 300);
        }
        cacheSet("diag:llm", out, 10 * 60 * 1000);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ...out, providerDiagnostics: llmProviderDiagnostics(), conversation: discussPathStats }));
        return;
      }
      if (pathname === "/api/player-season-stats") {
        const { status, body } = await handlePlayerSeasonStats(parsed.searchParams);
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(body));
        return;
      }
      if (pathname === "/api/fixtures/today") {
        const { status, body } = await handleFixturesToday(parsed.searchParams);
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(body));
        return;
      }
      if (pathname === "/api/predictions/today") {
        // 利用者目線ラウンド: トップページの「🔮 今日のAI予想」。保存済み予測の
        // 読み出しのみ(新しい予測計算・API呼び出しは発生しない)。
        const { status, body } = await handlePredictionsToday();
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(body));
        return;
      }
      // ---- 2026年8月7日・「昨日と今日で何が変わったか」を実測で返す ----
      if (pathname === "/api/daily-diff") {
        const { status, body } = await handleDailyDiff();
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(body));
        return;
      }
      // ---- 2026年8月7日・毎日の学習が「どこまで進んだか」を見る ----
      //   本番で「収集は進んだのに成長ログは前日のまま」= 途中で止まっている
      //   ことが分かったが、どこで止まったのかが分からなかった。
      // ---- 2026年8月18日・v53「AIが見る地力ランキング」 ----
      //   v50で学習したチーム別レーティング(攻撃力+守備力)のTOP50を公開する。
      //   世界のどこにも無い、このAI独自のデータ商品。Redis読み出しのみ・30分キャッシュ。
      //   ↑↓は週次スナップショット(前週の順位)との比較。データが無い間は正直に案内。
      if (pathname === "/api/ratings/rankings") {
        const rkCached = cacheGet("ratings:rankings:public");
        if (rkCached) {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=300" });
          res.end(JSON.stringify(rkCached));
          return;
        }
        let rkBody;
        let rkReadFailed = false; // v97: 「読めなかった」を「まだ無い」と言わない・長くキャッシュしない
        if (!UPSTASH_ENABLED) {
          rkBody = { ok: true, available: false, reasonJa: "保存先(Upstash)が未設定のため、レーティングはまだありません。" };
        } else {
          let ratings = null, prev = null;
          try {
            const vals = await upstashMGetJSONStrict([RATINGS_KEY, "learn:ratings:ranks:prev"]); // v97: 2 GET → MGET 1回
            ratings = vals[0]; prev = vals[1];
          } catch (e) { rkReadFailed = true; }
          if (rkReadFailed) {
            rkBody = { ok: true, available: false, readFailed: true, reasonJa: "保存先(Upstash)から地力レーティングを読み出せませんでした(レーティングが無いという意味ではありません)。1分ほど待って再読み込みしてください。" };
          } else if (!ratings || !ratings.available || !ratings.byTeam) {
            rkBody = { ok: true, available: false, reasonJa: `地力レーティングは、次の朝の学習(${learnedComp.learnedCompetitionCount()}大会×5シーズンの実試合からの初回学習)のあとに公開されます。でっち上げの暫定値は出しません。` };
          } else {
            const prevRanks = (prev && prev.ranks) || {};
            const jaByEnLc = new Map(CLUB_UNIVERSE.map((c) => [c.nameEn.toLowerCase(), c.nameJa]));
            let trackedMapForNames = null;
            try { trackedMapForNames = await teamKnowledge.ensureMap(false); } catch (e) { trackedMapForNames = null; }
            const trackedJaOf = (id) => { const tk = trackedMapForNames && trackedMapForNames.get(Number(id)); return (tk && tk.nameJa && tk.nameJa !== tk.nameEn) ? tk.nameJa : null; };
            // v55: レーティング本体に名前が無い(または一部欠けている)場合、
            // 日次巡回・自動取得の採集名簿(learn:teamnames)から補完する
            // (本番で「チームID 211」と表示された問題の自己回復経路)
            const namesById = ratings.namesById || {};
            let teams = Object.entries(ratings.byTeam)
              .map(([id, t]) => ({
                id: Number(id),
                name: namesById[id] || `チームID ${id}`,
                att: t.att, def: t.def,
                strength: Math.round((t.att + t.def) * 1000) / 1000,
                matches: t.n,
              }))
              .sort((a, b) => b.strength - a.strength)
              .slice(0, 50);
            // 表示対象50件に名前の無いクラブがあれば、採集名簿で埋める(部分欠けにも効く)
            if (teams.some((t) => String(t.name).startsWith("チームID "))) {
              const collectedNames = (await upstashGetJSON("learn:teamnames").catch(() => null)) || {};
              teams = teams.map((t) => (String(t.name).startsWith("チームID ") && collectedNames[t.id])
                ? { ...t, name: collectedNames[t.id] } : t);
            }
            // 表示対象50件のうち、名前がまだ無い件数(全191件ではなく画面に出る分だけを数える)
            const unnamedCount = teams.filter((t) => String(t.name).startsWith("チームID ")).length;
            // ---- v55: 名前の即時自己回復 ----
            //   名前が無いIDは、API-Footballの /teams?id= で正式名を1回だけ裏で取得して
            //   learn:teamnames に保存する(推測の静的対応表は使わない=でっち上げ防止)。
            //   ・裏で実行(この応答はブロックしない。方針⑥)
            //   ・二重実行はロック(2時間)で防止。取得は表示対象の不明ID(最大50件)のみ
            //   ・利用者の重い処理予算には数えない(runInBackgroundCtx)
            if (unnamedCount > 0 && UPSTASH_ENABLED) {
              const missingIds = teams.filter((t) => String(t.name).startsWith("チームID ")).map((t) => t.id).slice(0, 50);
              runInBackgroundCtx(async () => {
                const lock = await upstashCmd(["SET", "learn:teamnames:fill:lock", "1", "NX", "EX", "7200"]).catch(() => null);
                if (lock !== "OK") return; // 誰かが実行中/直近に実行済み
                const merged = (await upstashGetJSON("learn:teamnames").catch(() => null)) || {};
                let fetched = 0;
                for (const id of missingIds) {
                  if (merged[id]) continue;
                  try {
                    // jobCall: 裏の保守作業なので、利用者用の予約枠には手を付けない
                    const resp = await callApiFootball("/teams", { id }, { jobCall: true });
                    const nm = resp && resp.response && resp.response[0] && resp.response[0].team && resp.response[0].team.name;
                    if (nm) { merged[id] = nm; fetched++; }
                  } catch (e) { /* 取れないIDは次の機会に(推測で埋めない) */ }
                }
                if (fetched) {
                  await upstashSetJSON("learn:teamnames", merged);
                  cacheSet("ratings:rankings:public", undefined, 1); // 次のアクセスで名前つきを再構築
                }
                console.log(`[ratings] チーム名の自動取得: ${fetched}/${missingIds.length}件`);
              });
            }
            const teamsRanked = teams
              .map((t, i) => {
                const rank = i + 1;
                const prevRank = prevRanks[t.id];
                return {
                  rank,
                  ...t,
                  // v104.1(総点検): 名前で引けないとき(提供元の表記がこのアプリの表記と違うクラブ=
                  //   "Bayern München" "FC Porto" "Kashima" など)は、チームIDから追跡中クラブの日本語名を引く。
                  //   本番で、これらのクラブだけ日本語名が null(英語の表記のまま表示)になっていた。
                  nameJa: jaByEnLc.get(String(t.name).toLowerCase()) || trackedJaOf(t.id) || null,
                  // ↑↓: 前週スナップショットとの差(前週が無い/圏外はnull=「—」表示)
                  move: Number.isFinite(prevRank) ? prevRank - rank : null,
                };
              });
            rkBody = {
              ok: true, available: true,
              updatedAt: ratings.builtAt || null,
              matchesUsed: ratings.matchesUsed || null,
              teamsRated: ratings.teamsRated || teams.length,
              prevWeekKey: (prev && prev.weekKey) || null,
              teams: teamsRanked,
              noteJa: `${learnedComp.ratingsScopeJa()}の実試合${ratings.matchesUsed ? `(${ratings.matchesUsed}試合)` : ""}から、各クラブの攻撃力と守備力をAIが学習した結果です(Dixon-Coles法・時間減衰つき・毎日更新)。強さ=攻撃力+守備力。順位の↑↓は前週との比較です。主観のランキングではなく、すべて実測データからの機械的な計算で、人手の調整は入っていません。${Number.isFinite(ratings.minMatches) ? `対象は、このデータの中に${ratings.minMatches}試合以上の実績があり、かつ他の対象クラブと十分に対戦しているクラブだけです(数試合だけの記録から地力を断定しないため)。` : ""}${unnamedCount > 0 ? `※一部クラブ(${unnamedCount}件)の名前を提供元から自動取得しています。数分後に再読み込みすると表示されます。` : ""}`,
            };
          }
        }
        // v55: 名前の自動取得中は3分キャッシュ(数分で名前つきに切り替わる)。通常は30分。v97: 読めなかった結果は60秒。
        cacheSet("ratings:rankings:public", rkBody, rkReadFailed ? 60 * 1000 : (rkBody && rkBody.available && /自動取得/.test(rkBody.noteJa || "")) ? 3 * 60 * 1000 : 30 * 60 * 1000);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=300" });
        res.end(JSON.stringify(rkBody));
        return;
      }
      // ---- 2026年8月18日・v54「対決の全国ランキング」: TOP20+自分の順位 ----
      //   TOP20は5分キャッシュ(全訪問者で共有)。自分の順位は2コマンド/回。
      if (pathname === "/api/duel/leaderboard") {
        let top = cacheGet("duel:lb:top:public");
        if (top === undefined) {
          if (!UPSTASH_ENABLED) {
            top = { available: false, reasonJa: "保存先(Upstash)が未設定のため、ランキングはまだありません。" };
          } else {
            try {
              const z = (await upstashCmd(["ZREVRANGE", duelLb.LB_ALLTIME_KEY, "0", "19", "WITHSCORES"])) || [];
              const rows = [];
              for (let i = 0; i + 1 < z.length; i += 2) rows.push({ playerId: z[i], wins: Number(z[i + 1]) });
              // v97: 上位20人の記録を1件ずつ GET → MGET 1回(失敗はそのまま catch へ=「一時的に失敗」として60秒キャッシュ)
              const players = rows.length ? await upstashMGetJSONStrict(rows.map((r) => `${duelLb.PLAYER_KEY_PREFIX}${r.playerId}`)) : [];
              const total = await upstashCmd(["ZCARD", duelLb.LB_ALLTIME_KEY]).catch(() => null);
              top = {
                available: true,
                totalPlayers: Number.isFinite(Number(total)) ? Number(total) : rows.length,
                top: rows.map((r, i) => {
                  const pl = players[i] || {};
                  return {
                    rank: i + 1,
                    nickname: duelLb.sanitizeNickname(pl.nickname) || "名無しのファン",
                    wins: r.wins, d: pl.d ?? null, l: pl.l ?? null, n: pl.n ?? null,
                    hitRatePct: pl.n ? Math.round((pl.userHits / pl.n) * 1000) / 10 : null,
                  };
                }),
                noteJa: "AI撃破数(自分は的中・AIは外れ、の試合数)の通算ランキングです。予想はキックオフ1分前までにサーバーへ登録された分だけが集計され、後出しはできません。アカウントが無いため複数端末での参加は仕組み上防げません(遊びとしてお楽しみください)。",
              };
            } catch (e) {
              top = { available: false, reasonJa: "ランキングの読み出しに一時的に失敗しました。しばらくして再度お試しください。" };
            }
          }
          cacheSet("duel:lb:top:public", top, (top && top.available) ? 5 * 60 * 1000 : 60 * 1000);
        }
        // 自分の順位(playerId付きのときだけ・キャッシュしない)
        let me = null;
        const meId = String(parsed.searchParams.get("player") || "");
        if (UPSTASH_ENABLED && /^[a-z0-9][a-z0-9-]{7,39}$/.test(meId)) {
          try {
            const rank = await upstashCmd(["ZREVRANK", duelLb.LB_ALLTIME_KEY, meId]);
            if (rank !== null && rank !== undefined) {
              const pl = await upstashGetJSON(`${duelLb.PLAYER_KEY_PREFIX}${meId}`).catch(() => null);
              me = {
                rank: Number(rank) + 1,
                nickname: (pl && duelLb.sanitizeNickname(pl.nickname)) || "名無しのファン",
                wins: pl ? pl.w : null, d: pl ? pl.d : null, l: pl ? pl.l : null, n: pl ? pl.n : null,
              };
            }
          } catch (e) { /* 自分の順位は付加情報 */ }
        }
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ ok: true, ...top, me }));
        return;
      }
      // ---- 2026年8月18日・v53「AIと予想対決」: 過去の対決の答え合わせ ----
      //   端末内に保存された自分の予想(fixtureId)を、保存済みの予測記録と照合する。
      //   Redisの読み出しのみ・最大30件・確定した結果は60分キャッシュ(結果は不変)。
      if (pathname === "/api/duel/results") {
        const idsParam = String(parsed.searchParams.get("ids") || "");
        const ids = idsParam.split(",").map((x) => x.trim()).filter((x) => /^\d{1,12}$/.test(x)).slice(0, 30);
        if (!ids.length) {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, reason: "no_ids", messageJa: "照合する試合IDがありません。" }));
          return;
        }
        const results = {};
        for (const id of ids) {
          const dKey = `duel:res:${id}`;
          let entry = cacheGet(dKey);
          if (entry === undefined) {
            const rec = UPSTASH_ENABLED ? await upstashGetJSON(`learn:ownpred:${id}`).catch(() => null) : null;
            entry = rec ? {
              found: true,
              resolved: rec.resolved === true,
              aiPick: rec.predictedWinner || null,
              // v103 ★6: 公式の予想を直前版に更新した試合の、朝の予想(端末に「ピックした時点の AI の予想」が残っていない古い対決の照合用)
              aiPickMorning: (rec.morning && rec.morning.predictedWinner) || null,
              actualWinner: rec.resolved === true ? (rec.actualWinner || null) : null,
              actualScore: (rec.resolved === true && rec.actualScore && Number.isFinite(Number(rec.actualScore.home)))
                ? `${rec.actualScore.home}-${rec.actualScore.away}` : null,
              official: rec.official !== undefined ? rec.official !== false
                : classifyFixtureOfficial(rec.league, rec.homeTeamEn, rec.awayTeamEn).official,
              homeEn: rec.homeTeamEn || null, awayEn: rec.awayTeamEn || null,
              kickoff: rec.kickoff || null,
            } : { found: false };
            // 確定結果は変わらないので長め、未確定・未発見は短めにキャッシュ
            cacheSet(dKey, entry, entry.found && entry.resolved ? 60 * 60 * 1000 : 5 * 60 * 1000);
          }
          results[id] = entry;
        }
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=60" });
        res.end(JSON.stringify({ ok: true, results }));
        return;
      }
      // ---- 2026年8月18日・v48: 週間AIダイジェスト(読み出しのみ・10分キャッシュ) ----
      //   中身は日次学習が週1回生成して保存したJSON。ここでは計算しない(方針⑥)。
      if (pathname === "/api/digest/latest") {
        const digCached = cacheGet("digest:latest:public");
        if (digCached) {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=120" });
          res.end(JSON.stringify(digCached));
          return;
        }
        let dBody;
        if (!UPSTASH_ENABLED) {
          dBody = { ok: true, available: false, reasonJa: "保存先(Upstash)が未設定のため、ダイジェストはまだありません。" };
        } else {
          // v97: 「読めなかった」を「まだ無い」と言わない・10分キャッシュしない
          let dig = null, digReadFailed = false;
          try { dig = await upstashGetJSONOrThrow("learn:digest:latest"); } catch (e) { digReadFailed = true; }
          dBody = digReadFailed
            ? { ok: true, available: false, readFailed: true, reasonJa: "保存先(Upstash)からダイジェストを読み出せませんでした(ダイジェストが無いという意味ではありません)。1分ほど待って再読み込みしてください。" }
            : dig
              ? { ok: true, available: true, digest: dig }
              : { ok: true, available: false, reasonJa: "最初のダイジェストは、次の毎朝の学習のあとに自動生成されます(直前の1週間分)。以降は毎週月曜に新しい週のぶんへ更新されます。" };
        }
        cacheSet("digest:latest:public", dBody, dBody.readFailed ? 60 * 1000 : 10 * 60 * 1000);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=120" });
        res.end(JSON.stringify(dBody));
        return;
      }
      // ---- 2026年8月18日・v48: 推しクラブ(マイクラブ)の要約 ----
      //   Redisの読み出しのみ(答え合わせ済み記録・保留中の予測・調査ファイル)。
      //   対象は予測対象100クラブに限定し、クラブごとに10分キャッシュする。
      //   新しい計算・API-Football呼び出しは一切発生しない(方針⑥)。
      if (pathname === "/api/club/summary") {
        const clubParam = parsed.searchParams.get("club") || "";
        const club = discussMultiStep.resolveUniverseClub(clubParam);
        if (!club) {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, reason: "unknown_club", messageJa: "このクラブは予測対象の追跡172クラブの中に見つかりませんでした。" }));
          return;
        }
        const csCacheKey = `clubsummary:${club.nameEn.toLowerCase()}`;
        const csCached = cacheGet(csCacheKey);
        if (csCached) {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=120" });
          res.end(JSON.stringify(csCached));
          return;
        }
        let csBody;
        let pendingRecsReadFailed = false; // v97
        if (!UPSTASH_ENABLED) {
          csBody = { ok: true, clubEn: club.nameEn, clubJa: club.nameJa, available: false, reasonJa: "保存先(Upstash)が未設定のため、このクラブの記録はまだありません。" };
        } else {
          try {
            // 共有キャッシュ: 全クラブで同じ2つの一覧を使い回す(10分に1回だけ読む)
            let recentRecs = cacheGet("clubsummary:recentrecs");
            if (recentRecs === undefined) {
              const raw = (await upstashCmd(["LRANGE", "learn:ownpred:recent", "-300", "-1"]).catch(() => [])) || [];
              recentRecs = raw.map((x) => { try { return typeof x === "object" ? x : JSON.parse(x); } catch (e) { return null; } }).filter((r) => r && r.resolved);
              cacheSet("clubsummary:recentrecs", recentRecs, 10 * 60 * 1000);
            }
            let pendingRecs = cacheGet("clubsummary:pendingrecs");
            if (pendingRecs === undefined) {
              const pendingIds = (await upstashCmd(["LRANGE", "learn:ownpred:pending", "-40", "-1"]).catch(() => [])) || [];
              // v97: 40件の GET → MGET 1回(読めなかった場合は空のまま・この結果は下で短くキャッシュ)
              let got = [];
              try { got = pendingIds.length ? await upstashMGetJSONStrict(pendingIds.map((id) => `learn:ownpred:${id}`)) : []; }
              catch (e) { got = []; pendingRecsReadFailed = true; }
              pendingRecs = got.filter(Boolean);
              // v49: 保留中の予測は日次学習でしか増えないため、30分キャッシュで十分。
              // (10分だと最悪 40GET×144回/日=5,760コマンドとUpstash無料枠1万/日の
              //  半分を食い得た。30分なら最悪1,920コマンドで安全圏。方針⑥にも適合)
              cacheSet("clubsummary:pendingrecs", pendingRecs, pendingRecsReadFailed ? 60 * 1000 : 30 * 60 * 1000);
            }
            const nameLc = club.nameEn.toLowerCase();
            // 第9次監査(v49)の修正: 記録のチーム名は「予測対象クラブ側=このアプリの
            // 表記」「相手側=API-Footballの表記」が混在する(例: Bayern Munich と
            // Bayern München)。originTeamEn(その予測を作った対象クラブ名=必ず
            // このアプリの表記)も照合しないと、表記が違うクラブは自分の予測すら
            // 「0件」に見えてしまう。
            // v104.1(総点検): 記録にチームIDがあり(v98以降)、このクラブの保存済みIDも分かるときは、IDで照合する。
            //   名前だけの照合は、同じ名前の別クラブ(例: ブラジルの州リーグの「Porto」)の試合を
            //   このクラブ(FC Porto)の成績に混ぜてしまう。originTeamEn(=このクラブを対象に作った予測)は
            //   必ずこのアプリの表記なので、従来どおり名前で照合してよい。
            let clubTeamId = null;
            try { await teamKnowledge.ensureMap(false); clubTeamId = teamKnowledge.staticTeamIdOf(club.nameEn); } catch (e) { clubTeamId = null; }
            const involves = (r) => {
              if (String(r.originTeamEn || "").toLowerCase() === nameLc) return true;
              const hid = Number.isFinite(Number(r.homeTeamId)) && r.homeTeamId !== null ? Number(r.homeTeamId) : null;
              const aid = Number.isFinite(Number(r.awayTeamId)) && r.awayTeamId !== null ? Number(r.awayTeamId) : null;
              if (clubTeamId !== null && hid !== null && aid !== null) return hid === clubTeamId || aid === clubTeamId;
              return String(r.homeTeamEn || "").toLowerCase() === nameLc || String(r.awayTeamEn || "").toLowerCase() === nameLc;
            };

            const mine = recentRecs.filter(involves);
            const hits = mine.filter((r) => r.correct === true);
            const isOfficialRec = (r) => (r.official !== undefined
              ? r.official !== false
              : classifyFixtureOfficial(r.league, r.homeTeamEn, r.awayTeamEn).official);
            const officialMine = mine.filter(isOfficialRec);
            const officialHits = officialMine.filter((r) => r.correct === true);
            const last = mine.slice()
              .sort((a, b) => String(b.resolvedAt || "").localeCompare(String(a.resolvedAt || "")))
              .slice(0, 5)
              .map((r) => ({
                kickoff: r.kickoff || null,
                homeEn: r.homeTeamEn || null, awayEn: r.awayTeamEn || null,
                homeTeamId: teamIdOrNull(r.homeTeamId), awayTeamId: teamIdOrNull(r.awayTeamId), // v104.6
                predictedJa: r.predictedWinner === "home" ? `${r.homeTeamEn || "ホーム"}勝利` : r.predictedWinner === "away" ? `${r.awayTeamEn || "アウェイ"}勝利` : "引き分け",
                actualScore: (r.actualScore && Number.isFinite(Number(r.actualScore.home))) ? `${r.actualScore.home}-${r.actualScore.away}` : null,
                correct: r.correct === true,
                official: isOfficialRec(r),
              }));

            // このクラブの「次の予測」(保留中の予測のうち、未来で最も近いもの)
            const nowMs = Date.now();
            const nexts = pendingRecs
              .filter((r) => !r.resolved && involves(r) && r.kickoff && Date.parse(r.kickoff) > nowMs)
              .sort((a, b) => String(a.kickoff).localeCompare(String(b.kickoff)));
            const nx = nexts[0] || null;
            const nextPrediction = nx ? {
              kickoff: nx.kickoff,
              homeEn: nx.homeTeamEn || null, awayEn: nx.awayTeamEn || null,
              homeTeamId: teamIdOrNull(nx.homeTeamId), awayTeamId: teamIdOrNull(nx.awayTeamId), // v104.6
              predictedJa: nx.predictedWinner === "home" ? `${nx.homeTeamEn || "ホーム"}勝利` : nx.predictedWinner === "away" ? `${nx.awayTeamEn || "アウェイ"}勝利` : "引き分け",
              predictedScoreline: (nx.predictedScoreline && (scorelineOutcome(nx.predictedScoreline) === nx.predictedWinner)) ? nx.predictedScoreline : null,
              official: nx.official !== undefined ? nx.official !== false : classifyFixtureOfficial(nx.league, nx.homeTeamEn, nx.awayTeamEn).official,
            } : null;

            // 調査ファイル(毎晩の学習で蓄積した実測)から、新しいものだけを出す
            let condition = null;
            try {
              const d = await clubDossier.getDossier(club.nameEn);
              if (d && d.sections) {
                const ageH = (sec) => { const t = sec && sec.computedAt ? new Date(sec.computedAt).getTime() : NaN; return Number.isFinite(t) ? Math.round((Date.now() - t) / 3600000) : null; };
                const fresh = (sec, limitH) => { const a = ageH(sec); return sec && a !== null && a <= limitH; };
                condition = {
                  standings: fresh(d.sections.standings, 168) && d.sections.standings.position !== null
                    ? { position: d.sections.standings.position, points: d.sections.standings.points ?? null, agoDays: Math.round(ageH(d.sections.standings) / 24) } : null,
                  injuries: fresh(d.sections.injuries, 72)
                    ? { count: d.sections.injuries.injuryCount ?? null, players: (d.sections.injuries.injuredPlayers || []).slice(0, 3), agoHours: ageH(d.sections.injuries) } : null,
                  form: fresh(d.sections.form, 72) && Number.isFinite(d.sections.form.currentFormScore)
                    ? { score: d.sections.form.currentFormScore, agoHours: ageH(d.sections.form) } : null,
                };
                if (!condition.standings && !condition.injuries && !condition.form) condition = null;
              }
            } catch (e) { /* 調査ファイルが無くても他の実測は返す */ }

            csBody = {
              ok: true, available: true,
              clubEn: club.nameEn, clubJa: club.nameJa, country: club.country, rank: club.rank,
              teamId: teamIdOrNull(clubTeamId), // v104.6: このクラブの番号(保存済みの照合表から。分からなければ null = 印は出さない)
              record: {
                n: mine.length, hits: hits.length,
                hitRatePct: mine.length ? Math.round((hits.length / mine.length) * 1000) / 10 : null,
                official: { n: officialMine.length, hits: officialHits.length, hitRatePct: officialMine.length ? Math.round((officialHits.length / officialMine.length) * 1000) / 10 : null },
                last,
                noteJa: mine.length ? null : "このクラブの答え合わせ済み予測はまだありません(予測対象に入り次第、ここに実測が並びます)。",
              },
              nextPrediction,
              // v97: 保留中の予測を読めなかった(次の予測が「無い」のではなく「読めなかった」)
              nextPredictionReadFailed: pendingRecsReadFailed,
              condition,
            };
          } catch (e) {
            csBody = { ok: true, clubEn: club.nameEn, clubJa: club.nameJa, available: false, reasonJa: "記録の読み出しに一時的に失敗しました。しばらくして再度お試しください。" };
          }
        }
        // v49: 一時的な読み出し失敗を10分も固定表示しない(失敗時だけ2分で再挑戦)。v97: 一部読めなかった結果は60秒。
        cacheSet(csCacheKey, csBody, pendingRecsReadFailed ? 60 * 1000 : (csBody && csBody.available === false && UPSTASH_ENABLED) ? 2 * 60 * 1000 : 10 * 60 * 1000);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=120" });
        res.end(JSON.stringify(csBody));
        return;
      }
      if (pathname === "/api/reflections") {
        // ---- 2026年8月18日・「AIの反省」を独立したコンテンツにする ----
        //   外れを自分から見せる予想サイトはほとんど無い。このAIの差別化の核。
        //   中身は learn:ownpred:recent(答え合わせ済みの自社予測)の読み出しだけで、
        //   理由は答え合わせ時に実測データから機械的に分類したもの
        //   (contextualFailureReasons / failureReasons)。ここでLLMは呼ばない。
        //   トップページの全訪問者が読むため、10分キャッシュ(Redisは10分に1回)。
        const refCached = cacheGet("reflections:public");
        if (refCached) {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=120" });
          res.end(JSON.stringify(refCached));
          return;
        }
        let body;
        if (!UPSTASH_ENABLED) {
          body = { ok: true, available: false, reasonJa: "保存先(Upstash)が未設定のため、答え合わせの記録がありません。" };
        } else {
          try {
            // v92: 表示窓の大きさに名前を付ける(値は従来どおり300。v86で保存2000件・表示300件と意図的に分けた)
            const REFLECTIONS_WINDOW = 300;
            const raw = (await upstashCmd(["LRANGE", "learn:ownpred:recent", String(-REFLECTIONS_WINDOW), "-1"])) || [];
            const recs = raw.map((x) => { try { return typeof x === "object" ? x : JSON.parse(x); } catch (e) { return null; } })
              .filter((r) => r && r.resolved);
            recs.sort((a, b) => String(b.resolvedAt || "").localeCompare(String(a.resolvedAt || "")));
            const misses = recs.filter((r) => r.correct === false);
            const hits = recs.filter((r) => r.correct === true);
            // ---- 2026年8月18日: 公式戦と親善・2軍(参考)を分けて数える ----
            //   親善試合は主力を休ませるためプロでも当てられない。混ぜて集計すると
            //   実力より低い的中率に見える(本番実測: 全体42%)。
            //   旧記録には official フラグが無いので、リーグ名・チーム名から判定する。
            const isOfficialRec = (r) => (r.official !== undefined
              ? r.official !== false
              : classifyFixtureOfficial(r.league, r.homeTeamEn, r.awayTeamEn).official);
            const officialRecs = recs.filter(isOfficialRec);
            const officialHits = officialRecs.filter((r) => r.correct === true);
            // ---- v53「的中ストリーク」: 公式戦の連続的中(現在と、保存窓内の最長) ----
            //   recsは新しい順に整列済み。現在のストリーク=先頭からcorrect===trueが続く数。
            //   最長は保存されている範囲(直近最大300件)内の実測で、その旨を明記する。
            let streakCurrent = 0;
            for (const r of officialRecs) { if (r.correct === true) streakCurrent++; else break; }
            let streakBest = 0, run = 0;
            for (let i = officialRecs.length - 1; i >= 0; i--) { // 古い順に走査
              run = officialRecs[i].correct === true ? run + 1 : 0;
              if (run > streakBest) streakBest = run;
            }
            const reasonTally = new Map();
            const items = misses.slice(0, 6).map((r) => {
              const reasons = [];
              (Array.isArray(r.contextualFailureReasons) ? r.contextualFailureReasons : []).forEach((x) => {
                if (x && x.labelJa) reasons.push({ labelJa: String(x.labelJa), detailJa: String(x.detail || "") });
              });
              // v105.1: 古い数え方の「データ不足」(止まっているクラブElo・得点ランキングに該当なし、だけが理由)は出さない
              predictionModel.countableFailureReasons(r.failureReasons).forEach((x) => {
                if (x && x.labelJa && reasons.length < 3) reasons.push({ labelJa: String(x.labelJa), detailJa: String(x.detail || x.detailJa || "") });
              });
              const clsOfficial = isOfficialRec(r);
              const clsLearned = learnedComp.isLearnedRecord(r);
              return {
                official: clsOfficial,
                // v62: 学習していない大会の外れは、その旨を添える(実力の評価とは分ける)
                learnedCompetition: clsLearned,
                unlearnedJa: clsLearned ? null
                  : (r.learnedReasonJa || learnedComp.classifyLearnedCompetition(r.leagueId, r.league).reasonJa),
                referenceJa: clsOfficial ? null
                  : (r.officialReasonJa || classifyFixtureOfficial(r.league, r.homeTeamEn, r.awayTeamEn).reasonJa || "参考扱いの試合です"),
                homeEn: r.homeTeamEn || null, awayEn: r.awayTeamEn || null, league: r.league || null,
                leagueId: leagueIdOrNull(r.leagueId), // v104.5: 大会の番号(印を出すため)
                homeTeamId: teamIdOrNull(r.homeTeamId), awayTeamId: teamIdOrNull(r.awayTeamId), // v104.6: クラブの番号(印を出すため。v98 より前の記録は null)
                kickoff: r.kickoff || null, resolvedAt: r.resolvedAt || null,
                predictedJa: r.predictedWinner === "home" ? `${r.homeTeamEn || "ホーム"}勝利` : r.predictedWinner === "away" ? `${r.awayTeamEn || "アウェイ"}勝利` : "引き分け",
                // 2026年8月18日: 修正前に保存された記録には、予想勝敗と矛盾する
                // スコア(ホーム勝利なのに1-1等)が入っていることがある。
                // 矛盾したスコアは1行表示では誤解しか生まないため出さない
                // (新しい記録は保存時点で整合している)。
                predictedScoreline: (r.predictedScoreline
                  && (scorelineOutcome(r.predictedScoreline) === r.predictedWinner))
                  ? r.predictedScoreline : null,
                actualJa: r.actualWinner === "home" ? `${r.homeTeamEn || "ホーム"}勝利` : r.actualWinner === "away" ? `${r.awayTeamEn || "アウェイ"}勝利` : "引き分け",
                actualScore: (r.actualScore && Number.isFinite(Number(r.actualScore.home))) ? `${r.actualScore.home}-${r.actualScore.away}` : null,
                reasons: reasons.slice(0, 3),
                noReasonJa: reasons.length ? null
                  : "この試合については、原因を特定できる実測データ(監督交代・布陣変更・xGの食い違いなど)が見つかりませんでした。分類できない外れがあることも正直に残します。",
              };
            });
            // 理由の集計(機械的な分類の合計。作文ではない)
            misses.forEach((r) => {
              [...(r.contextualFailureReasons || []), ...predictionModel.countableFailureReasons(r.failureReasons)].forEach((x) => {
                if (x && x.labelJa) reasonTally.set(x.labelJa, (reasonTally.get(x.labelJa) || 0) + 1);
              });
            });
            const topReasons = [...reasonTally.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4)
              .map(([labelJa, count]) => ({ labelJa, count }));
            // ---- v103.1(利用者の決定 12/12): 見出しの的中率は「直近30日」(+直近1週間・引き分けの割合) ----
            //   毎日の学習が答え合わせのあとに保存した小さな集計(learning/headlineStats.js)を読むだけ(GET 1回)。
            //   まだ無い・読めないときは available:false(画面は、これまでの直近300件の見出しのまま)。
            //   下の直近300件の数字(officialSummary・learnedSummary・外した試合の一覧)は、これまでどおり返す。
            let headline;
            try { headline = headlineStatsLib.summarizeHeadline(await upstashGetJSONOrThrow(headlineStatsLib.HEADLINE_KEY)); }
            catch (e) { headline = { available: false, readFailed: true, reasonJa: "直近30日の集計を読み出せませんでした(0件だったのではなく、測れていません)。" }; }
            // v105 L/N: 予想スタメン・得点者の答え合わせ(直近30日)。毎日の学習が保存した小さな集計を読むだけ(GET 1回)
            let v105ChecksView = null;
            try {
              const doc = await upstashGetJSONOrThrow(v105ChecksLib.V105_CHECKS_KEY);
              v105ChecksView = (doc && doc.v === 1) ? doc : null;
            } catch (e) { v105ChecksView = null; }
            body = {
              ok: true, available: recs.length > 0,
              headline,
              v105Checks: v105ChecksView,
              resolvedCount: recs.length, hitCount: hits.length, missCount: misses.length,
              streak: {
              official: {
                current: streakCurrent,
                best: streakBest,
                windowN: officialRecs.length,
                noteJa: `連続的中は保存済みの直近${officialRecs.length}件の公式戦の実測です。`,
              },
            },
            officialSummary: {
                n: officialRecs.length,
                hits: officialHits.length,
                hitRatePct: officialRecs.length ? Math.round((officialHits.length / officialRecs.length) * 1000) / 10 : null,
                referenceN: recs.length - officialRecs.length,
                // ---- v92(2026年9月18日・利用者の承認「開示だけ追加」): この成績の「窓」を明記する ----
                //   上の数字は LRANGE -300 -1、つまり答え合わせ済み予測の**直近300件**だけの
                //   ローリング窓(累計ではない)。古い記録は窓から抜けるため、的中数が前日より
                //   減ることが正常に起きる(2026年9月12→13日の実測: 173→168)。連続的中の行だけが
                //   窓を開示していて見出しには無かったため、訪問者が「これまでの全成績」と読める
                //   状態だった。数字・集計は一切変えず、開示の1文だけを足す。
                windowSize: REFLECTIONS_WINDOW,
                windowN: recs.length,
                windowNoteJa: `答え合わせ済みの直近${recs.length}件(公式戦${officialRecs.length}件)の成績です。古い試合から順に入れ替わります(累計ではありません)。`,
                noteJa: "公式戦のみの成績です。親善試合・2軍戦は主力を休ませるため予測が難しく、参考扱いとして分けています(予想自体は出し続けています)。",
                // ---- v70(2026年8月28日・利用者のご要望): 「何対何」まで当てたかを別枠で数える ----
                //   上のhitRatePctは勝敗(ホーム勝ち/引き分け/アウェイ勝ち)だけの的中率。
                //   こちらは予想時に保存した「最も可能性の高いスコア」が実スコアと
                //   完全一致した割合。分母は、勝敗予想と整合するスコア予想と実スコアの
                //   両方が残っている公式戦だけ(無い記録を外れ扱いにしない)。
                //   後からスコアを選び直すことはできない(保存済みの予想のみを採点)。
                scoreline: (() => {
                  const gradable = officialRecs.filter((r) => r.predictedScoreline
                    && scorelineOutcome(r.predictedScoreline) === r.predictedWinner
                    && r.actualScore && Number.isFinite(Number(r.actualScore.home)) && Number.isFinite(Number(r.actualScore.away)));
                  const slHits = gradable.filter((r) => r.predictedScoreline === `${r.actualScore.home}-${r.actualScore.away}`);
                  return {
                    n: gradable.length,
                    hits: slHits.length,
                    hitRatePct: gradable.length ? Math.round((slHits.length / gradable.length) * 1000) / 10 : null,
                    noteJa: gradable.length
                      ? "予想時に保存した「最も可能性の高いスコア」が実スコアと完全一致した割合です。勝敗より桁違いに難しく、世界の強い予測モデルでも10%前後が普通です。"
                      : "スコアまで採点できる記録がまだありません(スコア予想と実スコアの両方が保存された試合から自動で数え始めます)。",
                  };
                })(),
              },
              // ---- v62: 学習した大会 / 学習していない大会 を分けて数える ----
              //   学習データがあるのは「学習した大会」だけ(v87③で12→15。v102 ★2 で照合に通った各国リーグを順に追加)。それ以外の大会の予想も出し続けるが、
              //   実力は「同じ条件で測った数字」=学習済み大会の的中率で見る。
              //   参考側の数字も必ず一緒に出す(良く見せるための隠蔽をしない)。
              learnedSummary: (() => {
                const split = learnedComp.accuracySplit(recs, isOfficialRec);
                return {
                  learned: split.learnedOfficial,
                  unlearned: split.unlearnedOfficial,
                  unofficial: split.unofficial,
                  // v102 ★2: 大会の数は決め打ちにしない(保存済みデータセットに入っている大会の数)。画面の「学習した大会(◯大会)」もこの数を使う
                  learnedCount: learnedComp.learnedCompetitionCount(),
                  noteJa: learnedComp.learnedScopeNoteJa(),
                };
              })(),
              items, topReasons,
              honestyJa: "理由は、答え合わせの時点で実測データから機械的に分類したものです。AIが後から言い訳の文章を作っているのではありません。",
              reasonJa: recs.length ? null : "答え合わせが済んだ自社予測がまだありません(試合が終わり次第、自動で増えます)。",
            };
          } catch (e) {
            body = { ok: false, available: false, reasonJa: "答え合わせの記録を読み出せませんでした(0件だったのではなく、測れていません)。" };
          }
        }
        // v85.1(監査): 一時的なUpstash読み出し失敗を10分もキャッシュすると、
        // サーバーが回復した後も全員に「読み出せませんでした」を出し続ける。
        // 失敗応答は60秒だけキャッシュし、正常応答は従来どおり10分にする
        // (/api/club/summary・/api/qa/latest が失敗を短命にしているのと同じ方針)。
        // v103.1: 直近30日の集計だけ読めなかった応答も、60秒で読み直す
        cacheSet("reflections:public", body, (body.ok === false || (body.headline && body.headline.readFailed)) ? 60 * 1000 : 10 * 60 * 1000);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=120" });
        res.end(JSON.stringify(body));
        return;
      }
      if (pathname === "/api/qa/latest") {
        // 自動QAの最新結果(画面の「AIは昨日より賢くなったか」カードが読む)。
        // ---- 2026年8月7日・監査で見つかった規模の問題 ----
        //   このカードはトップページを開いた全員が読む。素で作ると
        //   利用者1人につきRedisを1回使い、10万人規模で無料枠(1日10,000)を
        //   即座に使い切る。中身は1日1回しか変わらないので、
        //   このアプリで最もキャッシュに向いた値だった。
        //   さらに、画面が使わない部分(今日の答えの全文・学習の全段階ログ)を
        //   毎回送っていたため、応答が数十KBになっていた。必要な分だけ返す。
        const qaCached = cacheGet("qa:latest:public");
        if (qaCached) {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=120" });
          res.end(JSON.stringify(qaCached));
          return;
        }
        // v97: 「読めなかった」を「まだ1度も走っていません」と断定しない
        let rep = null, qaReadFailed = false;
        try { rep = UPSTASH_ENABLED ? await upstashGetJSONOrThrow("qa:report:latest") : null; } catch (e) { qaReadFailed = true; }
        const publicBody = rep ? buildPublicQaReport(rep) : qaReadFailed ? {
          ok: false, available: false, readFailed: true,
          reasonJa: "保存先(Upstash)から自動QAの結果を読み出せませんでした(QAが走っていないという意味ではありません)。1分ほど待って再読み込みしてください。",
        } : {
          ok: false, available: false,
          reasonJa: "自動QAはまだ1度も走っていません(毎日の学習が完走した直後に自動で走ります)。",
        };
        // まだ結果が無い状態は、長く覚えない(初回の反映が遅れるため)
        cacheSet("qa:latest:public", publicBody, rep ? 10 * 60 * 1000 : 60 * 1000);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=120" });
        res.end(JSON.stringify(publicBody));
        return;
      }
      if (pathname === "/api/qa/run") {
        // 手動で自動QAを走らせる(保護付き)。異常があればこの中で自己修復まで行う。
        const requiredSecret = process.env.AUTO_COLLECT_SECRET || "";
        if (requiredSecret && parsed.searchParams.get("key") !== requiredSecret) {
          res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: "invalid or missing key" }));
          return;
        }
        // ---- 監査で見つかった穴 ----
        //   AUTO_COLLECT_SECRET を設定していない環境では誰でも叩けてしまい、
        //   1回でRedisを100回以上使う処理を連打できた(隣の2つの
        //   エンドポイントには同じ理由で既に絞りが入っている)。
        //   鍵が無い場合は、1時間に1回だけに絞る。
        if (!requiredSecret && UPSTASH_ENABLED) {
          const lock = await upstashCmd(["SET", "qa:run:openlock", new Date().toISOString(), "NX", "EX", "3600"]).catch(() => null);
          if (lock === null) {
            res.writeHead(429, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({
              ok: false,
              messageJa: "自動QAの手動実行は1時間に1回までです(保存先の無料枠を守るための制限です)。"
                + "最新の結果は /api/qa/latest でいつでも読めます。",
            }));
            return;
          }
        }
        const noRepair = parsed.searchParams.get("repair") === "0";
        const rep = await runAutoQANow({ repairRounds: noRepair ? 0 : 2 });
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(rep));
        return;
      }
      if (pathname === "/api/learning/progress") {
        // v94: 「読めなかった」と「無かった」を区別する(読めなかったら「1度も走っていません」と言わない)
        let prog = null;
        let progReadError = null;
        try { prog = await upstashGetJSONOrThrow("learn:progress"); }
        catch (e) { progReadError = String((e && e.message) || e).slice(0, 160); }
        const lastRebuild = progReadError ? null : await upstashGetJSON("kb:player:index:lastrebuild").catch(() => null);
        const ageSec = prog && prog.at ? Math.round((Date.now() - new Date(prog.at).getTime()) / 1000) : null;
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({
          ok: true,
          available: !!prog,
          readFailed: !!progReadError,
          store: storeStatusSnapshot(),
          reasonJa: prog ? null
            : progReadError
              ? `保存先(Upstash)から進捗を読み出せませんでした(${progReadError})。学習が走っていないという意味ではありません。`
              : "まだ進捗の記録がありません(この機能を入れてから学習が1度も走っていません)。",
          progress: prog || null,
          secondsSinceLastStage: ageSec,
          verdictJa: !prog ? null
            : prog.finished ? `直近の学習は最後まで完了しています(${prog.elapsedSec}秒)。`
              : (ageSec !== null && ageSec > 900
                ? `「${prog.stage}」の段階で ${Math.round(ageSec / 60)}分 止まっています。ここで落ちた可能性が高いです。`
                : `いま「${prog.stage}」の段階を実行中です(開始から${prog.elapsedSec}秒)。`),
          playerIndexLastRebuild: lastRebuild || lastIndexRebuild || null,
          dailyLearningRunning,
        }));
        return;
      }
      // ---- 2026年8月7日・選手データを100クラブぶん集めきる(区切って実行) ----
      //   1回あたり25クラブ(API 50〜100回)。次回は続きから巡回するので、
      //   4回まわせば100クラブすべてが検索対象になる。
      if (pathname === "/api/knowledge/collect-players") {
        const requiredSecret = process.env.AUTO_COLLECT_SECRET || "";
        if (requiredSecret && parsed.searchParams.get("key") !== requiredSecret) {
          res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: "invalid or missing key" }));
          return;
        }
        if (!requiredSecret) {
          const got = await upstashCmd([
            "SET", "kb:universe:playercollectlock", new Date().toISOString(), "NX", "EX", "600",
          ]).catch(() => null);
          if (!got) {
            const last = await upstashGetJSON("kb:universe:lastplayercollect").catch(() => null);
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({
              ok: true, started: false, throttled: true,
              messageJa: "選手データの収集は10分に1回までです(外部APIを使うため)。直前の結果を返します。",
              lastCollect: last || lastPlayerCollect || null,
            }));
            return;
          }
        }
        const r = await collectPlayersNow({ trigger: "manual" });
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({
          ok: true, collected: r.ok === true, result: r,
          messageJa: r.ok
            ? `${r.clubsFetched}クラブ・${r.playersFetched}人を取得し、索引を ${r.indexCount}人(${r.indexClubs}クラブ)に更新しました`
              + `(API ${r.apiRequests}回・${Math.round(r.tookMs / 1000)}秒)。`
              + (r.cursorAfter !== null ? ` 次回は${r.cursorAfter + 1}番目のクラブから続けます。` : "")
            : (r.reasonJa || "収集できませんでした。"),
        }));
        return;
      }
      // ---- 2026年8月7日・保存済みデータから選手索引を作り直す ----
      //   外部API(API-Football)の呼び出しは0回。毎日の学習が止まっていても
      //   これだけで選手検索が復活する。
      if (pathname === "/api/knowledge/rebuild-player-index") {
        const requiredSecret = process.env.AUTO_COLLECT_SECRET || "";
        if (requiredSecret && parsed.searchParams.get("key") !== requiredSecret) {
          res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: "invalid or missing key" }));
          return;
        }
        // シークレット未設定でも外部から連打されないよう、30分に1回に制限する
        // (索引づくりはRedis読み出しが数千回になるため)
        if (!requiredSecret) {
          const got = await upstashCmd([
            "SET", "kb:player:index:rebuildlock", new Date().toISOString(), "NX", "EX", "1800",
          ]).catch(() => null);
          if (!got) {
            const last = await upstashGetJSON("kb:player:index:lastrebuild").catch(() => null);
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({
              ok: true, started: false, throttled: true,
              messageJa: "索引の作り直しは30分に1回までです(保存先への読み出しが数千回になるため)。直前の結果を返します。",
              lastRebuild: last || lastIndexRebuild || null,
            }));
            return;
          }
        }
        const result = await rebuildPlayerIndexNow({ trigger: "manual" });
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({
          ok: true, rebuilt: result.ok === true, result,
          messageJa: result.ok
            ? `保存済みのデータから ${result.count}人 の索引を作り直しました(外部APIの呼び出し 0回・保存先への読み出し ${result.redisReads}回・${result.tookMs}ミリ秒)。`
            : (result.reasonJa || "索引を作り直せませんでした。"),
        }));
        return;
      }
      // ---- 2026年8月7日・「正答率が動かない」調査で必要になった可視化 ----
      //   直前の1回ぶん(pred:autocollect:lastrun)しか外から見えなかったため、
      //   「毎回どうなっているのか」が分からず、原因の切り分けに丸1往復かかった。
      //   直近30回ぶんの実行記録をそのまま返す(保存済みの読み出しのみ)。
      if (pathname === "/api/predictions/autocollect-log") {
        if (!UPSTASH_ENABLED) {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: true, available: false, reasonJa: "保存先(Upstash)が未設定のため、実行記録を読み出せません。", runs: [] }));
          return;
        }
        const raw = (await upstashCmd(["LRANGE", "pred:autocollect:log", "0", "29"]).catch(() => [])) || [];
        const runs = raw.map((s) => { try { return JSON.parse(s); } catch (e) { return null; } }).filter(Boolean);
        const resolvedTotal = runs.reduce((a, r) => a + (Number(r.resolved) || 0), 0);
        const loggedTotal = runs.reduce((a, r) => a + (Number(r.logged) || 0), 0);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({
          ok: true, available: runs.length > 0,
          reasonJa: runs.length ? null : "まだ実行記録がありません。",
          runs,
          summary: {
            runCount: runs.length,
            resolvedTotal, loggedTotal,
            // 記録が答え合わせを上回り続けると、待ち行列は永久に縮まない
            queueGrowingJa: loggedTotal > resolvedTotal
              ? `直近${runs.length}回で 新規記録${loggedTotal}件 > 答え合わせ${resolvedTotal}件 のため、答え合わせ待ちは増える一方です。`
              : `直近${runs.length}回で 答え合わせ${resolvedTotal}件 ≧ 新規記録${loggedTotal}件 のため、待ち行列は縮んでいます。`,
            triggers: runs.reduce((acc, r) => { const k = r.trigger || "unknown"; acc[k] = (acc[k] || 0) + 1; return acc; }, {}),
          },
        }));
        return;
      }
      if (pathname === "/api/fixtures/analysis") {
        const { status, body } = await handleFixtureAnalysis(parsed.searchParams);
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(body));
        return;
      }
      if (pathname === "/api/coach-search") {
        const { status, body } = await handleCoachSearch(parsed.searchParams);
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(body));
        return;
      }
      if (pathname === "/api/accuracy-stats") {
        const { status, body } = await handleAccuracyStatsCached(); // v94: 10分キャッシュ(失敗は60秒)
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(body));
        return;
      }
      if (pathname === "/api/predict-match") {
        if (req.method !== "POST") {
          res.writeHead(405, { "Content-Type": "application/json; charset=utf-8", "Allow": "POST" });
          res.end(JSON.stringify({ ok: false, error: "method not allowed, use POST" }));
          return;
        }
        let parsedBody;
        try {
          parsedBody = await readJsonBody(req);
        } catch (e) {
          res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: e.message }));
          return;
        }
        const { status, body } = await handlePredictMatch(parsedBody);
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(body));
        return;
      }
      // ---- v59「どんな対戦でも1行で分析」 ----
      //   ?q=「A vs B」 または ?home=&away=。保存済みの学習結果だけで答えるため
      //   外部APIは0件・LLMも使わない(予算を一切消費しない)。
      if (pathname === "/api/matchup") {
        const { status, body } = await handleMatchup(parsed.searchParams);
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(body));
        return;
      }
      if (pathname === "/api/match-analysis") {
        // 「AIマッチ分析」カード: ?home=<クラブ名>&away=<クラブ名>(日本語名/英語名どちらも可)。
        // GET(副作用が無い読み取り専用の分析リクエストのため、/api/fixtures/analysis等と
        // 同じくGETに統一)。LLM呼び出しを含む可能性があるため、/api/discussと同じ
        // IPベースの日次予算(tryConsumeLlmBudgetForIp)を関数内部で共有する
        // (ただし予算超過時もエラーにはせず、決定論的な文章にフォールバックする)。
        const maRequestIp = clientKeyFromRequest(req);
        const { status, body } = await handleMatchAnalysis(parsed.searchParams, maRequestIp);
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(body));
        return;
      }
      // ---- 2026年8月18日・v54「対決の全国ランキング」: ピック登録(POST) ----
      //   キックオフ1分前まで。後出しはサーバー時刻+保存済み記録で構造的に拒否。
      if (pathname === "/api/duel/pick") {
        if (req.method !== "POST") {
          res.writeHead(405, { "Content-Type": "application/json; charset=utf-8", "Allow": "POST" });
          res.end(JSON.stringify({ ok: false, error: "method not allowed, use POST" }));
          return;
        }
        let duelBody;
        try {
          duelBody = await readJsonBody(req);
        } catch (e) {
          res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: e.message }));
          return;
        }
        const duelIp = clientKeyFromRequest(req);
        if (!tryConsumeDuelPickForIp(duelIp)) {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, reason: "rate_limited", messageJa: `本日のピック登録が上限(${DUEL_PICKS_PER_IP_PER_DAY}件)に達しました。日付が変わるとまた登録できます。` }));
          return;
        }
        if (!UPSTASH_ENABLED) {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, reason: "no_storage", messageJa: "保存先(Upstash)が未設定のため、ランキング参加は利用できません。" }));
          return;
        }
        const b = duelBody || {};
        // 対象試合の記録を読む(キックオフ・解決済みかの判定に使う)
        const duelRecord = /^\d{1,12}$/.test(String(b.fixtureId || ""))
          ? await upstashGetJSON(`learn:ownpred:${b.fixtureId}`).catch(() => null)
          : null;
        const v = duelLb.validatePick({
          playerId: b.playerId, nickname: b.nickname, fixtureId: b.fixtureId,
          pick: b.pick, record: duelRecord, nowMs: Date.now(),
        });
        if (!v.ok) {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, reason: v.reason, messageJa: v.messageJa }));
          return;
        }
        const stored = await duelLb.storePick({ upstashCmd }, {
          playerId: b.playerId, nickname: b.nickname, fixtureId: b.fixtureId,
          pick: b.pick, nowMs: Date.now(),
          aiPick: duelRecord ? duelRecord.predictedWinner : null, // v103 ★6: ピックした時点の AI の公式の予想(採点はこれと比べる)
        });
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(stored.ok
          // v103 ★6: サーバーが残した「選んだ時点の AI の公式の予想」も返す(端末の対戦成績が、ランキングの採点と同じ相手で数えられるように)
          ? { ok: true, registered: true, noteJa: stored.closesAtNote, ...(stored.aiPick ? { aiPick: stored.aiPick } : {}) }
          : { ok: false, reason: stored.reason, messageJa: stored.messageJa }));
        return;
      }
      if (pathname === "/api/discuss") {
        if (req.method !== "POST") {
          res.writeHead(405, { "Content-Type": "application/json; charset=utf-8", "Allow": "POST" });
          res.end(JSON.stringify({ ok: false, error: "method not allowed, use POST" }));
          return;
        }
        let parsedBody;
        try {
          parsedBody = await readJsonBody(req);
        } catch (e) {
          res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: e.message }));
          return;
        }
        const discussClientIp = clientKeyFromRequest(req);
        const { status, body } = await handleDiscuss(parsedBody, discussClientIp);
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(body));
        return;
      }
      // ---- v104 ④: 流れる表示(NDJSON ストリーム)。中身は /api/discuss と同じ handleDiscuss ----
      //   1行1イベント: {t:"status",key,ja} / {t:"delta",text} / {t:"reset"} / {t:"final",status,body} / {t:"error",message}
      //   画面側は fetch + ReadableStream で読む(EventSource は POST を送れないため)。失敗時は画面が
      //   従来の /api/discuss へ自動で戻る。
      if (pathname === "/api/discuss/stream") {
        if (req.method !== "POST") {
          res.writeHead(405, { "Content-Type": "application/json; charset=utf-8", "Allow": "POST" });
          res.end(JSON.stringify({ ok: false, error: "method not allowed, use POST" }));
          return;
        }
        let parsedBody;
        try {
          parsedBody = await readJsonBody(req);
        } catch (e) {
          res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: e.message }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-cache, no-store", "X-Accel-Buffering": "no", "Connection": "keep-alive" });
        let closed = false;
        res.on("close", () => { closed = true; });
        const writeEvent = (ev) => { if (closed) return; try { res.write(JSON.stringify(ev) + "\n"); } catch (e) { closed = true; } };
        writeEvent({ t: "status", key: "accepted", ja: "質問を受け付けました" });
        try {
          const { status, body } = await handleDiscuss(parsedBody, clientKeyFromRequest(req), { emit: writeEvent, stream: true });
          writeEvent({ t: "final", status, body });
        } catch (e) {
          console.error("[discuss/stream] failed:", e && (e.code || e.message));
          writeEvent({ t: "error", message: "AIの考察生成に一時的に失敗しました。少し時間をおいてからもう一度お試しください。" });
        }
        if (!closed) res.end();
        return;
      }
      if (pathname === "/api/backup/export") {
        // 精度証明ラウンド④: 学習状態のバックアップ。内部データを含むため、
        // debug-status等と同じくAUTO_COLLECT_SECRET設定時は?key=一致を要求する。
        const requiredSecret = process.env.AUTO_COLLECT_SECRET || "";
        if (requiredSecret && parsed.searchParams.get("key") !== requiredSecret) {
          res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: "invalid or missing key" }));
          return;
        }
        const { status, body } = await handleBackupExport();
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(body));
        return;
      }
      if (pathname === "/api/predictions/auto-collect") {
        // このエンドポイントは(誰かが見ていなくても)API-Footballへの実リクエストを
        // 能動的に発生させるため、他の読み取り専用エンドポイントより悪用の影響が
        // 大きい(無料枠1日100リクエストを外部から連打されて使い切られる恐れがある)。
        // AUTO_COLLECT_SECRETを設定した場合のみ、一致する?key=を要求する
        // (未設定なら従来通り誰でも呼べる。定期実行の仕組みを外部cronサービスに
        // 設定する際は、必ずこのシークレットも一緒に渡すことを推奨)。
        const requiredSecret = process.env.AUTO_COLLECT_SECRET || "";
        if (requiredSecret && parsed.searchParams.get("key") !== requiredSecret) {
          res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: "invalid or missing key" }));
          return;
        }
        const { status, body } = await handleAutoCollectPredictions();
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(body));
        return;
      }
      if (pathname === "/api/clubelo/ingest") {
        // ---- v87④(2026年9月9日・利用者の選択「クラブElo復旧」): GitHub Actions中継の受け口 ----
        //   本番実測(/api/diag/clubelo): Renderからのapi.clubelo.com直取得は
        //   HTTPS=TIMEOUT・HTTP=502で全滅し、8月30日を最後に日次Eloが止まっていた
        //   (リトライ計画は既に3ラウンド×最大30秒まで強化済み=Render側からは打つ手なし。
        //    データセンターIPが先方またはその手前で弾かれている可能性が高い)。
        //   一方、GitHubのランナー(Actions)からは取得できる見込みが高いため、
        //   毎朝の学習の前にActionsがCSVを取得してここへ中継する(clubelo-relay.yml)。
        //   設計:
        //   ・鍵は必須: 学習に使うデータへの書き込みなので、AUTO_COLLECT_SECRET未設定の
        //     環境では受け付けない(他の管理エンドポイントの「開放+レート制限」方式に
        //     しない。第三者が偽のEloを注入できてはならない=でっち上げ防止)。
        //   ・検証: CSVとして解釈でき、かつ100行以上(全クラブ一覧は本番実測で約600行)。
        //     半端なデータで既存の保存を上書きしない。
        //   ・保存形式は getDailyElo の保存と完全に同一({date, list})+来歴(source)。
        //     getDailyEloは「同日の保存があれば再取得しない」設計なので、学習前に
        //     届いてさえいれば、学習側は1行も変えずに自動でこのデータを使う。
        //   ・直接取得は従来どおり残る(中継が止まった日は、今までと同じ
        //     「直接試行→7日以内の保存で代用」に自然に戻るだけ。劣化なし)。
        if (req.method !== "POST") {
          res.writeHead(405, { "Content-Type": "application/json; charset=utf-8", "Allow": "POST" });
          res.end(JSON.stringify({ ok: false, error: "method not allowed, use POST" }));
          return;
        }
        const ingestSecret = process.env.AUTO_COLLECT_SECRET || "";
        if (!ingestSecret) {
          res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, messageJa: "AUTO_COLLECT_SECRETが未設定のため、Elo中継の受け口は無効です(学習データへの書き込みを無認証で開放しないための設計)。Renderの環境変数に設定してください。" }));
          return;
        }
        if (parsed.searchParams.get("key") !== ingestSecret) {
          res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: "invalid or missing key" }));
          return;
        }
        if (!UPSTASH_ENABLED) {
          res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, messageJa: "保存先(Upstash)が未設定のため、受け取ったEloを保存できません。" }));
          return;
        }
        // ---- v91(2026年9月10日・利用者の指示「中継が届いていない。今すぐ直せ」)の中核 ----
        //   本当の欠陥は「中継が動いたのか、提供元が落ちているのか、こちらから判別できない」
        //   ことだった。11日間ずっと推測で話していた。中継は**成功でも失敗でも必ず**
        //   ここへ結果を報告し、/api/diag/clubelo がそれを開示する。
        //   これにより「GitHubは動いた/動かなかった」「提供元は何を返した」が実測で分かる。
        const relayAttemptKey = "learn:clubelo:relay:last";
        const recordRelayAttempt = async (rec) => {
          try { await upstashSetJSON(relayAttemptKey, { at: new Date().toISOString(), ...rec }); } catch (e) { /* 記録の失敗で中継本体を止めない */ }
        };
        // 中継側が「取得できなかった」ことを報告してくるパス(データは書かない)。
        // これが無いと、失敗した日はサーバー側に痕跡が1つも残らない。
        if (parsed.searchParams.get("status") === "failed") {
          const failStage = String(parsed.searchParams.get("stage") || "fetch").slice(0, 40);
          const failCode = String(parsed.searchParams.get("code") || "").slice(0, 40);
          const failDetail = String(parsed.searchParams.get("detail") || "").slice(0, 200);
          await recordRelayAttempt({
            ok: false, stage: failStage, httpCode: failCode || null, detail: failDetail || null,
            messageJa: `中継(GitHub Actions)は動きましたが、提供元からCSVを取得できませんでした(段階=${failStage}${failCode ? `・コード=${failCode}` : ""})。`,
          });
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: true, recorded: true, noteJa: "失敗の記録を受け取りました(データは変更していません)。/api/diag/clubelo で確認できます。" }));
          return;
        }
        let csvText;
        try {
          csvText = await readTextBody(req);
        } catch (e) {
          res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: e.message }));
          return;
        }
        const eloRowsAll = clubEloDiag.parseCsv(csvText);
        // v87.1(監査での指摘⑥): Eloの値域チェック。実際のClubEloは約1000〜2200なので、
        // 500〜3000を外れる行は壊れたデータとして数えない・保存しない(範囲は緩めに取り、
        // 本物のデータを誤って弾かない)。保存するのは正常行だけ。
        const eloRows = eloRowsAll.filter((r) => Number.isFinite(r.elo) && r.elo >= 500 && r.elo <= 3000);
        if (eloRows.length < 100) {
          // 全クラブ一覧は約600行。極端に少ない=取得側の失敗ページやエラーHTMLの可能性が
          // 高いので、既存の保存(7日以内なら代用に使える)を壊さないよう受け取らない。
          await recordRelayAttempt({ // v91: 拒否も記録する(中継は動いたのに中身が駄目だった、が分かる)
            ok: false, stage: "validate", rowsSeen: eloRows.length, rowsRaw: eloRowsAll.length,
            messageJa: `中継は届きましたが、CSVの正常な行が${eloRows.length}行しかないため受け取りませんでした。`,
          });
          res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, rows: eloRows.length, rowsRaw: eloRowsAll.length, messageJa: `CSVとして解釈できた正常な行が${eloRows.length}行しかありません(全クラブ一覧は約600行)。半端なデータで上書きしないため、受け取りませんでした。` }));
          return;
        }
        // 日付: 中継側が取得したURLの日付(?date=)を優先。未指定はサーバーの今日(UTC)。
        // v87.1(監査での指摘①②の修正):
        //   ・実在しない日付を弾く。正規表現だけでは "2026-13-45"(Date.parseがNaN→
        //     大小比較が常にfalseで素通り)や "2026-02-31"(3月3日へ繰り上がる)が通り、
        //     保存の日付が壊れて当日の学習が0行になるうえ、7日以内の代用も壊れる。
        //     数値として有効+往復一致(文字列⇄日付で同じ日に戻る)の両方を要求する。
        //   ・未来の日付は受け取らない(-2日〜今日のみ)。未来日付の保存は「まだ来ない日」
        //     としてstaleDays<0になり、既存の良い保存を潰したうえ当日分が0行になるため。
        //     中継(GitHub)は取得時のUTC日付を送るので、正常運用で未来になることはない。
        const todayStr = new Date().toISOString().slice(0, 10);
        let dateStr = parsed.searchParams.get("date") || todayStr;
        const dateMs = Date.parse(dateStr);
        const dateDelta = dateMs - Date.parse(todayStr); // 負=過去・正=未来
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)
          || !Number.isFinite(dateMs)
          || new Date(dateMs).toISOString().slice(0, 10) !== dateStr
          || dateDelta > 0
          || dateDelta < -2 * 86400000) {
          res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, messageJa: `dateが不正です(実在する日付で、2日前〜今日(UTC)のみ受け取ります): ${String(dateStr).slice(0, 20)}` }));
          return;
        }
        // v87.1(監査での指摘②): 鮮度ガード。既に保存されているデータの方が新しい日付なら
        // 上書きしない(再送・遅延した古い中継が、新しい保存を潰さないように)。同日は上書き可。
        const existingDaily = await upstashGetJSON(CLUBELO_DAILY_KEY).catch(() => null);
        if (existingDaily && typeof existingDaily.date === "string"
          && /^\d{4}-\d{2}-\d{2}$/.test(existingDaily.date) && existingDaily.date > dateStr) {
          res.writeHead(409, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, messageJa: `既に新しい日付(${existingDaily.date})のEloが保存されているため、${dateStr}のデータでは上書きしませんでした。` }));
          return;
        }
        const payload = {
          date: dateStr,
          list: eloRows.map((r) => [r.club, r.country, r.elo]),
          source: "gh-relay", // 来歴の開示(/api/diag/clubelo の savedDaily.source に出る)
          ingestedAt: new Date().toISOString(),
        };
        const savedOk = await upstashSetJSON(CLUBELO_DAILY_KEY, payload);
        if (savedOk === false) {
          await recordRelayAttempt({ ok: false, stage: "save", dateTried: dateStr, rowsSeen: eloRows.length, messageJa: "中継のデータは正常でしたが、保存先への書き込みに失敗しました。" });
          res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, messageJa: "Eloの保存に失敗しました(保存先のエラー)。" }));
          return;
        }
        await recordRelayAttempt({ // v91: 成功も記録する(「最後に中継が成功したのはいつか」が一目で分かる)
          ok: true, stage: "saved", dateTried: dateStr, rowsSeen: eloRows.length,
          messageJa: `中継成功: ${dateStr} のクラブElo ${eloRows.length}件を受け取り保存しました。`,
        });
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, date: dateStr, rows: eloRows.length, noteJa: "受け取りました。今日の朝の学習は(再取得せずに)このデータを使います。" }));
        return;
      }
      if (pathname === "/api/learning/run-daily") {
        // 毎日学習エンジンの実行エンドポイント。API-Footballへの実リクエストを
        // 複数発生させる能動的なバッチ処理のため、auto-collectと同じ考え方で
        // AUTO_COLLECT_SECRETを流用して保護する(新しいシークレットを追加で
        // 設定する手間を増やさないため。定期実行はGitHub Actions等の外部
        // スケジューラからこのURLを1日1回呼び出す想定)。
        //
        // 2026年8月・本番調査で発見された不具合の修正: 以前はこのリクエストを
        // 「学習ジョブが完全に終わるまで」応答を返さずに待たせていた。実際の
        // 本番データ(11クラブ・複数選手ぶんの外部API呼び出し + LLM生成)では
        // この処理全体が2分(GitHub Actions側のcurl --max-timeの上限)を超える
        // ことがあり、fetchWithTimeout導入後も「個々の呼び出しは時間内に終わる
        // が、件数が多いため合計では2分を超える」ケースでは、GitHub Actions
        // 側がcurlの制限時間で待ちきれずexit code 28で失敗し続けていた
        // (サーバー側は実際には処理を続けており、いずれ正常に完了・保存されて
        // いた可能性が高い)。
        // 対策として、リクエストを受けたら即座に「開始しました」と応答を返し、
        // 実際の学習処理はレスポンスを待たずにバックグラウンドで継続する
        // (fire-and-forget)方式に変更した。これにより、処理に何分かかっても
        // HTTPクライアント側のタイムアウトの影響を受けなくなる。デバッグ用途で
        // 完了を待ちたい場合は ?sync=1 を付けると従来通り同期的に完了を待つ。
        const requiredSecret = process.env.AUTO_COLLECT_SECRET || "";
        if (requiredSecret && parsed.searchParams.get("key") !== requiredSecret) {
          runCallsStats.unauthorized++; runCallsStats.lastUnauthorizedAt = new Date().toISOString(); // v103: 数だけ数える(保存先には書かない)
          res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: "invalid or missing key" }));
          return;
        }
        // 2026年8月・本番調査(優先順位⑨の健康診断)で発見した不具合の修正:
        // 本番のgrowthLogに「本日13回実行」と記録されており、API-Footballの
        // 使用量が想定(80〜100)の8倍(801)に膨らんでいた。
        //
        // 原因: GitHub Actions側のcurlが --retry 2 とフォールバックの再呼び出しを
        // 行うため、1回のワークフローで最大4回このエンドポイントを叩く。
        // Renderの無料プランは15分アクセスが無いとスリープするため、初回の
        // 呼び出しはコールドスタート待ちでタイムアウトしやすく、そのたびに
        // curlが再送する。サーバー側は既に処理を始めているので、再送のぶんだけ
        // 学習ジョブが多重に起動していた。
        //
        // 既存の dailyLearningRunning はプロセス内メモリのフラグのため、
        // 再デプロイやスリープ復帰で新しいプロセスになると効かない。そこで
        // Upstash上に「実行ロック」を置き、プロセスをまたいで多重起動を防ぐ。
        // 一定時間(既定10分)で自動的に期限切れになるため、途中で落ちても
        // 翌回以降がブロックされ続けることはない。意図的に再実行したい場合は
        // ?force=1 を付ける(デバッグ用の逃げ道)。
        // 第7次監査で発見した欠陥の修正:
        //   AUTO_COLLECT_SECRET を設定していない場合(手順書での既定)、
        //   `GET /api/learning/run-daily?force=1&sync=1` を繰り返し呼ぶだけで、
        //   ロックも実行中フラグも両方すり抜けて**無制限に学習ジョブを同時起動**
        //   できた(1回あたり数十〜100件のAPIを消費する)。
        //   逃げ道である ?force= は、シークレットを設定している場合にだけ使えるようにする。
        const forceRequested = parsed.searchParams.get("force") === "1";
        // シークレットを設定していない場合、?force=1 は1日あたりの回数を制限する
        // (デバッグ用の逃げ道は残しつつ、無制限の連続起動は防ぐ)。
        if (forceRequested && !requiredSecret && !(await consumeUnprotectedForceRun())) {
          runCallsStats.forceLimited++; // v103: 数だけ数える(保存先には書かない)
          res.writeHead(429, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({
            ok: false, error: "force run limit reached",
            messageJa: `?force=1(二重起動の保護を外す指定)は、AUTO_COLLECT_SECRETを設定していない場合、1日${UNPROTECTED_FORCE_RUN_MAX}回までに制限しています。無制限に使えると、外部から何度でも学習ジョブを起動でき、APIの利用枠を使い切られてしまうためです。AUTO_COLLECT_SECRETを設定すると制限なく使えます。`,
          }));
          return;
        }
        // ---- v99: 今日すでに完走していれば、実行ロックを取る前に「完走済み」と返す ----
        //   (GitHub Actions の保険の定期実行(08:43 JST)が毎回ここで止まる。ok:true なので
        //    ワークフロー側は失敗扱いにしない。待機ステップは alreadyCompleted を見て飛ばす)
        if (!forceRequested) {
          const done = await dailyLearningCompletedToday();
          if (done.completed) {
            noteRunDailyCall("endpoint", "already_completed", { completedAt: done.completedAt || null });
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify(alreadyCompletedTodayResponse(done)));
            return;
          }
        }
        const runLockOk = forceRequested
          ? { acquired: true, skipped: false }
          : await tryAcquireDailyRunLock();
        if (!runLockOk.acquired && runLockOk.storeUnavailable) {
          // v94: 保存先が確認できない=保存できない学習は始めない(正直に503で返す)。
          //   GitHub Actions 側は失敗として記録され、翌日の定期実行で自然に再試行される。
          noteRunDailyCall("endpoint", "store_unavailable", null, false); // 保存先を確認できないので、このサーバーの中にだけ残す
          res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({
            ok: false, started: false, reason: "STORE_UNAVAILABLE",
            messageJa: runLockOk.reasonJa,
            store: storeStatusSnapshot(),
          }));
          return;
        }
        if (!runLockOk.acquired) {
          noteRunDailyCall("endpoint", "already_running", { by: "run_lock" });
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({
            ok: true, started: false, alreadyRunning: true, reason: "RUN_LOCK_HELD",
            message: `直近${DAILY_RUN_LOCK_SECONDS / 60}分以内に学習ジョブが開始されているため、二重起動を防ぐためスキップしました(API-Footballのリクエストを無駄に消費しないための保護です)。意図的に再実行したい場合は ?force=1 を付けてください。`,
          }));
          return;
        }
        // 第7次監査での修正: ?sync=1 が dailyLearningRunning の確認より前に
        // 書かれていたため、sync指定だけでプロセス内の二重起動防止も
        // すり抜けられた。どちらの経路でも必ずフラグを確認・設定する。
        if (dailyLearningRunning) {
          noteRunDailyCall("endpoint", "already_running", { by: "process_flag" });
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: true, alreadyRunning: true, message: "学習ジョブは既に実行中です(二重起動を防ぐためスキップしました)。数分後に/api/growth-logで結果を確認してください。" }));
          return;
        }
        if (parsed.searchParams.get("sync") === "1") {
          dailyLearningRunning = true;
          noteRunDailyCall("endpoint", "started", { sync: true, ...(forceRequested ? { force: true } : {}) });
          try {
            const result = await runDailyLearningThenQA(learningDeps, { force: forceRequested });
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify(result));
          } finally {
            dailyLearningRunning = false;
          }
          return;
        }
        if (dailyLearningRunning) {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: true, alreadyRunning: true, message: "学習ジョブは既に実行中です(二重起動を防ぐためスキップしました)。数分後に/api/growth-logで結果を確認してください。" }));
          return;
        }
        dailyLearningRunning = true;
        noteRunDailyCall("endpoint", "started", forceRequested ? { force: true } : null);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, started: true, message: "学習ジョブをバックグラウンドで開始しました。数分後に/api/growth-logで結果を確認してください。" }));
        runDailyLearningThenQA(learningDeps, { force: forceRequested })
          .catch((e) => {
            console.error("[run-daily background error]", e && e.stack || e);
          })
          .finally(() => { dailyLearningRunning = false; });
        return;
      }
      if (pathname === "/api/knowledge/coverage") {
        // 知識拡大フェーズの「実際に何件入っているか」を実測で返す。
        // 「実装しました」ではなく「実際に動いている」ことの証明用。
        // 全クラブの読み出しはRedisアクセスが多いため5分キャッシュする。
        const covCached = cacheGet("kb:coverage");
        if (covCached) {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(covCached));
          return;
        }
        const summary = await clubDossier.getCoverageSummary();
        // 2026年8月・選手スカウティング刷新: 検索索引の実測状態も同梱する
        // (「作りました」ではなく「実際に何件入っているか」を確認するため)。
        const idxState = await loadPlayerIndex(false).catch(() => null);
        const C = playerSearch.COL;
        const rows = (idxState && idxState.rows) || [];
        const playerIndex = {
          available: rows.length > 0,
          partial: !!(idxState && idxState.partial),
          reasonJa: (idxState && idxState.reasonJa) || (rows.length ? null : "索引がまだ作られていません。"),
          count: rows.length,
          // 「目次が無い」のか「目次はあるが中身が0」のかを外から区別できるようにする
          metaFound: idxState ? (idxState.metaFound === true) : null,
          expectedCount: idxState ? (idxState.expectedCount ?? null) : null,
          builtAt: (idxState && idxState.meta && idxState.meta.builtAt) || null,
          shardCount: (idxState && idxState.meta && idxState.meta.shardCount) || null,
          sources: (idxState && idxState.meta && idxState.meta.sources) || null,
          loadMs: idxState ? idxState.loadMs : null,
          withRating: rows.filter((r) => r[C.rating] !== null && r[C.rating] !== undefined).length,
          withDetailedPosition: rows.filter((r) => r[C.detailedPos]).length,
          withNationality: rows.filter((r) => r[C.nationality]).length,
          injured: rows.filter((r) => r[C.injured] === 1).length,
          clubs: new Set(rows.map((r) => r[C.teamEn]).filter(Boolean)).size,
          nationalities: new Set(rows.map((r) => r[C.nationality]).filter(Boolean)).size,
        };
        // ---- 2026年8月7日の反省 ----
        //   収集の実行結果を、鍵つきのエンドポイントにしか出していなかったため、
        //   「収集が動いているのに何も増えない」状態を外から確認できなかった。
        //   件数と理由だけなので、ここ(鍵なしの診断)に必ず出す。
        const [lastCollect, lastRebuild] = await Promise.all([
          upstashGetJSON("kb:universe:lastplayercollect").catch(() => null),
          upstashGetJSON("kb:player:index:lastrebuild").catch(() => null),
        ]);
        const slim = (r) => (r ? {
          at: r.at, trigger: r.trigger, ok: r.ok,
          clubsPlanned: r.clubsPlanned, clubsFetched: r.clubsFetched,
          playersFetched: r.playersFetched, apiRequests: r.apiRequests,
          resolvedNow: r.resolvedNow, recordsSaved: r.recordsSaved,
          indexCount: r.indexCount, indexClubs: r.indexClubs, withRating: r.withRating,
          cursorBefore: r.cursorBefore, cursorAfter: r.cursorAfter,
          unresolvedCount: Array.isArray(r.unresolvedClubs) ? r.unresolvedClubs.length : null,
          unresolvedSample: Array.isArray(r.unresolvedClubs) ? r.unresolvedClubs.slice(0, 5) : null,
          errors: Array.isArray(r.errors) ? r.errors.slice(0, 3) : null,
          notesJa: r.notesJa || null, reasonJa: r.reasonJa || null, tookMs: r.tookMs,
        } : null);
        const body = {
          ok: true, generatedAt: new Date().toISOString(), ...summary, playerIndex,
          lastPlayerCollect: slim(lastCollect),
          lastIndexRebuild: slim(lastRebuild),
          collectVerdictJa: !lastCollect
            ? "選手データの収集は、この機能を入れてからまだ1度も走っていません。"
            : (lastCollect.clubsFetched > 0
              ? `直近の収集で ${lastCollect.clubsFetched}クラブ・${lastCollect.playersFetched}人を取得しました(API ${lastCollect.apiRequests}回)。`
              : `直近の収集は ${lastCollect.clubsPlanned}クラブを対象にしましたが、1クラブも取得できませんでした。`
                + (Array.isArray(lastCollect.unresolvedClubs) && lastCollect.unresolvedClubs.length
                  ? `理由: ${lastCollect.unresolvedClubs.length}クラブでチームIDが分からず、照合もできませんでした。` : "")),
        };
        cacheSet("kb:coverage", body, 5 * 60 * 1000);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(body));
        return;
      }
      // ---- 2026年8月・「選手スカウティングへの登録」調査で作った橋渡し ----
      //   毎日の収集で kb:player:<id> に選手記録が貯まっていたのに、
      //   それを読み出すエンドポイントが1つも無く、画面の選手検索は
      //   index.html に直書きされた107人だけを対象にしていた。
      //   収集済みの全選手を名前で引けるようにする。
      //   ---- 2026年8月・全面刷新 ----
      //   名前1本の検索から、複数条件+ページネーション+ファセットへ。
      //   夜間バッチが作った索引をメモリで絞り込むため、
      //   このリクエストの中では Redis も API も呼ばない(索引の再読み込み時を除く)。
      if (pathname === "/api/knowledge/players") {
        const t0 = Date.now();
        const state = await loadPlayerIndex(false);
        if (!state.rows.length) {
          // 索引がまだ無い間は、旧世代の名前索引で従来どおり応答する(劣化禁止)
          const nameOnly = (parsed.searchParams.get("name") || parsed.searchParams.get("q") || "").trim();
          const legacyLimit = Math.max(1, Math.min(50, parseInt(parsed.searchParams.get("limit"), 10)
            || parseInt(parsed.searchParams.get("perPage"), 10) || 10));
          const body = nameOnly
            ? await legacyPlayerNameSearch(nameOnly, legacyLimit).catch(() => playerIndexUnavailableBody(state))
            : playerIndexUnavailableBody(state);
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(body));
          return;
        }
        const query = parsePlayerQuery(parsed.searchParams);
        const page = Math.max(1, parseInt(parsed.searchParams.get("page"), 10) || 1);
        const perPage = Math.max(1, Math.min(100, parseInt(parsed.searchParams.get("perPage"), 10)
          || parseInt(parsed.searchParams.get("limit"), 10) || 24));
        const matched = playerSearch.searchIndex(state.rows, query);
        const pageData = playerSearch.paginate(matched, page, perPage);
        const tookMs = Date.now() - t0;
        const body = {
          ok: true,
          available: true,
          query,
          indexedCount: state.rows.length,
          indexBuiltAt: state.meta && state.meta.builtAt ? state.meta.builtAt : null,
          ...pageData,
          // 旧クライアント(名前検索だけを見ていた版)との互換
          players: pageData.items,
          tookMs,
          performanceJa: `索引${state.rows.length}件をメモリ上で絞り込みました(${tookMs}ミリ秒)。この検索でのデータベース・外部APIへのアクセスは0回です。`,
          unavailableFieldsJa: playerSearch.UNAVAILABLE_SEARCH_FIELDS_JA,
          notIncludedJa: PLAYER_NOT_INCLUDED_JA,
          sourceJa: "毎日の学習でAPI-Footballから収集し保存した実測値です。",
        };
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(body));
        return;
      }
      // ---- 2026年8月・「選手検索」1ページ統合で追加したエンドポイント ----
      // ② 入力途中の候補表示(オートコンプリート)。
      //    索引はメモリにあるので、1文字ごとに呼ばれても Redis も外部APIも触らない。
      if (pathname === "/api/players/suggest") {
        const t0 = Date.now();
        const field = parsed.searchParams.get("field") || "name";
        const q = parsed.searchParams.get("q") || "";
        const limit = parseInt(parsed.searchParams.get("limit"), 10) || 8;
        const state = await loadPlayerIndex(false);
        const items = state.rows.length ? playerSearch.suggest(state.rows, field, q, limit) : [];
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          // 候補は数分変わらないので、ブラウザ側にも短く持たせる
          "Cache-Control": "public, max-age=120",
        });
        res.end(JSON.stringify({
          ok: true, field, query: q, items,
          available: state.rows.length > 0,
          reasonJa: state.rows.length ? null : (state.reasonJa || "索引がまだ作られていません。"),
          tookMs: Date.now() - t0,
        }));
        return;
      }
      // ③ AIおすすめ選手
      if (pathname === "/api/players/recommend") {
        const t0 = Date.now();
        const state = await loadPlayerIndex(false);
        if (!state.rows.length) {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: true, available: false, items: [], reasonJa: state.reasonJa || "索引がまだ作られていません。" }));
          return;
        }
        const preset = parsed.searchParams.get("preset") || null;
        const query = parsePlayerQuery(parsed.searchParams);
        // 空の条件は渡さない(プリセットの条件を打ち消さないため)
        const cleaned = {};
        for (const [k, v] of Object.entries(query)) {
          if (v === undefined || v === null || v === "" || (Array.isArray(v) && !v.length)) continue;
          if (k === "sort" || k === "order") continue;
          cleaned[k] = v;
        }
        const result = playerSearch.recommendPlayers(state.rows, {
          preset, query: cleaned,
          limit: parseInt(parsed.searchParams.get("limit"), 10) || 10,
        });
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({
          ok: true, ...result,
          presets: Object.entries(playerSearch.RECOMMEND_PRESETS).map(([k, v]) => ({ key: k, labelJa: v.labelJa, reasonJa: v.reasonJa })),
          tookMs: Date.now() - t0,
        }));
        return;
      }
      // ⑤⑥ 人気検索・急上昇・今日AIが注目する5人
      if (pathname === "/api/players/highlights") {
        const t0 = Date.now();
        // これは「選手検索」タブを開くたびに必ず呼ばれる。中身は1日単位でしか
        // 変わらない(注目5人)か、数分ずれても支障のないもの(閲覧数)なので、
        // サーバー側で数分キャッシュする。これをしないと利用者1人につき
        // Redisコマンドを3回使い、10万人規模で無料枠を即座に使い切る。
        const cachedHl = cacheGet("players:highlights");
        if (cachedHl) {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=120" });
          res.end(JSON.stringify({ ...cachedHl, cached: true }));
          return;
        }
        const state = await loadPlayerIndex(false);
        if (!state.rows.length) {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: true, available: false, reasonJa: state.reasonJa || "索引がまだ作られていません。", picks: [], popular: [], trending: [] }));
          return;
        }
        const byId = new Map(state.rows.map((r) => [Number(r[playerSearch.COL.id]), r]));
        const todayKey = appDateKey();
        const yesterdayKey = appDateKey(new Date(Date.now() - 86400000));
        const [todayViews, yesterdayViews, feedRaw] = await Promise.all([
          upstashGetJSON(`kb:player:views:${todayKey}`).catch(() => null),
          upstashGetJSON(`kb:player:views:${yesterdayKey}`).catch(() => null),
          upstashCmd(["LRANGE", "kb:player:scoutfeed", "0", "80"]).catch(() => []),
        ]);
        const tv = todayViews || {};
        const yv = yesterdayViews || {};
        // 今メモリに溜まっているぶんも足す(書き戻し前でも画面に反映される)
        for (const [id, n] of searchTally) tv[id] = (tv[id] || 0) + n;
        const popular = Object.entries(tv)
          .sort((a, b) => b[1] - a[1]).slice(0, 8)
          .map(([id, n]) => (byId.has(Number(id)) ? { ...playerSearch.fromIndexRow(byId.get(Number(id))), views: n } : null))
          .filter(Boolean);
        // 急上昇 = 昨日より増えた幅が大きい順(昨日0でも増分で測る)
        const trending = Object.entries(tv)
          .map(([id, n]) => ({ id: Number(id), delta: n - (yv[id] || 0), n }))
          .filter((x) => x.delta > 0 && byId.has(x.id))
          .sort((a, b) => b.delta - a.delta).slice(0, 8)
          .map((x) => ({ ...playerSearch.fromIndexRow(byId.get(x.id)), views: x.n, viewsDelta: x.delta }));
        // 今日AIが注目する5人(移籍・怪我復帰はスカウト速報から拾う)
        const feed = (feedRaw || []).map((x) => { try { return JSON.parse(x); } catch (e) { return null; } }).filter(Boolean);
        const highlights = playerSearch.dailyHighlights(state.rows, {
          limit: 5,
          recentTransfers: feed.filter((f) => f.type === "transfer").map((f) => ({ playerId: f.playerId, detailJa: f.detailJa })),
          injuryReturns: [],
        });
        const hlBody = {
          ok: true, available: true,
          picks: highlights.items, picksMethodJa: highlights.methodJa, picksReasonJa: highlights.reasonJa,
          popular, trending,
          popularNoteJa: popular.length ? "このサイトで実際に開かれた回数です(本日ぶん)。" : "まだ十分な閲覧がありません(選手を開くと集計が始まります)。",
          trendingNoteJa: trending.length ? "昨日と比べて閲覧が増えた順です。" : "前日との比較ができるだけの記録がまだありません。",
          indexBuiltAt: state.meta && state.meta.builtAt ? state.meta.builtAt : null,
          tookMs: Date.now() - t0,
        };
        cacheSet("players:highlights", hlBody, HIGHLIGHTS_CACHE_MS);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=120" });
        res.end(JSON.stringify(hlBody));
        return;
      }
      // 絞り込みの候補一覧(クラブ・国籍・リーグ・ポジション)。
      // クラブはTOP100の全クラブを返す(索引にまだ選手がいないクラブも
      // 「0人」として出し、なぜ0人なのかが分かるようにする)。
      if (pathname === "/api/knowledge/player-facets") {
        const state = await loadPlayerIndex(false);
        const facets = state.facets || { clubs: [], nationalities: [], leagues: [], positions: [], detailedPositions: [] };
        const byEn = new Map(facets.clubs.map((c) => [c.teamEn, c]));
        const clubs = CLUB_UNIVERSE.map((c) => {
          const hit = byEn.get(c.nameEn);
          return {
            teamEn: c.nameEn, teamJa: c.nameJa, country: c.country,
            leagueId: c.leagueId ?? (hit ? hit.leagueId : null),
            rank: c.rank,
            playerCount: hit ? hit.count : 0,
            noteJa: hit ? null : "このクラブの選手はまだ索引に入っていません(名簿の取得が輪番待ち、またはクラブ名の照合に失敗しています)。",
          };
        });
        // 索引にあるがTOP100の表記と一致しないクラブも落とさずに出す
        for (const c of facets.clubs) {
          if (!CLUB_UNIVERSE.some((u) => u.nameEn === c.teamEn)) {
            clubs.push({ teamEn: c.teamEn, teamJa: c.teamJa, country: null, leagueId: c.leagueId, rank: null, playerCount: c.count, noteJa: null });
          }
        }
        // v104.6: クラブの番号(選手の画面で、クラブ名の前に印を出すため)。画面は、この一覧から英語名で引く。分からないクラブは null(印は出ない)
        const facetClubIdOf = await loadClubIdByName();
        for (const c of clubs) c.teamId = facetClubIdOf(c.teamEn);
        const body = {
          ok: true,
          available: state.rows.length > 0,
          reasonJa: state.rows.length ? null : (state.reasonJa || "索引がまだ作られていません。"),
          indexedCount: state.rows.length,
          // ---- 2026年8月7日の指摘への対応 ----
          //   画面が「クラブ100件」と書いていたが、それは選べる一覧の数であって
          //   実際に選手が入っているクラブ数ではなかった(実測では42クラブ)。
          //   誤解を招くので、実数を渡して画面が正直に書けるようにする。
          // 2026年8月7日: ここを c.count と書いていたが、実際のフィールド名は
          // playerCount。そのため常に0になり、画面に「0/100クラブ」と
          // **事実と違う数字** が出ていた(実測1,433人・63国籍あるのに0クラブ)。
          clubsWithPlayers: clubs.filter((c) => Number(c.playerCount) > 0).length,
          withRatingCount: state.rows.filter((r) =>
            r[playerSearch.COL.rating] !== null && r[playerSearch.COL.rating] !== undefined).length,
          withNationalityCount: state.rows.filter((r) => r[playerSearch.COL.nationality]).length,
          indexBuiltAt: state.meta && state.meta.builtAt ? state.meta.builtAt : null,
          clubs,
          totalClubs: clubs.length,
          nationalities: facets.nationalities,
          leagues: facets.leagues,
          positions: facets.positions,
          detailedPositions: facets.detailedPositions,
          positionLabelsJa: playerSearch.BROAD_POSITION_JA,
          detailedPositionLabelsJa: playerSearch.DETAILED_POSITION_JA,
          detailedPositionNoteJa: "API-Footballが返すポジションは GK / DF / MF / FW の4分類だけです。CB・SB・DMF・CMF・AMF・WG・CF は、毎日取得しているスタメンの配置データ(3試合以上)から推定したもので、左右の別(RB/LBやRW/LW)は座標系の向きが確定できないため断定していません。",
          unavailableFieldsJa: playerSearch.UNAVAILABLE_SEARCH_FIELDS_JA,
        };
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(body));
        return;
      }
      // 選手1人の詳細 + AI分析(⑧)。索引はメモリ、補助データはキャッシュ。
      //
      // ここは「選手検索」で最もよく叩かれる。1回ごとにRedisを読むと
      // 10万人規模で無料枠(10,000コマンド/日)を即座に超えるため、
      //   ・組み立て済みの本文を数分キャッシュする
      //   ・記録本体(kb:player:<id>)は既定では読まない(?withRecord=1 のときだけ)
      // という2点で、通常の閲覧のRedisコマンドを0回にしている。
      // 閲覧数の集計だけはキャッシュに当たっても必ず数える。
      if (pathname === "/api/knowledge/player") {
        const id = parseInt(parsed.searchParams.get("id"), 10);
        if (!Number.isFinite(id)) {
          res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, reasonJa: "選手ID(id)を指定してください。" }));
          return;
        }
        const withRecord = parsed.searchParams.get("withRecord") === "1";
        const t0 = Date.now();
        const state = await loadPlayerIndex(false);
        // キャッシュの鍵に索引の世代を入れる。毎朝索引が作り直された瞬間に
        // 古い本文が無効になるので、「移籍したのに前のクラブが出る」が起きない。
        const detailCacheKey = `player:detail:${(state.meta && state.meta.builtAt) || "none"}:${id}`;
        if (!withRecord) {
          const hit = cacheGet(detailCacheKey);
          if (hit) {
            notePlayerViewed(id);
            flushSearchTally().catch(() => {});
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ ...hit, cached: true }));
            return;
          }
        }
        const row = state.rows.find((r) => Number(r[playerSearch.COL.id]) === id);
        if (!row) {
          res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({
            ok: false, available: state.rows.length > 0,
            reasonJa: state.rows.length
              ? "この選手は索引に入っていません(追跡172クラブの所属選手のみを収集しています)。"
              : (state.reasonJa || "索引がまだ作られていません。"),
          }));
          return;
        }
        const analysis = playerSearch.analyzePlayer(state.rows, row);
        // 補助データ(直近5試合・移籍・怪我)は詳細を開いたときだけ読み、
        // 読んだあとは全リクエストで共有する(loadPlayerDetailStoresがキャッシュ)。
        // 記録本体は索引と重複する内容なので、明示的に求められたときだけ読む。
        const [record, stores] = await Promise.all([
          withRecord ? clubDossier.getPlayer(id).catch(() => null) : Promise.resolve(null),
          loadPlayerDetailStores().catch(() => ({ recent5: {}, transfers: {}, injuries: {} })),
        ]);
        // 人気検索・急上昇の集計(まとめて書き戻すので、ここではメモリに足すだけ)
        notePlayerViewed(id);
        flushSearchTally().catch(() => {});
        const view = playerSearch.fromIndexRow(row);
        const recent5 = (stores.recent5 || {})[String(id)] || [];
        const transfers = (stores.transfers || {})[String(id)] || [];
        const injuries = (stores.injuries || {})[String(id)] || [];
        // 同ポジション内での順位(⑤ 同ポジション順位)
        const posRows = state.rows.filter((r) => r[playerSearch.COL.position] === row[playerSearch.COL.position]);
        const rankOf = (col) => {
          const mine = row[col];
          if (mine === null || mine === undefined) return null;
          const vals = posRows.map((r) => r[col]).filter((v) => v !== null && v !== undefined);
          if (vals.length < 20) return null;
          const better = vals.filter((v) => v > mine).length;
          return { rank: better + 1, of: vals.length };
        };
        const body = {
          ok: true, available: true,
          player: view,
          analysis,
          // ---- 2026年8月・「選手検索」統合で追加した情報 ----
          seasonStats: {
            appearances: view.appearances, lineups: view.lineups,
            startRatePct: view.startRatePct, minutes: view.minutes,
            minutesPerAppearance: view.minutesPerAppearance,
            goals: view.goals, assists: view.assists, rating: view.rating,
            keyPasses: view.keyPasses, passAccuracyPct: view.passAccuracyPct,
            dribbleSuccessRatePct: view.dribbleSuccessRatePct,
            defensiveActions: view.defensiveActions, duelWinRatePct: view.duelWinRatePct,
            yellowCards: view.yellowCards, redCards: view.redCards,
            noteJa: "今シーズンの累計です。取得できていない項目は0ではなく「未取得」と表示します。",
          },
          recentMatches: {
            available: recent5.length > 0,
            items: recent5,
            reasonJa: recent5.length ? null : "この選手が出場した直近の試合ごとの記録が、まだ取得できていません(毎日の学習で順次集まります)。",
          },
          positionRanks: {
            positionJa: view.positionJa,
            sampleSize: posRows.length,
            rating: rankOf(playerSearch.COL.rating),
            goals: rankOf(playerSearch.COL.goals),
            assists: rankOf(playerSearch.COL.assists),
            minutes: rankOf(playerSearch.COL.minutes),
            noteJa: "同じポジションの選手の中での順位です(実測値が取れている選手のみを母集団にしています)。",
          },
          transferHistory: {
            available: transfers.length > 0,
            items: transfers,
            reasonJa: transfers.length ? null : "移籍の記録がまだありません(所属クラブの移籍情報を毎日取得しており、そこに現れた時点で表示されます)。",
          },
          injuryHistory: {
            available: injuries.length > 0,
            items: injuries,
            reasonJa: injuries.length ? null : "負傷の記録がまだありません(負傷者リストに載った時点で記録されます)。",
          },
          record: record || null,
          recordNoteJa: withRecord
            ? (record ? null : "個別の記録ファイルはまだ作られていません(索引の実測値のみ表示しています)。")
            : "表示している数値は毎日の学習で作られた索引の実測値です(記録本体は ?withRecord=1 で取得できます)。",
          indexBuiltAt: state.meta && state.meta.builtAt ? state.meta.builtAt : null,
          tookMs: Date.now() - t0,
          unavailableFieldsJa: playerSearch.UNAVAILABLE_SEARCH_FIELDS_JA,
        };
        if (!withRecord) cacheSet(detailCacheKey, body, PLAYER_DETAIL_CACHE_MS);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(body));
        return;
      }
      // 2〜4人の比較(⑨)
      if (pathname === "/api/knowledge/player-compare") {
        const ids = (parsed.searchParams.get("ids") || "")
          .split(",").map((s) => parseInt(s.trim(), 10)).filter(Number.isFinite);
        if (ids.length < 2 || ids.length > 4) {
          res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, reasonJa: "比較する選手のIDを2〜4人ぶん、ids=1,2,3 の形式で指定してください。" }));
          return;
        }
        const t0 = Date.now();
        const state = await loadPlayerIndex(false);
        const rows = [];
        const missing = [];
        for (const id of ids) {
          const row = state.rows.find((r) => Number(r[playerSearch.COL.id]) === id);
          if (row) rows.push(row); else missing.push(id);
        }
        if (rows.length < 2) {
          res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({
            ok: false, missing,
            reasonJa: state.rows.length
              ? `指定された選手のうち索引にあるのは${rows.length}人でした。比較には2人以上必要です。`
              : (state.reasonJa || "索引がまだ作られていません。"),
          }));
          return;
        }
        const result = playerSearch.comparePlayers(state.rows, rows);
        const body = {
          ok: true, available: true, ...result, missing,
          missingNoteJa: missing.length ? `ID ${missing.join(", ")} は索引に見つからなかったため比較から外しました。` : null,
          indexBuiltAt: state.meta && state.meta.builtAt ? state.meta.builtAt : null,
          tookMs: Date.now() - t0,
        };
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(body));
        return;
      }
      // クラブ→所属選手(⑥ クラブページ⇄選手ページの相互遷移)
      if (pathname === "/api/knowledge/club-players") {
        const club = (parsed.searchParams.get("club") || "").trim();
        if (!club) {
          res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, reasonJa: "クラブ名(club)を英語表記で指定してください。" }));
          return;
        }
        const t0 = Date.now();
        const state = await loadPlayerIndex(false);
        const target = CLUB_UNIVERSE.find((c) => c.nameEn.toLowerCase() === club.toLowerCase()
          || (c.nameJa && c.nameJa === club));
        const teamEn = target ? target.nameEn : club;
        const rows = state.rows.filter((r) => r[playerSearch.COL.teamEn] === teamEn);
        const sorted = playerSearch.sortRows(rows, { sort: parsed.searchParams.get("sort") || "rating", order: "desc" });
        const byPosition = {};
        for (const code of playerSearch.BROAD_POSITIONS) {
          const list = sorted.filter((r) => r[playerSearch.COL.position] === code).map(playerSearch.fromIndexRow);
          if (list.length) byPosition[code] = list;
        }
        const unknownPos = sorted.filter((r) => !playerSearch.BROAD_POSITIONS.includes(r[playerSearch.COL.position])).map(playerSearch.fromIndexRow);
        // v104.6: このクラブの番号(印を出すため)。照合表から、英語名で引く。分からないときは null(印は頭文字の丸のまま)
        const clubPageTeamId = (await loadClubIdByName())(teamEn);
        const body = {
          ok: true,
          available: state.rows.length > 0,
          reasonJa: state.rows.length ? null : (state.reasonJa || "索引がまだ作られていません。"),
          club: target ? { teamEn: target.nameEn, teamJa: target.nameJa, country: target.country, leagueId: target.leagueId, rank: target.rank, teamId: clubPageTeamId } : { teamEn, teamJa: null, teamId: clubPageTeamId },
          count: sorted.length,
          players: sorted.map(playerSearch.fromIndexRow),
          byPosition,
          unknownPosition: unknownPos,
          positionLabelsJa: playerSearch.BROAD_POSITION_JA,
          emptyReasonJa: sorted.length ? null : "このクラブの選手はまだ索引に入っていません(名簿の取得が輪番待ち、またはクラブ名の照合に失敗しています)。",
          indexBuiltAt: state.meta && state.meta.builtAt ? state.meta.builtAt : null,
          tookMs: Date.now() - t0,
        };
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(body));
        return;
      }
      if (pathname === "/api/knowledge/scouting") {
        // 新規登録・移籍・若手有望株・フォーム急上昇/急下降の検知結果。
        // 実測値の変化からのみ生成される(推測は一切入れない)。
        const cached = cacheGet("kb:scouting");
        if (cached) {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(cached));
          return;
        }
        const feed = await clubDossier.getScoutFeed(60);
        const byType = {};
        for (const it of feed.items || []) {
          if (!byType[it.type]) byType[it.type] = [];
          byType[it.type].push(it);
        }
        const body = {
          ok: true, generatedAt: new Date().toISOString(),
          available: feed.available !== false, reasonJa: feed.reasonJa || null,
          counts: Object.fromEntries(Object.keys(byType).map((k) => [k, byType[k].length])),
          byType, items: feed.items || [],
          categoriesJa: {
            new: "新規登録(この選手を初めて記録した)",
            transfer: "移籍(前回の記録と所属クラブが変わった)",
            prospect: "若手有望株(21歳以下・出場450分以上・平均評価6.8以上)",
            formUp: "フォーム急上昇(平均評価が+0.15以上)",
            formDown: "フォーム急下降(平均評価が-0.15以上)",
          },
          notComputedJa: "「怪我からの復帰」は、API-Footballの負傷者リストからの消失で判定できますが、離脱の開始日が提供されないため復帰かどうかを断定できません。断定できない項目は出していません。",
        };
        if (feed.readFailed) body.readFailed = true;
        cacheSet("kb:scouting", body, feed.readFailed ? 60 * 1000 : 5 * 60 * 1000); // v97: 読めなかった結果は60秒
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(body));
        return;
      }
      if (pathname === "/api/growth-log") {
        // ホーム画面の「昨日学んだこと」ウィジェット用。Upstash未設定・未実行の
        // 場合も、架空の数字を返さず正直な状態を返す(既存のhandleAccuracyStats
        // と同じ方針)。
        // v97(全体監査): ホーム画面を開くたびに保存先を読んでいた(キャッシュ無し。
        //   成長ログ本体+指標3日分で1アクセス約8コマンド)。学習記録は1日1回しか変わらないため
        //   5分キャッシュする(読めなかった結果は60秒)。/api/learning/daily-report と同じ方針。
        const glCached = cacheGet("learn:growth-log");
        if (glCached) {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(glCached));
          return;
        }
        // v94: 例外時も「未実行」ではなく「読めなかった」として返す
        const result = await getGrowthLog(learningDeps)
          .catch((e) => ({ configured: UPSTASH_ENABLED, ranYet: null, readFailed: true, storeError: String((e && e.message) || e).slice(0, 160), message: "保存先(Upstash)から学習の記録を読み出せませんでした。学習が実行されていないという意味ではありません。" }));
        // 2026年8月・優先順位⑨: 「0件」の理由をサーバー側で判定して同梱する。
        // これまでは画面に「0件」としか出ず、正常な0件(前回から変化なし)と
        // 異常な0件(未実行・キー未設定・予算切れ)を利用者が区別できなかった。
        try {
          // 記録(errors)の種類分けはサーバー側で確定させ、画面はその結果を表示するだけにする
          // (判定基準が2か所に分かれてズレるのを防ぐため)
          result.errorClassification = classifyLearnErrors(result.errors || []);
          result.zeroKnowledgeDiagnosis = diagnoseZeroKnowledge(result);
          result.zeroVerificationDiagnosis = diagnoseZeroVerification(result);
          // 2026年8月・完全自動Learning Cycle ⑧: 「昨日より賢くなったか」の判定も
          // ホーム画面のウィジェットへ渡す(前日との実データの差分に基づく)。
          // v94: 読めなかった直後に同じ保存先を読み直さない(無駄な失敗を重ねない)
          const trend = result.readFailed ? null : await getMetricsTrend(learningDeps, 3, appDateKey()).catch(() => null);
          result.growthComparison = trend ? trend.comparison : null;
        } catch (e) { /* 診断は付加情報なので、失敗しても本体は返す */ }
        result.store = storeStatusSnapshot(); // v94: 画面が「読めない理由」を出せるように
        cacheSet("learn:growth-log", result, (result.readFailed || result.countersReadFailed) ? 60 * 1000 : 5 * 60 * 1000);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(result));
        return;
      }
      if (pathname === "/api/learning/metrics") {
        // 2026年8月・完全自動Learning Cycle ⑧「毎日賢くなっていることを証明してください」。
        // Prediction Accuracy / Knowledge Count / Memory Count / Failure Learning /
        // Weight Update / Learning Time を日ごとに記録したものを、前日との差分つきで返す。
        const days = Math.max(2, Math.min(60, parseInt(parsed.searchParams.get("days") || "14", 10) || 14));
        const todayDateKey = appDateKey();
        // v97(全体監査): 読み出し結果を5分キャッシュ(読めなかった結果は60秒)。
        //   指標は1日1回しか増えないのに、アクセスのたびに最大60日ぶんを読んでいた。
        const mtKey = `learn:metrics|${days}|${todayDateKey}`;
        const mtCached = cacheGet(mtKey);
        if (mtCached) {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(mtCached));
          return;
        }
        const trend = await getMetricsTrend(learningDeps, days, todayDateKey)
          .catch((e) => ({ available: false, readFailed: true, reasonJa: `指標の読み出しに失敗しました(${e.message})。`, days: [] }));
        const mtBody = { ok: true, generatedAt: new Date().toISOString(), ...trend };
        cacheSet(mtKey, mtBody, trend.readFailed ? 60 * 1000 : 5 * 60 * 1000);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(mtBody));
        return;
      }
      if (pathname === "/api/learning/daily-report") {
        // 2026年8月・「本当に毎日賢くなるAI」フェーズ(ご指示②)。
        // 「学習しました」ではなく数字で証明するための日次ダッシュボード:
        //   何クラブ・何選手更新したか / 知識の増加・重複・失敗 / API使用数 /
        //   予測件数・答え合わせ件数 / 前日より精度が何%改善したか /
        //   学習で予測がどう変わったか / 特徴量の有効性 / 次に学ぶテーマ。
        // すべて実測の保存値から組み立てる(このエンドポイントは何も推測しない)。
        // v103: ?only=項目名(カンマ区切り・「accuracy.last30Days」のように点で中の項目も指定できる)で、その項目だけを返す。
        //   全文は5万字を超え、外部の確認ツールでは後ろの項目(精度の30日ぶんなど)まで読めないため。中身は全文と同じもの(同じ控え)から取り出す。
        const drOnly = String(parsed.searchParams.get("only") || "").split(",").map((x) => x.trim()).filter((x) => /^[A-Za-z0-9_]{1,40}(\.[A-Za-z0-9_]{1,40}){0,5}$/.test(x)).slice(0, 12);
        const drSend = (full) => {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(drOnly.length ? pickDailyReportParts(full, drOnly) : full));
        };
        const drCached = cacheGet("learn:daily-report");
        if (drCached) {
          drSend(drCached);
          return;
        }
        const todayKey = appDateKey();
        // v94: 最新の学習記録は「読めなかった」と「無かった」を区別して読む。
        //   読めなかった(保存先の障害)場合、以前は「学習ジョブの記録がまだありません」と表示し、
        //   さらにその劣化した結果を5分キャッシュしていた(9/25朝に実例: 27日→11日ぶんで52%と誤表示)。
        let latestReadFailed = null;
        const readLatestStrict = async () => {
          try {
            const raw = await learningDeps.upstashCmd(["GET", "learn:growthlog:latest"]);
            return raw === null || raw === undefined ? null : JSON.parse(raw);
          } catch (e) { latestReadFailed = String((e && e.message) || e).slice(0, 160); return null; }
        };
        const [growthRaw, accuracyTrend, agenda, intelReport, answerability, selfImproveHistory, coverage, weightsImpact, weightsNowRaw, tuningHistory, reportModels, runCalls] = await Promise.all([
          readLatestStrict(),
          getAccuracyTrend(learningDeps, todayKey).catch(() => ({ available: false })),
          loadLatestAgenda(learningDeps).catch(() => null),
          // AI知能計測ラウンド(ご指示①〜⑨): 日次学習ジョブが保存した知能レポート
          // (自己評価・エンジン別成長率・知識の寄与ランキング・精度低下の自己分析)
          learningDeps.upstashGetJSON("learn:intel:report:latest").catch(() => null),
          // 成長可視化ラウンド⑥: 「答えられるようになった」実績
          intelligenceMetrics.getAnswerabilitySummary({ upstashEnabled: UPSTASH_ENABLED, upstashCmd }).catch(() => ({ available: false })),
          // 自己改善ループ⑤: この1か月の自己改善履歴
          getSelfImprovementHistory({ upstashEnabled: UPSTASH_ENABLED, upstashCmd }, 30).catch(() => ({ available: false })),
          // 第8次監査(Low)の修正: /api/knowledge/coverage と同じ5分キャッシュを共有し、
          // ホーム画面が両方を叩いたときに全クラブの読み出し(約100コマンド)が
          // 二重に走らないようにする。
          (async () => {
            const covCached = cacheGet("kb:coverage");
            if (covCached) return covCached;
            const summary = await clubDossier.getCoverageSummary().catch(() => null);
            if (summary) cacheSet("kb:coverage", { ok: true, generatedAt: new Date().toISOString(), ...summary }, 5 * 60 * 1000);
            return summary;
          })(),
          // ---- 2026年8月・第三者監査が発見した「書きっぱなし」の解消 ----
          //   learn:weights:impact は「学習で重みを変えた結果、予測がどう変わったか」を
          //   30件ぶん貯めていたのに、**読み出すコードがテスト以外に無かった**。
          //   「本当に賢くなっているのか」を数字で示す中核なので、日次レポートに載せる。
          (async () => {
            const raw = (await upstashCmd(["LRANGE", "learn:weights:impact", "-10", "-1"]).catch(() => [])) || [];
            const items = raw.map((x) => { try { return JSON.parse(x); } catch (e) { return null; } }).filter(Boolean).reverse();
            return items.length
              ? { available: true, items, noteJa: "重みを更新した日に、その更新が過去の実試合の予測をどう変えたかを再計算した記録です(直近10件)。" }
              : { available: false, noteJa: "重みの更新がまだ行われていないため、学習が予測に与えた影響の記録はありません(検証済みの試合が必要件数に達すると始まります)。" };
          })(),
          // ---- v100(2026年11月8日・総点検): 「AIがいま何を信じているか」を開示する ----
          //   保存済みの重み(version・最終更新・市場ブレンド比・モデルの形・基礎値・各特徴量の重み)は
          //   どのエンドポイントにも出ておらず、外から「学習が止まっているか」「市場に何割頼っているか」を
          //   確かめられなかった。GET 1回。
          learningDeps.upstashGetJSON("learn:weights").catch(() => null),
          // 過去試合によるモデル調整(バックテスト)の履歴: 自前モデル単独の LogLoss の推移(賢さの推移)
          dailyJobLib.getTuningHistory(learningDeps, 7).catch(() => ({ available: false, items: [] })),
          // v101 ★4 の較正モデル・v104 J の試合内容モデル・v104.1 K の自信ランクのモデル・v104.1 M の数字の裏取りの集計
          //   (今日+その前の7日)を MGET 1回で読む(v104 までの GET 2回 → MGET 1回。往復は増やさない)
          //   想定外の例外でも日次レポート全体を落とさない(モデルは未取得・裏取りは「読めなかった」として返す)
          readDailyReportModels().catch((e) => ({
            calibrationModel: null, contentModel: null, tierModel: null, goalsModel: null, noOddsState: null, readFailed: true,
            grounding: { available: false, readFailed: true, reasonJa: `集計を読み出せませんでした(${String((e && e.message) || e).slice(0, 120)})。記録が無いという意味ではありません。` },
          })),
          // v103(同梱): 毎日の学習の入口が呼ばれた記録(LRANGE 1回)。読めなくても日次レポートは返す
          readRunDailyCalls(),
        ]);
        const calibrationModelRaw = reportModels.calibrationModel;
        const contentModelRaw = reportModels.contentModel;
        const tierModelRaw = reportModels.tierModel;
        const groundingStats = reportModels.grounding;
        const g = growthRaw || {};
        const weightsNow = (() => {
          if (!weightsNowRaw || typeof weightsNowRaw !== "object") return { available: false, noteJa: "保存済みの重みを読み出せませんでした(未学習、または保存先の障害)。" };
          const w = weightsNowRaw;
          const updatedMs = w.updatedAt ? new Date(w.updatedAt).getTime() : NaN;
          const sens = {};
          for (const [fKey, wKey] of Object.entries(predictionModel.FEATURE_WEIGHT_MAP || {})) sens[fKey] = Number.isFinite(w[wKey]) ? Math.round(w[wKey] * 1000) / 1000 : 0;
          return {
            available: true,
            version: w.version ?? null, updatedAt: w.updatedAt || null,
            daysSinceUpdate: Number.isFinite(updatedMs) ? Math.max(0, Math.floor((Date.now() - updatedMs) / 86400000)) : null,
            modelForm: w.modelForm || "add",
            homeBase: w.homeBase ?? null, awayBase: w.awayBase ?? null, rho: w.rho ?? 0, drawBand: Number.isFinite(w.drawBand) ? w.drawBand : 0.15,
            marketBlend: Number.isFinite(w.marketBlend) ? w.marketBlend : 0,
            apifbBlend: Number.isFinite(w.apifbBlend) ? w.apifbBlend : 0,
            sensitivities: sens,
            noteJa: `最終確率 = (1−marketBlend)×自前モデル + marketBlend×市場オッズ(オッズが取れた試合のみ)。marketBlend ${Number.isFinite(w.marketBlend) ? Math.round(w.marketBlend * 100) : 0}% は実測の検証で毎晩決め直しています。`,
          };
        })();
        const tuningHistoryCompact = (() => {
          const items = (tuningHistory && Array.isArray(tuningHistory.items)) ? tuningHistory.items : [];
          const r4 = (x) => (Number.isFinite(x) ? Math.round(x * 10000) / 10000 : null);
          return {
            available: items.length > 0,
            items: items.slice(0, 7).map((t) => ({
              date: t.date || null, adopted: !!t.adopted,
              oldLogLoss: r4(t.oldEval && t.oldEval.logLoss), newLogLoss: r4(t.newEval && t.newEval.logLoss),
              oldBrier: r4(t.oldEval && t.oldEval.brier), newBrier: r4(t.newEval && t.newEval.brier),
              testSize: t.testSize ?? null, trainSize: t.trainSize ?? null, datasetSize: t.datasetSize ?? null,
              // v102(B): 関門の種類と、交差検証の要点。holdoutLogLoss は v101 までと同じ測り方(新しい3割)での現行の重みの値
              gateMode: t.gateMode || "legacy",
              holdoutLogLoss: r4(t.holdoutBaseEval && t.holdoutBaseEval.logLoss),
              cvN: (t.cv && t.cv.n) ?? null, cvGain: (t.cv && t.cv.pooledGain) ?? null, cvZ: (t.cv && t.cv.z) ?? null,
              cvPositiveFolds: (t.cv && Number.isFinite(t.cv.positiveFolds)) ? `${t.cv.positiveFolds}/${t.cv.foldsWithCandidate}` : null,
              leaguesInDataset: t.leaguesInDataset ?? null,
              reasonJa: t.reasonJa ? String(t.reasonJa).slice(0, 300) : null,
            })),
            noteJa: "自前モデル単独の LogLoss(市場オッズを含まない。当てずっぽうは ln3≒1.0986。小さいほど賢い)。gateMode=\"legacy\"(v101 まで)の oldLogLoss / newLogLoss は、過去試合の新しい3割で測った値。gateMode=\"cv\"(v102 から)の oldLogLoss / newLogLoss は、時系列5ブロックの前向き交差検証で束ねた値(現行 / 候補)で、v101 までの値とは測り方が違うため直接は比べられない。続けて比べるときは holdoutLogLoss(v101 までと同じ「新しい3割」で測った現行の重みの値)を使う。v102 で学習リーグが増えた日からは、測っている試合の集まりそのものも変わる(leaguesInDataset)。",
          };
        })();
        // v94: 保存先の状態(読めなかった・止まっている)を同梱し、劣化した結果は長くキャッシュしない
        const storeNowDr = storeStatusSnapshot();
        // 劣化の判定は「いま実際に読めたか」で行う(storeIsDown() は復旧後も最長10分 down を返すため使わない)
        const drDegraded = !!latestReadFailed
          || (accuracyTrend && accuracyTrend.available === false && UPSTASH_ENABLED)
          || !!(accuracyTrend && accuracyTrend.partial);
        const body = {
          ok: true,
          generatedAt: new Date().toISOString(),
          date: g.date || todayKey,
          store: storeNowDr,
          upstashUsage: upstashUsageSnapshot(),
          degraded: drDegraded,
          latestReadFailed: !!latestReadFailed, // 最新の学習記録そのものが読めなかった(画面は数字を出さない)
          degradedNoteJa: drDegraded
            ? `保存先(Upstash)から一部または全部の記録を読み出せませんでした${latestReadFailed ? `(原因: ${latestReadFailed})` : ""}。数字が0や空になっている項目は「無い」のではなく「読めなかった」可能性があります。この結果は60秒後に読み直します。`
            : null,
          // 学習が実際に予測を変えた記録(実測)
          weightsImpact,
          // 2026年8月・本番確認で判明: 予測カバー率と無駄削減の実測を
          //   日次学習では保存していたのに、このレポートに載せていなかったため
          //   「TOP100に漏れがないか」を利用者が数字で確認できなかった。
          predictionCoverage: g.predictionCoverage || null,
          apiRunMemo: g.apiRunMemo || null,
          // 2026年8月・共同開発者レビュー対応:
          //   過去試合による旧モデル vs 新モデルの多指標比較と、採用/不採用の理由。
          //   「精度が上がったこと」を数字で示すための中核。
          modelTuning: g.modelTuning || null,
          // ---- v99: 同じ日に何回走ったか(2以上なら二重実行。v99 以降は1のはず)と、
          //   学習1回あたりの保存先コマンド数(段階別・実測)。/api/growth-log は全文が大きく
          //   外部の確認ツールでは末尾まで読めないため、要点だけここに載せる。
          runsToday: g.runsToday ?? (g.ranAt ? 1 : null),
          firstRanAt: g.firstRanAt || g.ranAt || null,
          lastRanAt: g.ranAt || null,
          storeUsage: g.storeUsage || null,
          // v106.1: 学習のあいだに、サーバーが他の返事を返せなかった最長の時間(段階別の実測。成長ログの eventLoop をそのまま出す)。
          //   v106 までの記録には無い(null)。「学習中も画面が開けるか」を、外から数字で確かめるための欄
          eventLoop: g.eventLoop || null,
          // v102: この処理(サーバー)のメモリの実測(学習の開始時・終わり。maxRssMb は起動してからの最大値)。
          //   過去試合によるモデル調整の中の段階ごとの実測は modelTuning.memory、余裕の確認は modelTuning.memoryCheck、安全弁の状態は modelTuning.crashGuard。
          processMemory: g.processMemory || null,
          // ---- v100: 「AIがいま何を信じているか」「学習の関門は何を見たか」「自前モデルの賢さの推移」 ----
          weightsNow,
          weightGate: g.weightGate || null,
          tuningHistory: tuningHistoryCompact,
          // v101 ★4: 確率の較正(保存済みモデルの要約+今日の学習での学習経過・適用件数)
          probCalibration: {
            model: probCalibrationLib.summarizeModel(calibrationModelRaw),
            today: g.probCalibration || null,
            noteJa: "最終確率の温度較正。model=いま予想に使われている較正(前夜までに関門を通ったもの)、today=最新の学習での学習経過(採否・検証 LogLoss の前後・適用件数)。的中率には影響せず、確率の質(技能スコア・ECE)だけが変わります。",
          },
          marketBlendFit: g.marketBlendFit || null,
          apifbBlendFit: g.apifbBlendFit || null,
          lineupWatch: g.lineupWatch || null,
          // ---- v103 D: 挑戦者モデル(状態・同じ試合での比較・交代の判定・今夜の学習・交代の履歴) ----
          //   duel30 / duel7 = いまの挑戦者の系統が出した予想だけの、直近30日/7日の比較(交代の判定に使う数字)。
          //   期間内の全部の試合の合算は accuracy.last30Days.markets.oneX2.duel にある。
          challenger: g.challenger || null,
          // v103.1: 見出しの的中率(直近30日・直近1週間・引き分けの割合)を、この日の学習で保存できたかと数字の要約
          headline: g.headline || null,
          // ---- v103 ★6: 直前版の差し替えの関門(毎晩の判定と理由)と、このサーバーが起動してから差し替えた件数 ----
          preKickPromotion: g.preKickPromotion ? { ...g.preKickPromotion, sinceBoot: { ...preKickPromotionStats } } : { gate: null, sinceBoot: { ...preKickPromotionStats } },
          // ---- v103(同梱): 毎日の学習を始める入口が呼ばれた時刻と結果(予定の実行が始まらなかった日の原因を、あとから確かめるため) ----
          runCalls,
          clubElo: g.clubElo || null,
          // ---- v104 J: 試合内容の予測(表示元の切り替え関門・較正・直近7日/30日の精度) ----
          //   model=いま予想に使われている設定(前夜までの学習結果)、today=最新の学習での経過、
          //   last7Days/last30Days=λ版 vs 整合版の Brier・Top1/Top3・表示した確率の自信のズレ(ECE)。
          matchContent: {
            model: matchContentLib.summarizeModel(contentModelRaw),
            today: g.matchContent || null,
            last7Days: (accuracyTrend && accuracyTrend.last7Days && accuracyTrend.last7Days.matchContent) || null,
            last30Days: (accuracyTrend && accuracyTrend.last30Days && accuracyTrend.last30Days.matchContent) || null,
            noteJa: "試合内容(合計得点の見込み・2.5点以上・両チーム得点・スコア上位)の予測。勝敗の予想(1X2)は変えず、公開中の勝敗確率と整合するスコア分布(整合版)が λ だけの分布より本当に良いときだけ表示を切り替えます(試合ごとの Brier 差の z 検定・100件以上)。2.5点以上/両チーム得点の確率は v101 と同じ関門つきの温度較正。",
          },
          // ---- v107: 総得点のモデル(実際の得点から学ぶ)と、オッズの応答に入っていた賭け式の実測 ----
          //   model=保存してあるモデル(今夜の予想に使ったもの)、today=最新の学習での経過(前向きの検証・採否・表示の切り替えの判定)。
          //   oddsMarkets=オッズを問い合わせた試合のうち、総得点(2.5点)・両チーム得点のオッズが取れた件数と、応答に入っていた賭け式の名前。
          goalsModel: {
            model: goalsModelLib.summarizeModel(reportModels.goalsModel || null),
            today: g.goalsModel || null,
            noteJa: "総得点の見込みを、答え合わせ済みの試合の実際の得点から毎晩学び直します。前向きの検証で、いまの作り方より統計的に良いと言えたときだけ採用し、試合内容(3点以上・両チーム得点・スコア)の表示は、実際のスコアに与えていた確率が良くなると確かめられたときだけ切り替えます。勝敗の予想(1X2)には使いません。",
          },
          oddsMarkets: g.oddsMarkets || null,
          // ---- v108: 長い記憶(答え合わせ済みの予想を、小さくまとめて全部残したもの)と、スコアの形の測定 ----
          //   experience = 残してある件数(月ごと)・最新の学習で足した件数・一覧から外れた古い記録の回収の進み・学習に渡した古い記録の数。
          //   scoreShape = スコアごとの「見込みの合計」と「実際に起きた数」の表(測るだけ。予想は変えない)。
          experience: g.experience ? {
            ...g.experience,
            noteJa: "答え合わせの済んだ予想を、1件 1KB 前後の小さな行にして、消さずに残しています(直近 2,000件の一覧から外れても学習に使えるように)。総得点のモデル・スコアの分布の関門・オッズの無い試合用の重みの判定・スコアの形の測定が、一覧に加えて、ここから読んだ古い記録も使います(新しい順に上限つき。olderForLearning が、今夜渡した件数)。勝敗の予想の重みの学習(交差検証)には使っていません(これまでどおり、直近の一覧だけ)。",
          } : null,
          scoreShape: g.scoreShape || null,
          // xgHistory = xG(決定機の質)の過去ぶん。最新の学習で取りに行った数・学習の材料のうち xG を持つ試合の割合・混ぜる割合(α)の判定
          xgHistory: g.xgHistory ? {
            ...g.xgHistory,
            noteJa: "チームの攻撃力・守備力の学習に使う xG(決定機の質)を、過去の試合ぶんも毎晩少しずつ集めています(1晩の上限つき。API の枠は、直前の観測と利用者の操作のぶんを残します)。「xG が無かった」は、別の晩にもう一度確かめてから決めます(提供元が、あとから足すことがあるため)。得点に混ぜる割合(α)は、検証用の試合で、混ぜない場合より統計的に良いときだけ採用します。",
          } : null,
          // ---- v107 案3: オッズの無い試合用の重み(過去試合で学んだ重みを、オッズの無い試合にだけ使うかの判定) ----
          //   state=保存してある状態(次の予想が使うもの)、today=最新の学習での判定(比較の数字・理由・今日その重みで立てた予想の数)。
          noOddsWeights: {
            state: noOddsWeightsLib.summarizeState(reportModels.noOddsState || null),
            today: g.noOddsWeights || null,
            noteJa: "市場オッズの無い試合(自前モデルだけで予想する試合)には、過去試合で学んだ重みのほうが合う可能性があります。答え合わせ済みのオッズの無かった試合で、いま公開している作り方と同じ試合どうしで比べ、統計的に良いと言えたときだけ使います。リーグごとにも同じ比較を見て、過去試合で学んだ重みのほうが悪いリーグ(state.blockedLeagues)では使いません(安全弁。毎晩見直します)。オッズのある試合の予想は変えません。",
          },
          // ---- v104.1 K: 確信ピック(自信ランク S/A/B/自信なし と、その実績) ----
          //   model=いまの境と、今の境を過去に当てはめた実測(backtest)・刻印どおりの実績(forward)、
          //   today=最新の学習での経過(今日ランクを刻んだ件数・境を動かしたか)、
          //   last7Days/last30Days=予想時に刻んだランクのまま採点した実績(刻印のある予想だけ)。
          confidenceTiers: {
            model: confidenceTiersLib.summarizeModel(tierModelRaw),
            today: g.confidenceTiers ? { fitted: g.confidenceTiers.fitted ?? null, saved: g.confidenceTiers.saved ?? null, stampedToday: g.confidenceTiers.stampedToday || null, decision: g.confidenceTiers.decision || null, reasonJa: g.confidenceTiers.reasonJa || null } : null,
            last7Days: (accuracyTrend && accuracyTrend.last7Days && accuracyTrend.last7Days.markets && accuracyTrend.last7Days.markets.oneX2 && accuracyTrend.last7Days.markets.oneX2.byTier) || null,
            last30Days: (accuracyTrend && accuracyTrend.last30Days && accuracyTrend.last30Days.markets && accuracyTrend.last30Days.markets.oneX2 && accuracyTrend.last30Days.markets.oneX2.byTier) || null,
            noteJa: "自信=予想カードに出している数字(予想した勝敗の確率を実測で補正した値)。S は自信が境以上・A は60%以上・B は50%以上・自信なしは50%未満。S の境だけを毎晩学習します(その境以上の予想の的中率が75%に届く、いちばん低い境。65〜80%の範囲・時系列の検証つき)。勝敗の予想と確率は変えません。対象は公式戦かつ学習済みの大会だけです。",
          },
          // ---- v104.1 M: 会話の「数字の裏取り」(回答に出た数字が、取得したデータにあるかの照合)の集計 ----
          answerGrounding: groundingStats || null,
          isToday: g.date === todayKey,
          noteJa: g.date
            ? (g.date === todayKey ? "本日の学習実行の実測値です。" : `最新の学習記録は${g.date}のものです(本日分はまだ実行されていません)。`)
            : latestReadFailed
              ? "保存先(Upstash)から学習記録を読み出せませんでした(記録が無いという意味ではありません)。"
              : "学習ジョブの記録がまだありません。",
          // ---- ② 更新量(何クラブ・何選手・何件) ----
          updates: {
            universeClubsUpdated: (g.universe && g.universe.coreClubsUpdated) ?? 0,
            universeClubsPlanned: (g.universe && g.universe.coreClubsPlanned) ?? 0,
            universePlayersUpdated: (g.universe && g.universe.playersUpdated) ?? 0,
            registeredClubsAnalyzed: g.teamsAnalyzed ?? 0,
            leaguesAnalyzed: g.leaguesAnalyzedToday ?? 0,
            playersChecked: g.playersCheckedToday ?? 0,
            knowledgeAdded: g.knowledgeItemsSavedToday ?? 0,
            knowledgeDuplicate: g.knowledgeItemsDuplicateToday ?? 0,
            failures: Array.isArray(g.errors) ? g.errors.length : 0,
            // ---- v92(2026年9月18日): 「黙って続行した失敗」の開示 ----
            //   errors(本体の失敗)とは別に、付加的な処理が失敗して黙って続行した件数と内訳。
            //   これまでは catch で捨てられ、失敗した事実が誰にも見えなかった(クラブElo中継と同じ欠陥クラス)。
            //   公開画面には出さない(情報過多禁止)。このJSONで確認する。
            silentFailures: (g.warnings && typeof g.warnings === "object")
              ? { count: g.warnings.count ?? 0, dropped: g.warnings.dropped ?? 0, items: Array.isArray(g.warnings.items) ? g.warnings.items.slice(0, 40) : [], noteJa: g.warnings.noteJa || null }
              : { count: null, dropped: 0, items: [], noteJa: "v92より前の学習記録のため、付加処理の失敗は記録されていません(0件という意味ではありません)。" },
            universeSkipped: (g.universe && g.universe.skipped) || [],
            // 本番エラー調査: データ提供元の表記差で照合できなかったクラブ
            unresolvedClubs: (g.universe && g.universe.unresolvedClubs) || [],
            // ---- 2026年8月・全機能監査で判明した開示漏れ ----
            //   収集エラーは件数(failures)だけが出ていて中身が出ていなかったため、
            //   「何が失敗したのか」を画面から一切追えなかった。
            universeErrors: (g.universe && g.universe.errors) || [],
            universeErrorCount: (g.universe && g.universe.errorCount) ?? ((g.universe && g.universe.errors) || []).length,
            universeSquadsUpdated: (g.universe && g.universe.squadsUpdated) ?? null,
            universeXgClubsUpdated: (g.universe && g.universe.xgClubsUpdated) ?? null,
            universeStandingsLeagues: (g.universe && g.universe.standingsLeaguesUpdated) ?? null,
            universePlayersIndexed: (g.universe && g.universe.playersIndexed) ?? null,
            universePlayersFromSquadSync: (g.universe && g.universe.playersFromSquadSync) ?? null,
            universePlayersFromDetailStats: (g.universe && g.universe.playersFromDetailStats) ?? null,
            universeRan: !!(g.universe),
            // ---- v99: v98 で増えた指標(動的クラブ・teamId対応表・主力評価点)をここにも載せる ----
            //   (成長ログ本体には v98 から入っていたが、このレポートに無く外部から確認できなかった)
            universeDynamic: (g.universe && g.universe.dynamic) || null,
            // v104.1(総点検): 成長ログに実際に保存される形(dailyJob の dynamicUniverseToday)を読む。
            //   v99 で追加したこの欄は、採用関数(adoptForToday)の戻り値の名前(adoptedNow / adoptedAll)を
            //   読んでいたが、成長ログには adoptedToday / adoptedTotal の名前で保存されているため、
            //   本番では常に null・空配列になっていた(採用は行われていたのに、このレポートから見えなかった)。
            dynamicUniverse: g.dynamicUniverse ? (() => {
              const du = g.dynamicUniverse;
              const adoptedList = Array.isArray(du.adoptedToday) ? du.adoptedToday : (Array.isArray(du.adoptedNow) ? du.adoptedNow : null);
              const adoptedAllCount = Number.isFinite(du.adoptedTotal) ? du.adoptedTotal : (Array.isArray(du.adoptedAll) ? du.adoptedAll.length : (Number.isFinite(du.adoptedAll) ? du.adoptedAll : null));
              return {
                ok: du.ok ?? null,
                adoptedNow: adoptedList ? adoptedList.length : null,
                adoptedNowNames: adoptedList ? adoptedList.slice(0, 20).map((c) => c && (c.nameEn || c.name)).filter(Boolean) : [],
                adoptedAll: adoptedAllCount,
                adoptedTodayBefore: du.adoptedTodayBefore ?? null,
                dueToday: du.dueToday ?? null,
                skippedByCap: du.skippedByCap ?? null,
                perDay: du.perDay ?? null,
                candidates: du.candidates ?? null,
                prunedSeen: du.prunedSeen ?? null,
                retired: du.retired ?? null,
                dataMissingTeams: du.dataMissingTeams ?? null,
                // 同じ名前の別クラブを採用しない(v104.1 総点検)
                nameCollisionSkipped: du.nameCollisionSkipped ?? null,
                nameCollisionSkippedSample: Array.isArray(du.nameCollisionSkippedSample) ? du.nameCollisionSkippedSample.slice(0, 10) : [],
                duplicateRetired: du.duplicateRetired ?? null,
                duplicateRetiredSample: Array.isArray(du.duplicateRetiredSample) ? du.duplicateRetiredSample.slice(0, 10) : [],
                retiredAsStatic: du.retiredAsStatic ?? null,
                reasonJa: du.reasonJa || null,
              };
            })() : null,
            teamMapSaved: (g.universe && g.universe.teamMapSaved) ?? null,
            squadRatingUsedToday: g.squadRatingUsedToday ?? null,
            // ---- v104.1: 保存済みチームIDの本人確認(取り違えの検出と照合し直し)・選手索引の内訳 ----
            //   identity.checked=今日確かめたクラブ数 / healed=正しいチームへ差し替えた数 /
            //   cleared=誤りと分かったが正しいチームが未特定 / deferred=確かめ切れず次回へ
            universeIdentity: (g.universe && g.universe.identity) || null,
            universeIdentityFixes: (g.universe && Array.isArray(g.universe.identityFixes)) ? g.universe.identityFixes.slice(0, 30) : [],
            // v104.1(総点検): 名前が合わない疑い(直していない)・対応表の動的クラブのうち収集で確かめられた数
            universeIdentitySuspects: (g.universe && Array.isArray(g.universe.identitySuspects)) ? g.universe.identitySuspects.slice(0, 20) : [],
            teamMapDynamic: (g.universe && g.universe.teamMapDynamic) || null,
            universePlayerIndex: (g.universe && g.universe.playerIndex) || null,
          },
          // ---- ② API使用数 ----
          apiUsage: g.apiBudget ? {
            usedToday: g.apiBudget.totalSpent ?? null,
            dailyBudget: g.apiBudget.dailyBudget ?? null,
            detectedPlan: g.apiBudget.detectedPlan || null,
          } : null,
          // ---- ② 予測件数・答え合わせ件数 ----
          predictions: {
            newToday: g.newPredictionsLogged ?? 0,
            resolvedToday: g.matchesResolvedToday ?? 0,
            scoredToday: g.accuracyScoredToday ?? 0,
            resolvedTotal: g.totalOwnPredictionsResolved ?? 0,
          },
          // ---- ⑨ 精度(的中率・Brier・LogLoss・較正、昨日/先週/先月比較) ----
          accuracy: accuracyTrend,
          // ---- ① 学習で予測がどう変わったか ----
          predictionShift: g.predictionShift || null,
          // ---- ③④ 「昨日の学習が今日の予測に反映された」証明 ----
          learningProof: g.learningProof || null,
          weightsUpdatedToday: !!(g.weightsUpdated || g.weightsUpdatedV2),
          // ---- ⑧ 特徴量の有効性 ----
          featureEffectiveness: g.featureEffectiveness || null,
          // ---- v105.1: 的中率の切り分け表(公開している予想・AIだけ・市場だけ × リーグの組 など)と、順位を引くリーグの決め方の内訳 ----
          diagnosis: g.diagnosis || null,
          leagueRule: g.leagueRule || null,
          // v106: 学習の材料の鮮度(予想しているリーグの最近の試合が、材料に入っているか)。材料の中身は modelTuning.corpusByLeague
          corpusFreshness: g.corpusFreshness || null,
          // v105 の材料が付いた予想の数・補った記録の数(enrichedRecords)・順位を置き換えた記録の数(standingsRedefined)。成長ログの値をそのまま出す
          //   (v105 では成長ログにだけ残していて、この報告からは読めなかった)
          v105Context: g.v105Context || null,
          // ---- ⑩ AIが自分で決めた学習テーマと、今日実際に反映した内容 ----
          learningAgenda: agenda || g.learningAgenda || null,
          agendaAppliedToday: g.agendaAppliedToday || null,
          // ---- ⑤ 信頼度の凡例(どの出所を何点とし、何時間で半減するか) ----
          trustLegend: {
            sources: Object.entries(SOURCE_TRUST).map(([k, v]) => ({ source: k, base: v.base, labelJa: v.labelJa })),
            halfLifeHours: HALF_LIFE_HOURS,
            noteJa: "信頼度 = 出所の基礎点 × 鮮度(半減期方式)。古い情報ほど自動的に評価が下がり、信頼度の高いデータほど重み学習に強く反映されます。",
          },
          // ---- 知識蓄積の実数(TOP100) ----
          knowledgeCoverage: coverage && coverage.available ? {
            clubCount: coverage.clubCount, playerCount: coverage.playerCount,
            staleClubs: coverage.staleClubs,
            readMode: coverage.readMode || null, // v92: 全クラブの読み出し経路("mget"=まとめ読み / "per-key"=従来)
          } : null,
          // ---- 最終方針「使用回数まで管理」: 実際によく使われている知識の上位 ----
          // (使用回数は応答速度を守るためメモリ集計→日次保存の近似値)
          topUsedKnowledge: await knowledgeStore.getTopUsedKnowledge(5).catch(() => []),
          // ---- AI知能計測ラウンド(ご指示①〜⑨) ----
          // AI自身の毎日の自己評価「今日のAIは昨日より賢くなったか?」、
          // エンジン別成長率、Knowledgeの寄与ランキング、精度低下の自己分析、
          // 考察の質・RAG使用率の推移。すべて日次学習ジョブ保存の実測値。
          intelligence: intelReport || null,
          // ---- 成長可視化ラウンド ----
          // ① 今日なにを覚えたか(カテゴリ別の採用/重複除外の内訳)
          knowledgeByCategoryToday: g.knowledgeByCategoryToday || null,
          // ② 学習品質パネル(取得検討・採用・重複除外・鮮度切れ・エラー・API成功率)
          learningQuality: {
            consideredToday: (g.knowledgeItemsSavedToday ?? 0) + (g.knowledgeItemsDuplicateToday ?? 0),
            adoptedToday: g.knowledgeItemsSavedToday ?? 0,
            duplicatesExcludedToday: g.knowledgeItemsDuplicateToday ?? 0,
            staleExcludedTotal: g.knowledgeStaleTotal ?? null,
            errorsToday: Array.isArray(g.errors) ? g.errors.length : 0,
            apiCalls: apiCallStatsSnapshot(),
            noteJa: "取得検討=採用+重複除外。鮮度切れは失効して根拠から自動除外されている知識の累計。API成功率はサーバー起動からの実測。",
          },
          // ⑥ 「以前は答えられなかった質問に、今は答えられる」実績
          answerability: answerability && answerability.available ? answerability : null,
          // ---- 自己改善ループ⑤: 「この1か月でAIが何を改善してきたか」 ----
          // (本日のループの中身は intelligence.selfImprovement に入っている)
          selfImprovementHistory: selfImproveHistory && selfImproveHistory.available ? selfImproveHistory : null,
        };
        // v94: 劣化した結果(読めなかった)は60秒だけ、通常は5分キャッシュ
        cacheSet("learn:daily-report", body, drDegraded ? 60 * 1000 : 5 * 60 * 1000);
        drSend(body);
        return;
      }
      if (pathname === "/api/learning/health") {
        // 2026年8月・優先順位⑨「Learning Engineを総点検してください」。
        // GitHub Actions / cron / Render / Upstash / Prediction / Learning /
        // Knowledge / Memory / Hypothesis の状態を実データから判定し、
        // 「毎日動いていること」を過去N日分の実行履歴で実証する。
        const { status, body } = await handleLearningHealth(parsed.searchParams);
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(body));
        return;
      }
      if (pathname === "/api/knowledge/team-view-history") {
        // 「AIは昨日何を考えていたか・今日何を考えているか・その理由」を確認する
        // エンドポイント(Memory Engine強化)。内部の考察内容を含むため、他の
        // 保護付きエンドポイントと同じ?key=方式に揃える(AUTO_COLLECT_SECRET未設定なら開いたまま)。
        const requiredSecret = process.env.AUTO_COLLECT_SECRET || "";
        if (requiredSecret && parsed.searchParams.get("key") !== requiredSecret) {
          res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: "invalid or missing key" }));
          return;
        }
        const { status, body } = await handleTeamViewHistory(parsed.searchParams);
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(body));
        return;
      }
      if (pathname === "/api/debug-status") {
        // 開発者向け自己診断ページ(/debug.html)専用のJSONエンドポイント。
        // AUTO_COLLECT_SECRETが設定されている場合は、他の保護付きエンドポイント
        // (run-daily/auto-collect)と同じ ?key= 方式で保護する(内部の件数・
        // 構成情報を一般公開しないため)。未設定の場合は、それらのエンドポイントと
        // 同様に開いたままになる(README/.env.exampleで開示済みのトレードオフ)。
        const requiredSecret = process.env.AUTO_COLLECT_SECRET || "";
        if (requiredSecret && parsed.searchParams.get("key") !== requiredSecret) {
          res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: "invalid or missing key" }));
          return;
        }
        // 第8次監査(Medium)の修正: この診断は1回で数百のRedis読み出し+LLMの実呼び出し
        // (実費)を伴うため、5分キャッシュする(壊れた状態の診断が5分遅れるより、
        // ページを開くたびに実費と数百コマンドが発生する方が害が大きい)。
        const dbgCached = cacheGet("debug:status");
        if (dbgCached) {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ...dbgCached, cachedNoteJa: "5分キャッシュされた診断結果です。" }));
          return;
        }
        const { status, body } = await handleDebugStatus();
        if (status === 200) cacheSet("debug:status", body, 5 * 60 * 1000);
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(body));
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ found: false, error: "unknown endpoint" }));
    } catch (e) {
      if (e && e.code === "IP_DAILY_LIMIT") {
        res.writeHead(429, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ found: false, ok: false, error: "daily quota reached", messageJa: e.messageJa || e.message }));
        return;
      }
      res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ found: false, error: e.message }));
    }
    return;
  }

  // ---- v77(2026年9月1日・集客①④): 検索エンジンとPWAの受け皿ルート ----
  //   ・/match/<試合ID> … 保存済み予想レコードを軽量HTMLにして返す(方針⑥:
  //     新しい計算・外部API・LLMは一切なし。10分キャッシュでUpstash読み出しも最小)
  //   ・/sitemap.xml, /robots.txt … 検索エンジン向け(60分キャッシュ)
  //   ・/sw.js … PWA用サービスワーカー。静的配信は安全のため .js を公開しない
  //     方針(ソース流出対策)を維持したまま、この1ファイルだけ明示的に許可する。
  //     更新が確実に行き渡るよう no-cache で返す(ブラウザは毎回鮮度確認する)。
  //   ・/i18n.<言語>.json … v82(2026年9月5日・多言語)。選手解説などの長文の
  //     言語パック。.json全体を公開するのではなく、この3ファイル名だけを
  //     明示的に許可する(既存の「拡張子での一括公開はしない」方針を維持)。
  //     中身はビルド時固定なので1時間キャッシュ+クライアント側の?v=で更新。
  if (req.method === "GET" && (seoPages.MATCH_PATH_RE.test(pathname)
    || pathname === "/sitemap.xml" || pathname === "/robots.txt" || pathname === "/sw.js" || pathname === "/growth"
    || /^\/i18n\.(en|zh|es)\.json$/.test(pathname))) {
    // /api/ と同じ1分あたりのレート制限を共有する(IDを走査してUpstash読み出しを
    // 浪費させる攻撃をキャッシュ+制限の二段で抑える)
    // ---- v104.4: 言語パック・sw.js・robots.txt は、専用の緩い枠で数える ----
    //   この3つは中身の決まった静的ファイルで、保存先も外部APIも読まない。ところが従来は /api/ の「重い処理」と
    //   同じ枠(1IP=1分30回)で数えていたため、選手カードや分析を続けて開いた直後(重い枠を使い切った状態)に
    //   言語を切り替えると、言語パックが 429 で届かず、パックにしか訳の無い文(用語集・舞台裏の説明など)が
    //   日本語のまま残っていた(実ブラウザで再現: 重い枠を使い切った直後の中国語の画面に、かなが272文字残る)。
    //   言語パックと sw.js の取得が、利用者の /api/ の枠を1回ずつ減らしてもいた。
    //   保存先を読む /match/<id>・/sitemap.xml・/growth は、従来どおり共有の枠で守る。
    const seoIp = clientKeyFromRequest(req);
    const isStaticAsset = pathname === "/sw.js" || pathname === "/robots.txt" || /^\/i18n\.(en|zh|es)\.json$/.test(pathname);
    if (isStaticAsset ? rateLimited(`static|${seoIp}`, STATIC_RATE_LIMIT_PER_MINUTE) : rateLimited(seoIp)) {
      res.writeHead(429, { "Content-Type": "text/plain; charset=utf-8", "Retry-After": "30" });
      res.end("Too many requests");
      return;
    }
    const fwdProto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim();
    const seoOrigin = `${fwdProto || "http"}://${req.headers.host || "localhost"}`;
    try {
      if (pathname === "/growth") {
        // v95: 「どこから何人・どれだけ残ったか」の管理用一覧(データは /api/growth/traffic。同じ公開設定)
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache", "X-Robots-Tag": "noindex" });
        res.end(growthPageHtml());
        return;
      }
      if (pathname === "/sw.js") {
        const swPath = path.join(STATIC_ROOT, "sw.js");
        if (!fs.existsSync(swPath)) { res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }); res.end("Not found"); return; }
        res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-cache" });
        res.end(fs.readFileSync(swPath, "utf8"));
        return;
      }
      {
        const i18nMatch = /^\/i18n\.(en|zh|es)\.json$/.exec(pathname);
        if (i18nMatch) {
          const packPath = path.join(STATIC_ROOT, `i18n.${i18nMatch[1]}.json`);
          if (!fs.existsSync(packPath)) { res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" }); res.end("{}"); return; }
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=3600" });
          res.end(fs.readFileSync(packPath, "utf8"));
          return;
        }
      }
      if (pathname === "/robots.txt") {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=3600" });
        res.end(seoPages.robotsTxt(seoOrigin));
        return;
      }
      if (pathname === "/sitemap.xml") {
        const smKey = cacheKeyOf("seo-sitemap", [seoOrigin]);
        let xml = cacheGet(smKey);
        if (xml === undefined) {
          const built = UPSTASH_ENABLED ? await seoPages.buildSitemap({ upstashCmd }, seoOrigin)
            : await seoPages.buildSitemap({ upstashCmd: async () => [] }, seoOrigin);
          xml = built.xml;
          // v97: 索引を読めなかった(トップページだけの)サイトマップを1時間キャッシュしない(60秒)
          cacheSet(smKey, xml, built.readFailed ? 60 * 1000 : 60 * 60 * 1000);
        }
        res.writeHead(200, { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "public, max-age=3600" });
        res.end(xml);
        return;
      }
      const seoMatch = seoPages.MATCH_PATH_RE.exec(pathname);
      const fixtureIdStr = seoMatch[1];
      // v104.4: 試合ページを4言語で出す(?lang=en|zh|es。指定なし・ja・知らない値は日本語)。言語ごとに別のキャッシュにする
      const pageLang = seoPages.normLang(parsed.searchParams.get("lang"));
      // originもキーに含める(将来の独自ドメイン併用時に、別ホストのcanonicalを混ぜない)
      const pageKey = cacheKeyOf("seo-page", [fixtureIdStr, seoOrigin, pageLang]);
      let page = cacheGet(pageKey);
      if (page === undefined) {
        page = UPSTASH_ENABLED
          ? await seoPages.renderMatchPage({ upstashGetJSON, upstashCmd }, fixtureIdStr, seoOrigin, pageLang)
          : { status: 404, html: seoPages.renderNotFoundHtml(fixtureIdStr, seoOrigin, pageLang) };
        // v97: 読めなかった(503)結果は10分キャッシュしない(60秒だけ)。検索エンジンにも保存させない。
        cacheSet(pageKey, page, page.readFailed ? 60 * 1000 : 10 * 60 * 1000);
      }
      res.writeHead(page.status, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": page.readFailed ? "no-store" : "public, max-age=600",
        ...(page.readFailed ? { "Retry-After": "60" } : {}),
      });
      res.end(page.html);
      return;
    } catch (e) {
      // ページ生成の失敗でサーバー全体を巻き込まない(正直に503で返す)
      res.writeHead(503, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("temporarily unavailable");
      return;
    }
  }

  serveStatic(req, res, pathname);
}

// ---- v102 ★2: 起動時に「保存済みのデータセットに入っている学習リーグ」を反映する ----
//   あとから加えた各国リーグは、照合に通って保存済みのデータセットに入ったものだけを「学習した大会」に数える
//   (historicalBackfill.activateFromMeta)。毎朝の学習は自分で反映するが、デプロイや再起動の直後は
//   このプロセスがまだ目次を読んでいないので、ここで1回読む。読めなかったときは従来の15大会のまま動き、
//   30秒・2分・10分後にもう一度だけ試す(それでも読めなければ、次の朝の学習で反映される)。
const learnedLeaguesBoot = { loadedAt: null, tries: 0, error: null };
async function loadLearnedLeaguesFromStore() {
  if (!UPSTASH_ENABLED || learnedLeaguesBoot.loadedAt) return !!learnedLeaguesBoot.loadedAt;
  learnedLeaguesBoot.tries++;
  try {
    const meta = await upstashGetJSON(historicalBackfillLib.BACKFILL_META_KEY);
    historicalBackfillLib.activateFromMeta(meta); // 目次が無ければ何もしない(従来の大会だけのまま)
    learnedLeaguesBoot.loadedAt = new Date().toISOString();
    learnedLeaguesBoot.error = null;
    return true;
  } catch (e) {
    learnedLeaguesBoot.error = String((e && e.message) || e).slice(0, 120);
    console.warn(`[learned-leagues] 保存済みの学習リーグを読めませんでした(${learnedLeaguesBoot.tries}回目): ${learnedLeaguesBoot.error}`);
    return false;
  }
}
function scheduleLearnedLeaguesBootLoad() {
  if (!UPSTASH_ENABLED) return;
  const delays = [0, 30 * 1000, 2 * 60 * 1000, 10 * 60 * 1000];
  const attempt = (i) => {
    if (i >= delays.length || learnedLeaguesBoot.loadedAt) return;
    const timer = setTimeout(() => {
      // テストが保存先を差し替えているあいだは、あとからの再試行はしない(テストの保存先に余計な読み出しを足さない)
      if (i > 0 && upstashHooksActive) return;
      loadLearnedLeaguesFromStore().then((ok) => { if (!ok) attempt(i + 1); }).catch((e) => {
        console.warn("[learned-leagues] 予期しない失敗:", (e && e.message) || e);
      });
    }, delays[i]);
    if (timer && typeof timer.unref === "function") timer.unref();
  };
  attempt(0);
}

// ---- v103.1: 見出しの的中率(直近30日)の集計が無い(この版を上げた直後)・形が古いときだけ、起動のあとに1回作る ----
//   ふだんは毎日の学習が答え合わせのあとに作る(learning/headlineStats.js)。アップロードした直後から見出しを30日で出すため、
//   集計がまだ無いときに限り、起動の20秒後に1回だけ作る(作れなかったときは2分・10分後にもう一度)。
//   答え合わせ済みの記録(最大2000件)を読みながら小さな形にして数えるので、メモリはほとんど使わない。利用者の操作の瞬間には作らない(方針⑥)。
const headlineBoot = { state: "idle", tries: 0, at: null, result: null, error: null };
async function ensureHeadlineOnBoot() {
  if (!UPSTASH_ENABLED || headlineBoot.state === "done") return headlineBoot.state === "done";
  headlineBoot.tries++;
  try {
    const cur = await upstashGetJSONOrThrow(headlineStatsLib.HEADLINE_KEY);
    if (headlineStatsLib.isCurrentDoc(cur)) {
      headlineBoot.state = "done"; headlineBoot.result = "already"; headlineBoot.error = null;
      return true;
    }
    const r = await headlineStatsLib.rebuildFromStore({ upstashCmd, upstashSetJSON }, {
      dateKeyOf: (iso) => appDateKey(iso), keepLimit: dailyJobLib.OWN_PRED_RECENT_KEEP, nowIso: new Date().toISOString(), builtBy: "boot",
      // 読んでいるあいだに毎日の学習が新しい集計を保存していたら、上書きしない
      shouldWrite: async () => !headlineStatsLib.isCurrentDoc(await upstashGetJSONOrThrow(headlineStatsLib.HEADLINE_KEY)),
    });
    headlineBoot.at = new Date().toISOString();
    if (r.saved || r.empty || r.skipped) {
      headlineBoot.state = "done"; headlineBoot.result = r.saved ? "built" : r.skipped ? "already" : "empty"; headlineBoot.error = null;
      if (r.saved) cacheSet("reflections:public", undefined, 1); // 次の読み込みから30日の見出しにする
      return true;
    }
    headlineBoot.error = r.reasonJa || "unknown";
    return false;
  } catch (e) {
    headlineBoot.error = String((e && e.message) || e).slice(0, 120);
    console.warn(`[headline] 見出しの集計を作れませんでした(${headlineBoot.tries}回目): ${headlineBoot.error}`);
    return false;
  }
}
function scheduleHeadlineBootBuild() {
  if (!UPSTASH_ENABLED) return;
  const delays = [20 * 1000, 2 * 60 * 1000, 10 * 60 * 1000];
  const attempt = (i) => {
    if (i >= delays.length || headlineBoot.state === "done") return;
    const timer = setTimeout(() => {
      // テストが保存先を差し替えているあいだは作らない(テストの保存先に読み書きを足さない。テストは ensureHeadlineOnBoot を直接呼ぶ)
      if (upstashHooksActive) return;
      ensureHeadlineOnBoot().then((ok) => { if (!ok) attempt(i + 1); }).catch((e) => {
        console.warn("[headline] 予期しない失敗:", (e && e.message) || e);
      });
    }, delays[i]);
    if (timer && typeof timer.unref === "function") timer.unref();
  };
  attempt(0);
}

server.listen(PORT, () => {
  scheduleLearnedLeaguesBootLoad();
  scheduleHeadlineBootBuild(); // v103.1
  console.log(`soccer-analysis-ai-proxy: http://localhost:${PORT}/ で起動しました`);
  console.log(`APIキー設定: ${API_KEY ? "あり" : "なし(.envのAPI_FOOTBALL_KEYを設定してください)"}`);
  console.log(`AI予測の記録(Upstash Redis): ${UPSTASH_ENABLED ? "あり" : "なし(.envのUPSTASH_REDIS_REST_URL/TOKENを設定してください)"}`);
});

/**
 * ---- テスト専用のフック(本番の動作には一切影響しない) ----
 * 2026年8月・「正答率が更新されない」調査への対応で追加。
 *
 * なぜ必要か: この調査で見つかった欠陥(保留キューの先頭詰まり・
 * 一時的なUpstash障害での恒久的な取りこぼし・予測データが無い試合による
 * 枠の食い潰し)は、いずれも **「Redisの中身が実行後どう変わるか」でしか
 * 検証できない**。過去に「index.htmlに文字列が含まれるか」だけを見る
 * テストが、例外を投げるコードを合格させてしまった反省から、
 * 依存(Upstash / API-Football)を差し替えて実際にハンドラを動かせるようにする。
 * 本番では誰も呼ばないため、挙動は変わらない。
 */
function __setTestHooks(hooks) {
  if (!hooks) return;
  // ---- 検証で見つかった設計の穴 ----
  //   まとめ送り(upstashPipeline)は fetch を直接叩くため、
  //   テストが upstashCmd を差し替えても **そこだけ本物に出て行っていた**。
  //   保存先を差し替えたつもりで一部が素通りするのは、テストの意味を壊す。
  //   差し替えが行われたら、まとめ送りは使わず、差し替えられた入口を通す。
  if (hooks.upstashCmd || hooks.upstashGetJSON || hooks.upstashSetJSON) upstashHooksActive = true;
  if (hooks.upstashPipeline) upstashPipeline = hooks.upstashPipeline;
  // v94: 差し替えた保存先でも、健全性(storeHealth)と使用量の記録は本物と同じ経路を通す
  //   (保存先停止時の挙動をテストで再現するため。本番では誰も呼ばない)。
  if (hooks.upstashCmd) {
    const inner = hooks.upstashCmd;
    hooks.upstashCmd = async function hookedUpstashCmd(cmd) {
      countUpstashCommand(cmd, "single");
      try {
        const r = await inner(cmd);
        noteStoreOk();
        return r;
      } catch (e) {
        upstashUsage.failedCommands++;
        noteStoreError(e);
        throw e;
      }
    };
  }
  if (hooks.upstashCmd) upstashCmd = hooks.upstashCmd;
  if (hooks.upstashGetJSON) upstashGetJSON = hooks.upstashGetJSON;
  if (hooks.upstashSetJSON) upstashSetJSON = hooks.upstashSetJSON;
  // v92: learningDeps は起動時に関数の参照を写し取っているため、上の差し替えだけでは
  //   学習モジュール(精度トレンドのMGET等)が本物の保存先へ素通りしていた(テストで発見)。
  //   差し替えを同じ入口に揃える(本番では誰も呼ばないので挙動は変わらない)。
  if (hooks.upstashCmd) learningDeps.upstashCmd = hooks.upstashCmd;
  if (hooks.upstashGetJSON) learningDeps.upstashGetJSON = hooks.upstashGetJSON;
  if (hooks.upstashSetJSON) learningDeps.upstashSetJSON = hooks.upstashSetJSON;
  if (hooks.callApiFootball) callApiFootball = hooks.callApiFootball;
  if (hooks.handleFixturesToday) handleFixturesToday = hooks.handleFixturesToday;
  // 自己修復のテストで「学習が始まったか」だけを見たいときに差し替える
  if (hooks.runDailyLearning) runDailyLearning = hooks.runDailyLearning;
}

module.exports = {
  server,
  __setTestHooks,
  // v93: Skill専用レーンの単体検証用(本番では誰も呼ばない)
  __skillLaneForTest: { skillLaneFor, heavyBudgetPrecheck, heavyBudgetExceeded, chargeHeavyBudget, heavyBudgetToday, rateLimited, SKILL_LANE_KEY },
  // v95: 流入計測の検証用(本番では誰も呼ばない)
  __trafficForTest: {
    recordVisit, maybeFlushTraffic, buildTrafficReport, trafficNormalizeSource, growthPageHtml,
    state: () => ({ pending: [...traffic.pending.entries()].map(([d, m]) => [d, Object.fromEntries(m)]), knownDayKeys: [...traffic.knownDayKeys], accepted: traffic.accepted, rejected: traffic.rejected, flushFailures: traffic.flushFailures, flushedCommands: traffic.flushedCommands, lastFlushAt: traffic.lastFlushAt }),
    resetForTest: () => { traffic.pending.clear(); traffic.knownDayKeys.clear(); traffic.lastFlushAt = Date.now(); if (traffic.flushTimer) { clearTimeout(traffic.flushTimer); traffic.flushTimer = null; } traffic.flushInFlight = false; traffic.flushFailures = 0; traffic.flushedCommands = 0; traffic.accepted = 0; traffic.rejected = 0; traffic.lastAcceptedAt = null; traffic.http = { received: 0, rateLimited: 0, methodNotAllowed: 0, tooLarge: 0, badBody: 0, lastReceivedAt: null }; for (const k of [...cache.keys()]) if (String(k).startsWith("growth:traffic:")) cache.delete(k); },
  },
  // v97: 全体監査の修正の検証用(本番では誰も呼ばない)
  __v97ForTest: {
    cacheSetUnlessPerClient, isPerClientError, LIGHT_API_PATHS, LIGHT_RATE_LIMIT_PER_MINUTE,
    BUDGET_FLUSH_EVERY, BUDGET_FLUSH_INTERVAL_MS, maybeFlushBudget,
    heavyInflight, noteHeavyApiCall, heavyCtx, heavyBudgetExceeded, chargeHeavyBudget,
    refundLlmBudget, tryConsumeLlmBudget, llmBudgetState: () => ({ ...llmDailyBudget }),
    upstashMGetJSONStrict, handlePredictionsToday, handleDailyDiff, buildTodayPredictionEntry,
    cacheGet, cacheSet, clearCache: () => cache.clear(), cacheKeys: () => [...cache.keys()],
    releaseDailyRunLock, getOrLogPrediction,
  },
  // v98: 試合カードの知識・動的クラブ宇宙・根拠表示の検証用(本番では誰も呼ばない)
  __v98ForTest: {
    teamKnowledge, dynamicUniverse, buildPredictionBasis, handleFixtureAnalysis, handleFixturesToday,
    isStaticUniverseTeam, getPlayerObjectsForKnowledge,
    // 選手索引の行を直接差し込む(索引の読み込み経路を通さずに主力実測を検証する)
    setPlayerIndexRowsForTest: (rows, meta) => {
      playerIndexState.rows = Array.isArray(rows) ? rows : [];
      playerIndexState.meta = meta || { builtAt: new Date().toISOString() };
      playerIndexState.loadedAt = Date.now();
      playerIndexState.available = playerIndexState.rows.length > 0;
    },
    learningDeps,
  },
  // v100: 総点検(索引作り直しの鮮度ガード・保存先の差し替え・日次レポートの開示)の検証用(本番では誰も呼ばない)
  __v100ForTest: {
    rebuildPlayerIndexNow, loadPlayerIndex, INDEX_REBUILD_MIN_INTERVAL_MS, playerSearchDeps, clubDossier,
    playerIndexState: () => playerIndexState,
  },
  // v101: バックアップ export の partial 判定・較正済み記録の表示・日次レポート開示の検証用(本番では誰も呼ばない)
  __v101ForTest: {
    handleBackupExport, BACKUP_CORE_KEYS, buildTodayPredictionEntry, probCalibrationLib,
  },
  // v104.2: 回答AIの版上げ(深い自己診断・会話の経路の実績)の検証用(本番では誰も呼ばない)
  __v1042ForTest: {
    runLlmDeepDiagnostic, llmProviderDiagnostics, discussPathStats,
    resetLlmDeepDiag: (opts) => {
      llmDeepDiagState.running = false; llmDeepDiagState.startedAt = null; llmDeepDiagState.finishedAtMs = 0;
      if (!(opts && opts.keepResult)) llmDeepDiagState.result = null;      // keepResult: 結果は残して「30分のキャッシュが切れた」状態にする
      if (!(opts && opts.keepCount)) { llmDeepDiagState.day = null; llmDeepDiagState.runsToday = 0; }
    },
    llmDeepDiagInfo: () => ({ runsToday: llmDeepDiagState.runsToday, maxPerDay: LLM_DEEP_DIAG_MAX_PER_DAY, day: llmDeepDiagState.day }),
  },
  // v104.5: 大会の印(リーグのアイコン)の検証用(本番では誰も呼ばない)
  __v1045ForTest: { leagueLogoOf, leagueIdOrNull, LEAGUE_LOGO_RE },
  // v104.6: クラブの印(クラブチームのアイコン)の検証用(本番では誰も呼ばない)
  __v1046ForTest: { teamLogoOf, teamIdOrNull, TEAM_LOGO_RE, buildClubIdByName, loadClubIdByName, CLUB_ID_LOOKUP_WAIT_MS },
  // v104.7: 試合の一覧(リーグごとの表示・主な試合を先に残す)の検証用(本番では誰も呼ばない)
  // v103: テストから確かめるための内部の部品
  __v1031ForTest: { ensureHeadlineOnBoot, headlineBoot },
  __v103ForTest: { noteRunDailyCall, readRunDailyCalls, runCallsRecent, runCallsStats, RUN_CALLS_KEY, RUN_CALLS_KEEP, pickDailyReportParts, readPreKickPromotionState, preKickPromotionCache, preKickPromotionStats, upstashUsageSnapshot, buildTodayPredictionEntry, selectBestPickForToday,
    // 直前の観測の時計を巻き戻す(テスト用): tick = 3分の間隔 / scan = 30分ごとの一覧の読み直し
    lineupWatchRewind: (o) => { const x = o || {}; if (x.tick) lineupWatchLastTickMs = 0; if (x.scan) lineupKickoffCache.at = 0; return { ids: [...lineupKickoffCache.byId.keys()] }; } },
  __v1047ForTest: { fixturesTodayCacheKey, fixturesTodayInFlight, buildFixtureLeagueInfo, loadTrackedTeamCheck, clubJaNameLookup, clubIdByNameState, FIXTURES_DISPLAY_CAP, FIXTURES_PRIORITY_CAP, FIXTURES_MIN_OTHERS, FIXTURE_LEAGUE_DISPLAY_HEAD },
  // v104: 会話の改良と試合内容の予測の検証用(本番では誰も呼ばない)
  __v104ForTest: {
    handleDiscuss, buildDiscussSystemPrompt, parseDiscussOutputForMode, sanitizeDiscussHistory, sanitizeDiscussProfile,
    buildDiscussToolDeps, discussLlmErrorMessageJa, matchContentLib, buildTodayPredictionEntry,
    MATCH_ANALYSIS_TOOL_KEYS, handleMatchAnalysis,
    constants: { DISCUSS_TOOLS_ENABLED, DISCUSS_RESOLVE_SUBJECT, DISCUSS_TOOL_MAX_ROUNDS, DISCUSS_TOOL_MAX_CALLS, DISCUSS_HISTORY_TURNS },
  },
  // v102: 学習リーグの反映(起動時)の検証用(本番では誰も呼ばない)
  __v102ForTest: {
    releaseTuningMarkerOnExit,
    loadLearnedLeaguesFromStore,
    learnedLeaguesBoot: () => ({ ...learnedLeaguesBoot }),
    resetLearnedLeaguesBootForTest: () => { learnedLeaguesBoot.loadedAt = null; learnedLeaguesBoot.tries = 0; learnedLeaguesBoot.error = null; },
    stalledRetryAllowed, LEARN_STALLED_MS, LEARN_SWEEP_STALE_MS,
  },
  // v99: 同日2回目の学習ガード・保存先コマンド数の実測の検証用(本番では誰も呼ばない)
  __v99ForTest: {
    dailyLearningCompletedToday, alreadyCompletedTodayResponse, runDailyLearningThenQA, triggerDailyLearningForRepair,
    processCommands: () => upstashUsage.processCommands,
  },
  // v94: 保存先の健全性・使用量・空回り防止の検証用(本番では誰も呼ばない)
  __storeForTest: {
    storeIsDown, storeStatusSnapshot, upstashUsageSnapshot, upstashMGetJSON, upstashGetJSONOrThrow,
    tryAcquireDailyRunLock, maybeSelfHealDailyLearning, maybeWatchLineups, maybeFlushUpstashUsage,
    // v98: 終了時の積み上げ・件数しきい値
    flushUpstashUsageOnExit, UPSTASH_USAGE_FLUSH_MAX, usageUnflushed: () => upstashUsage.unflushed,
    noteCommandsForTest: (n) => { for (let i = 0; i < n; i++) countUpstashCommand(["GET", "test"], "single"); },
    isQuotaExceededMessage,
    selfHealSkipped: () => ({ ...selfHealSkippedForStore }),
    isLearningRunning: () => dailyLearningRunning,
    resetForTest: () => {
      storeHealth.consecutiveErrors = 0; storeHealth.totalErrors = 0; storeHealth.lastErrorAt = 0; storeHealth.lastErrorMessage = null;
      storeHealth.lastOkAt = 0; storeHealth.quotaExceeded = false; storeHealth.quotaExceededAt = 0; storeHealth.downSince = 0;
      learnSweepLastCheckedAt = 0; lineupWatchLastTickMs = 0; lineupKickoffCache.at = 0; lineupKickoffCache.byId = new Map();
      // v103 ★6: 差し替えの関門の控えと、起動からの件数も戻す
      preKickPromotionCache.at = 0; preKickPromotionCache.gate = null; preKickPromotionCache.models = null;
      runCallsRecent.length = 0; Object.assign(runCallsStats, { noted: 0, unauthorized: 0, lastUnauthorizedAt: null, forceLimited: 0, persistFailed: 0, lastPersistError: null });
      Object.assign(preKickPromotionStats, { promoted: 0, skippedDuelPicks: 0, skippedOther: 0, lastPromotedAt: null, lastError: null });
      selfHealSkippedForStore = { count: 0, lastAt: 0, lastReason: null };
      upstashUsage.lastFlushAt = 0; upstashUsage.unflushed = 0; upstashUsage.storedMonthTotal = null; upstashUsage.flushFailures = 0;
      upstashUsageBootLoaded = false;
    },
  },
  // テスト専用: プロセス内キャッシュの特定キーを消す(本番では誰も呼ばない)
  __clearCacheForTest: (key) => { try { cache.delete(key); } catch (e) { /* noop */ } },
  // 2026年8月7日: 1分あたりの上限(HTTP 429)への対処の検証用
  callApiFootball, apiRateSnapshot,
  handlePlayerSeasonStats,
  handleFixturesToday,
  handleFixtureAnalysis,
  handlePredictionsToday, buildTodayPredictionEntry, selectUpcomingPredictionRecords, // 利用者目線ラウンド: 今日のAI予想
  prioritizeFixturesForDisplay, // 利用者目線ラウンド: 表示上限の優先順位つき適用(テスト対象)
  handleBackupExport, // 精度証明ラウンド④: 学習状態の週次バックアップ
  handleCoachSearch,
  handleAccuracyStats,
  handleAutoCollectPredictions,
  handleDailyDiff, rebuildPlayerIndexNow, resolveTeamId, // v74: resolveTeamIdはテスト用に公開
  __clearCache: () => cache.clear(),   // テストで時間依存のキャッシュを跨ぐため
  handlePredictMatch,
  perfSnapshot, // 最終方針: 性能の常時計測(テスト・負荷試験から参照)
  handleDiscuss,
  sanitizeDiscussHistory, // v79(案5): 会話の文脈記憶の検証関数(テスト対象)
  maybeWatchLineups, // v57: スタメン確定ウォッチ(テストから直接駆動する)
  handleMatchup, buildScenarioFields, // v59: 任意対戦の分析・スコアシナリオ(テスト対象)
  getOrLogPrediction,
  resolvePrediction,
  outcomeFromScore,
  guessSeason,
  runDailyLearning,
  getGrowthLog,
  handleDebugStatus,
  handleLearningHealth,
  tryAcquireDailyRunLock,
  getApiBudget, // 監査・検証用に公開(予算の実消費を外から確認できるようにする)
  getApiPlanInfo,
  recordRateLimitHeaders,
  handleTeamViewHistory,
  handleMatchAnalysis,
  learningDeps,
  knowledgeStore,
  memoryStore,
  relationshipIndex,
  // 2026年8月・優先順位⑲/⑳
  knowledgeGraph,
  thoughtTimeline,
  clubDossier,
  clubProfileEngine,
  playerProfileEngine,
};
