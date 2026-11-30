export interface PublicSurveyLinkRow {
  id: string;
  orgId: string;
  needId: string;
  studyId: string;
  label: string;
  token: string;
  createdBy: string;
  expiresAt: Date | null;
  isActive: boolean;
  createdAt: Date;
  responseCount: number;
}

export interface PublicSurveyLink {
  id: string;
  needId: string;
  studyId: string;
  // User-facing name — the only identifier the UI ever shows for a link;
  // never the token/id (see the plan's "no technical identifiers" note).
  label: string;
  token: string;
  // The plain public URL the frontend renders as a QR code client-side —
  // no server-generated image, see the plan's "Publish Survey + QR" note.
  publicUrl: string;
  expiresAt: string | null;
  isActive: boolean;
  createdAt: string;
  responseCount: number;
}

export interface CreateSurveyLinkPayload {
  label: string;
  expiresInDays?: number;
}

/** One row in the Survey Responses list — Name/Email/Submitted Date, the
 * fields the list view actually shows; full answers only load on demand
 * (see SurveyResponseDetail) since a list of 100+ responses shouldn't ship
 * every answer body up front. */
export interface SurveyResponseSummary {
  id: string;
  needId: string;
  surveyLinkId: string;
  contactName: string | null;
  contact: string;
  submittedAt: string;
  /** Picked "Outside these areas": kept and labelled, never counted. */
  outOfArea: boolean;
}

/** A survey can collect thousands of public responses — the list view is
 * server-paginated, never "fetch everything and scroll" (see
 * PublicSurveysService#listResponses). */
export interface SurveyResponseListResult {
  items: SurveyResponseSummary[];
  total: number;
  limit: number;
  offset: number;
}

/** One answered question, enriched with the question's own text/type so the
 * "View Response" UI never has to cross-reference the survey separately —
 * `answers` on the raw SurveyResponse row is keyed by SurveyQuestion id,
 * meaningless without this join. */
export interface SurveyResponseAnswer {
  questionId: string;
  /** The Question Bank row this answer's question came from — null for an
   * additional/custom question, which has no bank row. Travels with the
   * answer because it is the only identity that survives survey versioning
   * (createNewVersion gives the copy a new SurveyQuestion id but keeps this
   * one), so the frontend can merge a superseded version's answers into the
   * right question instead of guessing from the wording — two distinct bank
   * questions can be worded identically. */
  bankQuestionId: string | null;
  questionText: string;
  answerType: string;
  /** RIO-FR-011: needed so the frontend can render option-based stats
   * (percentage bars) for a question from a superseded survey version too —
   * that question no longer appears in the current survey's own question
   * list, so its options have to travel with the answer itself. Null for a
   * free-text/numeric question, which has no fixed option set. */
  answerOptions: string[] | null;
  answer: string | null;
  /** UAT SVB-07: the respondent's own words when they chose "Other". */
  otherText?: string | null;
  /** UAT SVB-07: the survey's Arabic version of the question and its
   *  options (positionally parallel to answerOptions), and the answer in
   *  that Arabic wording — null where no Arabic version exists. */
  questionTextAr?: string | null;
  answerOptionsAr?: string[] | null;
  answerAr?: string | null;
}

export interface SurveyResponseDetail extends SurveyResponseSummary {
  answers: SurveyResponseAnswer[];
}

/** One respondent's answer to one specific question — a row in the
 * dedicated per-question responses page (see
 * PublicSurveysService#listQuestionResponses). Replaces loading every
 * response's full answer set client-side just to filter down to one
 * question — a survey can collect thousands of responses. */
export interface QuestionResponseRow {
  responseId: string;
  respondentName: string | null;
  contact: string;
  answer: string | null;
  /** UAT SVB-07: the respondent's own words when they chose "Other". */
  otherText?: string | null;
  /** UAT SVB-07: the answer in the survey's Arabic option wording. */
  answerAr?: string | null;
  submittedAt: string;
}

export interface QuestionResponseListResult {
  questionId: string;
  questionText: string;
  /** UAT SVB-07: the survey's Arabic version of the question. */
  questionTextAr?: string | null;
  answerType: string;
  items: QuestionResponseRow[];
  total: number;
  limit: number;
  offset: number;
}
