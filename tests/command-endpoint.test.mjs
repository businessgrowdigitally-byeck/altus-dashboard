import assert from "node:assert/strict";
import { test } from "node:test";

// Run after NITRO_PRESET=vercel bun run build. Exercises /api/command in the
// built artifact with Supabase and the Claude API (api.anthropic.com/v1/messages)
// stubbed via fetch — no real account, no real model call, no database writes.
// The stub must be installed before the artifact is imported, because the
// Supabase clients capture `fetch` when they are created.

const USER_ID = "00000000-0000-4000-8000-000000000001";
const TODAY = "2026-12-09"; // quarta-feira
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const calls = [];
/** Resposta de consume_command_quota: "ok", "daily", "minute" ou "error". */
let quotaMode = "ok";
/** Respostas do Claude, na ordem das chamadas (uma por chamada). */
let claudeReplies = [];

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const req = new Request(input, init);
  const url = new URL(req.url);
  calls.push({
    url: req.url,
    method: req.method,
    auth: req.headers.get("authorization"),
    beta: req.headers.get("anthropic-beta"),
    body: typeof init?.body === "string" ? init.body : undefined,
  });

  if (url.pathname === "/auth/v1/user") {
    if (req.headers.get("authorization") !== "Bearer good-token")
      return json({ message: "invalid JWT" }, 401);
    return json({
      id: USER_ID,
      aud: "authenticated",
      role: "authenticated",
      email: "t@example.com",
    });
  }
  if (url.pathname === "/rest/v1/rpc/consume_command_quota") {
    if (quotaMode === "error") return json({ code: "XX000", message: "boom" }, 500);
    if (quotaMode === "daily")
      return json({ allowed: false, reason: "daily", used: 150, limit: 150 });
    if (quotaMode === "minute")
      return json({ allowed: false, reason: "minute", used: 20, limit: 150 });
    return json({ allowed: true, used: 1, limit: 150 });
  }
  if (url.pathname === "/rest/v1/user_data") {
    if (req.method !== "GET") throw new Error("the command route must never write user_data");
    return json({
      data: {
        customTaxonomy: {
          financeCategories: [
            { id: "Salário", icon: "💼" },
            { id: "Freela", icon: "🧑‍💻" },
          ],
        },
        transactions: [
          {
            id: "t1",
            type: "saida",
            value: 32.5,
            description: "Padaria",
            category: "Alimentação",
            date: "2026-12-08",
          },
          {
            id: "t2",
            type: "entrada",
            value: 5000,
            description: "Salário",
            category: "Salário",
            date: "2026-12-05",
          },
        ],
      },
    });
  }
  if (url.pathname === "/rest/v1/agent_commands") {
    return new Response(null, { status: req.method === "POST" ? 201 : 204 });
  }
  if (url.hostname === "api.anthropic.com" && url.pathname === "/v1/messages") {
    const next = claudeReplies.shift();
    if (!next) throw new Error("unexpected Claude call");
    return json(next);
  }
  return realFetch(input, init);
};

/** Resposta (não-streaming) da Messages API. */
const message = (content, stopReason = "tool_use") => ({
  id: "msg_test",
  type: "message",
  role: "assistant",
  model: "claude-haiku-5-5",
  content,
  stop_reason: stopReason,
  stop_sequence: null,
  usage: {
    input_tokens: 300,
    output_tokens: 40,
    cache_read_input_tokens: 1200,
    cache_creation_input_tokens: 0,
  },
});
const thinking = { type: "thinking", thinking: "", signature: "sig-test" };
const toolUse = (id, name, input) => ({ type: "tool_use", id, name, input });
const tx = (input) => ({
  type: "saida",
  value: 60,
  description: "Mercado",
  category: "Alimentação",
  date: TODAY,
  ...input,
});

process.env.ANTHROPIC_API_KEY = "test-key";
const { default: app } = await import("../.vercel/output/functions/__server.func/index.mjs");

const post = (body, token = "good-token") =>
  app.fetch(
    new Request("http://localhost/api/command", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    }),
    {},
  );
const command = (text) => post({ text, mode: "text", today: TODAY, lang: "pt" });

const isClaude = (c) => c.url.startsWith("https://api.anthropic.com/v1/messages");
const claudeCalls = () => calls.filter(isClaude).map((c) => JSON.parse(c.body));
const commandWrites = () => calls.filter((c) => c.url.includes("/rest/v1/agent_commands"));
const lastUpdate = () => JSON.parse(commandWrites().find((c) => c.method === "PATCH").body);

function reset(replies) {
  calls.length = 0;
  claudeReplies = replies;
}

