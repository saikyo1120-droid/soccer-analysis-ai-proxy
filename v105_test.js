"use strict";
/**
 * v105(2026年12月15日〜・利用者の決定 11/12「E〜I は v103 の実装後に」・11/14「L と N は v105 と一緒に」)の検証
 * ----------------------------------------------------------------------------
 *   G 自前Elo(learning/ownElo.js)・F 試合の事情(learning/contextFeatures.js)・E 先発11人の評価点・L 予想スタメン(learning/predictedLineup.js)・
 *   N 得点者の予想と試合の流れ(learning/scorerModel.js)・同梱: A(自社の記録)と B(過去試合)の綱引きの直し
 * ここで確かめること:
 *   A. 自前Elo: 未来を見ない(試合前の値はその試合の結果で変わらない)・パラメータは前の4割だけで選ぶ・表の引き方(少ない/古い = null)
 *   B. 試合の事情: 休養日数・欧州カップ戦・終盤の争い・ダービー・前半の割合。学習の材料(過去試合)と本番の予想で同じ値になる
 *   C. 予想のモデル: 新しい重みは既定 0 = 予想は1ビットも変わらない・特徴量の作り方・名前
 *   D. 過去試合の行(版5)・保存と読み出し・毎晩の作り直しで3つの表(learn:ownelo・learn:ctxmeta・learn:ctxfeat:recent)を保存・B の確認の記録に補う
 *   E. 綱引きの直し: A の採用を過去試合でも確かめ、悪化なら取り消す(版の番号・保存・履歴)・④-b のあとの実行では A を持ち越す
 *   F. 予想スタメン・確定スタメン(直前の観測)・先発11人の評価点で期待得点を計算し直すのは重みが 0 でないときだけ
 *   G. 得点者・先制点・前半/後半・採点・30日の集計
 *   H. つなぎ込み(毎日の学習・サーバー・会話の道具・画面)と、新しい文が3言語で訳せること
 * 実行: node v105_test.js
 */
const assert = require("assert");
const path = require("path");
const fs = require("fs");
const vm = require("vm");
const S = process.env.SERVER_DIR || __dirname;
const findUp = (name) => (fs.existsSync(path.join(S, name)) ? path.join(S, name) : path.join(S, "..", name));
const learnPath = (f) => (fs.existsSync(path.join(S, "learning", f)) ? path.join(S, "learning", f) : path.join(S, f));
const srcPath = (dir, f) => (fs.existsSync(path.join(S, dir, f)) ? path.join(S, dir, f) : path.join(S, f));

let pass = 0, fail = 0;
const t = async (name, fn) => { try { await fn(); pass++; console.log("  ✓ " + name); } catch (e) { fail++; console.log("  ✗ " + name + " — " + (e && e.stack ? e.stack.split("\n").slice(0, 4).join(" | ") : e)); } };

const elo = require(learnPath("ownElo.js"));
const cf = require(learnPath("contextFeatures.js"));
const pm = require(learnPath("predictionModel.js"));
const fe = require(learnPath("featureEngine.js"));
const hb = require(learnPath("historicalBackfill.js"));
const mt = require(learnPath("modelTuning.js"));
const pl = require(learnPath("predictedLineup.js"));
const sm = require(learnPath("scorerModel.js"));
const vc = require(learnPath("v105Checks.js"));
const lw = require(learnPath("lineupWatch.js"));
const DAY = 86400000;

function createMockRedis() {
  const store = new Map(); const calls = []; const state = { failOp: null, failKeyOp: null };
  async function upstashCmd(cmd) {
    const [op, ...a] = cmd; calls.push(cmd.slice());
    if (state.failOp && state.failOp === op) throw new Error("STORE_DOWN_TEST");
    if (state.failKeyOp && state.failKeyOp[0] === op && state.failKeyOp[1] === a[0]) throw new Error("STORE_DOWN_TEST");
    if (op === "GET") return store.has(a[0]) ? store.get(a[0]) : null;
    if (op === "MGET") return a.map((k) => (store.has(k) ? store.get(k) : null));
    if (op === "SET") { const [k, v, ...rest] = a; if (rest.includes("NX") && store.has(k)) return null; store.set(k, v); return "OK"; }
    if (op === "DEL") { let n = 0; for (const k of a) if (store.delete(k)) n++; return n; }
    if (op === "EXPIRE") return 1;
    if (op === "RPUSH" || op === "LPUSH") { const [k, ...vs] = a; const l = store.get(k) || []; for (const v of vs) { if (op === "RPUSH") l.push(v); else l.unshift(v); } store.set(k, l); return l.length; }
    if (op === "LRANGE") { const l = store.get(a[0]) || []; let s = parseInt(a[1], 10), e = parseInt(a[2], 10); if (s < 0) s = Math.max(0, l.length + s); if (e < 0) e = l.length + e; if (e >= l.length) e = l.length - 1; return (e < 0 || s > e) ? [] : l.slice(s, e + 1); }
    if (op === "LTRIM") { const l = store.get(a[0]) || []; let s = parseInt(a[1], 10), e = parseInt(a[2], 10); if (s < 0) s = Math.max(0, l.length + s); if (e < 0) e = l.length + e; store.set(a[0], l.slice(s, e + 1)); return "OK"; }
    return null;
  }
  const upstashGetJSON = async (k) => { try { const r = await upstashCmd(["GET", k]); return r === null ? null : JSON.parse(r); } catch (e) { return null; } };
  const upstashSetJSON = async (k, v) => { try { await upstashCmd(["SET", k, JSON.stringify(v)]); return true; } catch (e) { return false; } };
  const getJSON = (k) => (store.has(k) ? JSON.parse(store.get(k)) : null);
  return { store, calls, state, getJSON, upstashCmd, upstashGetJSON, upstashSetJSON };
}

