# Telegram Finance Agent

A self-hosted Telegram bot for tracking expenses, wallets, budgets and reminders. Send a text, voice note or receipt, then ask follow-up questions about your spending. The bot runs on Cloudflare Workers and saves expenses to your own Google Sheet.

The names, transactions and travel dates in the examples and tests are illustrative. The default calendar uses Africa/Kigali time.

## Talk naturally

- `bread 2000 and transport 500` — separate entries and categories
- `Lunch was 35 Saudi riyals` or `Taxi 50 SAR and coffee 4 EUR`
- `How much did I spend this week in SAR?`
- `I sent mum 20k naira yesterday`
- `How much did I spend on food this month?`
- `And last month?` — continues the previous spending query
- `Break that down` — groups the previous query by expense description
- `Was that more than August?` — compares the same expenses across two periods
- `Actually, just ChatGPT` or `In dollars?` — narrows or changes the previous query
- `Show my taxi expenses last week`
- `Change the last amount to 2000, not 7000`
- `Change row 12's description to 2 eggs` — after listing the relevant rows
- `Same again` — repeats the recent purchase

The bot keeps the last ten exchanges, its last verified result, displayed row order, and clarification drafts. You can react to an answer, change topics, and return to an unfinished expense. Ordinary purchases outside trips default to RWF. Transfers to a person need an explicit currency. It asks when a required detail or target row is unclear. A receipt caption can specify `total only` or override the purchase date.

Replies use a typing indicator and compact confirmations. For spending totals, the model may phrase a sentence using validated placeholders; code inserts every amount, count, subject and period. Empty results, comparisons and breakdowns use factual summaries. An invalid reply template falls back to a complete answer without repeating any ledger operation.

If Cohere repeatedly fails to generate a schema-constrained answer, the final bounded attempt uses JSON mode with the same schema validated locally. An invalid decision never reaches the ledger. Comparisons currently use the same filters for two date ranges; breakdown groups use saved descriptions so overlapping tags do not double-count expenses.

## Spending check-ins

Ask `How much have I spent this month in SAR?` for the total through today, a category breakdown and a comparison when there are previous entries. Questions about a specific category keep that filter. A comparison describes changes in logged purchases. It cannot tell whether you recorded every purchase.

- **See expenses**, **View chart** and **Compare** open the relevant report using its original dates, filters and currency. The bot rereads the sheet when you tap. It keeps links for up to 12 reports for 24 hours.
- `Give me a quick check-in` or `/digest` includes today's logged spending, your daily budget if set, the next 24 hours of reminders and the week so far. Evening check-ins use the same budget and schedule.
- Tap **In 1 hour** to snooze a reminder without moving its regular time. **Done** dismisses that occurrence. **Skip logging** dismisses a subscription notice without creating an expense. **Mark paid** records the charge on its original due date.

## Trips, budgets and summaries

- Say `I'm in Saudi Arabia until January 10` or use `/trip SAR 2027-01-10 Saudi Arabia` with your own end date. The command starts today. You can also give a start date in a message. `/trip` shows current and upcoming dates. `/trip off` ends travel mode early.
- From the start through the last day, `taxi 25 cash` defaults to the trip currency. Explicit currencies take priority. Trip membership follows the purchase date, including backdated entries. Kigali calendar dates apply throughout.
- Ask `How much did I spend on my Saudi trip?` or `Show my card payments on that trip`. Use a distinct name for each visit if you want separate totals. You can assign a trip when correcting a saved entry.
- Say `Set my daily budget to 150 SAR` or use `/budget 150 SAR`. Check progress with `/budget`. Confirmations include alerts at 80% and 100% once each per day, including edits. The limit continues after a trip until you change it or use `/budget off`.
- Name cash, card, MoMo or bank transfer when logging. Ask `Break down this month by payment method` or `Show payments by currency`. `Show everything I actually paid in SAR` filters by the original currency. `Show my total in SAR` converts spending across currencies.
- `/month` shows this month's RWF totals by category. Use `/month 2026-12` for a past month. The first nightly check-in each month includes the previous month's summary. Each row counts once under its first recognized spending category, or Other.
- Receipt photos get a fingerprint when saved. An identical image or matching set of dated line items triggers a warning. For a separate purchase with the same details, resend the photo with `save again` on its own caption line. Earlier rows without fingerprints are outside this check.

