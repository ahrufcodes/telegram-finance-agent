type Cell = { userEnteredValue: { stringValue?: string; numberValue?: number } };
type Append = { sheetId: number; rows: Array<{ values: Cell[] }> };

// Simulate a sheet-level append and the narrow ID column in the batch response.
// Keep gaps in rowData so array offsets remain real spreadsheet row numbers.
export function applyAppend(saved: unknown[][], append: Append) {
  for (const row of append.rows) {
    saved.push(row.values.map(({ userEnteredValue: value }) => value.numberValue ?? value.stringValue));
  }
  const rowData = saved.map(row => row[18]
    ? { values: [{ userEnteredValue: { stringValue: row[18] } }] }
    : {});
  return { updatedSpreadsheet: { sheets: [{
    properties: { sheetId: append.sheetId }, data: [{ startColumn: 18, rowData }],
  }] } };
}
