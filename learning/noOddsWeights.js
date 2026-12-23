"use strict";
/**
 * learning/noOddsWeights.js — v107(2026年12月23日)案3: オッズの無い試合には、過去試合で学んだ重みを使う(関門つき)
 * ----------------------------------------------------------------------------
 * 利用者の決定(12/23):「案 1〜3 を v107 として進めて」。
 *
 * ■ なぜ必要か(本番の実測 12/17〜12/23)
 *   過去試合(約4.3万件)で学んだ重み(学習B)は、毎晩、過去試合での前向きの交差検証を z≒10.6 で通っている。
 *   ところが、自社の記録での確認(LogLoss 0.9825 → 0.9941)で、毎晩、採用を見送っている。
 *   自社の記録の約87%は市場オッズのある試合で、そこでは「市場オッズ」という材料がほかの材料(地力・調子など)と重なるため、
 *   ほかの材料の重みは小さいほうが合う。過去試合にはオッズが無いので、学習Bは「オッズ無しで当てるための重み」を学んでいる。
 *   つまり、学習Bの重みは、オッズのある試合には合わないが、**オッズの無い試合**(本番で約13%)には、いまの重みより合う可能性が高い
 *   (v101 の実測でも、オッズの無い試合の確率は「自信が足りない」側にずれていた)。
 *
 * ■ 何をするか
 *   ・毎晩、学習Bが交差検証を通した重みを「オッズ無し用の重み」の候補にする(通らなかった晩は、前の晩までの候補のまま)。
 *   ・答え合わせ済みの自社の記録のうち、オッズの無かった試合だけで、
 *       いま公開している作り方(いまの重み + オッズ無しの試合用の確率の較正)と
 *       候補(オッズ無し用の重み。較正なし)
 *     を同じ試合で比べる(試合ごとの対数損失の差)。候補が統計的に良い(件数 ≥ 100・改善 ≥ 0.002・z ≥ 1.64・的中率が 0.5pt 以上は落ちない)
 *     ときだけ、次の晩から、オッズの無い試合の予想に候補を使う。
 *   ・使い始めたあとも毎晩同じ比較を続け、有意に悪い(z ≤ −1.64)と出たら、いまの重みに戻す。
 *   ・予想を立てるとき、オッズの無い試合には「使わなかったほう」の確率も記録に残す(画面には出さない)。
 *     答え合わせのあと、実際に出した予想と、もう一方を、これから起きた試合だけで比べる(当てはめ直しでない確かめ)。
 *     候補で実際に予想を立てた試合で有意に悪いと出たときも、いまの重みに戻す(その成績が有意に悪いあいだは、関門が通っても始め直さない)。
 *   ・リーグごとの安全弁: 同じ比較をリーグごとにも見て、候補のほうが悪いリーグ(12試合以上・z ≤ −1.28)では、全体の関門が通っていても
 *     候補を使わない(そのリーグは、いまの重みのまま)。毎晩見直す。そのリーグの試合にも「使わなかったほう」(候補)を記録に残して、比べ続ける。
 *     全体の関門は、全部のリーグを入れた数字で判定する(悪いリーグを外してから判定すると、良く見えすぎるため)。
 *
 * ■ 守ること
 *   ・オッズのある試合の予想は、1ビットも変えない。オッズの無い試合の予想も、関門が通るまでは変えない。
 *   ・候補を使った試合には、確率の較正(オッズ無しの試合用の温度)を掛けない(その温度は、いまの重みの確率で学んだものなので)。
 *     候補を使った記録は、その温度の学習の材料にも入れない(probCalibration 側で除く)。
 *   ・挑戦者モデルとの比較(王者の交代の判定)には、候補を使った試合を入れない(交代しても、その試合の予想は変わらないので)。
 * 純関数が中心(保存先に触れない)。
 */
