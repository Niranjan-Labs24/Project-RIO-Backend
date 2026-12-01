-- RIO-FR-022 (c): a reviewer may raise a need's level by hand, with a reason.
-- RIO-FR-023 (b): the Data Analyst may change the automatic equity flag, with a reason.
-- The engine's own values (level, equity_flagged) are never rewritten, so the
-- automatic and the manual value always stay visible side by side.
ALTER TABLE "priority_scores"
  ADD COLUMN "level_override" "PriorityLevel",
  ADD COLUMN "level_override_reason" TEXT,
  ADD COLUMN "level_overridden_by" UUID,
  ADD COLUMN "level_overridden_at" TIMESTAMPTZ(6),
  ADD COLUMN "equity_flag_analyst" BOOLEAN,
  ADD COLUMN "equity_override_reason" TEXT,
  ADD COLUMN "equity_overridden_by" UUID,
  ADD COLUMN "equity_overridden_at" TIMESTAMPTZ(6);

ALTER TABLE "priority_scores" ADD CONSTRAINT "priority_scores_level_override_reason_check" CHECK (
  ("level_override" IS NULL AND "level_override_reason" IS NULL)
  OR ("level_override" IS NOT NULL AND length(btrim("level_override_reason")) > 0)
);
ALTER TABLE "priority_scores" ADD CONSTRAINT "priority_scores_equity_override_reason_check" CHECK (
  ("equity_flag_analyst" IS NULL AND "equity_override_reason" IS NULL)
  OR ("equity_flag_analyst" IS NOT NULL AND length(btrim("equity_override_reason")) > 0)
);
