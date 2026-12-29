import { createSign } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

const loadDotEnv = () => {
  const path = resolve(process.cwd(), ".env");
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim().replace(/^['"]|['"]$/g, "");
    if (!(key in process.env)) process.env[key] = value;
  }
};

loadDotEnv();

const SHEET_ID = process.env.GOOGLE_SHEET_ID;
const SERVICE_ACCOUNT_PATH = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
if (!SHEET_ID || !SERVICE_ACCOUNT_PATH) {
  console.error(
    "Set GOOGLE_SHEET_ID and GOOGLE_SERVICE_ACCOUNT_JSON (local key file path) in .env for this optional script.",
  );
  process.exit(1);
}

const TAB = "Expenses";
const HEADERS = [
  "Logged",
  "Date",
  "What",
  "Tags",
  "Paid in",
  "Amount",
  "RWF",
  "NGN",
  "USD",
  "RWF per USD",
  "NGN per USD",
  "Rate source",
  "Rate date",
  "Original message",
  "Paid currency per USD",
  "Payment method",
  "Trip",
  "Receipt ID",
  "Entry ID",
  "Split count",
  "Full bill",
  "Fronted for",
];
const COLS = HEADERS.length;

const rgb = (hex) => ({
  red: Number.parseInt(hex.slice(1, 3), 16) / 255,
  green: Number.parseInt(hex.slice(3, 5), 16) / 255,
  blue: Number.parseInt(hex.slice(5, 7), 16) / 255,
});

const b64url = (value) =>
  Buffer.from(value).toString("base64").replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

const curlJson = (args) => {
  const out = execFileSync("curl", ["-sS", ...args], { encoding: "utf8", maxBuffer: 5_000_000 });
  return out ? JSON.parse(out) : {};
};

const accessToken = async (sa) => {
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(
    JSON.stringify({
      iss: sa.client_email,
      scope: "https://www.googleapis.com/auth/spreadsheets",
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600,
    }),
  )}`;
  const sign = createSign("RSA-SHA256");
  sign.update(unsigned);
  sign.end();
  const jwt = `${unsigned}.${sign.sign(sa.private_key, "base64url")}`;
  const json = curlJson([
    "https://oauth2.googleapis.com/token",
    "--data-urlencode",
    "grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer",
    "--data-urlencode",
    `assertion=${jwt}`,
  ]);
  if (!json.access_token) {
    throw new Error(json.error_description || json.error || "token failed");
  }
  return json.access_token;
};

const api = async (token, path, method, body) => {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}${path}`;
  const args = ["-sS", "-X", method, url, "-H", `Authorization: Bearer ${token}`];
  if (body) {
    args.push("-H", "content-type: application/json", "-d", JSON.stringify(body));
  }
  const json = curlJson(args);
  if (json.error) {
    throw new Error(`${method} ${path}: ${JSON.stringify(json.error).slice(0, 400)}`);
  }
  return json;
};

const headerAccent = (sheetId, column, color) => ({
  repeatCell: {
    range: {
      sheetId,
      startRowIndex: 0,
      endRowIndex: 1,
      startColumnIndex: column,
      endColumnIndex: column + 1,
    },
    cell: {
      userEnteredFormat: {
        backgroundColor: color,
        textFormat: {
          foregroundColor: rgb("#F8F4E8"),
          fontFamily: "Roboto",
          fontSize: 11,
          bold: true,
        },
        horizontalAlignment: "CENTER",
        verticalAlignment: "MIDDLE",
      },
    },
    fields: "userEnteredFormat(backgroundColor,textFormat,horizontalAlignment,verticalAlignment)",
  },
});

const sa = JSON.parse(readFileSync(SERVICE_ACCOUNT_PATH, "utf8"));
const token = await accessToken(sa);
const spreadsheet = await api(
  token,
  "?fields=sheets.properties,sheets.bandedRanges,sheets.basicFilter",
  "GET",
);
const sheet =
  spreadsheet.sheets.find((item) => item.properties?.title === TAB) ?? spreadsheet.sheets[0];
