// Starts the bundled mitmweb with every Flowtap addon and waits for its proxy port.
// The bundle carries its own Python, so an addon import that works in proxy/.venv can
// still fail there, and a failing addon stops mitmweb at startup.
const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const proxyDir = path.resolve(__dirname, '..', 'proxy');
const isWin = process.platform === 'win32';
const binary = path.join(proxyDir, 'dist', 'mitmweb', isWin ? 'mitmweb.exe' : 'mitmweb');
const addonsDir = path.join(proxyDir, 'addons');
const PROXY_PORT = 18480;
const TIMEOUT_MS = 30_000;

if (!fs.existsSync(binary)) {
    console.error('No mitmweb bundle. Run: npm run build:backend');
    process.exit(1);
}

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'flowtap-backend-check-'));
const addons = fs.readdirSync(addonsDir).filter(name => name.endsWith('.py')).sort();
const args = [
    '--listen-host', '127.0.0.1', '--listen-port', String(PROXY_PORT),
    '--web-host', '127.0.0.1', '--web-port', String(PROXY_PORT + 1),
    '--no-web-open-browser', '--set', 'web_password=check',
    ...addons.flatMap(name => ['-s', path.join(addonsDir, name)]),
    '--set', `flowtap_rules=${path.join(scratch, 'rules.json')}`,
    '--set', `flowtap_events=${path.join(scratch, 'events.jsonl')}`
];

const child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'] });
let output = '';
child.stdout.on('data', data => { output += data; });
child.stderr.on('data', data => { output += data; });

function finish(ok, message) {
    child.kill();
    fs.rmSync(scratch, { recursive: true, force: true });
    if (ok) {
        console.log(`mitmweb bundle starts with ${addons.length} addons`);
        process.exit(0);
    }
    console.error(`${message}\n\n${output}`);
    process.exit(1);
}

child.once('exit', code => finish(false, `The bundled mitmweb exited with code ${code}`));
const deadline = Date.now() + TIMEOUT_MS;
(function probe() {
    if (/error in script/i.test(output)) return finish(false, 'An addon failed to load in the bundle');
    const socket = net.connect(PROXY_PORT, '127.0.0.1');
    socket.once('connect', () => {
        socket.destroy();
        // Scripts load before the proxy listens; a late error still shows in the output.
        setTimeout(() => (/error in script/i.test(output) ? finish(false, 'An addon failed to load in the bundle') : finish(true)), 500);
    });
    socket.once('error', () => {
        socket.destroy();
        if (Date.now() > deadline) finish(false, 'The bundled mitmweb did not start listening');
        else setTimeout(probe, 300);
    });
})();
