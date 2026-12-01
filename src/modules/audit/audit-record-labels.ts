/**
 * UAT AUD-03 (Part 2 retest) — the Record column of the Arabic audit export.
 *
 * The backend writes most audit `entityLabel` values as fixed English
 * sentences ("Survey published", "Confirmed duplicate pair", "Accepted use
 * policy v2 at registration"). The Audit Log screens show them in Arabic with
 * these exact rules (frontend src/config/audit.ts → auditEntityLabelAr); the
 * export wrote them in English. This is a copy of those rules so the file and
 * the screen read the same — keep the two in step.
 *
 * Only the fixed wording is translated. A title or name embedded in the
 * sentence (a study, need or organisation as typed) is kept exactly as
 * entered (GEN-03), and a label that matches no rule is returned as stored.
 */
const REPORT_TYPE_PHRASES_AR: ReadonlyArray<readonly [string, string]> = [
  ['Combined Quantitative & Evidence Report', 'التقرير المجمّع الكمي والأدلة'],
  ['Domain-wise Needs Report', 'تقرير الاحتياجات حسب المجال'],
  ['Survey & Dashboard Report', 'تقرير الاستبيان ولوحة التحكم'],
  ['Individual Survey Report', 'تقرير المسح الفردي'],
  ['Regional Needs Report', 'تقرير الاحتياجات الإقليمية'],
  ['Evidence Document Report', 'تقرير مستندات الأدلة'],
  ['Top-Priority Report', 'تقرير الأولويات العليا'],
  ['Data-Quality Report', 'تقرير جودة البيانات'],
  ['Executive Summary', 'الملخص التنفيذي'],
  ['Collective Report', 'التقرير الجماعي'],
  ['Village Report', 'تقرير القرية'],
];

function localizeReportPhrases(label: string): string {
  let out = label;
  for (const [en, ar] of REPORT_TYPE_PHRASES_AR) out = out.split(en).join(ar);
  return out;
}

const SHARING_STATUS_AR: Readonly<Record<string, string>> = {
  approved: 'معتمد',
  rejected: 'مرفوض',
  withdrawn: 'مسحوب',
  expired: 'منتهي الصلاحية',
  pending: 'قيد الانتظار',
  revoked: 'ملغى',
};
const sharingStatus = (s: string) => SHARING_STATUS_AR[s.toLowerCase()] ?? s;

/**
 * Arabic for the audit `entityLabel` sentences the backend composes from a
 * fixed English template (citizen, sharing, report-sharing, needs-import,
 * surveys, backup, need-decisions, combined/document summaries, data-cleaning,
 * NCNP report). The free-text translator left several of them in English
 * ("Survey response submitted for need …"); the template is known, so the
 * wording is exact and only the embedded title or name is data. A template
 * that changes simply stops matching and falls back to the translator.
 */
