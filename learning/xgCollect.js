/**
 * server/learning/xgCollect.js
 * ------------------------------------------------
 * 2026年8月19日・v57「xGの前向き収集」(利用者のご要望①)。
 *
 * ■ 何か
 *   実ゴールは運のノイズが大きい。xG(決定機の質)で地力を学習すると
 *   同じ試合数でも安定する、というのがサッカー分析の定説。
 *   API-Footballの試合統計(/fixtures/statistics)には多くのリーグで
 *   expected_goals が含まれるので、**昨日終わった9リーグの試合ぶんを毎日
 *   少しずつ収集**して learn:xg:map に貯める。
 *
 * ■ 正直な設計
 *   ・過去3シーズンぶんを一括取得することはしない(約1.2万試合×1リクエスト
 *     ずつ必要で、日次予算を数日つぶすため)。前向きに毎日貯める。
 *     したがって「xGが地力学習に効き始めるのはデータが300試合貯まってから」
 *     (それまでα=0のまま=従来と完全同一)。この設計自体を画面とREADMEで開示する。
 *   ・xGが提供されない試合・リーグは欠損のまま(推測で埋めない)。
 *   ・1日の統計取得は上限つき(既定30試合・jobCall=利用者枠に触れない)。
 *
 * ■ 保存形式
 *   learn:xg:map = { builtAt, entries: { "YYYY-MM-DD:homeId:awayId": [xh, xa] } }
 *   キーは日付+チームIDで、データセット(週次で作り直される)と独立に生き残る。
 *   上限6000件(古い日付から捨てる)。
 *
 * ■ v108(2026年12月24日)で直したこと: 「値が無い」を「xG 0.00」と読み違えない
 *   試合統計の値は、提供元に無いとき null で返ることがある(同じ応答の「Red Cards」などと同じ書き方)。
 *   これまでは Number(null) = 0 を、そのまま「xG 0.00」として受け取っていた(両チームとも null なら [0, 0] が保存される)。
 *   xG の過去ぶん(learning/xgHistory.js)を集め始めると、xG を出していないリーグ・シーズンの試合がすべて「0 対 0」になってしまうので、
 *     ・null・空の文字・数でない文字は「無い」として扱う(parseXgValue)
 *     ・2チームとも 0 の組は「無い」として扱う(実際の試合で、両チームの決定機の質がどちらも 0.00 になることは、まず無い)= usableXg
 *     ・すでに保存してある [0, 0] の組は、引くときに使わない(makeXgLookup)。何件あるかは summarizeXgMap で数えて、成長ログに残す
 *   にした。
 */

const XG_MAP_KEY = "learn:xg:map";
const MAX_ENTRIES = 6000;
const DEFAULT_STATS_CAP = 30;

function xgKey(dateStr, homeId, awayId) {
  return `${String(dateStr).slice(0, 10)}:${homeId}:${awayId}`;
}

const MAX_XG = 15; // 1チーム1試合の xG として、ありうる上限(これを超える値は、データの誤りとして使わない)
/**
 * 試合統計の expected_goals の値を数にする。数、または数を表す文字列だけを受け取る(0 以上・MAX_XG 以下)。
 * null・undefined・空の文字・数でない文字は「無い」(null)。Number(null) や Number("") が 0 になるのを、xG 0.00 と取り違えない。
 */
