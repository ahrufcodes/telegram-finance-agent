import { afterEach, describe, expect, it, vi } from "vitest";
import { readExpenseFromImage } from "../src/vision";

const file = (byte: number) => ({ filename: "photo.jpg", mime: "image/jpeg", bytes: new Uint8Array([byte]).buffer });
const env = { COHERE_API_KEY: "fake-cohere", OPENAI_RECEIPT_API_KEY: "fake-openai" };
const text = "PAIR_STATUS: OVERLAP\nPAID_TOTAL: 12";
const output = [{ type: "reasoning" }, { type: "message", content: [{ type: "output_text", text }] }];
afterEach(() => vi.unstubAllGlobals());

describe("receipt image providers", () => {
  it("leaves the existing provider active without the dedicated secret", async () => {
    const mock = vi.fn().mockResolvedValue(Response.json({ message: { content: [{ text }] } }));
    vi.stubGlobal("fetch", mock);
    expect(await readExpenseFromImage({ COHERE_API_KEY: "fake-cohere" }, file(1))).toBe(text);
    expect(mock).toHaveBeenCalledOnce();
    expect(mock.mock.calls[0]?.[0]).toBe("https://api.cohere.com/v2/chat");
  });
  it("submits both images to one OpenAI Responses request with storage off", async () => {
    const mock = vi.fn().mockResolvedValue(Response.json({ status: "completed", output }));
    vi.stubGlobal("fetch", mock);
    expect(await readExpenseFromImage(env, file(1), "", false, file(2))).toBe(text);
    expect(mock).toHaveBeenCalledOnce();
    const [url, init] = mock.mock.calls[0]!;
    expect(url).toBe("https://api.openai.com/v1/responses");
    expect(init.headers.Authorization).toBe("Bearer fake-openai");
    expect(init.body).not.toContain("fake-cohere");
    const body = JSON.parse(init.body);
    expect(body.store).toBe(false);
    expect(body.model).toBe("gpt-5.4-mini");
    expect(body.input[0].content).toEqual([
      { type: "input_text", text: expect.stringContaining("PAIR_STATUS") },
      { type: "input_image", image_url: "data:image/jpeg;base64,AQ==", detail: "high" },
      { type: "input_image", image_url: "data:image/jpeg;base64,Ag==", detail: "high" },
    ]);
  });
  it("uses the same provider on a single receipt recheck", async () => {
    const mock = vi.fn().mockResolvedValue(Response.json({ status: "completed", output }));
    vi.stubGlobal("fetch", mock);
    await readExpenseFromImage(env, file(3), "total only", true);
    const content = JSON.parse(mock.mock.calls[0]![1].body).input[0].content;
    expect(content).toHaveLength(2);
    expect(content[0].text).toContain("again from scratch");
    expect(content[0].text).toContain("total only");
  });
  it.each([
    [401, { error: { message: "not for logs" } }],
    [200, { status: "incomplete", output }],
    [200, { status: "completed", output: [{ type: "message", content: [{ type: "refusal" }] }] }],
  ] as const)("fails closed on invalid or incomplete image responses (%i)", async (status, body) => {
    const mock = vi.fn().mockResolvedValue(Response.json(body, { status }));
    vi.stubGlobal("fetch", mock);
    await expect(readExpenseFromImage(env, file(1))).rejects.toThrow(
      /^OpenAI vision (failed \(401\)|returned no complete reading)$/,
    );
    expect(mock).toHaveBeenCalledOnce();
    expect(mock.mock.calls[0]![0]).toBe("https://api.openai.com/v1/responses");
  });
});
