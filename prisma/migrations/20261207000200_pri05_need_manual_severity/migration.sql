-- UAT PRI-05 (49 items): severity entered by hand (0-100) for a need with no
-- survey data, with the mandatory reason and supporting evidence.
ALTER TABLE "needs" ADD COLUMN "manual_severity" INTEGER;
ALTER TABLE "needs" ADD COLUMN "manual_severity_reason" VARCHAR(2000);
ALTER TABLE "needs" ADD COLUMN "manual_severity_set_by" UUID;
ALTER TABLE "needs" ADD COLUMN "manual_severity_set_at" TIMESTAMPTZ(6);
ALTER TABLE "needs" ADD CONSTRAINT "needs_manual_severity_range"
  CHECK ("manual_severity" IS NULL OR ("manual_severity" BETWEEN 0 AND 100));
