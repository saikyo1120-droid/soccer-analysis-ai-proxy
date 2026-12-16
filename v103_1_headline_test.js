"use strict";
/**
 * v103.1(2026年12月12日)・見出しの的中率を「直近30日」にする変更の検証
 * ----------------------------------------------------------------------------
 * 利用者の決定(12/12):「見出しを『直近30日』にして、1週間の数字とその期間の引き分けの割合を横に並べる」。
 * 本番実測(12/12): 見出しは「直近300件」で数えていて、予想の数が増えたため約1週間ぶん(12/5〜12/11 の 298件)だった。
 *   引き分けの多い週(28.9%。その前の3週間は 20.8%)に 49.4% まで下がって見えた(勝ち負けがついた試合の的中率は 68.9% / 68.8% で同じ)。
 * ここで確かめること:
 *   A. 集計の本体(learning/headlineStats.js): 窓の境・分け方(いままでの見出しと同じ判定)・引き分け・スコア・よく外す理由・
 *      保存の上限で古い日が欠けるとき・壊れた保存・保存先から作り直すとき
 *   B. 毎日の学習: 答え合わせのあとに保存する・成長ログに要約・一覧を読めなかった晩は保存しない・同じ日の合算・読み出しは増えない
 *   C. サーバー: /api/reflections が返す(無い・読めないときの扱い)・起動のあとに1回だけ作る・日次レポート・会話の道具
 *   D. 画面: ホームの見出し(直近30日)・横に「直近1週間」と「引き分けの割合」・リンク・AIの反省(30日にそろえる)・
 *      集計が無いときは今までどおり・新しい文が3言語で日本語を残さずに訳せる
 * 実行: node v103_1_headline_test.js
 */
const assert = require("assert");
const http = require("http");
const path = require("path");
const fs = require("fs");
const vm = require("vm");
const S = process.env.SERVER_DIR || __dirname;
const findUp = (name) => (fs.existsSync(path.join(S, name)) ? path.join(S, name) : path.join(S, "..", name));
const learnPath = (f) => (fs.existsSync(path.join(S, "learning", f)) ? path.join(S, "learning", f) : path.join(S, f));

