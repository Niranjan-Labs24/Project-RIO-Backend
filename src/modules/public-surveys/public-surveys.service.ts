import { ConflictException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { formatRiyadhTime, toCsv, type ExportCell } from '../../common/export/tabular-export';
import { randomBytes } from 'node:crypto';
import { Writable } from 'node:stream';
import ExcelJS from 'exceljs';
import QRCode from 'qrcode';
import { Prisma, type SurveyResponse } from '../../generated/prisma';
import { ConfigService } from '../../config/config.service';
import { TenantPrismaService } from '../../tenancy/tenant-prisma.service';
import { requireOrgId, requireActor } from '../../tenancy/org-context';
import { AuditService } from '../audit/audit.service';
import { MailerService } from '../../mailer/mailer.service';
import { TranslationService } from '../translation/translation.service';
import type { SupportedLocale } from '../translation/translation.types';
import { sanitizeForSpreadsheet } from '../../common/security/spreadsheet-sanitize';
import { auditFieldLabel } from '../audit/audit-field-labels';
import { DeterministicScoringService } from '../priority/scoring.service';
import { BLACK, CONTENT_W, GRAY, LEFT, PAGE_H, Pdf, TOP, textWidth, wrap } from '../reports/pdf-builder';
import type {
  CreateSurveyLinkPayload,
  PublicSurveyLink,
  PublicSurveyLinkRow,
  QuestionResponseListResult,
  SurveyResponseAnswer,
  SurveyResponseDetail,
  SurveyResponseListResult,
  SurveyResponseSummary,
} from './public-surveys.types';

type LinkWithResponseCount = Omit<PublicSurveyLinkRow, 'responseCount'> & { _count: { responses: number } };

// One SurveyQuestion row flattened for answer mapping. `questionId` is the
// SurveyQuestion's OWN id — the key a SurveyResponse.answers blob uses.
// `bankQuestionId` is the Question Bank row behind it (null for an
// additional/custom question, which has no bank row), and `surveyId` is the
// survey version it belongs to. The last two exist so "the same question
// across versions" can be decided by identity rather than by wording — see
// questionIdentity below.
type MappedQuestion = {
  questionId: string;
  bankQuestionId: string | null;
  /** Methodology code of the bank question ("INF-01"); null for a custom question. */
  questionCode: string | null;
  surveyId: string;
  questionText: string;
  /** Question bank Arabic wording; null for a custom question (shown as typed). */
  questionTextAr: string | null;
  answerType: string;
  answerOptions: string[] | null;
  /** Positionally parallel to answerOptions (same order, Arabic wording). */
  answerOptionsAr: string[] | null;
};

function parseOptionList(raw: unknown): string[] | null {
  if (typeof raw === 'string') return JSON.parse(raw) as string[];
  return Array.isArray(raw) ? (raw as string[]) : null;
}

/** Same value citizen.service writes for an "Outside these areas" respondent. */
const OUTSIDE_STUDY_GEOGRAPHY = 'OUTSIDE_STUDY_GEOGRAPHY';

// Fixed wording of the responses export, per language. Answers, names and
// emails are data; only these labels and the choice options (from the
// question bank's Arabic columns) change with the export language.
const EXPORT_LABELS: Record<SupportedLocale, { sheet: string; name: string; email: string; submitted: string; version: string; unknown: string; outOfArea: string; versionLabel: (v: number, status: string) => string }> = {
  en: { sheet: 'Survey Responses', name: 'Name', email: 'Email', submitted: 'Submitted Date', version: 'Survey Version', unknown: 'Unknown', outOfArea: 'Out of area – not counted', versionLabel: (v, status) => `v${v} (${status})` },
  ar: {
    sheet: 'استجابات الاستبيان', name: 'الاسم', email: 'البريد الإلكتروني', submitted: 'تاريخ الإرسال', version: 'إصدار الاستبيان', unknown: 'غير معروف', outOfArea: 'خارج نطاق الدراسة – غير محتسبة',
    versionLabel: (v, status) => `الإصدار ${v} (${({ PUBLISHED: 'منشور', DRAFT: 'مسودة', ARCHIVED: 'مؤرشف', SUPERSEDED: 'مستبدَل', APPROVED: 'معتمد' } as Record<string, string>)[status] ?? status})`,
  },
};

/** A question's header and an answer in the export language. Choice answers
 *  are stored as the English option value; the Arabic option at the same
 *  position replaces each one (multi-choice answers are joined by ", "). An
 *  answer saved under an older option wording ("Yes, graded" before the
 *  option was kept whole) is matched by its scoring option id instead. */
function exportQuestionText(q: MappedQuestion, locale: SupportedLocale): string {
  return locale === 'ar' && q.questionTextAr ? q.questionTextAr : q.questionText;
}
/** UAT SVB-07: an "Other" answer carries the respondent's own words. */
function withOtherText(answer: string, other: string | null): string {
  return other ? `${answer} — ${other}` : answer;
}
/** UAT SVB-07: an answer in the survey's Arabic option wording, or null when
 *  the question has no Arabic options or the answer is not one of them. */
function arabicAnswer(q: MappedQuestion | undefined, answer: string | null): string | null {
  // Stored answers are normally strings; anything else is left as it is.
  if (!q || typeof answer !== 'string' || !answer) return null;
  const ar = exportAnswer(q, answer, 'ar');
  return ar !== answer ? ar : null;
}
function exportAnswer(q: MappedQuestion, answer: string, locale: SupportedLocale): string {
  if (locale !== 'ar' || !answer || !q.answerOptions || !q.answerOptionsAr) return answer;
  const toAr = (part: string) => {
    const exact = q.answerOptions!.indexOf(part);
    const id = DeterministicScoringService.resolveOptionId(q.questionCode, part);
    const i = exact >= 0 || !q.questionCode
      ? exact
      : q.answerOptions!.findIndex((o) => DeterministicScoringService.normalizeOptionId(o) === id);
    const ar = i >= 0 ? q.answerOptionsAr![i] : undefined;
    return ar || part;
  };
  const whole = toAr(answer);
  return whole !== answer ? whole : answer.split(', ').map(toAr).join('، ');
}

// A question plus every other version's copy of it. `questionId` is the
// copy that represents the group (the earliest version's); `aliasIds` are
// the rest, which a response collected under that version keys off instead.
type QuestionGroup = MappedQuestion & { aliasIds: string[] };

// Hard ceiling for the two unbounded-by-design reads below
// (listResponsesWithAnswers, the CSV/XLSX export loader) — neither paginates
// today (the summary screen and export both need every matching row, not a
// page of them), so without some bound a single Need with a pathologically
// large response count (abuse, or a bulk-import mistake) can pull unbounded
// rows into process memory in one query. 50,000 is far beyond any real
// community-assessment survey's realistic respondent count for one Need,
// so this changes no real-world behavior — it only stops the unbounded case.
const MAX_EXPORTABLE_RESPONSES = 50_000;

// Cursor-batch size for the export readers below — bounds how many
// SurveyResponse rows are ever in memory at once (as opposed to one
// `take: MAX_EXPORTABLE_RESPONSES` findMany pulling up to 50,000 full rows,
// each carrying a `Json` answers blob, into memory simultaneously). `id` is
// a uuidv7 (time-ordered) so `orderBy: [{ submittedAt: 'desc' }, { id: 'desc' }]`
// with an `id` cursor gives a stable, gapless total order across batches even
// when multiple responses share the same `submittedAt` millisecond.
const EXPORT_BATCH_SIZE = 1_000;

@Injectable()
export class PublicSurveysService {
  constructor(
    private readonly tenant: TenantPrismaService,
    private readonly config: ConfigService,
    private readonly audit: AuditService,
    private readonly mailer: MailerService,
    private readonly translation: TranslationService,
  ) {}

  async listLinks(needId: string): Promise<PublicSurveyLink[]> {
    await this.findNeedOrThrow(needId);
    const rows = await this.tenant.runRead((tx) =>
      tx.publicSurveyLink.findMany({
        where: { needId },
        orderBy: { createdAt: 'desc' },
        include: { _count: { select: { responses: true } } },
      }),
    );
    return rows.map((r) => this.toPublicLink(r));
  }

  async createLink(needId: string, payload: CreateSurveyLinkPayload): Promise<PublicSurveyLink> {
    const need = await this.findNeedOrThrow(needId);
    const orgId = requireOrgId();
    const actorId = requireActor();
    const token = randomBytes(24).toString('base64url');
    const expiresAt = payload.expiresInDays
      ? new Date(Date.now() + payload.expiresInDays * 24 * 60 * 60 * 1000)
      : null;
    // Contract-level `pattern: '\S'` already rejects an all-whitespace body,
    // so trimming here can only shrink a valid label, never produce a blank
    // one — no need to re-check blankness after trim.
    const label = payload.label.trim();

    let row: LinkWithResponseCount;
    try {
      row = await this.tenant.runInOrgContext((tx) =>
        tx.publicSurveyLink.create({
          data: { orgId, needId, studyId: need.studyId, label, token, createdBy: actorId, expiresAt },
          include: { _count: { select: { responses: true } } },
        }),
      );
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException({
          error: { code: 'SURVEY_LINK_LABEL_ALREADY_EXISTS', message: 'A survey link with this label already exists for this need.' },
        });
      }
      throw err;
    }
    await this.audit.record({
      action: 'create', entityType: 'survey', entityId: row.id, entityLabel: label,
      changes: [
        { field: 'Link label', before: null, after: label },
        { field: 'Linked need', before: null, after: need.title },
        { field: 'Active', before: null, after: row.isActive },
      ],
    });
    return this.toPublicLink(row);
  }

  async deactivateLink(needId: string, linkId: string): Promise<PublicSurveyLink> {
    await this.findNeedOrThrow(needId);
    const row = await this.tenant.runInOrgContext(async (tx) => {
      const existing = await tx.publicSurveyLink.findUnique({ where: { id: linkId } });
      if (!existing || existing.needId !== needId) {
        throw new NotFoundException({ error: { code: 'SURVEY_LINK_NOT_FOUND', message: 'Survey link not found' } });
      }
      return tx.publicSurveyLink.update({
        where: { id: linkId },
        data: { isActive: false },
        include: { _count: { select: { responses: true } } },
      });
    });
    await this.audit.record({ action: 'edit', entityType: 'survey', entityId: row.id, entityLabel: row.label, changes: [{ field: auditFieldLabel('isActive'), before: 'Yes', after: 'No' }] });
    return this.toPublicLink(row);
  }

  // Sends the link (plus the same QR code shown in-app, generated fresh
  // server-side rather than trusting a client-supplied image) as a real,
  // formatted email — a mailto: link can't carry an attached image at all,
  // so this is the only way to actually deliver "link + QR code" together.
  // UAT DST-03: the link's QR code as a printable PDF — the need's title,
  // the link label, the QR itself and the link as text. Built with the same
  // PDF writer as the reports, so Arabic titles shape correctly. The QR is
  // drawn as filled squares (no image), from the same URL the email and
  // the on-screen QR encode.
  async linkQrPdf(needId: string, linkId: string, locale: SupportedLocale): Promise<Buffer> {
    const need = await this.findNeedOrThrow(needId);
    const link = await this.tenant.runRead(async (tx) => {
      const existing = await tx.publicSurveyLink.findUnique({ where: { id: linkId } });
      if (!existing || existing.needId !== needId) {
        throw new NotFoundException({ error: { code: 'SURVEY_LINK_NOT_FOUND', message: 'Survey link not found' } });
      }
      return existing;
    });
    const publicUrl = `${this.config.publicAppUrl}/ar/public/survey/${link.token}`;
    const ar = locale === 'ar';
    const title = ar ? (await this.translation.translate(need.title, 'ar')).translatedText || need.title : need.title;
    const text = {
      link: ar ? 'رابط الاستبيان' : 'Survey link',
      scan: ar ? 'امسح الرمز بكاميرا الهاتف لفتح الاستبيان.' : 'Scan the code with a phone camera to open the survey.',
    };

    const pdf = new Pdf();
    pdf.dir = ar ? 'rtl' : 'ltr';
    const centred = (size: number, bold: boolean, line: string, color: string) => {
      pdf.text(LEFT + Math.max(0, (CONTENT_W - textWidth(line, size, bold)) / 2), size, bold, line, color);
      pdf.y += size * 1.35;
    };

    pdf.y = TOP + 20;
    for (const line of wrap(title, 20, CONTENT_W, true)) centred(20, true, line, BLACK);
    pdf.y += 6;
    for (const line of wrap(`${text.link}: ${link.label}`, 12, CONTENT_W)) centred(12, false, line, GRAY);
    pdf.y += 24;

    // The QR is never mirrored: drawn left-to-right even on an Arabic page.
    const qr = QRCode.create(publicUrl, { errorCorrectionLevel: 'M' });
    const n = qr.modules.size;
    const quiet = 4;
    const side = 300;
    const cell = side / (n + quiet * 2);
    const x0 = LEFT + (CONTENT_W - side) / 2;
    const top = pdf.y;
    const pageDir = pdf.dir;
    pdf.dir = 'ltr';
    for (let r = 0; r < n; r++) {
      pdf.y = top + (r + quiet) * cell;
      for (let c = 0; c < n; c++) {
        if (qr.modules.get(r, c)) pdf.rect(x0 + (c + quiet) * cell, cell + 0.05, cell + 0.05, BLACK);
      }
    }
    pdf.dir = pageDir;
    pdf.y = Math.min(top + side + 24, PAGE_H - 120);

    for (const line of wrap(text.scan, 12, CONTENT_W)) centred(12, false, line, BLACK);
    pdf.y += 8;
    // The address itself, for anyone who prefers to type it.
    for (const line of wrap(publicUrl, 9, CONTENT_W)) centred(9, false, line, GRAY);
    return pdf.build();
  }

  async shareLinkByEmail(needId: string, linkId: string, email: string): Promise<void> {
    const need = await this.findNeedOrThrow(needId);
    const link = await this.tenant.runInOrgContext(async (tx) => {
      const existing = await tx.publicSurveyLink.findUnique({ where: { id: linkId } });
      if (!existing || existing.needId !== needId) {
        throw new NotFoundException({ error: { code: 'SURVEY_LINK_NOT_FOUND', message: 'Survey link not found' } });
      }
      return existing;
    });
    // UAT-02: a bare link with no locale segment resolves to the app's
    // default locale (English) via next-intl's `as-needed` prefix strategy.
    // Citizen respondents are expected to see Arabic first, with English
    // still reachable as an in-page toggle, so the generated link is
    // explicitly `/ar`-prefixed rather than left to that default.
    const publicUrl = `${this.config.publicAppUrl}/ar/public/survey/${link.token}`;
    const qrCodePng = await QRCode.toBuffer(publicUrl, { type: 'png', width: 300, margin: 1 });

    // The Need has no stored Arabic title of its own (free text, unlike the
    // Question Bank's bilingual fields) — resolved live here the same way
    // the frontend's `<AutoTranslate>` would, so the email's Arabic block
    // (see mailer.service.ts's surveyLinkText/Html) shows a real Arabic
    // heading instead of the English title sitting inside otherwise-Arabic
    // copy (client-reported: title stayed English while the surrounding
    // template text was already bilingual).
    const { translatedText: needTitleAr } = await this.translation.translate(need.title, 'ar');

    const sent = await this.mailer.sendSurveyLink(email, {
      needTitle: need.title,
      needTitleAr,
      linkLabel: link.label,
      publicUrl,
      qrCodePng,
    });
    if (!sent) {
      throw new ServiceUnavailableException({
        error: { code: 'SURVEY_LINK_EMAIL_FAILED', message: 'Could not send the survey link by email. Please try again.' },
      });
    }
    await this.audit.record({
      action: 'share',
      entityType: 'survey',
      entityId: link.id,
      entityLabel: link.label,
      metadata: { channel: 'email' },
      // A share mutates nothing on the link, so the pair records what was
      // sent and to whom rather than a field transition.
      changes: [
        { field: 'Shared via', before: null, after: 'email' },
        { field: 'Recipient', before: null, after: email },
        { field: 'Survey link', before: null, after: link.label },
      ],
    });
  }

  // Survey Responses — Name/Email/Submitted Date list, single-response
  // detail, and CSV/Excel export. Reads the citizen flow's own
  // SurveyResponse rows (see CitizenService.submitResponse) — never the
  // separate Survey Builder preview response table (SurveyBuilderResponse).
  // `surveyLinkId` narrows to one link; omitted = every link for this Need.
  // Server-paginated (same take/skip clamp as StudiesService#list) — a
  // popular public link can collect thousands of responses, so the list
  // page never loads more than one page's worth at a time.
  async listResponses(
    needId: string,
    opts: { surveyLinkId?: string; limit?: number; offset?: number; search?: string } = {},
  ): Promise<SurveyResponseListResult> {
    await this.findNeedOrThrow(needId);
    const take = Math.min(Math.max(opts.limit ?? 10, 1), 200);
    const skip = Math.max(opts.offset ?? 0, 0);
    const search = opts.search?.trim();
    const where = {
      needId,
      ...(opts.surveyLinkId ? { surveyLinkId: opts.surveyLinkId } : {}),
      ...(search
        ? {
            OR: [
              { contactName: { contains: search, mode: 'insensitive' as const } },
              { contact: { contains: search, mode: 'insensitive' as const } },
            ],
          }
        : {}),
    };
    const [rows, total] = await this.tenant.runRead((tx) =>
      Promise.all([
        tx.surveyResponse.findMany({ where, orderBy: { submittedAt: 'desc' }, take, skip }),
        tx.surveyResponse.count({ where }),
      ]),
    );
    return {
      items: rows.map((r) => this.toResponseSummary(r)),
      total,
      limit: take,
      offset: skip,
    };
  }

  // Same rows as listResponses, but with each one's full answers already
  // joined in — one round trip for a Survey Responses summary screen to
  // build its own question-wise tallies/min-max-average from, instead of
  // fetching every response's detail one at a time.
  async listResponsesWithAnswers(needId: string, surveyLinkId?: string): Promise<SurveyResponseDetail[]> {
    await this.findNeedOrThrow(needId);
    const { rows, questionMap } = await this.tenant.runRead(async (tx) => {
      const rows = await tx.surveyResponse.findMany({
        where: { needId, ...(surveyLinkId ? { surveyLinkId } : {}) },
        orderBy: { submittedAt: 'desc' },
        take: MAX_EXPORTABLE_RESPONSES,
      });
      const questionMap = await this.buildQuestionMap(tx, needId);
      return { rows, questionMap };
    });
    return rows.map((r) => this.toResponseDetail(r, questionMap));
  }

  // Backs the dedicated per-question responses page — never load every
  // response's full answer set client-side just to filter down to one
  // question (that's what the old dialog did); paginate and search at the
  // DB level exactly like listResponses above.
  async listQuestionResponses(
    needId: string,
    questionId: string,
    opts: { limit?: number; offset?: number; search?: string } = {},
  ): Promise<QuestionResponseListResult> {
    await this.findNeedOrThrow(needId);
    const take = Math.min(Math.max(opts.limit ?? 10, 1), 200);
    const skip = Math.max(opts.offset ?? 0, 0);
    const search = opts.search?.trim();
    const where = {
      needId,
      ...(search
        ? {
            OR: [
              { contactName: { contains: search, mode: 'insensitive' as const } },
              { contact: { contains: search, mode: 'insensitive' as const } },
            ],
          }
        : {}),
    };
    const { rows, total, questionMap } = await this.tenant.runRead(async (tx) => {
      const [rows, total, questionMap] = await Promise.all([
        tx.surveyResponse.findMany({ where, orderBy: { submittedAt: 'desc' }, take, skip }),
        tx.surveyResponse.count({ where }),
        this.buildQuestionMap(tx, needId),
      ]);
      return { rows, total, questionMap };
    });

    const question = questionMap.get(questionId);
    // Resolve against every other version's copy of this same question too
    // — a respondent who answered under a superseded version's question id
    // would otherwise show "No answer" here despite having actually
    // answered. Matching is on the group, not on text: two questions that
    // merely read the same are two questions, and each must serve its own
    // answers here (see questionIdentity).
    const group = this.groupQuestionsByIdentity(questionMap).find(
      (g) => g.questionId === questionId || g.aliasIds.includes(questionId),
    );
    const ids = group ? [group.questionId, ...group.aliasIds] : [questionId];
    return {
      questionId,
      questionText: question?.questionText ?? '',
      questionTextAr: question?.questionTextAr ?? null,
      answerType: question?.answerType ?? 'long_text',
      total,
      limit: take,
      offset: skip,
      items: rows.map((r) => {
        const answer = this.resolveAnswerAcrossVersions((r.answers ?? {}) as Record<string, string>, ids);
        return {
          responseId: r.id,
          respondentName: r.contactName,
          contact: r.contact,
          answer,
          otherText: this.resolveOtherAcrossVersions((r.answers ?? {}) as Record<string, string>, ids),
          answerAr: arabicAnswer(question, answer),
          submittedAt: r.submittedAt.toISOString(),
        };
      }),
    };
  }

  async getResponse(needId: string, responseId: string): Promise<SurveyResponseDetail> {
    await this.findNeedOrThrow(needId);
    const { row, questionMap } = await this.tenant.runRead(async (tx) => {
      const row = await tx.surveyResponse.findUnique({ where: { id: responseId } });
      if (!row || row.needId !== needId) {
        throw new NotFoundException({ error: { code: 'SURVEY_RESPONSE_NOT_FOUND', message: 'Survey response not found' } });
      }
      const questionMap = await this.buildQuestionMap(tx, needId);
      return { row, questionMap };
    });
    return this.toResponseDetail(row, questionMap);
  }

  async exportResponsesCsv(needId: string, surveyLinkId?: string, locale: SupportedLocale = 'en'): Promise<string> {
    const labels = EXPORT_LABELS[locale];
    await this.findNeedOrThrow(needId);
    return this.tenant.runRead(async (tx) => {
      const [questionMap, versionMap] = await Promise.all([
        this.buildQuestionMap(tx, needId),
        this.buildVersionMap(tx, needId),
      ]);
      // One column per real question, not per version-specific id — the raw
      // map has a separate entry for the same question in every version it
      // was copied into. Two questions that merely read the same still get a
      // column each (see questionIdentity).
      const questions = this.groupQuestionsByIdentity(questionMap);
      const headers = [labels.name, labels.email, labels.submitted, labels.version, ...questions.map((q) => exportQuestionText(q, locale))];
      const rows: ExportCell[][] = [];
      for await (const batch of this.iterateResponsesForExport(tx, needId, surveyLinkId)) {
        for (const row of batch) {
          const answers = (row.answers ?? {}) as Record<string, string>;
          rows.push(
            [
              sanitizeForSpreadsheet(row.contactName ?? ''),
              sanitizeForSpreadsheet(row.contact),
              formatRiyadhTime(row.submittedAt.toISOString()),
              this.responseVersionCell(row, answers, versionMap, locale),
              ...questions.map((q) =>
                sanitizeForSpreadsheet(
                  withOtherText(
                    exportAnswer(q, this.resolveAnswerAcrossVersions(answers, [q.questionId, ...q.aliasIds]) ?? '', locale),
                    this.resolveOtherAcrossVersions(answers, [q.questionId, ...q.aliasIds]),
                  ),
                ),
              ),
            ],
          );
        }
      }
      // UAT AUD-03 \u2014 always UTF-8 with a byte-order mark and CRLF rows (see
      // tabular-export.ts). The BOM used to be added only for an Arabic-language
      // export, but respondents answer in Arabic whatever language the export
      // is read in, so an English export showed their answers as mojibake.
      return toCsv({ headers, rows });
    });
  }

  async exportResponsesExcel(needId: string, surveyLinkId?: string, locale: SupportedLocale = 'en'): Promise<Buffer> {
    const labels = EXPORT_LABELS[locale];
    await this.findNeedOrThrow(needId);
    return this.tenant.runRead(async (tx) => {
      const [questionMap, versionMap] = await Promise.all([
        this.buildQuestionMap(tx, needId),
        this.buildVersionMap(tx, needId),
      ]);
      // One column per real question, not per version-specific id — see the
      // same note in exportResponsesCsv above.
      const questions = this.groupQuestionsByIdentity(questionMap);

      // Streaming writer, not the in-memory Workbook/Worksheet API: rows are
      // committed (and released from ExcelJS's own memory) one batch at a
      // time as they're written, rather than the whole sheet accumulating in
      // memory before a single writeBuffer() call — bounds ExcelJS's own
      // memory usage to ~EXPORT_BATCH_SIZE rows at a time regardless of how
      // many total rows the export contains (up to the MAX_EXPORTABLE_
      // RESPONSES cap).
      const chunks: Buffer[] = [];
      const sink = new Writable({
        write(chunk: Buffer, _enc, callback) {
          chunks.push(Buffer.from(chunk));
          callback();
        },
      });
      const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: sink, useStyles: true });
      workbook.creator = 'Bosla';
      workbook.created = new Date();
      const sheet = workbook.addWorksheet(labels.sheet, locale === 'ar' ? { views: [{ rightToLeft: true }] } : undefined);
      sheet.columns = [
        { header: labels.name, key: 'name', width: 24 },
        { header: labels.email, key: 'email', width: 28 },
        { header: labels.submitted, key: 'submittedAt', width: 22 },
        { header: labels.version, key: 'surveyVersion', width: 20 },
        ...questions.map((q) => ({ header: exportQuestionText(q, locale), key: q.questionId, width: 32 })),
      ];
      sheet.getRow(1).font = { bold: true };
      sheet.getRow(1).commit();

      for await (const batch of this.iterateResponsesForExport(tx, needId, surveyLinkId)) {
        for (const row of batch) {
          const answers = (row.answers ?? {}) as Record<string, string>;
          const excelRow = sheet.addRow({
            name: sanitizeForSpreadsheet(row.contactName ?? ''),
            email: sanitizeForSpreadsheet(row.contact),
            submittedAt: row.submittedAt.toISOString(),
            surveyVersion: this.responseVersionCell(row, answers, versionMap, locale),
            ...Object.fromEntries(
              questions.map((q) => [
                q.questionId,
                sanitizeForSpreadsheet(
                  withOtherText(
                    exportAnswer(q, this.resolveAnswerAcrossVersions(answers, [q.questionId, ...q.aliasIds]) ?? '', locale),
                    this.resolveOtherAcrossVersions(answers, [q.questionId, ...q.aliasIds]),
                  ),
                ),
              ]),
            ),
          });
          excelRow.commit();
        }
      }
      sheet.commit();
      await workbook.commit();
      return Buffer.concat(chunks);
    });
  }

  // Cursor-paginated in batches of EXPORT_BATCH_SIZE, capped in total at
  // MAX_EXPORTABLE_RESPONSES — replaces a single `take: 50_000` findMany
  // with repeated smaller reads, so at most one batch's worth of full
  // SurveyResponse rows (each carrying a `Json` answers blob) is ever held
  // in memory at once. `id` (uuidv7, time-ordered) is the cursor field;
  // `orderBy` includes it as a tiebreaker after `submittedAt` so the cursor
  // is stable even when multiple responses share a submittedAt millisecond.
  private async *iterateResponsesForExport(
    tx: Prisma.TransactionClient,
    needId: string,
    surveyLinkId?: string,
  ): AsyncGenerator<SurveyResponse[]> {
    const where = { needId, ...(surveyLinkId ? { surveyLinkId } : {}) };
    let cursor: { id: string } | undefined;
    let fetched = 0;
    while (fetched < MAX_EXPORTABLE_RESPONSES) {
      const take = Math.min(EXPORT_BATCH_SIZE, MAX_EXPORTABLE_RESPONSES - fetched);
      const batch = await tx.surveyResponse.findMany({
        where,
        orderBy: [{ submittedAt: 'desc' }, { id: 'desc' }],
        take,
        ...(cursor ? { cursor, skip: 1 } : {}),
      });
      if (batch.length === 0) return;
      yield batch;
      fetched += batch.length;
      const last = batch[batch.length - 1];
      if (!last) return;
      cursor = { id: last.id };
      if (batch.length < take) return;
    }
  }

  // Maps SurveyQuestion.id -> {questionText, answerType} for the Need's
  // survey — the same key `answers` on a SurveyResponse row is keyed by
  // (see CitizenService.submitResponse / SurveysService.toQuestionDto).
  // Bank questions read text/type from the Question row; additional
  // (open-ended) questions read their own customText/customAnswerType.
  private async buildQuestionMap(
    tx: Prisma.TransactionClient,
    needId: string,
  ): Promise<Map<string, MappedQuestion>> {
    // RIO-FR-011: a Need can now have more than one Survey row (versioning),
    // each with its OWN SurveyQuestion rows — createNewVersion copies
    // questions into fresh rows with new ids, it never reuses the old
    // version's ids. SurveyResponse.answers is keyed by whichever
    // SurveyQuestion id was live at submission time, so a response
    // collected under an older version keys off ids that only exist on
    // THAT version's rows, not the current one. Picking a single "the"
    // survey here (even the currently-published one) makes every older
    // response's answers unresolvable the moment a newer version publishes.
    // Since SurveyQuestion.id is globally unique, unioning every version's
    // questions for this Need is always correct: each response's answer
    // keys resolve against whichever version they actually came from, with
    // no need to track which version a response belongs to at all.
    // Ordered by version, then by each version's own question order, so the
    // map's insertion order is deterministic: grouping below takes the FIRST
    // copy of a question as the group's representative, and that should
    // always be the earliest version's, not whichever row the planner
    // happened to return first.
    const surveys = await tx.survey.findMany({
      where: { needId },
      orderBy: { version: 'asc' },
      include: { surveyQuestions: { include: { question: true }, orderBy: { order: 'asc' } } },
    });
    const map = new Map<string, MappedQuestion>();
    for (const sq of surveys.flatMap((s) => s.surveyQuestions)) {
      const rawOptions = sq.question?.answerOptions ?? sq.customOptions ?? null;
      const rawOptionsAr = sq.question?.answerOptionsAr ?? null;
      map.set(sq.id, {
        questionId: sq.id,
        bankQuestionId: sq.questionId ?? null,
        questionCode: sq.question?.questionId ?? null,
        surveyId: sq.surveyId,
        questionText: sq.question?.questionText ?? sq.customText ?? '',
        questionTextAr: sq.question?.questionTextAr ?? null,
        answerType: sq.question?.answerType ?? sq.customAnswerType ?? 'long_text',
        answerOptions: parseOptionList(rawOptions),
        answerOptionsAr: parseOptionList(rawOptionsAr),
      });
    }
    return map;
  }

  // RIO-FR-011 clarification (Aug 11): exports must be able to distinguish
  // which survey version each response was actually collected under. A
  // response's own answer keys are SurveyQuestion ids scoped to exactly one
  // version (createNewVersion never reuses ids across versions), so the
  // version that owns the most of those keys is the response's version —
  // "most", not "any", since a legacy response predating this data model
  // could theoretically share zero keys with every version if its survey
  // was deleted outright.
  private async buildVersionMap(
    tx: Prisma.TransactionClient,
    needId: string,
  ): Promise<Array<{ version: number; status: string; questionIds: Set<string> }>> {
    const surveys = await tx.survey.findMany({
      where: { needId },
      orderBy: { version: 'asc' },
      include: { surveyQuestions: { select: { id: true } } },
    });
    return surveys.map((s) => ({
      version: s.version,
      status: s.status,
      questionIds: new Set(s.surveyQuestions.map((sq) => sq.id)),
    }));
  }

  // UAT 26 Nov (client, via Bhavya): a respondent who picked "Outside these
  // areas" is kept in the responses report but labelled, not removed. They
  // answered no questions, so the version column said "Unknown"; it now says
  // they were out of area and not counted (they are already left out of
  // every score, count and completeness figure).
  private responseVersionCell(
    row: { exclusionReason: string | null },
    answers: Record<string, string>,
    versionMap: Array<{ version: number; status: string; questionIds: Set<string> }>,
    locale: SupportedLocale,
  ): string {
    if (row.exclusionReason === OUTSIDE_STUDY_GEOGRAPHY) return EXPORT_LABELS[locale].outOfArea;
    return this.resolveResponseVersion(answers, versionMap, locale);
  }

  private resolveResponseVersion(
    rawAnswers: Record<string, string>,
    versionMap: Array<{ version: number; status: string; questionIds: Set<string> }>,
    locale: SupportedLocale = 'en',
  ): string {
    const answerKeys = Object.keys(rawAnswers);
    let best: { version: number; status: string } | null = null;
    let bestOverlap = 0;
    for (const v of versionMap) {
      const overlap = answerKeys.filter((k) => v.questionIds.has(k)).length;
      if (overlap > bestOverlap) {
        bestOverlap = overlap;
        best = v;
      }
    }
    const labels = EXPORT_LABELS[locale];
    return best ? labels.versionLabel(best.version, best.status) : labels.unknown;
  }

  // What makes two SurveyQuestion rows "the same question".
  //
  // The Question Bank id is the real answer: createNewVersion copies a
  // question into a fresh SurveyQuestion row with a NEW id but keeps
  // `questionId` (the bank row) pointing at the same question, so it is the
  // one value that survives versioning. An additional/custom question has no
  // bank row, and its wording is then all there is to go on.
  //
  // This used to key on questionText alone, which silently merged questions
  // that merely read the same. That is not hypothetical: the Question Bank
  // holds two distinct Education questions both worded "What is the
  // approximate distance from this household to the nearest primary school?"
  // (sub-domains "Access to Basic Education" and "Basic Education Access"),
  // and a survey that asks both had the second one's answers folded into the
  // first — no card of its own on the summary page, no column of its own in
  // an export, and its per-question page served the FIRST question's answers
  // instead.
  private questionIdentity(q: MappedQuestion): string {
    return q.bankQuestionId ? `bank:${q.bankQuestionId}` : `custom:${q.questionText.trim()}`;
  }

  // Groups buildQuestionMap's per-version entries into one entry per real
  // question — the same question asked across two versions has two different
  // SurveyQuestion ids (see buildQuestionMap's comment), so a lookup keyed to
  // only one of them misses any response that answered under the other.
  // Mirrors the frontend's aliasIds merge (survey-response-stats.ts).
  //
  // The occurrence index is what keeps two questions apart when one survey
  // genuinely asks the same identity twice (the same bank question added
  // twice, or two identically worded additional questions): each keeps its
  // own group, and the nth copy in one version pairs with the nth copy in the
  // next — merging across versions, never within one.
  private groupQuestionsByIdentity(questionMap: Map<string, MappedQuestion>): QuestionGroup[] {
    const groups = new Map<string, QuestionGroup>();
    const seenInSurvey = new Map<string, number>();
    for (const q of questionMap.values()) {
      const identity = this.questionIdentity(q);
      const withinSurvey = `${q.surveyId}::${identity}`;
      const occurrence = seenInSurvey.get(withinSurvey) ?? 0;
      seenInSurvey.set(withinSurvey, occurrence + 1);
      const key = `${identity}#${occurrence}`;
      const existing = groups.get(key);
      if (existing) {
        existing.aliasIds.push(q.questionId);
      } else {
        groups.set(key, { ...q, aliasIds: [] });
      }
    }
    return Array.from(groups.values());
  }

  // First non-blank answer among a question's own id and every alias id
  // sharing its text — checking only the requested id silently returns "no
  // answer" for any response that was actually collected under a different
  // version's copy of the same question.
  // UAT SVB-07: the free text a respondent typed after choosing "Other",
  // stored next to the answer under `<question id>:other`.
  private resolveOtherAcrossVersions(rawAnswers: Record<string, string>, ids: string[]): string | null {
    for (const id of ids) {
      const text = rawAnswers[`${id}:other`];
      if (typeof text === 'string' && text.trim()) return text.trim();
    }
    return null;
  }

  private resolveAnswerAcrossVersions(rawAnswers: Record<string, string>, ids: string[]): string | null {
    for (const id of ids) {
      // Stored answers are normally strings ("a, b" for multi-choice), but a
      // list or a number must never break an export or a response screen.
      const raw: unknown = rawAnswers[id];
      const answer = Array.isArray(raw)
        ? raw.map(String).join(', ')
        : typeof raw === 'number'
          ? String(raw)
          : typeof raw === 'string'
            ? raw
            : '';
      if (answer.trim()) return answer;
    }
    return null;
  }

  private toResponseSummary(row: {
    id: string;
    needId: string;
    surveyLinkId: string;
    contactName: string | null;
    contact: string;
    submittedAt: Date;
    exclusionReason?: string | null;
  }): SurveyResponseSummary {
    return {
      id: row.id,
      needId: row.needId,
      surveyLinkId: row.surveyLinkId,
      contactName: row.contactName,
      contact: row.contact,
      submittedAt: row.submittedAt.toISOString(),
      outOfArea: row.exclusionReason === OUTSIDE_STUDY_GEOGRAPHY,
    };
  }

  private toResponseDetail(
    row: {
      id: string;
      needId: string;
      surveyLinkId: string;
      contactName: string | null;
      contact: string;
      submittedAt: Date;
      answers: unknown;
      exclusionReason?: string | null;
    },
    questionMap: Map<string, MappedQuestion>,
  ): SurveyResponseDetail {
    const rawAnswers = (row.answers ?? {}) as Record<string, string>;
    // buildQuestionMap unions every survey version's questions so ANY
    // response's keys resolve, but that means most entries in the map
    // belong to versions this particular response was never shown —
    // createNewVersion copies questions into fresh ids with the same text,
    // so an unfiltered map would render the same question twice (the
    // version actually answered, plus a "no answer" placeholder for every
    // other version's copy). Keeping only the ids this response's own
    // `answers` payload actually has a key for reconstructs exactly the
    // question set the citizen was shown, with no cross-version duplicates.
    const answers: SurveyResponseAnswer[] = Array.from(questionMap.values())
      .filter((q) => Object.prototype.hasOwnProperty.call(rawAnswers, q.questionId))
      .map((q) => ({
        questionId: q.questionId,
        bankQuestionId: q.bankQuestionId,
        questionText: q.questionText,
        answerType: q.answerType,
        answerOptions: q.answerOptions,
        // Always a string (a list or number answer is joined the same way
        // the per-question page does), so no screen trips over its type.
        answer: this.resolveAnswerAcrossVersions(rawAnswers, [q.questionId]),
        otherText: this.resolveOtherAcrossVersions(rawAnswers, [q.questionId]),
        questionTextAr: q.questionTextAr,
        answerOptionsAr: q.answerOptionsAr,
        answerAr: arabicAnswer(q, this.resolveAnswerAcrossVersions(rawAnswers, [q.questionId])),
      }));
    return { ...this.toResponseSummary(row), answers };
  }

  private async findNeedOrThrow(needId: string) {
    const need = await this.tenant.runRead((tx) => tx.need.findUnique({ where: { id: needId } }));
    if (!need) throw new NotFoundException({ error: { code: 'NEED_NOT_FOUND', message: 'Need not found' } });
    return need;
  }

  private toPublicLink(row: LinkWithResponseCount): PublicSurveyLink {
    return {
      id: row.id,
      needId: row.needId,
      studyId: row.studyId,
      label: row.label,
      token: row.token,
      publicUrl: `${this.config.publicAppUrl}/ar/public/survey/${row.token}`, // UAT-02 — see comment above
      expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
      isActive: row.isActive,
      createdAt: row.createdAt.toISOString(),
      responseCount: row._count.responses,
    };
  }
}



