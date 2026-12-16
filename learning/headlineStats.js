"use strict";
/**
 * server/learning/headlineStats.js
 * ------------------------------------------------
 * v103.1(2026年12月12日・利用者の決定)「見出しの的中率を『直近30日』にして、
 * 1週間の数字と、その期間の引き分けの割合を横に並べる」。
 *
 * ■ なぜ変えるか(本番実測 12/12)
 *   画面の見出し(ホームの「このAIの的中率(実測)」・予想カードのリンク・AIの反省)は、
 *   答え合わせ済みの「直近300件」で数えていた(v86・v92)。300件と決めた頃は1〜2週間ぶんだったが、
 *   予想の数を増やした(v80・v102)ため、いまは約1週間ぶん(12/5〜12/11 の 298件)しかない。
 *   1週間ぶんの的中率は偶然だけで±6ポイントほど動く。引き分けの多い週(12/5〜12/11 は引き分け 28.9%。
 *   その前の3週間は 20.8%)には、見出しが 49.4% まで下がって見えた
 *   (勝ち負けがついた試合の的中率は 68.9% で、その前の3週間の 68.8% と同じ。AI は引き分けをほとんど予想しない)。
 *
 * ■ 何をするか
 *   毎日の学習の答え合わせのあとに、答え合わせ済みの記録(learn:ownpred:recent・最大2000件)から
 *   直近30日・直近1週間の「件数・的中・引き分け」を数えて learn:headline に保存する(小さな記録)。画面はこれを読むだけ。
 *   ・日の数え方: 答え合わせをした日(日本時間の日付)。直近30日 = 最新の学習の日を含む30日、直近1週間 = 7日。
 *   ・分け方は、いままでの見出しと同じ(公式戦か = 親善・2軍を除く / 学習した大会か)。判定の関数も同じものを使う。
 *   ・保存の上限(2000件)で古い日が欠けているときは、欠けていない日だけで数え、実際に数えた日数を必ず添える
 *     (足りない日を数えたことにしない)。
 *
 * ■ 守ること
 *   ・数字は記録からの機械的な集計だけ。予想・学習・採点は何も変えない。
 *   ・利用者の操作の瞬間には集計しない(方針⑥)。毎日の学習が1回作り、画面は保存した結果を読むだけ。
 *     この版を上げた直後(まだ1回も作っていないとき)だけ、サーバーが起動のあとに1回作る(rebuildFromStore)。
 * 集計の本体(buildHeadline・summarizeHeadline)は純関数(保存先・外部APIに触れない)。
 *
 * ■ v106(2026年12月16日・利用者の決定)「見出しを『自信のある予想(ランク S・A・B)の的中率』にして、全試合の的中率を横に並べる」
 *   精査で分かったこと: 全部の試合の的中率は、市場の水準(50%台の前半)の近くに居続ける。一方、AI が予想を出した時点で付けた
 *   自信ランクは正確(直近30日: S 73.3%・A 62.4%・B 54.3%・自信なし 41.4%)。見出しには、AI が「自信がある」と言った予想の成績を出し、
 *   全部の試合の成績を、同じ期間・同じ大きさの扱いで横に並べる(隠さない)。
 *   ・数えるのは、予想を出した時点で記録に刻んだランク(tier.rank)だけ。あとから付け直さない(confidenceTiers の「前向きの実績」と同じ考え方)。
 *   ・対象は、見出しと同じ「学習した大会の公式戦」(ランクは、その試合にだけ付く)。
 *     窓ごとに tiers = { S, A, B, skip(自信なし), none(ランクの刻印が無い記録) } を数える。S + A + B + skip + none = learned の件数。
 *   ・自信のある予想(S・A・B)が MIN_CONFIDENT_FOR_HEADLINE 件に満たない期間は、見出しをこれまでどおり全試合にする(少ない件数の割合を大きく出さない)。
 *   ・保存の形が変わるので版を 2 に上げる(上げた直後は、サーバーが起動のあとに1回作り直す = v103.1 と同じ仕組み)。
 */

const { classifyFixtureOfficial, scorelineOutcome, countableFailureReasons } = require("./predictionModel");
const { isLearnedRecord } = require("./learnedCompetitions");
const { RANKS } = require("./confidenceTiers");

