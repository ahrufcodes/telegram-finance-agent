// Optional companion to the README. Run from the root of a fresh clone.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseEnv } from "node:util";

const input = "private/setup.env";
const dashboard = "private/cloudflare.env";
const secrets = "private/worker-secrets.json";
const config = "wrangler.jsonc";
const example = "wrangler.example.jsonc";
const updates = ["message", "callback_query"];

class SetupError extends Error {}
function check(ok, message) {
  if (!ok) throw new SetupError(message);
}

function read(path) {
  try { return readFileSync(path, "utf8"); }
  catch { throw new SetupError(`Could not read ${path}. Check the file location and permissions.`); }
}

function json(path) {
  const text = read(path);
  try { return JSON.parse(text); }
  catch { throw new SetupError(`Invalid JSON in ${path}.`); }
}

function create(path, text) {
  check(!existsSync(path), `${path} already exists. Keeping the original file.`);
  writeFileSync(path, text, { mode: 0o600, flag: "wx" });
}

async function telegram(token, method, data = {}) {
  check(/^\d+:[\w-]+$/.test(token), "Check the bot token from BotFather.");
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data),
    redirect: "error", signal: AbortSignal.timeout(15000),
  });
  check(response.ok, `Telegram ${method} returned HTTP ${response.status}. Check the token and webhook status.`);
  const payload = await response.json();
  check(payload.ok, `Telegram rejected ${method}.`);
  return payload.result;
}

function init() {
  mkdirSync("private", { recursive: true, mode: 0o700 });
  const code = randomBytes(12).toString("hex");
  create(input, `TELEGRAM_BOT_TOKEN=
OPENAI_API_KEY=
GOOGLE_SHEET_ID=
KV_NAMESPACE_ID=
# Keep this pairing code unchanged. Send only the /start message printed by init.
PAIRING_CODE=${code}
`);
  console.log(`Fill in ${input}. Leave KV_NAMESPACE_ID blank for the Cloudflare button. Send this message privately to your bot:\n/start ${code}`);
}

async function prepare(keyPath, cloud, workerName) {
  check(keyPath, "Pass the path to the Google service account JSON file.");
  check(!existsSync(config) && !existsSync(secrets) && !existsSync(dashboard), "Setup files already exist. Use connect or follow the update instructions.");
  const env = parseEnv(read(input));
  for (const key of ["TELEGRAM_BOT_TOKEN", "OPENAI_API_KEY", "GOOGLE_SHEET_ID", "PAIRING_CODE"]) {
    check(env[key], `Fill in ${key} in ${input}.`);
  }
  check(/^[\w-]+$/.test(env.GOOGLE_SHEET_ID), "Enter the spreadsheet ID without the URL.");
  if (cloud) {
    check(/^[a-z0-9][a-z0-9-]{0,62}$/.test(workerName), "Use a Worker name with lowercase letters, numbers and hyphens.");
    check(!/\s/.test(env.OPENAI_API_KEY), "Check the OpenAI API key.");
  } else check(/^[a-f0-9]{32}$/i.test(env.KV_NAMESPACE_ID), "Check the KV namespace ID from Wrangler.");
  check(/^[a-f0-9]{24}$/.test(env.PAIRING_CODE), "Use the original pairing code from init.");
  const key = json(keyPath);
  check(key?.type === "service_account" && key.client_email && key.private_key, "Use a Google service account JSON key.");
  const info = await telegram(env.TELEGRAM_BOT_TOKEN, "getWebhookInfo");
  check(!info.url, "This bot already has a webhook. Use a new bot for initial setup.");
  const pending = await telegram(env.TELEGRAM_BOT_TOKEN, "getUpdates", { allowed_updates: updates });
  const owners = new Set(pending.map(u => u.message).filter(m =>
    m?.chat?.type === "private" && Number.isSafeInteger(m.from?.id) && m.chat.id === m.from.id &&
    m.text === `/start ${env.PAIRING_CODE}`).map(m => m.from.id));
  check(owners.size === 1, "Expected one sender. Send the exact /start message from init privately to this bot, then retry.");
  const owner = String([...owners][0]);
  const credentials = {
    TELEGRAM_BOT_TOKEN: env.TELEGRAM_BOT_TOKEN,
    TELEGRAM_WEBHOOK_SECRET: randomBytes(32).toString("hex"),
    OPENAI_API_KEY: env.OPENAI_API_KEY,
    GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify(key),
  };
  if (cloud) {
    // One raw value per line. Embedded newlines in the JSON key stay escaped.
    const bindings = { ...credentials, TELEGRAM_ALLOWED_USER_ID: owner, GOOGLE_SHEET_ID: env.GOOGLE_SHEET_ID };
    const values = Object.entries(bindings).map(([key, value]) => key + "=" + value);
    create(dashboard, [`WORKER_NAME=${workerName}`, ...values, ""].join("\n"));
    console.log(`Paired one Telegram owner. Use the six values below WORKER_NAME in ${dashboard} with the Deploy to Cloudflare button. Nothing has been deployed.`);
    return;
  }
  const settings = json(example);
  settings.vars.TELEGRAM_ALLOWED_USER_ID = owner;
  settings.vars.GOOGLE_SHEET_ID = env.GOOGLE_SHEET_ID;
  settings.kv_namespaces.find(binding => binding.binding === "KV").id = env.KV_NAMESPACE_ID;
  create(config, JSON.stringify(settings, null, 2) + "\n");
  create(secrets, JSON.stringify(credentials) + "\n");
  console.log(`Paired one Telegram owner. Created ${config} and ${secrets}. Nothing has been deployed.`);
}