let pass = 0, fail = 0;
const t = async (name, fn) => { try { await fn(); pass++; console.log("  ✓ " + name); } catch (e) { fail++; console.log("  ✗ " + name + " — " + (e && e.stack ? e.stack.split("\n").slice(0, 4).join(" | ") : e)); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const hs = require(learnPath("headlineStats.js"));
const learnedComp = require(learnPath("learnedCompetitions.js"));
const { classifyFixtureOfficial } = require(learnPath("predictionModel.js"));

// ---- 記録を作る道具 ----
const DAY = 86400000;
const jstKey = (ms) => new Date(ms + 9 * 3600000).toISOString().slice(0, 10);
const dkJst = (iso) => jstKey(Date.parse(iso));
/** 日本時間の日付 key の hourJst 時に答え合わせした記録 */
const rec = (key, hourJst, o) => {
  const at = new Date(Date.parse(`${key}T00:00:00+09:00`) + hourJst * 3600000).toISOString();
  const c = o || {};
  return {
    fixtureId: c.id || Math.floor(Math.random() * 1e9), resolved: true, resolvedAt: at,
    predictedWinner: c.p || "home", actualWinner: c.a || "home", correct: (c.p || "home") === (c.a || "home"),
    official: c.official === undefined ? true : c.official, learnedCompetition: c.learned === undefined ? true : c.learned,
    league: c.league || "Premier League", homeTeamEn: "A", awayTeamEn: "B",
    ...(c.sl ? { predictedScoreline: c.sl[0], actualScore: c.sl[1] } : {}),
    ...(c.reasons ? { failureReasons: c.reasons.map((x) => ({ labelJa: x })) } : {}),
    ...(c.ctxReasons ? { contextualFailureReasons: c.ctxReasons.map((x) => ({ labelJa: x })) } : {}),
    ...(c.extra || {}),
  };
};
const shift = (key, d) => hs.shiftDateKey(key, d);

// ---- 模擬の保存先(毎日の学習・サーバーの検査で共通) ----
function createMockRedis() {
  const store = new Map(); const calls = []; const state = { failOp: null, failKeyOp: null, onCall: null };
  async function upstashCmd(cmd) {
    const [op, ...a] = cmd; calls.push(cmd.slice());
    if (typeof state.onCall === "function") state.onCall(cmd); // 呼ばれた瞬間に割り込む(読んでいるあいだに学習が保存した、などを作る)
    if (state.failOp && state.failOp === op) throw new Error("STORE_DOWN_TEST");
    if (state.failKeyOp && state.failKeyOp[0] === op && state.failKeyOp[1] === a[0]) throw new Error("STORE_DOWN_TEST");
    if (op === "GET") return store.has(a[0]) ? store.get(a[0]) : null;
    if (op === "MGET") return a.map((k) => (store.has(k) ? store.get(k) : null));
    if (op === "SET") { const [k, v, ...rest] = a; if (rest.includes("NX") && store.has(k)) return null; store.set(k, v); return "OK"; }
    if (op === "DEL") { let n = 0; for (const k of a) if (store.delete(k)) n++; return n; }
    if (op === "EXPIRE" || op === "PEXPIRE") return 1;
    if (op === "INCR") { const v = (parseInt(store.get(a[0]), 10) || 0) + 1; store.set(a[0], String(v)); return v; }
    if (op === "INCRBY") { const v = (parseInt(store.get(a[0]), 10) || 0) + (parseInt(a[1], 10) || 0); store.set(a[0], String(v)); return v; }
    if (op === "HGETALL") { const h = store.get(a[0]); return h ? Object.entries(h).flat() : []; }
    if (op === "HSET") { const h = store.get(a[0]) || {}; for (let i = 1; i + 1 < a.length; i += 2) h[a[i]] = a[i + 1]; store.set(a[0], h); return 1; }
    if (op === "HLEN") { const h = store.get(a[0]); return h ? Object.keys(h).length : 0; }
    if (op === "HDEL") { const h = store.get(a[0]) || {}; let n = 0; for (const f of a.slice(1)) { if (f in h) { delete h[f]; n++; } } return n; }
    if (op === "ZINCRBY" || op === "ZADD") return 1;
    if (op === "RPUSH" || op === "LPUSH") { const [k, ...vs] = a; const l = store.get(k) || []; for (const v of vs) { if (op === "RPUSH") l.push(v); else l.unshift(v); } store.set(k, l); return l.length; }
    if (op === "LLEN") return (store.get(a[0]) || []).length;
    if (op === "LRANGE") { const l = store.get(a[0]) || []; let s = parseInt(a[1], 10), e = parseInt(a[2], 10); if (s < 0) s = Math.max(0, l.length + s); if (e < 0) e = l.length + e; if (e >= l.length) e = l.length - 1; return (e < 0 || s > e) ? [] : l.slice(s, e + 1); }
    if (op === "LREM") { const l = store.get(a[0]) || []; store.set(a[0], l.filter((v) => v !== a[2])); return 1; }
    if (op === "LTRIM") { const l = store.get(a[0]) || []; let s = parseInt(a[1], 10), e = parseInt(a[2], 10); if (s < 0) s = Math.max(0, l.length + s); if (e < 0) e = l.length + e; store.set(a[0], l.slice(s, e + 1)); return "OK"; }
    return null;
  }
  const upstashGetJSON = async (k) => { try { const r = await upstashCmd(["GET", k]); return r === null ? null : JSON.parse(r); } catch (e) { return null; } };
  const upstashSetJSON = async (k, v) => { try { await upstashCmd(["SET", k, JSON.stringify(v)]); return true; } catch (e) { return false; } };
  const count = (op, key) => calls.filter((c) => c[0] === op && (key === undefined || c[1] === key)).length;
  const getJSON = (k) => (store.has(k) ? JSON.parse(store.get(k)) : null);
  const setJSON = (k, v) => store.set(k, JSON.stringify(v));
  return { store, calls, state, count, getJSON, setJSON, upstashCmd, upstashGetJSON, upstashSetJSON };
}

(async () => {
  console.log("v103.1 見出しの的中率(直近30日・直近1週間・引き分けの割合)テスト");
  const TODAY = "2026-12-12";

  // ========================================================================
  console.log("■ A. 集計の本体(learning/headlineStats.js)");
  await t("A1 窓の境: 直近30日 = 最新の学習の日を含む30日(11/13〜12/12)・直近1週間 = 7日(12/6〜12/12)。日付は答え合わせをした日本時間の日付", () => {
    const recs = [
      rec("2026-11-12", 23.9, { id: 1 }), // 30日の外(1日前)
      rec("2026-11-13", 0.1, { id: 2 }),  // 30日の最初の日の 0時台(UTC では 11/12)
      rec("2026-12-05", 23.9, { id: 3 }), // 1週間の外
      rec("2026-12-06", 0.1, { id: 4 }),  // 1週間の最初の日(UTC では 12/5)
      rec("2026-12-12", 12, { id: 5 }),
    ];
    const doc = hs.buildHeadline(recs, { todayKey: TODAY, dateKeyOf: dkJst, keepLimit: 2000 });
    const w30 = doc.windows.d30, w7 = doc.windows.d7;
    assert.strictEqual(w30.fromDate, "2026-11-13"); assert.strictEqual(w30.toDate, TODAY); assert.strictEqual(w30.coveredDays, 30); assert.strictEqual(w30.partial, false);
    assert.strictEqual(w7.fromDate, "2026-12-06"); assert.strictEqual(w7.coveredDays, 7);
    assert.strictEqual(w30.all.n, 4, "30日の件数");
    assert.strictEqual(w7.all.n, 2, "1週間の件数");
    assert.strictEqual(doc.truncated, false); assert.strictEqual(doc.completeFrom, null); assert.strictEqual(doc.recordsUsed, 5);
    // 月・年をまたぐ日付の計算
    assert.strictEqual(shift("2026-03-01", -1), "2026-02-28"); assert.strictEqual(shift("2027-01-05", -29), "2026-12-07"); assert.strictEqual(hs.daysInclusive("2026-12-31", "2027-01-01"), 2);
  });
  await t("A2 分け方は、いままでの見出しと同じ(公式戦 = 親善・2軍を除く / 学習した大会)。旧来の判定(learnedComp.accuracySplit)と件数・的中が一致する", () => {
    const recs = [];
    let id = 0;
    for (let d = 0; d < 30; d++) {
      const key = shift(TODAY, -d);
      recs.push(rec(key, 9, { id: ++id, p: "home", a: d % 3 === 0 ? "draw" : "home" }));
      recs.push(rec(key, 10, { id: ++id, p: "away", a: "home", learned: false }));
      recs.push(rec(key, 11, { id: ++id, p: "home", a: "home", official: false }));
      if (d % 5 === 0) recs.push(rec(key, 12, { id: ++id, p: "draw", a: "draw" }));
      // 印の無い旧い記録(大会名・チーム名から判定する)
      if (d % 7 === 0) { const r = rec(key, 13, { id: ++id, p: "home", a: "away", league: "Club Friendlies" }); delete r.official; recs.push(r); }
    }
    const doc = hs.buildHeadline(recs, { todayKey: TODAY, dateKeyOf: dkJst, keepLimit: 2000 });
    const isOfficialRec = (r) => (r.official !== undefined ? r.official !== false : classifyFixtureOfficial(r.league, r.homeTeamEn, r.awayTeamEn).official);
    const split = learnedComp.accuracySplit(recs, isOfficialRec);
    const w = doc.windows.d30;
    assert.deepStrictEqual([w.learned.n, w.learned.hits], [split.learnedOfficial.n, split.learnedOfficial.hits]);
    assert.deepStrictEqual([w.unlearned.n, w.unlearned.hits], [split.unlearnedOfficial.n, split.unlearnedOfficial.hits]);
    assert.deepStrictEqual([w.unofficial.n, w.unofficial.hits], [split.unofficial.n, split.unofficial.hits]);
    assert.strictEqual(w.all.n, split.all.n); assert.strictEqual(w.official.n, w.learned.n + w.unlearned.n);
    // 引き分け: 実際の引き分け・AIが引き分けを予想した数(学習した大会の公式戦)
    const lo = recs.filter((r) => isOfficialRec(r) && learnedComp.isLearnedRecord(r));
    assert.strictEqual(w.learned.draws, lo.filter((r) => r.actualWinner === "draw").length);
    assert.strictEqual(w.learned.predDraws, lo.filter((r) => r.predictedWinner === "draw").length);
    assert.ok(w.learned.draws > 0 && w.learned.predDraws > 0);
    // 旧記録の親善試合は「参考」に入っている
    assert.ok(w.unofficial.n > 30, "印の無い親善試合が公式戦に混ざっている");
  });
  await t("A3 スコアまで的中: いままでと同じ採点の条件(公式戦・勝敗と整合する予想スコア・実スコアあり)", () => {
    const recs = [
      rec(TODAY, 9, { p: "home", a: "home", sl: ["2-1", { home: 2, away: 1 }] }),     // 一致
      rec(TODAY, 9, { p: "home", a: "home", sl: ["2-1", { home: 3, away: 1 }] }),     // 不一致
      rec(TODAY, 9, { p: "home", a: "draw", sl: ["1-1", { home: 1, away: 1 }] }),     // 勝敗と整合しない予想スコア → 採点しない
      rec(TODAY, 9, { p: "away", a: "away", sl: ["0-1", null] }),                       // 実スコアが無い → 採点しない
      rec(TODAY, 9, { p: "home", a: "home", official: false, sl: ["1-0", { home: 1, away: 0 }] }), // 参考の試合 → 採点しない
    ];
    const w = hs.buildHeadline(recs, { todayKey: TODAY, dateKeyOf: dkJst }).windows.d30;
    assert.deepStrictEqual(w.scoreline, { n: 2, hits: 1 });
    const s = hs.summarizeHeadline(hs.buildHeadline(recs, { todayKey: TODAY, dateKeyOf: dkJst }));
    assert.strictEqual(s.d30.scoreline.hitRatePct, 50);
  });
  await t("A4 よく外す理由: 窓の中の外れだけを数える(上位4つ・同数は新しい外れから先に出た理由が前)。当たった試合の理由は数えない", () => {
    const recs = [
      rec(shift(TODAY, -40), 9, { p: "home", a: "away", reasons: ["古い理由", "古い理由2"] }), // 窓の外
      rec(shift(TODAY, -3), 9, { p: "home", a: "away", reasons: ["X", "Y"] }),
      rec(shift(TODAY, -2), 9, { p: "home", a: "away", ctxReasons: ["Z"], reasons: ["Y"] }),
      rec(shift(TODAY, -1), 9, { p: "home", a: "away", reasons: ["W"] }),
      rec(TODAY, 9, { p: "home", a: "home", reasons: ["当たり"] }),
    ];
    const w = hs.buildHeadline(recs, { todayKey: TODAY, dateKeyOf: dkJst }).windows.d30;
    assert.deepStrictEqual(w.topReasons, [{ labelJa: "Y", count: 2 }, { labelJa: "W", count: 1 }, { labelJa: "Z", count: 1 }, { labelJa: "X", count: 1 }]);
    assert.strictEqual(w.misses, 3);
  });
  await t("A5 保存の上限(2000件)に達している一覧: いちばん古い日は途中から欠けているかもしれないので数えない。30日に届かなければ、実際に数えた日数を出す(partial)", () => {
    // 100件/日 × 20日 = 2000件(上限ちょうど)。いちばん古い日(19日前)は数えない → 直近19日
    const recs = [];
    for (let d = 19; d >= 0; d--) for (let i = 0; i < 100; i++) recs.push(rec(shift(TODAY, -d), 9 + (i % 10), { p: "home", a: i % 4 === 0 ? "draw" : "home" }));
    const doc = hs.buildHeadline(recs, { todayKey: TODAY, dateKeyOf: dkJst, keepLimit: 2000, listLength: 2000 });
    assert.strictEqual(doc.truncated, true); assert.strictEqual(doc.oldestDate, shift(TODAY, -19)); assert.strictEqual(doc.completeFrom, shift(TODAY, -18));
    const w30 = doc.windows.d30;
    assert.strictEqual(w30.partial, true); assert.strictEqual(w30.coveredDays, 19); assert.strictEqual(w30.fromDate, shift(TODAY, -18));
    assert.strictEqual(w30.all.n, 1900, "いちばん古い日を数えている");
    assert.strictEqual(doc.windows.d7.partial, false); assert.strictEqual(doc.windows.d7.all.n, 700);
    // 上限に届いていなければ、全部数える
    const doc2 = hs.buildHeadline(recs.slice(1), { todayKey: TODAY, dateKeyOf: dkJst, keepLimit: 2000 });
    assert.strictEqual(doc2.truncated, false); assert.strictEqual(doc2.windows.d30.all.n, 1999); assert.strictEqual(doc2.windows.d30.partial, false);
    // 要約の形
    const b = hs.briefOf(doc);
    assert.strictEqual(b.d30.coveredDays, 19); assert.strictEqual(b.d30.partial, true); assert.strictEqual(b.d30.drawSharePct, 25);
  });
  await t("A6 答え合わせ前・日付の無い記録・最新の学習の日より後の記録は数えない(件数は残す)", () => {
    const recs = [
      rec(TODAY, 9), { ...rec(TODAY, 9), resolved: false }, { ...rec(TODAY, 9), resolvedAt: "こわれた日付" }, { ...rec(TODAY, 9), resolvedAt: null },
      rec(shift(TODAY, 1), 9), null, "文字",
    ];
    const doc = hs.buildHeadline(recs, { todayKey: TODAY, dateKeyOf: dkJst });
    assert.strictEqual(doc.windows.d30.all.n, 1); assert.strictEqual(doc.skippedNoDate, 2); assert.strictEqual(doc.skippedFuture, 1); assert.strictEqual(doc.recordsUsed, 1);
    assert.throws(() => hs.buildHeadline([], { todayKey: "12/12", dateKeyOf: dkJst }), /headline_invalid_today_key/);
    assert.throws(() => hs.buildHeadline([], { todayKey: TODAY }), /headline_missing_dateKeyOf/);
  });
  await t("A7 要約: 割合(小数1桁)・主役は学習した大会(無ければ公式戦全体)。形の合わない保存・別の版は available:false", () => {
    const recs = [];
    for (let i = 0; i < 9; i++) recs.push(rec(TODAY, 9, { p: "home", a: i < 5 ? "home" : i < 7 ? "draw" : "away" }));
    const doc = hs.buildHeadline(recs, { todayKey: TODAY, dateKeyOf: dkJst });
    const s = hs.summarizeHeadline(doc);
    assert.strictEqual(s.available, true); assert.strictEqual(s.scope, "learned");
    assert.deepStrictEqual(s.d30.learned, { n: 9, hits: 5, misses: 4, hitRatePct: 55.6, draws: 2, drawSharePct: 22.2, predDraws: 0 });
    assert.deepStrictEqual(s.d7.learned, s.d30.learned);
    // 学習した大会が0件 → 公式戦全体
    const doc2 = hs.buildHeadline([rec(TODAY, 9, { learned: false })], { todayKey: TODAY, dateKeyOf: dkJst });
    assert.strictEqual(hs.summarizeHeadline(doc2).scope, "official");
    // 公式戦も0件 → 見出しにしない
    assert.strictEqual(hs.summarizeHeadline(hs.buildHeadline([rec(TODAY, 9, { official: false })], { todayKey: TODAY, dateKeyOf: dkJst })).available, false);
    // v106: 保存の版は 2(自信ランクごとの件数 tiers が増えた)。前の版(1)・先の版(3)・tiers の無い形・tiers の合計が合わない形は、作り直す
    assert.strictEqual(hs.HEADLINE_VERSION, 2); assert.strictEqual(doc.v, 2);
    const noTiers = JSON.parse(JSON.stringify(doc)); delete noTiers.windows.d30.tiers;
    const badTiers = JSON.parse(JSON.stringify(doc)); badTiers.windows.d7.tiers.none.n += 1;
    for (const bad of [null, {}, { v: 1, windows: doc.windows }, { v: 3, windows: doc.windows }, noTiers, badTiers, { v: 1 }, { ...doc, windows: { d30: doc.windows.d30 } }, JSON.parse(JSON.stringify({ ...doc, windows: { ...doc.windows, d7: { ...doc.windows.d7, learned: { n: 1, hits: 2 } } } }))]) {
      const r = hs.summarizeHeadline(bad);
      assert.strictEqual(r.available, false, JSON.stringify(bad).slice(0, 80)); assert.ok(/次の毎日の学習/.test(r.reasonJa));
    }
    assert.strictEqual(hs.isCurrentDoc(JSON.parse(JSON.stringify(doc))), true, "保存して読み直した形が、この版の形と見なされない");
  });
  await t("A8 保存先から作り直す(起動のあとに1回): 100件ずつ読みながら小さくする・最新の答え合わせの日で数える・読めなかった/空なら保存しない", async () => {
    const m = createMockRedis();
    const recs = [];
    for (let d = 40; d >= 2; d--) for (let i = 0; i < 6; i++) recs.push(rec(shift(TODAY, -d), 8 + i, { p: "home", a: i === 0 ? "draw" : "home" }));
    m.store.set("learn:ownpred:recent", recs.map((r) => JSON.stringify(r)).concat(["{こわれた行"]));
    const r = await hs.rebuildFromStore({ upstashCmd: m.upstashCmd, upstashSetJSON: m.upstashSetJSON }, { dateKeyOf: dkJst, keepLimit: 2000, nowIso: "2026-12-12T03:00:00.000Z" });
    assert.strictEqual(r.saved, true, JSON.stringify(r).slice(0, 200));
    assert.strictEqual(m.count("LRANGE", "learn:ownpred:recent"), Math.ceil((recs.length + 1) / 100), "100件ずつ読んでいない");
    const saved = m.getJSON(hs.HEADLINE_KEY);
    const latest = shift(TODAY, -2);
    const expected = hs.buildHeadline(recs, { todayKey: latest, dateKeyOf: dkJst, keepLimit: 2000, listLength: recs.length + 1, nowIso: "2026-12-12T03:00:00.000Z", builtBy: "boot" });
    assert.deepStrictEqual(saved, JSON.parse(JSON.stringify(expected)));
    assert.strictEqual(saved.toDate, latest); assert.strictEqual(saved.builtBy, "boot"); assert.strictEqual(saved.windows.d30.all.n, 180);
    // 読めなかった: 保存しない(「0件」と取り違えない)
    const m2 = createMockRedis(); m2.store.set("learn:ownpred:recent", recs.map((x) => JSON.stringify(x))); m2.state.failKeyOp = ["LRANGE", "learn:ownpred:recent"];
    const r2 = await hs.rebuildFromStore({ upstashCmd: m2.upstashCmd, upstashSetJSON: m2.upstashSetJSON }, { dateKeyOf: dkJst });
    assert.strictEqual(r2.saved, false); assert.strictEqual(r2.readFailed, true); assert.strictEqual(m2.count("SET"), 0);
    // 空: 保存しない
    const m3 = createMockRedis();
    const r3 = await hs.rebuildFromStore({ upstashCmd: m3.upstashCmd, upstashSetJSON: m3.upstashSetJSON }, { dateKeyOf: dkJst });
    assert.strictEqual(r3.saved, false); assert.strictEqual(r3.empty, true); assert.strictEqual(m3.count("SET"), 0);
    // 保存の直前の確認(shouldWrite): false = 保存しない(skipped)・確かめられなかった = 保存しない(readFailed)・true = 保存する
    const m4 = createMockRedis(); m4.store.set("learn:ownpred:recent", recs.map((x) => JSON.stringify(x)));
    const deps4 = { upstashCmd: m4.upstashCmd, upstashSetJSON: m4.upstashSetJSON };
    const r4 = await hs.rebuildFromStore(deps4, { dateKeyOf: dkJst, shouldWrite: async () => false });
    assert.strictEqual(r4.saved, false); assert.strictEqual(r4.skipped, true); assert.strictEqual(m4.count("SET"), 0);
    const r5 = await hs.rebuildFromStore(deps4, { dateKeyOf: dkJst, shouldWrite: async () => { throw new Error("STORE_DOWN_TEST"); } });
    assert.strictEqual(r5.saved, false); assert.strictEqual(r5.readFailed, true); assert.ok(/STORE_DOWN_TEST/.test(r5.reasonJa)); assert.strictEqual(m4.count("SET"), 0);
    const r6 = await hs.rebuildFromStore(deps4, { dateKeyOf: dkJst, shouldWrite: async () => true });
    assert.strictEqual(r6.saved, true); assert.strictEqual(m4.count("SET", hs.HEADLINE_KEY), 1);
  });

  // ========================================================================
  console.log("■ B. 毎日の学習(learning/dailyJob.js)");
  const dj = require(learnPath("dailyJob.js"));
  const runOnce = (mk, nowFn) => dj.runDailyLearning({ callApiFootball: async () => ({ response: [] }), resolveTeamId: async () => null, upstashEnabled: true, ...mk, now: nowFn || (() => new Date()) });
  const utcToday = () => new Date().toISOString().slice(0, 10);
  const dkUtc = (iso) => new Date(iso).toISOString().slice(0, 10);
  const recUtc = (key, hour, o) => ({ ...rec(key, 0, o), resolvedAt: new Date(Date.parse(`${key}T00:00:00Z`) + hour * 3600000).toISOString(), features: { formDiff: 0.1 } });
  await t("B1 答え合わせのあとに learn:headline を保存し、成長ログ(日次レポート)に要約を残す。数字は一覧からの集計と同じ", async () => {
    const mk = createMockRedis();
    const today = utcToday();
    const recs = [];
    for (let d = 35; d >= 0; d--) for (let i = 0; i < 8; i++) recs.push(recUtc(shift(today, -d), 1 + i, { p: i < 6 ? "home" : "away", a: i < 4 ? "home" : i < 6 ? "draw" : "away" }));
    mk.store.set("learn:ownpred:recent", recs.map((r) => JSON.stringify(r)));
    const out = await runOnce(mk);
    assert.strictEqual(out.ok, true, JSON.stringify(out.errors || []).slice(0, 300));
    const saved = mk.getJSON(hs.HEADLINE_KEY);
    assert.ok(saved && hs.isCurrentDoc(saved), "見出しの集計が保存されていない");
    const expected = hs.buildHeadline(recs, { todayKey: today, dateKeyOf: dkUtc, keepLimit: dj.OWN_PRED_RECENT_KEEP, listLength: recs.length });
    assert.deepStrictEqual(saved.windows, JSON.parse(JSON.stringify(expected.windows)));
    assert.strictEqual(saved.builtBy, "daily"); assert.strictEqual(saved.toDate, today);
    assert.strictEqual(saved.windows.d30.learned.n, 240); assert.strictEqual(saved.windows.d7.learned.n, 56);
    const g = mk.getJSON("learn:growthlog:latest");
    assert.ok(g.headline && g.headline.saved === true && g.headline.available === true, JSON.stringify(g.headline));
    assert.deepStrictEqual(g.headline.d30, hs.briefOf(saved).d30); assert.strictEqual(g.headline.d30.drawSharePct, 25);
    assert.strictEqual(mk.count("SET", hs.HEADLINE_KEY), 1, "見出しの集計を2回以上保存している");
  });
  await t("B2 一覧の読み出しは1回だけ(似た試合の検索・重みの学習と共有。見出しのために読み出しを増やさない)", async () => {
    const mk = createMockRedis();
    const today = utcToday();
    const recs = [];
    for (let d = 10; d >= 0; d--) for (let i = 0; i < 30; i++) recs.push(recUtc(shift(today, -d), 1 + (i % 20), {}));
    mk.store.set("learn:ownpred:recent", recs.map((r) => JSON.stringify(r)));
    // 週に1回のまとめ(週間ダイジェスト)は、自分で一覧を読む(この変更より前から)。この晩は作り済みにして、学習の本体の読み出しだけを数える
    const wd = require(learnPath("weeklyDigest.js"));
    mk.setJSON(wd.DIGEST_LATEST_KEY, { weekKey: wd.weekKeyOf(wd.lastCompletedWeekRange(Date.now()).startMs) });
    await runOnce(mk);
    const lr = mk.calls.filter((c) => c[0] === "LRANGE" && c[1] === "learn:ownpred:recent");
    const fullReads = lr.filter((c) => c[2] === "0").length;
    assert.strictEqual(fullReads, 1, "一覧の先頭からの読み出しが " + fullReads + " 回ある");
    assert.ok(mk.getJSON(hs.HEADLINE_KEY), "保存されていない");
  });
  await t("B3 一覧が保存の上限(2000件)に達している晩: 一覧そのものの件数で判定し、欠けた古い日を数えない(直近19日)", async () => {
    const mk = createMockRedis();
    const today = utcToday();
    const recs = [];
    for (let d = 19; d >= 0; d--) for (let i = 0; i < 100; i++) recs.push(recUtc(shift(today, -d), (i % 23), {}));
    mk.store.set("learn:ownpred:recent", recs.map((r) => JSON.stringify(r)));
    await runOnce(mk);
    const saved = mk.getJSON(hs.HEADLINE_KEY);
    assert.strictEqual(saved.truncated, true); assert.strictEqual(saved.windows.d30.coveredDays, 19); assert.strictEqual(saved.windows.d30.partial, true);
    assert.strictEqual(saved.windows.d30.all.n, 1900);
  });
  await t("B4 一覧を読めなかった晩: 保存しない(前回の集計のまま)。成長ログには保存しなかったことと理由を残す", async () => {
    const mk = createMockRedis();
    const prev = { v: 1, keep: "前回の集計" };
    mk.setJSON(hs.HEADLINE_KEY, prev);
    mk.store.set("learn:ownpred:recent", [JSON.stringify(recUtc(utcToday(), 1, {}))]);
    mk.state.failKeyOp = ["LRANGE", "learn:ownpred:recent"];
    const out = await runOnce(mk);
    mk.state.failKeyOp = null;
    assert.strictEqual(out.ok, true);
    assert.deepStrictEqual(mk.getJSON(hs.HEADLINE_KEY), prev, "読めなかった晩に、前回の集計を書き換えている");
    assert.strictEqual(mk.count("SET", hs.HEADLINE_KEY), 0);
    const g = mk.getJSON("learn:growthlog:latest");
    assert.strictEqual(g.headline.saved, false); assert.ok(/読み出せなかったため、見出しの集計を見送りました/.test(g.headline.reasonJa), g.headline.reasonJa);
  });
  await t("B5 同じ日に学習が2回走った日の合算: 見出しは「保存できた回」の要約を残す(あとの回が読めなかった回でも消さない)", () => {
    const ok = { saved: true, available: true, d30: { n: 10 } };
    const ng = { saved: false, reasonJa: "読めなかった" };
    const base = { date: "2026-12-12", ranAt: "2026-12-12T01:00:00Z", runsToday: 1 };
    assert.deepStrictEqual(dj.mergeGrowthLogs({ ...base, headline: ok }, { ...base, headline: ng }).headline, ok);
    assert.deepStrictEqual(dj.mergeGrowthLogs({ ...base, headline: ng }, { ...base, headline: ok }).headline, ok);
    assert.deepStrictEqual(dj.mergeGrowthLogs({ ...base, headline: ok }, { ...base, headline: { ...ok, d30: { n: 11 } } }).headline.d30, { n: 11 });
    assert.deepStrictEqual(dj.mergeGrowthLogs({ ...base }, { ...base, headline: ng }).headline, ng);
  });
  await t("B6 学習の本体は変えていない: 集計は答え合わせ(②)のあと・予想(③)の前に1回。予想・重み・採点の呼び出しは同じ", () => {
    const src = fs.readFileSync(learnPath("dailyJob.js"), "utf8");
    const iHead = src.indexOf("let headlineToday = null;"), iAcc = src.indexOf("const aggToday = buildDailyAccuracy(resolvedScoredToday);"), iPred = src.indexOf('await stage("③ 新しい予測を立てる");');
    assert.ok(iAcc > 0 && iHead > iAcc && iPred > iHead, "集計の置き場所が答え合わせと予想の間に無い");
    assert.ok(src.includes("recentRecordsRawLength = raw.length;"), "一覧そのものの件数を残していない");
    assert.ok(/keepLimit: OWN_PRED_RECENT_KEEP, nowIso: runAt\.toISOString\(\), builtBy: "daily"/.test(src));
  });

  // ========================================================================
  console.log("■ C. サーバー(server.js)");
  process.env.PORT = "0";
  process.env.UPSTASH_REDIS_REST_URL = "http://127.0.0.1:1";
  process.env.UPSTASH_REDIS_REST_TOKEN = "test";
  process.env.API_FOOTBALL_KEY = "";
  process.env.ANTHROPIC_API_KEY = "";
  process.env.LINEUP_WATCH = "0";
  process.env.LEARN_SWEEP_CHECK_INTERVAL_MS = "0";
  process.env.STORE_QUOTA_STICKY_MS = "0";
  delete process.env.AUTO_COLLECT_SECRET;
  const srv = require(path.join(S, "server.js"));
  const V = srv.__v1031ForTest, V97 = srv.__v97ForTest, V104 = srv.__v104ForTest;
  const m = createMockRedis();
  srv.__setTestHooks({ upstashCmd: m.upstashCmd, upstashGetJSON: m.upstashGetJSON, upstashSetJSON: m.upstashSetJSON, callApiFootball: async () => ({ response: [] }), runDailyLearning: async () => ({ ok: true }) });
  await sleep(200);
  const PORT = srv.server.address().port;
  const get = (p) => new Promise((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port: PORT, path: p, method: "GET" }, (res) => { let d = ""; res.on("data", (c) => d += c); res.on("end", () => { let j = null; try { j = JSON.parse(d); } catch (e) { j = { raw: d }; } resolve({ status: res.statusCode, body: j }); }); });
    r.on("error", reject); r.end();
  });
  const recent300 = [];
  for (let d = 20; d >= 0; d--) for (let i = 0; i < 15; i++) recent300.push(rec(shift(TODAY, -d), 9 + (i % 10), { p: "home", a: i % 3 === 0 ? "draw" : "home" }));
  const headDoc = hs.buildHeadline(recent300, { todayKey: TODAY, dateKeyOf: dkJst, keepLimit: 2000 });
  const resetServer = () => { m.store.clear(); m.calls.length = 0; m.state.failOp = null; m.state.failKeyOp = null; V97.clearCache(); };
  await t("C1 /api/reflections: 毎日の学習が保存した集計を headline で返す(GET 1回)。直近300件の数字(officialSummary など)は今までどおり", async () => {
    resetServer();
    m.store.set("learn:ownpred:recent", recent300.map((r) => JSON.stringify(r)));
    m.setJSON(hs.HEADLINE_KEY, headDoc);
    const r = await get("/api/reflections");
    assert.strictEqual(r.status, 200); assert.strictEqual(r.body.ok, true);
    assert.deepStrictEqual(r.body.headline, JSON.parse(JSON.stringify(hs.summarizeHeadline(headDoc))));
    assert.strictEqual(r.body.headline.d30.learned.n, 315); assert.strictEqual(r.body.headline.d7.learned.n, 105);
    assert.strictEqual(r.body.officialSummary.windowSize, 300); assert.strictEqual(r.body.resolvedCount, 300);
    assert.ok(r.body.learnedSummary && r.body.learnedSummary.learned.n === 300);
    assert.strictEqual(m.count("GET", hs.HEADLINE_KEY), 1);
  });
  await t("C2 集計がまだ無い(この版を上げた直後): headline は available:false(画面は直近300件のまま)。読み出しの失敗としては扱わない", async () => {
    resetServer();
    m.store.set("learn:ownpred:recent", recent300.map((r) => JSON.stringify(r)));
    const r = await get("/api/reflections");
    assert.strictEqual(r.body.ok, true); assert.strictEqual(r.body.headline.available, false); assert.ok(!r.body.headline.readFailed);
    assert.strictEqual(r.body.officialSummary.n, 300);
  });
  await t("C3 集計だけ読めなかったとき: headline は readFailed(「0件」と言わない)・本体は返す・60秒で読み直す", async () => {
    resetServer();
    m.store.set("learn:ownpred:recent", recent300.map((r) => JSON.stringify(r)));
    m.setJSON(hs.HEADLINE_KEY, headDoc);
    m.state.failKeyOp = ["GET", hs.HEADLINE_KEY];
    const r = await get("/api/reflections");
    m.state.failKeyOp = null;
    assert.strictEqual(r.body.ok, true); assert.strictEqual(r.body.headline.available, false); assert.strictEqual(r.body.headline.readFailed, true);
    assert.ok(/0件だったのではなく/.test(r.body.headline.reasonJa));
    const src = fs.readFileSync(path.join(S, "server.js"), "utf8");
    assert.ok(src.includes('cacheSet("reflections:public", body, (body.ok === false || (body.headline && body.headline.readFailed)) ? 60 * 1000 : 10 * 60 * 1000);'));
  });
  await t("C4 起動のあとに1回だけ作る: 集計が無ければ一覧から作る/この版の集計があれば何もしない/読めなかったら作らずに、あとでもう一度", async () => {
    resetServer();
    m.store.set("learn:ownpred:recent", recent300.map((r) => JSON.stringify(r)));
    V.headlineBoot.state = "idle";
    assert.strictEqual(await V.ensureHeadlineOnBoot(), true);
    const built = m.getJSON(hs.HEADLINE_KEY);
    assert.ok(built && built.builtBy === "boot" && built.toDate === TODAY, JSON.stringify(built).slice(0, 120));
    assert.deepStrictEqual(built.windows, JSON.parse(JSON.stringify(headDoc.windows)));
    assert.strictEqual(V.headlineBoot.result, "built");
    // 2回目(もう作った): 何も読まない
    m.calls.length = 0;
    assert.strictEqual(await V.ensureHeadlineOnBoot(), true); assert.strictEqual(m.calls.length, 0);
    // この版の集計がすでにある: 一覧を読まない
    V.headlineBoot.state = "idle"; m.calls.length = 0;
    assert.strictEqual(await V.ensureHeadlineOnBoot(), true); assert.strictEqual(V.headlineBoot.result, "already");
    assert.strictEqual(m.count("LRANGE"), 0); assert.strictEqual(m.count("SET", hs.HEADLINE_KEY), 0);
    // 読めなかった: 作らない(false を返して、あとでもう一度)
    m.store.delete(hs.HEADLINE_KEY); V.headlineBoot.state = "idle";
    m.state.failKeyOp = ["GET", hs.HEADLINE_KEY];
    assert.strictEqual(await V.ensureHeadlineOnBoot(), false); m.state.failKeyOp = null;
    assert.strictEqual(m.store.has(hs.HEADLINE_KEY), false);
    m.state.failKeyOp = ["LRANGE", "learn:ownpred:recent"];
    assert.strictEqual(await V.ensureHeadlineOnBoot(), false); m.state.failKeyOp = null;
    assert.strictEqual(m.store.has(hs.HEADLINE_KEY), false, "読めなかった一覧から集計を作っている");
    // 一覧を読んでいるあいだに毎日の学習が(今日の答え合わせを含む)新しい集計を保存した: 起動のあとの集計で上書きしない
    V.headlineBoot.state = "idle";
    const dailyDoc = { ...JSON.parse(JSON.stringify(headDoc)), builtBy: "daily" };
    m.state.onCall = (cmd) => { if (cmd[0] === "LRANGE" && cmd[1] === "learn:ownpred:recent" && !m.store.has(hs.HEADLINE_KEY)) m.setJSON(hs.HEADLINE_KEY, dailyDoc); };
    assert.strictEqual(await V.ensureHeadlineOnBoot(), true); m.state.onCall = null;
    assert.strictEqual(V.headlineBoot.result, "already");
    assert.strictEqual(m.getJSON(hs.HEADLINE_KEY).builtBy, "daily", "学習が保存した集計を、起動のあとの集計で上書きしている");
    // 保存の直前の確認で、いまの集計を読めなかった: 保存しない(false を返して、あとでもう一度)
    m.store.delete(hs.HEADLINE_KEY); V.headlineBoot.state = "idle";
    let headGets = 0;
    m.state.onCall = (cmd) => { if (cmd[0] === "GET" && cmd[1] === hs.HEADLINE_KEY && ++headGets === 2) m.state.failKeyOp = ["GET", hs.HEADLINE_KEY]; };
    assert.strictEqual(await V.ensureHeadlineOnBoot(), false); m.state.onCall = null; m.state.failKeyOp = null;
    assert.strictEqual(headGets, 2, "保存の直前に、いまの集計を確かめていない");
    assert.strictEqual(m.store.has(hs.HEADLINE_KEY), false, "確かめられないまま保存している");
    assert.ok(/保存の前の確認/.test(V.headlineBoot.error || ""), String(V.headlineBoot.error));
    // 起動の予約: テストが保存先を差し替えているあいだは動かない・失敗したら 2分・10分後
    const src = fs.readFileSync(path.join(S, "server.js"), "utf8");
    assert.ok(/const delays = \[20 \* 1000, 2 \* 60 \* 1000, 10 \* 60 \* 1000\];[\s\S]{0,300}if \(upstashHooksActive\) return;[\s\S]{0,200}ensureHeadlineOnBoot\(\)/.test(src));
    assert.ok(/server\.listen\(PORT, \(\) => \{\n  scheduleLearnedLeaguesBootLoad\(\);\n  scheduleHeadlineBootBuild\(\);/.test(src));
    V.headlineBoot.state = "done";
  });
  await t("C5 日次レポート: 成長ログの見出しの要約を headline で返す(?only=headline でも読める)", async () => {
    resetServer();
    const g = { date: TODAY, ranAt: new Date().toISOString(), runsToday: 1, headline: { saved: true, ...hs.briefOf(headDoc) } };
    m.setJSON("learn:growthlog:latest", g);
    const r = await get("/api/learning/daily-report?only=headline");
    assert.strictEqual(r.status, 200); assert.deepStrictEqual(r.body.parts.headline, g.headline);
  });
  await t("C6 会話の道具(的中率の実測): 画面の見出しと同じ数字(screenHeadline)を先頭に渡す。上限(6,000文字)に収まり、一覧を削っても消えない", async () => {
    resetServer();
    const accLib = require(learnPath("accuracyTracker.js"));
    const now = Date.now();
    const mk1 = (hit, learned, league) => ({ markets: { oneX2: { hit, brier: 0.5, logLoss: 0.9, confidence: 0.55, predicted: "home", actual: hit ? "home" : "away", probs: { homeWin: 0.5, draw: 0.25, awayWin: 0.25 } } }, official: true, learned, league });
    const leagues = Array.from({ length: 30 }, (_, i) => `とても名前の長い大会の名前その${i}(国内リーグ・1部)`);
    for (let d = 1; d <= 20; d++) {
      const scored = []; for (let i = 0; i < 30; i++) scored.push(mk1(i % 5 !== 0, true, leagues[i]));
      m.store.set(`learn:accuracy:${jstKey(now - d * DAY)}`, JSON.stringify(accLib.buildDailyAccuracy(scored)));
    }
    m.setJSON(hs.HEADLINE_KEY, headDoc);
    const discussTools = require(path.join(fs.existsSync(path.join(S, "discuss")) ? path.join(S, "discuss") : S, "tools.js"));
    const deps = V104.buildDiscussToolDeps("1.1.1.1");
    const r = await discussTools.executeTool("get_accuracy_summary", {}, deps);
    assert.strictEqual(r.ok, true, r.resultJson.slice(0, 200));
    assert.ok(r.resultJson.length <= discussTools.MAX_RESULT_CHARS, "上限を超えている: " + r.resultJson.length);
    const data = JSON.parse(r.resultJson).data;
    const sh = data.screenHeadline;
    const s = hs.summarizeHeadline(headDoc);
    assert.ok(sh, "画面の見出しの数字が無い: " + Object.keys(data).join(","));
    assert.strictEqual(Object.keys(data)[0], "screenHeadline", "先頭にない");
    assert.strictEqual(sh.scopeJa, "学習した大会の公式戦");
    // v106: 自信のある予想(ランク S・A・B)の数字も渡す(この記録にはランクの刻印が無いので 0件 = 見出しは全試合のまま)
    assert.deepStrictEqual(sh.last30Days, { fromDate: s.d30.fromDate, toDate: s.d30.toDate, coveredDays: 30, n: s.d30.learned.n, hits: s.d30.learned.hits, hitRatePct: s.d30.learned.hitRatePct, drawSharePct: s.d30.learned.drawSharePct, aiPredictedDraws: 0,
      confidentPicks: { ranks: ["S", "A", "B"], n: 0, hits: 0, hitRatePct: null } });
    assert.strictEqual(sh.headlineMain, "all");
    assert.strictEqual(sh.last7Days.n, s.d7.learned.n);
    const defs = discussTools.toolDefinitions(deps);
    assert.ok(/画面の見出しと同じ screenHeadline/.test(defs.find((d) => d.name === "get_accuracy_summary").description));
    // 集計が無いときは渡さない(ほかの数字は今までどおり)
    resetServer();
    const r2 = await discussTools.executeTool("get_accuracy_summary", {}, V104.buildDiscussToolDeps("1.1.1.1"));
    assert.ok(!("screenHeadline" in JSON.parse(r2.resultJson).data));
  });

  // ========================================================================
  console.log("■ D. 画面(index.html)");
  const html = fs.readFileSync(findUp("index.html"), "utf8");
  const strip = (h) => String(h).replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
  // 要素の境目に空白を入れて読む形(数字の並びの板・行の検査用)
  const stripSp = (h) => String(h).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  function makeEl(id) {
    const listeners = {}; const attrs = {}; const classes = new Set();
    const el = {
      id, innerHTML: "", textContent: "", value: "", style: {}, children: [], dataset: {}, hidden: false,
      addEventListener(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
      querySelectorAll() { return []; }, querySelector() { return null; }, closest() { return null; }, matches() { return false; },
      setAttribute(k, v) { attrs[k] = String(v); }, getAttribute(k) { return k in attrs ? attrs[k] : null; },
      appendChild() {}, remove() {}, focus() {}, click() {}, scrollIntoView() {},
      classList: { toggle() {}, add(c) { classes.add(c); }, remove(c) { classes.delete(c); }, contains(c) { return classes.has(c); } },
    };
    return el;
  }
  function loadApp(fetchStub) {
    const scripts = []; const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi; let mm;
    while ((mm = re.exec(html)) !== null) scripts.push(mm[1]);
    let code = scripts.reduce((a, b) => (b.length >= a.length ? b : a), "");
    code += `\nreturn { headlineView30, accWeekPanelHtml, accuracyHeadlineHtml, accuracySplitHtml, applyReflHeadlineToHeroLink, renderReflectionsCard,
      setRefl: (v, st) => { reflHeadlineForHero = v; reflHeadlineState = st; }, getRefl: () => reflHeadlineForHero };`;
    const els = new Map(); const getEl = (id) => { if (!els.has(id)) els.set(id, makeEl(id)); return els.get(id); };
    const document = { getElementById: getEl, documentElement: makeEl("html"), body: makeEl("body"), querySelectorAll() { return []; }, querySelector() { return makeEl("stub"); }, addEventListener() {}, createElement() { return makeEl("created"); } };
    const storage = { getItem: () => null, setItem() {}, removeItem() {} };
    const win = { navigator: { clipboard: { writeText: async () => {} } }, scrollTo() {}, location: { hash: "", origin: "http://x", pathname: "/" } };
    const fn = new Function("document", "window", "navigator", "fetch", "localStorage", "location", code);
    return { api: fn(document, win, win.navigator, fetchStub || (async () => { throw new Error("no network"); }), storage, win.location), getEl };
  }
  // 本番 12/12 の数字に近い形(30日: 941件中498件・引き分け 23.4% / 1週間: 298件中147件・引き分け 28.9%・AIの引き分け予想 1件)
  const HL = {
    available: true, v: 1, builtAt: "2026-12-12T04:10:00.000Z", builtBy: "daily", toDate: "2026-12-12", scope: "learned",
    d30: { days: 30, fromDate: "2026-11-13", toDate: "2026-12-12", coveredDays: 30, partial: false,
      learned: { n: 941, hits: 498, misses: 443, hitRatePct: 52.9, draws: 220, drawSharePct: 23.4, predDraws: 4 },
      official: { n: 1063, hits: 560, misses: 503, hitRatePct: 52.7, draws: 250, drawSharePct: 23.5, predDraws: 4 },
      unlearned: { n: 122, hits: 62, misses: 60, hitRatePct: 50.8, draws: 30, drawSharePct: 24.6, predDraws: 0 },
      unofficial: { n: 13, hits: 6, misses: 7, hitRatePct: 46.2, draws: 3, drawSharePct: 23.1, predDraws: 0 },
      all: { n: 1076, hits: 566, misses: 510, hitRatePct: 52.6, draws: 253, drawSharePct: 23.5, predDraws: 4 },
      scoreline: { n: 1050, hits: 98, hitRatePct: 9.3 }, topReasons: [{ labelJa: "直近フォームを重視しすぎた", count: 301 }, { labelJa: "市場オッズ(ブックメーカーの評価)を重視しすぎた", count: 250 }], misses: 510 },
    d7: { days: 7, fromDate: "2026-12-06", toDate: "2026-12-12", coveredDays: 7, partial: false,
      learned: { n: 298, hits: 147, misses: 151, hitRatePct: 49.3, draws: 86, drawSharePct: 28.9, predDraws: 1 },
      official: { n: 326, hits: 160, misses: 166, hitRatePct: 49.1, draws: 92, drawSharePct: 28.2, predDraws: 1 },
      unlearned: { n: 28, hits: 13, misses: 15, hitRatePct: 46.4, draws: 6, drawSharePct: 21.4, predDraws: 0 },
      unofficial: { n: 3, hits: 2, misses: 1, hitRatePct: 66.7, draws: 0, drawSharePct: 0, predDraws: 0 },
      all: { n: 329, hits: 162, misses: 167, hitRatePct: 49.2, draws: 92, drawSharePct: 28, predDraws: 1 },
      scoreline: { n: 320, hits: 27, hitRatePct: 8.4 }, topReasons: [], misses: 167 },
  };
  await t("D1 サーバーの集計を見出しの形にする: 使えないもの(無い・available でない・数字が無い・0件)は null = 今までの見出しのまま", () => {
    const { api } = loadApp();
    const v = api.headlineView30(HL);
    assert.strictEqual(v.mode, "d30"); assert.strictEqual(v.hitRatePct, 52.9); assert.strictEqual(v.n, 941); assert.strictEqual(v.days, 30); assert.strictEqual(v.drawSharePct, 23.4);
    // v106: 自信のある予想の数字が無い応答(古いサーバー・main が無い)は、2つ並べる形にしない(duo = false)= v103.1 の見出しのまま
    assert.deepStrictEqual(v.week, { n: 298, hits: 147, hitRatePct: 49.3, drawSharePct: 28.9, predDraws: 1, days: 7, partial: false, confident: null });
    assert.strictEqual(v.duo, false); assert.strictEqual(v.confident, null);
    for (const bad of [null, undefined, {}, { available: false }, { ...HL, scope: null }, { ...HL, d7: null }, { ...HL, d30: { ...HL.d30, learned: { n: 0, hits: 0, hitRatePct: null } } }, { ...HL, d30: { ...HL.d30, learned: { n: 5, hits: 2, hitRatePct: "" } } }]) {
      assert.strictEqual(api.headlineView30(bad), null, String(JSON.stringify(bad)).slice(0, 60));
    }
    assert.strictEqual(api.headlineView30({ ...HL, scope: "official" }).n, 1063, "公式戦全体が主役のとき");
  });
  await t("D2 ホームの見出し: 大きな数字は直近30日。期間・件数・範囲を1行で(「直近30日 ・ 941件中498件的中 ・ 学習した大会の公式戦」)", () => {
    const { api } = loadApp();
    api.setRefl(api.headlineView30(HL), "ok");
    assert.strictEqual(strip(api.accuracyHeadlineHtml()), "🎯 このAIの的中率(実測): 52.9%直近30日 ・ 941件中498件的中 ・ 学習した大会の公式戦");
    // 今までの形(集計が無いとき)は今までどおり
    api.setRefl({ hitRatePct: 49.4, hits: 133, n: 269, scope: "learned" }, "ok");
    assert.strictEqual(strip(api.accuracyHeadlineHtml()), "🎯 このAIの的中率(実測): 49.4%269件中133件的中 ・ 学習した大会の公式戦");
  });
  await t("D3 見出しの下: 的中/外れの棒(30日)と、板(見出し「直近1週間」の下に「的中率」「引き分けの割合」を横に並べる)+ AIが引き分けをほとんど予想しないことの1行", () => {
    const { api } = loadApp();
    api.setRefl(api.headlineView30(HL), "ok");
    const h = api.accuracySplitHtml();
    const s = strip(h);
    assert.ok(/的中498件外れ443件/.test(s.replace(/\s/g, "")), s);
    assert.ok(h.includes('<div class="acc-week"><div class="acc-week-h">直近1週間</div><div class="vz-kpi vz-2 vz-sm">'), "見出しつきの2つ並びの板になっていない");
    const sp = stripSp(h);
    assert.ok(sp.includes("直近1週間 的中率 49.3 % 298件中147件的中"), sp);
    assert.ok(sp.includes("引き分けの割合 28.9 % 直近30日は23.4%"), sp);
    assert.ok(s.endsWith("AIが引き分けを予想するのはまれです(直近1週間は298試合中1試合)。引き分けが多い週は、そのぶん的中率が下がります。"), s);
    // AIが引き分けをそれなりに予想している週: 事実だけを書く
    const many = { ...HL, d7: { ...HL.d7, learned: { ...HL.d7.learned, predDraws: 40 } } };
    api.setRefl(api.headlineView30(many), "ok");
    assert.ok(strip(api.accuracySplitHtml()).endsWith("直近1週間にAIが引き分けを予想したのは、298試合中40試合です。"));
    // 1週間に答え合わせが無い(代表戦の週など): 数字は出さず、理由を書く。説明の1行も出さない
    const none = { ...HL, d7: { ...HL.d7, learned: { n: 0, hits: 0, misses: 0, hitRatePct: null, draws: 0, drawSharePct: null, predDraws: 0 } } };
    api.setRefl(api.headlineView30(none), "ok");
    const s3 = stripSp(api.accuracySplitHtml());
    assert.ok(s3.includes("直近1週間 的中率 - 答え合わせした試合がありません") && s3.includes("引き分けの割合 - 直近30日は23.4%") && !s3.includes("まれです"), s3);
    // 今までの形のときは、板を出さない
    api.setRefl({ hitRatePct: 49.4, hits: 133, n: 269, scope: "learned" }, "ok");
    assert.ok(!api.accuracySplitHtml().includes("acc-week"));
  });
  await t("D4 記録の保存の上限で30日に届かないとき: 期間を実際の日数で書く(「直近24日」)。1週間も同じ", () => {
    const { api } = loadApp();
    const part = { ...HL, d30: { ...HL.d30, coveredDays: 24, partial: true, fromDate: "2026-11-19" }, d7: { ...HL.d7, coveredDays: 5, partial: true } };
    api.setRefl(api.headlineView30(part), "ok");
    assert.ok(strip(api.accuracyHeadlineHtml()).includes("直近24日 ・ 941件中498件的中"));
    const s = stripSp(api.accuracySplitHtml());
    assert.ok(s.includes("直近5日 的中率 49.3 %") && s.includes("引き分けの割合 28.9 % 直近24日は23.4%") && !s.includes("まれです"), s);
  });
  await t("D5 予想カードのリンク: 「🙈 実測の的中率 52.9%(直近30日・498/941件)— …」。今までの形は今までどおり", () => {
    const { api, getEl } = loadApp();
    api.setRefl(api.headlineView30(HL), "ok"); api.applyReflHeadlineToHeroLink();
    assert.strictEqual(getEl("predsToReflectionsLink").textContent, "🙈 実測の的中率 52.9%(直近30日・498/941件)— 外れも含む全試合の採点記録を見る");
    api.setRefl({ hitRatePct: 49.4, hits: 133, n: 269, scope: "learned" }, "ok"); api.applyReflHeadlineToHeroLink();
    assert.strictEqual(getEl("predsToReflectionsLink").textContent, "🙈 実測の的中率 49.4%(133/269件)— 外れも含む全試合の採点記録を見る");
  });
  // AIの反省の応答(直近300件の数字 + 30日の集計)
  const REFL = {
    ok: true, available: true, resolvedCount: 300, hitCount: 148, missCount: 152,
    streak: { official: { current: 1, best: 7, windowN: 297, noteJa: "連続的中は保存済みの直近297件の公式戦の実測です。" } },
    officialSummary: { n: 297, hits: 146, hitRatePct: 49.2, referenceN: 3, windowSize: 300, windowN: 300, windowNoteJa: "答え合わせ済みの直近300件(公式戦297件)の成績です。古い試合から順に入れ替わります(累計ではありません)。", noteJa: "公式戦のみの成績です。", scoreline: { n: 297, hits: 27, hitRatePct: 9.1, noteJa: "予想時に保存した「最も可能性の高いスコア」が実スコアと完全一致した割合です。" } },
    learnedSummary: { learned: { n: 269, hits: 133, hitRatePct: 49.4 }, unlearned: { n: 28, hits: 13, hitRatePct: 46.4 }, unofficial: { n: 3, hits: 2, hitRatePct: 66.7 }, learnedCount: 31, noteJa: "AIが過去試合を学習しているのは31大会です。" },
    items: [{ official: true, learnedCompetition: true, homeEn: "Lyon", awayEn: "Union St. Gilloise", league: "UEFA Europa League", leagueId: 3, kickoff: "2026-12-10T20:00:00+00:00", predictedJa: "Lyon勝利", actualJa: "引き分け", predictedScoreline: "1-0", actualScore: "2-2", reasons: [{ labelJa: "予想時にデータが足りなかった", detailJa: "" }] }],
    topReasons: [{ labelJa: "予想時にデータが足りなかった", count: 152 }, { labelJa: "直近フォームを重視しすぎた", count: 99 }],
    honestyJa: "理由は、答え合わせの時点で実測データから機械的に分類したものです。",
  };
  const fetchOf = (body) => async (url) => (String(url).includes("/reflections") ? { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) } : (() => { throw new Error("no network"); })());
  await t("D6 AIの反省(30日の集計あり): 見出し・期間・1週間の板・内訳・よく外す理由・件数を直近30日にそろえる。連続的中と外した試合の一覧は今までどおり", async () => {
    const { api, getEl } = loadApp(fetchOf({ ...REFL, headline: HL }));
    await api.renderReflectionsCard();
    const out = getEl("reflectionsBody").innerHTML, s = strip(out), sp = stripSp(out);
    assert.ok(s.includes("学習した大会の的中率(勝敗) ・ 直近30日 52.9% (498/941件) ・ほかに親善試合など参考扱いが13件"), s.slice(0, 300));
    assert.ok(sp.includes("直近1週間 的中率 49.3 % 298件中147件的中") && sp.includes("引き分けの割合 28.9 % 直近30日は23.4%"), "1週間の板が無い");
    assert.ok(s.includes("答え合わせをした日で数えた、直近30日の成績です(毎日の学習のあとに更新。累計ではありません)。 (11/13〜12/12)"), s.slice(0, 900));
    assert.ok(!s.includes("答え合わせ済みの直近300件"), "直近300件の注記が残っている");
    assert.ok(sp.includes("学習していない大会(参考) 50.8 % (62/122件)") && sp.includes("スコアまで的中(何対何) 9.3 % (98/1050件)") && sp.includes("連続的中の最長 7 連続 (保存範囲内)"), sp);
    assert.ok(s.includes("大会別の内訳(直近30日)") && sp.includes("学習した大会(31大会) 498/941 52.9%") && sp.includes("全大会混合(公式戦全体) 560/1063 52.7%"), sp);
    assert.ok(sp.includes("よく外す理由(直近30日の集計): 直近フォームを重視しすぎた 301件"), sp);
    assert.ok(s.includes("直近30日に答え合わせした1076件のうち、的中 566件・外れ 510件。外れた試合を新しい順に並べています。"), s);
    assert.ok(out.includes('<div class="vz-miss-list">') && s.includes("外した理由(実測データからの機械的な分類): 予想時にデータが足りなかった"), "外した試合の一覧が無い: " + s.slice(-400));
    assert.ok(!/NaN|undefined|null/.test(s), "おかしな文字が出ている");
    // ホームの見出しとリンクも同じ数字になる
    assert.strictEqual(api.getRefl().hitRatePct, 52.9);
    assert.ok(strip(getEl("aiAccuracyHeadline").innerHTML).includes("52.9%直近30日"));
    assert.ok(getEl("predsToReflectionsLink").textContent.includes("52.9%(直近30日・498/941件)"));
  });
  await t("D7 AIの反省(30日の集計が無い = 古いサーバー・作る前): 今までの直近300件の表示と1文字も変わらない", async () => {
    const a = loadApp(fetchOf(REFL));
    await a.api.renderReflectionsCard();
    const b = loadApp(fetchOf({ ...REFL, headline: { available: false, reasonJa: "直近30日の集計は、次の毎日の学習のあとに作られます。" } }));
    await b.api.renderReflectionsCard();
    const sa = strip(a.getEl("reflectionsBody").innerHTML);
    assert.strictEqual(b.getEl("reflectionsBody").innerHTML, a.getEl("reflectionsBody").innerHTML);
    assert.ok(sa.includes("学習した大会の的中率(勝敗) 49.4% (133/269件) ・ほかに親善試合など参考扱いが3件"), sa.slice(0, 200));
    assert.ok(sa.includes("答え合わせ済みの直近300件(公式戦297件)の成績です。") && sa.includes("よく外す理由(同じ期間の集計): ") && sa.includes("検証済み 300件のうち、的中 148件・外れ 152件。"), sa);
    assert.ok(!sa.includes("直近1週間") && !sa.includes("直近30日"), sa);
    assert.strictEqual(a.api.getRefl().hitRatePct, 49.4);
  });
  await t("D8 画面の作り: 板の CSS(濃い帯の上で読める色のトークン)・見出しの宣言の順番・本体のスクリプトに構文の誤りが無い", () => {
    assert.ok(html.includes(".acc-week { margin-top: 14px; padding: 12px 6px 10px; border-radius: 14px; background: var(--surface-2); box-shadow: inset 0 0 0 1px var(--hair); }"));
    assert.ok(html.includes(".acc-week-h { margin: 0 6px 7px 2px; font-size: 12px; font-weight: 700; line-height: 1.4; color: var(--text-primary); letter-spacing: 0.02em; }"), "板の見出しの CSS が無い");
    // 見出しの下の行(「直近30日 ・ 296件中134件的中 ・ 学習した大会の公式戦」)は、言葉の途中ではなく区切りの「・」で折り返す(収まらない長い言葉だけは折り返す)
    assert.ok(html.includes(".acc-headline .acc-note { word-break: keep-all; overflow-wrap: anywhere; }"), "見出しの下の行の折り返しの CSS が無い");
    // 幅の狭い画面(359px 以下)では大きな数字を少し小さくする(右のボタンと並ぶため「48.7」と「%」が2行に分かれていた)。360px 以上は変えない
    assert.ok(html.includes("@media (max-width: 359px) { .acc-headline .acc-fig { font-size: 46px; } }"), "狭い画面の大きな数字の CSS が無い");
    assert.ok(html.includes(".acc-headline .acc-fig { display: block; font-size: 56px; font-weight: 800; line-height: 1.04; letter-spacing: -0.035em; margin-top: 3px; }"), "ふつうの幅の大きな数字の CSS が変わった");
    assert.ok(/let reflHeadlineForHero = null;\nlet reflHeadlineState = "loading";[^\n]*\nasync function renderAiAccuracyWidget\(\)/.test(html));
    assert.ok(html.indexOf("function headlineView30(") > 0 && html.indexOf("function accWeekPanelHtml(") > 0);
    // 画面を変えたので、サービスワーカーの版を進めている(端末に残っている古い画面を入れ替える)
    const sw = fs.readFileSync(findUp("sw.js"), "utf8");
    const mv = /CACHE_NAME = "soccer-ai-shell-v(\d+)"/.exec(sw);
    assert.ok(mv && Number(mv[1]) >= 1049, "サービスワーカーの版: " + (mv && mv[1]));
  });

  console.log("■ E. 新しい文が3言語で日本語を残さずに訳せる(画面に組み込みの辞書・言語パック)");
  const scriptsOf = (h) => { const re = /<script(?![^>]*\bsrc=)([^>]*)>([\s\S]*?)<\/script>/g; const out = []; let mm; while ((mm = re.exec(h))) { if (/application\/(ld\+)?json/.test(mm[1])) continue; out.push(mm[2]); } return out; };
  const SCRIPTS = scriptsOf(html);
  const ENGINE_SRC = SCRIPTS.find((c) => c.includes("var X = {};") && c.includes("function add(map)"));
  const PACKS = {}; for (const l of ["en", "zh", "es"]) PACKS[l] = JSON.parse(fs.readFileSync(findUp("i18n." + l + ".json"), "utf8"));
  const loadEngine = (lang) => {
    const sandbox = {
      document: { readyState: "loading", addEventListener() {}, getElementById() { return null; }, querySelectorAll() { return []; }, querySelector() { return null; }, createElement() { return { setAttribute() {}, appendChild() {}, style: {} }; }, documentElement: { setAttribute() {}, lang: "ja" }, head: { appendChild() {} }, body: null },
      localStorage: { getItem: (k) => (k === "appLang" ? lang : null), setItem() {}, removeItem() {} },
      location: { reload() {}, href: "http://localhost/" }, navigator: { language: "en" },
      console, setTimeout, clearTimeout, fetch: () => Promise.reject(new Error("no fetch")), TextDecoder, Uint8Array, Set, Map,
    };
    sandbox.window = sandbox; sandbox.self = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(ENGINE_SRC, sandbox, { filename: "i18n-engine.js" });
    sandbox.__i18nApplyPack(PACKS[lang]); sandbox.__i18nMemo(true);
    return sandbox;
  };
  const ENG = { en: loadEngine("en"), zh: loadEngine("zh"), es: loadEngine("es") };
  const JA_ANY = /[ぁ-んァ-ヶ一-龥々〆]/, KANA = /[ぁ-んァ-ヶ]/;
  const assertTranslated = (ja, numbers) => {
    for (const lang of ["en", "zh", "es"]) {
      const out = ENG[lang].t(ja);
      assert.ok(ENG[lang].__i18nFound(ja), `${lang}: 訳が無い: ${out} ← ${ja}`);
      assert.ok(!(lang === "zh" ? KANA : JA_ANY).test(out), `${lang}: 日本語が残っている: ${out} ← ${ja}`);
      assert.ok(!ENG[lang].__i18nHalf(ja), `${lang}: 半端な訳: ${out}`);
      for (const n of numbers || []) assert.ok(String(out).includes(String(n)), `${lang}: 「${n}」が訳に無い: ${out}`);
      if (lang === "zh") assert.strictEqual(String(ENG.zh.t(out)).trim(), String(out).trim(), "中国語: もう一度訳すと変わる: " + out);
    }
  };
  await t("E1 見出し・板・リンクの文", () => {
    for (const [ja, nums] of [["直近30日", [30]], ["直近24日", [24]], ["直近1週間", []], ["的中率", []], ["引き分けの割合", []], ["直近30日は23.4%", [30, "23.4"]],
      ["941件中498件的中", [941, 498]], ["答え合わせした試合がありません", []],
      ["AIが引き分けを予想するのはまれです(直近1週間は298試合中1試合)。引き分けが多い週は、そのぶん的中率が下がります。", [298, 1]],
      ["直近1週間にAIが引き分けを予想したのは、298試合中40試合です。", [298, 40]],
      ["🙈 実測の的中率 52.9%(直近30日・498/941件)— 外れも含む全試合の採点記録を見る", ["52.9", 30, 498, 941]]]) assertTranslated(ja, nums);
  });
  await t("E2 AIの反省の文(期間の注記・よく外す理由・件数・保存の上限の断り)", () => {
    for (const [ja, nums] of [["答え合わせをした日で数えた、直近30日の成績です(毎日の学習のあとに更新。累計ではありません)。", [30]],
      ["記録の保存の上限のため、30日に届いていません。", [30]], ["よく外す理由(直近30日の集計):", [30]],
      ["直近30日に答え合わせした1076件のうち、的中 566件・外れ 510件。外れた試合を新しい順に並べています。", [1076, 566, 510]]]) assertTranslated(ja, nums);
  });
  await t("E3 サーバーが返す理由の文(作れなかった・読めなかった・まだ無い)と、会話の道具への注記", () => {
    for (const ja of ["直近30日の集計を読み出せませんでした(0件だったのではなく、測れていません)。", "直近30日の集計は、次の毎日の学習のあとに作られます。",
      "答え合わせの記録を読み出せなかったため、見出しの集計を見送りました(前回の集計のまま)。", "見出しの集計を作れませんでした(前回の集計のまま)。",
      "headline_save_failed:見出しの集計(直近30日)を保存できませんでした(前回の集計のまま)", "答え合わせ済みの記録がまだ無いため、見出しの集計は作りませんでした。", "見出しの集計を保存できませんでした。",
      "保存の前の確認で、いまの集計を読み出せませんでした(STORE_DOWN_TEST)。", "作っているあいだに毎日の学習が新しい集計を保存していたため、上書きしませんでした。"]) assertTranslated(ja);
  });

  srv.server.close();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
