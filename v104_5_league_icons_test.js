"use strict";
/**
 * v104.5(2026年12月3日)・大会の印(リーグのアイコン)の検証
 * ----------------------------------------------------------------------------
 * 利用者の依頼:「分かりやすいように各リーグにそのリーグのアイコンをつけてほしい」。
 * リーグ名を出している所に、その大会の印を付けた。印の画像は、試合データの提供元(API-Football)が配っているものを
 * <img> で表示するだけで、画像そのものは、このリポジトリにもサーバーにも置かない。
 * このテストは、ブラウザを使わずに次を確かめる。
 *   A. サーバー: 応答に足した項目(leagueId・leagueLogo)。通すのは、提供元の画像置き場にある「大会の印」の URL だけ
 *   B. 画面の部品(VZ.leagueIcon): 出す HTML の形・URL の作り方・おかしな値を画像として出さないこと
 *   C. 画面の各所: リーグ名を出している所に印が付いていること(本日の試合の見出しは、実際に関数を動かして確かめる)
 *   D. 変えていないこと: 新しい文を足していない(訳は要らない)・サービスワーカーの版・毎日の学習のプログラム
 * 実行: node v104_5_league_icons_test.js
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

/** index.html の中の、いちばん大きいスクリプト(画面の本体) */
const MAIN_SRC = (() => {
  const re = /<script(?![^>]*\bsrc=)([^>]*)>([\s\S]*?)<\/script>/g; let m, best = "";
  while ((m = re.exec(HTML))) { if (/application\/(ld\+)?json/.test(m[1])) continue; if (m[2].length > best.length) best = m[2]; }
  return best;
})();
/** 図の部品(VZ)を取り出して、その場で動かす */
function loadVZ() {
  const i = MAIN_SRC.indexOf("\nconst VZ = (function () {");
  assert.ok(i >= 0, "図の部品(VZ)が見つからない");
  const j = MAIN_SRC.indexOf("\n})();", i);
  assert.ok(j > i, "図の部品(VZ)の終わりが見つからない");
  return new Function(MAIN_SRC.slice(i, j + 6) + "\nreturn VZ;")();
}
/** 本体のスクリプトから、関数の宣言(function 名前(…) { … })を、文字のまま取り出す */
function fnSource(name) {
  const i = MAIN_SRC.indexOf("\nfunction " + name + "(");
  assert.ok(i >= 0, "index.html に関数 " + name + " が無い");
  let k = MAIN_SRC.indexOf("{", MAIN_SRC.indexOf(")", i)), depth = 0, inStr = null;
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
const VZ = loadVZ();
const srv = require(path.join(S, "server.js"));
const H = srv.__v1045ForTest;
const LOGO = (id) => "https://media.api-sports.io/football/leagues/" + id + ".png";
const imgSrcOf = (html) => { const m = /<img src="([^"]*)"/.exec(html); return m ? m[1] : null; };
const HOSTILE = ["http://media.api-sports.io/football/leagues/39.png", "https://media.api-sports.io/football/teams/39.png", "https://evil.example/football/leagues/39.png",
  "https://media.api-sports.io.evil.example/football/leagues/39.png", "https://media.api-sports.io/football/leagues/39.png?x=1", "https://media.api-sports.io/football/leagues/39.png#x",
  "https://media.api-sports.io/football/leagues/../teams/1.png", "https://media.api-sports.io/football/leagues/39.gif", "https://user@media.api-sports.io/football/leagues/39.png",
  "javascript:alert(1)", "data:image/png;base64,AAAA", "//media.api-sports.io/football/leagues/39.png", "x\" onerror=\"alert(1)", "<script>alert(1)</script>", " ", ""];

console.log("v104.5 大会の印(リーグのアイコン)");

