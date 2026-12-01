// Accounts voor de servicemodus: wachtwoorden met scrypt, sessies op schijf, uitnodigingscodes.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const DIR = process.env.DATA_DIR || path.join(process.env.APPDATA || os.homedir(), 'stap-voor-stap');
const FILE = path.join(DIR, 'accounts.json'), SFILE = path.join(DIR, 'sessies.json');
const DAY = 864e5, LIFE = 30 * DAY;
const read = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const write = (f, v) => { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(f + '.tmp', JSON.stringify(v, null, 1), { mode: 0o600 }); fs.renameSync(f + '.tmp', f); };
let data = { open: false, users: [], invites: [] };
data = { ...data, ...read(FILE, {}) };
let sessions = read(SFILE, {});
const save = () => write(FILE, data), saveS = () => write(SFILE, sessions);
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const scrypt = (pw, salt) => new Promise((res, rej) => crypto.scrypt(pw.normalize('NFKC'), salt, 64, { N: 16384, r: 8, p: 1 }, (e, k) => e ? rej(e) : res(k)));
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(a, b);
const DUMMY = crypto.randomBytes(16).toString('hex');

export const needsSetup = () => data.users.length === 0;
export const isOpen = () => data.open;
export const user = id => { const u = data.users.find(x => x.id === id); return u && { id: u.id, name: u.name, admin: !!u.admin }; };
export const list = () => data.users.map(u => ({ id: u.id, name: u.name, admin: !!u.admin, created: u.created }));

function checkName(name) {
  name = String(name || '').trim();
  if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(name)) throw new Error('Kies een gebruikersnaam van 3 tot 32 tekens: letters, cijfers, punt, streepje of liggend streepje.');
  return name;
}
function checkPassword(pw) {
  pw = String(pw || '');
  if (pw.length < 10) throw new Error('Kies een wachtwoord van minstens 10 tekens.');
  if (pw.length > 200) throw new Error('Dat wachtwoord is te lang.');
  return pw;
}

// Rem op raden: per IP adres en per naam. Na 5 fouten steeds langer wachten.
const fails = new Map();
function slow(keys) {
  const now = Date.now();
  for (const k of keys) { const f = fails.get(k); if (f && f.until > now) throw new Error(`Te veel pogingen. Probeer het over ${Math.ceil((f.until - now) / 1000)} seconden opnieuw.`); }
}
function failed(keys) {
  for (const k of keys) { const f = fails.get(k) || { n: 0, until: 0 }; f.n++; if (f.n >= 5) f.until = Date.now() + Math.min(15 * 60e3, 30e3 * 2 ** (f.n - 5)); fails.set(k, f); }
  if (fails.size > 10000) fails.clear();
}

function newSession(id) {
  const token = crypto.randomBytes(32).toString('base64url'), csrf = crypto.randomBytes(18).toString('base64url');
  sessions[sha(token)] = { user: id, csrf, exp: Date.now() + LIFE };
  for (const [k, s] of Object.entries(sessions)) if (s.exp < Date.now()) delete sessions[k];
  saveS(); return { token, csrf };
}

export async function register({ name, password, invite }, ip) {
  slow(['ip:' + ip]);
  name = checkName(name); password = checkPassword(password);
  const first = needsSetup();
  let inv = null;
  if (!first) {
    const code = String(invite || '').trim();
    if (code) { inv = data.invites.find(x => x.hash === sha(code.toUpperCase())); if (!inv) { failed(['ip:' + ip]); throw new Error('Deze uitnodigingscode klopt niet of is al gebruikt.'); } }
    else if (!data.open) throw new Error('Aanmelden kan alleen met een uitnodigingscode van de beheerder.');
  }
  if (data.users.some(u => u.name.toLowerCase() === name.toLowerCase())) throw new Error('Deze gebruikersnaam is al in gebruik.');
  const salt = crypto.randomBytes(16).toString('hex'), hash = (await scrypt(password, salt)).toString('hex');
  const u = { id: crypto.randomBytes(8).toString('hex'), name, salt, hash, admin: first, created: Date.now() };
  data.users.push(u); if (inv) data.invites = data.invites.filter(x => x !== inv); save();
  return { ...newSession(u.id), user: user(u.id) };
}

export async function login({ name, password }, ip) {
  const n = String(name || '').trim().toLowerCase(), keys = ['ip:' + ip, 'naam:' + n];
  slow(keys);
  const u = data.users.find(x => x.name.toLowerCase() === n);
  // Ook bij een onbekende naam rekenen, zodat de tijd niet verraadt of een naam bestaat.
  const got = await scrypt(String(password || '').slice(0, 200), u ? u.salt : DUMMY);
  if (!u || !same(got, Buffer.from(u.hash, 'hex'))) { failed(keys); throw new Error('Gebruikersnaam of wachtwoord klopt niet.'); }
  for (const k of keys) fails.delete(k);
  return { ...newSession(u.id), user: user(u.id) };
}

export function session(token) {
  if (!token) return null;
  const s = sessions[sha(token)];
  if (!s || s.exp < Date.now()) return null;
  const u = user(s.user); if (!u) return null;
  // Actieve sessies blijven geldig; hoogstens een keer per dag opslaan.
  if (s.exp - Date.now() < LIFE - DAY) { s.exp = Date.now() + LIFE; saveS(); }
  return { user: u, csrf: s.csrf };
}
export function logout(token) { if (token && sessions[sha(token)]) { delete sessions[sha(token)]; saveS(); } }
const dropSessions = id => { for (const [k, s] of Object.entries(sessions)) if (s.user === id) delete sessions[k]; saveS(); };

export async function changePassword(id, old, pw) {
  const u = data.users.find(x => x.id === id); if (!u) throw new Error('Dit account bestaat niet meer.');
  slow(['pw:' + id]);
  if (!same(await scrypt(String(old || '').slice(0, 200), u.salt), Buffer.from(u.hash, 'hex'))) { failed(['pw:' + id]); throw new Error('Je huidige wachtwoord klopt niet.'); }
  pw = checkPassword(pw); u.salt = crypto.randomBytes(16).toString('hex'); u.hash = (await scrypt(pw, u.salt)).toString('hex'); save();
  dropSessions(id); return newSession(id);
}

// Beheer
export function setOpen(v) { data.open = !!v; save(); }
export function makeInvite(by) {
  const code = crypto.randomBytes(8).toString('hex').toUpperCase().match(/.{4}/g).join('-');
  data.invites.push({ hash: sha(code), by, created: Date.now() }); data.invites = data.invites.slice(-100); save();
  return code;
}
export const inviteCount = () => data.invites.length;
export function remove(id, by) {
  const u = data.users.find(x => x.id === id); if (!u) throw new Error('Dit account bestaat niet meer.');
  if (id === by) throw new Error('Je kunt je eigen account niet verwijderen.');
  data.users = data.users.filter(x => x !== u); save(); dropSessions(id);
}
export function setAdmin(id, v, by) {
  const u = data.users.find(x => x.id === id); if (!u) throw new Error('Dit account bestaat niet meer.');
  if (id === by && !v) throw new Error('Je kunt jezelf geen beheerder af maken.');
  u.admin = !!v; save();
}
