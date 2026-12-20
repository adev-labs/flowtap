import { DataSet } from './scheduler';

/** Parses CSV with a header row (RFC 4180 quoting) into one object per row. */
export function parseCsv(text: string): Record<string, string>[] {
    const rows: string[][] = [];
    let row: string[] = [];
    let field = '';
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quoted) {
            if (ch === '"' && text[i + 1] === '"') {
                field += '"';
                i++;
            } else if (ch === '"') {
                quoted = false;
            } else {
                field += ch;
            }
        } else if (ch === '"' && field === '') {
            quoted = true;
        } else if (ch === ',') {
            row.push(field);
            field = '';
        } else if (ch === '\n' || ch === '\r') {
            if (ch === '\r' && text[i + 1] === '\n') i++;
            row.push(field);
            rows.push(row);
            row = [];
            field = '';
        } else {
            field += ch;
        }
    }
    if (field !== '' || row.length > 0) {
        row.push(field);
        rows.push(row);
    }

    const [header, ...body] = rows.filter(r => r.some(cell => cell.trim() !== ''));
    if (!header) return [];
    const keys = header.map(key => key.trim());
    return body.map(cells => Object.fromEntries(keys.map((key, i) => [key, cells[i] ?? ''])));
}

/** Returns the rows of a data set; throws with a readable message when it cannot be parsed. */
export function parseDataSet(dataSet: DataSet): Record<string, unknown>[] {
    if (dataSet.format === 'csv') return parseCsv(dataSet.content);
    let parsed: unknown;
    try {
        parsed = JSON.parse(dataSet.content);
    } catch (err) {
        throw new Error(`The data set is not valid JSON: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
    if (!Array.isArray(parsed) || !parsed.every(item => item && typeof item === 'object' && !Array.isArray(item))) {
        throw new Error('A JSON data set must be an array of objects');
    }
    return parsed as Record<string, unknown>[];
}
