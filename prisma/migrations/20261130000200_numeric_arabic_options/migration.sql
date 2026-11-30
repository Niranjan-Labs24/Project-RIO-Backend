-- UAT SVB-02 — numeric questions' Arabic answer options.
--
-- In the Question Bank workbook a numeric question's response options start
-- with a format note ("Open numeric (minutes) / Don't know"). The English
-- import drops that note, so HLT-02 offers ["Don't know"], but the Arabic
-- import kept it, so the Arabic list was ["Open numeric (minutes)", "لا أعلم"].
-- Arabic options are matched to the English ones by position, so the Arabic
-- screen showed "Open numeric (minutes)" where English showed "Don't know".
--
-- This removes that leading note from the Arabic list wherever it is the
-- only extra entry, so both languages offer the same options in the same
-- order (13 questions, including HLT-02). A list left with nothing in it
-- becomes NULL, matching its English side. No schema change.

UPDATE "questions"
SET "answer_options_ar" = CASE
    WHEN jsonb_array_length("answer_options_ar") = 1 THEN NULL
    ELSE "answer_options_ar" - 0
  END
WHERE jsonb_typeof("answer_options_ar") = 'array'
  AND "answer_options_ar"->>0 ILIKE 'Open numeric%'
  AND (
    "answer_options" IS NULL
    OR jsonb_typeof("answer_options") <> 'array'
    OR jsonb_array_length("answer_options_ar") = jsonb_array_length("answer_options") + 1
  );
