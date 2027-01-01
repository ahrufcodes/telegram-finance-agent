import { summaryRowCount, summaryValues } from "./summary-grid.mjs";
import { entrySnapshot } from "./receipt-matches";
import { loadPeopleMap } from "./people";
import { getSheetsAccessToken } from "./google-auth";
import { googleJson, googleRequest, SheetsError } from "./sheets-error";
import { HEADERS, parsePaymentMethod, SHEET_TAB, SUMMARY_TAB, type ExpenseDetails } from "./types";
import { parseCurrency } from "./currency";
import { nowInKigaliFriendly, ratePerUsd } from "./fx";
import { sheetDateCellToIso } from "./dates";
import { buildTagsRichText, parseTagsCell, TAG_SEPARATOR } from "./tag-style";
import type { ConvertedRow, Currency } from "./types";

type Spreadsheet = {
  spreadsheetId?: string;
  sheets?: Array<{
    properties?: { sheetId?: number; title?: string; index?: number; gridProperties?: { columnCount?: number; rowCount?: number } };
    bandedRanges?: Array<{ bandedRangeId?: number }>;
    basicFilter?: object;
  }>;
};

type ValueRange = {
  values?: unknown[][];
};

type AppendResult = {
  updatedSpreadsheet?: { sheets?: Array<{
    properties?: { sheetId?: number };
    data?: Array<{
      startColumn?: number;
      startRow?: number;
      rowData?: Array<{ values?: Array<{ userEnteredValue?: { stringValue?: string } }> }>;
    }>;
  }> };
};

type BatchUpdateResponse = {
  replies?: Array<{ addSheet?: { properties?: { sheetId?: number } } }>;
};

const PREVIOUS_LAYOUT_KEY = "sheet:layout:v12";
const LAYOUT_KEY = PREVIOUS_LAYOUT_KEY + ":summary-v2";
const COLS = HEADERS.length;
const FONT = "Roboto";

const rgb = (hex: string): { red: number; green: number; blue: number } => {
  const value = hex.replace("#", "");
  return {
    red: Number.parseInt(value.slice(0, 2), 16) / 255,
    green: Number.parseInt(value.slice(2, 4), 16) / 255,
    blue: Number.parseInt(value.slice(4, 6), 16) / 255,
  };
};

/**
 * Fields allowed on SheetProperties (per-tab).
 * Never use SpreadsheetProperties here — especially `defaultFormat`
 * (that caused 400s and blocked expense logging).
 */
const assertSheetPropertyFields = (fields: string): void => {
  if (/\bdefaultFormat\b/i.test(fields)) {
    throw new Error(
      "Invalid Sheets request: defaultFormat belongs on SpreadsheetProperties, not SheetProperties",
    );
  }
};

const updateSheetProps = (
  sheetId: number,
  properties: {
    title?: string;
    index?: number;
    tabColor?: ReturnType<typeof rgb>;
    gridProperties?: Record<string, unknown>;
    hidden?: boolean;
  },
  fields: string,
): object => {
  assertSheetPropertyFields(fields);
  return {
    updateSheetProperties: {
      properties: { sheetId, ...properties },
      fields,
    },
  };
};

export const ensureSheetLayout = async (env: Env): Promise<void> => {
  const already = await env.KV.get(LAYOUT_KEY);
  if (already === "ok") {
    return;
  }

  try {
    const token = await getSheetsAccessToken(env.KV, env.GOOGLE_SERVICE_ACCOUNT_JSON);
    if (await env.KV.get(PREVIOUS_LAYOUT_KEY) === "ok") {
      await upsertSummarySheet(token, env.GOOGLE_SHEET_ID, true);
    } else {
      await applySheetStyle(token, env.GOOGLE_SHEET_ID);
    }
    await env.KV.put(LAYOUT_KEY, "ok");
  } catch (error) {
    // Styling must never block logging an expense.
    console.error("ensureSheetLayout failed (continuing without style)");
  }
};

export const applySheetStyle = async (token: string, spreadsheetId: string): Promise<void> => {
  const spreadsheet = await sheetsGet<Spreadsheet>(
    token,
    spreadsheetId,
    `?fields=sheets.properties,sheets.bandedRanges,sheets.basicFilter`,
  );
  const sheet =
    spreadsheet.sheets?.find((item) => item.properties?.title === SHEET_TAB) ??
    spreadsheet.sheets?.[0];
  const sheetId = sheet?.properties?.sheetId;
  if (!sheet || sheetId === undefined) {
    throw new Error("Spreadsheet has no sheets");
  }

  const cleanup: object[] = [];
  const columns = sheet.properties?.gridProperties?.columnCount;
  if (columns && columns < COLS) {
    cleanup.push({ appendDimension: { sheetId, dimension: "COLUMNS", length: COLS - columns } });
  }
  if (sheet.properties?.title !== SHEET_TAB) {
    cleanup.push(updateSheetProps(sheetId, { title: SHEET_TAB }, "title"));
  }
  if (sheet.basicFilter) {
    cleanup.push({ clearBasicFilter: { sheetId } });
  }
  for (const band of sheet.bandedRanges ?? []) {
    if (band.bandedRangeId !== undefined) {
      cleanup.push({ deleteBanding: { bandedRangeId: band.bandedRangeId } });
    }
  }
  if (cleanup.length > 0) {
    await sheetsPost(token, spreadsheetId, ":batchUpdate", { requests: cleanup });
  }

  await sheetsPost(token, spreadsheetId, ":batchUpdate", { requests: coreStyleRequests(sheetId) });
  await sheetsPut(token, spreadsheetId, `${SHEET_TAB}!A1:V1`, [[...HEADERS]]);

  try {
    await sheetsPost(token, spreadsheetId, ":batchUpdate", {
      requests: [bandingRequest(sheetId), filterRequest(sheetId)],
    });
  } catch {
    try {
      await sheetsPost(token, spreadsheetId, ":batchUpdate", {
        requests: [bandingRequest(sheetId)],
      });
    } catch {
      // optional
    }
  }

  try {
    await upsertSummarySheet(token, spreadsheetId);
  } catch (error) {
    console.error("upsertSummarySheet failed (Expenses style still applied)");
  }
};

