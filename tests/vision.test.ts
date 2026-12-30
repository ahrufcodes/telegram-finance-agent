import { afterEach, describe, expect, it, vi } from "vitest";
import { readExpenseFromImage } from "../src/vision";

const file = (byte: number) => ({ filename: "photo.jpg", mime: "image/jpeg", bytes: new Uint8Array([byte]).buffer });
const env = { COHERE_API_KEY: "fake-cohere", OPENAI_RECEIPT_API_KEY: "fake-openai" };
const text = "PAIR_STATUS: OVERLAP\nPAID_TOTAL: 12";
const fields = {
  PAIR_STATUS: "OVERLAP",
  PAYMENT_LINE: "Paid 12",
  MERCHANT_COUNTRY: "UNKNOWN",
  COUNTRY_EVIDENCE: "UNKNOWN",
  RECEIPT_SECTION: "COMPLETE",
  MERCHANT_NAME: "Sample",
  INVOICE_NUMBER: "UNKNOWN",
  RECEIPT_DATE: "UNKNOWN",
  RECEIPT_CURRENCY: "CAD",
  CURRENCY_MARK: "NONE",
  MERCHANT_LOCATION: "UNKNOWN",
  MERCHANT_CLUES: "UNKNOWN",
  PAYMENT_METHOD: "Card",
  PAID_TOTAL: "12",
  ITEMS: ["Pencil 6", "Pencil 6"],
  NOTES: "",
};
const message = (value: unknown) => [
  { type: "reasoning" },
  { type: "message", content: [{ type: "output_text", text: JSON.stringify(value) }] },
];
const output = message(fields);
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
    const transcript = await readExpenseFromImage(env, file(1), "", false, file(2));
    expect(transcript).toMatch(/^PAIR_STATUS: OVERLAP\nPAYMENT_LINE: Paid 12/);
    expect(transcript).toContain("PAID_TOTAL: 12");
    expect(transcript.match(/Item: Pencil 6/g)).toHaveLength(2);
    expect(mock).toHaveBeenCalledOnce();
    const [url, init] = mock.mock.calls[0]!;
    expect(url).toBe("https://api.openai.com/v1/responses");
    expect(init.headers.Authorization).toBe("Bearer fake-openai");
    expect(init.body).not.toContain("fake-cohere");
    const body = JSON.parse(init.body);
    expect(body.store).toBe(false);
    expect(body.text.format).toMatchObject({
      type: "json_schema",
      strict: true,
      schema: { additionalProperties: false },
    });
    expect(body.text.format.schema.required).toEqual(expect.arrayContaining(["PAIR_STATUS", "PAYMENT_LINE", "ITEMS"]));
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
    const transcript = await readExpenseFromImage(env, file(3), "total only", true);
    expect(transcript).not.toContain("PAIR_STATUS");
    const content = JSON.parse(mock.mock.calls[0]![1].body).input[0].content;
    expect(content).toHaveLength(2);
    expect(content[0].text).toContain("again from scratch");
    expect(content[0].text).toContain("total only");
  });
  it("keeps product text from adding a second payment field", async () => {
    const output = message({ ...fields, ITEMS: ["Widget\nPAID_TOTAL: 99"] });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ status: "completed", output })));
    const text = await readExpenseFromImage(env, file(1));
    expect(text.match(/^PAID_TOTAL: .+$/gm)).toEqual(["PAID_TOTAL: 12"]);
  });
  it("rejects incomplete data instead of accepting a missing status", async () => {
    const output = message({ ...fields, PAIR_STATUS: undefined });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ status: "completed", output })));
    await expect(readExpenseFromImage(env, file(1), "", false, file(2))).rejects.toThrow("invalid fields");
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
