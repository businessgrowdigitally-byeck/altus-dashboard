import { createFileRoute } from "@tanstack/react-router";
import { createClient } from "@supabase/supabase-js";
import Anthropic from "@anthropic-ai/sdk";
import { supabase, SUPABASE_URL, SUPABASE_ANON_KEY } from "@/lib/supabase";
import { AI_AGENT_ENABLED } from "@/lib/features";
import { normalizeLang } from "@/lib/ai/system-prompt";
import { quotaDecision, quotaLimits } from "@/lib/ai/quota";
import { claudeErrorInfo } from "@/lib/ai/claude-errors";
import { buildCommandContext, financeCategories } from "@/lib/ai/command-context";
import {
  COMMAND_FAILED,
  COMMAND_MAX_TOKENS,
  COMMAND_MODEL,
  COMMAND_TEXT_MAX_CHARS,
  COMMAND_TOOLS,
  checkToolUse,
  commandSystem,
  confirmationReply,
  transactionAction,
  type AskClarificationInput,
  type CommandAction,
  type RecordTransactionInput,
} from "@/lib/ai/command";

/**
 * Barra do agente: transforma uma frase em ações validadas para o app aplicar.
 * O servidor NUNCA grava no user_data: só devolve as ações. O único registro
 * gravado é o log do comando em agent_commands, com o token do próprio usuário.
 */

const MAX_BODY_BYTES = 16 * 1_024; // o corpo é uma frase curta e poucos campos
/** A barra precisa ser rápida: sem resposta em 30 s, desiste (o SDK ainda tenta 2 vezes em falha de rede). */
const MODEL_TIMEOUT_MS = 30_000;

type CommandStatus = "done" | "clarify" | "failed";

type Usage = {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
};

type Outcome = {
  status: CommandStatus;
  transactions: RecordTransactionInput[];
  clarification: AskClarificationInput | null;
  /** Mensagem amigável quando falha. */
  failure?: string;
  /** Detalhe técnico para o log (nunca vai ao cliente). */
  error?: string;
};

