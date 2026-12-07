# ALTUS LifeOS — guia para sessões do Claude

Painel de vida pessoal (metas, rotina, finanças, corpo, leitura, estudos, Kaizen) com um mentor de IA, o **GOAT**. Produção: altusos.bgdsystems.com.br.

## Stack

- **TanStack Start** com React 19. Páginas em `src/routes/*.tsx`; rotas de servidor em `src/routes/api` (`chat.ts`, `push/send.ts`, `push/test.ts`).
- **Tailwind 4** e **shadcn/ui** (`src/components/ui`, `components.json`).
- **Zustand** com `persist` (`src/lib/store.ts`, chave `altus-v2` no localStorage).
- **Supabase**: auth e banco (`src/lib/supabase.ts`; SQL em `supabase/`).
- **Deploy na Vercel**, com o preset do Nitro (`NITRO_PRESET=vercel`). O `bun run build` sem essa variável gera o build do Cloudflare, que não é o de produção.

## Modelo de dados

Todo o estado do usuário vive em **`public.user_data`**: uma linha com um JSON por usuário. O app sincroniza essa linha pelo `src/lib/sync.ts`, que faz uma combinação de três vias (base × aparelho × nuvem), guarda uma cópia no IndexedDB para o modo offline e grava com update condicional em `updated_at`.

**Ao criar uma fatia nova no store:**
1. Inclua a chave em `SYNC_KEYS` (`src/lib/store.ts`), em `initial` e em `emptyState`.
2. Escreva um `normalize` para ela e aplique-o onde os dados entram: ao carregar da nuvem (`sync.ts`) e no `importAll`.
3. Trate a fatia em `src/lib/merge.ts` se a regra padrão não servir. A regra padrão combina listas pelo `id`, objetos campo a campo, e o aparelho vence nos conflitos. Cubra o caso em `tests/merge.test.ts`.
4. Aumente a `version` do store e escreva a migração dos dados antigos.

Observação: hoje o `persist` ainda não tem `version`/`migrate`. A versão está no campo `version: 2` do estado, e os formatos antigos são convertidos pelos `normalize`. Uma mudança que exija migração deve criar esse mecanismo.

## IA

- O modelo só é chamado no **servidor**, com o SDK oficial **`@anthropic-ai/sdk`** e a variável **`ANTHROPIC_API_KEY`**. Nenhuma chave vai para o cliente: só variáveis `VITE_*` públicas chegam ao navegador.
- O servidor **nunca grava no `user_data` em nome do agente da barra**. Ele devolve ações, e o app as aplica pelo store. É o mesmo padrão das propostas do GOAT: bloco `altus-plan` → o usuário confirma → `saveAltusProposal`.
- `/api/chat` (chat do GOAT e resumo da manhã) já usa o Claude: `client.beta.messages.stream` com `claude-sonnet-5-5`, `max_tokens` 16000, `effort` medium e fallback de servidor `"default"` (beta `server-side-fallback-2026-07-01`). O system tem dois blocos com `cache_control`: as instruções fixas e os dados do usuário em `<dados_usuario>` (`src/lib/ai/system-prompt.ts`).
- O navegador continua lendo SSE no formato OpenAI (`src/lib/ai/stream.ts`): o servidor converte o texto do Claude para `data: {choices:[{delta:{content}}]}` e termina com `data: [DONE]`. Recusa (`stop_reason: "refusal"`) e erros viram mensagens em português. Cada chamada registra `input_tokens`, `output_tokens` e `cache_read_input_tokens` no log.
- Os campos legados `geminiKey` em `sync.ts` e `store.ts` continuam ignorados.
- O servidor MCP (`src/lib/mcp`) grava no `user_data` com o token do próprio usuário. Isso é separado do agente da barra.
- `/api/command` (barra do agente) transforma uma frase em ações: `client.messages.create` com `claude-haiku-5-5`, `max_tokens` 8000, `effort` low, `tool_choice` auto e duas ferramentas `strict` (`record_transaction`, `ask_clarification`) em `src/lib/ai/command.ts`. O Haiku 5.5 não tem fallback de servidor (não envie `fallbacks`).
  - Cada `tool_use` é validado com Zod (o schema de lançamento é o mesmo da ferramenta MCP: `src/lib/transaction-input.ts`). Inválido → `tool_result` com `is_error` e uma única segunda chance; inválido de novo → `failed`. Recusa e `max_tokens` → `failed`.
  - Resposta: `{ commandId, status: done|clarify|failed, actions: [{ kind: "transaction.add", id, payload, summary }], reply, question?, options? }`. Ids, `summary` e `reply` são montados pelo código (pt-BR); o modelo não escreve a confirmação.
  - Contexto curto (`src/lib/ai/command-context.ts`, menos de 4 mil caracteres): data local e dia da semana, categorias de finanças e os últimos 5 lançamentos.
  - Cada comando vira uma linha em `agent_commands` (gravada com o token do usuário; `supabase/agent-commands.sql`). Cota própria: `consume_command_quota`, 150/dia e 20/minuto (`COMMAND_DAILY_LIMIT`, `COMMAND_MINUTE_LIMIT`).
  - Avaliação real (custa chamadas ao Claude; precisa de `ANTHROPIC_API_KEY` no ambiente ou no `.env.local`, senão é pulada): `NITRO_PRESET=vercel bun run build && node tests/command-eval.mjs`. Usa as 60 frases de `tests/fixtures/command-phrases.json` e imprime a taxa de acerto, os erros e o custo médio por comando.

