import { createHash } from "node:crypto";
import ExcelJS from "exceljs";
import type { DocSection, ReportDoc } from "./report-doc";
import { hasArabic } from "./arabic-text";
import type { SupportedLocale } from "../translation/translation.types";
import { label } from "./i18n/report-labels";
import { protectReportSheets } from "./excel-protect";

// RIO-NFR-007 / RIO-NFR-008 — Excel (unlike the PDF path) needs no font
// embedding: exceljs writes plain Unicode strings into the workbook's XML,
// and Excel itself renders and shapes Arabic script natively. The actual gap
// was alignment/reading order: a cell holding Arabic text with no explicit
// alignment falls back to whatever the opening application defaults to,
// which is not reliably right-aligned/RTL-ordered across every Excel/Sheets
// version. `arabicAlignment` makes it explicit wherever a cell's own value
// contains Arabic, alongside the existing wrapText/vertical-top styling.
function arabicAlignment(value: string): Partial<ExcelJS.Alignment> {
  return hasArabic(value) ? { horizontal: "right", readingOrder: "rtl" } : {};
}

// RIO-NFR-007 — SHEET-level right-to-left, which is a different thing from the
// per-cell alignment above.
//
// `arabicAlignment` fixes one cell whose own text is Arabic. This flips the
// worksheet: column A moves to the right edge, columns run right-to-left, and
// the freeze/scroll origin follows. Without it an Arabic workbook reads as a
// left-to-right table that happens to contain Arabic — the columns are still
// in English reading order, so the first column a reader's eye lands on is the
// last one in the row.
//
// Set through a helper rather than at each addWorksheet call because the
// workbook creates sheets in seven places, and a sheet that missed the flip
// would be the one page of the export that reads backwards.
function newSheet(wb: ExcelJS.Workbook, name: string, locale: SupportedLocale): ExcelJS.Worksheet {
  const sheet = wb.addWorksheet(name);
  if (locale === "ar") sheet.views = [{ rightToLeft: true }];
  return sheet;
}

/**
 * The identity, in ExcelJS's ARGB form (FF + the hex).
 *
 * The NCNP usage note of 10 Nov 2026 asks for the exact codes across
 * "reports, exports, emails and the landing page", and the export was the
 * last of the four still on colours of its own: a header blue #1F5A99 that
 * is no brand code, a blue row tint, and the generic hyperlink blue.
 *
 * ACCENT is the dominant colour, which white reads on at 8.5:1. LIGHT is the
 * report surface the PDF already shades its rows with, so a table exported to
 * Excel and the same table in the PDF look alike. LINK is the occasional
 * colour carried down one step: #4080AB itself measures 4.29:1 on white,
 * just under the 4.5:1 the DGA Platforms Code requires of body text.
 */
const ACCENT = "FF145463";
const LIGHT = "FFF5F7F6";
const LINK_BLUE = "FF3E7CA5";

/**
 * Sheet name for a drill target.
 *
 * Derived from the anchor id, not from workbook order, so the name is stable
 * across regenerations and can be resolved in a pre-pass — which is what lets a
 * hyperlink point FORWARD at a sheet that has not been created yet. Excel caps
 * names at 31 characters and rejects the six characters stripped below, so the
 * readable part is trimmed and a short hash of the full id keeps it unique.
 */
function drillSheetName(anchorId: string, heading?: string): string {
  const hash = createHash("sha1").update(anchorId).digest("hex").slice(0, 4);
  const base = (heading || anchorId).replace(/[[\]*/\\?:]/g, " ").trim();
  return `${base.slice(0, 26)} ${hash}`.trim().slice(0, 31);
}

/** Excel's own in-workbook jump. Quoting matters: a sheet name containing a
 *  space breaks the reference without the single quotes. */
function sheetLink(sheetName: string, label: string): ExcelJS.CellValue {
  return {
    formula: `HYPERLINK("#'${sheetName.replace(/'/g, "''")}'!A1","${label.replace(/"/g, '""')}")`,
  };
}

