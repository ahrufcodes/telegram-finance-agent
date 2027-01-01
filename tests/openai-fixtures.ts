// Recreate the Responses wire format, including the unused required fields of
// strict structured output. Explicit fixture values are never inferred from prompts.
export function completion(value: unknown) {
  return Response.json({ status: "completed", output: [
    { type: "message", content: [{ type: "output_text", text: JSON.stringify(value) }] },
  ] });
}

export function modelReply(value: unknown, format: { name: string; schema: any }) {
  const fill = (field: any, data: any, key = ""): unknown => {
    if (field.type === "object") return Object.fromEntries(Object.keys(field.properties)
      .map(k => [k, fill(field.properties[k], data?.[k], k)]));
    if (field.type === "array") return (data ?? []).map((v: unknown) => fill(field.items, v));
    if (data !== undefined) return data;
    if (key === "missing") return "purchase";
    if (key === "source") return "none";
    if (key === "price_status") return "paid";
    if (field.enum && !field.enum.includes("")) return field.enum[0];
    return field.type === "number" ? 0 : "";
  };
  return completion(fill(format.schema, value));
}

// Existing Worker fixtures represent OCR transcripts. Encode the same fields
// and product lines as the image model's structured output.
export function visionReply(text: string, format: { schema: any }) {
  const data: Record<string, string | string[]> = {};
  for (const key of Object.keys(format.schema.properties)) data[key] = "UNKNOWN";
  data.RECEIPT_SECTION = "COMPLETE";
  data.RECEIPT_CURRENCY = "UNCLEAR";
  const items: string[] = [];
  for (const line of text.split("\n")) {
    const match = line.match(/^([A-Z_]+):\s*(.*)$/);
    if (match && Object.hasOwn(data, match[1]!)) data[match[1]!] = match[2]!;
    else if (line.trim()) items.push(line);
  }
  data.ITEMS = items;
  return completion(data);
}
