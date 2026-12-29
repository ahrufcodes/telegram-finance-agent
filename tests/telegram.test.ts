import { afterEach, expect, it, vi } from "vitest";
import { sendMessage, splitMessage } from "../src/telegram";
afterEach(()=>vi.unstubAllGlobals());
it("splits long answers within the message limit without cutting emoji",()=>{
  const text="a".repeat(3899)+"👍"+"b".repeat(5000);
  const chunks=splitMessage(text);
  expect(chunks.every(chunk=>chunk.length<=3900)).toBe(true);
  expect(chunks.join("")).toBe(text);
});
it("detects provider rejection even in a successful HTTP response",async()=>{
  vi.stubGlobal("fetch",vi.fn(async()=>Response.json({ok:false,description:"rejected"})));
  await expect(sendMessage("fake",1,"hello",{throwOnError:true})).rejects.toThrow("confirmation failed");
});
