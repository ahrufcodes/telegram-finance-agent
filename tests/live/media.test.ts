import { makeFixtures } from "./media-fixtures";
import { beforeAll, describe, expect, it } from "vitest";
import { evaluateImages, evaluateVoice } from "./media";

// Requires macOS say, ffmpeg and ImageMagick. No recordings or screenshots
// from the computer are used. Files are built in an isolated temp folder.
describe.skipIf(process.env.EXPENSE_EVAL_MEDIA !== "1")("synthetic voice and photos", () => {
  const key = process.env.EXPENSE_EVAL_KEY;
  let files: ReturnType<typeof makeFixtures>;
  beforeAll(() => {
    if (!key) throw Error("Missing EXPENSE_EVAL_KEY");
    files = makeFixtures();
  });
  it("transcribes and logs two amounts from one voice note", async () => {
    expect(await evaluateVoice(key!, files.voice)).toBe(true);
  });
  it("reads eight lines including a free item and infers the payment currency", async () => {
    expect(await evaluateImages(key!, files.whole)).toBe(true);
  });
  it("previews one payment from two overlapping crops in reverse order", async () => {
    expect(await evaluateImages(key!, files.bottom, files.top)).toBe(true);
  });
});
