# Daily focus checks

Unit tests require Node 22.18+ (Node 24 was validated), with no additional runner:

```sh
node --experimental-strip-types --test tests/daily-schedule.test.ts
```

The browser smoke test uses Playwright and Chromium supplied by the cloud development environment. Start the app in another terminal, then run:

```sh
npm run dev -- --host 0.0.0.0 --port 3000
node tests/daily-focus.browser.cjs
```

Outside this cloud environment, start Vite with the appropriate local configuration and provide Playwright in Node's module search path. `DEV_SERVER_URL` overrides the server URL; `CHROMIUM_PATH` overrides `/usr/bin/chromium`.

The browser test creates a temporary browser context, uses fake authentication and intercepts Supabase requests with an in-memory snapshot. It does not require a real account or validate live Supabase connectivity. It covers agenda geometry, legacy data, unscheduled actions, completion across views, duration and time editing, mock synchronization, preference persistence, mobile layout, weekday preview and midnight rollover. No test data is written to the real database.

## Vercel deployment build

A default local build targets Cloudflare and does not exercise Vercel's Node bundler. Reproduce the deployment target explicitly:

```sh
NITRO_PRESET=vercel bun run build
node --test tests/vercel-build.test.mjs
```

The checks import the generated Vercel Node function and verify HTML rendering, OAuth resource metadata, MCP authentication and the disabled chat endpoint. They require no real user session and do not change database records. The MCP SDK's optional Cloudflare binding stays external only for Vercel builds; its caught import failure lets the SDK use its existing Node environment behavior.

## Mentor ALTUS chat

The history window sent to `/api/chat` is unit-tested without a build:

```sh
node --experimental-strip-types --test tests/chat-history.test.ts
```

The authenticated endpoint path runs against the Vercel build with Supabase and the Claude API stubbed through `fetch` (no real account, model call or database write):

```sh
NITRO_PRESET=vercel bun run build
node --test tests/chat-endpoint.test.mjs
```

Run `npx tsc --noEmit` as well: the Vite build does not type-check, so a missing import only shows up at runtime.

## Agent command bar (`/api/command`)

Context, validation, money/day formatting and the code-written confirmation are unit-tested:

```sh
node --experimental-strip-types --test tests/command.test.ts
```

The endpoint runs against the Vercel build with Supabase and the Claude API stubbed through `fetch` (no session, quota exceeded, one and two transactions, clarification, an invalid `tool_use` fixed on the second chance, invalid twice, refusal, `max_tokens`):

```sh
NITRO_PRESET=vercel bun run build
node --test tests/command-endpoint.test.mjs
```

The real evaluation calls Claude for each of the 60 phrases in `tests/fixtures/command-phrases.json` and prints the accuracy, the misses and the average cost per command. It only runs when `ANTHROPIC_API_KEY` is set (environment or `.env.local`); otherwise it prints a notice and exits 0. Supabase stays stubbed. `EVAL_CONCURRENCY` (default 4) sets parallel calls:

```sh
NITRO_PRESET=vercel bun run build
node tests/command-eval.mjs
```

## Mentor ALTUS planning proposals (F1)

Proposal parsing, versioning, preview and per-message state are unit-tested:

```sh
node --experimental-strip-types --test tests/plan-proposal.test.ts
```

The browser smoke test covers the confirmation card end to end (hidden `altus-plan` block, nothing saved before confirming, save and sync, decision kept after reload, discard). With the dev server running as above:

```sh
node tests/agente-plan.browser.cjs
```

It fakes the session and intercepts Supabase and `/api/chat` in the browser; no real account, model call or database write. `SCREENSHOT_DIR` saves a screenshot of the card.

## Mentor ALTUS model (F2)

The single General Plan, mandatory Macro Goal link, ALTUS Filter decisions, the conversion of plans saved in the previous format and the Mentor context are unit-tested:

```sh
node --experimental-strip-types --test tests/altus-model.test.ts
```

`tests/agente-plan.browser.cjs` also starts from a plan in the previous format and checks that it is migrated (not duplicated) when the app saves.

## Finances (F3)

Accumulated balance vs. month result, opening balance, monthly series, budgets, search, recurring transactions (idempotent posting) and the Mentor's finance context are unit-tested:

```sh
node --experimental-strip-types --test tests/finance.test.ts
```

The browser smoke test (dev server running as above) starts in a new month with last month's history and checks that the accumulated balance does not reset, the opening balance, the localized month picker, income target and spending cap, a category budget, search, a recurring entry posted once (also after reload) and no horizontal scroll at 390 px:

```sh
node tests/financas.browser.cjs
```

## Mobile (F4)

With the dev server running as above, checks two phone sizes (390×844 and 375×667) on every screen: no horizontal scroll, no input/select/textarea under 16px (iOS zooms in on focus below that), the Mentor fits the screen with the input above the bottom navigation and no "+" button over it, edit/delete actions visible on touch screens, and the quick-add modal fits. It also checks that desktop keeps the hover-reveal for row actions:

```sh
node tests/mobile.browser.cjs
```

Chromium's mobile emulation cannot reproduce Safari's auto-zoom itself; the test checks the computed font size that triggers it.

## Planning screen (F5)

Overdue reviews, linkable Macro Goals (one plan per goal), Micro Goal progress and Filter decisions by verdict are unit-tested:

```sh
node --experimental-strip-types --test tests/planning-view.test.ts
```

With the dev server running, the browser test opens the screen from the menu and checks the single General Plan, a plan with its active stage, results and Micro Goal progress, toggling a Micro Goal, linking an old plan to a free Macro Goal, filtering and deleting Filter decisions, and that the overdue-review shortcut prefills the Mentor without sending; `tests/mobile.browser.cjs` covers the screen on phones too:

