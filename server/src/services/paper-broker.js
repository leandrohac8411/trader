// server/src/services/paper-broker.js
// Conta de TREINO do bot: preços REAIS da Bybit (dados públicos), execução simulada aqui.
// Criada em 02/12/2026, quando a Bybit bloqueou o Demo Trading para a conta (restrição regulatória)
// e a chave da demo venceu. Mesma interface do bybit-demo.js, para o bot não precisar saber a diferença.
//
// Como executa (o mesmo modelo do backtest, só que vela de 1 minuto):
// - ordem a mercado: no último preço ± escorregão, taxa taker;
// - ordem limitada: se o preço já passou do limite ao enviar, executa na hora (taker, ao preço atual);
//   senão fica no livro e só preenche quando uma vela de 1 min (que começou depois do envio) PASSA do limite
//   (tocar não garante a fila). Taxa maker;
// - stop e alvo: primeira vela de 1 min que toca. Vela que toca os dois = stop. Abertura além do stop sai na
//   abertura (pior). Na vela do preenchimento, só o stop vale. Saídas pagam taker + escorregão.
//
// Gravação: só `syncAndSave()` (no começo da rodada do bot) e as funções que mudam a conta gravam.
// Leituras do painel (getEquity/getPositions) calculam em memória e não gravam: não brigam com a rodada.
import { readFileSync, writeFileSync, mkdirSync } from "./datafs.js";
import { getKlines } from "./bybit.js";
import { getInstrument as publicInstrument } from "./bybit-demo.js";

const DATA_DIR = new URL("../../data/", import.meta.url);
const FILE = new URL("paper-account.json", DATA_DIR);

export const FEES = {
  takerPct: Number(process.env.PAPER_TAKER_PCT ?? 0.055),
  makerPct: Number(process.env.PAPER_MAKER_PCT ?? 0.02),
  slipPct: Number(process.env.PAPER_SLIP_PCT ?? 0.02),
};
const MIN = 60_000;
const MAX_CLOSED = 300, MAX_EXECS = 600, MAX_ORDERS = 200;

// ─────────────────────────── estado ───────────────────────────
export function emptyAccount(startEquity = 100_000, now = Date.now()) {
  return { createdAt: now, startEquity, cash: startEquity, positions: {}, orders: [], closed: [], execs: [], seq: 0 };
}
export function loadAccount() {
  try { return JSON.parse(readFileSync(FILE, "utf8")); } catch { return null; }
}
function saveAccount(a) {
  try { mkdirSync(DATA_DIR, { recursive: true }); } catch { /* já existe */ }
  a.closed = a.closed.slice(-MAX_CLOSED);
  a.execs = a.execs.slice(-MAX_EXECS);
  a.orders = a.orders.filter((o) => o.status === "New").concat(a.orders.filter((o) => o.status !== "New").slice(-MAX_ORDERS));
  writeFileSync(FILE, JSON.stringify(a));
}
/** Cria a conta na primeira vez (com o saldo dado). Devolve a conta. */
export function ensureAccount(startEquity) {
  const a = loadAccount();
  if (a) return a;
  const fresh = emptyAccount(startEquity > 1 ? startEquity : Number(process.env.PAPER_START_EQUITY || 100_000));
  saveAccount(fresh);
  return fresh;
}
const account = () => loadAccount() || emptyAccount(Number(process.env.PAPER_START_EQUITY || 100_000));

// ─────────────────────────── núcleo puro (testável) ───────────────────────────
const dirOf = (side) => (side === "Buy" ? 1 : -1);
const fee = (price, qty, pct) => (price * qty * pct) / 100;

function exec(a, { symbol, side, price, qty, feeUsd, closedSize = 0, time }) {
  a.execs.push({ symbol, side, price, qty, fee: feeUsd, closedSize, execType: "Trade", time });
}

/** Abre (ou soma a) posição. O bot nunca soma, mas fica coerente se acontecer. */
export function openFill(a, { symbol, side, qty, price, maker, time, stopLoss = null, takeProfit = null }) {
  const f = fee(price, qty, maker ? FEES.makerPct : FEES.takerPct);
  a.cash -= f;
  const p = a.positions[symbol];
  if (p && p.side === side) {
    const size = p.size + qty;
    p.entry = (p.entry * p.size + price * qty) / size;
    p.size = size;
    p.fees += f;
  } else {
    a.positions[symbol] = { symbol, side, size: qty, entry: price, stopLoss, takeProfit, openedAt: time, fees: f, fillBarEnd: null };
  }
  exec(a, { symbol, side, price, qty, feeUsd: f, time });
  return a.positions[symbol];
}