const sheetId = sheet.properties.sheetId;
console.log("sheet", sheet.properties.title, sheetId);

const cleanup = [];
const columns = sheet.properties.gridProperties?.columnCount;
if (columns && columns < COLS) {
  cleanup.push({ appendDimension: { sheetId, dimension: "COLUMNS", length: COLS - columns } });
}
if (sheet.properties.title !== TAB) {
  cleanup.push({
    updateSheetProperties: { properties: { sheetId, title: TAB }, fields: "title" },
  });
}
if (sheet.basicFilter) {
  cleanup.push({ clearBasicFilter: { sheetId } });
}
for (const band of sheet.bandedRanges ?? []) {
  cleanup.push({ deleteBanding: { bandedRangeId: band.bandedRangeId } });
}
if (cleanup.length) {
  await api(token, ":batchUpdate", "POST", { requests: cleanup });
}

await api(token, ":batchUpdate", "POST", {
  requests: [
    {
      updateSheetProperties: {
        properties: {
          sheetId,
          tabColor: rgb("#2D6A4F"),
          gridProperties: { frozenRowCount: 1, frozenColumnCount: 4 },
        },
        fields: "tabColor,gridProperties.frozenRowCount,gridProperties.frozenColumnCount",
      },
    },
    {
      updateDimensionProperties: {
        range: { sheetId, dimension: "ROWS", startIndex: 0, endIndex: 1 },
        properties: { pixelSize: 36 },
        fields: "pixelSize",
      },
    },
    {
      repeatCell: {
        range: {
          sheetId,
          startRowIndex: 0,
          endRowIndex: 1,
          startColumnIndex: 0,
          endColumnIndex: COLS,
        },
        cell: {
          userEnteredFormat: {
            backgroundColor: rgb("#1B4332"),
            textFormat: {
              foregroundColor: rgb("#F8F4E8"),
              fontFamily: "Roboto",
              fontSize: 11,
              bold: true,
            },
            horizontalAlignment: "CENTER",
            verticalAlignment: "MIDDLE",
          },
        },
        fields: "userEnteredFormat(backgroundColor,textFormat,horizontalAlignment,verticalAlignment)",
      },
    },
    headerAccent(sheetId, 3, rgb("#5C4B7A")),
    headerAccent(sheetId, 6, rgb("#2D6A4F")),
    headerAccent(sheetId, 7, rgb("#B08900")),
    headerAccent(sheetId, 8, rgb("#1D4E89")),
    ...[168, 118, 220, 240, 92, 112, 112, 112, 112, 124, 124, 210, 118, 280, 160, 140, 165, 118, 146, 94, 112, 146].map(
      (pixelSize, index) => ({
        updateDimensionProperties: {
          range: { sheetId, dimension: "COLUMNS", startIndex: index, endIndex: index + 1 },
          properties: { pixelSize },
          fields: "pixelSize",
        },
      }),
    ),
  ],
});

await api(token, `/values/${encodeURIComponent(`${TAB}!A1:V1`)}?valueInputOption=USER_ENTERED`, "PUT", {
  values: [HEADERS],
});

try {
  await api(token, ":batchUpdate", "POST", {
    requests: [
      {
        addBanding: {
          bandedRange: {
            range: { sheetId, startRowIndex: 1, startColumnIndex: 0, endColumnIndex: COLS },
            rowProperties: {
              firstBandColor: rgb("#F4EFE4"),
              secondBandColor: rgb("#FFFFFF"),
            },
          },
        },
      },
      {
        setBasicFilter: {
          filter: {
            range: { sheetId, startRowIndex: 0, startColumnIndex: 0, endColumnIndex: COLS },
          },
        },
      },
    ],
  });
} catch (error) {
  console.log("banding/filter optional", String(error).slice(0, 200));
}

