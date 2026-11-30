import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import sea from 'node:sea';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Run, checkFolder } from './engine.mjs';
import { OLLAMA, PROVIDERS, list, models, setKey, setUrl } from './providers.mjs';
import * as procs from './procs.mjs';
import * as chats from './chats.mjs';
import * as projects from './projects.mjs';
import * as prefs from './prefs.mjs';

const PORT = +(process.env.PORT || 4242);
const TOKEN = crypto.randomBytes(16).toString('hex');
// Als exe zit de pagina in het bestand zelf en komen projecten in Documenten.
const EXE = sea.isSea();
const PAGE = () => EXE ? sea.getAsset('index.html', 'utf8') : fs.readFileSync(new URL('./index.html', import.meta.url), 'utf8');
// Geen pad ingevuld: werk in de map projects naast app (of in PROJECTS_DIR).
const PROJECTS = path.resolve(process.env.PROJECTS_DIR || (EXE ? path.join(os.homedir(), 'Documents', 'Stap voor stap') : fileURLToPath(new URL('../projects', import.meta.url))));
const HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
projects.reserve(chats.ownsFolder);
// Is de app verhuisd, dan horen eigen chatmappen bij de nieuwe map projects.
const moved = chats.relocate(PROJECTS); if (moved) console.log(`${moved} chats wijzen nu naar de map projects op de nieuwe plek.`);
try { if (chats.migrate(PROJECTS, t => projects.freshFolder(PROJECTS, t))) console.log('Bestaande chats hebben nu een eigen map in projects.'); } catch (e) { console.error('Verhuizen van chats mislukt: ' + e.message); }
const clients = new Set();
let run = null, active = null;  // een opdracht tegelijk, in chat `active`

// Nooit twee modellen tegelijk in het videogeheugen: los wat deze app eerder laadde.
let loaded = '';
async function only(model) {
  if (loaded && loaded !== model) await fetch(OLLAMA + '/api/generate', { method: 'POST', body: JSON.stringify({ model: loaded, keep_alive: 0 }) }).catch(() => {});
  loaded = model;
}
const vram = () => new Promise(res => execFile('nvidia-smi', ['--query-gpu=memory.free', '--format=csv,noheader,nounits'], { timeout: 4000, windowsHide: true }, (e, out) => res(e ? null : parseInt(out))));

const cast = o => { const s = `data: ${JSON.stringify(o)}\n\n`; for (const c of clients) c.write(s); };
const state = () => ({ t: 'state', chats: chats.list(), projects: projects.list(), system: projects.system(), active: active?.id || null, procs: procs.list() });
procs.onChange(() => cast(state()));
const emitTo = c => e => cast({ ...chats.push(c, e), chat: c.id });

function launch(c, job) {
  active = c; c.updated = Date.now(); cast(state()); chats.save(c);
  const timer = setInterval(() => chats.save(c), 5000);
  job().catch(e => emitTo(c)({ t: 'end', ok: false, text: e.message })).finally(() => {
    clearInterval(timer);
    if (run?.outcome && !run.logged) { run.logged = true; c.history.push({ request: run.request, outcome: run.outcome, chat: !run.tasks.length }); c.history = c.history.slice(-20); }
    // alleen gepraat: geen lege map achterlaten (rmdir lukt alleen als hij leeg is)
    if (c.auto && !procs.running().some(p => path.resolve(p.root) === path.resolve(c.folder))) { try { fs.rmdirSync(c.folder); } catch {} }
    c.updated = Date.now(); active = null; chats.save(c); cast(state());
  });
}
function begin(c, o) {
  run = new Run({ ...o, history: c.history, chatId: c.id, instructions: projects.forChat(c.project) }, emitTo(c)); run.chat = c;
  launch(c, async () => { await only(run.provider === 'ollama' ? run.model : ''); await run.start(); });
}