function uniqueSheetName(wb: ExcelJS.Workbook, base: string): string {
  // Excel sheet names: <=31 chars, unique, no []*/\?: characters.
  const clean = base.replace(/[[\]*/\\?:]/g, " ").slice(0, 31) || "Sheet";
  let name = clean;
  let i = 2;
  while (wb.getWorksheet(name)) name = `${clean.slice(0, 28)} ${i++}`;
  return name;
}

function styleHeaderRow(row: ExcelJS.Row): void {
  row.font = { bold: true, color: { argb: "FFFFFFFF" } };
  row.eachCell((cell) => {
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: ACCENT } };
  });
}

function addTableSheet(
  wb: ExcelJS.Workbook,
  heading: string,
  columns: string[],
  rows: string[][],
  // Anchor id per row, already resolved to sheet names. A row whose target has
  // no sheet gets no link rather than a broken reference.
  rowLinkSheets: Array<string | null> | undefined,
  locale: SupportedLocale,
): void {
  const hasLinks = rowLinkSheets?.some((t) => t !== null) === true;
  const sheet = newSheet(wb, uniqueSheetName(wb, heading), locale);
  sheet.columns = [
    ...columns.map((c) => ({ header: c, key: c, width: Math.max(16, Math.min(40, c.length + 6)) })),
    // The drill column is what carries the PDF's clickable row into the
    // workbook. Without it the spreadsheet silently loses the interaction and
    // the two exports stop being the same report.
    ...(hasLinks ? [{ header: label("excel.detail", locale), key: "__drill", width: 14 }] : []),
  ];
  styleHeaderRow(sheet.getRow(1));
  rows.forEach((r, i) => {
    // Column width is sized off the header, not the data — a long cell
    // value (a domain name, a KPI label, ...) with no wrap would otherwise
    // render past its own column into whatever's next, rather than
    // wrapping inside the cell it actually belongs to.
    const row = sheet.addRow(r);
    row.eachCell((cell) => {
      cell.alignment = { wrapText: true, vertical: "top", ...arabicAlignment(String(cell.value ?? "")) };
    });
    const target = rowLinkSheets?.[i] ?? null;
    if (hasLinks && target) {
      const cell = row.getCell(columns.length + 1);
      cell.value = sheetLink(target, label("excel.viewDetail", locale));
      cell.font = { color: { argb: LINK_BLUE }, underline: true };
    }
  });
}

function addBarsSheet(
  wb: ExcelJS.Workbook,
  s: Extract<DocSection, { kind: "bars" }>,
  locale: SupportedLocale,
): void {
  const sheet = newSheet(wb, uniqueSheetName(wb, s.heading), locale);
  sheet.columns = [
    { header: label("excel.item", locale), key: "label", width: 34 },
    { header: label("col.value", locale), key: "value", width: 16 },
  ];
  styleHeaderRow(sheet.getRow(1));
  for (const b of s.bars) {
    const row = sheet.addRow({ label: b.label, value: b.value });
    const align = arabicAlignment(b.label);
    if (align.horizontal) row.getCell(1).alignment = align;
  }
  // Data-bar conditional formatting = an in-cell bar chart over the Value col.
  if (s.bars.length) {
    const options = {
      ref: `B2:B${s.bars.length + 1}`,
      rules: [
        {
          type: "dataBar",
          cfvo: [{ type: "num", value: 0 }, { type: "num", value: s.max }],
          color: { argb: ACCENT },
        },
      ],
    } as unknown as Parameters<typeof sheet.addConditionalFormatting>[0];
    sheet.addConditionalFormatting(options);
  }
}

/**
 * `locale` flips every worksheet right-to-left (see newSheet). Defaults to
 * English so existing callers and tests are unaffected; the document reaching
 * here is already translated, so this is purely the reading DIRECTION.
 */
