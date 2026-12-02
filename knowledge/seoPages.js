/**
 * seoPages.js — v77(2026年9月1日・集客①)
 * ----------------------------------------------------------------------------
 * 検索エンジンからの流入の受け皿: 試合ごとの個別ページ+サイトマップ+robots。
 *
 * ■ なぜ作るか(利用者の承認済み方針)
 *   サイト全体が1枚のアプリ(index.html)のため、検索エンジンから見ると
 *   「ページが1枚しかないサイト」だった。「◯◯対◯◯ 予想」のような
 *   試合前検索の受け皿を、保存済みの予想レコードから自動生成する。
 *
 * ■ 設計原則(最終方針⑥の遵守)
 *   ・ここで行うのは「保存済みレコード(learn:ownpred:<id>)の読み出し+文字列組み立て」だけ。
 *   ・新しい計算・外部API呼び出し・LLMは一切使わない。
 *   ・呼び出し側(server.js)が10分キャッシュするため、同じ試合ページへの
 *     アクセスが集中してもUpstash読み出しは10分に1回。
 *   ・でっち上げ禁止: レコードに無い項目は書かない。答え合わせ前のページは
 *     「試合後にこのページで答え合わせします」と正直に書く。
 *
 * ■ v104.4(2026年11月27日): 4言語(日本語・英語・中国語・スペイン語)で出す
 *   これまでは日本語だけだった。英語・中国語・スペイン語を選んだ人が予想カードの「試合ページ」を開くと、
 *   日本語のページに飛んでいた(利用者のご指摘「日本語以外を選んでも細かい所が日本語のまま」の1つ)。
 *   ・/match/<id>?lang=en|zh|es で、その言語のページを返す。指定なし・ja・知らない値は、これまでどおり日本語。
 *   ・日本語のページの文は1文字も変えていない(増えたのは、各言語のページを指す hreflang の行だけ)。
 *   ・保存済みの記録にある日本語の文(根拠の名前・似た試合の集計)は、決まった形だけを言語ごとの文に組み直す。
 *     形が読み取れないものは、日本語以外のページには出さない(日本語のまま混ぜない・作り変えない)。
 *   ・クラブ名は、日本語のページでは日本語名、ほかの言語では提供元の表記(アルファベット)。
 *   ・開始時刻は、日本語のページでは日本時間、ほかの言語では UTC(見る人の国が分からないため、基準をはっきり書く)。
 */
"use strict";

const { CLUB_UNIVERSE } = require("../learning/clubUniverse");
const { oneX2ProbsOf } = require("../learning/accuracyTracker"); // v97: 判定に使った最終確率を優先(無ければλから)
const { scorelineOutcome } = require("../learning/predictionModel");

const MATCH_PATH_RE = /^\/match\/(\d{1,12})$/;
// サイトマップ用の軽量索引(JSON文字列のリスト)。予想の保存時に1件RPUSHするだけ。
const INDEX_KEY = "seo:matches";
const INDEX_CAP = 600;      // 索引の保持上限(直近600試合)
const SITEMAP_URL_CAP = 500; // サイトマップに載せる上限

