"use strict";
/**
 * learning/scoreShape.js — v108(2026年12月24日): スコアの形の測定(見込みと実際を、スコアごとに比べる)
 * ----------------------------------------------------------------------------
 * 利用者の指示(12/24):「未来では確実に点数まで当てれるようなアップデート」「副作用がなくて」。
 *
 * ■ 何を測るか
 *   AI のスコアの分布は「2チームの得点がポアソン分布に従う」という形(+ 0-0・1-0・0-1・1-1 の補正)で作っている。
 *   総得点の水準(v107)が合っても、分布の「形」が実際とずれていれば、スコアの読みはそこで頭打ちになる
 *   (たとえば 1-1 が見込みより多い・3点差以上が見込みより少ない、など)。
 *   そこで、答え合わせ済みの試合で、スコアごとに
 *     見込みの合計(その試合の分布が、そのスコアに与えていた確率を足したもの)と、実際に起きた数
 *   を並べ、ずれの大きさ(実際 ÷ 見込み)と、偶然で説明できるか(z)を出す。総得点ごと・得点差ごとの表も同じように作る。
 *
 * ■ 約束
 *   ・測るだけ。予想にも表示にも使わない(補正を入れるかどうかは、この測定で、ずれが偶然でないと分かってから決める)。
 *   ・3つの分布を別々に測る: current = いまの作り方 / level = 総得点の見込みを合わせた分布 / shown = 予想のときに実際に表示していた分布(v107 以降の記録)。
 *   ・level は、その試合を見ずに学習した総得点(前向きの検証の値)で作った分布で測る(自分の答えを見て合わせた値で測らない)。
 *   ・件数の少ないマスは、ずれが大きく見えやすい。z は「そのマスだけを見たとき」の値で、マスをたくさん見れば、偶然でも |z| が 2 を超えるものが出る
 *     (30マスなら 1〜2個)。読むときは、同じ向きのずれが晩をまたいで続くかを見る。
 */
const { scoreGrid } = require("./predictionModel");

const VERSION = 1;
const CAP = 4;          // 0〜4点は1点ごと。どちらかが5点以上は「その他」
const GRID_MAX = 10;    // 分布を計算する上限(1チーム10点まで。それより上の確率は無視できる大きさ)
const OTHER = "other";
const TOTAL_KEYS = ["0", "1", "2", "3", "4", "5", "6+"];
const MARGIN_KEYS = ["A3+", "A2", "A1", "D", "H1", "H2", "H3+"]; // ホームの得点 − アウェイの得点(A = アウェイが多い・D = 引き分け・H = ホームが多い)
const MARGIN_LABEL_JA = { "A3+": "アウェイの3点差以上の勝ち", A2: "アウェイの2点差の勝ち", A1: "アウェイの1点差の勝ち", D: "引き分け", H1: "ホームの1点差の勝ち", H2: "ホームの2点差の勝ち", "H3+": "ホームの3点差以上の勝ち" };

const fin = (x) => typeof x === "number" && Number.isFinite(x);
const r2 = (x) => (fin(x) ? Math.round(x * 100) / 100 : null);
const r3 = (x) => (fin(x) ? Math.round(x * 1000) / 1000 : null);

const cellKey = (h, a) => (h <= CAP && a <= CAP ? `${h}-${a}` : OTHER);
const totalKey = (h, a) => (h + a >= 6 ? "6+" : String(h + a));
const marginKey = (h, a) => { const d = h - a; return d >= 3 ? "H3+" : d === 2 ? "H2" : d === 1 ? "H1" : d === 0 ? "D" : d === -1 ? "A1" : d === -2 ? "A2" : "A3+"; };

const bucket = () => ({ exp: 0, varSum: 0, obs: 0 });
function emptyTable() { return { n: 0, cells: new Map(), totals: new Map(), margins: new Map() }; }
function create() { return { current: emptyTable(), level: emptyTable(), shown: emptyTable() }; }

/**
 * 1試合ぶんを表に足す。(lh, la, rho) = その試合の分布、(h, a) = 実際のスコア。数として使えない値は足さない(false を返す)。
 */
function add(table, lh, la, rho, h, a) {
  if (!table || !fin(lh) || !fin(la) || !(lh > 0) || !(la > 0)) return false;
  if (!Number.isInteger(h) || !Number.isInteger(a) || h < 0 || a < 0) return false;
  // その試合の分布(1チーム 10点までのマス。scoreGrid が、上限で切った分を合計1に直して返す)
  const g = scoreGrid(lh, la, GRID_MAX, fin(rho) ? rho : 0);
  // マス・総得点・得点差ごとにまとめる
  const pc = new Map(), pt = new Map(), pm = new Map();
  let total = 0;
  for (let i = 0; i <= GRID_MAX; i++) {
    for (let j = 0; j <= GRID_MAX; j++) {
      const p = g[i][j];
      if (!(p > 0)) continue;
      total += p;
      const ck = cellKey(i, j), tk = totalKey(i, j), mk = marginKey(i, j);
      pc.set(ck, (pc.get(ck) || 0) + p); pt.set(tk, (pt.get(tk) || 0) + p); pm.set(mk, (pm.get(mk) || 0) + p);
    }
  }
  if (!(total > 0.5)) return false; // 分布を作れなかった(どのマスも 0)
  const put = (dst, src, actualKey) => {
    for (const [k, p] of src) {
      let b = dst.get(k); if (!b) { b = bucket(); dst.set(k, b); }
      b.exp += p; b.varSum += p * (1 - p);
    }
    let b = dst.get(actualKey); if (!b) { b = bucket(); dst.set(actualKey, b); }
    b.obs++;
  };
  put(table.cells, pc, cellKey(h, a));
  put(table.totals, pt, totalKey(h, a));
  put(table.margins, pm, marginKey(h, a));
  table.n++;
  return true;
}