const coreStyleRequests = (sheetId: number): object[] => {
  const header = rgb("1B4332");
  const headerText = rgb("F8F4E8");
  const rwf = rgb("2D6A4F");
  const ngn = rgb("B08900");
  const usd = rgb("1D4E89");
  const tags = rgb("5C4B7A");

  return [
    updateSheetProps(
      sheetId,
      {
        tabColor: rgb("2D6A4F"),
        gridProperties: { frozenRowCount: 1, frozenColumnCount: 4 },
      },
      "tabColor,gridProperties.frozenRowCount,gridProperties.frozenColumnCount",
    ),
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
          startRowIndex: 1,
          startColumnIndex: 0,
          endColumnIndex: COLS,
        },
        cell: {
          userEnteredFormat: {
            textFormat: { fontFamily: FONT, fontSize: 11 },
          },
        },
        fields: "userEnteredFormat.textFormat.fontFamily,userEnteredFormat.textFormat.fontSize",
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
            backgroundColor: header,
            textFormat: {
              foregroundColor: headerText,
              fontFamily: FONT,
              fontSize: 11,
              bold: true,
            },
            horizontalAlignment: "CENTER",
            verticalAlignment: "MIDDLE",
          },
        },
        fields:
          "userEnteredFormat(backgroundColor,textFormat,horizontalAlignment,verticalAlignment)",
      },
    },
    headerAccent(sheetId, 3, tags),
    headerAccent(sheetId, 6, rwf),
    headerAccent(sheetId, 7, ngn),
    headerAccent(sheetId, 8, usd),
    numberFormat(sheetId, 5, 6, "#,##0.####"),
    numberFormat(sheetId, 6, 7, "#,##0"),
    numberFormat(sheetId, 7, 9, "#,##0.00"),
    numberFormat(sheetId, 9, 11, "#,##0.00"),
    wrapColumn(sheetId, 2),
    wrapColumn(sheetId, 3),
    wrapColumn(sheetId, 13),
    ...columnWidths(sheetId, [168, 118, 220, 240, 92, 112, 112, 112, 112, 124, 124, 210, 118, 280, 160, 140, 165, 118, 146, 94, 112, 146]),
  ];
};

const bandingRequest = (sheetId: number) => ({
  addBanding: {
    bandedRange: {
      range: {
        sheetId,
        startRowIndex: 1,
        startColumnIndex: 0,
        endColumnIndex: COLS,
      },
      rowProperties: {
        firstBandColor: rgb("F4EFE4"),
        secondBandColor: rgb("FFFFFF"),
      },
    },
  },
});

const filterRequest = (sheetId: number) => ({
  setBasicFilter: {
    filter: {
      range: {
        sheetId,
        startRowIndex: 0,
        startColumnIndex: 0,
        endColumnIndex: COLS,
      },
    },
  },
});

// Match only formulas emitted by previous releases. A user's own formulas,
// labels, totals and charts must survive a Worker update.
function legacyQuery(range: string, first: number, order: string) {
  const sums = [first, first + 1, first + 2].map(i => `sum(Col${i})`);
  const selected = ["count(Col1)", ...sums];
  const labels = selected.map(s => s + " ''");
  const formats = [`Col${first} '#,##0'`, `Col${first + 1} '#,##0.00'`, `Col${first + 2} '#,##0.00'`];
  if (range === "Expenses!B2:I") formats.unshift("Col1 'yyyy-mm-dd'");
  return `=IFERROR(QUERY(${range},"select Col1, ${selected.join(", ")} where Col1 is not null group by Col1${order} label ${labels.join(", ")} format ${formats.join(", ")}",0),"")`;
}

function summaryRepairs(sheetId: number, values: unknown[][], currentRows: number, rowCount: number) {
  const grid = summaryValues();
  const requests: object[] = [];
  const replace = (rowIndex: number) => {
    const value = grid[rowIndex]![0]!;
    const userEnteredValue = value.startsWith("=") ? { formulaValue: value } : { stringValue: value };
    requests.push({ updateCells: {
      start: { sheetId, rowIndex, columnIndex: 0 },
      rows: [{ values: [{ userEnteredValue }] }], fields: "userEnteredValue",
    } });
  };
  const a = (row: number) => values[row - 1]?.[0];
  if (a(10) === "By currency you paid in" && a(12) === legacyQuery("Expenses!E2:I", 3, "")) {
    replace(9);
    replace(11);
  } else if (a(10) === grid[9]![0] && a(12) === legacyQuery("Expenses!E2:I", 3, " order by count(Col1) desc limit 5")) {
    replace(11);
  }
  const mixedDates = '{ARRAYFORMULA(IF(ISNUMBER(Expenses!B2:B),TEXT(Expenses!B2:B,"yyyy-mm-dd"),Expenses!B2:B)),Expenses!C2:I}';
  if (a(17) === "Recent days" && [mixedDates, "Expenses!B2:I"].some(range =>
    a(19) === legacyQuery(range, 6, " order by Col1 desc limit 21"))) replace(18);

  if (a(42) === "By tags" && a(44) === legacyQuery("Expenses!D2:I", 4, " order by sum(Col4) desc")) {
    if (currentRows < rowCount) {
      requests.push({ appendDimension: { sheetId, dimension: "ROWS", length: rowCount - currentRows } });
      requests.push(...summaryDataRange(sheetId, currentRows, rowCount));
    }
    requests.push(wrapSummaryTags(sheetId, rowCount));
    replace(41);
    replace(43);
  }
  return requests;
}

const wrapSummaryTags = (sheetId: number, endRowIndex: number) => ({
  repeatCell: {
    range: { sheetId, startRowIndex: 43, endRowIndex, startColumnIndex: 0, endColumnIndex: 1 },
    cell: { userEnteredFormat: { wrapStrategy: "WRAP" } },
    fields: "userEnteredFormat.wrapStrategy",
  },
});

