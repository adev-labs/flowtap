// Declarative assertions and extractions over an HTTP response.

import { validateJsonSchema } from './json-schema';
import { Assertion, AssertionOperator, AssertionResult, Extraction } from './scheduler';

export interface CheckTarget {
    status: number;
    durationMs?: number;
    headers: Record<string, string>;
    bodyText: string;
    /** The parsed body, or undefined when it is not JSON. */
    json: unknown;
}

type PathToken = string | number | '*';

function parsePath(path: string): PathToken[] {
    const tokens: PathToken[] = [];
    const source = path.trim().replace(/^\$\.?/, '');
    const pattern = /([^.[\]]+)|\[(\d+|\*|"[^"]*"|'[^']*')\]/g;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(source)) !== null) {
        if (match[1] !== undefined) tokens.push(match[1]);
        else if (match[2] === '*') tokens.push('*');
        else if (/^\d+$/.test(match[2])) tokens.push(Number(match[2]));
        else tokens.push(match[2].slice(1, -1));
    }
    return tokens;
}

/** Reads "data.items[0].id" or "$.items[*].id" (which yields a list) from a JSON value. */
export function getByPath(value: unknown, path: string): unknown {
    let current: unknown[] = [value];
    let wildcard = false;
    for (const token of parsePath(path)) {
        const next: unknown[] = [];
        for (const item of current) {
            if (token === '*') {
                wildcard = true;
                if (Array.isArray(item)) next.push(...item);
                else if (item && typeof item === 'object') next.push(...Object.values(item));
            } else if (Array.isArray(item) && typeof token === 'number') {
                if (token < item.length) next.push(item[token]);
            } else if (item && typeof item === 'object' && Object.prototype.hasOwnProperty.call(item, token)) {
                next.push((item as Record<string, unknown>)[String(token)]);
            }
        }
        current = next;
    }
    return wildcard ? current : current[0];
}

function headerValue(headers: Record<string, string>, name: string): string | undefined {
    const wanted = name.trim().toLowerCase();
    const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === wanted);
    return entry ? String(entry[1]) : undefined;
}

function describeType(value: unknown): string {
    if (value === null) return 'null';
    if (Array.isArray(value)) return 'array';
    return typeof value;
}

function display(value: unknown): string {
    if (value === undefined) return 'undefined';
    const text = typeof value === 'string' ? `"${value}"` : JSON.stringify(value);
    return text.length > 120 ? `${text.slice(0, 120)}…` : text;
}

/** Parses the expected text as JSON when possible, so "5" compares as a number and "true" as a boolean. */
function parseExpected(expected: string): unknown {
    try {
        return JSON.parse(expected);
    } catch {
        return expected;
    }
}

function valuesEqual(actual: unknown, expected: string): boolean {
    const parsed = parseExpected(expected);
    if (typeof actual === 'object' && actual !== null) return JSON.stringify(actual) === JSON.stringify(parsed);
    // A string holding JSON text equals that text as written.
    if (typeof actual === 'string' && actual === expected) return true;
    return typeof parsed !== 'object' || parsed === null ? String(actual) === String(parsed) : false;
}

function containsValue(actual: unknown, expected: string): boolean {
    if (Array.isArray(actual)) return actual.some(item => valuesEqual(item, expected));
    if (actual && typeof actual === 'object') return JSON.stringify(actual).includes(expected);
    return String(actual ?? '').includes(expected);
}

export const OPERATOR_LABELS: Record<AssertionOperator, string> = {
    equals: 'equals',
    notEquals: 'does not equal',
    contains: 'contains',
    notContains: 'does not contain',
    greaterThan: 'is greater than',
    lessThan: 'is less than',
    exists: 'exists',
    notExists: 'does not exist',
    matches: 'matches regex',
    isType: 'is of type',
    matchesSchema: 'matches JSON Schema'
};

export const VALUELESS_OPERATORS: AssertionOperator[] = ['exists', 'notExists'];

