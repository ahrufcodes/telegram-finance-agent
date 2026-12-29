import { Resvg } from "@cf-wasm/resvg";
import inter from "@expo-google-fonts/inter/600SemiBold/Inter_600SemiBold.ttf";
import { formatMoney } from "./format";
import type { Chart } from "./reports";

const escape = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

// Only aggregate labels and values are rendered. No chart service receives ledger data.
export async function renderChart({ period, currency, total, categories }: Chart) {
  const bars = categories.slice(0, 8);
  if (categories.length > 8) bars.splice(7, 1, ["Remaining categories", categories.slice(7).reduce((sum, [, n]) => sum + n, 0)]);
  const height = 282 + bars.length * 99;
  const label = (x: number, y: number, text: string, size: number, color: string, end = false) =>
    `<text x="${x}" y="${y}" font-size="${size}" fill="${color}" text-anchor="${end ? "end" : "start"}">${escape(text)}</text>`;
  const svg = `<svg width="1000" height="${height}" xmlns="http://www.w3.org/2000/svg" font-family="Inter" font-weight="600">
    <rect width="1000" height="${height}" fill="#f5f8f6"/>
    <rect width="1000" height="210" fill="#103d38"/>
    ${label(56, 62, "SPENDING", 24, "#8ee6bf")}
    ${label(944, 62, period, 26, "#cdf1df", true)}
    ${label(52, 154, formatMoney(total, currency), 62, "white")}
    ${bars.map(([name, amount], i) => {
      const y = 277 + 99 * i;
      const ratio = total ? amount / total : 0;
      return `${label(56, y, name, 31, "#163e38")}
        ${label(792, y, formatMoney(amount, currency), 28, "#163e38", true)}
        ${label(944, y, Math.round(ratio * 100) + "%", 28, "#49716c", true)}
        <rect x="56" y="${y + 21}" width="888" height="15" rx="7" fill="#dfe9e6"/>
        <rect x="56" y="${y + 21}" width="${Math.max(0, 888 * ratio)}" height="15" rx="7" fill="${i ? "#42a58b" : "#06705c"}"/>`;
    }).join("")}
  </svg>`;
  const renderer = await Resvg.async(svg, { font: {
    fontBuffers: [new Uint8Array(inter)], defaultFontFamily: "Inter", loadSystemFonts: false,
  } });
  try {
    const rendered = renderer.render();
    try { return rendered.asPng(); } finally { rendered.free(); }
  } finally { renderer.free(); }
}
