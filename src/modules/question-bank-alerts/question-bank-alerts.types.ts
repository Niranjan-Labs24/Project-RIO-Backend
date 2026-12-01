import type { QuestionChangeKind } from "../questions/question-change-kind";

// UAT NEW-01 (30 Nov retest) — what the request asks the reviewer to approve,
// including a reactivation (read against the version it replaces).
export type QuestionBankAlertChangeKind = QuestionChangeKind;

export interface QuestionBankPendingAlert {
  id: string;
  type: "question_pending_approval";
  changeKind: QuestionBankAlertChangeKind;
  questionRowId: string;
  questionId: string;
  questionText: string;
  domain: string;
  subDomain: string;
  submittedAt: string;
}

// The reverse direction — a System Admin's own submitted change has been
// resolved. Only shown to the admin who submitted it (submittedBy), so it
// reads as "your change was decided", not a general audit feed.
export interface QuestionBankResolvedAlert {
  id: string;
  type: "question_resolved";
  resolution: "approved" | "rejected";
  questionRowId: string;
  questionId: string;
  questionText: string;
  domain: string;
  subDomain: string;
  reviewedAt: string;
  rejectionReason: string | null;
}

export type QuestionBankAlert = QuestionBankPendingAlert | QuestionBankResolvedAlert;