async function webhook(command, origin) {
  const cloud = existsSync(dashboard);
  check(!cloud || !existsSync(secrets), "Found two installations. Use one clone per bot.");
  const local = cloud ? parseEnv(read(dashboard)) : json(secrets);
  const { TELEGRAM_BOT_TOKEN: token, TELEGRAM_WEBHOOK_SECRET: secret } = local;
  let info = await telegram(token, "getWebhookInfo");
  if (command === "connect") {
    const name = cloud ? local.WORKER_NAME : json(config).name;
    check(/^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev\/?$/.test(origin) &&
      new URL(origin).hostname.split(".")[0] === name, "Use your deployed Worker's https://…workers.dev base URL.");
    const url = new URL("/telegram", origin).href;
    check(!info.url || info.url === url, "This bot points to a different webhook. Nothing changed.");
    check(/^[a-f0-9]{64}$/.test(secret ?? ""), "Missing or invalid generated webhook secret.");
    const health = await fetch(origin, { redirect: "error", signal: AbortSignal.timeout(15000) });
    check(health.ok && await health.text() === "telegram-finance-agent bot is up", "Worker health check failed. Check the deployment URL.");
    await telegram(token, "setWebhook", {
      url, secret_token: secret, max_connections: 1, allowed_updates: updates, drop_pending_updates: false,
    });
    info = await telegram(token, "getWebhookInfo");
    check(info.url === url, "Telegram did not confirm the expected webhook URL.");
  }
  if (!info.url) return console.log("No webhook registered.");
  console.log(`Webhook host: ${new URL(info.url).hostname}\nPending updates: ${info.pending_update_count}`);
  if (info.last_error_date) console.log(`Last delivery error: ${new Date(info.last_error_date * 1000).toISOString()}`);
}

const [command, argument, workerName] = process.argv.slice(2);
try {
  check(existsSync(example), "Run this command from the repository root.");
  if (command === "init") init();
  else if (command === "prepare") await prepare(argument, false);
  else if (command === "cloud") await prepare(argument, true, workerName ?? json(example).name);
  else if (command === "connect" || command === "status") await webhook(command, argument);
  else throw new SetupError("Use init, prepare <key-file>, cloud <key-file> [worker-name], connect <worker-url> or status.");
} catch (error) {
  // Provider and parser exceptions may include credentials or private values.
  console.error(error instanceof SetupError ? error.message : "Setup failed. Check your network connection and local file permissions.");
  process.exitCode = 1;
}