Use `/start` for help, `/today` for today's totals, `/digest` for a check-in, `/undo` to remove the latest row and `/cancel` to discard a draft.

## Wallets, income and shared bills

| Send a message | Check the result |
| --- | --- |
| `I have 2,000 SAR cash and 500 USD in my bank` | `/wallets` shows current balances and an estimated USD total. Ask for a different reporting currency in chat. |
| `I exchanged 100 USD from my bank for 374 SAR cash` | `/wallets` applies the two actual amounts. The confirmation shows the rate you got. |
| `Received my salary of $3,000 in my bank` | `/income` shows totals by currency and the last ten entries. Ask for a specific period in chat. |
| `I lent Casey 200 SAR cash` and `Casey paid me back 100 SAR cash` | `/debts` shows who owes whom, netted separately for each person and currency. Borrowing and repayments work in the opposite direction. |
| `I want to save $10,000 for travel by June` and `I set aside $300 for travel` | `/goals` shows progress and the amount left. Savings are earmarked within your balances. |
| `Dinner was 180 SAR split between three people` | Logs your 60 SAR share. When you cover the bill, say so and name the person or group. The wallet pays the full bill and the rest appears in `/debts`. |

Set a current balance for each combination of cash, bank or MoMo and currency. Cards and transfers use the bank wallet. A new balance replaces that wallet's previous starting point. Only later entries dated on or after the balance date count toward it. Older sheet rows without an entry ID are excluded. An unspecified wallet or one without a starting balance is shown separately as a change and excluded from the combined total. The bot has no bank connection.

Each expense confirmation offers **Edit**, **Undo** and **Today's spending**. The first two target the last item in a batch. Undo works only while that item is still the newest expense. For a split, give the full bill when editing the amount. Use `/undo_money` to reverse the most recent money message, including every entry in that message. `/undo` only removes an expense.

## Reminders and reports

- `Remind me to pay rent every 1st at 8 AM` schedules a reminder. Times use Kigali and default to 09:00. One-time, daily, weekly, monthly and yearly reminders are supported. Monthly dates adjust to the last day of short months and return to the original day when possible.
- `Track Netflix $10 on my card every month on the 5th` sends a renewal notice. **Mark paid** logs the charge once against the due date. Only the most recent renewal can be confirmed. If you already logged the bill yourself, skip the button.
- `/reminders` and `/subscriptions` show names and next dates. Say `Stop reminders for Netflix` to stop tracking. This leaves the subscription with the provider unchanged.
- `/chart` generates a category chart inside the Worker and sends it to Telegram with text totals. `/insights` compares spending through today with the corresponding dates last month. Add `YYYY-MM` for an earlier month or ask for a filtered comparison in chat.

Money entries, savings goals, schedules and conversation context are stored in the spreadsheet's Cloudflare Durable Object. Only expenses go to the Expenses sheet. Backing up the spreadsheet alone will omit the other records.

## How totals work

Queries filter saved rows by inclusive dates, category, recipient, and product/merchant. No period means all saved history. Totals are computed by code, not generated by the language model. Totals in RWF, NGN, and USD use the conversions saved with each row. For a total in another currency, matching payments use their original amounts and other payments use the daily USD exchange rate for the requested currency. Backdated new entries currently use the rate available when logged, not historical exchange rates. Corrections use the row's recorded rates when available. Changing to a currency without a saved rate uses a fresh set of daily rates.

## Setup

Requires Node.js 22.12+ (an active LTS release is recommended), a Cloudflare account, a Telegram bot, Cohere access to the configured models, and a Google service account with access to Sheets.

```sh
npm ci
cp wrangler.example.jsonc wrangler.jsonc
```

Edit the ignored `wrangler.jsonc`:

- `TELEGRAM_ALLOWED_USER_ID`: your numeric Telegram user ID. This deployment is for one owner and one ledger.
- `GOOGLE_SHEET_ID`: your spreadsheet ID.
- `kv_namespaces[0].id`: create with `npx wrangler kv namespace create KV`.
- Optional `DISPLAY_NAME`: greeting name; empty uses a generic greeting.
- Optional `KNOWN_PEOPLE_JSON`: JSON string mapping names to tags, for example `{"alex":["friend"]}`. Keep real names in your ignored local config or a Worker secret.
- `COHERE_CHAT_MODEL`: a model available to your Cohere account that supports structured JSON responses.

Keep the `LEDGER` Durable Object binding and `v1-expense-ledger` SQLite migration from the example. One object coordinates all messages for a spreadsheet. Do not remove or rename the migration after deployment. The example also enables Workers AI as a voice-transcription fallback and a nightly cron at 19:00 UTC (21:00 Kigali); Sundays include a weekly summary.

Set secrets:

```sh
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
npx wrangler secret put COHERE_API_KEY
npx wrangler secret put GOOGLE_SERVICE_ACCOUNT_JSON
```

Use the complete service-account JSON for the last secret. Share the spreadsheet with that account as Editor and enable the Google Sheets API. Use a dedicated spreadsheet: the first expense initializes the Expenses tab and summary formatting. Columns O–R hold the original exchange rate, payment method, trip and receipt fingerprint. Reserve S–V for entry ID, split count, full bill and the person or group who owes the remainder.

```sh
npm run check
npm run deploy
```

Configure Telegram's webhook to `https://<your-worker>.workers.dev/telegram`, with `secret_token` matching `TELEGRAM_WEBHOOK_SECRET`. Set Telegram's `max_connections` to 1 so conversational messages arrive in order. The Worker serializes overlapping deliveries and prevents lost writes, but cannot reconstruct messages that Telegram delivers out of order. The webhook must receive `message` and `callback_query` updates. On the next owner message the Worker refreshes the menu and enables callbacks for a matching message-only webhook. Voice and receipt content is sent to the configured AI providers for interpretation.

## Development and verification

```sh
npm run types          # generate public types from the example, without personal values
npm run typecheck
npm test               # unit and conversation regressions; fake external services
npm run test:worker    # actual Workers runtime, SQLite Durable Object and webhook tests
npm run dev
```

Tests never call a live Telegram bot, Cohere account, or Google Sheet. Live model quality and deployed integration must be checked separately with a test bot/sheet before production rollout. Model decisions are validated, but interpretation is probabilistic; review confirmations.

- `src/parse.ts`: intent schema, bounded conversation context, validation.
- `src/bot.ts`: action execution and confirmations.
- `src/queries.ts`: deterministic filtering and totals.
- `src/session.ts`: pending drafts and recent conversation history.
- `src/ledger.ts`, `src/update-processor.ts`: durable update receipts and serialization.
- `src/sheets.ts`: ledger persistence and presentation.

Conversation context expires after 24 hours; unfinished drafts expire after 30 minutes. Update receipts persist to prevent repeated writes. An interrupted attempt is not automatically replayed when its sheet outcome is uncertain. The bot asks you to inspect saved entries before resending. This avoids claiming exactly-once delivery across separate services. Append/delete requests are not automatically retried; read requests and fixed-range updates can retry transient failures.

Upgrading the old bot does not rewrite historical rows, repair existing category mistakes, or import old unfinished KV sessions. Saved people hints in KV remain available. Explicit new relationship hints are remembered in durable storage. Existing private source-based people hints should be moved to `KNOWN_PEOPLE_JSON`; avoid maintaining an assume-unchanged tracked file containing personal information.

## Privacy and contributions

Use your own Telegram bot, Cloudflare account and Google Sheet. Keep personal configuration, service-account files, ledger exports and receipts outside Git. This project includes example settings and mock test data.

Telegram delivers your messages to the Worker. The bot sends the message and relevant context, including recent expenses and conversation history, to the configured AI provider for interpretation. Review [the security notes](./SECURITY.md) before connecting a personal ledger or contributing a change.

## License

[MIT](./LICENSE)
