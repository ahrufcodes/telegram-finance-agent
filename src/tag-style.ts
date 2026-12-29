/** Stable colors for tag “chips” rendered as rich text in Sheets. */

export type Rgb = { red: number; green: number; blue: number };

const hexToRgb = (hex: string): Rgb => {
  const value = hex.replace("#", "");
  return {
    red: Number.parseInt(value.slice(0, 2), 16) / 255,
    green: Number.parseInt(value.slice(2, 4), 16) / 255,
    blue: Number.parseInt(value.slice(4, 6), 16) / 255,
  };
};

const PALETTE: Rgb[] = [
  hexToRgb("1B4332"), // forest
  hexToRgb("5B2C6F"), // purple
  hexToRgb("1D3557"), // navy
  hexToRgb("9A3412"), // rust
  hexToRgb("0F766E"), // teal
  hexToRgb("7C2D12"), // brown
  hexToRgb("3730A3"), // indigo
  hexToRgb("BE123C"), // rose
  hexToRgb("B45309"), // amber
  hexToRgb("0369A1"), // sky
];

const MUTED = hexToRgb("6B7280");
export const TAG_SEPARATOR = " · ";

export const colorForTag = (tag: string): Rgb => {
  let hash = 0;
  for (let i = 0; i < tag.length; i += 1) {
    hash = (hash * 31 + tag.charCodeAt(i)) >>> 0;
  }
  return PALETTE[hash % PALETTE.length]!;
};

export type TextFormatRun = {
  startIndex: number;
  format: {
    foregroundColor: Rgb;
    bold?: boolean;
    fontFamily?: string;
    fontSize?: number;
  };
};

export const buildTagsRichText = (
  tags: string[],
  fontFamily = "Roboto",
): { text: string; runs: TextFormatRun[] } => {
  const clean = tags.map((tag) => tag.trim().toLowerCase()).filter(Boolean);
  if (clean.length === 0) {
    return { text: "", runs: [] };
  }

  const text = clean.join(TAG_SEPARATOR);
  const runs: TextFormatRun[] = [];
  let index = 0;

  for (let i = 0; i < clean.length; i += 1) {
    const tag = clean[i]!;
    runs.push({
      startIndex: index,
      format: {
        foregroundColor: colorForTag(tag),
        bold: true,
        fontFamily,
        fontSize: 10,
      },
    });
    index += tag.length;
    if (i < clean.length - 1) {
      runs.push({
        startIndex: index,
        format: {
          foregroundColor: MUTED,
          bold: false,
          fontFamily,
          fontSize: 10,
        },
      });
      index += TAG_SEPARATOR.length;
    }
  }

  return { text, runs };
};

export const parseTagsCell = (value: unknown): string[] =>
  String(value ?? "")
    .split(/[,·|]/)
    .map((tag) => tag.trim().toLowerCase())
    .filter(Boolean);