// ============ A. サーバー ============
console.log(" A. サーバー(応答に足した項目)");
t("A1 提供元が返す大会の印の URL は、提供元の画像置き場にある「大会の印」の形だけを通す(それ以外は null)", () => {
  assert.ok(H && typeof H.leagueLogoOf === "function", "検証用の出口(__v1045ForTest)が無い");
  assert.strictEqual(H.leagueLogoOf({ id: 39, name: "Premier League", logo: LOGO(39) }), LOGO(39));
  assert.strictEqual(H.leagueLogoOf({ logo: "https://media-4.api-sports.io/football/leagues/140.svg" }), "https://media-4.api-sports.io/football/leagues/140.svg");
  assert.strictEqual(H.leagueLogoOf({ logo: "  " + LOGO(98) + " " }), LOGO(98), "前後の空白は取り除く");
  for (const u of HOSTILE) assert.strictEqual(H.leagueLogoOf({ logo: u }), null, "通してはいけない: " + u);
  for (const v of [null, undefined, {}, { logo: null }, { logo: 39 }, { logo: ["x"] }, "x", 0]) assert.strictEqual(H.leagueLogoOf(v), null);
});
t("A2 大会の番号は、正の整数か null にそろえる(無い値を 0 にしない)", () => {
  assert.strictEqual(H.leagueIdOrNull(39), 39); assert.strictEqual(H.leagueIdOrNull("98"), 98);
  for (const v of [null, undefined, "", 0, -1, 1.5, "abc", NaN, {}, []]) assert.strictEqual(H.leagueIdOrNull(v), null, JSON.stringify(v));
});
t("A3 今日のAI予想の1件: 大会の番号と印の URL が入る(試合の一覧の値 → 無ければ、予想の記録の番号)。これまでの項目は変わらない", () => {
  const build = srv.__v104ForTest.buildTodayPredictionEntry;
  const record = { fixtureId: 7, homeTeamEn: "Home FC", awayTeamEn: "Away FC", league: "Premier League", leagueId: 39, predictedWinner: "home", homeLambda: 1.6, awayLambda: 1.0, kickoff: "2026-12-06T12:00:00Z", loggedAt: "2026-12-06T00:00:00Z" };
  const fx = { id: 7, date: record.kickoff, status: "NS", league: "Premier League", leagueId: 39, leagueLogo: LOGO(39), country: "England", home: { name: "Home FC" }, away: { name: "Away FC" }, score: null };
  const e1 = build(fx, record, null, null, null);
  assert.ok(e1, "予想の1件が作れない");
  assert.strictEqual(e1.leagueId, 39); assert.strictEqual(e1.leagueLogo, LOGO(39));
  assert.strictEqual(e1.league, "Premier League"); assert.strictEqual(e1.country, "England"); assert.strictEqual(e1.fixtureId, 7);
  // 予想の記録から作る形(次の試合の予想・会話の道具): 試合の一覧の番号が無い → 記録の番号を使う。URL は無い(null。画面が番号から作る)
  const e2 = build({ id: 7, date: record.kickoff, status: "NS", league: "Premier League", home: { name: "Home FC" }, away: { name: "Away FC" }, score: null }, record, null, null, null);
  assert.strictEqual(e2.leagueId, 39); assert.strictEqual(e2.leagueLogo, null);
  // 番号がどこにも無い古い記録: null(0 にしない)。おかしな URL は渡さない
  const e3 = build({ ...fx, leagueId: null, leagueLogo: "https://evil.example/x.png" }, { ...record, leagueId: undefined }, null, null, null);
  assert.strictEqual(e3.leagueId, null); assert.strictEqual(e3.leagueLogo, null);
  const e4 = build({ ...fx, leagueId: undefined, leagueLogo: undefined }, { ...record, leagueId: "140" }, null, null, null);
  assert.strictEqual(e4.leagueId, 140);
});
t("A4 試合の一覧・試合の分析・外した試合の反省・答え合わせできた試合の応答にも、番号(と、あれば URL)を入れている", () => {
  assert.ok(SERVER_SRC.includes("leagueLogo: leagueLogoOf(f.league), // v104.5"), "本日の試合の一覧に leagueLogo が無い");
  assert.ok(SERVER_SRC.includes("leagueLogo: leagueLogoOf(entry.league), // v104.5"), "試合の分析に leagueLogo が無い");
  assert.ok(SERVER_SRC.includes("leagueId: leagueIdOrNull(r.leagueId), // v104.5: 大会の番号(印を出すため)"), "外した試合の反省に leagueId が無い");
  assert.ok(SERVER_SRC.includes("leagueId: leagueIdOrNull(meta.leagueId), // v104.5"), "提供元の予測の記録に leagueId が無い");
  assert.ok(SERVER_SRC.includes("leagueId: entry.league ? entry.league.id : null, // v104.5") && SERVER_SRC.includes("leagueId: f.leagueId ?? null, // v104.5"), "記録を作る所が番号を渡していない");
  assert.ok(SERVER_SRC.includes("leagueId: leagueIdOrNull(r.leagueId), // v104.5: 大会の番号(v104.5 より前の記録は null)"), "答え合わせできた試合に leagueId が無い");
  // 画像そのものを取りに行く処理・保存する処理は足していない(URL を渡すだけ)
  assert.ok(!/fetch[A-Za-z]*\([^)]*leagueLogo/.test(SERVER_SRC) && !/media\.api-sports\.io[^\n]*(?:fetchWithTimeout|callApiFootball)/.test(SERVER_SRC), "サーバーが印の画像を取りに行っている");
});

