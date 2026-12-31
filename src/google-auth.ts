import { createSign } from "node:crypto";
import { googleJson, googleRequest, SheetsError } from "./sheets-error";

type ServiceAccount = {
  client_email: string;
  private_key: string;
  token_uri?: string;
};

type TokenResponse = {
  access_token?: string;
  expires_in?: number;
};

export const getSheetsAccessToken = async (
  kv: KVNamespace,
  serviceAccountJson: string,
): Promise<string> => {
  const cached = await kv.get("google:access_token").catch(() => { throw new SheetsError("auth", "cache"); });
  if (cached) {
    return cached;
  }

  let assertion: string;
  try {
    const sa = JSON.parse(serviceAccountJson) as ServiceAccount;
    const now = Math.floor(Date.now() / 1000);
    assertion = signJwt(
      { alg: "RS256", typ: "JWT" },
      {
        iss: sa.client_email,
        scope: "https://www.googleapis.com/auth/spreadsheets",
        aud: sa.token_uri ?? "https://oauth2.googleapis.com/token",
        iat: now,
        exp: now + 3600,
      },
      sa.private_key,
    );
  } catch {
    throw new SheetsError("auth", "credentials");
  }

  const body = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion,
  });

  const response = await googleRequest("auth", "https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!response.ok) throw SheetsError.http("auth", response.status);
  const json = await googleJson<TokenResponse>("auth", response);
  if (typeof json.access_token !== "string" || !json.access_token.trim())
    throw new SheetsError("auth", "invalid", response.status);

  const ttl = Math.max(60, (json.expires_in ?? 3600) - 120);
  await kv.put("google:access_token", json.access_token, { expirationTtl: ttl })
    .catch(() => { throw new SheetsError("auth", "cache"); });
  return json.access_token;
};

const signJwt = (header: object, payload: object, pem: string): string => {
  const unsigned = `${toBase64Url(JSON.stringify(header))}.${toBase64Url(JSON.stringify(payload))}`;
  const sign = createSign("RSA-SHA256");
  sign.update(unsigned);
  sign.end();
  const signature = sign.sign(pem.replaceAll("\\n", "\n"), "base64url");
  return `${unsigned}.${signature}`;
};

const toBase64Url = (value: string): string => {
  return btoa(value).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
};
