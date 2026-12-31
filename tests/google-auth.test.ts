import { afterEach, expect, it, vi } from "vitest";
import { getSheetsAccessToken } from "../src/google-auth";

vi.mock("node:crypto", () => ({
  createSign: () => ({ update() {}, end() {}, sign: () => "fake-signature" }),
}));
afterEach(() => vi.unstubAllGlobals());

const account = JSON.stringify({ client_email: "example@example.invalid", private_key: "test" });
it("keeps OAuth rejection details out of errors and does not cache a failed login", async () => {
  const kv = { get: async () => null, put: vi.fn() };
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({
    error: "invalid_grant", error_description: "sensitive details",
  }, {status:400})));
  const result = getSheetsAccessToken(kv as unknown as KVNamespace, account);
  await expect(result).rejects.toMatchObject({
    message:"Sheets auth failed (400)", details:{operation:"sheets", method:"auth", status:400, reason:"credentials"},
  });
  expect(kv.put).not.toHaveBeenCalled();
});

it("still caches a successful login and reuses the token for later reads", async () => {
  const kv = { get: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce("token"), put: vi.fn(async () => {}) };
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({access_token:"token", expires_in:3600})));
  for (let i=0; i<2; i++) expect(await getSheetsAccessToken(kv as unknown as KVNamespace, account)).toBe("token");
  expect(kv.put).toHaveBeenCalledWith("google:access_token", "token", {expirationTtl:3480});
  expect(fetch).toHaveBeenCalledOnce();
});
