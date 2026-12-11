-- POL-05 (fix/uat-retest-43) — load the approved v1.1 consent texts
-- (Bosla_Registration_and_Consent_Texts_v1.1, 7 Dec 2026): Terms of Use,
-- Data Sharing Consent and Personal Information Consent, Arabic authoritative +
-- English. Published as a NEW version per kind (not an in-place edit) so the
-- version change re-prompts acceptance at next sign-in (RIO-FR-Add-02); prior
-- versions stay 'published' and their acceptance records remain valid.
--
-- Data Capture Consent (the 4th text) is a per-record confirmation, not a
-- registration policy kind, so it is handled separately (Phase 2), not here.

-- use_policy v1.1
UPDATE "consent_policies" SET "active" = false WHERE "kind" = 'use_policy' AND "active" = true;
INSERT INTO "consent_policies" ("id", "kind", "version", "text", "text_ar", "status", "active", "published_at")
VALUES (uuidv7(), 'use_policy', 'v1.1', '1. Bosla is a platform owned and operated by the National Center for Non-Profit Sector (NCNP) for recording, analysing and prioritising development studies and needs.
2. Use of the platform is limited to registered entities and their authorised staff, and only for the purposes the platform was set up for.
3. Users must keep their sign-in details confidential and are responsible for all activity under their account.
4. Users must enter accurate, up-to-date data and must not upload content that breaks the law or is unrelated to the study.
5. Unauthorised access to the platform or its data, disrupting it, or copying or reusing its content without NCNP''s permission is prohibited.
6. Data is processed under the Saudi Personal Data Protection Law (PDPL) and NCNP''s data-governance policies, and is stored within the Kingdom.
7. NCNP may suspend or close an account that breaches these terms.
8. NCNP may update these terms; users will be asked to accept the new version at their next sign-in.
9. These terms are governed by the laws of the Kingdom of Saudi Arabia.', '1. منصة بوصلة منصة يملكها ويشغّلها المركز الوطني لتنمية القطاع غير الربحي، وتُستخدم لتسجيل الدراسات والاحتياجات التنموية وتحليلها وترتيب أولوياتها.
2. يقتصر استخدام المنصة على الكيانات المسجّلة ومنسوبيها المفوّضين، وللأغراض التي أُنشئت من أجلها فقط.
3. يلتزم المستخدم بالمحافظة على سرية بيانات الدخول، ويتحمّل مسؤولية كل ما يتم من خلال حسابه.
4. يلتزم المستخدم بإدخال بيانات صحيحة ومحدّثة، وعدم رفع أي محتوى مخالف للأنظمة أو لا صلة له بالدراسة.
5. يُحظر محاولة الوصول غير المصرّح به إلى المنصة أو بياناتها، أو تعطيلها، أو نسخ محتواها أو إعادة استخدامه دون إذن من المركز.
6. تُعالج البيانات وفقاً لنظام حماية البيانات الشخصية في المملكة العربية السعودية وسياسات المركز في حوكمة البيانات، وتُخزَّن داخل المملكة.
7. يحق للمركز تعليق الحساب أو إيقافه عند مخالفة هذه الشروط.
8. يحق للمركز تحديث هذه الشروط، ويُطلب من المستخدم الموافقة على الإصدار الجديد عند تسجيل الدخول التالي.
9. تخضع هذه الشروط لأنظمة المملكة العربية السعودية.', 'published', true, now())
ON CONFLICT ("kind", "version") DO UPDATE SET
  "text" = EXCLUDED."text", "text_ar" = EXCLUDED."text_ar",
  "status" = 'published', "active" = true, "published_at" = now();

-- data_sharing v1.1
UPDATE "consent_policies" SET "active" = false WHERE "kind" = 'data_sharing' AND "active" = true;
INSERT INTO "consent_policies" ("id", "kind", "version", "text", "text_ar", "status", "active", "published_at")
VALUES (uuidv7(), 'data_sharing', 'v1.1', 'As the authorized representative of [Entity Name], I acknowledge and agree that:
1. Data entered into the Bosla platform — including studies, need records, survey responses and supporting documents — will be stored on the platform and made accessible to the National Center for Non-Profit Sector (NCNP) for rural development planning, needs prioritization and program design.
2. NCNP may use aggregated and anonymized data derived from the entity''s submissions in national reports, dashboards and analyses. No individual-level personal data will be published.
3. The entity remains responsible for the accuracy of the data it submits and for obtaining the permissions and consents required to collect and share it.
4. Data is processed in accordance with the Saudi Personal Data Protection Law (PDPL) and stored within the Kingdom of Saudi Arabia.
5. This consent remains in effect for as long as the entity uses the platform. Requests to withdraw consent or delete the entity''s data are submitted through the platform''s technical support channel and handled per the approved data-governance procedures.', 'بصفتي ممثلاً مفوضاً عن [اسم الكيان]، أُقرّ وأوافق على ما يلي:
1. أن البيانات المُدخلة في منصة بوصلة — بما في ذلك الدراسات وسجلات الاحتياجات واستجابات الاستبيانات والمستندات الداعمة — ستُحفظ في المنصة وستكون متاحة للمركز الوطني لتنمية القطاع غير الربحي لأغراض تخطيط التنمية الريفية وترتيب أولويات الاحتياجات وتصميم البرامج.
2. يجوز للمركز استخدام البيانات المجمّعة والمجهولة الهوية المستمدة من مدخلات الكيان في التقارير الوطنية ولوحات التحكم والتحليلات، ولن تُنشر أي بيانات شخصية على المستوى الفردي.
3. يظل الكيان مسؤولاً عن دقة البيانات التي يُدخلها، وعن الحصول على الأذونات والموافقات اللازمة لجمعها ومشاركتها.
4. تُعالج البيانات وفقاً لنظام حماية البيانات الشخصية في المملكة العربية السعودية، وتُخزَّن داخل المملكة.
5. يظل هذا الإقرار سارياً طوال فترة استخدام الكيان للمنصة. وتُقدَّم طلبات سحب الموافقة أو حذف بيانات الكيان عبر قناة الدعم الفني في المنصة، وتُعالَج وفق إجراءات حوكمة البيانات المعتمدة.', 'published', true, now())
ON CONFLICT ("kind", "version") DO UPDATE SET
  "text" = EXCLUDED."text", "text_ar" = EXCLUDED."text_ar",
  "status" = 'published', "active" = true, "published_at" = now();

-- citizen_consent v1.1
UPDATE "consent_policies" SET "active" = false WHERE "kind" = 'citizen_consent' AND "active" = true;
INSERT INTO "consent_policies" ("id", "kind", "version", "text", "text_ar", "status", "active", "published_at")
VALUES (uuidv7(), 'citizen_consent', '1.1', 'Purpose: Your responses will be used to assess development needs in your village and to help plan community programs. Participation is entirely voluntary, and you may stop at any time.
What we collect: Survey responses about household and community conditions. Contact details (name, mobile number, email) are collected only if you choose to provide them.
How your data is handled: Your individual responses are kept confidential, stored securely within Saudi Arabia, and reported only in aggregated form. Your identity will not appear in any report.
Your rights: Under the Saudi Personal Data Protection Law, you may request access to, correction of, or deletion of your personal data, and you may withdraw this consent at any time through the Bosla platform''s technical support channel.
Retention: Personal data is kept only as long as needed for the study, then deleted or de-identified in line with the platform''s retention policy.', 'الغرض: تُستخدم إجاباتك لتقييم الاحتياجات التنموية في قريتك وللمساعدة في تخطيط البرامج المجتمعية. المشاركة طوعية بالكامل، ويمكنك التوقف في أي وقت.
ما نجمعه: إجابات الاستبيان حول أوضاع الأسرة والمجتمع. ولا تُجمع بيانات التواصل (الاسم، رقم الجوال، البريد الإلكتروني) إلا إذا اخترت تقديمها.
كيفية التعامل مع بياناتك: تُحفظ إجاباتك الفردية بسرية، وتُخزَّن بشكل آمن داخل المملكة العربية السعودية، ولا تُعرض في التقارير إلا بصورة مجمّعة، ولن تظهر هويتك في أي تقرير.
حقوقك: وفقاً لنظام حماية البيانات الشخصية، يحق لك طلب الاطلاع على بياناتك الشخصية أو تصحيحها أو حذفها، كما يحق لك سحب هذه الموافقة في أي وقت عبر قناة الدعم الفني في منصة بوصلة.
الاحتفاظ بالبيانات: تُحفظ البيانات الشخصية للمدة اللازمة للدراسة فقط، ثم تُحذف أو تُخفى هوية أصحابها وفق سياسة الاحتفاظ المعتمدة في المنصة.', 'published', true, now())
ON CONFLICT ("kind", "version") DO UPDATE SET
  "text" = EXCLUDED."text", "text_ar" = EXCLUDED."text_ar",
  "status" = 'published', "active" = true, "published_at" = now();

