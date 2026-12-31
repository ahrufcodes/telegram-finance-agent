import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

// Exercise the published commands in a clean directory. The preload replaces
// fetch before the helper runs, so no credential or request leaves this test.
const helper = resolve("docs/setup.mjs");
let root: string;
const read = (name: string) => readFileSync(join(root, name), "utf8");
const write = (name: string, value: string) => writeFileSync(join(root, name), value);

function run(...args: string[]) {
  const { status, stdout, stderr } = spawnSync(process.execPath, ["--import", "./fake.mjs", helper, ...args], {
    cwd: root, encoding: "utf8", timeout: 5000,
  });
  expect(stdout + stderr).not.toMatch(/dummy_token|dummy_key|dummy_provider/);
  return { status, stdout, stderr };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "finance-setup-"));
  copyFileSync("wrangler.example.jsonc", join(root, "wrangler.example.jsonc"));
  write("fake.mjs", `
    import { readFileSync, writeFileSync, existsSync } from 'node:fs';
    import { parseEnv } from 'node:util';
    const read = file => readFileSync(file, 'utf8');
    const result = value => Response.json({ok:true, result:value});
    globalThis.fetch = async (url, options) => {
      if (url === "https://telegram-finance-agent.example.workers.dev") {
        return new Response("telegram-finance-agent bot is up");
      }
      if (new URL(url).hostname !== "api.telegram.org") throw Error("unexpected host");
      if (url.endsWith("/getWebhookInfo")) {
        return result({ url:existsSync("hook") ? read("hook") : "", pending_update_count:0 });
      }
      if (url.endsWith("/getUpdates")) {
        const code = parseEnv(read("private/setup.env")).PAIRING_CODE;
        const update = (id, type, text) => ({ message: { from:{id}, chat:{id,type}, text } });
        const messages = [update(11,"group","/start "+code), update(22,"private","/start wrong")];
        if (!existsSync("no-owner")) messages.push(update(33, "private", "/start "+code));
        if (existsSync("ambiguous")) messages.push(update(44, "private", "/start "+code));
        return result(messages);
      }
      if (url.endsWith("/setWebhook")) {
        writeFileSync("request", options.body);
        writeFileSync("hook", JSON.parse(options.body).url);
        return result(true);
      }
      throw Error("unexpected request");
    };
  `);
  const init = run("init");
  expect(init.status).toBe(0);
  const code = read("private/setup.env").match(/PAIRING_CODE=([a-f0-9]+)/)?.[1];
  expect(init.stdout).toContain("/start " + code);
  write("private/setup.env", [
    "TELEGRAM_BOT_TOKEN=1:dummy_token", "OPENAI_API_KEY=dummy_provider",
    "GOOGLE_SHEET_ID=sampleSheet", "KV_NAMESPACE_ID=" + "f".repeat(32), "PAIRING_CODE=" + code,
  ].join("\n"));
  write("sample key.json", JSON.stringify({ type:"service_account", client_email:"fixture", private_key:"dummy_key\n" }));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("selects only the paired private sender, preserves key formatting and registers both update types", () => {
  expect(run("prepare", "sample key.json").status).toBe(0);
  const config = JSON.parse(read("wrangler.jsonc"));
  expect(config.vars).toMatchObject({TELEGRAM_ALLOWED_USER_ID:"33", GOOGLE_SHEET_ID:"sampleSheet"});
  expect(config.kv_namespaces[0].id).toBe("f".repeat(32));
  const secrets = JSON.parse(read("private/worker-secrets.json"));
  expect(Object.keys(secrets).sort()).toEqual(config.secrets.required.sort());
  expect(JSON.parse(secrets.GOOGLE_SERVICE_ACCOUNT_JSON)).toEqual(JSON.parse(read("sample key.json")));
  expect(secrets.TELEGRAM_WEBHOOK_SECRET).toMatch(/^[a-f0-9]{64}$/);
  const origin = "https://telegram-finance-agent.example.workers.dev";
  expect(run("connect", origin).status).toBe(0);
  expect(JSON.parse(read("request"))).toEqual({
    url: origin + "/telegram", secret_token: secrets.TELEGRAM_WEBHOOK_SECRET, max_connections: 1,
    allowed_updates: ["message", "callback_query"], drop_pending_updates: false,
  });
  expect(run("status").stdout).toContain("Pending updates: 0");
});

it("rejects missing or ambiguous pairings and leaves an existing webhook alone", () => {
  write("no-owner", "");
  expect(run("prepare", "sample key.json").stderr).toContain("Expected one sender");
  rmSync(join(root, "no-owner"));
  write("ambiguous", "");
  expect(run("prepare", "sample key.json").stderr).toContain("Expected one sender");
  write("hook", "https://example.org/existing");
  expect(run("prepare", "sample key.json").stderr).toContain("already has a webhook");
});

it("protects existing settings and refuses a different Worker or webhook", () => {
  expect(run("init").status).toBe(1);
  expect(run("prepare", "sample key.json").status).toBe(0);
  const first = read("private/worker-secrets.json");
  expect(run("prepare", "sample key.json").status).toBe(1);
  expect(read("private/worker-secrets.json")).toBe(first);
  expect(run("connect", "https://another.example.workers.dev").status).toBe(1);
  write("hook", "https://example.org/existing");
  expect(run("connect", "https://telegram-finance-agent.example.workers.dev").stderr).toContain("different webhook");
  expect(read("hook")).toBe("https://example.org/existing");
});

it("prepares six dashboard secrets without KV or a tracked owner ID, then connects the paired bot", () => {
  write("private/setup.env", read("private/setup.env").replace(/KV_NAMESPACE_ID=.*/, "KV_NAMESPACE_ID="));
  expect(run("prepare", "sample key.json").status).toBe(1);
  expect(run("cloud", "sample key.json", "invalid/name").status).toBe(1);
  expect(run("cloud", "sample key.json").status).toBe(0);
  const lines = read("private/cloudflare.env").trim().split("\n");
  expect(lines.shift()).toBe("WORKER_NAME=telegram-finance-agent");
  const secrets = Object.fromEntries(lines.map(line => {
    const i = line.indexOf("=");
    return [line.slice(0, i), line.slice(i + 1)];
  }));
  const template = readFileSync(resolve(".env.example"), "utf8");
  const keys = template.split("\n").filter(line => line.includes("=")).map(line => line.split("=")[0]);
  expect(Object.keys(secrets).sort()).toEqual(keys.sort());
  expect(keys).toHaveLength(6);
  expect(secrets.TELEGRAM_ALLOWED_USER_ID).toBe("33");
  expect(secrets.GOOGLE_SHEET_ID).toBe("sampleSheet");
  expect(JSON.parse(secrets.GOOGLE_SERVICE_ACCOUNT_JSON)).toEqual(JSON.parse(read("sample key.json")));
  expect(() => read("wrangler.jsonc")).toThrow();
  expect(run("cloud", "sample key.json").status).toBe(1);
  expect(run("connect", "https://different.example.workers.dev").status).toBe(1);
  expect(run("connect", "https://telegram-finance-agent.example.workers.dev").status).toBe(0);
  expect(JSON.parse(read("request")).secret_token).toBe(secrets.TELEGRAM_WEBHOOK_SECRET);
  expect(run("status").status).toBe(0);
});
