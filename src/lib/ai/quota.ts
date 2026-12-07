/**
 * Limites de uso da IA, por pessoa, por dia e por minuto. A contagem fica no
 * Supabase (`public.consume_chat_quota` em supabase/schema.sql para o chat do
 * GOAT; `public.consume_command_quota` em supabase/agent-commands.sql para a
 * barra do agente); aqui ficam os limites e a interpretação da resposta,
 * testáveis sem banco.
 */

export type QuotaKind = "chat" | "command";

type QuotaConfig = {
  dailyVar: string;
  minuteVar: string;
  daily: number;
  minute: number;
  /** Mensagem de limite diário (recebe o limite, se conhecido). */
  dailyMessage: (limit: number | null) => string;
  minuteMessage: string;
};

const CONFIG: Record<QuotaKind, QuotaConfig> = {
  chat: {
    dailyVar: "CHAT_DAILY_LIMIT",
    minuteVar: "CHAT_MINUTE_LIMIT",
    daily: 60,
    minute: 8,
    dailyMessage: (limit) =>
      `Você atingiu o limite${limit ? ` de ${limit} mensagens` : ""} do GOAT por hoje. Ele volta à meia-noite (horário de Brasília).`,
    minuteMessage: "Muitas mensagens seguidas. Aguarde um minuto e tente de novo.",
  },
  command: {
    dailyVar: "COMMAND_DAILY_LIMIT",
    minuteVar: "COMMAND_MINUTE_LIMIT",
    daily: 150,
    minute: 20,
    dailyMessage: (limit) =>
      `Você atingiu o limite${limit ? ` de ${limit} comandos` : " de comandos"} por hoje. Ele volta à meia-noite (horário de Brasília).`,
    minuteMessage: "Muitos comandos seguidos. Aguarde um minuto e tente de novo.",
  },
};

export const DEFAULT_DAILY_LIMIT = CONFIG.chat.daily;
export const DEFAULT_MINUTE_LIMIT = CONFIG.chat.minute;

const positiveInt = (v: string | undefined, fallback: number) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : fallback;
};

/**
 * Limites do servidor. Chat: CHAT_DAILY_LIMIT e CHAT_MINUTE_LIMIT (60/8).
 * Comandos: COMMAND_DAILY_LIMIT e COMMAND_MINUTE_LIMIT (150/20). Todas opcionais.
 */
export function quotaLimits(env: Record<string, string | undefined>, kind: QuotaKind = "chat") {
  const c = CONFIG[kind];
  return {
    daily: positiveInt(env[c.dailyVar], c.daily),
    minute: positiveInt(env[c.minuteVar], c.minute),
  };
}

export type QuotaDecision =
  | { kind: "allowed" }
  /** A função ainda não existe no banco (SQL não aplicado): a rota segue sem limite. */
  | { kind: "not-installed" }
  | { kind: "blocked"; status: 429; message: string }
  | { kind: "error"; status: 500; message: string };

type RpcError = { code?: string; message?: string } | null;

export function quotaDecision(
  data: unknown,
  error: RpcError,
  kind: QuotaKind = "chat",
): QuotaDecision {
  if (error) {
    // PostgREST: função inexistente (PGRST202) ou "undefined_function" do Postgres (42883).
    if (error.code === "PGRST202" || error.code === "42883") return { kind: "not-installed" };
    return {
      kind: "error",
      status: 500,
      message: "Não foi possível verificar seu limite de uso agora. Tente novamente.",
    };
  }
  const r = (data && typeof data === "object" ? data : {}) as {
    allowed?: unknown;
    reason?: unknown;
    limit?: unknown;
  };
  if (r.allowed === true) return { kind: "allowed" };
  if (r.reason === "minute")
    return { kind: "blocked", status: 429, message: CONFIG[kind].minuteMessage };
  const limit = typeof r.limit === "number" ? r.limit : null;
  return { kind: "blocked", status: 429, message: CONFIG[kind].dailyMessage(limit) };
}
