import { UTF8_FILE_NAMES } from "../../common/http/upload-options";
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Res,
  UploadedFile,
  UseInterceptors,
} from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import type { Response } from "express";
import { UuidParamPipe } from "../../common/pipes/uuid-param.pipe";
import { boundedJsonObject, boundedStrings } from "../../common/validation/bounded";

// Free-form summary edits are stored as JSON; cap what one edit may carry.
const MAX_SUMMARY_JSON_BYTES = 200_000;
import { RateLimit } from "../../common/guards/rate-limit.guard";
import { RequireAnyPermission, RequirePermission } from "../../common/guards/permission.guard";
import { EvidenceDocumentsService } from "./evidence-documents.service";
import { DocumentSummaryService, DocumentSummaryOutputJson } from "./document-summary.service";
import { requiredBoolean } from "../../common/validation/bounded";

interface UploadEvidenceDocumentBody {
  title?: string;
  documentType?: string;
  sourceReferenceId?: string;
  collectedDate?: string;
  description?: string;
  linkedNeedId?: string;
  linkedDomainId?: string;
  linkedKpiId?: string;
}

@Controller("studies/:studyId/evidence-documents")
export class EvidenceDocumentsController {
  constructor(
    private readonly documentsService: EvidenceDocumentsService,
    private readonly summaryService: DocumentSummaryService,
  ) {}

  @Post()
  @RequirePermission("dataCollection", "create")
  @UseInterceptors(
    FileInterceptor("file", {
      ...UTF8_FILE_NAMES,
      limits: { fileSize: 25 * 1024 * 1024 }, // 25MB
    }),
  )
  async upload(
    @Param("studyId", new UuidParamPipe()) studyId: string,
    @UploadedFile() file: Express.Multer.File,
    @Body() body: UploadEvidenceDocumentBody,
  ) {
    if (!file) {
      throw new BadRequestException({
        error: { code: "NO_FILE", message: "Document file is required." },
      });
    }
    boundedStrings(body, {
      title: 500, documentType: 100, sourceReferenceId: 200, collectedDate: 40,
      description: 10_000, linkedNeedId: 64, linkedDomainId: 64, linkedKpiId: 64,
    });
    // sourceReferenceId is deliberately not in this list. It is the
    // uploader's own filing reference for the document, and plenty of
    // documents simply do not have one — requiring it only got it filled
    // with placeholder text. The column is NOT NULL, so an omitted one is
    // stored as an empty string and every screen that shows it already
    // treats blank as "no reference".
    // Blank-only values count as missing (UAT NED-03).
    if (!body.title?.trim() || !body.documentType?.trim() || !body.collectedDate?.trim()) {
      throw new BadRequestException({
        error: { code: "MISSING_FIELDS", message: "Title, documentType and collectedDate are required." },
      });
    }

    return this.documentsService.uploadDocument({
      studyId,
      title: body.title,
      documentType: body.documentType,
      // Stored as "" rather than left undefined: the column is NOT NULL,
      // and blank already reads as "no reference" everywhere it is shown.
      sourceReferenceId: body.sourceReferenceId?.trim() ?? "",
      collectedDate: body.collectedDate,
      description: body.description,
      linkedNeedId: body.linkedNeedId,
      linkedDomainId: body.linkedDomainId,
      linkedKpiId: body.linkedKpiId,
      fileName: file.originalname,
      fileBuffer: file.buffer,
      mimeType: file.mimetype,
    });
  }

  @Get()
  @RequirePermission("dataCollection", "read")
  async list(
    @Param("studyId", new UuidParamPipe()) studyId: string,
    @Query("search") search?: string,
    @Query("documentType") documentType?: string,
    @Query("linkedDomainId") linkedDomainId?: string,
  ) {
    return this.documentsService.listDocuments({
      studyId,
      search,
      documentType,
      linkedDomainId,
    });
  }

  @Get(":id")
  @RequirePermission("dataCollection", "read")
  async getDetails(@Param("id", new UuidParamPipe()) id: string) {
    return this.documentsService.getDocumentDetails(id);
  }

  // Serves the original uploaded file so the UI can offer an "open document"
  // link next to the extracted text. Inline rather than attachment: the point
  // is to view the source, and browsers can render PDFs and images directly.
  @Get(":id/file")
  @RequirePermission("dataCollection", "read")
  async getFile(
    @Param("id", new UuidParamPipe()) id: string,
    @Res() res: Response,
  ): Promise<void> {
    const file = await this.documentsService.getDocumentFile(id);
    res.set({
      "Content-Type": file.fileType || "application/octet-stream",
      "Content-Disposition": `inline; filename="${encodeURIComponent(file.fileName)}"`,
      "Content-Length": String(file.buffer.length),
    });
    res.end(file.buffer);
  }

  @Patch(":id/inclusion")
  // UAT PRI-03 — the Data Analyst generates and confirms the document
  // summaries, so they also choose which ones go into the Combined Report.
  @RequireAnyPermission(["dataCollection", "write"], ["priorityScoring", "write"])
  async toggleInclusion(
    @Param("id", new UuidParamPipe()) id: string,
    @Body("isIncluded") isIncluded: boolean,
  ) {
    return this.documentsService.toggleInclusion(id, requiredBoolean(isIncluded, "isIncluded"));
  }

  @Delete(":id")
  @HttpCode(200)
  @RequirePermission("dataCollection", "write")
  async deleteDocument(@Param("id", new UuidParamPipe()) id: string) {
    return this.documentsService.deleteDocument(id);
  }

  // Client-confirmed (Aug 14): AI Evidence Summary generation is exclusively
  // Data Analyst's — was aiReview:write, which Research Officer also holds
  // (for the unrelated Need-classification-trigger action) and silently let
  // them generate these too. priorityScoring:create/write is the precise
  // gate: Data Analyst holds both, Research Officer holds neither (they're
  // View-only on priorityScoring). A pragmatic split ahead of a formal
  // client sign-off on the exact module — flagged for that if it ever needs
  // revisiting.
  @Post(":id/summary/generate")
  @RateLimit(30, 60)
  @RequirePermission("priorityScoring", "create")
  async generateSummary(@Param("id", new UuidParamPipe()) id: string) {
    return this.summaryService.generateDocumentSummary(id);
  }

  @Put(":id/summary/:summaryId")
  @RequirePermission("priorityScoring", "write")
  async updateSummary(
    @Param("summaryId", new UuidParamPipe()) summaryId: string,
    @Body() body: DocumentSummaryOutputJson,
  ) {
    return this.summaryService.updateDraftSummary(
      summaryId,
      boundedJsonObject<DocumentSummaryOutputJson>(body, "body", MAX_SUMMARY_JSON_BYTES),
    );
  }

  @Post(":id/summary/:summaryId/confirm")
  @RequirePermission("priorityScoring", "write")
  async confirmSummary(@Param("summaryId", new UuidParamPipe()) summaryId: string) {
    return this.summaryService.confirmSummary(summaryId);
  }
}