export const Route = createFileRoute("/api/command")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const started = Date.now();
        if (!AI_AGENT_ENABLED) {
          return jsonResponse(
            { error: "O Agente IA é um add-on separado e não está ativo nesta versão." },
            403,
          );
        }

        // Autenticação: o cliente precisa provar quem é com o access token.
        // Nunca confiamos em user_id/context enviados pelo cliente.
        const authorization = request.headers.get("authorization") ?? "";
        const token = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
        if (!token) return jsonResponse({ error: "Sessão ausente. Faça login novamente." }, 401);

        const { data: userData, error: userError } = await supabase.auth.getUser(token);
        if (userError || !userData?.user) {
          return jsonResponse({ error: "Sessão inválida ou expirada. Faça login novamente." }, 401);
        }
        const userId = userData.user.id;

        const anthropicKey = process.env.ANTHROPIC_API_KEY;
        if (!anthropicKey) {
          return jsonResponse({ error: "ANTHROPIC_API_KEY não configurada no ambiente." }, 500);
        }

        // Lê e valida o corpo como texto para impor limite de tamanho antes do parse.
        const raw = await request.text();
        if (byteLength(raw) > MAX_BODY_BYTES) {
          return jsonResponse({ error: "Requisição grande demais." }, 400);
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          return jsonResponse({ error: "Payload inválido: JSON malformado." }, 400);
        }
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          return jsonResponse({ error: "Payload inválido: esperado um objeto." }, 400);
        }
        const body = parsed as { text?: unknown; mode?: unknown; today?: unknown; lang?: unknown };

        const text = typeof body.text === "string" ? body.text.trim() : "";
        if (!text || text.length > COMMAND_TEXT_MAX_CHARS) {
          return jsonResponse(
            {
              error: `Payload inválido: 'text' deve ter de 1 a ${COMMAND_TEXT_MAX_CHARS} caracteres.`,
            },
            400,
          );
        }
        if (body.mode !== "voice" && body.mode !== "text") {
          return jsonResponse(
            { error: 'Payload inválido: \'mode\' deve ser "voice" ou "text".' },
            400,
          );
        }
        const inputMode = body.mode;
        // A data local do usuário define "hoje" e as datas relativas ("ontem").
        const today =
          typeof body.today === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.today)
            ? body.today
            : new Date().toISOString().slice(0, 10);
        const lang = normalizeLang(body.lang);

        // Tudo abaixo usa o token do usuário: RLS garante que só a própria linha é visível.
        const userClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
          auth: { persistSession: false, autoRefreshToken: false },
          global: { headers: { Authorization: `Bearer ${token}` } },
        });

        // Limite de uso dos comandos, separado do chat (dia e minuto).
        const limits = quotaLimits(process.env, "command");
        const { data: quota, error: quotaError } = await userClient.rpc("consume_command_quota", {
          p_daily_limit: limits.daily,
          p_minute_limit: limits.minute,
        });
        const decision = quotaDecision(quota, quotaError, "command");
        if (decision.kind === "blocked" || decision.kind === "error") {
          return jsonResponse({ error: decision.message }, decision.status);
        }
        if (decision.kind === "not-installed") {
          console.warn(
            "[api/command] limite de uso inativo: rode supabase/agent-commands.sql (consume_command_quota)",
          );
        }

        const { data: row, error: rowError } = await userClient
          .from("user_data")
          .select("data")
          .eq("user_id", userId)
          .maybeSingle();
        if (rowError) {
          return jsonResponse(
            { error: "Não foi possível ler seus dados agora. Tente novamente." },
            500,
          );
        }
        const data = row?.data ?? {};
        const categories = financeCategories(data);
        const contextText = buildCommandContext(data, today);

        // Registra o comando como "pending" em paralelo com a chamada ao modelo;
        // se a função cair no meio, a linha fica como pending.
        const commandId = crypto.randomUUID();
        const pendingInsert = userClient
          .from("agent_commands")
          .insert({
            id: commandId,
            user_id: userId,
            input_text: text,
            input_mode: inputMode,
            model: COMMAND_MODEL,
            status: "pending",
          })
          .then(({ error }) => error);

        const usage: Usage = {
          input_tokens: 0,
          output_tokens: 0,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        };
        let outcome: Outcome;
        let httpStatus = 200;
        try {
          const client = new Anthropic({ apiKey: anthropicKey, timeout: MODEL_TIMEOUT_MS });
          outcome = await runCommand(client, text, commandSystem(contextText, lang), usage);
        } catch (err) {
          console.error("[api/command] falha ao chamar o Claude", err);
          const info = claudeErrorInfo(err);
          httpStatus = info.status;
          outcome = {
            status: "failed",
            transactions: [],
            clarification: null,
            failure: info.message,
            error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
          };
        }

        // Ações e textos montados pelo código, com ids do servidor.
        const actions: CommandAction[] =
          outcome.status === "failed"
            ? []
            : outcome.transactions.map((t) =>
                transactionAction(t, crypto.randomUUID(), today, categories),
              );
        const reply =
          outcome.status === "failed"
            ? (outcome.failure ?? COMMAND_FAILED.invalid)
            : [confirmationReply(actions), outcome.clarification?.question ?? ""]
                .filter(Boolean)
                .join(" ");
        const latencyMs = Date.now() - started;

        console.log(
          `[api/command] status=${outcome.status} model=${COMMAND_MODEL} actions=${actions.length} ` +
            `input_tokens=${usage.input_tokens} output_tokens=${usage.output_tokens} ` +
            `cache_read_input_tokens=${usage.cache_read_input_tokens} ` +
            `cache_creation_input_tokens=${usage.cache_creation_input_tokens} latency_ms=${latencyMs}`,
        );

        // Log do comando (com o token do usuário). Uma falha aqui não perde o comando.
        const insertError = await pendingInsert;
        if (insertError) {
          console.warn(
            "[api/command] não foi possível registrar o comando (rode supabase/agent-commands.sql?)",
            insertError,
          );
        } else {
          const { error: updateError } = await userClient
            .from("agent_commands")
            .update({
              status: outcome.status,
              actions,
              reply_text: reply,
              ...usage,
              latency_ms: latencyMs,
              error: outcome.error ?? null,
            })
            .eq("id", commandId);
          if (updateError)
            console.warn("[api/command] não foi possível atualizar o comando", updateError);
        }

        return new Response(
          JSON.stringify({
            commandId,
            status: outcome.status,
            actions,
            reply,
            ...(outcome.status === "clarify" && outcome.clarification
              ? { question: outcome.clarification.question, options: outcome.clarification.options }
              : {}),
            ...(httpStatus !== 200 ? { error: reply } : {}),
          }),
          { status: httpStatus, headers: { "Content-Type": "application/json" } },
        );
      },
    },
  },
});