const {
  EXTENDED_DEFAULT_WEIGHTS, LEARNABLE_KEYS, isSaneWeights,
} = require("./predictionModel");
const { computePipeline } = require("./challenger");
const probCalibration = require("./probCalibration");
const { morningViewOf } = require("./lineupWatch");

const STATE_KEY = "learn:weights:noodds";
const VERSION = 1;
const P_FLOOR = 0.005; // 採点の下限(重みの学習・挑戦者の採点と同じ)
const DEFAULTS = Object.freeze({
  minN: 100,       // 判定に必要な、オッズの無かった答え合わせ済みの試合の数
  minGain: 0.002,  // 始めるのに必要な対数損失の改善
  minZ: 1.64,      // 始める/やめるのに必要な確からしさ(片側5%)
  accTolPt: 0.5,   // 的中率が落ちてよい幅(ポイント)
  forwardMinN: 100, // 「これから起きた試合」での確かめに必要な試合の数
  leagueMinN: 12,   // リーグごとの安全弁: そのリーグを見るのに必要な、オッズの無かった答え合わせ済みの試合の数
  leagueBlockZ: 1.28, // リーグごとの安全弁: 候補のほうが悪い(z ≤ −1.28 = 片側10%)リーグでは使わない
  leagueKeep: 40,   // 保存する「使わないリーグ」の上限(悪い順)
});

const fin = (v) => typeof v === "number" && Number.isFinite(v);
const r4 = (v) => (fin(v) ? Math.round(v * 10000) / 10000 : null);
const r1 = (v) => (fin(v) ? Math.round(v * 10) / 10 : null);
const r6 = (v) => Math.round(v * 1e6) / 1e6;

function optionsOf(opts) {
  const o = { ...DEFAULTS, ...(opts || {}) };
  o.enabled = String(process.env.NO_ODDS_WEIGHTS || "").toLowerCase() !== "off" && o.enabled !== false;
  return o;
}
/** その記録の予想を立てたとき、市場オッズが無かったか */
function isNoOddsRecord(r) {
  const m = r && r.marketImplied;
  return !(m && fin(m.homePct) && fin(m.awayPct));
}
/** 学習する重みのキーのうち、数として入っているものだけを取り出す(それ以外のキーは受け取らない) */
function pickLearnable(w) {
  const out = {};
  if (!w || typeof w !== "object") return out;
  for (const k of LEARNABLE_KEYS) if (fin(w[k])) out[k] = r6(w[k]);
  return out;
}
/** 保存してある状態が、予想に使える形か(採用済み・重みが入っている・数として壊れていない) */
function isUsableState(state) {
  if (!state || state.v !== VERSION || state.adopted !== true || !state.weights || typeof state.weights !== "object") return false;
  const keys = Object.keys(state.weights);
  return keys.length > 0 && keys.every((k) => LEARNABLE_KEYS.includes(k) && fin(state.weights[k]));
}
/** リーグごとの安全弁: そのリーグが「候補を使わないリーグ」に入っているか(リーグの番号が分からない試合は、入っていない扱い) */
function isBlockedLeague(state, leagueId) {
  const id = Number(leagueId);
  if (!state || !Array.isArray(state.blockedLeagues) || !Number.isInteger(id) || id <= 0) return false;
  return state.blockedLeagues.some((l) => l && Number(l.leagueId) === id);
}
/** いまの重み(全部のキー)に、オッズ無し用の重みの値を重ねる。引き分けの表・引き分け帯・ブレンドの比率などは、いまの重みのまま */
function weightsWith(mainFull, values) {
  return { ...mainFull, ...pickLearnable(values) };
}
/**
 * オッズ無し用の重みの値が、いまの重みと実質同じか(学習するキーの差が、保存のときの丸め 1e-6 以内)。
 *   学習Bの重みが、その晩のうちに王者として採用された晩は、こうなる(分ける意味が無いので、比べない・記録にも残さない)。
 */