// ---- v104.4: ページの言語 ----
const PAGE_LANGS = ["ja", "en", "zh", "es"];
const HTML_LANG = { ja: "ja", en: "en", zh: "zh-CN", es: "es" };
/** ?lang の値を、対応している言語にそろえる(指定なし・知らない値は日本語) */
function normLang(v) {
  const s = String(v == null ? "" : v).trim().toLowerCase();
  if (s === "zh-cn" || s === "zh-hans") return "zh";
  return PAGE_LANGS.includes(s) ? s : "ja";
}
/** ページの文(日本語は v77 からの文のまま。値は ${0} ${1} … に入れる) */
const TX = {
  siteName: { ja: "サッカー分析AI", en: "Football Analysis AI", zh: "足球分析AI", es: "IA de Análisis de Fútbol" },
  unknownTeam: { ja: "不明", en: "Unknown", zh: "未知", es: "Desconocido" },
  title: { ja: "${0} vs ${1} のAI予想", en: "${0} vs ${1} — AI prediction", zh: "${0} vs ${1} 的AI预测", es: "${0} vs ${1}: pronóstico de la IA" },
  titleResolved: { ja: "${0} vs ${1} のAI予想と結果", en: "${0} vs ${1} — AI prediction and result", zh: "${0} vs ${1} 的AI预测与结果", es: "${0} vs ${1}: pronóstico de la IA y resultado" },
  descLead: { ja: "サッカー分析AIによる${0} vs ${1}の勝敗予想", en: "Football Analysis AI's win/draw/loss prediction for ${0} vs ${1}", zh: "足球分析AI对${0} vs ${1}的胜负预测", es: "Pronóstico de victoria, empate o derrota de la IA de Análisis de Fútbol para ${0} vs ${1}" },
  descPred: { ja: "予想: ${0}", en: "Prediction: ${0}", zh: "预测: ${0}", es: "Pronóstico: ${0}" },
  descResult: { ja: "結果: ${0}-${1}", en: "Result: ${0}-${1}", zh: "结果: ${0}-${1}", es: "Resultado: ${0}-${1}" },
  descTail: { ja: "外れも隠さず答え合わせを公開しています。", en: "Every prediction is checked after the match and published, misses included.", zh: "每个预测都会在赛后核对并公开,失误也不隐瞒。", es: "Cada pronóstico se comprueba tras el partido y se publica, fallos incluidos." },
  descJoin: { ja: "。", en: ". ", zh: "。", es: ". " },
  homeWin: { ja: "${0}(ホーム)の勝利", en: "${0} (home) win", zh: "${0}(主队)获胜", es: "Victoria de ${0} (local)" },
  awayWin: { ja: "${0}(アウェイ)の勝利", en: "${0} (away) win", zh: "${0}(客队)获胜", es: "Victoria de ${0} (visitante)" },
  draw: { ja: "引き分け", en: "Draw", zh: "平局", es: "Empate" },
  thLeague: { ja: "大会", en: "Competition", zh: "赛事", es: "Competición" },
  friendlyNote: { ja: "(親善など・参考扱い)", en: " (friendly or similar — for reference only)", zh: "(友谊赛等,仅供参考)", es: " (amistoso o similar; solo como referencia)" },
  thKickoff: { ja: "キックオフ", en: "Kick-off", zh: "开球时间", es: "Inicio" },
  thPrediction: { ja: "AIの予想", en: "AI prediction", zh: "AI的预测", es: "Pronóstico de la IA" },
  topScore: { ja: "(最有力スコア ${0})", en: " (most likely score ${0})", zh: "(最可能比分 ${0})", es: " (marcador más probable ${0})" },
  thProbs: { ja: "勝率の見立て", en: "Win probabilities", zh: "胜率估计", es: "Probabilidades" },
  thFactor: { ja: "根拠(最重要要素)", en: "Main reason (top factor)", zh: "依据(最重要因素)", es: "Motivo (factor principal)" },
  thMethod: { ja: "判定方式", en: "How the verdict was made", zh: "判定方式", es: "Método" },
  blend: { ja: "市場オッズ${0}%+AI${1}%の合成判定", en: "A blend of market odds ${0}% + AI ${1}%", zh: "市场赔率${0}%+AI${1}%的合成判定", es: "Combinación de cuotas del mercado ${0} % + IA ${1} %" },
  thMarket: { ja: "市場(オッズ)比較", en: "Versus the market (odds)", zh: "与市场(赔率)对比", es: "Frente al mercado (cuotas)" },
  edgeBull: { ja: "AIは市場より強気(${0}pt)", en: "The AI is more bullish than the market (${0}pt)", zh: "AI比市场更乐观(${0}pt)", es: "La IA es más optimista que el mercado (${0} pt)" },
  edgeBear: { ja: "AIは市場より弱気(${0}pt)", en: "The AI is more cautious than the market (${0}pt)", zh: "AI比市场更保守(${0}pt)", es: "La IA es más prudente que el mercado (${0} pt)" },
  thModel: { ja: "使用モデル", en: "Model used", zh: "使用的模型", es: "Modelo usado" },
  model: { ja: "自前予測モデル(学習v${0}の重み)", en: "Our own prediction model (weights from learning v${0})", zh: "自研预测模型(学习v${0}的权重)", es: "Modelo de predicción propio (pesos del aprendizaje v${0})" },
  thCaution: { ja: "ご注意", en: "Note", zh: "注意", es: "Aviso" },
  unlearned: { ja: "この大会はAIがまだ過去試合を学習していないため、参考予想です。", en: "The AI has not yet learned from past matches of this competition, so this prediction is for reference only.", zh: "AI尚未学习该赛事的历史比赛,因此本预测仅供参考。", es: "La IA aún no ha aprendido de partidos pasados de esta competición, así que este pronóstico es solo orientativo." },
  h2Result: { ja: "答え合わせ(実際の結果)", en: "Answer check (the actual result)", zh: "核对结果(实际赛果)", es: "Comprobación (resultado real)" },
  thActual: { ja: "実際の結果", en: "Actual result", zh: "实际结果", es: "Resultado real" },
  resultUnknown: { ja: "結果不明", en: "Result unknown", zh: "结果未知", es: "Resultado desconocido" },
  thWinner: { ja: "勝敗の予想", en: "Win/draw/loss prediction", zh: "胜负预测", es: "Pronóstico del resultado" },
  hit: { ja: "✅ 的中", en: "✅ Correct", zh: "✅ 命中", es: "✅ Acierto" },
  miss: { ja: "❌ 外れ", en: "❌ Missed", zh: "❌ 未中", es: "❌ Fallo" },
  thScoreline: { ja: "スコアまでの予想", en: "Exact score prediction", zh: "比分预测", es: "Pronóstico del marcador exacto" },
  scoreHit: { ja: "✅ 完全的中", en: "✅ Exact score correct", zh: "✅ 比分完全命中", es: "✅ Marcador exacto acertado" },
  scoreMiss: { ja: "❌ 外れ(予想 ${0})", en: "❌ Missed (predicted ${0})", zh: "❌ 未中(预测 ${0})", es: "❌ Fallo (pronóstico ${0})" },
  // 値は ${0} = アプリ本体へのリンク先。HTML をそのまま含む(値は呼び出し側で esc 済みのものだけを渡す)
  missPolicy: {
    ja: "外れも隠さず載せるのが、このAIの方針です。外した理由の分析は<a href=\"${0}\">アプリ本体の「🙈 AIの反省」タブ</a>で公開しています。",
    en: "This AI's policy is to publish its misses too. The analysis of why it missed is published in <a href=\"${0}\">the \"🙈 AI Reflections\" tab of the app</a>.",
    zh: "不隐瞒失误是这个AI的方针。失误原因的分析公开在<a href=\"${0}\">应用内的“🙈 AI的反思”标签页</a>。",
    es: "La política de esta IA es publicar también sus fallos. El análisis de por qué falló se publica en <a href=\"${0}\">la pestaña «🙈 Autocrítica» de la app</a>.",
  },
  h2Pending: { ja: "答え合わせについて", en: "About the answer check", zh: "关于核对结果", es: "Sobre la comprobación" },
  pending: {
    ja: "この試合が終わると、AIが結果を照合し、このページに<strong>的中か外れかを必ず追記</strong>します(外れても隠しません)。予想は毎朝の学習時に保存されたもので、後から書き換えることはありません。",
    en: "When this match ends, the AI checks the result and <strong>always adds whether it was right or wrong</strong> to this page (misses are not hidden). The prediction was saved during the morning learning run and is never rewritten afterwards.",
    zh: "比赛结束后,AI会核对结果,并<strong>一定在本页追加命中或未中</strong>(未中也不隐瞒)。预测是在每天早晨学习时保存的,之后不会修改。",
    es: "Cuando termine este partido, la IA comprobará el resultado y <strong>añadirá siempre si acertó o falló</strong> en esta página (los fallos no se ocultan). El pronóstico se guardó durante el aprendizaje de la mañana y no se reescribe después.",
  },
  subtitle: { ja: "サッカー分析AIの試合予想ページ", en: "Match prediction page by Football Analysis AI", zh: "足球分析AI的比赛预测页面", es: "Página de pronóstico del partido de la IA de Análisis de Fútbol" },
  h2Prediction: { ja: "AIの予想", en: "AI prediction", zh: "AI的预测", es: "Pronóstico de la IA" },
  h2About: { ja: "このAIについて", en: "About this AI", zh: "关于这个AI", es: "Sobre esta IA" },
  about: {
    ja: "毎朝、実データで学習した自前モデルが予想を生成・保存し、試合後に必ず答え合わせして精度を全公開しています(外れも隠しません)。今日の全試合の予想・的中率の実測・AIとの予想対決はアプリ本体でどうぞ。",
    en: "Every morning, our own model — trained on real data — generates and saves its predictions, checks every one after the match and publishes its accuracy in full (misses included). See all of today's predictions, the measured hit rate and the prediction duel against the AI in the app.",
    zh: "每天早晨,用真实数据学习的自研模型会生成并保存预测,赛后一定核对结果并完整公开准确率(失误也不隐瞒)。今天全部比赛的预测、实测命中率以及与AI的预测对决,请在应用内查看。",
    es: "Cada mañana, nuestro propio modelo —entrenado con datos reales— genera y guarda sus pronósticos, los comprueba todos tras el partido y publica su precisión completa (fallos incluidos). Consulta en la app todos los pronósticos de hoy, la tasa de acierto medida y el duelo de pronósticos contra la IA.",
  },
  cta: { ja: "⚽ 今日のAI予想を見る", en: "⚽ See today's AI predictions", zh: "⚽ 查看今天的AI预测", es: "⚽ Ver los pronósticos de hoy" },
  footer: {
    ja: "このページは保存済みの予想レコードから自動生成されています。予想の後出し・書き換えはありません。",
    en: "This page is generated automatically from the saved prediction record. Predictions are never made after the fact or rewritten.",
    zh: "本页面由已保存的预测记录自动生成。预测不会事后补写或修改。",
    es: "Esta página se genera automáticamente a partir del registro de pronóstico guardado. Los pronósticos no se hacen a posteriori ni se reescriben.",
  },
  nfTitle: { ja: "この試合の予想は見つかりませんでした", en: "No prediction found for this match", zh: "未找到这场比赛的预测", es: "No se encontró el pronóstico de este partido" },
  nfH1: { ja: "この試合の予想レコードは見つかりませんでした", en: "The prediction record for this match was not found", zh: "未找到这场比赛的预测记录", es: "No se encontró el registro de pronóstico de este partido" },
  nfBody: {
    ja: "この試合ID(${0})の予想は、まだ作られていないか、保存期限(答え合わせ後180日)を過ぎて削除されています。作りものの予想を代わりに表示することはしません。",
    en: "The prediction for this match ID (${0}) has either not been made yet or was deleted after its retention period (180 days after the answer check). We never show a made-up prediction in its place.",
    zh: "该比赛ID(${0})的预测尚未生成,或已超过保存期限(核对结果后180天)而被删除。我们不会用编造的预测来代替。",
    es: "El pronóstico de este ID de partido (${0}) aún no se ha generado o se eliminó al superar su plazo de conservación (180 días tras la comprobación). Nunca mostramos un pronóstico inventado en su lugar.",
  },
  unTitle: { ja: "一時的に表示できません", en: "Temporarily unavailable", zh: "暂时无法显示", es: "No disponible temporalmente" },
  unH1: { ja: "この試合のページは一時的に表示できません", en: "This match page is temporarily unavailable", zh: "这场比赛的页面暂时无法显示", es: "La página de este partido no está disponible temporalmente" },
  unBody: {
    ja: "予想の保存先に接続できなかったため、試合ID(${0})の予想を読み出せませんでした。予想が無いという意味ではありません。1分ほど待って再読み込みしてください。",
    en: "We could not connect to where predictions are stored, so the prediction for match ID (${0}) could not be read. This does not mean there is no prediction. Please wait about a minute and reload.",
    zh: "无法连接到预测的保存位置,因此未能读取比赛ID(${0})的预测。这并不表示没有预测。请等待约1分钟后重新加载。",
    es: "No pudimos conectar con el almacén de pronósticos, así que no se pudo leer el pronóstico del ID de partido (${0}). Esto no significa que no haya pronóstico. Espera alrededor de un minuto y vuelve a cargar.",
  },
};
/** その言語の文を返す。値は ${0} ${1} … に入れる(知らない鍵は空文字) */
function tx(key, lang, ...vals) {
  const row = TX[key];
  if (!row) return "";
  const tpl = row[lang] !== undefined ? row[lang] : row.ja;
  return tpl.replace(/\$\{(\d)\}/g, (_, i) => (vals[+i] === undefined || vals[+i] === null ? "" : String(vals[+i])));
}
/** 根拠の名前(予測モデルの特徴量)。鍵は learning/predictionModel.js の FEATURE_LABELS_JA と同じ。訳は画面(index.html)の辞書と同じ */
const FACTOR_LABELS = {
  homeAdvantage: { ja: "ホームアドバンテージ", en: "Home advantage", zh: "主场优势", es: "Ventaja de jugar en casa" },
  formDiff: { ja: "直近フォーム", en: "Recent form", zh: "近期状态", es: "Forma reciente" },
  goalRateDiff: { ja: "得点力・失点率", en: "Scoring & concession rates", zh: "进攻与失球率", es: "Goles a favor y en contra" },
  injuryDiff: { ja: "怪我人", en: "Injuries", zh: "伤病", es: "Lesionados" },
  standingsDiff: { ja: "順位・勝点", en: "Standings & points", zh: "排名与积分", es: "Clasificación y puntos" },
  headToHeadDiff: { ja: "過去対戦成績", en: "Head-to-head", zh: "历史交锋", es: "Cara a cara" },
  fatigueDiff: { ja: "過密日程(疲労)", en: "Fixture congestion (fatigue)", zh: "赛程密集(疲劳)", es: "Congestión de calendario (fatiga)" },
  venueDiff: { ja: "ホーム/アウェイ別の成績", en: "Home/away splits", zh: "主客场战绩", es: "Rendimiento local/visitante" },
  suspensionDiff: { ja: "出場停止", en: "Suspensions", zh: "停赛", es: "Sanciones" },
  xgDiff: { ja: "xG(期待得点)の質", en: "xG (expected goals) quality", zh: "xG(预期进球)质量", es: "Calidad de xG (goles esperados)" },
  topScorerDiff: { ja: "エースの得点力", en: "Star striker's scoring", zh: "核心射手的得分力", es: "Pegada del killer" },
  marketEdge: { ja: "市場オッズ(ブックメーカーの評価)", en: "Market odds (bookmakers' view)", zh: "市场赔率(博彩公司评估)", es: "Cuotas del mercado (visión de las casas)" },
  ratingLambdaDiff: { ja: "チームの地力(長期レーティング)", en: "Team's underlying strength (long-term rating)", zh: "球队实力(长期评级)", es: "Fuerza de fondo del equipo (rating a largo plazo)" },
  clubEloDiff: { ja: "クラブElo(独立の外部レーティング)", en: "Club Elo (independent external rating)", zh: "俱乐部Elo(独立外部评级)", es: "Elo de clubes (rating externo independiente)" },
  squadRatingDiff: { ja: "主力選手の評価点(今季の実測平均)", en: "Core-player rating (this season's measured average)", zh: "主力球员评分(本赛季实测平均)", es: "Valoración de titulares (media medida de esta temporada)" },
};
/** 根拠の名前を、その言語で返す。日本語のページは記録の文(labelJa)のまま。訳の無い名前は、日本語以外のページには出さない(null) */
function factorLabel(f, lang) {
  if (!f) return null;
  if (lang === "ja") return f.labelJa || null;
  let row = (f.key && Object.prototype.hasOwnProperty.call(FACTOR_LABELS, f.key)) ? FACTOR_LABELS[f.key] : null;
  if (!row && f.labelJa) row = Object.values(FACTOR_LABELS).find((r) => r.ja === f.labelJa) || null;
  return row ? row[lang] : null;
}
/** 似た試合の集計(learning/similarityIndex.js の summarizeSimilarMatchesJa が作る文)を、その言語の文に組み直す。
 *   形が読み取れないときは null(日本語以外のページには出さない) */
