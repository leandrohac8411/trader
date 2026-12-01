// server/src/services/backtest.js
// Motor de backtest — função pura, sem rede.
// Mede a estratégia de consenso de duas formas:
//   1) simulação de trade  -> R-múltiplo, win-rate, expectativa, drawdown, curva de capital
//   2) retorno futuro       -> variação de preço N velas depois de cada sinal (calibra o %)

import { computeIndicators, evaluateBar, trendBiasSeries, DEFAULTS } from "./strategy.js";

const round = (n, p = 2) => (Number.isFinite(+n) ? Number(Number(n).toFixed(p)) : 0);
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);

// faixas de probabilidade (limites inferiores; a última vai até 100)
const BUCKET_EDGES = [50, 55, 60, 65, 70, 75, 80, 85, 90];

/**
 * @param {Array} candles velas ascendentes do timeframe operado
 * @param {object} [opts]
 * @param {Array|null} [opts.htfCandles] velas do timeframe maior (ascendentes) ou null
 * @param {number} [opts.warmup=60] primeira vela avaliada
 * @param {number} [opts.feePct=0.055] taxa por lado (%)
 * @param {number} [opts.slippagePct=0.02] slippage por lado (%)
 * @param {number} [opts.riskPerTradePct=1] risco por trade na curva de capital (%)
 * @param {number[]} [opts.forwardBars=[10,20,50]]
 * @param {{symbol?:string,interval?:string}} [opts.meta]
 * @param {number} [opts.rr1] [opts.rr2] [opts.lookback] ... (repassados à estratégia)
 */
/**
 * "Caos lateral" em cada vela do período maior: eficiência de 20 velas < erMax E ATR(14)% acima da
 * mediana das 180 velas anteriores. Só usa a vela k e as anteriores (sem olhar o futuro).
 * @returns {boolean[]}
 */
export function chopSeries(candles, erMax, { erPeriod = 20, atrPeriod = 14, volWindow = 180 } = {}) {
  const n = candles.length;
  const c = candles.map((x) => Number(x.close));
  const atrPct = new Array(n).fill(null);
  for (let k = atrPeriod; k < n; k++) {
    let sum = 0;
    for (let j = k - atrPeriod + 1; j <= k; j++) {
      const h = Number(candles[j].high), l = Number(candles[j].low), pc = c[j - 1];
      sum += Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
    }
    atrPct[k] = sum / atrPeriod / c[k];
  }
  const out = new Array(n).fill(false);
  for (let k = Math.max(erPeriod, atrPeriod + volWindow); k < n; k++) {
    let path = 0;
    for (let j = k - erPeriod + 1; j <= k; j++) path += Math.abs(c[j] - c[j - 1]);
    const er = path > 0 ? Math.abs(c[k] - c[k - erPeriod]) / path : 0;
    if (er >= erMax) continue;
    const w = atrPct.slice(k - volWindow, k).filter((v) => v != null).sort((a, b) => a - b);
    out[k] = w.length > 0 && atrPct[k] > w[w.length >> 1];
  }
  return out;
}

/**
 * ADX de Wilder (força da tendência, 0–100) em cada vela. Só usa a vela i e as anteriores.
 * @returns {(number|null)[]}
 */
export function adxSeries(candles, period = 14) {
  const n = candles.length;
  const out = new Array(n).fill(null);
  let tr = 0, pdm = 0, ndm = 0, adx = null;
  const dxs = [];
  for (let i = 1; i < n; i++) {
    const h = Number(candles[i].high), l = Number(candles[i].low), ph = Number(candles[i - 1].high), pl = Number(candles[i - 1].low), pc = Number(candles[i - 1].close);
    const up = h - ph, dn = pl - l;
    const t = Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
    const p = up > dn && up > 0 ? up : 0, m = dn > up && dn > 0 ? dn : 0;
    if (i <= period) { tr += t; pdm += p; ndm += m; continue; }
    tr = tr - tr / period + t; pdm = pdm - pdm / period + p; ndm = ndm - ndm / period + m;
    const pdi = tr ? (100 * pdm) / tr : 0, ndi = tr ? (100 * ndm) / tr : 0;
    const dx = pdi + ndi ? (100 * Math.abs(pdi - ndi)) / (pdi + ndi) : 0;
    if (adx == null) {
      dxs.push(dx);
      if (dxs.length === period) adx = dxs.reduce((a, b) => a + b, 0) / period;
    } else adx = (adx * (period - 1) + dx) / period;
    out[i] = adx;
  }
  return out;
}