```sh
node tests/planejamento.browser.cjs
```

## Mentor replies (Markdown)

The Mentor's Markdown (bold, italics, lists, headings, separators) is rendered as React elements, never raw HTML. The parser is unit-tested with a real reply; `tests/mobile.browser.cjs` checks that no raw `**` or list markers are visible:

```sh
node --experimental-strip-types --test tests/markdown.test.ts
```

## Sync across devices (F7)

Three-way merge (last synced × this device × cloud) and the MCP's conditional write are unit-tested:

```sh
node --experimental-strip-types --test tests/merge.test.ts tests/mcp-mutate.test.ts
```

`tests/fake-supabase.cjs` is the in-memory Supabase used by all browser tests: it versions `user_data` like the real `updated_at` trigger and can simulate another device writing (`remoteWrite`) or a failed save (`failNextWrite`). With the dev server running:

```sh
node tests/sync.browser.cjs
```

## Home (reorganized)

Per-action week progress and streak are unit-tested:

```sh
node --experimental-strip-types --test tests/daily-stats.test.ts
```

With the dev server running, the browser test checks the acceptance criteria at 390×844 ("Hoje" and 3 actions above the fold, real 0% with no actions, tapping a name does not mark, the 44px checkbox marks with an undo toast, counters, chart tabs, insights, shortcuts, empty state) and the desktop layout:

```sh
node tests/home.browser.cjs
```

## Day plan

The per-day adjustment over the routine (order, durations, postponed actions not counted as missed, extras), the Mentor's dayPlan proposal and its context are unit-tested:

```sh
node --experimental-strip-types --test tests/day-plan.test.ts
```

With the dev server running, the browser test reorders and postpones by hand on the Home (with undo and "Voltar à rotina"), then confirms a Mentor dayPlan in the chat and checks the Home follows it:

```sh
node tests/day-plan.browser.cjs
```

Stage 2 (week plan and fixed-routine changes) is unit-tested in the same `tests/day-plan.test.ts`: several days at once (today … today+6, sorted, first entry per date, postponements between days), validated `routineChanges` (5-min steps, HH:MM, weekdays, no-ops skipped, midnight overflow rejected), "Manter na rotina" (`keepDayDurations`) and the Mentor context (`proximos_dias`, `ajustes_recentes`). The browser test confirms a Mentor `weekPlan` + `routineChanges` in the chat (exact per-day preview and before → after, nothing saved before confirming), uses "Manter na rotina" on the Home with undo, and checks the Rotina Diária list and Blocos de foco follow each date's plan while editing still opens the fixed routine:

```sh
node tests/week-plan.browser.cjs
```

## GOAT on the Home (insights, morning card, notifications)

The weekly insights (computed from the same data GOAT reads: routine with the day plan, yesterday's Kaizen, P.E., spending with amounts, budget, weight, books, studies) and the in-app notifications (GOAT summary, Kaizen reminder, actions arriving today, overdue P.E. review, budget) are unit-tested:

```sh
node --experimental-strip-types --test tests/insights.test.ts tests/notifications.test.ts
```

The `briefing` mode of `/api/chat` (GOAT's morning summary, same auth/quota/server-side context as the chat) is covered in `tests/chat-endpoint.test.mjs`.

With the dev server running, the browser test fixes the browser clock at 8:30 and checks the morning card (GOAT summary, yesterday's Kaizen, first action; dismissed once per day and synced), that the summary is generated once and reused, the insights text, the notifications bell and the Home "Hoje" switch to focus blocks:

```sh
node tests/goat-home.browser.cjs
```

`tests/fake-supabase.cjs` marks the morning card as already seen and answers the summary request with "unavailable" by default, so the other browser tests behave the same at any hour; pass `morning: true` / `briefing: "text"` to turn them on.

## Morning reminder (push notifications)

The notification text (no AI: yesterday's Kaizen, today's actions through the day plan, nothing sent when there is nothing to remind), the delivery logic (removing 404/410 subscriptions) and device detection (iPhone outside the Home Screen) are unit-tested:

```sh
node --experimental-strip-types --test tests/push.test.ts
```

After `NITRO_PRESET=vercel bun run build`, `tests/push-endpoint.test.mjs` runs `/api/push/send` and `/api/push/test` in the built function with the real `web-push` library: a fake phone with real P-256 keys subscribes to a local HTTPS server standing in for the push service, and the test decrypts what arrives (aes128gcm) and checks the VAPID header, the text, the secret check and the expired-subscription cleanup. Supabase is stubbed via `fetch`.

```sh
node --test tests/push-endpoint.test.mjs
```

The browser test needs the dev server started with any VAPID public key (the browser push APIs are simulated, since test Chromium cannot reach FCM):

```sh
VITE_VAPID_PUBLIC_KEY=$(npx web-push generate-vapid-keys --json | node -pe 'JSON.parse(require("fs").readFileSync(0)).publicKey') \
  npm run dev -- --host 127.0.0.1 --port 3000
node tests/push-settings.browser.cjs
```

## Offline mode

The offline test runs against the **production build** (the service worker only keeps hashed `/assets/` files, which the dev server does not produce). It serves `.vercel/output` locally the way Vercel does and simulates a real outage: the server is stopped, the fake Supabase refuses every call (`cloud.setOffline(true)`) and the browser goes offline. It checks that after one online visit the app opens with no internet (with the offline notice), records an action, opens a route never visited, and that once the connection returns the offline change is sent while another device's change is kept. It also checks that a change made offline before closing the app is merged, not overwritten, when the app is reopened online.

```sh
NITRO_PRESET=vercel bun run build
node tests/offline.browser.cjs   # starts its own server on port 3100 (OFFLINE_TEST_PORT)
```