function sameAsMain(mainFull, values) {
  const v = pickLearnable(values);
  const keys = Object.keys(v);
  if (!keys.length) return true;
  return keys.every((k) => Math.abs(v[k] - (fin(mainFull && mainFull[k]) ? mainFull[k] : 0)) <= 1.5e-6);
}
function nllOf(probs, actual) {
  const p = actual === "home" ? probs.homeWin : actual === "away" ? probs.awayWin : probs.draw;
  return -Math.log(Math.max(P_FLOOR, p));
}
function normalized(p) {
  if (!p || ![p.homeWin, p.draw, p.awayWin].every((v) => fin(v) && v >= 0)) return null;
  const t = p.homeWin + p.draw + p.awayWin;
  return t > 0 ? { homeWin: p.homeWin / t, draw: p.draw / t, awayWin: p.awayWin / t } : null;
}
/** いまの重みの確率に、オッズ無しの試合用の較正(採用されていれば)を掛けたもの = いま公開している形 */
function publishedMainProbs(probs, calibrationModel) {
  if (!calibrationModel) return probs;
  const ap = probCalibration.applyCalibration({ home: probs.homeWin, draw: probs.draw, away: probs.awayWin }, calibrationModel, "noOdds");
  return ap && ap.applied ? { homeWin: ap.probs.home, draw: ap.probs.draw, awayWin: ap.probs.away } : probs;
}
function pairedStats(ds) {
  const n = ds.length;
  if (!n) return { n: 0, gain: null, se: null, z: null };
  let s = 0; for (const d of ds) s += d;
  const mean = s / n;
  let v = 0; for (const d of ds) v += (d - mean) * (d - mean);
  const se = n > 1 ? Math.sqrt(v / (n - 1) / n) : 0;
  return { n, gain: mean, se, z: se > 0 ? mean / se : null };
}

/**
 * 予想を立てるとき: オッズの無い試合の記録に残す「もう一方」の予想(画面には出さない)。
 * @param {object} features その試合の特徴量
 * @param {object} weightsFull もう一方の重み(全部のキー)
 * @param {object} ctx { apifbImplied, leagueId }
 * @param {object|null} calibrationModel もう一方が「いまの重み」のときだけ渡す(公開するときと同じ較正を掛けた形で残す)
 * @returns {{predictedWinner:string, probs:{homeWin,draw,awayWin}}|null}
 */
function altEntry(features, weightsFull, ctx, calibrationModel) {
  const out = computePipeline(features, weightsFull, { marketImplied: null, apifbImplied: (ctx && ctx.apifbImplied) || null, leagueId: ctx && ctx.leagueId });
  if (!out || !out.probs || !out.predictedWinner) return null;
  const p = calibrationModel ? publishedMainProbs(out.probs, calibrationModel) : out.probs;
  return { predictedWinner: out.predictedWinner, probs: { homeWin: r4(p.homeWin), draw: r4(p.draw), awayWin: r4(p.awayWin) } };
}

/**
 * 当てはめ直しの比較(答え合わせ済みの、オッズの無かった記録で、いまの重みと候補を同じ試合で比べる)。途中で止められる計算。
 * @returns {{n, gain, se, z, mainLogLoss, candLogLoss, accMainPct, accCandPct, accDeltaPt, calibrationT, leagues}}
 *   leagues = リーグごとの内訳 [{leagueId, league, n, gain, z, accMainPct, accCandPct}](リーグの番号が分かる試合だけ。リーグの番号の順)
 */
