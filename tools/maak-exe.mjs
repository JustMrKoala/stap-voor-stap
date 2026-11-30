// Bouwt dist/StapVoorStap.exe: een Node single executable met de hele app erin.
// Gebruik: node tools/maak-exe.mjs   (heeft Node 24 en internet voor npx nodig)
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url)), dist = path.join(root, 'dist');
const run = (cmd, args) => execFileSync(cmd, args, { cwd: root, stdio: 'inherit', shell: cmd === 'npx' && process.platform === 'win32' });
fs.rmSync(dist, { recursive: true, force: true }); fs.mkdirSync(dist);

// 1. Alle modules samenvoegen tot een CommonJS bestand.
run('npx', ['-y', 'esbuild@0.25', 'app/server.mjs', '--bundle', '--platform=node', '--target=node24', '--format=cjs', '--log-level=error', '--outfile=dist/server.cjs']);

// 2. Blob maken met de code en de pagina als asset.
fs.writeFileSync(path.join(dist, 'sea.json'), JSON.stringify({ main: 'dist/server.cjs', output: 'dist/sea.blob', disableExperimentalSEAWarning: true, assets: { 'index.html': 'app/index.html' } }));
run(process.execPath, ['--experimental-sea-config', 'dist/sea.json']);

// 3. Een kopie van node.exe met de blob erin.
const exe = path.join(dist, process.platform === 'win32' ? 'StapVoorStap.exe' : 'StapVoorStap');
fs.copyFileSync(process.execPath, exe);
run('npx', ['-y', 'postject@1.0.0-alpha.6', exe, 'NODE_SEA_BLOB', 'dist/sea.blob', '--sentinel-fuse', 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2', '--overwrite']);
for (const f of ['server.cjs', 'sea.json', 'sea.blob']) fs.rmSync(path.join(dist, f));
console.log('Klaar: ' + exe + ' (' + (fs.statSync(exe).size / 1e6).toFixed(0) + ' MB)');
