"use strict";
/**
 * learning/xgHistory.js — v108(2026年12月24日): xG(決定機の質)の過去ぶんを、学習の材料に足す
 * ----------------------------------------------------------------------------
 * 利用者の指示(12/24):「時間をかけて確実に賢くなり」「どれだけ時間とリソースがかかっても良いです」。
 *
 * ■ 本番の実測で分かったこと(12/21 の学習記録)
 *   ・チームの攻撃力・守備力(地力レーティング)は、過去試合 約43,000件の「何対何」から毎晩学び直している。
 *     実際の得点は運のぶれが大きい。決定機の質(xG)を混ぜて学ぶと、同じ試合数でも安定する(v57 でその仕組みは入れてある)。
 *   ・ところが xG の材料は 1,209試合ぶんしか無い(過去試合の 3%)。集めているのは「きのう終わった試合のうち、1日30試合まで」で、
 *     きのうの試合 80 のうち 50 は取らないままになっていた。過去のシーズンぶんは、一度も集めていない
 *     (8月の時点では API の枠が足りなかったため。いまは毎晩の学習のあとに 約4,200回ぶん余っている)。
 *
 * ■ この部品がすること
 *   毎晩の ④-b(過去試合の学習)の最初に、学習の材料に入っている試合のうち、xG をまだ持っていない試合を、新しい順に少しずつ取りに行く。
 *     ・1回の問い合わせで20試合まとめて取る(/fixtures?ids=。応答に試合統計が入っている)。入っていない応答だと分かったら、
 *       1試合ずつ(/fixtures/statistics)に切り替える。
 *     ・1晩の上限つき(回数・時間)。API の枠は、直前の観測や利用者の操作のぶんを必ず残す。枠が足りない晩は何もしない。
 *     ・リーグ・シーズンごとに、新しいほうから取って1つも xG が無ければ、そのリーグ・シーズンは取りに行かない
 *       (提供元が xG を出していないところに、枠を使い続けない)。
 *     ・取れた値は、リーグ・シーズンごとの鍵(learn:xg:hist:<リーグ>:<シーズン>)に残す。全部取り終わったら、新しく材料に入った試合だけを取る。
 *   取れた xG は、これまでの「前向きに集めたぶん」(learn:xg:map)と同じ使い方をする(地力レーティングの学習で、得点に混ぜる)。
 *   混ぜる割合(α)は、これまでどおり検証用の試合で決める。v108 で「僅差・同点では乗り換えない」条件を足した(modelTuning.js)。
 *
 * ■ 約束
 *   ・xG が無い試合は無いまま(推測で埋めない)。
 *   ・「無かった」は、二度確かめてから決める: 1回めに無かった試合は「いったん無かった」と残し(その晩は取り直さない)、試合から3日以上たった別の晩に
 *     もう一度だけ取りに行く(提供元が xG をあとから足すことがある・応答が一時的に欠けることがある)。2回めも無ければ「無かった」と確定し、以後は取りに行かない。
 *   ・応答が空・半分も返ってこないときは、一時的な不調として、何も書かずにその晩はやめる(同じまとまりで3晩続いたら、あきらめて先へ進む = 止まったままにしない)。
 *   ・問い合わせそのものが失敗したとき(時間切れ・API 側のエラー)も、何も書かずにその晩はやめる。同じまとまりで3晩続いたら、まとめ取りをやめて、
 *     そのまとまりの試合を1試合ずつ取り、1試合ずつでも失敗した試合だけを「無かった」として残して先へ進む(1試合ずつ取っているときは、同じ試合で3晩続いたら)。
 *     自分の側の上限(API の枠の残りなど)で呼べなかった晩は、数えない。
 *   ・保存してある値を読めなかった晩は、取りに行かない・上書きしない(その晩は、前向きに集めたぶんだけで学習する)。
 *   ・XG_BACKFILL=off で止められる(止めた晩は、過去ぶんを読まず・取らず = v107 と同じ動き)。
 *
 * ■ 保存の形(リーグ・シーズンごとの鍵。entries = 試合の番号 → 値)
 *   [ホームの xG, アウェイの xG](小数2桁)= xG あり / 0 = 無かった(二度確かめた)/ 負の整数 = いったん無かった(確かめた日を、1970年からの日数に負号を付けて残す)
 *   「xG あり」として残すのは、使える組だけ(xgCollect.usableXg: どちらも 0 以上・上限以下の数で、両方とも 0 ではない)。
 *   値が null の応答(提供元に xG が無い)や、2チームとも 0 の組は「無かった」として扱う(「0 対 0」を xG として学習に混ぜない)。
 */