const upsertSummarySheet = async (token: string, spreadsheetId: string, upgradeOnly = false): Promise<void> => {
  const spreadsheet = await sheetsGet<Spreadsheet>(
    token,
    spreadsheetId,
    `?fields=sheets.properties`,
  );
  const summary = spreadsheet.sheets?.find((item) => item.properties?.title === SUMMARY_TAB);
  const expenses = spreadsheet.sheets?.find(item => item.properties?.title === SHEET_TAB);
  const rowCount = summaryRowCount(
    expenses?.properties?.gridProperties?.rowCount, summary?.properties?.gridProperties?.rowCount,
  );
  let sheetId = summary?.properties?.sheetId;

  if (sheetId !== undefined) {
    const size = summary?.properties?.gridProperties;
    if ((size?.rowCount ?? 80) < 44 || (size?.columnCount ?? 6) < 5) return;
    const existing = await sheetsGet<ValueRange>(token, spreadsheetId,
      `/values/${encodeURIComponent(`${SUMMARY_TAB}!A1:E44`)}?valueRenderOption=FORMULA`);
    if (existing.values?.length || upgradeOnly) {
      const requests = summaryRepairs(sheetId, existing.values ?? [], size?.rowCount ?? 80, rowCount);
      if (requests.length) await sheetsPost(token, spreadsheetId, ":batchUpdate", { requests });
      return;
    }
  } else {
    if (upgradeOnly) return;
    const created = await sheetsPost<BatchUpdateResponse>(token, spreadsheetId, ":batchUpdate", {
      requests: [
        {
          addSheet: {
            properties: {
              title: SUMMARY_TAB,
              index: 0,
              tabColor: rgb("B08900"),
              gridProperties: { rowCount, columnCount: 6 },
            },
          },
        },
      ],
    });
    sheetId = created.replies?.[0]?.addSheet?.properties?.sheetId;
    if (sheetId === undefined) {
      throw new Error("Could not create Summary tab");
    }
  }

  try {
    await sheetsPost(token, spreadsheetId, ":batchUpdate", {
      requests: [
        {
          unmergeCells: {
            range: { sheetId, startRowIndex: 0, endRowIndex: 80, startColumnIndex: 0, endColumnIndex: 6 },
          },
        },
      ],
    });
  } catch {
    // already unmerged
  }
  const columnCount = Math.max(6, summary?.properties?.gridProperties?.columnCount ?? 6);
  await sheetsPost(token, spreadsheetId, ":batchUpdate", { requests: summaryStyleRequests(sheetId, rowCount, columnCount) });
  await sheetsPut(token, spreadsheetId, `${SUMMARY_TAB}!A1:E44`, summaryValues());
};

const summaryPalette = {
  forest: rgb("1B4332"),
  sage: rgb("2D6A4F"),
  cream: rgb("FAF7F2"),
  paper: rgb("FFFFFF"),
  ink: rgb("1C1917"),
  muted: rgb("6B6560"),
  gold: rgb("B08900"),
  navy: rgb("1D4E89"),
  rwfSoft: rgb("E7F2EB"),
  ngnSoft: rgb("FBF4DC"),
  usdSoft: rgb("E6EEF6"),
  headerText: rgb("FAF7F2"),
};

const summaryStyleRequests = (sheetId: number, rowCount: number, columnCount: number): object[] => {
  const c = summaryPalette;
  return [
    updateSheetProps(
      sheetId,
      {
        title: SUMMARY_TAB,
        index: 0,
        tabColor: c.sage,
        gridProperties: { hideGridlines: true, rowCount, columnCount },
      },
      "title,index,tabColor,gridProperties.hideGridlines,gridProperties.rowCount,gridProperties.columnCount",
    ),
    fillCells(sheetId, 0, rowCount, 0, 6, {
      backgroundColor: c.cream,
      textFormat: { fontFamily: FONT, fontSize: 11, foregroundColor: c.ink },
      verticalAlignment: "MIDDLE",
    }),
    {
      mergeCells: {
        range: { sheetId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: 5 },
        mergeType: "MERGE_ALL",
      },
    },
    {
      mergeCells: {
        range: { sheetId, startRowIndex: 1, endRowIndex: 2, startColumnIndex: 0, endColumnIndex: 5 },
        mergeType: "MERGE_ALL",
      },
    },
    fillCells(sheetId, 0, 1, 0, 5, {
      backgroundColor: c.forest,
      textFormat: { foregroundColor: c.headerText, fontFamily: FONT, fontSize: 22, bold: true },
      verticalAlignment: "MIDDLE",
      padding: { top: 8, right: 16, bottom: 8, left: 16 },
    }),
    fillCells(sheetId, 1, 2, 0, 5, {
      backgroundColor: c.sage,
      textFormat: { foregroundColor: c.headerText, fontFamily: FONT, fontSize: 11, bold: false },
      verticalAlignment: "MIDDLE",
      padding: { top: 4, right: 16, bottom: 4, left: 16 },
    }),
    rowSize(sheetId, 0, 1, 56),
    rowSize(sheetId, 1, 2, 32),
    rowSize(sheetId, 2, 3, 16),
    rowSize(sheetId, 3, 8, 30),
    rowSize(sheetId, 8, 9, 16),
    fillCells(sheetId, 3, 4, 0, 4, {
      backgroundColor: c.forest,
      textFormat: { foregroundColor: c.headerText, fontFamily: FONT, fontSize: 11, bold: true },
      horizontalAlignment: "CENTER",
      verticalAlignment: "MIDDLE",
    }),
    fillCells(sheetId, 3, 4, 0, 1, {
      backgroundColor: c.forest,
      textFormat: { foregroundColor: c.headerText, fontFamily: FONT, fontSize: 11, bold: true },
      horizontalAlignment: "LEFT",
      verticalAlignment: "MIDDLE",
      padding: { top: 4, right: 8, bottom: 4, left: 14 },
    }),
    fillCells(sheetId, 4, 8, 0, 1, {
      backgroundColor: c.paper,
      textFormat: { fontFamily: FONT, fontSize: 11, bold: true, foregroundColor: c.ink },
      horizontalAlignment: "LEFT",
      padding: { top: 4, right: 8, bottom: 4, left: 14 },
    }),
    fillCells(sheetId, 4, 8, 1, 4, {
      backgroundColor: c.paper,
      textFormat: { fontFamily: FONT, fontSize: 13, bold: true, foregroundColor: c.ink },
      horizontalAlignment: "RIGHT",
      verticalAlignment: "MIDDLE",
      padding: { top: 4, right: 12, bottom: 4, left: 8 },
    }),
    fillCells(sheetId, 4, 5, 1, 4, {
      numberFormat: { type: "NUMBER", pattern: "#,##0" },
      textFormat: { fontFamily: FONT, fontSize: 13, bold: true, foregroundColor: c.ink },
      horizontalAlignment: "RIGHT",
    }),
    ...moneyRow(sheetId, 5, c.rwfSoft, c.sage, "#,##0"),
    ...moneyRow(sheetId, 6, c.ngnSoft, rgb("7A5B00"), "#,##0.00"),
    ...moneyRow(sheetId, 7, c.usdSoft, c.navy, "#,##0.00"),
    {
      updateBorders: {
        range: { sheetId, startRowIndex: 3, endRowIndex: 8, startColumnIndex: 0, endColumnIndex: 4 },
        top: { style: "SOLID", width: 1, color: c.forest },
        bottom: { style: "SOLID", width: 1, color: c.forest },
        left: { style: "SOLID", width: 1, color: c.forest },
        right: { style: "SOLID", width: 1, color: c.forest },
        innerHorizontal: { style: "SOLID", width: 1, color: rgb("E8E2D8") },
        innerVertical: { style: "SOLID", width: 1, color: rgb("E8E2D8") },
      },
    },
    ...[350, 132, 140, 140, 140, 24].map((pixelSize, index) =>
      colSize(sheetId, index, index + 1, pixelSize),
    ),
    ...summarySection(sheetId, 9),
    ...summaryTableHeader(sheetId, 10),
    ...summaryDataRange(sheetId, 11, 16),
    ...summarySection(sheetId, 16),
    ...summaryTableHeader(sheetId, 17),
    ...summaryDataRange(sheetId, 18, 41),
    fillCells(sheetId, 18, 41, 0, 1, {
      numberFormat: { type: "DATE", pattern: "yyyy-mm-dd" },
      textFormat: { fontFamily: FONT, fontSize: 11, foregroundColor: c.ink },
      backgroundColor: c.paper,
      horizontalAlignment: "LEFT",
      padding: { top: 3, right: 8, bottom: 3, left: 12 },
    }),
    ...summarySection(sheetId, 41),
    ...summaryTableHeader(sheetId, 42),
    ...summaryDataRange(sheetId, 43, rowCount),
    wrapSummaryTags(sheetId, rowCount),
  ];
};

