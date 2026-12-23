/**
 * server/learning/teamRatings.js
 * ------------------------------------------------
 * 2026年8月18日・v50「チームの地力レーティング」(利用者の選択①)。
 *
 * ■ なぜ必要か(第9次監査後の診断)
 *   従来のモデルは「直近の調子・得失点・順位の差」だけで予測しており、
 *   チームそのものの強さ(地力)のパラメータを持っていなかった。ホームの
 *   下駄(homeBase)も全クラブ共通の定数。そのため外れ理由の第1位が
 *   「直近フォームを重視しすぎた」(本番実測×66件)になっていた——
 *   フォーム以外に頼れる軸が無いからフォームに頼りすぎる。
 *
 * ■ 手法(Dixon-Coles 1997 の本来の形。サッカー予測の古典・標準)
 *   各チーム t に攻撃力 att_t と守備力 def_t を持たせ、
 *     λ(ホーム得点) = exp(mu + homeAdv + att_home − def_away)
 *     λ(アウェイ得点) = exp(mu + att_away − def_home)
 *   のポアソン尤度を、過去試合(15大会×5シーズン・時間減衰つき)で最大化する。
 *   ・勾配は解析形(∂NLL/∂θ = Σ(λ−k)×∂logλ/∂θ)なので高速・正確。
 *   ・識別性: att と def は毎反復で平均0に再センタリングする。
 *   ・過学習防止: L2正則化 + 出場試合数が閾値未満のチームは評価しない
 *     (レーティング無し=影響0。少ない試合からでっち上げない)。
 *
 * ■ 既存モデルへの組み込み(劣化禁止)
 *   レーティングから求めた「地力ベースの期待得点」λ̂H・λ̂A を、既存の
 *   特徴量アーキテクチャに2つの特徴量として渡す:
 *     ratingLambdaDiff = λ̂H − λ̂A(どちらが強いか)
 *     ratingLambdaSum  = (λ̂H + λ̂A) − 中心値(点の入りやすさ)
 *   重みは初期値0(=導入した瞬間は挙動が1ミリも変わらない)。過去試合での
 *   勾配学習と自前記録の学習が、実測でどれだけ信頼するかを決める。
 */

const breath = require("./breath"); // v106.1: 重い計算の合間に画面への返事をはさむ道具(計算の中身は変えない)

const RATINGS_KEY = "learn:ratings:v1";
/**
 * v60「地力ランキングの信頼性」(本番実測での欠陥への根治)
 * ------------------------------------------------------------------
 * v58で欧州カップ戦を学習対象に加えた結果、**カップ予選にしか出ないクラブ**が
 * データセットに大量に入った(評価対象 191→364チーム)。本番実測では
 * FCノアシェラン(デンマーク)が地力1位・強さ3.428となり、アーセナル(1.898)や
 * バイエルンを大きく上回るという、明らかに事実に反する順位が出ていた。
 *
 * 原因(合成データで再現・確認済み):
 *   ①出場8試合という下限が低すぎ、②その少数の試合の相手も同じく
 *   「予選しか出ていないクラブ」で固まっているため、**主要リーグと繋がっていない
 *   閉じた集団の中だけで数字が決まる**。弱い相手に大勝した記録だけが残り、
 *   その相手の弱さを測る材料がどこにも無いため、地力が青天井に膨らむ。
 *   (再現実験: 20試合を弱小相手に大勝したクラブが強さ3.397で1位になった。
 *    本番のノアシェラン3.428とほぼ同じ値。)
 *
 * 対処(2つとも統計的に正しい方向の修正であり、恣意的な調整ではない):
 *   ①**反復コア抽出**: 「評価対象チーム同士の試合」だけを数え直して下限を満たさない
 *     チームを外す、を変化が無くなるまで繰り返す。閉じた弱小集団は連鎖的に外れ、
 *     残るのは「十分な試合数で互いに繋がったクラブ」だけになる。
 *   ②**試合数に応じた収縮**: 勾配をチームごとの重み合計で割っている現在の形では、
 *     L2の係数も同じく割らなければ数式として整合しない(現状は実質「試合数が多い
 *     ほど強く正則化される」という逆向きになっていた)。基準値÷そのチームの重みを
 *     掛けることで、データが薄いチームほど平均へ強く引き戻される。
 *
 * 下限40試合の根拠: 1リーグ1シーズンは約38試合。つまり「この5シーズンのデータの中に
 * 1シーズンぶん以上の実績があるクラブだけを評価する」という意味であり、
 * 少数の試合から地力を断定しないための線引き(推測で埋めるよりも、評価しない)。
 */