const { extractXg, usableXg } = require("./xgCollect");

const STATE_KEY = "learn:xg:hist:state";
const DOC_PREFIX = "learn:xg:hist:";
const VERSION = 1;
const DAY_MS = 86400000;
const DEFAULTS = Object.freeze({
  callsPerNight: 300,        // 1晩の問い合わせの上限(まとめ取り。1回 = 20試合)
  singleCallsPerNight: 600,  // 1試合ずつ取る場合の、1晩の問い合わせの上限
  idsPerCall: 20,            // /fixtures?ids= に一度に渡せる試合の数(API の仕様の上限)
  budgetReserve: 1200,       // 取りに行ったあとにも残しておく API の枠(直前の観測・利用者の操作のぶん)
  maxMs: 300000,             // 1晩に使う時間の上限(5分)
  probeNewest: 40,           // リーグ・シーズンごとに、新しいほうからこの数を取って、1つも xG が無ければ、そのリーグ・シーズンは取りに行かない
  stopStreak: 60,            // xG のある試合より古いほうへ、この数だけ続けて xG が無ければ、それより古い試合は取りに行かない
  mgetChunk: 80,             // 保存してある値を読むときの、1回の MGET の鍵の数
  heartbeatEvery: 10,        // この回数の問い合わせごとに、進捗の時刻を更新する
  giveUpAfter: 3,            // 同じまとまりの応答が、この晩数だけ続けて空(または半分未満)なら、あきらめて「無かった」と残して先へ進む
  recheckMinAgeDays: 3,      // 「いったん無かった」の確かめ直しは、試合からこの日数が過ぎてから(かつ、1回めとは別の晩に)
  strikesMax: 50,            // 覚えておく「続けて空だったまとまり」の数の上限(状態の鍵を太らせない)
});

// 問い合わせの失敗のうち、「自分の側の上限で呼べなかった」もの(API の不調ではないので、あきらめる回数に数えない)
const OWN_LIMIT_CODES = new Set(["BUDGET_EXHAUSTED", "IP_DAILY_LIMIT", "NO_KEY"]);
const fin = (x) => typeof x === "number" && Number.isFinite(x);
const docKey = (leagueId, season) => `${DOC_PREFIX}${leagueId}:${season}`;
const groupKeyOf = (r) => {
  const lg = Number(r && r.leagueId), ss = Number(r && r.season);
  return Number.isInteger(lg) && lg > 0 && Number.isInteger(ss) && ss > 1990 ? `${lg}:${ss}` : null;
};
// 保存してある値の読み分け
const isXgEntry = (e) => usableXg(e);
const isNoneOnce = (e) => Number.isInteger(e) && e < 0;      // いったん無かった(−確かめた日)
const isNoneEntry = (e) => e === 0 || isNoneOnce(e);          // 無かった(確定・いったん のどちらも、取りに行く計画では「無かった」として扱う)
const dayOf = (ms) => Math.floor(ms / DAY_MS);

function optionsOf(opts) {
  const o = { ...DEFAULTS, ...(opts || {}) };
  const envCalls = Number(process.env.XG_BACKFILL_CALLS);
  if (process.env.XG_BACKFILL_CALLS !== undefined && process.env.XG_BACKFILL_CALLS !== "" && Number.isFinite(envCalls) && envCalls >= 0) { o.callsPerNight = Math.floor(envCalls); o.singleCallsPerNight = Math.floor(envCalls); }
  if (String(process.env.XG_BACKFILL || "").toLowerCase() === "off") o.enabled = false; else o.enabled = o.enabled !== false;
  return o;
}
const isDoc = (d) => !!(d && d.v === VERSION && d.entries && typeof d.entries === "object");

/**
 * 学習の材料の行を、リーグ・シーズンごとにまとめる(純関数)。
 * @returns {Map<string, {key, leagueId, season, fixtures:Array<{id, t, homeId, awayId, date}>}>} fixtures は新しい順
 */