const intervalMin = (tf) => (String(tf).toUpperCase() === "D" ? 1440 : String(tf).toUpperCase() === "W" ? 10080 : Number(tf));

/**
 * Alinha as velas do período maior pelo FECHAMENTO: runBacktest usa a vela maior quando ts <= ts da vela atual,
 * então, sem isso, uma vela de 1h às 10:00 enxergaria a vela diária de hoje inteira (fechamento do futuro).
 * Depois do ajuste, a vela diária só aparece na última vela de 1h do dia, que fecha junto com ela.
 */
export function alignHtfByClose(htfCandles, interval, htfInterval) {
  if (!Array.isArray(htfCandles)) return htfCandles ?? null;
  const shift = (intervalMin(htfInterval) - intervalMin(interval)) * 60_000;
  return htfCandles.map((c) => ({ ...c, ts: Number(c.ts) + shift }));
}

export function runBacktest(candles, opts = {}) {
  const {
    htfCandles = null,
    warmup = 60,
    feePct = 0.055,
    slippagePct = 0.02,
    riskPerTradePct = 1,
    forwardBars = [10, 20, 50],
    reentryCooldown = 10, // velas de espera para reentrar numa tendência que persiste
    // regras de saída — defaults calibrados na fase 3:
    //   gate de entrada em prob >= 85 (DEFAULTS.minProbEntry) + NÃO sair por sinal oposto.
    //   BE/trailing ficam disponíveis mas desligados (resultado misto no grid).
    exitOnReverse = false,
    breakevenAfterTp1 = false,
    trailAtr = null,
    singleTarget = false,
    // stop no empate: quando o preço andou X R a favor (máxima/mínima de uma vela FECHADA),
    // o stop vai para a entrada a partir da vela seguinte. Sem olhar o futuro dentro da vela.
    breakevenAtR = null,
    // corta a perda cedo (como o trader manual): vela FECHADA contra a posição com corpo >= X ATR
    // → o stop aproxima para o fechamento dela ± 0,5 ATR (só aperta, nunca afasta), a partir da vela seguinte.
    tightenOnAdverseAtr = null,
    // igual ao Ricardo (approval.js): não entra com stop a mais de X% da entrada. Sem isso, num crash
    // (10/10/2025) o simulador abria vendas com stop a 35% que ficavam meses abertas e travavam a moeda.
    maxStopPct = 15,
    // "sem caos lateral" (regime do repositório agiprolabs, testado em 16/11/2026): não abre quando o DIÁRIO
    // anda de lado (eficiência de 20 dias < X) E está agitado (ATR% acima da mediana dos 180 dias anteriores).
    // Usa as velas do período maior como vierem (na escola elas já chegam alinhadas pelo fechamento).
    skipChop = null,
    // "multidão lotada" (testado em 16/11/2026): não vende quando a média do funding das últimas 3 liquidações
    // está abaixo de 0,01% − X (vendidos pagando caro) e não compra quando está acima de 0,01% + X.
    // Precisa de `funding` ([{ts, rate}]); só usa liquidações até o fechamento da vela do sinal.
    fundingCrowd = null,
    funding = null,
    // "mercado parado" (testado em 18/11/2026): não abre quando o ADX(14) do próprio período está abaixo de X.
    skipLowAdx = null,
    // para a análise de lookahead: devolve a decisão de cada vela (sinal, score, stop, alvo, caos)
    collectSignals = false,
    // entrada com ordem LIMITADA (taxa de maker): no sinal da vela i, deixa uma ordem em close[i] ∓ X·ATR por até
    // N velas. Só conta como preenchida quando o preço PASSA do limite (tocar não garante a fila); se o alvo
    // chegar antes, cancela. Na vela do preenchimento, o stop vale, mas o alvo e o empate não (ordem dentro da vela).
    entryMode = "market",
    limitOffsetAtr = 0,
    limitWaitBars = 2,
    makerFeePct = 0.02,
    // alvo como ordem limitada (maker, sem slippage). O stop continua a mercado.
    tpMaker = false,
    meta = {},
  } = opts;

  const n = Array.isArray(candles) ? candles.length : 0;
  if (n < warmup + 30) {
    throw new Error(`Poucas velas para backtest (tem ${n}, precisa de ${warmup + 30}).`);
  }

  const stratOpts = pick(opts, [
    "emaFast", "emaSlow", "rsiPeriod", "atrPeriod", "stPeriod", "stMult",
    "rr1", "rr2", "lookback", "minProbEntry",
  ]);
  const ind = computeIndicators(candles, stratOpts);
  const atrArr = ind.atr;
  const open = candles.map((c) => Number(c.open ?? c.close ?? 0));
  const close = ind.close;
  const high = ind.high;
  const low = ind.low;

  // Viés HTF pré-calculado uma vez (evita recomputar EMA/RSI/MACD por vela → O(n²))
  const htfTs = htfCandles?.map((c) => Number(c.ts)) ?? null;
  const htfBiasArr = htfCandles
    ? trendBiasSeries(htfCandles.map((c) => Number(c.close)))
    : null;

  // ── passo 1: avalia TODA vela uma vez (usado pelos dois modos) ──────────────
  const evAll = new Array(n).fill(null);
  const chopHtf = skipChop && htfCandles ? chopSeries(htfCandles, skipChop) : null;
  const chopAt = new Array(n).fill(false);
  // média do funding conhecido no fechamento de cada vela (3 últimas liquidações)
  const fundAvg = new Array(n).fill(null);
  if (fundingCrowd != null && Array.isArray(funding) && funding.length >= 3 && n > 1) {
    const step = Number(candles[1].ts) - Number(candles[0].ts);
    const fs = funding.map((f) => ({ ts: Number(f.ts), rate: Number(f.rate) })).sort((a, b) => a.ts - b.ts);
    let fp = -1;
    for (let i = 0; i < n; i++) {
      const closeTs = Number(candles[i].ts) + step;
      while (fp + 1 < fs.length && fs[fp + 1].ts <= closeTs) fp++;
      if (fp >= 2) fundAvg[i] = (fs[fp].rate + fs[fp - 1].rate + fs[fp - 2].rate) / 3;
    }
  }
  const adxArr = skipLowAdx ? adxSeries(candles) : null;
  const flat = (i) => !!adxArr && adxArr[i] != null && adxArr[i] < skipLowAdx;
  const crowded = (i, signal) => {
    const f = fundAvg[i];
    if (f == null) return false;
    return signal === "LONG" ? f > 0.0001 + fundingCrowd : f < 0.0001 - fundingCrowd;
  };
  let hPtr = -1;
  for (let i = warmup; i < n; i++) {
    let htfBias = null;
    if (htfTs) {
      while (hPtr + 1 < htfTs.length && htfTs[hPtr + 1] <= Number(candles[i].ts)) hPtr++;
      if (hPtr >= 54) htfBias = htfBiasArr[hPtr];
      if (chopHtf && hPtr >= 0) chopAt[i] = chopHtf[hPtr];
    }
    evAll[i] = evaluateBar(candles, ind, i, { ...stratOpts, htfBias });
  }
  const signalLog = collectSignals
    ? evAll.map((ev, i) => (ev ? { i, signal: ev.signal, probability: ev.probability, stop: ev.levels?.stop ?? null, tp1: ev.levels?.tp1 ?? null, chop: chopAt[i], funding: fundAvg[i], adx: adxArr ? adxArr[i] : null } : null)).filter(Boolean)
    : undefined;

  // ── passo 2: retorno futuro por sinal (usa o sinal BRUTO do consenso, sem gate,
  //    para que todas as faixas de probabilidade apareçam na calibração) ─────────
  const fwdSamples = [];
  for (let i = warmup; i < n; i++) {
    const ev = evAll[i];
    const rs = ev?.rawSignal ?? ev?.signal;
    if (!ev || rs === "NEUTRAL" || !rs) continue;
    const dir = rs === "LONG" ? 1 : -1;
    const fwd = {};
    for (const k of forwardBars) {
      fwd[k] = i + k < n ? round(dir * (close[i + k] / close[i] - 1) * 100, 4) : null;
    }
    fwdSamples.push({ i, probability: ev.probability, signal: rs, fwd });
  }

  // ── passo 3: simulação de trade ────────────────────────────────────────────
  const takerSide = feePct + slippagePct;
  const limitEntry = entryMode === "limit";
  const trades = [];
  let pos = null;
  let pending = null; // ordem limitada esperando preenchimento
  let lastExit = -Infinity;
  let limitStats = { placed: 0, filled: 0, cancelledTp: 0, expired: 0 };

  for (let i = warmup; i < n - 1; i++) {
    const ev = evAll[i];
    const prev = evAll[i - 1];

    if (pending && !pos) {
      const p = pending;
      const tpHit = p.dir === 1 ? high[i] >= p.tp1 : low[i] <= p.tp1;
      const through = p.dir === 1 ? low[i] < p.limit : high[i] > p.limit;
      if (tpHit) { pending = null; lastExit = i; limitStats.cancelledTp++; }
      else if (through) {
        pending = null;
        limitStats.filled++;
        pos = { ...p.pos, entryIdx: i, entry: p.limit, risk: Math.abs(p.limit - p.pos.stop), fillBar: i };
      } else if (i - p.idx >= limitWaitBars) { pending = null; lastExit = i; limitStats.expired++; }
    }

    if (pos) {
      const j = i; // avalia a vela atual como candidata a saída

      // trailing stop (ratchet: só anda a favor)
      if (trailAtr) {
        const ts =
          pos.dir === 1
            ? close[j] - trailAtr * atrArr[j]
            : close[j] + trailAtr * atrArr[j];
        if (pos.dir === 1 ? ts > pos.stop : ts < pos.stop) {
          pos.stop = ts;
          pos.stopReason = "trail";
        }
      }

      const hitStop = pos.dir === 1 ? low[j] <= pos.stop : high[j] >= pos.stop;
      const hitTp2 = pos.dir === 1 ? high[j] >= pos.tp2 : low[j] <= pos.tp2;
      const hitTp1 = pos.dir === 1 ? high[j] >= pos.tp1 : low[j] <= pos.tp1;
      const reversed =
        exitOnReverse && ev && ev.signal !== "NEUTRAL" && ev.signal !== pos.signal;

      const onFillBar = pos.fillBar === i;
      // excursão (em R)
      const favExc = pos.dir === 1 ? high[j] - pos.entry : pos.entry - low[j];
      const advExc = pos.dir === 1 ? pos.entry - low[j] : high[j] - pos.entry;
      if (!onFillBar) pos.mfe = Math.max(pos.mfe, favExc / pos.risk);
      pos.mae = Math.max(pos.mae, (onFillBar ? (hitStop ? pos.risk : 0) : advExc) / pos.risk);

      let exitPrice = null;
      let reason = null;
      if (hitStop) {
        exitPrice = pos.stop;
        reason = pos.stopReason || "stop";
      } else if (onFillBar) {
        // vela do preenchimento: não se sabe se o alvo veio depois da entrada
      } else if (singleTarget && hitTp1) {
        exitPrice = pos.tp1;
        reason = "tp1";
      } else if (!singleTarget && hitTp2) {
        // alvo único (como o bot): o TP2 não existe. Com rr1 3 e rr2 2,5 ele ficava ANTES do alvo
        // e fechava como ganho em 2,5R trades que no bot seguiriam abertos.
        exitPrice = pos.tp2;
        reason = "tp2";
      } else if (hitTp1 && !breakevenAfterTp1) {
        exitPrice = pos.tp1;
        reason = "tp1";
      } else if (hitTp1 && breakevenAfterTp1 && !pos.beMoved) {
        // toca o TP1 → trava o stop no preço de entrada e deixa correr até o TP2
        pos.stop = pos.entry;
        pos.beMoved = true;
        pos.stopReason = "be";
      } else if (reversed) {
        exitPrice = close[j];
        reason = "reverse";
      }
      if (exitPrice == null && breakevenAtR && !pos.beMoved && pos.mfe >= breakevenAtR) {
        pos.stop = pos.entry;
        pos.beMoved = true;
        pos.stopReason = "be";
      }
      if (exitPrice == null && !onFillBar && tightenOnAdverseAtr && atrArr[j] > 0) {
        const body = pos.dir * (close[j] - open[j]); // negativo = vela contra
        if (-body >= tightenOnAdverseAtr * atrArr[j]) {
          const tight = close[j] - pos.dir * 0.5 * atrArr[j];
          if (pos.dir === 1 ? tight > pos.stop : tight < pos.stop) {
            pos.stop = tight;
            pos.stopReason = "cut";
          }
        }
      }

      if (exitPrice != null) {
        const grossR = (pos.dir * (exitPrice - pos.entry)) / pos.risk;
        const grossPnlPct = pos.dir * (exitPrice / pos.entry - 1) * 100;
        const riskPct = (pos.risk / pos.entry) * 100;
        const costPct = (pos.maker ? makerFeePct : takerSide) + (reason === "tp1" && tpMaker ? makerFeePct : takerSide);
        const netR = grossR - costPct / riskPct;
        const netPnlPct = grossPnlPct - costPct;
        trades.push({
          entryIdx: pos.entryIdx,
          exitIdx: j,
          dir: pos.dir === 1 ? "LONG" : "SHORT",
          entry: round(pos.entry, 6),
          exit: round(exitPrice, 6),
          stop: round(pos.stop, 6),
          initStop: round(pos.stop0, 6),
          reason,
          grossR: round(grossR, 3),
          netR: round(netR, 3),
          netPnlPct: round(netPnlPct, 3),
          barsHeld: j - pos.entryIdx,
          mae: round(pos.mae, 2),
          mfe: round(pos.mfe, 2),
          probability: pos.probability,
        });
        pos = null;
        lastExit = j;
      }
    }

    // abre numa TRANSIÇÃO de sinal, OU reentra numa tendência que persiste após
    // o cooldown (evita reentrar a cada vela na mesma tendência)
    const freshSignal = prev && prev.signal !== ev?.signal;
    const canReenter = i - lastExit >= reentryCooldown;
    if (
      !pos &&
      !pending &&
      i > lastExit &&
      ev &&
      ev.signal !== "NEUTRAL" &&
      ev.levels.stop != null &&
      (freshSignal || canReenter) &&
      !chopAt[i] &&
      !crowded(i, ev.signal) &&
      !flat(i)
    ) {
      const dir = ev.signal === "LONG" ? 1 : -1;
      const entry = limitEntry ? close[i] - dir * limitOffsetAtr * (atrArr[i] || 0) : open[i + 1];
      const risk = Math.abs(entry - ev.levels.stop);
      const sane = dir === 1 ? entry > ev.levels.stop && entry < ev.levels.tp1 : entry < ev.levels.stop && entry > ev.levels.tp1;
      if (limitEntry && !sane) { /* limite fora da faixa stop/alvo: não arma */ }
      else if (risk > 1e-9 && (!maxStopPct || (risk / entry) * 100 <= maxStopPct)) {
        const np = {
          entryIdx: i + 1,
          signal: ev.signal,
          dir,
          entry,
          stop: ev.levels.stop,
          stop0: ev.levels.stop, // stop da entrada (o `stop` pode andar: empate, trailing)
          tp1: ev.levels.tp1,
          tp2: ev.levels.tp2,
          risk,
          mae: 0,
          mfe: 0,
          probability: ev.probability,
          maker: limitEntry,
        };
        if (limitEntry) { pending = { idx: i, dir, limit: entry, tp1: ev.levels.tp1, pos: np }; limitStats.placed++; }
        else pos = np;
      }
    }
  }

  // ── passo 4: estatísticas de trade + curva de capital ─────────────────────
  const rs = trades.map((t) => t.netR);
  const wins = rs.filter((r) => r > 0);
  const losses = rs.filter((r) => r <= 0);
  const grossWin = wins.reduce((s, r) => s + r, 0);
  const grossLoss = Math.abs(losses.reduce((s, r) => s + r, 0));

  let equity = 1;
  const equityCurve = [1];
  let peak = 1;
  let maxDD = 0;
  for (const t of trades) {
    equity *= 1 + (t.netR * riskPerTradePct) / 100;
    equityCurve.push(round(equity, 5));
    peak = Math.max(peak, equity);
    maxDD = Math.max(maxDD, (peak - equity) / peak);
  }

  let maxConsecLoss = 0;
  let run = 0;
  for (const r of rs) {
    if (r <= 0) {
      run++;
      maxConsecLoss = Math.max(maxConsecLoss, run);
    } else run = 0;
  }

  const tradeStats = {
    n: trades.length,
    wins: wins.length,
    winRate: round(trades.length ? wins.length / trades.length : 0, 3),
    avgR: round(mean(rs), 3),
    expectancyR: round(mean(rs), 3),
    profitFactor: grossLoss > 0 ? round(grossWin / grossLoss, 2) : null,
    maxConsecLoss,
    avgBarsHeld: round(mean(trades.map((t) => t.barsHeld)), 1),
    totalReturnPct: round((equity - 1) * 100, 2),
    maxDrawdownPct: round(maxDD * 100, 2),
    equityCurve,
    byReason: countBy(trades.map((t) => t.reason)),
  };

  // ── passo 5: calibração (retorno futuro por faixa de probabilidade) ────────
  const calibration = [];
  for (let b = 0; b < BUCKET_EDGES.length; b++) {
    const lo = BUCKET_EDGES[b];
    const hi = b + 1 < BUCKET_EDGES.length ? BUCKET_EDGES[b + 1] : 101;
    const inBucket = fwdSamples.filter((s) => s.probability >= lo && s.probability < hi);
    const withF20 = inBucket.filter((s) => s.fwd[20] != null);
    const tradesInBucket = trades.filter(
      (t) => t.probability >= lo && t.probability < hi
    );
    calibration.push({
      range: `${lo}–${hi === 101 ? 100 : hi}`,
      n: inBucket.length,
      winRate: withF20.length
        ? round(withF20.filter((s) => s.fwd[20] > 0).length / withF20.length, 3)
        : null,
      avgFwd20Pct: withF20.length ? round(mean(withF20.map((s) => s.fwd[20])), 3) : null,
      trades: tradesInBucket.length,
      avgR: tradesInBucket.length
        ? round(mean(tradesInBucket.map((t) => t.netR)), 3)
        : null,
    });
  }

  const byForwardBar = {};
  for (const k of forwardBars) {
    const withK = fwdSamples.filter((s) => s.fwd[k] != null);
    byForwardBar[k] = {
      n: withK.length,
      winRate: withK.length
        ? round(withK.filter((s) => s.fwd[k] > 0).length / withK.length, 3)
        : null,
      avgReturnPct: withK.length ? round(mean(withK.map((s) => s.fwd[k])), 3) : null,
    };
  }

  return {
    ...(signalLog ? { signalLog } : {}),
    meta: {
      symbol: meta.symbol ?? null,
      interval: meta.interval ?? null,
      candles: n,
      from: candles[0]?.ts ? new Date(Number(candles[0].ts)).toISOString() : null,
      to: candles[n - 1]?.ts ? new Date(Number(candles[n - 1].ts)).toISOString() : null,
      htf: !!htfCandles,
      signals: fwdSamples.length,
      params: {
        ...DEFAULTS,
        ...stratOpts,
        feePct,
        slippagePct,
        riskPerTradePct,
        warmup,
        entry: { entryMode, limitOffsetAtr, limitWaitBars, makerFeePct, tpMaker, ...(limitEntry ? { limitStats } : {}) },
        exit: { exitOnReverse, breakevenAfterTp1, trailAtr, singleTarget, breakevenAtR, tightenOnAdverseAtr, maxStopPct },
        filters: { skipChop, fundingCrowd, skipLowAdx },
      },
    },
    trades: tradeStats,
    tradeList: trades,
    calibration,
    byForwardBar,
  };
}

