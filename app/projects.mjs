// Systeemprompt en projecten, bewaard in een JSON bestand (een per gebruiker in de servicemodus).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const DIR = process.env.DATA_DIR || path.join(process.env.APPDATA || os.homedir(), 'stap-voor-stap');
export const MAX = 20000;
const long = (s, what) => { s = String(s ?? '').trim(); if (s.length > MAX) throw new Error(`${what} mag hoogstens ${MAX} tekens zijn.`); return s; };

let reserved = () => false;  // mapnamen die al bij een chat horen, ook als de map nu niet bestaat
export const reserve = fn => { reserved = fn; };
// Nieuwe, nog niet bestaande map met een leesbare naam.
export function freshFolder(root, name) {
  let slug = name.normalize('NFD').replace(/[^\w -]/g, '').trim().replace(/\s+/g, '-').toLowerCase().slice(0, 40).replace(/[-_]+$/, '') || 'map';
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/.test(slug)) slug = 'map-' + slug;
  let folder = path.join(root, slug); for (let n = 2; fs.existsSync(folder) || reserved(path.basename(folder)); n++) folder = path.join(root, `${slug}-${n}`);
  fs.mkdirSync(folder, { recursive: true }); return folder;
}

export function open(FILE) {
  let data = { system: '', projects: [] };
  try { data = { ...data, ...JSON.parse(fs.readFileSync(FILE, 'utf8')) }; } catch (e) { if (e.code !== 'ENOENT' && fs.existsSync(FILE)) fs.copyFileSync(FILE, FILE + '.kapot'); }
  function save() { fs.mkdirSync(path.dirname(FILE), { recursive: true }); fs.writeFileSync(FILE + '.tmp', JSON.stringify(data, null, 1)); fs.renameSync(FILE + '.tmp', FILE); }
  const get = id => data.projects.find(p => p.id === id);
  return {
    system: () => data.system,
    setSystem(s) { data.system = long(s, 'De systeemprompt'); save(); },
    list: () => [...data.projects].sort((a, b) => a.name.localeCompare(b.name)),
    get,
    // checkFolder komt van de motor; zonder pad krijgt een project een eigen map onder root.
    put({ id, name, instructions, folder }, root, checkFolder) {
      name = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 60);
      if (!name) throw new Error('Geef het project een naam.');
      instructions = long(instructions, 'De projectinstructies'); folder = String(folder || '').trim();
      const old = id ? get(id) : null; if (id && !old) throw new Error('Dit project bestaat niet meer.');
      if (folder) { const bad = checkFolder(folder); if (bad) throw new Error(bad); }
      else if (old) folder = old.folder;
      else folder = freshFolder(root, name);
      const p = old || { id: crypto.randomBytes(8).toString('hex') };
      Object.assign(p, { name, instructions, folder }); if (!old) data.projects.push(p);
      save(); return p;
    },
    remove(id) { data.projects = data.projects.filter(p => p.id !== id); save(); },
    // Projectinstructies gaan voor op de algemene systeemprompt.
    forChat: projectId => { const p = projectId && get(projectId); return { system: data.system, project: p?.instructions || '', projectName: p?.name || '' }; },
  };
}