/** Fecha a posição inteira em `price` (já com escorregão), taxa taker. Registra no closed-pnl. */
export function closeFill(a, { symbol, price, time, reason }) {
  const p = a.positions[symbol];
  if (!p) return null;
  const f = fee(price, p.size, FEES.takerPct);
  const gross = dirOf(p.side) * (price - p.entry) * p.size;
  a.cash += gross - f;
  const rec = { symbol, side: p.side, qty: p.size, entry: p.entry, exit: price, closedPnl: gross - f - p.fees, closedAt: time, openedAt: p.openedAt, reason };
  a.closed.push(rec);
  exec(a, { symbol, side: p.side === "Buy" ? "Sell" : "Buy", price, qty: p.size, feeUsd: f, closedSize: p.size, time });
  delete a.positions[symbol];
  return rec;
}

const slip = (price, side, sign = 1) => price * (1 + sign * dirOf(side) * FEES.slipPct / 100);

/**
 * Passa as velas de 1 min (em ordem) por ordens e posições de UM ativo. Muta a conta.
 * `candles` só fechadas; cada vela conta para ordens criadas antes do começo dela.
 */
export function processCandles(a, symbol, candles) {
  const list = [...candles].sort((x, y) => x.ts - y.ts);
  for (const c of list) {
    const end = c.ts + MIN;
    // 1) ordens limitadas no livro
    for (const o of a.orders) {
      if (o.symbol !== symbol || o.status !== "New" || c.ts < o.createdAt) continue;
      const through = o.side === "Buy" ? c.low < o.price : c.high > o.price;
      if (!through) continue;
      o.status = "Filled"; o.filledQty = o.qty; o.avgPrice = o.price; o.updatedAt = end;
      const p = openFill(a, { symbol, side: o.side, qty: o.qty, price: o.price, maker: true, time: end, stopLoss: o.stopLoss, takeProfit: o.takeProfit });
      p.openedAt = c.ts; // começou a valer nesta vela
      p.fillBarEnd = end;
    }
    // 2) stop e alvo
    const p = a.positions[symbol];
    if (!p || c.ts < p.openedAt) continue;
    const long = p.side === "Buy";
    const onFillBar = p.fillBarEnd === end;
    const hitStop = p.stopLoss != null && (long ? c.low <= p.stopLoss : c.high >= p.stopLoss);
    const hitTp = !onFillBar && p.takeProfit != null && (long ? c.high >= p.takeProfit : c.low <= p.takeProfit);
    if (hitStop) {
      // abriu além do stop (gap): sai na abertura, que é pior
      const gapped = !onFillBar && (long ? c.open < p.stopLoss : c.open > p.stopLoss);
      const px = gapped ? c.open : p.stopLoss;
      closeFill(a, { symbol, price: slip(px, p.side, -1), time: end, reason: "stop" });
    } else if (hitTp) {
      closeFill(a, { symbol, price: slip(p.takeProfit, p.side, -1), time: end, reason: "tp" });
    }
  }
}

/** Equity = caixa + resultado em aberto pelo último preço de cada ativo. */
export function equityOf(a, lastPrice = {}) {
  let eq = a.cash;
  for (const p of Object.values(a.positions)) {
    const px = lastPrice[p.symbol] ?? p.entry;
    eq += dirOf(p.side) * (px - p.entry) * p.size;
  }
  return eq;
}

// ─────────────────────────── preços (públicos, reais) ───────────────────────────
async function minuteCandles(symbol, from, now = Date.now()) {
  const out = [];
  let start = Math.floor(from / MIN) * MIN;
  for (let page = 0; page < 4 && start < now; page++) {
    const list = await getKlines({ symbol, interval: "1", limit: 1000, start, end: now });
    const closed = list.filter((c) => c.ts + MIN <= now && c.ts >= start);
    out.push(...closed);
    if (list.length < 1000 || !closed.length) break;
    start = closed.at(-1).ts + MIN;
  }
  return out;
}
async function lastPrice(symbol) {
  const list = await getKlines({ symbol, interval: "1", limit: 2 });
  return Number(list.at(-1)?.close);
}

/** Leva ordens e posições até agora. Muta a conta (não grava). */
async function sync(a, now = Date.now()) {
  const symbols = new Set([...Object.keys(a.positions), ...a.orders.filter((o) => o.status === "New").map((o) => o.symbol)]);
  a.synced ||= {};
  for (const s of symbols) {
    const starts = [a.positions[s]?.openedAt, ...a.orders.filter((o) => o.symbol === s && o.status === "New").map((o) => o.createdAt)].filter(Number.isFinite);
    const from = Math.max(a.synced[s] ?? 0, Math.min(...starts));
    const candles = await minuteCandles(s, from, now);
    processCandles(a, s, candles);
    if (candles.length) a.synced[s] = candles.at(-1).ts + MIN;
  }
  // ativo sem nada aberto não precisa de marcador
  for (const s of Object.keys(a.synced)) if (!symbols.has(s)) delete a.synced[s];
  return a;
}

