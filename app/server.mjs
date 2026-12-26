import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import sea from 'node:sea';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Run, checkFolder, listFiles, safePath } from './engine.mjs';
import { OLLAMA, PROVIDERS, list, models, setKey, setUrl, bundle, setBundle } from './providers.mjs';
import * as procs from './procs.mjs';
import * as chats from './chats.mjs';
import * as projects from './projects.mjs';
import * as prefs from './prefs.mjs';
import * as accounts from './accounts.mjs';
import * as remote from './remote.mjs';
import * as files from './files.mjs';

// Persoonlijke modus: alleen deze pc, een gebruiker. Servicemodus: accounts, inloggen, bereikbaar in het netwerk.
// Bij de eerste start kies je zelf; SERVICE=1, SERVICE=0 of --service gaan voor.
const MFILE = path.join(projects.DIR, 'modus.json');
const FORCED = process.env.SERVICE === '1' || process.argv.includes('--service') ? 'service' : process.env.SERVICE === '0' ? 'personal' : '';
let chosen = ''; try { chosen = JSON.parse(fs.readFileSync(MFILE, 'utf8')).mode || ''; } catch {}
let SERVICE = (FORCED || chosen) === 'service';
const needsChoice = () => !FORCED && !chosen;
const PORT = +(process.env.PORT || 4242), hostFor = () => process.env.HOST || (SERVICE ? '0.0.0.0' : '127.0.0.1');
let HOST = hostFor();
const MAX_RUNS = Math.max(1, +(process.env.MAX_RUNS || 2));
const TOKEN = crypto.randomBytes(16).toString('hex');
// Als exe zit de pagina in het bestand zelf en komen projecten in Documenten.
const EXE = sea.isSea();
const PAGE = () => EXE ? sea.getAsset('index.html', 'utf8') : fs.readFileSync(new URL('./index.html', import.meta.url), 'utf8');
// Geen pad ingevuld: werk in de map projects naast app (of in PROJECTS_DIR).
const PROJECTS = path.resolve(process.env.PROJECTS_DIR || (EXE ? path.join(os.homedir(), 'Documents', 'Stap voor stap') : fileURLToPath(new URL('../projects', import.meta.url))));
const HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const LOCAL = { id: 'local', name: '', admin: true };
// Geheim voor deelbare links naar de bestanden van een chat.
const SECRET = (() => { const f = path.join(projects.DIR, 'geheim'); try { const s = fs.readFileSync(f); if (s.length >= 32) return s; } catch {} const s = crypto.randomBytes(32); fs.mkdirSync(projects.DIR, { recursive: true }); fs.writeFileSync(f, s, { mode: 0o600 }); return s; })();
const sig = id => crypto.createHmac('sha256', SECRET).update('view:' + id).digest('hex').slice(0, 24);

// Per gebruiker een eigen map, projecten en voorkeuren. De lokale gebruiker houdt de oude plekken.
const rootOf = uid => uid === 'local' ? PROJECTS : path.join(PROJECTS, 'gebruikers', uid);
const dataOf = uid => uid === 'local' ? projects.DIR : path.join(projects.DIR, 'gebruikers', uid);
const stores = new Map();
const S = u => { let s = stores.get(u.id); if (!s) stores.set(u.id, s = { p: projects.open(path.join(dataOf(u.id), 'projecten.json')), pref: prefs.open(path.join(dataOf(u.id), 'voorkeuren.json')), run: null, active: null }); return s; };
// Gewone gebruikers van een service: geen commando's, geen eigen paden, geen sleutels.
const limited = u => SERVICE && !u.admin;
const usable = (id, u) => { if (!Object.hasOwn(PROVIDERS, id)) return false; if (!limited(u)) return true; const x = list().find(p => p.id === id); return id === 'ollama' || (x.bundle ? x.hasKey : x.custom ? !!x.url : !PROVIDERS[id].local && x.hasKey); };

projects.reserve(chats.ownsFolder);
// Is de app verhuisd, dan horen eigen chatmappen bij de nieuwe map projects.
const moved = chats.relocate(PROJECTS, c => rootOf(chats.ownerOf(c))); if (moved) console.log(`${moved} chats wijzen nu naar de map projects op de nieuwe plek.`);
try { if (chats.migrate(PROJECTS, t => projects.freshFolder(PROJECTS, t))) console.log('Bestaande chats hebben nu een eigen map in projects.'); } catch (e) { console.error('Verhuizen van chats mislukt: ' + e.message); }