const SIMILAR_RE = /^特徴量\(フォーム・得点力・順位・xG・怪我・日程\)が似た状況の過去(\d+)試合の実結果: (.+)$/;
const SIMILAR_PART_RE = /^(ホーム勝ち|引き分け|アウェイ勝ち)(\d+)$/;
function similarPastLine(textJa, lang) {
  if (!textJa) return null;
  if (lang === "ja") return String(textJa);
  const m = SIMILAR_RE.exec(String(textJa));
  if (!m) return null;
  const names = {
    en: { "ホーム勝ち": "home wins", "引き分け": "draws", "アウェイ勝ち": "away wins" },
    zh: { "ホーム勝ち": "主胜", "引き分け": "平局", "アウェイ勝ち": "客胜" },
    es: { "ホーム勝ち": "victorias locales", "引き分け": "empates", "アウェイ勝ち": "victorias visitantes" },
  }[lang];
  const parts = [];
  for (const raw of m[2].split("・")) {
    const pm = SIMILAR_PART_RE.exec(raw.trim());
    if (!pm) return null;
    parts.push(lang === "zh" ? `${names[pm[1]]}${pm[2]}` : `${names[pm[1]]} ${pm[2]}`);
  }
  if (!parts.length) return null;
  const n = m[1];
  if (lang === "en") return `Real results of ${n} past matches with similar features (form, scoring, position, xG, injuries, schedule): ${parts.join(", ")}`;
  if (lang === "zh") return `特征(状态、进球能力、排名、xG、伤病、赛程)相似的过去${n}场比赛的实际结果: ${parts.join("、")}`;
  return `Resultados reales de ${n} partidos pasados con rasgos similares (forma, gol, posición, xG, lesiones, calendario): ${parts.join(", ")}`;
}
/** そのページ自身の URL(日本語は従来どおり /match/<id>。ほかの言語は ?lang= を付ける) */
function pageUrl(base, fixtureId, lang) {
  const u = `${base}/match/${String(fixtureId)}`;
  return lang === "ja" ? u : `${u}?lang=${lang}`;
}
/** 「アプリを開く」の行き先。日本語のページは従来どおり「/」。ほかの言語のページからは、その言語を渡す(/?lang=es)。
 *  アプリは、言語をまだ選んでいない人にだけ、この言語で画面を出す(選んで保存してある人は、その選択が優先。index.html の urlLang)。 */