function compareOperator(operator: AssertionOperator, actual: unknown, expected: string): boolean {
    switch (operator) {
        case 'equals': return valuesEqual(actual, expected);
        case 'notEquals': return !valuesEqual(actual, expected);
        case 'contains': return containsValue(actual, expected);
        case 'notContains': return !containsValue(actual, expected);
        case 'greaterThan': return Number(actual) > Number(expected);
        case 'lessThan': return Number(actual) < Number(expected);
        case 'exists': return actual !== undefined && actual !== null;
        case 'notExists': return actual === undefined || actual === null;
        case 'matches': return new RegExp(expected).test(typeof actual === 'string' ? actual : JSON.stringify(actual));
        case 'isType': return describeType(actual) === expected.trim().toLowerCase();
        case 'matchesSchema': return schemaProblems(actual, expected).length === 0;
    }
}

function readSource(source: Assertion['source'] | Extraction['source'], property: string, target: CheckTarget): unknown {
    switch (source) {
        case 'status': return target.status;
        case 'duration': return target.durationMs;
        case 'header': return headerValue(target.headers, property);
        case 'body': return target.bodyText;
        case 'jsonPath': return getByPath(target.json, property);
    }
}

/** Why a value does not match the JSON Schema in expected; throws when expected is not one. */
function schemaProblems(actual: unknown, expected: string): string[] {
    let schema: unknown;
    try {
        schema = JSON.parse(expected);
    } catch {
        throw new Error('The expected schema is not valid JSON');
    }
    return validateJsonSchema(actual, schema);
}

/** "schema" or the schema's title, so check names stay short. */
function schemaTitle(expected: string): string {
    try {
        const title = (JSON.parse(expected) as { title?: unknown })?.title;
        return typeof title === 'string' && title ? `schema ${title}` : 'schema';
    } catch {
        return 'schema';
    }
}

function describeAssertion(assertion: Assertion): string {
    const subject = {
        status: 'Status',
        duration: 'Response time (ms)',
        header: `Header ${assertion.property}`,
        body: 'Body',
        jsonPath: assertion.property || '$'
    }[assertion.source];
    const operator = OPERATOR_LABELS[assertion.operator];
    if (assertion.operator === 'matchesSchema') return `${subject} matches ${schemaTitle(assertion.expected)}`;
    return VALUELESS_OPERATORS.includes(assertion.operator) ? `${subject} ${operator}` : `${subject} ${operator} ${assertion.expected}`;
}

export function runAssertion(assertion: Assertion, target: CheckTarget): AssertionResult {
    const name = describeAssertion(assertion);
    if (assertion.source === 'jsonPath' && target.json === undefined) {
        return { name, passed: false, message: 'The body is not JSON' };
    }
    if (assertion.operator === 'matchesSchema' && assertion.source !== 'jsonPath') {
        if (assertion.source !== 'body') return { name, passed: false, message: 'Only the body or a JSON path can match a schema' };
        if (target.json === undefined) return { name, passed: false, message: 'The body is not JSON' };
    }
    const actual = assertion.operator === 'matchesSchema' && assertion.source === 'body' ? target.json : readSource(assertion.source, assertion.property, target);
    try {
        if (assertion.operator === 'matchesSchema') {
            const problems = schemaProblems(actual, assertion.expected);
            return problems.length ? { name, passed: false, message: problems.join('; ') } : { name, passed: true };
        }
        const passed = compareOperator(assertion.operator, actual, assertion.expected);
        return passed ? { name, passed } : { name, passed, message: `Actual: ${display(actual)}` };
    } catch (err) {
        return { name, passed: false, message: err instanceof Error ? err.message : String(err) };
    }
}

export function runAssertions(assertions: Assertion[], target: CheckTarget): AssertionResult[] {
    return assertions.filter(a => a.enabled).map(a => runAssertion(a, target));
}

export function extractValue(extraction: Extraction, target: CheckTarget): unknown {
    return readSource(extraction.source, extraction.property, target);
}

export function parseJsonBody(text: string): unknown {
    if (!text.trim()) return undefined;
    try {
        return JSON.parse(text);
    } catch {
        return undefined;
    }
}