/**
 * Chama o Claude e valida cada tool_use com Zod. Uma chamada inválida volta ao
 * modelo como tool_result com is_error, com uma única segunda chance.
 */
async function runCommand(
  client: Anthropic,
  text: string,
  system: Anthropic.TextBlockParam[],
  usage: Usage,
): Promise<Outcome> {
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: text }];
  const transactions: RecordTransactionInput[] = [];
  let clarification: AskClarificationInput | null = null;

  for (let attempt = 0; attempt < 2; attempt++) {
    // O Haiku 5.5 não tem fallback de servidor: sem o parâmetro `fallbacks`.
    const response = await client.messages.create({
      model: COMMAND_MODEL,
      max_tokens: COMMAND_MAX_TOKENS,
      output_config: { effort: "low" },
      tool_choice: { type: "auto" },
      tools: COMMAND_TOOLS,
      system,
      messages,
    });
    usage.input_tokens += response.usage.input_tokens;
    usage.output_tokens += response.usage.output_tokens;
    usage.cache_read_input_tokens += response.usage.cache_read_input_tokens ?? 0;
    usage.cache_creation_input_tokens += response.usage.cache_creation_input_tokens ?? 0;

    // stop_reason antes do conteúdo: recusa ou corte não viram ação.
    if (response.stop_reason === "refusal") {
      return failed(COMMAND_FAILED.refusal, "stop_reason=refusal");
    }
    if (response.stop_reason === "max_tokens") {
      return failed(COMMAND_FAILED.maxTokens, "stop_reason=max_tokens");
    }

    const toolUses = response.content.filter(
      (block): block is Anthropic.ToolUseBlock => block.type === "tool_use",
    );
    if (toolUses.length === 0) {
      return failed(
        COMMAND_FAILED.noAction,
        `sem chamada de ferramenta (stop_reason=${response.stop_reason})`,
      );
    }

    const results: Anthropic.ToolResultBlockParam[] = [];
    const errors: string[] = [];
    for (const block of toolUses) {
      const checked = checkToolUse(block);
      if (checked.ok) {
        if (checked.kind === "transaction") transactions.push(checked.input);
        else clarification ??= checked.input;
        results.push({
          type: "tool_result",
          tool_use_id: block.id,
          content: "Aceito. Não chame de novo.",
        });
      } else {
        errors.push(`${block.name}: ${checked.error}`);
        results.push({
          type: "tool_result",
          tool_use_id: block.id,
          is_error: true,
          content: `Entrada inválida (${checked.error}). Chame ${block.name} de novo só com os dados corrigidos.`,
        });
      }
    }

    if (errors.length === 0) {
      return {
        status: clarification ? "clarify" : "done",
        transactions,
        clarification,
      };
    }
    if (attempt === 1)
      return failed(COMMAND_FAILED.invalid, `tool_use inválido duas vezes: ${errors.join(" | ")}`);
    // Segunda chance: devolve a resposta inteira (com o raciocínio) e os resultados.
    messages.push({ role: "assistant", content: response.content });
    messages.push({ role: "user", content: results });
  }
  return failed(COMMAND_FAILED.invalid, "sem resultado");
}

function failed(failure: string, error: string): Outcome {
  return { status: "failed", transactions: [], clarification: null, failure, error };
}

function jsonResponse(body: { error: string }, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}
