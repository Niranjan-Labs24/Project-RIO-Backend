-- POL-05 (fix/uat-retest-43) — the consent acceptance record must also capture
-- the accepting user's ROLE and the request IP ADDRESS, so the Privacy Audit
-- (RIO-NFR-002) can show who accepted each consent and from where.
--
-- Both nullable: acceptances recorded before this migration were never
-- captured with a role or IP, and backfilling a guessed value would be a
-- fabricated audit entry. Null means "not captured", which is the truth.
ALTER TABLE "consent_acceptances" ADD COLUMN "role" VARCHAR(64);
ALTER TABLE "consent_acceptances" ADD COLUMN "ip_address" VARCHAR(45);
