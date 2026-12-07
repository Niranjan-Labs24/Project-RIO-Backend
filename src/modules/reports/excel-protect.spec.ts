import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";
import { StubReportDataProvider } from "./providers/__fixtures__/report-content.fixtures";
import { buildExportStub, type ExportAuditMeta } from "./reports.placeholder";
import { fitRowHeights } from "./excel-protect";

// UAT RPT-05 — the "Issued by" stamp in an Excel export is fixed: every sheet
// is protected, so the stamp (and the rest of the issued copy) can't be edited.

const auditMeta: ExportAuditMeta = {
  generatedAt: "2026-07-22T10:30:00Z",
  status: "released",
  studyTitle: "Village Community Needs Assessment",
  generatedByName: "Research Officer",
  officerConfirmedByName: null,
  officerConfirmedAt: null,
  reviewedByName: null,
  reviewedByRole: null,
  reviewedAt: null,
  archivedAt: null,
  methodologyVersion: "v1.0",
  issuedBy: "The Vision",
};

type Protected = { sheetProtection?: Record<string, unknown> };

describe("Excel export protection (UAT RPT-05)", () => {
  it.each(["en", "ar"] as const)("protects every sheet, stamp included (%s)", async (locale) => {
    const content = (await new StubReportDataProvider().getVillageReport({
      studyId: "s",
      villageId: "VIL-001",
      orgId: "o",
      filters: {},
    })) as unknown as Record<string, unknown>;
    const { body } = await buildExportStub(
      "excel",
      { id: "rpt-1", title: "Village Report", reportType: "RPT14", content },
      auditMeta,
      locale,
    );
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(body as unknown as Parameters<typeof wb.xlsx.load>[0]);

    expect(wb.worksheets.length).toBeGreaterThan(1);
    for (const ws of wb.worksheets) {
      const p = (ws as unknown as Protected).sheetProtection;
      expect(p?.sheet, ws.name).toBe(true);
      expect(p?.hashValue, ws.name).toBeTruthy();
    }
    const stamp = String(wb.worksheets[0]!.getCell("A2").value);
    expect(stamp).toContain("The Vision");
    expect(wb.worksheets[0]!.getCell("A2").protection?.locked).not.toBe(false);
  });
});

describe("fitRowHeights", () => {
  it("gives wrapped rows an explicit height from the text and the merged width", () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("S");
    ws.getColumn(1).width = 20;
    ws.getColumn(2).width = 20;
    ws.addRow(["short"]);
    ws.addRow(["x".repeat(200)]).getCell(1).alignment = { wrapText: true };
    ws.addRow(["x".repeat(200)]).getCell(1).alignment = { wrapText: true };
    ws.mergeCells("A3:B3");
    const big = ws.addRow(["Title"]).getCell(1);
    big.font = { size: 16, bold: true };

    fitRowHeights(ws);

    expect(ws.getRow(1).height).toBeUndefined(); // one line: Excel's default
    const narrow = ws.getRow(2).height!;
    const wide = ws.getRow(3).height!;
    expect(narrow).toBeGreaterThan(wide); // same text, twice the width → fewer lines
    expect(wide).toBeGreaterThan(15);
    expect(ws.getRow(4).height).toBeGreaterThanOrEqual(20); // 16pt title isn't clipped
  });
});
