"use strict";
/**
 * learning/breath.js — v106.1(2026年12月17日): 重い計算の合間に、画面への返事をはさむ道具
 * ----------------------------------------------------------------------------
 * 経緯(本番 12/17 の朝・利用者の報告「リロードにとても時間がかかる」):
 *   毎日の学習は、画面を配るサーバーと同じ1本の処理の中で動く。過去試合の交差検証(④-b)は、
 *   始めから終わりまで「待ち」を1回も挟まない計算だったので、その間、サーバーは他の返事を一切できなかった
 *   (模擬世界・CPU 0.5個ぶんの実測: v106 で最長 269.6秒・v103 で最長 114.7秒。本番の ④-b は 14分19秒)。
 *
 * 直し方: 計算の中身・順番・結果は1ビットも変えずに、計算の途中に「ここで止めてよい」という印(安全な切れ目)を置く。
 *   ・重い関数の本体は「function*(ジェネレーター)」で書き、切れ目に yield を置く。入れ子の重い関数は yield* でつなぐ。
 *   ・同じ本体を、2つの走らせ方で使う:
 *       runSync(本体)   … 切れ目で止まらず最後まで走る(これまでの同期の関数と同じ。テスト・小さな計算用)
 *       runAsync(本体)  … 切れ目に来るたびに時計を見て、決めた時間(既定 12ms)を超えていたら、いったんサーバーに順番を返す
 *   ・本体が1つなので、「同期の版」と「待ちをはさむ版」で計算がずれることがない。
 *   切れ目は必ず「1行ぶん・1回ぶんの計算が終わったところ」に置く(使い回しの作業用の入れ物を、途中でほかの処理に使わせない)。
 *
 * 環境変数:
 *   LEARN_BREATHE=off          … 待ちをはさまない(これまでと同じ動き。切り分け用)
 *   LEARN_BREATHE_BUDGET_MS=12 … 1回に続けて計算してよい時間(ミリ秒。1〜200)
 */
const { performance } = require("perf_hooks");

const DEFAULT_BUDGET_MS = 12;
function budgetMs() {
  const v = Number(process.env.LEARN_BREATHE_BUDGET_MS);
  return Number.isFinite(v) && v >= 1 && v <= 200 ? v : DEFAULT_BUDGET_MS;
}
function enabled() { return String(process.env.LEARN_BREATHE || "").toLowerCase() !== "off"; }

/** function* の呼び出し結果(=途中で止められる計算)かどうか。重みなどのふつうの値・配列は false */
function isRunnable(x) {
  return !!x && typeof x === "object" && typeof x.next === "function" && typeof x[Symbol.iterator] === "function";
}

/** 切れ目で止まらずに、最後まで走らせる(同期)。戻り値は本体の return の値 */
function runSync(gen) {
  let r = gen.next();
  while (!r.done) r = gen.next();
  return r.value;
}

// このプロセスで「最後にサーバーへ順番を返した時刻」。runAsync・breathe をまたいで共有する
//   (短い計算を await でつないだだけでは、サーバーに順番は返らない。つないだ合計で時間を数える)
//   通信の待ちなどで順番が返っていても、ここでは分からない(そのときは、次の切れ目で1回よけいに順番を返すだけ。害はない)。
let sliceStartedAt = performance.now();
// maxStepMs = 切れ目から次の切れ目までにかかった最長の時間(runAsync の中だけ。切れ目の置き方が粗くないかを、数字で確かめるため)
const stats = { runs: 0, safePoints: 0, pauses: 0, maxStepMs: 0 };

/** サーバーに順番を返す(たまっている通信の処理が先に動いてから、続きに戻る) */
function pause() { return new Promise((resolve) => setImmediate(resolve)); }

/**
 * 切れ目ごとに時計を見て、続けて計算した時間が上限を超えていたら、サーバーに順番を返してから続ける。
 * @param {Generator} gen function* の呼び出し結果
 * @returns {Promise<*>} 本体の return の値(runSync と同じ値)
 */