function appUrl(base, lang) {
  return `${base}/${lang !== "ja" && PAGE_LANGS.includes(lang) ? `?lang=${lang}` : ""}`;
}
/** 各言語のページを指す行(検索エンジンが、言語ごとのページを同じ内容の別言語版として扱えるように) */
function alternateLinks(base, fixtureId) {
  const lines = PAGE_LANGS.map((l) => `<link rel="alternate" hreflang="${HTML_LANG[l]}" href="${esc(pageUrl(base, fixtureId, l))}">`);
  lines.push(`<link rel="alternate" hreflang="x-default" href="${esc(pageUrl(base, fixtureId, "ja"))}">`);
  return lines.join("\n");
}

// ---- クラブ名の日本語化(CLUB_UNIVERSEの静的対応表のみ。推測しない) ----
let JA_BY_EN = null;
function jaNameOf(nameEn) {
  if (!nameEn) return null;
  if (!JA_BY_EN) {
    JA_BY_EN = new Map();
    for (const c of CLUB_UNIVERSE) {
      if (c && c.nameEn && c.nameJa) JA_BY_EN.set(String(c.nameEn).toLowerCase(), c.nameJa);
    }
  }
  return JA_BY_EN.get(String(nameEn).toLowerCase()) || null;
}
function displayName(nameEn, langIn) {
  const lang = langIn || "ja";
  // v104.4: 日本語以外のページでは、提供元の表記(アルファベット)のまま出す
  if (lang !== "ja") return String(nameEn || tx("unknownTeam", lang));
  const ja = jaNameOf(nameEn);
  return ja ? `${ja}` : String(nameEn || "不明");
}

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function fmtKickoffJa(iso) {
  if (!iso) return null;
  try {
    const d = new Date(iso);
    if (!Number.isFinite(d.getTime())) return null;
    return d.toLocaleString("ja-JP", {
      timeZone: "Asia/Tokyo", year: "numeric", month: "numeric", day: "numeric",
      hour: "2-digit", minute: "2-digit",
    }) + "(日本時間)";
  } catch (e) { return null; }
}
/** v104.4: 開始時刻を、その言語の書き方で。日本語は従来どおり日本時間。ほかの言語は UTC(基準をはっきり書く) */
function fmtKickoff(iso, lang) {
  if (lang === "ja" || !lang) return fmtKickoffJa(iso);
  if (!iso) return null;
  try {
    const d = new Date(iso);
    if (!Number.isFinite(d.getTime())) return null;
    const locale = lang === "zh" ? "zh-CN" : lang === "es" ? "es-ES" : "en-GB";
    return d.toLocaleString(locale, {
      timeZone: "UTC", year: "numeric", month: "short", day: "numeric",
      hour: "2-digit", minute: "2-digit", hour12: false,
    }) + (lang === "zh" ? "(UTC)" : " (UTC)");
  } catch (e) { return null; }
}