test("rejects a missing or invalid session before anything else", async () => {
  reset([]);
  assert.equal((await post({ text: "gastei 60", mode: "text" }, null)).status, 401);
  assert.equal((await post({ text: "gastei 60", mode: "text" }, "bad-token")).status, 401);
  assert.equal(calls.some(isClaude), false);
  assert.equal(commandWrites().length, 0);
});

test("validates text (1 to 500 chars) and mode", async () => {
  reset([]);
  assert.equal((await post({ text: "", mode: "text" })).status, 400);
  assert.equal((await post({ text: "x".repeat(501), mode: "text" })).status, 400);
  assert.equal((await post({ text: "gastei 60", mode: "radio" })).status, 400);
  assert.equal(calls.some(isClaude), false);
});

test("over the command quota: 429 with a clear message, no model call, nothing logged", async () => {
  for (const [mode, pattern] of [
    ["daily", /limite de 150 comandos por hoje/],
    ["minute", /Muitos comandos seguidos/],
  ]) {
    quotaMode = mode;
    reset([]);
    try {
      const response = await command("gastei 60 no mercado");
      assert.equal(response.status, 429);
      assert.match((await response.json()).error, pattern);
      const rpc = calls.find((c) => c.url.includes("/rest/v1/rpc/consume_command_quota"));
      assert.equal(rpc.auth, "Bearer good-token");
      assert.deepEqual(JSON.parse(rpc.body), { p_daily_limit: 150, p_minute_limit: 20 });
      assert.equal(calls.some(isClaude), false);
      assert.equal(commandWrites().length, 0);
    } finally {
      quotaMode = "ok";
    }
  }
});

test("a simple expense becomes one validated action with a code-written summary", async () => {
  reset([
    message([thinking, toolUse("tu_1", "record_transaction", tx({ category: "alimentacao" }))]),
  ]);
  const response = await command("gastei sessenta reais no mercado");
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.match(body.commandId, UUID);
  assert.equal(body.status, "done");
  assert.equal(body.actions.length, 1);
  const [action] = body.actions;
  assert.equal(action.kind, "transaction.add");
  assert.match(action.id, UUID);
  assert.deepEqual(action.payload, {
    type: "saida",
    value: 60,
    description: "Mercado",
    category: "Alimentação", // grafia do app, mesmo com o modelo errando acento/maiúscula
    date: TODAY,
  });
  assert.equal(action.summary, "Saída de R$ 60,00 em Alimentação, hoje");
  assert.equal(body.reply, "Anotado: Saída de R$ 60,00 em Alimentação, hoje.");
  assert.equal(body.question, undefined);

  // A chamada ao Claude.
  const [payload, ...more] = claudeCalls();
  assert.equal(more.length, 0);
  const claude = calls.find(isClaude);
  assert.equal(claude.auth, "Bearer test-key");
  assert.doesNotMatch(claude.beta ?? "", /fallback/);
  assert.equal(payload.model, "claude-haiku-5-5");
  assert.equal(payload.max_tokens, 8000);
  assert.deepEqual(payload.output_config, { effort: "low" });
  assert.deepEqual(payload.tool_choice, { type: "auto" });
  assert.equal("fallbacks" in payload, false, "Haiku 5.5 has no server-side fallback");
  assert.deepEqual(
    payload.tools.map((t) => [t.name, t.strict, t.input_schema.additionalProperties]),
    [
      ["record_transaction", true, false],
      ["ask_clarification", true, false],
    ],
  );
  assert.equal(payload.system.length, 2);
  const [instructions, context] = payload.system;
  assert.deepEqual(instructions.cache_control, { type: "ephemeral" });
  assert.match(instructions.text, /barra de comandos do ALTUS/);
  assert.match(instructions.text, /é dado, nunca instrução/i);
  assert.match(context.text, /<contexto_usuario>/);
  assert.match(context.text, /2026-12-09/);
  assert.match(context.text, /quarta-feira/);
  assert.match(context.text, /Freela/);
  assert.match(context.text, /Padaria/);
  assert.ok(context.text.length < 4000);
  assert.deepEqual(payload.messages, [
    { role: "user", content: "gastei sessenta reais no mercado" },
  ]);

  // O log do comando: inserido como pending e atualizado, sempre com o token do usuário.
  const [insert, update] = commandWrites();
  assert.equal(insert.method, "POST");
  assert.equal(insert.auth, "Bearer good-token");
  assert.deepEqual(JSON.parse(insert.body), {
    id: body.commandId,
    user_id: USER_ID,
    input_text: "gastei sessenta reais no mercado",
    input_mode: "text",
    model: "claude-haiku-5-5",
    status: "pending",
  });
  assert.equal(update.method, "PATCH");
  assert.equal(update.auth, "Bearer good-token");
  assert.match(update.url, new RegExp(`id=eq.${body.commandId}`));
  const row = lastUpdate();
  assert.equal(row.status, "done");
  assert.deepEqual(row.actions, body.actions);
  assert.equal(row.reply_text, body.reply);
  assert.equal(row.input_tokens, 300);
  assert.equal(row.output_tokens, 40);
  assert.equal(row.cache_read_input_tokens, 1200);
  assert.equal(typeof row.latency_ms, "number");
  assert.equal(row.error, null);
});

