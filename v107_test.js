/**
 * v107_test.js — v107(2026年12月23日)「『何対何』まで当てる・毎日成長する」
 * ----------------------------------------------------------------------------
 * 利用者の指示(12/23):「より的中率をあげる案」「『何対何で勝つ』など具体的な点数まで当てる確率も上げたい」「案 1〜3 を v107 として進めて」。
 *
 * 本番の実測(11/22〜12/21 の答え合わせ 1,221試合)で、AI の「得点の見込み」が実際より約0.5点低かった
 *   (3点以上の試合は実際 58.5%・見込みの平均 44.0%)。予想スコアはほとんど 1-0 になっていた。
 *
 * このテストが確かめること:
 *   A  総得点のモデル(learning/goalsModel.js): 学習・前向きの検証・関門・使い続ける/やめる・予想での使い方
 *   B  試合内容(learning/matchContent.js): 勝敗確率と総得点を同時に再現する分布・表示の切り替えの関門・採点
 *      (B1〜B4 は「関門が閉じている間は v106.1 と同じ数字」= v106.1 のコードで計算した値との突き合わせ)
 *   C  オッズの応答から、総得点・両チーム得点を取り出す(learning/oddsMarkets.js)
 *   D  オッズの無い試合用の重み(learning/noOddsWeights.js・案3)
 *   E  毎日の学習を通しで(予想の記録・予想スコア・成長ログ・読めない夜・保存先のコマンドの数)
 *   F  採点・画面向けの値・直前版の差し替え・確率の較正の材料
 *   G  クラブの照合(LASK の取り違え・Viktoria Plzen の検索語)
 *   H  書き方の確認(勝敗の予想に手を入れていないこと・重い計算に切れ目があること)
 */
"use strict";
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const S = process.env.V107_ROOT || __dirname;
const L = (f) => path.join(S, "learning", f);
const breath = require(L("breath.js"));
const pm = require(L("predictionModel.js"));
const gm = require(L("goalsModel.js"));
const mc = require(L("matchContent.js"));
const om = require(L("oddsMarkets.js"));
const now = require(L("noOddsWeights.js"));
const acc = require(L("accuracyTracker.js"));
const pc = require(L("probCalibration.js"));
const lw = require(L("lineupWatch.js"));
const ch = require(L("challenger.js"));
const cu = require(L("clubUniverse.js"));