/** 決まった乱数(同じ種なら同じ並び) */
function rng(seed) { let s = seed >>> 0 || 1; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
function poisson(l, r) { let k = 0, p = Math.exp(-l), s = p; const u = r(); while (u > s && k < 12) { k++; p *= l / k; s += p; } return k; }
/**
 * 合成の過去試合: リーグごとに nTeams チームの2回戦総当たり × シーズン。強さ str[team] が本当の差。
 * cupEvery: そのリーグの上位チームが、週の半ばに欧州カップ戦(id 2)を戦う
 */
function synthMatches(opts) {
  const o = { leagues: [39, 140], nTeams: 10, seasons: [2023, 2024, 2025], seed: 7, startMonth: 7, ...opts };
  const r = rng(o.seed); const out = []; let id = 1000;
  const str = {}; const teamsOf = (L, i) => (L * 100 + i);
  for (const L of o.leagues) for (let i = 0; i < o.nTeams; i++) str[teamsOf(L, i)] = (r() - 0.5) * 0.8;
  for (const season of o.seasons) {
    for (const L of o.leagues) {
      const teams = [...Array(o.nTeams)].map((_, i) => teamsOf(L, i));
      let d = Date.UTC(season, o.startMonth, 10, 15);
      // 2回戦総当たり(円の方法: 前半で全チームと1回ずつ・後半はホームとアウェイを入れ替える)
      const rounds = [];
      const arr = teams.slice();
      for (let rd = 0; rd < o.nTeams - 1; rd++) {
        const pairs = [];
        for (let i = 0; i < o.nTeams / 2; i++) { const a = arr[i], b = arr[o.nTeams - 1 - i]; pairs.push(rd % 2 ? [b, a] : [a, b]); }
        rounds.push(pairs);
        arr.splice(1, 0, arr.pop());
      }
      for (const pairs of rounds.slice()) rounds.push(pairs.map(([h, a]) => [a, h]));
      // 2回戦総当たり(同じ組は2回まで)にそろえる
      const seen = new Map();
      for (const pairs of rounds) {
        for (const [h, a] of pairs) {
          const key = h < a ? `${h}-${a}` : `${a}-${h}`;
          const c = (seen.get(key) || 0) + 1; if (c > 2) continue; seen.set(key, c);
          const lh = Math.exp(0.25 + str[h] - str[a]), la = Math.exp(0.05 + str[a] - str[h]);
          const hg = poisson(lh, r), ag = poisson(la, r);
          const th = Math.min(hg, poisson(lh * 0.45, r)), ta = Math.min(ag, poisson(la * 0.45, r));
          out.push({ id: id++, date: new Date(d).toISOString(), leagueId: L, season, homeId: h, awayId: a, homeName: `Team ${h}`, awayName: `Team ${a}`, hg, ag, th, ta });
        }
        d += 7 * DAY;
      }
    }
  }
  out.sort((x, y) => Date.parse(x.date) - Date.parse(y.date) || x.id - y.id);
  return { matches: out, str };
}

(async () => {
  console.log("■ A. 自前Elo(learning/ownElo.js)");
  await t("A1 期待値・得点差の倍率(World Football Elo の形)・試合前の値の詰め方(2つの値を1つの整数に)", () => {
    assert.strictEqual(elo.expectedHome(1500, 1500, 0), 0.5);
    assert.ok(Math.abs(elo.expectedHome(1600, 1500, 0) - 0.6400649998) < 1e-9);
    assert.ok(elo.expectedHome(1500, 1500, 60) > 0.58 && elo.expectedHome(1500, 1500, 60) < 0.59);
    assert.deepStrictEqual([0, 1, 2, 3, 4].map(elo.goalDiffMultiplier), [1, 1, 1.5, 14 / 8, 15 / 8]);
    for (const [h, a] of [[1650, null], [null, 1400], [1500, 1499], [null, null], [1, 4095]]) {
      const m = new Map([[5, elo.packPre(h, a)]]);
      assert.deepStrictEqual(elo.preOf(m, 5), { home: h, away: a });
    }
    assert.deepStrictEqual(elo.preOf(new Map(), 9), { home: null, away: null });
  });
  const { matches } = synthMatches({});
  await t("A2 未来を見ない: ある試合の結果を変えても、その試合の「試合前の値」は変わらない(変わるのは後の試合だけ)", () => {
    const run1 = elo.runElo(matches, { k: 20, hfa: 60, regress: 0.2, minMatches: 3 });
    const i = Math.floor(matches.length / 2);
    const m2 = matches.map((m, j) => (j === i ? { ...m, hg: m.hg + 3 } : m));
    const run2 = elo.runElo(m2, { k: 20, hfa: 60, regress: 0.2, minMatches: 3 });
    for (let j = 0; j <= i; j++) assert.deepStrictEqual(elo.preOf(run2.pre, matches[j].id), elo.preOf(run1.pre, matches[j].id), `試合${j}`);
    const later = matches.slice(i + 1).filter((m) => m.homeId === matches[i].homeId || m.awayId === matches[i].homeId);
    assert.ok(later.some((m) => JSON.stringify(elo.preOf(run2.pre, m.id)) !== JSON.stringify(elo.preOf(run1.pre, m.id))), "後の試合に効いていない");
  });
  await t("A3 試合数の少ないチームの試合前の値は null・強いチームほど高い(本当の強さとの順位相関)", () => {
    const { matches: ms, str } = synthMatches({ seasons: [2022, 2023, 2024, 2025], seed: 11 });
    const run = elo.runElo(ms, { k: 20, hfa: 60, regress: 0.2 });
    assert.deepStrictEqual(elo.preOf(run.pre, ms[0].id), { home: null, away: null }, "最初の試合に値がある");
    const ids = Object.keys(str).map(Number);
    const rk = (arr) => { const s = arr.map((v, i) => [v, i]).sort((x, y) => x[0] - y[0]); const r = new Array(arr.length); s.forEach(([, i], k) => { r[i] = k; }); return r; };
    const a = rk(ids.map((id) => str[id])), b = rk(ids.map((id) => run.teams.get(id).r));
    const n = ids.length; const d2 = a.reduce((s, v, i) => s + (v - b[i]) ** 2, 0); const rho = 1 - (6 * d2) / (n * (n * n - 1));
    assert.ok(rho > 0.7, `順位相関 ${rho}`);
  });
  await t("A4 パラメータは前の4割(最初の15%は助走)だけで選ぶ: 4割より後の結果をすべて変えても、選ぶ値は同じ", () => {
    const c1 = elo.chooseParams(matches, {});
    const cut = Math.floor(matches.length * elo.SELECT_FRACTION);
    const m2 = matches.map((m, j) => (j >= cut ? { ...m, hg: m.ag, ag: m.hg } : m));
    const c2 = elo.chooseParams(m2, {});
    assert.deepStrictEqual(c2.params, c1.params); assert.strictEqual(c2.brier, c1.brier);
    assert.strictEqual(elo.SELECT_FRACTION, 0.4); assert.strictEqual(c1.grid.length, 36);
    assert.deepStrictEqual(c1.selectedOn, { from: Math.floor(matches.length * 0.15), to: cut, total: matches.length });
    for (const g of c1.grid) assert.ok(elo.GRID.k.includes(g.k) && elo.GRID.hfa.includes(g.hfa) && elo.GRID.regress.includes(g.regress));
  });
  await t("A5 表(保存する形)と予想での引き方: 試合数10未満・最後の試合から120日超・版が違う表は null", () => {
    const run = elo.runElo(matches, { k: 20, hfa: 60, regress: 0.2 });
    const table = elo.buildTable(run, { nowIso: "2026-06-01T00:00:00Z", params: { k: 20 }, through: matches[matches.length - 1].date });
    assert.strictEqual(table.v, elo.ELO_VERSION); assert.strictEqual(table.matches, matches.length);
    const [tid, e] = Object.entries(table.teams)[0];
    assert.ok(Array.isArray(e) && e.length === 4 && /^\d{4}-\d{2}-\d{2}$/.test(e[2]));
    const last = Date.parse(`${e[2]}T00:00:00Z`);
    assert.strictEqual(elo.eloForPrediction(table, Number(tid), last + 10 * DAY), e[0]);
    assert.strictEqual(elo.eloForPrediction(table, Number(tid), last + 121 * DAY), null, "古い値を使った");
    assert.strictEqual(elo.eloForPrediction({ ...table, teams: { [tid]: [1600, 9, e[2], 39] } }, Number(tid), last + DAY), null, "試合数9で値がある");
    assert.strictEqual(elo.eloForPrediction({ ...table, v: 99 }, Number(tid), last + DAY), null);
    assert.strictEqual(elo.eloForPrediction(null, Number(tid), last), null);
  });
  await t("A6 シーズンの変わり目はリーグの平均へ戻す・途中から出てきたチームはリーグの平均より下から始める", () => {
    const ms = [
      ...[...Array(12)].map((_, i) => ({ id: i + 1, date: new Date(Date.UTC(2024, 7, 1 + i)).toISOString(), leagueId: 39, season: 2024, homeId: 1, awayId: 2, hg: 3, ag: 0 })),
      { id: 100, date: "2025-08-10T15:00:00Z", leagueId: 39, season: 2025, homeId: 1, awayId: 3, hg: 1, ag: 1 },
    ];
    const run = elo.runElo(ms, { k: 20, hfa: 0, regress: 0.5, minMatches: 0, newTeamOffset: -50 });
    const r1 = run.teams.get(1).r, r2 = run.teams.get(2).r, r3 = run.teams.get(3).r;
    assert.ok(r1 > 1500 && r2 < 1500);
    // チーム3は新シーズンに初めて出てきた: その時点のリーグの平均(1・2 の平均 ≒ 1500)− 50 から始まり、1-1 で少しだけ動く
    assert.ok(Math.abs(r3 - 1450) < 15, `新しいチームの値 ${r3}`);
    // 新シーズン: チーム1の値は 12 試合のあとの値と平均の中間へ戻っている(戻さないときより平均に近い)
    const noReg = elo.runElo(ms, { k: 20, hfa: 0, regress: 0, minMatches: 0 });
    assert.ok(Math.abs(r1 - 1500) < Math.abs(noReg.teams.get(1).r - 1500));
  });

  console.log("■ B. 試合の事情(learning/contextFeatures.js)");
  await t("B1 休養日数(14日で頭打ち・30日を超えて前なら14)・欧州カップ戦(4日以内)・数える大会の絞り込み・分からなければ null", () => {
    const ko = Date.parse("2026-12-20T15:00:00Z");
    assert.strictEqual(cf.restDaysOf(ko - 3.84 * DAY, ko), 3.8);
    assert.strictEqual(cf.restDaysOf(ko - 20 * DAY, ko), 14);
    assert.strictEqual(cf.restDaysOf(ko - 40 * DAY, ko), 14);
    assert.strictEqual(cf.restDaysOf(null, ko), null); assert.strictEqual(cf.restDaysOf(ko, ko), null);
    const recent = [{ t: ko - 4 * DAY, leagueId: 2 }, { t: ko - 7 * DAY, leagueId: 39 }, { t: ko - 2 * DAY, leagueId: 45 }, { t: ko + DAY, leagueId: 39 }];
    assert.deepStrictEqual(cf.restAndEuroOf(recent, ko, new Set([39, 2])), { restDays: 4, euroLoad: 1 });
    assert.deepStrictEqual(cf.restAndEuroOf(recent, ko), { restDays: 2, euroLoad: 1 }, "絞らなければ国内カップ戦(45)も数える");
    assert.deepStrictEqual(cf.restAndEuroOf([{ t: ko - 5 * DAY, leagueId: 2 }], ko), { restDays: 5, euroLoad: 0 }, "5日前の欧州カップ戦は疲れに数えない");
    assert.deepStrictEqual(cf.restAndEuroOf([], ko), { restDays: null, euroLoad: null });
  });
  await t("B2 終盤の争い: 終盤(85%)だけ・優勝の可能性(勝点差 ≤ 3×残り)・下位争い(下から3つ・境から3点以内)・それ以外は 0", () => {
    const tbl = { teamCount: 20, leaderPts: 80, dropLinePts: 30, seasonGames: 38 };
    assert.strictEqual(cf.stakesOf({ pts: 70, played: 30, rank: 2 }, tbl), null, "終盤でないのに数えた");
    assert.strictEqual(cf.stakesOf({ pts: 71, played: 33, rank: 2 }, tbl), 1, "優勝の可能性");
    assert.strictEqual(cf.stakesOf({ pts: 60, played: 33, rank: 6 }, tbl), 0);
    assert.strictEqual(cf.stakesOf({ pts: 33, played: 33, rank: 15 }, tbl), 1, "境から3点以内");
    assert.strictEqual(cf.stakesOf({ pts: 25, played: 33, rank: 19 }, tbl), 1, "降格圏");
    assert.strictEqual(cf.stakesOf({ pts: 60, played: 38, rank: 6 }, tbl), null, "残り0試合");
    assert.strictEqual(cf.stakesOf({ pts: 60, played: 33, rank: 6 }, { ...tbl, seasonGames: NaN }), null);
    const s = cf.tableSummaryOf([{ teamId: 1, pts: 10, played: 5, gd: 3, gf: 9 }, { teamId: 2, pts: 10, played: 5, gd: 5, gf: 7 }, { teamId: 3, pts: 2, played: 5, gd: -6, gf: 1 }]);
    assert.deepStrictEqual([s.teamCount, s.leaderPts, s.rankOf.get(2), s.rankOf.get(1)], [3, 10, 1, 2], "勝点が同じなら得失点差");
  });
  await t("B3 終盤の争いを数えるシーズン: 数えるリーグ(2回戦総当たり・降格あり)だけ・同じ組み合わせが3回以上のシーズンは数えない", () => {
    assert.ok(cf.STAKES_LEAGUE_IDS.includes(39) && !cf.STAKES_LEAGUE_IDS.includes(253) && !cf.STAKES_LEAGUE_IDS.includes(144) && !cf.STAKES_LEAGUE_IDS.includes(179));
    const keys = cf.standardSeasonKeysOf(matches);
    assert.deepStrictEqual(keys, ["140:2023", "140:2024", "140:2025", "39:2023", "39:2024", "39:2025"]);
    const extra = matches.filter((m) => m.leagueId === 39 && m.season === 2025).slice(0, 2).map((m, i) => ({ ...m, id: 999000 + i }));
    assert.ok(!cf.standardSeasonKeysOf([...matches, ...extra, ...extra.map((m) => ({ ...m, id: m.id + 10 }))]).includes("39:2025"), "3回目の対戦があるのに数えた");
  });
  await t("B4 本番の順位表から終盤の争い(組が1つ・同じチームが2回出ない・数えるシーズンのときだけ)", () => {
    const rows = [...Array(20)].map((_, i) => ({ team: { id: i + 1 }, points: 90 - i * 4, all: { played: 34, goals: { for: 60 - i, against: 30 + i } } }));
    const st = [{ league: { id: 39, season: 2026, standings: [rows] } }];
    const meta = { v: 1, standardSeasons: ["39:2026"], seasonGames: { 39: 38 } };
    assert.deepStrictEqual([1, 10, 19].map((id) => cf.stakesFromStandings(st, 39, 2026, id, meta)), [1, 0, 1]);
    assert.strictEqual(cf.stakesFromStandings(st, 39, 2026, 1, { ...meta, standardSeasons: [] }), null, "数えないシーズン");
    assert.strictEqual(cf.stakesFromStandings([{ league: { id: 39, season: 2026, standings: [rows.slice(0, 10), rows.slice(10)] } }], 39, 2026, 1, meta), null, "組に分かれた表");
    assert.strictEqual(cf.stakesFromStandings([{ league: { id: 39, season: 2026, standings: [[...rows, rows[0]]] } }], 39, 2026, 1, meta), null, "同じチームが2回");
    assert.strictEqual(cf.stakesFromStandings(st, 253, 2026, 1, { ...meta, standardSeasons: ["253:2026"], seasonGames: { 253: 34 } }), null, "降格の無いリーグ");
  });
  await t("B5 ダービーの表: 名前からチームの番号へ(同じ名前のチームが複数あると使わない)・印は組み合わせの向きに関係なく1", () => {
    const r = cf.resolveDerbyPairs({ 33: "Manchester United", 50: "Manchester City", 42: "Arsenal", 47: "Tottenham", 529: "Barcelona", 540: "Espanyol", 541: "Real Madrid", 9001: "Espanyol" });
    assert.ok(r.pairs.includes("33-50") && r.pairs.includes("42-47") && r.pairs.includes("529-541"));
    assert.ok(!r.pairs.some((p) => p.includes("540") || p.includes("9001")), "同じ名前のチームが2つあるのに使った");
    const set = new Set(r.pairs);
    assert.strictEqual(cf.derbyOf(50, 33, set), 1); assert.strictEqual(cf.derbyOf(33, 42, set), 0); assert.strictEqual(cf.derbyOf(33, 50, null), null);
  });
  await t("B6 前半の得点の割合(リーグは300試合以上のときだけ・前半が90分より多い誤りは数えない)", () => {
    const h = cf.halftimeShareOf([...matches, { leagueId: 39, hg: 1, ag: 0, th: 2, ta: 0 }]);
    const g = matches.reduce((s, m) => s + m.hg + m.ag, 0), f = matches.reduce((s, m) => s + m.th + m.ta, 0);
    assert.strictEqual(h.overall.share, Math.round((f / g) * 10000) / 10000); assert.strictEqual(h.overall.matches, matches.length);
    assert.deepStrictEqual(Object.keys(h.byLeague), [], "リーグの試合が300未満なのに出した");
    assert.strictEqual(cf.halftimeShareFor({ halftime: h }, 39), h.overall.share);
    assert.strictEqual(cf.halftimeShareFor({ halftime: { overall: { share: 0.44 }, byLeague: { 39: { share: 0.41 } } } }, 39), 0.41);
    assert.strictEqual(cf.halftimeShareFor(null, 39), null);
  });
  await t("B7 学習の材料と本番で同じ値: 過去試合の行の休養日数・欧州カップ戦・自前Elo・ダービー = 本番の作り方(API の形の試合と表)で作った値", () => {
    // 2チームが欧州カップ戦(2)も戦う世界。最後の試合を「本番で予想する試合」とみなす
    const base = synthMatches({ leagues: [39], nTeams: 6, seasons: [2025], seed: 3 }).matches;
    // 予想する試合 = 最後のリーグ戦の7日後。その3日前に、ホームのチームだけ欧州カップ戦(id 2)を戦う
    const tMs = Date.parse(base[base.length - 1].date) + 7 * DAY;
    const cup = [{ id: 5000, date: new Date(tMs - 3 * DAY).toISOString(), leagueId: 2, season: 2025, homeId: 3900, awayId: 3901, hg: 1, ag: 0, th: 0, ta: 0 }];
    const all = [...base, ...cup].sort((a, b) => Date.parse(a.date) - Date.parse(b.date) || a.id - b.id);
    const target = { id: 6000, date: new Date(tMs).toISOString(), leagueId: 39, season: 2025, homeId: 3900, awayId: 3902, hg: 0, ag: 0, th: 0, ta: 0 };
    const cupIds = new Set([2, 3, 848]);
    const withT = [...all, target];
    const run = elo.runElo(withT, { k: 20, hfa: 60, regress: 0.2, minMatches: 3 }, { cupIds });
    const derby = new Set(["3900-3902"]);
    const rows = hb.buildTrainingRows(withT, 10, { eloPre: run.pre, derbyPairs: derby, seasonGames: { 39: 10 }, standardSeasons: new Set() });
    const row = rows.find((r) => r.fixtureId === 6000);
    assert.ok(row, "予想する試合の行が無い");
    // 本番: 同じ過去の試合を API の形にして、表(予想する試合を含めずに作った最後の値)から作る
    const runNoT = elo.runElo(all, { k: 20, hfa: 60, regress: 0.2, minMatches: 3 }, { cupIds });
    const table = elo.buildTable(runNoT, { nowIso: target.date });
    const apiFx = (teamId) => all.filter((m) => m.homeId === teamId || m.awayId === teamId).map((m) => ({ fixture: { id: m.id, date: m.date, status: { short: "FT" } }, league: { id: m.leagueId } }));
    const live = cf.liveMatchContext({
      homeId: 3900, awayId: 3902, kickoffMs: Date.parse(target.date), leagueId: 39, season: 2025,
      homeFixtures: apiFx(3900), awayFixtures: apiFx(3902), standingsResponse: null,
      meta: { v: cf.CTX_META_VERSION, competitionIds: [39, 2], derbyPairs: [...derby] }, eloTable: table,
      eloForPrediction: (tb, id, ko) => elo.eloForPrediction(tb, id, ko, { minMatches: 3 }),
    });
    for (const k of ["restDays", "euroLoad", "derby"]) {
      assert.strictEqual(live.home[k], row.homeCtx[k], `ホーム ${k}: 本番 ${live.home[k]} / 学習 ${row.homeCtx[k]}`);
      assert.strictEqual(live.away[k], row.awayCtx[k], `アウェイ ${k}`);
    }
    assert.deepStrictEqual([row.homeCtx.euroLoad, row.awayCtx.euroLoad, row.homeCtx.restDays, row.awayCtx.restDays], [1, 0, 3, 7]);
    assert.ok(Number.isFinite(row.homeCtx.ownElo) && Number.isFinite(row.awayCtx.ownElo), "自前Elo が無い");
    assert.strictEqual(live.home.ownElo, row.homeCtx.ownElo, "自前Elo(ホーム)が本番と学習で違う");
    assert.strictEqual(live.away.ownElo, row.awayCtx.ownElo, "自前Elo(アウェイ)");
    // 特徴量も同じ
    const fRow = pm.computeMatchFeatures(row.homeCtx, row.awayCtx, null);
    const fLive = fe.buildMatchFeatures({ teamId: 3900, ...live.home }, { teamId: 3902, ...live.away }, null).features;
    for (const k of ["ownEloDiff", "restDiff", "euroLoadDiff", "derbySum"]) assert.strictEqual(fLive[k], fRow[k], `特徴量 ${k}`);
  });
  await t("B8 本番: 目次(learn:ctxmeta)が無い日は事情はすべて null(自前Elo だけ)・休養日数は両チーム分かるときだけ", () => {
    const ko = Date.parse("2026-12-20T15:00:00Z");
    const fx = (d, l) => ({ fixture: { id: 1, date: new Date(ko - d * DAY).toISOString(), status: { short: "FT" } }, league: { id: l } });
    const tbl = { v: elo.ELO_VERSION, teams: { 1: [1650, 40, "2026-12-10", 39] } };
    const a = cf.liveMatchContext({ homeId: 1, awayId: 2, kickoffMs: ko, homeFixtures: [fx(3, 39)], awayFixtures: [fx(4, 39)], meta: null, eloTable: tbl, eloForPrediction: elo.eloForPrediction });
    assert.deepStrictEqual(a.home, { ownElo: 1650, restDays: null, euroLoad: null, stakes: null, derby: null });
    const b = cf.liveMatchContext({ homeId: 1, awayId: 2, kickoffMs: ko, homeFixtures: [fx(3, 39)], awayFixtures: [], meta: { v: 1, competitionIds: [39] }, eloTable: null });
    assert.strictEqual(b.home.restDays, null, "片方だけの休養日数で差を作った");
    const c = cf.liveMatchContext({ homeId: 1, awayId: 2, kickoffMs: ko, homeFixtures: [fx(3, 39), { ...fx(1, 39), fixture: { id: 2, date: new Date(ko - DAY).toISOString(), status: { short: "PST" } } }], awayFixtures: [fx(4, 39)], meta: { v: 1, competitionIds: [39] } });
    assert.deepStrictEqual([c.home.restDays, c.away.restDays], [3, 4], "延期の試合を数えた");
  });
  await t("B9 v105 より前の記録に補う: 本番で作った値は上書きしない・前に補った値だけ置き換えられる・記録そのものは書き換えない", () => {
    const rec = { fixtureId: 7, features: { formDiff: 1 } };
    const e1 = cf.enrichRecordFeatures(rec, { 7: [0.1, 0.2, 0, 1, 0] });
    assert.deepStrictEqual(e1.features, { formDiff: 1, ownEloDiff: 0.1, restDiff: 0.2, euroLoadDiff: 0, stakesDiff: 1, derbySum: 0 });
    assert.deepStrictEqual(e1.ctxEnriched, cf.CTX_FEAT_KEYS.slice()); assert.deepStrictEqual(rec.features, { formDiff: 1 }, "元の記録を書き換えた");
    assert.strictEqual(cf.enrichRecordFeatures(e1, { 7: [0.3, 0, 0, 0, 0] }), e1, "補った値を置き換えた(置き換えの指定なし)");
    assert.strictEqual(cf.enrichRecordFeatures(e1, { 7: [0.3, 0.2, 0, 1, 0] }, { replaceEnriched: true }).features.ownEloDiff, 0.3);
    const native = { fixtureId: 7, features: { formDiff: 1, ownEloDiff: 0, restDiff: 0, euroLoadDiff: 0, stakesDiff: 0, derbySum: 0 } };
    assert.strictEqual(cf.enrichRecordFeatures(native, { 7: [0.3, 0.2, 1, 1, 1] }, { replaceEnriched: true }), native, "本番で作った値を上書きした");
    const other = { fixtureId: 8, features: {} };
    assert.strictEqual(cf.enrichRecordFeatures(other, { 7: [0.1, 0, 0, 0, 0] }), other, "表に無い試合に補った");
    assert.strictEqual(cf.enrichRecordFeatures(other, null), other);
  });

  console.log("■ C. 予想のモデル(新しい重みは既定 0)");
  await t("C1 新しい重み7つは既定 0 で、事情・Elo があっても期待得点は1ビットも変わらない", () => {
    const keys = ["ownEloSensitivity", "restSensitivity", "euroLoadSensitivity", "stakesSensitivity", "managerNewSensitivity", "xiRatingSensitivity", "derbySumSensitivity"];
    for (const k of keys) { assert.strictEqual(pm.EXTENDED_DEFAULT_WEIGHTS[k], 0, k); assert.ok(pm.LEARNABLE_KEYS.includes(k), `学習しない ${k}`); }
    const h = { formScore: 1.2, avgGoalsFor: 1.8, avgGoalsAgainst: 0.9 }, a = { formScore: -0.4, avgGoalsFor: 1.1, avgGoalsAgainst: 1.4 };
    const f0 = pm.computeMatchFeatures(h, a, null);
    const f1 = pm.computeMatchFeatures({ ...h, ownElo: 1700, restDays: 3, euroLoad: 1, stakes: 1, managerNew: 1, xiRating: 7.2, derby: 1 }, { ...a, ownElo: 1500, restDays: 7, euroLoad: 0, stakes: 0, managerNew: 0, xiRating: 6.6, derby: 1 }, null);
    assert.deepStrictEqual([f1.ownEloDiff, f1.restDiff, f1.euroLoadDiff, f1.stakesDiff, f1.managerNewDiff, f1.xiRatingDiff, f1.derbySum], [0.5, -0.571, 1, 1, 1, 0.6, 1]);
    const w = pm.EXTENDED_DEFAULT_WEIGHTS;
    const p0 = pm.predictOutcomeV2(f0, w), p1 = pm.predictOutcomeV2(f1, w);
    assert.strictEqual(p1.homeLambda, p0.homeLambda); assert.strictEqual(p1.awayLambda, p0.awayLambda);
    // 重みが入れば効く(向きも正しい)
    const p2 = pm.predictOutcomeV2(f1, { ...w, ownEloSensitivity: 0.2 });
    assert.ok(p2.homeLambda > p0.homeLambda && p2.awayLambda < p0.awayLambda);
    const p3 = pm.predictOutcomeV2(f1, { ...w, derbySumSensitivity: -0.1 });
    assert.ok(p3.homeLambda + p3.awayLambda < p0.homeLambda + p0.awayLambda, "ダービーの和の重みが総得点に効かない");
    assert.ok(pm.isSaneWeights({ ...w, ownEloSensitivity: 0.2 }));
  });
  await t("C2 特徴量の端: Elo の差は ±1.5・休養日数の差は ±1・先発の評価点の差は ±1.5・片方でも分からなければ 0・ダービーは両方 1 のときだけ", () => {
    const f = pm.computeMatchFeatures({ ownElo: 2600, restDays: 14, xiRating: 9.5, derby: 1 }, { ownElo: 1000, restDays: 1, xiRating: 5.0, derby: 0 }, null);
    assert.deepStrictEqual([f.ownEloDiff, f.restDiff, f.xiRatingDiff, f.derbySum], [1.5, 1, 1.5, 0]);
    const g = pm.computeMatchFeatures({ ownElo: 1600 }, { ownElo: null }, null);
    assert.deepStrictEqual([g.ownEloDiff, g.restDiff, g.euroLoadDiff, g.stakesDiff, g.managerNewDiff, g.xiRatingDiff, g.derbySum], [0, 0, 0, 0, 0, 0, 0]);
    // 「取れなかった特徴量」の一覧には、新しい特徴量を入れない(v105 の特徴量はまだ無いのが普通 = 外れ理由の「データ不足」にしない)
    const built = fe.buildMatchFeatures({ teamId: 1, form: { currentFormScore: 1 } }, { teamId: 2, form: { currentFormScore: 0 } }, null);
    for (const k of pm.V105_FEATURE_KEYS) assert.ok(!built.missingFeatures.includes(k), k);
  });
  await t("C3 名前(画面の要素・重み・外れ理由・当たり理由)がそろっている・「休養日数の差の差」にならない", () => {
    for (const k of pm.V105_FEATURE_KEYS) assert.ok(pm.FEATURE_LABELS_JA[k], `名前が無い ${k}`);
    assert.strictEqual(pm.FEATURE_LABELS_JA.restDiff, "休養日数");
    assert.ok(!Object.values(pm.FEATURE_LABELS_JA).some((v) => /の差$/.test(v)), "名前の最後に「の差」(文のひな形が「の差」を足す)");
    const d = pm.describeWeightsHistoryEntry({ date: "2026-12-16", adopted: true, method: "corpus_check_revert", oldWeights: { ownEloSensitivity: 0.3 }, newWeights: { ownEloSensitivity: 0 }, note: "理由の文。" });
    assert.strictEqual(d.methodLabelJa, "自社の記録で学んだ重みの取り消し(過去試合で悪化)"); assert.strictEqual(d.reason, "理由の文。");
    assert.ok(d.bullets.some((b) => /地力\(自前Elo\)の重要度/.test(b)), JSON.stringify(d.bullets));
  });
  await t("C4 重みが 0 の新しい特徴量は「軽視した」を外れ理由にしない(まだ学んでいないだけ)", () => {
    const rec = { resolved: true, correct: false, predictedWinner: "home", actualWinner: "away", features: { ownEloDiff: -0.8, restDiff: -0.5 }, homeLambda: 1.5, awayLambda: 1.0 };
    const reasons = pm.classifyFailureReasons(rec, { ...pm.EXTENDED_DEFAULT_WEIGHTS });
    assert.ok(!reasons.some((r) => /ownEloDiff_underweighted|restDiff_underweighted/.test(r.id)), JSON.stringify(reasons.map((r) => r.id)));
  });

  console.log("■ D. 過去試合の行(版5)・毎晩の作り直し・B の確認に補う");
  await t("D1 行の版は5・保存→読み出しで事情・Elo・ハーフタイム・試合の番号が元どおり・末尾の null は書かない・v4 の行も読める", async () => {
    assert.strictEqual(hb.ROWS_VERSION, 5);
    const cupIds = new Set([2, 3, 848]);
    const run = elo.runElo(matches, { k: 20, hfa: 60, regress: 0.2, minMatches: 3 }, { cupIds });
    const rows = hb.buildTrainingRows(matches, 10, { eloPre: run.pre, derbyPairs: new Set(["3900-3901"]), seasonGames: { 39: 18, 140: 18 }, standardSeasons: new Set(cf.standardSeasonKeysOf(matches)) });
    assert.ok(rows.some((r) => Number.isFinite(r.homeCtx.ownElo)) && rows.some((r) => r.homeCtx.stakes === 1) && rows.some((r) => r.homeCtx.stakes === 0));
    assert.ok(rows.every((r) => Number.isFinite(r.htHome) && Number.isFinite(r.fixtureId)));
    const mock = createMockRedis();
    const res = await hb.saveDataset({ upstashEnabled: true, ...mock }, rows, { builtAt: "x", leagues: [39, 140] });
    assert.strictEqual(res.saved, true); assert.strictEqual(res.meta.rowsVersion, 5);
    const back = await hb.loadDataset({ upstashEnabled: true, ...mock });
    for (let i = 0; i < rows.length; i++) {
      for (const k of ["restDays", "euroLoad", "stakes", "ownElo", "derby", "formScore", "pointsPerGame"]) {
        assert.strictEqual(back.rows[i].homeCtx[k], rows[i].homeCtx[k] ?? null, `行${i} home ${k}`);
        assert.strictEqual(back.rows[i].awayCtx[k], rows[i].awayCtx[k] ?? null, `行${i} away ${k}`);
      }
      assert.deepStrictEqual([back.rows[i].fixtureId, back.rows[i].htHome, back.rows[i].htAway], [rows[i].fixtureId, rows[i].htHome, rows[i].htAway]);
    }
    const packed = hb.packCtx({ formScore: 1, restDays: null, euroLoad: null, stakes: null, ownElo: null, derby: null }, true);
    assert.strictEqual(packed.length, 7, "末尾の null を書いた");
    assert.deepStrictEqual(hb.unpackCtx([1, 1.5, 1.2, 1.6, 0.5, 1, 10], true).ownElo, null, "v4 の行の新しい項目が null でない");
  });
  await t("D2 毎晩の作り直しの材料(buildV105Context): Elo の表・目次・数える大会・ダービー・シーズンの試合数・前半の割合", () => {
    const names = {}; for (const m of matches) { names[m.homeId] = m.homeName; names[m.awayId] = m.awayName; }
    const v = mt.buildV105Context(matches, new Date("2026-01-10T00:00:00Z"), names);
    assert.strictEqual(v.eloTable.v, elo.ELO_VERSION); assert.ok(Object.keys(v.eloTable.teams).length === 20);
    assert.ok(v.eloPre instanceof Map && v.eloPre.size === matches.length);
    assert.strictEqual(v.meta.v, cf.CTX_META_VERSION); assert.deepStrictEqual(v.meta.competitionIds, [39, 140]);
    assert.deepStrictEqual(v.meta.seasonGames, { 39: 18, 140: 18 }, "進行中のシーズン(2025)ではなく、前のシーズンの試合数");
    assert.deepStrictEqual(v.meta.standardSeasons, cf.standardSeasonKeysOf(matches));
    assert.ok(v.meta.halftime && v.meta.halftime.overall.matches === matches.length);
    assert.deepStrictEqual(v.meta.elo.params, v.eloTable.params);
    const sum = mt.v105Summary(v.meta);
    assert.deepStrictEqual([sum.competitions, sum.seasonGamesLeagues, sum.standardSeasons], [2, 2, 6]);
  });
  await t("D3 記録に補う値の表(buildCtxFeatMap)は本番と同じ関数(computeMatchFeatures)で作り、直近150日の試合だけ", () => {
    const run = elo.runElo(matches, { k: 20, hfa: 60, regress: 0.2, minMatches: 3 });
    const rows = hb.buildTrainingRows(matches, 10, { eloPre: run.pre });
    const runAt = new Date(Date.parse(matches[matches.length - 1].date) + DAY);
    const fm = mt.buildCtxFeatMap(rows, runAt);
    const recent = rows.filter((r) => Date.parse(r.date) >= runAt.getTime() - 150 * DAY);
    assert.strictEqual(fm.n, recent.length); assert.ok(fm.n > 0 && fm.n < rows.length);
    const r = recent[recent.length - 1]; const f = pm.computeMatchFeatures(r.homeCtx, r.awayCtx, r.h2h);
    // v105.1: 表の1行は、5つの特徴量 + 順位・勝点(リーグの決め方を直す前の記録の値を置き換えるため)
    assert.deepStrictEqual(fm.map[r.fixtureId], cf.CTX_MAP_KEYS.map((k) => Math.round(f[k] * 1000) / 1000));
    assert.deepStrictEqual(fm.map[r.fixtureId].slice(0, 5), cf.CTX_FEAT_KEYS.map((k) => Math.round(f[k] * 1000) / 1000));
  });
  await t("D4 毎晩の作り直し(ensureDataset): 4つの表を保存する(Elo・目次・記録に補う値・リーグごとの今のシーズン)・目次に v105 の結果・保存に失敗したら痕跡を残す", async () => {
    const mock = createMockRedis();
    // 31大会ぶんの取得を、合成の世界の試合で答える(fixtures?league&season)
    const byLS = new Map(); for (const m of matches) { const k = `${m.leagueId}:${m.season}`; if (!byLS.has(k)) byLS.set(k, []); byLS.get(k).push(m); }
    const callApiFootball = async (ep, p) => {
      if (ep === "/leagues") return { response: [] };
      if (ep === "/fixtures" && p.league) {
        const list = byLS.get(`${p.league}:${p.season}`) || [];
        return { response: list.map((m) => ({ fixture: { id: m.id, date: m.date, status: { short: "FT" } }, league: { id: m.leagueId, season: m.season }, teams: { home: { id: m.homeId, name: m.homeName }, away: { id: m.awayId, name: m.awayName } }, goals: { home: m.hg, away: m.ag }, score: { halftime: { home: m.th, away: m.ta }, fulltime: { home: m.hg, away: m.ag } } })) };
      }
      return { response: [] };
    };
    const notes = [];
    const ds = await mt.ensureDataset({ upstashEnabled: true, ...mock, callApiFootball, noteWarning: (k) => notes.push(k) }, new Date("2026-03-01T00:00:00Z"));
    assert.strictEqual(ds.v105Ready, true); assert.ok(ds.rows.length > 300);
    const eloT = mock.getJSON(elo.ELO_KEY), meta = mock.getJSON(cf.CTX_META_KEY), feat = mock.getJSON(cf.CTX_FEAT_KEY);
    assert.ok(eloT && eloT.v === elo.ELO_VERSION && Object.keys(eloT.teams).length === 20);
    assert.ok(meta && meta.v === cf.CTX_META_VERSION && meta.halftime);
    assert.ok(feat && feat.map && Object.keys(feat.map).length > 0 && feat.days === 150);
    assert.deepStrictEqual(ds.v105Rebuilt.saved, { elo: true, meta: true, feat: true, season: true });
    // シーズンの数え方: リーグごとの「いちばん新しい試合のシーズンと日付」(収集・予想が今のシーズンを数えるのに使う)
    const sn = mock.getJSON("learn:seasonnow");
    const lastOf = (lid) => matches.filter((m) => m.leagueId === lid).reduce((a, m) => (!a || m.date > a.date ? m : a), null);
    assert.ok(sn && sn.v === 1 && sn.byLeague, JSON.stringify(sn).slice(0, 200));
    for (const lid of [39, 140]) assert.deepStrictEqual(sn.byLeague[lid], { s: lastOf(lid).season, d: lastOf(lid).date.slice(0, 10) });
    assert.strictEqual(ds.meta.v105.ok, true);
    assert.ok(ds.rows.some((r) => Number.isFinite(r.homeCtx.ownElo)));
    // 保存の一部に失敗 → 痕跡
    const mock2 = createMockRedis(); mock2.state.failKeyOp = ["SET", cf.CTX_FEAT_KEY];
    const ds2 = await mt.ensureDataset({ upstashEnabled: true, ...mock2, callApiFootball, noteWarning: (k) => notes.push(k) }, new Date("2026-03-01T00:00:00Z"));
    assert.deepStrictEqual(ds2.v105Rebuilt.saved, { elo: true, meta: true, feat: false, season: true });
    assert.ok(notes.some((k) => /v105_save_failed:feat/.test(k)), notes.join(","));
  });

  console.log("■ E. 綱引きの直し(A の採用を過去試合でも確かめる)");
  // 過去試合の行(合成)。フォームの差には本当の効果が無い世界 = A がフォームの重みを大きくすると、過去試合では悪くなる
  const { matches: big } = synthMatches({ leagues: [39, 140, 78], nTeams: 12, seasons: [2022, 2023, 2024, 2025], seed: 21 });
  const runBig = elo.runElo(big, { k: 20, hfa: 60, regress: 0.2 });
  const bigRows = hb.buildTrainingRows(big, 10, { eloPre: runBig.pre });
  const base = { ...pm.EXTENDED_DEFAULT_WEIGHTS, version: 40 };
  const gate = { ...mt.corpusGateOptionsForTest ? mt.corpusGateOptionsForTest() : {}, folds: 5, minGain: 0.001, minZ: 1.64, accTolPt: 0.5, minN: 500, iterations: 5, guardMinRecords: 100, guardMaxLoss: 0.002 };
  const prepared = bigRows.map((r) => ({ features: pm.computeMatchFeatures(r.homeCtx, r.awayCtx, r.h2h || null), actualWinner: r.actualWinner, date: r.date, leagueId: r.leagueId }));
  const blocks = (() => { const n = prepared.length, k = 5, out = []; for (let i = 0; i < k; i++) out.push([Math.floor((n * i) / k), Math.floor((n * (i + 1)) / k)]); return out; })();
  await t("E1 checkAOnCorpus: 悪化(LogLoss +0.002 超)なら取り消し・悪化していなければそのまま・件数が足りなければ確かめない", () => {
    const worse = { ...base, sensitivity: (base.sensitivity || 0) + 0.6, version: 41 };
    const a = mt.checkAOnCorpus(prepared, blocks, base, worse, gate);
    assert.strictEqual(a.checked, true); assert.strictEqual(a.ok, false); assert.strictEqual(a.reverted, true);
    assert.ok(a.postLogLoss > a.preLogLoss + 0.002, JSON.stringify(a)); assert.strictEqual(a.n, prepared.length - blocks[1][0]);
    assert.ok(/悪化したため取り消しました/.test(a.reasonJa));
    const same = mt.checkAOnCorpus(prepared, blocks, base, { ...base, version: 41 }, gate);
    assert.deepStrictEqual([same.checked, same.ok, same.reverted, same.gain], [true, true, false, 0]);
    assert.ok(/悪化していないことを確認しました/.test(same.reasonJa));
    const few = mt.checkAOnCorpus(prepared.slice(0, 300), [[0, 60], [60, 300]], base, worse, gate);
    assert.deepStrictEqual([few.checked, few.ok, few.reverted], [false, true, false]);
  });
  await t("E2 交差検証の関門に preA を渡すと、悪化した A の変更を外した重みを土台に B を確かめる(baseUsed)", () => {
    const worse = { ...base, sensitivity: (base.sensitivity || 0) + 0.6, version: 41 };
    const step = mt.corpusCvGateStepForTest
      ? mt.corpusCvGateStepForTest({ rows: bigRows, base: worse, preA: base })
      : null;
    if (!step) {
      // 公開の関数がない版では、tuneModelOnHistory の通し(E3)で確かめる
      assert.ok(typeof mt.checkAOnCorpus === "function");
      return;
    }
    assert.strictEqual(step.aCheck.reverted, true); assert.strictEqual(step.baseUsed.sensitivity, base.sensitivity);
  });
  await t("E3 通し(tuneModelOnHistory): A の変更が過去試合で悪化 → 取り消して保存(版 = 保存済み+1・中身は A の前)・記録に aCheck", async () => {
    const mock = createMockRedis();
    // 保存済みの過去試合(版5の行)を置く: 作り直さずに読む日
    await hb.saveDataset({ upstashEnabled: true, ...mock }, bigRows, { builtAt: new Date().toISOString(), leagues: hb.DEFAULT_BACKFILL_LEAGUES.map((l) => l.id), v105: { ok: true } });
    const worse = { ...base, sensitivity: (base.sensitivity || 0) + 0.6, version: 41 };
    mock.store.set("learn:weights", JSON.stringify(worse));
    const res = await mt.tuneModelOnHistory({ upstashEnabled: true, ...mock, callApiFootball: async () => ({ response: [] }), noteWarning: () => {} }, worse, new Date(), {
      dateKey: "2026-12-16", guardRecords: [], preA: base, corpusGate: { folds: 5, minN: 500, iterations: 5 },
    });
    assert.ok(res.aCheck && res.aCheck.checked === true && res.aCheck.reverted === true, JSON.stringify(res.aCheck));
    assert.strictEqual(res.aCheck.saved, true);
    const saved = mock.getJSON("learn:weights");
    assert.strictEqual(saved.version, 42, "版の番号は、保存済みの版(41)の次");
    // 土台は A の前の重み: B が採用しなかった重みは A の前の値のまま(B が採用したら、A の前の重みから学んだ値)
    const expectSens = (res.adopted && res.newParams && Number.isFinite(res.newParams.sensitivity)) ? res.newParams.sensitivity : base.sensitivity;
    assert.strictEqual(saved.sensitivity, expectSens, "A の変更が残った");
    assert.notStrictEqual(saved.sensitivity, worse.sensitivity);
    const log = mock.store.get("learn:modeltuning:log"); assert.ok(log && JSON.parse(log[0]).aCheck.reverted === true);
  });
  await t("E4 通し: A の変更が悪化していなければ、そのまま(取り消しの保存をしない)・preA が無い日は確かめない", async () => {
    const mock = createMockRedis();
    await hb.saveDataset({ upstashEnabled: true, ...mock }, bigRows, { builtAt: new Date().toISOString(), leagues: hb.DEFAULT_BACKFILL_LEAGUES.map((l) => l.id), v105: { ok: true } });
    const same = { ...base, version: 41 };
    mock.store.set("learn:weights", JSON.stringify(same));
    const res = await mt.tuneModelOnHistory({ upstashEnabled: true, ...mock, callApiFootball: async () => ({ response: [] }), noteWarning: () => {} }, same, new Date(), { dateKey: "2026-12-16", guardRecords: [], preA: base, corpusGate: { folds: 5, minN: 500, iterations: 5 } });
    assert.strictEqual(res.aCheck.reverted, false);
    if (!res.adopted) assert.strictEqual(mock.getJSON("learn:weights").version, 41, "取り消しでないのに保存した");
    const res2 = await mt.tuneModelOnHistory({ upstashEnabled: true, ...mock, callApiFootball: async () => ({ response: [] }), noteWarning: () => {} }, same, new Date(), { dateKey: "2026-12-17", guardRecords: [], corpusGate: { folds: 5, minN: 500, iterations: 5 } });
    assert.strictEqual(res2.aCheck, null);
  });
  const djSrc = fs.readFileSync(learnPath("dailyJob.js"), "utf8");
  await t("E5 毎日の学習: A が採用したら learn:weights:pendingA に採用の前の重みを残す・④-b が済んだ実行では A を持ち越す・④-b に preA を渡し、確かめたら印を消す・取り消しを履歴に残す", () => {
    assert.ok(/const A_PENDING_KEY = "learn:weights:pendingA";/.test(djSrc));
    assert.ok(/\["SET", A_PENDING_KEY, JSON\.stringify\(\{\s*date: dateKey, at: runAt\.toISOString\(\), method, preWeights: currentWeights, postVersion: newWeights\.version,/.test(djSrc));
    assert.ok(/const tunedToday = await upstashGetJSON\(`learn:modeltuning:ran:\$\{dateKey\}`\);\s*aDeferToday = !!\(tunedToday && tunedToday\.ranAt\);/.test(djSrc));
    assert.ok(/if \(aDeferToday\) \{[\s\S]{0,1600}return false;\s*\}\s*\/\/ ---- 保存前の安全確認/.test(djSrc), "持ち越しのとき採用している");
    assert.ok(/Number\(aPending\.postVersion\) === Number\(baseForTune\.version \|\| 0\)/.test(djSrc), "版が違う印を使っている");
    assert.ok(/tuneModelOnHistory\(tuneDeps, baseForTune, runAt, \{ dateKey, guardRecords, preA: preAForTune, observedSeasons: seasonsSeenToday \}\)/.test(djSrc)); // v106: observedSeasons が増えた
    assert.ok(/modelTuning\.aCheck\.checked === true\) \{\s*await upstashCmd\(\["DEL", A_PENDING_KEY\]\)/.test(djSrc));
    assert.ok(/method: "corpus_check_revert"/.test(djSrc));
    // 成長ログ
    assert.ok(/aCheck: modelTuning\.aCheck \?\? null,/.test(djSrc) && /aDeferred: aDeferredToday,/.test(djSrc));
  });

  console.log("■ F. 予想スタメン(L)・先発11人の評価点(E)");
  const mkFx = (fid, date, league, home, away) => ({
    fixture: { id: fid, date }, league: { id: league },
    lineups: [home, away].map(([tid, ids, fm]) => ({ team: { id: tid, name: `T${tid}` }, formation: fm, startXI: ids.map((id, i) => ({ player: { id, name: `P${id}`, pos: i === 0 ? "G" : i < 5 ? "D" : i < 9 ? "M" : "F", grid: "1:1" } })) })),
  });
  const ids = (a, b) => [...Array(b - a + 1)].map((_, i) => a + i);
  await t("F1 試合の応答から先発を取り出す(11人・番号がそろうチームだけ)・保存の一覧(新しい順・同じ試合は置き換え・最大3件)", () => {
    const c = pl.compactLineupsOf(mkFx(100, "2026-12-10T15:00:00Z", 39, [1, ids(1, 11), "4-3-3"], [2, ids(21, 31), "4-4-2"]));
    assert.deepStrictEqual(c.teams.map((x) => [x.teamId, x.formation, x.xi.length]), [[1, "4-3-3", 11], [2, "4-4-2", 11]]);
    assert.deepStrictEqual(c.teams[0].xi[0], [1, "G", "1:1", "P1"]);
    const bad = mkFx(101, "2026-12-10T15:00:00Z", 39, [1, ids(1, 10), "4-3-3"], [2, [21, 21, 23, 24, 25, 26, 27, 28, 29, 30, 31], "4-4-2"]);
    assert.strictEqual(pl.compactLineupsOf(bad), null, "10人・番号の重複を使った");
    let list = [];
    for (const [f, d] of [[1, "2026-11-01"], [2, "2026-11-08"], [3, "2026-11-15"], [4, "2026-11-22"]]) list = pl.mergeTeamLineups(list, { f, d: `${d}T15:00:00Z`, l: 39, fm: "4-3-3", xi: ids(1, 11).map((id) => [id, "M", null, "x"]) });
    assert.deepStrictEqual(list.map((e) => e.f), [4, 3, 2]);
    list = pl.mergeTeamLineups(list, { f: 3, d: "2026-11-15T15:00:00Z", l: 39, fm: "3-5-2", xi: ids(1, 11).map((id) => [id, "M", null, "x"]) });
    assert.strictEqual(list.find((e) => e.f === 3).fm, "3-5-2");
  });
  await t("F2 欠場: その試合の情報(欠場 = 外す・Questionable = 印だけ)/ まだ無ければ直前の試合の負傷者(出場停止は除く)/ 何も無ければ none", () => {
    const ko = Date.parse("2026-12-13T15:00:00Z");
    const inj = [
      { player: { id: 4, type: "Missing Fixture", reason: "Knee Injury" }, fixture: { id: 200, date: "2026-12-13T15:00:00Z" } },
      { player: { id: 11, type: "Missing Fixture", reason: "Red Card Suspension" }, fixture: { id: 200, date: "2026-12-13T15:00:00Z" } },
      { player: { id: 9, type: "Questionable", reason: "Illness" }, fixture: { id: 200, date: "2026-12-13T15:00:00Z" } },
    ];
    const a = pl.unavailableOf(inj, 200, ko);
    assert.deepStrictEqual([[...a.out].sort((x, y) => x - y), [...a.doubtful], a.basis], [[4, 11], [9], "fixture"]);
    const b = pl.unavailableOf(inj.map((r) => ({ ...r, fixture: { id: 150, date: "2026-12-09T15:00:00Z" } })), 200, ko);
    assert.deepStrictEqual([[...b.out], [...b.doubtful], b.basis], [[4], [9], "recent"], "直前の試合の出場停止を、次の試合にも数えた");
    assert.strictEqual(pl.unavailableOf([], 200, ko).basis, "none");
  });
  await t("F3 予想スタメン: 同じ大会の直近の先発が土台・欠場の枠は 2つ前・3つ前の先発 → 選手索引(同じ役割・出場時間)の順で埋める・埋まらなければ空ける・45日より古い先発は使わない", () => {
    const xi = (a) => a.map((id, i) => [id, i === 0 ? "G" : i < 5 ? "D" : i < 9 ? "M" : "F", null, "P" + id]);
    const L = [
      { f: 3, d: "2026-12-10T19:00:00Z", l: 48, fm: "4-4-2", xi: xi([1, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39]) },
      { f: 2, d: "2026-12-06T15:00:00Z", l: 39, fm: "4-3-3", xi: xi(ids(1, 11)) },
    ];
    const ko = Date.parse("2026-12-13T15:00:00Z");
    const p = pl.predictXI({ lineups: L, kickoffMs: ko, leagueId: 39, unavailable: { out: new Set([2, 10]), doubtful: new Set([6]) },
      players: [{ id: 50, name: "F50", position: "Attacker", minutes: 900, recent5Minutes: 70 }, { id: 51, name: "F51", position: "Attacker", minutes: 1200, recent5Minutes: 20 }] });
    assert.strictEqual(p.basedOn.fixtureId, 2, "同じ大会の先発を土台にしていない"); assert.strictEqual(p.formation, "4-3-3");
    assert.deepStrictEqual(p.xi.map((x) => [x.id, x.from]).filter(([id]) => [30, 38, 39, 50].includes(id)), [[30, "prev"], [38, "prev"]]);
    assert.strictEqual(p.xi.find((x) => x.id === 6).doubtful, true);
    const p2 = pl.predictXI({ lineups: [L[1]], kickoffMs: ko, leagueId: 39, unavailable: { out: new Set([10]), doubtful: new Set() }, players: [{ id: 50, name: "F50", position: "Attacker", minutes: 900, recent5Minutes: 70 }, { id: 51, name: "F51", position: "Attacker", minutes: 1200, recent5Minutes: 20 }] });
    assert.deepStrictEqual(p2.xi.find((x) => x.from === "index"), { id: 50, name: "F50", pos: "F", from: "index" }, "直近の出場時間の長い選手で埋めていない");
    const p3 = pl.predictXI({ lineups: [L[1]], kickoffMs: ko, leagueId: 39, unavailable: { out: new Set([10]), doubtful: new Set() }, players: [] });
    assert.strictEqual(p3.xi.length, 10); assert.strictEqual(p3.unfilled, 1, "誰かを作り出した");
    assert.strictEqual(pl.predictXI({ lineups: [L[1]], kickoffMs: ko + 50 * 86400000, leagueId: 39 }), null, "45日より古い先発を使った");
    const cp = pl.compactPrediction(p);
    assert.deepStrictEqual(cp.xi[0], [1, "G", "l", 0, "P1"]); assert.deepStrictEqual([cp.rep, cp.unf, cp.ub, cp.base.f], [2, 0, "none", 2]);
  });
  await t("F4 先発11人の評価点は8人以上に評価点があるときだけ・答え合わせの「11人中◯人」(番号・[番号]・{id} のどれでも)", () => {
    const rm = new Map(ids(1, 11).map((id) => [id, 7]));
    assert.strictEqual(pl.xiRatingOf(ids(1, 11), rm), 7);
    assert.strictEqual(pl.xiRatingOf([...ids(1, 7), 90, 91, 92, 93], rm), null, "7人しか評価点が無いのに出した");
    assert.deepStrictEqual(pl.lineupHits(ids(1, 11).map((id) => ({ id })), [...ids(1, 9), 40, 41]), { hits: 9, predicted: 11 });
    assert.deepStrictEqual(pl.lineupHits(ids(1, 11).map((id) => [id]), ids(1, 11)), { hits: 11, predicted: 11 });
    assert.strictEqual(pl.lineupHits(ids(1, 11), ids(1, 10)), null);
  });
  await t("F5 直前の観測: 確定スタメンの番号・予想との一致・先発の評価点。重みが 0 の間は期待得点を朝のまま(1ビットも変えない)・0 でなければ計算し直して直前版に使う", () => {
    const resp = { response: [{ team: { id: 1, name: "A" }, formation: "4-3-3", startXI: ids(1, 11).map((id) => ({ player: { id, name: "P" + id } })) }, { team: { id: 2, name: "B" }, formation: "4-4-2", startXI: ids(21, 31).map((id) => ({ player: { id, name: "Q" + id } })) }] };
    const lu = lw.extractLineups(resp, 1, 2, "A", "B");
    assert.deepStrictEqual([lu.available, lu.home.ids.length, lu.away.ids.length], [true, 11, 11]);
    const rm = new Map([...ids(1, 11).map((id) => [id, 7.0]), ...ids(21, 31).map((id) => [id, 6.5])]);
    const ws = { ...pm.EXTENDED_DEFAULT_WEIGHTS, marketBlend: 0.8, rho: 0.07 };
    const feats = pm.computeMatchFeatures({ formScore: 0.6 }, { formScore: 0.1 }, null);
    const morning = pm.predictOutcomeV2(feats, ws);
    const rec = { homeLambda: morning.homeLambda, awayLambda: morning.awayLambda, features: feats, weightsSnapshot: ws, predictedLineup: { home: { xi: [...ids(1, 10), 99].map((id) => [id]) } } };
    const x0 = lw.preKickXiOf(rec, lu, rm);
    assert.deepStrictEqual(x0.hits, { home: { hits: 10, predicted: 11 } }); assert.deepStrictEqual(x0.ratings, { home: 7, away: 6.5 });
    assert.strictEqual(x0.lambdas, null, "重みが 0 なのに期待得点を計算し直した");
    const fresh = { homePct: 50, drawPct: 25, awayPct: 25 };
    const pkA = lw.buildPreKick({ record: rec, lineups: lu, freshImplied: fresh, oddsSource: { kind: "single" }, nowMs: Date.now(), xi: x0 });
    const pkB = lw.buildPreKick({ record: rec, lineups: lu, freshImplied: fresh, oddsSource: { kind: "single" }, nowMs: Date.now() });
    assert.deepStrictEqual(pkA.blended, pkB.blended, "重みが 0 なのに直前版が変わった");
    const rec2 = { ...rec, weightsSnapshot: { ...ws, xiRatingSensitivity: 0.3 } };
    const x1 = lw.preKickXiOf(rec2, lu, rm);
    assert.ok(x1.lambdas && x1.lambdas.xiRatingDiff === 0.5 && x1.lambdas.home > morning.homeLambda && x1.lambdas.away < morning.awayLambda, JSON.stringify(x1.lambdas));
    const pkC = lw.buildPreKick({ record: rec2, lineups: lu, freshImplied: fresh, oddsSource: { kind: "single" }, nowMs: Date.now(), xi: x1 });
    assert.ok(pkC.blended.probs.home > pkB.blended.probs.home, "計算し直した期待得点が直前版に入っていない");
    assert.deepStrictEqual(pkC.xi.lambdas, x1.lambdas);
    // 差し替え(昇格)の予想スコア・試合内容も、計算し直した期待得点から
    const recP = { ...rec2, kickoff: new Date(Date.now() + 3600e3).toISOString(), preKick: pkC, content: { v: 1 } };
    const promoted = lw.applyPromotion(recP, { nowMs: Date.now() });
    assert.ok(promoted && promoted.content && Math.abs(promoted.content.raw.exp - Math.round((x1.lambdas.home + x1.lambdas.away) * 1000) / 1000) < 0.002, JSON.stringify(promoted && promoted.content && promoted.content.raw));
  });

  console.log("■ G. 得点者の予想・先制点・前半/後半・採点・30日の集計");
  // 選手索引(合成): 役割ごとの本当の90分あたりの得点 FW 0.35 / MF 0.1 / DF 0.03
  const indexPlayers = (() => {
    const r = rng(5); const out = []; let id = 1;
    const pois = (l) => { let k = 0, p = Math.exp(-l), s = p; const u = r(); while (u > s && k < 60) { k++; p *= l / k; s += p; } return k; };
    for (let tm = 0; tm < 60; tm++) for (const [pos, rate, n] of [["Goalkeeper", 0, 2], ["Defender", 0.03, 6], ["Midfielder", 0.1, 6], ["Attacker", 0.35, 4]]) {
      for (let i = 0; i < n; i++) { const n90 = 5 + r() * 15; out.push({ id: id++, name: `X${id}`, teamEn: `Team${tm}`, position: pos, minutes: Math.round(n90 * 90), goals: pois(rate * n90), appearances: Math.ceil(n90) + 2, lineups: Math.ceil(n90) }); }
    }
    return out;
  })();
  await t("G1 役割ごとの90分あたりの得点と、出場の少ない選手を寄せる強さは選手索引の実測から(3〜40試合ぶん)", () => {
    const pr = sm.positionRates(indexPlayers);
    assert.ok(Math.abs(pr.F - 0.35) < 0.05 && Math.abs(pr.M - 0.1) < 0.03 && Math.abs(pr.D - 0.03) < 0.02, JSON.stringify(pr));
    for (const pos of ["G", "D", "M", "F"]) assert.ok(pr.k[pos] >= 3 && pr.k[pos] <= 40, `${pos} ${pr.k[pos]}`);
    assert.strictEqual(sm.positionRates([]).F, null);
  });
  await t("G2 得点しそうな選手: 予想スタメンの選手だけ・上位3人・選手の期待得点の合計はチームの期待得点を超えない・材料が足りなければ出さない", () => {
    const team = indexPlayers.filter((p) => p.teamEn === "Team3");
    const posCode = { Goalkeeper: "G", Defender: "D", Midfielder: "M", Attacker: "F" };
    const xi = [team.find((p) => p.position === "Goalkeeper"), ...team.filter((p) => p.position === "Defender").slice(0, 4), ...team.filter((p) => p.position === "Midfielder").slice(0, 4), ...team.filter((p) => p.position === "Attacker").slice(0, 2)].map((p) => ({ id: p.id, name: p.name, pos: posCode[p.position] }));
    const rates = sm.positionRates(indexPlayers);
    const list = sm.teamScorers({ lambda: 1.6, xi, players: team, posRates: rates });
    if (team.reduce((s, p) => s + p.goals, 0) >= sm.TEAM_MIN_GOALS) {
      assert.ok(Array.isArray(list) && list.length === 3); assert.ok(list.every((s) => xi.some((x) => x.id === s.id)), "スタメン外の選手を出した");
      assert.ok(list[0].pct >= list[1].pct && list[1].pct >= list[2].pct);
      const all = sm.teamScorers({ lambda: 1.6, xi, players: team, posRates: rates });
      assert.ok(all.reduce((s, x) => s + x.xg, 0) <= 1.6 + 1e-9);
    }
    assert.strictEqual(sm.teamScorers({ lambda: 1.6, xi: xi.slice(0, 8), players: team, posRates: rates }), null, "スタメンの8人しか分からないのに出した");
    assert.strictEqual(sm.teamScorers({ lambda: 1.6, xi, players: team.map((p) => ({ ...p, goals: 0 })), posRates: rates }), null, "チームの得点が0なのに出した");
  });
  await t("G3 先制点(3つの合計は100%)・前半/後半(前半の割合が測れていなければ出さない)", () => {
    const fg = sm.firstGoalOf(1.5, 1.0);
    assert.ok(Math.abs(fg.homePct + fg.awayPct + fg.nonePct - 100) <= 0.2); assert.ok(fg.homePct > fg.awayPct);
    assert.strictEqual(sm.firstGoalOf(NaN, 1), null);
    const hv = sm.halvesOf(1.5, 1.0, 0.44); assert.ok(Math.abs(hv.firstExp - 1.1) < 1e-9 && hv.secondGoalPct > hv.firstGoalPct);
    assert.strictEqual(sm.halvesOf(1.5, 1.0, null), null);
  });
  await t("G4 採点: 得点の事実(オウンゴール・PK失敗・延長は選手の得点に数えない)・先制点・前半/後半・90分の得点と合わない試合は採点しない", () => {
    const fx = { events: [
      { type: "Goal", detail: "Normal Goal", team: { id: 1 }, player: { id: 10 }, time: { elapsed: 45, extra: 2 } },
      { type: "Goal", detail: "Own Goal", team: { id: 2 }, player: { id: 99 }, time: { elapsed: 60 } },
      { type: "Goal", detail: "Missed Penalty", team: { id: 1 }, player: { id: 11 }, time: { elapsed: 70 } },
      { type: "Goal", detail: "Normal Goal", team: { id: 2 }, player: { id: 20 }, time: { elapsed: 105 } },
      { type: "Card", detail: "Yellow Card", team: { id: 1 }, player: { id: 3 }, time: { elapsed: 12 } },
    ] };
    const facts = sm.goalFactsOf(fx, 1, 2);
    assert.deepStrictEqual([[...facts.scorerIds], facts.first, facts.firstHalfGoals, facts.secondHalfGoals, facts.goals], [[10], "home", 1, 1, 2]);
    const view = { home: [{ id: 10, pct: 40 }, { id: 12, pct: 20 }], away: [{ id: 20, pct: 30 }], firstGoal: { homePct: 50, awayPct: 30, nonePct: 20 }, halves: { firstGoalPct: 60, secondGoalPct: 70 } };
    const sc = sm.scoreScorerView(view, facts, 2);
    assert.deepStrictEqual([sc.scorers.top1, sc.scorers.top3, sc.scorers.scored, sc.firstGoal.hit, sc.firstGoal.actual], [1, 1, [10], 1, "home"]);
    assert.ok(Math.abs(sc.scorers.brierSum - (0.36 + 0.04 + 0.09)) < 1e-9);
    assert.strictEqual(sm.scoreScorerView(view, facts, 3), null, "得点の数が合わない試合を採点した");
    assert.deepStrictEqual(sm.goalFactsOf({ events: [] }, 1, 2).first, "none");
    assert.strictEqual(sm.goalFactsOf({}, 1, 2), null);
  });
  await t("G5 30日の集計: 予想スタメンの平均・上位3人に得点者・確率の当てはまり・先制点・窓の外と形の悪い記録は数えない", () => {
    const now = Date.parse("2026-12-20T00:00:00Z");
    const recs = [
      { resolved: true, resolvedAt: "2026-12-19T00:00:00Z", lineupCheck: { home: { hits: 9, predicted: 11 }, away: { hits: 8, predicted: 11 } },
        scorers: { home: [{ id: 1, pct: 40 }, { id: 2, pct: 20 }], away: [{ id: 3, pct: 30 }] },
        scorerCheck: { scorers: { n: 3, brierSum: 0.6, top1: 1, top3: 1, scored: [1] }, firstGoal: { brier: 0.3, hit: 1 }, halves: { brierFirst: 0.1, brierSecond: 0.2 } } },
      { resolved: true, resolvedAt: "2026-12-18T00:00:00Z", lineupCheck: { home: { hits: 11, predicted: 11 }, away: { hits: 12, predicted: 11 } },
        scorers: { home: [{ id: 5, pct: 10 }] }, scorerCheck: { scorers: { n: 1, brierSum: 0.01, top1: 0, top3: 0, scored: [] }, firstGoal: { brier: 0.9, hit: 0 } } },
      { resolved: true, resolvedAt: "2026-10-01T00:00:00Z", lineupCheck: { home: { hits: 1, predicted: 11 } } },
    ];
    const s = vc.summarizeV105Checks(recs, { nowMs: now });
    assert.deepStrictEqual(s.lineup, { teams: 3, avgHits: 9.33, hitSharePct: 84.8, fullElevenTeams: 1 });
    assert.deepStrictEqual([s.scorers.matches, s.scorers.players, s.scorers.top3Pct, s.scorers.top1Pct, s.scorers.meanPredPct, s.scorers.scoredPct], [2, 4, 50, 50, 25, 25]);
    assert.deepStrictEqual([s.firstGoal.n, s.firstGoal.hitPct], [2, 50]); assert.strictEqual(s.halves.n, 1);
    assert.deepStrictEqual(vc.summarizeV105Checks([], { nowMs: now }).lineup, { teams: 0 });
  });

  console.log("■ H. つなぎ込み(毎日の学習・サーバー・会話の道具・画面)と訳");
  const srvSrc = fs.readFileSync(findUp("server.js"), "utf8");
  const toolsSrc = fs.readFileSync(srcPath("discuss", "tools.js"), "utf8");
  const html = fs.readFileSync(findUp("index.html"), "utf8");
  await t("H1 毎日の学習: ③ で表・目次を1回だけ読む・事情と Elo・予想スタメン・先発の評価点・監督交代・得点者を記録に残す・② で先発を保存し答え合わせ・写しから名簿を外す", () => {
    for (const re of [
      /async function loadV105Once\(\)/, /contextFeatures\.liveMatchContext\(\{/, /\.\.\.v105Ctx\.home, xiRating: xiRatingsNow\.home, managerNew: mgrH \}/,
      /predictedLineup: \{\s*home: predictedLineupMod\.compactPrediction\(lineupPred\.home\)/, /record\.scorers = sv;/,
      /compactActual = await saveLineupsOfFixture\(fx\);/, /record\.lineupCheck = chk;/, /record\.scorerCheck = sc;/,
      /const recentCopy = record\.predictedLineup \? \(\(\) => \{ const c = \{ \.\.\.record \}; delete c\.predictedLineup; return c; \}\)\(\) : record;/,
      /recentRecordsShared = recentRecordsShared\.map\(\(r\) => contextFeatures\.enrichRecordFeatures\(r, v105\.feat\.map\)\);/,
      /upstashSetJSON\(v105Checks\.V105_CHECKS_KEY, doc\)/, /async function managerNewOf\(teamId, kickoffMs\)/,
    ]) assert.ok(re.test(djSrc), "毎日の学習に無い: " + re);
    // 先発の道具は答え合わせ(②)より前で宣言している(const の宣言より前に使うと止まる)
    assert.ok(djSrc.indexOf("const xiListCache = new Map();") < djSrc.indexOf("compactActual = await saveLineupsOfFixture(fx);"));
    assert.ok(djSrc.indexOf("const v105LineupToday = {") < djSrc.indexOf("v105LineupToday.lineupChecked++"));
    assert.ok(djSrc.indexOf("const managerStats = {") < djSrc.indexOf("managerStats.known++"));
  });
  await t("H2 サーバー: その場の分析は Elo とダービーだけ(日程の決まっていない事情は使わない)・予想カードに lineup / scorers・AIの反省に v105Checks・直前の観測で確定スタメンを照合", () => {
    assert.ok(/const v105Of = \(c\) => \(\{ ownElo: c\.ownElo \?\? null, derby: c\.derby \?\? null \}\);/.test(srvSrc));
    assert.ok(/lineup: lineupViewOf\(record\),\s*scorers: scorersViewOf\(record\),/.test(srvSrc));
    assert.ok(/v105Checks: v105ChecksView,/.test(srvSrc));
    assert.ok(/xiPk = lineupWatchLib\.preKickXiOf\(rec, lineups, ratingById\);/.test(srvSrc));
    assert.ok(/playersOfTeam: async \(teamId, nameHint\) => \{ await ensurePlayerIndexLoaded\(\); return teamKnowledge\.playersForTeam\(teamId, nameHint\); \},/.test(srvSrc));
  });
  await t("H3 会話の道具: 1試合では得点者・予想スタメン・答え合わせ / 一覧では得点者を載せない(1件の長さを保つ)", () => {
    const tools = require(srcPath("discuss", "tools.js"));
    assert.ok(/delete out\.scorers;/.test(toolsSrc) && /out\.predictedLineup = p\.lineup \?/.test(toolsSrc));
    if (typeof tools.compactPredictionEntry === "function") {
      const p = { fixtureId: 1, home: { name: "A" }, away: { name: "B" }, predictedWinner: "home", scorers: { home: [{ name: "X", pct: 40 }], away: [], firstGoal: { homePct: 50, awayPct: 30, nonePct: 20 }, halves: null }, lineup: { home: { formation: "4-3-3", players: [{ name: "X" }], basedOn: "2026-12-10" }, away: null, check: null, confirmed: null } };
      const full = tools.compactPredictionEntry(p, { full: true });
      assert.strictEqual(full.scorers.homeJa, "X(40%)"); assert.deepStrictEqual(full.predictedLineup.home.players, ["X"]);
      assert.strictEqual(tools.compactPredictionEntry(p, { list: true }).scorers, undefined);
    }
  });
  await t("H4 画面: 「くわしく見る」の中に得点の見込みと予想スタメン(試合内容の見立ての下)・AIの反省の数字の列に 10件以上から", () => {
    assert.ok(html.includes("${predScenarioLineHtml(p)}${predGoalsBlockHtml(p)}${predLineupBlockHtml(p)}${predFreshnessLineHtml(p)}"));
    assert.ok(/function predGoalsBlockHtml\(p\) \{/.test(html) && /function predLineupBlockHtml\(p\) \{/.test(html));
    assert.ok(/Number\(v5\.lineup\.teams\) >= 10/.test(html) && /Number\(v5\.scorers\.matches\) >= 10/.test(html));
    // 埋められなかった枠は、空けたまま「分からない」と書く(11人に満たない列を黙って出さない)
    assert.ok(html.includes("const unf = unfN !== null && unfN > 0 ? `<div class=\"value-note v105-xi-unf\"><span>あと${unfN}人は分かりません(直近の先発と選手のデータで埋められなかった枠)</span></div>` : \"\";") && html.includes("${list}${unf}</div>"), "埋められなかった枠を書いていない");
    // 名前は必ずエスケープしてから出す(提供元の文字列)
    assert.ok(/escapeHtml\(String\(x\.name \|\| ""\)\)/.test(html) && /escapeHtml\(String\(x\.name \|\| "\?"\)\)/.test(html));
  });
  // 訳(画面に組み込みの辞書 + 言語パック)
  const scriptsOf = (h) => { const re = /<script(?![^>]*\bsrc=)([^>]*)>([\s\S]*?)<\/script>/g; const out = []; let mm; while ((mm = re.exec(h))) { if (/application\/(ld\+)?json/.test(mm[1])) continue; out.push(mm[2]); } return out; };
  const ENGINE_SRC = scriptsOf(html).find((c) => c.includes("var X = {};") && c.includes("function add(map)"));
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
    }
  };
  await t("H5 新しい文が3言語で日本語を残さずに訳せる(特徴量・重み・外れ/当たり理由・綱引き・画面)", () => {
    for (const k of pm.V105_FEATURE_KEYS) assertTranslated(pm.FEATURE_LABELS_JA[k]);
    for (const k of ["ownEloSensitivity", "restSensitivity", "euroLoadSensitivity", "stakesSensitivity", "managerNewSensitivity", "xiRatingSensitivity", "derbySumSensitivity"]) assertTranslated(pm.WEIGHT_LABELS_JA[k]);
    for (const k of pm.V105_FEATURE_KEYS) { assertTranslated(pm.FAILURE_REASON_LABELS_JA[`${k}_overweighted`]); assertTranslated(pm.FAILURE_REASON_LABELS_JA[`${k}_underweighted`]); assertTranslated(pm.SUCCESS_REASON_LABELS_JA[`${k}_worked`]); }
    for (const [ja, nums] of [
      ["休養日数の差(0.43)を根拠に予想しましたが、実際の結果(ホーム勝利)はそれを裏付けませんでした。", ["0.43"]],
      ["✓ 地力(自前Elo)の重要度を少し強めました", []], ["✓ ダービー・伝統の一戦の総得点への影響を大きく弱めました", []],
      ["自社の記録で今日採用した重みは、過去試合33000件で悪化したため取り消しました(LogLoss 1.0167→1.0249・的中率の変化 -0.4pt/許容は LogLoss +0.002 まで・的中率 −0.5pt まで)。過去試合での調整は、取り消したあとの重みから行います。", [33000, "1.0249", "0.002"]],
      ["自社の記録で今日採用した重みを過去試合33000件で確かめ、悪化していないことを確認しました(LogLoss 1.0167→1.0150・的中率の変化 +0.1pt)。", [33000, "1.0150"]],
      ["過去試合の検証の期間が300件で、確認に必要な1000件に達していないため、自社の記録で採用した重みの確認は行っていません。", [300, 1000]],
      ["自社の記録で学んだ重みの取り消し(過去試合で悪化)", []],
      ["候補は関門を通りましたが、今日の過去試合での確認(④-b)はすでに終わっているため、採用は次の学習に持ち越しました(自社の記録で学んだ重みは、過去試合でも悪化しないことを確かめてから使います)。", []],
      ["得点の見込み", []], ["予想と同じ期待得点から計算", []], ["先制点(どちらが先に取るか)", []], ["前半に得点", []], ["後半に得点", []],
      ["得点しそうな選手は、予想スタメンの選手の今季の得点と出場時間から、1点以上取る確率を計算しています。", []], ["✓ = 試合で得点した選手", []],
      ["予想スタメン", []], ["先発の的中", []], ["確定スタメンとの一致", []], ["出場が不確か", []], ["直近の先発をもとに、欠場の選手を外して作った予想です。", []],
      ["あと2人は分かりません(直近の先発と選手のデータで埋められなかった枠)", [2]],
      ["怪我人の情報を取得できなかったチームは、直近の先発のままです。", []], ["選手のデータが足りないため出していません", []], ["直近の先発が分からないため出していません", []],
      ["予想スタメンの的中(平均)", []], ["(120チーム・直近30日)", [120]], ["得点者の予想(上位3人に得点者)", []], ["(80試合・直近30日)", [80]], ["当たり", []],
    ]) assertTranslated(ja, nums);
  });
  console.log(`\n=== 結果: ${pass}件成功 / ${fail}件失敗 ===`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