function* backtestGen(records, mainFull, candFull, calibrationModel) {
  const ds = []; let n = 0, sm = 0, sc = 0, hm = 0, hc = 0, seen = 0;
  const byLeague = new Map();
  for (const r of records || []) {
    if (!r || !r.features || typeof r.features !== "object") continue;
    const actual = r.actualWinner;
    if (actual !== "home" && actual !== "draw" && actual !== "away") continue;
    if (!isNoOddsRecord(r)) continue;
    if ((++seen & 63) === 0) yield; // 切れ目(1件ぶんが終わったところ)
    const ctx = { marketImplied: null, apifbImplied: r.apifbImplied || null, leagueId: r.leagueId };
    const pm = computePipeline(r.features, mainFull, ctx), pc = computePipeline(r.features, candFull, ctx);
    if (!pm.probs || !pc.probs) continue;
    const a = nllOf(publishedMainProbs(pm.probs, calibrationModel), actual), b = nllOf(pc.probs, actual);
    ds.push(a - b); sm += a; sc += b; n++;
    if (pm.predictedWinner === actual) hm++;
    if (pc.predictedWinner === actual) hc++;
    const lg = Number(r.leagueId);
    if (Number.isInteger(lg) && lg > 0) {
      let g = byLeague.get(lg);
      if (!g) { g = { ds: [], hm: 0, hc: 0, name: typeof r.league === "string" ? r.league.slice(0, 40) : null }; byLeague.set(lg, g); }
      g.ds.push(a - b);
      if (pm.predictedWinner === actual) g.hm++;
      if (pc.predictedWinner === actual) g.hc++;
    }
  }
  const st = pairedStats(ds);
  const reg = calibrationModel && calibrationModel.regimes && calibrationModel.regimes.noOdds;
  const z2 = (z) => (z === null ? null : Math.round(z * 100) / 100);
  const leagues = [...byLeague.entries()].sort((x, y) => x[0] - y[0]).map(([leagueId, g]) => {
    const s = pairedStats(g.ds);
    return { leagueId, league: g.name, n: s.n, gain: r4(s.gain), z: z2(s.z), accMainPct: r1((g.hm / s.n) * 100), accCandPct: r1((g.hc / s.n) * 100) };
  });
  return {
    n, gain: r4(st.gain), se: r4(st.se), z: z2(st.z),
    mainLogLoss: n ? r4(sm / n) : null, candLogLoss: n ? r4(sc / n) : null,
    accMainPct: n ? r1((hm / n) * 100) : null, accCandPct: n ? r1((hc / n) * 100) : null, accDeltaPt: n ? r1(((hc - hm) / n) * 100) : null,
    calibrationT: reg && reg.adopted && fin(reg.T) ? reg.T : 1,
    leagues,
  };
}
/**
 * リーグごとの安全弁: リーグごとの内訳から、「候補を使わないリーグ」を選ぶ(純関数)。
 *   試合数が leagueMinN 以上で、候補のほうが悪い(z ≤ −leagueBlockZ)リーグ。悪い順に leagueKeep 件まで。
 * @returns {{blocked:Array, checked:number, seen:number}}
 */
function blockedLeaguesOf(leagues, opts) {
  const o = { ...DEFAULTS, ...(opts || {}) };
  const list = Array.isArray(leagues) ? leagues : [];
  const checked = list.filter((l) => l && l.n >= o.leagueMinN);
  const blocked = checked.filter((l) => l.z !== null && l.z <= -o.leagueBlockZ && l.gain !== null && l.gain < 0)
    .sort((x, y) => (x.z - y.z) || (x.leagueId - y.leagueId)).slice(0, o.leagueKeep);
  return { blocked, checked: checked.length, seen: list.length };
}
/**
 * これから起きた試合での比較(予想を立てたときに記録へ残した「もう一方」と、実際に出した予想を、答え合わせのあとで比べる)。
 *   プラス = オッズ無し用の重みのほうが良い。
 */
