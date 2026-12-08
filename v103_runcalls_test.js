"use strict";
/**
 * v103(2026年12月)・同梱: 毎日の学習の「呼び出しの記録」の検証
 * ----------------------------------------------------------------------------
 * 本番実測(12/2): 予定の実行(GitHub Actions)で学習が始まらず、前回の開始から26時間たってから自己修復が動かした。
 * サーバーは「始まらなかった呼び出し」をどこにも残していなかったため、GitHub 側が呼ばなかったのか、呼ばれたのにサーバーが
 * 断ったのかを、あとから区別できなかった。入口が呼ばれるたびに「時刻・入口・結果」を1行だけ残して、日次レポートで読めるようにした。
 * ここで確かめること:
 *   A. 入口(/api/learning/run-daily)の結果ごとに1行残る(開始・完走済み・実行中・保存先を確認できない)。学習の動きは今までと変わらない
 *   B. 自己修復・自動点検からの起動し直しでも残る
 *   C. 鍵が合わない呼び出し・回数の上限で断った呼び出しは、数だけ数えて保存先には書かない
 *   D. 保存: 新しい順・30件まで・保存先のコマンドは1回あたり2つ。書けなかった回は数える(学習は止めない)
 *   E. 読み出し: 日次レポートの runCalls(?only=runCalls でも読める)。読めなかったときは、このサーバーが受けた分だけを返す(その旨を添える)
 * 実行: node v103_runcalls_test.js
 */
const assert = require("assert");
const http = require("http");
const path = require("path");
const fs = require("fs");
const S0 = process.env.SERVER_DIR || __dirname;

