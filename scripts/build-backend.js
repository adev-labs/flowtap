// Freezes mitmweb from proxy/.venv into a standalone bundle (proxy/dist/mitmweb)
// that electron-builder ships with the app.
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const proxyDir = path.resolve(__dirname, '..', 'proxy');
const isWin = process.platform === 'win32';
const pyinstaller = path.join(proxyDir, '.venv', isWin ? 'Scripts' : 'bin', isWin ? 'pyinstaller.exe' : 'pyinstaller');

if (!fs.existsSync(pyinstaller)) {
    console.error('PyInstaller not found. Set up the proxy environment first: npm run setup:proxy');
    process.exit(1);
}

execFileSync(pyinstaller, ['--noconfirm', '--clean', '--distpath', 'dist', '--workpath', 'build', 'mitmweb.spec'], {
    cwd: proxyDir,
    stdio: 'inherit'
});
const python = path.join(proxyDir, '.venv', isWin ? 'Scripts' : 'bin', isWin ? 'python.exe' : 'python');
execFileSync(python, ['collect_licenses.py', path.join('dist', 'mitmweb', 'THIRD_PARTY_LICENSES.txt')], { cwd: proxyDir, stdio: 'inherit' });
console.log('mitmweb bundle written to proxy/dist/mitmweb/');
execFileSync(process.execPath, [path.join(__dirname, 'check-backend.js')], { stdio: 'inherit' });
