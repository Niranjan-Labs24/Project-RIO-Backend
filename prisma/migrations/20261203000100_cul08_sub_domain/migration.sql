-- UAT MET-03 (49 re-fix, 3 Dec 2026): CUL-08 "Documentation of intangible
-- heritage" was imported with sub-domain "Culture" — the domain's own name —
-- because the v5.0 methodology source file had it that way (fixed in
-- prisma/methodology/question-bank-v5.json and question-bank-arabic-source.json
-- in the same change). It belongs under "Cultural Heritage" with CUL-01/CUL-02.
UPDATE "questions"
SET "sub_domain" = 'Cultural Heritage'
WHERE "question_id" = 'CUL-08'
  AND "sub_domain" = 'Culture';

-- The import also created a "Culture" sub-domain inside the Culture domain for
-- that one question. With no question left under it, retire it from the
-- dropdowns (same isActive toggle as 20260821010000_deactivate_orphaned_legacy_subdomains).
-- Needs keep their stored sub-domain text (plain strings, not foreign keys).
UPDATE "sub_domains" sd
SET "is_active" = false
FROM "domains" d
WHERE sd."domain_id" = d."id"
  AND d."name" = 'Culture'
  AND sd."name" = 'Culture'
  AND sd."is_active" = true
  AND NOT EXISTS (SELECT 1 FROM "questions" q WHERE q."sub_domain" = 'Culture');
