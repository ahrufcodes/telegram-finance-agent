/** Retry only reads and model inference, never ledger writes or Telegram sends. */
export async function fetchRead(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const signal = init.signal ?? AbortSignal.timeout(timeoutMs);
  const request = () => fetch(url, { ...init, signal });
  const response = await request().catch((error: unknown) => {
    if (signal.aborted || !(error instanceof TypeError)) throw error;
    return null;
  });
  let delay = 400;
  if (response) {
    if (![408, 429, 500, 502, 503, 504].includes(response.status)) return response;
    const retryAfter = response.headers.get("Retry-After");
    if (retryAfter) {
      const ms = /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
      if (!Number.isFinite(ms) || ms > 4000) return response;
      delay = Math.max(delay, ms);
    } else if (response.status === 429) return response;
    await response.body?.cancel();
  }
  await new Promise((resolve) => setTimeout(resolve, delay));
  signal.throwIfAborted();
  return request();
}
