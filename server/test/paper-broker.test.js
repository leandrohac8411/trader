// Conta de treino: execução simulada com o mesmo modelo do backtest (vela de 1 min).
import test from "node:test";
import assert from "node:assert/strict";
import { emptyAccount, openFill, closeFill, processCandles, equityOf, FEES, crossFillPrice } from "../src/services/paper-broker.js";

const M = 60_000;
const c = (k, o, h, l, cl) => ({ ts: k * M, open: o, high: h, low: l, close: cl });
const order = (over) => ({ orderId: "o1", symbol: "X", side: "Buy", qty: 10, price: 100, stopLoss: 95, takeProfit: 110,
  createdAt: 1 * M, status: "New", filledQty: 0, avgPrice: null, ...over });

test("limitada: tocar o limite não preenche; passar dele preenche no limite com taxa de maker", () => {
  const a = emptyAccount(10_000);
  a.orders.push(order());
  processCandles(a, "X", [c(1, 101, 102, 100, 101)]); // tocou 100, não passou
  assert.equal(a.orders[0].status, "New");
  processCandles(a, "X", [c(2, 101, 101, 99.5, 100.5)]);
  assert.equal(a.orders[0].status, "Filled");
  assert.equal(a.orders[0].avgPrice, 100);
  assert.equal(a.positions.X.entry, 100);
  assert.ok(Math.abs(a.cash - (10_000 - 100 * 10 * FEES.makerPct / 100)) < 1e-9);
});

test("limitada: vela que começou antes do envio não conta", () => {
  const a = emptyAccount(10_000);
  a.orders.push(order({ createdAt: 5 * M }));
  processCandles(a, "X", [c(4, 101, 101, 90, 100)]);
  assert.equal(a.orders[0].status, "New");
});

test("na vela do preenchimento o alvo não vale, mas o stop vale", () => {
  const a = emptyAccount(10_000);
  a.orders.push(order());
  processCandles(a, "X", [c(1, 105, 111, 99, 104)]); // passou do limite e tocou o alvo na mesma vela
  assert.ok(a.positions.X, "não pode sair no alvo na vela do preenchimento");
  const b = emptyAccount(10_000);
  b.orders.push(order());
  processCandles(b, "X", [c(1, 101, 101, 94, 96)]); // preencheu e despencou até o stop
  assert.equal(b.positions.X, undefined);
  assert.equal(b.closed[0].reason, "stop");
});

test("stop e alvo: primeira vela que toca; tocar os dois = stop; abertura além do stop sai na abertura", () => {
  const mk = () => { const a = emptyAccount(10_000); openFill(a, { symbol: "X", side: "Buy", qty: 10, price: 100, maker: true, time: 0, stopLoss: 95, takeProfit: 110 }); return a; };
  const tp = mk(); processCandles(tp, "X", [c(1, 100, 104, 99, 103), c(2, 103, 110.5, 102, 110)]);
  assert.equal(tp.closed[0].reason, "tp");
  assert.ok(Math.abs(tp.closed[0].exit - 110 * (1 - FEES.slipPct / 100)) < 1e-9);
  const both = mk(); processCandles(both, "X", [c(1, 100, 111, 94, 100)]);
  assert.equal(both.closed[0].reason, "stop");
  const gap = mk(); processCandles(gap, "X", [c(1, 90, 91, 89, 90)]);
  assert.ok(gap.closed[0].exit < 90.01 && gap.closed[0].exit > 89.9, `saiu em ${gap.closed[0].exit}`);
});

test("resultado: caixa final = caixa inicial + closedPnl (as duas taxas incluídas)", () => {
  const a = emptyAccount(10_000);
  openFill(a, { symbol: "X", side: "Sell", qty: 2, price: 100, maker: true, time: 0, stopLoss: 105, takeProfit: 90 });
  const rec = closeFill(a, { symbol: "X", price: 90, time: 1, reason: "tp" });
  assert.ok(Math.abs(a.cash - (10_000 + rec.closedPnl)) < 1e-9);
  const expected = 2 * 10 - 100 * 2 * FEES.makerPct / 100 - 90 * 2 * FEES.takerPct / 100;
  assert.ok(Math.abs(rec.closedPnl - expected) < 1e-9);
  assert.equal(a.execs.length, 2);
  assert.deepEqual(a.positions, {});
});

test("equity soma o resultado em aberto pelo último preço", () => {
  const a = emptyAccount(10_000);
  openFill(a, { symbol: "X", side: "Buy", qty: 10, price: 100, maker: true, time: 0 });
  assert.ok(Math.abs(equityOf(a, { X: 103 }) - (a.cash + 30)) < 1e-9);
});

test("limitada que já cruza no envio: nunca executa pior que o limite", () => {
  assert.equal(crossFillPrice(0.2828, "Sell", 0.2828), 0.2828); // antes saía 0,28274344
  assert.equal(crossFillPrice(100, "Buy", 100), 100);
  assert.ok(Math.abs(crossFillPrice(101, "Sell", 100) - 101 * (1 - FEES.slipPct / 100)) < 1e-9); // preço melhor: fica com ele
});