function forwardStats(records) {
  const ds = [], dsUsed = []; let used = 0, hitMain = 0, hitCorpus = 0;
  for (const r of records || []) {
    const no = r && r.noOdds;
    if (!no || !no.alt || !no.alt.probs) continue;
    const actual = r.actualWinner;
    if (actual !== "home" && actual !== "draw" && actual !== "away") continue;
    const m = morningViewOf(r);
    const pub = normalized(m && m.finalProbs), alt = normalized(no.alt.probs);
    if (!pub || !alt) continue;
    const pubPick = m.predictedWinner, altPick = no.alt.predictedWinner;
    const corpus = no.used === true ? pub : alt, main = no.used === true ? alt : pub;
    const d = nllOf(main, actual) - nllOf(corpus, actual);
    ds.push(d);
    if (no.used === true) { used++; dsUsed.push(d); }
    if ((no.used === true ? altPick : pubPick) === actual) hitMain++;
    if ((no.used === true ? pubPick : altPick) === actual) hitCorpus++;
  }
  const st = pairedStats(ds), su = pairedStats(dsUsed);
  const z2 = (z) => (z === null ? null : Math.round(z * 100) / 100);
  return {
    n: st.n, usedN: used, gain: r4(st.gain), z: z2(st.z),
    accMainPct: st.n ? r1((hitMain / st.n) * 100) : null, accCorpusPct: st.n ? r1((hitCorpus / st.n) * 100) : null,
    // 候補で実際に予想を立てた試合だけ(= 公開した予想そのものの成績。「いまの重みに戻すか」の判定は、こちらで行う。
    //   使わなかった試合 = 採用の前の試合・安全弁で外したリーグの試合 は、判定に入れない)
    used: { n: su.n, gain: r4(su.gain), z: z2(su.z) },
  };
}

/**
 * 毎晩の判定(本体。途中で止められる計算)。
 * @param {Array} records 自社予想の記録
 * @param {object} a {
 *   main: いまの重み(今夜の学習が終わったあとの learn:weights),
 *   corpus: 今夜の学習Bの結果 { source:"full"|"last_fold", keys, weights }(無ければ null),
 *   corpusPassed: 今夜の学習Bが、過去試合での前向きの交差検証を通ったか,
 *   prev: 保存してある状態(無ければ null), calibrationModel: 今夜の確率の較正モデル, nowIso, opts }
 * @returns {object} 保存する状態
 */