async function runAsync(gen) {
  if (!enabled()) return runSync(gen);
  const budget = budgetMs();
  stats.runs++;
  let stepStartedAt = performance.now(); // いまの1区切り(切れ目から次の切れ目まで)を始めた時刻
  let r = gen.next();
  while (!r.done) {
    stats.safePoints++;
    const now = performance.now();
    if (now - stepStartedAt > stats.maxStepMs) stats.maxStepMs = now - stepStartedAt;
    stepStartedAt = now;
    if (now - sliceStartedAt >= budget) {
      stats.pauses++;
      await pause();
      sliceStartedAt = performance.now();
      stepStartedAt = sliceStartedAt;
    }
    r = gen.next();
  }
  return r.value;
}

/**
 * async の関数の中の切れ目。続けて計算した時間が上限を超えていたら、サーバーに順番を返す(超えていなければ何もしない)。
 *   使い方: for (...) { if ((i & 255) === 255) await breathe(); ... }
 */
async function breathe() {
  if (!enabled()) return;
  stats.safePoints++;
  const now = performance.now();
  if (now - sliceStartedAt < budgetMs()) return;
  stats.pauses++;
  await pause();
  sliceStartedAt = performance.now();
}

/** いまの数字(このプロセスの起動から)。差を取って使う */
function snapshot() { return { runs: stats.runs, safePoints: stats.safePoints, pauses: stats.pauses, maxStepMs: Math.round(stats.maxStepMs) }; }
/** 「切れ目から次の切れ目までの最長の時間」だけを 0 に戻す(学習の始めに呼ぶ) */
function resetMaxStep() { stats.maxStepMs = 0; }

/**
 * サーバーが返事できなかった時間(イベントループの遅れ)を測る。学習の段階ごとに区切って、最長の遅れを残す。
 *   20ms ごとのタイマーを置き、「前に鳴ってから今回鳴るまでの時間 − 20ms」(= 鳴るのが遅れた時間)の最長を覚える。
 *   待ちを挟まない計算が続くと、その間タイマーは鳴れないので、その長さがそのまま遅れになる。
 *   mark() … ここまでの区間を閉じて、次の区間を始める。閉じた区間の最長の遅れ(ミリ秒・整数)を返す。
 *             長い計算の直後(タイマーがまだ鳴り直していないとき)に呼ばれても取りこぼさないように、
 *             「前に鳴ってから今まで」の時間も、閉じる区間の遅れとして数える。
 *   stop() … 測るのをやめて、最後の区間の最長の遅れを返す。何回呼んでもよい(2回め以降は何もしない)。
 *   止めたあとの mark()・stop() は null を返す(「測っていない」の意味。0 とは返さない)。
 *   タイマーは、プロセスの終了を引き止めない(unref)。使い終わったら必ず stop() を呼ぶ(呼ばないとタイマーが残る)。
 */
const LOOP_WATCH_RESOLUTION_MS = 20;
function startLoopWatch() {
  let last = performance.now();
  let max = 0;
  let stopped = false;
  const tick = () => {
    const now = performance.now();
    const late = now - last - LOOP_WATCH_RESOLUTION_MS;
    if (late > max) max = late;
    last = now;
  };
  const timer = setInterval(tick, LOOP_WATCH_RESOLUTION_MS);
  if (typeof timer.unref === "function") timer.unref();
  const close = () => {
    // まだ鳴り直していないぶん(前に鳴ってから今まで)も、この区間の遅れに数える。数えたら、次の区間に持ち越さない
    const now = performance.now();
    const late = now - last - LOOP_WATCH_RESOLUTION_MS;
    if (late > max) max = late;
    last = now;
    const v = Math.max(0, Math.round(max));
    max = 0;
    return v;
  };
  return {
    mark() { return stopped ? null : close(); },
    stop() {
      if (stopped) return null;
      const v = close();
      stopped = true;
      clearInterval(timer);
      return v;
    },
  };
}

module.exports = { DEFAULT_BUDGET_MS, LOOP_WATCH_RESOLUTION_MS, isRunnable, runSync, runAsync, breathe, pause, snapshot, resetMaxStep, startLoopWatch, enabled, budgetMs };