// ============ B. 画面の部品 ============
console.log(" B. 画面の部品(VZ.leagueIcon)");
t("B1 印の HTML: 下に共通の形・上に提供元の画像。飾りとして扱う(読み上げない・訳さない)。読めなければ画像を外す", () => {
  assert.strictEqual(typeof VZ.leagueIcon, "function"); assert.strictEqual(typeof VZ.leagueLogoUrl, "function");
  const h = VZ.leagueIcon(39, LOGO(39));
  assert.ok(/^<span class="vz-lgi" aria-hidden="true"><svg viewBox="0 0 24 24" aria-hidden="true">.*<\/svg><img src="https:\/\/media\.api-sports\.io\/football\/leagues\/39\.png" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" onerror="this\.remove\(\)"><\/span>$/.test(h), h);
  assert.ok(VZ.leagueIcon(39, null, "vz-sm").startsWith('<span class="vz-lgi vz-sm" aria-hidden="true">'));
  // 文字を1つも含まない(訳の対象にならない・読み上げにも出ない)
  assert.strictEqual(h.replace(/<[^>]*>/g, ""), "", "印の中に文字がある");
  assert.ok(VZ.IC && typeof VZ.IC.cup === "string" && VZ.IC.cup.includes("<svg") && !/<text|<image|href=/.test(VZ.IC.cup), "共通の形が、文字や外の画像を含んでいる");
});
t("B2 URL の作り方: サーバーが渡した提供元の URL があれば、それ。無ければ、大会の番号から同じ置き場の URL。どちらも無ければ共通の形だけ", () => {
  assert.strictEqual(VZ.leagueLogoUrl(39, LOGO(39)), LOGO(39));
  assert.strictEqual(VZ.leagueLogoUrl(39, "https://media-4.api-sports.io/football/leagues/39.svg"), "https://media-4.api-sports.io/football/leagues/39.svg");
  assert.strictEqual(VZ.leagueLogoUrl(98, null), LOGO(98)); assert.strictEqual(VZ.leagueLogoUrl("140", undefined), LOGO(140));
  assert.strictEqual(imgSrcOf(VZ.leagueIcon(98, null)), LOGO(98));
  for (const id of [null, undefined, "", 0, -3, 1.5, "abc", NaN, true, false, {}, [], "39x", 1e9]) {
    assert.strictEqual(VZ.leagueLogoUrl(id, null), "", "番号として使ってはいけない: " + JSON.stringify(id));
    const h = VZ.leagueIcon(id, null);
    assert.ok(!h.includes("<img") && h.includes("<svg"), "番号が無いのに画像を出している: " + JSON.stringify(id));
  }
});
t("B3 おかしな URL・文字は、画像として出さない(提供元の置き場の「大会の印」以外は表示しない)。属性に入り込ませない", () => {
  for (const u of HOSTILE) {
    assert.strictEqual(VZ.leagueLogoUrl(null, u), "", "通してはいけない: " + u);
    const h = VZ.leagueIcon(null, u);
    assert.ok(!h.includes("<img"), "画像として出している: " + u);
    // 番号があるときは、番号から作った URL に置き換わる(渡された文字は使わない)
    assert.strictEqual(imgSrcOf(VZ.leagueIcon(39, u)), LOGO(39), u);
  }
  const h = VZ.leagueIcon('39" onerror="alert(1)', null, 'x" onclick="alert(1)');
  assert.ok(!h.includes("<img") && !/onclick="alert/.test(h) && h.includes("&quot;"), h);
});

// ============ C. 画面の各所 ============
console.log(" C. 画面の各所(リーグ名を出している所)");
t("C1 本日の試合: リーグごとの見出しに、その大会の印が付く(同じ名前でも、国が違えば別の印。番号の無い大会は共通の形)", () => {
  // v104.7: 一覧を「リーグごとの箱」にした。見出しは、箱を開け閉めするボタンの中(<span class="fixture-league-header">)。印の付け方は、v104.5 のまま
  const sb = { VZ, escapeHtml: VZ.esc, fixtureRowHtml: (f) => `<row id="${f.id}">`, uiIsNonJa: () => true, classifyFixtureStatus: () => "upcoming",
    FIXTURE_STATUS_ORDER: { live: 0, upcoming: 1, other: 2, finished: 3 }, fixtureCountryKey: (c) => String(c || "").toLowerCase(), fixtureCountryJa: () => null };
  vm.createContext(sb);
  for (const fn of ["fixtureCountrySortKey", "fixtureCountryLabel", "fixtureLeagueLabel", "fixtureLeagueKey", "groupFixturesByLeague", "fixtureLeagueSectionHtml", "fixturesByLeagueHtml"]) vm.runInContext(fnSource(fn), sb);
  const html = sb.fixturesByLeagueHtml([
    { id: 1, league: "Premier League", leagueId: 39, leagueLogo: LOGO(39), country: "England" },
    { id: 2, league: "Premier League", leagueId: 412, leagueLogo: LOGO(412), country: "Botswana" },
    { id: 3, league: "Premier League", leagueId: 39, leagueLogo: LOGO(39), country: "England" },
    { id: 4, league: "J1 League", leagueId: 98, leagueLogo: null, country: "Japan" },
    { id: 5, league: null, country: null },
  ]);
  const boxes = html.split('<section class="fixture-league-group fx-lg"').slice(1);
  assert.strictEqual(boxes.length, 4, "リーグの箱の数: " + boxes.length);
  const box = (key) => { const b = boxes.find((x) => x.startsWith(` data-lg="${key}"`)); assert.ok(b, "箱が無い: " + key); return b; };
  const head = (key) => { const m = /<span class="fixture-league-header">[\s\S]*?<\/span><span class="fx-lg-meta">/.exec(box(key)); assert.ok(m, "見出しが無い: " + key); return m[0]; };
  assert.strictEqual(imgSrcOf(head("id:39")), LOGO(39)); assert.ok(head("id:39").includes('<span class="fx-lg-name">Premier League</span>') && head("id:39").includes("(England)"));
  assert.strictEqual(imgSrcOf(head("id:412")), LOGO(412)); assert.ok(head("id:412").includes("(Botswana)"));
  assert.strictEqual(imgSrcOf(head("id:98")), LOGO(98), "URL が無いときは、番号から作る");
  assert.strictEqual(imgSrcOf(head("nm:|")), null); assert.ok(head("nm:|").includes('<span class="vz-lgi" aria-hidden="true"><svg') && head("nm:|").includes("その他の大会"));
  // 印は見出しの頭(文字の前)
  for (const key of ["id:39", "id:412", "id:98", "nm:|"]) assert.ok(/^<span class="fixture-league-header"><span class="vz-lgi" aria-hidden="true">.*?<\/span><span class="fx-lg-t"><span class="fx-lg-name">/.test(head(key)), head(key).slice(0, 200));
  assert.ok(box("id:39").includes('<row id="1">') && box("id:39").includes('<row id="3">') && !box("id:39").includes('<row id="2">') && box("id:412").includes('<row id="2">'), "同じ大会の試合が、1つの箱にまとまっていない");
});
t("C2 予想カード(2種類)・試合の分析の上の帯・答え合わせできた試合・外した試合の反省・リーグ別の表・向いているリーグに、印を付けている", () => {
  const count = (s) => MAIN_SRC.split(s).length - 1;
  assert.strictEqual(count('<div class="pred-meta">${p.league ? VZ.leagueIcon(p.leagueId, p.leagueLogo, "vz-sm") : ""}${escapeHtml(p.league || "")}'), 2, "予想カード(今日のAI予想・予想対決)");
  assert.strictEqual(count('<span class="vz-hpill">${VZ.leagueIcon(f.leagueId, f.leagueLogo, "vz-sm")}${escapeHtml(f.league)}</span>'), 1, "試合の分析の上の帯");
  assert.strictEqual(count('${m.league ? VZ.leagueIcon(m.leagueId, null, "vz-sm") : ""}${esc(m.league || "")}'), 1, "答え合わせできた試合");
  assert.strictEqual(count('${it.league ? VZ.leagueIcon(it.leagueId, null, "vz-sm") : ""}${esc(it.league || "")}'), 1, "外した試合の反省");
  assert.strictEqual(count('<span class="vz-lgl">${VZ.leagueIcon(r.leagueId, null, "vz-sm")}<span>${escapeHtml(String(r.leagueJa))}</span></span>'), 1, "過去試合の交差検証のリーグ別の表");
  assert.strictEqual(count('<div class="fit-name">${VZ.leagueIcon(l.id, null, "vz-sm")}${l.name}</div>'), 1, "向いているリーグ");
  // 向いているリーグ(5大リーグ)の番号は、選手検索のリーグ名の表と同じ
  const names = /const names = \{ ([^}]*) \};/.exec(MAIN_SRC); assert.ok(names, "選手検索のリーグ名の表が見つからない");
  for (const [id, ja] of [[39, "プレミアリーグ"], [140, "ラ・リーガ"], [78, "ブンデスリーガ"], [135, "セリエA"], [61, "リーグ・アン"]]) {
    assert.ok(names[1].includes(`${id}: "${ja}"`), "リーグ名の表: " + id);
    assert.ok(new RegExp(`\\{ id: ${id}, name: "${ja}\\(`).test(MAIN_SRC), "向いているリーグ: " + id + " " + ja);
  }
  // リーグ名が無い行には、印だけを出さない(予想カード・答え合わせ・反省)
  assert.ok(!MAIN_SRC.includes('<div class="pred-meta">${VZ.leagueIcon('), "リーグ名が無くても印を出している");
});
t("C3 見た目: 印の大きさを決めている(読み込みで行がずれない)・画像は白い札の上(暗い画面でも沈まない)・シェア画像には外の画像を描かない", () => {
  const css = HTML.slice(0, HTML.indexOf("</style>", HTML.indexOf(".vz-lgi {")) + 8);
  assert.ok(/\.vz-lgi \{[^}]*width: 20px; height: 20px;[^}]*overflow: hidden;/.test(css) && /\.vz-lgi\.vz-sm \{ width: 16px; height: 16px;/.test(css), "印の大きさが決まっていない");
  assert.ok(/\.vz-lgi img \{[^}]*position: absolute;[^}]*object-fit: contain;[^}]*background: #fff;/.test(css), "画像の置き方");
  assert.ok(/\.fixture-league-header \.vz-lgi \{ align-self: center;/.test(css), "見出しの中の位置");
  // シェア画像(canvas)には、外の画像を描かない(描くと、画像として保存・共有できなくなる)
  assert.ok(!/drawImage\(/.test(MAIN_SRC) || !/drawImage\([^)]*(?:league|logo)/i.test(MAIN_SRC), "シェア画像に外の画像を描いている");
});

// ============ D. 変えていないこと ============
console.log(" D. 変えていないこと");
t("D1 新しい文は足していない(印に付く文字は無い)。サービスワーカーの版は 1045 以上", () => {
  const sw = fs.readFileSync(findUp("sw.js"), "utf8");
  const m = /CACHE_NAME = "soccer-ai-shell-v(\d+)"/.exec(sw); assert.ok(m && Number(m[1]) >= 1045, "サービスワーカーの版: " + (m && m[1]));
  // 部品の中の、画面に出る文字(タグの外)に、日本語が無い
  const i = MAIN_SRC.indexOf("const leagueIcon = ("); const line = MAIN_SRC.slice(i, MAIN_SRC.indexOf("\n", i));
  const tpl = line.slice(line.indexOf("return `"));
  assert.ok(!/[ぁ-んァ-ヶ一-龥]/.test(tpl), "印の HTML に日本語がある: " + tpl);
});
t("D2 毎日の学習のプログラム(learning/)には、印のための変更を入れていない", () => {
  for (const f of ["dailyJob.js", "accuracyTracker.js", "predictionModel.js", "modelTuning.js"]) {
    const src = fs.readFileSync(path.join(S, "learning", f), "utf8");
    assert.ok(!/leagueLogo|v104\.5/.test(src), "learning/" + f + " に変更がある");
  }
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0); // server.js を読み込むと定期の処理が残るので、結果を出したら必ず終える
