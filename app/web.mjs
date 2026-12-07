// Eigen zoeker en paginalezer: zoekresultaten scrapen en pagina's omzetten naar platte tekst.
// Alleen openbare adressen: nooit iets op deze pc of in het thuisnetwerk.
import dns from 'node:dns/promises';
import net from 'node:net';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const MAX_BYTES = 3e6;
// Wikimedia vraagt een herkenbare naam met een adres waar je meer over het programma leest.
const WIKI_UA = 'StapVoorStap/1.0 (https://github.com/JustMrKoala/stap-voor-stap)';
const sleepMs = ms => new Promise(r => setTimeout(r, ms));

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: ',', mdash: ',', hellip: '...', laquo: '"', raquo: '"', lsquo: "'", rsquo: "'", ldquo: '"', rdquo: '"', euro: 'EUR', copy: '(c)', reg: '(R)', deg: ' graden', eacute: 'é', egrave: 'è', euml: 'ë', iuml: 'ï', ouml: 'ö', uuml: 'ü', auml: 'ä', ccedil: 'ç', aacute: 'á', oacute: 'ó', times: 'x', middot: '·', bull: '•', shy: '' };
export const decode = s => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, c) => c[0] === '#' ? (n => n > 0 && n < 0x110000 ? String.fromCodePoint(n) : '')(c[1].toLowerCase() === 'x' ? parseInt(c.slice(2), 16) : +c.slice(1)) : NAMED[c.toLowerCase()] ?? m);
const TAG = /<(\/?)([a-zA-Z][\w:-]*)(?:[^>"']|"[^"]*"|'[^']*')*>/g;
const strip = s => decode(s.replace(TAG, ' ').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

function privateIp(ip) {
  if (net.isIPv4(ip)) { const [a, b] = ip.split('.').map(Number); return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224; }
  const x = ip.toLowerCase(); if (x.startsWith('::ffff:')) return privateIp(x.slice(7));
  return x === '::' || x === '::1' || /^f[cd]/.test(x) || /^fe[89ab]/.test(x);
}
async function publicUrl(raw) {
  let u; try { u = new URL(raw); } catch { throw new Error('Dit is geen geldig webadres.'); }
  if (!/^https?:$/.test(u.protocol)) throw new Error('Alleen http en https adressen.');
  if (u.username || u.password) throw new Error('Adressen met een wachtwoord worden niet geopend.');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (/^(localhost|.*\.local|.*\.internal|.*\.lan|.*\.home)$/i.test(host)) throw new Error('Adressen op deze pc of in je netwerk worden niet geopend.');
  const ips = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true }).catch(() => { throw new Error(`${host} bestaat niet of is niet bereikbaar.`); })).map(a => a.address);
  if (!ips.length || ips.some(privateIp)) throw new Error('Adressen op deze pc of in je netwerk worden niet geopend.');
  return u;
}