function groupRows(rows) {
  const acc = newGrouping();
  for (const r of rows || []) addRowToGrouping(acc, r);
  return finishGrouping(acc);
}
// groupRows の中身を、行を1つずつ足せる形に分けたもの(毎晩の実行では、数千行ごとにサーバーへ順番を返しながら足す)
function newGrouping() { return { groups: new Map(), seen: new Set() }; }
function addRowToGrouping(acc, r) {
  const gk = groupKeyOf(r);
  const id = Number(r && r.fixtureId);
  if (!gk || !Number.isInteger(id) || id <= 0 || acc.seen.has(id)) return;
  const t = Date.parse(r.date || "");
  const hId = Number(r.homeId), aId = Number(r.awayId);
  if (!Number.isFinite(t) || !Number.isInteger(hId) || hId <= 0 || !Number.isInteger(aId) || aId <= 0) return;
  acc.seen.add(id);
  let g = acc.groups.get(gk);
  if (!g) { g = { key: gk, leagueId: Number(r.leagueId), season: Number(r.season), fixtures: [] }; acc.groups.set(gk, g); }
  g.fixtures.push({ id, t, homeId: hId, awayId: aId, date: r.date });
}
function finishGrouping(acc) {
  for (const g of acc.groups.values()) g.fixtures.sort((a, b) => (b.t - a.t) || (b.id - a.id));
  return acc.groups;
}

/**
 * 1つのリーグ・シーズンについて、これから取りに行く試合(新しい順)と、いまの状況を出す(純関数)。
 *   それぞれの試合の状況: "xg" = xG を持っている(前向きに集めたぶん、または保存してある過去ぶん)/ "none" = 取りに行って無かった(確定・いったん のどちらも)/ null = まだ取っていない
 *   新しいほうから順に見て、まだ取っていない試合を todo に積む。新しいほうに、まだ取っていない試合が1つも残っていないときに限り、
 *     ・xG を持つ試合がまだ1つも無く、「無かった」が probeNewest 件に達したら → このリーグ・シーズンは、それより先を取りに行かない(stop = "no_xg")
 *     ・xG を持つ試合のあと、「無かった」が stopStreak 件続いたら → それより古い試合は取りに行かない(stop = "older_no_xg")
 *   (止まる条件は、取れた結果で毎回見直す。新しい試合が材料に入った晩は、その試合を取り終えるまで止めない)
 *   recheck = 「いったん無かった」のうち、今夜確かめ直せる試合(1回めとは別の晩・試合から recheckMinAgeDays 日以上。opts.nowMs を渡したときだけ)
 */
function planGroup(group, doc, forwardLookup, opts) {
  const o = { ...DEFAULTS, ...(opts || {}) };
  const entries = isDoc(doc) ? doc.entries : {};
  const hasForward = typeof forwardLookup === "function";
  const nowMs = fin(o.nowMs) ? o.nowMs : null;
  const today = nowMs === null ? null : dayOf(nowMs);
  let anyXg = false, noneCount = 0, streak = 0, withXg = 0, none = 0, noneOnce = 0, stop = null;
  const todo = [], recheck = [];
  for (const f of group.fixtures) {
    const e = entries[f.id];
    const fwd = hasForward ? forwardLookup(f.date, f.homeId, f.awayId) : null;
    const st = isXgEntry(e) || usableXg(fwd) ? "xg" : isNoneEntry(e) ? "none" : null;
    if (st === "xg") { anyXg = true; streak = 0; withXg++; continue; }
    if (st === "none") {
      none++; noneCount++; streak++;
      if (isNoneOnce(e)) {
        noneOnce++;
        if (today !== null && today + e >= 1 && f.t <= nowMs - o.recheckMinAgeDays * DAY_MS) recheck.push(f);
      }
      if (!stop && !anyXg && noneCount >= o.probeNewest && !todo.length) stop = "no_xg";
      if (!stop && anyXg && streak >= o.stopStreak && !todo.length) stop = "older_no_xg";
      continue;
    }
    if (!stop) todo.push(f);
  }
  return { todo, recheck, stop, withXg, none, noneOnce, total: group.fixtures.length, complete: !todo.length };
}