const HEADLINE_KEY = "learn:headline";
const HEADLINE_VERSION = 2; // v106: 自信ランクごとの件数(tiers)を足した
// v106: 見出しにする「自信のある予想」のランク(自信なし = skip は入れない)と、見出しにするのに必要な件数
const CONFIDENT_RANKS = Object.freeze(["S", "A", "B"]);
const TIER_KEYS = Object.freeze([...RANKS, "none"]); // S・A・B・skip・none(ランクの刻印が無い記録)
const MIN_CONFIDENT_FOR_HEADLINE = 20;
const WINDOWS = Object.freeze([{ key: "d30", days: 30 }, { key: "d7", days: 7 }]);
const BUCKETS = Object.freeze(["all", "official", "learned", "unlearned", "unofficial"]);
const TOP_REASONS = 4;
const READ_CHUNK = 100;           // 起動のあとに作るときの、1回の読み出しの件数(毎日の学習の分割読み出しと同じ)
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const round1 = (v) => Math.round(v * 10) / 10;

/** "YYYY-MM-DD" を days 日ずらす(日付だけの計算。時刻・時差は関係しない) */
function shiftDateKey(dateKey, days) {
  const t = Date.parse(`${dateKey}T00:00:00Z`);
  if (!Number.isFinite(t)) return null;
  return new Date(t + days * 86400000).toISOString().slice(0, 10);
}
/** a〜b の日数(両端を含む)。a が b より後なら 0 */
function daysInclusive(a, b) {
  const ta = Date.parse(`${a}T00:00:00Z`), tb = Date.parse(`${b}T00:00:00Z`);
  if (!Number.isFinite(ta) || !Number.isFinite(tb) || ta > tb) return 0;
  return Math.round((tb - ta) / 86400000) + 1;
}

/** 公式戦か(/api/reflections と同じ判定: 保存した印があればそれ、無い旧記録はリーグ名・チーム名から) */
function isOfficialRecord(r) {
  if (!r) return false;
  if (r.official !== undefined) return r.official !== false;
  return classifyFixtureOfficial(r.league, r.homeTeamEn, r.awayTeamEn).official;
}

/**
 * 答え合わせ済みの記録を、集計に要る値だけの小さな形にする(起動のあとに作るとき、読みながら小さくしてメモリを使わない)。
 * 答え合わせ前・日付の分からない記録は null(数えない)。
 * @param {object} r - learn:ownpred:recent の1件
 * @param {(iso:string)=>string} dateKeyOf - 時刻 → その日の日付(日本時間の "YYYY-MM-DD")
 */
function slimRecord(r, dateKeyOf) {
  if (!r || !r.resolved) return null;
  const t = Date.parse(r.resolvedAt || "");
  if (!Number.isFinite(t)) return { noDate: true };
  const dk = dateKeyOf(new Date(t).toISOString());
  if (typeof dk !== "string" || !DATE_RE.test(dk)) return { noDate: true };
  const official = isOfficialRecord(r);
  // スコアまで的中: /api/reflections と同じ。勝敗予想と整合するスコア予想と、実スコアの両方が残っている公式戦だけを採点する
  const gradable = !!(official && r.predictedScoreline && scorelineOutcome(r.predictedScoreline) === r.predictedWinner
    && r.actualScore && Number.isFinite(Number(r.actualScore.home)) && Number.isFinite(Number(r.actualScore.away)));
  const miss = r.correct === false;
  const reasons = [];
  if (miss) {
    // v105.1: 古い数え方の「データ不足」(止まっているクラブElo・得点ランキングに該当なし、だけが理由)は数えない
    for (const x of [...(Array.isArray(r.contextualFailureReasons) ? r.contextualFailureReasons : []), ...countableFailureReasons(r.failureReasons)]) {
      if (x && x.labelJa) reasons.push(String(x.labelJa));
    }
  }
  return {
    t, dk,
    hit: r.correct === true,
    miss,
    draw: r.actualWinner === "draw",
    predDraw: r.predictedWinner === "draw",
    official,
    learned: official ? isLearnedRecord(r) : null,
    // v106: 予想を出した時点で刻んだ自信ランク(S・A・B・skip)。刻印の無い記録は null(あとから付け直さない)
    rk: (r.tier && typeof r.tier === "object" && RANKS.includes(r.tier.rank)) ? r.tier.rank : null,
    sl: gradable ? (r.predictedScoreline === `${r.actualScore.home}-${r.actualScore.away}` ? 1 : 0) : null,
    reasons,
  };
}

function emptyBucket() { return { n: 0, hits: 0, draws: 0, predDraws: 0 }; }
function emptyTiers() { const o = {}; for (const k of TIER_KEYS) o[k] = { n: 0, hits: 0 }; return o; }
function addTo(b, s) { b.n++; if (s.hit) b.hits++; if (s.draw) b.draws++; if (s.predDraw) b.predDraws++; }

