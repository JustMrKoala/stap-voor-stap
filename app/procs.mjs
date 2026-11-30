// Processen die op de achtergrond blijven draaien, zoals webservers.
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { KEY_ENVS } from './providers.mjs';

const procs = new Map();
let n = 0, changed = () => {};
export const onChange = fn => { changed = fn; };
export const cleanEnv = root => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !KEY_ENVS.includes(k))), PWD: root, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1', NO_COLOR: '1', BROWSER: 'none' });
export const plain = s => s.replace(/\x1b\[[\d;]*[A-Za-z]/g, '');
export const isServer = c => /\bhttp\.server\b|\bhttp-server\b|\blive-server\b|\bnodemon\b|\bflask\b.*\brun\b|\buvicorn\b|\bgunicorn\b|\bmanage\.py\s+runserver\b|\bstreamlit\s+run\b|\bphp\s+-S\b|\b(npm|pnpm|yarn|bun)\s+(run\s+)?(dev|start|serve|preview)\b|\b(npx|bunx)\s+(-y\s+)?(serve|vite)\b|^\s*(vite|serve)\b|--watch\b/i.test(c);
export const soundsLikeServer = out => /(listening|serving|running on|server (is )?(started|running)|ready in|local:)[\s\S]{0,80}(https?:\/\/|port\s*:?\s*\d|:\d{4})/i.test(out);

const tryPort = (port, host) => new Promise(res => { const s = net.connect({ port, host }); const end = v => { s.destroy(); res(v); }; s.setTimeout(700, () => end(false)); s.on('connect', () => end(true)); s.on('error', () => end(false)); });
export const portOpen = async port => (await Promise.all([tryPort(port, '127.0.0.1'), tryPort(port, '::1')])).some(Boolean);
export function portOf(cmd, out = '') {
  const m = out.replace(/\x1b\[[\d;]*m/g, '').match(/https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d{2,5})/i) || cmd.match(/http\.server\s+(\d{2,5})/) || cmd.match(/(?:--port|-p|-l)[=\s]+(\d{2,5})/) || cmd.match(/(?:localhost|127\.0\.0\.1|0\.0\.0\.0):(\d{2,5})/) || out.match(/\bport\s*:?\s*(\d{2,5})/i);
  return m ? +m[1] : /http\.server/.test(cmd) ? 8000 : /\bflask\b/.test(cmd) ? 5000 : 0;
}
// Alleen bereikbaar vanaf deze pc, en op een vrije poort.
export async function prepare(cmd) {
  if (!/^\s*(python|py|python3)(\.exe)?\s+-m\s+http\.server\b[\w\s.:/-]*$/i.test(cmd)) return cmd;
  let port = portOf(cmd);
  for (let i = 0; i < 30 && await portOpen(port); i++) port++;
  cmd = /http\.server\s+\d+/.test(cmd) ? cmd.replace(/(http\.server\s+)\d+/, `$1${port}`) : cmd.replace(/http\.server/, `http.server ${port}`);
  return /--bind|\s-b\s/.test(cmd) ? cmd : cmd + ' --bind 127.0.0.1';
}
export const list = () => [...procs.values()].map(p => ({ id: p.id, cmd: p.cmd, root: p.root, chat: p.chat, url: p.url, running: p.running, code: p.code, log: p.out.slice(-6000) }));
export const running = root => list().filter(p => p.running && (!root || p.root === root));

export function adopt(child, cmd, root, chat, out = '') {
  const p = { id: 'p' + (++n), cmd, root, chat, child, out, running: true, code: null, url: '' };
  procs.set(p.id, p);
  let timer; const soon = () => { timer ||= setTimeout(() => { timer = null; changed(); }, 400); };
  const add = d => { p.out = plain(p.out + d).slice(-30000); soon(); };
  child.stdout.on('data', add); child.stderr.on('data', add);
  child.on('error', e => add(e.message));
  child.on('close', code => { p.running = false; p.code = code; changed(); });
  changed(); return p;
}
// Start en wacht tot de poort echt antwoord geeft, of tot het proces stopt.
export async function start(cmd, root, chat, signal) {
  const same = [...procs.values()].find(p => p.running && p.cmd === cmd && p.root === root); if (same) return same;
  const want = portOf(cmd);
  if (want && await portOpen(want)) return { error: `Poort ${want} is al in gebruik door een ander programma. Kies een andere poort.` };
  const child = spawn(cmd, { cwd: root, shell: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: cleanEnv(root) });
  const p = adopt(child, cmd, root, chat);
  for (let i = 0; i < 60; i++) {
    await new Promise(r => setTimeout(r, 300));
    if (signal?.aborted) { stop(p.id); return { error: 'Gestopt' }; }
    if (!p.running) { procs.delete(p.id); changed(); return { error: p.out.trim().slice(-1500) || `Het proces stopte meteen (exitcode ${p.code}).` }; }
    const port = portOf(cmd, p.out);
    if (port && await portOpen(port)) { p.url = `http://localhost:${port}/`; changed(); return p; }
  }
  return p;  // draait, maar zonder herkenbare poort
}
function kill(p, sync) {
  if (!p.running) return;
  if (process.platform === 'win32') (sync ? spawnSync : spawn)('taskkill', ['/PID', String(p.child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  else p.child.kill('SIGKILL');
}
export function stop(id) { const p = procs.get(id); if (!p) return false; kill(p); if (!p.running) { procs.delete(id); changed(); } return true; }
export function stopAll(sync) { for (const p of procs.values()) kill(p, sync); }