export async function renderReportExcel(
  doc: ReportDoc,
  locale: SupportedLocale = "en",
): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = "Bosla";
  wb.created = new Date();

  // The sheet every detail sheet links back to, named in the report's language.
  const summaryName = label("summary", locale);
  const summary = newSheet(wb, summaryName, locale);
  summary.columns = [
    { header: label("excel.field", locale), key: "field", width: 34 },
    { header: label("col.value", locale), key: "value", width: 70 },
  ];

  // Title band across both columns.
  summary.mergeCells("A1:B1");
  const titleCell = summary.getCell("A1");
  titleCell.value = doc.title;
  titleCell.font = { bold: true, size: 14, color: { argb: "FFFFFFFF" } };
  titleCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: ACCENT } };
  // UAT RPT-05 — the issuer, fixed under the title.
  if (doc.issuedBy) {
    summary.mergeCells("A2:B2");
    const issuer = summary.getCell("A2");
    issuer.value = `${label("pdf.issuedBy", locale)} ${doc.issuedBy}`;
    issuer.font = { bold: true, color: { argb: "FF555555" } };
    issuer.alignment = arabicAlignment(issuer.value);
  }
  summary.addRow([]);

  const kv = (label: string, value: string, shaded = false) => {
    const row = summary.addRow({ field: label, value });
    // Executive Summary/Key Findings/etc. routinely run several sentences
    // long — without wrapText, Excel renders that past column B's own
    // width into whatever empty cells sit to the right instead of actually
    // wrapping inside the cell, looking like the text "overlaps" other
    // cells (it's the same underlying issue addTableSheet fixes for table
    // sheets).
    row.getCell(2).alignment = { wrapText: true, vertical: "top", ...arabicAlignment(value) };
    if (shaded) row.eachCell((c) => (c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: LIGHT } }));
  };

  if (doc.headerBand.length) {
    summary.addRow({ field: `— ${label("excel.header", locale)} —`, value: "" }).font = { bold: true };
    for (const h of doc.headerBand) kv(h.label, h.value, true);
  }

  // Tables and bar charts get their own sheets; text sections fold into Summary.
  // Columns are a PDF-only layout concern — flatten them for the workbook.
  // The presentation blocks (one-page summary, confidence, participation, …)
  // come first, as on page 1 of the PDF.
  // A design card is a PDF frame too: its children carry on as sections, and
  // an untitled table or band scale inside one takes the nearest title (the
  // card's, or the caption just above it) for its sheet name.
  const uncard = (s: DocSection): DocSection[] => {
    if (s.kind === "columns") return s.children;
    if (s.kind !== "card") return [s];
    let title = s.heading;
    return s.children.flatMap((child) => {
      if (child.kind === "caption") {
        title = child.text;
        return [];
      }
      if ((child.kind === "table" || child.kind === "bandScale") && !child.heading) {
        return [{ ...child, heading: title }];
      }
      return uncard(child);
    });
  };
  const flat = [...(doc.lead ?? []), ...doc.sections].flatMap(uncard);

  // ── Drill-down pre-pass ──
  //
  // Resolve every anchor id to the sheet it will live on BEFORE rendering, so a
  // hyperlink can point forward at a sheet that does not exist yet. Forward
  // references are the normal case: the index is written before the detail.
  const anchorSheets = new Map<string, string>();
  {
    let current = summaryName;
    for (const s of flat) {
      if (s.kind === "pageBreak") {
        current = drillSheetName(s.anchorId, s.heading);
        anchorSheets.set(s.anchorId, current);
      } else if (s.kind === "anchor") {
        anchorSheets.set(s.id, current);
      }
    }
  }
  const sheetFor = (anchorId: string | null | undefined): string | null =>
    anchorId ? (anchorSheets.get(anchorId) ?? null) : null;

  // Sections after a pageBreak belong to that detail sheet, not to Summary —
  // otherwise every drill target's prose collapses back onto one page and the
  // "detail" a link jumps to is empty.
  let detail: ExcelJS.Worksheet | null = null;
  const textSheet = () => detail ?? summary;
  const addText = (label: string, value: string, shaded = false) => {
    if (!detail) return kv(label, value, shaded);
    const row = detail.addRow([label, value]);
    row.getCell(2).alignment = { wrapText: true, vertical: "top", ...arabicAlignment(value) };
    return undefined;
  };

  for (const s of flat) {
    switch (s.kind) {
      case "anchor":
        // Position marker only — the pre-pass already recorded its sheet.
        break;
      case "pageBreak": {
        // One worksheet per drill target — the workbook equivalent of the
        // PDF's materialised page.
        const name = anchorSheets.get(s.anchorId) ?? drillSheetName(s.anchorId, s.heading);
        detail = wb.getWorksheet(name) ?? newSheet(wb, name, locale);
        detail.columns = [
          { header: label("excel.field", locale), key: "field", width: 34 },
          { header: label("col.value", locale), key: "value", width: 70 },
        ];
        styleHeaderRow(detail.getRow(1));
        if (s.heading) detail.addRow([`— ${s.heading} —`, ""]).font = { bold: true };
        // Every detail sheet gets a way back, or the reader is stranded on it.
        const back = detail.addRow(["", ""]);
        back.getCell(1).value = sheetLink(summaryName, label("excel.backToSummary", locale));
        back.getCell(1).font = { color: { argb: LINK_BLUE }, underline: true };
        break;
      }
      case "breadcrumb": {
        const sheet = textSheet();
        const row = sheet.addRow(["", ""]);
        const cell = row.getCell(1);
        const first = s.trail.find((c) => c.to && sheetFor(c.to));
        // A breadcrumb is a navigation control; with no resolvable target it is
        // just decoration, so render it as plain text rather than a dead link.
        if (first) {
          cell.value = sheetLink(sheetFor(first.to)!, s.trail.map((c) => c.label).join(" / "));
          cell.font = { color: { argb: LINK_BLUE }, underline: true };
        } else {
          cell.value = s.trail.map((c) => c.label).join(" / ");
        }
        break;
      }
      case "navGrid": {
        // The index grid becomes a sheet of hyperlinks — the same set of jumps
        // the PDF's tiles offer.
        const sheet = newSheet(wb, uniqueSheetName(wb, s.heading), locale);
        sheet.columns = [
          { header: label("excel.item", locale), key: "label", width: 40 },
          { header: label("summary", locale), key: "sub", width: 46 },
          { header: label("excel.detail", locale), key: "link", width: 18 },
        ];
        styleHeaderRow(sheet.getRow(1));
        for (const tile of s.tiles) {
          const row = sheet.addRow([tile.label, tile.sub, ""]);
          const labelAlign = arabicAlignment(tile.label);
          if (labelAlign.horizontal) row.getCell(1).alignment = labelAlign;
          const subAlign = arabicAlignment(tile.sub);
          if (subAlign.horizontal) row.getCell(2).alignment = subAlign;
          const target = sheetFor(tile.to);
          if (target) {
            const cell = row.getCell(3);
            cell.value = sheetLink(target, label("excel.viewDetail", locale));
            cell.font = { color: { argb: LINK_BLUE }, underline: true };
          }
        }
        break;
      }
      case "table":
        addTableSheet(
          wb,
          s.heading,
          s.columns,
          s.rows,
          s.rowLinks?.map((t) => sheetFor(t)),
          locale,
        );
        break;
      case "bars":
        addBarsSheet(wb, s, locale);
        break;
      case "pie": {
        const total = s.slices.reduce((a, b) => a + b.value, 0) || 1;
        addBarsSheet(wb, {
          kind: "bars",
          heading: s.heading,
          max: Math.max(1, ...s.slices.map((sl) => sl.value)),
          bars: s.slices.map((sl) => ({ label: `${sl.label} (${Math.round((sl.value / total) * 100)}%)`, value: sl.value })),
        }, locale);
        break;
      }
      case "gauge":
        summary.addRow({ field: `— ${s.heading} —`, value: "" }).font = { bold: true };
        kv(s.heading, `${s.value} / ${s.max}${s.sub ? ` (${s.sub})` : ""}`, true);
        break;
      case "radar": {
        const sheet = newSheet(wb, uniqueSheetName(wb, s.heading), locale);
        sheet.columns = [
          { header: label("col.domain", locale), key: "axis", width: 28 },
          ...s.series.map((se, i) => ({ header: se.name, key: `s${i}`, width: 16 })),
        ];
        styleHeaderRow(sheet.getRow(1));
        s.axes.forEach((ax, ai) => {
          const row: Record<string, string | number> = { axis: ax };
          s.series.forEach((se, si) => (row[`s${si}`] = se.values[ai] ?? 0));
          const addedRow = sheet.addRow(row);
          const align = arabicAlignment(ax);
          if (align.horizontal) addedRow.getCell(1).alignment = align;
        });
        break;
      }
      case "keyvalue":
        textSheet().addRow([`— ${s.heading} —`, ""]).font = { bold: true };
        for (const r of s.rows) addText(r.label, r.value);
        break;
      case "list":
        textSheet().addRow([`— ${s.heading} —`, ""]).font = { bold: true };
        s.items.forEach((item, i) => addText(String(i + 1), item));
        break;
      case "note":
        textSheet().addRow([`— ${s.heading} —`, ""]).font = { bold: true };
        addText("", s.text);
        break;
      // A spreadsheet has no card layout: the summary panel is its labelled
      // paragraphs, the band scale its explanatory line.
      case "summaryPanel":
        textSheet().addRow([`— ${s.title} —`, ""]).font = { bold: true };
        for (const col of s.columns) {
          addText(col.label, [col.lead, col.text, col.caveat].filter(Boolean).join(" "));
        }
        break;
      case "bandScale":
        textSheet().addRow([`— ${s.heading} —`, ""]).font = { bold: true };
        addText("", s.note);
        break;
      case "callouts":
        for (const it of s.items) addText(it.label, it.text);
        break;
      case "rings":
        textSheet().addRow([`— ${s.heading} —`, ""]).font = { bold: true };
        for (const it of s.items) {
          const total = it.slices.reduce((a, b) => a + b.value, 0) || 1;
          addText(it.label, it.slices.map((x) => `${x.label} ${x.value} (${Math.round((x.value / total) * 100)}%)`).join(" · "));
        }
        break;
      case "panel":
      case "footnote":
        addText("", s.text);
        break;
      case "caption":
      case "card":
        // Flattened by uncard() above.
        break;
      // Count tiles are label/value pairs — they belong on the Summary sheet
      // next to the rest of the report's identity, not on a chart sheet of
      // their own (the figures are unrelated to each other by design).
      case "stats":
        summary.addRow({ field: `— ${s.heading} —`, value: "" }).font = { bold: true };
        for (const t of s.tiles) kv(t.label, t.sub ? `${t.value} (${t.sub})` : t.value, true);
        break;
      // One row per group, one column per series, plus the delta — the same
      // comparison the PDF draws as paired bars, in the form a spreadsheet
      // user can actually sort and filter.
      case "groupedBars": {
        const sheet = newSheet(wb, uniqueSheetName(wb, s.heading), locale);
        sheet.columns = [
          { header: label("excel.metric", locale), key: "group", width: 30 },
          ...s.series.map((se, i) => ({ header: se.name, key: `s${i}`, width: 18 })),
          ...(s.series.length === 2 ? [{ header: label("excel.difference", locale), key: "delta", width: 14 }] : []),
        ];
        styleHeaderRow(sheet.getRow(1));
        s.groups.forEach((g, gi) => {
          const row: Record<string, string | number> = { group: g };
          s.series.forEach((se, si) => (row[`s${si}`] = se.values[gi] ?? 0));
          if (s.series.length === 2) {
            row.delta = (s.series[0]!.values[gi] ?? 0) - (s.series[1]!.values[gi] ?? 0);
          }
          const addedRow = sheet.addRow(row);
          const align = arabicAlignment(g);
          if (align.horizontal) addedRow.getCell(1).alignment = align;
        });
        break;
      }
    }
  }

  if (doc.audit.length) {
    summary.addRow({ field: `— ${label("pdf.auditTrail", locale)} —`, value: "" }).font = { bold: true };
    for (const a of doc.audit) kv(a.label, a.value, true);
  }

  // UAT RPT-05 — and in every sheet's printed footer.
  if (doc.issuedBy) {
    const footer = `${label("pdf.issuedBy", locale)} ${doc.issuedBy}`.replace(/&/g, "&&");
    wb.eachSheet((sheet) => {
      sheet.headerFooter.oddFooter = `&C${footer}`;
    });
  }
  // UAT RPT-05 — the stamp can't be edited or deleted.
  await protectReportSheets(wb);
  const buf = await wb.xlsx.writeBuffer();
  return Buffer.from(buf);
}