/** 保存してある過去ぶんを読む(鍵をまとめて MGET)。1回でも失敗したら例外(呼び出し側が、その晩は何もしない) */
async function loadDocs(deps, groupKeys, opts) {
  const o = { ...DEFAULTS, ...(opts || {}) };
  const keys = [...groupKeys];
  const docs = new Map();
  let commands = 0;
  for (let i = 0; i < keys.length; i += o.mgetChunk) {
    const part = keys.slice(i, i + o.mgetChunk);
    const vals = await deps.upstashCmd(["MGET", ...part.map((k) => DOC_PREFIX + k)]);
    commands++;
    if (!Array.isArray(vals) || vals.length !== part.length) throw new Error("xg_hist_mget_shape");
    for (let j = 0; j < part.length; j++) {
      const raw = vals[j];
      if (raw === null || raw === undefined) continue;
      let d = null;
      try { d = typeof raw === "object" ? raw : JSON.parse(raw); }
      catch (e) { d = null; if (typeof deps.warn === "function") deps.warn(`xg_history_doc_unreadable:${part[j]}`, e); } // 読めない中身は、無いものとして取り直す(痕跡は残す)
      if (isDoc(d)) docs.set(part[j], d);
    }
  }
  return { docs, commands };
}

/** 保存してある過去ぶんから、試合の番号で xG を引く関数を作る(純関数) */
function makeLookup(docs) {
  const byId = new Map();
  for (const d of (docs && docs.values ? docs.values() : [])) {
    if (!isDoc(d)) continue;
    for (const id of Object.keys(d.entries)) { const e = d.entries[id]; if (isXgEntry(e)) byId.set(Number(id), e); }
  }
  const lookup = (fixtureId) => byId.get(Number(fixtureId)) || null;
  lookup.size = byId.size;
  return lookup;
}

/** まとめ取りの応答(/fixtures?ids=)の1試合ぶんから xG を取り出す。statistics の欄そのものが無ければ undefined(= この応答には試合統計が入っていない) */
function xgFromFixture(fx) {
  if (!fx || typeof fx !== "object") return undefined;
  if (!Array.isArray(fx.statistics)) return undefined;
  const homeId = fx.teams && fx.teams.home && fx.teams.home.id, awayId = fx.teams && fx.teams.away && fx.teams.away.id;
  return extractXg({ response: fx.statistics }, homeId, awayId);
}

/**
 * 毎晩の実行(④-b の最初)。保存してある過去ぶんを読む → 足りない試合を上限まで取りに行く → 「いったん無かった」を確かめ直す → 保存する → 引く関数とまとめを返す。
 * @param {object} deps { upstashCmd, callApiFootball(実行中の記憶を通さないもの), apiBudget, heartbeat?, warn?, breathe?(合間にサーバーへ順番を返す関数) }
 * @param {Array} rows 学習の材料の行(fixtureId・leagueId・season・date・homeId・awayId)
 * @param {object} p { forwardLookup(前向きに集めたぶんを 日付+チームで引く関数。無ければ null), nowIso, opts }
 * @returns {Promise<{lookup:Function|null, summary:object}>}
 */
