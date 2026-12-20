// Builds the renderer pages and preload scripts into out/.
const esbuild = require('esbuild');
const fs = require('fs');
const path = require('path');

const isDev = process.argv.includes('--dev');
const SRC = 'src/renderer';
const OUT = 'out/renderer';
const STATIC_EXTENSIONS = new Set(['.html', '.css', '.js']);

for (const dir of [OUT, 'out/preload']) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
}

function copyStatic(fromDir, toDir) {
    fs.mkdirSync(toDir, { recursive: true });
    for (const entry of fs.readdirSync(fromDir, { withFileTypes: true })) {
        if (entry.isFile() && STATIC_EXTENSIONS.has(path.extname(entry.name))) {
            fs.copyFileSync(path.join(fromDir, entry.name), path.join(toDir, entry.name));
        }
    }
}
copyStatic(SRC, OUT);
copyStatic(path.join(SRC, 'pages'), path.join(OUT, 'pages'));

const common = { bundle: true, sourcemap: isDev, minify: !isDev };

Promise.all([
    esbuild.build({
        ...common,
        entryPoints: {
            renderer: `${SRC}/renderer.ts`,
            'menu-renderer': `${SRC}/menu-renderer.ts`,
            'site-menu-renderer': `${SRC}/site-menu-renderer.ts`,
            scheduler: `${SRC}/scheduler/main.ts`,
            profiles: `${SRC}/pages/profiles.ts`,
            settings: `${SRC}/pages/settings.ts`,
            capture: `${SRC}/pages/capture.ts`,
            traffic: `${SRC}/pages/traffic.ts`
        },
        outdir: OUT,
        platform: 'browser',
        target: ['chrome140']
    }),
    ...['preload', 'view-preload'].map(name => esbuild.build({
        ...common,
        entryPoints: [`src/preload/${name}.ts`],
        outfile: `out/preload/${name}.js`,
        platform: 'node',
        target: ['node22'],
        external: ['electron']
    }))
]).then(() => {
    console.log('Renderer and preload build complete');
}).catch(err => {
    console.error(err);
    process.exit(1);
});
