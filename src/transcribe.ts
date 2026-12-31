import { fetchRead } from "./read-retry";

export async function transcribeVoice(key: string, file: { bytes: ArrayBuffer; filename: string; mime: string }) {
  if (!key?.trim()) throw Error("Missing OpenAI key");
  if (file.bytes.byteLength < 200) throw Error("Voice note was empty or too short");
  const filename = file.filename.replace(/\.(oga|opus)$/i, ".ogg");
  const mime = /\.ogg$/i.test(filename) || /ogg|opus/i.test(file.mime) ? "audio/ogg" : file.mime;
  const form = new FormData();
  form.append("model", "gpt-transcribe");
  form.append("file", new Blob([file.bytes], { type: mime }), filename);
  const response = await fetchRead("https://api.openai.com/v1/audio/transcriptions", {
    method: "POST", redirect: "error", headers: { Authorization: "Bearer " + key.trim() }, body: form,
  }, 30000);
  if (!response.ok) throw Error("Voice transcription failed (" + response.status + ")");
  const result = await response.json<{ text?: string }>();
  if (typeof result.text !== "string" || !result.text.trim()) throw Error("No voice transcript");
  return result.text.trim();
}