const MIN_MATCHES_FOR_RATING = 40;  // これ未満のチームは評価しない(でっち上げ防止)
const CORE_MAX_ITERATIONS = 50;     // 反復コア抽出の安全上限(通常2〜4回で収束)
const RATING_SUM_CENTER = 2.6;      // ratingLambdaSum の中心値(平均的な総得点)

/**
 * 反復コア抽出(純関数)。「評価対象同士の試合」だけを数え直して下限未満を外す、を
 * 変化が無くなるまで繰り返す。返すのは評価対象チームIDの集合。
 */
function extractRatedCore(rows, minMatches) {
  let rated = new Set();
  for (const r of rows) { rated.add(r.homeId); rated.add(r.awayId); }
  const totalTeams = rated.size;
  const done = (set, counts, iterations) => ({
    rated: set, counts, iterations, droppedTotal: totalTeams - set.size,
  });
  for (let it = 0; it < CORE_MAX_ITERATIONS; it++) {
    const counts = new Map();
    for (const r of rows) {
      if (!rated.has(r.homeId) || !rated.has(r.awayId)) continue;
      counts.set(r.homeId, (counts.get(r.homeId) || 0) + 1);
      counts.set(r.awayId, (counts.get(r.awayId) || 0) + 1);
    }
    const next = new Set([...counts.entries()].filter(([, n]) => n >= minMatches).map(([id]) => id));
    if (next.size === rated.size) return done(next, counts, it + 1);
    rated = next;
    if (!rated.size) return done(rated, new Map(), it + 1);
  }
  return done(rated, new Map(), CORE_MAX_ITERATIONS);
}

/**
 * 過去試合からチーム別レーティングを学習する。
 * @param {Array} rows - {homeId, awayId, actualHomeGoals, actualAwayGoals, date} を含む行
 * @param {object} opts - { iterations, learningRate, l2, decayXiPerDay, nowMs }
 * @returns {{ available, byTeam, mu, homeAdv, matchesUsed, teamsRated, reasonJa }}
 */
// v71③: 時間減衰ξの既定値(1日あたり)。半減期に直すと約107日。
//   これまで固定だったが、xGブレンド率αと同じ門番方式(検証データで勝った値だけ採用)で
//   毎日の学習時に候補と比較されるようになった(modelTuning参照)。既定値も必ず候補に入る。
const XI_DEFAULT = 0.0065;

/**
 * v87①(2026年9月9日・利用者の選択「リーグ別ホームアドバンテージ」)
 * ------------------------------------------------------------------
 * これまでホームの下駄 homeAdv は全リーグ共通の1つの数字だった。実際には
 * ホームの強さはリーグごとに差がある(観客の圧・移動距離・環境など)ことが
 * サッカー統計では広く知られている。そこで
 *   λ(ホーム得点) = exp(mu + homeAdv + offset[リーグ] + att_home − def_away)
 * と、リーグ別のずれ offset を追加で学習できるようにした(opts.perLeagueHomeAdv)。
 *
 * 設計上の約束(劣化禁止・でっち上げ禁止):
 *  ・offset は「全体平均からのずれ」。毎反復で加重平均0に再センタリングし、
 *    平均は homeAdv が吸収する(att/defとmuの関係と同じ識別性の処理)。
 *  ・試合数の少ないリーグの offset は、チーム別レーティングと同じ
 *    「基準重み÷そのリーグの重み」型の収縮で強く0(=全体平均)へ引き戻す。
 *    少ないデータからリーグ特性を断定しない。
 *  ・リーグIDが無い行は offset の学習に参加しない(homeAdvのみに寄与)。
 *  ・採用は modelTuning 側の門番(検証データのLogLoss比較)が決める。
 *    検証で勝てなければこのモードは使われず、従来と完全に同一。
 */
