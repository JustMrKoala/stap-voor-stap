// Toegang op afstand in de persoonlijke modus: een wachtwoord, en zo nodig een Cloudflare tunnel die de app zelf start.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';

const DIR = process.env.DATA_DIR || path.join(process.env.APPDATA || os.homedir(), 'stap-voor-stap');
const FILE = path.join(DIR, 'afstand.json');
const LIFE = 30 * 864e5;
let data = {}; try { data = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch {}
const save = () => { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(FILE + '.tmp', JSON.stringify(data, null, 1), { mode: 0o600 }); fs.renameSync(FILE + '.tmp', FILE); };
const scrypt = (pw, salt) => new Promise((res, rej) => crypto.scrypt(pw.normalize('NFKC'), salt, 64, { N: 16384, r: 8, p: 1 }, (e, k) => e ? rej(e) : res(k)));
const DUMMY = crypto.randomBytes(16).toString('hex');

export const isOn = () => !!data.hash;
export const status = () => ({ on: isOn(), tunnel: data.tunnel || '', host: data.host || '', running: !!tun && tun.exitCode === null, error: tunErr });

export async function setPassword(pw) {
  pw = String(pw || '');
  if (pw.length < 10) throw new Error('Kies een wachtwoord van minstens 10 tekens.');
  if (pw.length > 200) throw new Error('Dat wachtwoord is te lang.');
  data.salt = crypto.randomBytes(16).toString('hex'); data.hash = (await scrypt(pw, data.salt)).toString('hex');
  data.key = crypto.randomBytes(32).toString('hex');  // nieuwe sleutel: oude sessies vervallen
  save();
}
export function turnOff() { data = {}; save(); stopTunnel(); }

// Rem op raden: per IP adres, en voor iedereen samen zodat raden vanaf veel adressen ook traag wordt.
const fails = new Map();
const wait = k => { const f = fails.get(k); return f && f.until > Date.now() ? Math.ceil((f.until - Date.now()) / 1000) : 0; };
const fail = (k, from, cap) => { const f = fails.get(k) || { n: 0, until: 0 }; f.n++; if (f.n >= from) f.until = Date.now() + Math.min(cap, 30e3 * 2 ** (f.n - from)); fails.set(k, f); if (fails.size > 10000) fails.clear(); };
export async function login(pw, ip) {
  const w = Math.max(wait('ip:' + ip), wait('all'));
  if (w) throw new Error(`Te veel pogingen. Probeer het over ${w} seconden opnieuw.`);
  const got = await scrypt(String(pw || '').slice(0, 200), data.salt || DUMMY);
  if (!data.hash || !crypto.timingSafeEqual(got, Buffer.from(data.hash, 'hex'))) { fail('ip:' + ip, 5, 15 * 60e3); fail('all', 20, 5 * 60e3); throw new Error('Dat wachtwoord klopt niet.'); }
  fails.delete('ip:' + ip);
  const exp = Date.now() + LIFE;
  return `${exp}.${crypto.createHmac('sha256', data.key).update(String(exp)).digest('base64url')}`;
}
// Een sessie is een getekende vervaldatum. Een nieuw wachtwoord of uitzetten maakt alle sessies ongeldig.
export function valid(token) {
  if (!data.key || !token) return false;
  const [exp, sig] = String(token).split('.');
  if (!(+exp > Date.now()) || !sig) return false;
  const want = crypto.createHmac('sha256', data.key).update(String(exp)).digest('base64url');
  return want.length === sig.length && crypto.timingSafeEqual(Buffer.from(want), Buffer.from(sig));
}

// Cloudflare tunnel: draait zolang de app draait, en alleen als er een wachtwoord is.
let tun = null, tunErr = '';
const cloudflared = () => {
  let exe = ''; try { exe = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['cloudflared'], { encoding: 'utf8', windowsHide: true }).split(/\r?\n/)[0].trim(); } catch { return ''; }
  // Een Scoop shim start het echte programma als kind. Dan zou stoppen alleen de shim raken: start daarom het echte programma.
  try { const real = fs.readFileSync(exe.replace(/\.exe$/i, '.shim'), 'utf8').match(/path\s*=\s*"([^"]+)"/)?.[1]; if (real && fs.existsSync(real)) exe = real; } catch {}
  return exe;
};
export function setTunnel(name, host) {
  name = String(name || '').trim(); host = String(host || '').trim().toLowerCase();
  if (name && !/^[\w.-]{1,64}$/.test(name)) throw new Error('Een tunnelnaam bestaat uit letters, cijfers, punt of streepje.');
  if (host && !/^[a-z0-9.-]{3,253}$/.test(host)) throw new Error('Vul alleen het adres in, zoals chat.voorbeeld.nl.');
  data.tunnel = name; data.host = host; save();
}
export function startTunnel(port) {
  stopTunnel(); tunErr = '';
  if (!isOn() || !data.tunnel) return;
  const exe = cloudflared();
  if (!exe) { tunErr = 'cloudflared is niet gevonden op deze pc.'; return; }
  tun = spawn(exe, ['tunnel', '--no-autoupdate', 'run', '--url', `http://127.0.0.1:${port}`, data.tunnel], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let log = '';
  tun.stderr.on('data', d => { log = (log + d).slice(-4000); });
  tun.on('exit', c => { if (tun && c !== null && c !== 0) tunErr = 'De tunnel stopte: ' + (log.split('\n').filter(l => /ERR|error/i.test(l)).pop() || 'code ' + c).slice(0, 300); });
  tun.on('error', e => { tunErr = e.message; });
}
export function stopTunnel() { if (tun && tun.exitCode === null) tun.kill(); tun = null; }
process.on('exit', stopTunnel);
