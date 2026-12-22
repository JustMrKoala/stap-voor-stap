// Chats op schijf: een JSON bestand per chat.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const DIR = path.join(process.env.DATA_DIR || path.join(process.env.APPDATA || os.homedir(), 'stap-voor-stap'), 'chats');
fs.mkdirSync(DIR, { recursive: true });
const chats = new Map();
const fileOf = id => path.join(DIR, id + '.json');
for (const f of fs.readdirSync(DIR)) if (/^[a-f0-9]{16}\.json$/.test(f)) {
  try { const c = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')); if (c.id + '.json' === f) chats.set(c.id, c); } catch {}
}
export const get = id => chats.get(id);
export const ownsFolder = name => [...chats.values()].some(c => c.auto === name);
export const filesOf = c => c.uploads || [];
export const allFiles = () => new Set([...chats.values()].flatMap(filesOf));
export const ownerOf = c => c.owner || 'local';
export const list = (owner = 'local') => [...chats.values()].filter(c => ownerOf(c) === owner).sort((a, b) => b.updated - a.updated).map(c => ({ id: c.id, title: c.title, updated: c.updated, project: c.project || '' }));
export function create(title, project = '', owner = 'local') {
  const c = { id: crypto.randomBytes(8).toString('hex'), owner, project, title: title.replace(/\s+/g, ' ').slice(0, 60), updated: Date.now(), seq: 0, folder: '', events: [], history: [], last: null };
  chats.set(c.id, c); return c;
}
export function save(c) {
  if (!chats.has(c.id)) return;
  const tmp = fileOf(c.id) + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(c)); fs.renameSync(tmp, fileOf(c.id));
}
// Oude chats werkten los in de hoofdmap: geef ze een eigen map en neem hun eigen bestanden mee.
export const removeOwner = owner => { for (const c of [...chats.values()]) if (ownerOf(c) === owner) remove(c.id); };
export function migrate(root, fresh) {
  const made = c => [...new Set(c.events.filter(e => e.t === 'files').flatMap(e => e.files.filter(f => f.isNew).map(f => f.path)))];
  const old = [...chats.values()].filter(c => ownerOf(c) === 'local' && !c.auto && !c.project && c.folder && path.resolve(c.folder) === path.resolve(root)), owners = new Map();
  for (const c of old) for (const f of made(c)) owners.set(f, (owners.get(f) || 0) + 1);
  for (const c of old) {
    const dir = fresh(c.title);
    for (const f of made(c)) {
      const from = path.resolve(root, f), to = path.resolve(dir, f);
      // alleen bestanden die zeker van deze chat zijn
      if (owners.get(f) !== 1 || path.relative(root, from).startsWith('..') || !fs.existsSync(from) || !fs.statSync(from).isFile() || fs.existsSync(to)) continue;
      fs.mkdirSync(path.dirname(to), { recursive: true }); fs.renameSync(from, to);
    }
    c.auto = path.basename(dir); c.folder = dir; if (c.last) c.last.folder = dir; save(c);
  }
  return old.length;
}
export function relocate(root, rootOf = () => root) {
  let n = 0;
  for (const c of chats.values()) {
    if (!c.auto) continue;
    root = rootOf(c);
    const want = path.join(root, c.auto);
    if (c.folder && path.resolve(c.folder) === path.resolve(want)) continue;
    c.folder = want; if (c.last) c.last.folder = want; save(c); n++;
  }
  return n;
}
export function release(project, owner = 'local') { for (const c of chats.values()) if (c.project === project && ownerOf(c) === owner) { c.project = ''; save(c); } }
export function remove(id) { if (chats.delete(id)) fs.rmSync(fileOf(id), { force: true }); }
export function push(c, e) {
  e = { ...e, seq: ++c.seq };
  const last = c.events.at(-1);
  // losse tekens samenvoegen, zodat herladen snel blijft
  if ((e.t === 'tok' || e.t === 'think') && last?.t === e.t && last.id === e.id) { last.s += e.s; last.seq = e.seq; }
  else if (e.t === 'files' && last?.t === 'files') c.events[c.events.length - 1] = e;
  else c.events.push(e.prompt ? { ...e, prompt: e.prompt.slice(0, 20000) } : e);
  return e;
}
