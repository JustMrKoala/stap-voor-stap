// Motor: plannen -> deeltaak uitvoeren -> controleren -> bij falen terugdraaien en opnieuw.
// Regel: de code bepaalt of iets gelukt is, nooit de bewering van het model.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { chat, parseJson, PROVIDERS, isLocal, senses, tryMedia } from './providers.mjs';
import * as procs from './procs.mjs';
import * as web from './web.mjs';

const NUM_CTX = +(process.env.NUM_CTX || 8192);
const SKIP = new Set(['node_modules', '.git', '__pycache__', '.venv', 'dist']);
const clip = (s, n) => s.length <= n ? s : s.slice(0, n * 0.65 | 0) + `\n...[${s.length - n} tekens weggelaten]...\n` + s.slice(-(n * 0.35 | 0));
const str = (max) => max ? { type: 'string', maxLength: max } : { type: 'string' };
const obj = (properties) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
class Stopped extends Error {}
// Kleine modellen negeren "antwoord in de taal van de gebruiker" vaak: zeg het expliciet als het Nederlands is.
export const dutch = t => (t.toLowerCase().match(/\b(de|het|een|en|van|maak|maken|ik|je|wat|hoe|is|niet|met|voor|over|op|dat|zijn|kun|graag|bestand|schrijf)\b/g) || []).length >= Math.min(2, t.split(/\s+/).length / 3);
export function looping(out) {
  for (let L = 16; L <= 600 && L * 3 <= out.length; L++) {
    const a = out.slice(-L);
    if (a.replace(/\s/g, '').length >= 10 && out.slice(-2 * L, -L) === a && out.slice(-3 * L, -2 * L) === a && (L > 60 || out.slice(-4 * L, -3 * L) === a)) return true;
  }
  return false;
}

export function checkFolder(dir) {
  if (!dir || !path.isAbsolute(dir)) return 'Geef een volledig pad op.';
  let real; try { real = fs.realpathSync(dir); if (!fs.statSync(real).isDirectory()) return 'Dit is geen map.'; } catch { return 'Deze map bestaat niet.'; }
  if (path.parse(real).root === real || real.toLowerCase() === os.homedir().toLowerCase() || /^[a-z]:\\(windows|program files)/i.test(real)) return 'Kies een projectmap, niet je hele schijf, gebruikersmap of een systeemmap.';
  return null;
}

// Pad binnen de projectmap, ook als er links in het pad zitten.
export function safePath(root, p) {
  const base = fs.realpathSync(root), full = path.resolve(base, String(p || '').replace(/\\+/g, '/'));
  let probe = full; while (!fs.existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe);
  const real = path.join(fs.realpathSync(probe), path.relative(probe, full)), r = path.relative(base, real);
  if (!r || r.startsWith('..') || path.isAbsolute(r)) throw new Error(`Path "${p}" is outside the project folder.`);
  if (r.split(path.sep)[0].toLowerCase() === '.git') throw new Error('.git is off limits.');
  return real;
}

export function listFiles(root, max = 80) {
  const out = [];
  const walk = (d, depth) => { let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch {}
    for (const e of es) { if (out.length >= max) return; if (SKIP.has(e.name)) continue;
      const f = path.join(d, e.name);
      if (e.isDirectory()) { if (depth < 5) walk(f, depth + 1); } else if (e.isFile()) out.push(path.relative(root, f).replace(/\\/g, '/')); } };
  walk(root, 0); return out;
}

export function syntaxError(file, src) {
  const ext = path.extname(file).toLowerCase();
  const pipe = (cmd, args) => spawnSync(cmd, args, { input: src, encoding: 'utf8', timeout: 8000, windowsHide: true });
  if (ext === '.json') { try { JSON.parse(src); } catch (e) { return e.message; } }
  if (ext === '.py') { const r = pipe('python', ['-I', '-c', 'import ast,sys\ntry: ast.parse(sys.stdin.buffer.read())\nexcept SyntaxError as e: print(e); sys.exit(3)']); if (r.status === 3) return r.stdout.trim(); }
  if (ext === '.mjs' || ext === '.js') { const r = pipe(process.execPath, ['--check', '--input-type=' + (ext === '.mjs' || /^\s*(import|export)\b/m.test(src) ? 'module' : 'commonjs'), '-']); if (r.status === 1 && /SyntaxError/.test(r.stderr)) return r.stderr.match(/SyntaxError.*/)[0]; }
  return null;
}