function* evaluateGen(records, a) {
  const o = optionsOf(a && a.opts);
  const nowIso = (a && a.nowIso) || new Date().toISOString();
  const prev = (a && a.prev && a.prev.v === VERSION) ? a.prev : null;
  const wasAdopted = !!(prev && prev.adopted === true);
  const history = Array.isArray(prev && prev.history) ? prev.history.slice(-9) : [];
  const mainFull = { ...EXTENDED_DEFAULT_WEIGHTS, ...((a && a.main) || {}) };
  const base = { v: VERSION, evaluatedAt: nowIso, adopted: false, since: null, weights: null, weightsFrom: null, gate: null, forward: null, blockedLeagues: [], history };
  // 使っていた重みをやめる晩は、理由を履歴にも残す(止めた設定・保存データの異常など)
  const stopped = (reasonJa) => [...history, ...(wasAdopted ? [{ at: nowIso, adopted: false, reasonJa }] : [])];
  if (!o.enabled) {
    const reasonJa = "オッズ無しの試合用の重みは、設定(NO_ODDS_WEIGHTS=off)で止めてあります。";
    return { ...base, reasonJa, history: stopped(reasonJa) };
  }
  // ---- 候補: 今夜の学習Bが交差検証を通していれば、その重み。そうでなければ、前の晩までの候補 ----
  const corpus = a && a.corpus;
  const tonight = (corpus && corpus.source === "full" && a.corpusPassed === true) ? pickLearnable(corpus.weights) : null;
  const tonightOk = !!(tonight && Object.keys(tonight).length && isSaneWeights(weightsWith(mainFull, tonight)));
  const keptRaw = (prev && prev.weights && Object.keys(pickLearnable(prev.weights)).length) ? pickLearnable(prev.weights) : null;
  const kept = (keptRaw && isSaneWeights(weightsWith(mainFull, keptRaw))) ? keptRaw : null; // 保存データが壊れていたら、候補として持ち越さない
  const values = tonightOk ? tonight : kept;
  const weightsFrom = tonightOk ? nowIso : ((prev && prev.weightsFrom) || null);
  const forward = forwardStats(records);
  if (!values) {
    const reasonJa = wasAdopted
      ? "保存してあったオッズ無しの試合用の重みが、使える形ではなくなっていたため、オッズの無い試合も、いまの重みに戻します。"
      : "過去試合で学んだ重み(前向きの交差検証を通ったもの)がまだ無いため、オッズの無い試合も、いまの重みのまま予想します。";
    return { ...base, forward, reasonJa, history: stopped(reasonJa) };
  }
  if (sameAsMain(mainFull, values)) {
    // 学習Bの重みが、今夜そのまま王者に採用された(= いまの重みと同じ)。分けて持つ意味が無いので、比べない
    return {
      ...base, forward, weights: values, weightsFrom, weightsTonight: tonightOk, sameAsMain: true,
      reasonJa: "過去試合で学んだ重みは、いまの重みと同じです(今夜の学習で、すべての試合用の重みとして採用済み)。オッズの無い試合も、同じ重みで予想します。",
      history: [...history, ...(wasAdopted ? [{ at: nowIso, adopted: false, reasonJa: "過去試合で学んだ重みが、いまの重みと同じになったため、分けて使うのをやめました。" }] : [])],
    };
  }
  const candFull = weightsWith(mainFull, values);
  const { leagues, ...bt } = yield* backtestGen(records, mainFull, candFull, (a && a.calibrationModel) || null);
  // リーグごとの安全弁(全体の関門とは別に、毎晩見直す。全体の関門の数字は、全部のリーグを入れたまま)
  const valve = blockedLeaguesOf(leagues, o);
  const gate = {
    ...bt, minN: o.minN, minGain: o.minGain, minZ: o.minZ, accTolPt: o.accTolPt,
    leaguesSeen: valve.seen, leaguesChecked: valve.checked, leaguesBlocked: valve.blocked.length, leagueMinN: o.leagueMinN, leagueBlockZ: o.leagueBlockZ,
  };
  const sg = (v) => `${v >= 0 ? "+" : ""}${v}`;
  const numbersJa = gate.n ? `オッズの無かった答え合わせ済みの${gate.n}試合で、対数損失 ${gate.mainLogLoss} → ${gate.candLogLoss}(改善 ${gate.gain}・z=${gate.z})・的中率 ${gate.accMainPct}% → ${gate.accCandPct}%(${sg(gate.accDeltaPt)}pt)` : "オッズの無かった答え合わせ済みの試合が、まだありません";
  let adopted, reasonJa;
  // これから起きた試合での比較は、候補で実際に予想を立てた試合(forward.used)だけで判定する
  const fu = forward.used;
  const worseFwd = fu.n >= o.forwardMinN && fu.z !== null && fu.z <= -o.minZ;
  if (wasAdopted) {
    const worseBack = gate.n >= o.minN && gate.z !== null && gate.z <= -o.minZ;
    adopted = !(worseBack || worseFwd);
    reasonJa = adopted
      ? `${numbersJa}。有意に悪くなっていないため、オッズの無い試合には、過去試合で学んだ重みを使い続けます。`
      : `${worseFwd ? `これから起きた試合での比較(過去試合で学んだ重みで予想した${fu.n}試合・改善 ${fu.gain}・z=${fu.z})で有意に悪い` : `${numbersJa}で有意に悪い`}ため、オッズの無い試合も、いまの重みに戻します。`;
  } else {
    const enough = gate.n >= o.minN;
    const passed = enough && gate.gain !== null && gate.gain >= o.minGain && gate.z !== null && gate.z >= o.minZ && gate.accDeltaPt !== null && gate.accDeltaPt >= -o.accTolPt;
    // 前に使っていたときの「これから起きた試合での成績」が有意に悪いあいだは、当てはめ直しの関門が通っても、始め直さない
    //   (戻した次の晩に、また使い始める、という行ったり来たりを防ぐ。その記録が古くなって窓から出るか、成績が持ち直すまで待つ)
    adopted = passed && !worseFwd;
    reasonJa = adopted
      ? `${numbersJa}。関門(${o.minN}試合以上・改善 ≥ ${o.minGain}・z ≥ ${o.minZ}・的中率 −${o.accTolPt}pt まで)を通ったため、次の予想から、オッズの無い試合には過去試合で学んだ重みを使います。`
      : (passed
        ? `${numbersJa}。関門は通っていますが、これまでに過去試合で学んだ重みで予想した${fu.n}試合の成績(これから起きた試合での比較: 改善 ${fu.gain}・z=${fu.z})が有意に悪いため、まだ使いません(オッズの無い試合も、いまの重みのまま)。`
        : enough
          ? `${numbersJa}。関門(改善 ≥ ${o.minGain}・z ≥ ${o.minZ}・的中率 −${o.accTolPt}pt まで)に届かないため、オッズの無い試合も、いまの重みのまま予想します。`
          : `${numbersJa}(判定に必要な ${o.minN}試合に達していません)。オッズの無い試合も、いまの重みのまま予想します。`);
  }
  // リーグごとの安全弁の説明(使う晩だけ、理由の文に足す)
  const valveJa = valve.blocked.length
    ? `ただし、リーグごとに見て、過去試合で学んだ重みのほうが悪かった${valve.blocked.length}リーグ(${o.leagueMinN}試合以上・z ≤ −${o.leagueBlockZ})では使いません(そのリーグは、いまの重みのまま)。`
    : `リーグごとに見て、過去試合で学んだ重みのほうが悪いリーグ(${o.leagueMinN}試合以上・z ≤ −${o.leagueBlockZ})は、ありませんでした(見たリーグ ${valve.checked})。`;
  const changed = adopted !== wasAdopted;
  return {
    ...base, adopted, since: adopted ? ((wasAdopted && prev.since) || nowIso) : null,
    weights: values, weightsFrom, weightsTonight: tonightOk, gate, forward, blockedLeagues: valve.blocked,
    reasonJa: adopted ? `${reasonJa}${valveJa}` : reasonJa,
    history: [...history, ...(changed ? [{ at: nowIso, adopted, reasonJa }] : [])],
  };
}