{ const used = chats.allFiles(); files.sweep(projects.DIR, used); let us = []; try { us = fs.readdirSync(path.join(projects.DIR, 'gebruikers')); } catch {} for (const x of us) files.sweep(dataOf(x), used); }

const clients = new Set();  // { res, uid }
const busy = () => [...stores.values()].filter(s => s.active).length;
// Nooit twee modellen tegelijk in het videogeheugen: los wat deze app eerder laadde (alleen persoonlijk).
let loaded = '';
async function only(model) {
  if (SERVICE) return;
  if (loaded && loaded !== model) await fetch(OLLAMA + '/api/generate', { method: 'POST', body: JSON.stringify({ model: loaded, keep_alive: 0 }) }).catch(() => {});
  loaded = model;
}
const vram = () => new Promise(res => execFile('nvidia-smi', ['--query-gpu=memory.free', '--format=csv,noheader,nounits'], { timeout: 4000, windowsHide: true }, (e, out) => res(e ? null : parseInt(out))));

const userOf = uid => uid === 'local' ? LOCAL : accounts.user(uid);
const send = (uid, o) => { const s = `data: ${JSON.stringify(o)}\n\n`; for (const c of clients) if (c.uid === uid) c.res.write(s); };
const state = u => ({ t: 'state', chats: chats.list(u.id), projects: S(u).p.list(), system: S(u).p.system(), active: S(u).active?.id || null, procs: u.admin ? procs.list() : [] });
const castState = uid => { for (const c of clients) if (uid === undefined || c.uid === uid) { const u = userOf(c.uid); if (u) c.res.write(`data: ${JSON.stringify(state(u))}\n\n`); } };
procs.onChange(() => castState());
const emitTo = c => e => send(chats.ownerOf(c), { ...chats.push(c, e), chat: c.id });

function launch(u, c, job) {
  const s = S(u); s.active = c; c.updated = Date.now(); castState(u.id); chats.save(c);
  const timer = setInterval(() => chats.save(c), 5000);
  job().catch(e => emitTo(c)({ t: 'end', ok: false, text: e.message })).finally(() => {
    clearInterval(timer);
    const run = s.run;
    if (run?.outcome && !run.logged) { run.logged = true; c.history.push({ request: run.request, outcome: run.outcome, chat: !run.tasks.length, ...(run.given?.length ? { files: run.given } : {}) }); c.history = c.history.slice(-20); }
    // alleen gepraat: geen lege map achterlaten (rmdir lukt alleen als hij leeg is)
    if (c.auto && !procs.running().some(p => path.resolve(p.root) === path.resolve(c.folder))) { try { fs.rmdirSync(c.folder); } catch {} }
    c.updated = Date.now(); s.active = null; chats.save(c); castState(u.id);
  });
}
function begin(u, c, o) {
  const s = S(u);
  s.run = new Run({ ...o, autoRun: o.autoRun && !limited(u), noCommands: limited(u), history: c.history, chatId: c.id, instructions: s.p.forChat(c.project), mediaFile: m => files.sendable(dataOf(u.id), m) }, emitTo(c)); s.run.chat = c; s.run.given = o.files || [];
  const run = s.run; launch(u, c, async () => { await only(run.provider === 'ollama' ? run.model : ''); await run.start(); });
}