let pass = 0, fail = 0;
const t = async (name, fn) => { try { await fn(); pass++; console.log("  ✓ " + name); } catch (e) { fail++; console.log("  ✗ " + name + " — " + (e && e.stack ? e.stack.split("\n").slice(0, 4).join(" | ") : e)); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function mockStore() {
  const store = new Map(); const calls = []; const m = { mode: "ok", failOps: null };
  async function upstashCmd(cmd) {
    const [op, ...a] = cmd; calls.push(cmd.slice());
    if (m.mode === "down" || (m.failOps && m.failOps.includes(op))) { const e = new Error("リクエストがタイムアウトしました(15000ms・接続先: 保存先(データベース))"); e.code = "TIMEOUT"; throw e; }
    if (op === "GET") return store.has(a[0]) ? store.get(a[0]) : null;
    if (op === "MGET") return a.map((k) => (store.has(k) ? store.get(k) : null));
    if (op === "SET") { if (a[2] === "NX" && store.has(a[0])) return null; store.set(a[0], a[1]); return "OK"; }
    if (op === "DEL") { let n = 0; for (const k of a) if (store.delete(k)) n++; return n; }
    if (op === "INCR") { const v = (parseInt(store.get(a[0]), 10) || 0) + 1; store.set(a[0], String(v)); return v; }
    if (op === "INCRBY") { const v = (parseInt(store.get(a[0]), 10) || 0) + (parseInt(a[1], 10) || 0); store.set(a[0], String(v)); return v; }
    if (op === "HGETALL") { const h = store.get(a[0]); return h ? Object.entries(h).flat() : []; }
    if (op === "HSET") { const h = store.get(a[0]) || {}; for (let i = 1; i + 1 < a.length; i += 2) h[a[i]] = a[i + 1]; store.set(a[0], h); return 1; }
    if (op === "HLEN") { const h = store.get(a[0]); return h ? Object.keys(h).length : 0; }
    if (op === "LRANGE") { const l = store.get(a[0]) || []; let s = parseInt(a[1], 10), e = parseInt(a[2], 10); if (s < 0) s = Math.max(0, l.length + s); if (e < 0) e = l.length + e; return l.slice(s, e + 1); }
    if (op === "LLEN") { const l = store.get(a[0]) || []; return l.length; }
    if (op === "RPUSH") { const l = store.get(a[0]) || []; l.push(a[1]); store.set(a[0], l); return l.length; }
    if (op === "LPUSH") { const l = store.get(a[0]) || []; l.unshift(a[1]); store.set(a[0], l); return l.length; }
    if (op === "LREM") { const l = store.get(a[0]) || []; store.set(a[0], l.filter((v) => v !== a[2])); return 1; }
    if (op === "LTRIM") { const l = store.get(a[0]) || []; let s = parseInt(a[1], 10), e = parseInt(a[2], 10); if (s < 0) s = Math.max(0, l.length + s); if (e < 0) e = l.length + e; store.set(a[0], l.slice(s, e + 1)); return "OK"; }
    if (op === "EXPIRE" || op === "PEXPIRE") return 1;
    if (op === "EXISTS") return a.filter((k) => store.has(k)).length;
    return null;
  }
  const upstashGetJSON = async (k) => { try { const r = await upstashCmd(["GET", k]); return r === null ? null : JSON.parse(r); } catch (e) { return null; } };
  const upstashSetJSON = async (k, v) => { try { await upstashCmd(["SET", k, JSON.stringify(v)]); return true; } catch (e) { return false; } };
  const cmdsOn = (key) => calls.filter((c) => c[1] === key).map((c) => c[0]);
  return { store, calls, m, cmdsOn, upstashCmd, upstashGetJSON, upstashSetJSON };
}

(async () => {
  console.log("v103 毎日の学習の「呼び出しの記録」テスト");
  process.env.PORT = "0"; // 空いている番号を選ばせる(ほかの検査・手元のサーバーとぶつからない)
  process.env.UPSTASH_REDIS_REST_URL = "http://127.0.0.1:1";
  process.env.UPSTASH_REDIS_REST_TOKEN = "test";
  process.env.API_FOOTBALL_KEY = "";
  process.env.ANTHROPIC_API_KEY = "";
  process.env.LINEUP_WATCH = "0";
  process.env.LEARN_SWEEP_CHECK_INTERVAL_MS = "0";
  process.env.STORE_QUOTA_STICKY_MS = "0";
  process.env.SELF_HEAL_DAILY_LEARNING = "1";
  delete process.env.AUTO_COLLECT_SECRET;
  const srv = require(path.join(S0, "server.js"));
  const ST = srv.__storeForTest, V = srv.__v103ForTest, V99 = srv.__v99ForTest;
  const m = mockStore();
  const now = Date.now();
  const jst = (ms) => new Date(ms + 9 * 3600000).toISOString().slice(0, 10);
  const jstToday = jst(now), jstYesterday = jst(now - 86400000);
  // 「今日のうちの、できれば N ミリ秒前」の時刻。日本時間の 0時〜1時に走らせると、「1時間前」は前の日になる(= 今日完走した記録として置いても、サーバーは正しく「今日ではない」と判定する)。
  //   テストが時刻で落ちないよう、今日の 0時より前には戻らない時刻を使う
  const jstDayStartMs = Date.parse(`${jstToday}T00:00:00+09:00`);
  const todayAgo = (ms) => new Date(Math.min(now, Math.max(now - ms, jstDayStartMs))).toISOString();
  const learnSpy = { calls: 0 };
  srv.__setTestHooks({
    upstashCmd: m.upstashCmd, upstashGetJSON: m.upstashGetJSON, upstashSetJSON: m.upstashSetJSON,
    runDailyLearning: async () => { learnSpy.calls++; return { ok: true, date: jstToday }; },
    callApiFootball: async () => ({ response: [] }),
  });
  await sleep(300);
  const PORT = srv.server.address().port;
  const req = (method, p) => new Promise((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port: PORT, path: p, method }, (res) => { let d = ""; res.on("data", (c) => d += c); res.on("end", () => { let j = null; try { j = JSON.parse(d); } catch (e) { j = { raw: d }; } resolve({ status: res.statusCode, body: j }); }); });
    r.on("error", reject); r.end();
  });
  const waitIdle = async () => { for (let i = 0; i < 100 && ST.isLearningRunning(); i++) await sleep(50); };
  const reset = () => { m.store.clear(); m.calls.length = 0; m.m.mode = "ok"; m.m.failOps = null; ST.resetForTest(); learnSpy.calls = 0; };
  /** きのう完走した状態(25時間前に開始)。きょうの分はまだ = 入口は学習を始める。26時間たっていない = 自己修復は動かない(このテストでは、どの入口が始めたかを1つに決めたい) */
  const seedYesterday = () => m.store.set("learn:growthlog:latest", JSON.stringify({ date: jstYesterday, ranAt: new Date(Date.now() - 25 * 3600000).toISOString(), runsToday: 1 }));
  const saved = () => (m.store.get(V.RUN_CALLS_KEY) || []).map((x) => JSON.parse(x));
  const settle = () => sleep(60); // 記録は待たずに書くので、少しだけ待ってから保存先を見る

  console.log("■ A. 入口(/api/learning/run-daily)");
  await t("A1 学習を始めた呼び出し: started が1行残る(時刻・日本時間の日付・入口つき)。学習は今までどおり1回だけ走る", async () => {
    reset();
    seedYesterday();
    const r = await req("POST", "/api/learning/run-daily");
    assert.strictEqual(r.status, 200); assert.strictEqual(r.body.started, true, JSON.stringify(r.body));
    await waitIdle(); await settle();
    assert.strictEqual(learnSpy.calls, 1);
    const rows = saved();
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.deepStrictEqual(Object.keys(rows[0]).sort(), ["at", "date", "outcome", "via"]);
    assert.strictEqual(rows[0].via, "endpoint"); assert.strictEqual(rows[0].outcome, "started"); assert.strictEqual(rows[0].date, jstToday);
    assert.ok(Math.abs(Date.parse(rows[0].at) - Date.now()) < 20000, rows[0].at);
    assert.deepStrictEqual(V.runCallsRecent[0], rows[0], "このサーバーの中の控えと、保存した行が違う");
    assert.deepStrictEqual(m.cmdsOn(V.RUN_CALLS_KEY), ["LPUSH", "LTRIM"], "保存先のコマンドは1回あたり2つ");
  });
  await t("A2 完走済みの日の呼び出し(保険の予約): already_completed が残る。学習は始めない", async () => {
    reset();
    const doneAt = todayAgo(3600000);
    m.store.set("learn:growthlog:latest", JSON.stringify({ date: jstToday, ranAt: doneAt, runsToday: 1 }));
    const r = await req("POST", "/api/learning/run-daily");
    assert.strictEqual(r.body.alreadyCompleted, true, JSON.stringify(r.body));
    await settle();
    assert.strictEqual(learnSpy.calls, 0);
    const rows = saved();
    assert.strictEqual(rows.length, 1); assert.strictEqual(rows[0].outcome, "already_completed"); assert.strictEqual(rows[0].completedAt, doneAt);
    assert.ok(!m.store.has(`learn:runlock:${jstToday}`), "完走済みの日に実行ロックを取っている");
  });
  await t("A3 直後の再送(実行ロックがある間): already_running が残る(どの仕組みで止めたかつき)。学習は2回走らない", async () => {
    reset();
    seedYesterday();
    await req("POST", "/api/learning/run-daily"); await waitIdle();
    const r2 = await req("POST", "/api/learning/run-daily");
    assert.strictEqual(r2.body.reason, "RUN_LOCK_HELD", JSON.stringify(r2.body));
    await settle();
    assert.strictEqual(learnSpy.calls, 1);
    const rows = saved();
    assert.deepStrictEqual(rows.map((x) => x.outcome), ["already_running", "started"], "新しい順に並んでいない");
    assert.strictEqual(rows[0].by, "run_lock");
  });
  await t("A4 意図的な再実行(?force=1)・完了を待つ呼び出し(?sync=1): started に印が付く", async () => {
    reset();
    m.store.set("learn:growthlog:latest", JSON.stringify({ date: jstToday, ranAt: todayAgo(3600000), runsToday: 1 }));
    const r = await req("POST", "/api/learning/run-daily?force=1");
    assert.strictEqual(r.body.started, true, JSON.stringify(r.body));
    await waitIdle(); await settle();
    assert.deepStrictEqual([saved()[0].outcome, saved()[0].force], ["started", true]);
    reset(); seedYesterday();
    const rs = await req("POST", "/api/learning/run-daily?sync=1");
    assert.strictEqual(rs.status, 200, JSON.stringify(rs.body).slice(0, 200));
    await waitIdle(); await settle();
    assert.deepStrictEqual([saved()[0].outcome, saved()[0].sync, "force" in saved()[0]], ["started", true, false]);
  });
  await t("A5 保存先を確認できないときの呼び出し: 学習は始めず(503)、store_unavailable はこのサーバーの中にだけ残す(保存先には書こうとしない)", async () => {
    reset();
    m.m.mode = "down";
    const r = await req("POST", "/api/learning/run-daily");
    m.m.mode = "ok";
    assert.strictEqual(r.status, 503, JSON.stringify(r.body).slice(0, 200)); assert.strictEqual(r.body.reason, "STORE_UNAVAILABLE");
    await settle();
    assert.strictEqual(learnSpy.calls, 0);
    assert.strictEqual(V.runCallsRecent.length, 1); assert.strictEqual(V.runCallsRecent[0].outcome, "store_unavailable");
    assert.strictEqual(m.calls.filter((c) => c[1] === V.RUN_CALLS_KEY).length, 0, "保存先を確認できないのに、記録を書こうとしている");
    ST.resetForTest();
  });

  console.log("■ B. 自己修復・自動点検からの起動し直し");
  await t("B1 自己修復(最後の完走から26時間以上): started が self-heal として残る(理由つき)", async () => {
    reset();
    m.store.set("learn:growthlog:latest", JSON.stringify({ date: jstYesterday, ranAt: new Date(now - 27 * 3600000).toISOString(), runsToday: 1 }));
    await ST.maybeSelfHealDailyLearning();
    await waitIdle(); await settle();
    assert.strictEqual(learnSpy.calls, 1, "自己修復が学習を始めていない(この検査の前提)");
    const rows = saved();
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.deepStrictEqual([rows[0].via, rows[0].outcome, rows[0].reason], ["self-heal", "started", "stale"]);
  });
  await t("B2 自動点検からの起動し直し: started が auto-qa-repair として残る。起動できなかったとき(実行中)は残さない", async () => {
    reset(); seedYesterday();
    const r = await V99.triggerDailyLearningForRepair();
    assert.strictEqual(r.started, true, JSON.stringify(r));
    await waitIdle(); await settle();
    assert.deepStrictEqual([saved()[0].via, saved()[0].outcome], ["auto-qa-repair", "started"]);
    // 実行ロックが残っている間の2回め: 起動しない → 行は増えない
    const r2 = await V99.triggerDailyLearningForRepair();
    assert.strictEqual(r2.started, false); await settle();
    assert.strictEqual(saved().length, 1);
  });

  console.log("■ C. 断った呼び出し(保存先には書かない)");
  await t("C1 鍵が合わない呼び出し: 403。数と最後の時刻だけ数える(行は残さない・保存先に触れない)", async () => {
    reset(); seedYesterday();
    process.env.AUTO_COLLECT_SECRET = "SECRETKEY-FOR-TEST-ONLY";
    try {
      for (let i = 0; i < 3; i++) { const r = await req("POST", "/api/learning/run-daily?key=wrong"); assert.strictEqual(r.status, 403); }
      const r0 = await req("POST", "/api/learning/run-daily");
      assert.strictEqual(r0.status, 403);
      await settle();
      assert.strictEqual(V.runCallsStats.unauthorized, 4); assert.ok(V.runCallsStats.lastUnauthorizedAt);
      assert.strictEqual(V.runCallsRecent.length, 0, "鍵が合わない呼び出しを行として残している(連打で一覧が流れる)");
      assert.strictEqual(m.calls.filter((c) => c[1] === V.RUN_CALLS_KEY || /^learn:runlock:/.test(String(c[1]))).length, 0, "鍵が合わない呼び出しで、記録や実行ロックに触れている");
      assert.strictEqual(learnSpy.calls, 0);
      // 正しい鍵なら今までどおり始まり、行が残る(鍵そのものは残さない)
      const ok = await req("POST", "/api/learning/run-daily?key=SECRETKEY-FOR-TEST-ONLY");
      assert.strictEqual(ok.body.started, true, JSON.stringify(ok.body));
      await waitIdle(); await settle();
      assert.strictEqual(saved().length, 1);
      assert.ok(!/SECRETKEY/.test(JSON.stringify(saved())) && !/SECRETKEY/.test(JSON.stringify(V.runCallsRecent)), "記録に鍵が入っている");
    } finally { delete process.env.AUTO_COLLECT_SECRET; }
  });
  await t("C2 鍵を設定していない環境での ?force=1 の回数の上限: 断った分は数だけ数える", async () => {
    reset(); seedYesterday();
    let limited = 0, started = 0; const seen = [];
    for (let i = 0; i < 6; i++) {
      const r = await req("POST", "/api/learning/run-daily?force=1");
      seen.push(r.status + ":" + (r.body && (r.body.error || (r.body.started ? "started" : r.body.reason || "other"))));
      if (r.status === 429 && r.body && r.body.error === "force run limit reached") limited++; else if (r.body && r.body.started) started++;
      await waitIdle();
    }
    await settle();
    assert.ok(limited >= 1 && started >= 1, `前提: 上限で断られる回がある(${seen.join(" / ")})`);
    assert.strictEqual(limited + started, 6, "想定していない応答がある: " + seen.join(" / "));
    assert.strictEqual(V.runCallsStats.forceLimited, limited);
    assert.strictEqual(saved().filter((x) => x.outcome === "started").length, started);
  });

  console.log("■ D. 保存");
  await t("D1 新しい順・30件まで(古いものから落とす)。このサーバーの中の控えも30件まで", async () => {
    reset();
    for (let i = 0; i < 37; i++) V.noteRunDailyCall("endpoint", "already_completed", { seq: i });
    await sleep(150);
    const rows = saved();
    assert.strictEqual(rows.length, V.RUN_CALLS_KEEP); assert.strictEqual(V.RUN_CALLS_KEEP, 30);
    assert.strictEqual(rows[0].seq, 36); assert.strictEqual(rows[29].seq, 7);
    assert.strictEqual(V.runCallsRecent.length, 30); assert.strictEqual(V.runCallsRecent[0].seq, 36);
    assert.strictEqual(V.runCallsStats.noted, 37);
  });
  await t("D2 書けなかった回: 例外を外へ出さず、数と理由を残す(学習の開始は止めない)", async () => {
    reset(); seedYesterday();
    m.m.failOps = ["LPUSH"];
    const r = await req("POST", "/api/learning/run-daily");
    assert.strictEqual(r.body.started, true, JSON.stringify(r.body));
    await waitIdle(); await settle();
    m.m.failOps = null;
    assert.strictEqual(learnSpy.calls, 1, "記録を書けなかっただけで、学習が始まらなかった");
    assert.strictEqual(V.runCallsStats.persistFailed, 1); assert.ok(/タイムアウト/.test(V.runCallsStats.lastPersistError), V.runCallsStats.lastPersistError);
    assert.strictEqual(V.runCallsRecent.length, 1, "書けなかった回も、このサーバーの中には残す");
    assert.strictEqual(saved().length, 0);
  });

  console.log("■ E. 読み出し(日次レポート)");
  await t("E1 readRunDailyCalls: 保存先から新しい順に読む。壊れた行は数えて飛ばす。説明の文が付く", async () => {
    reset();
    V.noteRunDailyCall("endpoint", "started", null); V.noteRunDailyCall("endpoint", "already_completed", null);
    await sleep(100);
    m.store.get(V.RUN_CALLS_KEY).push("{こわれた行");
    const out = await V.readRunDailyCalls();
    assert.strictEqual(out.available, true); assert.strictEqual(out.source, "store");
    assert.deepStrictEqual(out.items.map((x) => x.outcome), ["already_completed", "started"]); assert.strictEqual(out.brokenItems, 1);
    assert.ok(/予定の時刻のあとに行が無い日は、呼び出しがサーバーに届いていません。$/.test(out.noteJa), out.noteJa);
    assert.strictEqual(out.sinceBoot.noted, 2);
    for (const k of ["started", "already_completed", "already_running", "store_unavailable", "endpoint", "self-heal", "auto-qa-repair"]) assert.ok(out.noteJa.includes(k), "説明に " + k + " が無い");
  });
  await t("E2 保存先を読めなかったとき: このサーバーが受けた分だけを返し、その旨を書く(「記録が無い」とは言わない)", async () => {
    reset();
    V.noteRunDailyCall("self-heal", "started", { reason: "stale" });
    await sleep(60);
    m.m.failOps = ["LRANGE"];
    const out = await V.readRunDailyCalls();
    m.m.failOps = null;
    assert.strictEqual(out.available, false); assert.strictEqual(out.readFailed, true); assert.strictEqual(out.source, "process");
    assert.strictEqual(out.items.length, 1); assert.strictEqual(out.items[0].via, "self-heal");
    assert.ok(/記録が無いという意味ではありません/.test(out.reasonJa));
  });
  await t("E3 日次レポート: runCalls の欄に出る。?only=runCalls でその欄だけ読める", async () => {
    reset();
    m.store.set("learn:growthlog:latest", JSON.stringify({ date: jstToday, ranAt: todayAgo(3600000), runsToday: 1 }));
    await req("POST", "/api/learning/run-daily"); await settle();
    const full = await req("GET", "/api/learning/daily-report");
    assert.strictEqual(full.status, 200);
    assert.ok(full.body.runCalls && full.body.runCalls.available === true, JSON.stringify(full.body.runCalls).slice(0, 300));
    assert.strictEqual(full.body.runCalls.items[0].outcome, "already_completed");
    const only = await req("GET", "/api/learning/daily-report?only=runCalls");
    assert.deepStrictEqual(Object.keys(only.body.parts), ["runCalls"]);
    assert.deepStrictEqual(only.body.parts.runCalls.items, full.body.runCalls.items);
    assert.strictEqual(m.calls.filter((c) => c[0] === "LRANGE" && c[1] === V.RUN_CALLS_KEY).length, 1, "読み出しは LRANGE 1回(2回めの応答は控えから)");
  });
  await t("E4 書き方の決まり: 記録を書く所は学習の開始を待たせない(await しない)。鍵が合わない呼び出しは行にしない", () => {
    const src = fs.readFileSync(path.join(S0, "server.js"), "utf8");
    const i0 = src.indexOf("function noteRunDailyCall("), i1 = src.indexOf("async function readRunDailyCalls()", i0);
    const body = src.slice(i0, i1);
    assert.ok(i0 > 0 && i1 > i0); assert.ok(!/\bawait\b/.test(body), "記録を書く関数が await している");
    assert.ok(/if \(persist === false \|\| !UPSTASH_ENABLED\) return entry;/.test(body));
    // 定義 1 + 呼ぶ所 8(自己修復・起動し直し・完走済み・保存先を確認できない・実行ロック・実行中・完了を待つ開始・開始)
    assert.strictEqual((src.match(/noteRunDailyCall\(/g) || []).length, 9, "入口の数が変わった。テストも見直すこと");
    assert.ok(/runCallsStats\.unauthorized\+\+;/.test(src) && !/noteRunDailyCall\("endpoint", "unauthorized"/.test(src));
  });

  console.log("■ F. 同梱(★6): 毎日の学習が終わったら、直前版の関門とモデルの控えを捨てる");
  await t("F1 学習の前に読んであった関門(開いている)の控えは、学習が終わると捨てられる(閉じた直後に、古い控えで更新しないため)", async () => {
    reset(); seedYesterday();
    V.preKickPromotionCache.at = Date.now(); V.preKickPromotionCache.gate = { v: 1, on: true }; V.preKickPromotionCache.models = { calibrationModel: null };
    const r = await req("POST", "/api/learning/run-daily");
    assert.strictEqual(r.body.started, true, JSON.stringify(r.body));
    await waitIdle(); await settle();
    assert.strictEqual(learnSpy.calls, 1);
    assert.deepStrictEqual({ at: V.preKickPromotionCache.at, gate: V.preKickPromotionCache.gate, models: V.preKickPromotionCache.models }, { at: 0, gate: null, models: null });
  });

  console.log(`\n=== 結果: ${pass}件成功 / ${fail}件失敗 ===`);
  try { srv.server.close(); } catch (e) { console.log("(サーバーの後片づけに失敗: " + (e && e.message) + ")"); }
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error("FATAL", e); process.exit(1); });