/** 日次の報告向けのまとめ(保存してある状態から) */
function summarizeState(s) {
  if (!s) return { available: false, adopted: false, reasonJa: "オッズ無しの試合用の重み(learn:weights:noodds)は、まだ保存されていません(v107 の最初の学習のあとに作られます)。" };
  return {
    available: true, adopted: s.adopted === true, evaluatedAt: s.evaluatedAt || null, since: s.since || null,
    weightsFrom: s.weightsFrom || null, weightsTonight: s.weightsTonight === true, keys: s.weights ? Object.keys(s.weights).length : 0,
    sameAsMain: s.sameAsMain === true,
    gate: s.gate || null, forward: s.forward || null,
    // リーグごとの安全弁: 候補を使わないリーグ(番号・名前・その比較の数字)
    blockedLeagues: Array.isArray(s.blockedLeagues) ? s.blockedLeagues : [],
    reasonJa: s.reasonJa || null, history: s.history || [],
  };
}

module.exports = {
  STATE_KEY, VERSION, DEFAULTS, optionsOf, isNoOddsRecord, pickLearnable, isUsableState, isBlockedLeague, weightsWith, sameAsMain,
  publishedMainProbs, altEntry, backtestGen, blockedLeaguesOf, forwardStats, evaluateGen, summarizeState,
};
