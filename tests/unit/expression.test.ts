import { evaluate, interpolate } from '../../src/shared/expression';

const scope = {
    token: 'abc',
    count: 3,
    steps: { Login: { status: 200, body: { user: { id: 7, roles: ['admin', 'qa'] }, items: [{ id: 1 }, { id: 2 }] } } },
    row: { email: 'a@example.com', age: '30' }
};

describe('expressions', () => {
    test.each([
        ['steps.Login.status == 200', true],
        ['steps.Login.body.user.roles[1]', 'qa'],
        ['steps.Login.body.items.length', 2],
        ['count * 2 + 1', 7],
        ['10 - 4 - 3', 3],
        ['!(count > 5) && token === "abc"', true],
        ['row.age > 25', true],
        ['row.age == 30', true],
        ['missing ?? "fallback"', 'fallback'],
        ['count > 2 ? "many" : "few"', 'many'],
        ['steps.Login.body.user.roles.includes("admin")', true],
        ['row.email.split("@")[1]', 'example.com'],
        ['$length(steps.Login.body.items)', 2],
        ['[1, 2, 3][2]', 3]
    ])('%s', (source, expected) => {
        expect(evaluate(source, scope).value).toEqual(expected);
    });

    test('reports unresolved names', () => {
        expect(evaluate('missing.value', scope).unresolved).toEqual(['missing']);
    });

    test('blocks prototype access and arbitrary calls', () => {
        expect(() => evaluate('token.constructor', scope)).toThrow(/not allowed/);
        expect(() => evaluate('steps.__proto__', scope)).toThrow(/not allowed/);
        expect(() => evaluate('token.toString.call()', scope)).toThrow();
        expect(() => evaluate('alert(1)', scope)).toThrow(/Unknown function/);
    });

    test('reports syntax errors', () => {
        expect(() => evaluate('count +', scope)).toThrow(/Unexpected end/);
        expect(() => evaluate('"open', scope)).toThrow(/Unterminated/);
    });

    test('helpers produce values', () => {
        expect(evaluate('$uuid()', {}).value).toMatch(/^[0-9a-f-]{36}$/);
        expect(evaluate('$base64Decode($base64("héllo"))', {}).value).toBe('héllo');
        const n = evaluate('$randomInt(5, 6)', {}).value as number;
        expect(n === 5 || n === 6).toBe(true);
    });

    test('interpolates templates', () => {
        const result = interpolate('{"id": {{steps.Login.body.user.id}}, "user": {{steps.Login.body.user}}, "x": "{{nothing}}"}', scope);
        expect(JSON.parse(result.text)).toEqual({ id: 7, user: scope.steps.Login.body.user, x: '' });
        expect(result.unresolved).toEqual(['nothing']);
    });

    test('collects template errors instead of throwing', () => {
        const result = interpolate('a {{ 1 + }} b', scope);
        expect(result.text).toBe('a  b');
        expect(result.errors).toHaveLength(1);
    });

    test('offers only its own helpers, not properties every object has', () => {
        expect(() => evaluate('toString()', {})).toThrow('Unknown function "toString"');
        expect(evaluate('constructor', {}).unresolved).toEqual(['constructor']);
    });
});