const server = http.createServer(async (req, res) => {
  const json = (o, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  try {
    if (!HOSTS.has(req.headers.host)) return json({ error: 'host' }, 403);
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'x-frame-options': 'DENY', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
      return res.end(PAGE().replace('__TOKEN__', TOKEN));
    }
    if ((req.headers['x-token'] || url.searchParams.get('t')) !== TOKEN) return json({ error: 'token' }, 403);
    if (url.pathname === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      res.write(`data: ${JSON.stringify(state())}\n\n`);
      clients.add(res); return res.on('close', () => clients.delete(res));
    }
    if (url.pathname === '/api/chat') { const c = chats.get(url.searchParams.get('id')); return c ? json({ id: c.id, seq: c.seq, events: c.events, folder: c.folder, project: c.project || '', mode: c.mode || 'code' }) : json({ error: 'Deze chat bestaat niet meer.' }, 404); }
    if (url.pathname === '/api/providers') return json({ list: list(), prefs: prefs.all() });
    if (url.pathname === '/api/models') {
      const id = url.searchParams.get('provider') || 'ollama';
      if (!Object.hasOwn(PROVIDERS, id)) return json({ error: 'Onbekende aanbieder.' }, 400);
      try { return json(await models(id)); } catch (e) { return json({ error: e.message }, 502); }
    }
    if (req.method !== 'POST') return json({ error: 'niet gevonden' }, 404);
    let raw = ''; req.setEncoding('utf8'); for await (const d of req) { raw += d; if (raw.length > 1e6) return json({ error: 'te groot' }, 413); }
    const b = JSON.parse(raw || '{}');
    if (url.pathname === '/api/start') {
      if (active) return json({ error: 'Er loopt al een opdracht. Wacht even of stop die eerst.' }, 409);
      const text = String(b.request || '').trim(), provider = b.provider || 'ollama';
      if (!b.model) return json({ error: 'Kies eerst een model.' }, 400);
      if (!text) return json({ error: 'Typ eerst een opdracht.' }, 400);
      if (!Object.hasOwn(PROVIDERS, provider)) return json({ error: 'Onbekende aanbieder.' }, 400);
      const old = b.chat ? chats.get(b.chat) : null, proj = projects.get(old ? old.project : b.project);
      if (!b.chat && b.project && !proj) return json({ error: 'Dit project bestaat niet meer.' }, 404);
      let folder = proj ? proj.folder : String(b.folder || '').trim();
      // Zonder project of eigen pad: elke chat een eigen map in projects.
      const auto = old?.auto || (!folder && !(old && old.folder));
      if (!proj && old?.folder && !old.auto) folder = old.folder;  // een bestaande chat blijft in zijn eigen map
      if (auto && !proj) { fs.mkdirSync(PROJECTS, { recursive: true }); folder = old?.auto ? path.join(PROJECTS, old.auto) : projects.freshFolder(PROJECTS, text.split(/\s+/).slice(0, 8).join(' ')); fs.mkdirSync(folder, { recursive: true }); }
      const bad = checkFolder(folder); if (bad) return json({ error: bad }, 400);
      const c = b.chat ? chats.get(b.chat) : chats.create(text, proj?.id); if (!c) return json({ error: 'Deze chat bestaat niet meer.' }, 404);
      c.mode = b.mode === 'chat' ? 'chat' : 'code';
      if (c.folder && c.folder !== folder) c.history = [];
      if (auto && !proj) c.auto = path.basename(folder); else delete c.auto;
      c.folder = folder; c.last = { provider, model: String(b.model), folder, request: text, maxAttempts: Math.max(0, b.maxAttempts | 0), autoRun: !!b.autoRun, mode: c.mode };
      emitTo(c)({ t: 'request', text, model: c.last.model });
      begin(c, c.last);
      if (run.request !== text) emitTo(c)({ t: 'note', level: 'warn', text: 'Opgevat als: ' + run.request });
      return json({ ok: true, chat: c.id });
    }
    if (url.pathname === '/api/retry') {
      const c = chats.get(b.chat); if (active || !c?.last) return json({ error: 'Nu niet te herhalen.' }, 409);
      emitTo(c)({ t: 'again' });
      if (c.auto) fs.mkdirSync(c.folder, { recursive: true });
      // Zelfde run nog in het geheugen: verder bij de mislukte deeltaak. Anders helemaal opnieuw.
      if (run?.chat === c) { run.instructions = projects.forChat(c.project); launch(c, () => run.resume()); } else begin(c, c.last);
      return json({ ok: true });
    }
    if (url.pathname === '/api/stop') { run?.stop(); return json({ ok: true }); }
    if (url.pathname === '/api/approve') { run?.approvals.get(b.id)?.(!!b.ok); return json({ ok: true }); }
    if (url.pathname === '/api/open') {
      const c = chats.get(b.chat); if (!c?.folder || !fs.existsSync(c.folder)) return json({ error: 'Deze chat heeft nog geen map.' }, 404);
      execFile('explorer.exe', [path.normalize(c.folder)], () => {}); return json({ ok: true });
    }
    if (url.pathname === '/api/rename') { const c = chats.get(b.chat), t = String(b.title || '').trim().slice(0, 80); if (!c || !t) return json({ error: 'Geen geldige naam.' }, 400); c.title = t; chats.save(c); cast(state()); return json({ ok: true }); }
    if (url.pathname === '/api/delete') { if (active?.id === b.chat) return json({ error: 'Stop eerst de opdracht in deze chat.' }, 409); if (run?.chat?.id === b.chat) run = null; chats.remove(String(b.chat)); cast(state()); return json({ ok: true }); }
    if (url.pathname === '/api/prefs') { if (!Object.hasOwn(PROVIDERS, b.provider)) return json({ error: 'Onbekende aanbieder.' }, 400); prefs.set(b.provider, b); return json({ ok: true }); }
    if (url.pathname === '/api/system') { projects.setSystem(b.system); cast(state()); return json({ ok: true }); }
    if (url.pathname === '/api/project/save') { const p = projects.put(b, PROJECTS, checkFolder); cast(state()); return json({ ok: true, id: p.id }); }
    if (url.pathname === '/api/project/delete') { if (active?.project && active.project === b.id) return json({ error: 'Stop eerst de opdracht in dit project.' }, 409); chats.release(String(b.id)); projects.remove(String(b.id)); cast(state()); return json({ ok: true }); }
    if (url.pathname === '/api/proc/stop') { procs.stop(String(b.id)); return json({ ok: true }); }
    if (url.pathname === '/api/key') {
      if (active) return json({ error: 'Stop eerst de opdracht.' }, 409);
      if (!Object.hasOwn(PROVIDERS, b.provider)) return json({ error: 'Onbekende aanbieder.' }, 400);
      if (b.provider === 'custom' && b.url) setUrl(b.url);
      if ('key' in b) setKey(b.provider, b.key, !!b.save);
      return json({ ok: true });
    }
    if (url.pathname === '/api/warm') {  // model alvast laden, met dezelfde context als de motor
      if (active) return json({ ok: true });
      await only(String(b.model));
      const r = await fetch(OLLAMA + '/api/generate', { method: 'POST', body: JSON.stringify({ model: String(b.model), keep_alive: '15m', stream: false, options: { num_ctx: +(process.env.NUM_CTX || 8192) } }) });
      const free = await vram();
      return json(r.ok ? { ok: true, warn: free !== null && free < 700 ? `Videogeheugen bijna vol (${free} MB vrij), dit kan traag worden.` : '' } : { error: 'Model laden mislukt: ' + (await r.text()).slice(0, 200) });
    }
    json({ error: 'niet gevonden' }, 404);
  } catch (e) { if (!res.headersSent) json({ error: e.message }, 500); else res.end(); }
});
// De exe opent zelf de browser. Draait de app al, dan alleen de browser openen.
const browse = () => EXE && !process.env.NO_BROWSER && execFile('cmd', ['/c', 'start', '', `http://127.0.0.1:${PORT}`]);
server.on('error', e => { if (e.code !== 'EADDRINUSE') throw e; console.log(`Poort ${PORT} is al in gebruik, waarschijnlijk draait Stap voor stap al.`); browse(); setTimeout(() => process.exit(0), 1500); });
server.listen(PORT, '127.0.0.1', () => { console.log(`Stap voor stap draait op http://127.0.0.1:${PORT}` + (EXE ? '\nSluit dit venster om te stoppen.' : '')); browse(); });
// Niets laten rondslingeren als de app sluit.
let closing = false;
const bye = () => { if (closing) return; closing = true; run?.stop(); procs.stopAll(true); if (active) chats.save(active); process.exit(0); };
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) process.on(s, bye);