async function runNightly(deps, rows, p) {
  const a = p || {};
  const o = optionsOf(a.opts);
  const nowIso = a.nowIso || new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  const today = dayOf(nowMs);
  const warn = (deps && typeof deps.warn === "function") ? deps.warn : () => {};
  const summary = {
    enabled: o.enabled, ran: false, at: nowIso, mode: null, callsToday: 0, fetchedToday: 0, withXgToday: 0, noXgToday: 0, missingInResponse: 0,
    recheckedToday: 0, recheckFoundToday: 0, gaveUpToday: 0,
    storeCommands: 0, stoppedReasonJa: null, errors: [], groups: null, coverage: null,
  };
  if (!o.enabled) return { lookup: null, summary: { ...summary, stoppedReasonJa: "xG の過去ぶんの取得は止めてあります(XG_BACKFILL=off)。" } };
  if (!deps || typeof deps.upstashCmd !== "function") return { lookup: null, summary: { ...summary, stoppedReasonJa: "保存先が使えないため、xG の過去ぶんは読まず・取りに行きませんでした。" } };
  // 材料の行(本番で 約43,000行)を、リーグ・シーズンごとにまとめる(4,000行ごとに、サーバーに順番を返す)
  const pause = typeof deps.breathe === "function" ? deps.breathe : null;
  const grouping = newGrouping();
  let rowNo = 0;
  for (const r of rows || []) { addRowToGrouping(grouping, r); if (pause && (++rowNo & 4095) === 0) await pause(); }
  const groups = finishGrouping(grouping);
  if (!groups.size) return { lookup: null, summary: { ...summary, stoppedReasonJa: "学習の材料に、リーグとシーズンの分かる試合がありません。" } };
  // 保存してある過去ぶんと、進み具合(まとめ取りか・1試合ずつか)を読む。読めなければ、今夜は何もしない
  let docs, state = null;
  try {
    const ld = await loadDocs(deps, groups.keys(), o);
    docs = ld.docs; summary.storeCommands += ld.commands;
    const rawS = await deps.upstashCmd(["GET", STATE_KEY]); summary.storeCommands++;
    state = rawS ? (typeof rawS === "object" ? rawS : JSON.parse(rawS)) : null;
  } catch (e) {
    warn("xg_history_read_failed", e);
    return { lookup: null, summary: { ...summary, errors: ["read_failed"], stoppedReasonJa: "保存してある xG の過去ぶんを読み出せなかったため、今夜は取りに行かず、上書きもしていません(前向きに集めたぶんだけで学習します)。" } };
  }
  if (!state || state.v !== VERSION) state = { v: VERSION, mode: "batch", calls: 0, fetched: 0, withXg: 0, noXg: 0, rechecked: 0, recheckFound: 0, startedAt: nowIso, lastRunAt: null, completedAt: null };
  if (!state.strikes || typeof state.strikes !== "object" || Array.isArray(state.strikes)) state.strikes = {};
  for (const k of ["calls", "fetched", "withXg", "noXg", "rechecked", "recheckFound"]) if (!fin(state[k])) state[k] = 0;
  const forward = typeof a.forwardLookup === "function" ? a.forwardLookup : null;
  // リーグ・シーズンを、新しいシーズンから順に(同じシーズンの中は、いちばん新しい試合が新しいリーグから)
  const order = [...groups.values()].sort((x, y) => (y.season - x.season) || ((y.fixtures[0] ? y.fixtures[0].t : 0) - (x.fixtures[0] ? x.fixtures[0].t : 0)) || (x.leagueId - y.leagueId));
  const canCall = () => !deps.apiBudget || typeof deps.apiBudget.canAfford !== "function" || deps.apiBudget.canAfford(1 + o.budgetReserve);
  const t0 = Date.now();
  const capOf = () => (state.mode === "single" ? o.singleCallsPerNight : o.callsPerNight);
  const planOpts = { ...o, nowMs };
  const touched = new Set();
  const docOf = (g) => { let d = docs.get(g.key); if (!isDoc(d)) { d = { v: VERSION, leagueId: g.leagueId, season: g.season, entries: {}, updatedAt: nowIso }; docs.set(g.key, d); } return d; };
  let stopNote = null;
  /** これ以上は今夜呼べない理由(呼べるなら null) */
  const blocked = () => {
    if (summary.callsToday >= capOf()) return "今夜の上限の回数に達しました(続きは次の晩)。";
    if (Date.now() - t0 > o.maxMs) return "今夜の上限の時間に達しました(続きは次の晩)。";
    if (!canCall()) return "API の枠の残りが少ないため、今夜はここまでにしました(直前の観測・利用者の操作のぶんを残します)。";
    return null;
  };
  /** 取れた結果を残す。phase = "first"(1回め)/ "recheck"(確かめ直し)。xG が無ければ、1回めは「いったん無かった」・確かめ直しは「無かった」(確定) */
  const setEntry = (g, f, xg, phase) => {
    const d = docOf(g);
    // 残す形(小数2桁)にしてから、使える組かを確かめる(丸めたあとに [0, 0] になる組を「xG あり」として残さない)
    const rounded = Array.isArray(xg) && fin(xg[0]) && fin(xg[1]) ? [Math.round(xg[0] * 100) / 100, Math.round(xg[1] * 100) / 100] : null;
    const has = usableXg(rounded);
    d.entries[f.id] = has ? rounded : (phase === "recheck" ? 0 : -today);
    d.updatedAt = nowIso; touched.add(g.key);
    if (phase === "recheck") {
      summary.recheckedToday++; state.rechecked++;
      if (has) { summary.recheckFoundToday++; state.recheckFound++; state.withXg++; state.noXg = Math.max(0, state.noXg - 1); }
    } else {
      summary.fetchedToday++; state.fetched++;
      if (has) { summary.withXgToday++; state.withXg++; } else { summary.noXgToday++; state.noXg++; }
    }
  };
  const beat = async () => {
    if (typeof deps.heartbeat === "function" && summary.callsToday > 0 && summary.callsToday % o.heartbeatEvery === 0) {
      try { await deps.heartbeat(`xG の過去ぶん ${summary.callsToday}回め`); } catch (e) { warn("xg_history_heartbeat_failed", e); } // 進捗の更新の失敗で止めない
    }
  };
  const rememberStrike = (key, n) => {
    state.strikes[key] = n;
    const keys = Object.keys(state.strikes);
    for (let i = 0; i < keys.length - o.strikesMax; i++) delete state.strikes[keys[i]];
  };
  /**
   * 問い合わせそのものが失敗したとき(例外)の扱い。戻り値 true = あきらめて先へ進む / false = 今夜はここでやめる。
   *   同じまとまり(key)で giveUpAfter 晩続いたら、あきらめる(同じところで止まり続けない)。自分の側の上限で呼べなかった晩は数えない。
   */
  const failedCall = (key, e, errLabel) => {
    const code = (e && e.code) || "err";
    summary.errors.push(`${errLabel}:${code}`);
    if (!OWN_LIMIT_CODES.has(code)) {
      const strikes = (fin(state.strikes[key]) ? state.strikes[key] : 0) + 1;
      if (strikes >= o.giveUpAfter) { delete state.strikes[key]; return true; }
      rememberStrike(key, strikes);
    }
    stopNote = "API の問い合わせに失敗したため、今夜はここまでにしました(続きは次の晩)。";
    return false;
  };
  /** 1試合ぶんを個別に取る(/fixtures/statistics)。失敗は { ok:false, error }(ここでは数えない・止めない。扱いは呼び出し側が決める) */
  const callSingle = async (f) => {
    let res;
    try { res = await deps.callApiFootball("/fixtures/statistics", { fixture: f.id }, { jobCall: true }); }
    catch (e) { return { ok: false, error: e }; }
    delete state.strikes[`s:${f.id}`]; // この試合の問い合わせは通った(続けて失敗した回数を数え直す)
    summary.callsToday++; state.calls++;
    await beat();
    return { ok: true, xg: extractXg(res, f.homeId, f.awayId) || null, hasStats: !!(res && Array.isArray(res.response) && res.response.length > 0) };
  };
  /**
   * 1試合ぶんを個別に取る。戻り値: { ok, xg(無ければ null), hasStats(応答に試合統計が入っていたか) }。失敗は ok:false(今夜はやめる)。
   *   同じ試合で giveUpAfter 晩続けて失敗したら、あきらめて { ok:true, xg:null, gaveUp:true }(呼び出し側が「無かった」として残し、先へ進む)
   */
  const fetchSingle = async (f, errLabel) => {
    const one = await callSingle(f);
    if (one.ok) return one;
    if (!failedCall(`s:${f.id}`, one.error, errLabel)) return { ok: false };
    summary.gaveUpToday++;
    return { ok: true, xg: null, hasStats: false, gaveUp: true };
  };
  /**
   * まとめ取り1回ぶん(batch = 同じリーグ・シーズンの、20試合まで)。判定できた試合の結果を results(試合の番号 → xG または null)で返す。
   *   stop = 今夜はここでやめる / switched = 「1試合ずつ」に切り替えた(判定できなかった試合は、このあと1試合ずつ取る)
   */
  const fetchBatch = async (batch, strikePrefix) => {
    const results = new Map();
    const strikeKey = `${strikePrefix}:${batch[0].id}`;
    let res;
    try { res = await deps.callApiFootball("/fixtures", { ids: batch.map((f) => f.id).join("-") }, { jobCall: true }); }
    catch (e) {
      // 問い合わせそのものの失敗(時間切れ・API 側のエラー)。何も書かずに今夜はやめる。
      if (!failedCall(strikeKey, e, "batch_failed")) return { results, stop: true, switched: false };
      // 同じまとまりで giveUpAfter 晩続いた = あきらめる晩。まとめ取りをやめて、このまとまりの試合を1試合ずつ取る。
      //   1試合ずつなら取れた試合は、その値を残す。1試合ずつでも失敗した試合だけを「無かった」として残して、先へ進む(同じところで止まり続けない)
      for (const f of batch) {
        const why = blocked();
        if (why) { stopNote = why; return { results, stop: true, switched: false }; }
        const one = await callSingle(f);
        if (one.ok) { results.set(f.id, one.xg); continue; }
        const code = (one.error && one.error.code) || "err";
        summary.errors.push(`single_failed:${code}`);
        if (OWN_LIMIT_CODES.has(code)) { // 自分の側の上限で呼べなかった(API の不調ではない)→「無かった」とは書かずに、今夜はやめる
          stopNote = "API の問い合わせに失敗したため、今夜はここまでにしました(続きは次の晩)。";
          return { results, stop: true, switched: false };
        }
        summary.gaveUpToday++; results.set(f.id, null);
      }
      return { results, stop: false, switched: false };
    }
    summary.callsToday++; state.calls++;
    await beat();
    const list = (res && Array.isArray(res.response)) ? res.response : [];
    const byId = new Map();
    for (const fx of list) { const id = Number(fx && fx.fixture && fx.fixture.id); if (Number.isInteger(id)) byId.set(id, fx); }
    const present = batch.filter((f) => byId.has(f.id)), missing = batch.filter((f) => !byId.has(f.id));
    let stop = false;
    if (present.length * 2 < batch.length) {
      // 応答が空・頼んだ試合の半分も入っていない = 一時的な不調として扱い、何も書かずに今夜はやめる(「無かった」と決めつけない)。
      //   同じまとまりで giveUpAfter 晩続いたら、あきらめて、入っていなかった試合を「無かった」として先へ進む(同じところで止まり続けない)
      const strikes = (fin(state.strikes[strikeKey]) ? state.strikes[strikeKey] : 0) + 1;
      if (strikes < o.giveUpAfter) {
        rememberStrike(strikeKey, strikes);
        summary.errors.push(present.length ? "batch_partial" : "batch_empty");
        stopNote = present.length ? "API の応答に、頼んだ試合の半分も入っていなかったため、今夜はここまでにしました(続きは次の晩)。" : "API の応答が空だったため、今夜はここまでにしました(続きは次の晩)。";
        return { results, stop: true, switched: false };
      }
      for (const f of missing) { summary.missingInResponse++; summary.gaveUpToday++; results.set(f.id, null); }
    } else {
      // 半分以上は返ってきた = API は動いている。入っていなかった試合は、1試合ずつ取り直して確かめる(まとめ取りの取りこぼしを「無かった」と決めつけない)
      for (const f of missing) {
        summary.missingInResponse++;
        const why = blocked();
        if (why) { stopNote = why; stop = true; break; }
        const one = await fetchSingle(f, "single_failed");
        if (!one.ok) { stop = true; break; }
        results.set(f.id, one.xg);
      }
    }
    delete state.strikes[strikeKey]; // このまとまりは通った
    if (!present.length) return { results, stop, switched: false };
    if (!present.some((f) => Array.isArray(byId.get(f.id).statistics))) {
      // 応答に試合は入っているのに、どの試合にも statistics の欄が無い。「まとめ取りでは試合統計が返らない」のか「この試合たちに試合統計が無いだけ」なのかを、
      //   2試合まで個別に取って確かめる。個別なら試合統計が取れる → まとめ取りでは取れない → 以後は1試合ずつ(切り替えは保存する)。
      //   個別でも取れない → この試合たちには試合統計が無い → まとめ取りのまま、「無かった」と残す
      const probes = present.length > 1 ? [present[0], present[present.length - 1]] : [present[0]];
      const probed = new Map();
      for (const f of probes) {
        const why = blocked();
        if (why) { stopNote = why; return { results, stop: true, switched: false }; }
        const one = await fetchSingle(f, "probe_failed");
        if (!one.ok) return { results, stop: true, switched: false };
        probed.set(f.id, one.xg);
        if (one.hasStats) {
          state.mode = "single"; state.modeSwitchedAt = nowIso;
          for (const [id, xg] of probed) results.set(id, xg);
          return { results, stop, switched: true };
        }
      }
      for (const f of present) results.set(f.id, null);
      return { results, stop, switched: false };
    }
    for (const f of present) results.set(f.id, xgFromFixture(byId.get(f.id)) || null);
    return { results, stop, switched: false };
  };
  // ---- 1回め: まだ取っていない試合 ----
  outer:
  for (const g of order) {
    // そのリーグ・シーズンで、止まる条件に達するか・取り終わるか・今夜の上限に達するまで
    for (;;) {
      const plan = planGroup(g, docs.get(g.key), forward, planOpts);
      if (!plan.todo.length) break;
      const why = blocked();
      if (why) { stopNote = why; break outer; }
      if (state.mode === "batch") {
        const batch = plan.todo.slice(0, o.idsPerCall);
        const out = await fetchBatch(batch, "b");
        for (const f of batch) if (out.results.has(f.id)) setEntry(g, f, out.results.get(f.id), "first");
        if (out.stop) break outer;
      } else {
        const f = plan.todo[0];
        const one = await fetchSingle(f, "single_failed");
        if (!one.ok) break outer;
        setEntry(g, f, one.xg, "first");
      }
    }
  }
  // ---- 確かめ直し: 「いったん無かった」試合を、別の晩にもう一度だけ(1回めの取りに行く試合が、今夜の上限の中で片づいたあと) ----
  if (!stopNote) {
    recheckOuter:
    for (const g of order) {
      for (;;) {
        const plan = planGroup(g, docs.get(g.key), forward, planOpts);
        if (!plan.recheck.length) break;
        const why = blocked();
        if (why) { stopNote = why; break recheckOuter; }
        if (state.mode === "batch") {
          const batch = plan.recheck.slice(0, o.idsPerCall);
          const out = await fetchBatch(batch, "r");
          for (const f of batch) if (out.results.has(f.id)) setEntry(g, f, out.results.get(f.id), "recheck");
          if (out.stop) break recheckOuter;
        } else {
          const f = plan.recheck[0];
          const one = await fetchSingle(f, "single_failed");
          if (!one.ok) break recheckOuter;
          setEntry(g, f, one.xg, "recheck");
        }
      }
    }
  }
  summary.ran = true;
  summary.mode = state.mode;
  summary.stoppedReasonJa = stopNote;
  summary.errors = summary.errors.slice(0, 5);
  // 取れたぶんを保存する(さわったリーグ・シーズンだけ)。保存できなかったぶんは、次の晩に取り直しになる(値は消えない・壊れない)
  let saveFailed = 0;
  for (const gk of touched) {
    try { await deps.upstashCmd(["SET", DOC_PREFIX + gk, JSON.stringify(docs.get(gk))]); summary.storeCommands++; }
    catch (e) { saveFailed++; warn(`xg_history_save_failed:${gk}`, e); }
  }
  if (saveFailed) summary.errors.push(`save_failed:${saveFailed}`);
  // いまの状況(リーグ・シーズンごと)と、材料のうち xG を持つ試合の割合
  const gs = { total: groups.size, complete: 0, noXg: 0, olderStopped: 0, pending: 0, remainingFixtures: 0, recheckWaiting: 0 };
  let rowsTotal = 0, rowsWithXg = 0;
  for (const g of order) {
    const plan = planGroup(g, docs.get(g.key), forward, planOpts);
    rowsTotal += plan.total; rowsWithXg += plan.withXg;
    gs.recheckWaiting += plan.noneOnce; // 「いったん無かった」試合(確かめ直しを待っている数)
    if (plan.todo.length) { gs.pending++; gs.remainingFixtures += plan.todo.length; }
    else if (plan.stop === "no_xg") gs.noXg++;
    else if (plan.stop === "older_no_xg") gs.olderStopped++;
    else gs.complete++;
  }
  summary.groups = gs;
  summary.coverage = { fixtures: rowsTotal, withXg: rowsWithXg, pct: rowsTotal ? Math.round((rowsWithXg / rowsTotal) * 1000) / 10 : null };
  const perNight = (state.mode === "single" ? o.singleCallsPerNight : o.callsPerNight * o.idsPerCall);
  summary.nightsLeftEstimate = gs.remainingFixtures && perNight > 0 ? Math.ceil(gs.remainingFixtures / perNight) : 0;
  state.lastRunAt = nowIso;
  if (!gs.pending && !state.completedAt) state.completedAt = nowIso;
  if (gs.pending) state.completedAt = null;
  summary.totals = { calls: state.calls, fetched: state.fetched, withXg: state.withXg, noXg: state.noXg, rechecked: state.rechecked, recheckFound: state.recheckFound, startedAt: state.startedAt, completedAt: state.completedAt };
  try { await deps.upstashCmd(["SET", STATE_KEY, JSON.stringify(state)]); summary.storeCommands++; }
  catch (e) { warn("xg_history_state_save_failed", e); summary.errors.push("state_save_failed"); }
  return { lookup: makeLookup(docs), summary };
}

module.exports = { STATE_KEY, DOC_PREFIX, VERSION, DEFAULTS, optionsOf, docKey, groupKeyOf, groupRows, planGroup, loadDocs, makeLookup, xgFromFixture, runNightly };