/**
 * 小さな形の記録から見出しの集計を作る(純関数)。
 * @param {Array<object|null>} items - slimRecord の結果(null・noDate を含んでよい)
 * @param {{todayKey:string, listLength:number, keepLimit:number, nowIso?:string, builtBy?:string}} ctx
 *   todayKey: 最新の学習の日(この日を含む30日・7日を数える)
 *   listLength / keepLimit: 一覧の件数と保存の上限(上限に達しているときは、いちばん古い日が欠けている可能性があるので数えない)
 */
function buildHeadlineFromSlim(items, ctx) {
  const c = ctx || {};
  const todayKey = c.todayKey;
  if (typeof todayKey !== "string" || !DATE_RE.test(todayKey)) throw new Error("headline_invalid_today_key");
  const list = (items || []).filter(Boolean);
  const dated = list.filter((s) => !s.noDate);
  const skippedNoDate = list.length - dated.length;
  const skippedFuture = dated.filter((s) => s.dk > todayKey).length;
  const usable = dated.filter((s) => s.dk <= todayKey);
  const oldestDate = usable.length ? usable.reduce((m, s) => (s.dk < m ? s.dk : m), usable[0].dk) : null;
  const listLength = Number.isFinite(c.listLength) ? c.listLength : list.length;
  const keepLimit = Number.isFinite(c.keepLimit) && c.keepLimit > 0 ? c.keepLimit : null;
  // 保存の上限に達している = それより古い記録は捨てられている。いちばん古い日は途中から欠けている可能性があるので、その翌日から数える
  const truncated = !!(keepLimit && listLength >= keepLimit);
  const completeFrom = (truncated && oldestDate) ? shiftDateKey(oldestDate, 1) : null;
  // 新しい順(よく外す理由の同数の並びを、いままでの /api/reflections と同じく「新しい外れから先に出た理由」が前にする)
  const newestFirst = usable.slice().sort((a, b) => b.t - a.t);
  const windows = {};
  for (const w of WINDOWS) {
    const fromDate = shiftDateKey(todayKey, -(w.days - 1));
    const effFrom = (completeFrom && completeFrom > fromDate) ? completeFrom : fromDate;
    const coveredDays = daysInclusive(effFrom, todayKey);
    const out = { days: w.days, fromDate: effFrom, toDate: todayKey, coveredDays, partial: effFrom !== fromDate };
    for (const k of BUCKETS) out[k] = emptyBucket();
    out.scoreline = { n: 0, hits: 0 };
    out.tiers = emptyTiers(); // v106: 学習した大会の公式戦を、予想時の自信ランクごとに
    out.misses = 0;
    const tally = new Map();
    for (const s of newestFirst) {
      if (s.dk < effFrom || s.dk > todayKey) continue;
      addTo(out.all, s);
      if (s.miss) {
        out.misses++;
        for (const label of s.reasons) tally.set(label, (tally.get(label) || 0) + 1);
      }
      if (!s.official) { addTo(out.unofficial, s); continue; }
      addTo(out.official, s);
      addTo(s.learned ? out.learned : out.unlearned, s);
      if (s.learned) { const tk = out.tiers[s.rk || "none"]; tk.n++; if (s.hit) tk.hits++; }
      if (s.sl !== null) { out.scoreline.n++; if (s.sl === 1) out.scoreline.hits++; }
    }
    out.topReasons = [...tally.entries()].sort((a, b) => b[1] - a[1]).slice(0, TOP_REASONS).map(([labelJa, count]) => ({ labelJa, count }));
    windows[w.key] = out;
  }
  return {
    v: HEADLINE_VERSION,
    builtAt: c.nowIso || new Date().toISOString(),
    builtBy: c.builtBy || "daily",
    toDate: todayKey,
    listLength, keepLimit, truncated, oldestDate, completeFrom,
    recordsUsed: usable.length, skippedNoDate, skippedFuture,
    windows,
  };
}

/**
 * 答え合わせ済みの記録(learn:ownpred:recent の中身)から見出しの集計を作る(純関数)。
 * @param {Array<object>} records
 * @param {{todayKey:string, dateKeyOf:(iso:string)=>string, listLength?:number, keepLimit?:number, nowIso?:string, builtBy?:string}} ctx
 */
function buildHeadline(records, ctx) {
  const c = ctx || {};
  if (typeof c.dateKeyOf !== "function") throw new Error("headline_missing_dateKeyOf");
  const items = (records || []).map((r) => slimRecord(r, c.dateKeyOf));
  return buildHeadlineFromSlim(items, { ...c, listLength: Number.isFinite(c.listLength) ? c.listLength : (records || []).length });
}

