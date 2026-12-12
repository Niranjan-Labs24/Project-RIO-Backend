export interface StudyConfigOption {
  id: string;
  name: string;
  // RIO Arabic Localization — Approach 3 (Hybrid, client-confirmed
  // 2026-09-04). Null until an admin (or the initial seed import) supplies
  // it — frontend falls back to `name` when this is null.
  nameAr: string | null;
  // UAT STU-05 — Study Types only: the explanation shown under the option in
  // the Study Type selector. Absent on the other option lists.
  description?: string | null;
  descriptionAr?: string | null;
  displayOrder: number;
  isActive: boolean;
}

export interface StudyConfigOptionRow {
  id: string;
  name: string;
  nameAr: string | null;
  description?: string | null;
  descriptionAr?: string | null;
  displayOrder: number;
  isActive: boolean;
}

export interface CreateStudyConfigOptionPayload {
  name: string;
  nameAr?: string;
  /** Study Types only. An empty string clears it. */
  description?: string;
  descriptionAr?: string;
  displayOrder?: number;
}

export interface UpdateStudyConfigOptionPayload {
  name?: string;
  nameAr?: string;
  /** Study Types only. An empty string clears it. */
  description?: string;
  descriptionAr?: string;
  displayOrder?: number;
}