/** Começo da rodada do bot: cria a conta se preciso, atualiza tudo e GRAVA. */
export async function syncAndSave({ startEquity } = {}) {
  const a = ensureAccount(startEquity);
  await sync(a);
  saveAccount(a);
  return a;
}

// ─────────────────────────── interface igual à do bybit-demo.js ───────────────────────────
export const demoConfigured = () => true;
export const isPaper = true;

export async function getEquity() {
  const a = await sync(account());
  const prices = {};
  for (const s of Object.keys(a.positions)) prices[s] = await lastPrice(s);
  return equityOf(a, prices);
}

export async function getPositions() {
  const a = await sync(account());
  const out = [];
  for (const p of Object.values(a.positions)) {
    const mark = await lastPrice(p.symbol);
    out.push({ symbol: p.symbol, side: p.side, size: p.size, entry: p.entry, markPrice: mark || null,
      unrealisedPnl: Number.isFinite(mark) ? dirOf(p.side) * (mark - p.entry) * p.size : 0,
      stopLoss: p.stopLoss, takeProfit: p.takeProfit });
  }
  return out;
}

export const getInstrument = (symbol) => publicInstrument(symbol);
export async function setLeverage() { /* sem margem na conta de treino */ }

export async function placeMarketOrder({ symbol, side, qty }) {
  const a = account();
  const px = await lastPrice(symbol);
  if (!(px > 0)) throw new Error("sem preço para executar");
  openFill(a, { symbol, side, qty: Number(qty), price: slip(px, side), maker: false, time: Date.now() });
  saveAccount(a);
  return { orderId: `paper-${++a.seq}` };
}

/** Limitada que já cruza ao ser enviada: executa ao preço atual com slippage, mas nunca pior que o limite. */
export function crossFillPrice(px, side, limit) {
  const s = slip(px, side);
  return side === "Buy" ? Math.min(s, limit) : Math.max(s, limit);
}

export async function placeLimitOrder({ symbol, side, qty, price, stopLoss, takeProfit }) {
  const a = account();
  const now = Date.now();
  const orderId = `paper-${++a.seq}-${now}`;
  const px = await lastPrice(symbol);
  const crosses = Number.isFinite(px) && (side === "Buy" ? px <= price : px >= price);
  const o = { orderId, symbol, side, qty: Number(qty), price: Number(price), stopLoss: stopLoss ?? null, takeProfit: takeProfit ?? null,
    createdAt: Math.ceil(now / MIN) * MIN, status: "New", filledQty: 0, avgPrice: null, updatedAt: now };
  if (crosses) {
    // o preço já passou do limite: executa na hora ao preço atual (taker), como na corretora
    const fill = crossFillPrice(px, side, o.price);
    openFill(a, { symbol, side, qty: o.qty, price: fill, maker: false, time: now, stopLoss: o.stopLoss, takeProfit: o.takeProfit });
    Object.assign(o, { status: "Filled", filledQty: o.qty, avgPrice: fill });
  }
  a.orders.push(o);
  saveAccount(a);
  return { orderId };
}

export async function getOrder({ orderId }) {
  const o = account().orders.find((x) => x.orderId === orderId);
  return o ? { status: o.status, filledQty: o.filledQty, avgPrice: o.avgPrice, updatedAt: o.updatedAt } : null;
}

export async function cancelOrder({ orderId }) {
  const a = account();
  const o = a.orders.find((x) => x.orderId === orderId);
  if (!o || o.status !== "New") return null;
  o.status = "Cancelled"; o.updatedAt = Date.now();
  saveAccount(a);
  return { orderId };
}

export async function setTradingStop({ symbol, stopLoss, takeProfit }) {
  const a = account();
  const p = a.positions[symbol];
  if (!p) throw new Error("sem posição");
  if (stopLoss != null) p.stopLoss = Number(stopLoss);
  if (takeProfit != null) p.takeProfit = Number(takeProfit);
  saveAccount(a);
  return {};
}

export async function closeMarket({ symbol }) {
  // leva até agora antes: se o stop ou o alvo bateu nos últimos minutos, vale ele, não o preço de agora
  const a = await sync(account());
  const p = a.positions[symbol];
  if (!p) { saveAccount(a); return null; }
  const px = await lastPrice(symbol);
  closeFill(a, { symbol, price: slip(px, p.side, -1), time: Date.now(), reason: "manual" });
  saveAccount(a);
  return {};
}

export async function getExecutions({ symbol, startTime = 0, limit = 100 }) {
  return account().execs.filter((e) => e.symbol === symbol && e.time >= startTime).slice(-limit);
}

export async function getClosedPnl({ symbol, limit = 20 }) {
  return account().closed.filter((c) => c.symbol === symbol).sort((x, y) => y.closedAt - x.closedAt).slice(0, limit)
    .map((c) => ({ symbol: c.symbol, side: c.side, qty: c.qty, entry: c.entry, exit: c.exit, closedPnl: c.closedPnl, closedAt: c.closedAt }));
}
