"use strict";
/**
 * v104.4(2026年12月2日)・多言語の総仕上げの検証
 * ----------------------------------------------------------------------------
 * 利用者のご指摘:「日本語以外の言語を選んだとき、細かい所がまだ日本語のままの所が多すぎる」。
 * 原因は5つあった。
 *   ① 訳が無い文が多かった(サーバーが作る学習の報告・理由・注意書き 約1,750件)
 *   ② 「数字が入る文」しか確かめておらず、「決まった言葉が入る文」(既定/前回・上昇/低下 など)を見落としていた
 *   ③ 部品をつないで作る文(「…、…、…ため。」「昨日より賢くなりました: …」)の部品が未訳だった
 *   ④ 中国語: 中国語で書かれた本文(回答AIの答え)を「日本語の残り」と数え、見出しごと訳さなかった
 *   ⑤ 画面の作り: 訳す前に日本語を途中で切る・Markdown の表をそのまま出す・見出しと本文が同じ文字のかたまり
 * このテストは、ブラウザを使わずに次を確かめる。
 *   A. 言語パック(i18n.<言語>.json)の中身が壊れていないこと
 *   B. 訳の仕組みの決まり(1つずつ、直す前に起きていた実例で)
 *   C. サーバーの関数に文を作らせ、3言語で日本語を残さずに訳せること(テストに文を書き写さない)
 *   D. 言い回しを改めた所(自信ランク「自信なし」・外部の予測)
 *   E. 試合ページ(/match/<id>)が4言語で出ること。日本語のページの文は変えていないこと
 *   F. 画面・サービスワーカー・マニフェスト・サーバーの直し
 *   G. いろいろな欄の実例(模擬世界の画面と、本番の保存データに実際に出ていた文)
 */
const assert = require("assert");
const path = require("path");
const fs = require("fs");
const vm = require("vm");
const S = process.env.SERVER_DIR || __dirname;
const findUp = (name) => (fs.existsSync(path.join(S, name)) ? path.join(S, name) : path.join(S, "..", name));
const HTML = fs.readFileSync(findUp("index.html"), "utf8");
const SERVER_SRC = fs.readFileSync(path.join(S, "server.js"), "utf8");

let pass = 0, fail = 0;
const t = (name, fn) => { try { fn(); pass++; console.log("  ✓ " + name); } catch (e) { fail++; console.log("  ✗ " + name + " — " + (e && e.stack ? e.stack.split("\n").slice(0, 4).join(" | ") : e)); } };

