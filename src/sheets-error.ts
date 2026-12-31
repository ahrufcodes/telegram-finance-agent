type SheetsMethod = "GET" | "PUT" | "POST" | "auth";

// Only these fixed explanations can reach Telegram. Never include the Google
// response body, request URL, OAuth error description or spreadsheet contents.
const issues = {
  credentials: "I couldn’t sign in to Google Sheets. Check the bot’s Google service account.",
  access: "Google Sheets denied access. Check that the spreadsheet is shared with the bot’s service account.",
  missing: "I couldn’t find the spreadsheet in Google Sheets. Check the sheet ID and sharing settings.",
  limit: "Google Sheets received too many requests at once.",
  unavailable: "Google Sheets is temporarily unavailable.",
  timeout: "Google Sheets took too long to respond.",
  connection: "I couldn’t reach Google Sheets.",
  cache: "I couldn’t access the saved sign-in details for Google Sheets.",
  invalid: "Google Sheets returned a response I couldn’t read.",
  range: "I couldn’t find the requested range in Google Sheets.",
  rejected: "Google Sheets rejected the request.",
};
type Reason = keyof typeof issues;

function httpReason(method: SheetsMethod, status: number): Reason {
  if (status === 429) return "limit";
  if (status === 408 || status === 504) return "timeout";
  if (status >= 500) return "unavailable";
  if (method === "auth" || status === 401) return "credentials";
  if (status === 403) return "access";
  if (status === 404) return "missing";
  return "rejected";
}

export class SheetsError extends Error {
  constructor(readonly method: SheetsMethod, readonly reason: Reason, readonly status?: number) {
    super(`Sheets ${method} failed (${status ?? reason})`);
    this.name = "SheetsError";
  }

  static http(method: SheetsMethod, status: number) {
    return new SheetsError(method, httpReason(method, status), status);
  }

  get details() {
    return { operation: "sheets", method: this.method, reason: this.reason, status: this.status };
  }

  get explanation() { return issues[this.reason]; }

  reply(started: boolean) {
    if (started) return this.explanation + " I couldn’t confirm the change. Check the sheet before trying again.";
    const retry = ["connection", "timeout", "unavailable", "limit", "cache", "invalid"].includes(this.reason);
    return this.explanation + " No expense was changed." + (retry ? " Please try again shortly." : "");
  }
}

// Keep transport errors separate from HTTP failures. The caller owns retries
// and confirmation of potentially completed writes.
export async function googleRequest(method: SheetsMethod, url: string, init: RequestInit) {
  const signal = AbortSignal.timeout(20_000);
  try {
    return await fetch(url, { ...init, signal });
  } catch (error) {
    const timeout = signal.aborted || (error instanceof Error && error.name === "TimeoutError");
    throw new SheetsError(method, timeout ? "timeout" : "connection");
  }
}

export async function googleJson<T>(method: SheetsMethod, response: Response): Promise<T> {
  let data: T;
  try {
    data = await response.json<T>();
  } catch (error) {
    const timeout = error instanceof Error && error.name === "TimeoutError";
    throw new SheetsError(method, timeout ? "timeout" : "invalid", response.status);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new SheetsError(method, "invalid", response.status);
  return data;
}
