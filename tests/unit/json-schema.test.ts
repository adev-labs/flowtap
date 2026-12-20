import { validateJsonSchema } from '../../src/shared/json-schema';

describe('JSON Schema validation', () => {
    test('types, nullable and enums', () => {
        expect(validateJsonSchema(1, { type: 'integer' })).toEqual([]);
        expect(validateJsonSchema(1.5, { type: 'integer' })).toEqual(['$: expected integer, got number']);
        expect(validateJsonSchema(1, { type: 'number' })).toEqual([]);
        expect(validateJsonSchema(null, { type: 'string', nullable: true })).toEqual([]);
        expect(validateJsonSchema(null, { type: ['string', 'null'] })).toEqual([]);
        expect(validateJsonSchema(null, { type: 'string' })).toEqual(['$: expected string, got null']);
        expect(validateJsonSchema('c', { enum: ['a', 'b'] })).toEqual(['$: "c" is not one of ["a","b"]']);
        expect(validateJsonSchema({ a: [1] }, { const: { a: [1] } })).toEqual([]);
    });

    test('objects: required, additional and pattern properties, write-only fields', () => {
        const schema = {
            type: 'object',
            required: ['id', 'password'],
            properties: { id: { type: 'integer' }, password: { type: 'string', writeOnly: true }, 'first name': { type: 'string' } },
            patternProperties: { '^x-': { type: 'string' } },
            additionalProperties: false
        };
        expect(validateJsonSchema({ id: 1, 'x-trace': 'a' }, schema)).toEqual([]);
        expect(validateJsonSchema({ 'first name': 2, extra: true, 'x-n': 1 }, schema)).toEqual([
            '$: is missing required property "id"',
            '$["first name"]: expected string, got integer',
            '$.extra: is not allowed (additionalProperties is false)',
            '$["x-n"]: expected string, got integer'
        ]);
    });

    test('arrays, strings and numbers', () => {
        expect(validateJsonSchema([1, 'a'], { type: 'array', items: { type: 'integer' }, maxItems: 1 })).toEqual(['$: has 2 items, more than 1', '$[1]: expected integer, got string']);
        expect(validateJsonSchema([1, 1], { uniqueItems: true })).toEqual(['$: has duplicate items']);
        expect(validateJsonSchema(['x', 2], { prefixItems: [{ type: 'string' }], items: { type: 'integer' } })).toEqual([]);
        expect(validateJsonSchema('ab', { minLength: 3, pattern: '^a' })).toEqual(['$: shorter than 3 characters']);
        expect(validateJsonSchema('2026-12-19T10:00:00Z', { format: 'date-time' })).toEqual([]);
        expect(validateJsonSchema('yesterday', { format: 'date-time' })).toEqual(['$: "yesterday" is not a valid date-time']);
        expect(validateJsonSchema('anything', { format: 'made-up' })).toEqual([]);
        expect(validateJsonSchema(5, { minimum: 5, exclusiveMinimum: true })).toEqual(['$: 5 is not greater than 5']);
        expect(validateJsonSchema(5, { exclusiveMaximum: 5 })).toEqual(['$: 5 is not less than 5']);
        expect(validateJsonSchema(0.3, { multipleOf: 0.1 })).toEqual([]);
    });

    test('composition and references', () => {
        const schema = {
            $defs: { Cat: { type: 'object', required: ['meows'] }, Dog: { type: 'object', required: ['barks'] } },
            oneOf: [{ $ref: '#/$defs/Cat' }, { $ref: '#/$defs/Dog' }]
        };
        expect(validateJsonSchema({ meows: true }, schema)).toEqual([]);
        expect(validateJsonSchema({}, schema)).toEqual(['$: matches none of the allowed schemas (oneOf)']);
        expect(validateJsonSchema({ meows: 1, barks: 1 }, schema)).toEqual(['$: matches 2 schemas, but oneOf allows exactly one']);
        expect(validateJsonSchema(1, { anyOf: [{ type: 'string' }, { type: 'integer' }] })).toEqual([]);
        expect(validateJsonSchema('a', { not: { type: 'string' } })).toEqual(['$: matches a schema it must not match']);
        expect(validateJsonSchema({ a: 1 }, { allOf: [{ required: ['a'] }, { required: ['b'] }] })).toEqual(['$: is missing required property "b"']);
    });

    test('recursive schemas follow the data, and bad schemas say why', () => {
        const tree = { $defs: { Node: { type: 'object', properties: { children: { type: 'array', items: { $ref: '#/$defs/Node' } }, v: { type: 'integer' } } } }, $ref: '#/$defs/Node' };
        expect(validateJsonSchema({ v: 1, children: [{ v: 2, children: [{ v: 'x' }] }] }, tree)).toEqual(['$.children[0].children[0].v: expected integer, got string']);
        expect(() => validateJsonSchema(1, { $ref: '#/$defs/Missing' })).toThrow('has no "#/$defs/Missing"');
        expect(() => validateJsonSchema(1, { $ref: 'https://x.test/s.json' })).toThrow('Only local references');
        expect(() => validateJsonSchema(1, { $ref: '#' })).toThrow('nests too deeply');
        expect(() => validateJsonSchema(1, [])).toThrow('A JSON Schema is an object');
    });

    test('reports at most five problems', () => {
        expect(validateJsonSchema(Array(20).fill('x'), { items: { type: 'integer' } })).toHaveLength(5);
    });

    test('treats keys named like built-in object properties as ordinary keys', () => {
        expect(validateJsonSchema({}, { required: ['constructor'] })).toEqual(['$: is missing required property "constructor"']);
        expect(validateJsonSchema({ toString: 1 }, { properties: {}, additionalProperties: false })).toEqual(['$.toString: is not allowed (additionalProperties is false)']);
    });
});
