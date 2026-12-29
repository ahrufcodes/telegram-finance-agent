import { createSign } from "node:crypto";

type ServiceAccount = {
  client_email: string;
  private_key: string;
  token_uri?: string;
};

type TokenResponse = {
  access_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
};

export const getSheetsAccessToken = async (
  kv: KVNamespace,
  serviceAccountJson: string,
): Promise<string> => {
  const cached = await kv.get("google:access_token");
  if (cached) {
    return cached;
  }

  const sa = JSON.parse(serviceAccountJson) as ServiceAccount;
  const now = Math.floor(Date.now() / 1000);
  const assertion = signJwt(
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

  const body = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion,
  });

  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  const json = (await response.json()) as TokenResponse;
  if (!json.access_token) {
    throw new Error(json.error_description ?? json.error ?? "Google token exchange failed");
  }

  const ttl = Math.max(60, (json.expires_in ?? 3600) - 120);
  await kv.put("google:access_token", json.access_token, { expirationTtl: ttl });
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
