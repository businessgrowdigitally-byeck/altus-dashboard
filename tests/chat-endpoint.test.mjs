import assert from "node:assert/strict";
import { test } from "node:test";

// Run after NITRO_PRESET=vercel bun run build. Exercises the authenticated
// /api/chat path in the built artifact with Supabase and the Claude API
// (api.anthropic.com/v1/messages) stubbed via fetch — no real account, no real
// model call, no database writes.
// The stub must be installed before the artifact is imported, because the
// Supabase clients capture `fetch` when they are created.

const USER_ID = "00000000-0000-4000-8000-000000000001";
const calls = [];
/**
 * Resposta do Claude: "ok" (texto normal), "down" (fetch lança, como numa falha
 * de rede), "refusal" (recusa antes de qualquer texto) ou "refusal-mid" (recusa
 * depois de um pedaço de texto) ou "fallback-mid" (o modelo recusa no meio e
 * o fallback de servidor termina a resposta com outro modelo).
 */
let claudeMode = "ok";
/** Resposta de consume_chat_quota: "ok", "daily", "minute", "missing" (SQL não aplicado) ou "error". */
let quotaMode = "ok";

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
  if (url.pathname === "/rest/v1/rpc/consume_chat_quota") {
    if (quotaMode === "missing")
      return json({ code: "PGRST202", message: "Could not find the function" }, 404);
    if (quotaMode === "error") return json({ code: "XX000", message: "boom" }, 500);
    if (quotaMode === "daily")
      return json({ allowed: false, reason: "daily", used: 60, limit: 60 });
    if (quotaMode === "minute")
      return json({ allowed: false, reason: "minute", used: 3, limit: 60 });
    return json({ allowed: true, used: 1, limit: 60 });
  }
  if (url.pathname === "/rest/v1/user_data") {
    return json({
      data: {
        profile: { name: "Teste", goalWeight: 75 },
        transactions: [
          {
            id: "t1",
            type: "saida",
            value: 50,
            description: "Mercado",
            category: "Alimentação",
            date: "2026-10-20",
          },
        ],
        goalsMacro: [
          {
            id: "g1",
            name: "Chegar a 75kg",
            area: "Corpo & Saúde",
            currentValue: 80,
            targetValue: 75,
            unit: "kg",
          },
        ],
      },
    });
  }
  if (url.hostname === "api.anthropic.com" && url.pathname === "/v1/messages") {
    if (claudeMode === "down") throw new TypeError("fetch failed");
    if (claudeMode === "refusal") return claudeStream([], "refusal");
    if (claudeMode === "refusal-mid") return claudeStream(["Vamos ver"], "refusal");
    if (claudeMode === "fallback-mid") {
      return claudeStream(["Vamos ver"], "end_turn", ["Olá de novo", ", tudo certo"]);
    }
    return claudeStream(["Olá", ", tudo certo"], "end_turn");
  }
  return realFetch(input, init);
};