## Tom do produto

Sem culpa, sem urgência e sem pressão por sequências. O GOAT é companheiro, não cobrador. Vale para:
- os prompts (`src/lib/ai/system-prompt.ts`);
- as notificações (`src/lib/push-message.ts`);
- os insights;
- qualquer texto novo.

## Textos da interface

Todo texto visível passa pelo i18n (`useT()` de `src/lib/i18n`), com as três línguas: **pt, en e es**. As chaves ficam em `src/lib/i18n/dict/<área>.ts`; uma área nova precisa entrar em `dict/index.ts`. Não escreva texto fixo em componentes.

## Testes

Detalhes em `tests/README.md`. **Rode os testes afetados pela mudança antes de abrir um PR.**

```sh
# Unitários (Node 22.18+ ou 24, sem runner extra)
node --experimental-strip-types --test tests/*.test.ts

# Tipos (o build do Vite não checa tipos)
npx tsc --noEmit

# Build da Vercel + endpoints
NITRO_PRESET=vercel bun run build
node --test tests/vercel-build.test.mjs tests/chat-endpoint.test.mjs tests/command-endpoint.test.mjs tests/push-endpoint.test.mjs

# Avaliação real da barra do agente (só com ANTHROPIC_API_KEY; custa chamadas)
node tests/command-eval.mjs

# Navegador (Playwright + Chromium): suba o app em outro terminal
VITE_VAPID_PUBLIC_KEY=$(npx web-push generate-vapid-keys --json | node -pe 'JSON.parse(require("fs").readFileSync(0)).publicKey') \
  npm run dev -- --host 127.0.0.1 --port 3000
node tests/<nome>.browser.cjs        # DEV_SERVER_URL e CHROMIUM_PATH mudam o servidor e o navegador

# Offline: roda sobre o build de produção e sobe o próprio servidor (porta 3100)
NITRO_PRESET=vercel bun run build
node tests/offline.browser.cjs
```

Os testes de navegador usam sessão falsa e o Supabase em memória (`tests/fake-supabase.cjs`): nada é gravado no banco real.

**Lint:** o `bun run lint` do repositório inteiro já falha na `main` por erros antigos do prettier. Compare a contagem de erros por arquivo com a `main` e não rode `prettier --write` em arquivos que você não reescreveu.