const ENTITY_LABEL_PHRASES_AR: ReadonlyArray<readonly [RegExp, (m: RegExpMatchArray) => string]> = [
  [
    /^Survey response submitted for need "(.*)"$/,
    (m) => `تم تقديم استجابة استبيان للاحتياج «${m[1]}»`,
  ],
  [
    /^Survey response recorded as outside the study geography$/,
    () => 'تسجيل استجابة استبيان خارج النطاق الجغرافي للدراسة',
  ],
  [
    /^Sharing request for study "(.*)" \(requested from (.*)\)$/,
    (m) => `طلب مشاركة للدراسة «${m[1]}» (مطلوب من ${m[2]})`,
  ],
  [
    /^Sharing request for study "(.*)" \(requested by (.*)\)$/,
    (m) => `طلب مشاركة للدراسة «${m[1]}» (مقدَّم من ${m[2]})`,
  ],
  [
    /^Sharing request for study "(.*)" (\w+) \(requested by (.*)\)$/,
    (m) => `طلب مشاركة للدراسة «${m[1]}» — ${sharingStatus(m[2] ?? '')} (مقدَّم من ${m[3]})`,
  ],
  [
    /^Sharing request for study "(.*)" (\w+) \(owned by (.*)\)$/,
    (m) => `طلب مشاركة للدراسة «${m[1]}» — ${sharingStatus(m[2] ?? '')} (المالك: ${m[3]})`,
  ],
  [
    /^Sharing access for study "(.*)" withdrawn \(owned by (.*)\)$/,
    (m) => `سُحب الوصول المشترك للدراسة «${m[1]}» (المالك: ${m[2]})`,
  ],
  [
    /^Sharing access for study "(.*)" withdrawn \(requested by (.*)\)$/,
    (m) => `سُحب الوصول المشترك للدراسة «${m[1]}» (مقدَّم الطلب: ${m[2]})`,
  ],
  [
    /^Report sharing request for "(.*)" \(requested from (.*)\)$/,
    (m) => `طلب مشاركة للتقرير «${m[1]}» (مطلوب من ${m[2]})`,
  ],
  [
    /^Report sharing request for "(.*)" \(requested by (.*)\)$/,
    (m) => `طلب مشاركة للتقرير «${m[1]}» (مقدَّم من ${m[2]})`,
  ],
  [
    /^Report sharing request for "(.*)" (\w+) \(requested by (.*)\)$/,
    (m) => `طلب مشاركة للتقرير «${m[1]}» — ${sharingStatus(m[2] ?? '')} (مقدَّم من ${m[3]})`,
  ],
  [
    /^Report sharing request for "(.*)" (\w+) \(owned by (.*)\)$/,
    (m) => `طلب مشاركة للتقرير «${m[1]}» — ${sharingStatus(m[2] ?? '')} (المالك: ${m[3]})`,
  ],
  [
    /^Report sharing access for "(.*)" withdrawn \(owned by (.*)\)$/,
    (m) => `سُحب الوصول المشترك للتقرير «${m[1]}» (المالك: ${m[2]})`,
  ],
  [
    /^Report sharing access for "(.*)" withdrawn \(requested by (.*)\)$/,
    (m) => `سُحب الوصول المشترك للتقرير «${m[1]}» (مقدَّم الطلب: ${m[2]})`,
  ],
  [/^Bulk-imported (\d+) need\(s\) into "(.*)"$/, (m) => `استيراد ${m[1]} احتياج إلى «${m[2]}»`],
  [/^Manually created (.*)$/, (m) => `إنشاء يدوي: ${m[1]}`],
  [/^AI recommended questions for (.*)$/, (m) => `أسئلة موصى بها من الذكاء الاصطناعي لـ ${m[1]}`],
  [/^Survey questions updated manually$/, () => 'تحديث أسئلة الاستبيان يدويًا'],
  [/^New survey version created from (.*)$/, (m) => `إنشاء إصدار جديد من الاستبيان ${m[1]}`],
  [/^Methodology Version set to "(.*)"$/, (m) => `تعيين إصدار المنهجية إلى «${m[1]}»`],
  [
    /^Manual (database|attachments) backup$/,
    (m) => `نسخة احتياطية يدوية (${m[1] === 'database' ? 'قاعدة البيانات' : 'المرفقات'})`,
  ],
  [/^Decision status change$/, () => 'تغيير حالة القرار'],
  [/^Combined Summary for (.*)$/, (m) => `الملخص الموحّد لـ ${m[1]}`],
  [/^Confirmed Combined Summary (\S+)$/, (m) => `تأكيد الملخص الموحّد ${m[1]}`],
  [/^Confirmed Summary for Document (\S+)$/, (m) => `تأكيد ملخص المستند ${m[1]}`],
  [
    /^NCNP Compiled Report exported \((\w+)\)$/,
    (m) => `تصدير التقرير المجمّع للمركز الوطني (${m[1]})`,
  ],
  [
    /^(Confirmed|Dismissed) duplicate pair$/,
    (m) => (m[1] === 'Confirmed' ? 'تأكيد زوج مكرر' : 'استبعاد زوج مكرر'),
  ],
  [/^Bulk-accepted (\d+) (\S+) correction\(s\)$/, (m) => `قبول ${m[1]} تصحيح (${m[2]}) دفعة واحدة`],
  [/^(NEED-\d+) merged into (NEED-\d+)$/, (m) => `دمج ${m[1]} في ${m[2]}`],
  // UAT GEN-04: the remaining fixed sentences the server writes.
  [/^Survey submitted for approval$/, () => 'تقديم الاستبيان للاعتماد'],
  [
    /^Survey approved — ready for the Researcher to publish$/,
    () => 'اعتماد الاستبيان — جاهز لنشره من قبل الباحث',
  ],
  [/^Survey published$/, () => 'نشر الاستبيان'],
  [/^Survey rejected$/, () => 'رفض الاستبيان'],
  [/^Sample Description updated$/, () => 'تحديث وصف العينة'],
  [/^Manual classification for need "(.*)"$/, (m) => `تصنيف يدوي للاحتياج «${m[1]}»`],
  [/^All Platform Studies$/, () => 'جميع دراسات المنصة'],
  [/^All Platform Surveys$/, () => 'جميع استبيانات المنصة'],
  [/^All Platform Reports$/, () => 'جميع تقارير المنصة'],
  [/^Organization Reports$/, () => 'تقارير الكيان'],
  [/^Backup retention sweep$/, () => 'تنظيف النسخ الاحتياطية المنتهية'],
  [/^NCNP Compiled Report approved$/, () => 'اعتماد التقرير المجمّع للمركز الوطني'],
  [
    /^NCNP Compiled Report generated for review$/,
    () => 'إنشاء التقرير المجمّع للمركز الوطني للمراجعة',
  ],
  [/^NCNP Compiled Report published$/, () => 'نشر التقرير المجمّع للمركز الوطني'],
  [/^NCNP Compiled Report rejected$/, () => 'رفض التقرير المجمّع للمركز الوطني'],
  [
    /^Accepted (use policy|data-sharing consent) (\S+)( at registration)?$/,
    (m) =>
      `الموافقة على ${m[1] === 'use policy' ? 'شروط الاستخدام' : 'سياسة مشاركة البيانات'} ${m[2]}${m[3] ? ' عند التسجيل' : ''}`,
  ],
  [
    /^(Terms of Use|Data Sharing Policy|Citizen Consent) (\S+) (published|approved|rejected|drafted|edited|submitted for approval)$/,
    (m) => {
      const kind =
        m[1] === 'Terms of Use'
          ? 'شروط الاستخدام'
          : m[1] === 'Data Sharing Policy'
            ? 'سياسة مشاركة البيانات'
            : 'موافقة المواطن';
      const verb: Record<string, string> = {
        published: 'نُشرت',
        approved: 'اعتُمدت',
        rejected: 'رُفضت',
        drafted: 'أُنشئت كمسودة',
        edited: 'عُدّلت',
        'submitted for approval': 'قُدّمت للاعتماد',
      };
      return `${kind} ${m[2]} — ${verb[m[3] ?? ''] ?? m[3]}`;
    },
  ],
];

