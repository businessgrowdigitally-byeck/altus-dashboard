/**
 * Campos de um lançamento financeiro vindos de fora do app (ferramenta MCP
 * add_transaction e a barra do agente em /api/command). Um único schema Zod
 * para as duas portas de entrada validarem igual.
 */
import { z } from "zod";

export const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export const transactionFields = {
  type: z.enum(["entrada", "saida"]).describe("Tipo do lançamento."),
  value: z.number().positive().describe("Valor em reais."),
  description: z.string().trim().min(1).describe("Descrição curta."),
  category: z.string().trim().min(1).describe("Categoria, ex.: Alimentação, Salário."),
};

/** Data AAAA-MM-DD (só o formato; a barra do agente confere também o calendário). */
export const transactionDate = z.string().regex(ISO_DATE);