function fitTeamRatings(rows, opts) {
  return breath.runSync(fitTeamRatingsGen(rows, opts));
}
/**
 * v106.1: fitTeamRatings の本体。試合 2048件ごとに切れ目(yield)がある。計算の中身・順番は以前の fitTeamRatings と同じ
 *   (答えは1ビットも変わらない)。学習の中では breath.runAsync(…Gen(…)) か yield* で使う(合間に画面への返事をはさめる)。
 */
function* fitTeamRatingsGen(rows, opts) {
  const o = opts || {};
  const usable = (rows || []).filter((r) => r
    && Number.isFinite(r.homeId) && Number.isFinite(r.awayId)
    && Number.isFinite(r.actualHomeGoals) && Number.isFinite(r.actualAwayGoals));
  if (usable.length < 300) {
    return { available: false, byTeam: {}, matchesUsed: usable.length, teamsRated: 0, reasonJa: `チームID付きの過去試合が${usable.length}件で、レーティング学習に必要な300件に達していません。` };
  }

  // ---- v57: xGブレンド(有効ゴール) ----
  //   g_eff = α×xG + (1−α)×実ゴール。xGが無い行は実ゴールのまま。
  //   α=0(既定)では従来と1ビットも変わらない(劣化禁止)。
  const xgAlpha = Number.isFinite(o.xgAlpha) ? Math.max(0, Math.min(1, o.xgAlpha)) : 0;
  const effGoals = (r) => {
    if (xgAlpha > 0 && Number.isFinite(r.xgH) && Number.isFinite(r.xgA)) {
      return [xgAlpha * r.xgH + (1 - xgAlpha) * r.actualHomeGoals,
              xgAlpha * r.xgA + (1 - xgAlpha) * r.actualAwayGoals];
    }
    return [r.actualHomeGoals, r.actualAwayGoals];
  };

  // 時間減衰の重み(古い試合ほど軽く)。既定値は XI_DEFAULT(v71で門番付き探索の候補になった)
  const xi = o.decayXiPerDay ?? XI_DEFAULT;
  const nowMs = o.nowMs ?? 0;
  const wOf = (r) => {
    if (!xi || !nowMs) return 1;
    const t = Date.parse(r.date);
    if (!Number.isFinite(t)) return 1;
    return Math.exp(-xi * Math.max(0, (nowMs - t) / 86400000));
  };

  // ---- v60: 反復コア抽出 ----
  //   「評価対象チーム同士の試合」だけを数え直して下限未満を外す、を収束まで繰り返す。
  //   主要リーグと繋がっていない閉じた集団(カップ予選だけの弱小クラブ群)は
  //   連鎖的に外れ、残るのは互いに十分繋がったクラブだけになる。
  const minMatches = Number.isFinite(o.minMatches) ? o.minMatches : MIN_MATCHES_FOR_RATING;
  const core = extractRatedCore(usable, minMatches);
  const rated = core.rated;
  const counts = core.counts;
  // 両チームとも評価対象の試合だけで学習する(片側不明の試合はレーティングを歪める)
  const train = usable.filter((r) => rated.has(r.homeId) && rated.has(r.awayId));
  if (train.length < 300) {
    return { available: false, byTeam: {}, matchesUsed: train.length, teamsRated: rated.size, reasonJa: `評価可能チーム同士の試合が${train.length}件で不足しています。` };
  }

  const att = new Map(), def = new Map();
  for (const id of rated) { att.set(id, 0); def.set(id, 0); }
  let mu = Math.log(1.35); // 平均的な1チームの得点の対数から開始
  let homeAdv = 0.2;
  const lr = o.learningRate ?? 0.1;
  const l2 = o.l2 ?? 0.02;
  const iterations = o.iterations ?? 150;
  let wRef = null; // v60: 収縮の基準となる標準的なチームの重み(初回反復で決める)

  // ---- v87①: リーグ別ホームアドバンテージのずれ offset[リーグ] ----
  //   perLeagueHomeAdv が真のときだけ学習する(既定は従来どおり=挙動不変)。
  // v87.1(監査での指摘③): リーグにも下限試合数を設ける。チーム別のminMatchesと同じ
  //   思想で、学習対象の試合が少なすぎるリーグはoffsetを学習しない(=全体値のまま)。
  //   収縮(リッジ)だけでは「1試合9-0のリーグ」でも有限のoffsetが残ることが監査の
  //   数値実験で確認されたため、少数の極端なスコアからリーグ特性を断定しない線を明示する。
  const perLeague = o.perLeagueHomeAdv === true;
  const minLeagueMatches = Number.isFinite(o.minLeagueMatches) ? o.minLeagueMatches : 50;
  const leagueOf = (r) => (Number.isFinite(r.leagueId) ? r.leagueId : null);
  const off = new Map(); // leagueId -> homeAdvからのずれ(平均0)
  if (perLeague) {
    const lgCount = new Map();
    for (const r of train) { const l = leagueOf(r); if (l !== null) lgCount.set(l, (lgCount.get(l) || 0) + 1); }
    for (const [l, n] of lgCount) { if (n >= minLeagueMatches) off.set(l, 0); }
  }
  let wLgRef = null; // 収縮の基準となる標準的なリーグの重み(中央値・初回反復で決める)

  let seen = 0; // v106.1: 切れ目を置く間隔を数えるだけ(計算には使わない)
  for (let iter = 0; iter < iterations; iter++) {
    const gAtt = new Map(), gDef = new Map(), wTeam = new Map();
    const gOff = new Map(), wLeague = new Map(); // v87①: リーグ別の勾配と重み合計
    let gMu = 0, gHome = 0, totalW = 0;
    for (const r of train) {
      if ((++seen & 2047) === 0) yield; // 切れ目(1試合ぶんを足し終えたところ)
      const w = wOf(r);
      totalW += w;
      // v87.1: 下限未満のリーグ(offに無い)はリーグ不明と同じ扱い=全体値のみに寄与
      const lg0 = perLeague ? leagueOf(r) : null;
      const lg = (lg0 !== null && off.has(lg0)) ? lg0 : null;
      const advL = homeAdv + (lg !== null ? off.get(lg) : 0); // v87①: リーグ別の下駄
      const lh = Math.exp(mu + advL + att.get(r.homeId) - def.get(r.awayId));
      const la = Math.exp(mu + att.get(r.awayId) - def.get(r.homeId));
      const [gH, gA] = effGoals(r); // v57: xGブレンド(α=0なら実ゴールそのもの)
      const dh = (lh - gH) * w; // ∂NLL/∂(logλH)
      const da = (la - gA) * w;
      gMu += dh + da;
      gHome += dh;
      if (lg !== null) {
        gOff.set(lg, (gOff.get(lg) || 0) + dh); // offset_l はそのリーグのホーム側勾配だけを受ける
        wLeague.set(lg, (wLeague.get(lg) || 0) + w);
      }
      gAtt.set(r.homeId, (gAtt.get(r.homeId) || 0) + dh);
      gAtt.set(r.awayId, (gAtt.get(r.awayId) || 0) + da);
      gDef.set(r.awayId, (gDef.get(r.awayId) || 0) - dh);
      gDef.set(r.homeId, (gDef.get(r.homeId) || 0) - da);
      wTeam.set(r.homeId, (wTeam.get(r.homeId) || 0) + w);
      wTeam.set(r.awayId, (wTeam.get(r.awayId) || 0) + w);
    }
    if (totalW <= 0) break;
    // ---- v60: 収縮の基準となる「標準的なチームの重み」(中央値)を一度だけ決める ----
    //   これを基準に、データの薄いチームほど強く平均へ引き戻す。
    if (wRef === null) {
      const vals = [...wTeam.values()].filter((v) => v > 0).sort((a, b) => a - b);
      wRef = vals.length ? vals[Math.floor(vals.length / 2)] : 1;
    }
    mu -= lr * (gMu / (2 * totalW));      // 全試合×2得点分の平均勾配
    homeAdv -= lr * (gHome / totalW);     // ホーム側のみの平均勾配
    // ---- v87①: リーグ別ずれの更新(チーム別レーティングと同じ収縮の型) ----
    if (perLeague && off.size) {
      if (wLgRef === null) {
        const lv = [...wLeague.values()].filter((v) => v > 0).sort((a, b) => a - b);
        wLgRef = lv.length ? lv[Math.floor(lv.length / 2)] : 1;
      }
      for (const lg of off.keys()) {
        const wl = Math.max(1e-9, wLeague.get(lg) || 0);
        const l2Lg = l2 * (wLgRef / wl); // 試合の少ないリーグほど強く0(全体平均)へ収縮
        off.set(lg, off.get(lg) - lr * ((gOff.get(lg) || 0) / wl + l2Lg * off.get(lg)));
      }
      // 識別性: offset の加重平均を0へ再センタリング(平均は homeAdv が吸収する)
      let sw = 0, swo = 0;
      for (const [lg, v] of off) { const wl = wLeague.get(lg) || 0; sw += wl; swo += wl * v; }
      if (sw > 0) {
        const mean = swo / sw;
        for (const lg of off.keys()) off.set(lg, off.get(lg) - mean);
        homeAdv += mean;
      }
      // 発散ガード(offset版): 壊れたら正直に学習失敗を返す
      for (const v of off.values()) {
        if (!Number.isFinite(v)) {
          return { available: false, byTeam: {}, matchesUsed: train.length, teamsRated: rated.size, reasonJa: "リーグ別ホームアドバンテージの学習が数値的に発散したため、結果を採用しません。" };
        }
      }
    }
    for (const id of rated) {
      // チームごとの勾配は「そのチームが関わった試合の重み合計」で平均する
      // (試合数の多いチームと少ないチームで学習の歩幅を揃える。標準的な正規化)
      const wt = Math.max(1e-9, wTeam.get(id) || 0);
      // v60: 勾配をwtで割るなら、L2の係数も同じくwtで割らないと数式として整合しない。
      //   基準(中央値)を掛けて、標準的な試合数のチームでは従来と同じ強さになるよう保つ。
      //   → データが薄いチームだけが、より強く平均へ収縮する(統計的に正しい向き)。
      const l2Eff = l2 * (wRef / wt);
      att.set(id, att.get(id) - lr * ((gAtt.get(id) || 0) / wt + l2Eff * att.get(id)));
      def.set(id, def.get(id) - lr * ((gDef.get(id) || 0) / wt + l2Eff * def.get(id)));
    }
    // 識別性: att/def を平均0へ再センタリング(ずれは mu が吸収する)
    const attMean = [...att.values()].reduce((s, v) => s + v, 0) / rated.size;
    const defMean = [...def.values()].reduce((s, v) => s + v, 0) / rated.size;
    for (const id of rated) { att.set(id, att.get(id) - attMean); def.set(id, def.get(id) - defMean); }
    mu += attMean - defMean;
    // 発散ガード: 数値が壊れたら打ち切って「学習失敗」を正直に返す
    if (!Number.isFinite(mu) || !Number.isFinite(homeAdv)) {
      return { available: false, byTeam: {}, matchesUsed: train.length, teamsRated: rated.size, reasonJa: "レーティング学習が数値的に発散したため、結果を採用しません。" };
    }
  }

  const byTeam = {};
  for (const id of rated) {
    const a = att.get(id), d = def.get(id);
    if (!Number.isFinite(a) || !Number.isFinite(d) || Math.abs(a) > 3 || Math.abs(d) > 3) continue; // 壊れた値は保存しない
    byTeam[id] = { att: Math.round(a * 1000) / 1000, def: Math.round(d * 1000) / 1000, n: counts.get(id) || 0 };
  }
  // ---- v87①: リーグ別ホームアドバンテージの出力(perLeagueHomeAdvのときだけ) ----
  //   保存するのは「homeAdv + ずれ」のリーグ別絶対値。|ずれ|>1(e倍で2.7倍超)は
  //   壊れた値として保存しない(そのリーグは全体値homeAdvで動く=安全側)。
  let homeAdvByLeague = null;
  if (perLeague && off.size) {
    homeAdvByLeague = {};
    for (const [lg, v] of off) {
      if (!Number.isFinite(v) || Math.abs(v) > 1) continue;
      homeAdvByLeague[lg] = Math.round((homeAdv + v) * 1000) / 1000;
    }
    if (!Object.keys(homeAdvByLeague).length) homeAdvByLeague = null;
  }
  return {
    available: Object.keys(byTeam).length >= 20,
    xgAlpha, // v57: 学習に使ったxGブレンド率(0=実ゴールのみ)
    byTeam, mu: Math.round(mu * 1000) / 1000, homeAdv: Math.round(homeAdv * 1000) / 1000,
    // v87①: リーグ別ホームアドバンテージ(perLeagueHomeAdv=false の日は null で従来と同一)
    homeAdvMode: perLeague ? "perLeague" : "global",
    homeAdvByLeague,
    matchesUsed: train.length, teamsRated: Object.keys(byTeam).length,
    // v60: 何を根拠に「評価できる」と判断したかを開示する(説明責任)
    minMatches, coreIterations: core.iterations, teamsDropped: Math.max(0, core.droppedTotal || 0),
    reasonJa: null,
  };
}