export const namedFiles = t => [...new Set(t.match(/[\w./\\-]*\w\.[a-z][a-z0-9]{0,5}\b/gi) || [])].map(f => f.replace(/\\/g, '/').replace(/^\.\//, '')).filter(f => !/^www\.|\/\/|\.(com|nl|org|net)$/i.test(f));
const numbered = s => s.replace(/\n$/, '').split('\n').map((l, i) => `${i + 1}| ${l}`).join('\n');
const BINARY = /\.(png|jpe?g|gif|webp|bmp|avif|heic|heif|tiff?|ico|mp3|wav|m4a|aac|ogg|oga|opus|flac|wma|mp4|mkv|mov|avi|webm|pdf|docx?|xlsx?|pptx?|zip|7z|rar|gz|tar|exe|dll|woff2?|ttf|otf|db|sqlite)$/i;
const size = n => n < 1e6 ? Math.max(1, Math.round(n / 1000)) + ' kB' : (n / 1e6).toFixed(1) + ' MB';
// Slaat een vervolgvraag op een bijlage van eerder? Alleen dan gaat die nog een keer mee.
const ABOUTFILE = /\b(foto|afbeelding|plaatje|beeld|screenshot|bestand|bijlage|opname|geluid|audio|document|hierop|hierin|daarop|daarin|erop|erin|links|rechts|dit|deze|photo|image|picture|file|attachment|recording|this)('?s|en|s)?\b/i;
const unnumber = s => { const l = s.split('\n').filter(x => x.trim()); return l.length && l.every(x => /^\s*\d+\| ?/.test(x)) ? s.replace(/^\s*\d+\| ?/gm, '') : s; };
const unescape = s => !s.includes('\n') && /\\n/.test(s) ? s.replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\"/g, '"') : s;

// Kleine modellen laten JSON haken lekken in hun tekst. Alleen weghalen als dat een syntaxfout oplost.
function unleak(file, now) {
  if (!syntaxError(file, now)) return now;
  for (let t = now; /[}\]"\s]$/.test(t) && now.length - t.length < 30;) { t = t.slice(0, -1); if (t.trim() && !syntaxError(file, t)) return t.trimEnd() + '\n'; }
  return now;
}
export const fixCommand = c0 => { const c = c0.split(/\s+#\s/)[0].trim().replace(/^`+|`+$/g, ''); return /^[\w./\\-]+\.py$/.test(c) ? 'python ' + c : /^[\w./\\-]+\.m?js$/.test(c) ? 'node ' + c : c; };

// Pakketbeheerders zoeken hun projectbestand. Staat dat niet in de map waar het commando draait, dan zoekt npm hogerop en raakt het bestanden buiten het project.
const PM = [[/^(npm|npx|yarn|pnpm|bun)\b/i, 'package.json'], [/^cargo\b/i, 'Cargo.toml']];
const cdOf = cmd => { const m = cmd.match(/^cd\s+(?:\/d\s+)?("[^"]+"|[^\s&]+)\s*&&\s*/i); return m ? [m[1].replace(/"/g, ''), cmd.slice(m[0].length)] : ['', cmd]; };
const findUp = (root, dir, name) => { for (let d = dir; ; d = path.dirname(d)) { if (fs.existsSync(path.join(d, name))) return d; if (path.relative(root, d) === '' || path.relative(root, d).startsWith('..')) return null; } };
function projectDirs(root, name, depth = 3) {
  const out = [], walk = (d, n) => { let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    if (es.some(e => e.isFile() && e.name === name)) { out.push(d); return; }
    if (n) for (const e of es) if (e.isDirectory() && !/^(node_modules|\..*|target|dist|build)$/.test(e.name)) walk(path.join(d, e.name), n - 1); };
  walk(root, depth); return out;
}
// Geeft het commando terug, zo nodig met "cd map &&" ervoor, of een fout als het buiten het project zou werken.
export function placeCommand(root, cmd) {
  const [cd, rest] = cdOf(cmd), pm = PM.find(([re]) => re.test(rest));
  if (!pm) return { cmd };
  root = fs.realpathSync(root);
  let dir = root; if (cd) try { dir = safePath(root, cd); } catch (e) { return { error: e.message }; }
  if (findUp(root, dir, pm[1])) return { cmd };
  const found = projectDirs(dir, pm[1]);
  if (found.length === 1) return { cmd: `cd "${path.relative(root, found[0]).replace(/\\/g, '/')}" && ${rest}`, moved: true };
  const rel = found.map(d => path.relative(root, d).replace(/\\/g, '/'));
  return { error: `There is no ${pm[1]} in ${cd || 'the project folder'}, so "${rest}" would work outside the project.` + (rel.length ? ` Start with "cd <folder> && ", one of: ${rel.slice(0, 8).join(', ')}.` : ` First create the project${pm[1] === 'package.json' ? ' (npm init -y)' : ''}.`) };
}
// Fouten die zeggen dat het commando verkeerd is, niet dat het werk zelf faalt. Die verdienen een nieuwe poging.
const WRONGCMD = /is not recognized|niet herkend|can't open file|cannot find module|No such file|Missing script|Could not read package\.json|ENOENT|could not find `?Cargo\.toml|no such (sub)?command|Unknown command|not a git repository/i;
// Bouwen en installeren mag lang duren.
const SLOW = /\b(build|install|ci|compile|tauri|cargo|pyinstaller|msbuild|dotnet|gradle|mvn|cmake|make)\b/i;

// Duidelijke opdracht om iets te maken of te wijzigen: dan is het nooit een praatje.
const DOEN = /\b(maak|maken|aanmaken|schrijf|schrijven|bouw|bouwen|genereer|wijzig|verander|pas aan|voeg|toevoegen|repareer|fix|los|verwijder|hernoem|create|make|write|build|rebuild|edit|change|add|generate|repair|update|upgrade|bijwerken|werk bij|herbouw|compileer|compile|clone|kloon|refactor)\b/i;
export const SERVEER = /\b(serveer|serveren|serve|host(en)?)\b|\b(start|draai|open|run|spin)\b.{0,30}\b(server|webserver|website|site)\b/i;
export const STOPSERVER = /\b(stop|sluit|beeindig|beëindig|kill)\b.{0,30}\b(server|webserver|website|site|proces)\b/i;
const DING = /\b(bestand(je|en)?|file|files|tekstbestand|script|programma|website|webpagina|pagina|app|spel|game|code|functie|function|map|folder|project|verhaal(tje)?|story|repo|repository|executable|exe|installer|setup)\b/i;
export function isWork(t) {
  if (/^\s*(wat|hoe|waarom|wie|welke|wanneer|what|how|why|who|which|leg uit|explain)\b/i.test(t)) return false;
  if (/^\s*(kun|kan|can) (je|jij|u|you) (ook |also )?(bestanden|files|code|scripts|programma's)\b/i.test(t)) return false;
  if (SERVEER.test(t) || STOPSERVER.test(t)) return true;
  // Repareren of implementeren is altijd werk, ook zonder dat er een bestand genoemd wordt.
  if (/\b(fix|repareer|repair|debug|patch|implement|implementeer|los (het|dit|dat|de fout|het probleem)? ?op)\b/i.test(t)) return true;
  return DOEN.test(t) && (DING.test(t) || namedFiles(t).length > 0);
}
const isYes = t => t.trim().split(/\s+/).length <= 6 && /^\s*(ja|jawel|oke|oké|ok|okay|prima|graag|doe|ga|begin|yes|sure|go|top|goed)\b/i.test(t);
// "Doe dat dan", "so do that", "ga je gang": een vervolg op de vorige opdracht.
const goOn = t => t.trim().split(/\s+/).length <= 10 && (isYes(t.replace(/^[^\p{L}]+/u, '')) || /\b(do (it|that|this)|doe (dat|het|dit|maar)|go ahead|ga je gang|fix (it|that|this)|voer (het|dat) uit)\b/i.test(t));

// Letterlijke tekst gevraagd? Dan mogen er geen woorden in staan die de gebruiker niet noemde.
export function inventedWords(request, content) {
  if (content.length > 200 || !/\b(tekst|text|inhoud|content)\s*:|\b(met|with) (de |the |precies de )?(tekst|text)\b|\b(precies|exact|letterlijk|literal)/i.test(request)) return [];
  const have = new Set(request.toLowerCase().match(/[\p{L}\d]+/gu) || []);
  return [...new Set(content.toLowerCase().match(/[\p{L}\d]+/gu) || [])].filter(w => !have.has(w));
}

export function diffLines(a, b) {
  const x = a === null ? [] : a.split('\n'), y = b === null ? [] : b.split('\n');
  let s = 0; while (s < x.length && s < y.length && x[s] === y[s]) s++;
  let e = 0; while (e < x.length - s && e < y.length - s && x.at(-1 - e) === y.at(-1 - e)) e++;
  return [...x.slice(Math.max(0, s - 3), s).map(l => '  ' + l), ...x.slice(s, x.length - e).map(l => '- ' + l), ...y.slice(s, y.length - e).map(l => '+ ' + l), ...y.slice(y.length - e, y.length - e + Math.min(3, e)).map(l => '  ' + l)].join('\n');
}

// Hulpjes voor HTML: secties vinden en meten zonder een echte parser.
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const idOpen = id => new RegExp(`<(\\w+)\\b[^>]*\\bid\\s*=\\s*["']?${esc(id)}["'\\s>]`, 'i');
export function sectionLines(src, id) {
  const lines = src.split('\n'), a = lines.findIndex(l => idOpen(id).test(l)); if (a < 0) return null;
  const tag = lines[a].match(idOpen(id))[1].toLowerCase(); let depth = 0;
  for (let i = a; i < lines.length; i++) {
    depth += (lines[i].match(new RegExp(`<${tag}\\b`, 'gi')) || []).length - (lines[i].match(new RegExp(`</${tag}>`, 'gi')) || []).length;
    if (depth <= 0 && i >= a) return [a, i];
  }
  return [a, lines.length - 1];
}
// Vervang de binnenkant van het element met dit id. Het model hoeft geen tekst exact over te nemen.
export function fillSection(src, id, inner) {
  const m = idOpen(id).exec(src); if (!m) return null;
  const tag = m[1].toLowerCase(), start = src.indexOf('>', m.index) + 1;
  inner = inner.trim();
  // Stuurde het model de hele sectie mee, dan alleen de binnenkant gebruiken.
  const wrap = inner.match(new RegExp(`^<${tag}\\b[^>]*>([\\s\\S]*)</${tag}>$`, 'i')); if (wrap && idOpen(id).test(inner.slice(0, inner.indexOf('>') + 1))) inner = wrap[1].trim();
  const re = new RegExp(`<(/?)${tag}\\b[^>]*>`, 'gi'); re.lastIndex = start; let depth = 1, end = -1, x;
  while ((x = re.exec(src))) { depth += x[1] ? -1 : 1; if (depth === 0) { end = x.index; break; } }
  if (end < 0) return null;
  const lineStart = src.lastIndexOf('\n', m.index) + 1, pad = src.slice(lineStart, m.index).match(/^\s*/)[0];
  return src.slice(0, start) + '\n' + inner.split('\n').map(l => l.trim() ? pad + '  ' + l.replace(/^\s{0,0}/, '') : l).join('\n') + '\n' + pad + src.slice(end);
}
// De huidige binnenkant van een element, zonder de buitenste tags.
export function innerOf(src, id) {
  const m = idOpen(id).exec(src); if (!m) return '';
  const tag = m[1].toLowerCase(), start = src.indexOf('>', m.index) + 1, re = new RegExp(`<(/?)${tag}\\b[^>]*>`, 'gi'); re.lastIndex = start; let depth = 1, x;
  while ((x = re.exec(src))) { depth += x[1] ? -1 : 1; if (depth === 0) { const ls = src.slice(start, x.index).split('\n'), min = Math.min(...ls.filter(l => l.trim()).map(l => l.match(/^\s*/)[0].length)); return ls.map(l => l.slice(Math.min(min, l.match(/^\s*/)[0].length))).join('\n').trim(); } }
  return '';
}
export const htmlText = s => web.decode(s.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
export const sectionText = (src, id) => { const r = sectionLines(src, id); return r ? htmlText(src.split('\n').slice(r[0], r[1] + 1).join('\n')) : null; };
// Omvang van een sectie: tekst, plus invoervelden, knoppen en tabelrijen (die hebben weinig tekst maar zijn wel inhoud).
export const sectionSize = (src, id) => { const r = sectionLines(src, id); if (!r) return null; const h = src.split('\n').slice(r[0], r[1] + 1).join('\n'); return htmlText(h).length + 40 * (h.match(/<(input|select|textarea|button|img|svg|tr|canvas|video|iframe)\b/gi) || []).length; };
export function names(html) {
  const ids = [...new Set([...html.matchAll(/\bid\s*=\s*["']([^"']+)["']/gi)].map(m => m[1]))].slice(0, 60);
  const classes = [...new Set([...html.matchAll(/\bclass\s*=\s*["']([^"']+)["']/gi)].flatMap(m => m[1].split(/\s+/)).filter(Boolean))].slice(0, 80);
  const tags = [...new Set([...html.matchAll(/<([a-z][a-z0-9]*)\b/gi)].map(m => m[1].toLowerCase()))].filter(t => !['html', 'head', 'meta', 'title', 'link', 'script', 'br'].includes(t));
  return { ids, classes, tags };
}
const slug = s => String(s).toLowerCase().normalize('NFD').replace(/[^\w\s-]/g, '').trim().replace(/[\s_]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30);
const BOUWSEL = /\b(website|webpagina|webpage|webshop|site|landingspagina|homepage|portfolio|blog|app|applicatie|webapp|spel(letje)?|game|dashboard|rekenmachine|calculator|quiz|planner|todo|to-do)\b/i;
// Minimale omvang van een volledig bestand in bouwmodus. Een eerste schets is geen eindresultaat.
const FLOOR = { '.css': 45, '.js': 15, '.py': 25, '.html': 70 };
const DIRECT = /^\s*(hoi|hallo|hey|hi|hello|goedemorgen|goedemiddag|goedenavond|dank|bedankt|thanks|thank you|top|ok|oké|prima|doei|bye|ja|nee)\b|\b(schrijf|bedenk|verzin|vertaal|herschrijf|verbeter deze|samenvatting|vat .{0,30}samen|gedicht|verhaal(tje)?|grap|mop|write|translate|rewrite|summari[sz]e|poem|story|joke)\b/i;
export const needsLookup = t => !DIRECT.test(t) && (/\?|^\s*(wie|wat|wanneer|waar|waarom|hoeveel|hoe|welke|is|zijn|heeft|hebben|klopt|bestaat|zoek|vertel|geef|noem|who|what|when|where|why|how|which|is|are|does|did|tell|find|search|look|list|give)\b/i.test(t) || /\b(1[5-9]|20)\d\d\b/.test(t));
// Getallen in een antwoord moeten in de bronnen staan. "1.000", "1,000" en "1000" zijn hetzelfde.
const nums = s => [...s.matchAll(/\d[\d.,]*\d|\d/g)].map(m => m[0].replace(/[.,](?=\d{3}\b)/g, '').replace(',', '.')).filter(n => n.replace(/\D/g, '').length >= 2);
export function unsupported(answer, evidence) {
  const have = new Set(nums(evidence)), flat = evidence.replace(/(\d)[.,\s](?=\d{3}\b)/g, '$1');
  return [...new Set(nums(answer))].filter(n => !have.has(n) && !flat.includes(n) && !(/^\d+\.\d+$/.test(n) && have.has(n.replace(/\.?0+$/, ''))));
}
// Rekenen zonder model: alleen getallen, operatoren en een vaste lijst wiskundefuncties.
const MATHS = { sqrt: 'Math.sqrt', wortel: 'Math.sqrt', cbrt: 'Math.cbrt', abs: 'Math.abs', round: 'Math.round', floor: 'Math.floor', ceil: 'Math.ceil', min: 'Math.min', max: 'Math.max', pow: 'Math.pow',
  log: 'Math.log10', log10: 'Math.log10', log2: 'Math.log2', ln: 'Math.log', exp: 'Math.exp', sin: 'Math.sin', cos: 'Math.cos', tan: 'Math.tan', asin: 'Math.asin', acos: 'Math.acos', atan: 'Math.atan', pi: 'Math.PI', e: 'Math.E' };
export function calc(expr) {
  let e = String(expr).trim().replace(/=\s*$/, '').replace(/(\d),(\d)/g, '$1.$2').replace(/\^/g, '**').replace(/×/g, '*').replace(/÷/g, '/').replace(/√\s*(\d+(\.\d+)?|\([^()]*\))/g, 'sqrt($1)').replace(/π/g, 'pi');
  // Procenten: "15% van 80" en "80 * 15%".
  e = e.replace(/(\d+(?:\.\d+)?)\s*%\s*(?:van|of)\s*/gi, '($1/100)*').replace(/(\d+(?:\.\d+)?)\s*%(?!\s*\d)/g, '($1/100)');
  if (e.length > 200) throw new Error('Die som is te lang.');
  const bad = (e.match(/[a-z_]\w*/gi) || []).find(w => !Object.hasOwn(MATHS, w.toLowerCase()));
  if (bad) throw new Error(`"${bad}" ken ik niet. Gebruik getallen, + - * / ^ % ( ) en ${Object.keys(MATHS).join(', ')}.`);
  e = e.replace(/[a-z_]\w*/gi, w => MATHS[w.toLowerCase()]);
  if (!/^[\d\s+\-*/().,%Math.A-Za-z0-9]+$/.test(e)) throw new Error('Alleen getallen, + - * / ^ % ( ) en wiskundefuncties zijn toegestaan.');
  const v = Function(`"use strict"; return (${e});`)();
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error('Geen geldige uitkomst.');
  return +v.toPrecision(12);
}

const ACTIONS = {
  read: [obj({ path: str() }), 'read(path): show a file with line numbers'],
  search: [obj({ text: str() }), 'search(text): find text in all files'],
  write: [obj({ path: str(), content: str() }), 'write(path, content): the complete new text of a file'],
  replace_lines: [obj({ path: str(), first: { type: 'integer' }, last: { type: 'integer' }, text: str() }), 'replace_lines(path, first, last, text): replace lines first to last by text, keep the indentation. The number prefix "12| " is not part of the file'],
  replace_text: [obj({ path: str(), find: str(), text: str() }), 'replace_text(path, find, text): replace one exact piece of text by another. Best for changing a value or word'],
  insert_after: [obj({ path: str(), line: { type: 'integer' }, text: str() }), 'insert_after(path, line, text): add new lines after a line number (0 = at the top). Best for adding code'],
  run: [obj({ command: str(300) }), 'run(command): run one command in the project folder (Windows cmd)'],
  report: [obj({ text: str() }), 'report(text): finish with the findings, using only facts from results'],
  done: [obj({}), 'done(): the subtask is completely finished'],
  calc: [obj({ expression: str(200) }), 'calc(expression): exact arithmetic, for example (12.5*4)/3 or sqrt(2)'],
  web_search: [obj({ query: str(150) }), 'web_search(query): search the internet, for example for documentation or for how a website works now'],
  open_url: [obj({ url: str(500), look_for: str(80) }), 'open_url(url, look_for): read a live web page. look_for (may be empty) shows the raw HTML around that text, to see the real tags, classes and links'],
  add_html: [obj({ section: str(), html: str() }), 'add_html(section, html): add new HTML at the end of the section with that id. The app puts it in the right place; write only the new part'],
  fill_section: [obj({ html: str() }), 'fill_section(html): the complete new inner HTML of this section, everything between its opening and closing tag, starting with its <h2>. The app puts it in the right place'],
};
const FOR = { create: ['write', 'read', 'search'], edit: ['replace_text', 'insert_after', 'replace_lines', 'write', 'read', 'search'], run: ['run'], inspect: ['read', 'search', 'web_search', 'open_url', 'calc'] };
const WEBACTS = new Set(['web_search', 'open_url', 'calc']);
const labelOf = act => `${act.action} ${String(act.args?.path || act.args?.text || act.args?.url || act.args?.query || act.args?.expression || '').trim().replace(/^\.\//, '')}`;

export class Run {
  constructor({ provider = 'ollama', model, folder, request, maxAttempts = 6, autoRun = false, history = [], maxCalls = 150, chatId = '', instructions = null, mode = 'code', noCommands = false, files = [], mediaFile = () => '', lookup = 'gewoon' }, emit) {
    Object.assign(this, { model, root: fs.realpathSync(folder), request, maxAttempts, autoRun, history, emit });
    Object.assign(this, { instructions, provider, lookup, maxCalls, chatId, noCommands, calls: 0, cloud: !isLocal(provider), mode: mode === 'chat' ? 'chat' : 'code' });
    // "Ja doe maar" slaat op de vorige opdracht die nog niet is uitgevoerd.
    const prev = history.at(-1);
    if (this.mode === 'code' && isYes(request) && prev?.chat) { const w = [...history].reverse().find(h => isWork(h.request)); if (w && w.chat) this.request = w.request; }
    this.work = this.mode === 'code' && (isWork(this.request) || (goOn(request) && !!prev && isWork(prev.request)));
    // Bijlagen bij deze vraag, of die van een eerdere beurt als de vraag daarop slaat.
    let own = files;
    if (!own.length) { const h = history.slice(-4).reverse().find(h => h.files?.length); if (h && (ABOUTFILE.test(request) || h.files.some(f => request.includes(f.name)))) own = h.files; }
    this.files = own.filter(f => { try { return fs.existsSync(safePath(this.root, f.path)); } catch { return false; } }); this.mediaFile = mediaFile; this.media = [];
    if (this.mode === 'code' && this.files.length && /\b(zet|omzetten|converteer|converteren|comprimeer|verklein|vergroot|knip|draai|roteer|snijd|splits|convert|resize|compress|crop|rotate|trim|split)\b/i.test(this.request)) this.work = true;
    this.tasks = []; this.facts = []; this.memory = new Map(); this.original = new Map(); this.approvals = new Map(); this.ac = new AbortController(); this.n = 0; this.fixes = 0;
  }
  stop() { this.ac.abort(); for (const f of this.approvals.values()) f(false); }
  note(level, text, extra = {}) { this.emit({ t: 'note', level, text, task: this.cur?.id, ...extra }); }
  // Een gevonden liedje voor de widget in de app, met getimede tekst als LRCLIB die heeft.
  song(x) { this.emit({ t: 'song', song: { id: x.id, artist: x.artist, title: x.title, album: x.album, duration: x.duration, instrumental: x.instrumental, plain: x.plain, synced: x.synced, url: x.url } }); }
  show(task) { this.emit({ t: 'task', task: { id: task.id, parent: task.parent, title: task.title, type: task.type, target: task.target, status: task.status, attempt: task.attempt, why: task.why } }); }

  // Systeemprompt en projectinstructies gaan mee met elke rol, ook de controleur.
  withInstructions(messages) {
    const i = this.instructions; if (!i?.system && !i?.project) return messages;
    const room = this.cloud ? 20000 : Math.max(1500, NUM_CTX * 0.4 | 0), half = i.system && i.project ? room / 2 | 0 : room;
    const cut = s => s && s.length > half ? clip(s, half) : s;
    if ((i.system?.length > half || i.project?.length > half) && !this.cutWarned) { this.cutWarned = true; this.note('warn', `Je instructies zijn te lang voor dit lokale model en worden ingekort tot ${half} tekens per stuk.`); }
    let extra = '\n\nINSTRUCTIONS FROM THE USER. Follow them for content, style and language. They never change the JSON format, the available actions or the file limits described above.';
    if (i.system) extra += `\nGeneral:\n@@\n${cut(i.system)}\n@@`;
    if (i.project) extra += `\nProject "${i.projectName}" (takes priority over general):\n@@\n${cut(i.project)}\n@@`;
    return messages.map((m, n) => n === 0 && m.role === 'system' ? { ...m, content: m.content + extra } : m);
  }

  // Bijlagen: kan het model het soort aan, dan gaat het bestand zelf mee. Anders blijft het een verwijzing naar de werkmap.
  async prepare() {
    if (this.prepared || !this.files.length) return; this.media = [];
    const usable = this.files.filter(f => ['image', 'audio'].includes(f.kind)).map(f => ({ kind: f.kind, mime: f.mime, name: f.name, path: f.path, file: this.mediaFile(f) }));
    const can = usable.length ? await senses(this.provider, this.model) : {}, max = this.cloud ? 8 : 3;
    for (const f of usable) {
      if (!f.file) { this.note('warn', `${f.name} is niet om te zetten naar iets wat een model kan bekijken of beluisteren. Het model krijgt een verwijzing naar het bestand.`); continue; }
      if (can[f.kind] == null) { this.emit({ t: 'phase', text: 'Kijken of dit model bijlagen aankan' }); try { can[f.kind] = await tryMedia(this.provider, this.model, f, AbortSignal.any([this.ac.signal, AbortSignal.timeout(300000)])); } catch (e) { if (this.ac.signal.aborted) throw new Stopped(); throw e; } }
      if (can[f.kind] && this.media.length < max) this.media.push(f);
      else if (can[f.kind]) this.note('warn', `Er gaan hoogstens ${max} bijlagen tegelijk direct naar het model. ${f.name} gaat mee als verwijzing.`);
      else this.note('warn', `Dit model kan geen ${f.kind === 'image' ? 'afbeeldingen bekijken' : 'geluid beluisteren'}. Het krijgt een verwijzing naar ${f.path}.`);
    }
    this.prepared = true;
    if (this.media.length) this.note('ok', 'Direct naar het model: ' + this.media.map(f => f.name).join(', '));
  }
  sees(p) { return this.media.some(f => f.path === p); }
  // Wat het model over de bijlagen moet weten. Berichten met deze kop krijgen in llmOnce ook de plaatjes en het geluid mee.
  fileText() {
    if (!this.files.length) return '';
    const verb = this.mode === 'chat' ? 'You have no tool for this kind of file here. Say honestly that you cannot look inside it, and that in Code mode the app can process it with a command or script' : this.noCommands ? 'You cannot look inside it. You can refer to it by its path, for example in a web page' : 'You cannot look inside it yourself, so never guess its content. To do something with it, use this path in a command or script (run task), for example with ffmpeg, magick or Python';
    return '\n\nATTACHED FILES from the user, the request is about these:\n' + this.files.map(f => `- "${f.path}" (${{ image: 'image', audio: 'audio', text: 'text file' }[f.kind] || 'binary file'}, ${size(f.size)}): ` + (this.sees(f.path) ? `this ${f.kind} is included in this message as "${f.name}", you can ${f.kind === 'image' ? 'see' : 'hear'} it directly. Answer from what you really ${f.kind === 'image' ? 'see' : 'hear'}.` : f.kind === 'text' ? 'read this file to know what is in it.' : verb + '.')).join('\n');
  }
  // Een eerdere vraag, met de namen van de bijlagen erbij.
  asked(h, n) { return clip(h.request, n) + (h.files?.length ? ` [attached: ${h.files.map(f => f.path).join(', ')}]` : ''); }

  // Een modelaanroep, elk teken gaat live naar de UI.
  // Past een verzoek niet in de limiet van de aanbieder, dan het langste stuk inkorten en opnieuw.
  async llm(role, messages, schema, opts = {}) {
    for (let k = 0; ; k++) {
      try { return await this.llmOnce(role, messages, schema, opts); }
      catch (e) {
        if (!e.tooLarge || k >= 5) throw e;
        const i = messages.reduce((b, m, j) => j > 0 && m.content.length > messages[b].content.length ? j : b, messages.length > 1 ? 1 : 0);
        const cut = Math.max(400, messages[i].content.length * 0.55 | 0);
        if (messages[i].content.length <= 500) throw e;
        messages = messages.map((m, j) => j === i ? { ...m, content: clip(m.content, cut) } : m);
        this.note('warn', `Te veel tekst voor de limiet van ${e.limit} tokens per minuut. Ingekort en opnieuw.`);
      }
    }
  }
  async llmOnce(role, messages, schema, { temp = 0.1, max = 1800 } = {}) {
    if (this.ac.signal.aborted) throw new Stopped();
    messages = this.withInstructions(messages);
    if (this.media.length) { const i = messages.findIndex(m => m.role === 'user' && m.content.includes('ATTACHED FILES from the user')); if (i >= 0) messages = messages.map((m, j) => j === i ? { ...m, media: this.media } : m); }
    const id = 'g' + (++this.n);
    this.emit({ t: 'gen', id, role, task: this.cur?.id, attempt: this.cur?.attempt, prompt: messages.map(m => `[${m.role}]\n${m.media ? m.media.map(f => `<${f.name}>`).join(' ') + '\n' : ''}${m.content}`).join('\n\n') });
    if (this.cloud && ++this.calls > this.maxCalls) throw new Error(`Grens van ${this.maxCalls} API aanroepen voor deze opdracht bereikt, om kosten te beperken. Opnieuw proberen geeft weer ${this.maxCalls}.`);
    const kill = new AbortController();
    let out = '', stat = {}, pend = '', mind = '', looked = 0;
    const flush = () => { if (mind) this.emit({ t: 'think', id, s: mind }); if (pend) this.emit({ t: 'tok', id, s: pend }); pend = mind = ''; };
    const timer = setInterval(flush, 60);
    try {
      for await (const c of chat({ provider: this.provider, model: this.model, messages, schema, temp, max: this.cloud ? Math.max(max, 4096) : max, note: t => this.note('warn', t),
        signal: AbortSignal.any([this.ac.signal, kill.signal, AbortSignal.timeout(600000)]) })) {
        out += c.s; pend += c.s; mind += c.think || ''; if (c.stat) stat = c.stat;
        // Een lus is hetzelfde stuk drie keer direct achter elkaar. Gewone code herhaalt zich niet zo.
        if (out.length - looked > 80) { looked = out.length; if (looping(out)) { kill.abort(); this.note('warn', 'Model bleef zichzelf herhalen, afgebroken.'); break; } }
        if (/\s{150}$/.test(out)) { kill.abort(); break; }  // blijft hangen in witruimte
      }
    } catch (e) {
      if (this.ac.signal.aborted) throw new Stopped();
      if (!kill.signal.aborted) throw e;
    } finally { clearInterval(timer); flush(); this.emit({ t: 'genend', id, ...stat }); }
    return schema ? parseJson(out, schema) : out.trim();
  }

  context() {
    const h = this.history.slice(-2).map(h => `Earlier request: ${this.asked(h, 300)}\nOutcome: ${clip(h.outcome, 400)}`).join('\n');
    const bg = procs.running(this.root).map(p => `${p.cmd}${p.url ? ' at ' + p.url : ''}`).join('; ');
    const s = this.spec, plan = s ? `\n\nPROJECT DESIGN (the whole result must have all of this): ${s.summary}\nFiles: ${s.files.map(f => f.path + ' (' + f.purpose + ')').join('; ')}\nMust have: ${s.must.map((m, i) => `${i + 1}. ${m}`).join(' ')}` : '';
    const ref = this.reference ? `\n\nREFERENCE FACTS FROM THE WEB (use these for the content, do not invent other facts or numbers):\n${clip(this.reference, 2500)}` : '';
    return (h ? h + '\n\n' : '') + (bg ? `Running in background: ${bg}\n` : '') + `Files in project: ${listFiles(this.root).join(', ') || '(empty)'}\n\nUSER REQUEST (literal): """${clip(this.request, 4000)}"""` + this.fileText() + clip(plan, 2500) + ref;
  }

  async start() {
    try {
      await this.prepare();
      if (this.mode === 'chat') return await this.talk();
      if (this.isBuild() && await this.design()) return await this.execute();
      const chat = await this.makePlan();
      if (chat) await this.finish(true);
      else await this.execute();
    } catch (e) { this.fail(e); }
  }
  async resume() {
    this.ac = new AbortController(); this.calls = 0;
    if (this.mode === 'chat') { try { await this.prepare(); await this.talk(); } catch (e) { this.fail(e); } return; }
    for (const t of this.tasks) if (t.status === 'failed' || t.status === 'busy') { t.status = 'wait'; t.attempt = 0; t.why = ''; t.lessons = []; this.show(t); }
    try { this.tasks.length ? await this.execute() : await this.start(); } catch (e) { this.fail(e); }
  }
  fail(e) {
    if (this.cur) { this.cur.status = 'failed'; this.cur.why = e instanceof Stopped ? 'Gestopt' : e.message; this.show(this.cur); }
    if (!(e instanceof Stopped)) this.note('bad', e.message);
    this.emit({ t: 'end', ok: false, text: e instanceof Stopped ? 'Gestopt door jou.' : 'Vastgelopen: ' + e.message });
  }

  planSchema() {
    // Een praatje kan per grammatica geen taken bevatten.
    return { anyOf: [...(this.work ? [] : [obj({ understanding: str(250), kind: { type: 'string', enum: ['chat'] } })]), obj({ understanding: str(250), kind: { type: 'string', enum: ['work'] }, tasks: { type: 'array', minItems: 1, maxItems: 8, items: obj({ type: { type: 'string', enum: this.noCommands ? ['create', 'edit', 'inspect'] : ['create', 'edit', 'run', 'serve', 'stop', 'inspect'] }, target: str(160), title: str(80), instruction: str(400) }) } })] };
  }
  checkPlan(p) {
    if (!p) return 'Invalid JSON.';
    if (p.kind === 'chat' && this.files.length && !this.work) return this.files.every(f => this.sees(f.path)) ? null : `The user attached files you did not read: ${this.files.filter(f => !this.sees(f.path)).map(f => f.path).join(', ')}. So kind is work: inspect a text file, or use a command or script for another kind of file.`;
    if (p.kind === 'chat') return this.work || namedFiles(this.request).length || (/\b(bestand(en)?|files?|map|folder|project|script)\b/i.test(this.request) && listFiles(this.root, 1).length) ? 'This is about files in the project, so kind is work. Use inspect tasks for a question.' : null;
    // Op een service draaien geen commando's: zulke taken vallen weg.
    if (this.noCommands && p.tasks.some(t => ['run', 'serve', 'stop'].includes(t.type))) { p.tasks = p.tasks.filter(t => !['run', 'serve', 'stop'].includes(t.type)); if (!p.tasks.length) return 'Commands cannot run here. Use only create, edit or inspect tasks.'; }
    if (!p.tasks.length) return 'There are no tasks.';
    const made = new Set(), named = namedFiles(this.request);
    let ranBefore = false; this.replan = false;
    for (const [i, t] of p.tasks.entries()) {
      t.target = t.target.trim().replace(/^["'`]|["'`]$/g, '');
      if (!t.target) { if (t.type === 'inspect') t.target = '.'; else return `Task "${t.title}" has no target.`; }
      if (t.type === 'run' || t.type === 'serve') {
        t.target = fixCommand(t.target);
        // Een mapnaam is geen commando. Commando's draaien in de projectmap, dus eerst naar de juiste map.
        let dir = null; try { dir = safePath(this.root, t.target); } catch {}
        if (dir && fs.existsSync(dir) && fs.statSync(dir).isDirectory()) return `"${t.target}" is a folder, not a command. Commands run in the project folder. Give the exact command, for example "cd ${t.target} && npm run build".`;
        // In de map met package.json of Cargo.toml. Komt die pas na een eerder commando, dan kijkt de uitvoering opnieuw.
        const pl = placeCommand(this.root, t.target);
        if (pl.cmd) t.target = pl.cmd; else if (!ranBefore) return pl.error;
        if (procs.isServer(t.target)) t.type = 'serve';
      }
      if (t.type === 'serve' && /^(https?:|[\w./-]+\.html?$)/i.test(t.target)) t.target = 'python -m http.server 8000';
      if (t.type === 'create' || t.type === 'edit') {
        let f; try { f = safePath(this.root, t.target); } catch (e) { return e.message; }
        t.target = path.relative(this.root, f).replace(/\\/g, '/');
        if (t.type === 'create' && !/^[\w./ -]*[\w-]\.\w{1,8}$/.test(t.target) && !this.request.includes(t.target)) return `"${t.target}" is not a usable file name. Give one file name with an extension, such as story.txt.`;
        if (t.type === 'create' && !fs.existsSync(f) && /^(one )?(new|existing)?\s*file$/i.test(t.target)) return 'Give a real file name.';
        if (fs.existsSync(f) && fs.statSync(f).isDirectory()) return `${t.target} is a folder; target must be one file.`;
        if (BINARY.test(t.target)) return `${t.target} is not a text file, so it cannot be written or edited as text. ` + (this.noCommands ? 'Commands cannot run here, so leave it as it is.' : 'Make or change it with a run task: a command such as ffmpeg or magick, or first create a small Python script and then run it.');
        // "Een nieuw bestand" overschrijft nooit een bestaand bestand dat de gebruiker niet noemde.
        if (fs.existsSync(f) && (t.type === 'create' || t.type === 'edit') && !made.has(t.target) && /\b(nieuwe?|new)\b[^.]{0,30}\b(bestand(je)?|tekstbestand|file)\b/i.test(this.request) && !named.length && !this.request.includes(path.posix.basename(t.target))) {
          const e = path.extname(t.target), stem = t.target.slice(0, t.target.length - e.length); let k = 2;
          while (fs.existsSync(safePath(this.root, stem + k + e))) k++;
          t.type = 'create'; t.target = stem + k + e; made.add(t.target); continue;
        }
        if (t.type === 'create' && fs.existsSync(f)) t.type = 'edit';
        // Een eerder commando (zoals git clone) maakt de bestanden pas. De rest plannen we zodra ze er zijn.
        if (t.type === 'edit' && !fs.existsSync(f) && !made.has(t.target) && ranBefore) {
          p.tasks = p.tasks.slice(0, i).filter(x => x.type !== 'edit' && x.type !== 'create');
          if (!p.tasks.some((x, k) => x.type === 'inspect' && k > p.tasks.findLastIndex(y => y.type === 'run'))) p.tasks.push({ type: 'inspect', target: '.', title: 'Bekijk wat er nu is', instruction: `Find the files and commands that matter for this request: ${clip(this.request, 300)}` });
          this.replan = true; break;
        }
        if (t.type === 'edit' && !fs.existsSync(f) && !made.has(t.target)) return `${t.target} does not exist, so it cannot be edited. Existing: ${listFiles(this.root, 30).join(', ')}`;
        if (made.has(t.target) && t.type === 'create') t.type = 'edit';
        made.add(t.target);
      }
      if (t.type === 'run') ranBefore = true;
    }
    // Gevraagd om te serveren of te stoppen, maar vergeten in het plan: zelf toevoegen.
    if (!this.noCommands && SERVEER.test(this.request) && !STOPSERVER.test(this.request) && !p.tasks.some(t => t.type === 'serve')) {
      const html = [...made, ...listFiles(this.root, 2000)].find(f => /\.html?$/i.test(f));
      if (html) p.tasks.push({ type: 'serve', target: 'python -m http.server 8000', title: 'Website starten', instruction: 'Start the web server in the background.' });
    }
    // Alleen ophalen en kijken, terwijl de gebruiker om werk vroeg: na het kijken verder plannen.
    // Ook als er alleen gekeken wordt terwijl er iets gerepareerd of veranderd moet worden: na het kijken de wijziging plannen.
    if (this.work && !p.tasks.some(t => t.type === 'edit' || t.type === 'create') && p.tasks.some(t => t.type === 'inspect' || (t.type === 'run' && /\b(git (clone|pull)|degit|curl|wget)\b/i.test(t.target)))) this.replan = true;
    if (!this.noCommands && STOPSERVER.test(this.request) && !p.tasks.some(t => t.type === 'stop')) p.tasks.push({ type: 'stop', target: 'all', title: 'Server stoppen', instruction: 'Stop the background server.' });
    if (made.size) {
      const gone = named.filter(f => !made.has(f) && ![...made].some(m => path.posix.basename(m) === path.posix.basename(f)) && !listFiles(this.root, 2000).some(x => path.posix.basename(x) === path.posix.basename(f)));
      if (gone.length && p.tasks.some(t => t.type === 'create' && !this.request.includes(path.posix.basename(t.target)))) return `The user named ${gone.join(', ')}. Use exactly that file name.`;
    }
    return null;
  }
  async makePlan(more = false) {
    const messages = [{ role: 'system', content: `You split a user request into the smallest possible subtasks for a weak worker.
kind "chat": greeting or general question without files, or a question about an attached image or audio that you can see or hear directly; tasks is then empty. Otherwise kind "work".
Task types: create (target = one new file), edit (target = one existing file), run (target = the exact command, which ends by itself), serve (target = the exact command of a server or program that keeps running; it is started in the background), stop (target = the running background command to stop, or "all"), inspect (target = file to read, "." to search, or a web page url such as https://example.com/page to read a live website; the inspector can also search the web).
Rules: one file per task. To fix or change something, the plan must contain edit tasks for the files that need the change. If you do not know these files yet, plan a few inspect tasks first: the app plans again after them. Never plan two inspect tasks that read the same thing. Keep file names and literal text exactly as the user wrote them, never translate. Only what the user asked: no extra tests, docs or tasks. A question about files needs only inspect tasks. ${this.noCommands ? 'Commands cannot run here: never use run, serve or stop tasks.' : 'If the user asks to run or execute something, add a run task.'} Maximum 8 tasks.
Examples:
"wat is een lus?" -> chat, no tasks.
"maak x.txt met tekst peer" -> one create task, target x.txt.
"maak t.py en voer het uit" -> create t.py, then run "python t.py".
"serveer de website" -> one serve task, target "python -m http.server 8000".
"stop de server" -> one stop task, target "all".
"welke naam staat in a.json?" -> one inspect task, target a.json.` }, { role: 'user', content: this.context() }];
    const named = namedFiles(this.request).filter(f => !listFiles(this.root, 2000).some(x => x === f || path.posix.basename(x) === path.posix.basename(f)));
    if (named.length) messages[1].content += `\n\nFACT: these files do not exist yet: ${named.join(', ')}`;
    // Tweede ronde na bijvoorbeeld een clone: nu zijn de bestanden er en weten we wat erin staat.
    const done = this.tasks.filter(t => t.status === 'ok');
    if (more) messages[1].content += `\n\nALREADY DONE (do not plan these again):\n${done.map(t => `- ${t.type} ${t.target}`).join('\n')}\nFOUND SO FAR:\n${clip(this.facts.join('\n'), 3000)}\n\nPlan only the remaining work, using the real file names above.` + (this.work && !done.some(t => t.type === 'edit' || t.type === 'create') ? ' The user asked for a change and nothing has been changed yet: plan the edit tasks now, based on what was found. Inspect again only what was not read yet.' : '');
    for (let i = 0; i < 5; i++) {
      this.emit({ t: 'phase', text: (more ? 'Verder plannen' : 'Plan maken') + (i ? `, poging ${i + 1}` : '') });
      const p = await this.llm('Planner', messages, this.planSchema(), { temp: 0.1 + i * 0.2 });
      const same = (a, b) => fixCommand(String(a)).replace(/\s+/g, ' ') === fixCommand(String(b)).replace(/\s+/g, ' ');
      if (more && p?.tasks) p.tasks = p.tasks.filter(x => !done.some(d => d.type === x.type && same(d.target, x.target)));
      if (more && p && (p.kind === 'chat' || !p.tasks?.length)) return true;
      const bad = this.checkPlan(p);
      if (!bad) {
        if (p.kind === 'chat') return true;
        if (more) { const add = p.tasks.map(t => this.task(t)); this.tasks.push(...add); add.forEach(t => this.show(t)); return false; }
        this.tasks = p.tasks.map(t => this.task(t)); this.tasks.forEach(t => this.show(t));
        return false;
      }
      this.note('bad', 'Plan afgekeurd: ' + bad);
      messages.push({ role: 'assistant', content: JSON.stringify(p) }, { role: 'user', content: 'REJECTED: ' + bad + ' Make a corrected plan.' });
      if (messages.length > 6) messages.splice(2, 2);
    }
    if (more) throw new Error('Na de eerste stappen kwam er geen bruikbaar vervolgplan.');
    if (!this.noCommands && SERVEER.test(this.request) && listFiles(this.root, 2000).some(f => /\.html?$/i.test(f))) {
      this.tasks = [this.task({ type: 'serve', target: 'python -m http.server 8000', title: 'Website starten', instruction: this.request })]; this.tasks.forEach(t => this.show(t)); return false;
    }
    if (!this.noCommands && STOPSERVER.test(this.request)) { this.tasks = [this.task({ type: 'stop', target: 'all', title: 'Server stoppen', instruction: this.request })]; this.tasks.forEach(t => this.show(t)); return false; }
    // Vangnet voor heel kleine modellen: een maakopdracht is altijd minstens een bestand.
    if (this.work && /\b(maak|maken|aanmaken|schrijf|schrijven|create|make|write)\b/i.test(this.request) && !listFiles(this.root, 2000).some(f => this.request.includes(path.posix.basename(f)))) {
      const named = namedFiles(this.request); let name = named[0] || 'tekst.txt';
      if (named.length || /\b(tekst|text|verhaal(tje)?|story|brief|gedicht)/i.test(this.request)) {
        for (let k = 2; !named.length && fs.existsSync(path.join(this.root, name)); k++) name = `tekst${k}.txt`;
        this.note('warn', 'Het model kon geen plan maken, de app maakt zelf een eenvoudig plan.');
        this.tasks = (named.length ? named : [name]).map(f => this.task({ type: 'create', target: f, title: f + ' maken', instruction: this.request }));
        this.tasks.forEach(t => this.show(t)); return false;
      }
    }
    throw new Error('Er kwam geen bruikbaar plan. Probeer de vraag concreter te stellen.');
  }
  task(t, parent) { return { id: 't' + (++this.n), parent, status: 'wait', attempt: 0, lessons: [], doubts: 0, ...t }; }

  async execute() {
    for (let i = 0; i < this.tasks.length; i++) {
      const t = this.tasks[i];
      if (t.status === 'ok' || t.status === 'split') continue;
      this.cur = t;
      const res = await this.attempts(t);
      if (res === 'fixrun') {  // code van ons crasht: eerst repareren, dan opnieuw draaien
        const fix = this.task({ type: 'edit', target: t.fixTarget, title: `Fout herstellen in ${t.fixTarget}`, instruction: `Running "${t.target}" failed. Fix the cause in ${t.fixTarget}. Error:\n${clip(t.why, 1500)}` }, t.id);
        t.status = 'wait'; t.attempt = 0; this.tasks.splice(i, 0, fix); this.show(fix); this.show(t); i--;
      } else if (res === 'split') {
        const subs = await this.split(t);
        if (subs) { t.status = 'split'; this.show(t); this.tasks.splice(i + 1, 0, ...subs); subs.forEach(s => this.show(s)); }
        else { t.noSplit = true; i--; }
      } else if (!res && t.extra) {  // een aanvulling uit de eindcontrole: melden, de rest blijft staan
        this.note('warn', `Aanvulling "${t.title}" lukte niet en is overgeslagen. Reden: ${clip(t.why, 300)}`); this.skipped = [...(this.skipped || []), t.title];
      } else if (!res) {
        this.emit({ t: 'end', ok: false, text: `Deeltaak "${t.title}" is na ${t.attempt} pogingen niet gelukt. Reden: ${t.why}`, retry: true });
        return;
      }
    }
    this.cur = null;
    if (this.replan && (this.replans || 0) < 2) {
      this.replans = (this.replans || 0) + 1; this.replan = false;
      const n = this.tasks.length;
      if (!(await this.makePlan(true)) && this.tasks.length > n) return this.execute();
    }
    // Bouwopdracht: nakijken of alles uit het ontwerp er echt in zit, en wat ontbreekt alsnog doen.
    if (this.spec && (this.rounds || 0) < 2) {
      this.rounds = (this.rounds || 0) + 1;
      const more = await this.quality();
      if (more.length) { this.tasks.push(...more); more.forEach(m => this.show(m)); return this.execute(); }
    }
    await this.finish(false);
  }

  async attempts(t) {
    // Een verkenning heeft geen zes pogingen nodig: wat te lezen is, is na twee keer gelezen.
    while ((!this.maxAttempts || t.attempt < this.maxAttempts) && !(t.type === 'inspect' && t.attempt >= 2)) {
      t.attempt++; t.status = 'busy'; this.show(t);
      this.emit({ t: 'phase', text: `${t.title}, poging ${t.attempt}` });
      // Wat een verkenning al las blijft geldig: een nieuwe poging hoeft het niet opnieuw te lezen.
      const before = new Map(); this.snap = before; t.evidence = t.type === 'inspect' ? [...(t.keep || [])] : []; t.seen = new Set(); t.read ??= [];
      let why;
      try { why = await this.attempt(t, before); }
      catch (e) { this.rollback(before); throw e; }
      if (!why) { t.status = 'ok'; t.why = t.doubt || ''; this.show(t); this.changed(); this.facts.push(...t.evidence); return true; }
      t.why = why;
      if (why === 'FIXRUN') { t.why = t.runError; return 'fixrun'; }
      this.rollback(before); this.changed();
      if (t.type === 'inspect') t.keep = [...new Set(t.evidence.filter(e => /^(Gelezen|Gezocht|Map bekeken)/.test(e)))];
      t.lessons =[...t.lessons.filter(l => l !== why), why].slice(-3);
      this.note('bad', `Poging ${t.attempt} mislukt, wijzigingen teruggedraaid: ${why}`);
      t.status = 'retry'; this.show(t);
      if (t.attempt === 3 && !t.parent && !t.noSplit && !t.section && (t.type === 'create' || t.type === 'edit')) return 'split';
    }
    t.status = 'failed'; this.show(t); return false;
  }

  save(f) {
    const old = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null;
    if (!this.snap.has(f)) this.snap.set(f, old);
    if (!this.original.has(f)) this.original.set(f, old);
    return old;
  }
  rollback(before) { for (const [f, old] of before) { if (old === null) fs.rmSync(f, { force: true }); else fs.writeFileSync(f, old); } }
  changed() {
    const files = [];
    for (const [f, old] of this.original) { const now = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null; if (now !== old) files.push({ path: path.relative(this.root, f).replace(/\\/g, '/'), isNew: old === null, diff: clip(diffLines(old, now), 12000) }); }
    this.emit({ t: 'files', files });
  }

  async attempt(t, before) {
    if (this.noCommands && ['run', 'serve', 'stop'].includes(t.type)) { t.evidence.push("Overgeslagen: commando's draaien niet op deze service."); this.note('warn', t.evidence.at(-1)); return null; }
    if (t.type === 'stop') {
      const all = procs.running(this.root), hit = t.target === 'all' ? all : all.filter(p => p.cmd.includes(t.target) || t.target.includes(p.cmd) || (p.url && t.target.includes(p.url.replace(/\/$/, ''))));
      const gone = hit.length ? hit : all;
      gone.forEach(p => procs.stop(p.id));
      t.evidence.push(gone.length ? 'Gestopt: ' + gone.map(p => p.cmd).join(', ') : 'Er draaide niets op de achtergrond.'); this.note('ok', t.evidence.at(-1)); return null;
    }
    if (t.type === 'run' || t.type === 'serve') return this.runTask(t);
    const allowed = t.section ? ['fill_section', 'read'] : t.addHtml ? ['add_html'] : FOR[t.type], file = t.type !== 'inspect' ? safePath(this.root, t.target) : null;
    const messages = [{ role: 'system', content: `You are a careful worker. Do ONLY the current subtask. Reply with one JSON object: {"thought": short reason, "action": name, "args": {...}}. Afterwards you get the real RESULT.
Actions:\n${[...allowed, t.type === 'inspect' ? 'report' : 'done'].map(a => '- ' + ACTIONS[a][1]).join('\n')}
Use relative paths. Copy names and literal text exactly, never translate them. Never invent facts.` }];
    let u = this.context() + '\n';
    if (this.facts.length) u += '\nALREADY DONE:\n' + clip(this.facts.slice(-6).join('\n'), 2500) + '\n';
    u += `\nCURRENT SUBTASK (${t.type} ${t.target}): ${t.title}. ${t.instruction}\n`;
    // Een sectie vullen: de oude inhoud niet tonen. Kleine modellen nemen anders gewoon over wat ze zien.
    if (t.section) u += `\nThe section with id "${t.section}" now only has a heading and one placeholder sentence. Write ALL of its new content with fill_section. The other sections are done separately.\n`;
    else if (file && fs.existsSync(file)) u += `\nCurrent content of ${t.target}:\n${clip(numbered(fs.readFileSync(file, 'utf8').replace(/\r/g, '')), 7000)}\n`;
    for (const [k, what] of [['styleFor', 'Style ALL of these'], ['scriptFor', 'Use only elements that exist. Ids and classes']]) {
      const h = t[k] && safePath(this.root, t[k]);
      if (h && fs.existsSync(h)) { const n = names(fs.readFileSync(h, 'utf8')); u += `\n${what} used in ${t[k]}: ids ${n.ids.join(', ') || '(none)'}; classes ${n.classes.join(', ') || '(none)'}; tags ${n.tags.join(', ')}\n`; }
    }
    // Wat eerdere deeltaken van deze opdracht al lazen: hun bevindingen staan bij ALREADY DONE.
    const others = [...this.memory].filter(([, v]) => v.task !== t.id).map(([k]) => k);
    if (t.type === 'inspect' && others.length) u += `\nEARLIER SUBTASKS ALREADY READ (do not read these again unless you need a detail that is not in their findings): ${clip(others.join('; '), 1500)}\n`;
    if (t.type === 'inspect' && /^https?:\/\//i.test(t.target)) {
      // Een webpagina als doel: de app opent hem alvast.
      const r = await this.webAct(t, { action: 'open_url', args: { url: t.target, look_for: '' } }).catch(e => { if (this.ac.signal.aborted) throw new Stopped(); return 'FAILED: ' + e.message; });
      u += '\n' + r;
      if (r.startsWith('OK')) { const label = `open_url ${t.target}`; t.read = t.read.filter(x => x.sig !== label); t.read.push({ sig: label, result: r }); this.memory.set(label, { task: t.id, result: r }); }
    } else if (t.type === 'inspect' && t.target !== '.') { try {
      const f = safePath(this.root, t.target), r = this.readFile(f, t); u += '\n' + r;
      // Wat een deeltaak bij de start leest, telt ook als gelezen voor de volgende deeltaken.
      if (r.startsWith('OK') && !this.memory.has('read ' + t.target)) this.memory.set('read ' + t.target, { task: t.id, result: r });
    } catch (e) { u += `\nFACT: cannot read ${t.target}: ${e.message}`; } }
    if (t.type === 'inspect' && t.read.length) {
      let room = 7000; const old = [];
      for (const r of [...t.read].reverse()) { const s = `> ${r.sig}\n${clip(r.result, 1500)}`; if (s.length > room) break; room -= s.length; old.unshift(s); }
      u += '\nALREADY READ IN EARLIER ATTEMPTS (do not read these again; report as soon as this is enough):\n' + old.join('\n\n') + '\n';
    }
    if (t.lessons.length) u += '\nEARLIER ATTEMPTS FAILED. Do it differently this time:\n' + t.lessons.map(l => '- ' + clip(l, 600)).join('\n');
    messages.push({ role: 'user', content: u });
    const temp = Math.min(0.1 + (t.attempt - 1) * 0.2, 0.8), used = new Set(), first = u, taken = []; let mustReport = false, repeats = 0, nudged = false, lastBad = '', crossed = 0;
    // Een hele repo verkennen kost meer stappen dan een enkel bestand.
    const steps = t.type === 'inspect' && t.target === '.' ? 14 : 8;
    for (let step = 0; step < steps; step++) {
      const touched = [...before].some(([f, old]) => f === file && (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null) !== old);
      const opts = [...allowed];
      const already = t.parent && this.tasks.some(x => x !== t && x.parent === t.parent && x.status === 'ok' && x.target === t.target);
      if (t.type === 'edit' && (touched || already)) opts.push('done');
      if (t.type === 'inspect' && t.evidence.length) opts.push('report');
      if (t.type === 'inspect' && step >= 3 && !opts.includes('report')) { t.evidence.push('Niets gevonden.'); opts.push('report'); }
      // Aan het eind van de stappen, of na herhalen, kan het schema alleen nog een verslag toelaten.
      if (t.type === 'inspect' && opts.includes('report') && (mustReport || step >= steps - 2)) opts.splice(0, opts.length, 'report');
      // Bij schrijven ligt het pad vast: het model kan geen verkeerd bestand kiezen.
      const argsOf = a => a === 'add_html' ? obj({ section: { type: 'string', enum: t.addHtml }, html: str() }) : file && ['write', 'replace_text', 'insert_after', 'replace_lines'].includes(a) ? obj({ ...ACTIONS[a][0].properties, path: { type: 'string', enum: [t.target] } }) : ACTIONS[a][0];
      const schema = { anyOf: opts.map(a => obj({ thought: str(220), action: { type: 'string', enum: [a] }, args: argsOf(a) })) };
      const act = await this.llm('Werker', messages, schema, { temp, max: this.spec && file ? 4096 : 1800 });
      let result;
      if (!act) result = opts.length === 1 && opts[0] === 'report' ? 'REJECTED: only report is allowed now. You have seen enough: report your findings now.' : 'REJECTED: the output was not valid or too long. Take a smaller step.';
      // Niet elke aanbieder dwingt het schema af: een actie die nu niet mag, wordt hier alsnog geweigerd.
      else if (!opts.includes(act.action)) { result = `REJECTED: ${act.action} is not allowed now. Allowed: ${opts.join(', ')}.${mustReport ? ' You have seen enough: report your findings now.' : ''}`; this.note('bad', result); }
      else {
        const sig = JSON.stringify([act.action, act.args]);
        if (act.action === 'report') {
          const seenText = messages.map(m => m.content).join('\n').split('CURRENT SUBTASK')[1] || '';
          const body = seenText.split('\n').filter(l => /^\d+\| /.test(l)).join('\n');
          const unread = namedFiles(body).filter(x => fs.existsSync(path.resolve(this.root, x)) && !t.evidence.includes('Gelezen: ' + x));
          // Waarden tussen aanhalingstekens moeten echt gezien zijn.
          // Alles wat deze deeltaak ooit las telt mee, ook wat al uit het gesprek is weggekort.
          const known = (this.request + '\n' + t.title + '\n' + t.read.map(r => r.result).join('\n') + '\n' + messages.filter(m => m.role === 'user').map(m => m.content.replace(/REJECTED[\s\S]*/, '')).join('\n')).toLowerCase();
          // Een samengestelde waarde (zoals "npm run tauri build") is goed als elk woord ervan gelezen is.
          // Code mag in een iets andere vorm: foo(url), .expect() of een url met ... ertussen telt als gelezen als elk woord gelezen is.
          const seen = v => { v = v.toLowerCase().replace(/[/\\]+$/, ''); const w = v.split(/[^\p{L}\p{N}_]+/u).filter(x => x.length > 1 || /\d/.test(x)); return known.includes(v) || !w.length || (w.length <= 8 && w.every(x => known.includes(x))); };
          const madeUp = [...act.args.text.matchAll(/(?<![\p{L}])['"`]([^'"`\n]{2,60})['"`](?![\p{L}])/gu)].map(m => m[1]).filter(v => !seen(v));
          if (madeUp.length && !this.media.length) result = `REJECTED: "${madeUp[0]}" does not occur in anything you read. If the answer is not in the files, report that it is not there.`;
          else if (!act.args.text.trim()) result = 'REJECTED: text is empty.';
          else if (unread.length && !nudged) { nudged = true; result = `REJECTED: ${unread.slice(0, 3).join(', ')} is mentioned in what you read, and exists. Read it first if the answer may be there, otherwise report again.`; }
          else { t.evidence.push('Bevinding: ' + act.args.text); this.note('ok', act.args.text); return null; }
        } else if (act.action === 'done') {
          if (!touched && already) { t.evidence.push('Stap was al gedaan: ' + t.title); return null; }
          return this.verify(t, file, before);
        } else if (used.has(sig)) {
          // Na het inkorten weet het model niet meer wat hij las: geef de kern terug in plaats van een kale weigering.
          const label = labelOf(act), had = t.read.find(r => r.sig === label);
          // Een verkenning die gaat herhalen heeft genoeg gezien: dan mag hij alleen nog rapporteren.
          if (t.type === 'inspect' && t.evidence.length) mustReport = true;
          else if (++repeats >= (had ? 3 : 2)) return 'Bleef dezelfde stap herhalen. ' + clip(`${sig} gaf: ${lastBad}`, 700);
          result = had ? `REJECTED: you already did this (${label}). Its output was:\n${clip(had.result, 1500)}\nDo not repeat it. ${mustReport ? 'Now report what you found.' : 'Report now if this is enough, otherwise do something else.'}` : 'REJECTED: you already did exactly this. Choose a different action. ' + lastBad;
        }
        else {
          if (act.action !== 'report') used.add(sig);
          const label = labelOf(act), other = this.memory.get(label);
          // Een eerdere deeltaak las dit al. Dan geen nieuwe kennis meer: na twee keer is het tijd voor een verslag.
          if (t.type === 'inspect' && other && other.task !== t.id && !t.read.some(r => r.sig === label)) {
            result = `OK (an earlier subtask already read this, its findings are under ALREADY DONE):\n${clip(other.result, 2500)}`;
            if (++crossed >= 2 && t.evidence.length) mustReport = true;
          } else {
            try { result = WEBACTS.has(act.action) ? await this.webAct(t, act) : this.act(t, act, file); } catch (e) { if (this.ac.signal.aborted) throw new Stopped(); result = 'FAILED: ' + e.message; }
          }
          if (['read', 'search', 'web_search', 'open_url'].includes(act.action) && result.startsWith('OK')) {
            t.read = t.read.filter(r => r.sig !== label); t.read.push({ sig: label, result }); if (t.read.length > 40) t.read.shift();
            if (!this.memory.has(label)) this.memory.set(label, { task: t.id, result });
          }
          if (mustReport) result += '\nYou have seen enough: report your findings now.';
        }
        if (/^(REJECTED|FAILED)/.test(result) && !result.includes('already did')) lastBad = clip(result, 500);
        this.note(/^(REJECTED|FAILED)/.test(result) ? 'bad' : 'tool', clip(result, 1500), { action: act.action });
        if (result.startsWith('OK') && ((act.action === 'write' && t.type === 'create') || act.action === 'fill_section' || act.action === 'add_html')) return this.verify(t, file, before);
      }
      messages.push({ role: 'assistant', content: clip(JSON.stringify(act) || '', 1500) }, { role: 'user', content: (step > steps - 3 ? 'Finish now. ' : '') + 'RESULT: ' + clip(result, 4000) });
      if (act && act.action !== 'report' && act.action !== 'done') taken.push(`${act.action} ${clip(String(act.args?.path || act.args?.text || act.args?.url || act.args?.query || act.args?.expression || act.args?.section || ''), 120)}`);
      let cut = false;
      while (messages.reduce((n, m) => n + m.content.length, 0) > (NUM_CTX - 2000) * 3 && messages.length > 4) { messages.splice(2, 2); cut = true; }
      // Wat is weggekort staat nog wel als lijstje in de opdracht, zodat het model niet opnieuw begint.
      if (cut) messages[1] = { ...messages[1], content: first + `\nSTEPS ALREADY TAKEN IN THIS ATTEMPT (their output was removed to save room; do not repeat them):\n${[...new Set(taken)].join('\n')}\n` };
    }
    // Een verkenning die wel iets las maar geen verslag gaf, faalt niet: wat gelezen is, telt als bevinding.
    if (t.type === 'inspect' && t.read.length && t.attempt >= 2) { t.evidence.push('Bevinding: geen verslag gekregen. Wel gelezen: ' + [...new Set(t.read.map(r => r.sig))].join(', ')); this.note('warn', t.evidence.at(-1)); return null; }
    return 'Te veel stappen zonder de deeltaak af te ronden.';
  }

  readFile(f, t) {
    if (!fs.existsSync(f)) { const rel = path.relative(this.root, f); t.evidence.push(`Bestand ${rel} bestaat niet.`); return `FACT: ${rel} does not exist. Existing files: ${listFiles(this.root, 40).join(', ')}`; }
    if (fs.statSync(f).isDirectory()) { t.evidence.push('Map bekeken.'); return 'Folder content: ' + listFiles(f, 60).join(', '); }
    const s = fs.readFileSync(f, 'utf8'), rel = path.relative(this.root, f).replace(/\\/g, '/');
    if (s.includes('\0')) { t.evidence.push(`Bekeken: ${rel} is geen tekstbestand (${size(fs.statSync(f).size)})`); return `OK, ${rel} is not a text file (${size(fs.statSync(f).size)}).` + (this.sees(rel) ? ' It is included in the first message: look at it or listen to it there, and report that.' : ' Its content cannot be read as text. Report only that it exists; never guess what is in it.'); }
    t.evidence.push(`Gelezen: ${rel}`);
    if (!s.trim()) return `OK, ${rel} is an empty file: it has no content at all. Look elsewhere.`;
    return `OK, content of ${rel}:\n${clip(numbered(s.replace(/\r/g, '')), 6000)}`;
  }

  // Internet en rekenen voor een verkenning in de codemodus.
  async webAct(t, { action, args }) {
    if (action === 'calc') { const v = calc(args.expression); t.evidence.push(`Berekend: ${args.expression} = ${v}`); return `OK, ${args.expression} = ${v}`; }
    if (action === 'web_search') {
      const q = args.query.trim(); if (!q) return 'REJECTED: empty query.';
      const s = await web.search(q, this.ac.signal);
      t.evidence.push(`Op internet gezocht: ${q}`);
      return `OK, ${s.results.length} results (${s.engine}):\n` + s.results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet}`).join('\n');
    }
    const url = args.url.trim(); if (!/^https?:\/\//i.test(url)) return 'REJECTED: give a full url that starts with https://';
    const p = await web.open(url, this.ac.signal), look = (args.look_for || '').trim();
    t.evidence.push(`Gelezen: ${p.url}`);
    let out = `OK, page ${p.url}${p.title ? ' (' + p.title + ')' : ''}:\n${web.relevant(p.text, [this.request, t.title, look].join(' '), this.cloud ? 5000 : 2500)}`;
    if (look && p.html) {
      // Ruwe HTML rond de gezochte tekst: daar staan de echte tags, classes en links.
      const low = p.html.toLowerCase(), hits = []; for (let i = low.indexOf(look.toLowerCase()); i >= 0 && hits.length < 6; i = low.indexOf(look.toLowerCase(), i + look.length)) hits.push(p.html.slice(Math.max(0, i - 300), i + look.length + 300).replace(/\s+/g, ' '));
      out += hits.length ? `\n\nRAW HTML around "${look}" (${hits.length} shown):\n` + hits.map((h, i) => `[${i + 1}] ${h}`).join('\n') : `\n\n"${look}" does not occur in the raw HTML of this page.`;
    }
    return out;
  }

  act(t, { action, args }, file) {
    if (action === 'read') return this.readFile(safePath(this.root, args.path.trim()), t);
    if (action === 'search') {
      if (!args.text.trim()) return 'REJECTED: text is empty.';
      const hits = [];
      for (const r of listFiles(this.root, 2000)) { let s; try { const f = path.join(this.root, r); if (fs.statSync(f).size > 1e6) continue; s = fs.readFileSync(f, 'utf8'); } catch { continue; }
        s.split('\n').forEach((l, i) => { if (hits.length < 30 && l.toLowerCase().includes(args.text.toLowerCase())) hits.push(`${r}:${i + 1}: ${l.trim().slice(0, 160)}`); }); }
      t.evidence.push(`Gezocht naar "${args.text}": ${hits.length} treffers`);
      return hits.length ? 'OK\n' + hits.join('\n') : `OK, no matches. All files: ${listFiles(this.root, 60).join(', ')}`;
    }
    if (action === 'fill_section' || action === 'add_html') args = { ...args, path: t.target };
    const f = safePath(this.root, args.path);
    if (f !== file) return `REJECTED: this subtask is only about ${t.target}.`;
    const old = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null, crlf = old?.includes('\r\n'), base = (old ?? '').replace(/\r\n/g, '\n');
    let now;
    if (action === 'write') {
      now = unescape(unnumber(args.content));
      if (!now.trim()) return 'REJECTED: content is empty.';
      // Herschrijven mag bestaande code niet stilletjes weggooien.
      const keep = base.split('\n').map(l => l.trim()).filter(Boolean), set = new Set(now.split('\n').map(l => l.trim()));
      if (keep.length > 3 && keep.filter(l => set.has(l)).length < keep.length * 0.5) return 'REJECTED: this throws away most of the existing file. Use replace_lines.';
      if (/\b(rest of (the )?code|existing code|rest van de code|unchanged code)\b/i.test(now) && !base.includes('rest of')) return 'REJECTED: you used a placeholder comment. Write the complete file.';
    } else if (action === 'replace_text') {
      const find = unescape(unnumber(args.find)), n = find ? base.split(find).length - 1 : 0;
      if (n !== 1) return `REJECTED: "${clip(find, 200)}" occurs ${n} times, it must occur exactly once. ${n ? 'Include more surrounding text.' : 'Copy it exactly from the file.'}`;
      now = base.replace(find, () => unescape(unnumber(args.text)));
    } else if (action === 'add_html') {
      const add = unescape(unnumber(args.html)).trim();
      if (htmlText(add).length + 40 * (add.match(/<(input|select|textarea|button|img|svg|tr|canvas)\b/gi) || []).length < 80) return 'REJECTED, not saved: this adds too little. Write the complete new part with real content.';
      const cur = sectionText(base, args.section); if (cur === null) return `REJECTED: there is no element with id "${args.section}".`;
      if (htmlText(add).length > 40 && cur.includes(htmlText(add).slice(0, 60))) return 'REJECTED: this is already in the section. Add something new.';
      now = fillSection(base, args.section, innerOf(base, args.section) + '\n' + add);
    } else if (action === 'fill_section') {
      now = fillSection(base, t.section, unescape(unnumber(args.html)));
      if (now === null) return `REJECTED: there is no element with id "${t.section}" in ${t.target}.`;
      if (now === base) return 'REJECTED: this changes nothing.';
      const sec = this.spec?.sections.find(s => s.id === t.section), grown = (sectionSize(now, t.section) ?? 0) - (sectionSize(base, t.section) ?? 0);
      const need = /\b(hero|welkom|welcome|home|intro|header|footer|contact|banner)\b/i.test(t.section + ' ' + (sec?.title || '')) ? 120 : 250;
      if (grown < need) return `REJECTED, not saved: this adds only ${Math.max(0, grown)} characters of new content. Do not repeat the old text. Write NEW content about: ${sec?.content || t.instruction}. For example 3 paragraphs, or a list or cards with 5 items, each with a sentence of explanation.`;
    } else if (action === 'insert_after') {
      const lines = base.replace(/\n$/, '').split('\n'); if (!base) lines.length = 0;
      if (args.line < 0 || args.line > lines.length) return `REJECTED: line must be between 0 and ${lines.length}.`;
      lines.splice(args.line, 0, ...unescape(unnumber(args.text)).replace(/\n$/, '').split('\n')); now = lines.join('\n') + (base.endsWith('\n') ? '\n' : '');
    } else {
      const lines = base.replace(/\n$/, '').split('\n'), { first, last } = args;
      if (first < 1 || last < first || first > lines.length) return `REJECTED: line numbers must be between 1 and ${lines.length}.`;
      now = [...lines.slice(0, first - 1), ...unescape(unnumber(args.text)).replace(/\n$/, '').split('\n'), ...lines.slice(Math.min(last, lines.length))].join('\n') + (base.endsWith('\n') ? '\n' : '');
    }
    now = unleak(f, now);
    // Functies mogen niet ongemerkt verdwijnen.
    const defs = x => [...x.matchAll(/^\s*(?:export\s+)?(?:async\s+)?(?:def|class|function)\s+(\w+)/gm)].map(m => m[1]);
    const lost = defs(base).filter(d => !defs(now).includes(d));
    if (lost.length && !/verwijder|haal .* weg|delete|remove|hernoem|rename/i.test(this.request)) return `REJECTED, file not changed: this would remove ${lost.join(', ')}. Use insert_after to add code.`;
    if (now === base) return 'REJECTED: this changes nothing.';
    const words = inventedWords(this.request, action === 'write' && old === null ? now : '');
    if (words.length && /\.(txt|md)$/i.test(f)) return `REJECTED: "${words.slice(0, 5).join(' ')}" does not occur in the user's request. Copy the requested text exactly, without translating: ${clip(this.request, 400)}`;
    const bad = syntaxError(f, now);
    if (bad && (old === null || !syntaxError(f, old))) return `REJECTED, file not changed. The result would have a syntax error: ${bad}\nYour result would be:\n${clip(numbered(now), 2500)}`;
    this.save(f); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, crlf ? now.replace(/\n/g, '\r\n') : now); this.changed();
    return `OK, saved. ${t.target} is now:\n${clip(numbered(now), 3500)}`;
  }

  // Harde controle eerst, daarna een onafhankelijke controleur zonder voorgeschiedenis.
  async verify(t, file, before) {
    const now = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null, old = before.get(file) ?? null;
    if (now === null) return 'Het bestand is er niet.';
    if (now === old) return 'Er is niets veranderd.';
    const bad = syntaxError(file, now); if (bad) return 'Syntaxfout: ' + bad;
    if (inventedWords(this.request, now).length && old === null && /\.(txt|md)$/i.test(file)) return 'De tekst wijkt af van wat gevraagd is.';
    const bad2 = this.buildCheck(t, file, old, now); if (bad2) return bad2;
    if (t.doubts < 2) {
      this.emit({ t: 'phase', text: `${t.title}, controle` });
      const v = await this.llm('Controleur', [{ role: 'system', content: 'You review one finished subtask. Judge ONLY this subtask; other subtasks are done separately. ok=true if it does what is asked, even if it could be nicer. ok=false only for a concrete, certain mistake: wrong value, wrong name, missing return, wrong logic, missing part, deleted unrelated content. asked_behaviour: trace step by step what the new file does for the requested case. other_behaviour: trace what it does for normal cases that must keep working, or what unrelated content was lost. Then judge.' },
        { role: 'user', content: `USER REQUEST: """${clip(this.request, 2000)}"""${this.fileText()}\nSUBTASK: ${t.title}. ${clip(t.instruction, 1500)}\n\nCHANGE in ${t.target} (- removed, + added):\n${clip(diffLines(old, now), 4000)}` + (t.section ? '' : `\n\nFILE NOW:\n${clip(now, 5000)}`) }],
        obj({ asked_behaviour: { type: 'string', minLength: 30, maxLength: 250 }, other_behaviour: { type: 'string', minLength: 30, maxLength: 250 }, ok: { type: 'boolean' }, problem: str(250) }), { temp: 0 });
      if (v && !v.ok) { t.doubts++; return 'Controleur: ' + (v.problem || v.asked_behaviour); }
      this.note('ok', 'Controle goed. ' + (v?.asked_behaviour || ''));
    } else { t.doubt = 'Controleur bleef twijfelen, kijk dit zelf na'; this.note('warn', t.doubt); }
    t.evidence.push(`${old === null ? 'Gemaakt' : 'Gewijzigd'}: ${t.target}\n${clip(diffLines(old, now), 500)}`);
    return null;
  }

  async runTask(t) {
    let cmd = t.target;
    if (t.lessons.length && t.attempt > 1) {
      const v = await this.llm('Werker', [{ role: 'system', content: 'Give one corrected Windows cmd command for the subtask.' }, { role: 'user', content: `${this.context()}\nSUBTASK: ${t.title}\nFailed command: ${cmd}\nErrors:\n${clip(t.lessons.join('\n'), 2000)}` }], obj({ thought: str(200), command: str(300) }), { temp: 0.2 * t.attempt });
      if (v?.command.trim()) cmd = fixCommand(v.command);
    }
    const pl = placeCommand(this.root, cmd);
    if (pl.error) { this.note('bad', `> ${cmd}\n${pl.error}`, { action: 'run' }); return pl.error; }
    if (pl.moved) this.note('tool', `Uitgevoerd in de map van het project: ${pl.cmd}`);
    cmd = pl.cmd;
    const serve = t.type === 'serve' || procs.isServer(cmd);
    if (serve) cmd = await procs.prepare(cmd);
    if (!await this.approve(cmd, serve)) throw new Stopped();
    if (serve) {
      this.emit({ t: 'phase', text: 'Server starten' });
      const p = await procs.start(cmd, this.root, this.chatId, this.ac.signal);
      if (this.ac.signal.aborted) throw new Stopped();
      if (p.error) { this.note('bad', `> ${cmd}\n${p.error}`, { action: 'run' }); return `Server "${cmd}" startte niet: ${clip(p.error, 700)}`; }
      return this.inBackground(t, p);
    }
    const r = await this.exec(cmd);
    if (r.bg) return this.inBackground(t, r.bg);
    const out = clip(r.out.trim() || '(geen uitvoer)', 4000);
    this.note(r.code === 0 ? 'tool' : 'bad', `> ${cmd}\n${out}\n[exitcode ${r.code}]`, { action: 'run' });
    const done = () => { t.evidence.push(`Uitgevoerd: ${cmd} (exitcode ${r.code})\n${clip(out, 1200)}`); return null; };
    const mine = [...this.original.keys()].map(f => path.relative(this.root, f).replace(/\\/g, '/')).find(f => cmd.includes(path.basename(f)));
    // Iets laten printen dat niets print is niet gelukt.
    if (r.code === 0 && !r.out.trim() && mine && /\b(print|toon|laat zien|show|output)/i.test(this.request) && this.fixes < (this.maxAttempts || 20)) { this.fixes++; t.fixTarget = mine; t.runError = 'The program ran but printed nothing, while the user asked for output.'; return 'FIXRUN'; }
    if (r.code === 0) return done();
    if (WRONGCMD.test(out)) {
      // Bij een onbekend script: noem de scripts die er wel zijn.
      let has = ''; if (/Missing script/i.test(out)) try { const [cd] = cdOf(cmd); has = '\nScripts in package.json: ' + Object.entries(JSON.parse(fs.readFileSync(path.join(cd ? safePath(this.root, cd) : this.root, 'package.json'), 'utf8')).scripts || {}).map(([k, v]) => `${k} (${clip(v, 60)})`).join(', '); } catch {}
      return `Commando "${cmd}" gaf: ${clip(out, 600)}${has}`;
    }
    const ours = [...this.original.keys()].map(f => path.relative(this.root, f).replace(/\\/g, '/'));
    const culprit = ours.find(f => out.includes(path.basename(f)) || cmd.includes(path.basename(f)));
    if (culprit && this.fixes < (this.maxAttempts || 20)) { this.fixes++; t.fixTarget = culprit; t.runError = out; return 'FIXRUN'; }
    if (culprit) return `Commando blijft falen: ${clip(out, 600)}`;
    return done();  // niet onze code: de fout is zelf de uitkomst
  }
  inBackground(t, p) {
    this.url = p.url || this.url;
    this.note('ok', `Draait op de achtergrond: ${p.cmd}${p.url ? '\n' + p.url : ''}`);
    t.evidence.push(`Draait nu op de achtergrond: ${p.cmd}${p.url ? ' op ' + p.url + ' (poort antwoordt)' : ' (geen poort herkend)'}`); return null;
  }
  async approve(cmd, bg = false) {
    if (this.autoRun) return true;
    const id = 'a' + (++this.n);
    this.emit({ t: 'approve', id, cmd, bg, task: this.cur?.id });
    const ok = await new Promise(res => this.approvals.set(id, res)); this.approvals.delete(id);
    this.emit({ t: 'approved', id, ok }); if (this.ac.signal.aborted) throw new Stopped(); return ok;
  }
  exec(cmd) {
    return new Promise(res => {
      const p = spawn(cmd, { cwd: this.root, shell: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: procs.cleanEnv(this.root) });
      let out = '', over = false; const add = d => { if (out.length < 60000) out += d; }; p.stdout.on('data', add); p.stderr.on('data', add);
      const kill = () => { if (process.platform === 'win32') spawn('taskkill', ['/PID', String(p.pid), '/T', '/F'], { windowsHide: true }); else p.kill('SIGKILL'); };
      const clean = () => { clearTimeout(timer); clearInterval(look); this.ac.signal.removeEventListener('abort', kill); };
      const max = SLOW.test(cmd) ? 30 : 2;
      const timer = setTimeout(() => { out += `\n[gestopt: duurde langer dan ${max} minuten]`; kill(); }, max * 60e3);
      // Blijkt het een server te zijn, dan verhuist hij naar de achtergrond.
      const look = setInterval(async () => {
        if (over || !procs.soundsLikeServer(out)) return;
        const port = procs.portOf(cmd, out);
        if (!port || !await procs.portOpen(port) || over || p.exitCode !== null) return;
        over = true; clean(); p.stdout.off('data', add); p.stderr.off('data', add);
        const bg = procs.adopt(p, cmd, this.root, this.chatId, out); bg.url = `http://localhost:${port}/`; res({ bg });
      }, 1500);
      this.ac.signal.addEventListener('abort', kill, { once: true });
      p.on('error', e => { out += e.message; });
      p.on('close', code => { if (over) return; over = true; clean(); res({ code: code ?? 1, out: procs.plain(out) }); });
    });
  }

  async split(t) {
    this.emit({ t: 'phase', text: `${t.title} opsplitsen` });
    const p = await this.llm('Planner', [{ role: 'system', content: 'A subtask keeps failing. Split it into 2 to 4 much smaller consecutive steps on the same file. The first step of a new file creates a minimal version. Copy names and literal text exactly.' },
      { role: 'user', content: `${this.context()}\nFAILING SUBTASK: ${t.title}. ${t.instruction}\nFILE: ${t.target}\nERRORS:\n${t.lessons.join('\n')}` }],
      obj({ steps: { type: 'array', minItems: 2, maxItems: 4, items: obj({ title: str(80), instruction: str(300) }) } }), { temp: 0.3 });
    if (!p?.steps?.length) return null;
    this.note('warn', 'Deeltaak opgesplitst in ' + p.steps.length + ' kleinere stappen.');
    return p.steps.map((s, i) => this.task({ ...s, type: i === 0 ? t.type : 'edit', target: t.target }, t.id));
  }

  // ---------- Bouwmodus: eerst ontwerpen, dan in delen bouwen, dan nakijken ----------
  isBuild() {
    return this.work && BOUWSEL.test(this.request) && /\b(maak|maken|bouw|bouwen|schrijf|ontwerp|genereer|create|make|build|design|generate)\b/i.test(this.request)
      && !/\b(wijzig|verander|pas .{0,20}aan|repareer|fix|verbeter|edit|change|update|improve)\b/i.test(this.request) && !listFiles(this.root, 40).some(f => !this.files.some(x => x.path === f));
  }
  checkDesign(d) {
    if (!d) return 'Invalid JSON.';
    const seen = new Set();
    for (const f of d.files) {
      f.path = f.path.trim().replace(/\\/g, '/').replace(/^\.\//, '');
      if (!/^[\w-]+(\/[\w-]+)*\.[a-z0-9]{1,6}$/i.test(f.path)) return `"${f.path}" is not a usable file name.`;
      try { safePath(this.root, f.path); } catch (e) { return e.message; }
      if (seen.has(f.path.toLowerCase())) return `${f.path} is listed twice.`; seen.add(f.path.toLowerCase());
    }
    const named = namedFiles(this.request).filter(f => /\.\w{1,6}$/.test(f) && !/^https?:/.test(f));
    const miss = named.filter(n => !d.files.some(f => f.path === n || path.posix.basename(f.path) === path.posix.basename(n)));
    if (miss.length) return `The user named ${miss.join(', ')}. Use exactly that file name.`;
    const html = d.files.filter(f => /\.html?$/i.test(f.path));
    if (html.length > 1) return 'Use one html file; put all sections in it.';
    if (html.length && d.sections.length < 4) return 'A website needs 4 to 8 sections, each with concrete content.';
    if (!html.length) d.sections = [];
    const ids = new Set();
    for (const s of d.sections) { s.id = slug(s.id || s.title) || 'deel'; while (ids.has(s.id)) s.id += '-2'; ids.add(s.id); if (s.content.trim().length < 25) return `Section "${s.title}" needs a concrete description of its content.`; }
    if (d.must_have.filter(m => m.trim().length > 8).length < 4) return 'Give at least 4 concrete, checkable must_have features.';
    return null;
  }
  async design() {
    const messages = [{ role: 'system', content: `You are a senior product designer and developer. The user wants something built. Design a COMPLETE, generous, professional result, never a minimal demo.
Choose the files. A website: index.html, style.css and script.js (plain static files, no frameworks, no build step) unless the user asks otherwise. A program or game: the files it needs.
For a website give 5 to 8 sections, each with a short id and a concrete description of its real content (facts, texts, lists, cards, tables, a form, a quiz...). Write the content in the language of the user.
must_have: 5 to 10 concrete, checkable features of the finished result, for example "a navigation bar linking to every section", "a gallery of 6 cards, each with a name, emoji and description", "a light/dark toggle button that works", "a layout that works on phones".
Images: never invent image urls. Use emoji, inline SVG or CSS shapes instead, unless the user gives image urls or attached image files: use those by their relative path.
research: up to 2 short web search queries for real facts the content needs (empty array if none needed).` }, { role: 'user', content: this.context() }];
    const schema = obj({ summary: str(300), files: { type: 'array', minItems: 1, maxItems: 4, items: obj({ path: str(60), purpose: str(300) }) },
      sections: { type: 'array', minItems: 0, maxItems: 8, items: obj({ id: str(30), title: str(80), content: str(400) }) },
      must_have: { type: 'array', minItems: 4, maxItems: 10, items: str(200) }, research: { type: 'array', minItems: 0, maxItems: 2, items: str(100) } });
    for (let i = 0; i < 3; i++) {
      this.emit({ t: 'phase', text: i ? `Ontwerp maken, poging ${i + 1}` : 'Ontwerp maken' });
      const d = await this.llm('Ontwerper', messages, schema, { temp: 0.4 + i * 0.15, max: 2500 });
      const bad = this.checkDesign(d);
      if (!bad) {
        this.spec = { summary: d.summary, files: d.files, sections: d.sections, must: d.must_have.filter(m => m.trim().length > 8) };
        this.note('ok', `Ontwerp: ${d.summary}\nBestanden: ${d.files.map(f => f.path).join(', ')}${d.sections.length ? '\nSecties: ' + d.sections.map(s => s.title).join(', ') : ''}\nMoet erin:\n${this.spec.must.map(m => '• ' + m).join('\n')}`);
        await this.research(d.research || []);
        this.tasks = this.buildTasks(); this.tasks.forEach(t => this.show(t));
        return true;
      }
      this.note('bad', 'Ontwerp afgekeurd: ' + bad);
      messages.push({ role: 'assistant', content: clip(JSON.stringify(d) || '', 2000) }, { role: 'user', content: 'REJECTED: ' + bad + ' Make a corrected design.' });
      if (messages.length > 6) messages.splice(2, 2);
    }
    this.note('warn', 'Er kwam geen bruikbaar ontwerp, de app bouwt het op de gewone manier.');
    return false;
  }
  // Echte feiten voor de inhoud, zodat de site niet vol verzinsels staat. Mislukt het, dan gaat het bouwen gewoon door.
  async research(queries) {
    this.reference = '';
    for (const q of queries.map(q => q.trim()).filter(Boolean).slice(0, 2)) {
      const t = this.task({ type: 'research', target: q, title: 'Opzoeken: ' + q, status: 'busy' }); this.tasks.push(t); this.show(t); this.cur = t;
      try {
        if (/\b(lyrics|songteksts?|songteksten|lied|liedje|song|karaoke)\b/i.test(q)) {
          const { results } = await web.lyrics({ query: q.replace(/\b(lyrics|songteksts?|songteksten|lied|liedje|song|karaoke|tekst|van)\b/gi, ' ').replace(/\s+/g, ' ').trim() }, this.ac.signal).catch(() => ({ results: [] }));
          const x = results.find(r => r.plain);
          if (x) { const body = web.lyricsText(x) + (x.synced ? `\nTimed lyrics (LRC, [minutes:seconds] per line):\n${x.synced}` : ''); this.reference += `Source ${x.url}:\n${clip(body, this.cloud ? 6000 : 2500)}\n\n`; this.note('tool', `Songtekst uit LRCLIB: ${x.artist} - ${x.title}\n${x.url}`, { action: 'open' }); this.song(x); t.status = 'ok'; this.show(t); continue; }
        }
        const s = await web.search(q, this.ac.signal); let got = false;
        for (const r of s.results.slice(0, 3)) {
          try { const p = await web.open(r.url, this.ac.signal); const part = web.relevant(p.text, q + ' ' + this.request, this.cloud ? 2500 : 1200);
            if (part.length < 200) continue; this.reference += `Source ${p.url}:\n${part}\n\n`; this.note('tool', `Gelezen: ${p.title || p.url}\n${p.url}\n${clip(part, 1500)}`, { action: 'open' }); got = true; break; } catch {}
        }
        t.status = got ? 'ok' : 'failed'; t.why = got ? '' : 'Geen leesbare pagina gevonden';
      } catch (e) { if (this.ac.signal.aborted) throw new Stopped(); t.status = 'failed'; t.why = e.message; this.note('warn', 'Opzoeken lukte niet: ' + e.message); }
      this.show(t);
    }
    this.cur = null; this.tasks = [];
  }
  buildTasks() {
    const s = this.spec, f = s.files, html = f.find(x => /\.html?$/i.test(x.path)), css = f.filter(x => /\.css$/i.test(x.path)), js = f.filter(x => /\.m?js$/i.test(x.path));
    const out = [], musts = s.must.map(m => '- ' + m).join('\n');
    if (html) {
      out.push(this.task({ type: 'create', target: html.path, title: `Opzet van ${html.path}`, skeleton: true,
        instruction: `Create the complete structure of the page: <!doctype html>, <html lang>, head with meta charset, viewport, a good <title>${css.map(c => `, <link rel="stylesheet" href="${c.path}">`).join('')}; body with a header (site name and a short tagline), a <nav> with links to every section, a <main> with these sections, each as <section id="ID"> with its <h2> and one intro sentence (the full content is added in later subtasks), and a footer.${js.map(j => ` Before </body>: <script src="${j.path}"></script>.`).join('')}\nSections:\n${s.sections.map(x => `- id "${x.id}": ${x.title}`).join('\n')}` }));
      for (const x of s.sections) out.push(this.task({ type: 'edit', target: html.path, section: x.id, title: `Sectie "${x.title}" vullen`,
        instruction: `Fill <section id="${x.id}"> with its complete, rich content: ${x.content}\nWrite real, specific text in the language of the user: several paragraphs, lists, cards or a table, with fitting class names for styling. No placeholders like "lorem ipsum" or "add text here". Keep the <h2>. Change ONLY this section.` }));
    }
    for (const c of css) out.push(this.task({ type: 'create', target: c.path, styleFor: html?.path, title: `Opmaak in ${c.path}`,
      instruction: `${c.purpose}\nWrite a complete, polished stylesheet: a color palette with CSS variables, typography, a styled header and sticky nav, a distinct look for every section, cards/grids/lists, buttons with hover states, the footer, and @media (max-width: 700px) for phones. Style the ids and classes that really exist in the html.` }));
    for (const j of js) out.push(this.task({ type: 'create', target: j.path, scriptFor: html?.path, title: `Interactie in ${j.path}`,
      instruction: `${j.purpose}\nWrite the JavaScript for the interactive features from the design. Wait for DOMContentLoaded, only use elements that exist (check for null), no external libraries.\nFeatures to consider:\n${musts}` }));
    for (const o of f.filter(x => x !== html && !css.includes(x) && !js.includes(x))) out.push(this.task({ type: 'create', target: o.path, title: `${o.path} maken`,
      instruction: `${o.purpose}\nWrite the complete, working file with all features, not a stub. Features:\n${musts}` }));
    return out;
  }
  // Harde controles in bouwmodus, voor de controleur.
  buildCheck(t, file, old, now) {
    if (!this.spec) return null;
    const ext = path.extname(file).toLowerCase(), lines = now.split('\n').filter(l => l.trim()).length;
    if (t.skeleton) {
      const gone = this.spec.sections.filter(s => !idOpen(s.id).test(now)).map(s => s.id);
      if (gone.length) return `Deze secties ontbreken (een element met id): ${gone.join(', ')}. Elke sectie moet erin staan als <section id="...">.`;
      if (!/<nav\b/i.test(now)) return 'Er is geen <nav> met links naar de secties.';
    }
    if (t.section) {
      const before = old ? sectionSize(old, t.section) ?? 0 : 0, grown = (sectionSize(now, t.section) ?? 0) - before, after = sectionText(now, t.section);
      if (after === null) return `De sectie met id "${t.section}" is verdwenen.`;
      const lost = this.spec.sections.filter(s => old && idOpen(s.id).test(old) && !idOpen(s.id).test(now)).map(s => s.id);
      if (lost.length) return `Andere secties zijn verdwenen: ${lost.join(', ')}. Verander alleen sectie ${t.section}.`;
      // Een welkomstblok, footer of contactblok is van nature korter dan een inhoudssectie.
      const sec = this.spec.sections.find(s => s.id === t.section), short = /\b(hero|welkom|welcome|home|intro|header|footer|contact|banner)\b/i.test(t.section + ' ' + (sec?.title || '')), need = short ? 120 : 250;
      if (grown < need) return `Sectie "${t.section}" kreeg maar ${Math.max(0, grown)} tekens inhoud erbij. Schrijf echte, uitgebreide inhoud (minstens een paar alinea's, een lijst of kaarten).`;
      if (/lorem ipsum|tekst hier|text here|placeholder/i.test(after)) return 'Er staat opvultekst in de sectie. Schrijf echte inhoud.';
    }
    if (!t.parent && t.type === 'create' && !t.skeleton && FLOOR[ext] && lines < FLOOR[ext]) return `Te kort: ${lines} regels. Dit moet de volledige, uitgebreide versie zijn (minstens ${FLOOR[ext]} regels), geen schets.`;
    return null;
  }
  async quality() {
    this.emit({ t: 'phase', text: 'Eindcontrole: zit alles erin?' });
    const out = [], s = this.spec, html = s.files.find(x => /\.html?$/i.test(x.path)), read = p => { try { return fs.readFileSync(safePath(this.root, p), 'utf8'); } catch { return null; } };
    // Koppelingen die vergeten zijn, zet de app er zelf in: daar is geen model voor nodig.
    if (html && read(html.path) !== null) {
      const f = safePath(this.root, html.path); let src = read(html.path); const was = src; this.snap = new Map();
      for (const c of s.files.filter(x => /\.css$/i.test(x.path) && read(x.path) !== null)) if (!new RegExp(`href=["']?(\\./)?${esc(c.path)}`, 'i').test(src)) src = /<\/head>/i.test(src) ? src.replace(/<\/head>/i, `  <link rel="stylesheet" href="${c.path}">\n</head>`) : `<link rel="stylesheet" href="${c.path}">\n` + src;
      for (const j of s.files.filter(x => /\.m?js$/i.test(x.path) && read(x.path) !== null)) if (!new RegExp(`src=["']?(\\./)?${esc(j.path)}`, 'i').test(src)) src = /<\/body>/i.test(src) ? src.replace(/<\/body>/i, `  <script src="${j.path}"></script>\n</body>`) : src + `\n<script src="${j.path}"></script>\n`;
      if (src !== was) { this.save(f); fs.writeFileSync(f, src); this.changed(); this.note('ok', `De app koppelde de opmaak en scripts zelf aan ${html.path}.`); this.facts.push(`Gekoppeld in ${html.path}: stylesheet en script.`); }
      const n = src.split('\n').filter(l => l.trim()).length;
      if (n < FLOOR['.html'] && this.rounds === 1) out.push(this.task({ type: 'edit', target: html.path, title: `${html.path} uitbreiden`, instruction: `The page is too thin (${n} lines). Add more real content to the sections: more paragraphs, list items, cards or facts. Keep everything that is there.` }));
    }
    // De controleur moet elk punt aanwijzen met een letterlijk stuk uit een bestand. Dat stuk controleert de app.
    const files = s.files.map(f => [f.path, read(f.path)]).filter(([, c]) => c !== null);
    const each = this.cloud ? 9000 : Math.max(1200, 5000 / files.length | 0);
    const v = await this.llm('Controleur', [{ role: 'system', content: 'You check a finished project against its required features. For EVERY numbered feature: present=true only if the files really implement it, and then quote one exact short piece of code or text (copied literally) from the file that shows it. If it is missing or only half done: present=false, quote empty, and file = the file where it should be added.' },
      { role: 'user', content: `USER REQUEST: """${clip(this.request, 1500)}"""\nFEATURES:\n${s.must.map((m, i) => `${i + 1}. ${m}`).join('\n')}\n\n${files.map(([p, c]) => `FILE ${p}:\n${clip(c, each)}`).join('\n\n')}` }],
      obj({ checks: { type: 'array', minItems: s.must.length, maxItems: s.must.length, items: obj({ nr: { type: 'integer' }, present: { type: 'boolean' }, quote: str(160), file: { type: 'string', enum: s.files.map(f => f.path) } }) } }), { temp: 0, max: 2500 });
    if (!v) { this.note('warn', 'De eindcontrole gaf geen bruikbaar antwoord, overgeslagen.'); return out; }
    const norm = x => x.toLowerCase().replace(/\s+/g, ' ').trim(), missing = [];
    s.must.forEach((m, i) => {
      const c = v.checks.find(x => x.nr === i + 1) || v.checks[i], body = norm(read(c?.file || '') || ''), q = norm(c?.quote || '');
      const ws = q.split(/\W+/).filter(w => w.length > 2), found = q.length >= 6 && (body.includes(q) || (ws.length >= 3 && ws.filter(w => body.includes(w)).length >= ws.length * 0.8));
      if (c?.present && found) return;
      missing.push({ m, file: c?.file || html?.path || s.files[0].path, why: c?.present ? 'aangewezen stuk staat niet in het bestand' : 'ontbreekt' });
    });
    this.note(missing.length ? 'warn' : 'ok', missing.length ? `Nog niet in orde:\n${missing.map(x => `• ${x.m} (${x.why})`).join('\n')}` : 'Alle punten uit het ontwerp zitten erin.');
    const ids = html && read(html.path) !== null ? s.sections.map(x => x.id).filter(id => idOpen(id).test(read(html.path))) : [];
    for (const x of missing.slice(0, 4)) if (read(x.file) !== null) out.push(this.task({ type: 'edit', target: x.file, extra: true, noSplit: true, addHtml: x.file === html?.path && ids.length ? ids : undefined, title: `Toevoegen: ${x.m.length > 60 ? x.m.slice(0, 57).trimEnd() + '...' : x.m}`, instruction: `This required feature is missing or incomplete: ${x.m}\nAdd it completely and make it work together with the other files. Keep everything that is there.` }));
    return out;
  }

  // ---------- Chatmodus ----------
  // Opzoeken heeft drie standen. uit: geen internet. gewoon: het model zoekt als dat helpt en het antwoord komt altijd door. streng: elke bewering moet letterlijk in een bron staan.
  async talk() {
    const today = new Date().toLocaleDateString('nl-NL', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
    const budget = this.cloud ? 5000 : 2200, web_ = this.lookup !== 'uit', strict = this.lookup === 'streng', lookup = strict && needsLookup(this.request) && !this.media.length, pages = new Map();
    const inMedia = this.media.length > 0, readable = this.files.filter(f => f.kind === 'text'), own = new Set(readable.map(f => f.path)); let given = this.fileText();
    const sys = `You are a helpful assistant in the app "Stap voor stap". Today is ${today}. ${strict ? 'You have tools, and you use them instead of guessing: your memory of facts is unreliable and may be outdated.' : web_ ? 'You can answer from your own knowledge, and you have tools for what you do not know or what may have changed.' : 'You answer from your own knowledge. You have no internet access: the user turned looking things up off.'}
Reply with ONE JSON object: {"thought": short reason, "action": name, "args": {...}}. After each action you get the real RESULT.
Actions:
${web_ ? `- search(query): web search. Use short keyword queries (2 to 6 words), in the language that finds the best pages.
- open(url): read a web page. Only urls from search results or from the user. You get the most relevant parts.
- find(url, text): search inside an opened page, like Ctrl+F, for a name, word or number. Use it to find the exact line with the fact you need (for example a results table row).
` : ''}- calc(expression): exact arithmetic, for example (12.5*4)/3, sqrt(2), 15% van 80. Use it for every calculation, never calculate in your head.
${web_ ? `- places(query, near): find places on OpenStreetMap, with address, coordinates, opening hours and a map for the user. query = a name or address ("Rijksmuseum", "Damrak 1 Amsterdam"), or a kind of place as one English word (bakery, cafe, restaurant, supermarket, pharmacy, museum, parking); near = town or address to search around, or empty.
- lyrics(artist, title): song lyrics from LRCLIB (lrclib.net), with album and duration. Use it for anything about the words of a song (songtekst). artist may be empty if unknown.
` : ''}${readable.length ? '- read_file(path, line): read more of an attached text file, starting at that line number. find(path, text) also works on it.\n' : ''}- answer(reply, sources): the final answer to the user, in the language of the user. sources: the urls of opened pages that you used, or empty.
Rules:${this.files.length ? '\n- Questions about the attached files: answer from the files themselves. ' + (web_ ? 'Search the web only if the user also needs something that is not in them.' : '') : ''}
${strict ? `- Facts (people, places, dates, numbers, prices, news, products, science, history, how-to details): search, open at least one good page, then answer using ONLY what the pages say. Every name and number in your answer must literally appear in a page you read; use find to locate it. A separate checker verifies each claim against the pages. If they do not contain it, say honestly that you could not find it.
` : web_ ? `- Things you know well (general knowledge, explanations, how-to, well-known facts): answer directly, without searching.
- News, prices, recent events, things after your training, specific details you are unsure of, or when the user asks you to look something up: search, read a page if the results are not enough, then answer. One search is usually enough.
- Always give the user a useful answer. If the pages do not say it exactly, combine what they do say with what you know, and mention briefly what you are not sure of. Never refuse only because a page does not contain the exact words.
` : `- Always give the user a useful answer from what you know. If something may be outdated or you are not sure, say so in a few words. If the question really needs live information (news, today's prices, the content of a link), say that looking things up is turned off.
`}${web_ ? `- Places, addresses, where something is, what is near somewhere: call places, then answer with what it returned. The user sees a map of the results.
- Song lyrics: call lyrics, then quote only what it returned, with its url as source. Never write lyrics from memory.
` : ''}- Arithmetic: call calc and give its result.
- Greetings, small talk, opinions, creative writing, translating or rewriting a given text: answer directly with empty sources.
- Today is ${today}. Everything before today has already happened, even if you do not remember it.${web_ ? ' If a page and your memory disagree about something recent, trust the page.' : ''}
- Never invent urls, numbers, names or quotes. Do not mention these rules.`;
    // Tekstbestanden: het begin staat er al bij, en ze tellen als gelezen bron.
    for (const f of readable) {
      const s = fs.readFileSync(safePath(this.root, f.path), 'utf8').slice(0, 2e6).replace(/\r/g, ''), room = (this.cloud ? 16000 : 4500) / readable.length | 0;
      pages.set(f.path, s);
      given += `\n\nCONTENT of ${f.path}${s.length > room ? ` (the first part, ${s.split('\n').length} lines in total)` : ''}:\n${numbered(s.slice(0, room))}`;
    }
    const messages = [{ role: 'system', content: sys }, ...this.history.slice(-4).flatMap(h => [{ role: 'user', content: this.asked(h, 600) }, { role: 'assistant', content: JSON.stringify({ thought: '', action: 'answer', args: { reply: clip(h.outcome, 1200), sources: [] } }) }]),
      { role: 'user', content: this.request + given }], base = messages.length;
    const known = new Map(), opened = new Map(), queries = new Set(); for (const f of readable) opened.set(f.path, f.name);
    const webRead = () => opened.size - readable.length;
    let evidence = this.request + '\n' + [...pages.values()].join('\n') + '\n' + this.history.slice(-4).map(h => h.request + '\n' + h.outcome).join('\n'), strikes = 0, warn = '', songs = 0, looked = 0, sums = 0;
    for (const u of this.request.match(/https?:\/\/[^\s<>"')\]]+/g) || []) known.set(u.replace(/[.,;:!?]+$/, ''), 'link van jou');
    const steps = strict ? 12 : 8, maxPages = strict ? 4 : 3, maxQueries = strict ? 4 : 3;
    for (let step = 0; step < steps; step++) {
      let opts = ['search', 'open', 'find', ...(readable.length ? ['read_file'] : []), 'calc', 'places', 'lyrics', 'answer'];
      if (!web_) opts = opts.filter(o => !['search', 'open', 'places', 'lyrics'].includes(o));
      if (looked >= 4) opts = opts.filter(o => o !== 'places');
      if (songs >= 3) opts = opts.filter(o => o !== 'lyrics');
      if (!opened.size) opts = opts.filter(o => o !== 'find');
      if (!known.size || webRead() >= maxPages) opts = opts.filter(o => o !== 'open');
      if (queries.size >= maxQueries) opts = opts.filter(o => o !== 'search');
      if (step >= steps - 3) opts = ['answer'];
      const urls = [...known.keys()].filter(u => !opened.has(u)).slice(-30), src = [...opened.keys()];
      const args = { read_file: obj({ path: { type: 'string', enum: [...own] }, line: { type: 'integer' } }), search: obj({ query: str(150) }), open: obj({ url: this.cloud ? str(500) : { type: 'string', enum: urls.length ? urls : ['-'] } }), calc: obj({ expression: str(200) }), places: obj({ query: str(150), near: str(150) }), lyrics: obj({ artist: str(120), title: str(160) }), find: obj({ url: this.cloud || !src.length ? str(500) : { type: 'string', enum: src }, text: str(80) }),
        answer: obj({ reply: str(), sources: this.cloud ? { type: 'array', maxItems: 6, items: str(500) } : src.length ? { type: 'array', maxItems: 6, items: { type: 'string', enum: src } } : { type: 'array', maxItems: 0, items: { type: 'string' } } }) };
      const schema = { anyOf: opts.map(a => obj({ thought: str(220), action: { type: 'string', enum: [a] }, args: args[a] })) };
      const act = await this.llm('Assistent', messages, schema, { temp: 0.2 + Math.min(strikes, 3) * 0.1, max: this.cloud ? 4096 : 2500 });
      let result;
      if (!act) result = 'REJECTED: that was not valid JSON for one of the actions. Try again.';
      else if (act.action === 'search') {
        const q = act.args.query.trim(), key = q.toLowerCase();
        if (!q) result = 'REJECTED: empty query.';
        else if (queries.has(key)) result = 'REJECTED: you already searched exactly this. Open a result, search differently, or answer.';
        else {
          queries.add(key); const t = this.task({ type: 'search', target: q, title: 'Zoeken: ' + q, status: 'busy' }); this.tasks.push(t); this.show(t); this.cur = t;
          try {
            const s = await web.search(q, this.ac.signal);
            s.results.forEach(r => known.set(r.url, r.title)); evidence += '\n' + s.results.map(r => r.title + ' ' + r.snippet).join('\n');
            result = `OK, ${s.results.length} results (${s.engine}):\n` + s.results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet}`).join('\n');
            t.status = 'ok'; this.note('tool', `Gezocht via ${s.engine}: ${q}\n${s.results.map(r => `${r.title}\n  ${r.url}`).join('\n')}`, { action: 'search' });
            // Nog niets gelezen: de app opent zelf het best passende resultaat. Kleine modellen kiezen hier vaak mis.
            if (!webRead()) {
              const want = web.words(this.request + ' ' + q), fit = r => { const t = (r.title + ' ' + r.url).toLowerCase(), extra = web.words(r.title.replace(/\(wikipedia\)/i, '')).filter(w => !want.includes(w)).length;
                return want.filter(w => t.includes(w)).length - extra * 0.4 + (want.filter(w => /^\d{4}$/.test(w)).every(y => t.includes(y)) ? 0.5 : -2); };
              const best = s.results.map((r, i) => ({ r, s: fit(r) - i * 0.05 })).sort((a, b) => b.s - a.s)[0];
              if (best && best.s >= 2) {
                const bt = this.task({ type: 'open', target: best.r.url, title: 'Lezen: ' + best.r.title.slice(0, 70), status: 'busy' }); this.tasks.push(bt); this.show(bt);
                try { const p = await web.open(best.r.url, this.ac.signal); opened.set(best.r.url, p.title || best.r.title); pages.set(best.r.url, p.text); evidence += '\n' + p.text;
                  const part = web.relevant(p.text, this.request + ' ' + q, budget); bt.status = 'ok';
                  result += `\n\nBEST MATCH, already opened for you: ${best.r.url}\n${part}\n(Use find on this url for exact lines.)`;
                  this.note('tool', `Gelezen: ${p.title || best.r.url}\n${best.r.url}\n${clip(part, 2500)}`, { action: 'open' });
                } catch (e) { if (this.ac.signal.aborted) throw new Stopped(); bt.status = 'failed'; bt.why = e.message; }
                this.show(bt);
              }
            }
          } catch (e) { if (this.ac.signal.aborted) throw new Stopped(); result = 'FAILED: ' + e.message; t.status = 'failed'; t.why = e.message; this.note('bad', 'Zoeken mislukt: ' + e.message); }
          this.show(t); this.cur = null;
        }
      } else if (act.action === 'open' && !known.has(act.args.url)) {
        result = 'REJECTED: you can only open urls from the search results or from the user. Known urls:\n' + [...known.keys()].slice(-15).join('\n');
      } else if (act.action === 'open') {
        const u = act.args.url, t = this.task({ type: 'open', target: u, title: 'Lezen: ' + (known.get(u) || u).slice(0, 70), status: 'busy' }); this.tasks.push(t); this.show(t); this.cur = t;
        try {
          const p = await web.open(u, this.ac.signal); opened.set(u, p.title || known.get(u) || u); pages.set(u, p.text); evidence += '\n' + p.text;
          const part = web.relevant(p.text, this.request + ' ' + [...queries].join(' '), budget);
          result = `OK, ${p.title || u} (${p.text.length} characters, most relevant parts):\n${part}`; t.status = 'ok';
          this.note('tool', `Gelezen: ${p.title || u}\n${u}\n${clip(part, 2500)}`, { action: 'open' });
        } catch (e) { if (this.ac.signal.aborted) throw new Stopped(); known.delete(u); result = 'FAILED: ' + e.message + ' Try another result.'; t.status = 'failed'; t.why = e.message; this.note('bad', `Lezen mislukt: ${e.message}`); }
        this.show(t); this.cur = null;
      } else if (act.action === 'read_file') {
        const ls = numbered(pages.get(act.args.path) || '').split('\n'), from = Math.max(1, act.args.line); let to = from - 1, part = '';
        while (to < ls.length && part.length < budget) part += ls[to++] + '\n';
        result = from > ls.length ? `REJECTED: this file has only ${ls.length} lines.` : `OK, lines ${from} to ${to} of ${ls.length} in ${act.args.path}:\n${clip(part, budget * 2)}`;
        this.note('tool', from > ls.length ? result : `Gelezen: ${act.args.path}, regel ${from} tot ${to}`, { action: 'open' });
      } else if (act.action === 'find') {
        const text = pages.get(act.args.url); let hits = text ? web.findIn(text, act.args.text) : [];
        if (text && !hits.length) for (const [u, t] of pages) if (u !== act.args.url) { const h = web.findIn(t, act.args.text, 4); if (h.length) { hits = h.map(x => `(in ${u})\n${x}`); break; } }
        if (!text) result = 'REJECTED: open that page first. Opened pages:\n' + [...opened.keys()].join('\n');
        else if (!act.args.text.trim()) result = 'REJECTED: empty text.';
        else { result = hits.length ? `OK, ${hits.length} matches for "${act.args.text}":\n` + hits.map((h, i) => `[${i + 1}] ${h}`).join('\n') : `OK, "${act.args.text}" does not occur in this page. Try another word.`;
          this.note('tool', `Gezocht in de pagina naar "${act.args.text}": ${hits.length} treffers${hits.length ? '\n' + clip(hits.join('\n~\n'), 2000) : ''}`, { action: 'find' }); }
      } else if (act.action === 'lyrics') {
        const a = act.args.artist.trim(), ti = act.args.title.trim(), what = [a, ti].filter(Boolean).join(' - ');
        if (!ti && !a) result = 'REJECTED: give at least the title of the song.';
        else {
          songs++; const t = this.task({ type: 'open', target: 'lrclib.net', title: 'Songtekst: ' + clip(what, 70), status: 'busy' }); this.tasks.push(t); this.show(t); this.cur = t;
          try {
            let { results } = await web.lyrics({ artist: a, title: ti }, this.ac.signal);
            if (!results.length && a && ti) ({ results } = await web.lyrics({ query: a + ' ' + ti }, this.ac.signal));
            if (!results.length) { result = `OK, LRCLIB has no song matching "${what}". Check the spelling, or try without the artist.`; t.status = 'failed'; t.why = 'Niet gevonden in LRCLIB'; this.note('warn', `Geen songtekst gevonden in LRCLIB voor "${what}".`); }
            else {
              const best = results[0], text = web.lyricsText(best);
              known.set(best.url, `${best.artist} - ${best.title} (LRCLIB)`); opened.set(best.url, `${best.artist} - ${best.title} (LRCLIB)`); pages.set(best.url, text); evidence += '\n' + text;
              const others = results.slice(1, 5).map(x => `- ${x.artist} - ${x.title}${x.album ? ' (' + x.album + ')' : ''}`).join('\n');
              result = `OK, from LRCLIB, source url ${best.url}:\n${clip(text, this.cloud ? 6000 : 2500)}${others ? '\n\nOther matches:\n' + others : ''}`; t.status = 'ok';
              this.note('tool', `Songtekst uit LRCLIB: ${best.artist} - ${best.title}\n${best.url}\n${clip(text, 1500)}`, { action: 'open' }); this.song(best);
            }
          } catch (e) { if (this.ac.signal.aborted) throw new Stopped(); result = 'FAILED: ' + e.message; t.status = 'failed'; t.why = e.message; this.note('bad', 'Songtekst ophalen mislukt: ' + e.message); }
          this.show(t); this.cur = null;
        }
      } else if (act.action === 'places') {
        const q = act.args.query.trim(), near = act.args.near.trim(), what = near ? `${q} bij ${near}` : q;
        if (!q) result = 'REJECTED: give a name, address or kind of place.';
        else {
          looked++; const t = this.task({ type: 'open', target: 'openstreetmap.org', title: 'Kaart: ' + clip(what, 70), status: 'busy' }); this.tasks.push(t); this.show(t); this.cur = t;
          try {
            // Eerst de plek zelf, dan binnen dat gebied zoeken. Anders vindt "cafe" ook dingen ver weg.
            let around = null;
            if (near) { const c = (await web.places(near, this.ac.signal))[0]; if (!c) throw new Error(`OpenStreetMap kent "${near}" niet.`); around = c; }
            let list = await web.places(q, this.ac.signal, around);
            if (!list.length && around) list = await web.places(`${q} ${near}`, this.ac.signal);
            if (!list.length) { result = `OK, OpenStreetMap found nothing for "${what}". Try other words, a bigger town, or the language of that country.`; t.status = 'failed'; t.why = 'Niets gevonden'; this.note('warn', `Niets gevonden op OpenStreetMap voor "${what}".`); }
            else {
              const text = list.map(web.placeText).join('\n\n'), src = list[0].osm;
              for (const p of list) { known.set(p.osm, p.name + ' (OpenStreetMap)'); opened.set(p.osm, p.name + ' (OpenStreetMap)'); pages.set(p.osm, web.placeText(p)); }
              evidence += '\n' + text;
              result = `OK, ${list.length} places from OpenStreetMap${around ? ' near ' + around.name : ''} (each with its own source url):\n${clip(text, this.cloud ? 6000 : 3000)}`; t.status = 'ok';
              this.note('tool', `Gevonden op OpenStreetMap: ${what}\n${list.map(p => `${p.name}, ${p.short || p.address}`).join('\n')}`, { action: 'open' });
              this.emit({ t: 'map', map: { id: src, query: what, places: list.map(({ name, kind, short, address, lat, lon, osm, hours, website }) => ({ name, kind, short, address, lat, lon, osm, hours, website })) } });
            }
          } catch (e) { if (this.ac.signal.aborted) throw new Stopped(); result = 'FAILED: ' + e.message; t.status = 'failed'; t.why = e.message; this.note('bad', 'Kaart zoeken mislukt: ' + e.message); }
          this.show(t); this.cur = null;
        }
      } else if (act.action === 'calc') {
        try { const v = calc(act.args.expression); sums++; result = `OK, ${act.args.expression} = ${v}`; evidence += `\n${act.args.expression} = ${v}`; this.note('tool', `Berekend: ${act.args.expression} = ${v}`, { action: 'calc' }); }
        catch (e) { result = 'FAILED: ' + e.message; }
      } else {
        const reply = act.args.reply.trim(), sources = [...new Set(act.args.sources || [])].filter(u => opened.has(u));
        const madeUp = inMedia ? [] : unsupported(reply, evidence);
        let bad = '';
        if (!reply) bad = 'the reply is empty.';
        else if (lookup && !queries.size && !songs && !looked && !sums && !this.files.length && strikes < 2) bad = 'this is a factual question. Search first, then open a page.';
        else if (lookup && queries.size && !webRead() && !readable.length && known.size && strikes < 2) bad = 'open at least one of the results first and use what it says.';
        else if (lookup && webRead() && !sources.length && strikes < 2) bad = 'give the urls of the opened pages you used as sources.';
        else if (strict && madeUp.length && strikes < 2) bad = `these numbers are not in any result or page you read: ${madeUp.slice(0, 6).join(', ')}. Use only numbers from the sources, or look them up.`;
        // Elke bewering moet terug te vinden zijn: een controleur citeert de bron, de app checkt het citaat.
        let wrong = [];
        if (!bad && lookup && opened.size) { wrong = await this.checkClaims(reply, pages); if (wrong.length && strikes < 3) bad = `these claims are not supported by the pages you read: ${wrong.map(w => '"' + w + '"').join('; ')}. Use find to look them up in the page and correct them, or leave them out.`; }
        if (bad) { strikes++; result = 'REJECTED: ' + bad; }
        else {
          if (wrong.length && !webRead()) warn = `Niet letterlijk teruggevonden in je bestand: ${wrong.join('; ')}.`;
          else if (wrong.length) {
            warn = `Kon niet in de bronnen terugvinden: ${wrong.join('; ')}.`; this.note('warn', warn);
            this.outcome = 'Ik kon hier geen antwoord op vinden dat ik met de gelezen bronnen kan onderbouwen.' + (opened.size ? '\n\nGelezen:\n' + [...opened].map(([u, ti]) => `- ${ti}: ${u}`).join('\n') : '') + '\n\nHet model dacht dit, maar dat staat niet in de bronnen, dus wees voorzichtig:\n> ' + reply.replace(/\n/g, ' ');
            return this.emit({ t: 'end', ok: true, text: this.outcome, doubts: ['Niet onderbouwd door de bronnen'] });
          }
          else if (lookup && !opened.size) warn = 'Niet opgezocht: dit antwoord komt uit het geheugen van het model en kan fout zijn.';
          else if (strict && madeUp.length) warn = `Let op: deze getallen staan niet in de bronnen: ${madeUp.slice(0, 6).join(', ')}.`;
          // Gewone stand: alleen een regel in het verloop, geen waarschuwing onder het antwoord.
          else if (madeUp.length && webRead()) this.note('tool', `Uit eigen kennis van het model, niet uit de gelezen pagina's: ${madeUp.slice(0, 6).join(', ')}.`);
          if (warn) this.note('warn', warn);
          this.outcome = reply + (sources.length ? '\n\nBronnen:\n' + sources.map(u => `- ${opened.get(u)}: ${u}`).join('\n') : '');
          return this.emit({ t: 'end', ok: true, text: this.outcome, doubts: warn ? [warn] : [] });
        }
        this.note('bad', clip(result, 600));
      }
      messages.push({ role: 'assistant', content: clip(JSON.stringify(act) || '', 1500) }, { role: 'user', content: (step >= steps - 4 ? 'Answer now. ' : '') + 'RESULT: ' + result });
      while (messages.reduce((n, m) => n + m.content.length, 0) > (this.cloud ? 30000 : (NUM_CTX - 2800) * 3) && messages.length > base + 2) messages.splice(base, 2);
    }
    // Niet streng: dan toch een gewoon antwoord, zonder gereedschap.
    if (!strict) {
      const a = await this.llm('Assistent', [{ role: 'system', content: `You are a helpful assistant. Today is ${today}. Answer the question in the language of the user, from the information in the conversation and your own knowledge. Reply with ONE JSON object: {"answer": "..."}` }, { role: 'user', content: this.request + given + (evidence.length > this.request.length + 20 ? '\n\nINFORMATION FOUND:\n' + web.relevant(evidence, this.request, budget) : '') }], obj({ answer: str() }), { temp: 0.4, max: this.cloud ? 4096 : 2500 });
      if (a?.answer?.trim()) { this.outcome = a.answer.trim(); return this.emit({ t: 'end', ok: true, text: this.outcome, doubts: [] }); }
      this.outcome = 'Het model gaf geen bruikbaar antwoord. Probeer het opnieuw.'; return this.emit({ t: 'end', ok: false, text: this.outcome });
    }
    this.outcome = 'Het lukte niet om een antwoord te vinden dat ik met bronnen kan onderbouwen.' + (opened.size ? '\n\nWel gelezen:\n' + [...opened].map(([u, ti]) => `- ${ti}: ${u}`).join('\n') : '');
    this.emit({ t: 'end', ok: true, text: this.outcome, doubts: ['Geen onderbouwd antwoord gevonden'] });
  }

  async checkClaims(reply, pages) {
    this.emit({ t: 'phase', text: 'Bronnen controleren' });
    const src = [...pages].map(([u, t]) => `SOURCE ${u}:\n${web.relevant(t, reply, this.cloud ? 6000 : 1800)}`).join('\n\n');
    const v = await this.llm('Controleur', [{ role: 'system', content: 'You check an answer against its sources. List every factual claim in the ANSWER (names, numbers, dates, times, amounts). For each claim copy the supporting text (a sentence or a table row, at most 200 characters) LITERALLY from the SOURCES. If no source text supports the claim, quote "". Never quote the answer itself. Saying that something could not be found is not a claim: skip it.' },
      { role: 'user', content: `QUESTION: ${clip(this.request, 500)}\n\nANSWER:\n${clip(reply, 3000)}\n\nSOURCES:\n${src}` }],
      obj({ claims: { type: 'array', maxItems: 10, items: obj({ claim: str(200), quote: str(260) }) } }), { temp: 0, max: 1500 });
    if (!v) { this.note('warn', 'De bronnencontrole gaf geen bruikbaar antwoord.'); return []; }
    const tok = s => (s.toLowerCase().match(/[\p{L}\d]+/gu) || []).join(' '), all = tok([...pages.values()].join('\n')), asked = nums(this.request);
    const found = q => { const t = tok(q); if (t.length < 8) return false; if (all.includes(t)) return true;
      const w = t.split(' '), parts = []; for (let i = 0; i < w.length; i += 5) parts.push(w.slice(i, i + 6).join(' ')); return parts.filter(p => all.includes(p)).length >= parts.length * 0.75; };
    // Tweede weg, zonder model: alle getallen van de bewering staan in dezelfde volgorde op een regel van de bron, en de namen staan in de bron.
    const lines = [...pages.values()].join('\n').split('\n'), flat = s => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase(), allFlat = flat([...pages.values()].join('\n'));
    const onOneLine = claim => { const ns = (claim.match(/\d+/g) || []).filter(n => !asked.includes(n)); if (ns.length < 2) return false;
      const names = (claim.match(/\p{Lu}[\p{L}'-]{2,}/gu) || []).slice(1); if (!names.every(n => allFlat.includes(flat(n)))) return false;
      // De getallen staan dicht bij elkaar, en een naam uit de bewering staat op dezelfde of een aangrenzende regel.
      const near = (names.length ? names : (claim.match(/\p{Lu}[\p{L}'-]{2,}/gu) || [])).map(flat);
      return lines.some((l, k) => { const ln = [...l.matchAll(/\d+/g)];
        for (let i = 0; i + ns.length <= ln.length; i++) if (ns.every((n, j) => ln[i + j][0] === n) && ln[i + ns.length - 1].index - ln[i].index <= 8 * ns.length) {
          const around = flat(lines.slice(Math.max(0, k - 1), k + 2).join(' ')); if (!near.length || near.some(n => around.includes(n))) return true; }
        return false; }); };
    const notFound = c => /\b(not|niet|geen|no|nergens|couldn't|unable)\b.{0,50}\b(gevonden|vinden|vond|found|find|vermeld|mentioned|available|beschikbaar|bekend)\b/i.test(c);
    const wrong = v.claims.filter(c => c.claim.trim() && !notFound(c.claim) && !onOneLine(c.claim) && !(found(c.quote) && nums(c.claim).every(n => nums(c.quote).includes(n) || asked.includes(n)))).map(c => c.claim.trim());
    this.note(wrong.length ? 'bad' : 'ok', wrong.length ? `Niet terug te vinden in de bronnen:\n${wrong.map(w => '• ' + w).join('\n')}` : `Alle ${v.claims.length} beweringen staan letterlijk in de bronnen.`);
    return wrong;
  }

  async finish(chat) {
    this.emit({ t: 'phase', text: 'Antwoord schrijven' });
    const facts = this.facts.join('\n');
    if (!chat && this.tasks.every(t => t.type === 'inspect')) {  // bevindingen direct tonen, niet nog eens laten navertellen
      this.outcome = this.facts.filter(f => f.startsWith('Bevinding: ')).map(f => f.slice(11)).join('\n');
      return this.emit({ t: 'end', ok: true, text: this.outcome, facts: this.facts.filter(f => !f.startsWith('Bevinding')) });
    }
    const answer = await this.llm('Antwoord', chat
      ? [{ role: 'system', content: 'You are the assistant inside the app "Stap voor stap". Answer the question itself, briefly, in the language of the user (Dutch question means Dutch answer). Only if the user asks what you can do: you can create and edit files in the project folder, read and search files, run commands after permission, and answer questions. Big requests are split into small subtasks that are checked and retried. You cannot browse the internet.' }, ...this.history.slice(-3).flatMap(h => [{ role: 'user', content: this.asked(h, 500) }, { role: 'assistant', content: clip(h.outcome, 800) }]), { role: 'user', content: this.request + this.fileText() }]
      : [{ role: 'system', content: `Report the outcome to the user in ${dutch(this.request) ? 'Dutch (Nederlands)' : 'the language of their request'}, in at most 5 sentences. Speak to the user directly ("I made..."), never about "the user" or "the facts".` + ' Use ONLY the FACTS. Repeat values from the facts exactly. Do not add advice.' }, { role: 'user', content: `REQUEST: ${clip(this.request, 2000)}\n\nFACTS:\n${clip(facts, 6000)}` }], obj({ answer: str() }), { temp: 0.2, max: 800 });
    const said = (answer?.answer || '').replace(/\/no_\w+/g, '').trim();
    // Model herhaalt soms alleen de vraag: dan spreken de feiten.
    const brief = this.facts.map(f => f.split('\n')[0]).join('\n');
    // Alleen bij uitgevoerd werk filteren. Een gewoon gesprek gaat altijd ongewijzigd door.
    const echo = !chat && (said === this.request || (this.request.length > 20 && said.startsWith(this.request)) || /^\+ /m.test(said));
    this.outcome = (said && !echo ? said : '') || (chat ? 'Er kwam geen antwoord, probeer het opnieuw.' : brief);
    if (this.url && !this.outcome.includes(this.url.replace(/\/$/, ''))) this.outcome += '\n\n' + this.url;
    this.emit({ t: 'end', ok: true, text: this.outcome, facts: chat ? [] : this.facts, doubts: [...this.tasks.filter(t => t.doubt).map(t => t.title), ...(this.skipped || []).filter(s => !this.tasks.some(t => t.title === s && t.status === 'ok')).map(s => 'niet gelukt: ' + s)] });
  }
}
