import { getByPath, runAssertion, CheckTarget } from '../../src/shared/checks';
import { newAssertion } from '../../src/shared/scheduler-defaults';

const json = { data: { items: [{ id: 1, tags: ['a'] }, { id: 2, tags: [] }] }, total: 2, name: 'Alice' };
const target: CheckTarget = {
    status: 201,
    durationMs: 80,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    bodyText: JSON.stringify(json),
    json
};

describe('getByPath', () => {
    test('reads nested values and wildcards', () => {
        expect(getByPath(json, '$.data.items[1].id')).toBe(2);
        expect(getByPath(json, 'data.items[*].id')).toEqual([1, 2]);
        expect(getByPath(json, 'data.missing.id')).toBeUndefined();
        expect(getByPath(json, '$')).toBe(json);
    });
});

describe('assertions', () => {
    test.each([
        [{ source: 'status', operator: 'equals', expected: '201' }, true],
        [{ source: 'status', operator: 'lessThan', expected: '300' }, true],
        [{ source: 'duration', operator: 'lessThan', expected: '50' }, false],
        [{ source: 'header', property: 'content-type', operator: 'contains', expected: 'json' }, true],
        [{ source: 'jsonPath', property: 'total', operator: 'equals', expected: '2' }, true],
        [{ source: 'jsonPath', property: 'data.items[*].id', operator: 'contains', expected: '2' }, true],
        [{ source: 'jsonPath', property: 'data.items[0].tags', operator: 'equals', expected: '["a"]' }, true],
        [{ source: 'jsonPath', property: 'name', operator: 'matches', expected: '^Al' }, true],
        [{ source: 'jsonPath', property: 'data.items', operator: 'isType', expected: 'array' }, true],
        [{ source: 'jsonPath', property: 'nope', operator: 'notExists', expected: '' }, true],
        [{ source: 'body', operator: 'notContains', expected: 'error' }, true],
        [{ source: 'body', operator: 'equals', expected: JSON.stringify(json) }, true],
        [{ source: 'jsonPath', property: 'name', operator: 'equals', expected: '"Alice"' }, true],
        [{ source: 'jsonPath', property: 'name', operator: 'equals', expected: '{"name":"Alice"}' }, false]
    ] as const)('%j → %s', (partial, passed) => {
        expect(runAssertion(newAssertion(partial), target).passed).toBe(passed);
    });

    test('explains failures with the actual value', () => {
        const result = runAssertion(newAssertion({ source: 'jsonPath', property: 'name', operator: 'equals', expected: 'Bob' }), target);
        expect(result).toEqual({ name: 'name equals Bob', passed: false, message: 'Actual: "Alice"' });
    });

    test('fails JSON checks on non-JSON bodies', () => {
        const result = runAssertion(newAssertion({ source: 'jsonPath', property: 'a', operator: 'exists' }), { ...target, json: undefined });
        expect(result.message).toBe('The body is not JSON');
    });
});