function parseXgValue(raw) {
  const v = typeof raw === "number" ? raw : (typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN);
  return Number.isFinite(v) && v >= 0 && v <= MAX_XG ? v : null;
}
/** [ホームの xG, アウェイの xG] として使えるか(どちらも 0 以上・MAX_XG 以下の数で、両方とも 0 ではない) */
function usableXg(xg) {
  if (!Array.isArray(xg)) return false;
  const h = xg[0], a = xg[1];
  if (typeof h !== "number" || typeof a !== "number" || !Number.isFinite(h) || !Number.isFinite(a)) return false;
  if (h < 0 || a < 0 || h > MAX_XG || a > MAX_XG) return false;
  return h > 0 || a > 0;
}
/** /fixtures/statistics の応答から両チームのxGを取り出す(無ければnull) */
function extractXg(statsResponse, homeId, awayId) {
  const list = (statsResponse && statsResponse.response) || [];
  let xh = null, xa = null;
  for (const side of list) {
    const teamId = side && side.team && side.team.id;
    const stats = (side && side.statistics) || [];
    const row = stats.find((s) => s && String(s.type || "").toLowerCase() === "expected_goals");
    const v = row ? parseXgValue(row.value) : null;
    if (v === null) continue;
    if (teamId === homeId) xh = v;
    else if (teamId === awayId) xa = v;
  }
  const xg = [xh, xa];
  return usableXg(xg) ? xg : null;
}

/** 古い日付のエントリから捨てて上限内に収める */
function pruneEntries(entries, max) {
  const keys = Object.keys(entries);
  if (keys.length <= max) return 0;
  keys.sort(); // キー先頭がYYYY-MM-DDなので辞書順=日付順
  let removed = 0;
  for (const k of keys) {
    if (Object.keys(entries).length <= max) break;
    delete entries[k];
    removed++;
  }
  return removed;
}

/**
 * 昨日終わった対象リーグの試合のxGを収集して learn:xg:map へ追記する。
 * @param deps { callApiFootball, upstashGetJSON, upstashSetJSON, apiBudget }
 * @param opts { leagueIds, season, dateStr(昨日のYYYY-MM-DD), statsCap }
 */
