// Avaliação real da barra do agente (/api/command) contra o Claude.
//
//   NITRO_PRESET=vercel bun run build
//   node tests/command-eval.mjs
//
// Só chama o modelo quando ANTHROPIC_API_KEY está definida (no ambiente ou no
// .env.local); sem a chave, avisa e sai sem erro. Cada frase custa uma chamada
// real (às vezes duas, na segunda chance). O Supabase é simulado via fetch:
// nenhuma conta real e nenhuma gravação no banco.
//
// Imprime a taxa de acerto, a lista de erros e o custo médio por comando.
// EVAL_CONCURRENCY (padrão 4) controla quantas frases rodam ao mesmo tempo.

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

if (!process.env.ANTHROPIC_API_KEY && existsSync(".env.local")) process.loadEnvFile(".env.local");
if (!process.env.ANTHROPIC_API_KEY) {
  console.log(
    "command-eval: ANTHROPIC_API_KEY não definida (nem no .env.local); avaliação real pulada.",
  );
  process.exit(0);
}
const ARTIFACT = new URL("../.vercel/output/functions/__server.func/index.mjs", import.meta.url);
if (!existsSync(ARTIFACT)) {
  console.error("command-eval: rode antes NITRO_PRESET=vercel bun run build");
  process.exit(1);
}

const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/command-phrases.json", import.meta.url), "utf8"),
);
const { today, customCategories, phrases } = fixture;

// Preço do claude-haiku-5-5 em US$ por milhão de tokens (prompts até 100K tokens).
// Confira em platform.claude.com/docs antes de usar o número para decidir algo.
const PRICE = { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 };

const USER_ID = "00000000-0000-4000-8000-000000000001";
/** Linha final de cada comando (o PATCH em agent_commands), por id. */
const logged = new Map();

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const req = new Request(input, init);
  const url = new URL(req.url);
  if (url.hostname === "api.anthropic.com") return realFetch(input, init);
  if (url.pathname === "/auth/v1/user") {
    return json({
      id: USER_ID,
      aud: "authenticated",
      role: "authenticated",
      email: "eval@example.com",
    });
  }
  if (url.pathname === "/rest/v1/rpc/consume_command_quota")
    return json({ allowed: true, used: 1, limit: 150 });
  if (url.pathname === "/rest/v1/user_data") {
    return json({
      data: {
        customTaxonomy: { financeCategories: customCategories.map((id) => ({ id, icon: "🏷️" })) },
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
          {
            id: "t3",
            type: "saida",
            value: 89.9,
            description: "Internet",
            category: "Moradia",
            date: "2026-12-03",
          },
        ],
      },
    });
  }
  if (url.pathname === "/rest/v1/agent_commands") {
    if (req.method === "PATCH") {
      const id = url.searchParams.get("id")?.replace(/^eq\./, "");
      logged.set(id, JSON.parse(init.body));
    }
    return new Response(null, { status: req.method === "POST" ? 201 : 204 });
  }
  throw new Error(`command-eval: chamada inesperada a ${req.url}`);
};

// Os logs da rota poluem a saída; os problemas aparecem no relatório.
console.log = () => {};
console.error = () => {}; // os erros de cada frase aparecem na lista de erros abaixo
const print = (...args) => process.stdout.write(args.join(" ") + "\n");

const { default: app } = await import(ARTIFACT);

function shift(days) {
  const d = new Date(today + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

/** Confere as ações devolvidas contra as esperadas, sem depender da ordem. */
function compare(expected, body) {
  const problems = [];
  const wantStatus = expected.clarify ? "clarify" : "done";
  if (body.status !== wantStatus) problems.push(`status ${body.status} (esperado ${wantStatus})`);
  const got = [...(body.actions ?? [])].map((a) => a.payload);
  if (got.length !== expected.actions.length) {
    problems.push(`${got.length} ações (esperadas ${expected.actions.length})`);
  }
  const remaining = [...got];
  for (const want of expected.actions) {
    const date = shift(want.daysAgo);
    const i = remaining.findIndex(
      (g) =>
        g.type === want.type &&
        Math.abs(g.value - want.value) < 0.005 &&
        want.category.includes(g.category) &&
        g.date === date,
    );
    if (i >= 0) remaining.splice(i, 1);
    else problems.push(`faltou ${want.type} ${want.value} ${want.category.join("|")} ${date}`);
  }
  for (const g of remaining) problems.push(`sobrou ${g.type} ${g.value} ${g.category} ${g.date}`);
  return problems;
}

async function run(phrase) {
  const started = Date.now();
  const response = await app.fetch(
    new Request("http://localhost/api/command", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer eval-token" },
      body: JSON.stringify({ text: phrase.text, mode: "text", today, lang: "pt" }),
    }),
    {},
  );
  const body = await response.json();
  const row = logged.get(body.commandId);
  return {
    phrase,
    body,
    httpStatus: response.status,
    latency: Date.now() - started,
    row,
    problems:
      response.status === 200 ? compare(phrase, body) : [`HTTP ${response.status}: ${body.error}`],
  };
}

const concurrency = Math.max(1, Number(process.env.EVAL_CONCURRENCY) || 4);
const results = [];
let next = 0;
await Promise.all(
  Array.from({ length: concurrency }, async () => {
    while (next < phrases.length) {
      const phrase = phrases[next++];
      results.push(await run(phrase));
      process.stderr.write(".");
    }
  }),
);
process.stderr.write("\n");
results.sort((a, b) => phrases.indexOf(a.phrase) - phrases.indexOf(b.phrase));

const cost = (row) =>
  row
    ? (row.input_tokens * PRICE.input +
        row.output_tokens * PRICE.output +
        row.cache_read_input_tokens * PRICE.cacheRead +
        row.cache_creation_input_tokens * PRICE.cacheWrite) /
      1e6
    : 0;
const withRow = results.filter((r) => r.row);
const avg = (f) => withRow.reduce((s, r) => s + f(r), 0) / Math.max(1, withRow.length);
const ok = results.filter((r) => r.problems.length === 0);
const failures = results.filter((r) => r.problems.length > 0);

print(
  `\nTaxa de acerto: ${ok.length}/${results.length} (${((100 * ok.length) / results.length).toFixed(1)}%)`,
);
print(
  `Custo médio por comando: US$ ${avg((r) => cost(r.row)).toFixed(6)} ` +
    `(tokens médios: entrada ${avg((r) => r.row.input_tokens).toFixed(0)}, ` +
    `cache lido ${avg((r) => r.row.cache_read_input_tokens).toFixed(0)}, ` +
    `cache gravado ${avg((r) => r.row.cache_creation_input_tokens).toFixed(0)}, ` +
    `saída ${avg((r) => r.row.output_tokens).toFixed(0)})`,
);
print(`Latência média: ${avg((r) => r.row.latency_ms).toFixed(0)} ms`);
if (failures.length) {
  print(`\nErros (${failures.length}):`);
  for (const r of failures) {
    print(`- "${r.phrase.text}"`);
    print(`    ${r.problems.join("; ")}`);
    print(`    resposta: ${r.body.reply ?? r.body.error}`);
  }
}
assert.ok(results.length === phrases.length);