const book = await api(token, "?fields=sheets.properties", "GET");
let summary = book.sheets.find((item) => item.properties?.title === "Summary");
let summaryId = summary?.properties?.sheetId;
if (summaryId === undefined) {
  const created = await api(token, ":batchUpdate", "POST", {
    requests: [
      {
        addSheet: {
          properties: {
            title: "Summary",
            index: 0,
            tabColor: rgb("#B08900"),
            gridProperties: { rowCount: 80, columnCount: 6 },
          },
        },
      },
    ],
  });
  summaryId = created.replies[0].addSheet.properties.sheetId;
}

const FONT = "Roboto";
const pal = {
  forest: rgb("#1B4332"),
  sage: rgb("#2D6A4F"),
  cream: rgb("#FAF7F2"),
  paper: rgb("#FFFFFF"),
  ink: rgb("#1C1917"),
  gold: rgb("#B08900"),
  navy: rgb("#1D4E89"),
  rwfSoft: rgb("#E7F2EB"),
  ngnSoft: rgb("#FBF4DC"),
  usdSoft: rgb("#E6EEF6"),
  headerText: rgb("#FAF7F2"),
  amber: rgb("#7A5B00"),
  line: rgb("#E8E2D8"),
};

const fill = (sid, r1, r2, c1, c2, userEnteredFormat) => ({
  repeatCell: {
    range: { sheetId: sid, startRowIndex: r1, endRowIndex: r2, startColumnIndex: c1, endColumnIndex: c2 },
    cell: { userEnteredFormat },
    fields: "userEnteredFormat",
  },
});
const rowH = (sid, start, end, pixelSize) => ({
  updateDimensionProperties: {
    range: { sheetId: sid, dimension: "ROWS", startIndex: start, endIndex: end },
    properties: { pixelSize },
    fields: "pixelSize",
  },
});
const colW = (sid, start, end, pixelSize) => ({
  updateDimensionProperties: {
    range: { sheetId: sid, dimension: "COLUMNS", startIndex: start, endIndex: end },
    properties: { pixelSize },
    fields: "pixelSize",
  },
});
const money = (sid, row, bg, fg, pattern) => [
  fill(sid, row, row + 1, 0, 4, {
    backgroundColor: bg,
    textFormat: { fontFamily: FONT, fontSize: 13, bold: true, foregroundColor: fg },
    verticalAlignment: "MIDDLE",
  }),
  fill(sid, row, row + 1, 0, 1, {
    backgroundColor: bg,
    textFormat: { fontFamily: FONT, fontSize: 11, bold: true, foregroundColor: fg },
    horizontalAlignment: "LEFT",
    padding: { top: 4, right: 8, bottom: 4, left: 14 },
  }),
  fill(sid, row, row + 1, 1, 4, {
    backgroundColor: bg,
    numberFormat: { type: "NUMBER", pattern },
    textFormat: { fontFamily: FONT, fontSize: 13, bold: true, foregroundColor: fg },
    horizontalAlignment: "RIGHT",
    padding: { top: 4, right: 12, bottom: 4, left: 8 },
  }),
];
const section = (sid, row) => [
  fill(sid, row, row + 1, 0, 5, {
    backgroundColor: pal.sage,
    textFormat: { foregroundColor: pal.headerText, bold: true, fontFamily: FONT, fontSize: 12 },
    verticalAlignment: "MIDDLE",
    padding: { top: 6, right: 12, bottom: 6, left: 14 },
  }),
  rowH(sid, row, row + 1, 34),
];
const tableHead = (sid, row) => [
  fill(sid, row, row + 1, 0, 5, {
    backgroundColor: pal.forest,
    textFormat: { foregroundColor: pal.headerText, fontFamily: FONT, fontSize: 10, bold: true },
    horizontalAlignment: "CENTER",
    verticalAlignment: "MIDDLE",
  }),
  fill(sid, row, row + 1, 0, 1, {
    backgroundColor: pal.forest,
    textFormat: { foregroundColor: pal.headerText, fontFamily: FONT, fontSize: 10, bold: true },
    horizontalAlignment: "LEFT",
    padding: { top: 4, right: 8, bottom: 4, left: 12 },
  }),
  fill(sid, row, row + 1, 2, 3, {
    backgroundColor: pal.sage,
    textFormat: { foregroundColor: pal.headerText, fontFamily: FONT, fontSize: 10, bold: true },
    horizontalAlignment: "CENTER",
  }),
  fill(sid, row, row + 1, 3, 4, {
    backgroundColor: pal.gold,
    textFormat: { foregroundColor: pal.headerText, fontFamily: FONT, fontSize: 10, bold: true },
    horizontalAlignment: "CENTER",
  }),
  fill(sid, row, row + 1, 4, 5, {
    backgroundColor: pal.navy,
    textFormat: { foregroundColor: pal.headerText, fontFamily: FONT, fontSize: 10, bold: true },
    horizontalAlignment: "CENTER",
  }),
  rowH(sid, row, row + 1, 28),
];
const dataRange = (sid, r1, r2) => [
  fill(sid, r1, r2, 0, 5, {
    backgroundColor: pal.paper,
    textFormat: { fontFamily: FONT, fontSize: 11, foregroundColor: pal.ink },
    verticalAlignment: "MIDDLE",
    padding: { top: 3, right: 10, bottom: 3, left: 12 },
  }),
  fill(sid, r1, r2, 1, 2, {
    backgroundColor: pal.paper,
    numberFormat: { type: "NUMBER", pattern: "#,##0" },
    textFormat: { fontFamily: FONT, fontSize: 11, foregroundColor: pal.ink },
    horizontalAlignment: "RIGHT",
  }),
  fill(sid, r1, r2, 2, 3, {
    backgroundColor: pal.rwfSoft,
    numberFormat: { type: "NUMBER", pattern: "#,##0" },
    textFormat: { fontFamily: FONT, fontSize: 11, foregroundColor: pal.sage, bold: true },
    horizontalAlignment: "RIGHT",
  }),
  fill(sid, r1, r2, 3, 4, {
    backgroundColor: pal.ngnSoft,
    numberFormat: { type: "NUMBER", pattern: "#,##0.00" },
    textFormat: { fontFamily: FONT, fontSize: 11, foregroundColor: pal.amber, bold: true },
    horizontalAlignment: "RIGHT",
  }),
  fill(sid, r1, r2, 4, 5, {
    backgroundColor: pal.usdSoft,
    numberFormat: { type: "NUMBER", pattern: "#,##0.00" },
    textFormat: { fontFamily: FONT, fontSize: 11, foregroundColor: pal.navy, bold: true },
    horizontalAlignment: "RIGHT",
  }),
];