let pass = 0, fail = 0;
// V107_ONLY=A,D のように節の頭文字を渡すと、その節だけ走る。E0,E5 のように項目の番号を渡すと、その項目だけ走る
//   (変異テストを速く回すための道具。渡さなければ全部走る。E1〜E4 は、E0 が用意した晩を使うので、E0 と一緒に渡す)
const ONLY = String(process.env.V107_ONLY || "").split(",").map((x) => x.trim().toUpperCase()).filter(Boolean);
const t = async (name, fn) => {
  if (ONLY.length && !ONLY.includes(String(name)[0].toUpperCase()) && !ONLY.includes(String(name).split(" ")[0].toUpperCase())) return;
  try { await fn(); pass++; console.log("  ✓ " + name); }
  catch (e) { fail++; console.log("  ✗ " + name + " — " + (e && e.stack ? e.stack.split("\n").slice(0, 4).join(" | ") : e)); }
};
const countYields = (gen) => { let n = 0; let r = gen.next(); while (!r.done) { n++; r = gen.next(); } return { n, value: r.value }; };
const sha = (o) => crypto.createHash("sha256").update(JSON.stringify(o === undefined ? null : o)).digest("hex").slice(0, 12);
const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg || "値が違う"}: ${a} と ${b}(許す差 ${eps})`);
const withEnv = async (name, value, fn) => { const old = process.env[name]; if (value === undefined) delete process.env[name]; else process.env[name] = value; try { return await fn(); } finally { if (old === undefined) delete process.env[name]; else process.env[name] = old; } };

// <WORLD> ---- 決まった乱数で作る小さな世界(このテストと、値を固定するための道具が、同じものを使う) ----
//   本当の得点の出方: 総得点の平均 約3点・引き分けの補正 ρ = −0.12(Dixon-Coles)。リーグで総得点が違う。
//   公開している勝敗の確率: 本当の確率に小さな揺れ。素の期待得点: 総得点が低め(2.36)= 本番で見つかったずれと同じ向き。
function makeWorld107(pmod, mcBuild) {
  let seed = 20261223;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const sampleScore = (lh, la, rho) => {
    const g = pmod.scoreGrid(lh, la, 8, rho); const u = rnd(); let acc2 = 0;
    for (let h = 0; h <= 8; h++) for (let a = 0; a <= 8; a++) { acc2 += g[h][a]; if (u <= acc2) return [h, a]; }
    return [1, 1];
  };
  const leagues = [39, 140, 78, 135, 61, 98];
  const lgMult = { 39: 1.0, 140: 0.93, 78: 1.12, 135: 0.95, 61: 1.0, 98: 0.9 };
  const recs = [];
  for (let i = 0; i < 1500; i++) {
    const lg = leagues[i % leagues.length];
    const attackSum = Math.round((rnd() - 0.5) * 1.2 * 1000) / 1000;
    const T = 3.0 * lgMult[lg] * Math.exp((rnd() - 0.5) * 0.4 + 0.12 * attackSum);
    const share = 0.35 + rnd() * 0.35;
    const lh = T * share, la = T * (1 - share), rhoTrue = -0.12;
    const g = pmod.scoreGrid(lh, la, 8, rhoTrue);
    let tph = 0, tpd = 0, tpa = 0;
    for (let h = 0; h <= 8; h++) for (let a = 0; a <= 8; a++) { if (h > a) tph += g[h][a]; else if (h < a) tpa += g[h][a]; else tpd += g[h][a]; }
    const jit = (x) => Math.max(0.04, x + (rnd() - 0.5) * 0.04);
    let ph = jit(tph), pd = jit(tpd), pa = jit(tpa); const s = ph + pd + pa; ph /= s; pd /= s; pa /= s;
    const r4 = (x) => Math.round(x * 10000) / 10000;
    const fp = { homeWin: r4(ph), draw: r4(pd), awayWin: r4(pa), source: i % 5 === 0 ? "model" : "market_blend" };
    const rawLh = Math.round((1.25 + (share - 0.5) * 1.6) * 1e6) / 1e6, rawLa = Math.round((1.11 - (share - 0.5) * 1.6) * 1e6) / 1e6;
    const [hg, ag] = sampleScore(lh, la, rhoTrue);
    const kickoff = new Date(Date.UTC(2026, 8, 1) + i * 3600e3 * 2).toISOString();
    const rec = {
      fixtureId: 700000 + i, kickoff, resolvedAt: kickoff, leagueId: lg, homeLambda: rawLh, awayLambda: rawLa, finalProbs: fp,
      predictedWinner: ph >= pa ? (Math.abs(ph - pa) < 0.03 ? "draw" : "home") : "away",
      features: { attackSum, concededSum: Math.round((rnd() - 0.5) * 1000) / 1000, ratingLambdaSum: 0, xgSum: 0 },
      supplied: { goalRateDiff: true, ratingLambdaDiff: false, xgDiff: false },
      resolved: true, actualScore: { home: hg, away: ag }, actualWinner: hg > ag ? "home" : hg < ag ? "away" : "draw",
      ...(i % 5 === 0 ? {} : { marketImplied: { homePct: Math.round(ph * 1000) / 10, drawPct: Math.round(pd * 1000) / 10, awayPct: Math.round(pa * 1000) / 10 } }),
    };
    if (typeof mcBuild === "function") rec.content = mcBuild(rec, i);
    recs.push(rec);
  }
  return { recs, leagues, rnd };
}
// </WORLD>
const MODELS = [null, { display: "lambda" }, { display: "final" },
  { display: "final", calibration: { fittedAt: "2026-12-01T00:00:00.000Z", over25: { adopted: true, T: 1.6 }, btts: { adopted: true, T: 1.25 } } },
  { display: "lambda", calibration: { fittedAt: "2026-12-01T00:00:00.000Z", over25: { adopted: true, T: 0.8 }, btts: { adopted: false, T: 1 } } }];
const W = makeWorld107(pm, (rec, i) => mc.buildMatchContent({ homeLambda: rec.homeLambda, awayLambda: rec.awayLambda, finalProbs: rec.finalProbs, rho: 0.07, model: MODELS[i % MODELS.length] }));
const RHO = () => 0.07;
const BASES = breath.runSync(mc.prepareBasesGen(W.recs, RHO));
const tBaseOf = (r) => (BASES.get(r) ? BASES.get(r).t : null);
const NOW_ISO = "2027-01-10T00:00:00.000Z";
const FIT = gm.fitGoalsModel(W.recs, { nowIso: NOW_ISO, tBaseOf });
// ---- v106.1 のコードで計算した値(このテストの世界で。試合内容の「これまでの欄」が1ビットも変わっていないことの突き合わせに使う) ----
const GOLDEN = /*GOLDEN_BEGIN*/{"built":[["3ddd93d8fab8","3ddd93d8fab8","a58780747277","ebe04cc6999a","e61d7a1b2148"],["c3e5464be099","c3e5464be099","ff7d6fb4fb45","ac5b2eb765db","fdfa50062fe1"],["bf733932c05e","bf733932c05e","ef6aa556d590","d558b6ba38c4","f7fc0031071f"],["62f1a45ec4ad","62f1a45ec4ad","ea1b2ecc27e1","aa0ab8eadc49","3649fd7ed9bc"],["ea94d07f0816","ea94d07f0816","a5dbdd60a442","caeecefb3d3b","e0c667949a86"],["cc426c3b5fce","cc426c3b5fce","1ced3f54f912","3f578a0e62c5","4acca8634a99"],["e9b6637927fa","e9b6637927fa","4e293c531d30","ba4dfc488b67","d59a2b89e3eb"],["6c56a3d00a64","6c56a3d00a64","c77f9d0a1c4e","90f94f5efdf5","b5bde76da189"],["99f79ec502a7","99f79ec502a7","a7d9a71087a1","6c90b23fd5fa","198870ccfdce"],["e33c419bc0c4","e33c419bc0c4","c2badd2dc434","6a4cba6722e8","c4d23fcb005e"],["dd7eab6a5b32","dd7eab6a5b32","09f94dbd3790","67a74a3fe8b9","646763262cf6"],["16737cf8ddac","16737cf8ddac","d6cd3ae24bf5","6823c6268f20","d3ba5c8088e5"],["4fbc1702f030","4fbc1702f030","517b9c77ec66","6c0dae057b70","2f69461f1bab"],["0b0d6af3aa47","0b0d6af3aa47","e42de8b5c52a","e71dd7ff6e1c","8767da252f67"],["0ea9305b760b","0ea9305b760b","a7380babfa44","51dd6e0ec7d8","fd2ccf6ebba1"],["a3f208c41fa9","a3f208c41fa9","f9a3c451df63","65efb2b51df9","3574aaddcc38"],["2f85eac5e6f0","2f85eac5e6f0","3efa8af54665","2cf2660d6c3a","e0a20a065a54"],["169c58fea7ec","169c58fea7ec","3fa096000ef6","0899fa5a0677","ec8d49c86b4c"],["fcab7f6b74c1","fcab7f6b74c1","1c95d82fa2b8","5604cf29edaa","0f65ad1fc0ee"],["3710d76396a9","3710d76396a9","63c3ec3753f8","e41f8c67cd05","f7df5258de1b"],["ecf30f4f6540","ecf30f4f6540","68898eb67b8a","c00876888718","abeeb024095e"],["e0893aabadbd","e0893aabadbd","315bfa71c60c","1482004407dd","f0e3a0e47c56"],["a3c2da16a569","a3c2da16a569","ab3988afd606","e943b01fda9b","c5da7ad0da5d"],["8819f0232f20","8819f0232f20","222cb027550f","13f5a46722ee","dcd4fe24af50"],["2ada956a1bf0","2ada956a1bf0","954099d3430f","f99f16789c00","c169a7147b49"],["4f6fcd03ce4a","4f6fcd03ce4a","d2e7fb87ec9d","03638500a399","58084b623108"],["ef03484c18c3","ef03484c18c3","9a8d8e53061e","71c4645840e0","7c469e10f6a7"],["36287c09d71a","36287c09d71a","877c93012c0f","7000d50bdfdb","ca6790b783b5"],["0d8b10ddcc0b","0d8b10ddcc0b","1d8a50a87a62","87ace0765d01","6cae50c1f608"],["c3ddcbc2e82d","c3ddcbc2e82d","3b737ccdf31c","e64c4f84d2f4","39ec9989451f"],["22a48158fbdc","22a48158fbdc","9ac49e6070f9","c213093facf2","0f7198bf7959"],["b40bb4f416b3","b40bb4f416b3","f7f5d3256c48","404a3c5fbfcf","562727ee1198"],["7803184f110a","7803184f110a","25b634dac688","05e05239ee1c","60501e9daff8"],["6bf490874660","6bf490874660","693761760be6","b6126c4a8d85","a3970a4ae2ce"],["0e51887b936c","0e51887b936c","270d7938fc84","a0424a9036ae","b99ef104c286"],["6c50c2ea2393","6c50c2ea2393","b69b2ee08745","25733b861b7d","63e27f19870e"],["6df39f8e935d","6df39f8e935d","37bb00ae6629","fbff6e5b8f5d","f9c11259379f"],["85e2e6d6a6e3","85e2e6d6a6e3","5facd2b64596","9e74be6aac4e","8984972f7fa4"],["c811c5db4991","c811c5db4991","c21b8ba5285e","b9794ae1b0b8","c79e355c3021"],["383c23e5de83","383c23e5de83","8d8fc52060e0","84c3abdcb85c","2322e8ff9d91"],["6fdee0be5fc5","6fdee0be5fc5","f98cc3f5868f","3e7ba33486c6","443aa5382ded"],["3fabb7deb190","3fabb7deb190","8ad4cad5ed74","4f5e11d5c312","461572c4df5d"],["0f3580cbe69c","0f3580cbe69c","c7e5ce6afd01","09953ed444be","55d3b190275f"],["2bce7ffdc900","2bce7ffdc900","14dffcfab7fc","a0cb1760e73a","7e8feedd2807"],["b486a4fc0767","b486a4fc0767","f4e0a3938a00","3ea7bac67ee8","2d006f3c4fcf"],["69e359209813","69e359209813","d33c3b84630c","d152ff8dd550","3b4a21c5a329"],["54f7ebaf78e7","54f7ebaf78e7","73b3ef9a9723","193048d201dd","2377da30b76b"],["8e20095849a7","8e20095849a7","4684986a2a16","0284b89a2cda","c72b21951ca0"],["5f313c95709b","5f313c95709b","f05f91660749","2322fb2b484d","965e51b383ca"],["edab9382d59f","edab9382d59f","900893ff33d7","bfc4f6a65f59","61c05f09880f"],["599858cddd8c","599858cddd8c","bcd58c25e0ce","d2b61ab49099","cee64e6e2b70"],["9ae3495d64e1","9ae3495d64e1","77829e6aeeee","f14350f19e3e","198cced7af09"],["b26e684c4429","b26e684c4429","54d6a9095e4e","f87c24271861","f395a45dc769"],["3d2551911568","3d2551911568","b28db8c5fd61","2f1f6b856802","a5ce513b9908"],["d8b947fe65bc","d8b947fe65bc","4d65b2f5b1e1","482871c6ea0e","a10797b65586"],["2c3ab94f5b6e","2c3ab94f5b6e","a00c0819e9c0","040f313b3b23","ce3b0669cef0"],["16f5960dd630","16f5960dd630","6083b8977f95","f5d6cdd02b68","521114c7a7d0"],["762e1b78e030","762e1b78e030","5bd89fa83ec5","90817393adc2","608528da9593"],["ad166b55c7f3","ad166b55c7f3","8b125bb949ae","829b9537a135","180c52e68be4"],["ad7cc6d8ce44","ad7cc6d8ce44","8079305a6d4e","7b61eb06cd30","87dd503cb7ef"],["8e02b97551a6","8e02b97551a6","8e02b97551a6","3756440608f0","a489d5903649"],["3854fd327dc7","3854fd327dc7","3854fd327dc7","aadfdd51f03e","6bd5d786cbf6"],["eb41f5f048ee","eb41f5f048ee","b5feb40a8614","a850f213fb1e","25c1719f3f45"]],"described":["074954d4ce65","7f0f39fcbd54","3bd7f8eccef2"],"scored":["03229db506e0","540ef9964318","e5cde31b694a","7a8bcd48b5ee","9f9d461212fd","abaf41e32c79","70448c0df5bb","a2e7500eddb1","87da720a762b","bbff5952c3c0","af88fdd2b9f9","d397f7ec8763","c9cec4f3f05a","0309bdffbafd","222e4f18bb71","8f7702f5c8f7","4f6eb2c19c56","22fb4e6e911c","a44a8c327258","86d5680031e4","568c6497f35f","523a298deb8a","bc4890d78a2e","ff8bb22fd04a","0da6b471ae6a","850440e63146","ed7932a261c4","aeb09e892980","fc851b568c86","42963b9e5b26","97ea0580dff7","7bc7dc70b648","93d3327d5862","c27104efb709","d4bb081d7eda","2ce1ff09e027","d0ffd34bd906","ed5bf1adcc56","1fc3c0e6caba","1a1f728822f1"],"agg":{"n":600,"raw":{"n":600,"ouBrierSum":159.6,"bttsBrierSum":154.0792,"ouLogLossSum":435.2808,"bttsLogLossSum":424.0685,"top1N":600,"top1Hits":60,"top3N":600,"top3Hits":161,"expErrSum":902.08,"expErrN":600},"fin":{"n":600,"ouBrierSum":161.0606,"bttsBrierSum":158.3489,"ouLogLossSum":439.7335,"bttsLogLossSum":433.3796,"top1N":600,"top1Hits":56,"top3N":600,"top3Hits":158,"expErrSum":886.761,"expErrN":600},"shown":{"n":600,"ouBrierSum":159.5789,"bttsBrierSum":155.588,"ouLogLossSum":435.7315,"bttsLogLossSum":427.2791,"top1N":600,"top1Hits":58,"top3N":600,"top3Hits":157,"expErrSum":893.345,"expErrN":600},"pairedN":600,"dSum":-2.865,"dSqSum":3.845175,"shownOuBins":"2284de6a9562","shownBttsBins":"503019ca7883","dispFinal":240},"summary":{"raw":{"n":600,"ouBrier":0.266,"bttsBrier":0.2568,"ouLogLoss":0.7255,"bttsLogLoss":0.7068,"top1HitPct":10,"top3HitPct":26.8,"expGoalsMae":1.5035},"final":{"n":600,"ouBrier":0.2684,"bttsBrier":0.2639,"ouLogLoss":0.7329,"bttsLogLoss":0.7223,"top1HitPct":9.3,"top3HitPct":26.3,"expGoalsMae":1.4779},"shown":{"n":600,"ouBrier":0.266,"bttsBrier":0.2593,"ouLogLoss":0.7262,"bttsLogLoss":0.7121,"top1HitPct":9.7,"top3HitPct":26.2,"expGoalsMae":1.4889},"compare":{"n":600,"gain":-0.0048,"se":0.0033,"z":-1.4624,"noteJa":"gain=Brier(λだけの分布)−Brier(勝敗確率と整合する分布)。プラスなら整合版の方が良い"},"shownCalibration":{"over25EcePct":14.9,"bttsEcePct":13.8},"displayedFinalShare":40,"n":600,"measurable":true},"fit0":{"display":"lambda","decision":{"display":"lambda","changed":false,"reasonJa":"1500件で整合版の改善 -0.0033・z=-1.5642 は関門(≥0.001・z≥1.64)に届かず、λ版のまま"},"compare":{"n":1500,"gain":-0.0033,"se":0.0021,"z":-1.5642},"calibration":{"fittedAt":"2027-01-10T00:00:00.000Z","over25":{"T":1.6,"adopted":true,"nTrain":1050,"nValid":450,"validNllBase":0.7355,"validNllT":0.7166,"validGain":0.0189,"validGainSe":0.0028,"validGainZ":6.7359,"candidateT":1.6,"reasonJa":"検証450件で LogLoss が 0.7355→0.7166(改善 0.0189・z=6.7359)のため T=1.6 を採用"},"btts":{"T":1.6,"adopted":true,"nTrain":1050,"nValid":450,"validNllBase":0.7057,"validNllT":0.7001,"validGain":0.0056,"validGainSe":0.0015,"validGainZ":3.6735,"candidateT":1.6,"reasonJa":"検証450件で LogLoss が 0.7057→0.7001(改善 0.0056・z=3.6735)のため T=1.6 を採用"}},"anyCalibrationAdopted":true,"history":[]},"fit1":{"display":"lambda","decision":{"display":"lambda","changed":false,"reasonJa":"1500件で整合版の改善 -0.0033・z=-1.5642 は関門(≥0.001・z≥1.64)に届かず、λ版のまま"},"compare":{"n":1500,"gain":-0.0033,"se":0.0021,"z":-1.5642},"calibration":{"fittedAt":"2027-01-11T00:00:00.000Z","over25":{"T":1.6,"adopted":true,"nTrain":1050,"nValid":450,"validNllBase":0.7355,"validNllT":0.7166,"validGain":0.0189,"validGainSe":0.0028,"validGainZ":6.7359,"candidateT":1.6,"reasonJa":"検証450件で LogLoss が 0.7355→0.7166(改善 0.0189・z=6.7359)のため T=1.6 を採用"},"btts":{"T":1.6,"adopted":true,"nTrain":1050,"nValid":450,"validNllBase":0.7057,"validNllT":0.7001,"validGain":0.0056,"validGainSe":0.0015,"validGainZ":3.6735,"candidateT":1.6,"reasonJa":"検証450件で LogLoss が 0.7057→0.7001(改善 0.0056・z=3.6735)のため T=1.6 を採用"}},"anyCalibrationAdopted":true,"history":[]},"fit2":{"display":"final","decision":{"display":"final","changed":false,"reasonJa":"比較できる答え合わせが90件(必要 100件)のため、表示元は「整合版」のまま"},"compare":{"n":90,"gain":0.0046,"se":0.0082,"z":0.5623},"calibration":{"fittedAt":"2027-01-11T00:00:00.000Z","over25":{"T":1,"adopted":false,"nTrain":62,"nValid":28,"validNllBase":null,"validNllT":null,"validGain":null,"validGainZ":null,"reasonJa":"件数不足(学習62件/検証28件。必要 80/30)のため較正なし(T=1)"},"btts":{"T":1,"adopted":false,"nTrain":62,"nValid":28,"validNllBase":null,"validNllT":null,"validGain":null,"validGainZ":null,"reasonJa":"件数不足(学習62件/検証28件。必要 80/30)のため較正なし(T=1)"}},"anyCalibrationAdopted":false,"history":[]},"compare":{"n":1500,"gain":-0.0033,"se":0.0021,"z":-1.5642},"samples":1500}/*GOLDEN_END*/;
const v1Of = (c) => (c ? { raw: c.raw, fin: c.fin, disp: c.disp, cal: c.cal, shown: c.shown } : null);
const score1Of = (s) => (s ? { raw: s.raw, fin: s.fin, shown: s.shown, d: s.d, yOu: s.yOu, yBt: s.yBt, shownOu: s.shownOu, shownBtts: s.shownBtts, disp: s.disp } : null);
const fit1Of = (m) => ({ display: m.display, decision: m.decision, compare: m.compare, calibration: m.calibration, anyCalibrationAdopted: m.anyCalibrationAdopted, history: m.history });

(async () => {
  console.log("v107: 『何対何』まで当てる・毎日成長する");

  // ======================================================================
  console.log("\n[A] 総得点のモデル(learning/goalsModel.js)");
  // 作り物の記録: 土台の総得点 tBase と、実際の総得点 y を自由に決められる形(tBaseOf で土台を渡す)
  const mkRecs = (n, f) => Array.from({ length: n }, (_, i) => {
    const x = f(i);
    return { fixtureId: 100000 + i, kickoff: new Date(Date.UTC(2026, 5, 1) + i * 3600e3 * 3).toISOString(), leagueId: x.lg || 39, tb: x.tb, features: x.features || {}, supplied: x.supplied || {},
      actualScore: { home: x.h, away: x.a } };
  });
  const tbOf = (r) => r.tb;
  // 決まった乱数(mulberry32。32ビットの整数の掛け算だけで作るので、どの環境でも同じ並びになる)
  const lcg = (seed0) => { let a = seed0 >>> 0; return () => { a = (a + 0x6D2B79F5) | 0; let x = Math.imul(a ^ (a >>> 15), 1 | a); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 4294967296; }; };
  const poisOf = (rnd) => (lam) => { const Lm = Math.exp(-lam); let k = 0, p = 1; do { k++; p *= rnd(); } while (p > Lm); return k - 1; };
  const split = (rnd, total) => { let h = 0; for (let i = 0; i < total; i++) if (rnd() < 0.55) h++; return [h, total - h]; };

  await t("A1 3点以上の確率は総得点の見込みだけで決まる式と、その逆算が合っている(範囲の外は null)", async () => {
    for (const T of [0.6, 1.3, 2.36, 2.9, 3.4, 5.5]) {
      let p = 0; for (let k = 0, term = Math.exp(-T); k <= 2; k++) { p += term; term *= T / (k + 1); }
      near(gm.over25OfTotal(T), 1 - p, 1e-12);
      near(gm.totalFromOver25(gm.over25OfTotal(T)), T, 1e-9);
    }
    assert.ok(gm.over25OfTotal(2.0) < gm.over25OfTotal(2.1), "総得点が増えたら、3点以上の確率も増えるはず");
    for (const bad of [0, 0.02, 0.98, 1, NaN, null, undefined, "0.5"]) assert.strictEqual(gm.totalFromOver25(bad), null, "範囲の外: " + bad);
    assert.strictEqual(gm.over25OfTotal(0), null); assert.strictEqual(gm.over25OfTotal(-1), null); assert.strictEqual(gm.over25OfTotal(NaN), null);
    // スコアの分布(Dixon-Coles の補正つき)でも、3点以上の確率は総得点だけで決まる(ρ を変えても同じ)
    for (const rho of [-0.2, -0.1, 0, 0.07]) {
      const m = mc.gridMetrics(1.7, 1.2, rho);
      near(m.over25, gm.over25OfTotal(2.9), 2e-4, "ρ=" + rho);
    }
  });
  await t("A2 総得点の対数損失(ポアソン)と、連立方程式の解き方", async () => {
    near(gm.poissonNll(0, 2.5), 2.5, 1e-12);
    near(gm.poissonNll(3, 2.5), 2.5 - 3 * Math.log(2.5) + Math.log(6), 1e-12);
    near(gm.poissonNll(40, 3), gm.poissonNll(30, 3), 1e-12, "30点を超える値は30点として数える");
    assert.ok(gm.poissonNll(3, 3) < gm.poissonNll(3, 2) && gm.poissonNll(3, 3) < gm.poissonNll(3, 4), "見込みが実際と合うとき、損失がいちばん小さい");
    assert.deepStrictEqual(gm.solveLinear([[2, 1], [1, 3]], [5, 10]).map((x) => Math.round(x * 1e9) / 1e9), [1, 3]);
    assert.strictEqual(gm.solveLinear([[1, 2], [2, 4]], [1, 2]), null, "解けない(特異な)ときは null");
    assert.deepStrictEqual(gm.solveLinear([[0, 1], [1, 0]], [2, 3]), [3, 2], "並べ替え(ピボット)が要る形");
    const st = gm.pairedStats([0.1, 0.2, 0.3]);
    near(st.gain, 0.2, 1e-12); near(st.se, Math.sqrt(0.01 / 3), 1e-12); near(st.z, 0.2 / Math.sqrt(0.01 / 3), 1e-9);
    assert.deepStrictEqual(gm.pairedStats([]), { n: 0, gain: null, se: null, z: null });
    assert.strictEqual(gm.pairedStats([0.1, 0.1]).z, null, "ばらつきが 0 のとき z は出さない");
  });
  await t("A3 ポアソン回帰: 作ったとおりの水準と傾きを取り戻す(縮約なし)。縮約ありでは、傾きが 0 のほうへ寄る(水準は寄せない)", async () => {
    const data = Array.from({ length: 400 }, (_, i) => { const tBase = 1.8 + (i % 20) * 0.08; const logT = Math.log(tBase / gm.T_CENTER); return { tBase, logT, feats: [0, 0, 0, 0], leagueId: 39, y: tBase * Math.exp(0.2 - 0.3 * logT) }; });
    const cand = gm.CANDIDATES.find((c) => c.id === "S");
    const b0 = gm.fitPoisson(data, cand, { ridge: 0 });
    near(b0[0], 0.2, 1e-8); near(b0[1], -0.3, 1e-8);
    const b4 = gm.fitPoisson(data, cand, { ridge: 400 });
    assert.ok(Math.abs(b4[1]) < 0.2 && Math.abs(b4[1]) > 0, "縮約で傾きが小さくなるはず: " + b4[1]);
    const lv = gm.fitPoisson(data, gm.CANDIDATES.find((c) => c.id === "L"), { ridge: 1e6 });
    near(lv[0], Math.log(data.reduce((s, d) => s + d.y, 0) / data.reduce((s, d) => s + d.tBase, 0)), 1e-9, "水準は縮約しない(実際の合計 ÷ 見込みの合計)");
    assert.strictEqual(gm.fitPoisson([], cand, { ridge: 4 }), null);
    assert.strictEqual(gm.fitPoisson([{ tBase: 2, logT: 0, feats: [0, 0, 0, 0], y: 0 }], cand, { ridge: 4 }), null, "得点が1点も無い材料では学習しない");
  });
  await t("A4 リーグごとの倍率: 実際の合計 ÷ 見込みの合計 を、全体(1)へ寄せる。試合の少ないリーグは出さない。極端な値は 0.6〜1.6 に収める", async () => {
    const cand = gm.CANDIDATES.find((c) => c.id === "L+g");
    const row = (lg, y) => ({ tBase: 2, logT: 0, feats: [0, 0, 0, 0], leagueId: lg, y });
    const data = [...Array.from({ length: 10 }, () => row(39, 4)), ...Array.from({ length: 7 }, () => row(140, 4)), ...Array.from({ length: 50 }, () => row(78, 9)), ...Array.from({ length: 50 }, () => row(135, 0.2)), row(0, 5)];
    const m = gm.leagueMultipliers(data, [0], cand, { leagueKappa: 40, leagueMinN: 8 });
    assert.strictEqual(m[39], Math.round(((40 + 40) / (20 + 40)) * 10000) / 10000);
    assert.strictEqual(m[140], undefined, "7試合のリーグは倍率を出さない");
    assert.strictEqual(m[78], 1.6); assert.strictEqual(m[135], 0.6);
    assert.strictEqual(m[0], undefined, "リーグの分からない試合は数えない");
    assert.ok(Math.abs(gm.leagueMultipliers(data, [0], cand, { leagueKappa: 4000, leagueMinN: 8 })[39] - 1) < 0.01, "寄せる強さを大きくすると 1 に近づく");
  });
  await t("A5 学習の全体: 土台の総得点が低い世界で、前向きの検証を通って採用される。検証に使う見込みは、その記録を見ずに出した値", async () => {
    const m = FIT.model;
    assert.strictEqual(m.version, 1); assert.strictEqual(m.adopted, true, m.reasonJa); assert.strictEqual(m.fittedAt, NOW_ISO);
    assert.strictEqual(m.records, BASES.size);
    assert.ok(gm.CANDIDATES.some((c) => c.id === m.chosen)); assert.strictEqual(m.cv.chosen, m.chosen);
    assert.strictEqual(m.cv.folds, 4); assert.strictEqual(m.cv.n, FIT.oof.size);
    assert.ok(m.cv.n >= 1100 && m.cv.n <= 1200, "検証の件数: " + m.cv.n);
    assert.ok(m.gate.passed && m.gate.gain >= 0.002 && m.gate.z >= 1.64, JSON.stringify(m.gate));
    assert.ok(m.cv.baseline.meanTotal < m.cv.actual.meanTotal - 0.4, "この世界は、土台の総得点が実際より低いはず");
    assert.ok(Math.abs(m.cv.model.meanTotal - m.cv.actual.meanTotal) < 0.15, "学習後の見込みの平均が実際に近いはず: " + JSON.stringify([m.cv.model.meanTotal, m.cv.actual.meanTotal]));
    assert.ok(m.cv.model.nll < m.cv.baseline.nll && m.cv.model.over25.hitPct > m.cv.baseline.over25.hitPct);
    assert.strictEqual(m.cv.candidates.length, 6);
    assert.ok(/前向きの検証\d+件で、総得点の対数損失が [\d.]+ → [\d.]+/.test(m.reasonJa), m.reasonJa);
    assert.strictEqual(m.history.length, 1); assert.strictEqual(m.history[0].adopted, true);
    // 検証に使った見込み(oof)は、時刻の順で最初の区切り(学習にしか使わない)の記録を含まない
    const usable = W.recs.filter((r) => BASES.get(r));
    const firstBlock = usable.slice(0, Math.floor(usable.length / 5));
    assert.ok(firstBlock.every((r) => !FIT.oof.has(String(r.fixtureId))), "最初の区切りの記録に見込みが付いている");
    assert.ok(usable.slice(Math.floor(usable.length / 5)).every((r) => FIT.oof.has(String(r.fixtureId))));
    // 最後の区切りの「実際のスコア」を書き換えても、その区切りの見込みは変わらない(自分の答えを見ていない)。前の区切りを書き換えると変わる
    const lastStart = Math.floor((usable.length * 4) / 5);
    const tweak = (from, to) => W.recs.map((r) => { const k = usable.indexOf(r); return (k >= from && k < to) ? { ...r, tbx: tBaseOf(r), actualScore: { home: 5, away: 4 } } : { ...r, tbx: tBaseOf(r) }; });
    const fitLast = gm.fitGoalsModel(tweak(lastStart, usable.length), { nowIso: NOW_ISO, tBaseOf: (r) => r.tbx });
    const fitEarly = gm.fitGoalsModel(tweak(0, 300), { nowIso: NOW_ISO, tBaseOf: (r) => r.tbx });
    let sameLast = 0, diffEarly = 0, nLast = 0;
    for (const r of usable.slice(lastStart)) { nLast++; const id = String(r.fixtureId); if (fitLast.oof.get(id) === FIT.oof.get(id) || fitLast.model.chosen !== FIT.model.chosen) sameLast++; if (fitEarly.oof.get(id) !== FIT.oof.get(id)) diffEarly++; }
    if (fitLast.model.chosen === FIT.model.chosen) assert.strictEqual(sameLast, nLast, "最後の区切りの見込みが、自分の答えで変わった");
    assert.ok(diffEarly > nLast * 0.9, "前の区切りの答えを変えたのに、あとの見込みが変わらない");
    // 関門は、改善の大きさ(≥ 0.002)と確からしさ(z ≥ 1.64)の両方を見る(片方だけを厳しくしても、採用されなくなる)
    const withTb = W.recs.map((r) => ({ ...r, tbx: tBaseOf(r) }));
    const fitOf = (recs, opts) => gm.fitGoalsModel(recs, { nowIso: NOW_ISO, tBaseOf: (r) => r.tbx, opts });
    assert.deepStrictEqual(fitOf(withTb).model, FIT.model, "同じ材料・同じ土台なら、同じモデル");
    const strictZ = fitOf(withTb, { minZ: 999 }), strictGain = fitOf(withTb, { minGain: 5 });
    assert.strictEqual(strictZ.model.adopted, false, "確からしさ(z)を見ていない"); assert.strictEqual(strictGain.model.adopted, false, "改善の大きさを見ていない");
    assert.deepStrictEqual([strictZ.model.gate.passed, strictZ.model.gate.minZ, strictGain.model.gate.passed, strictGain.model.gate.minGain], [false, 999, false, 5]);
    // 記録の並び順に依らない(時刻の順に並べ直してから、前向きに検証する)
    const rs = lcg(5); const shuffled = withTb.map((r) => [rs(), r]).sort((x, y) => x[0] - y[0]).map((x) => x[1]);
    assert.notStrictEqual(shuffled[0].fixtureId, withTb[0].fixtureId);
    const fitSh = fitOf(shuffled);
    assert.deepStrictEqual(fitSh.model, FIT.model, "記録を並べ替えたら、学習の結果が変わった");
    assert.deepStrictEqual([...fitSh.oof.entries()].sort((x, y) => (x[0] < y[0] ? -1 : 1)), [...FIT.oof.entries()].sort((x, y) => (x[0] < y[0] ? -1 : 1)));
    const us = gm.usableRecords(shuffled, { tBaseOf: (r) => r.tbx });
    assert.ok(us.every((d, i) => i === 0 || us[i - 1].t <= d.t), "時刻の順に並んでいない");
  });
  await t("A6 土台がすでに合っている世界では採用しない(何も変えない)。予想のときも null(= いまの作り方のまま)", async () => {
    const rnd = lcg(77), pois = poisOf(rnd);
    const recs = mkRecs(900, (i) => { const tb = 2.2 + (i % 13) * 0.1; const [h, a] = split(rnd, pois(tb)); return { tb, h, a, lg: [39, 140, 78][i % 3] }; });
    const f = gm.fitGoalsModel(recs, { nowIso: NOW_ISO, tBaseOf: tbOf });
    assert.strictEqual(f.model.adopted, false, f.model.reasonJa);
    assert.ok(f.model.gate && f.model.gate.passed === false);
    assert.ok(/関門\(改善 ≥ 0\.002・z ≥ 1\.64\)に届かない/.test(f.model.reasonJa), f.model.reasonJa);
    assert.deepStrictEqual(f.model.history, []);
    assert.strictEqual(gm.isUsableModel(f.model), false);
    assert.strictEqual(gm.expectedTotal(f.model, { tBase: 2.5, leagueId: 39 }), null);
    assert.ok(f.oof.size > 0, "採用しなくても、検証の見込みは返す(比較の材料)");
  });
  await t("A7 いったん採用したモデルは、有意に悪いと出るまで使い続ける。有意に悪ければやめる", async () => {
    const rnd = lcg(78), pois = poisOf(rnd);
    const flat = mkRecs(900, (i) => { const tb = 2.2 + (i % 13) * 0.1; const [h, a] = split(rnd, pois(tb)); return { tb, h, a }; });
    const prev = { version: 1, adopted: true, chosen: "L", coef: [0.01], league: null, history: [{ at: "x", adopted: true }] };
    const keep = gm.fitGoalsModel(flat, { nowIso: NOW_ISO, tBaseOf: tbOf, prevModel: prev });
    assert.strictEqual(keep.model.gate.passed, false);
    assert.strictEqual(keep.model.adopted, true, "有意に悪くないのに、採用をやめた: " + JSON.stringify(keep.model.gate));
    assert.ok(/使い続けます/.test(keep.model.reasonJa), keep.model.reasonJa);
    assert.strictEqual(keep.model.history.length, 1, "状態が変わっていないのに、履歴が増えた");
    // 途中で世界が変わる: 最初の区切り(学習にしか使わない)は実際が1.6倍・あとは土台どおり → 前の区切りで学んだ倍率は、あとの区切りで有意に悪い
    const rnd2 = lcg(79), pois2 = poisOf(rnd2);
    const shift = mkRecs(1000, (i) => { const tb = 2.4 + (i % 11) * 0.08; const [h, a] = split(rnd2, pois2(i < 200 ? tb * 1.6 : tb)); return { tb, h, a }; });
    const drop = gm.fitGoalsModel(shift, { nowIso: NOW_ISO, tBaseOf: tbOf, prevModel: prev });
    assert.ok(drop.model.gate.z <= -1.64, "この世界では、有意に悪いはず: " + JSON.stringify(drop.model.gate));
    assert.strictEqual(drop.model.adopted, false);
    assert.strictEqual(drop.model.history.length, 2); assert.strictEqual(drop.model.history[1].adopted, false);
    // 採用していなかった場合は、同じ材料でも「届かない」で終わる(やめた記録は増えない)
    assert.strictEqual(gm.fitGoalsModel(shift, { nowIso: NOW_ISO, tBaseOf: tbOf }).model.history.length, 0);
  });
  await t("A8 学習できない夜: 記録が足りなければ、前の晩までのモデルをそのまま使う(無ければ採用なし)。設定で止めた夜は予想にも使わない", async () => {
    const few = W.recs.slice(0, 250);
    const none = gm.fitGoalsModel(few, { nowIso: NOW_ISO, tBaseOf });
    assert.strictEqual(none.model.adopted, false); assert.ok(/学習に必要な300件に達していません/.test(none.model.reasonJa), none.model.reasonJa);
    assert.strictEqual(none.oof.size, 0);
    const kept = gm.fitGoalsModel(few, { nowIso: NOW_ISO, tBaseOf, prevModel: FIT.model });
    assert.strictEqual(kept.model.adopted, true); assert.deepStrictEqual(kept.model.coef, FIT.model.coef);
    assert.strictEqual(kept.model.fittedAt, FIT.model.fittedAt, "前の晩のモデルの学習の時刻を書き換えた");
    assert.strictEqual(kept.model.checkedAt, NOW_ISO); assert.ok(/300件/.test(kept.model.keptReasonJa));
    // 検証に使える件数が足りない(区切りの学習側が 200件に届かない)
    const mid = gm.fitGoalsModel(W.recs.slice(0, 420), { nowIso: NOW_ISO, tBaseOf });
    assert.strictEqual(mid.model.adopted, false); assert.ok(/判定に必要な200件に達していません/.test(mid.model.reasonJa), mid.model.reasonJa);
    // 版の違う保存データは、前の晩のモデルとして扱わない
    assert.strictEqual(gm.fitGoalsModel(few, { nowIso: NOW_ISO, tBaseOf, prevModel: { ...FIT.model, version: 0 } }).model.adopted, false);
    // 古すぎる記録(400日より前)は使わない
    assert.strictEqual(gm.fitGoalsModel(W.recs, { nowIso: "2028-06-01T00:00:00.000Z", tBaseOf }).model.records, 0);
    await withEnv("GOALS_MODEL", "off", async () => {
      const off = gm.fitGoalsModel(W.recs, { nowIso: NOW_ISO, tBaseOf, prevModel: FIT.model });
      assert.strictEqual(off.model.adopted, false); assert.ok(/GOALS_MODEL=off/.test(off.model.reasonJa));
      assert.strictEqual(gm.expectedTotal(FIT.model, { tBase: 2.5, leagueId: 39 }), null, "止めてあるのに、予想に使った");
    });
    assert.ok(gm.expectedTotal(FIT.model, { tBase: 2.5, leagueId: 39 }), "設定を戻したら使えるはず");
  });
  await t("A9 土台の総得点: 呼び出し側が渡す値(いまの ρ で解き直した整合版)を使う。渡さなければ、記録の整合版 → 素の期待得点の和", async () => {
    const r0 = W.recs[1];
    assert.strictEqual(gm.inputsOf(r0, 2.75).tBase, 2.75);
    assert.strictEqual(gm.inputsOf(r0, null), null, "渡した値が数でなければ、その記録は使わない");
    assert.strictEqual(gm.inputsOf(r0, 0.1), null); assert.strictEqual(gm.inputsOf(r0, 12), null);
    assert.strictEqual(gm.inputsOf(r0).tBase, r0.content.fin.lh + r0.content.fin.la);
    assert.strictEqual(gm.inputsOf({ ...r0, content: null }).tBase, r0.homeLambda + r0.awayLambda);
    assert.strictEqual(gm.inputsOf({ tBase: 2.9 }).tBase, 2.9);
    assert.strictEqual(gm.inputsOf(null), null); assert.strictEqual(gm.inputsOf({}), null);
    // 和の特徴量は、材料が取れていたものだけ(取れていなければ 0)
    const inp = gm.inputsOf({ tBase: 2.6, features: { ratingLambdaSum: 0.4, attackSum: 0.3, concededSum: -0.2, xgSum: 0.9 }, supplied: { ratingLambdaDiff: true, goalRateDiff: true, xgDiff: false }, leagueId: "78" });
    assert.deepStrictEqual(inp.feats, [0.4, 0.3, -0.2, 0]); assert.strictEqual(inp.leagueId, 78); near(inp.logT, 0, 1e-12);
    assert.deepStrictEqual(gm.inputsOf({ tBase: 2.6, features: { attackSum: 0.3 } }).feats, [0, 0.3, 0, 0], "supplied の無い記録は、値があるものを使う");
    // tBaseOf が null を返した記録は数えない
    const half = gm.usableRecords(W.recs, { tBaseOf: (r) => (r.fixtureId % 2 ? tBaseOf(r) : null) });
    assert.ok(half.length > 600 && half.length < 800 && half.every((d) => d.id % 2 === 1));
    assert.ok(half.every((d, i) => i === 0 || d.t >= half[i - 1].t), "時刻の順に並んでいない");
    // 実際のスコアが無い・整数でない・負の記録は使わない
    const bad = [{ ...r0, actualScore: null }, { ...r0, actualScore: { home: 1.5, away: 1 } }, { ...r0, actualScore: { home: -1, away: 1 } }, { ...r0, actualScore: { home: 21, away: 0 } }, { ...r0, kickoff: "x", resolvedAt: null }];
    assert.strictEqual(gm.usableRecords(bad, { tBaseOf }).length, 0);
  });
  await t("A10 予想での使い方: 倍率・リーグごとの倍率・範囲(1.2〜5.0)・使えない形のモデルは null", async () => {
    const mL = { version: 1, adopted: true, chosen: "L", coef: [Math.log(1.25)], league: { 39: 1.2 } };
    const e = gm.expectedTotal(mL, { tBase: 2.4, leagueId: 39 });
    near(e.t, 3.0, 1e-4); assert.strictEqual(e.mult, 1.25); assert.strictEqual(e.leagueMult, null, "リーグごとの倍率の無い候補なのに掛けた"); assert.strictEqual(e.chosen, "L");
    const mG = { ...mL, chosen: "L+g" };
    near(gm.expectedTotal(mG, { tBase: 2.4, leagueId: 39 }).t, 3.6, 1e-4);
    assert.strictEqual(gm.expectedTotal(mG, { tBase: 2.4, leagueId: 140 }).leagueMult, null); near(gm.expectedTotal(mG, { tBase: 2.4, leagueId: 140 }).t, 3.0, 1e-4);
    near(gm.expectedTotal(mG, { tBase: 2.4 }).t, 3.0, 1e-4);
    assert.strictEqual(gm.expectedTotal(mL, { tBase: 9.5 }).t, 5.0); assert.strictEqual(gm.expectedTotal(mL, { tBase: 0.5 }).t, 1.2);
    const mS = { version: 1, adopted: true, chosen: "S", coef: [0.2, -0.5], league: null };
    near(gm.expectedTotal(mS, { tBase: 2.6 }).t, 2.6 * Math.exp(0.2), 1e-4);
    near(gm.expectedTotal(mS, { tBase: 3.2 }).t, 3.2 * Math.exp(0.2 - 0.5 * Math.log(3.2 / 2.6)), 1e-4);
    const mF = { version: 1, adopted: true, chosen: "F", coef: [0, 0, 0, 0.5, 0, 0], league: null };
    near(gm.expectedTotal(mF, { tBase: 2.6, features: { attackSum: 0.4 }, supplied: { goalRateDiff: true } }).t, 2.6 * Math.exp(0.2), 1e-4);
    near(gm.expectedTotal(mF, { tBase: 2.6, features: { attackSum: 0.4 }, supplied: { goalRateDiff: false } }).t, 2.6, 1e-4, "材料が取れていない特徴量を使った");
    for (const bad of [null, {}, { ...mL, adopted: false }, { ...mL, version: 2 }, { ...mL, coef: [0.1, 0.2] }, { ...mL, coef: [NaN] }, { ...mL, chosen: "X" }, { ...mF, coef: [0, 0, 0] }]) {
      assert.strictEqual(gm.expectedTotal(bad, { tBase: 2.4 }), null, JSON.stringify(bad));
    }
    assert.strictEqual(gm.expectedTotal(mL, {}), null); assert.strictEqual(gm.expectedTotal(mL, { tBase: NaN }), null);
  });
  await t("A11 候補の選び方: いちばん良い候補より有意に悪くない候補のうち、いちばん単純なもの(水準だけのずれなら「水準だけ」・リーグの差が大きければ「リーグごと」・傾きがあれば「傾き」)", async () => {
    const order = gm.CANDIDATES.map((c) => c.id);
    const run = (seed0, f) => { const rnd = lcg(seed0), pois = poisOf(rnd); return gm.fitGoalsModel(mkRecs(1500, (i) => { const x = f(i, rnd); const [h, a] = split(rnd, pois(x.T)); return { tb: x.tb, h, a, lg: x.lg }; }), { nowIso: NOW_ISO, tBaseOf: tbOf }).model; };
    const level = run(5, (i) => { const tb = 2.3 + (i % 9) * 0.05; return { tb, T: tb * 1.3, lg: [39, 140, 78][i % 3] }; });
    assert.strictEqual(level.adopted, true); assert.strictEqual(level.chosen, "L", JSON.stringify(level.cv.candidates));
    near(level.coef[0], Math.log(1.3), 0.03);
    const leagueW = run(6, (i) => { const tb = 2.5; const lg = [39, 140, 78][i % 3]; return { tb, T: tb * { 39: 0.8, 140: 1.15, 78: 1.55 }[lg], lg }; });
    assert.ok(/\+g$/.test(leagueW.chosen), "リーグの差が大きいのに、リーグごとの倍率が選ばれない: " + JSON.stringify(leagueW.cv.candidates));
    assert.ok(leagueW.league[78] > leagueW.league[39] + 0.3, JSON.stringify(leagueW.league));
    const slope = run(7, (i) => { const tb = 1.9 + (i % 15) * 0.1; return { tb, T: 2.9 * Math.pow(tb / 2.6, 0.2), lg: 39 }; });
    assert.ok(/^S/.test(slope.chosen), JSON.stringify(slope.cv.candidates)); assert.ok(slope.coef[1] < -0.4, "傾きが学べていない: " + slope.coef);
    for (const m of [level, leagueW, slope, FIT.model]) assert.ok(order.indexOf(m.cv.chosen) <= order.indexOf(m.cv.best), "いちばん良い候補より複雑な候補を選んだ");
    // いちばん良い候補が、たまたま複雑な候補になった世界でも、有意な差が無ければ単純なほうを選ぶ
    //   (「水準だけがずれている」世界を、決まった種で順に作り、best と chosen が違う場面で確かめる)
    let found = null, tried = 0;
    for (let seed = 11; seed < 80 && !found; seed++) {
      tried++;
      const m = run(seed, (i) => { const tb = 2.3 + (i % 9) * 0.05; return { tb, T: tb * 1.3, lg: [39, 140, 78][i % 3] }; });
      if (m.cv.best !== m.cv.chosen) found = m;
    }
    assert.ok(found, "best と chosen が違う世界が見つからない(テストの材料を見直す)");
    assert.ok(order.indexOf(found.cv.chosen) < order.indexOf(found.cv.best), JSON.stringify([found.cv.best, found.cv.chosen]));
    assert.strictEqual(found.chosen, found.cv.chosen); assert.strictEqual(found.coef.length, 1 + (/^[SF]/.test(found.chosen) ? 1 : 0) + (/^F/.test(found.chosen) ? gm.SUM_FEATURES.length : 0), "保存する係数は、選んだ候補のもの");
    assert.strictEqual(found.league === null, !/\+g$/.test(found.chosen), "保存するリーグごとの倍率は、選んだ候補のもの(選んだ候補に無ければ null)");
    // 保存したモデルは、選んだ候補を全部の記録で学習したもの(手で学習し直して突き合わせる)
    for (const [seedX, mX] of [[5, level], [7, slope]]) {
      const rndX = lcg(seedX), poisX = poisOf(rndX);
      const fX = seedX === 5 ? (i) => { const tb = 2.3 + (i % 9) * 0.05; return { tb, T: tb * 1.3, lg: [39, 140, 78][i % 3] }; } : (i) => { const tb = 1.9 + (i % 15) * 0.1; return { tb, T: 2.9 * Math.pow(tb / 2.6, 0.2), lg: 39 }; };
      const recsX = mkRecs(1500, (i) => { const x = fX(i, rndX); const [h, a] = split(rndX, poisX(x.T)); return { tb: x.tb, h, a, lg: x.lg }; });
      const dataX = gm.usableRecords(recsX, { tBaseOf: tbOf });
      const candX = gm.CANDIDATES.find((c) => c.id === mX.chosen);
      const refX = gm.fitCandidate(dataX, candX, gm.optionsOf());
      assert.deepStrictEqual(mX.coef, refX.beta.map((b) => Math.round(b * 1e6) / 1e6), "保存した係数が、選んだ候補を全部の記録で学習したものと違う(" + mX.chosen + ")");
    }
  });
  await t("A12 途中で止められる計算: 切れ目があり、止めずに走らせた結果と同じ。まとめの形", async () => {
    const g = countYields(gm.fitGoalsModelGen(W.recs, { nowIso: NOW_ISO, tBaseOf }));
    assert.ok(g.n >= 4 * 6 + 6 + 1, "切れ目が少ない: " + g.n);
    assert.deepStrictEqual(g.value.model, FIT.model); assert.deepStrictEqual([...g.value.oof], [...FIT.oof]);
    assert.strictEqual(countYields(gm.fitGoalsModelGen([], { nowIso: NOW_ISO })).n, 0);
    const s = gm.summarizeModel(FIT.model);
    assert.strictEqual(s.available, true); assert.strictEqual(s.adopted, true); assert.strictEqual(s.chosen, FIT.model.chosen); assert.deepStrictEqual(s.cv, FIT.model.cv);
    const none = gm.summarizeModel(null);
    assert.strictEqual(none.available, false); assert.strictEqual(none.adopted, false); assert.ok(/learn:goals:model/.test(none.reasonJa));
    assert.strictEqual(gm.MODEL_KEY, "learn:goals:model");
  });

  // ======================================================================
  console.log("\n[B] 試合内容(learning/matchContent.js)");
  const B_INPUTS = [];
  for (let i = 0; i < 60; i++) { const r = W.recs[i * 7]; B_INPUTS.push({ homeLambda: r.homeLambda, awayLambda: r.awayLambda, finalProbs: r.finalProbs, rho: [0.07, 0, -0.05, 0.0319][i % 4] }); }
  B_INPUTS.push({ homeLambda: 2.9, awayLambda: 0.4, finalProbs: { homeWin: 0.97, draw: 0.02, awayWin: 0.01 }, rho: 0.07 });
  B_INPUTS.push({ homeLambda: 1.2, awayLambda: 1.2, finalProbs: null, rho: 0.07 });
  B_INPUTS.push({ homeLambda: 1.4, awayLambda: 0.9, finalProbs: { homeWin: 0.5, draw: 0.26, awayWin: 0.24 }, rho: undefined });
  const sideV1 = (s) => (s ? { ouBrier: s.ouBrier, bttsBrier: s.bttsBrier, ouLogLoss: s.ouLogLoss, bttsLogLoss: s.bttsLogLoss, top1Hit: s.top1Hit, top3Hit: s.top3Hit, expErr: s.expErr } : null);
  const aggSideV1 = (s) => ({ n: s.n, ouBrierSum: s.ouBrierSum, bttsBrierSum: s.bttsBrierSum, ouLogLossSum: s.ouLogLossSum, bttsLogLossSum: s.bttsLogLossSum, top1N: s.top1N, top1Hits: s.top1Hits, top3N: s.top3N, top3Hits: s.top3Hits, expErrSum: s.expErrSum, expErrN: s.expErrN });
  const sumSideV1 = (s) => (s ? { n: s.n, ouBrier: s.ouBrier, bttsBrier: s.bttsBrier, ouLogLoss: s.ouLogLoss, bttsLogLoss: s.bttsLogLoss, top1HitPct: s.top1HitPct, top3HitPct: s.top3HitPct, expGoalsMae: s.expGoalsMae } : null);
  const LEVEL_MODEL = { version: 2, display: "level", baseDisplay: "final", marketTotals: false, calibration: MODELS[3].calibration };

  await t("B1 関門が閉じている間の試合内容(λ版・整合版・表示・較正)は、v106.1 のコードで計算した値と1ビットも変わらない(総得点のモデルやオッズを渡しても同じ)", async () => {
    assert.ok(GOLDEN && Array.isArray(GOLDEN.built) && GOLDEN.built.length === B_INPUTS.length, "突き合わせる値が埋め込まれていない");
    let n = 0;
    B_INPUTS.forEach((inp, i) => MODELS.forEach((m, k) => {
      const plain = mc.buildMatchContent({ ...inp, model: m });
      assert.strictEqual(sha(v1Of(plain)), GOLDEN.built[i][k], `入力${i}・モデル${k}: v106.1 と違う`);
      // v107 の材料(採用済みの総得点のモデル・特徴量・総得点のオッズ・予想した勝敗)を全部渡しても、表示の切り替えが決まっていなければ同じ
      const rich = mc.buildMatchContent({ ...inp, model: m, goals: FIT.model, features: { attackSum: 0.3 }, supplied: { goalRateDiff: true }, leagueId: 78, marketTotals: { pOver25: 0.61 }, predictedWinner: "home" });
      assert.strictEqual(sha(v1Of(rich)), GOLDEN.built[i][k], `入力${i}・モデル${k}: 材料を渡したら変わった`);
      if (rich) { assert.strictEqual(rich.psl, undefined, "表示を切り替えていないのに、予想スコアを差し替えた"); assert.ok(rich.disp === "lambda" || rich.disp === "final"); n++; }
    }));
    assert.ok(n >= 300);
    // 新しく足した欄: 版・格子に使った ρ・表示している分布の中身
    const c = mc.buildMatchContent({ ...B_INPUTS[0], model: MODELS[2] });
    assert.strictEqual(c.v, 2); assert.strictEqual(c.r0, 0.07); assert.strictEqual(c.disp, "final");
    assert.deepStrictEqual(c.sp, { lh: c.fin.lh, la: c.fin.la, rho: 0.07 });
    const cl = mc.buildMatchContent({ ...B_INPUTS[0], model: MODELS[1] });
    assert.deepStrictEqual(cl.sp, { lh: B_INPUTS[0].homeLambda, la: B_INPUTS[0].awayLambda, rho: 0.07 });
    assert.strictEqual(cl.lvl, undefined); assert.strictEqual(cl.mkt, undefined);
    assert.strictEqual(mc.buildMatchContent({ homeLambda: NaN, awayLambda: 1 }), null);
  });
  await t("B2 画面向けの値・採点・集計(これまでの欄)も、v106.1 のコードで計算した値と同じ", async () => {
    [0, 3, 11].forEach((i, k) => assert.strictEqual(sha(mc.describeContent(W.recs[i].content, { calibrationSamples: 123 })), GOLDEN.described[k], "describeContent " + i));
    W.recs.slice(0, 40).forEach((r, i) => {
      const s = mc.scoreContent(r, r.actualScore);
      const cut = { raw: sideV1(s.raw), fin: sideV1(s.fin), shown: sideV1(s.shown), d: s.d, yOu: s.yOu, yBt: s.yBt, shownOu: s.shownOu, shownBtts: s.shownBtts, disp: s.disp };
      assert.strictEqual(sha(cut), GOLDEN.scored[i], "scoreContent " + i);
      assert.strictEqual(s.lvl, null); assert.strictEqual(s.mkt, null);
    });
    const agg = mc.emptyContentAgg();
    for (const r of W.recs.slice(0, 600)) mc.addContentScore(agg, mc.scoreContent(r, r.actualScore));
    assert.deepStrictEqual({ n: agg.n, raw: aggSideV1(agg.raw), fin: aggSideV1(agg.fin), shown: aggSideV1(agg.shown), pairedN: agg.pairedN, dSum: agg.dSum, dSqSum: agg.dSqSum, shownOuBins: sha(agg.shownOuBins), shownBttsBins: sha(agg.shownBttsBins), dispFinal: agg.dispFinal }, GOLDEN.agg);
    const sum = mc.summarizeContentAgg(agg);
    assert.deepStrictEqual({ raw: sumSideV1(sum.raw), final: sumSideV1(sum.final), shown: sumSideV1(sum.shown), compare: sum.compare, shownCalibration: sum.shownCalibration, displayedFinalShare: sum.displayedFinalShare, n: sum.n, measurable: sum.measurable }, GOLDEN.summary);
    assert.strictEqual(sum.level, null); assert.strictEqual(sum.market, null); assert.strictEqual(sum.displayedLevelShare, 0); assert.strictEqual(sum.displayedMarketShare, 0);
  });
  await t("B3 これまでの関門(λ版/整合版)と温度の学習の結果も、v106.1 と同じ(総得点の見込みの判定をしていない夜は、前の晩の状態を引き継ぐ)", async () => {
    const fit0 = mc.fitContentModel(W.recs, { prevModel: null, nowIso: NOW_ISO });
    const fit1 = mc.fitContentModel(W.recs, { prevModel: fit0, nowIso: "2027-01-11T00:00:00.000Z" });
    const fit2 = mc.fitContentModel(W.recs.slice(0, 90), { prevModel: { display: "final" }, nowIso: "2027-01-11T00:00:00.000Z" });
    assert.deepStrictEqual(fit1Of(fit0), GOLDEN.fit0); assert.deepStrictEqual(fit1Of(fit1), GOLDEN.fit1); assert.deepStrictEqual(fit1Of(fit2), GOLDEN.fit2);
    assert.deepStrictEqual(mc.compareContentSources(W.recs), GOLDEN.compare);
    assert.strictEqual(mc.calibrationSamples(W.recs, "final", "over25").length, GOLDEN.samples);
    for (const f of [fit0, fit1, fit2]) {
      assert.strictEqual(f.version, 2); assert.strictEqual(f.baseDisplay, f.display); assert.strictEqual(f.marketTotals, false);
      assert.strictEqual(f.level.use, false); assert.strictEqual(f.level.changed, false); assert.strictEqual(f.market.use, false);
    }
    const s = mc.summarizeModel(fit0);
    assert.strictEqual(s.display, GOLDEN.fit0.display); assert.strictEqual(s.baseDisplay, GOLDEN.fit0.display); assert.strictEqual(s.marketTotals, false);
    assert.deepStrictEqual(mc.summarizeModel({ display: "final" }).baseDisplay, "final");
    assert.strictEqual(mc.summarizeModel(null).available, false);
  });
  await t("B4 勝ち・引き分け・負けの確率だけを速く出す計算は、スコアの格子から数えた値と同じ(ρ が負でも・補正が負になる極端な値でも)", async () => {
    const rnd = lcg(11); const out = { h: 0, d: 0, a: 0 };
    for (let i = 0; i < 400; i++) {
      const lh = 0.25 + rnd() * 3.4, la = 0.25 + rnd() * 3.4, rho = i % 5 === 0 ? 0 : (rnd() - 0.6) * 0.6;
      const m = mc.gridMetrics(lh, la, rho); mc.outcomeProbsFast(lh, la, rho, out);
      near(out.h, m.pHome, 1e-12); near(out.d, m.pDraw, 1e-12); near(out.a, m.pAway, 1e-12);
    }
    const m2 = mc.gridMetrics(3.5, 3.5, 0.9); mc.outcomeProbsFast(3.5, 3.5, 0.9, out); // 1 − λμρ < 0(格子では 0 に切り上げ)
    near(out.d, m2.pDraw, 1e-12); near(out.h + out.d + out.a, 1, 1e-12);
  });
  await t("B5 勝敗確率と総得点を同時に再現する (λh, λa, ρ) を解く: 作った分布から取り戻せる・総得点は指定どおり・届かないときは端で止めて印を付ける", async () => {
    const rnd = lcg(12);
    for (let i = 0; i < 150; i++) {
      const T = 1.9 + rnd() * 2.0, s = 0.3 + rnd() * 0.4, rho = -0.9 / T + rnd() * (0.9 / T + 0.12);
      const lh = T * s, la = T * (1 - s);
      const m = mc.gridMetrics(lh, la, rho);
      const sol = mc.solveShareAndRho(m.pHome, m.pAway, T);
      assert.strictEqual(sol.ok, true); assert.strictEqual(sol.exact, true, JSON.stringify({ T, s, rho, sol }));
      near(sol.homeLambda, lh, 2e-6); near(sol.awayLambda, la, 2e-6); near(sol.rho, rho, 2e-6);
      near(sol.homeLambda + sol.awayLambda, T, 1e-9, "総得点が指定と違う");
      const back = mc.gridMetrics(sol.homeLambda, sol.awayLambda, sol.rho);
      near(back.pHome, m.pHome, 1e-7); near(back.pAway, m.pAway, 1e-7); near(back.pDraw, m.pDraw, 1e-7);
    }
    // 総得点を上げると、同じ勝敗確率を保つために ρ は下がる(引き分けを足す向き)
    const a = mc.solveShareAndRho(0.45, 0.28, 2.4), b = mc.solveShareAndRho(0.45, 0.28, 2.9), c = mc.solveShareAndRho(0.45, 0.28, 3.3);
    assert.ok(a.rho > b.rho && b.rho > c.rho && b.rho < 0, JSON.stringify([a.rho, b.rho, c.rho]));
    // 引き分けが多すぎて届かない: いちばん引き分けを増やす端(−1/T)で止まり、引き分けの不足ぶんが dGap に出る。勝ち−負けの差と総得点は合う
    const lo = mc.solveShareAndRho(0.30, 0.25, 3.6);
    assert.strictEqual(lo.ok, true); assert.strictEqual(lo.exact, false); near(lo.rho, -1 / 3.6, 2e-6); assert.ok(lo.dGap < 0, "引き分けの確率が目標に届いていないはず");
    const gl = mc.gridMetrics(lo.homeLambda, lo.awayLambda, lo.rho); near(gl.pHome - gl.pAway, 0.05, 1e-6); near(lo.homeLambda + lo.awayLambda, 3.6, 1e-9);
    // 引き分けが少なすぎて届かない: いちばん引き分けを減らす端で止まる
    const hi = mc.solveShareAndRho(0.52, 0.44, 1.6);
    assert.strictEqual(hi.exact, false); assert.ok(hi.rho > 0.9 && hi.dGap > 0, JSON.stringify(hi));
    // 総得点が大きいときの上の端は 4/T²(これより大きい ρ では、0-0 の補正 1 − λμρ が負になりうる)。端で止まった解でも、補正は負にならない
    const hi2 = mc.solveShareAndRho(0.60, 0.37, 4.2);
    assert.strictEqual(hi2.ok, true); assert.strictEqual(hi2.exact, false); near(hi2.rho, 4 / (4.2 * 4.2), 2e-6); assert.ok(hi2.dGap > 0, JSON.stringify(hi2));
    assert.ok(1 - hi2.homeLambda * hi2.awayLambda * hi2.rho >= 0 && 1 - hi2.rho >= 0, "補正が負になっている: " + JSON.stringify(hi2));
    near(hi2.homeLambda + hi2.awayLambda, 4.2, 1e-9); const gh = mc.gridMetrics(hi2.homeLambda, hi2.awayLambda, hi2.rho); near(gh.pHome - gh.pAway, 0.23, 1e-6);
    for (const bad of [[0.01, 0.5, 2.6], [0.5, 0.97, 2.6], [0.6, 0.39, 2.6], [NaN, 0.3, 2.6], [0.45, 0.28, 0.2], [0.45, 0.28, 9], [0.45, 0.28, NaN]]) {
      assert.strictEqual(mc.solveShareAndRho(...bad).ok, false, JSON.stringify(bad));
    }
  });
  await t("B6 総得点の見込みを合わせた分布(level): 勝敗確率と総得点の両方を再現し、表示・予想スコア・分布の中身がそろう。温度の較正は掛けない", async () => {
    let checked = 0;
    for (let i = 0; i < 60; i++) {
      const r = W.recs[i * 11];
      const c = mc.buildMatchContent({ homeLambda: r.homeLambda, awayLambda: r.awayLambda, finalProbs: r.finalProbs, rho: 0.07, model: LEVEL_MODEL, goals: FIT.model, features: r.features, supplied: r.supplied, leagueId: r.leagueId, predictedWinner: r.predictedWinner });
      assert.strictEqual(c.disp, "level"); assert.ok(c.lvl && c.lvl.ok === true);
      const et = gm.expectedTotal(FIT.model, { tBase: c.fin.lh + c.fin.la, features: r.features, supplied: r.supplied, leagueId: r.leagueId });
      assert.strictEqual(c.lvl.t, et.t); assert.strictEqual(c.lvl.by, FIT.model.chosen); assert.strictEqual(c.lvl.mult, et.mult);
      assert.deepStrictEqual(c.sp, { lh: c.lvl.lh, la: c.lvl.la, rho: c.lvl.rho });
      near(c.lvl.lh + c.lvl.la, c.lvl.t, 2e-6, "総得点");
      const g = mc.gridMetrics(c.sp.lh, c.sp.la, c.sp.rho);
      const tot = r.finalProbs.homeWin + r.finalProbs.draw + r.finalProbs.awayWin;
      if (c.lvl.exact) { near(g.pHome, r.finalProbs.homeWin / tot, 1e-5, "ホーム勝ちの確率"); near(g.pAway, r.finalProbs.awayWin / tot, 1e-5, "アウェイ勝ちの確率"); checked++; }
      near(g.pHome - g.pAway, (r.finalProbs.homeWin - r.finalProbs.awayWin) / tot, 1e-5);
      // 表示は、その分布そのもの(温度の較正は掛けない。モデルに採用済みの温度があっても)
      assert.strictEqual(c.cal, null);
      assert.strictEqual(c.shown.ou25, Math.round(g.over25 * 1000) / 1000); assert.strictEqual(c.shown.btts, Math.round(g.btts * 1000) / 1000);
      assert.strictEqual(c.shown.exp, Math.round(g.expTotal * 1000) / 1000);
      assert.deepStrictEqual(c.shown.top, g.top.slice(0, 3).map((x) => ({ s: x.scoreline, p: Math.round(x.p * 1000) / 1000 })));
      near(c.shown.ou25, gm.over25OfTotal(c.lvl.t), 1.5e-3, "3点以上の確率は、総得点の見込みで決まる");
      // 予想スコアは、表示している分布の中で、予想した勝敗と合うスコアの最頻値
      assert.strictEqual(c.psl, pm.mostLikelyScoreline(c.sp.lh, c.sp.la, 6, c.sp.rho, r.predictedWinner));
      const [ph, pa] = c.psl.split("-").map(Number);
      assert.strictEqual(ph > pa ? "home" : ph < pa ? "away" : "draw", r.predictedWinner, "予想スコアが、予想した勝敗と合わない");
      // 整合版・λ版の欄は、切り替えたあとも同じ値で残る(比べ続けるため)
      const base = mc.buildMatchContent({ homeLambda: r.homeLambda, awayLambda: r.awayLambda, finalProbs: r.finalProbs, rho: 0.07, model: MODELS[2] });
      assert.deepStrictEqual(c.raw, base.raw); assert.deepStrictEqual(c.fin, base.fin);
      assert.ok(c.shown.exp > base.shown.exp, "この世界では、総得点の見込みが上がるはず");
    }
    assert.ok(checked >= 55, "ぴったり解けた件数が少ない: " + checked);
    const r = W.recs[5], args = { homeLambda: r.homeLambda, awayLambda: r.awayLambda, finalProbs: r.finalProbs, rho: 0.07, features: r.features, supplied: r.supplied, leagueId: r.leagueId };
    // 予想した勝敗が無ければ、予想スコアは入れない
    assert.strictEqual(mc.buildMatchContent({ ...args, model: LEVEL_MODEL, goals: FIT.model }).psl, undefined);
    assert.strictEqual(mc.buildMatchContent({ ...args, model: LEVEL_MODEL, goals: FIT.model, predictedWinner: "x" }).psl, undefined);
    // 総得点のモデルが無い・採用していない・解けない試合は、これまでの表示元(整合版 + 温度)に戻る
    const golden = mc.buildMatchContent({ ...args, model: MODELS[3] });
    for (const goals of [null, { ...FIT.model, adopted: false }, { ...FIT.model, version: 9 }]) {
      const c = mc.buildMatchContent({ ...args, model: LEVEL_MODEL, goals, predictedWinner: "home" });
      assert.strictEqual(c.disp, "final"); assert.deepStrictEqual(v1Of(c), v1Of(golden)); assert.strictEqual(c.psl, undefined); assert.strictEqual(c.lvl, undefined);
    }
    const noFin = mc.buildMatchContent({ ...args, finalProbs: { homeWin: 0.97, draw: 0.02, awayWin: 0.01 }, model: LEVEL_MODEL, goals: FIT.model, predictedWinner: "home" });
    assert.strictEqual(noFin.disp, "lambda"); assert.strictEqual(noFin.lvl, undefined); assert.strictEqual(noFin.psl, undefined);
    // これまでの表示元が λ版のモデルでは、戻り先も λ版
    const backL = mc.buildMatchContent({ ...args, model: { ...LEVEL_MODEL, baseDisplay: "lambda" }, goals: null });
    assert.strictEqual(backL.disp, "lambda"); assert.ok(backL.cal, "λ版に戻ったときは、温度を掛ける");
  });
  await t("B7 市場の総得点から逆算した分布(market): 採用していて、その試合にオッズがあるときは最優先。3点以上の確率が市場と合う。範囲の外のオッズでは作らない", async () => {
    const r = W.recs[9], args = { homeLambda: r.homeLambda, awayLambda: r.awayLambda, finalProbs: r.finalProbs, rho: 0.07, features: r.features, supplied: r.supplied, leagueId: r.leagueId, goals: FIT.model, predictedWinner: r.predictedWinner };
    const MK = { ...LEVEL_MODEL, marketTotals: true };
    const c = mc.buildMatchContent({ ...args, model: MK, marketTotals: { pOver25: 0.63 } });
    assert.strictEqual(c.disp, "market"); assert.strictEqual(c.mkt.po, 0.63); near(c.mkt.t, gm.totalFromOver25(0.63), 1e-4);
    near(c.shown.ou25, 0.63, 2e-3); assert.deepStrictEqual(c.sp, { lh: c.mkt.lh, la: c.mkt.la, rho: c.mkt.rho });
    assert.ok(c.lvl && c.lvl.ok, "水準を合わせた分布も、比べるために残す"); assert.strictEqual(c.cal, null);
    assert.strictEqual(c.psl, pm.mostLikelyScoreline(c.sp.lh, c.sp.la, 6, c.sp.rho, r.predictedWinner));
    // その試合に総得点のオッズが無ければ、水準を合わせた分布
    assert.strictEqual(mc.buildMatchContent({ ...args, model: MK }).disp, "level");
    assert.strictEqual(mc.buildMatchContent({ ...args, model: MK, marketTotals: { pOver25: null } }).disp, "level");
    for (const p of [0.01, 0.99, NaN, "0.6"]) { const x = mc.buildMatchContent({ ...args, model: MK, marketTotals: { pOver25: p } }); assert.strictEqual(x.mkt, undefined, "範囲の外のオッズで作った: " + p); assert.strictEqual(x.disp, "level"); }
    // 採用していない間は、作って残すだけ(表示には使わない)
    const kept = mc.buildMatchContent({ ...args, model: LEVEL_MODEL, marketTotals: { pOver25: 0.63 } });
    assert.strictEqual(kept.disp, "level"); assert.ok(kept.mkt && kept.mkt.ok);
    // 総得点の見込みを合わせた分布を使っていなくても、市場は使える(それぞれ別の関門)
    const mOnly = mc.buildMatchContent({ ...args, goals: null, model: { display: "final", marketTotals: true }, marketTotals: { pOver25: 0.4 } });
    assert.strictEqual(mOnly.disp, "market"); near(mOnly.shown.ou25, 0.4, 2e-3);
  });
  await t("B8 画面向けの説明・採点: 表示している分布の中身から、実際のスコアに与えていた確率を出し直す。v106 までの記録は、その欄が無い(null)", async () => {
    const r = W.recs[9], args = { homeLambda: r.homeLambda, awayLambda: r.awayLambda, finalProbs: r.finalProbs, rho: 0.07, features: r.features, supplied: r.supplied, leagueId: r.leagueId, goals: FIT.model, predictedWinner: r.predictedWinner };
    const cLv = mc.buildMatchContent({ ...args, model: LEVEL_MODEL, marketTotals: { pOver25: 0.63 } });
    const cMk = mc.buildMatchContent({ ...args, model: { ...LEVEL_MODEL, marketTotals: true }, marketTotals: { pOver25: 0.63 } });
    const cFin = mc.buildMatchContent({ ...args, model: MODELS[2] });
    assert.strictEqual(mc.isLeveled(cLv), true); assert.strictEqual(mc.isLeveled(cMk), true); assert.strictEqual(mc.isLeveled(cFin), false);
    assert.strictEqual(mc.isLeveled(null), false); assert.strictEqual(mc.isLeveled({ ...cLv, v: 1 }), false); assert.strictEqual(mc.isLeveled({ ...cLv, sp: null }), false);
    assert.strictEqual(mc.isLeveled({ ...cLv, sp: { lh: 1, la: NaN, rho: 0 } }), false);
    const dLv = mc.describeContent(cLv), dMk = mc.describeContent(cMk), dFin = mc.describeContent(cFin);
    assert.strictEqual(dLv.source, "level"); assert.strictEqual(dLv.calibrated, true); assert.ok(/実際の得点から学んだ水準/.test(dLv.sourceJa) && /実際の得点から学習した水準/.test(dLv.calibrationNoteJa));
    assert.strictEqual(dMk.source, "market"); assert.strictEqual(dMk.calibrated, true); assert.ok(/市場の総得点のオッズ/.test(dMk.sourceJa) && /市場の総得点のオッズ/.test(dMk.calibrationNoteJa));
    assert.strictEqual(dFin.source, "final"); assert.strictEqual(dFin.calibrated, false);
    assert.strictEqual(dLv.over25Pct, Math.round(cLv.shown.ou25 * 100)); assert.strictEqual(dLv.topScorelines[0].scoreline, cLv.shown.top[0].s);
    // 採点
    const score = { home: 2, away: 1 };
    const s = mc.scoreContent({ homeLambda: r.homeLambda, awayLambda: r.awayLambda, content: cMk }, score);
    const nll = (p) => Math.round(mc.scorelineNll(p.lh, p.la, p.rho, 2, 1) * 10000) / 10000;
    assert.strictEqual(s.shown.sNll, nll(cMk.sp)); assert.strictEqual(s.mkt.sNll, nll(cMk.mkt)); assert.strictEqual(s.lvl.sNll, nll(cMk.lvl));
    assert.strictEqual(s.raw.sNll, nll({ lh: r.homeLambda, la: r.awayLambda, rho: 0.07 })); assert.strictEqual(s.fin.sNll, nll({ lh: cMk.fin.lh, la: cMk.fin.la, rho: 0.07 }));
    assert.strictEqual(s.disp, "market"); assert.strictEqual(s.shown.sNll, s.mkt.sNll);
    const gl = mc.gridMetrics(cMk.lvl.lh, cMk.lvl.la, cMk.lvl.rho);
    assert.strictEqual(s.lvl.ouBrier, Math.round(Math.pow(gl.over25 - 1, 2) * 10000) / 10000); assert.strictEqual(s.lvl.top3Hit, gl.top.slice(0, 3).some((x) => x.scoreline === "2-1"));
    assert.strictEqual(s.lvl.expErr, Math.round(Math.abs(gl.expTotal - 3) * 10000) / 10000);
    // 作れなかった分布は採点しない
    assert.strictEqual(mc.scoreContent({ homeLambda: 1, awayLambda: 1, content: { ...cMk, lvl: { ok: false }, mkt: undefined } }, score).lvl, null);
    // v106 までの記録(版 1・ρ の控えなし): 実際のスコアの対数損失は出さない(当時の ρ が分からないので、出し直さない)
    const old = { ...cFin }; delete old.r0; delete old.sp; old.v = 1;
    const so = mc.scoreContent({ homeLambda: r.homeLambda, awayLambda: r.awayLambda, content: old }, score);
    assert.strictEqual(so.raw.sNll, null); assert.strictEqual(so.fin.sNll, null); assert.strictEqual(so.shown.sNll, null);
    // 実際のスコアの対数損失: 格子(0〜8点)の外は、下限の確率で数える。数でないスコアは null
    near(mc.scorelineNll(1.5, 1.2, -0.1, 9, 0), -Math.log(mc.SCORE_P_FLOOR), 1e-12);
    near(mc.scorelineNll(1.5, 1.2, -0.1, 1, 1), -Math.log(pm.scoreGrid(1.5, 1.2, 8, -0.1)[1][1]), 1e-12);
    assert.strictEqual(mc.scorelineNll(1.5, 1.2, 0, 1.5, 1), null); assert.strictEqual(mc.scorelineNll(NaN, 1.2, 0, 1, 1), null); assert.strictEqual(mc.scorelineNll(1.5, 1.2, 0, -1, 1), null);
  });
  await t("B9 集計: 新しい分布(level・market)の成績と、表示に使った割合を数える。v106 までに保存した集計(欄が無い)と足しても壊れない", async () => {
    const build = (r, model, mt) => ({ ...r, content: mc.buildMatchContent({ homeLambda: r.homeLambda, awayLambda: r.awayLambda, finalProbs: r.finalProbs, rho: 0.07, model, goals: FIT.model, features: r.features, supplied: r.supplied, leagueId: r.leagueId, marketTotals: mt, predictedWinner: r.predictedWinner }) });
    const agg = mc.emptyContentAgg();
    const recs = W.recs.slice(300, 420).map((r, i) => build(r, i % 3 === 0 ? { ...LEVEL_MODEL, marketTotals: true } : LEVEL_MODEL, i % 2 === 0 ? { pOver25: 0.55 } : null));
    for (const r of recs) mc.addContentScore(agg, mc.scoreContent(r, r.actualScore));
    assert.strictEqual(agg.n, 120); assert.strictEqual(agg.lvl.n, 120); assert.strictEqual(agg.mkt.n, 60);
    assert.strictEqual(agg.dispMarket, 20); assert.strictEqual(agg.dispLevel, 100); assert.strictEqual(agg.dispFinal, 0);
    assert.strictEqual(agg.shown.sNllN, 120); assert.strictEqual(agg.lvl.sNllN, 120); assert.strictEqual(agg.raw.sNllN, 120);
    const sum = mc.summarizeContentAgg(agg);
    assert.strictEqual(sum.displayedLevelShare, 83); assert.strictEqual(sum.displayedMarketShare, 17); assert.strictEqual(sum.level.n, 120); assert.strictEqual(sum.market.n, 60);
    near(sum.level.scoreLogLoss, agg.lvl.sNllSum / 120, 1e-4); assert.strictEqual(sum.level.scoreLogLossN, 120);
    assert.ok(sum.level.scoreLogLoss < sum.final.scoreLogLoss, "この世界では、水準を合わせた分布のほうが、実際のスコアをよく当てるはず");
    // v106 までに保存した集計(lvl・mkt・件数の欄が無い)と足す
    const oldAgg = JSON.parse(JSON.stringify(mc.emptyContentAgg())); delete oldAgg.lvl; delete oldAgg.mkt; delete oldAgg.dispLevel; delete oldAgg.dispMarket;
    for (const k of ["raw", "fin", "shown"]) { delete oldAgg[k].sNllSum; delete oldAgg[k].sNllN; }
    oldAgg.n = 5; oldAgg.raw.n = 5; oldAgg.raw.ouBrierSum = 1.25; oldAgg.dispFinal = 5;
    const merged = mc.mergeContentAgg(oldAgg, agg);
    assert.strictEqual(merged.n, 125); assert.strictEqual(merged.raw.n, 125); near(merged.raw.ouBrierSum, agg.raw.ouBrierSum + 1.25, 1e-3);
    assert.strictEqual(merged.lvl.n, 120); assert.strictEqual(merged.dispLevel, 100); assert.strictEqual(merged.dispFinal, 5); assert.strictEqual(merged.raw.sNllN, 120);
    // 古い形の集計に、そのまま足し込む(欄を補ってから足す)
    mc.addContentScore(oldAgg, mc.scoreContent(recs[0], recs[0].actualScore));
    assert.strictEqual(oldAgg.n, 6); assert.strictEqual(oldAgg.lvl.n, 1); assert.strictEqual(oldAgg.dispMarket, 1); assert.strictEqual(oldAgg.raw.sNllN, 1);
    const sOld = mc.summarizeContentAgg({ ...mc.emptyContentAgg(), n: 3, raw: { ...mc.emptyContentAgg().raw, n: 3 } });
    assert.strictEqual(sOld.raw.scoreLogLoss, null); assert.strictEqual(sOld.raw.scoreLogLossN, 0);
  });
  await t("B10 土台の作り直し: 記録の勝敗確率を「いまの ρ」で解き直す(当時と同じ ρ なら、記録の整合版と同じ値)。リーグごとの ρ を使う", async () => {
    const r = W.recs[2];
    const b = mc.finNowOf(r, 0.07);
    assert.strictEqual(b.lh, r.content.fin.lh); assert.strictEqual(b.la, r.content.fin.la); assert.strictEqual(b.t, r.content.fin.lh + r.content.fin.la); assert.strictEqual(b.rho, 0.07);
    const tot = r.finalProbs.homeWin + r.finalProbs.draw + r.finalProbs.awayWin; near(b.pH, r.finalProbs.homeWin / tot, 1e-12);
    const b2 = mc.finNowOf(r, -0.1);
    assert.ok(b2.t > b.t + 0.2, "ρ を下げたら(引き分けが増える向き)、同じ勝敗確率に合う総得点は上がるはず: " + JSON.stringify([b.t, b2.t]));
    assert.strictEqual(mc.finNowOf(r, undefined).rho, 0);
    for (const bad of [null, {}, { ...r, finalProbs: null }, { ...r, finalProbs: { homeWin: 0.5, draw: NaN, awayWin: 0.2 } }, { ...r, homeLambda: null }, { ...r, finalProbs: { homeWin: 0.97, draw: 0.02, awayWin: 0.01 } }, { ...r, finalProbs: { homeWin: 0, draw: 0, awayWin: 0 } }]) {
      assert.strictEqual(mc.finNowOf(bad, 0.07), null, JSON.stringify(bad && bad.finalProbs));
    }
    const bases = countYields(mc.prepareBasesGen(W.recs, (lg) => (lg === 78 ? -0.1 : 0.07)));
    assert.strictEqual(bases.n, Math.floor(W.recs.length / 8), "切れ目の数(8件ごと): " + bases.n);
    const r78 = W.recs.find((x) => x.leagueId === 78), r39 = W.recs.find((x) => x.leagueId === 39);
    assert.strictEqual(bases.value.get(r78).rho, -0.1); assert.strictEqual(bases.value.get(r39).rho, 0.07);
    assert.deepStrictEqual(bases.value.get(r39), BASES.get(r39));
    // 実際のスコアの無い記録(まだ答え合わせしていない予想)には作らない
    const open = { ...r, actualScore: null };
    assert.strictEqual(breath.runSync(mc.prepareBasesGen([open, r], RHO)).size, 1);
    assert.strictEqual(breath.runSync(mc.prepareBasesGen(null, RHO)).size, 0);
    assert.strictEqual(breath.runSync(mc.prepareBasesGen([r], 0.07)).get(r).rho, 0.07, "関数でなく数を渡しても使える");
  });
  await t("B11 関門の比較: いまの作り方と、水準を合わせた分布を、実際のスコアに与えていた確率で比べる(見込みは、その記録を見ずに出した値だけ)", async () => {
    const cmp = breath.runSync(mc.compareLevelGen(W.recs, FIT.oof, BASES, "final"));
    assert.strictEqual(cmp.against, "final"); assert.strictEqual(cmp.n, FIT.oof.size); assert.strictEqual(cmp.current.n, cmp.n); assert.strictEqual(cmp.level.n, cmp.n);
    assert.ok(cmp.gain > 0.02 && cmp.z > 3, "この世界では、水準を合わせた分布が有意に良いはず: " + JSON.stringify([cmp.gain, cmp.z]));
    near(cmp.gain, cmp.current.scoreLogLoss - cmp.level.scoreLogLoss, 2e-4);
    assert.ok(cmp.level.over25HitPct > cmp.current.over25HitPct + 3 && cmp.level.top3HitPct >= cmp.current.top3HitPct, JSON.stringify([cmp.current, cmp.level]));
    assert.ok(cmp.inexact >= 0 && cmp.inexact < cmp.n * 0.05, "端で止まった解が多すぎる: " + cmp.inexact);
    assert.strictEqual(cmp.current.pickScorelineN, cmp.n);
    // 手で1件ぶんを確かめる
    const one = W.recs.find((r) => FIT.oof.has(String(r.fixtureId)));
    const single = breath.runSync(mc.compareLevelGen([one], FIT.oof, BASES, "final"));
    const base = BASES.get(one), sol = mc.solveShareAndRho(base.pH, base.pA, FIT.oof.get(String(one.fixtureId)));
    const h = one.actualScore.home, a = one.actualScore.away;
    near(single.gain, mc.scorelineNll(base.lh, base.la, base.rho, h, a) - mc.scorelineNll(sol.homeLambda, sol.awayLambda, sol.rho, h, a), 1e-4);
    // これまでの表示元が λ版のときは、λ版(素の期待得点・その予想のときの ρ)と比べる
    const cmpL = breath.runSync(mc.compareLevelGen([one], FIT.oof, BASES, "lambda"));
    assert.strictEqual(cmpL.against, "lambda");
    near(cmpL.gain, mc.scorelineNll(one.homeLambda, one.awayLambda, one.content.r0, h, a) - mc.scorelineNll(sol.homeLambda, sol.awayLambda, sol.rho, h, a), 1e-4);
    assert.deepStrictEqual(mc.currentParamsOf(one, base, "final"), { lh: base.lh, la: base.la, rho: base.rho });
    assert.deepStrictEqual(mc.currentParamsOf({ ...one, content: null }, base, "lambda"), { lh: one.homeLambda, la: one.awayLambda, rho: base.rho });
    // 「これまでの作り方の予想スコア」は、素の期待得点から出したもの(いまの本番と同じ式)
    const pw = one.predictedWinner;
    assert.strictEqual(single.current.pickScorelineHitPct, pm.mostLikelyScoreline(one.homeLambda, one.awayLambda, 6, undefined, pw) === `${h}-${a}` ? 100 : 0);
    // 見込みの無い記録・土台の無い記録は数えない。材料が無ければ 0件
    for (const args of [[W.recs, null, BASES], [W.recs, new Map(), BASES], [W.recs, FIT.oof, null], [[], FIT.oof, BASES]]) assert.strictEqual(breath.runSync(mc.compareLevelGen(...args, "final")).n, 0);
    assert.strictEqual(breath.runSync(mc.compareLevelGen(W.recs, new Map([[String(one.fixtureId), 2.9]]), BASES, "final")).n, 1);
    assert.strictEqual(countYields(mc.compareLevelGen(W.recs, FIT.oof, BASES, "final")).n, Math.floor(FIT.oof.size / 16), "切れ目の数(16件ごと)");
  });
  await t("B12 関門の決め方(水準を合わせた分布): 始めるには確かな改善が要る・続けるには有意に悪くないこと・総得点のモデルが無ければ使わない", async () => {
    const good = { n: 500, gain: 0.03, z: 3.1 }, weak = { n: 500, gain: 0.03, z: 1.2 }, tiny = { n: 500, gain: 0.001, z: 2.5 }, bad = { n: 500, gain: -0.03, z: -2.0 }, few = { n: 99, gain: 0.05, z: 4 }, edge = { n: 100, gain: 0.002, z: 1.64 };
    assert.deepStrictEqual([mc.decideLevel(false, true, good).use, mc.decideLevel(false, true, good).changed], [true, true]);
    assert.ok(/切り替え/.test(mc.decideLevel(false, true, good).reasonJa));
    assert.deepStrictEqual([mc.decideLevel(false, true, edge).use, mc.decideLevel(false, true, weak).use, mc.decideLevel(false, true, tiny).use, mc.decideLevel(false, true, few).use], [true, false, false, false]);
    assert.strictEqual(mc.decideLevel(false, true, weak).changed, false);
    assert.deepStrictEqual([mc.decideLevel(true, true, weak).use, mc.decideLevel(true, true, tiny).use, mc.decideLevel(true, true, few).use, mc.decideLevel(true, true, { n: 500, gain: -0.01, z: -1.63 }).use], [true, true, true, true]);
    assert.deepStrictEqual([mc.decideLevel(true, true, bad).use, mc.decideLevel(true, true, bad).changed], [false, true]);
    assert.deepStrictEqual([mc.decideLevel(true, true, { n: 500, gain: -0.01, z: -1.64 }).use], [false]);
    assert.deepStrictEqual([mc.decideLevel(true, false, good).use, mc.decideLevel(true, false, good).changed, mc.decideLevel(false, false, good).changed], [false, true, false]);
    assert.strictEqual(mc.decideLevel(false, true, null).use, false); assert.strictEqual(mc.decideLevel(true, true, null).use, true);
    assert.strictEqual(mc.decideLevel(false, true, { n: 500, gain: 0.03, z: null }).use, false);
    assert.strictEqual(mc.decideLevel(false, true, few, { minN: 50 }).use, true, "件数の下限は設定で変えられる");
    assert.deepStrictEqual(mc.LEVEL_OPTS, { minN: 100, minGain: 0.002, minZ: 1.64 });
  });
  await t("B13 関門(市場の総得点): v107 以降の記録で、オッズのあった試合だけを比べる。比べる相手は、その試合で市場を使わなければ出していた分布", async () => {
    const build = (r, mt, model, goals) => ({ ...r, content: mc.buildMatchContent({ homeLambda: r.homeLambda, awayLambda: r.awayLambda, finalProbs: r.finalProbs, rho: 0.07, model, goals, features: r.features, supplied: r.supplied, leagueId: r.leagueId, marketTotals: mt, predictedWinner: r.predictedWinner }) });
    // 市場のオッズ = 実際に3点以上だったかを強く知っている、という作り物(関門が通る側)と、でたらめ(通らない側)
    const sharp = W.recs.slice(0, 400).map((r) => build(r, { pOver25: (r.actualScore.home + r.actualScore.away > 2.5) ? 0.72 : 0.38 }, LEVEL_MODEL, FIT.model));
    const noisy = W.recs.slice(0, 400).map((r, i) => build(r, { pOver25: i % 2 ? 0.8 : 0.2 }, LEVEL_MODEL, FIT.model));
    const cs = mc.compareMarket(sharp), cn = mc.compareMarket(noisy);
    assert.strictEqual(cs.n, 400); assert.ok(cs.gain > 0.02 && cs.z > 3, JSON.stringify(cs)); assert.ok(cn.gain < 0 && cn.z < -1.64, JSON.stringify(cn));
    const cg = countYields(mc.compareMarketGen(sharp));
    assert.strictEqual(cg.n, Math.floor(400 / 64), "切れ目の数(64件ごと)"); assert.deepStrictEqual(cg.value, cs);
    // 手で1件: 比べる相手は水準を合わせた分布(あるとき)
    const one = sharp[3], c = one.content, h = one.actualScore.home, a = one.actualScore.away;
    near(mc.compareMarket([one]).gain, mc.scorelineNll(c.lvl.lh, c.lvl.la, c.lvl.rho, h, a) - mc.scorelineNll(c.mkt.lh, c.mkt.la, c.mkt.rho, h, a), 1e-4);
    // 水準を合わせた分布が無い試合は、整合版と比べる。整合版も無ければ λ版
    const noLvl = build(W.recs[3], { pOver25: 0.6 }, MODELS[2], null), cf = noLvl.content;
    near(mc.compareMarket([noLvl]).gain, mc.scorelineNll(cf.fin.lh, cf.fin.la, cf.r0, h, a) - mc.scorelineNll(cf.mkt.lh, cf.mkt.la, cf.mkt.rho, h, a), 1e-4);
    // 数えない記録: 市場の分布が無い・v106 までの記録・答え合わせの前
    assert.strictEqual(mc.compareMarket([build(W.recs[3], null, LEVEL_MODEL, FIT.model), { ...one, content: { ...c, v: 1 } }, { ...one, actualScore: null }, { ...one, content: { ...c, mkt: { ok: false } } }]).n, 0);
    const d1 = mc.decideMarket(false, cs), d2 = mc.decideMarket(false, cn), d3 = mc.decideMarket(true, cn), d4 = mc.decideMarket(true, { n: 500, gain: 0.0, z: 0.1 }), d5 = mc.decideMarket(false, { n: 50, gain: 0.1, z: 5 }), d6 = mc.decideMarket(true, { n: 50, gain: -0.1, z: -5 });
    assert.deepStrictEqual([d1.use, d1.changed, d2.use, d2.changed, d3.use, d3.changed, d4.use, d4.changed, d5.use, d6.use], [true, true, false, false, false, true, true, false, false, true]);
    assert.ok(/100件/.test(d5.reasonJa) && /まだ使わない/.test(d5.reasonJa) && /使い続ける/.test(d6.reasonJa));
    // 比べる相手は「今夜の表示」に合わせる: 水準を合わせた分布を使わない晩は、これまでの表示元(整合版。λ版の環境では λ版)と比べる
    const nMkt = mc.scorelineNll(c.mkt.lh, c.mkt.la, c.mkt.rho, h, a);
    near(mc.compareMarket([one], { levelUse: false }).gain, mc.scorelineNll(c.fin.lh, c.fin.la, c.r0, h, a) - nMkt, 1e-4);
    near(mc.compareMarket([one], { levelUse: false, baseDisplay: "lambda" }).gain, mc.scorelineNll(one.homeLambda, one.awayLambda, c.r0, h, a) - nMkt, 1e-4);
    near(mc.compareMarket([one], { baseDisplay: "lambda" }).gain, mc.scorelineNll(c.lvl.lh, c.lvl.la, c.lvl.rho, h, a) - nMkt, 1e-4);
    near(mc.compareMarket([noLvl], { baseDisplay: "lambda" }).gain, mc.scorelineNll(noLvl.homeLambda, noLvl.awayLambda, cf.r0, h, a) - mc.scorelineNll(cf.mkt.lh, cf.mkt.la, cf.mkt.rho, h, a), 1e-4);
    assert.deepStrictEqual(mc.compareMarket(sharp, { levelUse: true, baseDisplay: "final" }), cs, "省略したときの既定と違う");
    const vsFin = mc.compareMarket(sharp, { levelUse: false }), vsLam = mc.compareMarket(sharp, { levelUse: false, baseDisplay: "lambda" });
    assert.notDeepStrictEqual(vsFin, cs); assert.notDeepStrictEqual(vsLam, vsFin);
    // 今夜の判定(decideToday)が、その選び方で比べている(総得点のモデルが無い晩 = 水準を合わせた分布を使わない → これまでの表示元と比べる)
    const decFin = mc.decideToday(sharp, { prevModel: { version: 2, display: "final", baseDisplay: "final" }, goals: null, bases: BASES });
    assert.strictEqual(decFin.level.use, false); assert.deepStrictEqual(decFin.market.compare, vsFin);
    assert.deepStrictEqual(mc.decideToday(sharp, { prevModel: null, goals: null, bases: BASES }).market.compare, vsLam);
    const decLvl = mc.decideToday(sharp, { prevModel: { version: 2, display: "level", baseDisplay: "final" }, goals: FIT, bases: BASES });
    assert.strictEqual(decLvl.level.use, true); assert.deepStrictEqual(decLvl.market.compare, cs);
  });
  await t("B14 今夜の判定 → 今夜の予想に使うモデル → 保存するモデル: 予想に使った判定を、そのまま保存する。判定していない夜は、前の晩の状態を引き継ぐ", async () => {
    const prev = { version: 1, display: "final", calibration: MODELS[3].calibration, history: [{ at: "x", display: "final" }] };
    const dec = mc.decideToday(W.recs, { prevModel: prev, goals: FIT, bases: BASES });
    assert.strictEqual(dec.level.use, true); assert.strictEqual(dec.level.changed, true); assert.strictEqual(dec.level.compare.against, "final"); assert.strictEqual(dec.level.compare.n, FIT.oof.size);
    assert.strictEqual(dec.market.use, false); assert.strictEqual(dec.market.compare.n, 0);
    assert.deepStrictEqual(breath.runSync(mc.decideTodayGen(W.recs, { prevModel: prev, goals: FIT, bases: BASES })), dec);
    // 今夜の予想に使うモデル: 保存してあるモデル(温度・これまでの表示元)に、今夜の判定を重ねる
    const today = mc.modelForToday(prev, dec);
    assert.strictEqual(today.display, "level"); assert.strictEqual(today.baseDisplay, "final"); assert.strictEqual(today.marketTotals, false); assert.strictEqual(today.calibration, prev.calibration);
    assert.strictEqual(mc.modelForToday(prev, null), prev); assert.strictEqual(mc.modelForToday(null, null), null);
    assert.deepStrictEqual(mc.modelForToday(null, dec), { display: "level", baseDisplay: "lambda", marketTotals: false });
    assert.strictEqual(mc.modelForToday({ display: "level", baseDisplay: "final" }, { level: { use: false }, market: { use: true } }).display, "final");
    assert.strictEqual(mc.modelForToday({ display: "level", baseDisplay: "final" }, { level: { use: false }, market: { use: true } }).marketTotals, true);
    assert.deepStrictEqual([mc.baseDisplayOf(null), mc.baseDisplayOf({ display: "final" }), mc.baseDisplayOf({ display: "level" }), mc.baseDisplayOf({ display: "level", baseDisplay: "final" }), mc.baseDisplayOf({ display: "lambda" })], ["lambda", "final", "lambda", "final", "lambda"]);
    // 総得点のモデルが採用されていない夜は、使わない。使っていた場合は、やめる(総得点の見込みが出せないので)
    const off = mc.decideToday(W.recs, { prevModel: { ...prev, display: "level", baseDisplay: "final" }, goals: { model: { adopted: false }, oof: new Map() }, bases: BASES });
    assert.deepStrictEqual([off.level.use, off.level.changed, off.level.compare.n], [false, true, 0]);
    // 保存するモデル(⑥): 今夜の判定をそのまま入れる。これまでの関門(λ版/整合版)と温度は、これまでどおり学習する
    const cm = mc.fitContentModel(W.recs, { prevModel: prev, nowIso: NOW_ISO, decisions: dec });
    assert.strictEqual(cm.version, 2); assert.strictEqual(cm.display, "level"); assert.strictEqual(cm.baseDisplay, cm.decision.display);
    assert.deepStrictEqual(cm.level, { use: true, changed: true, reasonJa: dec.level.reasonJa, compare: dec.level.compare });
    assert.strictEqual(cm.marketTotals, false); assert.strictEqual(cm.market.reasonJa, dec.market.reasonJa);
    assert.deepStrictEqual(cm.calibration, mc.fitContentModel(W.recs, { prevModel: prev, nowIso: NOW_ISO }).calibration);
    assert.ok(cm.history.some((x) => x.display === "level" && x.reasonJa === dec.level.reasonJa)); assert.ok(/総得点の見込みを実際の得点に合わせたスコア分布/.test(cm.noteJa));
    // 次の晩: 保存したモデルを前の晩として読む(使い続ける → 履歴は増えない)
    const dec2 = mc.decideToday(W.recs, { prevModel: cm, goals: FIT, bases: BASES });
    assert.deepStrictEqual([dec2.level.use, dec2.level.changed], [true, false]); assert.ok(/継続/.test(dec2.level.reasonJa));
    assert.strictEqual(dec2.level.compare.against, cm.baseDisplay);
    const cm2 = mc.fitContentModel(W.recs, { prevModel: cm, nowIso: "2027-01-11T00:00:00.000Z", decisions: dec2 });
    assert.strictEqual(cm2.display, "level"); assert.strictEqual(cm2.history.filter((x) => x.display === "level").length, 1);
    // 判定していない夜(記録や重みを読めなかった): 前の晩の状態のまま(使っていたら、使い続ける)
    const carried = mc.fitContentModel(W.recs, { prevModel: cm, nowIso: "2027-01-12T00:00:00.000Z" });
    assert.strictEqual(carried.display, "level"); assert.strictEqual(carried.level.use, true); assert.strictEqual(carried.level.changed, false); assert.ok(/今夜は判定を行っていない/.test(carried.level.reasonJa));
    assert.deepStrictEqual(carried.level.compare, cm.level.compare, "前の晩の比較の数字を残す");
    const cd = mc.carriedDecisions({ display: "final", marketTotals: true });
    assert.deepStrictEqual([cd.level.use, cd.market.use, cd.level.changed, cd.market.changed, cd.carried], [false, true, false, false, true]);
    assert.deepStrictEqual([mc.carriedDecisions(null).level.use, mc.carriedDecisions(null).market.use], [false, false]);
    // 材料(総得点のモデルと土台)を渡せば、保存の場でも判定できる(同じ結果)
    const self = mc.fitContentModel(W.recs, { prevModel: prev, nowIso: NOW_ISO, goals: FIT, bases: BASES });
    assert.deepStrictEqual(self.level, cm.level); assert.strictEqual(self.display, "level");
    // 途中で止められる計算
    assert.ok(countYields(mc.fitContentModelGen(W.recs, { prevModel: prev, nowIso: NOW_ISO, decisions: dec })).n >= 3);
    assert.deepStrictEqual(countYields(mc.fitContentModelGen(W.recs, { prevModel: prev, nowIso: NOW_ISO, decisions: dec })).value, cm);
  });

  // ======================================================================
  console.log("\n[C] オッズの応答から、総得点・両チーム得点を取り出す(learning/oddsMarkets.js)");
  const bet = (id, name, pairs) => ({ id, name, values: pairs.map(([value, odd]) => ({ value, odd: String(odd) })) });
  const MW = bet(1, "Match Winner", [["Home", "2.10"], ["Draw", "3.40"], ["Away", "3.30"]]);
  const respOf = (...books) => ({ response: [{ bookmakers: books.map((bets, i) => ({ id: i + 1, name: "B" + i, bets })) }] });
  await t("C1 総得点(2.5点)・両チーム得点のオッズ: 社ごとに取り分を除いた確率の中央値。名前が合う賭け式を優先し、前半だけの賭け式などは拾わない", async () => {
    const r = respOf(
      [MW, bet(5, "Goals Over/Under", [["Over 1.5", 1.28], ["Under 1.5", 3.6], ["Over 2.5", 1.85], ["Under 2.5", 1.95], ["Over 3.5", 3.1], ["Under 3.5", 1.35]]), bet(6, "Goals Over/Under First Half", [["Over 2.5", 9.0], ["Under 2.5", 1.05]]), bet(8, "Both Teams Score", [["Yes", 1.7], ["No", 2.05]])],
      [MW, bet(5, "Goals Over/Under", [["Over 2.5", 1.9], ["Under 2.5", 1.9]])],
      [bet(6, "Goals Over/Under First Half", [["Over 2.5", 9.0], ["Under 2.5", 1.05]])],            // 前半だけ(名前が違う・番号も違う)→ 拾わない
      [bet(99, " goals over/under ", [[" over 2.5", "2.00"], ["UNDER 2.5", "1.80"]]), bet(8, "Both Teams To Score", [["yes", 1.8], ["no", 1.95]])], // 大文字小文字・空白の違いは同じ扱い
    );
    const x = om.extractTotalsOdds(r);
    assert.strictEqual(x.books, 3); assert.strictEqual(x.over25, 1.9); assert.strictEqual(x.under25, 1.9);
    const ps = [(1 / 1.85) / (1 / 1.85 + 1 / 1.95), 0.5, (1 / 2) / (1 / 2 + 1 / 1.8)].sort((a, b) => a - b);
    assert.strictEqual(x.pOver25, Math.round(ps[1] * 10000) / 10000);
    assert.strictEqual(x.bttsBooks, 2); assert.strictEqual(x.bttsYes, 1.75); assert.strictEqual(x.bttsNo, 2);
    near(x.pBtts, ((1 / 1.7) / (1 / 1.7 + 1 / 2.05) + (1 / 1.8) / (1 / 1.8 + 1 / 1.95)) / 2, 6e-5);
    // 片方だけ
    assert.deepStrictEqual(Object.keys(om.extractTotalsOdds(respOf([bet(5, "Goals Over/Under", [["Over 2.5", 1.9], ["Under 2.5", 1.9]])]))), ["over25", "under25", "books", "pOver25"]);
    assert.deepStrictEqual(Object.keys(om.extractTotalsOdds(respOf([bet(8, "Both Teams Score", [["Yes", 1.9], ["No", 1.9]])]))), ["bttsYes", "bttsNo", "bttsBooks", "pBtts"]);
    // 取れない応答は null(架空の値を作らない)
    for (const bad of [null, {}, { response: [] }, { response: [{}] }, respOf([MW]), respOf([bet(5, "Goals Over/Under", [["Over 1.5", 1.3], ["Under 1.5", 3.4]])]), respOf([bet(5, "Goals Over/Under", [["Over 2.5", 1.9]])])]) {
      assert.strictEqual(om.extractTotalsOdds(bad), null, JSON.stringify(bad).slice(0, 80));
    }
  });
  await t("C2 名前が合う賭け式が無いときだけ、番号(5・8)で探す。その場合も「2.5点の上と下の両方に、1より大きいオッズ」「取り分がふつうの範囲」でなければ使わない", async () => {
    const byId = om.extractTotalsOdds(respOf([bet(5, "Over/Under", [["Over 2.5", 2.1], ["Under 2.5", 1.75]]), bet(8, "BTTS", [["Yes", 1.6], ["No", 2.3]])]));
    assert.strictEqual(byId.over25, 2.1); assert.strictEqual(byId.bttsYes, 1.6);
    // 番号が違っても、名前が合えば使う(両チーム得点の2つの名前・総得点の名前)
    assert.strictEqual(om.extractTotalsOdds(respOf([bet(77, "Both Teams To Score", [["Yes", 1.8], ["No", 1.95]])])).bttsYes, 1.8);
    assert.strictEqual(om.extractTotalsOdds(respOf([bet(78, "Both Teams Score", [["Yes", 1.7], ["No", 2.05]])])).bttsYes, 1.7);
    assert.strictEqual(om.extractTotalsOdds(respOf([bet(79, "Goals Over/Under", [["Over 2.5", 1.8], ["Under 2.5", 2.0]])])).over25, 1.8);
    assert.strictEqual(om.extractTotalsOdds(respOf([bet(80, "Both Teams To Score - First Half", [["Yes", 3.8], ["No", 1.25]])])), null, "前半だけの賭け式を拾った");
    // 名前が合う賭け式があれば、番号が同じ別の賭け式は見ない
    const both = om.extractTotalsOdds(respOf([bet(5, "Something Else", [["Over 2.5", 3.0], ["Under 2.5", 1.4]]), bet(77, "Goals Over/Under", [["Over 2.5", 1.8], ["Under 2.5", 2.0]])]));
    assert.strictEqual(both.over25, 1.8);
    // 形の合わないもの: オッズが1以下・数でない・取り分が範囲の外(1/上 + 1/下 が 0.98〜1.30 の外)
    const junk = [[["Over 2.5", "1.00"], ["Under 2.5", "1.9"]], [["Over 2.5", "abc"], ["Under 2.5", "1.9"]], [["Over 2.5", "9.9"], ["Under 2.5", "9.9"]], [["Over 2.5", "1.2"], ["Under 2.5", "1.2"]]];
    for (const j of junk) assert.strictEqual(om.extractTotalsOdds(respOf([bet(5, "Goals Over/Under", j)])), null, JSON.stringify(j));
    // 1以下のオッズは、取り分の合計がふつうの範囲に入っていても使わない(0.95 と 20 → 合計 1.10)
    assert.strictEqual(om.extractTotalsOdds(respOf([bet(5, "Goals Over/Under", [["Over 2.5", "0.95"], ["Under 2.5", "20"]])])), null);
    assert.strictEqual(om.extractTotalsOdds(respOf([bet(8, "Both Teams Score", [["Yes", "20"], ["No", "0.95"]])])), null);
    // 2.5点以外の線(2.25・2.75・2・3)が先に並んでいても、2.5点ちょうどの線だけを使う
    const lines = om.extractTotalsOdds(respOf([bet(5, "Goals Over/Under", [["Over 2", 1.5], ["Under 2", 2.6], ["Over 2.25", 1.6], ["Under 2.25", 2.3], ["Over 2.5", 1.85], ["Under 2.5", 1.95], ["Over 2.75", 2.2], ["Under 2.75", 1.65], ["Over 25", 50], ["Under 25", 1.01]])]));
    assert.deepStrictEqual([lines.over25, lines.under25], [1.85, 1.95]);
    assert.strictEqual(om.extractTotalsOdds(respOf([bet(5, "Goals Over/Under", [["Over 2.25", 1.6], ["Under 2.25", 2.3], ["Over 2.75", 2.2], ["Under 2.75", 1.65]])])), null, "2.5点の線が無いのに拾った");
    // 境目: 0.98 と 1.30 はちょうど入る
    assert.ok(om.extractTotalsOdds(respOf([bet(5, "Goals Over/Under", [["Over 2.5", 1 / 0.49], ["Under 2.5", 1 / 0.49]])])), "0.98 が入らない");
    assert.ok(om.extractTotalsOdds(respOf([bet(5, "Goals Over/Under", [["Over 2.5", 1 / 0.65], ["Under 2.5", 1 / 0.65]])])), "1.30 が入らない");
    assert.strictEqual(om.extractTotalsOdds(respOf([bet(5, "Goals Over/Under", [["Over 2.5", 1 / 0.66], ["Under 2.5", 1 / 0.66]])])), null);
    // 形の合わない社は飛ばして、合う社だけで中央値
    const mixed = om.extractTotalsOdds(respOf([bet(5, "Goals Over/Under", junk[2])], [bet(5, "Goals Over/Under", [["Over 2.5", 1.7], ["Under 2.5", 2.15]])], [null], [{ id: 5, name: "Goals Over/Under", values: null }]));
    assert.strictEqual(mixed.books, 1); assert.strictEqual(mixed.over25, 1.7);
    assert.deepStrictEqual([om.TOTALS_BET_ID, om.BTTS_BET_ID, om.BOOK_SUM_MIN, om.BOOK_SUM_MAX], [5, 8, 0.98, 1.30]);
  });
  await t("C3 毎日の報告用の数え上げ: 何試合で取れたか・応答に入っていた賭け式の名前(番号つき・多い順)。同じ日の2回めの学習と足せる", async () => {
    const full = respOf([MW, bet(5, "Goals Over/Under", [["Over 2.5", 1.9], ["Under 2.5", 1.9]]), bet(8, "Both Teams Score", [["Yes", 1.8], ["No", 1.95]])], [MW]);
    const onlyMw = respOf([MW]);
    assert.deepStrictEqual(om.betNamesOf(full), ["1:Match Winner", "5:Goals Over/Under", "8:Both Teams Score"]);
    assert.deepStrictEqual(om.betNamesOf(null), []); assert.deepStrictEqual(om.betNamesOf(respOf([{ name: 3 }, { id: "x", name: "Odd" }])), ["?:Odd"]);
    const st = om.newStats();
    om.noteResponse(st, full, om.extractTotalsOdds(full)); om.noteResponse(st, onlyMw, om.extractTotalsOdds(onlyMw)); om.noteResponse(st, { response: [] }, null); om.noteResponse(null, full, null);
    const s = om.summarizeStats(st);
    assert.deepStrictEqual([s.responses, s.withBookmakers, s.withTotals, s.withBtts, s.betNamesSeen], [3, 2, 1, 1, 3]);
    assert.deepStrictEqual(s.betNamesTop[0], { name: "1:Match Winner", n: 2 });
    assert.ok(/3試合のうち、総得点\(2\.5点\)のオッズが取れたのは1試合・両チーム得点は1試合/.test(s.noteJa), s.noteJa);
    assert.ok(/問い合わせがありませんでした/.test(om.summarizeStats(om.newStats()).noteJa)); assert.strictEqual(om.summarizeStats(null), null);
    const m = om.mergeSummaries(s, s);
    assert.deepStrictEqual([m.responses, m.withTotals, m.withBtts, m.betNamesTop[0].n], [6, 2, 2, 4]); assert.ok(/6試合/.test(m.noteJa));
    assert.strictEqual(om.mergeSummaries(null, s), s); assert.strictEqual(om.mergeSummaries(s, null), s); assert.strictEqual(om.mergeSummaries(null, null), null);
    // 名前が多いときは上位12件まで
    const many = om.newStats(); om.noteResponse(many, respOf(Array.from({ length: 30 }, (_, i) => bet(100 + i, "Bet " + i, []))), null);
    assert.strictEqual(om.summarizeStats(many).betNamesTop.length, 12); assert.strictEqual(om.summarizeStats(many).betNamesSeen, 30);
  });

  // ======================================================================
  console.log("\n[D] オッズの無い試合用の重み(learning/noOddsWeights.js・案3)");
  // 作り物の世界: 試合の結果は「過去試合で学んだ重み」(WC)どおりに出る。いまの重み(WM)は、同じ向きだが効きが弱い(オッズのある試合向けに小さくなった重み、という想定)
  const WM = { ...pm.EXTENDED_DEFAULT_WEIGHTS, homeBase: 1.45, awayBase: 1.2, sensitivity: 0.05, goalRateSensitivity: 0.03, standingsSensitivity: 0.04, ratingSensitivity: 0.1, rho: 0.03, marketBlend: 0.9, drawBand: 0.03, version: 41 };
  const WC_VALUES = { homeBase: 1.55, awayBase: 1.25, sensitivity: 0.3, goalRateSensitivity: 0.25, standingsSensitivity: 0.4, ratingSensitivity: 0.9, rho: -0.05 };
  const WC = { ...WM, ...WC_VALUES };
  const mkNoOddsWorld = (n, seed0, truth) => {
    const rnd = lcg(seed0); const out = [];
    for (let i = 0; i < n; i++) {
      const features = { formDiff: (rnd() - 0.5) * 3, goalRateDiff: (rnd() - 0.5) * 2, standingsDiff: (rnd() - 0.5) * 2, ratingLambdaDiff: (rnd() - 0.5) * 1.4 };
      const p = ch.computePipeline(features, truth, { marketImplied: null, leagueId: 39 }).probs;
      const u = rnd(); const actualWinner = u < p.homeWin ? "home" : u < p.homeWin + p.draw ? "draw" : "away";
      const withOdds = i % 3 === 0;
      out.push({ fixtureId: 300000 + i, features, actualWinner, resolved: true, leagueId: 39, kickoff: new Date(Date.UTC(2026, 9, 1) + i * 3600e3).toISOString(),
        ...(withOdds ? { marketImplied: { homePct: 45, drawPct: 27, awayPct: 28 } } : {}) });
    }
    return out;
  };
  const NO_RECS = mkNoOddsWorld(900, 31, WC);
  const NO_N = NO_RECS.filter((r) => !r.marketImplied).length;
  const CORPUS = { source: "full", keys: Object.keys(WC_VALUES), weights: WC_VALUES };
  const evalNo = (records, a) => breath.runSync(now.evaluateGen(records, { main: WM, nowIso: NOW_ISO, ...a }));

  await t("D1 小さな部品: 学習する重みのキーだけを受け取る・いまの重みに重ねる(引き分け帯・ブレンドの比率などは、いまの重みのまま)・使える状態か・同じ重みか", async () => {
    assert.deepStrictEqual(now.pickLearnable({ homeBase: 1.2345678, rho: -0.05, marketBlend: 0.5, drawBand: 0.1, sensitivity: NaN, junk: 1, version: 9 }), { homeBase: 1.234568, rho: -0.05 });
    assert.deepStrictEqual(now.pickLearnable(null), {});
    const w = now.weightsWith(WM, { ...WC_VALUES, marketBlend: 0.1, drawBand: 0.2, version: 1 });
    assert.strictEqual(w.sensitivity, 0.3); assert.strictEqual(w.marketBlend, 0.9); assert.strictEqual(w.drawBand, 0.03); assert.strictEqual(w.version, 41);
    const ok = { v: 1, adopted: true, weights: WC_VALUES };
    assert.strictEqual(now.isUsableState(ok), true);
    for (const bad of [null, {}, { ...ok, v: 2 }, { ...ok, adopted: false }, { ...ok, weights: null }, { ...ok, weights: {} }, { ...ok, weights: { homeBase: "1" } }, { ...ok, weights: { marketBlend: 0.5 } }]) assert.strictEqual(now.isUsableState(bad), false, JSON.stringify(bad));
    assert.strictEqual(now.sameAsMain(WM, now.pickLearnable(WM)), true); assert.strictEqual(now.sameAsMain(WM, {}), true);
    assert.strictEqual(now.sameAsMain(WM, { ...now.pickLearnable(WM), rho: WM.rho + 1e-6 }), true, "保存のときの丸め(小数6桁)の差は、同じ扱い");
    assert.strictEqual(now.sameAsMain(WM, { ...now.pickLearnable(WM), rho: WM.rho + 3e-6 }), false); assert.strictEqual(now.sameAsMain(WM, WC_VALUES), false);
    assert.strictEqual(now.isNoOddsRecord({}), true); assert.strictEqual(now.isNoOddsRecord({ marketImplied: { homePct: 40, awayPct: 30 } }), false);
    assert.strictEqual(now.isNoOddsRecord({ marketImplied: { homePct: null, awayPct: 30 } }), true);
    assert.strictEqual(now.STATE_KEY, "learn:weights:noodds");
  });
  await t("D2 関門: オッズの無かった試合だけで、いまの重みと候補を同じ試合どうしで比べ、統計的に良いときだけ「次の予想から使う」", async () => {
    const s = evalNo(NO_RECS, { corpus: CORPUS, corpusPassed: true, prev: null });
    assert.strictEqual(s.v, 1); assert.strictEqual(s.adopted, true, s.reasonJa); assert.strictEqual(s.since, NOW_ISO); assert.strictEqual(s.weightsFrom, NOW_ISO); assert.strictEqual(s.weightsTonight, true);
    assert.deepStrictEqual(s.weights, now.pickLearnable(WC_VALUES));
    assert.strictEqual(s.gate.n, NO_N, "オッズのある記録を数えている"); assert.ok(s.gate.gain >= 0.002 && s.gate.z >= 1.64 && s.gate.candLogLoss < s.gate.mainLogLoss, JSON.stringify(s.gate));
    assert.strictEqual(s.gate.calibrationT, 1); assert.strictEqual(s.history.length, 1); assert.ok(/次の予想から、オッズの無い試合には過去試合で学んだ重みを使います/.test(s.reasonJa), s.reasonJa);
    // 手で確かめる(対数損失の平均と、的中)
    let sm = 0, sc = 0, hm = 0, hc = 0;
    for (const r of NO_RECS.filter((x) => !x.marketImplied)) {
      const pmn = ch.computePipeline(r.features, WM, { marketImplied: null, leagueId: 39 }), pcn = ch.computePipeline(r.features, now.weightsWith(WM, s.weights), { marketImplied: null, leagueId: 39 });
      const pick = (p) => (r.actualWinner === "home" ? p.homeWin : r.actualWinner === "away" ? p.awayWin : p.draw);
      sm += -Math.log(Math.max(0.005, pick(pmn.probs))); sc += -Math.log(Math.max(0.005, pick(pcn.probs)));
      if (pmn.predictedWinner === r.actualWinner) hm++; if (pcn.predictedWinner === r.actualWinner) hc++;
    }
    near(s.gate.mainLogLoss, sm / NO_N, 6e-5); near(s.gate.candLogLoss, sc / NO_N, 6e-5); near(s.gate.accDeltaPt, ((hc - hm) / NO_N) * 100, 0.06);
    // 件数が足りない・改善が無い・的中率が落ちる、のどれでも使わない
    const few = evalNo(NO_RECS.filter((r) => !r.marketImplied).slice(0, 99), { corpus: CORPUS, corpusPassed: true });
    assert.strictEqual(few.adopted, false); assert.ok(/判定に必要な 100試合に達していません/.test(few.reasonJa), few.reasonJa); assert.deepStrictEqual(few.history, []);
    const worse = evalNo(NO_RECS, { corpus: { source: "full", weights: { ...WC_VALUES, sensitivity: -0.3, standingsSensitivity: -0.4, ratingSensitivity: -0.9 } }, corpusPassed: true });
    assert.strictEqual(worse.adopted, false); assert.ok(worse.gate.gain < 0 && /関門/.test(worse.reasonJa));
    const strict = evalNo(NO_RECS, { corpus: CORPUS, corpusPassed: true, opts: { accTolPt: -50 } });
    assert.strictEqual(strict.adopted, false, "的中率の条件を見ていない");
    assert.strictEqual(evalNo(NO_RECS, { corpus: CORPUS, corpusPassed: true, opts: { minGain: 5 } }).adopted, false); assert.strictEqual(evalNo(NO_RECS, { corpus: CORPUS, corpusPassed: true, opts: { minZ: 99 } }).adopted, false);
    // 途中で止められる計算
    const g = countYields(now.evaluateGen(NO_RECS, { main: WM, nowIso: NOW_ISO, corpus: CORPUS, corpusPassed: true }));
    assert.ok(g.n >= Math.floor(NO_N / 64) - 1); assert.deepStrictEqual(g.value, s);
  });
  await t("D3 候補の出どころ: 今夜の学習Bが交差検証を通した重みだけを新しい候補にする。通らなかった晩・学習Bが無かった晩は、前の晩までの候補のまま", async () => {
    const first = evalNo(NO_RECS, { corpus: CORPUS, corpusPassed: true });
    for (const a of [{ corpus: { ...CORPUS, source: "last_fold" }, corpusPassed: false }, { corpus: CORPUS, corpusPassed: false }, { corpus: null, corpusPassed: false }, { corpus: { source: "full", weights: {} }, corpusPassed: true }, { corpus: { source: "full", weights: { homeBase: 99 } }, corpusPassed: true }]) {
      const none = evalNo(NO_RECS, a);
      assert.strictEqual(none.adopted, false); assert.strictEqual(none.weights, null); assert.ok(/まだ無い/.test(none.reasonJa), none.reasonJa); assert.strictEqual(none.gate, null);
      const kept = evalNo(NO_RECS, { ...a, prev: first, nowIso: "2027-01-11T00:00:00.000Z" });
      assert.strictEqual(kept.adopted, true); assert.deepStrictEqual(kept.weights, first.weights); assert.strictEqual(kept.weightsFrom, NOW_ISO, "候補を作った晩の日付が変わった"); assert.strictEqual(kept.weightsTonight, false);
      assert.strictEqual(kept.since, NOW_ISO); assert.strictEqual(kept.history.length, 1);
    }
    // 版の違う保存データは、前の晩の状態として扱わない
    assert.strictEqual(evalNo(NO_RECS, { corpus: null, prev: { ...first, v: 0 } }).adopted, false);
    // 使っていた重みが、保存先で壊れていた晩(今夜の候補も無い): いまの重みに戻し、理由を履歴にも残す
    const broken = evalNo(NO_RECS, { corpus: null, corpusPassed: false, prev: { ...first, weights: { homeBase: 99 } }, nowIso: "2027-01-11T00:00:00.000Z" });
    assert.strictEqual(broken.adopted, false); assert.strictEqual(broken.weights, null); assert.ok(/使える形ではなくなっていた/.test(broken.reasonJa), broken.reasonJa);
    assert.strictEqual(broken.history.length, 2); assert.deepStrictEqual([broken.history[1].adopted, broken.history[1].at], [false, "2027-01-11T00:00:00.000Z"]);
    assert.ok(/まだ無い/.test(evalNo(NO_RECS, { corpus: null, prev: { ...first, adopted: false, weights: { homeBase: 99 } } }).reasonJa), "使っていなかった晩は、これまでどおりの理由");
  });
  await t("D4 使い始めたあと: 有意に悪いと出るまで使い続ける。当てはめ直しの比較・これから起きた試合での比較の、どちらかで有意に悪ければ戻す", async () => {
    const first = evalNo(NO_RECS, { corpus: CORPUS, corpusPassed: true });
    // 結果が「いまの重み」どおりに出る世界(候補の利点が無い)でも、有意に悪くなければ使い続ける
    const neutral = mkNoOddsWorld(600, 41, { ...WM, ...WC_VALUES, sensitivity: 0.17, standingsSensitivity: 0.2, ratingSensitivity: 0.45, goalRateSensitivity: 0.13 });
    const keep = evalNo(neutral, { corpus: CORPUS, corpusPassed: true, prev: first, nowIso: "2027-01-11T00:00:00.000Z" });
    assert.ok(keep.gate.z > -1.64, "この世界は、有意な差が無いはず: " + JSON.stringify(keep.gate));
    if (!(keep.gate.gain >= 0.002 && keep.gate.z >= 1.64)) assert.strictEqual(evalNo(neutral, { corpus: CORPUS, corpusPassed: true }).adopted, false, "同じ材料で、新しく始めることはできないはず");
    assert.strictEqual(keep.adopted, true); assert.ok(/使い続けます/.test(keep.reasonJa)); assert.strictEqual(keep.since, NOW_ISO); assert.strictEqual(keep.history.length, 1);
    // 「少し悪い」(z がマイナスだが −1.64 より上)だけでは戻さない。そういう世界を、決まった種で順に作って確かめる
    let slightlyWorse = null;
    for (let seed = 60; seed < 140 && !slightlyWorse; seed++) {
      const w = mkNoOddsWorld(600, seed, { ...WM, ...WC_VALUES, sensitivity: 0.17, standingsSensitivity: 0.2, ratingSensitivity: 0.45, goalRateSensitivity: 0.13 });
      const st = evalNo(w, { corpus: CORPUS, corpusPassed: true, prev: first, nowIso: "2027-01-11T00:00:00.000Z" });
      if (st.gate.z < -0.2 && st.gate.z > -1.5) slightlyWorse = st;
    }
    assert.ok(slightlyWorse, "少し悪いだけの世界が見つからない(テストの材料を見直す)");
    assert.strictEqual(slightlyWorse.adopted, true, "少し悪いだけで戻した: " + JSON.stringify(slightlyWorse.gate)); assert.strictEqual(slightlyWorse.since, NOW_ISO);
    // 結果が「いまの重み」どおりで、候補が大きく外れている世界 → 当てはめ直しで有意に悪い → 戻す
    const mainWorld = mkNoOddsWorld(900, 42, WM);
    const drop = evalNo(mainWorld, { corpus: CORPUS, corpusPassed: true, prev: first, nowIso: "2027-01-11T00:00:00.000Z" });
    assert.ok(drop.gate.z <= -1.64, JSON.stringify(drop.gate)); assert.strictEqual(drop.adopted, false); assert.strictEqual(drop.since, null); assert.ok(/いまの重みに戻します/.test(drop.reasonJa));
    assert.strictEqual(drop.history.length, 2); assert.strictEqual(drop.history[1].adopted, false);
    assert.deepStrictEqual(drop.weights, first.weights, "やめても、候補の値は残す(次の晩も比べ続ける)");
    // これから起きた試合での比較: 予想のときに残した「もう一方」と比べる。候補で出した予想(used)が、いまの重みの予想(alt)より有意に悪ければ戻す
    const stamp = (r, used) => {
      const pmn = ch.computePipeline(r.features, WM, { marketImplied: null, leagueId: 39 }), pcn = ch.computePipeline(r.features, WC, { marketImplied: null, leagueId: 39 });
      return used ? { ...r, finalProbs: pcn.probs, predictedWinner: pcn.predictedWinner, noOdds: { used: true, alt: { predictedWinner: pmn.predictedWinner, probs: pmn.probs } } }
        : { ...r, finalProbs: pmn.probs, predictedWinner: pmn.predictedWinner, noOdds: { used: false, alt: { predictedWinner: pcn.predictedWinner, probs: pcn.probs } } };
    };
    const fwdBad = mainWorld.filter((r) => !r.marketImplied).slice(0, 300).map((r, i) => stamp(r, i % 2 === 0));
    const f = now.forwardStats(fwdBad);
    assert.strictEqual(f.n, 300); assert.strictEqual(f.usedN, 150); assert.ok(f.gain < 0 && f.z <= -1.64, JSON.stringify(f));
    // 候補で実際に予想を立てた試合だけの数字(used)も出る。「戻すか」の判定は、こちらで行う
    const fUsedOnly = now.forwardStats(fwdBad.filter((r) => r.noOdds.used));
    assert.deepStrictEqual(f.used, { n: 150, gain: fUsedOnly.gain, z: fUsedOnly.z }); assert.ok(f.used.z <= -1.64, JSON.stringify(f.used));
    assert.deepStrictEqual(now.forwardStats(fwdBad.filter((r) => !r.noOdds.used)).used, { n: 0, gain: null, z: null });
    // 当てはめ直しの材料は中立の世界・これから起きた試合の材料は悪い世界 → これから起きた試合の比較だけで戻す
    const mixed = [...neutral, ...fwdBad.map((r) => ({ ...r, features: null }))];
    const dropF = evalNo(mixed, { corpus: CORPUS, corpusPassed: true, prev: first });
    assert.ok(dropF.gate.z > -1.64 && dropF.forward.z <= -1.64); assert.strictEqual(dropF.adopted, false); assert.ok(/これから起きた試合での比較/.test(dropF.reasonJa), dropF.reasonJa);
    assert.ok(/予想した150試合/.test(dropF.reasonJa), "理由の文の件数は、候補で予想した試合の数: " + dropF.reasonJa);
    // 使わなかった試合(採用の前・安全弁で外したリーグ)が悪くても、候補で予想した試合が 100試合に満たなければ、それだけでは戻さない
    const used99 = fwdBad.filter((r) => r.noOdds.used).slice(0, 99), unused = fwdBad.filter((r) => !r.noOdds.used);
    const st99 = evalNo([...neutral, ...[...used99, ...unused].map((r) => ({ ...r, features: null }))], { corpus: CORPUS, corpusPassed: true, prev: first });
    assert.ok(st99.forward.n === 249 && st99.forward.z <= -1.64 && st99.forward.used.n === 99, JSON.stringify(st99.forward)); assert.strictEqual(st99.adopted, true, "使わなかった試合の成績で戻した");
    const st100 = evalNo([...neutral, ...fwdBad.filter((r) => r.noOdds.used).slice(0, 100).map((r) => ({ ...r, features: null }))], { corpus: CORPUS, corpusPassed: true, prev: first });
    assert.ok(st100.forward.used.n === 100 && st100.forward.used.z <= -1.64, JSON.stringify(st100.forward)); assert.strictEqual(st100.adopted, false);
    // 戻した次の晩: 当てはめ直しの関門が通っても、前に候補で予想した試合の成績が有意に悪いあいだは、始め直さない(行ったり来たりを防ぐ)
    const usedBad = fwdBad.filter((r) => r.noOdds.used).map((r) => ({ ...r, features: null }));
    const again = evalNo([...NO_RECS, ...usedBad], { corpus: CORPUS, corpusPassed: true, prev: dropF, nowIso: "2027-01-12T00:00:00.000Z" });
    assert.ok(again.gate.gain >= 0.002 && again.gate.z >= 1.64 && again.gate.n >= 100, "この材料は、当てはめ直しの関門を通るはず: " + JSON.stringify(again.gate));
    assert.ok(again.forward.used.n === 150 && again.forward.used.z <= -1.64); assert.strictEqual(again.adopted, false, "戻した次の晩に、また使い始めた");
    assert.ok(/関門は通っていますが/.test(again.reasonJa) && /予想した150試合/.test(again.reasonJa) && /まだ使いません/.test(again.reasonJa), again.reasonJa);
    assert.strictEqual(again.history.length, dropF.history.length, "状態が変わっていない晩は、履歴を増やさない");
    // 候補で予想した試合が 100試合に満たなければ(= 古い記録が窓から出たあとなど)、関門が通れば始める
    const later = evalNo([...NO_RECS, ...usedBad.slice(0, 99)], { corpus: CORPUS, corpusPassed: true, prev: dropF, nowIso: "2027-01-12T00:00:00.000Z" });
    assert.strictEqual(later.adopted, true); assert.strictEqual(later.since, "2027-01-12T00:00:00.000Z");
    // 関門に届かない晩の理由は、これまでどおり(成績の話は出さない)
    const nb = evalNo([...neutral, ...usedBad], { corpus: CORPUS, corpusPassed: true, prev: dropF });
    const nbPassed = nb.gate.n >= 100 && nb.gate.gain >= 0.002 && nb.gate.z >= 1.64 && nb.gate.accDeltaPt >= -0.5;
    assert.strictEqual(nb.adopted, false); assert.ok(nbPassed ? /関門は通っていますが/.test(nb.reasonJa) : (/に届かない/.test(nb.reasonJa) && !/関門は通っていますが/.test(nb.reasonJa)), nb.reasonJa);
    // これから起きた試合が 100試合に満たなければ、それだけでは戻さない
    assert.strictEqual(evalNo([...neutral, ...fwdBad.slice(0, 99).map((r) => ({ ...r, features: null }))], { corpus: CORPUS, corpusPassed: true, prev: first }).adopted, true);
    // 良い世界では、これから起きた試合での比較もプラス(向きの確かめ)。used かどうかで、どちらが「実際に出した予想」かを取り違えない
    const fwdGood = NO_RECS.filter((r) => !r.marketImplied).slice(0, 300).map((r, i) => stamp(r, i % 2 === 0));
    const fg = now.forwardStats(fwdGood);
    assert.ok(fg.gain > 0 && fg.z >= 1.64, JSON.stringify(fg)); assert.ok(fg.accCorpusPct >= fg.accMainPct);
    // 的中の数え方(手で数える): 「いまの重み」の予想 = 使った試合では「もう一方」・使わなかった試合では実際に出した予想。「過去試合で学んだ重み」の予想は、その逆
    const r1 = (v) => Math.round(v * 10) / 10;
    for (const set of [fwdGood, fwdBad, fwdGood.filter((r) => r.noOdds.used), fwdBad.filter((r) => !r.noOdds.used)]) {
      let hm = 0, hc = 0;
      for (const r of set) { const mainPick = r.noOdds.used ? r.noOdds.alt.predictedWinner : r.predictedWinner, corpPick = r.noOdds.used ? r.predictedWinner : r.noOdds.alt.predictedWinner; if (mainPick === r.actualWinner) hm++; if (corpPick === r.actualWinner) hc++; }
      const f2 = now.forwardStats(set);
      assert.deepStrictEqual([f2.accMainPct, f2.accCorpusPct], [r1((hm / set.length) * 100), r1((hc / set.length) * 100)]);
    }
    assert.ok(fwdGood.some((r) => r.noOdds.used && r.predictedWinner !== r.noOdds.alt.predictedWinner), "2つの予想が違う試合が無いと、数え方の取り違えを見つけられない");
    assert.ok(now.forwardStats(fwdGood.filter((r) => r.noOdds.used)).gain > 0 && now.forwardStats(fwdGood.filter((r) => !r.noOdds.used)).gain > 0);
    // 直前版に差し替えた記録は、朝の予想で比べる。「もう一方」の無い記録・答え合わせ前の記録は数えない
    const promoted = { ...fwdGood[0], finalProbs: { homeWin: 0.2, draw: 0.2, awayWin: 0.6 }, predictedWinner: "away", morning: { finalProbs: fwdGood[0].finalProbs, predictedWinner: fwdGood[0].predictedWinner } };
    assert.deepStrictEqual(now.forwardStats([promoted]).gain, now.forwardStats([fwdGood[0]]).gain);
    assert.strictEqual(now.forwardStats([{ ...fwdGood[0], noOdds: { used: true } }, { ...fwdGood[1], actualWinner: null }, { ...fwdGood[2], noOdds: null }, { ...fwdGood[3], finalProbs: null }]).n, 0);
  });
  await t("D7 リーグごとの安全弁: 全体の関門が通っていても、候補のほうが悪いリーグ(12試合以上・z ≤ −1.28)では使わない。全体の関門の数字は、全部のリーグを入れたまま", async () => {
    // 小さな部品(選び方): 試合数・z・改善の向き・悪い順・上限
    const L = (leagueId, n, gain, z) => ({ leagueId, league: "L" + leagueId, n, gain, z, accMainPct: 50, accCandPct: 40 });
    const pick = now.blockedLeaguesOf([L(1, 11, -0.2, -3), L(2, 12, -0.1, -1.28), L(3, 30, -0.05, -1.27), L(4, 40, 0.1, 2), L(5, 50, -0.3, -2.5), L(6, 20, -0.01, null), L(7, 15, 0, -1.5)]);
    assert.deepStrictEqual(pick.blocked.map((l) => l.leagueId), [5, 2], "悪い順(z の小さい順)に、12試合以上・z ≤ −1.28・改善がマイナスのリーグだけ"); assert.deepStrictEqual([pick.checked, pick.seen], [6, 7]);
    assert.deepStrictEqual(now.blockedLeaguesOf([L(1, 11, -0.2, -3)], { leagueMinN: 11 }).blocked.map((l) => l.leagueId), [1]);
    assert.deepStrictEqual(now.blockedLeaguesOf([L(2, 12, -0.1, -1.28)], { leagueBlockZ: 1.3 }).blocked, []);
    assert.strictEqual(now.blockedLeaguesOf(Array.from({ length: 60 }, (_, i) => L(100 + i, 20, -0.1, -2 - i / 100))).blocked.length, 40); assert.strictEqual(now.blockedLeaguesOf(Array.from({ length: 60 }, (_, i) => L(100 + i, 20, -0.1, -2 - i / 100))).blocked[0].leagueId, 159);
    assert.deepStrictEqual(now.blockedLeaguesOf(null), { blocked: [], checked: 0, seen: 0 });
    const st0 = { blockedLeagues: [{ leagueId: 98 }, { leagueId: 140 }] };
    assert.deepStrictEqual([now.isBlockedLeague(st0, 98), now.isBlockedLeague(st0, "140"), now.isBlockedLeague(st0, 39), now.isBlockedLeague(st0, null), now.isBlockedLeague(st0, undefined), now.isBlockedLeague({}, 98), now.isBlockedLeague(null, 98), now.isBlockedLeague({ blockedLeagues: [null, { leagueId: "98" }] }, 98)],
      [true, true, false, false, false, false, false, true]);
    // 作り物の世界: リーグ39 は「過去試合で学んだ重み」どおりに結果が出る / リーグ98 は「いまの重み」どおり(候補は大きく外れる)/ リーグ140 は試合が少ない / リーグの番号が無い試合
    const relabel = (recs, leagueId, name, from) => recs.map((r, i) => { const x = { ...r, fixtureId: from + i }; if (leagueId === null) delete x.leagueId; else { x.leagueId = leagueId; x.league = name; } return x; });
    const good = relabel(mkNoOddsWorld(900, 51, WC), 39, "Premier League", 400000);
    const bad = relabel(mkNoOddsWorld(150, 52, WM), 98, "J1 League", 500000);
    const small = relabel(mkNoOddsWorld(12, 53, WM), 140, "La Liga", 600000);
    const unknown = relabel(mkNoOddsWorld(30, 54, WC), null, null, 700000);
    const all = [...good, ...bad, ...small, ...unknown];
    const nNo = (recs) => recs.filter((r) => !r.marketImplied).length;
    const st = evalNo(all, { corpus: CORPUS, corpusPassed: true });
    assert.strictEqual(st.adopted, true, JSON.stringify(st.gate)); assert.strictEqual(st.gate.n, nNo(all), "全体の関門は、全部のリーグを入れた数字");
    assert.deepStrictEqual(st.blockedLeagues.map((l) => l.leagueId), [98], JSON.stringify(st.blockedLeagues));
    const b98 = st.blockedLeagues[0];
    assert.deepStrictEqual([b98.league, b98.n], ["J1 League", nNo(bad)]); assert.ok(b98.gain < 0 && b98.z <= -1.28 && Number.isFinite(b98.accMainPct) && Number.isFinite(b98.accCandPct), JSON.stringify(b98));
    assert.deepStrictEqual([st.gate.leaguesSeen, st.gate.leaguesChecked, st.gate.leaguesBlocked, st.gate.leagueMinN, st.gate.leagueBlockZ], [3, nNo(small) >= 12 ? 3 : 2, 1, 12, 1.28]);
    assert.ok(nNo(small) < 12, "この世界の小さいリーグは、12試合に満たないはず: " + nNo(small));
    assert.strictEqual(st.gate.leagues, undefined, "リーグごとの内訳の全部は、保存しない(使わないリーグだけ残す)");
    assert.ok(/1リーグ/.test(st.reasonJa) && /では使いません/.test(st.reasonJa), st.reasonJa); assert.ok(!/1リーグ/.test(st.history[0].reasonJa), "履歴の文には、毎晩変わる安全弁の内訳を入れない");
    assert.deepStrictEqual([now.isBlockedLeague(st, 98), now.isBlockedLeague(st, 39), now.isBlockedLeague(st, 140)], [true, false, false]);
    // リーグごとの数字は、そのリーグだけで比べた数字と同じ(手で1リーグ)
    const only98 = breath.runSync(now.backtestGen(bad, WM, WC, null));
    assert.deepStrictEqual([b98.n, b98.gain, b98.z], [only98.n, only98.gain, only98.z]); assert.deepStrictEqual(only98.leagues.map((l) => [l.leagueId, l.n, l.gain, l.z]), [[98, b98.n, b98.gain, b98.z]]);
    assert.deepStrictEqual(breath.runSync(now.backtestGen(unknown, WM, WC, null)).leagues, [], "リーグの番号が無い試合は、リーグごとの内訳に入れない(安全弁の対象外)");
    // 悪いリーグが無い世界: 使わないリーグは無い(理由の文に、見たリーグの数)
    const clean = evalNo(good, { corpus: CORPUS, corpusPassed: true });
    assert.deepStrictEqual(clean.blockedLeagues, []); assert.ok(/ありませんでした\(見たリーグ 1\)/.test(clean.reasonJa), clean.reasonJa);
    // 全体の関門が通らない晩: 使わないので、理由の文に安全弁の説明は足さない(内訳は残す = 開示)
    const noAdopt = evalNo(all, { corpus: CORPUS, corpusPassed: true, opts: { minGain: 5 } });
    assert.strictEqual(noAdopt.adopted, false); assert.deepStrictEqual(noAdopt.blockedLeagues.map((l) => l.leagueId), [98]); assert.ok(!/では使いません/.test(noAdopt.reasonJa));
    // 毎晩見直す: 次の晩に、そのリーグの材料が良くなっていれば、外れる(前の晩の一覧は引き継がない)
    const next = evalNo(good, { corpus: CORPUS, corpusPassed: true, prev: st, nowIso: "2027-01-11T00:00:00.000Z" });
    assert.strictEqual(next.adopted, true); assert.deepStrictEqual(next.blockedLeagues, []);
    // 候補が無い・いまの重みと同じ・設定で止めた晩は、空の一覧
    assert.deepStrictEqual(evalNo(all, { corpus: null, corpusPassed: false }).blockedLeagues, []);
    assert.deepStrictEqual(breath.runSync(now.evaluateGen(all, { main: WC, nowIso: NOW_ISO, corpus: CORPUS, corpusPassed: true, prev: st })).blockedLeagues, []);
    // まとめ(日次の報告)
    assert.deepStrictEqual(now.summarizeState(st).blockedLeagues, st.blockedLeagues); assert.deepStrictEqual(now.summarizeState({ ...st, blockedLeagues: undefined }).blockedLeagues, []);
    assert.deepStrictEqual([now.DEFAULTS.leagueMinN, now.DEFAULTS.leagueBlockZ, now.DEFAULTS.leagueKeep], [12, 1.28, 40]);
  });
  await t("D5 学習Bの重みが、その晩に王者として採用された(= いまの重みと同じ)ときは、分けて持たない。設定で止められる。まとめの形", async () => {
    const first = evalNo(NO_RECS, { corpus: CORPUS, corpusPassed: true });
    const same = breath.runSync(now.evaluateGen(NO_RECS, { main: WC, nowIso: "2027-01-11T00:00:00.000Z", corpus: CORPUS, corpusPassed: true, prev: first }));
    assert.strictEqual(same.adopted, false); assert.strictEqual(same.sameAsMain, true); assert.strictEqual(same.gate, null); assert.ok(/いまの重みと同じです/.test(same.reasonJa));
    assert.strictEqual(same.history.length, 2, "使っていた状態から変わったので、履歴に残す");
    assert.strictEqual(breath.runSync(now.evaluateGen(NO_RECS, { main: WC, nowIso: NOW_ISO, corpus: CORPUS, corpusPassed: true })).history.length, 0);
    await withEnv("NO_ODDS_WEIGHTS", "off", async () => {
      const off = evalNo(NO_RECS, { corpus: CORPUS, corpusPassed: true, prev: first });
      assert.strictEqual(off.adopted, false); assert.ok(/NO_ODDS_WEIGHTS=off/.test(off.reasonJa)); assert.strictEqual(now.optionsOf().enabled, false);
      assert.strictEqual(off.history.length, 2, "使っていた重みを設定で止めた晩は、履歴に残す"); assert.strictEqual(off.history[1].adopted, false);
      assert.strictEqual(evalNo(NO_RECS, { corpus: CORPUS, corpusPassed: true }).history.length, 0);
    });
    assert.strictEqual(now.optionsOf().enabled, true); assert.strictEqual(now.optionsOf({ enabled: false }).enabled, false);
    assert.deepStrictEqual({ ...now.DEFAULTS }, { minN: 100, minGain: 0.002, minZ: 1.64, accTolPt: 0.5, forwardMinN: 100, leagueMinN: 12, leagueBlockZ: 1.28, leagueKeep: 40 });
    const s = now.summarizeState(first);
    assert.deepStrictEqual([s.available, s.adopted, s.keys, s.weightsTonight, s.sameAsMain], [true, true, Object.keys(WC_VALUES).length, true, false]); assert.deepStrictEqual(s.gate, first.gate);
    assert.strictEqual(s.weights, undefined, "報告のまとめに、重みの値そのものは入れない(件数だけ)");
    const none = now.summarizeState(null);
    assert.deepStrictEqual([none.available, none.adopted], [false, false]); assert.ok(/learn:weights:noodds/.test(none.reasonJa));
  });
  await t("D6 いま公開している形(オッズ無しの試合用の確率の較正つき)と比べる。記録に残す「もう一方」も、公開するときと同じ形", async () => {
    const calModel = { regimes: { noOdds: { adopted: true, T: 0.7 }, odds: { adopted: true, T: 1.3 } } };
    const p = { homeWin: 0.5, draw: 0.3, awayWin: 0.2 };
    const tp = pc.temper({ home: 0.5, draw: 0.3, away: 0.2 }, 0.7);
    assert.deepStrictEqual(now.publishedMainProbs(p, calModel), { homeWin: tp.home, draw: tp.draw, awayWin: tp.away });
    assert.strictEqual(now.publishedMainProbs(p, null), p); assert.strictEqual(now.publishedMainProbs(p, { regimes: { noOdds: { adopted: false, T: 0.7 } } }), p);
    const plain = evalNo(NO_RECS, { corpus: CORPUS, corpusPassed: true }), withCal = evalNo(NO_RECS, { corpus: CORPUS, corpusPassed: true, calibrationModel: calModel });
    assert.strictEqual(withCal.gate.calibrationT, 0.7); assert.strictEqual(withCal.gate.candLogLoss, plain.gate.candLogLoss, "候補には較正を掛けない");
    assert.ok(withCal.gate.mainLogLoss < plain.gate.mainLogLoss, "この世界では、いまの重みの確率を鋭くすると良くなるはず"); assert.ok(withCal.gate.gain < plain.gate.gain);
    assert.strictEqual(withCal.gate.accMainPct, plain.gate.accMainPct, "較正は、予想した勝敗を変えない");
    // 記録に残す「もう一方」
    const f = NO_RECS[1].features;
    const raw = ch.computePipeline(f, WC, { marketImplied: null, leagueId: 39 });
    assert.deepStrictEqual(now.altEntry(f, WC, { leagueId: 39 }, null), { predictedWinner: raw.predictedWinner, probs: raw.probs });
    const mainRaw = ch.computePipeline(f, WM, { marketImplied: null, leagueId: 39 });
    const tm = pc.temper({ home: mainRaw.probs.homeWin, draw: mainRaw.probs.draw, away: mainRaw.probs.awayWin }, 0.7);
    const r4 = (x) => Math.round(x * 10000) / 10000;
    assert.deepStrictEqual(now.altEntry(f, WM, { leagueId: 39 }, calModel), { predictedWinner: mainRaw.predictedWinner, probs: { homeWin: r4(tm.home), draw: r4(tm.draw), awayWin: r4(tm.away) } });
    // 市場オッズは渡さない(オッズの無い試合用の予想なので)。2つ目の意見は、あれば同じ手順で混ぜる
    const wApifb = { ...WM, apifbBlend: 0.5 };
    const viaPipe = ch.computePipeline(f, wApifb, { marketImplied: null, apifbImplied: { homePct: 60, drawPct: 20, awayPct: 20 }, leagueId: 39 });
    assert.deepStrictEqual(now.altEntry(f, wApifb, { apifbImplied: { homePct: 60, drawPct: 20, awayPct: 20 }, leagueId: 39 }, null).probs, viaPipe.probs);
  });

  // ======================================================================
  console.log("\n[E] 毎日の学習を通しで(予想の記録・予想スコア・成長ログ・読めない夜・保存先のコマンドの数)");
  const { runDailyLearning, mergeGrowthLogs } = require(L("dailyJob.js"));
  const hbE = require(L("historicalBackfill.js"));
  const clubEloE = require(L("clubElo.js"));
  const NIGHT = new Date("2027-01-10T03:00:00.000Z");
  function makeStore107() {
    const data = new Map(); const log = [];
    const hooks = { failGet: new Set(), failGetOnce: new Set(), failSet: new Set(), failLrange: new Set() };
    const cmd = async (c) => {
      const [op, ...a] = c; log.push([op, a[0]]);
      if (op === "GET") { if (hooks.failGet.has(a[0])) throw new Error("store_down"); if (hooks.failGetOnce.delete(a[0])) throw new Error("store_blip"); return data.has(a[0]) ? data.get(a[0]) : null; }
      if (op === "MGET") return a.map((k) => (data.has(k) && typeof data.get(k) === "string" ? data.get(k) : null));
      if (op === "SET") { if (a[2] === "NX" && data.has(a[0])) return null; data.set(a[0], a[1]); return "OK"; }
      if (op === "DEL") { let n = 0; for (const k of a) if (data.delete(k)) n++; return n; }
      if (op === "INCR") { const v = (parseInt(data.get(a[0]), 10) || 0) + 1; data.set(a[0], String(v)); return v; }
      if (op === "INCRBY") { const v = (parseInt(data.get(a[0]), 10) || 0) + (parseInt(a[1], 10) || 0); data.set(a[0], String(v)); return v; }
      if (op === "HGETALL") { const h = data.get(a[0]); return h ? Object.entries(h).flat() : []; }
      if (op === "HGET") { const h = data.get(a[0]); return h && a[1] in h ? h[a[1]] : null; }
      if (op === "HLEN") { const h = data.get(a[0]); return h ? Object.keys(h).length : 0; }
      if (op === "HSET") { const h = data.get(a[0]) || {}; for (let i = 1; i + 1 < a.length; i += 2) h[a[i]] = a[i + 1]; data.set(a[0], h); return 1; }
      if (op === "HDEL") { const h = data.get(a[0]) || {}; let n = 0; for (const f of a.slice(1)) if (f in h) { delete h[f]; n++; } data.set(a[0], h); return n; }
      if (op === "HINCRBY") { const h = data.get(a[0]) || {}; h[a[1]] = String((parseInt(h[a[1]], 10) || 0) + Number(a[2])); data.set(a[0], h); return Number(h[a[1]]); }
      if (op === "LRANGE") { if (hooks.failLrange.has(a[0])) throw new Error("store_down"); const l = data.get(a[0]) || []; let s = parseInt(a[1], 10), e = parseInt(a[2], 10); if (s < 0) s = Math.max(0, l.length + s); if (e < 0) e = l.length + e; return l.slice(s, e + 1); }
      if (op === "LLEN") return (data.get(a[0]) || []).length;
      if (op === "RPUSH") { const l = data.get(a[0]) || []; l.push(...a.slice(1)); data.set(a[0], l); return l.length; }
      if (op === "LPUSH") { const l = data.get(a[0]) || []; l.unshift(...a.slice(1)); data.set(a[0], l); return l.length; }
      if (op === "LREM") { const l = data.get(a[0]) || []; data.set(a[0], l.filter((v) => v !== a[2])); return 1; }
      if (op === "LTRIM") { const l = data.get(a[0]) || []; let s = parseInt(a[1], 10), e = parseInt(a[2], 10); if (s < 0) s = Math.max(0, l.length + s); if (e < 0) e = l.length + e; data.set(a[0], l.slice(s, e + 1)); return "OK"; }
      if (op === "EXPIRE" || op === "PEXPIRE") return 1;
      if (op === "EXISTS") return a.filter((k) => data.has(k)).length;
      if (op === "KEYS") { const re = new RegExp("^" + String(a[0]).replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$"); return [...data.keys()].filter((k) => re.test(k)); }
      if (op === "SCAN") { const mi = a.indexOf("MATCH"); const pat = mi >= 0 ? a[mi + 1] : "*"; const re = new RegExp("^" + String(pat).replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$"); return ["0", [...data.keys()].filter((k) => re.test(k))]; }
      return null;
    };
    const getJSON = async (k) => { const r = await cmd(["GET", k]).catch(() => null); return r === null || r === undefined ? null : (typeof r === "string" ? JSON.parse(r) : r); };
    const setJSON = async (k, v) => { if (hooks.failSet.has(k)) { log.push(["SET!", k]); return false; } await cmd(["SET", k, JSON.stringify(v)]); return true; };
    const read = (k) => { const v = data.get(k); return typeof v === "string" ? JSON.parse(v) : (v === undefined ? null : v); };
    const count = (op, k) => log.filter((x) => x[0] === op && x[1] === k).length;
    return { data, cmd, getJSON, setJSON, read, count, log, hooks };
  }
  const MAIN_W = { ...pm.EXTENDED_DEFAULT_WEIGHTS, homeBase: 1.25, awayBase: 1.11, sensitivity: 0.02, standingsSensitivity: 0.06, rho: 0.07, marketBlend: 0.9, drawBand: 0.03, version: 41, updatedAt: "2027-01-09T00:00:00.000Z" };
  const oddsBooks = (fid) => Array.from({ length: 3 }, (_, b) => ({ id: b + 1, name: "Book" + b, bets: [
    { id: 1, name: "Match Winner", values: [{ value: "Home", odd: String(1.9 + b * 0.05) }, { value: "Draw", odd: "3.50" }, { value: "Away", odd: String(4.0 - b * 0.1) }] },
    { id: 5, name: "Goals Over/Under", values: [{ value: "Over 2.5", odd: fid % 4 === 0 ? "1.70" : "2.05" }, { value: "Under 2.5", odd: fid % 4 === 0 ? "2.15" : "1.78" }] },
    { id: 8, name: "Both Teams Score", values: [{ value: "Yes", odd: "1.80" }, { value: "No", odd: "1.95" }] },
  ] }));
  /** 学習1晩ぶんを走らせる(材料: この世界の答え合わせ済みの記録 1,500件・重み・前の晩の試合内容モデル。試合の半分はオッズあり・半分はオッズなし) */
  async function runNight(over) {
    const o = over || {};
    const st = o.store || makeStore107();
    if (!o.store) {
      st.data.set("learn:ownpred:recent", (o.records || W.recs).map((r) => JSON.stringify(r)));
      st.data.set("learn:weights", JSON.stringify(o.weights || MAIN_W));
      if (o.contentModel !== null) st.data.set(mc.MODEL_KEY, JSON.stringify(o.contentModel || { version: 1, display: "final", fittedAt: "2027-01-09T03:00:00.000Z" }));
      await st.setJSON(clubEloE.DAILY_KEY, { date: (o.now || NIGHT).toISOString().slice(0, 10), list: [["Test Club", "ENG", 1500]] });
      await st.setJSON(clubEloE.HIST_KEY, { builtAt: (o.now || NIGHT).toISOString(), byTeamId: { 1: [[0, 1500]] } });
      for (const [k, v] of Object.entries(o.seed || {})) st.data.set(k, JSON.stringify(v));
    }
    for (const k of o.failGet || []) st.hooks.failGet.add(k);
    for (const k of o.failGetOnce || []) st.hooks.failGetOnce.add(k);
    for (const k of o.failSet || []) st.hooks.failSet.add(k);
    for (const k of o.failLrange || []) st.hooks.failLrange.add(k);
    st.log.length = 0;
    const at = o.now || NIGHT;
    const ids = new Map(); let nextId = 1000;
    const idOf = (name) => { if (!ids.has(name)) ids.set(name, nextId++); return ids.get(name); };
    const calls = [];
    const lastList = (teamId) => Array.from({ length: 10 }, (_, i) => ({
      fixture: { id: teamId * 100 + i, date: new Date(at.getTime() - (i * 4 + 3) * 86400000).toISOString(), status: { short: "FT" } },
      league: { id: 39, name: "Premier League", country: "England", season: 2026, round: "Regular Season - " + (18 - i) },
      teams: { home: { id: teamId, name: "T" + teamId }, away: { id: 9000 + i, name: "Opp" + i } }, goals: { home: (teamId + i) % 3, away: (teamId * 7 + i) % 2 },
    }));
    const api = async (ep, p) => {
      calls.push({ ep, p: { ...(p || {}) } });
      if (ep === "/fixtures" && p.team && p.last) return { response: lastList(Number(p.team)) };
      if (ep === "/fixtures" && p.team && p.next) {
        return { response: [{
          fixture: { id: 800000 + Number(p.team), date: new Date(at.getTime() + 30 * 3600000).toISOString(), status: { short: "NS" } },
          league: { id: 39, name: "Premier League", country: "England", season: 2026, round: "Regular Season - 19" },
          teams: { home: { id: Number(p.team), name: "T" + p.team }, away: { id: 4242, name: "RivalFC" } }, goals: { home: null, away: null },
        }] };
      }
      if (ep === "/standings") {
        const rowsSt = [...Array.from({ length: 400 }, (_, i) => 1000 + i), 4242].map((tid, i) => ({ rank: i + 1, team: { id: tid }, points: 34 - (i % 23), all: { played: 18, goals: { for: 20 + (i % 9), against: 15 + (i % 7) } } }));
        return { response: Number(p.league) === 39 ? [{ league: { id: 39, standings: [rowsSt] } }] : [] };
      }
      if (ep === "/odds") { const fid = Number(p.fixture); return (o.oddsFor ? o.oddsFor(fid) : fid % 2 === 0) ? { response: [{ bookmakers: oddsBooks(fid) }] } : { response: [] }; }
      return { response: [] };
    };
    let result;
    await withEnv("GOALS_MODEL", o.goalsOff ? "off" : undefined, async () => withEnv("NO_ODDS_WEIGHTS", o.noOddsOff ? "off" : undefined, async () => {
      try {
        result = await runDailyLearning({ callApiFootball: api, resolveTeamId: async (name) => idOf(name),
          upstashEnabled: true, upstashCmd: st.cmd, upstashGetJSON: st.getJSON, upstashSetJSON: st.setJSON, now: () => at });
      } finally { hbE.setActivatedLeagues([]); }
    }));
    const preds = [...st.data.keys()].filter((k) => /^learn:ownpred:\d+$/.test(k)).map((k) => st.read(k)).filter((r) => r && r.loggedAt === at.toISOString()).sort((a, b) => a.fixtureId - b.fixtureId);
    return { st, result, preds, calls, growth: st.read("learn:growthlog:latest") };
  }
  let N1 = null, N0 = null;
  await t("E0 (準備)同じ材料で2晩ぶん: v107 のまま / 総得点のモデルとオッズ無しの試合用の重みを止めた設定", async () => {
    const t0 = Date.now();
    N1 = await runNight({});
    N0 = await runNight({ goalsOff: true, noOddsOff: true });
    assert.strictEqual(N1.result.ok, true, JSON.stringify(N1.result).slice(0, 300)); assert.strictEqual(N0.result.ok, true);
    assert.ok(N1.preds.length >= 10 && N1.preds.length === N0.preds.length, "予想の数: " + N1.preds.length + " / " + N0.preds.length);
    console.log(`     (2晩ぶん ${Date.now() - t0}ms・予想 ${N1.preds.length}件・オッズあり ${N1.preds.filter((r) => r.marketImplied).length}件)`);
  });
  const winnerOfScore = (sl) => { const [h, a] = String(sl).split("-").map(Number); return h > a ? "home" : h < a ? "away" : "draw"; };
  const oldScoreline = (r) => pm.mostLikelyScoreline(r.homeLambda, r.awayLambda, 6, undefined, r.predictedWinner);
  await t("E1 最初の晩: 総得点のモデルを学習して保存し、その晩の予想から、試合内容・予想スコアが「総得点の見込みを合わせた分布」になる(材料はすべて記録に残る)", async () => {
    const g = N1.growth, gmSaved = N1.st.read(gm.MODEL_KEY), cmSaved = N1.st.read(mc.MODEL_KEY);
    assert.deepStrictEqual([g.goalsModel.fitted, g.goalsModel.saved, g.goalsModel.adopted, g.goalsModel.basesBuilt], [true, true, true, W.recs.length]);
    assert.strictEqual(gmSaved.adopted, true); assert.strictEqual(gmSaved.fittedAt, NIGHT.toISOString()); assert.strictEqual(g.goalsModel.chosen, gmSaved.chosen); assert.deepStrictEqual(g.goalsModel.cv, gmSaved.cv);
    assert.deepStrictEqual([g.goalsModel.level.use, g.goalsModel.level.changed, g.goalsModel.level.compare.against, g.goalsModel.market.use], [true, true, "final", false]);
    // 保存した試合内容モデルは、予想に使った判定と同じ
    assert.deepStrictEqual([cmSaved.version, cmSaved.display, cmSaved.baseDisplay, cmSaved.marketTotals], [2, "level", "final", false]);
    assert.strictEqual(cmSaved.level.reasonJa, g.goalsModel.level.reasonJa); assert.deepStrictEqual(cmSaved.level.compare, g.goalsModel.level.compare);
    assert.deepStrictEqual([g.matchContent.fitted, g.matchContent.saved, g.matchContent.display, g.matchContent.builtToday, g.matchContent.levelBuiltToday, g.matchContent.marketBuiltToday], [true, true, "level", N1.preds.length, N1.preds.length, 0]);
    for (const r of N1.preds) {
      const c = r.content;
      assert.strictEqual(c.v, 2); assert.strictEqual(c.disp, "level"); assert.ok(c.lvl && c.lvl.ok === true);
      const et = gm.expectedTotal(gmSaved, { tBase: c.fin.lh + c.fin.la, features: r.features, supplied: r.supplied, leagueId: r.leagueId });
      assert.strictEqual(c.lvl.t, et.t, "予想に使った総得点の見込みが、保存したモデルの値と違う");
      assert.deepStrictEqual(c.sp, { lh: c.lvl.lh, la: c.lvl.la, rho: c.lvl.rho });
      assert.strictEqual(r.predictedScoreline, c.psl); assert.strictEqual(c.psl, pm.mostLikelyScoreline(c.sp.lh, c.sp.la, 6, c.sp.rho, r.predictedWinner));
      assert.strictEqual(winnerOfScore(r.predictedScoreline), r.predictedWinner, "予想スコアが、予想した勝敗と合わない");
      assert.strictEqual(c.r0, r.weightsSnapshot.rho);
      if (r.marketImplied) {
        assert.ok(r.oddsTotals && r.oddsTotals.books === 3, "総得点のオッズが記録に無い"); assert.strictEqual(c.mkt.po, r.oddsTotals.pOver25); near(c.mkt.t, gm.totalFromOver25(r.oddsTotals.pOver25), 1e-4);
        assert.strictEqual(r.oddsTotals.pBtts, Math.round(((1 / 1.8) / (1 / 1.8 + 1 / 1.95)) * 10000) / 10000);
      } else { assert.strictEqual(r.oddsTotals, undefined); assert.strictEqual(c.mkt, undefined); }
      if (r.scorers) { assert.strictEqual(r.scorers.src, "level"); assert.strictEqual(r.scorers.lh, Math.round(c.sp.lh * 1000) / 1000); assert.strictEqual(r.scorers.la, Math.round(c.sp.la * 1000) / 1000); }
    }
    assert.ok(N1.preds.some((r) => r.oddsTotals && r.oddsTotals.pOver25 > 0.5) && N1.preds.some((r) => r.oddsTotals && r.oddsTotals.pOver25 < 0.5), "オッズの違う試合が混ざっていない");
    // オッズの応答の数え上げ = 問い合わせた回数
    const oddsCalls = N1.calls.filter((x) => x.ep === "/odds").length;
    assert.deepStrictEqual([g.oddsMarkets.responses, g.oddsMarkets.withBookmakers, g.oddsMarkets.withTotals, g.oddsMarkets.withBtts], [oddsCalls, oddsCalls / 2, oddsCalls / 2, oddsCalls / 2]);
    assert.deepStrictEqual(g.oddsMarkets.betNamesTop.map((x) => x.name), ["1:Match Winner", "5:Goals Over/Under", "8:Both Teams Score"]);
    assert.ok(!(N1.result.errors || []).some((e) => /goals_model|no_odds|content_/.test(e)), JSON.stringify(N1.result.errors));
  });
  await t("E2 勝敗の予想は1ビットも変わらない: 総得点のモデルを止めた晩と、勝敗・確率・ランク・期待得点・特徴量・重み・オッズが全件同じ。止めた晩の予想スコア・試合内容は、これまでの作り方のまま", async () => {
    assert.deepStrictEqual(N1.preds.map((r) => r.fixtureId), N0.preds.map((r) => r.fixtureId));
    const same = ["predictedWinner", "finalProbs", "rawFinalProbs", "probCalibration", "tier", "homeLambda", "awayLambda", "features", "supplied", "weightsSnapshot", "odds", "marketImplied", "marketEdgePt", "blendUsed", "factorImportance", "missingFeatures", "challenger", "official", "learnedCompetition"];
    N1.preds.forEach((a, i) => { const b = N0.preds[i]; for (const k of same) assert.deepStrictEqual(a[k], b[k], `${a.fixtureId} の ${k} が違う`); assert.deepStrictEqual(a.content.raw, b.content.raw); assert.deepStrictEqual(a.content.fin, b.content.fin); });
    for (const r of N0.preds) {
      assert.strictEqual(r.predictedScoreline, oldScoreline(r)); assert.strictEqual(r.content.disp, "final"); assert.strictEqual(r.content.psl, undefined); assert.strictEqual(r.content.lvl, undefined);
      const base = mc.buildMatchContent({ homeLambda: r.homeLambda, awayLambda: r.awayLambda, finalProbs: r.finalProbs, rho: r.weightsSnapshot.rho, model: { display: "final" } });
      assert.deepStrictEqual(v1Of(r.content), v1Of(base), "止めた晩の試合内容が、これまでの作り方と違う");
      if (r.scorers) assert.strictEqual(r.scorers.src, "final");
      assert.strictEqual(r.noOdds, undefined);
    }
    assert.ok(N1.preds.some((r, i) => r.predictedScoreline !== N0.preds[i].predictedScoreline), "予想スコアが1件も変わっていない(この世界では変わるはず)");
    assert.deepStrictEqual([N0.growth.goalsModel.fitted, N0.growth.goalsModel.adopted, N0.growth.goalsModel.level.use], [true, false, false]);
    assert.strictEqual(N0.st.read(mc.MODEL_KEY).display, "final");
    // 保存先のコマンド: 1晩に、総得点のモデルの読み1・書き1、オッズ無しの試合用の重みの状態の読み1・書き1(それ以外は増えない = 止めた晩と同じ総数)
    for (const k of [gm.MODEL_KEY, now.STATE_KEY]) { assert.strictEqual(N1.st.count("GET", k), 1, k); assert.strictEqual(N1.st.count("SET", k), 1, k); }
    assert.strictEqual(N1.st.count("SET", mc.MODEL_KEY), 1);
    assert.strictEqual(N1.st.log.length, N0.st.log.length, "総得点のモデルを使う晩と止めた晩で、保存先のコマンドの数が違う");
    assert.deepStrictEqual(N1.calls.map((x) => x.ep), N0.calls.map((x) => x.ep), "提供元への問い合わせが増えている");
  });
  await t("E3 次の晩: 保存したモデルを読んで学習し直し、使い続ける(状態が変わらなければ履歴は増えない)。答え合わせ前の予想が増えても学習の材料は変わらない", async () => {
    const n2 = await runNight({ store: N1.st, now: new Date(NIGHT.getTime() + 86400000) });
    assert.strictEqual(n2.result.ok, true);
    const g = n2.growth;
    assert.deepStrictEqual([g.goalsModel.fitted, g.goalsModel.adopted, g.goalsModel.level.use, g.goalsModel.level.changed], [true, true, true, false]);
    assert.ok(/継続/.test(g.goalsModel.level.reasonJa), g.goalsModel.level.reasonJa);
    assert.strictEqual(n2.st.read(gm.MODEL_KEY).history.length, 1); assert.strictEqual(n2.st.read(mc.MODEL_KEY).history.filter((x) => x.display === "level").length, 1);
    assert.strictEqual(g.goalsModel.records, N1.growth.goalsModel.records, "答え合わせ前の予想を、学習の材料に数えた");
    assert.ok(n2.preds.length > 0 && n2.preds.every((r) => r.content.disp === "level" && r.predictedScoreline === r.content.psl));
  });
  await t("E4 読めない・学習できない・保存できない夜: 予想は止めない。前の晩までのモデルを使い、状態は次の晩へ引き継ぐ(理由は残す)", async () => {
    const seed = { [gm.MODEL_KEY]: N1.st.read(gm.MODEL_KEY), [mc.MODEL_KEY]: N1.st.read(mc.MODEL_KEY), [pc.MODEL_KEY]: { version: 1, fittedAt: "2027-01-09T00:00:00.000Z", regimes: { odds: { regime: "odds", T: 1.2, adopted: true }, noOdds: { regime: "noOdds", T: 0.8, adopted: true } }, anyAdopted: true } };
    const seedModel = JSON.stringify(seed[gm.MODEL_KEY]);
    // (a) 総得点のモデルを読めない夜: 学習を見送る。今夜の試合内容は、これまでの作り方(整合版)。保存してあるモデル・切り替えの状態は書き換えない
    const a = await runNight({ seed, failGet: [gm.MODEL_KEY] });
    assert.deepStrictEqual([a.growth.goalsModel.fitted, a.growth.goalsModel.saved, a.growth.goalsModel.available], [false, false, false]); assert.ok(/読み出せなかった/.test(a.growth.goalsModel.reasonJa));
    assert.ok(a.preds.length > 0 && a.preds.every((r) => r.content.disp === "final" && r.content.psl === undefined && r.predictedScoreline === oldScoreline(r)));
    assert.strictEqual(JSON.stringify(a.st.read(gm.MODEL_KEY)), seedModel, "読めなかった晩に、保存してあるモデルを書き換えた"); assert.strictEqual(a.st.count("SET", gm.MODEL_KEY), 0);
    const cmA = a.st.read(mc.MODEL_KEY);
    assert.deepStrictEqual([cmA.display, cmA.level.use, cmA.level.changed], ["level", true, false]); assert.ok(/今夜は判定を行っていない/.test(cmA.level.reasonJa));
    // (b) 答え合わせの記録を読めない夜: 学習し直さない。前の晩までのモデルで、今夜も同じ表示。試合内容モデル・確率の較正モデルも保存し直さない
    const b = await runNight({ seed, failLrange: ["learn:ownpred:recent"] });
    assert.strictEqual(b.growth.goalsModel.fitted, false); assert.strictEqual(b.growth.goalsModel.adopted, true); assert.ok(/読み出せなかった/.test(b.growth.goalsModel.skippedReasonJa));
    assert.ok(b.preds.length > 0 && b.preds.every((r) => r.content.disp === "level" && r.predictedScoreline === r.content.psl));
    assert.strictEqual(b.st.count("SET", gm.MODEL_KEY), 0); assert.strictEqual(b.st.count("SET", mc.MODEL_KEY), 0); assert.strictEqual(b.st.count("SET", pc.MODEL_KEY), 0);
    assert.strictEqual(b.st.count("SET", now.STATE_KEY), 0);
    assert.deepStrictEqual([b.growth.matchContent.fitted, b.growth.matchContent.display], [false, "level"]); assert.ok(/見送りました/.test(b.growth.matchContent.skippedReasonJa));
    assert.deepStrictEqual([b.growth.probCalibration.fitted, b.growth.probCalibration.saved], [false, false]); assert.ok(/見送りました/.test(b.growth.probCalibration.skippedReasonJa));
    assert.strictEqual(b.st.read(pc.MODEL_KEY).regimes.odds.T, 1.2, "読めなかった晩に、採用済みの温度を上書きした");
    assert.deepStrictEqual([b.growth.noOddsWeights.evaluated, b.growth.noOddsWeights.saved], [false, false]); assert.ok(/判定していません/.test(b.growth.noOddsWeights.skippedReasonJa));
    assert.ok(b.preds.filter((r) => r.marketImplied).every((r) => r.probCalibration && r.probCalibration.T === 1.2), "予想には、保存してある較正を使う");
    // (c) 総得点のモデルを保存できない夜: 今夜の予想には今夜の学習の結果を使い、保存できなかったことを残す
    const c = await runNight({ seed, failSet: [gm.MODEL_KEY] });
    assert.deepStrictEqual([c.growth.goalsModel.fitted, c.growth.goalsModel.saved, c.growth.goalsModel.adopted], [true, false, true]);
    assert.ok((c.result.errors || c.growth.errors || []).includes("goals_model_save_failed"), JSON.stringify(c.result.errors));
    assert.ok(c.preds.every((r) => r.content.disp === "level"));
    // (d) 学習の途中で例外: 前の晩までのモデルで予想し、痕跡を残す
    const real = gm.fitGoalsModelGen;
    gm.fitGoalsModelGen = function* () { throw new Error("boom"); }; // eslint-disable-line require-yield
    let d;
    try { d = await runNight({ seed }); } finally { gm.fitGoalsModelGen = real; }
    assert.strictEqual(d.growth.goalsModel.fitted, false); assert.strictEqual(d.growth.goalsModel.adopted, true); assert.ok(/boom/.test(d.growth.goalsModel.skippedReasonJa));
    assert.ok((d.result.errors || d.growth.errors || []).some((e) => /^goals_model_fit_failed:boom/.test(e)), JSON.stringify(d.result.errors));
    assert.ok(d.preds.length > 0 && d.preds.every((r) => r.content.disp === "level"), "前の晩までのモデルで予想できていない");
    assert.strictEqual(JSON.stringify(d.st.read(gm.MODEL_KEY)), seedModel);
    assert.strictEqual(d.st.read(mc.MODEL_KEY).display, "level", "判定できなかった晩に、表示の切り替えの状態が変わった");
    // (f) 保存してある試合内容モデルを読めない夜: 前の晩に使っていたかどうかが分からないので、今夜は切り替えを判定しない(既定の作り方で出す)。
    //     総得点のモデルの学習は行う。あとで読めた場合は、前の晩の状態をそのまま引き継いで保存する。2回とも読めなければ、保存し直さない
    const seedCm = JSON.stringify(seed[mc.MODEL_KEY]);
    const f1 = await runNight({ seed, failGetOnce: [mc.MODEL_KEY] });
    assert.deepStrictEqual([f1.growth.goalsModel.fitted, f1.growth.goalsModel.adopted, f1.growth.goalsModel.level.use, f1.growth.goalsModel.level.compare], [true, true, false, null]);
    assert.ok(/判定していません/.test(f1.growth.goalsModel.level.reasonJa) && /判定していません/.test(f1.growth.goalsModel.market.reasonJa));
    assert.ok(f1.preds.length > 0 && f1.preds.every((r) => r.content.disp === "lambda" && r.content.psl === undefined && r.content.lvl && r.content.lvl.ok), "読めなかった晩は、既定の作り方(総得点の見込みを合わせた分布は、作って残すだけ)");
    const cmF1 = f1.st.read(mc.MODEL_KEY);
    assert.deepStrictEqual([cmF1.display, cmF1.baseDisplay, cmF1.level.use, cmF1.level.changed], ["level", "final", true, false], "あとで読めたのに、前の晩の状態を引き継いでいない");
    const f2 = await runNight({ seed, failGet: [mc.MODEL_KEY] });
    assert.strictEqual(f2.st.count("SET", mc.MODEL_KEY), 0, "前の晩の状態が分からないまま、保存し直した"); assert.strictEqual(JSON.stringify(f2.st.read(mc.MODEL_KEY)), seedCm);
    assert.deepStrictEqual([f2.growth.matchContent.fitted, f2.growth.matchContent.saved], [false, false]); assert.ok(/読み出せなかった/.test(f2.growth.matchContent.skippedReasonJa));
    assert.ok(f2.preds.every((r) => r.content.disp === "lambda"));
    // (e) 試合内容モデルが無い最初の晩(v103 より前から上げていない場合など): 既定(λ版)から始めて、同じように判定する
    const e = await runNight({ contentModel: null });
    assert.deepStrictEqual([e.growth.goalsModel.level.use, e.growth.goalsModel.level.compare.against], [true, "lambda"]);
    assert.ok(e.preds.every((r) => r.content.disp === "level")); assert.strictEqual(e.st.read(mc.MODEL_KEY).display, "level");
  });
  await t("E5 オッズの無い試合用の重み(案3): 採用済みの晩は、オッズの無い試合だけ、その重みで予想する(較正は掛けない・挑戦者は同居させない・もう一方の予想を残す)。オッズのある試合は変わらない", async () => {
    const VALUES = { homeBase: 1.5, awayBase: 1.2, sensitivity: 0.3, standingsSensitivity: 0.4, rho: -0.03 };
    const calModel = { version: 1, fittedAt: "2027-01-09T00:00:00.000Z", regimes: { odds: { regime: "odds", T: 1.2, adopted: true }, noOdds: { regime: "noOdds", T: 0.8, adopted: true } }, anyAdopted: true };
    const chal = { ...MAIN_W, sensitivity: 0.1, challenger: { v: 1, gen: "2027-01-01T00:00:00.000Z", nights: 3, bornFromVersion: 40, updatedAt: "2027-01-09T00:00:00.000Z" } };
    const stateOf = (adopted, weights) => ({ v: 1, evaluatedAt: "2027-01-09T03:00:00.000Z", adopted, since: adopted ? "2027-01-08T03:00:00.000Z" : null, weights, weightsFrom: "2027-01-08T03:00:00.000Z", history: [] });
    const seedOf = (state) => ({ [pc.MODEL_KEY]: calModel, "learn:weights:challenger": chal, ...(state ? { [now.STATE_KEY]: state } : {}) });
    const mainFull = { ...pm.EXTENDED_DEFAULT_WEIGHTS, ...MAIN_W }, candFull = now.weightsWith(mainFull, VALUES);
    const A = await runNight({ seed: seedOf(stateOf(true, VALUES)) });       // 採用済み
    const B = await runNight({ seed: seedOf(stateOf(false, VALUES)) });      // 候補はあるが、採用していない
    const C = await runNight({ seed: seedOf(null) });                         // 状態なし(v107 の最初の晩)
    const noOdds = (ps) => ps.filter((r) => !r.marketImplied), withOdds = (ps) => ps.filter((r) => r.marketImplied);
    const byId = (ps) => new Map(ps.map((r) => [r.fixtureId, r]));
    assert.ok(noOdds(A.preds).length >= 5 && withOdds(A.preds).length >= 5);
    // ---- 採用済みの晩 ----
    for (const r of noOdds(A.preds)) {
      const ctx = { marketImplied: null, apifbImplied: r.apifbImplied || null, leagueId: r.leagueId };
      const want = ch.computePipeline(r.features, candFull, ctx);
      assert.strictEqual(r.noOdds.used, true);
      assert.deepStrictEqual([r.weightsSnapshot.homeBase, r.weightsSnapshot.awayBase, r.weightsSnapshot.sensitivity, r.weightsSnapshot.standingsSensitivity, r.weightsSnapshot.rho], [1.5, 1.2, 0.3, 0.4, -0.03]);
      assert.deepStrictEqual([r.weightsSnapshot.marketBlend, r.weightsSnapshot.drawBand, r.weightsSnapshot.version], [0.9, 0.03, 41], "学習する重み以外は、いまの重みのまま");
      assert.strictEqual(r.predictedWinner, want.predictedWinner); assert.deepStrictEqual({ homeWin: r.finalProbs.homeWin, draw: r.finalProbs.draw, awayWin: r.finalProbs.awayWin }, want.probs);
      assert.strictEqual(r.homeLambda, want.homeLambda); assert.strictEqual(r.awayLambda, want.awayLambda);
      assert.strictEqual(r.rawFinalProbs, undefined, "過去試合で学んだ重みの予想に、較正を掛けた"); assert.strictEqual(r.probCalibration, undefined);
      assert.strictEqual(r.challenger, undefined, "過去試合で学んだ重みの予想に、挑戦者を同居させた");
      assert.deepStrictEqual(r.noOdds.alt, now.altEntry(r.features, mainFull, ctx, calModel), "もう一方(いまの重み + 較正)の予想が違う");
      assert.strictEqual(r.content.r0, -0.03, "試合内容の格子の ρ も、使った重みのもの");
    }
    const cById = byId(C.preds), bById = byId(B.preds);
    const keys1x2 = ["predictedWinner", "finalProbs", "rawFinalProbs", "probCalibration", "homeLambda", "awayLambda", "weightsSnapshot", "tier", "challenger", "predictedScoreline", "content"];
    for (const r of withOdds(A.preds)) {
      assert.strictEqual(r.noOdds, undefined); assert.strictEqual(r.weightsSnapshot.sensitivity, MAIN_W.sensitivity);
      assert.deepStrictEqual([r.probCalibration.regime, r.probCalibration.T], ["odds", 1.2]); assert.ok(r.challenger && r.challenger.gen === chal.challenger.gen);
      for (const k of keys1x2) assert.deepStrictEqual(r[k], cById.get(r.fixtureId)[k], `オッズのある試合 ${r.fixtureId} の ${k} が変わった`);
    }
    assert.deepStrictEqual([A.growth.noOddsWeights.usedToday, A.growth.noOddsWeights.altStampedToday], [noOdds(A.preds).length, noOdds(A.preds).length]);
    assert.ok(noOdds(A.preds).some((r) => JSON.stringify(r.finalProbs) !== JSON.stringify(cById.get(r.fixtureId).finalProbs)), "この重みなら、オッズの無い試合の確率は変わるはず");
    // ---- リーグごとの安全弁: 採用済みでも、「候補のほうが悪い」と出ているリーグの試合は、いまの重みのまま(候補は「もう一方」として残す) ----
    const leaguesNo = [...new Set(noOdds(A.preds).map((r) => r.leagueId))];
    const blockedId = leaguesNo[0];
    const V = await runNight({ seed: seedOf({ ...stateOf(true, VALUES), blockedLeagues: [{ leagueId: blockedId, league: "x", n: 20, gain: -0.1, z: -2 }] }) });
    const aById = byId(A.preds); let nBlocked = 0, nUsed = 0;
    for (const r of V.preds) {
      const c = cById.get(r.fixtureId), a = aById.get(r.fixtureId);
      if (r.marketImplied) { for (const k of keys1x2) assert.deepStrictEqual(r[k], c[k]); assert.strictEqual(r.noOdds, undefined); continue; }
      if (r.leagueId === blockedId) {
        nBlocked++;
        for (const k of keys1x2) assert.deepStrictEqual(r[k], c[k], `安全弁で外したリーグの試合 ${r.fixtureId} の ${k} が、いまの重みの予想と違う`);
        assert.strictEqual(r.noOdds.used, false); assert.deepStrictEqual(r.noOdds.alt, now.altEntry(r.features, candFull, { marketImplied: null, apifbImplied: r.apifbImplied || null, leagueId: r.leagueId }, null));
        assert.deepStrictEqual([r.probCalibration.regime, r.probCalibration.T], ["noOdds", 0.8]); assert.ok(r.challenger);
      } else {
        nUsed++;
        for (const k of keys1x2) assert.deepStrictEqual(r[k], a[k], `安全弁の対象でないリーグの試合 ${r.fixtureId} の ${k} が、採用済みの晩と違う`);
        assert.deepStrictEqual(r.noOdds, a.noOdds);
      }
    }
    assert.ok(nBlocked >= 1, "この世界には、外すリーグのオッズ無しの試合があるはず"); assert.strictEqual(nBlocked + nUsed, noOdds(A.preds).length);
    assert.deepStrictEqual([V.growth.noOddsWeights.usedToday, V.growth.noOddsWeights.altStampedToday, V.growth.noOddsWeights.blockedToday], [nUsed, nBlocked + nUsed, nBlocked]);
    assert.deepStrictEqual([A.growth.noOddsWeights.blockedToday, B.growth.noOddsWeights.blockedToday, C.growth.noOddsWeights.blockedToday], [0, 0, 0], "採用していない晩・外すリーグの無い晩は 0");
    const Bv = await runNight({ seed: seedOf({ ...stateOf(false, VALUES), blockedLeagues: [{ leagueId: blockedId }] }) });
    assert.strictEqual(Bv.growth.noOddsWeights.blockedToday, 0, "採用していない晩は、安全弁で外した数に数えない"); for (const r of Bv.preds) for (const k of keys1x2) assert.deepStrictEqual(r[k], cById.get(r.fixtureId)[k]);
    // ---- 採用していない晩: 予想はこれまでどおり(状態なしの晩と全部同じ)。オッズの無い試合に「候補の予想」だけ残す ----
    for (const r of B.preds) {
      const c = cById.get(r.fixtureId);
      for (const k of keys1x2) assert.deepStrictEqual(r[k], c[k], `採用していない晩の ${r.fixtureId} の ${k} が変わった`);
      if (r.marketImplied) assert.strictEqual(r.noOdds, undefined);
      else {
        const ctx = { marketImplied: null, apifbImplied: r.apifbImplied || null, leagueId: r.leagueId };
        assert.strictEqual(r.noOdds.used, false); assert.deepStrictEqual(r.noOdds.alt, now.altEntry(r.features, candFull, ctx, null));
        assert.deepStrictEqual([r.probCalibration.regime, r.probCalibration.T], ["noOdds", 0.8]); assert.ok(r.challenger);
      }
    }
    assert.deepStrictEqual([B.growth.noOddsWeights.usedToday, B.growth.noOddsWeights.altStampedToday], [0, noOdds(B.preds).length]);
    assert.ok(C.preds.every((r) => r.noOdds === undefined)); assert.deepStrictEqual([C.growth.noOddsWeights.usedToday, C.growth.noOddsWeights.altStampedToday], [0, 0]);
    // ---- 毎晩の判定: 今夜は学習Bの候補が無い(材料なし)→ 前の晩までの候補で比べ、状態を保存する ----
    for (const n of [A, B]) {
      const g = n.growth.noOddsWeights, saved = n.st.read(now.STATE_KEY);
      assert.deepStrictEqual([g.evaluated, g.saved, g.weightsTonight], [true, true, false]); assert.deepStrictEqual(saved.weights, now.pickLearnable(VALUES)); assert.strictEqual(saved.weightsFrom, "2027-01-08T03:00:00.000Z");
      assert.strictEqual(saved.gate.n, W.recs.filter((r) => !r.marketImplied).length); assert.strictEqual(saved.gate.calibrationT, n.st.read(pc.MODEL_KEY).regimes.noOdds.adopted ? n.st.read(pc.MODEL_KEY).regimes.noOdds.T : 1);
    }
    assert.strictEqual(C.st.read(now.STATE_KEY).weights, null);
    // ---- 今夜の判定の比較相手は、「今夜の学習が終わったあとの重み」に「今夜学習した較正」(= 次の晩の予想が使うもの)を掛けた形 ----
    //   オッズの無かった記録の確率を、わざと強気すぎる形(3乗して尖らせた形)にした世界 → 今夜の較正の学習が、オッズ無しの温度(T > 1 = やわらげる)を採用する
    const flatRecs = W.recs.map((r) => { if (r.marketImplied) return r; const p = r.finalProbs; const q = [p.homeWin, p.draw, p.awayWin].map((x) => Math.pow(x, 3)); const sq = q[0] + q[1] + q[2]; return { ...r, finalProbs: { homeWin: q[0] / sq, draw: q[1] / sq, awayWin: q[2] / sq } }; });
    const Fn = await runNight({ records: flatRecs, seed: seedOf(stateOf(false, VALUES)) });
    const calTonight = Fn.st.read(pc.MODEL_KEY), savedF = Fn.st.read(now.STATE_KEY);
    assert.ok(calTonight.regimes.noOdds.adopted === true && calTonight.regimes.noOdds.T !== 1 && calTonight.regimes.noOdds.T !== 0.8, "この世界では、今夜の較正がオッズ無しの温度を新しく採用するはず: " + JSON.stringify(calTonight.regimes.noOdds));
    assert.strictEqual(savedF.gate.calibrationT, calTonight.regimes.noOdds.T, "判定に、今夜学習した較正が使われていない");
    const mainAfter = { ...pm.EXTENDED_DEFAULT_WEIGHTS, ...Fn.st.read("learn:weights") };
    const refBt = breath.runSync(now.backtestGen(flatRecs, mainAfter, now.weightsWith(mainAfter, VALUES), calTonight));
    assert.deepStrictEqual([savedF.gate.n, savedF.gate.mainLogLoss, savedF.gate.candLogLoss, savedF.gate.gain, savedF.gate.z], [refBt.n, refBt.mainLogLoss, refBt.candLogLoss, refBt.gain, refBt.z], "判定の数字が、今夜の重み・今夜の較正で比べ直したものと違う");
    const refRaw = breath.runSync(now.backtestGen(flatRecs, mainAfter, now.weightsWith(mainAfter, VALUES), null));
    assert.notStrictEqual(refRaw.mainLogLoss, refBt.mainLogLoss, "較正を掛けても掛けなくても同じ数字では、取り違えを見つけられない");
    // ---- 前の晩の状態を読めなかった晩: 予想はこれまでどおり(候補は使わない)。判定もしない(保存してある状態を、始める条件で上書きしない) ----
    const seededState = stateOf(true, VALUES);
    const U = await runNight({ seed: seedOf(seededState), failGet: [now.STATE_KEY] });
    assert.deepStrictEqual([U.growth.noOddsWeights.evaluated, U.growth.noOddsWeights.saved, U.growth.noOddsWeights.usedToday], [false, false, 0]); assert.ok(/判定していません/.test(U.growth.noOddsWeights.skippedReasonJa), JSON.stringify(U.growth.noOddsWeights));
    assert.strictEqual(U.st.count("SET", now.STATE_KEY), 0, "読めなかった晩に、状態を保存し直した"); assert.deepStrictEqual(U.st.read(now.STATE_KEY), seededState);
    for (const r of U.preds) { assert.strictEqual(r.noOdds, undefined); for (const k of keys1x2) assert.deepStrictEqual(r[k], cById.get(r.fixtureId)[k], `状態を読めなかった晩の ${r.fixtureId} の ${k} が変わった`); }
    // ---- 使わない場合: 設定で止めた・候補がいまの重みと同じ・保存データが壊れている ----
    const off = await runNight({ seed: seedOf(stateOf(true, VALUES)), noOddsOff: true });
    const sameW = await runNight({ seed: seedOf(stateOf(true, now.pickLearnable(mainFull))) });
    const broken = await runNight({ seed: seedOf({ ...stateOf(true, VALUES), v: 9 }) });
    const insane = await runNight({ seed: seedOf(stateOf(true, { ...VALUES, homeBase: 99 })) });
    for (const n of [off, sameW, broken]) { assert.ok(n.preds.every((r) => r.noOdds === undefined), "使わないはずの晩に、記録へ残した"); for (const r of n.preds) for (const k of keys1x2) assert.deepStrictEqual(r[k], cById.get(r.fixtureId)[k]); }
    for (const r of insane.preds) { for (const k of keys1x2) assert.deepStrictEqual(r[k], cById.get(r.fixtureId)[k], "壊れた重みで予想した"); }
    assert.strictEqual(insane.st.read(now.STATE_KEY).weights, null, "壊れた重みを、候補として持ち越した");
    assert.ok(bById.size === cById.size);
  });
  await t("E6 同じ日の2回めの学習と成長ログを足すとき: 学習・判定できた回の記録を残し、件数は足す", async () => {
    const base = { date: "2027-01-10", ranAt: "a", errors: [], warnings: null };
    const mcSum = mergeGrowthLogs({ ...base, matchContent: { fitted: true, builtToday: 4, levelBuiltToday: 3, marketBuiltToday: 1 } }, { ...base, ranAt: "b", matchContent: { fitted: true, builtToday: 6, levelBuiltToday: 2, marketBuiltToday: 4 } }).matchContent;
    assert.deepStrictEqual([mcSum.builtToday, mcSum.levelBuiltToday, mcSum.marketBuiltToday], [10, 5, 5]);
    assert.strictEqual(mergeGrowthLogs({ ...base, matchContent: { fitted: true, builtToday: 4 } }, { ...base, ranAt: "b", matchContent: { fitted: true, builtToday: 6 } }).matchContent.levelBuiltToday, 0);
    const p = { ...base, goalsModel: { fitted: true, adopted: true, tag: "p" }, oddsMarkets: om.summarizeStats((() => { const s = om.newStats(); om.noteResponse(s, { response: [{ bookmakers: oddsBooks(4) }] }, { pOver25: 0.5, pBtts: 0.5 }); return s; })()), noOddsWeights: { evaluated: true, usedToday: 3, altStampedToday: 5, blockedToday: 2, tag: "p" } };
    const c = { ...base, ranAt: "b", goalsModel: { fitted: false, tag: "c" }, oddsMarkets: om.summarizeStats(om.newStats()), noOddsWeights: { evaluated: false, usedToday: 2, altStampedToday: 1, blockedToday: 4, tag: "c" } };
    const m = mergeGrowthLogs(p, c);
    assert.strictEqual(m.goalsModel.tag, "p"); assert.deepStrictEqual([m.oddsMarkets.responses, m.oddsMarkets.withTotals], [1, 1]);
    assert.deepStrictEqual([m.noOddsWeights.tag, m.noOddsWeights.usedToday, m.noOddsWeights.altStampedToday, m.noOddsWeights.blockedToday], ["p", 5, 6, 6]);
    const m2 = mergeGrowthLogs(c, p);
    assert.strictEqual(m2.goalsModel.tag, "p"); assert.deepStrictEqual([m2.noOddsWeights.tag, m2.noOddsWeights.usedToday], ["p", 5]);
    const m3 = mergeGrowthLogs({ ...p, goalsModel: { fitted: true, tag: "old" }, noOddsWeights: { evaluated: true, usedToday: 1, altStampedToday: 0, tag: "old" } }, { ...p, ranAt: "b" });
    assert.strictEqual(m3.goalsModel.tag, "p"); assert.strictEqual(m3.noOddsWeights.tag, "p"); assert.strictEqual(m3.noOddsWeights.usedToday, 4); assert.strictEqual(m3.oddsMarkets.responses, 2);
    const m4 = mergeGrowthLogs({ ...base }, { ...base, ranAt: "b" });
    assert.strictEqual(m4.goalsModel, null); assert.strictEqual(m4.noOddsWeights, null); assert.strictEqual(m4.oddsMarkets, null);
  });
  await t("E7 総得点のモデルの土台: 今夜の予想に使う ρ(リーグの群ごとの値)で解き直す。記録に残っている当時の値は使わない。今夜の予想には、今夜学習したモデルを使う", async () => {
    // いまの重み: 全体の ρ = 0.02・リーグの群ごとの上乗せ(群0 = +0.05・群1 = −0.04・群2 = 0)。この世界の記録の content は、ρ = 0.07 で作ってある
    const leagues = [...new Set(W.recs.map((r) => r.leagueId))].sort((a, b) => a - b);
    const groups = {}; leagues.forEach((lg, i) => { groups[String(lg)] = i % 3; });
    const weights = { ...MAIN_W, rho: 0.02, drawByLeague: { groups, rhoOffset: [0.05, -0.04, 0], band: null, fittedAt: "2027-01-09T00:00:00.000Z" } };
    assert.ok(pm.isValidDrawTable(weights.drawByLeague), "この表は、使える形のはず");
    const full = { ...pm.EXTENDED_DEFAULT_WEIGHTS, ...weights };
    const rhoOf = (lg) => pm.effectiveWeightsFor(full, lg).rho;
    assert.ok(new Set(leagues.map((lg) => Math.round(rhoOf(lg) * 1000))).size >= 2, "この世界には、群の違うリーグがあるはず");
    const fitWith = (rf) => { const b = breath.runSync(mc.prepareBasesGen(W.recs, rf)); return { bases: b, fit: gm.fitGoalsModel(W.recs, { nowIso: NIGHT.toISOString(), tBaseOf: (r) => { const x = b.get(r); return x ? x.t : null; } }) }; };
    const ref = fitWith(rhoOf);
    const n = await runNight({ weights });
    const saved = n.st.read(gm.MODEL_KEY);
    assert.deepStrictEqual(saved, JSON.parse(JSON.stringify(ref.fit.model)), "保存したモデルが、今夜の ρ(群ごと)で解き直した土台で学習したものと違う");
    // 当時の値(記録の整合版 = ρ 0.07)で学習したもの・群を見ない ρ(0.02)で学習したものとは、係数が違う
    const stored = gm.fitGoalsModel(W.recs, { nowIso: NIGHT.toISOString() }), flat = fitWith(() => 0.02).fit;
    assert.notDeepStrictEqual(saved.coef, stored.model.coef); assert.notDeepStrictEqual(saved.coef, flat.model.coef);
    // 今夜の切り替えの判定も、同じ土台・同じ見込みで
    const dec = mc.decideToday(W.recs, { prevModel: { version: 1, display: "final", fittedAt: "2027-01-09T03:00:00.000Z" }, goals: ref.fit, bases: ref.bases });
    assert.deepStrictEqual(n.growth.goalsModel.level.compare, JSON.parse(JSON.stringify(dec.level.compare))); assert.strictEqual(n.growth.goalsModel.level.use, dec.level.use);
    assert.strictEqual(n.growth.goalsModel.basesBuilt, ref.bases.size);
    // その晩の予想は、今夜学習したモデルで(前の晩のモデルは無い世界 = 今夜のモデルを使っていなければ、水準を合わせた分布は作れない)
    assert.strictEqual(saved.adopted, true); let nLvl = 0;
    for (const r of n.preds) {
      const c = r.content; assert.ok(c.lvl && c.lvl.ok === true, "今夜学習したモデルが、今夜の予想に使われていない");
      const et = gm.expectedTotal(saved, { tBase: c.fin.lh + c.fin.la, features: r.features, supplied: r.supplied, leagueId: r.leagueId });
      assert.strictEqual(c.lvl.t, et.t); nLvl++;
      assert.strictEqual(c.r0, Math.round(rhoOf(r.leagueId) * 1e6) / 1e6, "試合内容の格子の ρ は、その試合の大会の群の値");
    }
    assert.ok(nLvl > 0);
  });

  // ======================================================================
  console.log("\n[F] 採点・画面向けの値・直前版の差し替え・確率の較正の材料");
  const levRec = (() => {
    const r = W.recs[9];
    const content = mc.buildMatchContent({ homeLambda: r.homeLambda, awayLambda: r.awayLambda, finalProbs: r.finalProbs, rho: 0.07, model: LEVEL_MODEL, goals: FIT.model, features: r.features, supplied: r.supplied, leagueId: r.leagueId, marketTotals: { pOver25: 0.6 }, predictedWinner: r.predictedWinner });
    return { ...r, content, predictedScoreline: content.psl, weightsSnapshot: { rho: 0.07, marketBlend: 0.9 } };
  })();
  const finRec = (() => { const r = W.recs[9]; const content = mc.buildMatchContent({ homeLambda: r.homeLambda, awayLambda: r.awayLambda, finalProbs: r.finalProbs, rho: 0.07, model: MODELS[2], predictedWinner: r.predictedWinner });
    return { ...r, content, predictedScoreline: pm.mostLikelyScoreline(r.homeLambda, r.awayLambda, 6, undefined, r.predictedWinner), weightsSnapshot: { rho: 0.07, marketBlend: 0.9 } }; })();
  await t("F1 答え合わせ: 総得点の見込みを合わせた分布で出していた記録は、両チーム得点・3点以上・スコア上位3を「画面に出した値」で採点する。それ以外の記録は、これまでどおり", async () => {
    const sLev = acc.scorePrediction(levRec), sFin = acc.scorePrediction(finRec);
    const y = acc.outcomesFromScore(levRec.actualScore.home, levRec.actualScore.away), actualSl = `${levRec.actualScore.home}-${levRec.actualScore.away}`;
    assert.strictEqual(sLev.marketsSource, "level");
    assert.strictEqual(sLev.markets.over25.prob, Math.round(levRec.content.shown.ou25 * 10000) / 10000); assert.strictEqual(sLev.markets.btts.prob, Math.round(levRec.content.shown.btts * 10000) / 10000);
    assert.strictEqual(sLev.markets.over25.hit, (levRec.content.shown.ou25 >= 0.5) === y.over25); assert.strictEqual(sLev.markets.btts.hit, (levRec.content.shown.btts >= 0.5) === y.btts);
    assert.deepStrictEqual(sLev.markets.scoreline.top3, levRec.content.shown.top.map((x) => x.s)); assert.strictEqual(sLev.markets.scoreline.top3Hit, levRec.content.shown.top.some((x) => x.s === actualSl));
    assert.strictEqual(sLev.markets.scoreline.predicted, levRec.content.psl); assert.strictEqual(sLev.markets.scoreline.hit, levRec.content.psl === actualSl);
    // これまでどおりの記録: 素の期待得点から(v106.1 と同じ式)
    const raw = acc.computeMarketProbs(finRec.homeLambda, finRec.awayLambda);
    assert.strictEqual(sFin.marketsSource, undefined); assert.strictEqual(sFin.markets.over25.prob, Math.round(raw.over25 * 10000) / 10000); assert.strictEqual(sFin.markets.btts.prob, Math.round(raw.btts * 10000) / 10000);
    assert.deepStrictEqual(sFin.markets.scoreline.top3, acc.topScorelines(finRec.homeLambda, finRec.awayLambda, 3).map((x) => x.scoreline));
    assert.notStrictEqual(sLev.markets.over25.prob, sFin.markets.over25.prob);
    // 勝敗(1X2)の採点は、どちらの記録でも同じ(公開した確率)
    assert.deepStrictEqual(sLev.markets.oneX2, sFin.markets.oneX2);
    // 表示した値が壊れている記録・上位3が足りない記録は、これまでの式に戻る(採点を止めない)
    const broken = acc.scorePrediction({ ...levRec, content: { ...levRec.content, shown: { ...levRec.content.shown, ou25: null } } });
    assert.strictEqual(broken.marketsSource, undefined); assert.strictEqual(broken.markets.over25.prob, sFin.markets.over25.prob);
    const shortTop = acc.scorePrediction({ ...levRec, content: { ...levRec.content, shown: { ...levRec.content.shown, top: levRec.content.shown.top.slice(0, 2) } } });
    assert.strictEqual(shortTop.marketsSource, "level"); assert.deepStrictEqual(shortTop.markets.scoreline.top3, sFin.markets.scoreline.top3);
    // 試合内容の採点(content)も付く
    assert.strictEqual(sLev.content.disp, "level"); assert.ok(sLev.content.lvl && sLev.content.mkt && Number.isFinite(sLev.content.shown.sNll));
  });
  process.env.PORT = "0"; process.env.API_FOOTBALL_KEY = "k"; process.env.ANTHROPIC_API_KEY = ""; process.env.LINEUP_WATCH = "0"; process.env.SELF_HEAL_DAILY_LEARNING = "0";
  delete process.env.UPSTASH_REDIS_REST_URL; delete process.env.UPSTASH_REDIS_REST_TOKEN;
  const srv = require(path.join(S, "server.js"));
  await t("F2 画面向けの値: 総得点の見込みを合わせた分布で出している試合は、「スコアの可能性」と 両チーム得点・3点以上・完封 も同じ分布から(見立ての行・予想スコアと食い違わない)。それ以外は、これまでどおり", async () => {
    const f = srv.buildScenarioFields(levRec), c = levRec.content, d = mc.describeContent(c);
    const g = mc.gridMetrics(c.sp.lh, c.sp.la, c.sp.rho);
    assert.strictEqual(f.scenarios.length, 5);
    assert.deepStrictEqual(f.scenarios.map((x) => x.scoreline), g.top.slice(0, 5).map((x) => x.scoreline));
    f.scenarios.slice(0, 3).forEach((x, i) => { assert.strictEqual(x.scoreline, d.topScorelines[i].scoreline); assert.strictEqual(x.pct, d.topScorelines[i].pct, "同じスコアの確率が、見立ての行と違う"); });
    assert.deepStrictEqual(f.derived, { bttsPct: d.bttsPct, over25Pct: d.over25Pct, homeCleanSheetPct: d.homeCleanSheetPct, awayCleanSheetPct: d.awayCleanSheetPct, expTotalGoals: Math.round(c.shown.exp * 100) / 100 });
    // これまでどおりの記録: 素の期待得点と、その予想のときの ρ から(v106.1 と同じ式)
    const fo = srv.buildScenarioFields(finRec);
    assert.deepStrictEqual(fo.scenarios, pm.topScorelinesFrom(finRec.homeLambda, finRec.awayLambda, 6, 0.07, 5).map((s) => ({ scoreline: s.scoreline, pct: Math.round(s.p * 1000) / 10 })));
    const dm = pm.derivedMatchMetrics(finRec.homeLambda, finRec.awayLambda, 8, 0.07);
    assert.deepStrictEqual(fo.derived, { bttsPct: Math.round(dm.btts * 100), over25Pct: Math.round(dm.over25 * 100), homeCleanSheetPct: Math.round(dm.homeCleanSheet * 100), awayCleanSheetPct: Math.round(dm.awayCleanSheet * 100), expTotalGoals: Math.round(dm.expTotalGoals * 100) / 100 });
    assert.deepStrictEqual(srv.buildScenarioFields({ homeLambda: null }), { scenarios: null, derived: null });
    assert.strictEqual(srv.buildScenarioFields({ ...levRec, content: { ...levRec.content, shown: { ...levRec.content.shown, hcs: null } } }).derived, null, "表示した値が欠けているのに、数字を作った");
    // 予想の1件(今日のAI予想・試合のページ・会話の道具が使う形)
    const build = srv.__v104ForTest.buildTodayPredictionEntry;
    const fx = { id: levRec.fixtureId, date: levRec.kickoff, status: "NS", league: "Premier League", leagueId: 39, home: { name: "Home FC" }, away: { name: "Away FC" }, score: null };
    const e = build(fx, { ...levRec, homeTeamEn: "Home FC", awayTeamEn: "Away FC", scorers: { v: 1, lh: 1.6, la: 1.2, src: "level", home: null, away: null, firstGoal: null, halves: null } }, null, null, null);
    assert.strictEqual(e.predictedScoreline, levRec.content.psl); assert.strictEqual(e.content.source, "level"); assert.strictEqual(e.content.calibrated, true);
    assert.strictEqual(e.scenarios[0].scoreline, e.content.topScorelines[0].scoreline); assert.strictEqual(e.derived.over25Pct, e.content.over25Pct); assert.strictEqual(e.derived.bttsPct, e.content.bttsPct);
    assert.strictEqual(e.scorers.src, "level");
    for (const [src, want] of [["market", "market"], ["final", "final"], ["lambda", "lambda"], ["weird", "lambda"], [undefined, "lambda"]]) {
      assert.strictEqual(build(fx, { ...finRec, homeTeamEn: "H", awayTeamEn: "A", scorers: { v: 1, lh: 1, la: 1, src, home: null, away: null } }, null, null, null).scorers.src, want);
    }
  });
  await t("F3 直前版への差し替え: 朝の予想と同じ材料で試合内容を作り直し、予想スコアは、その分布の中で直前版の勝敗と合うスコアにする", async () => {
    const WS = { ...pm.EXTENDED_DEFAULT_WEIGHTS, rho: 0.07, marketBlend: 0.9, drawBand: 0.03 };
    const NOWMS = Date.parse("2027-01-10T12:00:00.000Z");
    const marketImplied = { homePct: 46, drawPct: 27, awayPct: 27 };
    const b = pm.applyMarketBlend(1.5, 1.3, WS.rho, marketImplied, WS.marketBlend);
    const r4 = (x) => Math.round(x * 10000) / 10000;
    const fp = { homeWin: r4(b.probs.home), draw: r4(b.probs.draw), awayWin: r4(b.probs.away), source: "market_blend" };
    const feats = { attackSum: 0.2 }, sup = { goalRateDiff: true };
    const morningContent = mc.buildMatchContent({ homeLambda: 1.5, awayLambda: 1.3, finalProbs: fp, rho: WS.rho, model: LEVEL_MODEL, goals: FIT.model, features: feats, supplied: sup, leagueId: 39, marketTotals: { pOver25: 0.58 }, predictedWinner: b.predictedWinner });
    const rec = { fixtureId: 9107, homeTeamEn: "Home FC", awayTeamEn: "Away FC", leagueId: 39, homeLambda: 1.5, awayLambda: 1.3, features: feats, supplied: sup, weightsSnapshot: WS,
      predictedWinner: b.predictedWinner, finalProbs: fp, blendUsed: b.blendUsed, marketImplied, oddsTotals: { pOver25: 0.58 }, predictedScoreline: morningContent.psl, content: morningContent,
      official: true, learnedCompetition: true, kickoff: new Date(NOWMS + 40 * 60000).toISOString(), loggedAt: new Date(NOWMS - 8 * 3600e3).toISOString(), resolved: false };
    assert.strictEqual(rec.predictedWinner, "home");
    const pk = lw.buildPreKick({ record: rec, lineups: { available: false }, freshImplied: { homePct: 22, drawPct: 24, awayPct: 54 }, oddsSource: { kind: "single", provider: "api-football" }, nowMs: NOWMS });
    const withPk = { ...rec, preKick: pk };
    const p = lw.applyPromotion(withPk, { nowMs: NOWMS, contentModel: LEVEL_MODEL, goalsModel: FIT.model });
    assert.strictEqual(p.predictedWinner, "away"); assert.strictEqual(p.content.disp, "level");
    assert.strictEqual(p.predictedScoreline, p.content.psl); assert.strictEqual(winnerOfScore(p.predictedScoreline), "away");
    const want = mc.buildMatchContent({ homeLambda: 1.5, awayLambda: 1.3, finalProbs: p.finalProbs, rho: WS.rho, model: LEVEL_MODEL, goals: FIT.model, features: feats, supplied: sup, leagueId: 39, marketTotals: { pOver25: 0.58 }, predictedWinner: "away" });
    assert.deepStrictEqual(p.content, want); assert.ok(p.content.mkt && p.content.mkt.po === 0.58, "朝の総得点のオッズを渡していない");
    assert.deepStrictEqual(p.morning.content, morningContent); assert.strictEqual(p.morning.predictedScoreline, morningContent.psl);
    // 市場の総得点を採用しているモデルなら、差し替えた予想も市場の分布
    assert.strictEqual(lw.applyPromotion(withPk, { nowMs: NOWMS, contentModel: { ...LEVEL_MODEL, marketTotals: true }, goalsModel: FIT.model }).content.disp, "market");
    // 総得点のモデルを渡さない(v106.1 までの呼び方)・表示を切り替えていない場合: これまでどおり(素の期待得点から、直前版の勝敗と合うスコア)
    for (const ctx of [{ nowMs: NOWMS, contentModel: LEVEL_MODEL }, { nowMs: NOWMS, contentModel: { display: "final" }, goalsModel: FIT.model }, { nowMs: NOWMS }]) {
      const q = lw.applyPromotion(withPk, ctx);
      assert.strictEqual(q.predictedScoreline, pm.mostLikelyScoreline(1.5, 1.3, 6, undefined, "away")); assert.strictEqual(q.content.psl, undefined); assert.ok(q.content.disp === "final" || q.content.disp === "lambda");
    }
  });
  await t("F4 確率の較正の材料: 過去試合で学んだ重みで出した「オッズなし」の予想は、「オッズなし(自前モデル単独)」の温度の材料に入れない。それ以外は、これまでどおり", async () => {
    const mk = (i, extra) => ({ resolved: true, actualWinner: "home", finalProbs: { homeWin: 0.5, draw: 0.3, awayWin: 0.2 }, resolvedAt: new Date(Date.UTC(2026, 11, 1) + i * 3600e3).toISOString(), ...(extra || {}) });
    const mi = { homePct: 50, drawPct: 30, awayPct: 20 };
    const recs = [mk(0), mk(1, { noOdds: { used: true } }), mk(2, { noOdds: { used: false, alt: {} } }), mk(3, { marketImplied: mi }), mk(4, { marketImplied: mi, noOdds: { used: true } }),
      mk(5, { noOdds: { used: true }, promoted: { at: "x" }, preKick: { marketImplied: mi } })];
    const s = pc.samplesFromRecords(recs);
    assert.strictEqual(s.noOdds.length, 2, "使った記録が材料に入っている(または、使っていない記録が抜けている)");
    assert.strictEqual(s.odds.length, 3, "直前版に差し替えて「オッズあり」になった記録は、これまでどおり入れる");
    assert.strictEqual(pc.regimeOf(recs[1]), "noOdds"); assert.strictEqual(pc.regimeOf(recs[5]), "odds");
    assert.strictEqual(pc.samplesFromRecords(recs.map((r) => ({ ...r, noOdds: undefined }))).noOdds.length, 3);
  });

  // ======================================================================
  console.log("\n[G] クラブの照合(LASK の取り違え・Viktoria Plzen の検索語)");
  const LASK = cu.CLUB_UNIVERSE.find((c) => c.nameEn === "LASK");
  const PLZEN = cu.CLUB_UNIVERSE.find((c) => c.nameEn === "Viktoria Plzen");
  const fxOf = (teamId, name, lg, n) => Array.from({ length: n || 10 }, (_, i) => ({
    fixture: { id: teamId * 100 + i, date: new Date(Date.parse("2027-01-05T15:00:00Z") - i * 7 * 86400e3).toISOString(), status: { short: "FT" } },
    league: { id: lg[0], name: lg[1], country: lg[2], season: 2026 }, teams: { home: { id: teamId, name }, away: { id: 5, name: "Opponent" } }, goals: { home: 2, away: 1 },
  }));
  await t("G1 取り違えの検出: 提供元での登録名に共通する語が無く、直近の国内大会が3試合以上すべて別の国なら、強い証拠として照合し直す。片方だけなら、これまでどおり「疑い」のまま", async () => {
    assert.ok(LASK && LASK.country === "オーストリア" && PLZEN && PLZEN.country === "チェコ", "固定名簿の前提が変わっている");
    const wrong = cu.assessTeamIdentity(LASK, 337, fxOf(337, "Slask Wroclaw", [106, "Ekstraklasa", "Poland"]));
    assert.deepStrictEqual([wrong.wrong, wrong.suspect, wrong.kind, wrong.nameMismatch], [true, false, "name_country_mismatch", true]);
    assert.deepStrictEqual(wrong.countryEvidence, { fixturesInOtherCountries: 10, fixturesInOwnCountry: 0, countries: ["Poland"] });
    assert.ok(/^提供元での登録名が「Slask Wroclaw」で、このクラブの名前\(LASK\)と共通する語がありません$/.test(wrong.evidenceJa), "証拠の文は、訳のある形(これまでと同じ)のまま: " + wrong.evidenceJa);
    // 国内大会が2試合だけ(残りは国をまたぐ大会)→ 疑いのまま
    const two = cu.assessTeamIdentity(LASK, 337, [...fxOf(337, "Slask Wroclaw", [106, "Ekstraklasa", "Poland"], 2), ...fxOf(338, "x", [3, "UEFA Europa League", "World"], 8).map((f) => ({ ...f, teams: { home: { id: 337, name: "Slask Wroclaw" }, away: { id: 5, name: "O" } } }))]);
    assert.deepStrictEqual([two.wrong, two.suspect, two.kind], [false, true, "name_mismatch"]);
    // このクラブの国の大会が1試合でもある → 疑いのまま(決めつけない)
    const mixed = cu.assessTeamIdentity(LASK, 337, [...fxOf(337, "Slask Wroclaw", [106, "Ekstraklasa", "Poland"], 9), ...fxOf(337, "Slask Wroclaw", [218, "Bundesliga", "Austria"], 1)]);
    assert.deepStrictEqual([mixed.wrong, mixed.suspect], [false, true]);
    // 国をまたぐ大会だけ・国の欄が無い → 疑いのまま
    for (const lg of [[667, "Friendlies Clubs", "World"], [3, "UEFA Europa League", "Europe"], [106, "Ekstraklasa", undefined], [106, "Ekstraklasa", ""]]) {
      const x = cu.assessTeamIdentity(LASK, 337, fxOf(337, "Slask Wroclaw", lg));
      assert.deepStrictEqual([x.wrong, x.suspect, x.kind], [false, true, "name_mismatch"], JSON.stringify(lg));
    }
    // 名前に共通する語がある(別の国のリーグにいても、名前だけでは疑わない)・正しいチーム・国の対応表に無いクラブ・動的クラブ
    const ok = cu.assessTeamIdentity(LASK, 1026, fxOf(1026, "LASK Linz", [218, "Bundesliga", "Austria"]));
    assert.deepStrictEqual([ok.wrong, ok.suspect, ok.kind], [false, false, null]);
    const shared = cu.assessTeamIdentity(LASK, 1026, fxOf(1026, "LASK Linz", [106, "Ekstraklasa", "Poland"]));
    assert.deepStrictEqual([shared.wrong, shared.suspect], [false, false]);
    const noMap = cu.assessTeamIdentity({ nameEn: "LASK", country: "どこかの国", leagueId: null }, 337, fxOf(337, "Slask Wroclaw", [106, "Ekstraklasa", "Poland"]));
    assert.deepStrictEqual([noMap.wrong, noMap.suspect], [false, true]);
    const dyn = cu.assessTeamIdentity({ ...LASK, dynamic: true }, 337, fxOf(337, "Slask Wroclaw", [106, "Ekstraklasa", "Poland"]));
    assert.deepStrictEqual([dyn.wrong, dyn.suspect], [false, false]);
    // 候補の選び方(これまでどおり): 取り違えた番号は採用しない・国と名前で選ぶ
    const rows = [{ team: { id: 337, name: "Slask Wroclaw", country: "Poland" } }, { team: { id: 1026, name: "LASK Linz", country: "Austria" } }, { team: { id: 5555, name: "Laskar FC", country: "Indonesia" } }];
    assert.strictEqual(cu.pickBestTeamMatch(rows, LASK, { rejectTeamIds: [337] }).team.id, 1026);
  });
  await t("G2 検索語: 2番めに特徴的な単語も、枠(3つ)が余っていれば試す(「Viktoria Plzen」→ \"Plzen\")。これまでの検索語の並びは変えない", async () => {
    assert.deepStrictEqual(cu.searchVariantsOf(PLZEN), ["Viktoria Plzen", "Viktoria", "Plzen"]);
    assert.deepStrictEqual(cu.searchVariantsOf({ nameEn: "Bayern Munich", searchAs: "Bayern Munchen" }), ["Bayern Munchen", "Bayern Munich", "Bayern"]);
    assert.deepStrictEqual(cu.searchVariantsOf({ nameEn: "Bodo/Glimt" }), ["Bodo Glimt", "Glimt", "Bodo"]);
    assert.deepStrictEqual(cu.searchVariantsOf({ nameEn: "Al-Nassr" }), ["Al Nassr", "Nassr", "AlNassr"], "区切り記号を外した形のほうを先に試す(これまでどおり)");
    assert.deepStrictEqual(cu.searchVariantsOf(LASK), ["LASK"]);
    assert.deepStrictEqual(cu.searchVariantsOf({ nameEn: "Real Madrid" }), ["Real Madrid", "Madrid"], "ありふれた語(Real)は検索語にしない");
    for (const c of cu.CLUB_UNIVERSE) { const vs = cu.searchVariantsOf(c); assert.ok(vs.length >= 1 && vs.length <= 3 && vs.every((v) => v.length >= 3 && /^[A-Za-z0-9 ]+$/.test(v)), c.nameEn + ": " + JSON.stringify(vs)); }
    // 「Plzen」で見つかったチームを、名前の証拠(短縮形)と国で採用する。2軍は採用しない
    const hit = cu.pickBestTeamMatch([{ team: { id: 9, name: "Plzen B", country: "Czech-Republic" } }, { team: { id: 567, name: "Plzen", country: "Czech-Republic" } }], PLZEN, {});
    assert.strictEqual(hit.team.id, 567);
    assert.strictEqual(cu.pickBestTeamMatch([{ team: { id: 77, name: "Viktoria Koln", country: "Germany" } }], PLZEN, {}), null, "名前の一部が同じだけの別クラブを採用した");
  });
  await t("G3 収集を通しで: LASK に保存されていた別クラブの番号を検出し、名前の検索からやり直して正しいチームへ差し替える(名前だけの疑いでは、これまでどおり触らない)", async () => {
    const { createClubDossier } = require(path.join(S, "knowledge", "clubDossier.js"));
    const { collectUniverse } = require(L("universeCollector.js"));
    const mkStore = () => {
      const store = new Map();
      const upstashCmd = async (cmd) => {
        const [op, ...a] = cmd;
        if (op === "GET") return store.has(a[0]) ? store.get(a[0]) : null;
        if (op === "MGET") return a.map((k) => (store.has(k) ? store.get(k) : null));
        if (op === "SET") { if (a[2] === "NX" && store.has(a[0])) return null; store.set(a[0], a[1]); return "OK"; }
        if (op === "DEL") { let n = 0; for (const k of a) { if (store.delete(k)) n++; } return n; }
        if (op === "INCR") { const v = (parseInt(store.get(a[0]), 10) || 0) + 1; store.set(a[0], String(v)); return v; }
        if (op === "LRANGE") { const l = store.get(a[0]) || []; let s = parseInt(a[1], 10), e = parseInt(a[2], 10); if (s < 0) s = Math.max(0, l.length + s); if (e < 0) e = l.length + e; return l.slice(s, e + 1); }
        if (op === "RPUSH") { const l = store.get(a[0]) || []; l.push(a[1]); store.set(a[0], l); return l.length; }
        if (op === "LPUSH") { const l = store.get(a[0]) || []; l.unshift(a[1]); store.set(a[0], l); return l.length; }
        if (op === "LREM") { const l = store.get(a[0]) || []; const kept = l.filter((x) => x !== a[2]); store.set(a[0], kept); return l.length - kept.length; }
        if (op === "LTRIM" || op === "EXPIRE") return 1;
        if (op === "HGETALL") return [];
        return null;
      };
      const upstashGetJSON = async (k) => { try { const r = await upstashCmd(["GET", k]); return r === null ? null : (typeof r === "string" ? JSON.parse(r) : r); } catch (e) { return null; } };
      const upstashSetJSON = async (k, v) => { try { await upstashCmd(["SET", k, JSON.stringify(v)]); return true; } catch (e) { return false; } };
      return { store, upstashCmd, upstashGetJSON, upstashSetJSON };
    };
    const run = async (wrongFixtures, searchRows) => {
      const m = mkStore();
      const cd = createClubDossier({ upstashEnabled: true, upstashCmd: m.upstashCmd, upstashGetJSON: m.upstashGetJSON, upstashSetJSON: m.upstashSetJSON });
      await cd.updateSection("LASK", "form", { currentFormScore: 1.4 }, { nameJa: LASK.nameJa, teamId: 337, tier: "C", computedAt: "2027-01-08T00:20:00.000Z" });
      const calls = [];
      const api = async (apiPath, params) => {
        calls.push({ apiPath, params: { ...params } });
        if (apiPath === "/fixtures" && params.last && Number(params.team) === 337) return { response: wrongFixtures };
        if (apiPath === "/fixtures" && params.last && Number(params.team) === 1026) return { response: fxOf(1026, "LASK Linz", [218, "Bundesliga", "Austria"]) };
        if (apiPath === "/teams" && params.search === "LASK") return { response: searchRows };
        if (apiPath === "/teams" && params.id) return { response: [{ team: { id: Number(params.id), name: "LASK Linz", founded: 1908, country: "Austria", logo: "l.png" }, venue: { name: "Raiffeisen Arena", city: "Linz", capacity: 19080 } }] };
        if (apiPath === "/players") return { response: [], paging: { current: 1, total: 1 } };
        return { response: [] };
      };
      const stats = await collectUniverse({ callApiFootball: api, apiBudget: { remainingForJob: () => 999999 }, clubDossier: cd, knowledgeStore: null, knowledgeGraph: null, thoughtTimeline: null,
        computeFormScore: () => ({ currentFormScore: 1.2, delta: 0, sampleSize: 5 }), recordLearned: async () => {}, upstashCmd: m.upstashCmd, upstashGetJSON: m.upstashGetJSON, upstashSetJSON: m.upstashSetJSON }, new Date("2027-01-10T00:20:00Z"), "2027-01-10");
      return { stats, calls, dossier: await cd.getDossier("LASK") };
    };
    const ROWS = [{ team: { id: 337, name: "Slask Wroclaw", country: "Poland" }, venue: {} }, { team: { id: 1026, name: "LASK Linz", founded: 1908, country: "Austria", logo: "l.png" }, venue: { name: "Raiffeisen Arena" } }];
    const healed = await run(fxOf(337, "Slask Wroclaw", [106, "Ekstraklasa", "Poland"]), ROWS);
    const fix = healed.stats.identityFixes.find((f) => f.nameEn === "LASK");
    assert.ok(fix && fix.status === "healed" && fix.teamId === 1026 && fix.previousTeamId === 337 && /名前の検索\(LASK\)/.test(fix.viaJa), JSON.stringify(fix));
    assert.ok(/共通する語がありません$/.test(fix.evidenceJa)); assert.strictEqual(healed.dossier.teamId, 1026);
    assert.ok(healed.calls.some((c) => c.apiPath === "/teams" && c.params.search === "LASK"));
    // 正しいチームが見つからないとき(検索に出てこない)は、誤った番号を取り消して「照合できないクラブ」として開示する(別クラブのデータを LASK として出し続けない)
    const cleared = await run(fxOf(337, "Slask Wroclaw", [106, "Ekstraklasa", "Poland"]), [ROWS[0]]);
    const fixC = cleared.stats.identityFixes.find((f) => f.nameEn === "LASK");
    assert.ok(fixC && fixC.status === "cleared", JSON.stringify(fixC)); assert.ok(!cleared.dossier || cleared.dossier.teamId !== 337, "誤った番号が残っている");
    // 名前だけの疑い(国内大会の国が分からない)では、これまでどおり触らず、疑いとして開示する
    const kept = await run(fxOf(337, "Slask Wroclaw", [667, "Friendlies Clubs", "World"]), ROWS);
    assert.strictEqual(kept.stats.identityFixes.filter((f) => f.nameEn === "LASK").length, 0); assert.strictEqual(kept.dossier.teamId, 337);
    assert.ok(kept.stats.identitySuspects.some((x) => x.nameEn === "LASK" && x.kind === "name_mismatch"), JSON.stringify(kept.stats.identitySuspects));
    assert.ok(!kept.calls.some((c) => c.apiPath === "/teams" && c.params.search === "LASK"), "疑いだけで、検索をやり直した");
  });

  // ======================================================================
  console.log("\n[H] 配線・書き方の確認");
  const srcOf = (rel) => fs.readFileSync(path.join(S, rel), "utf8");
  await t("H1 毎日の学習: 総得点のモデル・土台づくり・切り替えの判定・試合内容モデル・オッズ無しの試合用の重みの判定は、合間に返事をはさむ走らせ方で呼ぶ。予想スコアの差し替えは、表示を切り替えた試合だけ", async () => {
    const dj = srcOf("learning/dailyJob.js");
    for (const call of ["breath.runAsync(matchContent.prepareBasesGen(", "breath.runAsync(goalsModel.fitGoalsModelGen(", "breath.runAsync(matchContent.decideTodayGen(", "breath.runAsync(matchContent.fitContentModelGen(", "breath.runAsync(noOddsWeights.evaluateGen("]) {
      assert.ok(dj.includes(call), "呼び方が違う: " + call);
    }
    assert.ok(!/matchContent\.fitContentModel\(/.test(dj) && !/goalsModel\.fitGoalsModel\(/.test(dj) && !/matchContent\.decideToday\(/.test(dj), "止められない形(同期)で呼んでいる");
    assert.ok(dj.includes("predictedScoreline: (contentBuilt && contentBuilt.psl) || mostLikelyScoreline(homeLambda, awayLambda, 6, undefined, predictedWinner),"));
    assert.ok(dj.includes("if (finalProbs && calibrationModelOnce && !useNoOddsWeights) {") && dj.includes("if (challengerWeightsOnce && !useNoOddsWeights) {"));
    assert.ok(dj.includes("const weights = stripWeightsExtras(effectiveWeightsFor(useNoOddsWeights ? noOddsCandidate : mainFullForMatch, fxLeagueId));"));
    // 総得点のモデルの学習と判定は ③(予想)の前・オッズ無しの試合用の重みの判定は、挑戦者の交代のあと
    const iFit = dj.indexOf("breath.runAsync(goalsModel.fitGoalsModelGen("), iLoopOdds = dj.indexOf('await callApiFootball("/odds", { fixture: fixtureId })'), iCh = dj.indexOf("challengerToday = await challengerMod.runNightly("), iNo = dj.indexOf("breath.runAsync(noOddsWeights.evaluateGen(");
    assert.ok(iFit > 0 && iFit < iLoopOdds && iLoopOdds < iCh && iCh < iNo, "順番が違う");
    // 新しい部品は、保存先・外部APIに触れない(計算だけ)。黙って飲み込む catch も無い
    for (const f of ["learning/goalsModel.js", "learning/oddsMarkets.js", "learning/noOddsWeights.js"]) {
      const s = srcOf(f);
      assert.ok(!/upstash|callApiFootball|fetch\(|require\("(https?|fs|child_process)"\)/.test(s), f + " が外に触れている");
      assert.ok(!/\bcatch\b/.test(s), f + " に catch がある(失敗を飲み込まない)");
    }
    assert.ok(!/upstash|callApiFootball|fetch\(/.test(srcOf("learning/matchContent.js")));
  });
  await t("H2 サーバー: 総得点のモデルとオッズ無しの試合用の重みの状態は、いまある1回のまとめ読みに足す(往復を増やさない)。日次の報告に3つの項目が出る", async () => {
    const sv = srcOf("server.js");
    assert.ok(sv.includes('upstashMGetJSONStrict([lineupWatchLib.GATE_KEY, probCalibrationLib.MODEL_KEY, "learn:calibration:map", confidenceTiersLib.MODEL_KEY, matchContentLib.MODEL_KEY, goalsModelLib.MODEL_KEY])'));
    assert.ok(sv.includes("const modelKeys = [probCalibrationLib.MODEL_KEY, matchContentLib.MODEL_KEY, confidenceTiersLib.MODEL_KEY, goalsModelLib.MODEL_KEY, noOddsWeightsLib.STATE_KEY];"));
    assert.ok(sv.includes("contentModel: v[4] || null, goalsModel: v[5] || null };"));
    const port = srv.server.address().port;
    const get = async (q) => { const r = await fetch(`http://127.0.0.1:${port}/api/learning/daily-report?only=${q}`); assert.strictEqual(r.status, 200); return (await r.json()).parts; };
    const g = (await get("goalsModel")).goalsModel;
    assert.deepStrictEqual([g.model.available, g.model.adopted, g.today], [false, false, null]); assert.ok(/勝敗の予想\(1X2\)には使いません/.test(g.noteJa));
    const n = (await get("noOddsWeights")).noOddsWeights;
    assert.deepStrictEqual([n.state.available, n.state.adopted, n.today], [false, false, null]); assert.ok(/オッズのある試合の予想は変えません/.test(n.noteJa));
    assert.strictEqual((await get("oddsMarkets")).oddsMarkets, null);
    assert.strictEqual((await get("goalsModel.model.adopted"))["goalsModel.model.adopted"], false);
  });

  console.log(`\n=== 結果: ${pass}件成功 / ${fail}件失敗 ===`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
