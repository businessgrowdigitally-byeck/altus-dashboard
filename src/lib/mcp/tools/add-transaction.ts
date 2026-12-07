import { defineTool } from "@lovable.dev/mcp-js";
import { transactionDate, transactionFields } from "../../transaction-input";
import { mutateData, newId, todayISO } from "../data";

export default defineTool({
  name: "add_transaction",
  title: "Registrar transação",
  description: "Registra uma entrada ou saída financeira no ALTUS.",
  inputSchema: {
    ...transactionFields,
    date: transactionDate.nullable().describe("Data AAAA-MM-DD, ou null para hoje."),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  handler: async ({ type, value, description, category, date }, ctx) => {
    const row = { id: newId(), type, value, description, category, date: date ?? todayISO() };
    await mutateData(ctx, (d) => ({ ...d, transactions: [row, ...(d.transactions ?? [])] }));
    return {
      content: [
        { type: "text", text: `Transação registrada: ${row.description} (R$ ${row.value}).` },
      ],
      structuredContent: { transaction: { ...row } },
    };
  },
});
