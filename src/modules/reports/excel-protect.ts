import { randomBytes } from "node:crypto";
import type ExcelJS from "exceljs";

/**
 * UAT RPT-05 — the "Issued by" stamp must be fixed and non-editable, so every
 * sheet of a report export is protected: cells can be selected and copied but
 * not edited or deleted, and rows/columns can't be hidden or removed.
 *
 * The password is random per export and never stored or sent anywhere, so no
 * one can lift the protection from inside Excel. There's nothing to unlock: a
 * report export is an issued copy, not a working file.
 *
 * A protected sheet can't be resized by the reader either, so every wrapped
 * row gets an explicit height first (see fitRowHeights).
 */
export async function protectReportSheets(wb: ExcelJS.Workbook): Promise<void> {
  const password = randomBytes(24).toString("base64url");
  const sheets: ExcelJS.Worksheet[] = [];
  wb.eachSheet((ws) => sheets.push(ws));
  for (const ws of sheets) {
    fitRowHeights(ws);
    await ws.protect(password, {
      selectLockedCells: true,
      selectUnlockedCells: true,
      // Lower than ExcelJS's 100,000 default: an export can hold dozens of
      // drill-down sheets and the hash runs once per sheet.
      spinCount: 10000,
    });
  }
}

const EXCEL_MAX_ROW_HEIGHT = 409;

function colLetterToNumber(letters: string): number {
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n;
}

/**
 * Sets the height of every row that holds wrapped text, from the text's length
 * and the width it wraps in (merged cells count their whole span).
 *
 * Without an explicit height, the row's height is left to the program that
 * opens the file: desktop Excel usually fits it on open, but not every version
 * or viewer does, and a long wrapped title then shows as one cut-off line.
 */
export function fitRowHeights(ws: ExcelJS.Worksheet): void {
  const defaultWidth = ws.properties.defaultColWidth ?? 9;
  const colWidth = (c: number) => ws.getColumn(c).width ?? defaultWidth;

  // Master cell address → number of columns its merge spans.
  const span = new Map<string, [number, number]>();
  for (const range of (ws.model as { merges?: string[] }).merges ?? []) {
    const m = /^([A-Z]+)(\d+):([A-Z]+)(\d+)$/.exec(range);
    if (!m) continue;
    span.set(`${m[1]}${m[2]}`, [colLetterToNumber(m[1]!), colLetterToNumber(m[3]!)]);
  }

  ws.eachRow((row) => {
    let height = 0;
    row.eachCell((cell, col) => {
      if (cell.isMerged && cell.master.address !== cell.address) return;
      const text = cell.text;
      if (!text) return;
      const size = cell.font?.size ?? 11;
      const lineHeight = size * 1.3 + 2;
      const wraps = Boolean(cell.alignment?.wrapText);
      if (!wraps) {
        if (size > 11) height = Math.max(height, lineHeight);
        return;
      }
      const [from, to] = span.get(cell.address) ?? [col, col];
      let width = 0;
      for (let c = from; c <= to; c++) width += colWidth(c);
      // Column width is in characters of the 11pt default font; larger or
      // bold text fits fewer per line.
      const perLine = Math.max(1, Math.floor((width * 11) / size / (cell.font?.bold ? 1.1 : 1)) - 1);
      const lines = text
        .split("\n")
        .reduce((n, para) => n + Math.max(1, Math.ceil(para.length / perLine)), 0);
      height = Math.max(height, lines * lineHeight + 2);
    });
    if (height > 15) row.height = Math.min(EXCEL_MAX_ROW_HEIGHT, Math.ceil(height));
  });
}