function outcomeLabelJa(winner, homeName, awayName) {
  if (winner === "home") return `${homeName}(ホーム)の勝利`;
  if (winner === "away") return `${awayName}(アウェイ)の勝利`;
  if (winner === "draw") return "引き分け";
  return null;
}
/** v104.4: 勝敗の言い方を、その言語で */
function outcomeLabel(winner, homeName, awayName, lang) {
  if (lang === "ja" || !lang) return outcomeLabelJa(winner, homeName, awayName);
  if (winner === "home") return tx("homeWin", lang, homeName);
  if (winner === "away") return tx("awayWin", lang, awayName);
  if (winner === "draw") return tx("draw", lang);
  return null;
}

// ---- サイトマップ索引への追記(毎朝の学習で予想を保存した直後に1回) ----
async function recordMatchIndexEntry(deps, record) {
  if (!deps || typeof deps.upstashCmd !== "function" || !record || !record.fixtureId) return false;
  const entry = JSON.stringify({
    id: String(record.fixtureId),
    kickoff: record.kickoff || null,
    home: record.homeTeamEn || null,
    away: record.awayTeamEn || null,
  });
  await deps.upstashCmd(["RPUSH", INDEX_KEY, entry]);
  await deps.upstashCmd(["LTRIM", INDEX_KEY, String(-INDEX_CAP), "-1"]);
  return true;
}