async function collectRecentXg(deps, opts) {
  const { callApiFootball, upstashGetJSON, upstashSetJSON, apiBudget, upstashCmd } = deps;
  const leagueIds = (opts && opts.leagueIds) || [];
  const dateStr = opts && opts.dateStr;
  const season = opts && opts.season;
  // v105: リーグごとのシーズンの候補(前から試し、応答が空なら次)。無ければ season の1つだけ(これまでどおり)
  const seasonsOf = (opts && typeof opts.seasonsOf === "function") ? opts.seasonsOf : null;
  const statsCap = (opts && opts.statsCap) || DEFAULT_STATS_CAP;
  const out = { ran: false, leaguesChecked: 0, fixturesSeen: 0, statsFetched: 0, xgSaved: 0, alreadyHad: 0, noXgProvided: 0, seasonRetries: 0, errors: [], entriesTotal: null, reasonJa: null };
  if (!upstashSetJSON || !dateStr || !leagueIds.length) { out.reasonJa = "保存先または対象日がありません。"; return out; }
  const needed = leagueIds.length + statsCap;
  if (apiBudget && typeof apiBudget.canAfford === "function" && !apiBudget.canAfford(needed + 50)) {
    out.reasonJa = `API予算の残りが少ないため今回は見送りました(必要見込み約${needed}件)。`;
    return out;
  }
  // v97(全体監査): 既存マップを「読めなかった」のに空と見なして上書きすると、積み上げた
  //   xG(最大 MAX_ENTRIES 試合ぶん)が今日ぶんだけに縮む。upstashCmd があれば失敗を区別し、
  //   読めなかった日は収集を見送る(API予算も使わない)。
  let saved = null;
  if (typeof upstashCmd === "function") {
    try {
      const rawMap = await upstashCmd(["GET", XG_MAP_KEY]);
      saved = rawMap === null || rawMap === undefined ? null : (typeof rawMap === "object" ? rawMap : JSON.parse(rawMap));
    } catch (e) {
      out.reasonJa = `保存済みのxGマップを読み出せなかったため、上書きを避けて今回は見送りました(${String((e && e.message) || e).slice(0, 80)})。`;
      out.errors.push("xg_map_read_failed");
      return out;
    }
  } else {
    saved = await upstashGetJSON(XG_MAP_KEY).catch(() => null);
  }
  saved = saved || { entries: {} };
  const entries = saved.entries || {};
  out.ran = true;
  let statsBudget = statsCap;
  for (const lg of leagueIds) {
    try {
      // v105: 暦年のリーグの 1〜6月は候補が2つ以上(その日の試合はどれか1つのシーズンにしか無いので、空でない応答が答え)
      const cands = seasonsOf ? (seasonsOf(lg) || []).filter((v) => Number.isFinite(Number(v))) : [];
      const seasonList = cands.length ? cands : [season];
      let fx = null;
      for (let i = 0; i < seasonList.length; i++) {
        if (i > 0) out.seasonRetries++;
        fx = await callApiFootball("/fixtures", { league: lg, season: seasonList[i], date: dateStr }, { jobCall: true });
        if (fx && Array.isArray(fx.response) && fx.response.length) break;
      }
      out.leaguesChecked++;
      for (const f of (fx && fx.response) || []) {
        const st = f && f.fixture && f.fixture.status && f.fixture.status.short;
        if (!/^(FT|AET|PEN)$/.test(String(st || ""))) continue;
        const homeId = f.teams && f.teams.home && f.teams.home.id;
        const awayId = f.teams && f.teams.away && f.teams.away.id;
        if (!Number.isFinite(homeId) || !Number.isFinite(awayId)) continue;
        out.fixturesSeen++;
        const key = xgKey(f.fixture.date, homeId, awayId);
        if (entries[key]) { out.alreadyHad++; continue; }
        if (statsBudget <= 0) continue; // 上限到達(残りは明日以降。黙って捨てない=カウントに出る)
        statsBudget--;
        try {
          const stats = await callApiFootball("/fixtures/statistics", { fixture: f.fixture.id }, { jobCall: true });
          out.statsFetched++;
          const xg = extractXg(stats, homeId, awayId);
          if (xg) { entries[key] = xg; out.xgSaved++; }
          else out.noXgProvided++;
        } catch (e) {
          out.errors.push(`stats_failed:${f.fixture.id}:${(e && e.code) || "err"}`);
        }
      }
    } catch (e) {
      out.errors.push(`fixtures_failed:${lg}:${(e && e.code) || "err"}`);
    }
  }
  pruneEntries(entries, MAX_ENTRIES);
  out.entriesTotal = Object.keys(entries).length;
  const ok = await upstashSetJSON(XG_MAP_KEY, { builtAt: (opts && opts.nowIso) || new Date().toISOString(), entries }).catch(() => false);
  if (ok === false) out.errors.push("xg_map_save_failed");
  out.errors = out.errors.slice(0, 5);
  return out;
}

/** 保存済みマップから lookup(date, homeId, awayId) を作る。使えない組(v108 より前に保存された [0, 0] など)は、無いものとして扱う */
function makeXgLookup(savedMap) {
  const entries = (savedMap && savedMap.entries) || {};
  return (dateStr, homeId, awayId) => { const e = entries[xgKey(dateStr, homeId, awayId)]; return usableXg(e) ? e : null; };
}
/** 保存済みマップの中身の数(全部・使える組・使えない組)。使えない組 = 値が無かったのを 0 と読み違えて保存した疑いのある [0, 0] など */
function summarizeXgMap(savedMap) {
  const entries = (savedMap && savedMap.entries && typeof savedMap.entries === "object") ? savedMap.entries : {};
  let total = 0, usable = 0, zeroPair = 0;
  for (const k of Object.keys(entries)) {
    total++;
    const e = entries[k];
    if (usableXg(e)) usable++;
    else if (Array.isArray(e) && e[0] === 0 && e[1] === 0) zeroPair++;
  }
  return { entries: total, usable, unusable: total - usable, zeroPair };
}

module.exports = { XG_MAP_KEY, MAX_ENTRIES, MAX_XG, xgKey, parseXgValue, usableXg, extractXg, pruneEntries, collectRecentXg, makeXgLookup, summarizeXgMap };
