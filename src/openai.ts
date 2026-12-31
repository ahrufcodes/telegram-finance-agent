import { fetchRead } from "./read-retry";

export const GPT_MODEL = "gpt-5.4-mini";

type Message = { role: "system" | "assistant" | "user"; content: string };
type Format = { type: string; name: string; strict: boolean; schema: unknown };

// This is the only inference endpoint for text and images. Keep history in the
// bot and require a completed, non-refused response before using any fields.
export async function responseText(key: string, request: {
  input: unknown[]; instructions?: string; text: { format: Format };
}, operation: string, signal: AbortSignal): Promise<string> {
  if (!key?.trim()) throw Error("Missing OpenAI key");
  const response = await fetchRead("https://api.openai.com/v1/responses", {
    method: "POST", redirect: "error", signal,
    headers: { Authorization: "Bearer " + key.trim(), "content-type": "application/json" },
    body: JSON.stringify({ model: GPT_MODEL, store: false, ...request }),
  }, 45000);
  if (!response.ok) throw Error(operation + " failed (" + response.status + ")");
  const result = await response.json<{
    status: string;
    output?: { type: string; content?: { type: string; text?: string }[] }[];
  }>();
  const parts = result.output?.filter(item => item.type === "message").flatMap(item => item.content ?? []);
  if (result.status !== "completed" || !parts?.length || parts.some(p => p.type !== "output_text" || !p.text?.trim())) {
    throw Error(operation + " returned no complete reading");
  }
  return parts.map(p => p.text).join("");
}

export async function structuredDecision(key: string, name: string, input: Message[], schema: unknown,
  signal = AbortSignal.timeout(15000)): Promise<unknown> {
  const raw = await responseText(key, {
    input, text: { format: { type: "json_schema", name, strict: true, schema } },
  }, "Expense interpretation", signal);
  try { return JSON.parse(raw); }
  catch { throw Error("Expense interpretation returned invalid JSON"); }
}
