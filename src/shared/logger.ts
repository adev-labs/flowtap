export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const SEVERITY: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

/** Receives each formatted log line that passes the level filter. */
export type LogSink = (level: LogLevel, line: string) => void;

function formatArg(arg: unknown): string {
    if (arg instanceof Error) return arg.stack || arg.message;
    if (typeof arg === 'object' && arg !== null) {
        try {
            return JSON.stringify(arg);
        } catch {
            return String(arg);
        }
    }
    return String(arg);
}

/** Logger shared by the main process and the renderers. */
export class Logger {
    static level: LogLevel = 'info';
    private static sinks: LogSink[] = [];
    private static context = typeof window === 'undefined' ? 'main' : 'renderer';

    static addSink(sink: LogSink) {
        this.sinks.push(sink);
    }

    static debug(message: string, ...args: unknown[]) {
        this.write('debug', message, args);
    }

    static info(message: string, ...args: unknown[]) {
        this.write('info', message, args);
    }

    static warn(message: string, ...args: unknown[]) {
        this.write('warn', message, args);
    }

    static error(message: string | Error, ...args: unknown[]) {
        this.write('error', message instanceof Error ? formatArg(message) : message, args);
    }

    private static write(level: LogLevel, message: string, args: unknown[]) {
        if (SEVERITY[level] < SEVERITY[this.level]) return;

        const time = new Date().toLocaleTimeString('en-GB', { hour12: false });
        const extra = args.length > 0 ? ` ${args.map(formatArg).join(' ')}` : '';
        const line = `${time} ${this.context} ${level.toUpperCase()} ${message}${extra}`;

        /* eslint-disable no-console -- the logger is the one place that writes to the console */
        if (level === 'error') console.error(line);
        else if (level === 'warn') console.warn(line);
        else console.log(line);
        /* eslint-enable no-console */

        for (const sink of this.sinks) sink(level, line);
    }
}

/** Extracts a readable message from anything thrown. */
export function errorMessage(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}
