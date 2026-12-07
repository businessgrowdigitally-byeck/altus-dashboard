import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildCommandContext,
  COMMAND_CONTEXT_MAX_CHARS,
  financeCategories,
  weekdayPt,
} from "../src/lib/ai/command-context.ts";
import {
  canonicalCategory,
  checkToolUse,
  confirmationReply,
  dayLabel,
  formatBRL,
  isCalendarDate,
  transactionAction,
} from "../src/lib/ai/command.ts";

describe("command context", () => {
  it("has the local date, weekday, default + custom categories and the last 5 transactions", () => {
    const data = {
      customTaxonomy: { financeCategories: [{ id: "Freela" }, { id: "alimentação" }] },
      transactions: Array.from({ length: 8 }, (_, i) => ({
        id: `t${i}`,
        type: "saida",
        value: i + 1,
        description: `Compra ${i}`,
        category: "Outros",
        date: `2026-12-0${i + 1}`,
      })),
      goalsMacro: [{ name: "Não deve aparecer" }],
    };
    const ctx = JSON.parse(buildCommandContext(data, "2026-12-09"));
    assert.deepEqual(ctx.hoje, { data: "2026-12-09", diaDaSemana: "quarta-feira" });
    assert.deepEqual(ctx.categoriasFinancas.slice(-2), ["Outros", "Freela"]);
    assert.equal(ctx.categoriasFinancas.filter((c: string) => /alimenta/i.test(c)).length, 1);
    assert.deepEqual(
      ctx.ultimosLancamentos.map((t: { date: string }) => t.date),
      ["2026-12-08", "2026-12-07", "2026-12-06", "2026-12-05", "2026-12-04"],
    );
    assert.doesNotMatch(JSON.stringify(ctx), /Não deve aparecer/);
  });

  it("stays under 4000 characters even with large data", () => {
    const long = "x".repeat(1000);
    const data = {
      customTaxonomy: {
        financeCategories: Array.from({ length: 200 }, (_, i) => ({ id: `${long}${i}` })),
      },
      transactions: Array.from({ length: 500 }, () => ({
        description: long,
        category: long,
        date: "2026-12-01",
        value: 1,
      })),
    };
    const text = buildCommandContext(data, "2026-12-09");
    assert.ok(text.length < COMMAND_CONTEXT_MAX_CHARS, `${text.length}`);
    JSON.parse(text); // sem corte no meio
  });

  it("handles missing data", () => {
    assert.equal(weekdayPt("2026-12-06"), "domingo");
    assert.deepEqual(financeCategories(null).length, 7);
    JSON.parse(buildCommandContext(undefined, "2026-12-09"));
  });
});

describe("command validation and texts", () => {
  it("validates tool calls with the shared transaction schema", () => {
    const ok = {
      type: "saida",
      value: 60,
      description: "Mercado",
      category: "Alimentação",
      date: "2026-12-09",
    };
    assert.equal(checkToolUse({ name: "record_transaction", input: ok }).ok, true);
    for (const bad of [
      { ...ok, value: -1 },
      { ...ok, type: "gasto" },
      { ...ok, description: " " },
      { ...ok, date: "2026-02-31" },
      { ...ok, date: "ontem" },
    ]) {
      assert.equal(
        checkToolUse({ name: "record_transaction", input: bad }).ok,
        false,
        JSON.stringify(bad),
      );
    }
    assert.equal(
      checkToolUse({ name: "ask_clarification", input: { question: "Quanto?", options: [] } }).ok,
      true,
    );
    assert.equal(
      checkToolUse({
        name: "ask_clarification",
        input: { question: "Quanto?", options: ["a", "b", "c", "d", "e"] },
      }).ok,
      false,
    );
    assert.equal(checkToolUse({ name: "delete_everything", input: {} }).ok, false);
    assert.equal(isCalendarDate("2028-02-29"), true);
  });

  it("formats money, days and the confirmation in pt-BR", () => {
    assert.equal(formatBRL(1234.5), "R$ 1.234,50");
    assert.equal(dayLabel("2026-12-09", "2026-12-09"), "hoje");
    assert.equal(dayLabel("2026-12-08", "2026-12-09"), "ontem");
    assert.equal(dayLabel("2026-12-07", "2026-12-09"), "anteontem");
    assert.equal(dayLabel("2026-12-04", "2026-12-09"), "em 04/12");
    assert.equal(dayLabel("2025-12-30", "2026-01-05"), "em 30/12/2025");
    assert.equal(canonicalCategory("saude", ["Saúde", "Outros"]), "Saúde");
    assert.equal(canonicalCategory("Pets", ["Saúde"]), "Pets");

    const a = transactionAction(
      {
        type: "entrada",
        value: 4850.004,
        description: "Salário",
        category: "salário",
        date: "2026-12-08",
      },
      "id-1",
      "2026-12-09",
      ["Salário"],
    );
    assert.equal(a.payload.value, 4850);
    assert.equal(a.summary, "Entrada de R$ 4.850,00 em Salário, ontem");
    assert.equal(confirmationReply([a]), "Anotado: Entrada de R$ 4.850,00 em Salário, ontem.");
    assert.equal(confirmationReply([]), "");
  });
});