// ---- sitemap.xml ----
async function buildSitemapXml(deps, origin) {
  return (await buildSitemap(deps, origin)).xml;
}
// v97: 読めなかった事実も返す版(呼び出し側は失敗結果を長くキャッシュしない)
async function buildSitemap(deps, origin) {
  const base = String(origin || "").replace(/\/+$/, "");
  const urls = [`  <url><loc>${esc(base)}/</loc><changefreq>daily</changefreq></url>`];
  let rows = [];
  let readFailed = false;
  try {
    rows = (await deps.upstashCmd(["LRANGE", INDEX_KEY, "0", "-1"])) || [];
  } catch (e) { rows = []; readFailed = true; } // v97: 読めなかった事実を呼び出し側へ返す(1時間キャッシュしないため)
  const seen = new Set();
  const items = [];
  for (const raw of rows) {
    try {
      const it = JSON.parse(raw);
      if (!it || !it.id || seen.has(it.id)) continue;
      seen.add(it.id);
      items.push(it);
    } catch (e) { /* 壊れた行は載せない(サイトマップ全体は生かす) */ }
  }
  items.sort((a, b) => String(b.kickoff || "").localeCompare(String(a.kickoff || "")));
  for (const it of items.slice(0, SITEMAP_URL_CAP)) {
    const lastmod = (typeof it.kickoff === "string" && /^\d{4}-\d{2}-\d{2}/.test(it.kickoff))
      ? `<lastmod>${it.kickoff.slice(0, 10)}</lastmod>` : "";
    urls.push(`  <url><loc>${esc(base)}/match/${esc(it.id)}</loc>${lastmod}</url>`);
  }
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>\n`;
  return { xml, readFailed, urlCount: urls.length };
}

// ---- robots.txt ----
function robotsTxt(origin) {
  const base = String(origin || "").replace(/\/+$/, "");
  return `User-agent: *\nAllow: /\n\nSitemap: ${base}/sitemap.xml\n`;
}

// ---- 試合ページ本体 ----
// v104.4: 3つ目の引数で言語を選べる(指定なし・ja・知らない値は日本語。日本語の文は v77 からのまま)
function renderMatchPageHtml(record, origin, langIn) {
  const lang = normLang(langIn);
  const T = (key, ...vals) => tx(key, lang, ...vals);
  const base = String(origin || "").replace(/\/+$/, "");
  const home = displayName(record.homeTeamEn, lang);
  const away = displayName(record.awayTeamEn, lang);
  const canonical = esc(pageUrl(base, record.fixtureId, lang));
  const kickoffJa = fmtKickoff(record.kickoff, lang);
  const resolved = record.resolved === true;

  // 勝率(判定に実際に使った最終確率。v97より前の記録は保存済みλから導く既存モデルの分布。新しい推定はしない)
  const probs = oneX2ProbsOf(record);
  const pct = (x) => Math.round(Number(x) * 100);

  const predLabel = outcomeLabel(record.predictedWinner, home, away, lang);
  // 勝敗と矛盾するスコアは出さない(SPAと同じ整合ルール)
  const scoreline = (record.predictedScoreline
    && scorelineOutcome(record.predictedScoreline) === record.predictedWinner)
    ? record.predictedScoreline : null;

  const topFactor = Array.isArray(record.factorImportance)
    ? (record.factorImportance.find((f) => f && f.stars > 0) || null) : null;
  const topFactorLabel = factorLabel(topFactor, lang);

  const title = T(resolved ? "titleResolved" : "title", home, away);
  const descParts = [T("descLead", home, away)];
  if (predLabel) descParts.push(T("descPred", predLabel));
  // v104.4: 得点が記録されていない(null)ときは、結果の部分を書かない(以前は説明文に「結果: null-null」と出ていた)
  if (resolved && record.actualScore && Number.isFinite(Number(record.actualScore.home)) && record.actualScore.home !== null
    && Number.isFinite(Number(record.actualScore.away)) && record.actualScore.away !== null) {
    descParts.push(T("descResult", Number(record.actualScore.home), Number(record.actualScore.away)));
  }
  descParts.push(T("descTail"));
  const desc = descParts.join(T("descJoin"));

  const rows = [];
  if (record.league) rows.push(`<tr><th>${T("thLeague")}</th><td>${esc(record.league)}${record.official === false ? T("friendlyNote") : ""}</td></tr>`);
  if (kickoffJa) rows.push(`<tr><th>${T("thKickoff")}</th><td>${esc(kickoffJa)}</td></tr>`);
  if (predLabel) rows.push(`<tr><th>${T("thPrediction")}</th><td><strong>${esc(predLabel)}</strong>${scoreline ? T("topScore", esc(scoreline)) : ""}</td></tr>`);
  if (probs) {
    rows.push(`<tr><th>${T("thProbs")}</th><td>${esc(home)} ${pct(probs.homeWin)}% / ${T("draw")} ${pct(probs.draw)}% / ${esc(away)} ${pct(probs.awayWin)}%</td></tr>`);
  }
  if (topFactor && topFactorLabel) rows.push(`<tr><th>${T("thFactor")}</th><td>${esc(topFactorLabel)}</td></tr>`);
  if (record.blendUsed && Number.isFinite(record.blendUsed.marketPct)) {
    rows.push(`<tr><th>${T("thMethod")}</th><td>${T("blend", Number(record.blendUsed.marketPct), Number(record.blendUsed.aiPct))}</td></tr>`);
  }
  if (Number.isFinite(record.marketEdgePt)) {
    rows.push(`<tr><th>${T("thMarket")}</th><td>${T(record.marketEdgePt > 0 ? "edgeBull" : "edgeBear", `${record.marketEdgePt > 0 ? "+" : ""}${Number(record.marketEdgePt)}`)}</td></tr>`);
  }
  if (Number.isFinite(record.weightsVersion)) rows.push(`<tr><th>${T("thModel")}</th><td>${T("model", Number(record.weightsVersion))}</td></tr>`);
  if (record.learnedCompetition === false) {
    rows.push(`<tr><th>${T("thCaution")}</th><td>${T("unlearned")}</td></tr>`);
  }

  let resultHtml = "";
  if (resolved) {
    const actualLabel = outcomeLabel(record.actualWinner, home, away, lang) || T("resultUnknown");
    const score = (record.actualScore && record.actualScore.home !== null && record.actualScore.home !== undefined)
      ? `${Number(record.actualScore.home)} - ${Number(record.actualScore.away)}` : null;
    const hit = record.correct === true;
    // スコア一致は表記ゆれを避けるため数値で比較する(判定できる材料が無ければ書かない)
    let scorelineHit = null;
    if (scoreline && record.actualScore) {
      const m = /^(\d+)-(\d+)$/.exec(scoreline);
      if (m) scorelineHit = Number(m[1]) === Number(record.actualScore.home) && Number(m[2]) === Number(record.actualScore.away);
    }
    resultHtml = `
    <h2>${T("h2Result")}</h2>
    <table>
      <tr><th>${T("thActual")}</th><td><strong>${esc(actualLabel)}</strong>${score ? `${lang === "en" || lang === "es" ? " " : ""}(${esc(score)})` : ""}</td></tr>
      <tr><th>${T("thWinner")}</th><td>${hit ? T("hit") : T("miss")}</td></tr>
      ${scorelineHit !== null ? `<tr><th>${T("thScoreline")}</th><td>${scorelineHit ? T("scoreHit") : T("scoreMiss", esc(scoreline))}</td></tr>` : ""}
    </table>
    <p class="note">${T("missPolicy", `${esc(base)}/`)}</p>`;
  } else {
    resultHtml = `
    <h2>${T("h2Pending")}</h2>
    <p>${T("pending")}</p>`;
  }
  const similarLine = similarPastLine(record.similarPastJa, lang);

  const html = `<!DOCTYPE html>
<html lang="${HTML_LANG[lang]}">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${esc(title)} | ${T("siteName")}</title>
<meta name="description" content="${esc(desc)}">
<link rel="canonical" href="${canonical}">
${alternateLinks(base, record.fixtureId)}
<meta property="og:type" content="article">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:url" content="${canonical}">
<meta property="og:site_name" content="${T("siteName")}">
<meta property="og:image" content="${esc(base)}/icon-512.png">
<meta name="twitter:card" content="summary">
<link rel="icon" href="${esc(base)}/icon-192.png">
<style>
  body { font-family: -apple-system, "Hiragino Kaku Gothic ProN", "Noto Sans JP", Meiryo, sans-serif; background: #f9f9f7; color: #0b0b0b; margin: 0; padding: 16px; line-height: 1.7; }
  main { max-width: 720px; margin: 0 auto; background: #fff; border: 1px solid #e2e0db; border-radius: 12px; padding: 20px 22px; }
  h1 { font-size: 22px; margin: 0 0 4px; }
  h2 { font-size: 17px; margin: 22px 0 8px; border-left: 4px solid #2a78d6; padding-left: 8px; }
  table { border-collapse: collapse; width: 100%; }
  th, td { text-align: left; padding: 7px 8px; border-bottom: 1px solid #eceae5; vertical-align: top; font-size: 14px; }
  th { width: 9.5em; color: #555; font-weight: 600; white-space: ${lang === "ja" ? "nowrap" : "normal"}; }
  .note { font-size: 13px; color: #555; }
  .cta { display: inline-block; margin-top: 14px; background: #2a78d6; color: #fff; text-decoration: none; padding: 10px 18px; border-radius: 8px; font-weight: 700; }
  footer { max-width: 720px; margin: 14px auto 0; font-size: 12px; color: #777; }
</style>
</head>
<body>
<main>
  <h1>${esc(home)} vs ${esc(away)}</h1>
  <p class="note">${T("subtitle")}${kickoffJa ? `${lang === "ja" || !lang ? " ・ " : " · "}${esc(kickoffJa)}` : ""}</p>
  <h2>${T("h2Prediction")}</h2>
  <table>
${rows.join("\n")}
  </table>
  ${similarLine ? `<p class="note">📚 ${esc(similarLine)}</p>` : ""}
  ${resultHtml}
  <h2>${T("h2About")}</h2>
  <p>${T("about")}</p>
  <a class="cta" href="${esc(appUrl(base, lang))}">${T("cta")}</a>
</main>
<footer>${T("footer")}</footer>
</body>
</html>
`;
  return html;
}

// 見つからない場合の正直な404ページ
function renderNotFoundHtml(fixtureId, origin, langIn) {
  const lang = normLang(langIn);
  const base = String(origin || "").replace(/\/+$/, "");
  return `<!DOCTYPE html>
<html lang="${HTML_LANG[lang]}">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${tx("nfTitle", lang)} | ${tx("siteName", lang)}</title>
<meta name="robots" content="noindex">
<style>body{font-family:-apple-system,"Hiragino Kaku Gothic ProN",Meiryo,sans-serif;background:#f9f9f7;margin:0;padding:16px;line-height:1.7;}main{max-width:720px;margin:0 auto;background:#fff;border:1px solid #e2e0db;border-radius:12px;padding:20px 22px;}a.cta{display:inline-block;margin-top:10px;background:#2a78d6;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:700;}</style>
</head>
<body>
<main>
  <h1>${tx("nfH1", lang)}</h1>
  <p>${tx("nfBody", lang, esc(String(fixtureId)))}</p>
  <a class="cta" href="${esc(appUrl(base, lang))}">${tx("cta", lang)}</a>
</main>
</body>
</html>
`;
}

// ルート用の入口: レコードを読み、ページか404を返す
// v97(全体監査): 「読めなかった」(保存先の障害)と「無い」を区別する。旧実装は失敗も 404 で
//   返し、しかもその 404 が10分キャッシュ+ CDN(max-age=600)に乗るため、保存先が一時的に
//   落ちた時間帯に検索エンジンへ「存在しないページ」と伝えてしまっていた(索引から外される
//   恐れ)。読めなかったときは 503 + Cache-Control: no-store(呼び出し側で設定)にする。
async function renderMatchPage(deps, fixtureId, origin, langIn) {
  const lang = normLang(langIn);
  let record = null;
  try {
    if (typeof deps.upstashCmd === "function") {
      const raw = await deps.upstashCmd(["GET", `learn:ownpred:${fixtureId}`]);
      record = raw === null || raw === undefined ? null : (typeof raw === "object" ? raw : JSON.parse(raw));
    } else {
      record = await deps.upstashGetJSON(`learn:ownpred:${fixtureId}`);
    }
  } catch (e) {
    return { status: 503, readFailed: true, html: renderUnavailableHtml(fixtureId, origin, lang) };
  }
  if (!record || !record.fixtureId) {
    return { status: 404, html: renderNotFoundHtml(fixtureId, origin, lang) };
  }
  return { status: 200, html: renderMatchPageHtml(record, origin, lang) };
}

// 保存先が読めなかったときの一時ページ(検索エンジンには「一時的に利用できない」と伝える)
function renderUnavailableHtml(fixtureId, origin, langIn) {
  const lang = normLang(langIn);
  const base = String(origin || "").replace(/\/+$/, "");
  return `<!doctype html>
<html lang="${HTML_LANG[lang]}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${tx("unTitle", lang)} | ${tx("siteName", lang)}</title>
<style>body{font-family:system-ui,sans-serif;margin:0;background:#f6f7f9;color:#1b1f24}main{max-width:720px;margin:40px auto;padding:0 16px}h1{font-size:20px}.cta{display:inline-block;margin-top:16px;padding:10px 16px;border-radius:8px;background:#1b5e20;color:#fff;text-decoration:none}</style>
</head>
<body>
<main>
  <h1>${tx("unH1", lang)}</h1>
  <p>${tx("unBody", lang, esc(String(fixtureId)))}</p>
  <a class="cta" href="${esc(appUrl(base, lang))}">${tx("cta", lang)}</a>
</main>
</body>
</html>
`;
}

module.exports = {
  MATCH_PATH_RE, INDEX_KEY, INDEX_CAP, SITEMAP_URL_CAP,
  recordMatchIndexEntry, buildSitemapXml, buildSitemap, robotsTxt,
  renderMatchPage, renderMatchPageHtml, renderNotFoundHtml, renderUnavailableHtml,
  jaNameOf,
  PAGE_LANGS, normLang, appUrl, // v104.4: ページの言語・「アプリを開く」の行き先
};