/** 保存した集計が、この版の形か(窓・区分がそろっているか) */
function isCurrentDoc(doc) {
  if (!doc || typeof doc !== "object" || doc.v !== HEADLINE_VERSION || !doc.windows) return false;
  for (const w of WINDOWS) {
    const x = doc.windows[w.key];
    if (!x || typeof x !== "object" || !DATE_RE.test(String(x.fromDate || "")) || !DATE_RE.test(String(x.toDate || ""))) return false;
    for (const k of BUCKETS) {
      const b = x[k];
      if (!b || !Number.isInteger(b.n) || !Number.isInteger(b.hits) || b.n < 0 || b.hits < 0 || b.hits > b.n) return false;
    }
    // v106: 自信ランクごとの件数(合計は、学習した大会の公式戦の件数と同じ)
    if (!x.tiers || typeof x.tiers !== "object") return false;
    let tn = 0, th = 0;
    for (const k of TIER_KEYS) {
      const b = x.tiers[k];
      if (!b || !Number.isInteger(b.n) || !Number.isInteger(b.hits) || b.n < 0 || b.hits < 0 || b.hits > b.n) return false;
      tn += b.n; th += b.hits;
    }
    if (tn !== x.learned.n || th !== x.learned.hits) return false;
  }
  return true;
}

function rateView(b) {
  const n = b && Number.isInteger(b.n) ? b.n : 0;
  const hits = b && Number.isInteger(b.hits) ? b.hits : 0;
  const draws = b && Number.isInteger(b.draws) ? b.draws : 0;
  const predDraws = b && Number.isInteger(b.predDraws) ? b.predDraws : 0;
  return {
    n, hits, misses: n - hits,
    hitRatePct: n > 0 ? round1((hits / n) * 100) : null,
    draws, drawSharePct: n > 0 ? round1((draws / n) * 100) : null,
    predDraws,
  };
}

/** /api/reflections・日次レポートに出す形(割合を足す)。形の合わない保存は available:false */
function summarizeHeadline(doc) {
  if (!isCurrentDoc(doc)) {
    return { available: false, reasonJa: "直近30日の集計は、次の毎日の学習のあとに作られます。" };
  }
  const view = (x) => {
    const out = {
      days: x.days, fromDate: x.fromDate, toDate: x.toDate,
      coveredDays: Number.isInteger(x.coveredDays) ? x.coveredDays : daysInclusive(x.fromDate, x.toDate),
      partial: x.partial === true,
    };
    for (const k of BUCKETS) out[k] = rateView(x[k]);
    const sl = x.scoreline || { n: 0, hits: 0 };
    out.scoreline = { n: sl.n || 0, hits: sl.hits || 0, hitRatePct: sl.n > 0 ? round1((sl.hits / sl.n) * 100) : null };
    out.topReasons = Array.isArray(x.topReasons) ? x.topReasons.slice(0, TOP_REASONS) : [];
    out.misses = Number.isInteger(x.misses) ? x.misses : out.all.misses;
    // v106: 自信ランクごと(学習した大会の公式戦)と、自信のある予想(S・A・B)の合計
    const tv = (b) => ({ n: b.n, hits: b.hits, hitRatePct: b.n > 0 ? round1((b.hits / b.n) * 100) : null });
    out.tiers = {};
    for (const k of TIER_KEYS) out.tiers[k] = tv(x.tiers[k]);
    const cn = CONFIDENT_RANKS.reduce((a, k) => a + x.tiers[k].n, 0), ch = CONFIDENT_RANKS.reduce((a, k) => a + x.tiers[k].hits, 0);
    out.confident = { ranks: [...CONFIDENT_RANKS], n: cn, hits: ch, misses: cn - ch, hitRatePct: cn > 0 ? round1((ch / cn) * 100) : null };
    return out;
  };
  const d30 = view(doc.windows.d30), d7 = view(doc.windows.d7);
  // 見出しの主役: 学習した大会の公式戦。まだ1件も無いときだけ公式戦全体(いままでの見出しと同じ決まり)
  const scope = d30.learned.n > 0 ? "learned" : (d30.official.n > 0 ? "official" : null);
  // v106: 見出しの大きな数字。自信のある予想(S・A・B)が直近30日に十分あれば "confident"、足りなければこれまでどおり "all"(全試合)
  const main = (scope === "learned" && d30.confident.n >= MIN_CONFIDENT_FOR_HEADLINE) ? "confident" : "all";
  return { available: scope !== null, v: doc.v, builtAt: doc.builtAt || null, builtBy: doc.builtBy || null, toDate: doc.toDate || null, scope, main, minConfident: MIN_CONFIDENT_FOR_HEADLINE, d30, d7 };
}