/** index.html の中のスクリプトを取り出す */
function scriptsOf(html) {
  const re = /<script(?![^>]*\bsrc=)([^>]*)>([\s\S]*?)<\/script>/g; const out = []; let m;
  while ((m = re.exec(html))) { if (/application\/(ld\+)?json/.test(m[1])) continue; out.push(m[2]); }
  return out;
}
const SCRIPTS = scriptsOf(HTML);
const ENGINE_SRC = SCRIPTS.find((c) => c.includes("var X = {};") && c.includes("function add(map)"));
const MAIN_SRC = SCRIPTS.reduce((a, b) => (b.length > a.length && b !== ENGINE_SRC ? b : a), "");
/** 本体のスクリプトから、宣言(const 名前 = { … } / [ … ])の右辺を、文字のまま取り出す */
function declSource(name) {
  const i = MAIN_SRC.search(new RegExp("\\n(?:const|let|var) " + name + " = "));
  if (i < 0) return null;
  const eq = MAIN_SRC.indexOf("=", i);
  let j = eq + 1; while (/\s/.test(MAIN_SRC[j])) j++;
  const open = MAIN_SRC[j], close = open === "{" ? "}" : "]";
  let depth = 0, k = j, inStr = null;
  for (; k < MAIN_SRC.length; k++) {
    const c = MAIN_SRC[k];
    if (inStr) { if (c === "\\") { k++; continue; } if (c === inStr) inStr = null; continue; }
    if (c === '"' || c === "'" || c === "`") { inStr = c; continue; }
    if (c === "/" && MAIN_SRC[k + 1] === "/") { k = MAIN_SRC.indexOf("\n", k); if (k < 0) break; continue; }
    if (c === "/" && MAIN_SRC[k + 1] === "*") { k = MAIN_SRC.indexOf("*/", k) + 1; continue; }
    if (c === open) depth++;
    else if (c === close) { depth--; if (depth === 0) break; }
  }
  return MAIN_SRC.slice(j, k + 1);
}
/** 本体のスクリプトから、関数の宣言(function 名前(…) { … })を、文字のまま取り出す */
function fnSource(name) {
  const i = MAIN_SRC.indexOf("\nfunction " + name + "(");
  assert.ok(i >= 0, "index.html に関数 " + name + " が無い");
  let k = MAIN_SRC.indexOf("{", MAIN_SRC.indexOf(")", i)), depth = 0, inStr = null, inTpl = 0;
  for (; k < MAIN_SRC.length; k++) {
    const c = MAIN_SRC[k];
    if (inStr) { if (c === "\\") { k++; continue; } if (c === inStr) inStr = null; continue; }
    if (c === '"' || c === "'") { inStr = c; continue; }
    if (c === "`") { // テンプレートの中は、対応する ` まで読み飛ばす(${ } の入れ子は数える)
      let d = 0; k++;
      for (; k < MAIN_SRC.length; k++) { const x = MAIN_SRC[k]; if (x === "\\") { k++; continue; } if (x === "$" && MAIN_SRC[k + 1] === "{") { d++; k++; continue; } if (x === "}" && d > 0) { d--; continue; } if (x === "`" && d === 0) break; }
      continue;
    }
    if (c === "/" && MAIN_SRC[k + 1] === "/") { k = MAIN_SRC.indexOf("\n", k); continue; }
    if (c === "{") depth++;
    else if (c === "}") { depth--; if (depth === 0) break; }
  }
  return MAIN_SRC.slice(i + 1, k + 1);
}
/** 翻訳の仕組み(ENGINE_SRC)の中の関数の宣言(  function 名前(…) { … })を、文字のまま取り出す */
function engineFnSource(name) {
  const i = ENGINE_SRC.indexOf("\n  function " + name + "(");
  assert.ok(i >= 0, "翻訳の仕組みに関数 " + name + " が無い");
  let k = ENGINE_SRC.indexOf("{", ENGINE_SRC.indexOf(")", i)), depth = 0, inStr = null, inRe = false;
  for (; k < ENGINE_SRC.length; k++) {
    const c = ENGINE_SRC[k];
    if (inStr) { if (c === "\\") { k++; continue; } if (c === inStr) inStr = null; continue; }
    if (inRe) { if (c === "\\") { k++; continue; } if (c === "[") { while (ENGINE_SRC[k] !== "]") { if (ENGINE_SRC[k] === "\\") k++; k++; } continue; } if (c === "/") inRe = false; continue; }
    if (c === '"' || c === "'") { inStr = c; continue; }
    if (c === "/" && ENGINE_SRC[k + 1] === "/") { k = ENGINE_SRC.indexOf("\n", k); continue; }
    if (c === "/" && /[(,=:!&|?{};]\s*$/.test(ENGINE_SRC.slice(Math.max(0, k - 12), k))) { inRe = true; continue; }
    if (c === "{") depth++;
    else if (c === "}") { depth--; if (depth === 0) break; }
  }
  return ENGINE_SRC.slice(i + 1, k + 1);
}
const NAME_TABLES = ["UNIVERSE_CLUB_JA_TO_EN", "CLUB_JA_TO_EN", "PLAYERS"].map((n) => { const s = declSource(n); return s ? "var " + n + " = " + s + ";" : null; }).filter(Boolean);
const PACKS = {};
for (const l of ["en", "zh", "es"]) PACKS[l] = JSON.parse(fs.readFileSync(findUp("i18n." + l + ".json"), "utf8"));

/** 翻訳の仕組みを、その言語で読み込む(言語パックも取り込む)。画面と同じ入口(window.t)で訳す */
function loadEngine(lang) {
  assert.ok(ENGINE_SRC && ENGINE_SRC.includes("  window.t = function (s) {"), "翻訳の仕組みが見つからない");
  const sandbox = {
    document: { readyState: "loading", addEventListener() {}, getElementById() { return null; }, querySelectorAll() { return []; }, querySelector() { return null; }, createElement() { return { setAttribute() {}, appendChild() {}, style: {} }; }, documentElement: { setAttribute() {}, style: {} }, body: null },
    localStorage: { getItem: (k) => (k === "appLang" ? lang : null), setItem() {}, removeItem() {} },
    location: { reload() {}, href: "http://localhost/" }, navigator: { language: "en" },
    console, setTimeout, clearTimeout, fetch: () => Promise.reject(new Error("no fetch")), TextDecoder, Uint8Array, Set, Map,
  };
  sandbox.window = sandbox; sandbox.self = sandbox;
  vm.createContext(sandbox);
  for (const src of NAME_TABLES) { try { vm.runInContext(src, sandbox); } catch (e) { /* 表が読めなくても、辞書と型の検査は続ける */ } }
  vm.runInContext(ENGINE_SRC, sandbox, { filename: "i18n-engine.js" });
  assert.strictEqual(typeof sandbox.__i18nApplyPack, "function", "言語パックの取り込み口(__i18nApplyPack)が無い");
  sandbox.__i18nApplyPack(PACKS[lang]);
  sandbox.__i18nMemo(true);
  return sandbox;
}
const ENG = { en: loadEngine("en"), zh: loadEngine("zh"), es: loadEngine("es") };
const JA_ANY = /[ぁ-んァ-ヶ一-龥々〆]/, KANA = /[ぁ-んァ-ヶ]/;
const tr = (lang, s) => ENG[lang].t(s);
/** 中国語(簡体字)の字の表に無い漢字(= 日本の字体・日本でしか使わない字)を拾う */
let GB = null;
function nonSimplifiedHan(s) {
  if (!GB) { GB = new Set(); const dec = new TextDecoder("gbk"); for (let hi = 0xb0; hi <= 0xf7; hi++) for (let lo = 0xa1; lo <= 0xfe; lo++) { const ch = dec.decode(Uint8Array.from([hi, lo])); if (ch && ch !== "\ufffd") GB.add(ch); } }
  const out = []; for (const ch of String(s)) if (/[一-龥]/.test(ch) && !GB.has(ch)) out.push(ch);
  return out;
}
/**
 * 1つの文が、その言語で「日本語を残さずに」訳せるか。
 *   英語・スペイン語: かな・漢字が1字も残らない
 *   中国語: 訳が見つかること(訳が原文と同じ字になる「11月3日」などは、見つかっていれば合格)。
 *           かなが残らない。簡体字に無い漢字(日本の字体)が残らない
 *   どの言語も: 「半端な訳」(一部だけ訳して確定した訳)でない
 */
function leftover(lang, ja) {
  const out = tr(lang, ja);
  if (JA_ANY.test(ja) && !ENG[lang].__i18nFound(ja)) return "訳が無い: " + out;
  if (lang === "zh") {
    if (KANA.test(out)) return "かなが残っている: " + out;
    const ns = nonSimplifiedHan(out); if (ns.length) return "日本の字体が残っている(" + ns.slice(0, 4).join("") + "): " + out;
  } else if (JA_ANY.test(out)) return "日本語が残っている: " + out;
  return ENG[lang].__i18nHalf(ja) ? "半端な訳: " + out : null;
}
function assertTranslated(ja, numbers) {
  assert.ok(typeof ja === "string" && ja.length > 0, "文が空");
  for (const lang of ["en", "zh", "es"]) {
    const why = leftover(lang, ja);
    assert.ok(!why, `${lang}: ${why}  ← ${ja}`);
    const out = tr(lang, ja);
    for (const n of numbers || []) assert.ok(out.includes(String(n)), `${lang}: 「${n}」が訳に無い: ${out}  ← ${ja}`);
    // 中国語: 訳した結果を、もう一度訳しても変わらない(訳も漢字なので、日本語の短い型が当たって崩れることがあった)
    if (lang === "zh") { const again = tr(lang, out); assert.strictEqual(String(again).trim(), String(out).trim(), `${lang}: もう一度訳すと変わる: ${out} → ${again}  ← ${ja}`); }
  }
}

console.log("v104.4 多言語の総仕上げ");

// ============ A. 言語パック ============
console.log(" A. 言語パック(i18n.<言語>.json)");
t("A1 3言語とも、完全一致の訳と「型」(__patterns)を持つ。見出しの集合は3言語で同じ", () => {
  const keysOf = (l) => Object.keys(PACKS[l]).filter((k) => k !== "__patterns").sort();
  const en = keysOf("en");
  assert.ok(en.length >= 1500, "完全一致の訳が少なすぎる: " + en.length);
  for (const l of ["zh", "es"]) assert.deepStrictEqual(keysOf(l), en, l + " の見出しが英語と違う");
  const pEn = PACKS.en.__patterns;
  assert.ok(Array.isArray(pEn) && pEn.length >= 600, "型が少なすぎる: " + (pEn && pEn.length));
  for (const l of ["zh", "es"]) assert.deepStrictEqual(PACKS[l].__patterns.map((p) => p[0]), pEn.map((p) => p[0]), l + " の型の並びが英語と違う");
});
t("A2 型: 値の番号($1〜)が ⦿ の数を超えない/訳に日本語(英語・スペイン語は かな・漢字、中国語は かな)が残っていない", () => {
  for (const l of ["en", "zh", "es"]) {
    for (const [ja, out] of PACKS[l].__patterns) {
      const slots = (ja.match(/⦿/g) || []).length;
      assert.ok(slots >= 1, "型なのに ⦿ が無い: " + ja);
      for (const m of out.matchAll(/\$(?:\{(\d{1,2})\}|(\d))/g)) { const n = +(m[1] || m[2]); assert.ok(n >= 1 && n <= slots, `${l}: $${n} は ⦿ の数(${slots})を超えている ← ${ja}`); }
      assert.ok(!(l === "zh" ? KANA : JA_ANY).test(out.replace(/λ版/g, "")), `${l}: 型の訳に日本語が残っている: ${out}`);
    }
  }
});
t("A3 完全一致の訳: 訳に日本語が残っていない(英語・スペイン語は かな・漢字、中国語は かな)", () => {
  for (const l of ["en", "zh", "es"]) {
    for (const [ja, out] of Object.entries(PACKS[l])) {
      if (ja === "__patterns") continue;
      assert.strictEqual(typeof out, "string", `${l}: 訳が文字列でない ← ${ja}`);
      assert.ok(!(l === "zh" ? KANA : JA_ANY).test(out), `${l}: 訳に日本語が残っている: ${out.slice(0, 80)} ← ${ja.slice(0, 40)}`);
    }
  }
});
t("A4 画面は言語パックを新しい版(?v=1044)で読み込む。サーバーは3つのパックを、重い処理とは別の枠で配る", () => {
  assert.ok(/i18n\.["' +a-zA-Z.]*json\?v=1044|\?v=1044/.test(ENGINE_SRC), "パックの版(?v=1044)が無い");
  assert.ok(SERVER_SRC.includes("STATIC_RATE_LIMIT_PER_MINUTE"), "静的ファイルの別枠が無い");
  assert.ok(/\^\\\/i18n\\\.\(en\|zh\|es\)\\\.json\$/.test(SERVER_SRC), "3つのパックだけを公開する決まりが無い");
});

// ============ B. 訳の仕組み ============
console.log(" B. 訳の仕組みの決まり");
t("B1 決まった言葉が入る文: 「既定」「前回」「上昇」「低下」が訳される(数字だけで確かめていて見落としていた)", () => {
  const a = "答え合わせ済みで対象内(公式戦・学習済みの大会)の予想が 120件 で、学習に必要な 300件 に届いていないため、Sの境は既定の 62% のままにしました。";
  const b = a.replace("既定の", "前回の");
  assertTranslated(a, [120, 300, 62]); assertTranslated(b, [120, 300, 62]);
  assert.ok(/default/i.test(tr("en", a)) && /previous/i.test(tr("en", b)), "英語: 既定/前回 の訳し分けが無い");
  const up = "直近5試合の1試合平均得失点差が、その前の5試合と比べて+1.6と大きく上昇しました。", down = "直近5試合の1試合平均得失点差が-0.9と明確に低下しました。";
  assertTranslated(up, ["+1.6"]); assertTranslated(down, ["-0.9"]);
  assert.ok(/rose/.test(tr("en", up)) && /fell/.test(tr("en", down)), "英語: 上昇/低下 の訳し分けが無い");
});
t("B2 部品をつないだ文: 毎日の見出し「昨日より賢くなりました: …。 また、…。」が3言語で訳される", () => {
  const s = "昨日より賢くなりました: 知識が208件増えました、記憶(振り返り)が33件増えました、自社予測の的中率が2.7ポイント改善しました。 また、当たった理由を16件分析しました、外れた理由を55件分析しました。";
  assertTranslated(s, [208, 33, "2.7", 16, 55]);
  assertTranslated("知識が208件増えました、実データに基づいて予測モデルの重みを更新しました。一方で、的中率が3ポイント下がりました。", [208, 3]);
  assert.ok(/^Knowledge grew by 208 items and /.test(tr("en", "知識が208件増えました、実データに基づいて予測モデルの重みを更新しました。")), "英語: 文の頭が大文字でない/and でつながれていない: " + tr("en", "知識が208件増えました、実データに基づいて予測モデルの重みを更新しました。"));
});
t("B3 「…、…、…ため。」(自信度の理由): 理由の中に読点があっても崩れない", () => {
  const s = "データが40%しか揃っていない、採用した見方を裏づけるのはAIによる推定のみで、実データが無い、他の見方にはそもそも根拠となるデータが無く、比較ができていない、怪我情報・過去の対戦成績のデータが不足しているため。";
  assertTranslated(s, [40]);
  assert.ok(/^Reasons: only 40% of the data is in place; only AI estimates back the adopted view, with no real data; /.test(tr("en", s)), tr("en", s));
});
t("B4 日付: 「11月30日(月)〜12月6日(日)」は月の名前で出す(11/30 は 月/日 とも 日/月 とも読める)", () => {
  const s = "11月30日(月)〜12月6日(日)のAIの1週間(実測記録からの自動生成・作文なし)";
  assert.ok(tr("en", s).includes("Nov 30 – Dec 6"), tr("en", s));
  assert.ok(tr("es", s).includes("30 nov – 6 dic"), tr("es", s));
  assert.ok(tr("zh", s).includes("11月30日 – 12月6日"), tr("zh", s));
  assert.strictEqual(tr("en", "12月6日(日)"), "Dec 6");
});
t("B5 中国語: 中国語で書かれた本文(回答AIの答え・利用者の入力)は「日本語の残り」と数えない。漢字だけの日本語は、これまでどおり数える", () => {
  assert.strictEqual(tr("zh", "🌍 一般論: 一般来说,防守更稳的一方占优。"), "🌍 一般观点: 一般来说,防守更稳的一方占优。");
  assert.ok(!/今後/.test(tr("zh", "📈 今後: 接下来的赛程会有影响。")), tr("zh", "📈 今後: 接下来的赛程会有影响。"));
  // 日本の字体(試・戦)を含む値は、中国語とはみなさない(型を当てない = 半端な訳にしない)
  const jp = "🌍 一般論: 試合内容と戦術";
  assert.ok(leftover("zh", jp) !== null, "日本語の値を訳し済みと数えている: " + tr("zh", jp));
  assert.ok(ENGINE_SRC.includes("function zhWritten(t)") && ENGINE_SRC.includes('build("euc-jp", 0xb0, 0xf4)'), "字の表で見分ける仕組みが無い");
});
t("B6 AI が書いた文(【AI…】): 札だけ訳して、本文は原文のまま(その旨を添える)。札6種は画面に組み込み済み", () => {
  const s = "【AIの現在の見解】直近の守備が安定しており、上位を争える状態だと見ています。";
  assert.ok(tr("en", s).startsWith("[AI's current view] (original Japanese) "), tr("en", s));
  for (const lab of ["【AIの現在の見解】", "【AI見解・戦術/得点失点パターン】", "【AIによる推定・戦術傾向】", "【AIによる推定・プレースタイル】", "【AIの結論】", "【AIによる推定】"]) {
    assert.ok(ENGINE_SRC.includes(JSON.stringify(lab) + ":"), "画面に組み込まれていない札: " + lab);
    for (const l of ["en", "zh", "es"]) assert.ok(tr(l, lab) !== lab && !KANA.test(tr(l, lab)), `${l}: 札が訳されない: ${lab}`);
  }
});

t("B11 読点の並び: 括弧の中の読点では分けない(本番の保存データにあった「NO — 本当の後退が測定されました: …」が、まるごと日本語で残っていた)", () => {
  const s = "NO — 本当の後退が測定されました: 1X2的中率(前日比・公式戦)(-6.3ポイント(本日81件 vs 前日102件))、的中率の傾向(直近7日 vs 直近30日・公式戦)(直近7日 53.7%(356件)が直近30日 59.1% を 5.4pt 下回り、本当に低下傾向)。(いっぽうで前進した点: 累計知識件数 +365件、累計記憶(結論)件数 +84件)";
  assertTranslated(s, ["-6.3", 81, 102, "53.7", 356, "59.1", "5.4", 365, 84]);
  const en = tr("en", s);
  assert.ok(en.startsWith("NO — a real decline was measured: 1X2 hit rate (vs the day before, official matches) (-6.3 points (today 81 matches vs 102 the day before)), Hit-rate trend (last 7 days vs last 30 days, official matches) (the last 7 days at 53.7% (356 matches) are 5.4pt below the last 30 days at 59.1% — a real downward trend). "), en);
  // 読点で割って訳せる並びは、これまでどおり1つずつ訳す(「を重視しすぎた」が二重にならない)
  const list = "過密日程を重視しすぎた、ホーム/アウェイ別の成績を重視しすぎた、市場オッズ(ブックメーカーの評価)を重視しすぎた";
  assertTranslated(list);
  assert.strictEqual((tr("en", list).match(/over-weighted/g) || []).length, 3, tr("en", list));
  assert.ok(ENGINE_SRC.includes("function parenDepth(x)"), "括弧の深さを数える仕組みが無い");
});

t("B12 型の値の切り方: 名前の中に括弧がある大会でも訳せる(「スペイン2部(ラ・リーガ2)(2023)以降の…」。API の予算が足りない日に出る文)", () => {
  const hb = require(path.join(S, "learning", "historicalBackfill.js"));
  assert.ok(hb, "historicalBackfill が読めない");
  for (const lg of ["スペイン2部(ラ・リーガ2)", "チャンピオンシップ(イングランド2部)", "MLS(メジャーリーグサッカー)", "プレミアリーグ"]) {
    const s = `APIの残り予算が不足したため、${lg}(2023)以降の過去試合の取得を見送りました。`;
    assertTranslated(s, [2023]);
  }
  assert.ok(/Spain 2nd tier \(LaLiga 2\) \(2023\)/.test(tr("en", "APIの残り予算が不足したため、スペイン2部(ラ・リーガ2)(2023)以降の過去試合の取得を見送りました。")), tr("en", "APIの残り予算が不足したため、スペイン2部(ラ・リーガ2)(2023)以降の過去試合の取得を見送りました。"));
  assert.ok(ENGINE_SRC.includes("execAlt: lit.length >= 3 ? function (s) {"), "値を左から最長で切る形が無い");
});

t("B13 英語・スペイン語: 部品をつないで作った文の頭を大文字にする(本番と同じ形の「前日との比較」の文)。見出しのあとの並び・xG などは変えない", () => {
  const s = "➖ 知識が2件増えました、記憶(振り返り)が1件増えました。一方で、的中率が0.3ポイント下がりました。知識は増えましたが、的中率が下がったため「賢くなった」とは言い切りません(検証データが少ないうちは的中率が上下します)。 また、外れた理由を2件分析しました。";
  assertTranslated(s, [2, 1, "0.3"]);
  assert.ok(tr("en", s).startsWith("➖ Knowledge grew by 2 items, memories (reflections) grew by 1. On the other hand, "), tr("en", s));
  assert.ok(tr("es", s).startsWith("➖ El conocimiento creció en 2 elementos, "), tr("es", s));
  // 見出しのあとに続く並びは、文の途中なので小文字のまま
  const m = "外れた理由: 直近フォームを重視しすぎた、過密日程を重視しすぎた。";
  assert.ok(tr("en", m).startsWith("Why it missed: over-weighted recent form, "), tr("en", m));
  // 仕組みの関数を取り出して、決まりを1つずつ
  const sb = { appLang: "en" }; vm.createContext(sb);
  const decl = (re) => { const mm = re.exec(ENGINE_SRC); assert.ok(mm, "宣言が見つからない: " + re); return mm[0]; };
  vm.runInContext([decl(/var CAP_SRC_END_RE = [^;]*;/), decl(/var CAP_WORD_RE = [^;]*;/), decl(/var CAP_LEAD_RE = [^;]*;/), engineFnSource("capSentence")].join("\n"), sb);
  const cap = (src, out) => sb.capSentence(src, out);
  assert.strictEqual(cap("知識が増えました。", "knowledge grew."), "Knowledge grew.");
  assert.strictEqual(cap("➖ 知識が増えました。", "➖ knowledge grew."), "➖ Knowledge grew.");
  assert.strictEqual(cap("知識が増えました", "knowledge grew"), "knowledge grew", "句点で終わらない部品は変えない");
  assert.strictEqual(cap("xGの欠損は少ない。", "xG is rarely missing."), "xG is rarely missing.", "わざと小文字で始まる語は変えない");
  assert.strictEqual(cap("w = 市場の比率。", "w = the market's share."), "w = the market's share.", "項目名の説明は変えない");
  assert.strictEqual(cap("(注記です。)。", "(a note.)."), "(a note.).", "括弧で始まる文は変えない");
  sb.appLang = "zh";
  assert.strictEqual(cap("知識が増えました。", "knowledge grew."), "knowledge grew.", "中国語は対象外");
});

// ---- 画面の関数を、そのまま取り出して動かす ----
t("B14 訳文で使わない値(曜日)は、短いひとかたまりのときだけ捨てる(期間の文の後ろ半分が、黙って消えていた)", () => {
  const p = "11月30日(月)〜12月6日(日)";
  // 直す前: 「11月⦿日(⦿)」の2つめの値が「月)〜12月6日(日」になり、訳は「Nov 30」だけ(12月6日が消えていた。日本語は残らないので見つけにくい)
  assert.ok(/Nov 30\s*–\s*Dec 6/.test(tr("en", p)), tr("en", p));
  assert.ok(/30 nov\s*–\s*6 dic/.test(tr("es", p)), tr("es", p));
  assert.ok(tr("zh", p).includes("11月30日") && tr("zh", p).includes("12月6日"), tr("zh", p));
  // 曜日は、これまでどおり出さない(祝日つきも)
  assert.strictEqual(tr("en", "12月6日(日)"), "Dec 6");
  assert.strictEqual(tr("es", "12月6日(月・祝)"), "6 dic");
  assert.strictEqual(tr("zh", "12月6日(日)"), "12月6日");
  // 仕組みの関数を取り出して、決まりを1つずつ
  const sb = {}; vm.createContext(sb);
  const decl = (re) => { const mm = re.exec(ENGINE_SRC); assert.ok(mm, "宣言が見つからない: " + re); return mm[0]; };
  vm.runInContext([decl(/var TPL_USED = [^;]*;/), decl(/var DROP_BAD_RE = \/[^\n]*\/;/), engineFnSource("unusedSlotsOk")].join("\n"), sb);
  assert.strictEqual(sb.unusedSlotsOk(["12月6日(日)", "6", "日"], "Dec $1"), true, "曜日1字は捨ててよい");
  assert.strictEqual(sb.unusedSlotsOk(["x", "6", "月・祝"], "Dec $1"), true, "「月・祝」も捨ててよい");
  assert.strictEqual(sb.unusedSlotsOk(["x", "30", "月)〜12月6日(日"], "Nov $1"), false, "括弧・「〜」を含む値は捨てない");
  assert.strictEqual(sb.unusedSlotsOk(["x", "30", "これは長い値です"], "Nov $1"), false, "長い値は捨てない");
  assert.strictEqual(sb.unusedSlotsOk(["x", "30", "a b"], "Nov $1"), false, "空白を含む値は捨てない");
  assert.strictEqual(sb.unusedSlotsOk(["x", "a", "b"], "$1 and $2"), true);
  assert.strictEqual(sb.unusedSlotsOk(["x", "a", "b", "", undefined], "${1} / $2"), true, "空の値は問題にしない");
  assert.ok(ENGINE_SRC.includes("if (tpl && unusedSlotsOk(m, tpl)) {") && ENGINE_SRC.includes("if (mA && !sameA && unusedSlotsOk(mA, tpl)"), "型を当てる2か所で確かめていない");
  // 言語パックの型のうち、値を訳文に出さないものは、日付の12個と交差検証の1個だけ(増やすときに、ここで気づく)
  for (const l of ["en", "zh", "es"]) {
    let dropping = 0;
    for (const [ja, tpl] of PACKS[l].__patterns) {
      const n = (ja.match(/⦿/g) || []).length; const used = new Set();
      tpl.replace(/\$(?:\{(\d{1,2})\}|(\d))/g, (_, a, b) => { used.add(+(a || b)); return _; });
      for (let k = 1; k <= n; k++) if (!used.has(k)) { dropping++; break; }
    }
    assert.strictEqual(dropping, 13, l + ": 値を訳文に出さない型の数が変わった");
  }
});
t("B15 日本語の約物(・ 〜 ／)を、その言語の約物に直す。かな・漢字が残っている文と、日本語の画面は触らない", () => {
  const decl = (re) => { const mm = re.exec(ENGINE_SRC); assert.ok(mm, "宣言が見つからない: " + re); return mm[0]; };
  const DECLS = [decl(/var PUNCT_LATIN_RE = \/[^\n]*\/;/), decl(/var PUNCT_ZH_RE = \/[^\n]*\/;/), decl(/var PUNCT_KANA_RE = \/[^\n]*\/;/), decl(/var PUNCT_HAN_RE = \/[^\n]*\/;/), "var HAN_SETS = null;", engineFnSource("hanSets"), engineFnSource("zhWritten"), engineFnSource("punctNeeded"), engineFnSource("localPunct")];
  const sbOf = (lang) => { const sb = { appLang: lang, OUTSET: new Set(), TextDecoder, Uint8Array, Set }; vm.createContext(sb); vm.runInContext(DECLS.join("\n"), sb); return sb; };
  const en = sbOf("en"), es = sbOf("es"), zh = sbOf("zh"), ja = sbOf("ja");
  // 英語・スペイン語: 「・」は「·」(前後に空白1つ。文字のかたまりの端では、もとの空白のまま)
  assert.strictEqual(en.localPunct("Premier League ・ 12/6 15:30"), "Premier League · 12/6 15:30");
  assert.strictEqual(en.localPunct("・What weaknesses?"), "· What weaknesses?");
  assert.strictEqual(en.localPunct("Recent form・Scoring and concession rates・Injuries"), "Recent form · Scoring and concession rates · Injuries");
  assert.strictEqual(en.localPunct("Your record is stored only on this device ・"), "Your record is stored only on this device ·");
  assert.strictEqual(en.localPunct(" ・ Kick-off"), " · Kick-off");
  assert.strictEqual(en.localPunct("41% ・ "), "41% · ");
  assert.strictEqual(en.localPunct("・"), "·");
  assert.strictEqual(en.localPunct("(8/12 hits・Reference only due to a small sample)"), "(8/12 hits · Reference only due to a small sample)");
  assert.strictEqual(en.localPunct("18〜23"), "18–23");
  assert.strictEqual(es.localPunct("usados ／ no usados"), "usados / no usados");
  assert.strictEqual(es.localPunct("Arsenal、Chelsea。Liverpool"), "Arsenal, Chelsea. Liverpool");
  assert.strictEqual(en.localPunct("Rank\uff1aS\uff08strong\uff09"), "Rank: S (strong)"); // 全角のコロンと括弧
  assert.strictEqual(en.localPunct("no Japanese punctuation here"), "no Japanese punctuation here");
  // かな・漢字が残っている(まだ訳せていない)ものは触らない
  assert.strictEqual(en.localPunct("レアル・マドリード"), "レアル・マドリード");
  assert.strictEqual(es.localPunct("得点・失点"), "得点・失点");
  // 中国語: 中国語の中黒「·」と波線「～」に。並びの空白は変えない
  // 漢字を含む文は、中国語だと分かるものだけ直す: この仕組みが出した訳(控えにあるもの)・簡体字で書かれた文
  assert.strictEqual(zh.localPunct("英超 ・ 12/6 15:30"), "英超 ・ 12/6 15:30", "中国語かどうか分からない文(日本語と同じ字だけ)を直している");
  zh.OUTSET.add("英超 ・ 12/6 15:30");
  assert.strictEqual(zh.localPunct("英超 ・ 12/6 15:30"), "英超 · 12/6 15:30");
  assert.strictEqual(zh.localPunct("Premier League ・ 12/6 15:30"), "Premier League · 12/6 15:30", "漢字の無い行は直す");
  // かなの無い日本語は触らない(先に直すと、言語パックが届いたあとに型が当たらなくなる。最終の巡回で、中国語の最初の画面に4つ残った)
  assert.strictEqual(zh.localPunct("新規予測: 26件 ・"), "新規予測: 26件 ・");
  assert.strictEqual(zh.localPunct("Knowledge Engine(累計知識件数): 1093件(前日比+208件・+23.5%)"), "Knowledge Engine(累計知識件数): 1093件(前日比+208件・+23.5%)");
  assert.strictEqual(zh.localPunct("得点・失点"), "得点・失点");
  assert.strictEqual(zh.localPunct("知识・记忆・权重更新"), "知识·记忆·权重更新");
  assert.strictEqual(zh.localPunct("18〜23岁"), "18～23岁");
  assert.strictEqual(zh.localPunct("レアル・マドリード"), "レアル・マドリード");
  assert.strictEqual(zh.localPunct("比赛,结果。"), "比赛,结果。");
  // 日本語の画面は何も変えない
  assert.strictEqual(ja.localPunct("Premier League ・ 12/6 15:30"), "Premier League ・ 12/6 15:30");
  // 画面と同じ入口(window.t)
  assert.strictEqual(tr("en", "プレミアリーグ ・ 12/6 15:30"), "Premier League · 12/6 15:30");
  for (const l of ["en", "zh", "es"]) assert.ok(!/[・〜]/.test(tr(l, "(8/12件的中・サンプル数が少ないため参考値です)")), l + ": " + tr(l, "(8/12件的中・サンプル数が少ないため参考値です)"));
  // 文字の節に書き込む所: かな・漢字が無い節でも直す(訳し終わった言葉を画面が「・」でつないだ所)。data-no-tr の中は触らない
  let final2 = true; // 言語パックの件が最後まで片づいたか(packFinal)
  const sb2 = { appLang: "en", seen: null, WROTE: null, OUTSET: new Set(), TextDecoder, Uint8Array, Set, packFinal: () => final2, SKIP_PARENT: { SCRIPT: 1 }, tr: () => null, notDone: () => false, LINE_BREAK_RE: /\n/, packSettled: true, capSentence: (a, b) => b };
  vm.createContext(sb2); vm.runInContext(DECLS.concat([engineFnSource("translateTextNode")]).join("\n"), sb2);
  const open = { nodeType: 1, nodeName: "DIV", closest: () => null }, closed = { nodeType: 1, nodeName: "DIV", closest: (sel) => (sel === "[data-no-tr]" ? {} : null) };
  const n1 = { nodeValue: "Premier League ・ 12/6 15:30", parentNode: open }; sb2.translateTextNode(n1);
  assert.strictEqual(n1.nodeValue, "Premier League · 12/6 15:30");
  const n2 = { nodeValue: ": Recent form・Injuries ／ ", parentNode: open }; sb2.translateTextNode(n2);
  assert.strictEqual(n2.nodeValue, ": Recent form · Injuries / ");
  const n3 = { nodeValue: "A ・ B", parentNode: closed }; sb2.translateTextNode(n3);
  assert.strictEqual(n3.nodeValue, "A ・ B", "data-no-tr の中を書き換えている");
  const n4 = { nodeValue: "console.log('・')", parentNode: { nodeType: 1, nodeName: "SCRIPT", closest: () => null } }; sb2.translateTextNode(n4);
  assert.strictEqual(n4.nodeValue, "console.log('・')", "スクリプトの中を書き換えている");
  // 言語パックの件が片づく前は、訳していない節の約物を直さない(絵文字を隠す処理が分けたかけらを、あとで元の1文に戻して訳し直すため)
  final2 = false;
  const n5 = { nodeValue: "26 ・ ", parentNode: open }; sb2.translateTextNode(n5);
  assert.strictEqual(n5.nodeValue, "26 ・ ", "言語パックが届く前に、かけらの約物を直している");
  final2 = true; sb2.translateTextNode(n5);
  assert.strictEqual(n5.nodeValue, "26 · ");
  // 訳した文・説明文(title など)・ページの題名と説明にも当てている
  for (const need of ["rep = localPunct(capSentence(src, rep), true);", "el.setAttribute(ATTRS[a], localPunct(r, true));", "document.title = localPunct(tt, true);", 'mEl.setAttribute("content", localPunct(mTr, true));', "return localPunct(r === null ? str : capSentence(str.trim(), r), r !== null);"]) assert.ok(ENGINE_SRC.includes(need), "当てていない: " + need);
  // 中国語: 呼ぶ側が「もう訳し直さない文字だ」と知っているとき(言語パックの件が片づいたあとの、訳の無い節)は、日本語と同じ字だけの文でも直す
  //   (回答AIが中国語で書いた質問の候補「・定位球如何?」の頭の中黒が残っていた)
  assert.strictEqual(zh.localPunct("・定位球如何?"), "・定位球如何?");
  assert.strictEqual(zh.localPunct("・定位球如何?", true), "·定位球如何?");
  assert.strictEqual(zh.localPunct("ホーム・アウェイ", true), "ホーム・アウェイ", "かなが残っている文は、いつでも触らない");
  let finalZ = false;
  const sbZ = { appLang: "zh", seen: null, WROTE: null, OUTSET: new Set(), TextDecoder, Uint8Array, Set, packFinal: () => finalZ, SKIP_PARENT: {}, tr: () => null, notDone: () => false, LINE_BREAK_RE: /\n/, packSettled: false, capSentence: (a, b) => b };
  vm.createContext(sbZ); vm.runInContext(DECLS.concat([engineFnSource("translateTextNode")]).join("\n"), sbZ);
  const z1 = { nodeValue: "・定位球如何?", parentNode: open }; sbZ.translateTextNode(z1);
  assert.strictEqual(z1.nodeValue, "・定位球如何?", "言語パックが届く前に直している");
  const z2 = { nodeValue: "新規予測: 26件 ・ ", parentNode: open }; sbZ.translateTextNode(z2);
  assert.strictEqual(z2.nodeValue, "新規予測: 26件 ・ ", "言語パックが届く前に、かなの無い日本語の中黒を直している(あとで型が当たらなくなる)");
  finalZ = true; sbZ.packSettled = true; sbZ.translateTextNode(z1);
  assert.strictEqual(z1.nodeValue, "·定位球如何?");
  // 「片づいた」の決まり: 届いた(loaded)か、取り直しても届かなかった(failed)。読み込み中・取り直し中(オフラインで待っている間)は、まだ
  const sbP = { window: {} }; vm.createContext(sbP); vm.runInContext(engineFnSource("packFinal"), sbP);
  for (const [st, want] of [[undefined, false], ["loading", false], ["retrying", false], ["loaded", true], ["failed", true]]) { sbP.window.__i18nPackState = st; assert.strictEqual(sbP.packFinal(), want, "packFinal: " + st); }
  // 要素の境目: 「·」の前後に空白を入れる
  const sb3 = {}; vm.createContext(sb3);
  vm.runInContext([decl(/var SP_INLINE = \{[^}]*\};/), decl(/var SP_LET = [^;]*;/), engineFnSource("spTight")].join("\n"), sb3);
  assert.strictEqual(sb3.spTight("Arsenal", "· Chelsea"), true); assert.strictEqual(sb3.spTight("Arsenal ·", "Chelsea"), true); assert.strictEqual(sb3.spTight("Arsenal ", "· Chelsea"), false);
});
t("B16 中国語: すでに中国語になっている文を、もう一度訳さない(「评分」→「评分钟」・「观点」→「观球」と崩れていた)。数え方の型は言葉に当てない", () => {
  const zh = (x) => tr("zh", x);
  // 訳した結果を、もう一度訳しても変わらない
  for (const ja of ["順位・勝点", "主力選手の評価点(今季の実測平均)", "主力の平均評価点", "評価", "平均評価", "勝点", "(勝点42)", "得点力・失点率",
    "直近フォーム・得点力・失点率・怪我人・順位・勝点", "サンプル数が少ないため参考値です", "12月6日(日)", "下降", "弱点", "45分", "3点", "7人", "2回", "5本"]) {
    const o = zh(ja);
    assert.strictEqual(zh(o), o, "もう一度訳すと変わる: " + ja + " → " + o + " → " + zh(o));
    assert.strictEqual(zh(zh(o)), o);
  }
  assert.strictEqual(zh("順位・勝点"), "排名与积分"); assert.strictEqual(zh("評価"), "评分");
  // 画面のプログラムが先に訳して「・」でつないだ並び(予想カードの「使えたデータ」)
  const labels = ["直近フォーム", "得点力・失点率", "怪我人", "順位・勝点", "主力選手の評価点(今季の実測平均)"].map(zh);
  const out = zh(": " + labels.join("・") + " ／");
  assert.ok(!/钟/.test(out), "「分钟」が紛れ込んでいる: " + out);
  for (const l of labels) assert.ok(out.includes(l), "部品が変わっている: " + l + " ← " + out);
  // 中国語で書かれた文(回答AIの答え・利用者の入力)は1字も変えない
  for (const x of ["他的优点是速度和射门,缺点是防守参与度不高。", "这一点很重要", "反对观点", "综合评分", "联赛积分", "模型对该要素的学习还不充分", "样本数量", "个人能力很强", "实际结果并未支持这一点。", "仅显示索引中的实测值的差分"]) {
    assert.strictEqual(zh(x), x, "中国語の文を書き換えている: " + x + " → " + zh(x));
  }
  // 日本語の文は、これまでどおり訳す(数字つきの単位・中国語の名前が入った文)
  assert.strictEqual(zh("45分"), "45分钟"); assert.strictEqual(zh("3点"), "3球"); assert.strictEqual(zh("年齢:24歳"), "年龄: 24岁");
  assert.strictEqual(zh("前半45分"), zh("前半45分")); // 型が無い形は、そのまま(ここでは落ちないことだけ)
  const mixed = zh("監督は瓜迪奥拉。");
  assert.ok(!KANA.test(mixed) && mixed.includes("瓜迪奥拉") && !mixed.includes("監督"), "日本語の文に中国語の名前が入った形が訳せない: " + mixed);
  // 数え方の型は、言葉には当てない(「評価点」が「评分球」、「改善点」が「改善球」になっていた)
  for (const [ja, bad] of [["評価点", "评分球"], ["改善点", "改善球"], ["変更点", "更改球"]]) assert.notStrictEqual(zh(ja), bad, ja + " → " + zh(ja));
  // 画面のプログラムが先に訳した文(約物を直した形)を、もう一度訳しても変わらない(「+0.4分」が「+0.4分钟」になっていた)
  const q = zh("考察の質スコア(形式的な質・前日比): +0.4点(1日あたりの考察が少数のため参考。判定には使いません)");
  assert.ok(q.includes("+0.4分") && !q.includes("分钟") && q.includes("·"), q);
  assert.strictEqual(zh(q), q);
  assert.notStrictEqual(tr("en", "改善点"), "Improved");
  // 仕組みの関数
  assert.ok(ENGINE_SRC.includes('if (appLang === "zh" && zhAlready(s)) return s;'), "tr の入口で確かめていない");
  assert.ok(ENGINE_SRC.includes('if (m && P[k][0].counter === true && appLang === "zh" && m[1] && !JA_LEFT_RE.test(m[1]) && zhWritten(m[1])) m = null;'), "数え方の型を、簡体字の値に当てている");
  // 見出しが中国語と同じ字だけの日本語(今後)でも、見出しは訳す(本文は中国語のまま)
  assert.strictEqual(zh("📈 今後: 接下来的赛程会有影响。"), "📈 未来展望: 接下来的赛程会有影响。");
  // 中国語の文の終わりが「数字+分」でも、分钟 にしない(勝点の「分」)
  assert.strictEqual(zh("曼城目前积42分"), "曼城目前积42分");
  assert.ok(ENGINE_SRC.includes("if (WROTE && WROTE.get(n) === n.nodeValue) return;") && ENGINE_SRC.includes("if (WROTE) WROTE.set(n, n.nodeValue);"), "書き込んだ節の控えが無い");
  assert.ok(/if \(m && P\[k\]\[0\]\.counter === true && m\[1\] && RAW_JA_RE\.test\(m\[1\]\) && !\/\[0-9\\uff10-\\uff19\]\\s\*\$\/\.test\(m\[1\]\)\) m = null;/.test(ENGINE_SRC), "数え方の型の決まりが無い");
  // 文字の節: 自分が書いた文字のままの節は、言語パックが届いたあとの総なめでも訳し直さない
  const decl = (re) => { const mm = re.exec(ENGINE_SRC); assert.ok(mm, "宣言が見つからない: " + re); return mm[0]; };
  const calls = [];
  const sb = { appLang: "zh", seen: null, WROTE: new WeakMap(), OUTSET: new Set(), TextDecoder, Uint8Array, Set, packFinal: () => true, SKIP_PARENT: {}, notDone: () => false, LINE_BREAK_RE: /\n/, packSettled: true, capSentence: (a, b) => b,
    tr: (x) => { calls.push(x); return x === "評価" ? "评分" : x === "评分" ? "评分钟" : null; } };
  vm.createContext(sb);
  vm.runInContext([decl(/var PUNCT_LATIN_RE = \/[^\n]*\/;/), decl(/var PUNCT_ZH_RE = \/[^\n]*\/;/), decl(/var PUNCT_KANA_RE = \/[^\n]*\/;/), decl(/var PUNCT_HAN_RE = \/[^\n]*\/;/), "var HAN_SETS = null;", engineFnSource("hanSets"), engineFnSource("zhWritten"), engineFnSource("punctNeeded"), engineFnSource("localPunct"), engineFnSource("translateTextNode")].join("\n"), sb);
  const node = { nodeValue: " 評価 ", parentNode: { nodeType: 1, nodeName: "TH", closest: () => null } };
  sb.translateTextNode(node); assert.strictEqual(node.nodeValue, " 评分 ");
  sb.translateTextNode(node); sb.translateTextNode(node);
  assert.strictEqual(node.nodeValue, " 评分 ", "訳した節を、もう一度訳している");
  assert.deepStrictEqual(calls, ["評価"], "訳し終わった節で、翻訳を呼び直している");
  // 画面のプログラムが文字を書き換えたら、ふつうに訳す
  node.nodeValue = "評価"; sb.translateTextNode(node); assert.strictEqual(node.nodeValue, "评分");
});
function pageFns(lang) {
  const sb = { window: { appLang: lang, t: (s) => (lang === "ja" ? s : tr(lang, s)) }, escapeHtml: (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;") };
  vm.createContext(sb);
  vm.runInContext(["uiIsNonJa", "usedKnowledgeQuoteHtml", "mdTableHtml", "digestPeriodLabel", "humanReasonOf"].map(fnSource).join("\n"), sb);
  return sb;
}
t("B7 「よく使われた知識」の引用: 日本語以外の画面では、訳す前に文を切らない(切ると訳せなくなる)。日本語の画面は従来どおり40字", () => {
  const long = "バイエルン・ミュンヘンの直近5試合の1試合平均得失点差が、その前の5試合と比べて+1.6と大きく上昇しました。";
  const ja = pageFns("ja").usedKnowledgeQuoteHtml(long);
  assert.strictEqual(ja, "<span>「" + long.slice(0, 40) + "…」</span>");
  const en = pageFns("en").usedKnowledgeQuoteHtml(long);
  assert.ok(en.includes(long) && !en.includes("…"), "文が切られている: " + en);
  assert.ok(/text-overflow:ellipsis/.test(en), "長さを CSS で抑えていない");
  const ai = pageFns("en").usedKnowledgeQuoteHtml("【AIの現在の見解】直近の守備が安定しています。");
  assert.ok(ai.includes("<span>【AIの現在の見解】</span>") && ai.includes("<span>(原文)</span>") && /<span data-no-tr="1" lang="ja"[^>]*>直近の守備が安定しています。<\/span>/.test(ai), ai);
  assertTranslated("(原文)");
});
t("B8 Markdown の表(リーグ別の内訳の予備表示)を HTML の表にする。表でなければ空(従来の表示に戻す)", () => {
  const f = pageFns("en");
  const md = "| リーグ | 試合数 | LogLoss(旧→新) | 判定 |\n|---|---|---|---|\n| J1リーグ | 1745 | 1.0765→1.0896 | 悪化 |\n| ラ・リーガ | 1535 | 0.9193→0.9063 | 改善 |";
  const h = f.mdTableHtml(md);
  assert.strictEqual((h.match(/<tr /g) || []).length, 3, h);
  assert.strictEqual((h.match(/<th /g) || []).length, 4);
  assert.ok(h.includes(">J1リーグ</td>") && h.includes(">1745</td>") && !h.includes("|") && !h.includes("---"), h);
  assert.ok(/<td style="text-align:right;[^"]*">1745<\/td>/.test(h), "数字の列が右寄せでない");
  assert.strictEqual(f.mdTableHtml("表ではない文です。"), "");
  assert.strictEqual(f.mdTableHtml(""), "");
  assert.ok(MAIN_SRC.includes("mdTableHtml(mt.leagueTableJa) ||"), "予備表示で表にしていない");
  // サーバーの関数(modelBacktest.formatLeagueTableJa)に本物の表を作らせ、ます目と注記の1つずつが3言語で訳せることを確かめる
  const mb = require(path.join(S, "learning", "modelBacktest.js"));
  const side = (ll) => ({ sampleSize: 300, logLoss: ll, brier: 0.61, accuracyPct: 50, drawRecallPct: 4, bttsAccuracyPct: 52, overUnderAccuracyPct: 51, totalGoalsMae: 1.25 });
  const lg = (leagueJa, a, b, paired) => ({ leagueJa, old: side(a), new: side(b), pairedLogLoss: paired });
  const consistency = {
    measurable: true,
    leagues: [lg("プレミアリーグ", 1.01, 0.99, { measurable: true, verdictJa: "有意に改善" }), lg("ラ・リーガ", 0.99, 1.02, { measurable: true, verdictJa: "有意に悪化" }), lg("セリエA", 1.0, 1.0, { measurable: true, verdictJa: "有意差なし" }), lg("J1リーグ", 1.0, 1.0, { measurable: false })],
    noteJa: "測定できた4リーグ中、1リーグで改善、1リーグで悪化。統計的に有意に悪化したリーグは1件。",
    overallLogLoss: { measurable: true, meanDelta: -0.0068, ci95: [-0.0112, -0.0024], verdictJa: "有意に改善" },
  };
  const real = f.mdTableHtml(mb.formatLeagueTableJa(consistency));
  assert.strictEqual((real.match(/<tr /g) || []).length, 5, real);
  const texts = [...real.matchAll(/>([^<>]+)</g)].map((m) => m[1].replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")).filter((x) => JA_ANY.test(x));
  assert.ok(texts.length >= 12, "表の中の文字が少なすぎる: " + texts.length);
  for (const cell of new Set(texts)) assertTranslated(cell);
  for (const s2 of [mb.formatLeagueTableJa(null), mb.formatLeagueTableJa({ measurable: false, noteJa: "リーグ別に比較できるだけの試合数がありませんでした。" }), "LogLoss(現行→候補)", "的中率(現行→候補)"]) assertTranslated(s2);
});
t("B9 週間まとめの期間: 英語 Nov 30 – Dec 6 / スペイン語 30 nov – 6 dic / 中国語 11月30日 – 12月6日 / 日本語は元のまま", () => {
  const p = "11月30日(月)〜12月6日(日)";
  assert.strictEqual(pageFns("ja").digestPeriodLabel(p), p);
  assert.strictEqual(pageFns("en").digestPeriodLabel(p), "Nov 30 – Dec 6");
  assert.strictEqual(pageFns("es").digestPeriodLabel(p), "30 nov – 6 dic");
  assert.strictEqual(pageFns("zh").digestPeriodLabel(p), "11月30日 – 12月6日");
  assertTranslated(pageFns("en").digestPeriodLabel(p) + "のAIの1週間(実測記録からの自動生成・作文なし)");
});
t("B10 サーバーの英語の内部コード(error: \"internal error\")は画面に出さない。日本語の案内は出す", () => {
  const f = pageFns("en");
  assert.strictEqual(f.humanReasonOf({ error: "internal error" }), null);
  assert.strictEqual(f.humanReasonOf({ error: "回数の上限に達しました" }), "回数の上限に達しました");
  assert.strictEqual(f.humanReasonOf({ reasonJa: "保存先が未設定です。", error: "x" }), "保存先が未設定です。");
  assert.strictEqual(f.humanReasonOf(null), null);
});

// ============ C. サーバーの関数に文を作らせる ============
console.log(" C. サーバーが実際に作る文(関数に作らせる)");
const req = (p) => require(path.join(S, p));
t("C1 毎日の比較(dailyMetrics.compareSnapshots): 4通りの見出し", () => {
  const { compareSnapshots } = req("learning/dailyMetrics.js");
  const y = { knowledgeTotal: 1000, memoryTotal: 100, predictionAccuracy: 50 };
  const cases = [
    { knowledgeTotal: 1208, memoryTotal: 133, predictionAccuracy: 52.7, weightsUpdated: true, successReasonsToday: 16, failureReasonsToday: 55 },
    { knowledgeTotal: 1208, memoryTotal: 100, predictionAccuracy: 47, failureReasonsToday: 55 },
    { knowledgeTotal: 1000, memoryTotal: 100, predictionAccuracy: 47 },
    { knowledgeTotal: 1000, memoryTotal: 100, predictionAccuracy: 50, successReasonsToday: 3 },
    { knowledgeTotal: 1000, memoryTotal: 100, predictionAccuracy: 50, successReasonsToday: 3, failureReasonsToday: 4 },
  ];
  for (const c of cases) assertTranslated(compareSnapshots(c, y).verdictJa);
  assertTranslated(compareSnapshots(cases[0], null).verdictJa);
});
t("C2 自信度の理由(deliberation.evaluateEvidence): データの揃い方・根拠の数・ほかの見方との差の組み合わせ", () => {
  const { evaluateEvidence, assessDataAvailability, buildFinalConclusion } = req("reasoning/deliberation.js");
  const ev = (n, ai) => Array.from({ length: n + ai }, (_, i) => ({ type: i < n ? "fact" : "aiEstimate", isAiGenerated: i >= n, statement: "x" }));
  const hyp = (label, score, n, ai) => ({ label, score, evidence: ev(n, ai || 0), factualCount: n });
  const avs = [{ coveragePct: 100, missing: [] }, { coveragePct: 75, missing: ["怪我情報"] }, { coveragePct: 40, missing: ["怪我情報", "過去の対戦成績"] }];
  const tops = [hyp("直近フォーム", 9, 4), hyp("直近フォーム", 9, 2), hyp("直近フォーム", 9, 0, 2), hyp("直近フォーム", 9, 0, 0)];
  const seconds = [hyp("怪我人", 8.5, 1), hyp("怪我人", 3, 1), hyp("怪我人", 0, 0), null];
  let n = 0;
  for (const av of avs) for (const top of tops) for (const sec of seconds) {
    const margin = sec ? top.score - sec.score : null;
    const comparison = { top, second: sec, margin, isClose: sec ? margin <= 1 : false };
    const e = evaluateEvidence(comparison, av, sec ? [top, sec] : [top]);
    assert.ok(/ため。$/.test(e.confidenceReasonJa), e.confidenceReasonJa);
    assertTranslated(e.confidenceReasonJa); n++;
    const fc = buildFinalConclusion(comparison, e, null);
    for (const k of ["headlineJa", "bodyJa"]) if (fc && typeof fc[k] === "string" && fc[k]) assertTranslated(fc[k].replace(/x(?=。|$)/g, "直近フォームが上向いています。"));
  }
  assert.strictEqual(n, 48);
  assert.strictEqual(typeof assessDataAvailability, "function");
});
t("C3 知識の重要度の理由(importanceEngine.assessImportance): 調子の上下・連勝連敗・移籍・怪我", () => {
  const { assessImportance, summarizeImportance } = req("learning/importanceEngine.js");
  const sigs = [
    { category: "form", formDelta: 1.6 }, { category: "form", formDelta: -1.6 }, { category: "form", formDelta: 0.9 }, { category: "form", formDelta: -0.9 }, { category: "form", formDelta: 0.4 }, { category: "form", formDelta: -0.4 },
    { category: "form", streak: { count: 5, result: "勝ち" } }, { category: "form", streak: { count: 3, result: "負け" } },
    { category: "transfers", transferCount: 3 }, { category: "transfers", transferCount: 1 },
    { category: "injuries", injuryCount: 6, prevInjuryCount: 2 }, { category: "injuries", injuryCount: 3, prevInjuryCount: 2 }, { category: "injuries", injuryCount: 5 },
    { category: "formation", formationChanged: true }, { category: "coach", coachChanged: true }, { category: "standings", isFirstTimeKnown: true }, { category: "standings" }, { category: "その他" },
  ];
  for (const s of sigs) { const r = assessImportance(s); assert.ok(r && typeof r.reasonJa === "string" && r.reasonJa, JSON.stringify(s)); assertTranslated(r.reasonJa); }
  const sum = summarizeImportance([]);
  if (sum && sum.noteJa) assertTranslated(sum.noteJa);
});
t("C4 交差検証の関門(cvGate.decideCvGate): 6通りの理由", () => {
  const { decideCvGate } = req("learning/cvGate.js");
  const base = { n: 2000, gain: 0.0031, z: 2.1, foldsWithCandidate: 5, positiveFolds: 4, accDeltaPt: 0.4 };
  const cases = [base, { ...base, n: 50 }, { ...base, foldsWithCandidate: 0 }, { ...base, gain: 0.0002 }, { ...base, z: 0.5 }, { ...base, positiveFolds: 2 }, { ...base, accDeltaPt: -2 }, { ...base, gain: null }, { ...base, z: null, gain: 0.01 }];
  for (const c of cases) assertTranslated(decideCvGate(c).reasonJa);
});
t("C5 データの信頼度(trustEngine)・学習している大会の範囲(learnedCompetitions)・学習による予想の変化(predictionShift)", () => {
  const { describeTrustJa, SOURCE_TRUST } = req("learning/trustEngine.js");
  for (const k of Object.keys(SOURCE_TRUST)) { const lab = SOURCE_TRUST[k].labelJa; assertTranslated(lab); for (const age of [null, 0, 3]) assertTranslated(describeTrustJa(95, lab, age)); }
  const lc = req("learning/learnedCompetitions.js");
  for (const f of ["learnedScopeNoteJa", "ratingsScopeJa", "clubScopeJa"]) assertTranslated(lc[f]());
  assertTranslated(lc.classifyLearnedCompetition(999999, "Test League").reasonJa);
  assertTranslated(lc.classifyLearnedCompetition(999999, null).reasonJa);
  const { describeShiftJa } = req("learning/predictionShift.js");
  assertTranslated(describeShiftJa({ sampleSize: 40, homeWinPctDelta: 1.2, drawPctDelta: -0.4, awayWinPctDelta: -0.8, expectedGoalsDelta: 0.05, confidencePctDelta: 0.6 }), [40]);
  assertTranslated(describeShiftJa({ sampleSize: 40, homeWinPctDelta: 0, drawPctDelta: 0, awayWinPctDelta: 0, expectedGoalsDelta: 0, confidencePctDelta: 0 }), [40]);
});
t("C6 API の1日の予算(apiBudget): 上限に達したときの案内(サッカーAPIが無料プランに戻ったときに出る文)", () => {
  const { createApiBudget } = req("learning/apiBudget.js");
  const b = createApiBudget({ upstashEnabled: false, dailyBudget: 100, userReserve: 20 });
  // 実際に渡される名前は、API の入口の名前(/players・/fixtures#retry など)
  const u1 = b.tryReserveUser(500, "/players"), u2 = b.tryReserveUser(500, null), j1 = b.tryReserve(500, "/fixtures#retry"), j2 = b.tryReserve(500, null);
  for (const r of [u1, u2, j1, j2]) { assert.strictEqual(r.allowed, false); assertTranslated(r.reason, [100]); }
});
t("C7 過去試合によるモデル調整(modelBacktest): 採用・不採用の理由と、リーグ別の原因の手がかり", () => {
  const mb = req("learning/modelBacktest.js");
  const ev = (ll, br, acc) => ({ n: 400, sampleSize: 400, logLoss: ll, brier: br, accuracyPct: acc, drawRecallPct: 5, drawPrecisionPct: 27, scoreTop1Pct: 10, scoreTop3Pct: 30, bttsAccuracyPct: 52, overUnderAccuracyPct: 51, totalGoalsMae: 1.25 });
  for (const [o, n] of [[ev(1.03, 0.62, 49), ev(1.01, 0.61, 50)], [ev(1.01, 0.61, 50), ev(1.03, 0.62, 49)]]) {
    const cmp = mb.compare(o, n);
    const d = mb.shouldAdopt(cmp, {});
    assertTranslated(d.reasonJa);
  }
  assertTranslated(mb.shouldAdopt(null, {}).reasonJa);
  for (const d of [{ sampleSize: 12, avgTotalGoals: 2.6, drawRatePct: 25 }, { sampleSize: 300, avgTotalGoals: 3.4, drawRatePct: 25 }, { sampleSize: 300, avgTotalGoals: 2.0, drawRatePct: 25 }, { sampleSize: 300, avgTotalGoals: 2.6, drawRatePct: 33 }, { sampleSize: 300, avgTotalGoals: 2.6, drawRatePct: 25 }, { sampleSize: 50, avgTotalGoals: 3.4, drawRatePct: 33 }, { sampleSize: 300, avgTotalGoals: null, drawRatePct: null }]) {
    const hint = mb.buildCauseHint({ diagnostics: d });
    assert.ok(typeof hint === "string" && /。$/.test(hint), JSON.stringify(d));
    assertTranslated(hint);
  }
});
t("C8 自信ランク(confidenceTiers): いちばん下の呼び名は「自信なし」。説明・実績の注記が訳される", () => {
  const ct = req("learning/confidenceTiers.js");
  assert.strictEqual(ct.RANK_LABELS_JA.skip, "自信なし");
  for (const k of Object.keys(ct.RANK_MEANING_JA)) assertTranslated(ct.RANK_MEANING_JA[k]);
  assertTranslated(ct.summarizeModel(null).reasonJa);
  assertTranslated(ct.summarizeByTier(null).reasonJa);
  assertTranslated("自信なし");
  assert.strictEqual(tr("en", "見送り"), tr("en", "自信なし"), "旧い呼び名(保存済みの応答に残る)の訳が、新しい呼び名とそろっていない");
});

t("C9 「今日のAIは昨日より賢くなったか?」(intelligenceMetrics.buildSelfAssessment)と学習計画(learningAgenda): 入力の組み合わせで作らせた文がすべて訳せる", () => {
  const im = req("learning/intelligenceMetrics.js"), la = req("learning/learningAgenda.js"), pm = req("learning/predictionModel.js");
  const m = (rate, n, offRate, offN) => ({ markets: { oneX2: { measurable: true, hitRatePct: rate, n, avgBrier: 0.6, official: offN ? { n: offN, hitRatePct: offRate } : null } } });
  const trends = [null,
    { today: m(50, 10), yesterday: m(60, 12), last7Days: m(55, 20), last30Days: m(54, 300) },
    { today: m(50, 81, 50, 81), yesterday: m(56.3, 102, 56.3, 102), last7Days: m(53.7, 356, 53.7, 356), last30Days: m(59.1, 1200, 59.1, 1200) },
    { today: m(60, 81, 60, 81), yesterday: m(52, 102, 52, 102), last7Days: m(60.7, 356, 60.7, 356), last30Days: m(55.1, 1200, 55.1, 1200) },
    { today: m(55, 81), yesterday: m(54, 102), last7Days: m(55, 356), last30Days: m(55.5, 1200) },
    { today: m(40, 35), yesterday: m(60, 40), last7Days: m(50, 31), last30Days: m(56, 1200) },
    { last7Days: m(50, 12) }, { last7Days: m(50, 40) }];
  const mcs = [null, { hasBaseline: true, knowledgeDelta: 365, memoryDelta: 84 }, { hasBaseline: true, knowledgeDelta: -12, memoryDelta: 0 }, { hasBaseline: true, knowledgeDelta: 0, memoryDelta: 0 }, { hasBaseline: true, knowledgeDelta: 5, memoryDelta: -3 }];
  const intels = [null, { vsYesterday: { reasoningScoreDelta: 0.4 } }, { vsYesterday: { reasoningScoreDelta: -0.1 } }];
  // 学習計画: 苦手クラブ(名簿のクラブ・名簿の外のクラブ)と、外れた理由のテーマ(すべての理由)
  const recs = [];
  for (let i = 0; i < 60; i++) recs.push({ resolved: true, correct: i % 2 === 0, homeTeamEn: "Team" + i, awayTeamEn: "Other" + i });
  for (let i = 0; i < 12; i++) recs.push({ resolved: true, correct: false, homeTeamEn: "Arsenal", awayTeamEn: "Opp" + i, originTeamEn: "Arsenal" });
  for (let i = 0; i < 12; i++) recs.push({ resolved: true, correct: false, homeTeamEn: "Hapoel Tel Aviv", awayTeamEn: "Opq" + i, homeTeamId: 4195 });
  const frIds = Object.keys(pm.FAILURE_REASON_LABELS_JA);
  const agendas = [null, la.buildLearningAgenda(recs, [], {})];
  for (let i = 0; i < frIds.length; i += 2) agendas.push(la.buildLearningAgenda([], frIds.slice(i, i + 2).map((id) => ({ id, labelJa: pm.FAILURE_REASON_LABELS_JA[id], count: 5 })), { weightsState: { daysSinceUpdate: 47, gate: { candidates: 12, passed: 0 } } }));
  assert.ok(agendas[1].items.some((it) => it.kind === "club" && it.tracked) && agendas[1].items.some((it) => it.kind === "club" && !it.tracked), "苦手クラブ(名簿の内と外)が作られていない");
  const seen = new Set(), verdicts = new Set();
  const add = (x) => { if (typeof x === "string" && x) seen.add(x); };
  for (const accuracyTrend of trends) for (const metricsComparison of mcs) for (const intelTrend of intels) for (const agenda of agendas) for (const weightsUpdated of [false, true]) {
    const sa = im.buildSelfAssessment({ accuracyTrend, metricsComparison, intelTrend, agenda, hypothesisStats: im.computeHypothesisStats(5, 3), weightsUpdated });
    verdicts.add(sa.verdict);
    add(sa.questionJa); add(sa.answerJa); add(sa.noteJa);
    if (sa.tomorrowPlanJa) add("📌 明日の改善: " + sa.tomorrowPlanJa); // 画面に出る形
    for (const pr of sa.proofs || []) add(`${pr.axisJa}: ${pr.valueJa}(`); // 画面では、このあとに「改善/悪化/参考・判定外」の札が続く
  }
  for (const ag of agendas) for (const it of (ag && ag.items) || []) { add(it.targetJa); add(it.reasonJa); add(it.actionJa); }
  assert.deepStrictEqual([...verdicts].sort(), ["NO", "YES", "判定不能"]);
  assert.ok(seen.size >= 250, "作らせた文が少なすぎる: " + seen.size);
  for (const x of seen) assertTranslated(x);
  for (const x of ["改善", "悪化", "不変", "参考・判定外", "YES", "NO", "判定不能"]) assertTranslated(x);
});

t("C10 サーバーが投げるエラーの文(new Error(\"…\")): すべて訳がある。失敗の記録(札:クラブ名:エラーの文)の形でも訳せる", () => {
  // サーバーのプログラムから、日本語を含む new Error(…) の文を取り出す(テストに書き写さない。増えたら、ここが気づく)
  const dirs = ["", "learning", "knowledge", "discuss", "memory", "rag", "reasoning", "llm", path.join("llm", "providers")];
  const msgs = new Set();
  for (const d of dirs) {
    const dir = path.join(S, d); if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith(".js") || f.endsWith("_test.js") || (d === "" && f !== "server.js")) continue;
      const src = fs.readFileSync(path.join(dir, f), "utf8");
      for (const m of src.matchAll(/new Error\(\s*(`(?:[^`\\]|\\.)*`|"(?:[^"\\\n]|\\.)*")\s*\)/g)) {
        let lit = m[1];
        if (!JA_ANY.test(lit)) continue;
        if (lit[0] === "`") {
          // ${…} の所に値を入れる(入れ子の波括弧を数える)。値の中の日本語(「不明」など)は、型の側で別に確かめている
          let out = "", k = 1;
          while (k < lit.length - 1) {
            if (lit[k] === "$" && lit[k + 1] === "{") { let depth = 1; k += 2; while (k < lit.length && depth > 0) { if (lit[k] === "{") depth++; else if (lit[k] === "}") depth--; k++; } out += "7"; continue; }
            if (lit[k] === "\\") { out += lit[k + 1]; k += 2; continue; }
            out += lit[k++];
          }
          lit = out;
        } else lit = JSON.parse(lit);
        msgs.add(lit);
      }
    }
  }
  assert.ok(msgs.size >= 20, "取り出せたエラーの文が少なすぎる: " + msgs.size);
  for (const msg of msgs) {
    assertTranslated(msg);
    assertTranslated("daily_view_failed:Arsenal:" + msg);
  }
  // 記録の形(dailyJob の errors)と、理由の文の中に入る形
  for (const rec of [
    "coach_check_failed:Bayern Munich:リクエストがタイムアウトしました(15000ms・接続先: サッカーデータAPI)",
    "universe_collection_failed:リクエストがタイムアウトしました(15000ms・接続先: 保存先(データベース))",
    "daily_view_failed:Barcelona:EMPTY_RESPONSE(stop_reason=max_tokens, blocks=thinking・再試行も空)",
    "daily_view_failed:Arsenal:HTTP_ERROR(http=400・credit_balance_too_low)",
    "prediction_resolve_save_failed:1234567:答え合わせの結果を保存できなかったため、次回の実行でやり直します",
    "prediction_fixture_missing:1234567:5回確認しても試合が見つからないため検証を打ち切りました",
    "lineup_check_skipped_budget:1234567:予算残量が少ないため、外れ原因の文脈照合(監督交代・スタメン入替)を見送りました",
    "accuracy_save_failed:2026-12-02:本日の採点(81件)を日次精度記録へ保存できませんでした(読み出し失敗時は上書きを避けて見送ります)",
    "weights_read_failed_prediction_skipped:all:保存済みの重みを読み出せなかったため、学習前の重みでの予測記録を避けて本日の新規予測を見送りました(upstash timeout)",
    "weekly_digest_save_failed:ダイジェストの保存に失敗しました。次回の学習で再挑戦します。",
    "過去試合によるモデル調整でエラーが発生しました(weights_read_failed:upstash timeout(保存済みの重みを読み出せなかったため見送り))。",
    "resolve_failed:20794121:APIリクエストの1日の予算(100件中、利用者用に20件を確保した残り)が不足したため「/fixtures」を見送りました(必要1件・残り0件)。API_DAILY_BUDGETを引き上げる(有料プランへの移行)と自動的に再開します。",
  ]) assertTranslated(rec);
});
t("C11 知識が増えなかった日の原因(healthCheck.diagnoseZeroKnowledge): 内訳を項目ごとの形でも返す。見出し・影響・記録の1つずつが訳せる(無料プランに戻った日の実例)", () => {
  const hc = req("learning/healthCheck.js");
  const errors = [
    "form_failed:Bayern Munich:API-Football error: {\"plan\":\"Free plans do not have access to the Last parameter.\"}",
    "form_failed:Arsenal:API-Football error: {\"plan\":\"Free plans do not have access to the Last parameter.\"}",
    "resolve_failed:20794121:APIリクエストの1日の予算(100件中、利用者用に20件を確保した残り)が不足したため「/fixtures」を見送りました(必要1件・残り0件)。API_DAILY_BUDGETを引き上げる(有料プランへの移行)と自動的に再開します。",
    "predict_failed:Arsenal:API-Football HTTP 429(1分あたりの上限に当たりました。3回待って出し直しましたが解消しませんでした)",
    "odds_failed:123:NO_ODDS", "prediction_unresolvable:123:PST",
  ];
  const d = hc.diagnoseZeroKnowledge({ date: "2026-12-08", ranAt: "2026-12-08T07:03:26Z", knowledgeItemsSavedToday: 0, knowledgeItemsDuplicateToday: 0, errors, apiBudget: { remainingForJob: 0, totalSpent: 80, dailyBudget: 100 } });
  assert.strictEqual(d.isZero, true);
  const c = d.causes.find((x) => x.code === hc.ZERO_CAUSE.ERRORS);
  assert.ok(c && Array.isArray(c.detailGroups) && c.detailGroups.length >= 2, "項目ごとの形(detailGroups)が無い");
  // 従来の1つの文(detailJa)は、項目ごとの形をつないだものと同じ(日本語の画面に出る文字は変わらない)
  const joined = c.detailGroups.map((g) => `${g.titleJa}(${g.count}件): ${g.effectJa} 例: ${g.examples.join(" / ")}`).join(" ") + (c.detailTailJa ? ` ${c.detailTailJa}` : "");
  assert.strictEqual(c.detailJa, joined);
  for (const x of d.causes) { assertTranslated(x.titleJa); if (!x.detailGroups) assertTranslated(x.detailJa); }
  for (const g of c.detailGroups) { assertTranslated(`${g.titleJa}(${g.count}件):`); assertTranslated(g.effectJa); for (const e of g.examples) if (JA_ANY.test(e)) assertTranslated(e); }
  if (c.detailTailJa) assertTranslated(c.detailTailJa);
  assertTranslated("例:");
  // 小さな取りこぼしだけの日
  const d2 = hc.diagnoseZeroKnowledge({ date: "2026-12-08", ranAt: "x", knowledgeItemsSavedToday: 0, errors: ["odds_failed:123:NO_ODDS", "odds_failed:124:NO_ODDS"] });
  for (const x of d2.causes) { assertTranslated(x.titleJa); for (const g of x.detailGroups || []) { assertTranslated(`${g.titleJa}(${g.count}件):`); assertTranslated(g.effectJa); } }
  // 決まりの表にある見出し・意味・影響のすべて
  for (const r of hc.LEARN_ERROR_RULES) { assertTranslated(r.titleJa + "(3件):"); assertTranslated(r.titleJa + "(3件)"); assertTranslated(r.meaningJa); assertTranslated(r.effectJa); }
  // 画面の側: 項目ごとの形を、見出し・影響・記録の要素に分けて出す。日本語の画面に出る文字は detailJa と同じ
  const f = pageFns("ja");
  vm.runInContext(fnSource("zeroCauseDetailHtml"), f);
  const html = f.zeroCauseDetailHtml(c);
  const text = html.replace(/<[^>]+>/g, "").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
  assert.strictEqual(text, c.detailJa, "日本語の画面に出る文字が変わっている");
  assert.ok((html.match(/<span>/g) || []).length >= c.detailGroups.length * 3, "要素に分かれていない");
  assert.strictEqual(f.zeroCauseDetailHtml({ detailJa: "古いサーバーの文 <b>" }), "古いサーバーの文 &lt;b&gt;");
});
t("C13 答え合わせが0件だった日の説明(healthCheck.diagnoseZeroVerification): 答え合わせを試みて失敗した記録があるのに「終了した試合が無かった・異常ではありません」と言わない(サッカーAPIが止まった日の誤り)", () => {
  const hc = req("learning/healthCheck.js");
  const base = { date: "2026-12-11", ranAt: "x", totalOwnPredictionsResolvedSoFar: 155 };
  const budget = "resolve_failed:20797138:APIリクエストの1日の予算(100件中、利用者用に20件を確保した残り)が不足したため「/fixtures」を見送りました(必要1件・残り0件)。API_DAILY_BUDGETを引き上げる(有料プランへの移行)と自動的に再開します。";
  const fetchErr = "resolve_failed:20797139:API-Football error: {\"requests\":\"You have reached the request limit for the day\"}";
  // 失敗の記録が無い日は、従来どおり
  const normal = hc.diagnoseZeroVerification({ ...base, errors: ["form_failed:Arsenal:x"] });
  assert.strictEqual(normal.healthy, true); assert.ok(/本日終了した対象試合がありませんでした/.test(normal.titleJa));
  assert.strictEqual(hc.diagnoseZeroVerification({ ...base, errors: [fetchErr], matchesResolvedToday: 2 }).titleJa, "2件の試合を検証しました");
  // 予算が足りずに見送った日
  const b = hc.diagnoseZeroVerification({ ...base, errors: [budget, budget] });
  assert.strictEqual(b.healthy, false); assert.strictEqual(b.resolveFailedCount, 2); assert.strictEqual(b.resolveSkippedForBudget, 2);
  assert.strictEqual(b.titleJa, "1日のAPI予算が足りず、答え合わせ待ちの2件を今日は検証できませんでした");
  assert.ok(/保留のまま残っており、次回の学習で取り直します/.test(b.detailJa) && !/異常ではありません/.test(b.detailJa));
  // 取得の失敗が混じる日・新しい予想は記録できた日
  const f = hc.diagnoseZeroVerification({ ...base, errors: [budget, fetchErr], newPredictionsLogged: 3 });
  assert.strictEqual(f.healthy, false);
  assert.strictEqual(f.titleJa, "試合結果を取得できず、答え合わせ待ちの2件を今日は検証できませんでした");
  assert.ok(/本日は新たに3件の予測を記録しています。$/.test(f.detailJa));
  for (const d of [normal, b, f, hc.diagnoseZeroVerification({}), hc.diagnoseZeroVerification({ readFailed: true }), hc.diagnoseZeroVerification({ ...base, newPredictionsLogged: 5 }), hc.diagnoseZeroVerification({ ...base, matchesResolvedToday: 4 })]) { assertTranslated(d.titleJa); if (d.detailJa) assertTranslated(d.detailJa); }
  assertTranslated("…ほか20種類を省略しました(表示件数の上限60件)", [20, 60]);
});
t("C12 自己改善(selfImprovement): 診断・提案・変更・効果測定の文を、入力の組み合わせで作らせて確かめる", () => {
  const si = req("learning/selfImprovement.js"), pm = req("learning/predictionModel.js");
  const FL = Object.values(pm.FEATURE_LABELS_JA);
  const INEFF = [[]];
  for (let i = 0; i < FL.length; i++) INEFF.push([{ labelJa: FL[i] }, { labelJa: FL[(i + 1) % FL.length] }, { labelJa: FL[(i + 5) % FL.length] }].slice(0, 1 + (i % 3)));
  const seen = new Set(); const add = (x) => { if (typeof x === "string" && x) seen.add(x); };
  for (const xg of [null, 5, 45]) for (const worst of [null, { league: "Ligat Ha'al(Israel)", hitRatePct: 0, n: 5 }, { league: "Serie A(Italy)", hitRatePct: 30, n: 12 }]) for (const c429 of [0, 12]) for (const ineff of INEFF) for (const budget of [null, 30, 88, 95]) {
    const d = { dataGaps: xg === null ? [] : [{ key: "xg", labelJa: "xG(期待得点)", missingRatePct: xg }], leagueAccuracy: worst ? [worst] : [], overallHitPct: 36.7, apiFailures: { successRatePct: c429 ? 91.2 : null, failuresByCode: { http_429: c429 } }, ineffectiveFeatures: ineff };
    const cfg = si.defaultTuneConfig();
    const props = si.buildImprovementProposals(d, cfg, { budgetUsagePct: budget });
    for (const p of props) { add(p.targetJa); add("💡 提案: " + p.proposalJa); }
    const ap = si.applyProposals(cfg, props, "2026-12-02T00:00:00Z");
    for (const a of (ap && ap.applied) || (Array.isArray(ap) ? ap : [])) add("✅ 実行: " + `${a.labelJa}を${a.from}→${a.to}へ変更(${si.EVAL_AFTER_DAYS}日後に効果測定)`);
    add(`診断: ${d.leagueAccuracy.length ? `最も弱いリーグ=${d.leagueAccuracy[0].league}(的中率${d.leagueAccuracy[0].hitRatePct}%)` : "リーグ別は判定不能"} / ${d.dataGaps.length ? `欠損最大=${d.dataGaps[0].labelJa}(${d.dataGaps[0].missingRatePct}%)` : "欠損率は判定不能"} / API成功率${d.apiFailures.successRatePct !== null ? d.apiFailures.successRatePct + "%" : "計測前"}`);
  }
  for (const knob of Object.keys(si.TUNABLE_KNOBS)) {
    add(si.TUNABLE_KNOBS[knob].labelJa);
    for (const [dir, base, now] of [["lower", 40, 30], ["lower", 40, 41], ["lower", 40, 55], ["higher", 300, 350], ["higher", 300, 300], ["higher", 300, 200], ["lower", 40, null]]) {
      const cfg = si.defaultTuneConfig();
      cfg.pendingEvaluations = [{ knob, from: 7, to: 5, metricName: "xgMissingRatePct", baseline: base, direction: dir, tolerancePt: 2, changedAt: "2026-11-01T00:00:00Z", evalAfterDays: 7, attempts: 5 }];
      for (const r of si.evaluateDueChanges(cfg, now === null ? {} : { xgMissingRatePct: now }, "2026-12-02T00:00:00Z")) { add(r.detailJa); add(r.verdict); }
    }
  }
  assert.ok(seen.size >= 60, "作らせた文が少なすぎる: " + seen.size);
  for (const x of seen) assertTranslated(x);
});

// ============ D. 言い回し ============
console.log(" D. 言い回しを改めた所");
t("D1 自信ランクのいちばん下: 画面・サーバー・道具の説明のどこにも、ランクの名前としての「見送り」が残っていない", () => {
  assert.ok(!/<span>見送り<\/span>/.test(MAIN_SRC), "画面に <span>見送り</span> が残っている");
  assert.ok(/<span class="rank-letter"><span>自信なし<\/span><\/span>/.test(MAIN_SRC));
  assert.ok(!/見送り: \$\{Number\(th\.skipPct\)\}/.test(MAIN_SRC));
  const tools = fs.readFileSync(path.join(S, "discuss", "tools.js"), "utf8");
  assert.ok(!/skip=見送り|「見送り」/.test(tools), "道具の説明に「見送り」が残っている");
  assert.ok(tools.includes("自信なし"));
});
t("D2 外部の予測(API-Football)の欄を「AI予測」と呼ばない。新しい言い方の型は、画面に組み込んである(パックを待たない)", () => {
  assert.ok(!/AI予測:\$\{OUTCOME_LABEL_JA/.test(MAIN_SRC) && !MAIN_SRC.includes("<strong>AI予測の実績</strong>") && !MAIN_SRC.includes("試合前のAI予測記録"));
  assert.ok(MAIN_SRC.includes("📡 試合前の外部の予測(API-Football)の記録: <strong>"));
  for (const s of ["✅ Norway United vs Bodo/Glimt — 外部の予測:アウェイ勝ち / 結果:アウェイ勝ち", "外部の予測の実績", "外部の予測の正答率: 66.7%", "📡 試合前の外部の予測(API-Football)の記録:"]) assertTranslated(s);
  for (const k of ["⦿ ⦿ vs ⦿ — 外部の予測:⦿ / 結果:⦿", "外部の予測の正答率: ⦿%"]) assert.ok(ENGINE_SRC.includes(JSON.stringify(k)), "画面に組み込まれていない: " + k);
});
t("D3 健康診断の見出しが読点で終わらない/自動QAの総括は、実際の質問の数で言う(「同じ8つの質問で」と決め打ちしない)", () => {
  const hc = fs.readFileSync(path.join(S, "learning", "healthCheck.js"), "utf8");
  assert.ok(!/headlineJa[^\n]*、[`"]\s*[,;]/.test(hc), "見出しが読点で終わる形が残っている");
  const qa = fs.readFileSync(path.join(S, "learning", "autoQA.js"), "utf8");
  const qaCode = qa.split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n"); // 注釈の行(直す前の言い方を書き残している)は除く
  assert.ok(!qaCode.includes("同じ8つの質問で") && qaCode.includes("同じ${qn}問の質問で、") && qaCode.includes('"同じ質問で、"'));
  assertTranslated("学習は14段階すべてを完走しました。同じ89問の質問で、昨日は言えなかったことを19件言えるようになり、69件の数値が新しくなりました。", [14, 89, 19, 69]);
});

// ============ E. 試合ページ ============
console.log(" E. 試合ページ(/match/<id>)");
const seo = req("knowledge/seoPages.js");
const REC = { fixtureId: 123456, homeTeamEn: "Arsenal", awayTeamEn: "Chelsea", homeTeamJa: "アーセナル", awayTeamJa: "チェルシー", leagueName: "Premier League", kickoff: "2026-12-06T15:00:00Z", predictedWinner: "home", homeWinPct: 55, drawPct: 25, awayWinPct: 20, confidencePct: 55, predictedScore: "2-1", resolved: true, actualWinner: "home", actualScore: { home: 2, away: 0 }, correct: true, topFactors: [{ key: "formDiff", labelJa: "直近フォーム", contribution: 0.3 }] };
t("E1 4言語で出る。言語の印(<html lang>)と、ほかの言語への案内(hreflang)が付く。日本語以外のページに、かなが残らない", () => {
  assert.deepStrictEqual(seo.PAGE_LANGS.slice().sort(), ["en", "es", "ja", "zh"]);
  for (const [lang, htmlLang] of [["ja", "ja"], ["en", "en"], ["zh", "zh-CN"], ["es", "es"]]) {
    const h = seo.renderMatchPageHtml(REC, "https://example.test", lang);
    assert.ok(new RegExp('<html lang="' + htmlLang + '"').test(h), lang + ": <html lang> が違う");
    for (const hl of ["ja", "en", "zh-CN", "es", "x-default"]) assert.ok(h.includes('hreflang="' + hl + '"'), lang + ": hreflang " + hl + " が無い");
    if (lang !== "ja") {
      const text = h.replace(/<script[\s\S]*?<\/script>/g, "").replace(/<[^>]+>/g, " ");
      assert.ok(!KANA.test(text), lang + ": かなが残っている: " + (text.match(/[^\s]*[ぁ-んァ-ヶ][^\s]*/) || [""])[0]);
      if (lang !== "zh") assert.ok(!/[一-龥]/.test(text), lang + ": 漢字が残っている: " + (text.match(/[^\s]*[一-龥][^\s]*/) || [""])[0]);
      assert.ok(h.includes("Arsenal") && h.includes("Chelsea"));
    } else {
      assert.ok(h.includes("アーセナル") && h.includes("チェルシー"));
    }
  }
});
t("E2 言語の指定の読み取り(?lang=): zh-CN・大文字も受ける。知らない値は日本語(従来と同じ)", () => {
  assert.strictEqual(seo.normLang("en"), "en"); assert.strictEqual(seo.normLang("EN"), "en");
  assert.strictEqual(seo.normLang("zh-CN"), "zh"); assert.strictEqual(seo.normLang("zh-hans"), "zh");
  assert.strictEqual(seo.normLang("es"), "es");
  for (const v of [null, undefined, "", "fr", "<script>", "ja"]) assert.strictEqual(seo.normLang(v), "ja");
  assert.ok(SERVER_SRC.includes('seoPages.normLang(parsed.searchParams.get("lang"))'), "サーバーが ?lang= を読んでいない");
  assert.ok(/cacheKeyOf\("seo-page", \[fixtureIdStr, seoOrigin, pageLang\]\)/.test(SERVER_SRC), "控えの鍵に言語が入っていない(別の言語のページが返る)");
});
t("E3 結果がまだ無い試合の説明文に「null-null」と出さない(本番にあった不具合)/見つからない試合のページも4言語", () => {
  const rec = { ...REC, resolved: false, actualScore: null, actualWinner: null, correct: null };
  for (const lang of seo.PAGE_LANGS) { const h = seo.renderMatchPageHtml(rec, "https://example.test", lang); assert.ok(!/null/.test(h.replace(/<script[\s\S]*?<\/script>/g, "")), lang + ": null が出ている"); }
  for (const lang of ["en", "zh", "es"]) { const h = seo.renderNotFoundHtml(999, "https://example.test", lang); assert.ok(!KANA.test(h.replace(/<[^>]+>/g, " ")), lang + ": 見つからないページに、かなが残っている"); }
  assert.ok(MAIN_SRC.includes('uiIsNonJa() ? "?lang=" + encodeURIComponent(String(window.appLang || "")) : ""'), "画面のリンクが言語を渡していない");
});

t("E4 試合ページの区切り: 日本語は「・」、ほかの言語は「·」(中国語のページにも日本語の中黒を出さない)", () => {
  assert.ok(seo.renderMatchPageHtml(REC, "https://example.test", "ja").includes(" ・ 2026/12/7"), "日本語のページの区切りが変わっている");
  for (const lang of ["en", "zh", "es"]) {
    const text = seo.renderMatchPageHtml(REC, "https://example.test", lang).replace(/<script[\s\S]*?<\/script>/g, "").replace(/<style[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, " ");
    assert.ok(!/[・〜]/.test(text), lang + ": 日本語の中黒・波線が残っている: " + (text.match(/.{0,20}[・〜].{0,20}/) || [""])[0]);
    assert.ok(text.includes(" · "), lang + ": 区切りが無い");
  }
});

t("E5 「アプリを開く」の行き先: 日本語のページは「/」、ほかの言語のページは、その言語を渡す(/?lang=es)。見つからない・読めないページも同じ", () => {
  assert.strictEqual(seo.appUrl("https://example.test", "ja"), "https://example.test/");
  for (const lang of ["en", "zh", "es"]) assert.strictEqual(seo.appUrl("https://example.test", lang), "https://example.test/?lang=" + lang);
  for (const v of ["fr", "", null, undefined, "<script>"]) assert.strictEqual(seo.appUrl("https://example.test", v), "https://example.test/", "知らない言語を渡している: " + v);
  const cta = (h) => { const m = /<a class="cta" href="([^"]*)">/.exec(h); assert.ok(m, "ボタンが無い"); return m[1]; };
  for (const lang of seo.PAGE_LANGS) {
    const want = lang === "ja" ? "https://example.test/" : "https://example.test/?lang=" + lang;
    assert.strictEqual(cta(seo.renderMatchPageHtml(REC, "https://example.test", lang)), want, lang + ": 試合ページ");
    assert.strictEqual(cta(seo.renderNotFoundHtml(999, "https://example.test", lang)), want, lang + ": 見つからないページ");
    assert.strictEqual(cta(seo.renderUnavailableHtml(999, "https://example.test", lang)), want, lang + ": 読めないページ");
  }
});

// ============ F. 画面・サービスワーカー・マニフェスト ============
console.log(" F. 画面・サービスワーカー・マニフェスト・サーバー");
t("F1 サービスワーカー: 版 v1044 以上・言語パックを控える・サーバーが失敗を返したら控えを使う", () => {
  const sw = fs.readFileSync(findUp("sw.js"), "utf8");
  const swm = /CACHE_NAME = "soccer-ai-shell-v(\d+)"/.exec(sw); assert.ok(swm && Number(swm[1]) >= 1044, sw.slice(0, 600)); // v104.5 で画面を更新したので版を進めた(1044 以上。v105 で 1050 になったので数で比べる)
  assert.ok(/PACK_RE\s*=/.test(sw) && sw.includes("isPack && fresh && !fresh.ok"));
});
t("F2 マニフェスト(ホーム画面に追加したときの名前): 3言語ぶんがあり、画面は選んだ言語のものに差し替える", () => {
  for (const [l, name, lang] of [["en", "Football Analysis AI", "en"], ["zh", "足球分析AI", "zh-CN"], ["es", "IA de Análisis de Fútbol", "es"]]) {
    const m = JSON.parse(fs.readFileSync(findUp("manifest." + l + ".webmanifest"), "utf8"));
    assert.strictEqual(m.name, name); assert.strictEqual(m.lang, lang);
    assert.ok(!KANA.test(JSON.stringify(m)), l + ": マニフェストに、かなが残っている");
  }
  assert.ok(ENGINE_SRC.includes('mfLink.setAttribute("href", "/manifest." + appLang + ".webmanifest")'));
});
t("F3 ページの説明文(description・og:title など)も、選んだ言語に差し替える。その訳は画面に組み込んである", () => {
  assert.ok(ENGINE_SRC.includes("meta[name=\"description\"]") && ENGINE_SRC.includes("meta[property=\"og:description\"]") && ENGINE_SRC.includes("mEl.setAttribute(\"content\", localPunct(mTr, true))"));
  for (const name of ["description", "og:title", "og:description"]) {
    const m = new RegExp('<meta (?:name|property)="' + name + '" content="([^"]+)">').exec(HTML);
    assert.ok(m, name + " が無い");
    assertTranslated(m[1]);
    assert.ok(ENGINE_SRC.includes(JSON.stringify(m[1]) + ":"), name + " の訳が画面に組み込まれていない");
  }
});
t("F4 会話の答え: 見出し(一般論・反対意見・今後)と本文を別の要素にする(本文の言語に関係なく、見出しが訳される)", () => {
  for (const lab of ["🌍 一般論:", "🔄 反対意見:", "📈 今後:"]) {
    assert.ok(MAIN_SRC.includes("<span>" + lab + "</span> ${escapeHtml(resp."), "見出しが本文と同じ文字のかたまりのまま: " + lab);
    assertTranslated(lab);
  }
});
t("F5 コピー・シェアの文も、選んだ言語で作る(選手カード・予想)", () => {
  assert.ok(MAIN_SRC.includes("const cL = (s) => (copyNonJa ? window.t(s) : s);"));
  for (const s of ["⚽ AIサッカー分析", "総合評価", "タイプ", "即戦力", "ビッグクラブ向き", "育成向き", "#サッカー分析AI", "今日のAI予想", "予想スコア", "サッカー分析AI", "ホーム勝利", "アウェイ勝利", "引き分け"]) assertTranslated(s);
});
t("F6 画面に最初から出る欄(学習ダッシュボード)の型は、画面に組み込んである(パックが遅れても日本語が残らない)", () => {
  for (const k of ["/⦿クラブ(追跡対象) ・ 👤 選手更新:", "⦿位 ⦿(寄与⦿)← 供給元: ⦿", "📖 よく使われた知識:", "⦿: 基礎点⦿点", "▸ AIがこれを学ぶべきと判断した理由: ⦿", "✅ 実行: ⦿", "💡 提案: ⦿", "⦿を比較から外す"]) {
    assert.ok(ENGINE_SRC.includes(JSON.stringify(k)), "画面に組み込まれていない: " + k);
  }
});

t("F7 英語・スペイン語: 要素の境目の空白(「Everton to win(most likely…」「68min」「Both teams score49%」とくっつかない)", () => {
  // 翻訳の仕組みから、境目を調べる関数だけを取り出して動かす(本物の画面の部品の代わりに、同じ形の入れ物を使う)
  const sb = {}; vm.createContext(sb);
  const decl = (re) => { const m = re.exec(ENGINE_SRC); assert.ok(m, "宣言が見つからない: " + re); return m[0]; };
  vm.runInContext([decl(/var SP_INLINE = \{[^}]*\};/), decl(/var SP_LET = [^;]*;/), engineFnSource("spEdge"), engineFnSource("spPrev"), engineFnSource("spTight")].join("\n"), sb);
  const tight = (a, b) => sb.spTight(a, b);
  // 入れるべき所
  for (const [a, b] of [["Everton to win", "(most likely score 1-0)"], ["26%", "("], ["#1", "(40 pts)"], ["GK (goalkeeper)", "("], ["68", "min"], ["0", "Goals"], ["229", "matches"], ["Both teams score", "49%"], ["clean sheets", "45%(229"], ["latest competitive match.", "Time for a fresh start"], ["Gana Newcastle", "(marcador más probable 0-1)"]]) assert.strictEqual(tight(a, b), true, `空白を入れるべき: 「${a}」+「${b}」`);
  // 入れてはいけない所(すでに空白がある・序数・1字の印・記号・日本語と中国語)
  for (const [a, b] of [["Everton to win ", "(most"], ["Everton to win", " (most"], ["1", "st"], ["2", "nd place"], ["learned v", "7"], ["47", "%"], ["2", "-1"], ["Rank", ":"], ["L.", "Fernandez"], ["勝利", "(最も可能性が高いスコア 1-0)"], ["主场胜", "(最可能比分 1-0)"], ["3", "x"], ["", "(a)"], ["a", ""]]) assert.strictEqual(tight(a, b), false, `空白を入れてはいけない: 「${a}」+「${b}」`);
  // となりの文字の探し方: 太字などの行内の要素はまたぐ。行を分ける要素(div・li・br)はまたがない
  const T = (v) => ({ nodeType: 3, nodeValue: v });
  const El = (name, ...kids) => { const el = { nodeType: 1, nodeName: name }; el.firstChild = kids[0] || null; el.lastChild = kids[kids.length - 1] || null; kids.forEach((k, i) => { k.parentNode = el; k.previousSibling = kids[i - 1] || null; k.nextSibling = kids[i + 1] || null; }); return el; };
  const t1 = T("Everton to win"), t2 = T("(most likely score 1-0)");
  El("P", El("STRONG", t1), t2);
  assert.strictEqual(sb.spPrev(t2), t1);
  const t3 = T("68"), t4 = T("min");
  El("DIV", El("B", El("SPAN", t3)), El("SMALL", t4));
  assert.strictEqual(sb.spPrev(t4), t3);
  const t5 = T("abc"), t6 = T("(x)");
  El("DIV", El("DIV", t5), t6);
  assert.strictEqual(sb.spPrev(t6), null, "行を分ける要素をまたいでいる");
  const t7 = T("abc"), t8 = T("(x)");
  El("P", t7, El("BR"), t8);
  assert.strictEqual(sb.spPrev(t8), null, "改行(br)をまたいでいる");
  const t9 = T("abc"), t10 = T("(x)");
  El("P", t9, El("I"), t10);
  assert.strictEqual(sb.spPrev(t10), null, "中身の無い要素(色の印など)をまたいでいる");
  // 英語・スペイン語の画面だけで働く
  assert.ok(ENGINE_SRC.includes('var SP_ON = appLang === "en" || appLang === "es";') && ENGINE_SRC.includes("if (!SP_ON || !root) return;"));
});
t("F8 とてもせまい画面(幅 359px 以下)の崩れ: スペイン語の札は札の中で折り返す(となりの札・画面の外へはみ出さない)/3つ並びの見出しは余白を詰める/語を折るときはハイフン", () => {
  const m = /@media \(max-width: 359px\) \{\s*\/\* 英語・スペイン語は[\s\S]*?\n  \}/.exec(HTML);
  assert.ok(m, "せまい画面のための決まりが無い");
  const block = m[0];
  assert.ok(/html\[lang="en"\] body, html\[lang="es"\] body \{ -webkit-hyphens: auto; hyphens: auto; \}/.test(block), "語を折るときのハイフンの設定が無い");
  assert.ok(/\.vz-kf \{ padding: 0 8px; \}/.test(block), "3つ並びの余白を詰めていない");
  assert.ok(/html\[lang="es"\] \.vz-rl \.vz-pill, html\[lang="es"\] \.vz-kf \.vz-pill \{[^}]*white-space: normal;[^}]*max-width: 100%;/.test(block), "スペイン語の札を折り返す設定が無い");
  // 札の中の語にはハイフンを入れない(「supe-rior」と切らない)
  assert.ok(/\.vz-pill \{ -webkit-hyphens: manual; hyphens: manual; \}/.test(HTML));
  // 幅 360px 以上・日本語の見た目は変えていない(レーダー図の札のもとの決まりは、そのまま)
  assert.ok(HTML.includes(".vz-rl .vz-pill { font-size: 10.5px; padding: 3px 7px 3px 6px; }"), "レーダー図の札のもとの決まりが変わっている");
  // スマホの幅(520px 以下)の英語・スペイン語: ランクの名前は、札と自信の数字の下の行に出す(試合の分析の中の予想カードで「confide / nce」と語の途中で折れた)
  const m2 = /@media \(max-width: 520px\) \{[\s\S]*?\n  \}/.exec(HTML);
  assert.ok(m2 && m2[0].includes('html[lang="en"] .rank-band, html[lang="es"] .rank-band { grid-template-areas: "letter cap conf" "label label label" "why why why"; }'), "スマホの幅で、ランクの名前を下の行に出す決まりが無い");
  assert.ok(HTML.indexOf("@media (max-width: 520px)") < HTML.indexOf("@media (max-width: 380px) {\n    /* 幅の狭い画面: ランクの名前"), "幅 380px 以下の決まりより前に置く(あとの決まりが勝つ)");
  // 英語・スペイン語: 見出しとして出す言葉(ランクの呼び名・対決のボタン)は、頭の1字を大文字に(文字そのものは変えない)。
  //   v104.5: 対決のボタンは、中の <span> に当てる。スマホの幅では button が inline-flex になり、::first-letter は flex の入れ物そのものには付かない
  //   (v104.4 の決まりは、パソコンの幅でしか効いていなかった。スペイン語・幅390px の写真で「victoria de Sassuolo」が小文字のままだった)
  assert.ok(HTML.includes('html[lang="en"] .rank-band .rank-label::first-letter, html[lang="es"] .rank-band .rank-label::first-letter,'), "ランクの呼び名の頭の字の決まりが無い");
  assert.ok(HTML.includes('html[lang="en"] .duel-pick-btn > span::first-letter, html[lang="es"] .duel-pick-btn > span::first-letter { text-transform: uppercase; }'), "対決のボタンの頭の字の決まりが無い");
  assert.ok(HTML.includes(".duel-pick-btn > span { display: inline-block; }"), "中の <span> がブロックとして扱われない(::first-letter が付かない)");
  assert.ok(!/\.duel-pick-btn::first-letter/.test(HTML), "flex の入れ物(ボタンそのもの)に ::first-letter を当てている");
  const duelRow = fnSource("duelPickRowHtml");
  for (const pick of ["home", "draw", "away"]) assert.ok(new RegExp('data-pick="' + pick + '"[^>]*><span>[^<]+</span></button>').test(duelRow), pick + ": ボタンの文字を <span> で包んでいない");
  // スマホの幅では、ボタンは inline-flex(押しやすい大きさにする決まり)。この決まりがあるかぎり、ボタンそのものへの ::first-letter は効かない
  assert.ok(/@media \(max-width: 760px\) \{[\s\S]{0,400}?button \{ display: inline-flex;/.test(HTML), "スマホの幅のボタンの決まりが変わった(頭の字の当て方を見直すこと)");
});

// ============ G. いろいろな欄の実例 ============
console.log(" G. いろいろな欄の実例(模擬世界の画面と、本番の保存データに出ていた文)");
t("F9 日付の書き方: 英語は「Dec 6」「Dec 6, 21:05」、スペイン語は「6 dic」「6 dic, 21:05」(月/日の数字だけだと、6月12日と読める)。日本語・中国語は従来どおり", () => {
  const mk = (lang) => { const sb = { window: { appLang: lang }, Intl }; vm.createContext(sb); vm.runInContext(fnSource("uiFmtDate"), sb); return sb; };
  const d = new Date("2026-12-06T12:05:00Z"); // 日本時間 12/6 21:05
  const o1 = { timeZone: "Asia/Tokyo", month: "numeric", day: "numeric" }, o2 = { timeZone: "Asia/Tokyo", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" };
  assert.strictEqual(mk("ja").uiFmtDate(d, o1), "12/6"); assert.strictEqual(mk("ja").uiFmtDate(d, o2), "12/6 21:05");
  assert.strictEqual(mk("zh").uiFmtDate(d, o1), "12/6"); assert.strictEqual(mk("zh").uiFmtDate(d, o2), "12/6 21:05");
  assert.strictEqual(mk("en").uiFmtDate(d, o1), "Dec 6"); assert.strictEqual(mk("en").uiFmtDate(d, o2), "Dec 6, 21:05");
  assert.strictEqual(mk("es").uiFmtDate(d, o1), "6 dic"); assert.strictEqual(mk("es").uiFmtDate(d, o2), "6 dic, 21:05");
  // 真夜中は 00 時(24 時と書かない)・年をまたぐ日
  assert.strictEqual(mk("en").uiFmtDate(new Date("2026-12-05T15:00:00Z"), o2), "Dec 6, 00:00");
  assert.strictEqual(mk("es").uiFmtDate(new Date("2026-12-31T16:30:00Z"), o2), "1 ene, 01:30");
  assert.strictEqual(mk("en").uiFmtDate(new Date("2026-09-01T03:00:00Z"), o1), "Sep 1");
  // 古いブラウザが、時刻を 12時間の形(午前/午後つき)や「24時」で返したときも、24時間の 0〜23 時に直す
  const fake = (parts) => { const sb = { window: { appLang: "en" }, Intl: { DateTimeFormat: function () { return { formatToParts: () => parts }; } } }; vm.createContext(sb); vm.runInContext(fnSource("uiFmtDate"), sb); return sb.uiFmtDate(d, o2); };
  const P = (h, extra) => [{ type: "month", value: "12" }, { type: "day", value: "6" }, { type: "hour", value: h }, { type: "minute", value: "05" }].concat(extra || []);
  assert.strictEqual(fake(P("09", [{ type: "dayPeriod", value: "PM" }])), "Dec 6, 21:05");
  assert.strictEqual(fake(P("12", [{ type: "dayPeriod", value: "AM" }])), "Dec 6, 00:05");
  assert.strictEqual(fake(P("12", [{ type: "dayPeriod", value: "PM" }])), "Dec 6, 12:05");
  assert.strictEqual(fake(P("24")), "Dec 6, 00:05");
  assert.strictEqual(fake(P("xx")), "12/6 21:05", "読めない値のときは、これまでの書き方に戻す");
  // 12か月ぶん(日本語の出力と同じ日を指す)
  for (let m = 0; m < 12; m++) {
    const dd = new Date(Date.UTC(2026, m, 15, 3, 0, 0));
    const en = mk("en").uiFmtDate(dd, o1), es = mk("es").uiFmtDate(dd, o1);
    assert.strictEqual(en, ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][m] + " 15");
    assert.strictEqual(es, "15 " + ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sept", "oct", "nov", "dic"][m]);
    assert.strictEqual(mk("ja").uiFmtDate(dd, o1), (m + 1) + "/15");
  }
  // 画面の中に、月/日の数字だけの日付を直接作っている所が残っていない(時刻だけ・日の比較は対象外)
  const left = MAIN_SRC.split("\n").filter((l) => /toLocale(?:Date)?String\("ja-JP",\s*\{[^}]*month: "numeric"/.test(l));
  assert.deepStrictEqual(left.map((l) => l.trim().slice(0, 80)), []);
  assert.ok((MAIN_SRC.match(/uiFmtDate\(/g) || []).length >= 15, "uiFmtDate を使う所が減っている");
  // 月の名前になっても続きの文が訳されるように、日付は別の要素にしてある
  for (const need of ['<span>${esc(when)}</span> ${esc(match)} — <span>AI予想</span>', '<span>${esc(when)}</span> ${VZ.teamIcon(r.homeTeamId, null)}${esc(myClubName(r.homeEn))}', '<span>${e.at ? uiFmtDate(new Date(e.at), { month: "numeric", day: "numeric" }) : ""}</span> [${escapeHtml(e.type || "")}]']) assert.ok(MAIN_SRC.includes(need), "日付が別の要素になっていない: " + need);
  assertTranslated("エヴァートン vs マンチェスター・シティ —");
  assertTranslated("レアル・マドリード 3-1 アスレティック・ビルバオ");
  assertTranslated("[change] 学習計画の優先クラブ数(上限)を5→6へ変更(3日後に効果測定)", [5, 6, 3]);
  assertTranslated("🕓 予想生成: Dec 6, 13:02(毎朝の学習時。フォーム・怪我などの材料もその時点の実測)");
  assertTranslated("次の試合(日本時間 6 dic, 21:00)");
  // シェア画像: 名前が無いときの言葉・区切りも、画面の言語で
  assert.ok(MAIN_SRC.includes('|| window.t("ホーム")') && MAIN_SRC.includes('|| window.t("アウェイ")') && MAIN_SRC.includes('const meta = window.t(`${p.league || ""}${dateStr ? " ・ " + dateStr : ""}`);'));
  assert.strictEqual(tr("en", "ホーム"), "Home"); assert.strictEqual(tr("en", "Premier League ・ Dec 6"), "Premier League · Dec 6");
});
t("F10 値が無い(null)項目を 0 と表示しない(「主力の平均評価点: 0.00 vs 0.00」「自信 0%」「評価0」と出ていた)", () => {
  // 画面の関数を取り出して動かす
  const sb = { window: { appLang: "ja", t: (x) => x }, escapeHtml: (x) => String(x) };
  vm.createContext(sb);
  vm.runInContext([fnSource("predBasisLineHtml"), fnSource("predRankConfPct")].join("\n"), sb);
  const basis = (sr) => sb.predBasisLineHtml({ basis: { used: [{ labelJa: "直近フォーム" }], missing: [{ labelJa: "主力選手の評価点(今季の実測平均)" }], basisKind: "measured", squadRatings: sr } });
  // サーバーは、主力の評価点を取得できなかった予想に { home: null, away: null } を返す(learning/dailyJob.js)
  assert.ok(!basis({ home: null, away: null }).includes("主力の平均評価点"), "null を 0.00 と表示している: " + basis({ home: null, away: null }));
  assert.ok(!basis({ home: 6.9, away: null }).includes("主力の平均評価点"), "片方が null なのに表示している");
  assert.ok(!basis({ home: "", away: "" }).includes("主力の平均評価点"));
  assert.ok(!basis(null).includes("主力の平均評価点"));
  assert.ok(basis({ home: 6.87, away: 6.89 }).includes("<span>主力の平均評価点</span>: 6.87 vs 6.89"), basis({ home: 6.87, away: 6.89 }));
  assert.ok(basis({ home: "6.5", away: 7 }).includes("6.50 vs 7.00"), "数字の文字列は、従来どおり数値として扱う");
  assert.ok(basis({ home: null, away: null }).includes("未取得のため考慮していないデータ"), "ほかの部分は従来どおり出す");
  // 自信ランクの帯の数字: 予想時の自信が記録に無い(null)ときは、今カードに出している自信を使う(0% と出さない)
  assert.strictEqual(sb.predRankConfPct({ tier: { rank: "A", confPct: null }, confidence: { displayPct: 63 } }), 63);
  assert.strictEqual(sb.predRankConfPct({ tier: { rank: "A", confPct: 61 }, confidence: { displayPct: 63 } }), 61);
  assert.strictEqual(sb.predRankConfPct({ tier: { rank: "A", confPct: null }, confidence: { displayPct: null } }), null);
  assert.strictEqual(sb.predRankConfPct({ tier: { rank: "A", confPct: 0 }, confidence: null }), 0, "本当の 0 は 0 のまま");
  // サーバーの側: ランクはあるが自信の数字が無い記録には、confPct: null を返す(= 画面に null が届く)
  const tiers = req("learning/confidenceTiers.js");
  const view = tiers.viewFor({ tier: { rank: "A" } }, null, null);
  assert.strictEqual(view.rank, "A"); assert.strictEqual(view.confPct, null);
  // 画面のどこでも、Number.isFinite(Number(x)) の前に「x が null でない」を確かめている(Number(null) は 0)
  const re = /Number\.isFinite\(Number\(([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*|\[[^\]()]*\])*)\)\)/g; let m; const unguarded = []; let total = 0;
  while ((m = re.exec(MAIN_SRC))) {
    total++;
    const back = MAIN_SRC.slice(Math.max(0, m.index - 160), m.index);
    const e = m[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (!new RegExp(e + "\\s*(?:===|!==|!=|==)\\s*null").test(back)) unguarded.push(m[1]);
  }
  assert.ok(total >= 40, "調べる所が見つからない(書き方が変わった?): " + total);
  assert.deepStrictEqual(unguarded, []);
  // 試合後の MOTM 候補(v97 で直したつもりが、null を 0 として通していた)・根拠の利用の件数
  assert.ok(MAIN_SRC.includes('const motmRatingOf = (m) => (m && (m.rating != null && m.rating !== "" && Number.isFinite(Number(m.rating))) ? Number(m.rating) : null);'));
  assert.ok(MAIN_SRC.includes('const ragNum = (v) => ((v != null && v !== "" && Number.isFinite(Number(v))) ? Number(v) : "—");'));
});
t("F11 URL の言語(/?lang=es): 試合ページから来た人を、そのページの言語で迎える。保存した選択が優先・保存はしない・言語を選ぶ窓は出さない。保存できない環境の切り替えも URL で", () => {
  // 翻訳の仕組みを、保存の中身(stored)・URL の ? 以降(search)・保存できるか(storageWorks)を変えて読み込み、選ばれた言語を見る
  const bootWith = (stored, search, storageWorks) => {
    const store = {}; if (stored != null) store.appLang = stored;
    const has = (k) => Object.prototype.hasOwnProperty.call(store, k);
    const sandbox = {
      document: { readyState: "loading", addEventListener() {}, getElementById() { return null; }, querySelectorAll() { return []; }, querySelector() { return null; }, createElement() { return { setAttribute() {}, appendChild() {}, style: {} }; }, documentElement: { setAttribute() {}, style: {} }, body: null },
      localStorage: {
        getItem: (k) => (has(k) ? store[k] : null),
        setItem: (k, v) => { if (!storageWorks) throw new Error("storage denied"); store[k] = String(v); },
        removeItem: (k) => { if (!storageWorks) throw new Error("storage denied"); delete store[k]; },
      },
      location: { reload() {}, href: "http://localhost/" + search, search }, navigator: { language: "en" },
      console, setTimeout, clearTimeout, fetch: () => Promise.reject(new Error("no fetch")), TextDecoder, Uint8Array, Set, Map,
    };
    sandbox.window = sandbox; sandbox.self = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(ENGINE_SRC, sandbox, { filename: "i18n-engine.js" });
    return { lang: sandbox.appLang, isSet: sandbox.appLangIsSet, saved: has("appLang") ? store.appLang : null, keys: Object.keys(store) };
  };
  // 言語をまだ選んでいない人: URL の言語で開く。保存はしない(確かめ用の鍵も残さない)
  for (const [search, want] of [["?lang=es", "es"], ["?lang=en", "en"], ["?lang=zh", "zh"], ["?lang=zh&from=x", "zh"], ["?from=x&lang=en", "en"]]) {
    const r = bootWith(null, search, true);
    assert.strictEqual(r.lang, want, search); assert.strictEqual(r.isSet, false, search + ": 選んだことになっている");
    assert.strictEqual(r.saved, null, search + ": 保存している"); assert.deepStrictEqual(r.keys, [], search + ": 保存先に鍵が残っている");
  }
  // 選んで保存してある人: その選択が優先(URL の言語は使わない)
  for (const stored of ["ja", "en", "zh", "es"]) { const r = bootWith(stored, "?lang=es", true); assert.strictEqual(r.lang, stored); assert.strictEqual(r.isSet, true); }
  // 知らない値・日本語・指定なしは、これまでどおり日本語
  for (const search of ["", "?lang=", "?lang=ja", "?lang=fr", "?lang=zh-TW", "?lang=EN", "?lang=esp", "?xlang=es", "?from=x", "?lang=%65s"]) assert.strictEqual(bootWith(null, search, true).lang, "ja", JSON.stringify(search));
  // 選んだ言語を保存できない環境(サイトのデータの保存を止めているブラウザなど)でも、URL の言語で開く。
  //   この環境では、🌐 で選んだ言語を URL(?lang=)に入れて開き直す(その場で置き換えると、日本語の画面のために作った形が訳せずに残る)
  { const r = bootWith(null, "?lang=es", false); assert.strictEqual(r.lang, "es"); assert.strictEqual(r.isSet, false); assert.strictEqual(bootWith(null, "", false).lang, "ja"); }
  const choice = engineFnSource("applyLangChoice");
  const iSaved = choice.indexOf("if (savedOk) {"), iNav = choice.indexOf("location.replace(uNav.toString())"), iInPlace = choice.indexOf("applyToWholePage();");
  assert.ok(iSaved >= 0 && iNav > iSaved && iInPlace > iNav, "保存できないときは、その場の置き換えより先に、URL に入れて開き直す");
  assert.ok(choice.includes('uNav.searchParams.delete("lang");') && choice.includes('if (lang !== "ja") uNav.searchParams.set("lang", lang);'), "日本語に戻すときは ?lang= を外す");
  assert.ok(choice.includes('if (uNav.toString() !== String(location.href)) {'), "同じ URL へ開き直し続けない");
  assert.ok(choice.indexOf('localStorage.removeItem("appLang")') > iSaved && choice.indexOf('localStorage.removeItem("appLang")') < iNav, "読めるだけの古い選択を消してから開き直す");
  // 開き直す先の URL を、同じ式で作って確かめる(ほかの指定(?from=)と # は残す)
  const nextUrl = (href, lang) => { const uNav = new URL(href); uNav.searchParams.delete("lang"); if (lang !== "ja") uNav.searchParams.set("lang", lang); return uNav.toString(); };
  assert.strictEqual(nextUrl("https://example.test/", "en"), "https://example.test/?lang=en");
  assert.strictEqual(nextUrl("https://example.test/?lang=en", "zh"), "https://example.test/?lang=zh");
  assert.strictEqual(nextUrl("https://example.test/?from=x&lang=es#top", "ja"), "https://example.test/?from=x#top");
  assert.strictEqual(nextUrl("https://example.test/?lang=es&from=x", "en"), "https://example.test/?from=x&lang=en");
  // URL の言語で開いたときは、最初の「言語を選ぶ窓」を出さない。それ以外の初回は、これまでどおり出す
  assert.ok(ENGINE_SRC.includes('if (!window.appLangIsSet && appLangFromUrl === null && storageOk()) showLangModal(true);'), "言語を選ぶ窓の条件が変わっている");
  assert.ok(ENGINE_SRC.includes('var appLangFromUrl = readLang() === null ? urlLang() : null;') && ENGINE_SRC.includes('var appLang = readLang() || appLangFromUrl || "ja";'));
});
t("F12 聞き返しの候補(・クラブ名)を押したとき、利用者の発言に頭の中黒を残さない(日本語以外では「·」+空白に直っているのに、「・」だけを取っていた)", () => {
  const m = /cl\.textContent\.replace\((\/\^\[[^\]\n]+\]\[[^\]\n]+\]\*\/), ""\)/.exec(MAIN_SRC);
  assert.ok(m, "聞き返しの候補の名前を取り出す行が見つからない(書き方が変わった?)");
  const re = vm.runInNewContext(m[1]);
  const strip = (x) => x.replace(re, "");
  // 候補の文字は「・」+名前(画面の側で作る)。翻訳の仕組みは、英語・スペイン語で「· 」に、中国語で「·」に直す
  assert.ok(MAIN_SRC.includes('class="chat-followup-btn chat-clarify-btn"') && /chat-clarify-btn"[^\n]*>・\$\{escapeHtml\(o\.label\)\}<\/button>/.test(MAIN_SRC), "候補の文字の作り方が変わっている");
  for (const lang of ["en", "es"]) {
    const shown = tr(lang, "・Manchester City");
    assert.strictEqual(shown, "· Manchester City", lang + ": 画面に出る形");
    assert.strictEqual(strip(shown), "Manchester City", lang + ": 中黒が残る");
  }
  assert.strictEqual(strip("·曼城"), "曼城"); assert.strictEqual(strip("· Real Madrid"), "Real Madrid");
  // 日本語の画面は、これまでと同じ(頭の「・」を1つ取るだけ。名前の中の「・」は残す)
  assert.strictEqual(strip("・マンチェスター・シティ"), "マンチェスター・シティ"); assert.strictEqual(strip("Arsenal"), "Arsenal");
  assert.strictEqual(strip("・・二重"), "・二重");
});
const PROBES = [
  // 学習ダッシュボード(画面の側の文)
  ["/192クラブ(追跡対象) ・ 👤 選手更新:", [192]],
  ["/192クラブ(追跡対象) ・\n      👤 選手更新:", [192]],
  ["(重複除外8) ・ 順位", [8]], ["(試行12994件・失敗0件・サーバー起動からの実測)", [12994]],
  ["(82.6%) を予測済み / 未予測 30クラブ", ["82.6", 30]], ["まだ予測していないクラブの例: Real Madrid、Manchester City、Barcelona", []],
  ["/192クラブ ・ 名簿 45 ・ 順位表 32リーグ ・ xG 6", [192, 45, 32]], ["人 (名簿から 0 / 詳細成績から 400) ・ 検索できる状態", [400]],
  ["1位 過去対戦成績(寄与+0.0064)← 供給元: 過去対戦の実データ(head-to-head API)", ["+0.0064"]],
  ["2位 順位・勝点(寄与+0.0035)← 供給元: 順位表の知識(standings)、クラブ調査ファイルの順位欄", ["+0.0035"]],
  ["4位 ホーム/アウェイ別の成績(寄与+0.0001)← 供給元: ホーム/アウェイ別成績(fixtures集計)、クラブ調査ファイルのフォーム欄", []],
  ["API-Football(契約中の実データソース): 基礎点95点", [95]], ["AIによる推定(実測ではありません): 基礎点20点", [20]],
  ["現在の自己調整値: xG収集周期7日 ・ 選手詳細上限400人 ・ 優先クラブ枠6", [7, 400, 6]],
  ["✅ 実行: Ligat Ha'al(Israel)の的中率が0%(全体36.7%より36.7pt低い・5件)のため、学習計画の優先クラブ枠を広げてLigat Ha'al(Israel)のクラブを重点収集します。", ["36.7"]],
  ["💡 提案: チームの地力(長期レーティング)が予測を悪化させていると実測されています。次回の重み学習で自動的に0化候補になります(ホールドアウト検証を通過した場合のみ採用される既存の安全機構に委ねます)。", []],
  ["▸ AIがこれを学ぶべきと判断した理由: 直近の試合で基本フォーメーションが変わりました。戦い方の意図が変わった可能性があるため、注目すべき変化だと判断しました。", []],
  ["本日の記録 3件の内訳(うち実際に取得できなかったもの 1件)", [3, 1]],
  ["ℹ️ 現在のデータソースでは更新できない項目(3種類)と、その理由を見る", [3]], ["🔁 今日は取得できなかったが明日再試行する項目(91件)を見る", [91]],
  ["✅ 直近うまくいっている判断基準(本日16件の的中を分析):", [16]],
  ["/ 7500件(うち20件は利用者の操作用に確保)。日次学習に使える残り: 4971件。", [7500, 20, 4971]],
  ["比較した2日の差 — 知識: 0件 / 記憶: -3件 / 的中率: -1.5pt", ["-1.5"]], ["前日比 — 知識: +208件 / 記憶: +33件 / 的中率: 比較不可", [208]],
  ["3件 見つけ、2件 を自動で直しました。まだ 1件 残っています。", [3, 2, 1]],
  ["12戦・的中58.3%", [12, "58.3"]], ["/ 34人(撃破5・12戦)", [34, 5, 12]], ["に似ている選手 5人", [5]], ["K. Novakを比較から外す", ["K. Novak"]],
  ["スコア一致の推移: 直近7日 11.2%(356件) ・ 直近30日 測定なし", ["11.2", 356]], ["推移: 直近7日 測定なし ・ 直近30日 59.1%(1200件)", ["59.1"]],
  ["アーセナル: 実データの裏付け ★2→★4(11/3→11/20)", ["★2→★4"]], ["Memory利用率: 60%(前回の結論を思い出せた割合・対象5件)", [60, 5]],
  // サーバーが作る文(本番の保存データ・模擬世界の応答に実際に出ていたもの)
  ["男子サッカー専用の方針により、女子大会の成績しか持たない選手を収集・索引から除外しました(本日の新規判定27人・記憶済み27人・索引から削除25人)。クラブの照合先が女子チームになっていた場合や、提供元が男子チームに女子部門の成績を紐づけている場合に起きる混入です(照合先の誤りは、毎日の本人確認で検出して自動で照合し直します)。例: G. Gwinn(Frauen Bundesliga)、L. Oberdorf(Frauen Bundesliga)、L. Dallmann(Frauen Bundesliga)", [27, 25, "G. Gwinn"]],
  ["男子サッカー専用の方針により、女子大会の成績しか持たない選手を収集・索引から除外しました(本日の新規判定0人・記憶済み27人・索引から削除0人・男子成績が確認できて復帰3人)。クラブの照合先が女子チームになっていた場合や、提供元が男子チームに女子部門の成績を紐づけている場合に起きる混入です(照合先の誤りは、毎日の本人確認で検出して自動で照合し直します)。", [27, 3]],
  ["アーセナルにBukayo Saka選手の退団が記録されました(移籍先: Chelsea)", ["Bukayo Saka", "Chelsea"]],
  ["アーセナルの負傷・出場停止者が2人から3人に増えました", [2, 3]],
  ["ID 271 は「国不明 / Superliga(種別不明)」でした。想定している「デンマーク・スーペルリーガ」と国が一致しないため、学習には使いません。", [271]],
  ["オッズあり(市場合成): 学習用300件では T=1(何もしない)が最良でした。較正しません。", [300]],
  ["表示元: 勝敗確率と整合するスコア分布。整合版が有意に悪化(改善 -0.002・z=-2.1)したため λ版へ戻す。較正: 2.5点以上 T=1.2 採用 / 両チーム得点 なし", ["-0.002", "1.2"]],
  ["[AI自身の予測実績] 2026-11-03 Arsenal対Chelsea: ホーム勝ちと予想→実際2-1(的中)", ["2026-11-03", "2-1"]],
  ["信頼度95%(API-Football(契約中の実データソース)・3時間前に取得)", [95, 3]],
  ["市場オッズ(ブックメーカーの評価)を軽視した", []], ["チームの地力(長期レーティング)を重視しすぎた", []],
  ["予算残量が安全ラインを下回ったため、選手の詳細成績の更新を120人で打ち切りました(残り280人は明日以降)。", [120, 280]],
  ["APIの1日予算に達したため、収集を打ち切りました(続きは次回)。", []],
  ["選手索引を完全に読み出せませんでした(目次では8161人、実際に読めたのは7900人・2ブロックが欠落)。この結果は不完全です。", [8161, 7900]],
  ["軽い設定のため、重みの学習は行っていません。", []], ["メモリの余裕が足りないため、引き分け帯は変更していません。", []],
  ["評価の方向は「ホーム有利」のままですが、ホーム勝率の見立てが52%から58%へ上がりました。", [52, 58]],
  ["直近フォームがアウェイ側に有利な方向へ0.12動きました。", ["0.12"]],
  ["今シーズンは得点数不明・3アシスト。", [3]], ["現在の順位は3位(勝点不明、12試合消化)。", [12]],
  ["5連勝中です。これだけ続くのは偶然では説明しにくく、チーム状態に構造的な理由がある可能性が高いため、重要だと判断しました。", [5]],
  ["運用開始以降の14日間のうち13日で実行されています(2026-12-02は実行記録がありません)。", [14, 13, "2026-12-02"]],
];
t(`G1 ${PROBES.length}件の実例が、3言語で日本語を残さずに訳せる(数字・名前は訳の中に残る)`, () => {
  for (const [s, nums] of PROBES) {
    // 画面は、改行と字下げの入った文を「空白1つにした形」でも訳す(同じ決まりで確かめる)
    const s2 = /\n/.test(s) && leftover("en", s) ? s.replace(/\s*\n+\s*/g, " ") : s;
    assertTranslated(s2, nums);
  }
});
t("G2 あとから加えた国の名前・位置の呼び名・曜日なしの日付", () => {
  for (const s of ["スコットランド", "チェコ", "スイス", "セルビア", "ハンガリー", "スロバキア", "ポーランド", "アゼルバイジャン", "ブルガリア", "キプロス", "モルドバ", "イスラエル", "アメリカ", "MF(ミッドフィルダー)", "11月3日", "1月12日"]) assertTranslated(s);
  assert.strictEqual(tr("en", "11月3日"), "Nov 3"); assert.strictEqual(tr("es", "1月12日"), "12 ene");
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
