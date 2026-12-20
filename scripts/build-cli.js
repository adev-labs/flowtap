// Bundles the Node command-line runner into one file: out/cli/flowtap-cli.js.
// It needs Node 22.12 or later and nothing else, so a CI job can run it without installing Flowtap.
// The licenses of the bundled packages are appended to the file, so it can be shared alone.
const esbuild = require('esbuild');
const fs = require('fs');
const path = require('path');

const OUT = 'out/cli/flowtap-cli.js';

/** The packages under node_modules that ended up in the bundle. */
function bundledPackages(metafile) {
    const roots = new Set();
    for (const input of Object.keys(metafile.inputs)) {
        const match = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(input);
        if (match) roots.add(input.slice(0, match.index + match[0].length - 1).replace(/^\//, ''));
    }
    return [...roots].sort();
}

function licenseNotice(dir) {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf-8'));
    const file = fs.readdirSync(dir).find(name => /^(licen[sc]e|copying)(\.|$)/i.test(name));
    const text = file ? fs.readFileSync(path.join(dir, file), 'utf-8').trim() : `Licensed under ${manifest.license}.`;
    return `${manifest.name} ${manifest.version} (${manifest.license})\n\n${text}`;
}

esbuild.build({
    entryPoints: ['src/cli/flowtap-cli.ts'],
    outfile: OUT,
    bundle: true,
    minify: true,
    legalComments: 'none',
    metafile: true,
    platform: 'node',
    target: ['node22'],
    banner: { js: '#!/usr/bin/env node' },
    // Optional native speed-ups of ws; it works without them.
    external: ['bufferutil', 'utf-8-validate']
}).then(result => {
    const notices = bundledPackages(result.metafile).map(licenseNotice).join('\n\n----------------------------------------\n\n');
    const header = 'flowtap-cli bundles the following packages. Their licenses apply to those parts.';
    fs.appendFileSync(OUT, `\n/*\n${header}\n\n${notices.replace(/\*\//g, '* /')}\n*/\n`);
    fs.chmodSync(OUT, 0o755);
    console.log(`Command-line runner built: ${OUT}`);
}).catch(err => {
    console.error(err);
    process.exit(1);
});