/** 成長ログ・日次レポート用の短い要約(数字だけ) */
function briefOf(doc) {
  const s = summarizeHeadline(doc);
  if (!s.available) return { available: false };
  const pick = (w) => {
    const b = w[s.scope];
    return {
      fromDate: w.fromDate, toDate: w.toDate, coveredDays: w.coveredDays, partial: w.partial, n: b.n, hits: b.hits, hitRatePct: b.hitRatePct, drawSharePct: b.drawSharePct, predDraws: b.predDraws,
      // v106: 自信のある予想(ランク S・A・B)
      confident: { n: w.confident.n, hits: w.confident.hits, hitRatePct: w.confident.hitRatePct },
    };
  };
  return { available: true, scope: s.scope, main: s.main, toDate: s.toDate, d30: pick(s.d30), d7: pick(s.d7) };
}

/**
 * 保存先の一覧を読んで作り、保存する(この版を上げた直後に、サーバーが起動のあとに1回だけ使う)。
 * 読みながら小さな形にするので、2000件でもメモリをほとんど使わない。読めなかったときは保存しない(0件と取り違えない)。
 * @param {{upstashCmd:Function, upstashSetJSON:Function}} deps
 * @param {{dateKeyOf:(iso:string)=>string, keepLimit?:number, nowIso?:string, builtBy?:string, listKey?:string, shouldWrite?:()=>Promise<boolean>}} opts
 *   shouldWrite: 保存の直前に呼ぶ確認(false = 保存しない)。起動のあとに作るとき、読んでいるあいだに毎日の学習が
 *   新しい集計を保存していたら上書きしないために使う。確認できなかった(例外)ときも保存しない(次の試みに回す)。
 */
async function rebuildFromStore(deps, opts) {
  const o = opts || {};
  const key = o.listKey || "learn:ownpred:recent";
  const items = [];
  let listLength = 0;
  try {
    for (let start = 0; ; start += READ_CHUNK) {
      const part = (await deps.upstashCmd(["LRANGE", key, String(start), String(start + READ_CHUNK - 1)])) || [];
      for (const raw of part) {
        listLength++;
        let r = null;
        try { r = typeof raw === "object" ? raw : JSON.parse(raw); } catch (e) { r = null; }
        items.push(slimRecord(r, o.dateKeyOf));
      }
      if (part.length < READ_CHUNK) break;
    }
  } catch (e) {
    return { saved: false, readFailed: true, reasonJa: `答え合わせの記録を読み出せなかったため、見出しの集計を作れませんでした(${String((e && e.message) || e).slice(0, 80)})。` };
  }
  const dated = items.filter((s) => s && !s.noDate);
  if (!dated.length) return { saved: false, empty: true, reasonJa: "答え合わせ済みの記録がまだ無いため、見出しの集計は作りませんでした。" };
  // 起動のあとに作るときの「最新の学習の日」= 記録の中でいちばん新しい答え合わせの日
  const todayKey = dated.reduce((m, s) => (s.dk > m ? s.dk : m), dated[0].dk);
  const doc = buildHeadlineFromSlim(items, { todayKey, listLength, keepLimit: o.keepLimit, nowIso: o.nowIso, builtBy: o.builtBy || "boot" });
  if (typeof o.shouldWrite === "function") {
    let go;
    try { go = await o.shouldWrite(); } catch (e) {
      return { saved: false, readFailed: true, reasonJa: `保存の前の確認で、いまの集計を読み出せませんでした(${String((e && e.message) || e).slice(0, 80)})。` };
    }
    if (go === false) return { saved: false, skipped: true, reasonJa: "作っているあいだに毎日の学習が新しい集計を保存していたため、上書きしませんでした。" };
  }
  const ok = await deps.upstashSetJSON(HEADLINE_KEY, doc);
  return { saved: ok !== false, doc, reasonJa: ok === false ? "見出しの集計を保存できませんでした。" : null };
}

module.exports = {
  HEADLINE_KEY, HEADLINE_VERSION, WINDOWS, BUCKETS, CONFIDENT_RANKS, TIER_KEYS, MIN_CONFIDENT_FOR_HEADLINE,
  shiftDateKey, daysInclusive, isOfficialRecord, slimRecord,
  buildHeadlineFromSlim, buildHeadline, isCurrentDoc, summarizeHeadline, briefOf, rebuildFromStore,
};