/** Streaming no formato de eventos do Claude (Messages API com stream: true). */
function claudeStream(texts, stopReason, afterFallback = []) {
  const events = [
    [
      "message_start",
      {
        type: "message_start",
        message: {
          id: "msg_test",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-5-5",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: {
            input_tokens: 120,
            output_tokens: 1,
            cache_read_input_tokens: 900,
            cache_creation_input_tokens: 0,
          },
        },
      },
    ],
  ];
  if (texts.length) {
    events.push([
      "content_block_start",
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    ]);
    for (const text of texts) {
      events.push([
        "content_block_delta",
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
      ]);
    }
    events.push(["content_block_stop", { type: "content_block_stop", index: 0 }]);
  }
  if (afterFallback.length) {
    // Recusa no meio: a API marca a troca de modelo com um bloco "fallback" e o
    // modelo seguinte escreve a resposta num bloco de texto novo.
    const fallback = {
      type: "fallback",
      from: { model: "claude-sonnet-5-5" },
      to: { model: "claude-opus-5-5" },
      trigger: { type: "refusal" },
    };
    events.push(
      ["content_block_start", { type: "content_block_start", index: 1, content_block: fallback }],
      ["content_block_stop", { type: "content_block_stop", index: 1 }],
      [
        "content_block_start",
        { type: "content_block_start", index: 2, content_block: { type: "text", text: "" } },
      ],
      ...afterFallback.map((text) => [
        "content_block_delta",
        { type: "content_block_delta", index: 2, delta: { type: "text_delta", text } },
      ]),
      ["content_block_stop", { type: "content_block_stop", index: 2 }],
    );
  }
  events.push(
    [
      "message_delta",
      {
        type: "message_delta",
        delta: { stop_reason: stopReason, stop_sequence: null },
        usage: { output_tokens: 7 },
      },
    ],
    ["message_stop", { type: "message_stop" }],
  );
  const sse = events
    .map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`)
    .join("");
  return new Response(sse, { headers: { "content-type": "text/event-stream" } });
}

const isClaude = (c) => c.url.startsWith("https://api.anthropic.com/v1/messages");

/** Lê o SSE no formato OpenAI que o navegador recebe (src/lib/ai/stream.ts). */
async function readOpenAiSse(response) {
  const raw = await response.text();
  const lines = raw.split("\n").filter((l) => l.startsWith("data: "));
  assert.equal(lines.at(-1), "data: [DONE]", "ends with data: [DONE]");
  return lines
    .slice(0, -1)
    .map((l) => JSON.parse(l.slice(6)).choices[0].delta.content)
    .join("");
}

// Guarda as linhas de log de uso (tokens) que o servidor escreve.
const usageLogs = [];
const realLog = console.log;
console.log = (...args) => {
  const line = args.join(" ");
  if (line.startsWith("[api/chat]")) usageLogs.push(line);
  else realLog(...args);
};

process.env.ANTHROPIC_API_KEY = "test-key";
const { default: app } = await import("../.vercel/output/functions/__server.func/index.mjs");

const post = (body, token = "good-token") =>
  app.fetch(
    new Request("http://localhost/api/chat", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    }),
    {},
  );

test("rejects an invalid session", async () => {
  const response = await post({ messages: [{ role: "user", content: "oi" }] }, "bad-token");
  assert.equal(response.status, 401);
});

test("rejects more messages than the limit", async () => {
  const messages = Array.from({ length: 25 }, (_, i) => ({
    role: i % 2 ? "assistant" : "user",
    content: `m${i}`,
  }));
  const response = await post({ messages });
  assert.equal(response.status, 400);
});

test("authenticated chat reads context on the server and streams the reply", async () => {
  calls.length = 0;
  const response = await post({
    messages: [{ role: "user", content: "Como estão minhas metas?" }],
    lang: "pt",
    today: "2026-10-26",
    // Ignored by the server: the context is always read under RLS.
    context: { injected: "IGNORE-ME" },
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/event-stream/);
  assert.equal(await readOpenAiSse(response), "Olá, tudo certo");

  const rest = calls.find((c) => c.url.includes("/rest/v1/user_data"));
  assert.ok(rest, "reads user_data on the server");
  assert.equal(rest.auth, "Bearer good-token", "reads with the user's own token (RLS)");
  assert.match(rest.url, new RegExp(`user_id=eq.${USER_ID}`));

  const claude = calls.find(isClaude);
  assert.ok(claude, "calls the Claude API");
  // O SDK 1.x envia a ANTHROPIC_API_KEY no cabeçalho Authorization.
  assert.equal(claude.auth, "Bearer test-key", "sends the server's ANTHROPIC_API_KEY");
  assert.match(claude.beta ?? "", /server-side-fallback-2026-07-01/);
  const payload = JSON.parse(claude.body);
  assert.equal(payload.model, "claude-sonnet-5-5");
  assert.equal(payload.max_tokens, 16000);
  assert.equal(payload.stream, true);
  assert.deepEqual(payload.output_config, { effort: "medium" });
  assert.equal(payload.fallbacks, "default");

  // System em dois blocos com cache: instruções fixas + dados do usuário.
  assert.equal(payload.system.length, 2);
  const [instructions, data] = payload.system;
  for (const block of payload.system) {
    assert.equal(block.type, "text");
    assert.deepEqual(block.cache_control, { type: "ephemeral" });
  }
  assert.match(instructions.text, /Você é o GOAT/);
  assert.doesNotMatch(instructions.text, /Chegar a 75kg/, "user data stays out of the fixed block");
  assert.match(data.text, /<dados_usuario>[\s\S]*<\/dados_usuario>/);
  assert.match(data.text, /Chegar a 75kg/);
  assert.match(data.text, /2026-10-26/);
  assert.doesNotMatch(JSON.stringify(payload), /IGNORE-ME/);
  assert.deepEqual(payload.messages, [{ role: "user", content: "Como estão minhas metas?" }]);

  // Uso de tokens registrado no log do servidor.
  const log = usageLogs.findLast((l) => l.includes(" chat "));
  assert.ok(log, "logs token usage");
  assert.match(log, /input_tokens=120/);
  assert.match(log, /output_tokens=7/);
  assert.match(log, /cache_read_input_tokens=900/);
});

test("briefing mode: no history needed, same auth/quota/context, short GOAT prompt", async () => {
  calls.length = 0;
  const response = await post({ mode: "briefing", lang: "en", today: "2026-10-26" });
  assert.equal(response.status, 200);
  assert.equal(await readOpenAiSse(response), "Olá, tudo certo");
  assert.ok(
    calls.some((c) => c.url.includes("/rest/v1/rpc/consume_chat_quota")),
    "counts toward the daily limit",
  );
  const payload = JSON.parse(calls.find(isClaude).body);
  const [instructions, data] = payload.system;
  assert.match(instructions.text, /RESUMO DA MANHÃ/);
  assert.match(instructions.text, /English/);
  assert.match(data.text, /<dados_usuario>/);
  assert.match(data.text, /Chegar a 75kg/);
  assert.deepEqual(data.cache_control, { type: "ephemeral" });
  assert.doesNotMatch(
    instructions.text,
    /altus-plan"?\s*\{/,
    "no plan-proposal format in the briefing",
  );
  assert.deepEqual(payload.messages, [
    { role: "user", content: "Escreva o resumo da manhã de hoje." },
  ]);
  assert.ok(usageLogs.some((l) => l.includes(" briefing ")), "logs briefing token usage");
});

test("briefing mode needs a valid session too", async () => {
  const response = await post({ mode: "briefing" }, "bad-token");
  assert.equal(response.status, 401);
});

test("a network failure calling Claude returns a JSON error, not the HTML error page", async () => {
  claudeMode = "down";
  try {
    const response = await post({ messages: [{ role: "user", content: "oi" }] });
    assert.equal(response.status, 502);
    assert.match(response.headers.get("content-type"), /application\/json/);
    const body = await response.json();
    assert.match(body.error, /conectar ao serviço de IA/);
  } finally {
    claudeMode = "ok";
  }
});

test("a refusal before any text returns a friendly JSON error in Portuguese", async () => {
  claudeMode = "refusal";
  try {
    const response = await post({ messages: [{ role: "user", content: "oi" }] });
    assert.equal(response.status, 502);
    assert.match(response.headers.get("content-type"), /application\/json/);
    assert.match((await response.json()).error, /O GOAT não pode responder a esse pedido/);
    assert.ok(usageLogs.at(-1).includes("stop=refusal"), "logs the refused call too");
  } finally {
    claudeMode = "ok";
  }
});

test("a refusal mid-reply keeps the text shown and explains why it stopped", async () => {
  claudeMode = "refusal-mid";
  try {
    const response = await post({ messages: [{ role: "user", content: "oi" }] });
    assert.equal(response.status, 200);
    const text = await readOpenAiSse(response);
    assert.match(text, /^Vamos ver/);
    assert.match(text, /O GOAT não pode responder a esse pedido/);
  } finally {
    claudeMode = "ok";
  }
});

test("a server-side fallback mid-reply separates the refused text from the new reply", async () => {
  claudeMode = "fallback-mid";
  try {
    const response = await post({ messages: [{ role: "user", content: "oi" }] });
    assert.equal(response.status, 200);
    assert.equal(
      await readOpenAiSse(response),
      "Vamos ver\n\n_(Recomeçando a resposta.)_\n\nOlá de novo, tudo certo",
    );
  } finally {
    claudeMode = "ok";
  }
});

test("a briefing after a mid-reply fallback keeps only the final model's text", async () => {
  claudeMode = "fallback-mid";
  try {
    const response = await post({ mode: "briefing", lang: "pt" });
    assert.equal(response.status, 200);
    assert.equal(await readOpenAiSse(response), "Olá de novo, tudo certo");
  } finally {
    claudeMode = "ok";
  }
});

test("a refused briefing is never stored: JSON error instead of text", async () => {
  claudeMode = "refusal-mid";
  try {
    const response = await post({ mode: "briefing", lang: "pt" });
    assert.equal(response.status, 502);
    assert.match((await response.json()).error, /O GOAT não pode responder/);
  } finally {
    claudeMode = "ok";
  }
});

const ask = () => post({ messages: [{ role: "user", content: "oi" }] });

test("counts the message with the user's own token and the server limits", async () => {
  calls.length = 0;
  const response = await ask();
  assert.equal(response.status, 200);
  await readOpenAiSse(response);
  const rpc = calls.find((c) => c.url.includes("/rest/v1/rpc/consume_chat_quota"));
  assert.ok(rpc, "quota checked");
  assert.equal(rpc.auth, "Bearer good-token");
  assert.deepEqual(JSON.parse(rpc.body), { p_daily_limit: 60, p_minute_limit: 8 });
});

test("over the daily limit: 429 with a clear message and no Claude call", async () => {
  quotaMode = "daily";
  calls.length = 0;
  try {
    const response = await ask();
    assert.equal(response.status, 429);
    const body = await response.json();
    assert.match(body.error, /limite de 60 mensagens do GOAT por hoje/);
    assert.equal(calls.some(isClaude), false, "no model call");
  } finally {
    quotaMode = "ok";
  }
});

test("too many messages in a minute: 429", async () => {
  quotaMode = "minute";
  calls.length = 0;
  try {
    const response = await ask();
    assert.equal(response.status, 429);
    assert.match((await response.json()).error, /Aguarde um minuto/);
    assert.equal(calls.some(isClaude), false, "no model call");
  } finally {
    quotaMode = "ok";
  }
});

test("before the SQL is applied the chat keeps working (no limit yet)", async () => {
  quotaMode = "missing";
  try {
    const response = await ask();
    assert.equal(response.status, 200);
    assert.equal(await readOpenAiSse(response), "Olá, tudo certo");
  } finally {
    quotaMode = "ok";
  }
});

test("an unexpected quota error fails closed", async () => {
  quotaMode = "error";
  calls.length = 0;
  try {
    const response = await ask();
    assert.equal(response.status, 500);
    assert.match((await response.json()).error, /verificar seu limite/);
    assert.equal(calls.some(isClaude), false, "no model call");
  } finally {
    quotaMode = "ok";
  }
});
