// server/src/services/broker.js
// Onde o bot executa. Padrão desde 02/12/2026: "paper" (conta de treino com preços reais da Bybit,
// execução simulada aqui), porque a Bybit bloqueou o Demo Trading para a conta. BOT_BROKER=bybit volta à demo.
import * as bybitDemo from "./bybit-demo.js";
import * as paper from "./paper-broker.js";

export const brokerName = (process.env.BOT_BROKER || "paper") === "bybit" ? "bybit-demo" : "paper";
export const broker = brokerName === "paper" ? paper : bybitDemo;
