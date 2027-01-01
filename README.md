# Telegram Finance Agent

[**Watch the 37-second demo**](https://ahrufcodes.github.io/telegram-finance-agent/#watch) · [Try the sample chat](https://ahrufcodes.github.io/telegram-finance-agent/#demo) · [Release notes](https://github.com/ahrufcodes/telegram-finance-agent/releases/tag/v1.0.0) · [MIT software license](LICENSE)

Send a message, voice note or receipt photo to your own Telegram bot. It records expenses in Google Sheets and answers follow-up questions using the rows you saved.

**37-second demo** · Fictional expenses · Voice by [elevenlabs.io](https://elevenlabs.io/) · [Film credits](docs/media/README.md)

https://github.com/user-attachments/assets/fec867c0-c350-4223-8635-e30b4700da2c

[Watch with captions](https://ahrufcodes.github.io/telegram-finance-agent/#watch) · [Transcript](https://ahrufcodes.github.io/telegram-finance-agent/#transcript) · [Open MP4](https://ahrufcodes.github.io/telegram-finance-agent/media/telegram-finance-agent.mp4)

[Set up your bot](#set-up-your-bot) · [Log your first expense](#your-first-expense) · [Examples](#everyday-use) · [Commands](#commands) · [Troubleshooting](#troubleshooting)

> **You** · Lunch was 35 SAR by card
>
> **Bot** · Saved lunch — 35.00 SAR · Card.
>
> **You** · How much did I spend on food in April 2026? Show me in SAR.
>
> **Bot** · You've logged 320.00 SAR on food in April 2026.
>
> **You** · Show me a chart for all categories that month.

<p align="center">
  <img src="docs/spending-example.png" width="470" alt="Example chart for April 2026 showing 640 SAR in spending, split into food 50%, transport 25%, groceries 15% and subscriptions 10%." />
  <br />
  <sub>Sample report rendered by the bot using fictional expenses.</sub>
</p>

**One owner, one ledger.** Run the bot on Cloudflare Workers with your own spreadsheet. You enter purchases and balances yourself. The bot has no bank connection and cannot move money.

## Why I built this

I’ve used this bot for more than six months. I wanted to say “Lunch was 35 SAR” while I still remembered it and ask about the whole month later. I built the bot with OpenAI Codex and used Codex to prepare this public version so you can run your own.

## Set up your bot

You can [try the sample chat](https://ahrufcodes.github.io/telegram-finance-agent/#demo) without accounts. Undo a lunch to see the total change, inspect the sample transactions, or snooze a reminder. The examples run in your browser using fictional data.

**New to Cloudflare?** [Follow the step-by-step setup](https://ahrufcodes.github.io/telegram-finance-agent/#setup) in a separate tab. It walks you through the dashboard route and never asks you to enter credentials on the site.

For the full instructions below, follow steps 1–3, then choose the **Cloudflare button** or **Wrangler CLI** in step 4. Both paths finish by connecting Telegram in step 6.

Install [Git](https://git-scm.com/downloads) and [Node.js 24](https://nodejs.org/en/download) with npm. Open a terminal on macOS or Linux, or PowerShell on Windows. After cloning, run all commands from the project folder.

Already running an older version? [Update your Worker secrets before upgrading](#updating-a-running-bot).

You’ll need Telegram, Google Cloud, Cloudflare and an OpenAI API key. Check provider usage limits and pricing before deploying. Read [where your data goes](#where-your-data-goes) before sending personal records.

### 1. Get the code

```sh
git clone https://github.com/ahrufcodes/telegram-finance-agent.git
cd telegram-finance-agent
node --version
npm ci
npm run check
```

The tests use simulated services and need no accounts or keys. This is enough to explore the project locally.

For a new installation, run the [setup helper](docs/setup.mjs).

```sh
node docs/setup.mjs init
```

This creates `private/setup.env` and prints a unique `/start` message. Keep the terminal open. Open the file in a text editor. As you complete the next steps, put each value after its `=` sign, one per line. Leave `PAIRING_CODE` unchanged. Only the CLI path needs `KV_NAMESPACE_ID`.

> [!IMPORTANT]
> Keep the setup file, Google key and generated configuration private. The project ignores `private/` and `wrangler.jsonc` in Git. Never upload your full working folder or paste these files into an issue.

### 2. Create a Telegram bot and pair your account

1. Open [@BotFather](https://t.me/BotFather) in Telegram. Send `/newbot` and follow the prompts to choose a name and username.
2. In your text editor, paste the token from BotFather after `TELEGRAM_BOT_TOKEN=` in `private/setup.env`.
3. Open a **private chat with your new bot**. Tap **Start**, then send the exact `/start` message printed in step 1, including its code. Send only that message, never the token.

Silence is expected. The bot will reply after you connect the webhook. In step 5, the helper reads the matching private message through Telegram’s [getUpdates](https://core.telegram.org/bots/api#getupdates) method and sets the sender’s numeric ID as the sole owner.

Use a fresh bot and send only setup messages until you finish. Telegram may deliver queued messages once the webhook is active.

### 3. Connect a blank Google Sheet

1. Create or select a [Google Cloud project](https://console.cloud.google.com/projectselector2/home/dashboard) and [enable the Google Sheets API](https://console.cloud.google.com/apis/library/sheets.googleapis.com).
2. Open [Service Accounts](https://console.cloud.google.com/iam-admin/serviceaccounts) in that project. Choose **Create service account**, give it a name and finish. You can leave the optional project role empty.
3. Open the new service account. Under **Keys → Add key → Create new key**, select **JSON**. Save the downloaded file somewhere private **outside the repository**. You’ll use its file path in step 5. [Google’s key instructions](https://cloud.google.com/iam/docs/keys-create-delete) cover account restrictions.
4. Create a [blank spreadsheet](https://sheets.new). Rename the first tab `Expenses`. Share the spreadsheet with the service account’s `client_email` as an **Editor**. Keep general access restricted.
5. Copy the [spreadsheet ID](https://developers.google.com/workspace/sheets/api/guides/concepts) into `GOOGLE_SHEET_ID=`. In `https://docs.google.com/spreadsheets/d/ABC123/edit#gid=0`, the ID is `ABC123`.

Use a dedicated sheet. The first save sets up headers and formatting. It may rename the first tab and creates a `Summary` tab if one is missing.

New expenses start in column A even when the preceding row has gaps. The bot checks the saved entry IDs in column S before confirming a save. If the response is incomplete, it reads the ledger to verify the purchase without sending it twice.

### 4. Add OpenAI and Cloudflare

Create an [OpenAI project API key](https://platform.openai.com/api-keys) and paste it after `OPENAI_API_KEY=` in the local `private/setup.env` file. For a restricted key, enable **Responses → Write** and **Audio → Request**. Check your [API billing](https://platform.openai.com/settings/organization/billing/overview) and [model access](#model-settings). API usage is billed separately from ChatGPT.

Sign in to [Cloudflare](https://dash.cloudflare.com/). Choose one path below.

### 5A. Deploy with the Cloudflare button

Use this path if you want Cloudflare to create the Worker, KV namespace and Durable Object for you. You’ll need a GitHub account. Keep `KV_NAMESPACE_ID` blank in `private/setup.env`. Save the file, then replace the quoted path with the Google key from step 3.

```sh
node docs/setup.mjs cloud "/path/to/your-google-key.json"
```

The helper checks the private Telegram pairing and creates `private/cloudflare.env`. It stores six values for the dashboard and the expected Worker name. If you already have a Worker called `telegram-finance-agent`, choose a new name by appending it to the command, for example `my-budget-bot`. Use the same name in Cloudflare.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/ahrufcodes/telegram-finance-agent)

1. Open the button, connect your GitHub account and choose a new repository for your copy. Choose a private copy where available. Check the Cloudflare account and Worker name.
2. In the Worker **secrets** fields, paste the value after the first `=` on each of the six lines under `WORKER_NAME`. For `GOOGLE_SERVICE_ACCOUNT_JSON`, include the complete single-line JSON object, braces included. Keep all six out of Git and build logs.
3. Choose a new KV namespace. Deploy, then copy the HTTPS `workers.dev` address from your dashboard. Opening it should return `telegram-finance-agent bot is up`.
4. Continue to [step 6](#6-connect-telegram) from the same local folder. Telegram needs this final connection before the bot can reply.

The [Cloudflare deployment flow](https://developers.cloudflare.com/workers/platform/deploy-buttons/) uses [wrangler.toml](wrangler.toml) and the secret names in [.env.example](.env.example). If a secret prompt is missing, add the value under **Workers & Pages → your Worker → Settings → Variables and Secrets** as a secret and redeploy. Never paste credentials into the repository template.

### 5B. Deploy from your terminal

With the CLI, create a dedicated [Workers KV namespace](https://developers.cloudflare.com/kv/get-started/). Wrangler is included in the project.

```sh
npx wrangler login
npx wrangler whoami
npx wrangler kv namespace create telegram-finance-kv --no-update-config
```

Confirm that `whoami` shows the intended account. Copy the namespace **ID** from the last command into `KV_NAMESPACE_ID=`. If the name is taken, choose a new namespace name. Each installation needs its own KV storage.

**Prepare the CLI configuration**

Save `private/setup.env`. All four entries should now have values.

| Field | Where it comes from |
| --- | --- |
| `TELEGRAM_BOT_TOKEN` | BotFather |
| `OPENAI_API_KEY` | OpenAI platform |
| `GOOGLE_SHEET_ID` | Spreadsheet URL between `/d/` and `/edit` |
| `KV_NAMESPACE_ID` | The 32-character ID printed by Wrangler |

Replace the quoted path below with the path to your downloaded Google JSON key. Keep the quotes if the path contains spaces.

```sh
node docs/setup.mjs prepare "/path/to/your-google-key.json"
```

On Windows, a path like `"C:\Users\you\Downloads\finance-key.json"` works. The helper checks the pairing message and creates two files. It stops if either file already exists.

| Generated file | Contents |
| --- | --- |
| `wrangler.jsonc` | Owner ID, sheet ID, KV binding and settings from [the example](wrangler.example.jsonc) |
| `private/worker-secrets.json` | Bot token, generated webhook secret, OpenAI key and the service account JSON encoded as a string |

Review `name` in `wrangler.jsonc`. The default Worker name is `telegram-finance-agent`. Choose a different name if that Worker already exists in your account. Keep the file valid JSON and preserve the `LEDGER` binding, SQLite migration and font rule.

Check the local bundle first. The second command deploys code and [uploads the four secrets](https://developers.cloudflare.com/workers/configuration/secrets/) to Cloudflare.

```sh
npm run deploy -- --dry-run
npm run deploy -- --secrets-file private/worker-secrets.json
```

If Cloudflare prompts you to choose a [workers.dev subdomain](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/), finish that step. Copy the HTTPS `workers.dev` URL printed by Wrangler. Open it in a browser. You should see `telegram-finance-agent bot is up`. This confirms that the Worker is reachable. Telegram still needs its address.

### 6. Connect Telegram

Replace the example URL with **your own Worker URL**. Pass the base URL without `/telegram`.

```sh
node docs/setup.mjs connect https://telegram-finance-agent.your-subdomain.workers.dev
node docs/setup.mjs status
```

The helper reads `private/cloudflare.env` for the button or `private/worker-secrets.json` for the CLI. It checks the Worker, registers [the Telegram webhook](https://core.telegram.org/bots/api#setwebhook) at `/telegram` and confirms the registered address. It enables messages and inline buttons, keeps pending updates and requests one connection to preserve message order. The status command prints the webhook host and pending update count.

The helper targets the default `workers.dev` deployment. If you use a custom domain, see [manual setup](#manual-setup).

## Your first expense

Use the same private chat you paired in step 2. Send each message separately.

| Send | Check |
| --- | --- |
| `/start` | The bot returns help and registers its command menu. |
| `Coffee 5 SAR cash` | A confirmation shows the amount and payment method. Look for a new row in `Expenses` with `SAR` and `5`. |
| `How much did I spend today in SAR?` | A fresh ledger should show 5.00 SAR for one expense. |
| `/chart` | Telegram receives a category chart and a text breakdown in your active trip currency, or RWF at home. |
| `/undo` | Removes the test expense if it’s still the most recent one. |

Check the confirmation before continuing. If the bot reports that a save may have succeeded, inspect the sheet before resending.

## Everyday use

| What you want | Try saying |
| --- | --- |
| Log several items | `Bread 2,000 RWF and a taxi 500 RWF` |
| Correct a purchase | `Change the last taxi to 700 RWF` |
| Review a trip | `I’m in Saudi Arabia until the end of next month` → `Taxi 25 cash` → `Show my Saudi trip` |
| Set a daily limit | `Set my daily budget to 150 SAR` |
| Record a balance | `I have 2,000 SAR cash and 500 USD in my bank` |
| Record an exchange | `I exchanged 100 USD from my bank for 374 SAR cash` |
| Track income | `Received my salary of 3,000 USD in my bank` |
| Track a loan | `I lent Casey 200 SAR cash` → `Casey paid me back 100 SAR cash` |
| Split a bill | `Dinner was 180 SAR split between three people` |
| Save for a goal | `I want to save 2,000 USD for travel` → `I set aside 100 USD for travel` |
| Schedule a reminder | `Remind me to pay rent on the 1st of every month at 8 AM` |
| Track a renewal | `Track Netflix 10 USD on my card every month on the 5th` |
| Stop a reminder | `Stop reminders for Netflix` |
| Ask for a briefing | `Give me a quick check-in` |

**Reply to a purchase.** Use Telegram’s Reply on a recent confirmation or the original message and ask `How much was this?` or say `Change this to 18`. For a batch, reply to the individual photo. The bot checks the saved entry ID so sorting the sheet won’t redirect a correction to another purchase. It can look up the last 40 linked groups for up to seven days.

**Answer once for several photos.** When every open receipt needs a currency, reply `all CAD` or `both are in EUR`. If you send just a code, choose a photo, type its number or reply `both`. The bot remembers that choice for up to five minutes while the drafts stay unchanged. You can still answer one photo directly or send `#2 JPY`.

**One long receipt in two photos.** Send exactly two photos as one Telegram album, in either order. Include a few of the same item lines in both photos. The bot compares the originals before logging either one. When they match, it shows one preview or asks for a missing currency or final payment. Check the preview, then tap **Save one receipt**. Clearly separate purchases follow the usual individual flow. If the match is uncertain, both photos stay open for review. Use **Review as one receipt** or `/combine #1 #2 CAD` to select older drafts manually with their numbers and currency. The saved purchase includes fingerprints for both photos so either can be recognized on a resend.

**If the reader fails during a batch**, open `/pending` and tap **Recheck** to try the original Telegram file again. You have 30 minutes to review an open draft. Resending the same photos without a caption brings back the original drafts, even in reverse order. If a write was interrupted, check the sheet before trying again.

**Recheck a photo.** If the bot asks about an unclear receipt, tap **Recheck photo** or send `/recheck`. For a batch, use `/recheck #2`. The bot checks the original Telegram file and shows a preview before you save. The draft expires after 30 minutes. A fully discounted item can appear at zero when the paid items add up to the receipt total.

**Already logged it?** Send the photo. The bot skips an identical file or matching dated, paid items unless merchant or invoice details conflict. To intentionally repeat a skipped purchase, put `save again` on its own caption line.

**Look up a purchase.** Ask “Have I logged any movies lately?” to see up to five recent matches with dates and original prices. The bot treats “recently” as the last 30 calendar days including today. It can group equivalent saved tags, such as movies and cinema. Each row appears once, and mixed purchases show the amount for the entire saved row.

For less obvious matches, the bot groups items by receipt and checks manually logged expenses too. It sends OpenAI up to eight candidate summaries with merchant, date, currency, full bill total, up to ten item descriptions and prices, and whether the invoice numbers agree. The comparison uses a fingerprint for the invoice number. If the model is unavailable, strong matches such as the same date and total still get a review.

- **View original** shows the existing purchase. **Same purchase** keeps it as is and remembers the photo fingerprint while the saved entry is unchanged. **Save separately** records the new receipt once.
- If a single manual entry has the same total and currency and no receipt, **Link receipt ID** adds a fingerprint to the existing row. The sheet keeps its original amount and categories. The bot does not archive the image.
- Possible duplicates stay out of spending totals while you decide. Tap **Review** in an album summary or use `/pending` within 30 minutes. `/cancel` clears open requests and leaves saved purchases alone.

**Item tags.** Try `Clay for pottery 40 SAR, then a taxi for 12 SAR`. The AI tags each purchase separately. The first tag is the category used in reports. Other tags help you find the expense without counting it twice. If you say `Lee is my friend`, the bot can attach that relationship to expenses for Lee. It won’t ask you to define every relationship.

**Banter.** An occasional one-liner can appear below a saved text or voice expense. The same AI request that reads the purchase can write the line or leave it blank. The bot keeps it out of the spreadsheet, receipt batches, corrections and budget warnings. Banter starts on. Use `/banter off` for plain confirmations or `/banter on` to bring it back. `/banter` shows your current setting.

**Voice and receipts.** Record a voice note or upload a photo. Add `total only` as a receipt caption to save a single amount.

**Several receipts at once.** Send an album or several photos in quick succession. The bot groups matching sections of a long receipt for review, processes separate purchases individually and sends one summary with totals by currency, duplicates and anything that needs an answer. Try `/pending`, reply directly to a photo, write `#3 CAD` or send a voice note. **Skip** drops one open draft. `/cancel` stops queued photos and drops open drafts. It leaves saved rows in place.

**How the bot decides.** Printed currency and your corrections take priority. If a receipt lacks a currency, the AI looks for evidence of the merchant’s location. The bot checks the currency for that country and date using Unicode CLDR data. When the evidence is ambiguous, the bot asks you to confirm the currency. On a trip, you can tap the suggested trip currency if it matches what you paid. It also checks the item amounts against the paid total when available. Payment method is optional.

**Corrections.** Tap **Edit** or **Undo** on a saved expense. In a multi-item confirmation these buttons target the last item. Undo works only while that item is the latest expense. For a photo batch, ask the bot to list the entries and tell it which one to correct.

**Reminders.** Tap **In 1 hour** to snooze without moving the regular schedule. **Done** dismisses one occurrence. **Mark paid** logs a renewal on its due date. If you logged it yourself, use **Skip logging**. Stopping a reminder leaves the actual subscription with its provider unchanged.

## Commands

| Command | What it does |
| --- | --- |
| `/start` or `/help` | Show examples and help |
| `/today` · `/digest` | Show today’s spending or a check-in with the budget, next 24 hours and week so far |
| `/month` · `/chart` · `/insights` | Show categories, a chart or period comparisons. Add `YYYY-MM` for a past month, such as `/chart 2026-04` |
| `/trip` | Review trips. Use `/trip SAR YYYY-MM-DD Saudi Arabia` with your last day, or put your arrival date before the last day. End early with `/trip off` |
| `/budget` | Check progress. Set with `/budget 150 SAR` or disable with `/budget off` |
| `/wallets` · `/income` | Check balances or income by currency |
| `/debts` · `/goals` | Check outstanding loans or savings progress |
| `/subscriptions` · `/reminders` | List tracked renewals or scheduled reminders |
| `/undo` | Remove the most recent expense |
| `/undo_money` | Reverse the last wallet, income, loan or savings message, including all entries in it |
| `/banter` | Show the current setting. Use `/banter on` or `/banter off` to change it |
| `/recheck` | Reread an open photo and preview the items before saving |
| `/pending` | See queued receipts and answer or skip open questions |
| `/cancel` | Drop unfinished requests and stop queued receipts |

## How the totals work

<details>
<summary>Currency defaults, conversions, balances, split bills and timing</summary>

- **Currency.** The bot recognizes [166 currency codes](src/currency.ts). An ordinary text or voice purchase with no stated currency defaults to RWF outside a trip. An active trip supplies its own default. An explicit currency always wins. Include the currency for transfers to people.
- **Arrival dates.** If you started tracking after you arrived, use `/trip KES YYYY-MM-DD YYYY-MM-DD Kenya` with your arrival and departure dates. Ask “How much have I spent since I got here?” to include all purchases from arrival through today, even those without a trip tag. This leaves existing rows unchanged. To extend your stay, use the same destination and currency with an overlapping date range.
- **Rates.** The sheet keeps the original amount plus RWF, NGN and USD equivalents. Backdated purchases use rates available when logged. Reports in other currencies use the original amount where possible and convert other entries using the daily quote. [Rates by ExchangeRate-API](https://www.exchangerate-api.com/).
- **Filters.** “Show what I paid in SAR” filters by payment currency. “Show my total in SAR” converts the matching spending. Each row counts once in category totals, even with multiple tags.
- **Wallets.** Set an opening balance per currency and wallet. Cards and transfers use the bank wallet. Unassigned changes and wallets without starting balances appear separately. A new balance resets that wallet’s starting point. Income, exchanges, loans and savings contributions stay out of expense totals.
- **Splits.** A 180 SAR dinner shared by three records your 60 SAR share. If you covered the full bill, say so and name the person or group. The wallet reflects the full payment and `/debts` shows the remainder.
- **Timing.** During a trip, dates and daily reports use the destination’s local time when the bot can identify a single time zone. Check the zone in the trip confirmation. The default is Africa/Kigali (UTC+2). Reminders default to 09:00 and keep the time zone where you set them. The example cron runs at 19:00 UTC, with a Sunday recap and the previous month’s summary on the first day of the month. Daily budget alerts trigger at 80% and 100%. A budget continues after a trip.

</details>

## Where your data goes

| Service | What it handles |
| --- | --- |
| Telegram | Messages, uploaded files, button presses and reports in your bot chat |
| Cloudflare Worker | Webhook checks, message processing, calculations and chart rendering |
| Google Sheets | Expense rows, amounts, dates, tags, payment details, original input and receipt fingerprints. Input can include receipt extraction text or a voice transcript |
| Cloudflare Durable Object | Wallet movements, loans, goals, schedules, preferences, learned relationships, conversation context, links between recent Telegram message IDs and saved entry IDs, queued Telegram file IDs, receipt drafts and update records. The spreadsheet ID selects the ledger |
| Cloudflare KV | Cached Google access token, exchange rates, setup flags and digest delivery markers |
| OpenAI | Chat messages, relevant conversation history, tags, recent or referenced expenses, optional name hints, receipt images and text, candidate summaries for duplicate checks, and voice recordings for transcription. Responses requests use `store: false`. |

A spreadsheet export covers expenses only. It omits reminders, balances and other Durable Object records. Conversation context expires after 24 hours and unfinished requests expire after 30 minutes. These limits control what the bot recalls, not deletion from Telegram or the sheet.

Keep your bot in a private chat. The code checks the sender ID, but an authorized message sent in a group can produce a reply visible to the group. Review [SECURITY.md](SECURITY.md) before sharing logs, screenshots or bug reports.

## Troubleshooting

Start with `node docs/setup.mjs status` if you used the helper. It reads the locally generated secrets file for the path you chose. A past delivery error can remain visible after recovery, so check its timestamp and send a fresh `/start`.

| Symptom | What to check |
| --- | --- |
| `npm ci` shows an engine warning | Run `node --version`. Use Node 24 as specified in [`.nvmrc`](.nvmrc), then rerun `npm ci`. |
| `Expected one sender` | Send `/start` followed by a space and the exact `PAIRING_CODE` from `private/setup.env` to the new bot privately. Retry `prepare`. |
| Telegram already has a webhook | Use a fresh bot for setup. [Telegram disables polling while a webhook is active](https://core.telegram.org/bots/api#getupdates). The helper leaves existing deployments alone. |
| Worker loads but the bot stays silent | Check `status`, the Worker URL and the owner ID in `wrangler.jsonc`. Send `/start` from the same Telegram account. Check `npx wrangler tail` locally during a new request. |
| Telegram reports HTTP 403 | The deployed webhook secret must match the secret registered with Telegram. Redeploy with the same secrets file and rerun `connect`. |
| `/start` works but expense logging fails | Verify Sheets API access, spreadsheet ID, service-account Editor access and OpenAI model access. Review the sheet before retrying an interrupted write. |
| Buttons don’t respond | Use the owner’s private chat. Check that the webhook accepts `callback_query`. Refresh an old report before using its buttons. |
| Voice or photos fail but text works | Check the models below. Try a short audio clip or a clear photo with one receipt. |
| `Setup files already exist` | If you already prepared this bot, keep the generated files and continue with deployment or `connect`. For a different bot, use a separate clone, Worker and KV namespace. |
| The total looks unexpected | Check the trip dates, payment currency, daily exchange rate and filters. Use **See expenses** to inspect the underlying entries. |

## Configuration and maintenance

### Model settings

| Task | Default model | Where to change it |
| --- | --- | --- |
| Chat, expenses, receipt images, follow-ups and duplicate review | [GPT-5.4 mini](https://developers.openai.com/api/docs/models/gpt-5.4-mini) | [src/openai.ts](src/openai.ts) |
| Voice notes | [GPT Transcribe](https://developers.openai.com/api/reference/resources/audio/subresources/transcriptions/methods/create) | [src/transcribe.ts](src/transcribe.ts) |

The bot uses OpenAI for all model calls. Failed requests stay with the same provider. The app validates structured decisions and calculates results from your sheet. Try a fictional expense before sending personal data.

Set `vars.DISPLAY_NAME` for the evening greeting and `vars.KNOWN_PEOPLE_JSON` for optional name and tag hints. Keep personal values in your ignored config.

### Manual setup

<details>
<summary>Configure a Worker without the helper, or use a custom domain</summary>

1. Copy [wrangler.example.jsonc](wrangler.example.jsonc) to `wrangler.jsonc`. Use a new KV namespace and a dedicated sheet as described above.
2. Set `vars.TELEGRAM_ALLOWED_USER_ID` to your numeric Telegram **user ID as a string**. On an unused bot, read `message.from.id` from your own private update using [getUpdates](https://core.telegram.org/bots/api#getupdates) before registering a webhook. Verify the sender. A bot username or bot ID will not work.
3. Set `vars.GOOGLE_SHEET_ID` and `kv_namespaces[0].id`. Keep the binding names, migration and asset rule.
4. Supply all four [Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/) using Wrangler. `GOOGLE_SERVICE_ACCOUNT_JSON` must contain the complete JSON key as a string. The optional styling script in [scripts/](scripts/) uses a local file path instead.
5. Deploy with `npm run deploy -- --secrets-file PATH_TO_SECRETS_JSON`. Register [setWebhook](https://core.telegram.org/bots/api#setwebhook) with your public HTTPS URL ending in `/telegram`, `secret_token` equal to `TELEGRAM_WEBHOOK_SECRET`, `max_connections` set to `1` and `allowed_updates` set to `["message","callback_query"]`. Use a randomly generated secret that meets Telegram’s token rules.
6. Confirm the registered URL using [getWebhookInfo](https://core.telegram.org/bots/api#getwebhookinfo), then follow [Your first expense](#your-first-expense).

</details>

### Updating a running bot

On the first write after an upgrade, the bot checks the `Summary` tab for earlier versions of its currency, recent days and tag formulas. It replaces only recognized defaults and leaves custom formulas alone. The tag table groups each combination once so an expense with several tags counts once.

**Upgrading from the previous provider?** This version requires a dedicated `OPENAI_API_KEY` for all model calls. Review [where your data goes](#where-your-data-goes) first. The bot does not reuse the old receipt-only secret.

1. Before updating the connected deployment, add `OPENAI_API_KEY` as a Worker secret in Cloudflare or run `npx wrangler secret put OPENAI_API_KEY` in the configured project. Give it Responses write and Audio request permissions.
2. For a CLI install, update the required secret name in the ignored `wrangler.jsonc` and in the private secrets file. Remove the legacy chat model variable and unused Workers AI binding. Keep the other bindings and secrets unchanged. For a dashboard install, update the saved copy of the secrets too.
3. After deploying, try a text expense, a voice note and a sample receipt. Confirm that a lookup returns the saved entries before retiring old credentials.

Keep the original Worker name, spreadsheet ID, KV namespace and Durable Object migration. Changing the sheet ID selects a different set of wallet, conversation and reminder records. Keep a secure backup of your configuration and secrets outside Git.

**Cloudflare button.** The connected repository is a separate copy. Review and merge upstream changes into that copy, keeping its provisioned bindings intact. Check the deployment in Cloudflare. Retain `private/cloudflare.env` securely for `status` and `connect`. To rotate a secret, update it on the Worker and in that local file. Run `connect` again if the webhook secret changes.

**Wrangler CLI.** Confirm that the ignored `wrangler.jsonc` from your initial setup is still present. It takes precedence over the public `wrangler.toml` template. Run these commands from the original clone.

```sh
git pull --ff-only
npm ci
npm run check
npm run deploy
```

For this path, store `private/worker-secrets.json` securely. The `connect` and `status` commands read this file. You can remove `private/setup.env` once setup succeeds. Changing `private/setup.env` alone has no effect. To rotate credentials, update the secure source of your secrets and redeploy with `--secrets-file`. A changed webhook secret also requires running `connect` again. Revoke any exposed credentials at the provider.

## Development

```sh
npm run typecheck
npm test
npm run test:worker
npm run check
```

`npm run check` runs all three checks above it. The Worker tests exercise webhook routing, Durable Object storage and alarms with simulated external services. Use a separate test bot and spreadsheet for live integration checks. Use `npm run types` to regenerate public Worker types from the example configuration.

**Optional paid model tests.** Set `EXPENSE_EVAL_KEY` in your shell to a dedicated OpenAI test key and run `npm run test:model`. The tests send fictional scenarios to OpenAI and use no live ledger or Telegram account. To include a generated voice note and receipt photos, set `EXPENSE_EVAL_MEDIA=1` as well. The media tests require macOS `say`, FFmpeg and ImageMagick (`magick`). Keep test keys out of source control.

| Start here | Purpose |
| --- | --- |
| [Webhook](src/index.ts) and [ledger](src/ledger.ts) | Authenticate, serialize and deduplicate Telegram updates |
| [Parser](src/parse.ts) and [bot](src/bot.ts) | Interpret requests, clarify missing details and apply actions |
| [Queries](src/queries.ts) and [briefings](src/briefing.ts) | Calculate totals, compare periods and build follow-up options |
| [Sheets](src/sheets.ts), [finance](src/finance.ts) and [reminders](src/reminders.ts) | Store expenses, track money movements and schedule alerts |

GitHub Actions runs the tests, both Worker bundle checks and an npm audit. Dependabot checks npm packages and GitHub Actions weekly. To preview the static site, run `python3 -m http.server 8000 --bind 127.0.0.1 --directory docs` and visit `http://127.0.0.1:8000/`. Keep the demo free of personal data and live API calls.

Contributions are welcome. Use fictional examples, add a regression test for behavior changes and run `npm run check` before opening a pull request.

## License

The software is [MIT licensed](LICENSE). The [demo film and soundtrack](docs/media/README.md) are excluded. The site uses [Inter under the SIL Open Font License](docs/fonts/OFL.txt).
