import { describe, expect, it } from 'vitest';
import { auditRecordLabelAr } from './audit-record-labels';

// UAT AUD-03 — every fixed English sentence the server writes as an audit
// record reads in Arabic in the export; names inside it stay as typed (GEN-03).
describe('auditRecordLabelAr', () => {
  it.each([
    ['Survey response submitted for need "Water in A"', 'تم تقديم استجابة استبيان للاحتياج «Water in A»'],
    ['Survey response recorded as outside the study geography', 'تسجيل استجابة استبيان خارج النطاق الجغرافي للدراسة'],
    ['Sharing request for study "S1" (requested from Org B)', 'طلب مشاركة للدراسة «S1» (مطلوب من Org B)'],
    ['Sharing request for study "S1" (requested by Org A)', 'طلب مشاركة للدراسة «S1» (مقدَّم من Org A)'],
    ['Sharing request for study "S1" approved (requested by Org A)', 'طلب مشاركة للدراسة «S1» — معتمد (مقدَّم من Org A)'],
    ['Sharing request for study "S1" rejected (owned by Org B)', 'طلب مشاركة للدراسة «S1» — مرفوض (المالك: Org B)'],
    ['Sharing request for study "S1" paused (owned by Org B)', 'طلب مشاركة للدراسة «S1» — paused (المالك: Org B)'],
    ['Sharing access for study "S1" withdrawn (owned by Org B)', 'سُحب الوصول المشترك للدراسة «S1» (المالك: Org B)'],
    ['Sharing access for study "S1" withdrawn (requested by Org A)', 'سُحب الوصول المشترك للدراسة «S1» (مقدَّم الطلب: Org A)'],
    ['Report sharing request for "R1" (requested from Org B)', 'طلب مشاركة للتقرير «R1» (مطلوب من Org B)'],
    ['Report sharing request for "R1" (requested by Org A)', 'طلب مشاركة للتقرير «R1» (مقدَّم من Org A)'],
    ['Report sharing request for "R1" Withdrawn (requested by Org A)', 'طلب مشاركة للتقرير «R1» — مسحوب (مقدَّم من Org A)'],
    ['Report sharing request for "R1" expired (owned by Org B)', 'طلب مشاركة للتقرير «R1» — منتهي الصلاحية (المالك: Org B)'],
    ['Report sharing access for "R1" withdrawn (owned by Org B)', 'سُحب الوصول المشترك للتقرير «R1» (المالك: Org B)'],
    ['Report sharing access for "R1" withdrawn (requested by Org A)', 'سُحب الوصول المشترك للتقرير «R1» (مقدَّم الطلب: Org A)'],
    ['Bulk-imported 12 need(s) into "Study 7"', 'استيراد 12 احتياج إلى «Study 7»'],
    ['Manually created Need X', 'إنشاء يدوي: Need X'],
    ['AI recommended questions for Survey 3', 'أسئلة موصى بها من الذكاء الاصطناعي لـ Survey 3'],
    ['Survey questions updated manually', 'تحديث أسئلة الاستبيان يدويًا'],
    ['New survey version created from v2', 'إنشاء إصدار جديد من الاستبيان v2'],
    ['Methodology Version set to "v5.0"', 'تعيين إصدار المنهجية إلى «v5.0»'],
    ['Manual database backup', 'نسخة احتياطية يدوية (قاعدة البيانات)'],
    ['Manual attachments backup', 'نسخة احتياطية يدوية (المرفقات)'],
    ['Decision status change', 'تغيير حالة القرار'],
    ['Combined Summary for Need 4', 'الملخص الموحّد لـ Need 4'],
    ['Confirmed Combined Summary cs-1', 'تأكيد الملخص الموحّد cs-1'],
    ['Confirmed Summary for Document d-1', 'تأكيد ملخص المستند d-1'],
    ['NCNP Compiled Report exported (pdf)', 'تصدير التقرير المجمّع للمركز الوطني (pdf)'],
    ['Confirmed duplicate pair', 'تأكيد زوج مكرر'],
    ['Dismissed duplicate pair', 'استبعاد زوج مكرر'],
    ['Bulk-accepted 3 PHONE_FORMAT correction(s)', 'قبول 3 تصحيح (PHONE_FORMAT) دفعة واحدة'],
    ['NEED-000018 merged into NEED-000003', 'دمج NEED-000018 في NEED-000003'],
    ['Survey submitted for approval', 'تقديم الاستبيان للاعتماد'],
    ['Survey approved — ready for the Researcher to publish', 'اعتماد الاستبيان — جاهز لنشره من قبل الباحث'],
    ['Survey published', 'نشر الاستبيان'],
    ['Survey rejected', 'رفض الاستبيان'],
    ['Sample Description updated', 'تحديث وصف العينة'],
    ['Manual classification for need "Roads"', 'تصنيف يدوي للاحتياج «Roads»'],
    ['All Platform Studies', 'جميع دراسات المنصة'],
    ['All Platform Surveys', 'جميع استبيانات المنصة'],
    ['All Platform Reports', 'جميع تقارير المنصة'],
    ['Organization Reports', 'تقارير الكيان'],
    ['Backup retention sweep', 'تنظيف النسخ الاحتياطية المنتهية'],
    ['NCNP Compiled Report approved', 'اعتماد التقرير المجمّع للمركز الوطني'],
    ['NCNP Compiled Report generated for review', 'إنشاء التقرير المجمّع للمركز الوطني للمراجعة'],
    ['NCNP Compiled Report published', 'نشر التقرير المجمّع للمركز الوطني'],
    ['NCNP Compiled Report rejected', 'رفض التقرير المجمّع للمركز الوطني'],
    ['Accepted use policy v2 at registration', 'الموافقة على شروط الاستخدام v2 عند التسجيل'],
    ['Accepted data-sharing consent v3', 'الموافقة على سياسة مشاركة البيانات v3'],
    ['Terms of Use v4 published', 'شروط الاستخدام v4 — نُشرت'],
    ['Data Sharing Policy v2 approved', 'سياسة مشاركة البيانات v2 — اعتُمدت'],
    ['Citizen Consent v1 rejected', 'موافقة المواطن v1 — رُفضت'],
    ['Terms of Use v5 drafted', 'شروط الاستخدام v5 — أُنشئت كمسودة'],
    ['Terms of Use v5 edited', 'شروط الاستخدام v5 — عُدّلت'],
    ['Citizen Consent v2 submitted for approval', 'موافقة المواطن v2 — قُدّمت للاعتماد'],
  ])('%s', (en, ar) => {
    expect(auditRecordLabelAr(en)).toBe(ar);
  });

  it('reads Data Quality entries with the rule and field in Arabic', () => {
    expect(auditRecordLabelAr('PHONE_FORMAT applied to mobile')).toBe(
      'تطبيق تصحيح «رقم الجوال ليس بالصيغة الدولية» على الجوال',
    );
    expect(auditRecordLabelAr('VILLAGE_UNMATCHED on village[2]')).toBe(
      '«اسم القرية غير موجود في المرجع الجغرافي» — القرية 3',
    );
    expect(auditRecordLabelAr('MISSING_REQUIRED on answers[4]')).toBe('«حقل مطلوب فارغ» — إجابة');
    expect(auditRecordLabelAr('NEW_RULE on extraField')).toBe('«NEW_RULE» — extraField');
    expect(auditRecordLabelAr('Merge undone')).toBe('التراجع عن الدمج');
    expect(auditRecordLabelAr('Data quality rule set')).toBe('قواعد جودة البيانات');
  });

  it('puts the report type in Arabic and keeps the name in a report title', () => {
    expect(auditRecordLabelAr('Village Report')).toBe('تقرير القرية');
    expect(auditRecordLabelAr('Data-Quality Report — Study 9')).toBe('تقرير جودة البيانات — Study 9');
    expect(auditRecordLabelAr('Study 9 — Evidence Document Report')).toBe('Study 9 — تقرير مستندات الأدلة');
    expect(auditRecordLabelAr('Combined Summary for Executive Summary')).toBe('الملخص الموحّد لـ الملخص التنفيذي');
  });

  it('returns null for a typed label that matches no rule', () => {
    expect(auditRecordLabelAr('  Clean water in Al-Kharj  ')).toBeNull();
  });
});
