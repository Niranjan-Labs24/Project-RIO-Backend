-- UAT STU-05 (24 items): a short description for each Study Type option,
-- shown under the option in the Study Type selector (EN + AR).
ALTER TABLE "study_type_options" ADD COLUMN "description" VARCHAR(300);
ALTER TABLE "study_type_options" ADD COLUMN "description_ar" VARCHAR(300);

-- Client-supplied wording for the four confirmed types. Matched by the English
-- name; a type renamed since keeps a null description until an admin adds one.
UPDATE "study_type_options" SET
  "description" = 'The first full study of an area''s needs. It sets the current situation across all domains and becomes the reference point for later studies.',
  "description_ar" = 'أول دراسة شاملة لاحتياجات المنطقة، تحدد الوضع الحالي في جميع المجالات، وتكون مرجعًا للمقارنة في الدراسات اللاحقة.'
WHERE "name" = 'Baseline Assessment';

UPDATE "study_type_options" SET
  "description" = 'A short study, done quickly, to identify urgent needs in a specific area or domain, using fewer questions.',
  "description_ar" = 'دراسة مختصرة تُنفَّذ خلال مدة قصيرة لتحديد الاحتياجات العاجلة في منطقة أو مجال محدد، بعدد أقل من الأسئلة.'
WHERE "name" = 'Rapid Needs Assessment';

UPDATE "study_type_options" SET
  "description" = 'A repeat study in the same area after an earlier one, to measure how needs have changed and the effect of interventions.',
  "description_ar" = 'دراسة تُعاد على المنطقة نفسها بعد دراسة سابقة، لقياس التغير في الاحتياجات ومعرفة أثر التدخلات.'
WHERE "name" = 'Follow-up Assessment';

UPDATE "study_type_options" SET
  "description" = 'An in-depth study of one domain or topic (such as health or water) to understand its details and causes.',
  "description_ar" = 'دراسة متعمقة تركّز على مجال أو موضوع واحد (مثل الصحة أو المياه) لفهم تفاصيله وأسبابه.'
WHERE "name" = 'Thematic Study';
