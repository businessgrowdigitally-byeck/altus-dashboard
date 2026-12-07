/**
 * Contexto curto da barra do agente (/api/command), montado a partir da linha
 * `user_data` lida NO SERVIDOR (com o token do usuário, sob RLS).
 *
 * Só o necessário para lançamentos financeiros: a data local com o dia da
 * semana (para datas relativas), as categorias de finanças (padrão + as do
 * usuário) e os últimos 5 lançamentos. O texto fica sempre abaixo de
 * COMMAND_CONTEXT_MAX_CHARS.
 */

// Extensão explícita para os testes rodarem direto no Node (--experimental-strip-types).
import { CATEGORIES } from "../format.ts";

export const COMMAND_CONTEXT_MAX_CHARS = 4000;
const MAX_CUSTOM_CATEGORIES = 40;
const RECENT_TRANSACTIONS = 5;

const WEEKDAYS = [
  "domingo",
  "segunda-feira",
  "terça-feira",
  "quarta-feira",
  "quinta-feira",
  "sexta-feira",
  "sábado",
];

type Row = Record<string, unknown>;
const obj = (v: unknown): Row =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Row) : {};
const list = (v: unknown): Row[] =>
  Array.isArray(v) ? (v.filter((x) => x && typeof x === "object") as Row[]) : [];
const str = (v: unknown, max: number): string =>
  typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "";

/** Dia da semana de uma data AAAA-MM-DD, em português. */
export function weekdayPt(isoDate: string): string {
  return WEEKDAYS[new Date(isoDate + "T12:00:00Z").getUTCDay()] ?? "";
}

/** Categorias de finanças: as padrão do app e depois as criadas pelo usuário, sem repetir. */
export function financeCategories(data: unknown): string[] {
  const custom = list(obj(obj(data).customTaxonomy).financeCategories)
    .map((c) => str(c.id, 40))
    .filter(Boolean)
    .slice(0, MAX_CUSTOM_CATEGORIES);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of [...CATEGORIES.map((c) => c.id), ...custom]) {
    const key = id.toLocaleLowerCase("pt-BR");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(id);
  }
  return out;
}

export function buildCommandContext(data: unknown, today: string): string {
  const recent = list(obj(data).transactions)
    .map((t, i) => ({ t, i }))
    // Mais recentes primeiro; no mesmo dia, mantém a ordem do app (novos no topo).
    .sort((a, b) => str(b.t.date, 10).localeCompare(str(a.t.date, 10)) || a.i - b.i)
    .slice(0, RECENT_TRANSACTIONS)
    .map(({ t }) => ({
      date: str(t.date, 10),
      type: t.type === "entrada" ? "entrada" : "saida",
      value: typeof t.value === "number" && Number.isFinite(t.value) ? t.value : 0,
      description: str(t.description, 80),
      category: str(t.category, 40),
    }));

  const text = JSON.stringify({
    hoje: { data: today, diaDaSemana: weekdayPt(today) },
    categoriasFinancas: financeCategories(data),
    ultimosLancamentos: recent,
  });
  // Os limites acima já mantêm o texto curto; o corte é só uma garantia.
  return text.length > COMMAND_CONTEXT_MAX_CHARS ? text.slice(0, COMMAND_CONTEXT_MAX_CHARS) : text;
}