const today = 'TEXT(TODAY(),"yyyy-mm-dd")';
const monthStart = 'TEXT(DATE(YEAR(TODAY()),MONTH(TODAY()),1),"yyyy-mm-dd")';
const monthEnd = 'TEXT(EOMONTH(TODAY(),0),"yyyy-mm-dd")';
const grid = [
  ["My expenses", "", "", "", ""],
  ["Live totals — they update as you log.", "", "", "", ""],
  ["", "", "", "", ""],
  ["Totals", "Today", "This month", "All time", ""],
  ["Spends", `=COUNTIFS(Expenses!B:B,${today})`, `=COUNTIFS(Expenses!B:B,">="&${monthStart},Expenses!B:B,"<="&${monthEnd})`, "=COUNTA(Expenses!C2:C)", ""],
  ["RWF", `=SUMIFS(Expenses!G:G,Expenses!B:B,${today})`, `=SUMIFS(Expenses!G:G,Expenses!B:B,">="&${monthStart},Expenses!B:B,"<="&${monthEnd})`, "=SUM(Expenses!G2:G)", ""],
  ["NGN", `=SUMIFS(Expenses!H:H,Expenses!B:B,${today})`, `=SUMIFS(Expenses!H:H,Expenses!B:B,">="&${monthStart},Expenses!B:B,"<="&${monthEnd})`, "=SUM(Expenses!H2:H)", ""],
  ["USD", `=SUMIFS(Expenses!I:I,Expenses!B:B,${today})`, `=SUMIFS(Expenses!I:I,Expenses!B:B,">="&${monthStart},Expenses!B:B,"<="&${monthEnd})`, "=SUM(Expenses!I2:I)", ""],
  ["", "", "", "", ""],
  ["Most-used payment currencies (top 5)", "", "", "", ""],
  ["Paid in", "Spends", "RWF", "NGN", "USD"],
  ['=IFERROR(QUERY(Expenses!E2:I,"select Col1, count(Col1), sum(Col3), sum(Col4), sum(Col5) where Col1 is not null group by Col1 order by count(Col1) desc limit 5 label count(Col1) \'\', sum(Col3) \'\', sum(Col4) \'\', sum(Col5) \'\' format Col3 \'#,##0\', Col4 \'#,##0.00\', Col5 \'#,##0.00\'",0),"")'],
  ["", "", "", "", ""],
  ["", "", "", "", ""],
  ["", "", "", "", ""],
  ["", "", "", "", ""],
  ["Recent days", "", "", "", ""],
  ["Date", "Spends", "RWF", "NGN", "USD"],
  ['=IFERROR(QUERY(Expenses!B2:I,"select Col1, count(Col1), sum(Col6), sum(Col7), sum(Col8) where Col1 is not null group by Col1 order by Col1 desc limit 21 label count(Col1) \'\', sum(Col6) \'\', sum(Col7) \'\', sum(Col8) \'\' format Col1 \'yyyy-mm-dd\', Col6 \'#,##0\', Col7 \'#,##0.00\', Col8 \'#,##0.00\'",0),"")'],
];
for (let i = 0; i < 22; i += 1) grid.push(["", "", "", "", ""]);
grid.push(
  ["By tags", "", "", "", ""],
  ["Tags", "Spends", "RWF", "NGN", "USD"],
  ['=IFERROR(QUERY(Expenses!D2:I,"select Col1, count(Col1), sum(Col4), sum(Col5), sum(Col6) where Col1 is not null group by Col1 order by sum(Col4) desc label count(Col1) \'\', sum(Col4) \'\', sum(Col5) \'\', sum(Col6) \'\' format Col4 \'#,##0\', Col5 \'#,##0.00\', Col6 \'#,##0.00\'",0),"")'],
);