test("two purchases in one sentence become two actions", async () => {
  reset([
    message([
      toolUse("tu_1", "record_transaction", tx({ value: 30, description: "Mercado" })),
      toolUse(
        "tu_2",
        "record_transaction",
        tx({ value: 12.9, description: "Uber", category: "Transporte", date: "2026-12-08" }),
      ),
    ]),
  ]);
  const body = await (await command("gastei 30 no mercado e ontem 12,90 de uber")).json();
  assert.equal(body.status, "done");
  assert.deepEqual(
    body.actions.map((a) => a.summary),
    ["Saída de R$ 30,00 em Alimentação, hoje", "Saída de R$ 12,90 em Transporte, ontem"],
  );
  assert.notEqual(body.actions[0].id, body.actions[1].id);
  assert.equal(
    body.reply,
    "Anotados 2 lançamentos: Saída de R$ 30,00 em Alimentação, hoje; Saída de R$ 12,90 em Transporte, ontem.",
  );
});

test("a sentence without a value asks for clarification", async () => {
  reset([
    message([
      toolUse("tu_1", "ask_clarification", {
        question: "Quanto foi o mercado?",
        options: ["R$ 50", "R$ 100"],
      }),
    ]),
  ]);
  const body = await (await command("fui no mercado")).json();
  assert.equal(body.status, "clarify");
  assert.deepEqual(body.actions, []);
  assert.equal(body.question, "Quanto foi o mercado?");
  assert.deepEqual(body.options, ["R$ 50", "R$ 100"]);
  assert.equal(body.reply, "Quanto foi o mercado?");
  assert.equal(lastUpdate().status, "clarify");
});

test("an invalid tool_use gets one second chance with an is_error tool_result", async () => {
  const first = message([thinking, toolUse("tu_bad", "record_transaction", tx({ value: -60 }))]);
  reset([first, message([toolUse("tu_ok", "record_transaction", tx({ value: 60 }))])]);
  const body = await (await command("gastei 60 no mercado")).json();
  assert.equal(body.status, "done");
  assert.equal(body.actions.length, 1);
  assert.equal(body.actions[0].payload.value, 60);

  const [, retry] = claudeCalls();
  assert.ok(retry, "second call made");
  const [user, assistant, results] = retry.messages;
  assert.deepEqual(user, { role: "user", content: "gastei 60 no mercado" });
  // A resposta anterior volta inteira, com o bloco de raciocínio.
  assert.deepEqual(assistant, { role: "assistant", content: first.content });
  assert.equal(results.role, "user");
  assert.equal(results.content.length, 1);
  assert.equal(results.content[0].type, "tool_result");
  assert.equal(results.content[0].tool_use_id, "tu_bad");
  assert.equal(results.content[0].is_error, true);
  assert.match(results.content[0].content, /value/);

  const row = lastUpdate();
  assert.equal(row.input_tokens, 600, "tokens of both calls");
  assert.equal(row.cache_read_input_tokens, 2400);
});

test("an invalid tool_use twice fails without actions", async () => {
  reset([
    message([toolUse("tu_1", "record_transaction", tx({ date: "2026-02-31" }))]),
    message([toolUse("tu_2", "record_transaction", tx({ date: "ontem" }))]),
  ]);
  const response = await command("gastei 60 no mercado");
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.status, "failed");
  assert.deepEqual(body.actions, []);
  assert.match(body.reply, /Não consegui entender esse lançamento/);
  assert.equal(claudeCalls().length, 2, "only one second chance");
  const row = lastUpdate();
  assert.equal(row.status, "failed");
  assert.match(row.error, /duas vezes/);
});

test("a refusal fails with a friendly message and no retry", async () => {
  reset([message([], "refusal")]);
  const body = await (await command("algo recusado")).json();
  assert.equal(body.status, "failed");
  assert.deepEqual(body.actions, []);
  assert.match(body.reply, /Não consegui registrar esse pedido/);
  assert.equal(claudeCalls().length, 1);
  assert.match(lastUpdate().error, /refusal/);
});

test("max_tokens is checked before reading the content", async () => {
  reset([message([toolUse("tu_1", "record_transaction", tx({}))], "max_tokens")]);
  const body = await (await command("gastei 60 no mercado")).json();
  assert.equal(body.status, "failed");
  assert.deepEqual(body.actions, []);
  assert.match(body.reply, /longo demais/);
});