// Data Quality entries (UAT GEN-04) — "VILLAGE_UNMATCHED on village[2]",
// "PHONE_FORMAT applied to mobile". Rule names mirror app.dataQuality.rule.
const DQ_RULES_AR: Record<string, string> = {
  MISSING_REQUIRED: 'حقل مطلوب فارغ',
  DATE_FORMAT: 'التاريخ ليس بالصيغة الموحّدة',
  DATE_AMBIGUOUS: 'التاريخ يحتمل قراءتين',
  DATE_UNPARSEABLE: 'تعذّر قراءة التاريخ',
  PHONE_FORMAT: 'رقم الجوال ليس بالصيغة الدولية',
  PHONE_UNPARSEABLE: 'تعذّر قراءة رقم الجوال',
  NUMBER_FORMAT: 'الرقم ليس بالصيغة الموحّدة',
  NUMBER_UNPARSEABLE: 'تعذّر قراءة الرقم',
  NUMBER_OUT_OF_RANGE: 'الرقم خارج النطاق المتوقع',
  UNIT_MISMATCH: 'وحدة مختلفة عن الوحدة المطلوبة في السؤال',
  DOMAIN_NOT_IN_METHODOLOGY: 'المجال غير مُدرج في القائمة المعتمدة',
  SUBDOMAIN_NOT_IN_METHODOLOGY: 'المجال الفرعي غير مُدرج في القائمة المعتمدة',
  SUBDOMAIN_WRONG_DOMAIN: 'المجال الفرعي يتبع مجالًا آخر',
  VILLAGE_NEAR_MATCH: 'اسم القرية قريب من موقع في المرجع',
  VILLAGE_AMBIGUOUS: 'اسم القرية يطابق أكثر من موقع',
  VILLAGE_UNMATCHED: 'اسم القرية غير موجود في المرجع الجغرافي',
  IMPORT_ROW_REJECTED: 'تعذّر استيراد الصف',
  IMPORT_DUPLICATE_ROW: 'الصف يكرّر احتياجًا مسجّلًا مسبقًا',
};
function dqRule(code: string): string {
  return DQ_RULES_AR[code] ?? code;
}
function dqField(field: string): string {
  const village = field.match(/^village\[(\d+)\]$/);
  if (village) return `القرية ${Number(village[1]) + 1}`;
  if (/^answers\[/.test(field)) return 'إجابة';
  const names: Record<string, string> = {
    mobile: 'الجوال',
    contact: 'البريد الإلكتروني',
    contactName: 'الاسم',
    title: 'العنوان',
    statement: 'نص الاحتياج',
    domain: 'المجال',
    subDomain: 'المجال الفرعي',
  };
  return names[field] ?? field;
}
const DQ_LABEL_PHRASES_AR: ReadonlyArray<readonly [RegExp, (m: RegExpMatchArray) => string]> = [
  [
    /^([A-Z_]+) applied to (\S+)$/,
    (m) => `تطبيق تصحيح «${dqRule(m[1] ?? '')}» على ${dqField(m[2] ?? '')}`,
  ],
  [/^([A-Z_]+) on (\S+)$/, (m) => `«${dqRule(m[1] ?? '')}» — ${dqField(m[2] ?? '')}`],
  [
    /^Bulk-accepted (\d+) ([A-Z_]+) correction\(s\)$/,
    (m) => `قبول جماعي لـ ${m[1]} من تصحيحات «${dqRule(m[2] ?? '')}»`,
  ],
  [/^Confirmed duplicate pair$/, () => 'تأكيد زوج مكرر'],
  [/^Dismissed duplicate pair$/, () => 'استبعاد زوج مكرر'],
  [/^(NEED-\d+) merged into (NEED-\d+)$/, (m) => `دمج ${m[1]} في ${m[2]}`],
  [/^Merge undone$/, () => 'التراجع عن الدمج'],
  [/^Data quality rule set$/, () => 'قواعد جودة البيانات'],
];

/** The Arabic of a known server-composed audit sentence, or null. */
export function auditRecordLabelAr(label: string): string | null {
  const text = label.trim();
  for (const [re, ar] of [...ENTITY_LABEL_PHRASES_AR, ...DQ_LABEL_PHRASES_AR]) {
    const m = text.match(re);
    if (m) return localizeReportPhrases(ar(m));
  }
  // A report's own title ("Data-Quality Report — <study>"): the type name is
  // fixed text, the study title after it is a name kept as entered (GEN-03).
  for (const [en, ar] of REPORT_TYPE_PHRASES_AR) {
    if (text === en || text.startsWith(`${en} — `)) return ar + text.slice(en.length);
    // Part 2 retest (AUD-03): some titles put the type last ("<study> — Evidence Document Report").
    if (text.endsWith(` — ${en}`)) return text.slice(0, text.length - en.length) + ar;
  }
  return null;
}