// Zelf redirects volgen, zodat elke tussenstap ook gecontroleerd wordt.
async function get(raw, { signal, headers = {}, form } = {}) {
  let u = await publicUrl(raw), r, retried = false;
  for (let hop = 0; ; hop++) {
    const t = AbortSignal.timeout(20000);
    // Wikimedia wil een eerlijke naam van het programma, geen nagedane browser.
    const ua = /(^|\.)((wikipedia|wikimedia|wiktionary|wikidata)\.org|lrclib\.net)$/i.test(u.hostname) ? WIKI_UA : UA;
    r = await fetch(u, { redirect: 'manual', method: form ? 'POST' : 'GET', body: form ? new URLSearchParams(form) : undefined, signal: signal ? AbortSignal.any([signal, t]) : t,
      headers: { 'user-agent': ua, 'accept-language': 'nl,en;q=0.8', accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5', ...headers } });
    if (r.status === 429 && !retried && !form) { retried = true; if (r.body) await r.body.cancel(); await new Promise(res => setTimeout(res, 1500)); continue; }
    if (r.status >= 300 && r.status < 400 && r.headers.get('location')) {
      if (hop >= 5) throw new Error('Te veel doorverwijzingen.');
      u = await publicUrl(new URL(r.headers.get('location'), u).href); form = undefined; continue;
    }
    break;
  }
  const chunks = []; let size = 0;
  if (r.body) for await (const c of r.body) { size += c.length; if (size > MAX_BYTES) break; chunks.push(c); }
  const buf = Buffer.concat(chunks), type = r.headers.get('content-type') || '';
  let cs = (type.match(/charset=([\w-]+)/i) || buf.subarray(0, 3000).toString('latin1').match(/<meta[^>]+charset=["']?([\w-]+)/i) || [])[1] || 'utf-8';
  let text; try { text = new TextDecoder(cs).decode(buf); } catch { text = new TextDecoder().decode(buf); }
  return { status: r.status, type, url: u.href, text };
}

const dedupe = list => { const seen = new Set(); return list.filter(r => { const k = r.url.replace(/[#?].*$/, '').replace(/\/$/, ''); if (seen.has(k) || !/^https?:/.test(r.url)) return false; seen.add(k); return true; }); };
async function duck(q, signal) {
  const r = await get('https://html.duckduckgo.com/html/', { signal, form: { q, kl: 'nl-nl' } });
  const out = [];
  for (const m of r.text.matchAll(/<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?(?:class="result__snippet"[^>]*>([\s\S]*?)<\/a>|<\/div>\s*<\/div>)/g)) {
    let url = decode(m[1]); const ud = url.match(/[?&]uddg=([^&]+)/); if (ud) url = decodeURIComponent(ud[1]); if (url.startsWith('//')) url = 'https:' + url;
    if (/duckduckgo\.com\/y\.js|ad_domain/.test(url)) continue;  // advertenties
    out.push({ title: strip(m[2]), url, snippet: strip(m[3] || '') });
  }
  return out;
}
async function bing(q, signal) {
  const r = await get('https://www.bing.com/search?q=' + encodeURIComponent(q) + '&setlang=nl&cc=NL', { signal });
  const out = [];
  for (const m of r.text.matchAll(/<li class="b_algo"[\s\S]*?<h2[^>]*><a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a><\/h2>([\s\S]*?)<\/li>/g)) {
    let url = decode(m[1]); const u = url.match(/[?&]u=a1([^&]+)/);
    if (u) { try { url = Buffer.from(u[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'); } catch {} }
    const p = m[3].match(/<p[^>]*>([\s\S]*?)<\/p>/);
    out.push({ title: strip(m[2]), url, snippet: strip(p ? p[1] : m[3]).slice(0, 400) });
  }
  return out;
}

// Wikipedia heeft een echte zoek API: betrouwbaar als de zoekmachines ons weren.
const wikiCache = new Map();
async function wiki(q, signal) {
  const langs = /[ëïéèäöü]|\b(het|een|hoe|wat|wie|waar|welke|wanneer|waarom|uitslag|winnaar)\b/i.test(q) ? ['nl', 'en'] : ['en', 'nl'];
  const ask = async (lang, srsearch, n) => {
    const k = lang + '|' + srsearch, hit = wikiCache.get(k);
    if (hit && Date.now() - hit.at < 15 * 60000) return hit.list;
    let r;
    for (let i = 0; i < 2; i++) {
      r = await fetch(`https://${lang}.wikipedia.org/w/api.php?` + new URLSearchParams({ action: 'query', list: 'search', srsearch, format: 'json', srlimit: String(n), utf8: '1' }),
        { headers: { 'user-agent': WIKI_UA }, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000) }).catch(e => { if (signal?.aborted) throw e; return null; });
      if (r?.status !== 429) break;
      await sleepMs(2500);
    }
    if (!r?.ok) return [];
    const list = ((await r.json()).query?.search || []).map(s => ({ title: s.title + ' (Wikipedia)', url: `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(s.title.replace(/ /g, '_'))}`, snippet: strip(s.snippet) }));
    wikiCache.set(k, { at: Date.now(), list }); if (wikiCache.size > 200) wikiCache.delete(wikiCache.keys().next().value);
    return list;
  };
  // Eigennamen en jaartallen moeten in de titel staan: zo komt "2025 Tour de France" bovenaan, niet een lijst of een persoon.
  const key = [...new Set(q.match(/\b(\p{Lu}[\p{L}\d'-]+|\d{3,4})\b/gu) || [])].filter(w => !STOP.has(w.toLowerCase())).slice(0, 4);
  // Na elkaar, niet tegelijk: Wikipedia weigert anders.
  const titled = [], plain = [];
  if (key.length >= 2) for (const l of langs) titled.push(...await ask(l, key.map(w => 'intitle:' + w).join(' '), 3));
  for (const l of langs) { plain.push(...await ask(l, q, 4)); if (plain.length >= 4) break; }
  return [...titled, ...plain];
}
// Een zoekmachine die ons als robot ziet, geeft soms resultaten die nergens over gaan.
const onTopic = (q, list) => { const w = words(q); if (!w.length) return list; const need = w.length <= 3 ? w.length : Math.ceil(w.length * 0.6);
  return list.filter(r => { const t = (r.title + ' ' + r.snippet + ' ' + r.url).toLowerCase(); return w.filter(x => t.includes(x.length > 5 ? x.slice(0, -2) : x)).length >= need; }); };

// Zoeken: DuckDuckGo, dan Bing, dan Wikipedia.
export async function search(q, signal) {
  q = String(q || '').trim().slice(0, 200); if (!q) throw new Error('Lege zoekvraag.');
  const errors = [];
  for (const [name, fn] of [['DuckDuckGo', duck], ['Bing', bing], ['Wikipedia', wiki]]) {
    try { const all = dedupe(await fn(q, signal)), r = (name === 'Wikipedia' ? all : onTopic(q, all)).slice(0, 8); if (r.length >= (name === 'Wikipedia' ? 1 : 2)) return { engine: name, results: r }; errors.push(name + ': geen bruikbare resultaten'); }
    catch (e) { if (signal?.aborted) throw e; errors.push(name + ': ' + e.message); }
  }
  throw new Error('Zoeken lukte niet (' + errors.join('; ') + ').');
}

// Blokken met een bepaalde class weghalen, inclusief alles wat erin genest zit. Werkt op genormaliseerde tags.
function dropBlocks(h, cls) {
  const open = /<(div|ul|nav|table|section|aside)\b class="([^"]*)">/gi; let out = '', from = 0, m;
  while ((m = open.exec(h))) {
    if (!m[2].split(' ').some(c => cls.test(c))) continue;
    const tag = m[1].toLowerCase(), re = new RegExp(`<(/?)${tag}\\b[^>]*>`, 'gi'); re.lastIndex = m.index; let depth = 0, end = h.length, t;
    while ((t = re.exec(h))) { depth += t[1] ? -1 : 1; if (depth === 0) { end = re.lastIndex; break; } }
    out += h.slice(from, m.index) + ' '; from = end; open.lastIndex = end;
  }
  return out + h.slice(from);
}

// HTML naar leesbare tekst met koppen als "## ".
export function toText(html) {
  const title = strip((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '');
  let h = html.replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style|noscript|svg|template|iframe|head|form|button|select)\b[\s\S]*?<\/\1>/gi, ' ');
  // Attributen kunnen zelf ">" bevatten (Wikipedia zet er JSON in). Eerst elke tag terugbrengen tot naam en class.
  h = h.replace(TAG, (m, slash, name) => { const c = m.match(/\sclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i); return `<${slash}${name.toLowerCase()}${c && !slash ? ` class="${(c[1] ?? c[2]).replace(/[<>"]/g, '')}"` : ''}>`; })
    .replace(/<(sup|span)\b[^>]*class="[^"]*\b(reference|mw-editsection)\b[^"]*"[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    // Regeleinden uit de bron tellen niet: alleen de tags bepalen de regels (anders valt elke tabelcel op een eigen regel).
    .replace(/\s+/g, ' ');
  // Menu's en navigatieblokken weg, met hun geneste div's.
  h = dropBlocks(h, /^(navbox|noprint|vector-menu|mw-portlet|vector-page-toolbar|vector-header|vector-toc|sidebar|shortdescription|interlanguage|mw-jump-link|catlinks|printfooter|mw-footer|cookie|consent)/i);
  const main = h.match(/<(article|main)\b[\s\S]*<\/\1>/i);
  if (main && strip(main[0]).length > 600) h = main[0];
  else h = h.replace(/<(nav|footer|header|aside)\b[\s\S]*?<\/\1>/gi, ' ');
  h = h.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (m, n, t) => `\n\n## ${strip(t)}\n`)
    .replace(/<li[^>]*>/gi, '\n• ').replace(/<(br|hr)[^>]*>/gi, '\n').replace(/<\/(p|div|tr|li|table|section|article|blockquote|dd|dt|pre)>/gi, '\n').replace(/<\/t[dh]>/gi, ' | ');
  const text = decode(h.replace(/<[^>]*>/g, ' ')).split('\n').map(l => l.replace(/[ \t ]+/g, ' ').trim()).filter((l, i, a) => l && !(l === '•' || l === a[i - 1] || /^(\[ ?(edit|bewerken|bron bewerken) ?\]|toggle the table of contents|jump to content|naar navigatie springen)$/i.test(l))).join('\n').replace(/\[ ?\d{1,3} ?\]/g, '');
  return { title, text };
}

export async function open(url, signal) {
  const r = await get(url, { signal });
  if (r.status >= 400) throw new Error(`De pagina gaf foutcode ${r.status}.`);
  if (/pdf|image|video|audio|zip|octet-stream/i.test(r.type)) throw new Error('Dit is geen webpagina maar een ' + (r.type.split(';')[0] || 'bestand') + '. Dat kan ik niet lezen.');
  if (/json|text\/plain|xml/i.test(r.type) && !/html/i.test(r.type)) return { url: r.url, title: '', text: r.text.slice(0, 200000) };
  const t = toText(r.text);
  if (t.text.length < 200 && /enable javascript|javascript is (disabled|required)|captcha|cloudflare/i.test(r.text)) throw new Error('Deze pagina laat zich niet lezen zonder browser (javascript of een robotcontrole).');
  return { url: r.url, ...t, html: r.text };
}

// Zoeken binnen een gelezen pagina, zoals Ctrl+F: elke treffer met de regels eromheen.
export function findIn(text, needle, max = 8) {
  // Hoofdletters en accenten tellen niet: "Pogacar" vindt ook "Pogačar".
  const flat = s => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ');
  const lines = text.split('\n'), n = flat(needle).trim(), hits = [];
  if (!n) return hits;
  for (let i = 0; i < lines.length && hits.length < max; i++) if (flat(lines[i]).includes(n)) {
    const a = Math.max(0, i - 1), b = Math.min(lines.length, i + 3);
    hits.push(lines.slice(a, b).map(l => l.length > 600 ? l.slice(0, 600) + '...' : l).join('\n')); i = b - 1;
  }
  return hits;
}

// De stukken tekst die het meest over de vraag gaan, in de originele volgorde.
const STOP = new Set('de het een en van in op te dat die is zijn voor met als aan er om ook wat hoe wie welke waar wanneer waarom niet maar bij door naar over uit nog wel dan kan the a an of and to is are was for on with as by at from that this what how who which when where why'.split(' '));
export const words = s => [...new Set((s.toLowerCase().match(/[\p{L}\d]{3,}/gu) || []).filter(w => !STOP.has(w)))];
export function relevant(text, query, budget = 3000) {
  if (text.length <= budget) return text;
  const lines = text.split('\n'), q = words(query);
  const score = l => { const lw = l.toLowerCase(); return q.reduce((n, w) => n + (lw.includes(w) ? 1 : lw.includes(w.slice(0, Math.max(4, w.length - 2))) ? 0.5 : 0), 0) + (/\d/.test(l) ? 0.3 : 0) + (l.startsWith('## ') ? 0.2 : 0); };
  const ranked = lines.map((l, i) => ({ i, s: score(l), n: l.length })).filter(x => x.s > 0).sort((a, b) => b.s - a.s || a.i - b.i);
  // Het begin (inleiding, infobox) gaat altijd mee: daar staan vaak de kernfeiten.
  const keep = new Set(); let used = 0;
  for (let i = 0; i < lines.length && used < budget * 0.2; i++) { keep.add(i); used += lines[i].length + 1; }
  for (const x of ranked) { if (used > budget) break; for (const j of [x.i - 1, x.i, x.i + 1]) if (j >= 0 && j < lines.length && !keep.has(j)) { keep.add(j); used += lines[j].length + 1; } }
  let out = '', prev = -2;
  for (const i of [...keep].sort((a, b) => a - b)) { out += (i > prev + 1 ? '\n[...]\n' : '\n') + lines[i]; prev = i; }
  return out.trim().slice(0, budget + 400);
}

// Songteksten uit LRCLIB (lrclib.net): open database met gewone en getimede teksten (LRC).
const plainOf = s => s.replace(/^\[[\d:.]+\]\s?/gm, '');
export async function lyrics({ artist = '', title = '', query = '' }, signal) {
  const params = new URLSearchParams();
  if (title.trim()) { params.set('track_name', title.trim()); if (artist.trim()) params.set('artist_name', artist.trim()); }
  else params.set('q', (query || artist).trim());
  const r = await get('https://lrclib.net/api/search?' + params, { signal, headers: { accept: 'application/json' } });
  if (r.status !== 200) throw new Error(`LRCLIB gaf ${r.status}.`);
  let list; try { list = JSON.parse(r.text); } catch { throw new Error('LRCLIB gaf geen geldig antwoord.'); }
  if (!Array.isArray(list) || !list.length) return { results: [] };
  // Beste treffer: titel en artiest kloppen, en er is echt tekst.
  const want = words([artist, title, query].join(' '));
  const score = x => { const t = (x.trackName + ' ' + x.artistName).toLowerCase(); return want.filter(w => t.includes(w)).length + (x.plainLyrics || x.syncedLyrics ? 2 : 0) + (x.syncedLyrics ? 0.5 : 0) - (x.instrumental ? 3 : 0); };
  const results = list.slice(0, 20).map(x => ({ id: x.id, artist: x.artistName, title: x.trackName, album: x.albumName, duration: x.duration, instrumental: !!x.instrumental,
    plain: x.plainLyrics || (x.syncedLyrics ? plainOf(x.syncedLyrics) : ''), synced: x.syncedLyrics || '', url: 'https://lrclib.net/api/get/' + x.id }))
    .map((x, i) => ({ x, s: score(list[i]) - i * 0.01 })).sort((a, b) => b.s - a.s).map(y => y.x);
  return { results };
}
// Plaatsen opzoeken in OpenStreetMap via Nominatim. Hun regels: een eerlijke programmanaam en hooguit een verzoek per seconde.
let lastOsm = 0;
export async function places(q, signal, near = null) {
  const wait = lastOsm + 1100 - Date.now(); if (wait > 0) await sleepMs(wait); lastOsm = Date.now();
  const params = new URLSearchParams({ q, format: 'jsonv2', limit: '8', addressdetails: '1', extratags: '1', 'accept-language': 'nl,en' });
  if (near) { const d = 0.15; params.set('viewbox', `${near.lon - d},${near.lat + d},${near.lon + d},${near.lat - d}`); params.set('bounded', '1'); }
  const r = await fetch('https://nominatim.openstreetmap.org/search?' + params, { headers: { 'user-agent': WIKI_UA, accept: 'application/json' }, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000) });
  if (r.status === 429) throw new Error('OpenStreetMap vraagt even te wachten. Probeer het zo opnieuw.');
  if (!r.ok) throw new Error(`OpenStreetMap gaf ${r.status}.`);
  const list = await r.json();
  return (Array.isArray(list) ? list : []).map(x => {
    const a = x.address || {}, e = x.extratags || {};
    const street = [a.road, a.house_number].filter(Boolean).join(' '), town = a.city || a.town || a.village || a.municipality || '';
    return { name: x.name || x.display_name.split(',')[0], kind: (x.type || '').replace(/_/g, ' '), category: x.category || '', address: x.display_name,
      short: [street, [a.postcode, town].filter(Boolean).join(' '), a.country].filter(Boolean).join(', '),
      lat: +x.lat, lon: +x.lon, bbox: (x.boundingbox || []).map(Number), osm: `https://www.openstreetmap.org/${x.osm_type}/${x.osm_id}`,
      hours: e.opening_hours || '', phone: e.phone || e['contact:phone'] || '', website: e.website || e['contact:website'] || '' };
  });
}
export const placeText = p => `${p.name} (${p.kind}${p.category && p.category !== p.kind ? ', ' + p.category : ''})\nAdres: ${p.address}\nCoördinaten: ${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}` +
  (p.hours ? `\nOpeningstijden: ${p.hours}` : '') + (p.phone ? `\nTelefoon: ${p.phone}` : '') + (p.website ? `\nWebsite: ${p.website}` : '') + `\nOpenStreetMap: ${p.osm}`;

export const lyricsText = x => `${x.artist} - ${x.title}${x.album ? ` (album: ${x.album})` : ''}${x.duration ? `, ${Math.floor(x.duration / 60)}:${String(Math.round(x.duration % 60)).padStart(2, '0')}` : ''}\n` +
  (x.instrumental ? 'Instrumental, no lyrics.' : x.plain || 'No lyrics in LRCLIB for this song.');