const fillCells = (
  sheetId: number,
  startRowIndex: number,
  endRowIndex: number,
  startColumnIndex: number,
  endColumnIndex: number,
  userEnteredFormat: Record<string, unknown>,
) => ({
  repeatCell: {
    range: { sheetId, startRowIndex, endRowIndex, startColumnIndex, endColumnIndex },
    cell: { userEnteredFormat },
    fields: "userEnteredFormat",
  },
});

const rowSize = (sheetId: number, startIndex: number, endIndex: number, pixelSize: number) => ({
  updateDimensionProperties: {
    range: { sheetId, dimension: "ROWS", startIndex, endIndex },
    properties: { pixelSize },
    fields: "pixelSize",
  },
});

const colSize = (sheetId: number, startIndex: number, endIndex: number, pixelSize: number) => ({
  updateDimensionProperties: {
    range: { sheetId, dimension: "COLUMNS", startIndex, endIndex },
    properties: { pixelSize },
    fields: "pixelSize",
  },
});

const moneyRow = (
  sheetId: number,
  rowIndex: number,
  backgroundColor: ReturnType<typeof rgb>,
  foregroundColor: ReturnType<typeof rgb>,
  pattern: string,
): object[] => [
  fillCells(sheetId, rowIndex, rowIndex + 1, 0, 4, {
    backgroundColor,
    textFormat: { fontFamily: FONT, fontSize: 13, bold: true, foregroundColor },
    verticalAlignment: "MIDDLE",
  }),
  fillCells(sheetId, rowIndex, rowIndex + 1, 0, 1, {
    backgroundColor,
    textFormat: { fontFamily: FONT, fontSize: 11, bold: true, foregroundColor },
    horizontalAlignment: "LEFT",
    padding: { top: 4, right: 8, bottom: 4, left: 14 },
  }),
  fillCells(sheetId, rowIndex, rowIndex + 1, 1, 4, {
    backgroundColor,
    numberFormat: { type: "NUMBER", pattern },
    textFormat: { fontFamily: FONT, fontSize: 13, bold: true, foregroundColor },
    horizontalAlignment: "RIGHT",
    padding: { top: 4, right: 12, bottom: 4, left: 8 },
  }),
];

const summarySection = (sheetId: number, rowIndex: number): object[] => [
  fillCells(sheetId, rowIndex, rowIndex + 1, 0, 5, {
    backgroundColor: summaryPalette.sage,
    textFormat: {
      foregroundColor: summaryPalette.headerText,
      bold: true,
      fontFamily: FONT,
      fontSize: 12,
    },
    verticalAlignment: "MIDDLE",
    padding: { top: 6, right: 12, bottom: 6, left: 14 },
  }),
  rowSize(sheetId, rowIndex, rowIndex + 1, 34),
];

const summaryTableHeader = (sheetId: number, rowIndex: number): object[] => {
  const c = summaryPalette;
  return [
    fillCells(sheetId, rowIndex, rowIndex + 1, 0, 5, {
      backgroundColor: c.forest,
      textFormat: { foregroundColor: c.headerText, fontFamily: FONT, fontSize: 10, bold: true },
      horizontalAlignment: "CENTER",
      verticalAlignment: "MIDDLE",
    }),
    fillCells(sheetId, rowIndex, rowIndex + 1, 0, 1, {
      backgroundColor: c.forest,
      textFormat: { foregroundColor: c.headerText, fontFamily: FONT, fontSize: 10, bold: true },
      horizontalAlignment: "LEFT",
      padding: { top: 4, right: 8, bottom: 4, left: 12 },
    }),
    fillCells(sheetId, rowIndex, rowIndex + 1, 2, 3, {
      backgroundColor: c.sage,
      textFormat: { foregroundColor: c.headerText, fontFamily: FONT, fontSize: 10, bold: true },
      horizontalAlignment: "CENTER",
    }),
    fillCells(sheetId, rowIndex, rowIndex + 1, 3, 4, {
      backgroundColor: c.gold,
      textFormat: { foregroundColor: c.headerText, fontFamily: FONT, fontSize: 10, bold: true },
      horizontalAlignment: "CENTER",
    }),
    fillCells(sheetId, rowIndex, rowIndex + 1, 4, 5, {
      backgroundColor: c.navy,
      textFormat: { foregroundColor: c.headerText, fontFamily: FONT, fontSize: 10, bold: true },
      horizontalAlignment: "CENTER",
    }),
    rowSize(sheetId, rowIndex, rowIndex + 1, 28),
  ];
};

const summaryDataRange = (sheetId: number, startRowIndex: number, endRowIndex: number): object[] => {
  const c = summaryPalette;
  return [
    fillCells(sheetId, startRowIndex, endRowIndex, 0, 5, {
      backgroundColor: c.paper,
      textFormat: { fontFamily: FONT, fontSize: 11, foregroundColor: c.ink },
      verticalAlignment: "MIDDLE",
      padding: { top: 3, right: 10, bottom: 3, left: 12 },
    }),
    fillCells(sheetId, startRowIndex, endRowIndex, 1, 2, {
      backgroundColor: c.paper,
      numberFormat: { type: "NUMBER", pattern: "#,##0" },
      textFormat: { fontFamily: FONT, fontSize: 11, foregroundColor: c.ink },
      horizontalAlignment: "RIGHT",
    }),
    fillCells(sheetId, startRowIndex, endRowIndex, 2, 3, {
      backgroundColor: c.rwfSoft,
      numberFormat: { type: "NUMBER", pattern: "#,##0" },
      textFormat: { fontFamily: FONT, fontSize: 11, foregroundColor: c.sage, bold: true },
      horizontalAlignment: "RIGHT",
    }),
    fillCells(sheetId, startRowIndex, endRowIndex, 3, 4, {
      backgroundColor: c.ngnSoft,
      numberFormat: { type: "NUMBER", pattern: "#,##0.00" },
      textFormat: { fontFamily: FONT, fontSize: 11, foregroundColor: rgb("7A5B00"), bold: true },
      horizontalAlignment: "RIGHT",
    }),
    fillCells(sheetId, startRowIndex, endRowIndex, 4, 5, {
      backgroundColor: c.usdSoft,
      numberFormat: { type: "NUMBER", pattern: "#,##0.00" },
      textFormat: { fontFamily: FONT, fontSize: 11, foregroundColor: c.navy, bold: true },
      horizontalAlignment: "RIGHT",
    }),
  ];
};

