// The Worker and the standalone sheet styling script write the same dashboard.
export function summaryRowCount(expenseRows = 1000, existingRows = 0) {
  // A44 starts the tag table. Every expense could have a different tag set.
  return Math.max(80, existingRows, 43 + expenseRows - 1);
}

function breakdown(key, range, moneyColumns, order) {
  const selected = ["Col1", "count(Col1)", ...moneyColumns.map(n => "sum(Col" + n + ")")];
  const labels = selected.map(column => column + " ''").join(", ");
  // The template formats the output cells. QUERY cannot FORMAT raw columns
  // when SELECT returns their sums. Leave real errors visible on populated sheets.
  const query = `select ${selected.join(", ")} where Col1 is not null group by Col1 order by ${order} label ${labels}`;
  return `=IF(COUNTA(${key})=0,"",QUERY(${range},"${query}",0))`;
}

export function summaryValues() {
  // USER_ENTERED dates may be numeric serials, while RAW dates are ISO strings.
  const dates = 'ARRAYFORMULA(IF(ISNUMBER(Expenses!B2:B),TEXT(Expenses!B2:B,"yyyy-mm-dd"),Expenses!B2:B))';
  const today = `(${dates}=TEXT(TODAY(),"yyyy-mm-dd"))*1`;
  const start = 'TEXT(DATE(YEAR(TODAY()),MONTH(TODAY()),1),"yyyy-mm-dd")';
  const end = 'TEXT(EOMONTH(TODAY(),0),"yyyy-mm-dd")';
  const month = `(${dates}>=${start})*(${dates}<=${end})`;
  const totals = (label, range) => [
    label, `=SUMPRODUCT(${today},${range})`, `=SUMPRODUCT(${month},${range})`, `=SUM(${range})`,
  ];
  const tags = 'ARRAYFORMULA(IF(Expenses!C2:C="","",IF(Expenses!D2:D="","Untagged",Expenses!D2:D)))';
  const header = label => [label, "Spends", "RWF", "NGN", "USD"];
  // Empty rows reserve space for spilling results without writing placeholders.
  const grid = Array.from({ length: 44 }, () => []);
  grid[0] = ["My expenses"];
  grid[1] = ["Live totals — they update as you log."];
  grid[3] = ["Totals", "Today", "This month", "All time"];
  grid[4] = ["Spends", `=SUMPRODUCT(${today})`, `=SUMPRODUCT(${month})`, "=COUNTA(Expenses!C2:C)"];
  grid[5] = totals("RWF", "Expenses!G2:G");
  grid[6] = totals("NGN", "Expenses!H2:H");
  grid[7] = totals("USD", "Expenses!I2:I");
  grid[9] = ["Most-used payment currencies (top 5)"];
  grid[10] = header("Paid in");
  grid[11] = [breakdown("Expenses!E2:E", "Expenses!E2:I", [3, 4, 5], "count(Col1) desc, Col1 asc limit 5")];
  grid[16] = ["Recent days"];
  grid[17] = header("Date");
  grid[18] = [breakdown("Expenses!B2:B", `{${dates},Expenses!C2:I}`, [6, 7, 8], "Col1 desc limit 21")];
  grid[41] = ["By tag combination"];
  grid[42] = header("Tags");
  grid[43] = [breakdown("Expenses!C2:C", `{${tags},Expenses!G2:I}`, [2, 3, 4], "sum(Col2) desc, Col1 asc")];
  return grid;
}
