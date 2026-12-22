// Bijlagen: bewaard per gebruiker in bijlagen/<id>/, en bij het versturen gekopieerd naar de werkmap.
// "origineel" is het bestand zelf. "kijk" is een versie die elk model aankan: een verkleinde jpg, of een wav.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { listFiles, safePath } from './engine.mjs';

export const MAX_FILES = 10;
const FOLDER = 'bijlagen', SEND_MAX = { image: 3.7e6, audio: 25e6 };  // Anthropic: 5 MB per plaatje na base64
const AUDIO = /\.(mp3|wav|m4a|aac|ogg|oga|opus|flac|wma|weba)$/i, IMAGE = /\.(png|jpe?g|gif|webp|bmp|avif|heic|heif|tiff?|ico)$/i;
const dirOf = (root, id) => { if (!/^[a-f0-9]{24}$/.test(String(id))) throw new Error('Onbekende bijlage.'); return path.join(root, FOLDER, id); };
const metaOf = (root, id) => { try { return JSON.parse(fs.readFileSync(path.join(dirOf(root, id), 'info.json'), 'utf8')); } catch { throw new Error('Een bijlage is niet meer te vinden. Voeg hem opnieuw toe.'); } };
const head = (f, n = 8192) => { const h = fs.openSync(f, 'r'); try { const b = Buffer.alloc(n); return b.subarray(0, fs.readSync(h, b, 0, n, 0)); } finally { fs.closeSync(h); } };