/**
 * レーティングから「地力ベースの期待得点」を求める。
 * どちらかのチームのレーティングが無ければ null(=特徴量0・影響なし)。
 * v87①: 第4引数 leagueId(任意)。リーグ別ホームアドバンテージが学習・採用
 * されている場合はそのリーグの値を使い、無ければ従来どおり全体値 homeAdv。
 * 既存の3引数呼び出し(対戦シミュレーション等・リーグ不明の場面)は挙動不変。
 */
function expGoalsFromRatings(ratings, homeId, awayId, leagueId) {
  if (!ratings || !ratings.available || !ratings.byTeam) return null;
  const h = ratings.byTeam[homeId], a = ratings.byTeam[awayId];
  if (!h || !a) return null;
  const perLeague = ratings.homeAdvByLeague;
  const adv = (perLeague && leagueId !== null && leagueId !== undefined && Number.isFinite(perLeague[leagueId]))
    ? perLeague[leagueId]
    : ratings.homeAdv;
  const lh = Math.exp(ratings.mu + adv + h.att - a.def);
  const la = Math.exp(ratings.mu + a.att - h.def);
  if (!Number.isFinite(lh) || !Number.isFinite(la)) return null;
  return { home: Math.round(lh * 100) / 100, away: Math.round(la * 100) / 100 };
}

module.exports = {
  RATINGS_KEY, MIN_MATCHES_FOR_RATING, CORE_MAX_ITERATIONS, RATING_SUM_CENTER,
  extractRatedCore, fitTeamRatings, fitTeamRatingsGen, expGoalsFromRatings, XI_DEFAULT,
};
