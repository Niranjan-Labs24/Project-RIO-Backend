-- UAT SVB-12 (49 re-fix part 2, 3 Dec 2026): a need merge used to move the
-- retired need's unused draft survey onto the surviving need. That draft was
-- built from the RETIRED need's classification, so the survivor showed another
-- domain's questions in the Survey Builder (a Health need with INF-10, INF-11,
-- INF-15, INF-16, INF-20). NeedMergeService now leaves such drafts behind; this
-- returns the ones already moved, for merges that are still in force.
--
-- Only a survey that was never published and holds no data is returned, and
-- only when the survivor has a survey of its own, so no need is left without
-- one. The need_merge_transfers row is kept: undoing the merge later moves the
-- survey to the retired need, which is where it now already is.
UPDATE "surveys" s
SET "need_id" = t."from_need_id"
FROM "need_merge_transfers" t
JOIN "need_merges" m ON m."id" = t."merge_id"
WHERE t."entity_type" = 'Survey'
  AND t."entity_id" = s."id"
  AND m."undone_at" IS NULL
  AND s."need_id" = t."to_need_id"
  AND s."status" IN ('DRAFT', 'SUBMITTED', 'REJECTED', 'APPROVED')
  AND NOT EXISTS (SELECT 1 FROM "response_answers" x WHERE x."survey_id" = s."id")
  AND NOT EXISTS (SELECT 1 FROM "survey_sessions" x WHERE x."survey_id" = s."id")
  AND NOT EXISTS (SELECT 1 FROM "score_rollups" x WHERE x."survey_id" = s."id")
  AND NOT EXISTS (SELECT 1 FROM "reports" x WHERE x."survey_id" = s."id")
  AND NOT EXISTS (SELECT 1 FROM "survey_builder_responses" x WHERE x."survey_id" = s."id")
  AND EXISTS (
    SELECT 1 FROM "surveys" own
    WHERE own."need_id" = t."to_need_id"
      AND own."id" <> s."id"
      AND NOT EXISTS (
        SELECT 1 FROM "need_merge_transfers" t2
        JOIN "need_merges" m2 ON m2."id" = t2."merge_id"
        WHERE t2."entity_type" = 'Survey' AND t2."entity_id" = own."id" AND m2."undone_at" IS NULL
      )
  );
