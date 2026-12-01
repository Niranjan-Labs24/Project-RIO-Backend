import { describe, expect, it } from 'vitest';
import {
  localizeEnumWords,
  numericTokens,
  rejectTranslation,
  residualEnglishWords,
} from './translation-quality';

describe('numericTokens', () => {
  it('reads Arabic-Indic digits and the Arabic decimal separator as the same figures', () => {
    expect(numericTokens('٣٣٫٧٢ و ١٢')).toEqual(numericTokens('33.72 and 12'));
  });

  it('ignores thousands separators', () => {
    expect(numericTokens('1,200 responses')).toEqual(['1200']);
  });
});

describe('residualEnglishWords', () => {
  it('keeps acronyms and codes, flags ordinary words', () => {
    expect(residualEnglishWords('مؤشر KPI و SLA في RPT01 و HLT-01')).toEqual([]);
    expect(residualEnglishWords('الحاجة إلى water')).toEqual(['water']);
  });

  it('ignores words too short to be untranslated prose', () => {
    expect(residualEnglishWords('نسبة of the')).toEqual([]);
  });

  it('flags band and status enum values even though they are all caps', () => {
    expect(residualEnglishWords('أقل من 10 المطلوبة لثقة STANDARD')).toEqual(['STANDARD']);
    expect(residualEnglishWords('الشدة (HIGH)')).toEqual(['HIGH']);
  });
});

describe('localizeEnumWords', () => {
  it('swaps enum values for their Arabic label in an Arabic answer', () => {
    expect(localizeEnumWords('أقل من 10 المطلوبة لثقة STANDARD.', 'ar')).toBe(
      'أقل من 10 المطلوبة لثقة قياسي.',
    );
    expect(localizeEnumWords('الشدة 63.8 (HIGH)', 'ar')).toBe('الشدة 63.8 (عالٍ)');
  });

  it('leaves English answers and codes alone', () => {
    expect(localizeEnumWords('Severity is HIGH', 'en')).toBe('Severity is HIGH');
    expect(localizeEnumWords('مؤشر KPI في HLT-01', 'ar')).toBe('مؤشر KPI في HLT-01');
  });

  it('uses the client term for Research Officer, not the military one', () => {
    expect(localizeEnumWords('ضابط أبحاث اختبار', 'ar')).toBe('مسؤول أبحاث اختبار');
    expect(localizeEnumWords('مرحبًا، ضابط بحث', 'ar')).toBe('مرحبًا، مسؤول أبحاث');
    expect(localizeEnumWords('موظف أبحاث', 'ar')).toBe('مسؤول أبحاث');
  });
});

describe('rejectTranslation', () => {
  it('accepts a clean Arabic translation that keeps every figure', () => {
    expect(rejectTranslation('Severity is 63.8 (HIGH)', 'الشدة 63.8 (عالٍ)', 'ar')).toBeNull();
  });

  it('rejects an Arabic answer that kept an enum value in English', () => {
    expect(rejectTranslation('Severity is 63.8 (HIGH)', 'الشدة 63.8 (HIGH)', 'ar')).toBe(
      'ENGLISH_REMAINS',
    );
  });

  it('lets a number written as a word become digits, or stay a word', () => {
    expect(
      rejectTranslation('Sixty-five percent of 32 households', '65% من 32 أسرة', 'ar'),
    ).toBeNull();
    expect(
      rejectTranslation(
        'Of 48 households, 31 said at least one member missed care in the last six months',
        'من بين 48 أسرة، قالت 31 إن عضوًا واحدًا على الأقل فاته موعد خلال الأشهر الستة الماضية',
        'ar',
      ),
    ).toBeNull();
  });

  it('rejects a changed, dropped or added figure', () => {
    expect(rejectTranslation('Score 63.8', 'الدرجة 64', 'ar')).toBe('NUMBERS_CHANGED');
    expect(rejectTranslation('Score 63.8 of 100', 'الدرجة 63.8', 'ar')).toBe('NUMBERS_CHANGED');
  });

  it('rejects an Arabic answer with English prose left in it', () => {
    expect(rejectTranslation('Water access is limited', 'الوصول إلى water محدود', 'ar')).toBe(
      'ENGLISH_REMAINS',
    );
  });

  it('rejects an English answer with Arabic left in it', () => {
    expect(rejectTranslation('المياه محدودة', 'Water is محدودة', 'en')).toBe('ARABIC_REMAINS');
  });

  it('rejects an empty answer to a non-empty source', () => {
    expect(rejectTranslation('Water', '   ', 'ar')).toBe('EMPTY');
  });
});

// UAT GEN-15 (30 Nov retest) — approved terms «المجال» / «المجال الفرعي».
describe('localizeEnumWords: domain terms', () => {
  const source =
    'All of which fall under the sub-domain of Primary Healthcare Access. The statement clearly aligns with the Health domain.';

  it('writes «المجال» / «المجال الفرعي» where the translation said «النطاق»', () => {
    const translated =
      'والتي تندرج جميعها تحت النطاق الفرعي للوصول إلى الرعاية الصحية الأولية. ويتوافق البيان مع نطاق الصحة.';
    expect(localizeEnumWords(translated, 'ar', source)).toBe(
      'والتي تندرج جميعها تحت المجال الفرعي للوصول إلى الرعاية الصحية الأولية. ويتوافق البيان مع مجال الصحة.',
    );
  });

  it('keeps attached prefixes and plural forms', () => {
    expect(localizeEnumWords('بالنطاق وللنطاق والنطاقات ونطاقين', 'ar', 'domains')).toBe(
      'بالمجال وللمجال والمجالات ومجالين',
    );
  });

  it('leaves «نطاق» alone when the source is not about a domain', () => {
    const scope = 'يقع هذا خارج نطاق الدراسة.';
    expect(localizeEnumWords(scope, 'ar', 'This is outside the scope of the study.')).toBe(scope);
    expect(localizeEnumWords(scope, 'ar')).toBe(scope);
  });

  it('does not touch words that merely contain the letters', () => {
    expect(localizeEnumWords('المنطاقة', 'ar', 'domain')).toBe('المنطاقة');
  });
});
