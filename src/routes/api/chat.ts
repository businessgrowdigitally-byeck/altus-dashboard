import { createFileRoute } from "@tanstack/react-router";
import { createClient } from "@supabase/supabase-js";
import Anthropic from "@anthropic-ai/sdk";
import { supabase, SUPABASE_URL, SUPABASE_ANON_KEY } from "@/lib/supabase";
import { AI_AGENT_ENABLED } from "@/lib/features";
import { buildMentorContext } from "@/lib/ai/context";
import {
  buildBriefingSystemPrompt,
  buildMentorSystemPrompt,
  normalizeLang,
} from "@/lib/ai/system-prompt";
import { quotaDecision, quotaLimits } from "@/lib/ai/quota";
import {
  MAX_CHAT_MESSAGES as MAX_MESSAGES,
  MAX_CHAT_MESSAGE_CHARS as MAX_MESSAGE_CHARS,
} from "@/lib/ai/history";

const MAX_CONTEXT_CHARS = 256_000;

/** Modelo do GOAT e limites da resposta. */
const GOAT_MODEL = "claude-sonnet-5-5";
// No Sonnet 5.5 o raciocínio conta no mesmo limite que o texto: respostas longas
// (com bloco altus-plan) precisam de folga para não serem cortadas.
const MAX_OUTPUT_TOKENS = 16000;
/** Fallback de servidor: se o modelo recusar, a API tenta outro modelo na mesma chamada. */
const FALLBACK_BETA = "server-side-fallback-2026-07-01";

/** Textos mostrados à pessoa quando a resposta não termina normalmente. */
const REFUSAL_MESSAGE =
  "O GOAT não pode responder a esse pedido. Tente reformular a pergunta.";
const TRUNCATED_NOTE =
  "\n\n_(A resposta ficou longa demais e foi interrompida. Peça ao GOAT para continuar.)_";
const STREAM_FAILED_NOTE =
  "\n\n_(A conexão com o serviço de IA caiu no meio da resposta. Tente novamente.)_";
/** Separa o texto recusado do texto do modelo de fallback, no meio da resposta. */
const FALLBACK_NOTE = "\n\n_(Recomeçando a resposta.)_\n\n";
const MAX_BODY_BYTES = 1_024 * 1_024; // 1 MiB de texto cru

type ChatRole = "user" | "assistant";

