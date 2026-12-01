import { describe, expect, it, vi } from 'vitest';
import { questionChangeKind, questionChangeKinds } from './question-change-kind';

// UAT NEW-01 (30 Nov retest) — the reviewer is told what each request is.
describe('questionChangeKind', () => {
  it('reads the request off the difference with the version it replaces', () => {
    expect(questionChangeKind({ previousVersionId: null, isActive: true }, undefined)).toBe('created');
    expect(questionChangeKind({ previousVersionId: 'p', isActive: false }, true)).toBe('deactivated');
    expect(questionChangeKind({ previousVersionId: 'p', isActive: true }, false)).toBe('reactivated');
    expect(questionChangeKind({ previousVersionId: 'p', isActive: true }, true)).toBe('edited');
    // An edit of a question that stays inactive is still an edit.
    expect(questionChangeKind({ previousVersionId: 'p', isActive: false }, false)).toBe('edited');
  });

  it('falls back to the pending row when the previous version is missing', () => {
    expect(questionChangeKind({ previousVersionId: 'p', isActive: false }, undefined)).toBe('deactivated');
    expect(questionChangeKind({ previousVersionId: 'p', isActive: true }, undefined)).toBe('edited');
  });
});

describe('questionChangeKinds', () => {
  it('loads every previous version in one query', async () => {
    const findMany = vi.fn().mockResolvedValue([
      { id: 'p1', isActive: true },
      { id: 'p2', isActive: false },
    ]);
    const kinds = await questionChangeKinds({ question: { findMany } } as never, [
      { id: 'a', previousVersionId: 'p1', isActive: false },
      { id: 'b', previousVersionId: 'p2', isActive: true },
      { id: 'c', previousVersionId: null, isActive: true },
    ]);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect([...kinds.entries()]).toEqual([
      ['a', 'deactivated'],
      ['b', 'reactivated'],
      ['c', 'created'],
    ]);
  });
});
