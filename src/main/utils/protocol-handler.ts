import { app, protocol } from 'electron';
import * as path from 'path';
import * as fs from 'fs';

/** Internal pages, served as flowtap://<page>/. */
const INTERNAL_PAGES = new Set(['settings', 'scheduler', 'profiles', 'capture', 'traffic']);

const MIME_TYPES: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json',
    '.map': 'application/json',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.woff2': 'font/woff2'
};

function rendererRoot(): string {
    return path.join(app.getAppPath(), 'out', 'renderer');
}

/**
 * Maps flowtap://<page>/ to pages/<page>.html and flowtap://<page>/<file> to a
 * file of the renderer build. Nothing outside the build directory is served.
 */
function resolveFile(requestUrl: string): string | null {
    let url: URL;
    try {
        url = new URL(requestUrl);
    } catch {
        return null;
    }
    if (!INTERNAL_PAGES.has(url.hostname)) return null;

    const root = rendererRoot();
    const pathname = decodeURIComponent(url.pathname);
    const file = pathname === '/' || pathname === ''
        ? path.join(root, 'pages', `${url.hostname}.html`)
        : path.resolve(root, `.${pathname}`);

    const relative = path.relative(root, file);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
    return file;
}

async function handle(request: Request): Promise<Response> {
    const file = resolveFile(request.url);
    if (!file) return new Response('Not found', { status: 404 });

    try {
        const content = await fs.promises.readFile(file);
        return new Response(content, {
            status: 200,
            headers: {
                'Content-Type': MIME_TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
                // Read from disk each time, so pages never mix files of two app versions.
                'Cache-Control': 'no-store',
                // Internal pages hold privileged APIs; never let websites frame them.
                'Content-Security-Policy': "frame-ancestors 'none'",
                'X-Frame-Options': 'DENY'
            }
        });
    } catch {
        return new Response('Not found', { status: 404 });
    }
}

/** Registers flowtap:// globally, or for one session when given. */
export function registerFlowtapProtocol(ses?: Electron.Session) {
    if (ses) {
        ses.protocol.handle('flowtap', handle);
    } else {
        protocol.handle('flowtap', handle);
    }
}