export const Route = createFileRoute("/api/chat")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        if (!AI_AGENT_ENABLED) {
          return jsonResponse({ error: "O Agente IA é um add-on separado e não está ativo nesta versão." }, 403);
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

        const anthropicKey = process.env.ANTHROPIC_API_KEY;
        if (!anthropicKey) {
          return jsonResponse({ error: "ANTHROPIC_API_KEY não configurada no ambiente." }, 500);
        }

        // Lê e valida o corpo como texto para impor limite de tamanho antes do parse.
        const raw = await request.text();
        if (byteLength(raw) > MAX_BODY_BYTES) {
          return jsonResponse({ error: "Requisição grande demais. Reduza o contexto enviado." }, 400);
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

        const body = parsed as {
          messages?: unknown;
          lang?: unknown;
          /** Data local do usuário (AAAA-MM-DD); só define o "hoje" do contexto. */
          today?: unknown;
          /** "briefing": resumo da manhã do GOAT (sem histórico); padrão: chat. */
          mode?: unknown;
        };
        const briefing = body.mode === "briefing";

        // messages: array finito de {role, content} com limites de tamanho.
        // O resumo da manhã não tem conversa: o pedido é fixo, montado aqui.
        const messages = briefing
          ? [{ role: "user" as const, content: "Escreva o resumo da manhã de hoje." }]
          : isValidMessages(body.messages);
        if (!messages) {
          return jsonResponse(
            { error: "Payload inválido: 'messages' deve ser um array com até 24 mensagens de texto curtas." },
            400,
          );
        }

        // Contexto: lido NO SERVIDOR com o token do usuário (RLS garante que só
        // a própria linha é visível). `body.context` do navegador é ignorado.
        const userClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
          auth: { persistSession: false, autoRefreshToken: false },
          global: { headers: { Authorization: `Bearer ${token}` } },
        });

        // Limite de uso por pessoa (dia e minuto), contado no Supabase com o token
        // do próprio usuário. Só pedidos válidos chegam aqui e são contados.
        const limits = quotaLimits(process.env);
        const { data: quota, error: quotaError } = await userClient.rpc("consume_chat_quota", {
          p_daily_limit: limits.daily,
          p_minute_limit: limits.minute,
        });
        const decision = quotaDecision(quota, quotaError);
        if (decision.kind === "blocked" || decision.kind === "error") {
          return jsonResponse({ error: decision.message }, decision.status);
        }
        if (decision.kind === "not-installed") {
          console.warn(
            "[api/chat] limite de uso inativo: rode supabase/schema.sql (consume_chat_quota)",
          );
        }

        const { data: row, error: rowError } = await userClient
          .from("user_data")
          .select("data")
          .eq("user_id", userData.user.id)
          .maybeSingle();
        if (rowError) {
          return jsonResponse({ error: "Não foi possível ler seus dados agora. Tente novamente." }, 500);
        }
        const today = typeof body.today === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.today)
          ? body.today
          : new Date().toISOString().slice(0, 10);
        let contextText = JSON.stringify(buildMentorContext(row?.data ?? {}, today));
        if (contextText.length > MAX_CONTEXT_CHARS) contextText = contextText.slice(0, MAX_CONTEXT_CHARS);

        const lang = normalizeLang(body.lang);
        const systemPrompt = briefing
          ? buildBriefingSystemPrompt(lang, contextText)
          : buildMentorSystemPrompt(lang, contextText);

        const client = new Anthropic({ apiKey: anthropicKey });
        const stream = client.beta.messages.stream({
          model: GOAT_MODEL,
          max_tokens: MAX_OUTPUT_TOKENS,
          output_config: { effort: "medium" },
          betas: [FALLBACK_BETA],
          fallbacks: "default",
          system: systemPrompt,
          messages,
        });
        const mode = briefing ? "briefing" : "chat";

        // O resumo da manhã é curto e guardado no app: espera a resposta inteira
        // e só devolve texto que terminou normalmente (nunca um pedaço recusado).
        if (briefing) {
          let message: Anthropic.Beta.BetaMessage;
          try {
            message = await stream.finalMessage();
          } catch (err) {
            return modelErrorResponse(err);
          }
          logUsage(mode, message);
          if (message.stop_reason === "refusal") return jsonResponse({ error: REFUSAL_MESSAGE }, 502);
          if (message.stop_reason === "max_tokens") {
            return jsonResponse({ error: "O resumo da manhã não pôde ser gerado agora." }, 502);
          }
          // Depois de um fallback no meio da resposta, o começo recusado fica antes
          // do bloco "fallback": o resumo usa só o texto do modelo que terminou.
          const lastFallback = message.content.map((b) => b.type).lastIndexOf("fallback");
          const text = message.content
            .slice(lastFallback + 1)
            .map((block) => (block.type === "text" ? block.text : ""))
            .join("");
          return sseResponse(openAiStream([text]));
        }

        // Chat: espera o primeiro texto antes de responder. Assim um erro da API
        // ou uma recusa antes de qualquer texto ainda vira um erro JSON normal.
        const events = stream[Symbol.asyncIterator]();
        let first: string | null = null;
        try {
          while (first === null) {
            const next = await events.next();
            if (next.done) break;
            first = textOf(next.value);
          }
        } catch (err) {
          return modelErrorResponse(err);
        }
        if (first === null) {
          // A resposta acabou sem texto: recusa (já depois do fallback) ou vazia.
          let message: Anthropic.Beta.BetaMessage | null = null;
          try {
            message = await stream.finalMessage();
          } catch (err) {
            return modelErrorResponse(err);
          }
          logUsage(mode, message);
          if (message.stop_reason === "refusal") return jsonResponse({ error: REFUSAL_MESSAGE }, 502);
          return jsonResponse(
            { error: "O serviço de IA não devolveu resposta. Tente novamente." },
            502,
          );
        }

        const encoder = new TextEncoder();
        const sse = new ReadableStream<Uint8Array>({
          async start(controller) {
            const send = (text: string) => controller.enqueue(encoder.encode(openAiChunk(text)));
            send(first as string);
            try {
              for (;;) {
                const next = await events.next();
                if (next.done) break;
                // Fallback de servidor no meio da resposta: o modelo seguinte começa
                // do zero, então o texto novo não emenda com o que já foi mostrado.
                if (isFallbackStart(next.value)) {
                  send(FALLBACK_NOTE);
                  continue;
                }
                const text = textOf(next.value);
                if (text) send(text);
              }
              const message = await stream.finalMessage();
              logUsage(mode, message);
              // O texto já mostrado fica; a pessoa vê por que a resposta parou.
              if (message.stop_reason === "refusal") send(`\n\n_(${REFUSAL_MESSAGE})_`);
              else if (message.stop_reason === "max_tokens") send(TRUNCATED_NOTE);
            } catch (err) {
              if (!(err instanceof Anthropic.APIUserAbortError)) {
                console.error("[api/chat] falha no meio do streaming do Claude", err);
                send(STREAM_FAILED_NOTE);
              }
            }
            controller.enqueue(encoder.encode(SSE_DONE));
            controller.close();
          },
          cancel() {
            // A pessoa saiu da página: para de gerar (e de cobrar) a resposta.
            stream.abort();
          },
        });
        return sseResponse(sse);
      },
    },
  },
});

