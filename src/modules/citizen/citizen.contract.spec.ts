import { describe, expect, it } from 'vitest';
import { RecordOutsideBody, SubmitResponseBody } from './citizen.contract';

// UAT RSP-05 — the age range is mandatory and has no "Prefer not to say".
const ageValues = (schema: { properties: { ageBracket: { anyOf: { const: string }[] } } }) =>
  schema.properties.ageBracket.anyOf.map((o) => o.const);

describe('citizen contract: age bracket (UAT RSP-05)', () => {
  it.each([
    ['SubmitResponseBody', SubmitResponseBody],
    ['RecordOutsideBody', RecordOutsideBody],
  ])('%s requires an age range and offers no opt-out', (_name, schema) => {
    const s = schema as unknown as Parameters<typeof ageValues>[0] & { required: string[] };
    expect(s.required).toContain('ageBracket');
    expect(ageValues(s)).toEqual(['age_15_24', 'age_25_34', 'age_35_44', 'age_45_54', 'age_55_64', 'age_65_plus']);
  });
});
