import { afterEach, expect, it, vi } from "vitest";
import { transcribeVoice } from "../src/transcribe";

const file = { bytes: new ArrayBuffer(300), filename: "note.oga", mime: "audio/opus" };
afterEach(() => vi.unstubAllGlobals());

it("uses GPT transcription for Telegram Opus notes without forcing a language", async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({text:"  Tea and cake  "}));
  vi.stubGlobal("fetch", fetch);
  expect(await transcribeVoice("test",file)).toBe("Tea and cake");
  const [url, init] = fetch.mock.calls[0]!;
  expect(url).toBe("https://api.openai.com/v1/audio/transcriptions");
  expect(init.redirect).toBe("manual");
  expect(init.body.get("model")).toBe("gpt-transcribe");
  expect(init.body.get("file").name).toBe("note.ogg");
  expect(init.body.get("language")).toBeNull();
});
it.each([307,403,200])("never sends a rejected or empty transcription to a second provider (%s)", async status => {
  const fetch = vi.fn().mockResolvedValue(Response.json({text:" ", error:{message:"private"}},{status}));
  vi.stubGlobal("fetch",fetch);
  await expect(transcribeVoice("test",file)).rejects.toThrow(/^(Voice transcription failed \((?:307|403)\)|No voice transcript)$/);
  expect(fetch).toHaveBeenCalledOnce();
});