const headerAccent = (sheetId: number, columnIndex: number, color: ReturnType<typeof rgb>) => ({
  repeatCell: {
    range: {
      sheetId,
      startRowIndex: 0,
      endRowIndex: 1,
      startColumnIndex: columnIndex,
      endColumnIndex: columnIndex + 1,
    },
    cell: {
      userEnteredFormat: {
        backgroundColor: color,
        textFormat: {
          foregroundColor: rgb("F8F4E8"),
          fontFamily: FONT,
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

const numberFormat = (sheetId: number, startColumn: number, endColumn: number, pattern: string) => ({
  repeatCell: {
    range: {
      sheetId,
      startRowIndex: 1,
      startColumnIndex: startColumn,
      endColumnIndex: endColumn,
    },
    cell: {
      userEnteredFormat: {
        numberFormat: { type: "NUMBER", pattern },
        horizontalAlignment: "RIGHT",
      },
    },
    fields: "userEnteredFormat.numberFormat,userEnteredFormat.horizontalAlignment",
  },
});

const wrapColumn = (sheetId: number, columnIndex: number) => ({
  repeatCell: {
    range: {
      sheetId,
      startColumnIndex: columnIndex,
      endColumnIndex: columnIndex + 1,
    },
    cell: { userEnteredFormat: { wrapStrategy: "WRAP" } },
    fields: "userEnteredFormat.wrapStrategy",
  },
});

const columnWidths = (sheetId: number, widths: number[]): object[] =>
  widths.map((pixelSize, index) => ({
    updateDimensionProperties: {
      range: { sheetId, dimension: "COLUMNS", startIndex: index, endIndex: index + 1 },
      properties: { pixelSize },
      fields: "pixelSize",
    },
  }));

const getTabSheetId = async (
  token: string,
  spreadsheetId: string,
  title: string,
): Promise<number> => {
  const spreadsheet = await sheetsGet<Spreadsheet>(
    token,
    spreadsheetId,
    `?fields=sheets.properties`,
  );
  const sheet = spreadsheet.sheets?.find((item) => item.properties?.title === title);
  const sheetId = sheet?.properties?.sheetId;
  if (sheetId === undefined) {
    throw new Error(`${title} tab not found`);
  }
  return sheetId;
};

/** Color each tag in the Tags column (Sheets has no real chip UI in a cell). */
const paintTagsColumn = async (
  token: string,
  spreadsheetId: string,
  entries: Array<{ rowNumber: number; tags: string[] }>,
): Promise<void> => {
  if (entries.length === 0) {
    return;
  }
  const sheetId = await getTabSheetId(token, spreadsheetId, SHEET_TAB);
  const requests = entries.map(({ rowNumber, tags }) => {
    const { text, runs } = buildTagsRichText(tags, FONT);
    return {
      updateCells: {
        start: { sheetId, rowIndex: rowNumber - 1, columnIndex: 3 },
        rows: [
          {
            values: [
              {
                userEnteredValue: { stringValue: text },
                textFormatRuns: runs.map((run) => ({
                  startIndex: run.startIndex,
                  format: {
                    foregroundColor: run.format.foregroundColor,
                    bold: run.format.bold ?? false,
                    fontFamily: run.format.fontFamily ?? FONT,
                    fontSize: run.format.fontSize ?? 10,
                  },
                })),
                userEnteredFormat: {
                  textFormat: { fontFamily: FONT, fontSize: 10 },
                  wrapStrategy: "WRAP",
                },
              },
            ],
          },
        ],
        fields:
          "userEnteredValue,textFormatRuns,userEnteredFormat.textFormat,userEnteredFormat.wrapStrategy",
      },
    };
  });
  await sheetsPost(token, spreadsheetId, ":batchUpdate", { requests });
};

const paintTagsColumnSafe = async (
  token: string,
  spreadsheetId: string,
  entries: Array<{ rowNumber: number; tags: string[] }>,
): Promise<void> => {
  try {
    await paintTagsColumn(token, spreadsheetId, entries);
  } catch (error) {
    console.error("paintTagsColumn failed (row still saved)");
  }
};

function expenseCells(row: ConvertedRow, rawText: string) {
  return [
    row.expenseDate, row.description, row.tags.join(TAG_SEPARATOR),
    row.currencyOriginal, row.amountOriginal, row.amountRwf, row.amountNgn, row.amountUsd,
    row.fx.rwfPerUsd, row.fx.ngnPerUsd, row.fx.source, row.fx.fxDate, rawText,
    ratePerUsd(row.currencyOriginal, row.fx) ?? "",
    row.paymentMethod ?? "", row.trip ?? "", row.receiptId ?? "", row.entryId ?? "",
    row.split?.count ?? "", row.split?.total ?? "", row.split?.frontedFor ?? "",
  ];
}

// Attach only after a specific user choice. Verify the row again after any
// network round trips. Never rewrite the amount, category, notes or entry ID.
export async function attachToManualEntry(env: Env, expected: SheetExpenseRow, receipt: string) {
  if (expected.receiptId) return false;
  await ensureSheetLayout(env);
  const token = await getSheetsAccessToken(env.KV, env.GOOGLE_SERVICE_ACCOUNT_JSON);
  const sheetId = await getTabSheetId(token, env.GOOGLE_SHEET_ID, SHEET_TAB);
  const rowIndex = expected.rowNumber - 1;
  const requests: object[] = [{
    updateCells: {
      start: { sheetId, rowIndex, columnIndex: 17 },
      rows: [{ values: [{ userEnteredValue: { stringValue: receipt } }] }],
      fields: "userEnteredValue",
    },
  }];
  const current = (await listExpenseRows(env)).find(row => row.rowNumber === expected.rowNumber);
  if (!current || entrySnapshot([current]) !== entrySnapshot([expected])) return false;
  // One atomic update. Resolve a lost response by reading the exact row, never by appending.
  try {
    await sheetsPost(token, env.GOOGLE_SHEET_ID, ":batchUpdate", { requests });
  } catch (error) {
    const check = (await listExpenseRows(env)).find(row => row.rowNumber === expected.rowNumber);
    if (!check || check.receiptId !== receipt ||
        entrySnapshot([{ ...check, receiptId: undefined }]) !== entrySnapshot([expected])) {
      throw error;
    }
  }
  return true;
}

// AppendCells writes a whole row from column A, including when the last
// populated cell belongs to a sparse optional column or there are gaps.
// Keep user-provided strings literal, including text beginning with "=".
function expenseRowData(row: ConvertedRow) {
  const cells = [nowInKigaliFriendly(), ...expenseCells(row, row.rawText)];
  return { values: cells.map((value, column) => {
    const userEnteredValue = typeof value === "number" ? { numberValue: value } : { stringValue: value };
    if (column === 3) {
      const { text, runs } = buildTagsRichText(row.tags, FONT);
      return { userEnteredValue: { stringValue: text }, textFormatRuns: runs };
    }
    return { userEnteredValue };
  }) };
}

// AppendCells does not return row numbers. Request just the ID column in the
// same response, so concurrent saves never have to guess the next free row.
function appendedPositions(result: AppendResult, sheetId: number, ids: string[]): number[] | undefined {
  const sheet = result.updatedSpreadsheet?.sheets?.find(tab => tab.properties?.sheetId === sheetId);
  const grid = sheet?.data?.[0];
  if (grid?.startColumn !== 18 || (grid.startRow ?? 0) !== 0 || !Array.isArray(grid.rowData)) return;
  const wanted = new Set(ids);
  const positions = new Map<string, number>();
  for (const [i, row] of grid.rowData.entries()) {
    const id = row?.values?.[0]?.userEnteredValue?.stringValue;
    if (!id || !wanted.has(id)) continue;
    if (i === 0 || positions.has(id)) return;
    positions.set(id, i + 1);
  }
  if (positions.size !== ids.length) return;
  return ids.map(id => positions.get(id)!);
}

export const appendExpenseRows = async (
  env: Env,
  rows: ConvertedRow[],
): Promise<number[]> => {
  if (rows.length === 0) return [];
  const entries = rows.map(row => ({ ...row, entryId: row.entryId || crypto.randomUUID() }));
  const ids = entries.map(row => row.entryId);
  if (new Set(ids).size !== ids.length) throw new Error("Duplicate entry IDs in expense batch");

  await ensureSheetLayout(env);
  const token = await getSheetsAccessToken(env.KV, env.GOOGLE_SERVICE_ACCOUNT_JSON);
  const sheetId = await getTabSheetId(token, env.GOOGLE_SHEET_ID, SHEET_TAB);
  const body = {
    requests: [{ appendCells: {
      sheetId, rows: entries.map(expenseRowData), fields: "userEnteredValue,textFormatRuns",
    } }],
    includeSpreadsheetInResponse: true,
    responseRanges: [`${SHEET_TAB}!S:S`],
    responseIncludeGridData: true,
  };
  try {
    const result = await sheetsPost<AppendResult>(token, env.GOOGLE_SHEET_ID,
      ":batchUpdate?fields=updatedSpreadsheet(sheets(properties(sheetId),data(startRow,startColumn,rowData(values(userEnteredValue)))))",
      body);
    const positions = appendedPositions(result, sheetId, ids);
    if (!positions) throw new SheetsError("POST", "invalid");
    return positions;
  } catch (error) {
    // An interrupted or incomplete response can follow a successful write.
    // Verify the stored rows without ever replaying a financial mutation.
    const confirmed = await confirmAppend(env, entries).catch(() => undefined);
    if (!confirmed) throw error;
    return confirmed;
  }
};

async function confirmAppend(env: Env, submitted: ConvertedRow[]): Promise<number[] | undefined> {
  const ids = new Set(submitted.map(row => row.entryId));
  if (ids.size !== submitted.length || submitted.some(row => !row.entryId)) return;
  const stored = (await listExpenseRows(env)).filter(row => ids.has(row.entryId));
  if (stored.length !== submitted.length) return;
  const positions: number[] = [];
  for (const row of submitted) {
    const saved = stored.find(entry => entry.entryId === row.entryId);
    if (!saved || saved.description !== row.description || saved.expenseDate !== row.expenseDate ||
        saved.currencyOriginal !== row.currencyOriginal || saved.amountOriginal !== row.amountOriginal ||
        saved.receiptId !== row.receiptId) return;
    positions.push(saved.rowNumber);
  }
  return positions;
}

export type DeletedExpense = {
  description: string;
  amount: string;
  currency: string;
};

export type SheetExpenseRow = ExpenseDetails & {
  rowNumber: number;
  logged: string;
  expenseDate: string;
  description: string;
  tags: string[];
  currencyOriginal: Currency;
  amountOriginal: number;
  amountRwf: number;
  amountNgn: number;
  amountUsd: number;
  rwfPerUsd: number;
  ngnPerUsd: number;
  originalPerUsd?: number;
  rateSource: string;
  rateDate: string;
  rawText: string;
};

const parseNumberCell = (value: unknown): number => {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : NaN;
  }
  const raw = String(value ?? "")
    .trim()
    .replaceAll(",", "")
    .replaceAll(/\s+/g, "");
  if (!raw) {
    return NaN;
  }
  const n = Number(raw);
  return Number.isFinite(n) ? n : NaN;
};

const findLastFilledRowIndex = (values: unknown[][]): number => {
  for (let index = values.length - 1; index >= 1; index -= 1) {
    const filled = (values[index] ?? []).some((cell) => String(cell ?? "").trim() !== "");
    if (filled) {
      return index;
    }
  }
  return -1;
};

const parseSheetRow = (row: unknown[], rowIndex: number): SheetExpenseRow | null => {
  const description = String(row[2] ?? "").trim();
  const amountOriginal = parseNumberCell(row[5]);
  if (!description || !Number.isFinite(amountOriginal)) {
    return null;
  }
  const currencyOriginal = parseCurrency(String(row[4] ?? "").trim() || "RWF");
  if (!currencyOriginal) return null;

  return {
    rowNumber: rowIndex + 1,
    logged: String(row[0] ?? ""),
    expenseDate: sheetDateCellToIso(row[1]),
    description,
    tags: parseTagsCell(row[3]),
    currencyOriginal,
    amountOriginal,
    amountRwf: parseNumberCell(row[6]) || 0,
    amountNgn: parseNumberCell(row[7]) || 0,
    amountUsd: parseNumberCell(row[8]) || 0,
    rwfPerUsd: parseNumberCell(row[9]) || 0,
    ngnPerUsd: parseNumberCell(row[10]) || 0,
    originalPerUsd: parseNumberCell(row[14]) || undefined,
    rateSource: String(row[11] ?? ""),
    rateDate: sheetDateCellToIso(row[12]),
    rawText: String(row[13] ?? ""),
    paymentMethod: parsePaymentMethod(row[15]),
    trip: String(row[16] ?? "").trim() || undefined,
    receiptId: String(row[17] ?? "").trim() || undefined,
    entryId: String(row[18] ?? "").trim() || undefined,
    split: parseNumberCell(row[19]) > 1 && parseNumberCell(row[20]) > 0 ? {
      count: parseNumberCell(row[19]), total: parseNumberCell(row[20]),
      frontedFor: String(row[21] ?? "").trim() || undefined,
    } : undefined,
  };
};

export const getLastExpenseRow = async (env: Env): Promise<SheetExpenseRow | null> => {
  const token = await getSheetsAccessToken(env.KV, env.GOOGLE_SERVICE_ACCOUNT_JSON);
  const data = await sheetsGet<ValueRange>(
    token,
    env.GOOGLE_SHEET_ID,
    `/values/${encodeURIComponent(`${SHEET_TAB}!A:V`)}?valueRenderOption=UNFORMATTED_VALUE`,
  );
  const values = data.values ?? [];
  // Walk upward until we find a row we can parse (skip blanks / formula debris).
  for (let index = values.length - 1; index >= 1; index -= 1) {
    const filled = (values[index] ?? []).some((cell) => String(cell ?? "").trim() !== "");
    if (!filled) {
      continue;
    }
    const parsed = parseSheetRow(values[index] ?? [], index);
    if (parsed) {
      return parsed;
    }
  }
  return null;
};

export const updateExpenseRow = async (
  env: Env,
  rowNumber: number,
  row: ConvertedRow,
  previousRawText: string,
): Promise<void> => {
  await ensureSheetLayout(env);
  const token = await getSheetsAccessToken(env.KV, env.GOOGLE_SERVICE_ACCOUNT_JSON);
  const rawText = previousRawText
    ? `${previousRawText}\n[edit] ${row.rawText}`
    : row.rawText;
  // Keep the original logged timestamp in column A.
  const values = [expenseCells(row, rawText)];

  await sheetsPut(
    token,
    env.GOOGLE_SHEET_ID,
    `${SHEET_TAB}!B${rowNumber}:V${rowNumber}`,
    values,
    "RAW",
  );
  await paintTagsColumnSafe(token, env.GOOGLE_SHEET_ID, [{ rowNumber, tags: row.tags }]);
};

export const deleteLastExpenseRow = async (env: Env, expectedId?: string, expected?: SheetExpenseRow): Promise<DeletedExpense | null> => {
  const token = await getSheetsAccessToken(env.KV, env.GOOGLE_SERVICE_ACCOUNT_JSON);
  const data = await sheetsGet<ValueRange>(
    token,
    env.GOOGLE_SHEET_ID,
    `/values/${encodeURIComponent(`${SHEET_TAB}!A:V`)}?valueRenderOption=UNFORMATTED_VALUE`,
  );
  const values = data.values ?? [];
  const lastIndex = findLastFilledRowIndex(values);
  if (lastIndex < 1) {
    return null;
  }

  const row = values[lastIndex] ?? [];
  if (expectedId && row[18] !== expectedId) return null;
  if (expected) {
    const actual = parseSheetRow(row, lastIndex);
    if (!actual || actual.rowNumber !== expected.rowNumber || actual.entryId !== expected.entryId ||
        actual.receiptId !== expected.receiptId || actual.description !== expected.description ||
        actual.expenseDate !== expected.expenseDate || actual.currencyOriginal !== expected.currencyOriginal ||
        actual.amountOriginal !== expected.amountOriginal || actual.logged !== expected.logged) return null;
  }
  const removed: DeletedExpense = {
    description: String(row[2] ?? "expense").trim() || "expense",
    amount: String(row[5] ?? "").trim(),
    currency: String(row[4] ?? "").trim(),
  };

  const spreadsheet = await sheetsGet<Spreadsheet>(
    token,
    env.GOOGLE_SHEET_ID,
    `?fields=sheets.properties,sheets.basicFilter`,
  );
  const sheet = spreadsheet.sheets?.find((item) => item.properties?.title === SHEET_TAB);
  const sheetId = sheet?.properties?.sheetId;
  if (!sheet || sheetId === undefined) {
    throw new Error("Expenses tab not found");
  }

  const requests: object[] = [];
  if (sheet.basicFilter) {
    requests.push({ clearBasicFilter: { sheetId } });
  }
  requests.push({
    deleteDimension: {
      range: {
        sheetId,
        dimension: "ROWS",
        startIndex: lastIndex,
        endIndex: lastIndex + 1,
      },
    },
  });
  await sheetsPost(token, env.GOOGLE_SHEET_ID, ":batchUpdate", { requests });
  return removed;
};

export const sumToday = async (
  env: Env,
  today: string,
): Promise<{ count: number; rwf: number; ngn: number; usd: number }> => {
  const rows = (await listExpenseRows(env)).filter(row => row.expenseDate === today);
  return {
    count: rows.length,
    rwf: rows.reduce((sum, row) => sum + row.amountRwf, 0),
    ngn: rows.reduce((sum, row) => sum + row.amountNgn, 0),
    usd: rows.reduce((sum, row) => sum + row.amountUsd, 0),
  };
};

export type NamedTotal = {
  name: string;
  count: number;
  rwf: number;
  ngn: number;
  usd: number;
};

export type ExpenseAggregate = {
  count: number;
  rwf: number;
  ngn: number;
  usd: number;
  topTags: NamedTotal[];
  topPeople: NamedTotal[];
  rows: SheetExpenseRow[];
};

const GENERIC_TAG_SKIP = new Set([
  "transfer",
  "shopping",
  "food",
  "groceries",
  "transport",
  "airtime",
  "rent",
  "health",
  "education",
  "school",
  "fees",
  "family",
  "friend",
  "sister",
  "brother",
  "mother",
  "father",
  "colleague",
  "coworker",
]);

export const listExpenseRows = async (env: Env): Promise<SheetExpenseRow[]> => {
  const token = await getSheetsAccessToken(env.KV, env.GOOGLE_SERVICE_ACCOUNT_JSON);
  let data: ValueRange;
  try {
    data = await sheetsGet<ValueRange>(token, env.GOOGLE_SHEET_ID,
      `/values/${encodeURIComponent(`${SHEET_TAB}!A:V`)}?valueRenderOption=UNFORMATTED_VALUE`);
  } catch (error) {
    // An untouched spreadsheet has no Expenses tab yet; the first write creates it.
    if (error instanceof SheetsError && error.reason === "range") return [];
    throw error;
  }
  const values = data.values ?? [];
  const rows: SheetExpenseRow[] = [];
  for (let index = 1; index < values.length; index += 1) {
    const parsed = parseSheetRow(values[index] ?? [], index);
    if (parsed) {
      rows.push(parsed);
    }
  }
  return rows;
};

const rowMatchesPerson = (row: SheetExpenseRow, person: string): boolean => {
  const name = person.trim().toLowerCase();
  if (!name) {
    return false;
  }
  if (row.tags.some((tag) => tag.toLowerCase() === name)) {
    return true;
  }
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\b${escaped}\\b`, "i").test(row.description);
};

const rowMatchesTag = (row: SheetExpenseRow, tag: string): boolean => {
  const needle = tag.trim().toLowerCase();
  if (!needle) {
    return false;
  }
  return row.tags.some(
    (t) => t.toLowerCase() === needle || t.toLowerCase().includes(needle),
  );
};

/** Guess person-ish tags on a row (exclude category/relationship-role noise). */
export const personHintsFromRow = (row: { tags: string[] }): string[] => {
  const hints: string[] = [];
  for (const tag of row.tags) {
    const t = tag.toLowerCase();
    if (t.length < 2 || GENERIC_TAG_SKIP.has(t) || /^\d/.test(t)) {
      continue;
    }
    hints.push(t);
  }
  return hints;
};

export const aggregateExpenses = async (
  env: Env,
  filter: { from: string; to: string; person?: string; tag?: string },
): Promise<ExpenseAggregate> => {
  const all = await listExpenseRows(env);
  const knownPeople = await loadPeopleMap(env.KV, env.KNOWN_PEOPLE_JSON);
  const rows = all.filter((row) => {
    if (!row.expenseDate || row.expenseDate < filter.from || row.expenseDate > filter.to) {
      return false;
    }
    if (filter.person && !rowMatchesPerson(row, filter.person)) {
      return false;
    }
    if (filter.tag && !rowMatchesTag(row, filter.tag)) {
      return false;
    }
    return true;
  });

  let rwf = 0;
  let ngn = 0;
  let usd = 0;
  const tagMap = new Map<string, NamedTotal>();
  const peopleMap = new Map<string, NamedTotal>();

  const bump = (map: Map<string, NamedTotal>, name: string, row: SheetExpenseRow) => {
    const key = name.toLowerCase();
    const prev = map.get(key) ?? { name: key, count: 0, rwf: 0, ngn: 0, usd: 0 };
    prev.count += 1;
    prev.rwf += row.amountRwf;
    prev.ngn += row.amountNgn;
    prev.usd += row.amountUsd;
    map.set(key, prev);
  };

  for (const row of rows) {
    rwf += row.amountRwf;
    ngn += row.amountNgn;
    usd += row.amountUsd;
    for (const tag of row.tags) {
      const t = tag.toLowerCase();
      if (!t || GENERIC_TAG_SKIP.has(t)) {
        // Still count food/shopping etc. for topTags — only skip ultra-generic transfer/family roles for people
        if (t === "transfer" || t === "family" || t === "friend") {
          continue;
        }
      }
      if (t && t.length > 1 && !t.startsWith("person:")) {
        bump(tagMap, t, row);
      }
    }
    const people = new Set(row.tags.filter(tag => tag.startsWith("person:")).map(tag => tag.slice(7)));
    for (const name of Object.keys(knownPeople)) if (row.tags.includes(name)) people.add(name);
    for (const person of people) bump(peopleMap, person, row);
  }

  const top = (map: Map<string, NamedTotal>, n: number): NamedTotal[] =>
    [...map.values()].sort((a, b) => b.rwf - a.rwf || b.count - a.count).slice(0, n);

  return {
    count: rows.length,
    rwf,
    ngn,
    usd,
    topTags: top(tagMap, 5),
    topPeople: top(peopleMap, 5),
    rows,
  };
};

const sheetsGet = async <T>(token: string, sheetId: string, path: string): Promise<T> => {
  const response = await sheetsFetch("GET", token, sheetId, path);
  const data = await googleJson<T & ValueRange & Spreadsheet>("GET", response);
  if ((data.values !== undefined && (!Array.isArray(data.values) || !data.values.every(Array.isArray))) ||
      (data.sheets !== undefined && !Array.isArray(data.sheets))) {
    throw new SheetsError("GET", "invalid", response.status);
  }
  return data;
};

const sheetsPost = async <T>(
  token: string,
  sheetId: string,
  path: string,
  body: unknown,
): Promise<T> => {
  const response = await sheetsFetch("POST", token, sheetId, path, body);
  return googleJson<T>("POST", response);
};

const sheetsPut = async (
  token: string,
  sheetId: string,
  range: string,
  values: unknown[][],
  inputMode: "RAW" | "USER_ENTERED" = "USER_ENTERED",
): Promise<void> => {
  await sheetsFetch(
    "PUT",
    token,
    sheetId,
    `/values/${encodeURIComponent(range)}?valueInputOption=${inputMode}`,
    { values },
  );
};

const RETRYABLE_SHEETS = new Set([429, 500, 502, 503, 504]);

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Retry transient Google Sheets blips (503 UNAVAILABLE, rate limits, etc.). */
const sheetsFetch = async (
  method: "GET" | "POST" | "PUT",
  token: string,
  sheetId: string,
  path: string,
  body?: unknown,
): Promise<Response> => {
  const maxAttempts = 4;
  for (let attempt = 1; ; attempt += 1) {
    const response = await googleRequest(method, `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

    if (response.ok) {
      return response;
    }

    if (method === "GET" && response.status === 400) {
      const failure = await response.json<{error?:{message?:string}}>().catch(() => null);
      // Preserve the empty-sheet signal without including provider data in logs.
      if (/Unable to parse range/i.test(failure?.error?.message ?? "")) throw new SheetsError(method, "range", 400);
    } else await response.body?.cancel().catch(() => {});
    const retryable = method !== "POST" && RETRYABLE_SHEETS.has(response.status);
    if (!retryable || attempt === maxAttempts) {
      throw SheetsError.http(method, response.status);
    }
    // Wait 0.5, 2 and 4.5 seconds between retries.
    const delayMs = 500 * attempt * attempt;
    console.error(`Sheets ${method} ${response.status}; retry ${attempt}/${maxAttempts} in ${delayMs}ms`);
    await sleep(delayMs);
  }
};