await api(token, `/values/${encodeURIComponent("Summary!A1:F80")}:clear`, "POST", {});
await api(token, `/values/${encodeURIComponent("Summary!A1:E80")}?valueInputOption=USER_ENTERED`, "PUT", {
  values: grid,
});

const sid = summaryId;
try {
  await api(token, ":batchUpdate", "POST", {
    requests: [
      {
        unmergeCells: {
          range: { sheetId: sid, startRowIndex: 0, endRowIndex: 80, startColumnIndex: 0, endColumnIndex: 6 },
        },
      },
    ],
  });
} catch (error) {
  console.log("unmerge optional", String(error).slice(0, 200));
}

await api(token, ":batchUpdate", "POST", {
  requests: [
    {
      updateSheetProperties: {
        properties: {
          sheetId: sid,
          title: "Summary",
          index: 0,
          tabColor: pal.sage,
          gridProperties: { hideGridlines: true, rowCount: 80, columnCount: 6 },
        },
        fields: "title,index,tabColor,gridProperties.hideGridlines,gridProperties.rowCount,gridProperties.columnCount",
      },
    },
    fill(sid, 0, 80, 0, 6, {
      backgroundColor: pal.cream,
      textFormat: { fontFamily: FONT, fontSize: 11, foregroundColor: pal.ink },
      verticalAlignment: "MIDDLE",
    }),
    {
      mergeCells: {
        range: { sheetId: sid, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: 5 },
        mergeType: "MERGE_ALL",
      },
    },
    {
      mergeCells: {
        range: { sheetId: sid, startRowIndex: 1, endRowIndex: 2, startColumnIndex: 0, endColumnIndex: 5 },
        mergeType: "MERGE_ALL",
      },
    },
    fill(sid, 0, 1, 0, 5, {
      backgroundColor: pal.forest,
      textFormat: { foregroundColor: pal.headerText, fontFamily: FONT, fontSize: 22, bold: true },
      verticalAlignment: "MIDDLE",
      padding: { top: 8, right: 16, bottom: 8, left: 16 },
    }),
    fill(sid, 1, 2, 0, 5, {
      backgroundColor: pal.sage,
      textFormat: { foregroundColor: pal.headerText, fontFamily: FONT, fontSize: 11 },
      verticalAlignment: "MIDDLE",
      padding: { top: 4, right: 16, bottom: 4, left: 16 },
    }),
    rowH(sid, 0, 1, 56),
    rowH(sid, 1, 2, 32),
    rowH(sid, 2, 3, 16),
    rowH(sid, 3, 8, 30),
    rowH(sid, 8, 9, 16),
    fill(sid, 3, 4, 0, 4, {
      backgroundColor: pal.forest,
      textFormat: { foregroundColor: pal.headerText, fontFamily: FONT, fontSize: 11, bold: true },
      horizontalAlignment: "CENTER",
      verticalAlignment: "MIDDLE",
    }),
    fill(sid, 3, 4, 0, 1, {
      backgroundColor: pal.forest,
      textFormat: { foregroundColor: pal.headerText, fontFamily: FONT, fontSize: 11, bold: true },
      horizontalAlignment: "LEFT",
      padding: { top: 4, right: 8, bottom: 4, left: 14 },
    }),
    fill(sid, 4, 8, 0, 1, {
      backgroundColor: pal.paper,
      textFormat: { fontFamily: FONT, fontSize: 11, bold: true, foregroundColor: pal.ink },
      horizontalAlignment: "LEFT",
      padding: { top: 4, right: 8, bottom: 4, left: 14 },
    }),
    fill(sid, 4, 8, 1, 4, {
      backgroundColor: pal.paper,
      textFormat: { fontFamily: FONT, fontSize: 13, bold: true, foregroundColor: pal.ink },
      horizontalAlignment: "RIGHT",
      padding: { top: 4, right: 12, bottom: 4, left: 8 },
    }),
    fill(sid, 4, 5, 1, 4, {
      numberFormat: { type: "NUMBER", pattern: "#,##0" },
      textFormat: { fontFamily: FONT, fontSize: 13, bold: true, foregroundColor: pal.ink },
      horizontalAlignment: "RIGHT",
    }),
    ...money(sid, 5, pal.rwfSoft, pal.sage, "#,##0"),
    ...money(sid, 6, pal.ngnSoft, pal.amber, "#,##0.00"),
    ...money(sid, 7, pal.usdSoft, pal.navy, "#,##0.00"),
    {
      updateBorders: {
        range: { sheetId: sid, startRowIndex: 3, endRowIndex: 8, startColumnIndex: 0, endColumnIndex: 4 },
        top: { style: "SOLID", width: 1, color: pal.forest },
        bottom: { style: "SOLID", width: 1, color: pal.forest },
        left: { style: "SOLID", width: 1, color: pal.forest },
        right: { style: "SOLID", width: 1, color: pal.forest },
        innerHorizontal: { style: "SOLID", width: 1, color: pal.line },
        innerVertical: { style: "SOLID", width: 1, color: pal.line },
      },
    },
    ...[180, 132, 140, 140, 140, 24].map((pixelSize, index) => colW(sid, index, index + 1, pixelSize)),
    ...section(sid, 9),
    ...tableHead(sid, 10),
    ...dataRange(sid, 11, 16),
    ...section(sid, 16),
    ...tableHead(sid, 17),
    ...dataRange(sid, 18, 41),
    fill(sid, 18, 41, 0, 1, {
      numberFormat: { type: "DATE", pattern: "yyyy-mm-dd" },
      textFormat: { fontFamily: FONT, fontSize: 11, foregroundColor: pal.ink },
      backgroundColor: pal.paper,
      horizontalAlignment: "LEFT",
      padding: { top: 3, right: 8, bottom: 3, left: 12 },
    }),
    ...section(sid, 41),
    ...tableHead(sid, 42),
    ...dataRange(sid, 43, 80),
  ],
});

console.log("styled");
console.log("summary", summaryId);