/** 予想のときに実際に表示していた分布(content.sp。v107 以降の記録)で測る。途中で止められる計算 */
function* addShownGen(acc, records) {
  let seen = 0;
  for (const r of records || []) {
    const sc = r && r.actualScore, c = r && r.content;
    if (!sc || !c || !(c.v >= 2) || !c.sp) continue;
    if ((++seen & 127) === 0) yield; // 切れ目
    add(acc.shown, c.sp.lh, c.sp.la, c.sp.rho, sc.home, sc.away); // スコアは、整数の「数」だけを数える(add が確かめる。null を 0 と読まない)
  }
  return acc;
}
/**
 * いまの作り方の分布で測る(総得点のモデルが採用されていない晩 = 水準を合わせた分布との比較が走らない晩に使う)。
 * @param {Map} bases matchContent.prepareBasesGen の結果(記録 → いまの ρ で解き直した整合版)
 * @param {(record, base) => {lh, la, rho}} paramsOf いまの作り方の分布の中身(matchContent.currentParamsOf)
 */
function* addCurrentGen(acc, records, bases, paramsOf) {
  let seen = 0;
  if (!bases || typeof bases.get !== "function" || typeof paramsOf !== "function") return acc;
  for (const r of records || []) {
    const base = bases.get(r);
    const sc = r && r.actualScore;
    if (!base || !sc) continue;
    if ((++seen & 127) === 0) yield; // 切れ目
    const p = paramsOf(r, base);
    if (p) add(acc.current, p.lh, p.la, p.rho, sc.home, sc.away);
  }
  return acc;
}

function rowsOf(map, order, labelOf) {
  const keys = order ? order.filter((k) => map.has(k)) : [...map.keys()].sort((x, y) => (map.get(y).exp - map.get(x).exp) || (x < y ? -1 : 1));
  return keys.map((k) => {
    const b = map.get(k);
    const sd = Math.sqrt(Math.max(0, b.varSum));
    return {
      key: k, ...(labelOf ? { labelJa: labelOf(k) } : {}),
      expected: r2(b.exp), actual: b.obs,
      ratio: b.exp > 0 ? r3(b.obs / b.exp) : null,   // 実際 ÷ 見込み(1 より大きい = 見込みより多く起きた)
      z: sd > 0 ? r2((b.obs - b.exp) / sd) : null,    // 偶然のぶれ何個ぶんか(そのマスだけを見たとき)
    };
  });
}
function tableOut(t) {
  if (!t || !t.n) return { n: 0, cells: [], totals: [], margins: [] };
  return {
    n: t.n,
    cells: rowsOf(t.cells, null, null),
    totals: rowsOf(t.totals, TOTAL_KEYS, null),
    margins: rowsOf(t.margins, MARGIN_KEYS, (k) => MARGIN_LABEL_JA[k] || k),
  };
}
/** いちばん大きいずれ(|z|)を、開示用に3つまで */
function largestOf(out, minExpected) {
  const all = [];
  for (const part of ["cells", "totals", "margins"]) for (const row of out[part] || []) {
    if (row.z === null || !(row.expected >= minExpected)) continue;
    all.push({ table: part, key: row.key, expected: row.expected, actual: row.actual, ratio: row.ratio, z: row.z });
  }
  return all.sort((x, y) => Math.abs(y.z) - Math.abs(x.z)).slice(0, 3);
}

/** 開示用のまとめ(純関数) */
function summarize(acc, opts) {
  const o = opts || {};
  const tables = { current: tableOut(acc && acc.current), level: tableOut(acc && acc.level), shown: tableOut(acc && acc.shown) };
  const minExpected = fin(o.minExpected) ? o.minExpected : 20;
  return {
    v: VERSION, at: o.nowIso || new Date().toISOString(),
    available: tables.current.n > 0 || tables.level.n > 0 || tables.shown.n > 0,
    tables,
    largest: { current: largestOf(tables.current, minExpected), level: largestOf(tables.level, minExpected), shown: largestOf(tables.shown, minExpected) },
    noteJa: "スコアごとに「見込みの合計」と「実際に起きた数」を並べた表です(current = いまの作り方 / level = 総得点の見込みを合わせた分布 / shown = 予想のときに表示していた分布)。"
      + "ratio は 実際 ÷ 見込み、z は偶然のぶれ何個ぶんか。測るだけで、予想には使っていません。マスをたくさん見るので、|z| が 2 を超えるマスは偶然でも 1〜2個 出ます(同じ向きのずれが続くかを見ます)。",
  };
}

module.exports = { VERSION, CAP, TOTAL_KEYS, MARGIN_KEYS, cellKey, totalKey, marginKey, emptyTable, create, add, addShownGen, addCurrentGen, summarize };
