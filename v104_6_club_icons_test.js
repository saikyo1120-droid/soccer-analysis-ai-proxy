"use strict";
/**
 * v104.6(2026年12月3日)・クラブの印(クラブチームのアイコン)の検証
 * ----------------------------------------------------------------------------
 * 利用者の依頼:「これにプラスでクラブチームのアイコンもつけてほしい」(リーグのアイコン = v104.5 の続き)。
 * クラブ名を出している所に、そのクラブの印を付けた。印の画像は、試合データの提供元(API-Football)が配っているものを
 * <img> で表示するだけで、画像そのものは、このリポジトリにもサーバーにも置かない。
 * 画像が読めないとき・クラブの番号が分からないときは、これまでの見た目(色の四角・頭文字の丸・名前だけ)のまま。
 * このテストは、ブラウザを使わずに次を確かめる。
 *   A. サーバー: 応答に足した項目(クラブの番号・印の URL)。通すのは、提供元の画像置き場にある「クラブの印」の URL だけ。
 *      クラブを名前でしか持っていない所(選手の画面・きのうからの変化)は、名前 → 番号 を照合表から引く(完全一致だけ)
 *   B. 画面の部品(VZ.teamIcon / VZ.teamMark / VZ.crest): 出す HTML の形・URL の作り方・おかしな値を画像として出さないこと
 *   C. 画面の各所: クラブ名を出している所に印が付いていること(試合の一覧の行・分析の帯・凡例・予想対決の題・選手の画面の部品は、実際に関数を動かして確かめる)
 *   D. 変えていないこと: 新しい文を足していない・文字のかたまりを割っていない所・サービスワーカーの版・毎日の学習のプログラム
 *   E. ついでに直した2つ(印を付けた所を実ブラウザで見て見つけた・本番の v104.4 にもある): 対戦分析のカードの中の大きなすき間 / 勝率の数字と % が別の行に分かれる
 * 実行: node v104_6_club_icons_test.js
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
const t = async (name, fn) => { try { await fn(); pass++; console.log("  ✓ " + name); } catch (e) { fail++; console.log("  ✗ " + name + " — " + (e && e.stack ? e.stack.split("\n").slice(0, 4).join(" | ") : e)); } };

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
process.env.PORT = "0"; // server.js は読み込むと待ち受けを始める。空いている番号を選ばせる(ほかの検査・手元のサーバーとぶつからない)
const srv = require(path.join(S, "server.js"));
const H = srv.__v1046ForTest;
const TLOGO = (id) => "https://media.api-sports.io/football/teams/" + id + ".png";
const imgSrcs = (html) => { const out = []; const re = /<img src="([^"]*)"/g; let m; while ((m = re.exec(html))) out.push(m[1]); return out; };
const count = (s) => MAIN_SRC.split(s).length - 1;
const HOSTILE = ["http://media.api-sports.io/football/teams/33.png", "https://media.api-sports.io/football/leagues/39.png", "https://evil.example/football/teams/33.png",
  "https://media.api-sports.io.evil.example/football/teams/33.png", "https://media.api-sports.io/football/teams/33.png?x=1", "https://media.api-sports.io/football/teams/33.png#x",
  "https://media.api-sports.io/football/teams/../leagues/1.png", "https://media.api-sports.io/football/teams/33.gif", "https://user@media.api-sports.io/football/teams/33.png",
  "javascript:alert(1)", "data:image/png;base64,AAAA", "//media.api-sports.io/football/teams/33.png", "x\" onerror=\"alert(1)", "<script>alert(1)</script>", " ", ""];

(async () => {
console.log("v104.6 クラブの印(クラブチームのアイコン)");

// ============ A. サーバー ============
console.log(" A. サーバー(応答に足した項目)");
await t("A1 提供元が返すクラブの印の URL は、提供元の画像置き場にある「クラブの印」の形だけを通す(それ以外は null)", () => {
  assert.ok(H && typeof H.teamLogoOf === "function", "検証用の入口(__v1046ForTest)が無い");
  assert.strictEqual(H.teamLogoOf({ logo: TLOGO(33) }), TLOGO(33));
  assert.strictEqual(H.teamLogoOf({ logo: "https://media-4.api-sports.io/football/teams/5409.png" }), "https://media-4.api-sports.io/football/teams/5409.png");
  assert.strictEqual(H.teamLogoOf({ logo: "  " + TLOGO(42) + " " }), TLOGO(42), "前後の空白は取る");
  for (const u of HOSTILE) assert.strictEqual(H.teamLogoOf({ logo: u }), null, "通してはいけない URL を通した: " + u);
  for (const v of [null, undefined, {}, { logo: null }, { logo: 33 }, { logo: {} }, "x", 5]) assert.strictEqual(H.teamLogoOf(v), null);
});
await t("A2 クラブの番号は、正の整数か null にそろえる(無い値を 0 にしない)", () => {
  assert.strictEqual(H.teamIdOrNull(33), 33); assert.strictEqual(H.teamIdOrNull("5409"), 5409);
  for (const v of [null, undefined, "", 0, -1, 1.5, "abc", NaN, {}, []]) assert.strictEqual(H.teamIdOrNull(v), null, "null になっていない: " + JSON.stringify(v));
});
await t("A3 今日のAI予想の1件: 試合の一覧のクラブ(番号・印の URL)が、そのまま入る。次の試合の予想(記録から作る形)には、記録のクラブの番号が入る", () => {
  const build = srv.__v104ForTest.buildTodayPredictionEntry;
  const record = { fixtureId: 7, homeTeamEn: "Home FC", awayTeamEn: "Away FC", homeTeamId: 33, awayTeamId: 34, league: "Premier League", leagueId: 39, predictedWinner: "home", homeLambda: 1.6, awayLambda: 1.0, kickoff: "2026-12-06T12:00:00Z", loggedAt: "2026-12-06T00:00:00Z" };
  const fx = { id: 7, date: record.kickoff, status: "NS", league: "Premier League", leagueId: 39, country: "England", home: { id: 33, name: "Home FC", logo: TLOGO(33) }, away: { id: 34, name: "Away FC", logo: null }, score: null };
  const e1 = build(fx, record, null, null, null);
  assert.ok(e1 && e1.home && e1.away, "予想の1件が作れない");
  assert.strictEqual(e1.home.id, 33); assert.strictEqual(e1.home.logo, TLOGO(33)); assert.strictEqual(e1.home.name, "Home FC");
  assert.strictEqual(e1.away.id, 34); assert.strictEqual(e1.away.logo, null);
  // 記録から作る形(今日の試合が無い日の「次の試合」): クラブの番号を入れている
  assert.ok(SERVER_SRC.includes("home: { id: teamIdOrNull(r.homeTeamId), name: r.homeTeamEn }, away: { id: teamIdOrNull(r.awayTeamId), name: r.awayTeamEn }, score: null, // v104.6"), "次の試合の予想に、クラブの番号が無い");
});
await t("A4 試合の一覧・試合の分析・外した試合の反省・マイクラブ・答え合わせできた試合・クラブのページの応答に、番号(と、あれば URL)を入れている", () => {
  assert.ok(SERVER_SRC.includes("home: { id: f.teams.home.id ?? null, name: f.teams.home.name, logo: teamLogoOf(f.teams.home), winner: f.teams.home.winner }"), "本日の試合の一覧: ホームの印の URL を確かめていない");
  assert.ok(SERVER_SRC.includes("away: { id: f.teams.away.id ?? null, name: f.teams.away.name, logo: teamLogoOf(f.teams.away), winner: f.teams.away.winner }"), "本日の試合の一覧: アウェイ");
  assert.ok(SERVER_SRC.includes("home: { id: entry.teams.home.id ?? null, name: entry.teams.home.name, logo: teamLogoOf(entry.teams.home) }") && SERVER_SRC.includes("logo: teamLogoOf(entry.teams.away) }"), "試合の分析");
  assert.ok(!/logo: (?:f|entry)\.teams\.(?:home|away)\.logo\b/.test(SERVER_SRC), "形を確かめずに渡している印の URL が残っている");
  assert.ok(SERVER_SRC.includes("homeTeamId: teamIdOrNull(r.homeTeamId), awayTeamId: teamIdOrNull(r.awayTeamId), // v104.6: クラブの番号(印を出すため。v98 より前の記録は null)"), "外した試合の反省");
  assert.ok(SERVER_SRC.includes("homeTeamId: teamIdOrNull(r.homeTeamId), awayTeamId: teamIdOrNull(r.awayTeamId), // v104.6\n"), "マイクラブ: 直近の結果");
  assert.ok(SERVER_SRC.includes("homeTeamId: teamIdOrNull(nx.homeTeamId), awayTeamId: teamIdOrNull(nx.awayTeamId), // v104.6"), "マイクラブ: 次の試合");
  assert.ok(SERVER_SRC.includes("teamId: teamIdOrNull(clubTeamId), // v104.6"), "マイクラブ: クラブ自身の番号");
  assert.ok(SERVER_SRC.includes("homeId: teamIdOrNull(meta.homeId), awayId: teamIdOrNull(meta.awayId), // v104.6"), "提供元の予測の記録");
  assert.ok(SERVER_SRC.includes("homeId: entry.teams.home.id ?? null, awayId: entry.teams.away.id ?? null, // v104.6") && SERVER_SRC.includes("homeId: f.home ? (f.home.id ?? null) : null, awayId: f.away ? (f.away.id ?? null) : null, // v104.6"), "記録を作る所が番号を渡していない");
  assert.ok(SERVER_SRC.includes("homeId: teamIdOrNull(r.homeId), awayId: teamIdOrNull(r.awayId), // v104.6"), "答え合わせできた試合");
  assert.ok(SERVER_SRC.includes("const clubPageTeamId = (await loadClubIdByName())(teamEn);") && SERVER_SRC.includes("rank: target.rank, teamId: clubPageTeamId } : { teamEn, teamJa: null, teamId: clubPageTeamId },"), "クラブのページ");
  // 照合表を読めなかったことは、黙って捨てない(印が出ないだけで、ページは返す)
  assert.ok(SERVER_SRC.includes('console.warn("[club-id] team_map_failed:"'), "照合表を読めなかったことを記録していない");
  // 画像そのものを取りに行く処理・保存する処理は足していない(URL と番号を渡すだけ)
  assert.ok(!/(?:fetchWithTimeout|callApiFootball|https?\.get)\([^)]*(?:teamLogo|football\/teams)/.test(SERVER_SRC), "サーバーが印の画像を取りに行っている");
});
await t("A5 クラブの英語名 → 番号 の引き当て: 完全一致だけ・まだ確かめられていない動的クラブは引かない・同じ名前に別の番号があれば、どちらも引かない", () => {
  const b = H.buildClubIdByName;
  assert.strictEqual(typeof b, "function");
  const m = b(new Map([[33, { teamId: 33, nameEn: "Manchester United", dynamic: false }], [5409, { teamId: 5409, nameEn: "Dyn FC", dynamic: true }],
    [7000, { teamId: 7000, nameEn: "New FC", dynamic: true, unverified: true }], [1, { teamId: 1, nameEn: "Twin" }], [2, { teamId: 2, nameEn: "Twin" }], [9, { teamId: 9, nameEn: "Twin" }],
    [3, { teamId: "x", nameEn: "Bad Id" }], [4, { teamId: 4, nameEn: "" }], [5, null], [6, { teamId: 0, nameEn: "Zero" }], [8, { teamId: "8", nameEn: "Str Id" }], [10, { teamId: 10, nameEn: 123 }],
    [11, { teamId: 11, nameEn: "Same" }], [12, { teamId: 11, nameEn: "Same" }]]));
  assert.strictEqual(m.get("Manchester United"), 33); assert.strictEqual(m.get("Dyn FC"), 5409);
  assert.strictEqual(m.has("New FC"), false, "まだ確かめられていない動的クラブを引いている");
  assert.strictEqual(m.get("Twin"), null, "同じ名前に別の番号があるのに、どれかを引いている");
  assert.strictEqual(m.get("Same"), 11, "同じ名前・同じ番号は、そのまま引く");
  assert.strictEqual(m.has("Bad Id"), false); assert.strictEqual(m.has(""), false); assert.strictEqual(m.has("Zero"), false); assert.strictEqual(m.has("123"), false);
  assert.strictEqual(m.get("Str Id"), 8, "数字の文字列の番号は、数にそろえる");
  assert.strictEqual(m.has("manchester united"), false, "大文字・小文字の違う名前は、別の名前(完全一致だけ)");
  for (const v of [null, undefined, {}, [], "x", 5]) assert.strictEqual(b(v).size, 0);
});
await t("A6 引き当ての入口: 保存先が無い環境では、どの名前も null(作り話の番号を返さない)。おかしな値を渡しても落ちない。待つのは 1.5 秒まで", async () => {
  assert.strictEqual(H.CLUB_ID_LOOKUP_WAIT_MS, 1500);
  const t0 = Date.now();
  const f = await H.loadClubIdByName();
  assert.ok(Date.now() - t0 < 4000, "引き当ての用意に時間がかかりすぎている: " + (Date.now() - t0) + "ms");
  assert.strictEqual(typeof f, "function");
  for (const v of ["Arsenal", "", null, undefined, 33, {}, [], "__proto__", "constructor"]) assert.strictEqual(f(v), null, "null でない: " + JSON.stringify(v));
  // 遅いとき・読めなかったとき: 前の表を使い続ける(待たせない・空の表で上書きしない)
  assert.ok(SERVER_SRC.includes("byId = await Promise.race([teamKnowledge.ensureMap(false), late]);"), "照合表の作り直しを、時間を決めずに待っている");
  assert.ok(SERVER_SRC.includes("if (next.size > 0 || clubIdByNameState.map.size === 0) clubIdByNameState.map = next;"), "空の表で、前の表を上書きしている");
});
await t("A7 選手の画面のクラブの一覧・きのうからの変化に、クラブの番号を入れている。選手検索・選手の詳細の応答(保存先へのアクセス0回と書いている所)には、引き当てを入れていない", () => {
  assert.ok(SERVER_SRC.includes("const facetClubIdOf = await loadClubIdByName();\n        for (const c of clubs) c.teamId = facetClubIdOf(c.teamEn);"), "選手の画面のクラブの一覧");
  assert.ok(SERVER_SRC.includes("const clubIdOf = await loadClubIdByName(); // v104.6"), "きのうからの変化: 引き当ての用意");
  assert.ok(SERVER_SRC.includes("teamEn: r[C.teamEn] || null, teamId: clubIdOf(r[C.teamEn]) }))"), "新しく検索できる選手");
  assert.ok(SERVER_SRC.includes("    teamId: clubIdOf(x.row[C.teamEn]), // v104.6\n    from: x.g.baseRating"), "評価が動いた選手");
  assert.ok(SERVER_SRC.includes("      teamId: clubIdOf(it.teamEn), // v104.6\n      labelJa: it.labelJa"), "クラブ・選手に起きた変化");
  assert.ok(SERVER_SRC.includes("        teamId: clubIdOf(team.nameEn), // v104.6\n        before: prev.statement"), "AIのクラブ評価が変わったところ");
  const block = (start) => { const i = SERVER_SRC.indexOf(start); assert.ok(i >= 0, start + " が無い"); const j = SERVER_SRC.indexOf("\n      if (pathname === ", i + start.length); assert.ok(j > i); return SERVER_SRC.slice(i, j); };
  const search = block('      if (pathname === "/api/knowledge/players") {');
  assert.ok(search.includes("この検索でのデータベース・外部APIへのアクセスは0回です") && !/loadClubIdByName|teamKnowledge/.test(search), "選手検索の応答に、照合表の読み込みを入れている");
  const detail = block('      if (pathname === "/api/knowledge/player") {');
  assert.ok(!/loadClubIdByName/.test(detail), "選手の詳細の応答に、照合表の読み込みを入れている");
});

// ============ B. 画面の部品 ============
console.log(" B. 画面の部品(VZ.teamIcon / VZ.teamMark / VZ.crest)");
const IMG = (u, onerr) => `<img src="${u}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" onload="this.dataset.ok=1" onerror="${onerr}">`;
await t("B1 文の中の印(teamIcon): 提供元の画像だけ。番号も URL も無ければ何も出さない。読めなければ印ごと消す(名前だけ=これまでの見た目)。飾りとして扱う", () => {
  assert.strictEqual(typeof VZ.teamIcon, "function"); assert.strictEqual(typeof VZ.teamMark, "function"); assert.strictEqual(typeof VZ.teamLogoUrl, "function");
  assert.strictEqual(VZ.teamIcon(33, TLOGO(33)), `<span class="vz-tmi" aria-hidden="true">${IMG(TLOGO(33), "this.parentNode.remove()")}</span>`);
  assert.strictEqual(VZ.teamIcon(33, null), `<span class="vz-tmi" aria-hidden="true">${IMG(TLOGO(33), "this.parentNode.remove()")}</span>`, "URL が無いときは、番号から作る");
  assert.ok(VZ.teamIcon(33, null, "vz-x").startsWith('<span class="vz-tmi vz-x" aria-hidden="true">'));
  for (const [id, url] of [[null, null], [undefined, undefined], ["", ""], [0, null], [-3, null], [1.5, null], ["abc", null], [true, null], [null, "https://evil.example/a.png"]]) assert.strictEqual(VZ.teamIcon(id, url), "", "何も出さないはず: " + JSON.stringify([id, url]));
  // 文字を1つも含まない(訳の対象にならない・読み上げにも出ない)
  assert.strictEqual(VZ.teamIcon(33, null).replace(/<[^>]*>/g, ""), "", "印の中に文字がある");
});
await t("B2 試合の一覧の行の頭(teamMark): 色の四角の上に印を重ねる。読めなければ画像だけを外す(色の四角が見える)。番号も URL も無ければ、これまでと同じ色の四角だけ", () => {
  assert.strictEqual(VZ.teamMark("h", 33, TLOGO(33)), `<span class="vz-tmk" aria-hidden="true"><i class="vz-sw vz-h"></i>${IMG(TLOGO(33), "this.remove()")}</span>`);
  assert.strictEqual(VZ.teamMark("a", 34, null), `<span class="vz-tmk" aria-hidden="true"><i class="vz-sw vz-a"></i>${IMG(TLOGO(34), "this.remove()")}</span>`);
  // 番号も URL も無い: v104.5 までと1字も違わない
  assert.strictEqual(VZ.teamMark("h", null, null), '<i class="vz-sw vz-h"></i>'); assert.strictEqual(VZ.teamMark("a", undefined, ""), '<i class="vz-sw vz-a"></i>');
  assert.strictEqual(VZ.teamMark("zzz", null, null), '<i class="vz-sw vz-h"></i>', "おかしな向きは、ホームの色にそろえる(クラスに入り込ませない)");
});
await t("B3 頭文字の丸(crest): 番号も URL も無ければ、これまでと同じ。あれば、頭文字の上に印を重ねる(読めなければ画像だけを外す)", () => {
  assert.strictEqual(VZ.crest("FC Barcelona", "h", "lg"), '<div class="vz-crest vz-lg" aria-hidden="true">B</div>', "これまでの形が変わっている");
  assert.strictEqual(VZ.crest("Arsenal", "a"), '<div class="vz-crest vz-a" aria-hidden="true">A</div>');
  assert.strictEqual(VZ.crest("Arsenal", "h", "lg", 42, TLOGO(42)), `<div class="vz-crest vz-lg" aria-hidden="true">A${IMG(TLOGO(42), "this.remove()")}</div>`);
  assert.strictEqual(VZ.crest("Arsenal", "a", "lg", 42, null), `<div class="vz-crest vz-a vz-lg" aria-hidden="true">A${IMG(TLOGO(42), "this.remove()")}</div>`);
  assert.strictEqual(VZ.crest("Arsenal", "h", "lg", null, "https://evil.example/x.png"), '<div class="vz-crest vz-lg" aria-hidden="true">A</div>');
});
await t("B4 URL の作り方: 提供元の URL があれば、それ。無ければ、クラブの番号から同じ置き場の URL。おかしな URL・文字は、画像として出さない(属性に入り込ませない)", () => {
  assert.strictEqual(VZ.teamLogoUrl(33, TLOGO(50)), TLOGO(50), "渡された URL を優先する");
  assert.strictEqual(VZ.teamLogoUrl("5409", null), TLOGO(5409)); assert.strictEqual(VZ.teamLogoUrl(33, "  " + TLOGO(33) + "  "), TLOGO(33));
  assert.strictEqual(VZ.teamLogoUrl(null, "https://media-2.api-sports.io/football/teams/7.svg"), "https://media-2.api-sports.io/football/teams/7.svg");
  for (const u of HOSTILE) {
    assert.strictEqual(VZ.teamLogoUrl(null, u), "", "通してはいけない URL: " + u);
    assert.strictEqual(VZ.teamLogoUrl(33, u), TLOGO(33), "おかしな URL のときは、番号から作った URL に置き換える: " + u);
    for (const html of [VZ.teamIcon(null, u), VZ.teamIcon(33, u), VZ.teamMark("h", 33, u), VZ.crest("X", "h", "lg", 33, u), VZ.teamIcon(u, null), VZ.teamMark("h", u, null), VZ.teamIcon(33, null, u)]) {
      for (const src of imgSrcs(html)) assert.strictEqual(src, TLOGO(33), "画像の URL が、提供元のクラブの印でない: " + src);
      assert.ok(!/alert\(1\)(?!&)/.test(html.replace(/&quot;|&lt;|&gt;|&#39;|&amp;/g, "")) || !/<script|onerror="alert/.test(html), "属性・タグに入り込んでいる: " + html);
      assert.ok(!/<script>/.test(html) && !/onerror="alert/.test(html) && !/" onerror="alert/.test(html), "属性・タグに入り込んでいる: " + html);
    }
  }
  // 大会の印の URL を、クラブの印として出さない(逆も: v104.5 の決まりは変えていない)
  assert.strictEqual(VZ.teamLogoUrl(null, "https://media.api-sports.io/football/leagues/39.png"), "");
  assert.strictEqual(VZ.leagueLogoUrl(null, TLOGO(33)), "");
});

// ============ C. 画面の各所 ============
console.log(" C. 画面の各所");
await t("C1 本日の試合の行: ホーム・アウェイの名前の前に、そのクラブの印(色の四角の上)。番号の無い試合は、これまでと同じ色の四角。名前・点数の出し方は変えていない", () => {
  const sb = { VZ, escapeHtml: VZ.esc, classifyFixtureStatus: () => "upcoming", uiFmtDate: () => "12/8 14:00", fixtureStatusLabel: () => "これから", predsByFixtureId: new Map(), predStripHtml: () => "" };
  vm.createContext(sb);
  vm.runInContext(fnSource("fixtureRowHtml"), sb);
  const h1 = sb.fixtureRowHtml({ id: 1, date: "2026-12-08T05:00:00Z", status: "NS", venue: null, home: { id: 33, name: "Home <FC>", logo: TLOGO(33) }, away: { id: 34, name: "Away FC", logo: null }, score: null });
  assert.deepStrictEqual(imgSrcs(h1), [TLOGO(33), TLOGO(34)]);
  assert.ok(h1.includes(`<div class="vz-fx-t">${VZ.teamMark("h", 33, TLOGO(33))}<span class="vz-fx-n">Home &lt;FC&gt;</span></div>`), h1.slice(0, 600));
  assert.ok(h1.includes(`<div class="vz-fx-t">${VZ.teamMark("a", 34, null)}<span class="vz-fx-n">Away FC</span></div>`));
  // 番号も URL も無い試合: v104.5 までと同じ形(色の四角+名前)
  const h2 = sb.fixtureRowHtml({ id: 2, date: "2026-12-08T05:00:00Z", status: "FT", venue: "X", home: { name: "A" }, away: { name: "B" }, score: { home: 2, away: 1 } });
  assert.deepStrictEqual(imgSrcs(h2), []);
  assert.ok(h2.includes('<div class="vz-fx-t vz-lead"><i class="vz-sw vz-h"></i><span class="vz-fx-n">A</span><b class="vz-fx-sc">2</b></div><div class="vz-fx-t"><i class="vz-sw vz-a"></i><span class="vz-fx-n">B</span><b class="vz-fx-sc">1</b></div>'), h2.slice(0, 700));
});
await t("C2 試合の分析の上の帯: 2つの丸に、そのクラブの印(頭文字の上)。両クラブの欄・選手評価の欄の見出しにも、色の四角の上に印", () => {
  const sb = { VZ, escapeHtml: VZ.esc };
  vm.createContext(sb);
  vm.runInContext(fnSource("matchHeroHtml"), sb);
  const f = { league: "Serie A", leagueId: 135, venue: "San Siro", home: { id: 489, name: "AC Milan", logo: TLOGO(489) }, away: { id: 488, name: "Sassuolo", logo: null } };
  const h = sb.matchHeroHtml(f, "t", "", "<b>vs</b>");
  assert.ok(h.includes(`<div class="vz-vs-team">${VZ.crest("AC Milan", "h", "lg", 489, TLOGO(489))}<b>AC Milan</b><span>ホーム</span></div>`), h.slice(0, 900));
  assert.ok(h.includes(`<div class="vz-vs-team">${VZ.crest("Sassuolo", "a", "lg", 488, null)}<b>Sassuolo</b><span>アウェイ</span></div>`));
  assert.deepStrictEqual(imgSrcs(h).filter((s) => /\/teams\//.test(s)), [TLOGO(489), TLOGO(488)]);
  // 番号の無い試合: 丸は頭文字だけ(これまでと同じ)
  const h0 = sb.matchHeroHtml({ league: null, home: { name: "A" }, away: { name: "B" } }, "t", "", "");
  assert.ok(h0.includes('<div class="vz-crest vz-lg" aria-hidden="true">A</div>') && h0.includes('<div class="vz-crest vz-a vz-lg" aria-hidden="true">B</div>'));
  // 両クラブの欄(試合前)・選手評価の欄(試合中・終了後)の見出し
  assert.strictEqual(count('const sw = opts && (opts.side === "h" || opts.side === "a") ? VZ.teamMark(opts.side, opts.teamId, opts.logo) : "";'), 1, "両クラブの欄の見出し");
  assert.strictEqual(count('side: "h", teamId: f.home.id, logo: f.home.logo })}'), 1); assert.strictEqual(count('side: "a", teamId: f.away.id, logo: f.away.logo })}'), 1);
  assert.strictEqual(count('<strong class="vz-side-h">${VZ.teamMark("h", f.home.id, f.home.logo)}${escapeHtml(f.home.name)} '), 2, "選手評価の欄(ホーム): 試合中・終了後");
  assert.strictEqual(count('<strong class="vz-side-h">${VZ.teamMark("a", f.away.id, f.away.logo)}${escapeHtml(f.away.name)} '), 2, "選手評価の欄(アウェイ)");
  assert.ok(!/<strong class="vz-side-h"><i class="vz-sw/.test(MAIN_SRC), "色の四角だけの見出しが残っている");
});
await t("C3 予想対決の題: クラブ名の前に印。番号の無い予想は、これまでと同じ文字だけ(文字のかたまりを割らない)", () => {
  const sb = { VZ, escapeHtml: VZ.esc, Number };
  vm.createContext(sb);
  vm.runInContext(fnSource("predTeamIcon") + "\n" + fnSource("duelPickRowHtml"), sb);
  const p = { fixtureId: 9, league: "Serie A", leagueId: 135, home: { id: 488, name: "Sassuolo", logo: TLOGO(488) }, away: { id: 489, name: "AC Milan" } };
  const h = sb.duelPickRowHtml(p, "Sassuolo", "AC Milan", "12/8 14:00");
  assert.ok(h.includes(`<div class="pred-title"><strong>${VZ.teamIcon(488, TLOGO(488))}Sassuolo vs ${VZ.teamIcon(489, null)}AC Milan</strong></div>`), h.slice(0, 900));
  const h0 = sb.duelPickRowHtml({ fixtureId: 9, league: null, home: { name: "ホーム" }, away: { name: "アウェイ" } }, "ホーム", "アウェイ", "");
  assert.ok(h0.includes('<div class="pred-title"><strong>ホーム vs アウェイ</strong></div>'), "番号が無いのに、題の形が変わっている: " + h0.slice(0, 400));
  assert.strictEqual(sb.predTeamIcon(null, "home"), ""); assert.strictEqual(sb.predTeamIcon({}, "away"), ""); assert.strictEqual(sb.predTeamIcon({ home: { id: 5 } }, "home"), VZ.teamIcon(5, null));
});
await t("C4 予想カード・外した試合の反省・答え合わせできた試合・マイクラブ・クラブのページに、印を付けている", () => {
  assert.strictEqual(count('<div class="pred-title"><strong>${predTeamIcon(p, "home")}${homeName} vs ${predTeamIcon(p, "away")}${awayName}</strong>${scoreStr}'), 1, "予想カード");
  assert.strictEqual(count('<div class="pred-title"><strong>${predTeamIcon(p, "home")}${homeName} vs ${predTeamIcon(p, "away")}${awayName}</strong></div>'), 1, "予想対決");
  assert.strictEqual(count('<strong>${VZ.teamIcon(it.homeTeamId, null)}${home} vs ${VZ.teamIcon(it.awayTeamId, null)}${away}</strong>${refTag}'), 1, "外した試合の反省");
  assert.strictEqual(count('<strong>${VZ.teamIcon(m.homeId, null)}${esc(m.home)} vs ${VZ.teamIcon(m.awayId, null)}${esc(m.away)}</strong>'), 1, "答え合わせできた試合");
  assert.strictEqual(count('<strong>${VZ.teamIcon(np.homeTeamId, null)}${esc(myClubName(np.homeEn))} vs ${VZ.teamIcon(np.awayTeamId, null)}${esc(myClubName(np.awayEn))}</strong>'), 1, "マイクラブ: 次の試合");
  assert.strictEqual(count('<span>${esc(when)}</span> ${VZ.teamIcon(r.homeTeamId, null)}${esc(myClubName(r.homeEn))} ${r.actualScore ? esc(r.actualScore) : "-"} ${VZ.teamIcon(r.awayTeamId, null)}${esc(myClubName(r.awayEn))}'), 1, "マイクラブ: 直近の結果");
  assert.strictEqual(count('${VZ.crest(club.teamEn || clubEn, "h", "lg", club.teamId, null)}'), 1, "クラブのページの丸");
  assert.strictEqual(count('<div><strong>${VZ.teamIcon(d.home && d.home.id, null)}${homeName} vs ${VZ.teamIcon(d.away && d.away.id, null)}${awayName}</strong></div>'), 1, "対戦分析のカード(回答AIの「A vs B」)");
  // 残っていない: 印を付ける前の形
  assert.ok(!MAIN_SRC.includes("<strong>${homeName} vs ${awayName}</strong>"), "印の無い題が残っている");
});
await t("C5 見た目: 印の大きさを決めている(読み込みで行がずれない)・画像は白い札の上・読み終わるまでは見せない(下の色の四角・頭文字が見えたまま)・シェア画像には外の画像を描かない", () => {
  const css = HTML.slice(0, HTML.indexOf("</style>", HTML.indexOf(".vz-tmi {")) + 8);
  assert.ok(/\.vz-tmi img \{[^}]*width: 18px; height: 18px;/.test(css) && /\.vz-tmk \{[^}]*width: 20px; height: 20px;/.test(css), "印の大きさが決まっていない");
  assert.ok(/\.vz-tmi img \{[^}]*object-fit: contain;[^}]*background: #fff;/.test(css) && /\.vz-tmk img \{[^}]*position: absolute;[^}]*background: #fff;/.test(css) && /\.vz-crest img \{[^}]*position: absolute;[^}]*background: #fff;[^}]*border-radius: 50%;/.test(css), "画像の置き方");
  // 文の中の印は、となりのクラブ名と同じ行に置く: 入れ物は「折り返さない」+ うしろに「ここでは行を切らない」しるし(U+2060)を CSS で足す(画面の文字には入らない)。
  //   横に並べる入れ物(凡例)・写真の右下の印には、しるしを足さない
  assert.ok(css.includes(".vz-tmi { white-space: nowrap; }") && css.includes('.vz-tmi::after { content: "\\2060"; }'), "印と名前を同じ行に置く決まりが無い");
  assert.ok(css.includes(".vz-teams .vz-tmi::after { content: none; }") && css.includes(".vz-tmi.vz-bdg::after { content: none; }"), "凡例・写真の右下の印に、行を切らないしるしが付いたまま");
  assert.ok(css.includes(".vz-tmi img:not([data-ok]), .vz-tmk img:not([data-ok]), .vz-crest img:not([data-ok]) { visibility: hidden; }"), "読み終わるまで隠す決まりが無い");
  assert.ok(/\.vz-crest \{ position: relative; overflow: hidden; \}/.test(css), "丸の中に画像を収める決まりが無い");
  assert.ok(/\.vz-tmi\.vz-sm img \{ width: 15px; height: 15px;/.test(css) && css.includes(".vz-tmi.vz-ml img { margin-left: 6px; margin-right: 0; }") && css.includes(".vz-teams .vz-tmi img { display: block; margin: 0; vertical-align: 0; }"), "小さい印・凡例の中の印の決まりが無い");
  // 写真の右下に重ねる印: 写真の枠からはみ出して置く(文字の並びに入らない)。今日の注目選手の並び(格子)でも、写真の入れ物が2段ぶんを使う
  assert.ok(css.includes(".vz-avw { position: relative; display: inline-flex; flex: none; }") && css.includes(".vz-tmi.vz-bdg { position: absolute; right: -5px; bottom: -4px; }") && /\.vz-tmi\.vz-bdg img \{ display: block; width: 18px; height: 18px; margin: 0;/.test(css) && css.includes(".ps-picks .ps-pick .vz-avw { grid-row: 1 / span 2; }"), "写真の右下に重ねる印の決まりが無い");
  // シェア画像(canvas)には、外の画像を描かない(描くと、画像として保存・共有できなくなる)
  assert.ok(!/drawImage\(/.test(MAIN_SRC) || !/drawImage\([^)]*(?:team|club|logo|crest)/i.test(MAIN_SRC), "シェア画像に外の画像を描いている");
});
await t("C6 「試合の流れ」「くらべる」の凡例: 色の四角は残したまま(棒の色の見本)、名前の前に印。番号の無い試合は、これまでと同じ形", () => {
  const sb = { VZ, escapeHtml: VZ.esc, eventsTimelineVisualHtml: () => "<x-tl></x-tl>", Number };
  vm.createContext(sb);
  vm.runInContext(fnSource("matchFlowBlockHtml") + "\n" + fnSource("knowledgeCompareHtml"), sb);
  const f = { home: { id: 489, name: "AC Milan", logo: TLOGO(489) }, away: { id: 488, name: "Sassuolo", logo: null } };
  const flow = sb.matchFlowBlockHtml(f, [], "x", null, null);
  assert.ok(flow.includes(`<div class="vz-teams"><span><i class="vz-sw vz-h"></i>${VZ.teamIcon(489, TLOGO(489))}AC Milan</span><span>${VZ.teamIcon(488, null)}Sassuolo<i class="vz-sw vz-a"></i></span></div>`), flow.slice(0, 900));
  const flow0 = sb.matchFlowBlockHtml({ home: { name: "A" }, away: { name: "B" } }, [], "x", null, null);
  assert.ok(flow0.includes('<div class="vz-teams"><span><i class="vz-sw vz-h"></i>A</span><span>B<i class="vz-sw vz-a"></i></span></div>'), "番号が無いのに、凡例の形が変わっている: " + flow0.slice(0, 400));
  const k = (rank) => ({ dossier: { standings: { rank, points: 10, played: 5 } } });
  const cmp = sb.knowledgeCompareHtml("AC Milan", "Sassuolo", k(1), k(2), f);
  assert.ok(cmp.includes(`<div class="vz-teams"><span><i class="vz-sw vz-h"></i>${VZ.teamIcon(489, TLOGO(489))}AC Milan</span><span>${VZ.teamIcon(488, null)}Sassuolo<i class="vz-sw vz-a"></i></span></div>`), cmp.slice(0, 900));
  const cmp0 = sb.knowledgeCompareHtml("A", "B", k(1), k(2));
  assert.ok(cmp0.includes('<div class="vz-teams"><span><i class="vz-sw vz-h"></i>A</span><span>B<i class="vz-sw vz-a"></i></span></div>'), "試合を渡していないのに、凡例の形が変わっている: " + cmp0.slice(0, 400));
  assert.strictEqual(count("${knowledgeCompareHtml(f.home.name, f.away.name, kh, ka, f)}"), 1, "「くらべる」に、試合(クラブの番号)を渡していない");
});
await t("C7 選手の画面の印(clubIco): 行に番号があれば、それ。無ければ、読み込んだクラブの一覧から英語名で引く。分からなければ何も出さない(名前だけ)", () => {
  const pre = "let psClubIdSrc = null, psClubIdMap = null;";
  assert.strictEqual(count(pre), 1);
  const mk = (extra) => { const sb = Object.assign({ VZ, Map, Array, String }, extra || {}); vm.createContext(sb); vm.runInContext(pre + "\n" + fnSource("psClubIdOf") + "\n" + fnSource("clubIco"), sb); return sb; };
  const clubs = [{ teamEn: "Arsenal", teamJa: "アーセナル", teamId: 42 }, { teamEn: "No Id FC", teamId: null }, { teamEn: "Zero FC", teamId: 0 }, { teamEn: "Evil FC", teamId: "\"><script>alert(1)</script>" }, { teamEn: "Str FC", teamId: "50" }, null, { teamId: 7 }];
  const sb = mk({ psState: { facets: { clubs } } });
  assert.strictEqual(sb.clubIco({ teamEn: "Arsenal", teamJa: "アーセナル" }), VZ.teamIcon(42, null));
  assert.strictEqual(sb.clubIco({ teamEn: "Arsenal" }, "vz-sm"), `<span class="vz-tmi vz-sm" aria-hidden="true">${IMG(TLOGO(42), "this.parentNode.remove()")}</span>`);
  assert.strictEqual(sb.clubIco({ teamEn: "Str FC" }), VZ.teamIcon(50, null));
  assert.strictEqual(sb.clubIco({ teamEn: "Arsenal", teamId: 33 }), VZ.teamIcon(33, null), "行の番号を優先する(きのうからの変化)");
  for (const x of [null, undefined, {}, { teamEn: "" }, { teamEn: "Unknown FC" }, { teamEn: "No Id FC" }, { teamEn: "Zero FC" }, { teamEn: "Evil FC" }, { teamEn: "arsenal" }, { teamJa: "アーセナル" }, { teamEn: "Arsenal", teamId: "x" }, { teamEn: "Arsenal", teamId: -1 }]) {
    assert.strictEqual(sb.clubIco(x), "", "何も出さないはず: " + JSON.stringify(x));
  }
  // 一覧が入れ替わったら(読み直し)、新しい一覧から引く
  sb.psState.facets = { clubs: [{ teamEn: "Arsenal", teamId: 4242 }] };
  assert.strictEqual(sb.clubIco({ teamEn: "Arsenal" }), VZ.teamIcon(4242, null));
  // まだ読み込んでいない・読み込めなかった・選手の画面の状態そのものが無い: 落ちずに、何も出さない
  for (const st of [{ psState: { facets: null } }, { psState: {} }, { psState: { facets: { clubs: "x" } } }, {}]) assert.strictEqual(mk(st).clubIco({ teamEn: "Arsenal" }), "");
});
await t("C8 選手の画面(選手カード・詳しい画面・合いそうなクラブ・似ている選手・比較・今日の注目選手・スカウト速報)と、きのうからの変化の4か所に、印を付けている", () => {
  // 選手カード・今日の注目選手: 選手の写真の右下に重ねる(カードは幅が狭く、クラブ名の前に置くと名前の折り返しが増えるため。文字の並びは変えない)
  assert.strictEqual(count('      <span class="vz-avw">${VZ.avatar(p.photo, "vz-sm")}${clubIco(p, "vz-bdg")}</span>\n      <div style="min-width:0">\n        <button class="sd-name" data-act="psDetail"'), 1, "選手カード");
  assert.strictEqual(count('<button class="sd-club" data-act="psClub" data-club="${psEsc(p.teamEn || "")}">${psEsc(teamLabel(p, "-"))}</button>'), 1, "選手カードのクラブ名のボタンは、これまでと同じ形(中に印を入れない)");
  assert.strictEqual(count('            <span class="vz-avw">${VZ.avatar(p.photo, "vz-sm")}${clubIco(p, "vz-bdg")}</span>\n            <span class="nm">${psEsc(p.name)}</span>\n            <span class="sub">${psEsc(teamLabel(p))}</span>'), 1, "今日の注目選手");
  assert.strictEqual(count('<button class="ps-link" data-act="psClub" data-club="${psEsc(p.teamEn || "")}">${clubIco(p)}${psEsc(teamLabel(p, "所属未取得"))}</button>'), 1, "選手の詳しい画面");
  assert.strictEqual(count('<button class="ps-link" data-act="psClub" data-club="${psEsc(c.teamEn)}">${clubIco(c)}${psEsc(teamLabel(c))}</button>'), 1, "合いそうなクラブ");
  assert.strictEqual(count('<span class="muted" style="font-size:12px">${clubIco(s, "vz-sm")}${psEsc(teamLabel(s))} / 近さ '), 1, "似ている選手");
  assert.strictEqual(count('<div class="muted" style="font-size:12px">${clubIco(p, "vz-sm")}${psEsc(teamLabel(p))}<br>'), 1, "比較(2人)");
  assert.strictEqual(count('<div class="muted" style="font-weight:400;font-size:12px">${clubIco(p, "vz-sm")}${psEsc(teamLabel(p))}<br>'), 1, "比較(表)");
  assert.strictEqual(count('<span class="muted" style="font-size:12px;margin-left:6px">${clubIco(it, "vz-sm")}${esc(teamLabel(it))}</span>'), 1, "スカウト速報");
  assert.strictEqual(count('${esc(x.name)}${clubIco(x, "vz-sm vz-ml")}<span style="opacity:.6;font-size:.85em;margin-left:4px">${esc(teamLabel(x))}</span></button>'), 1, "新しく検索できる選手");
  assert.strictEqual(count('<span class="muted" style="font-size:12px">${clubIco(x, "vz-sm")}${esc(teamLabel(x))} ${x.from} → ${x.to} <span>'), 1, "評価が動いた選手");
  assert.strictEqual(count('<span class="muted" style="font-size:12px"><span>${clubIco(it, "vz-sm")}${esc(teamLabel(it))}</span> — '), 1, "クラブ・選手に起きた変化");
  assert.strictEqual(count('<div style="font-weight:600;">${clubIco(v)}${esc(teamLabel(v))}</div>'), 1, "AIのクラブ評価が変わったところ");
  // 文字のかたまりを割らない: 印は、いつも要素の頭(「>」のすぐ後ろ)に置く。例外は3か所だけ:
  //   写真の右下に重ねる2か所(写真の部品のすぐ後ろ。文字のとなりではない)と、「新しく検索できる選手」(選手の名前と、クラブ名の入った要素のあいだ)
  const re = /(.{0,40})\$\{clubIco\(([^)]*)\)/g; let m, total = 0, atHead = 0, badge = 0, between = 0;
  while ((m = re.exec(MAIN_SRC))) { total++; if (/>$/.test(m[1])) atHead++; else if (/\$\{VZ\.avatar\(p\.photo, "vz-sm"\)\}$/.test(m[1]) && /"vz-bdg"/.test(m[2])) badge++; else if (/\$\{esc\(x\.name\)\}$/.test(m[1])) between++; }
  assert.strictEqual(total, 12, "clubIco を使っている所の数: " + total);
  assert.deepStrictEqual([atHead, badge, between], [9, 2, 1], "印の置き場所(要素の頭・写真の右下・名前とクラブ名のあいだ)");
});

// ============ D. 変えていないこと ============
console.log(" D. 変えていないこと");
await t("D1 新しい文は足していない(印に付く文字は無い)。サービスワーカーの版は 1046 以上", () => {
  const sw = fs.readFileSync(findUp("sw.js"), "utf8");
  const m = /CACHE_NAME = "soccer-ai-shell-v(\d+)"/.exec(sw); assert.ok(m && Number(m[1]) >= 1046, "サービスワーカーの版: " + (m && m[1]));
  for (const name of ["const teamImg = (", "const teamIcon = (", "const teamMark = ("]) {
    const i = MAIN_SRC.indexOf(name); assert.ok(i >= 0, name + " が無い");
    const line = MAIN_SRC.slice(i, MAIN_SRC.indexOf("\n", i));
    assert.ok(!/[ぁ-んァ-ヶ一-龥]/.test(line.slice(line.indexOf("=>"))), "印の HTML に日本語がある: " + line);
  }
});
await t("D2 文字のかたまりを割らない: マイクラブの見出しは、印を文字の前に置く(「⭐ マイクラブ: クラブ名」は1つのまま=日本語以外でも訳せる)", () => {
  assert.strictEqual(count('<h2 class="vz-h2-ico" style="margin:0 0 4px;">${VZ.teamIcon(d.teamId, null)}⭐ マイクラブ: ${esc(d.clubJa)}${headBtns}</h2>'), 1);
  // 見出しの文字(クラブ名の前の言葉)と名前のあいだに、印を挟んでいない
  assert.ok(!/マイクラブ: \$\{VZ\.teamIcon/.test(MAIN_SRC), "見出しの言葉と名前のあいだに印がある");
  // 選手評価の欄の見出し: 印は名前の前(「クラブ名 現在の選手評価」は1つのまま)
  assert.ok(MAIN_SRC.includes('${VZ.teamMark("h", f.home.id, f.home.logo)}${escapeHtml(f.home.name)} 現在の選手評価</strong>'));
});
await t("D3 毎日の学習のプログラム(learning/)には、印のための変更を入れていない", () => {
  for (const f of ["dailyJob.js", "accuracyTracker.js", "predictionModel.js", "modelTuning.js", "weeklyDigest.js"]) {
    const src = fs.readFileSync(path.join(S, "learning", f), "utf8");
    assert.ok(!/teamLogo|v104\.6/.test(src), "learning/" + f + " に変更がある");
  }
});

// ============ E. ついでに直した2つ ============
console.log(" E. ついでに直した2つ");
await t("E1 対戦分析のカード: 回答AIの吹き出しは、文章の改行を残す設定(white-space: pre-wrap)。カードの中の改行・字下げが、空の行として出ないようにした", () => {
  assert.ok(/\.chat-bubble \{[^}]*white-space: pre-wrap;/.test(HTML), "吹き出しの設定が変わっている(この検査の前提)");
  const src = fnSource("matchupCardHtml");
  // カードは、改行を置かずに始める(置くと、前置きの文とカードのあいだに空の行が出る)。カードの中は、ふつうの詰め方にする
  assert.ok(src.includes('  return `<div style="white-space:normal; margin-top:8px; padding:10px 12px;'), "カードの頭の形");
  assert.ok(!/return `\s*\n\s*<div style="margin-top:8px; padding:10px 12px;/.test(src), "カードの前に改行が残っている");
  // 実際に組み立てて確かめる: カードの外(吹き出しの直下)には、改行だけの文字が無い
  const sb = { VZ, escapeHtml: VZ.esc, Number, Array, predBarHtml: () => '<div class="vz-prob"></div>', window: { appLang: "ja" } };
  vm.createContext(sb);
  vm.runInContext(fnSource("matchupSideName") + "\n" + src, sb);
  const html = sb.matchupCardHtml({ available: true, home: { id: 33, name: "Home FC", nameJa: null }, away: { id: 34, name: "Away FC", nameJa: null }, probs: { home: 0.5, draw: 0.2, away: 0.3 }, predictedWinner: "home", topScoreline: "1-0", basis: { ratingMatches: 10 }, limitsJa: "x" });
  assert.ok(html.startsWith('<div style="white-space:normal;') && html.endsWith("</div>"), "カードの前後に、改行・空白がある: " + JSON.stringify(html.slice(0, 30)) + " … " + JSON.stringify(html.slice(-20)));
  assert.ok(html.includes(`<div><strong>${VZ.teamIcon(33, null)}Home FC vs ${VZ.teamIcon(34, null)}Away FC</strong></div>`), html.slice(0, 500));
  // 分析できないときは、何も出さない(これまでと同じ)
  assert.strictEqual(sb.matchupCardHtml(null), ""); assert.strictEqual(sb.matchupCardHtml({ available: false }), "");
});
await t("E2 勝率の3つの数字: 数字と「%」を、いつも同じ行に置く(幅の狭い所で、「48」の下の行に「%」が落ちない)", () => {
  assert.ok(HTML.includes("  .vz-p3 b { white-space: nowrap; }"), "数字と % を同じ行に置く決まりが無い");
  assert.ok(/\.vz-p3 b \{ display: block; font-size: 19px;/.test(HTML), "勝率の数字の、もとの決まりが変わっている(この検査の前提)");
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0); // server.js を読み込むと定期の処理が残るので、結果を出したら必ず終える
})().catch((e) => { console.log("  ✗ 検査の途中で止まった — " + (e && e.stack ? e.stack : e)); process.exit(1); });
