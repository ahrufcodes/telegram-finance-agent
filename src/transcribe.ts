/** Telegram voice → text. Cohere first; Workers AI Whisper if Cohere returns blank/fails. */

type CohereTranscribeResponse = {
  text?: unknown;
  transcript?: unknown;
  transcription?: unknown;
  result?: { text?: unknown };
};

type WhisperResult = {
  text?: string;
  transcription?: string;
  vtt?: string;
};

const cohereFilename = (filename: string): string => {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".oga") || lower.endsWith(".opus")) {
    return `${filename.replace(/\.(oga|opus)$/i, "")}.ogg`;
  }
  return filename;
};

const asText = (value: unknown): string =>
  typeof value === "string" ? value.trim() : "";

const extractCohereText = (json: CohereTranscribeResponse): string => {
  for (const value of [json.text, json.transcript, json.transcription, json.result?.text]) {
    const text = asText(value);
    if (text) return text;
  }
  return "";
};

const extractWhisperText = (result: WhisperResult | string): string => {
  if (typeof result === "string") return result.trim();
  return asText(result.text) || asText(result.transcription);
};

const buildAudioForm = (file: {
  bytes: ArrayBuffer;
  filename: string;
  mime: string;
}): { form: FormData; filename: string; mime: string; byteLength: number } => {
  const bytes = new Uint8Array(file.bytes);
  const filename = cohereFilename(file.filename);
  const mime =
    filename.endsWith(".ogg") || file.mime.includes("ogg") || file.mime.includes("opus")
      ? "audio/ogg"
      : file.mime || "audio/ogg";

  // Cloudflare Workers: Blob + filename as 3rd append arg is more reliable than File.
  const form = new FormData();
  form.append("model", "cohere-transcribe-03-2026");
  form.append("language", "en");
  form.append("temperature", "0");
  form.append("file", new Blob([bytes], { type: mime }), filename);
  return { form, filename, mime, byteLength: bytes.byteLength };
};

const transcribeWithCohere = async (
  apiKey: string,
  file: { bytes: ArrayBuffer; filename: string; mime: string },
  endpoint: string,
): Promise<string> => {
  const { form, filename, mime, byteLength } = buildAudioForm(file);
  if (byteLength < 200) {
    throw new Error("short_audio");
  }

  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: "application/json",
    },
    body: form,
  });

  const rawBody = await response.text();
  if (!response.ok) {
    throw new Error(`cohere ${response.status}: ${rawBody.slice(0, 200)}`);
  }

  let json: CohereTranscribeResponse = {};
  try {
    json = JSON.parse(rawBody) as CohereTranscribeResponse;
  } catch {
    throw new Error(`cohere non-json: ${rawBody.slice(0, 120)}`);
  }

  const text = extractCohereText(json);
  if (!text) {
    console.error("cohere empty transcript", {
      endpoint,
      filename,
      mime,
      byteLength,
      keys: Object.keys(json),
      rawBody: rawBody.slice(0, 300),
    });
  }
  return text;
};

const uint8ToBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
};

const transcribeWithWorkersAi = async (
  ai: Ai,
  file: { bytes: ArrayBuffer; filename: string; mime: string },
): Promise<string> => {
  const bytes = new Uint8Array(file.bytes);
  if (bytes.byteLength < 200) {
    return "";
  }

  // Prefer turbo; fall back to classic whisper if needed.
  const models = [
    "@cf/openai/whisper-large-v3-turbo",
    "@cf/openai/whisper",
  ] as const;

  for (const model of models) {
    try {
      const result = (await ai.run(model, {
        audio: uint8ToBase64(bytes),
        task: "transcribe",
        language: "en",
      })) as WhisperResult | string;
      const text = extractWhisperText(result);
      if (text) {
        return text;
      }
      // Some bindings want raw byte arrays instead of base64.
      const alt = (await ai.run(model, {
        audio: [...bytes],
      })) as WhisperResult | string;
      const altText = extractWhisperText(alt);
      if (altText) {
        return altText;
      }
    } catch (error) {
      console.error(`workers ai ${model} failed`, error);
    }
  }
  return "";
};

export const transcribeVoice = async (
  apiKey: string,
  file: { bytes: ArrayBuffer; filename: string; mime: string },
  ai?: Ai,
): Promise<string> => {
  const endpoints = [
    "https://api.cohere.com/v2/audio/transcriptions",
    "https://api.cohere.com/compatibility/v1/audio/transcriptions",
  ];

  let lastError: unknown;
  for (const endpoint of endpoints) {
    try {
      const text = await transcribeWithCohere(apiKey, file, endpoint);
      if (text) {
        return text;
      }
    } catch (error) {
      lastError = error;
      console.error("cohere transcribe attempt failed", endpoint, error);
    }
  }

  if (ai) {
    const fallback = await transcribeWithWorkersAi(ai, file);
    if (fallback) {
      return fallback;
    }
  }

  if (lastError instanceof Error && lastError.message === "short_audio") {
    throw new Error("Voice note was empty or too short — try again.");
  }

  throw new Error(
    "Couldn't transcribe that voice note. Please send it again, or type it.",
  );
};