/** Fim do streaming no formato que o navegador já lê (src/lib/ai/stream.ts). */
const SSE_DONE = "data: [DONE]\n\n";

/** Um pedaço de texto no formato OpenAI que o src/lib/ai/stream.ts lê. */
function openAiChunk(text: string): string {
  return `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`;
}

function openAiStream(texts: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const text of texts) if (text) controller.enqueue(encoder.encode(openAiChunk(text)));
      controller.enqueue(encoder.encode(SSE_DONE));
      controller.close();
    },
  });
}

function sseResponse(body: ReadableStream<Uint8Array>): Response {
  return new Response(body, {
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
  });
}

/** Texto novo de um evento do streaming do Claude (só a resposta, nunca o raciocínio). */
function textOf(event: Anthropic.Beta.BetaRawMessageStreamEvent): string | null {
  return event.type === "content_block_delta" && event.delta.type === "text_delta"
    ? event.delta.text
    : null;
}

/** Início de um bloco "fallback": outro modelo assume a resposta a partir daqui. */
function isFallbackStart(event: Anthropic.Beta.BetaRawMessageStreamEvent): boolean {
  return event.type === "content_block_start" && event.content_block.type === "fallback";
}

/** Uso de tokens de cada chamada, no log do servidor (custo e acerto do cache). */
function logUsage(mode: string, message: Anthropic.Beta.BetaMessage): void {
  const { input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens } =
    message.usage;
  console.log(
    `[api/chat] ${mode} model=${message.model} stop=${message.stop_reason} ` +
      `input_tokens=${input_tokens} output_tokens=${output_tokens} ` +
      `cache_read_input_tokens=${cache_read_input_tokens ?? 0} ` +
      `cache_creation_input_tokens=${cache_creation_input_tokens ?? 0}`,
  );
}

/** Erro da API do Claude antes de qualquer texto: resposta JSON amigável, sem detalhes internos. */
function modelErrorResponse(err: unknown): Response {
  console.error("[api/chat] falha ao chamar o Claude", err);
  if (err instanceof Anthropic.APIConnectionError) {
    // Falha de rede: sem isso o erro vira a página HTML genérica e o chat só
    // consegue mostrar "Erro desconhecido".
    return jsonResponse({ error: "Não foi possível conectar ao serviço de IA. Tente novamente." }, 502);
  }
  if (err instanceof Anthropic.RateLimitError) {
    return jsonResponse({ error: "Limite de requisições excedido. Tente novamente em instantes." }, 429);
  }
  // Não devolve o texto interno da API ao cliente (evita vazar detalhes).
  return jsonResponse({ error: "O serviço de IA está indisponível no momento. Tente novamente." }, 500);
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

function isValidMessages(value: unknown): { role: ChatRole; content: string }[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_MESSAGES) return null;
  const out: { role: ChatRole; content: string }[] = [];
  for (const item of value) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return null;
    const m = item as { role?: unknown; content?: unknown };
    if (m.role !== "user" && m.role !== "assistant") return null;
    if (typeof m.content !== "string" || m.content.length === 0 || m.content.length > MAX_MESSAGE_CHARS) {
      return null;
    }
    out.push({ role: m.role, content: m.content });
  }
  return out;
}