// Het echte soort, aan de eerste bytes. De naam of wat de browser zegt telt niet.
export function sniff(b) {
  const s = b.toString('latin1', 0, 12);
  if (s.startsWith('\x89PNG')) return 'image/png';
  if (s.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (s.startsWith('GIF8')) return 'image/gif';
  if (s.startsWith('RIFF') && s.slice(8) === 'WEBP') return 'image/webp';
  if (s.startsWith('RIFF') && s.slice(8) === 'WAVE') return 'audio/wav';
  return '';
}
const isText = b => { if (b.includes(0)) return false; try { new TextDecoder('utf-8', { fatal: true }).decode(b, { stream: true }); return true; } catch { return !/[\x01-\x08\x0e-\x1a]/.test(b.toString('latin1')); } };

export function cleanName(name) {
  let n = String(name || '').split(/[\\/]/).pop().normalize('NFC').replace(/[<>:"|?*\x00-\x1f`]/g, '_').replace(/\s+/g, ' ').trim().replace(/^\.+|[. ]+$/g, '');
  const e = path.extname(n).slice(0, 16); n = n.slice(0, n.length - path.extname(n).length).slice(0, 80) + e;
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(n)) n = '_' + n;
  return n || 'bestand';
}
async function store(req, f, max) {
  const out = fs.createWriteStream(f); let size = 0, err; out.on('error', e => { err = e; });
  try {
    for await (const c of req) { if (err) throw err; size += c.length; if (size > max) throw new Error(`Dit bestand is te groot, het mag hoogstens ${Math.round(max / 1e6)} MB zijn.`); if (!out.write(c)) await new Promise((ok, no) => { out.once('drain', ok); out.once('error', no); }); }
    if (err) throw err;
    await new Promise((ok, no) => { out.once('error', no); out.end(ok); });
  } catch (e) { out.destroy(); throw e; }
  return size;
}
const usage = root => { let n = 0; try { for (const e of fs.readdirSync(path.join(root, FOLDER), { recursive: true, withFileTypes: true })) if (e.isFile()) n += fs.statSync(path.join(e.parentPath, e.name)).size; } catch {} return n; };

export async function put(root, name, req, max, quota = Infinity) {
  if (quota < Infinity && usage(root) > quota) throw new Error('Je ruimte voor bijlagen is vol. Verwijder eerst oude chats.');
  const id = crypto.randomBytes(12).toString('hex'), dir = dirOf(root, id), f = path.join(dir, 'origineel');
  fs.mkdirSync(dir, { recursive: true });
  try {
    const size = await store(req, f, max), b = head(f), mime = sniff(b); name = cleanName(name);
    const kind = mime.startsWith('image/') ? 'image' : mime.startsWith('audio/') || AUDIO.test(name) ? 'audio' : IMAGE.test(name) ? 'image' : isText(b) ? 'text' : 'other';
    const m = { id, name, size, kind, mime: mime && size <= SEND_MAX[kind] ? mime : '' };
    fs.writeFileSync(path.join(dir, 'info.json'), JSON.stringify(m)); return m;
  } catch (e) { fs.rmSync(dir, { recursive: true, force: true }); throw e; }
}
// De omgezette versie uit de browser. Alleen jpg of wav, en alleen als het soort klopt.
export async function putView(root, id, req) {
  const m = metaOf(root, id), dir = dirOf(root, id), f = path.join(dir, 'kijk');
  try {
    const size = await store(req, f + '.tmp', 25e6), mime = sniff(head(f + '.tmp'));
    if (mime !== { image: 'image/jpeg', audio: 'audio/wav' }[m.kind] || size > SEND_MAX[m.kind]) throw new Error('Deze omgezette versie klopt niet.');
    fs.renameSync(f + '.tmp', f); Object.assign(m, { mime, view: true }); fs.writeFileSync(path.join(dir, 'info.json'), JSON.stringify(m)); return m;
  } catch (e) { fs.rmSync(f + '.tmp', { force: true }); throw e; }
}
// Wat naar het model gaat en in de chat te zien is. Leeg als er geen bruikbare versie is.
export function sendable(root, m) { try { const f = path.join(dirOf(root, m.id), m.view ? 'kijk' : 'origineel'); return m.mime && fs.existsSync(f) ? f : ''; } catch { return ''; } }
export const info = (root, ids) => { if (!Array.isArray(ids)) return []; if (ids.length > MAX_FILES) throw new Error(`Voeg hoogstens ${MAX_FILES} bestanden tegelijk toe.`); return [...new Set(ids.map(String))].map(id => metaOf(root, id)); };

const hash = f => { const h = crypto.createHash('sha256'), fd = fs.openSync(f, 'r'), b = Buffer.alloc(1 << 20); try { for (let n; (n = fs.readSync(fd, b, 0, b.length, null));) h.update(b.subarray(0, n)); } finally { fs.closeSync(fd); } return h.digest('hex'); };
// Naar de werkmap. Staat precies dit bestand er al, dan verwijzen we daarnaar in plaats van nog een kopie te maken.
export function place(root, metas, folder) {
  return metas.map(m => {
    const src = path.join(dirOf(root, m.id), 'origineel'), h = hash(src);
    const same = listFiles(folder, 2000).find(r => { try { const f = path.join(folder, r); return path.basename(r).toLowerCase() === m.name.toLowerCase() && fs.statSync(f).size === m.size && hash(f) === h; } catch { return false; } });
    if (same) return { ...m, path: same };
    const e = path.extname(m.name), stem = m.name.slice(0, m.name.length - e.length); let rel = `${FOLDER}/${m.name}`, to = safePath(folder, rel);
    for (let k = 2; fs.existsSync(to); k++) { rel = `${FOLDER}/${stem}-${k}${e}`; to = safePath(folder, rel); }
    fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(src, to);
    return { ...m, path: rel };
  });
}
export const drop = (root, ids) => { for (const id of ids || []) { try { fs.rmSync(dirOf(root, id), { recursive: true, force: true }); } catch {} } };
// Bijlagen die nooit verstuurd zijn, na een dag weg.
export function sweep(root, used) {
  let ids = []; try { ids = fs.readdirSync(path.join(root, FOLDER)); } catch {}
  for (const id of ids) try { const d = dirOf(root, id); if (!used.has(id) && Date.now() - fs.statSync(d).mtimeMs > 864e5) fs.rmSync(d, { recursive: true, force: true }); } catch {}
}