// ─────────────────────────── grid de regras de saída ───────────────────────────
const GRID = {
  minProbEntry: [0, 75, 85],
  exitOnReverse: [false, true],
  breakevenAfterTp1: [false, true],
  trailAtr: [null, 2, 3],
  singleTarget: [false, true],
};

/**
 * Roda o backtest para várias combinações de saída e devolve o ranking por
 * expectativa (R/trade), preferindo variantes com amostra suficiente.
 * @returns {{ variants: Array, best: object|null, note: string|null, meta: object }}
 */
export function runGrid(candles, opts = {}) {
  const { minTrades = 12 } = opts;
  const base = pick(opts, [
    "htfCandles", "warmup", "feePct", "slippagePct", "riskPerTradePct",
    "reentryCooldown", "emaFast", "emaSlow", "rsiPeriod", "atrPeriod",
    "stPeriod", "stMult", "rr1", "rr2", "lookback", "meta",
  ]);

  const variants = [];
  for (const minProbEntry of GRID.minProbEntry) {
    for (const exitOnReverse of GRID.exitOnReverse) {
      for (const breakevenAfterTp1 of GRID.breakevenAfterTp1) {
        for (const trailAtr of GRID.trailAtr) {
          for (const singleTarget of GRID.singleTarget) {
            let r;
            try {
              r = runBacktest(candles, {
                ...base,
                minProbEntry,
                exitOnReverse,
                breakevenAfterTp1,
                trailAtr,
                singleTarget,
              });
            } catch {
              continue;
            }
            variants.push({
              params: { minProbEntry, exitOnReverse, breakevenAfterTp1, trailAtr, singleTarget },
              trades: r.trades.n,
              winRate: r.trades.winRate,
              expectancyR: r.trades.expectancyR,
              profitFactor: r.trades.profitFactor,
              totalReturnPct: r.trades.totalReturnPct,
              maxDrawdownPct: r.trades.maxDrawdownPct,
            });
          }
        }
      }
    }
  }

  variants.sort((a, b) => b.expectancyR - a.expectancyR);
  const eligible = variants.filter((v) => v.trades >= minTrades);
  const best = eligible[0] || variants[0] || null;
  const note = eligible.length
    ? null
    : `nenhuma variante atingiu ${minTrades} trades no período — 'best' é a de maior expectativa mesmo com amostra pequena`;

  return {
    variants,
    best,
    note,
    meta: {
      symbol: opts.meta?.symbol ?? null,
      interval: opts.meta?.interval ?? null,
      candles: candles.length,
      combos: variants.length,
      minTrades,
    },
  };
}

function pick(obj, keys) {
  const out = {};
  for (const k of keys) if (obj[k] != null) out[k] = obj[k];
  return out;
}
function countBy(arr) {
  const out = {};
  for (const x of arr) out[x] = (out[x] || 0) + 1;
  return out;
}
