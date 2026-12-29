# Security and privacy

## Before sharing a change

Use synthetic data for tests and bug reports. Leave personal names, real transactions, screenshots of receipts and deployment logs out of public issues. Check staged changes and commit metadata for personal information. Generate Worker types with `npm run types` using the sample configuration.

## Never commit

- `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `COHERE_API_KEY`
- Google service account JSON (`GOOGLE_SERVICE_ACCOUNT_JSON`)
- Real `wrangler.jsonc` (use `wrangler.example.jsonc`)
- `.dev.vars`, `.env`, or anything under `private/`

## Rotate if exposed

If a token or service account key was ever pasted into chat, committed, or logged:

1. Revoke / rotate it at the provider
2. `wrangler secret put …` again
3. Re-set the Telegram webhook secret if needed

## Personal allowlist

`TELEGRAM_ALLOWED_USER_ID` is intentional for a single-user bot. Do not remove that check for a public demo Worker without adding real auth.