const cookie = (req, name) => (req.headers.cookie || '').split(/;\s*/).map(x => x.split('=')).find(x => x[0] === name)?.[1] || '';
const ipOf = req => (process.env.TRUST_PROXY === '1' && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress || '';
const secure = req => req.socket.encrypted || process.env.COOKIE_SECURE === '1' || (process.env.TRUST_PROXY === '1' && req.headers['x-forwarded-proto'] === 'https');
// Toegang op afstand (persoonlijk): een eigen cookie, altijd Secure als het verzoek via https of Cloudflare komt.
const farCookie = (req, res, v, age) => res.setHeader('set-cookie', `svr=${v}; HttpOnly; Path=/; SameSite=Strict; Max-Age=${age}` + (req.headers['cf-connecting-ip'] || secure(req) || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''));
const setCookie = (req, res, v, age) => res.setHeader('set-cookie', `svs=${v}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${age}` + (secure(req) ? '; Secure' : ''));
const TYPES = { '.html': 'text/html', '.htm': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon', '.txt': 'text/plain', '.md': 'text/plain', '.py': 'text/plain', '.csv': 'text/plain', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.mp4': 'video/mp4', '.woff2': 'font/woff2' };

const server = http.createServer(async (req, res) => {
  const json = (o, s = 200) => { if (!res.headersSent) res.writeHead(s, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(o)); };
  try {
    // Persoonlijk en niet via localhost (of via Cloudflare): alleen als toegang op afstand aan staat, en dan met wachtwoord.
    const far = !SERVICE && (!HOSTS.has(req.headers.host) || !!req.headers['cf-connecting-ip']);
    if (far && !remote.isOn()) return json({ error: 'host' }, 403);
    const farIn = far && remote.valid(cookie(req, 'svr'));
    const url = new URL(req.url, 'http://x');

    // Bestanden van een chat bekijken. De link zelf is de toegang; de pagina draait in een zandbak zonder toegang tot de app.
    const v = url.pathname.match(/^\/view\/([a-f0-9]{16})\/([a-f0-9]{24})(?:\/(.*))?$/);
    if (v) {
      const c = chats.get(v[1]);
      if (!c?.folder || !crypto.timingSafeEqual(Buffer.from(v[2]), Buffer.from(sig(v[1]))) || !fs.existsSync(c.folder)) return json({ error: 'niet gevonden' }, 404);
      if (v[3] === undefined) { res.writeHead(302, { location: url.pathname + '/' }); return res.end(); }
      let f; try { f = safePath(c.folder, decodeURIComponent(v[3]) || 'index.html'); } catch { return json({ error: 'niet gevonden' }, 404); }
      if (fs.existsSync(f) && fs.statSync(f).isDirectory()) f = path.join(f, 'index.html');
      if (!fs.existsSync(f) || !fs.statSync(f).isFile() || fs.statSync(f).size > 50e6) return json({ error: 'niet gevonden' }, 404);
      const type = TYPES[path.extname(f).toLowerCase()] || 'application/octet-stream';
      res.writeHead(200, { 'content-type': type + (/^text|json|javascript|svg/.test(type) ? '; charset=utf-8' : ''), 'content-security-policy': 'sandbox allow-scripts allow-forms allow-popups allow-modals', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
      return fs.createReadStream(f).pipe(res);
    }

    const sess = SERVICE ? accounts.session(cookie(req, 'svs')) : null;
    if (url.pathname === '/') {
      const me = SERVICE ? { service: true, user: sess?.user || null, setup: accounts.needsSetup(), open: accounts.isOpen(), here: here(req) && !FORCED }
        : far ? { service: false, remote: true, login: !farIn, user: farIn ? LOCAL : null, forced: true }
        : { service: false, user: LOCAL, choose: needsChoice(), forced: !!FORCED, afstand: here(req) ? remote.status() : null };
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'x-frame-options': 'DENY', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' });
      return res.end(PAGE().replace('__TOKEN__', SERVICE ? sess?.csrf || '' : far && !farIn ? '' : TOKEN).replace('"__ME__"', JSON.stringify(me).replace(/</g, '\\u003c')));
    }

    // Een POST moet JSON zijn en van deze site komen.
    let b = {};
    const upload = req.method === 'POST' && url.pathname === '/api/upload';
    if (req.method === 'POST') {
      if (!(upload ? /^application\/octet-stream$/ : /^application\/json\b/).test(req.headers['content-type'] || '')) return json({ error: 'Verkeerd soort verzoek.' }, 415);
      if ((SERVICE || far) && req.headers.origin) { let h = ''; try { h = new URL(req.headers.origin).host; } catch {} if (h !== req.headers.host) return json({ error: 'Verzoek van een andere site geweigerd.' }, 403); }
      if (!upload) {  // een bijlage wordt pas gelezen als duidelijk is wie hem stuurt
        let raw = ''; req.setEncoding('utf8'); for await (const d of req) { raw += d; if (raw.length > 1e6) return json({ error: 'te groot' }, 413); }
        b = JSON.parse(raw || '{}'); if (!b || typeof b !== 'object') b = {};
      }
    } else if (req.method !== 'GET') return json({ error: 'niet gevonden' }, 404);

    // Inloggen en aanmelden (alleen servicemodus).
    if (SERVICE && req.method === 'POST' && (url.pathname === '/api/login' || url.pathname === '/api/register')) {
      try {
        const r = url.pathname === '/api/login' ? await accounts.login(b, ipOf(req)) : await accounts.register(b, ipOf(req));
        setCookie(req, res, r.token, 30 * 86400); return json({ ok: true });
      } catch (e) { return json({ error: e.message }, 400); }
    }

    // Inloggen op afstand met het wachtwoord uit de instellingen.
    if (far && req.method === 'POST' && url.pathname === '/api/remote/login') {
      try { farCookie(req, res, await remote.login(b.password, req.headers['cf-connecting-ip'] || req.socket.remoteAddress || ''), 30 * 86400); return json({ ok: true }); }
      catch (e) { return json({ error: e.message }, 400); }
    }
    if (far && url.pathname === '/api/remote/logout') { farCookie(req, res, '', 0); return json({ ok: true }); }
    if (far && !farIn) return json({ error: 'Log eerst in.', login: true }, 401);

    let u;
    if (SERVICE) {
      if (!sess) return json({ error: 'Log eerst in.', login: true }, 401);
      if (req.method === 'POST' && req.headers['x-token'] !== sess.csrf) return json({ error: 'Je sessie is verlopen. Herlaad de pagina.', login: true }, 403);
      u = sess.user;
    } else {
      if ((req.headers['x-token'] || url.searchParams.get('t')) !== TOKEN) return json({ error: 'token' }, 403);
      u = LOCAL;
    }
    const s = S(u), mine = id => { const c = chats.get(String(id || '')); return c && chats.ownerOf(c) === u.id ? c : null; };
    const admin = () => { if (!u.admin) throw Object.assign(new Error('Alleen de beheerder kan dit.'), { code: 403 }); };

    if (upload) {
      const root = dataOf(u.id), view = req.headers['x-view'];
      try {
        const m = view ? await files.putView(root, view, req) : await files.put(root, decodeURIComponent(req.headers['x-name'] || ''), req, limited(u) ? 25e6 : 200e6, limited(u) ? 500e6 : Infinity);
        return json({ ok: true, file: m });
      } catch (e) { res.setHeader('connection', 'close'); return json({ error: e.message }, 400); }
    }
    if (req.method === 'GET') {
      // Een plaatje of geluid bij een bericht. Alleen soorten die geen script kunnen bevatten.
      if (url.pathname === '/api/attachment') {
        let m, f; try { [m] = files.info(dataOf(u.id), [url.searchParams.get('id')]); f = files.sendable(dataOf(u.id), m); } catch {}
        if (!f) return json({ error: 'niet gevonden' }, 404);
        res.writeHead(200, { 'content-type': m.mime, 'content-length': fs.statSync(f).size, 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox", 'cache-control': 'private, max-age=3600' });
        return fs.createReadStream(f).pipe(res);
      }
      if (url.pathname === '/api/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
        res.write(`data: ${JSON.stringify(state(u))}\n\n`);
        const c = { res, uid: u.id }; clients.add(c); return res.on('close', () => clients.delete(c));
      }
      if (url.pathname === '/api/chat') { const c = mine(url.searchParams.get('id')); return c ? json({ id: c.id, seq: c.seq, events: c.events, folder: limited(u) ? '' : c.folder, project: c.project || '', mode: c.mode || 'code' }) : json({ error: 'Deze chat bestaat niet meer.' }, 404); }
      // Mappen op deze pc doorbladeren, om een werkmap te kiezen. Niet voor gebruikers van een service.
      if (url.pathname === '/api/dirs') {
        if (limited(u) || SERVICE) return json({ error: 'Kiezen van een map kan hier niet.' }, 403);
        let p = String(url.searchParams.get('path') || '').trim();
        if (!p) return json({ path: '', parent: null, dirs: [{ name: 'Gebruikersmap', path: os.homedir() }, ...drives().map(d => ({ name: d, path: d }))] });
        // Beginpunt zonder gekozen map: de map met projecten, anders Documenten.
        if (p === '~') p = [PROJECTS, path.join(os.homedir(), 'Documents'), os.homedir()].find(d => fs.existsSync(d));
        try { p = fs.realpathSync(path.resolve(p)); if (!fs.statSync(p).isDirectory()) throw 0; } catch { return json({ error: 'Deze map bestaat niet.' }, 404); }
        let es = []; try { es = fs.readdirSync(p, { withFileTypes: true }); } catch { return json({ error: 'Deze map is niet te lezen.' }, 403); }
        const dirs = es.filter(e => e.isDirectory() && !/^[.$]|^(node_modules|System Volume Information)$/i.test(e.name)).map(e => ({ name: e.name, path: path.join(p, e.name) })).sort((a, b) => a.name.localeCompare(b.name, 'nl', { sensitivity: 'base' })).slice(0, 500);
        const up = path.dirname(p);
        return json({ path: p, parent: up === p ? '' : up, ok: !checkFolder(p), dirs });
      }
      if (url.pathname === '/api/files') {
        const c = mine(url.searchParams.get('chat')); if (!c?.folder || !fs.existsSync(c.folder)) return json({ files: [] });
        return json({ view: `/view/${c.id}/${sig(c.id)}/`, files: listFiles(c.folder, 300).map(f => ({ path: f, size: fs.statSync(path.join(c.folder, f)).size })) });
      }
      if (url.pathname === '/api/providers') {
        const all = list().filter(x => usable(x.id, u));
        return json({ list: limited(u) ? all.map(x => ({ id: x.id, name: x.name, local: x.local, bundle: x.bundle, hasKey: true })) : all, prefs: s.pref.all(), bundle: u.admin ? bundle() : [] });
      }
      if (url.pathname === '/api/models') {
        const id = url.searchParams.get('provider') || 'ollama';
        if (!usable(id, u)) return json({ error: 'Onbekende aanbieder.' }, 400);
        try { return json(await models(id)); } catch (e) { return json({ error: e.message }, 502); }
      }
      if (url.pathname === '/api/admin') { admin(); return json({ users: accounts.list(), open: accounts.isOpen(), invites: accounts.inviteCount(), me: u.id }); }
      return json({ error: 'niet gevonden' }, 404);
    }

    // Kiezen of wisselen: persoonlijk of service. Terug naar persoonlijk mag alleen vanaf deze pc.
    if (url.pathname === '/api/mode') {
      const m = b.mode === 'service' ? 'service' : 'personal';
      if (FORCED) return json({ error: 'De modus ligt vast via SERVICE of --service.' }, 400);
      if (SERVICE && (!u.admin || !here(req))) return json({ error: 'Alleen de beheerder kan dit, op de pc waar de service draait.' }, 403);
      if (busy()) return json({ error: 'Stop eerst de lopende opdrachten.' }, 409);
      chosen = m; fs.mkdirSync(projects.DIR, { recursive: true }); fs.writeFileSync(MFILE, JSON.stringify({ mode: m }));
      json({ ok: true, mode: m });
      if ((m === 'service') !== SERVICE) setTimeout(relisten, 100);
      return;
    }
    // Toegang op afstand instellen kan alleen op deze pc zelf.
    if (url.pathname.startsWith('/api/remote/')) {
      if (far || !here(req)) return json({ error: 'Dit kan alleen op de pc waar de app draait.' }, 403);
      if (url.pathname === '/api/remote/set') {
        if (b.password || !remote.isOn()) await remote.setPassword(b.password);
        remote.setTunnel(b.tunnel, b.host); remote.startTunnel(PORT);
        await new Promise(r => setTimeout(r, 1500)); return json({ ok: true, status: remote.status() });
      }
      if (url.pathname === '/api/remote/off') { remote.turnOff(); return json({ ok: true, status: remote.status() }); }
      if (url.pathname === '/api/remote/status') return json({ ok: true, status: remote.status() });
      return json({ error: 'niet gevonden' }, 404);
    }
    if (url.pathname === '/api/logout') { accounts.logout(cookie(req, 'svs')); setCookie(req, res, '', 0); return json({ ok: true }); }
    if (url.pathname === '/api/password') { const r = await accounts.changePassword(u.id, b.old, b.password); setCookie(req, res, r.token, 30 * 86400); return json({ ok: true }); }
    if (url.pathname === '/api/start') {
      if (s.active) return json({ error: 'Er loopt al een opdracht. Wacht even of stop die eerst.' }, 409);
      if (SERVICE && busy() >= MAX_RUNS) return json({ error: `Het is nu druk: er lopen al ${MAX_RUNS} opdrachten. Probeer het zo opnieuw.` }, 429);
      let given; try { given = files.info(dataOf(u.id), b.files); } catch (e) { return json({ error: e.message }, 400); }
      const text = String(b.request || '').trim(), provider = b.provider || 'ollama';
      if (!b.model) return json({ error: 'Kies eerst een model.' }, 400);
      if (!text) return json({ error: given.length ? 'Typ erbij wat er met het bestand moet gebeuren.' : 'Typ eerst een opdracht.' }, 400);
      if (!usable(provider, u)) return json({ error: 'Onbekende aanbieder.' }, 400);
      const old = b.chat ? mine(b.chat) : null; if (b.chat && !old) return json({ error: 'Deze chat bestaat niet meer.' }, 404);
      const proj = s.p.get(old ? old.project : b.project), root = rootOf(u.id);
      if (!b.chat && b.project && !proj) return json({ error: 'Dit project bestaat niet meer.' }, 404);
      let folder = proj ? proj.folder : limited(u) ? '' : String(b.folder || '').trim();
      // Een werkmap die je net voor deze chat koos, wint van de map die de chat al had.
      const pick = !proj && !!folder && !!b.setFolder;
      // Zonder project of eigen pad: elke chat een eigen map.
      const auto = !pick && (old?.auto || (!folder && !(old && old.folder)));
      if (!proj && !pick && old?.folder && !old.auto) folder = old.folder;  // een bestaande chat blijft in zijn eigen map
      if (auto && !proj) { fs.mkdirSync(root, { recursive: true }); folder = old?.auto ? path.join(root, old.auto) : projects.freshFolder(root, text.split(/\s+/).slice(0, 8).join(' ')); fs.mkdirSync(folder, { recursive: true }); }
      const bad = checkFolder(folder); if (bad) return json({ error: bad }, 400);
      if (given.length) try { given = files.place(dataOf(u.id), given, folder); } catch (e) { return json({ error: 'De bijlage kon niet naar de werkmap: ' + e.message }, 400); }
      const c = old || chats.create(text, proj?.id, u.id);
      if (given.length) c.uploads = [...new Set([...chats.filesOf(c), ...given.map(f => f.id)])];
      c.mode = b.mode === 'chat' ? 'chat' : 'code';
      if (c.folder && c.folder !== folder) c.history = [];
      if (auto && !proj) c.auto = path.basename(folder); else delete c.auto;
      c.folder = folder; c.last = { provider, model: String(b.model), folder, request: text, maxAttempts: Math.max(0, b.maxAttempts | 0), autoRun: !!b.autoRun, lookup: ['uit', 'streng'].includes(b.lookup) ? b.lookup : 'gewoon', mode: c.mode, files: given };
      emitTo(c)({ t: 'request', text, model: c.last.model, ...(given.length ? { files: given } : {}) });
      begin(u, c, c.last);
      if (s.run.request !== text) emitTo(c)({ t: 'note', level: 'warn', text: 'Opgevat als: ' + s.run.request });
      return json({ ok: true, chat: c.id });
    }
    if (url.pathname === '/api/retry') {
      const c = mine(b.chat); if (s.active || !c?.last) return json({ error: 'Nu niet te herhalen.' }, 409);
      if (SERVICE && busy() >= MAX_RUNS) return json({ error: 'Het is nu druk. Probeer het zo opnieuw.' }, 429);
      emitTo(c)({ t: 'again' });
      if (c.auto) fs.mkdirSync(c.folder, { recursive: true });
      // Zelfde run nog in het geheugen: verder bij de mislukte deeltaak. Anders helemaal opnieuw.
      if (s.run?.chat === c) { s.run.instructions = s.p.forChat(c.project); const run = s.run; launch(u, c, () => run.resume()); } else begin(u, c, c.last);
      return json({ ok: true });
    }
    if (url.pathname === '/api/stop') { s.run?.stop(); return json({ ok: true }); }
    if (url.pathname === '/api/approve') { s.run?.approvals.get(b.id)?.(!!b.ok); return json({ ok: true }); }
    if (url.pathname === '/api/open') {
      if (SERVICE || far) return json({ error: 'Gebruik de knop Bestanden.' }, 400);
      const c = mine(b.chat); if (!c?.folder || !fs.existsSync(c.folder)) return json({ error: 'Deze chat heeft nog geen map.' }, 404);
      execFile('explorer.exe', [path.normalize(c.folder)], () => {}); return json({ ok: true });
    }
    if (url.pathname === '/api/rename') { const c = mine(b.chat), t = String(b.title || '').trim().slice(0, 80); if (!c || !t) return json({ error: 'Geen geldige naam.' }, 400); c.title = t; chats.save(c); castState(u.id); return json({ ok: true }); }
    if (url.pathname === '/api/mkdir') {
      if (limited(u) || SERVICE) return json({ error: 'Een map maken kan hier niet.' }, 403);
      const name = String(b.name || '').trim();
      if (!/^[^<>:"/\\|?*\x00-\x1f]{1,100}$/.test(name) || /^\.+$/.test(name) || /[. ]$/.test(name)) return json({ error: 'Kies een gewone mapnaam, zonder tekens als \\ / : * ? " < > |.' }, 400);
      let dir; try { dir = fs.realpathSync(String(b.path || '')); if (!fs.statSync(dir).isDirectory()) throw 0; } catch { return json({ error: 'Deze map bestaat niet.' }, 404); }
      const full = path.join(dir, name); if (fs.existsSync(full)) return json({ error: 'Die map bestaat al.' }, 409);
      try { fs.mkdirSync(full); } catch (e) { return json({ error: 'De map kon niet worden gemaakt: ' + e.code }, 400); }
      return json({ ok: true, path: full });
    }
    if (url.pathname === '/api/delete') { const c = mine(b.chat); if (!c) return json({ error: 'Deze chat bestaat niet meer.' }, 404); if (s.active === c) { s.run?.stop(); await new Promise(r => { const t0 = Date.now(), k = setInterval(() => { if (s.active !== c || Date.now() - t0 > 5000) { clearInterval(k); r(); } }, 50); }); } if (s.run?.chat === c) s.run = null; files.drop(dataOf(u.id), chats.filesOf(c)); chats.remove(c.id); castState(u.id); return json({ ok: true }); }
    if (url.pathname === '/api/prefs') { if (!usable(b.provider, u)) return json({ error: 'Onbekende aanbieder.' }, 400); s.pref.set(b.provider, b); return json({ ok: true }); }
    if (url.pathname === '/api/system') { s.p.setSystem(b.system); castState(u.id); return json({ ok: true }); }
    if (url.pathname === '/api/project/save') {
      const root = rootOf(u.id); fs.mkdirSync(root, { recursive: true });
      const p = s.p.put({ ...b, folder: limited(u) ? '' : b.folder }, root, checkFolder); castState(u.id); return json({ ok: true, id: p.id });
    }
    if (url.pathname === '/api/project/delete') { if (s.active?.project && s.active.project === b.id) return json({ error: 'Stop eerst de opdracht in dit project.' }, 409); chats.release(String(b.id), u.id); s.p.remove(String(b.id)); castState(u.id); return json({ ok: true }); }
    if (url.pathname === '/api/proc/stop') { admin(); procs.stop(String(b.id)); return json({ ok: true }); }
    if (url.pathname === '/api/key') {
      admin();
      if (busy()) return json({ error: 'Stop eerst de lopende opdrachten.' }, 409);
      if (!Object.hasOwn(PROVIDERS, b.provider)) return json({ error: 'Onbekende aanbieder.' }, 400);
      if (b.provider === 'custom' && b.url) setUrl(b.url);
      if ('key' in b) setKey(b.provider, b.key, !!b.save);
      return json({ ok: true });
    }
    if (url.pathname === '/api/bundle') { admin(); setBundle(b.members); return json({ ok: true, bundle: bundle() }); }
    if (url.pathname === '/api/warm') {  // model alvast laden, met dezelfde context als de motor
      if (!u.admin || busy()) return json({ ok: true });
      await only(String(b.model));
      const r = await fetch(OLLAMA + '/api/generate', { method: 'POST', body: JSON.stringify({ model: String(b.model), keep_alive: '15m', stream: false, options: { num_ctx: +(process.env.NUM_CTX || 8192) } }) });
      const free = await vram();
      return json(r.ok ? { ok: true, warn: free !== null && free < 700 ? `Videogeheugen bijna vol (${free} MB vrij), dit kan traag worden.` : '' } : { error: 'Model laden mislukt: ' + (await r.text()).slice(0, 200) });
    }
    // Beheer van accounts.
    if (url.pathname === '/api/admin/open') { admin(); accounts.setOpen(b.open); return json({ ok: true }); }
    if (url.pathname === '/api/admin/invite') { admin(); return json({ ok: true, code: accounts.makeInvite(u.id) }); }
    if (url.pathname === '/api/admin/admin') { admin(); accounts.setAdmin(String(b.id), !!b.admin, u.id); return json({ ok: true }); }
    if (url.pathname === '/api/admin/delete') {
      admin(); const id = String(b.id);
      accounts.remove(id, u.id);
      const st = stores.get(id); if (st) { st.run?.stop(); stores.delete(id); }
      chats.removeOwner(id); fs.rmSync(path.join(dataOf(id), 'bijlagen'), { recursive: true, force: true }); for (const c of clients) if (c.uid === id) c.res.end();
      return json({ ok: true });
    }
    json({ error: 'niet gevonden' }, 404);
  } catch (e) { if (!res.headersSent) json({ error: e.message }, e.code === 403 ? 403 : 500); else res.end(); }
});
// De exe opent zelf de browser. Draait de app al, dan alleen de browser openen.
const browse = () => EXE && !process.env.NO_BROWSER && execFile('cmd', ['/c', 'start', '', `http://127.0.0.1:${PORT}`]);
server.on('error', e => { if (e.code !== 'EADDRINUSE') throw e; console.log(`Poort ${PORT} is al in gebruik, waarschijnlijk draait Stap voor stap al.`); browse(); setTimeout(() => process.exit(0), 1500); });
const drives = () => process.platform === "win32" ? [..."CDEFGHIJKLMNOPQRSTUVWXYZ"].map(l => l + ":\\").filter(d => { try { return fs.statSync(d).isDirectory(); } catch { return false; } }) : ["/"];
const here = req => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) && !req.headers['x-forwarded-for'];
// Van modus wisselen: open verbindingen sluiten en opnieuw luisteren, op het adres dat bij de modus hoort.
function relisten() {
  SERVICE = chosen === 'service'; HOST = hostFor();
  for (const c of clients) c.res.end(); clients.clear();
  server.close(() => { server.listen(PORT, HOST, ready); });
  if (SERVICE) remote.stopTunnel(); else remote.startTunnel(PORT);
  server.closeAllConnections();
}
const ready = () => {
  if (SERVICE) console.log(`Stap voor stap draait als service op http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT} (luistert op ${HOST}).\n` + (accounts.needsSetup() ? 'Er is nog geen account: het eerste account dat je maakt wordt beheerder.\n' : '') + 'Zet hem achter een reverse proxy met https voordat je hem op internet zet.');
  else console.log(`Stap voor stap draait op http://127.0.0.1:${PORT}` + (EXE ? '\nSluit dit venster om te stoppen.' : ''));
  if (!ready.done) browse(); ready.done = true;
};
server.listen(PORT, HOST, ready);
if (!SERVICE) remote.startTunnel(PORT);
// Niets laten rondslingeren als de app sluit.
let closing = false;
const bye = () => { if (closing) return; closing = true; for (const s of stores.values()) { s.run?.stop(); if (s.active) chats.save(s.active); } procs.stopAll(true); process.exit(0); };
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) process.on(s, bye);
