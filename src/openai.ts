import { fetchRead } from "./read-retry";

export const GPT_MODEL = "gpt-5.4-mini";

type Message = { role: "system" | "assistant" | "user"; content: string };
type Format = { type: string; name: string; strict: boolean; schema: unknown };

// Older Workers compatibility dates reject redirect: "error" before sending.
// Manual mode keeps credentials and data on the original host. Reject every
// non-2xx response here, including redirects, without reading the Location.
export async function postOpenAI(key: string, endpoint: "responses" | "audio/transcriptions",
  operation: string, body: string | FormData, signal: AbortSignal): Promise<Response> {
  if (!key?.trim()) throw Error("Missing OpenAI key");
  const headers: Record<string, string> = { Authorization: "Bearer " + key.trim() };
  if (typeof body === "string") headers["content-type"] = "application/json";
  const response = await fetchRead("https://api.openai.com/v1/" + endpoint, {
    method: "POST", redirect: "manual", headers, body, signal,
  }, 45000).catch(() => {
    // Retain the operation for diagnostics without logging request data.
    throw Error(operation + (signal.aborted ? " timed out" : " request failed before a response"));
  });
  if (!response.ok) throw Error(operation + " failed (" + response.status + ")");
  return response;
}

// This is the only inference endpoint for text and images. Keep history in the
// bot and require a completed, non-refused response before using any fields.
export async function responseText(key: string, request: {
  input: unknown[]; instructions?: string; text: { format: Format };
}, operation: string, signal: AbortSignal): Promise<string> {
  const response = await postOpenAI(key, "responses", operation,
    JSON.stringify({ model: GPT_MODEL, store: false, ...request }), signal);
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
