// Alle modelaanbieders achter een enkele functie: chat() levert stukjes tekst.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const NUM_CTX = +(process.env.NUM_CTX || 8192);
export const OLLAMA = process.env.OLLAMA_URL || 'http://127.0.0.1:11434';
const p = (name, url, env, extra = {}) => ({ name, url, env, kind: 'openai', ...extra });
export const PROVIDERS = {
  ollama: { name: 'Ollama (lokaal)', kind: 'ollama', local: true },
  lmstudio: p('LM Studio (lokaal)', 'http://127.0.0.1:1234/v1', null, { local: true }),
  llamacpp: p('llama.cpp of vLLM (lokaal)', 'http://127.0.0.1:8080/v1', null, { local: true }),
  groq: p('Groq', 'https://api.groq.com/openai/v1', 'GROQ_API_KEY'),
  openai: p('OpenAI', 'https://api.openai.com/v1', 'OPENAI_API_KEY'),
  anthropic: p('Anthropic', 'https://api.anthropic.com/v1', 'ANTHROPIC_API_KEY', { kind: 'anthropic' }),
  google: p('Google Gemini', 'https://generativelanguage.googleapis.com/v1beta/openai', 'GEMINI_API_KEY'),
  openrouter: p('OpenRouter', 'https://openrouter.ai/api/v1', 'OPENROUTER_API_KEY'),
  mistral: p('Mistral', 'https://api.mistral.ai/v1', 'MISTRAL_API_KEY'),
  deepseek: p('DeepSeek', 'https://api.deepseek.com/v1', 'DEEPSEEK_API_KEY'),
  xai: p('xAI', 'https://api.x.ai/v1', 'XAI_API_KEY'),
  cerebras: p('Cerebras', 'https://api.cerebras.ai/v1', 'CEREBRAS_API_KEY'),
  together: p('Together AI', 'https://api.together.xyz/v1', 'TOGETHER_API_KEY'),
  fireworks: p('Fireworks', 'https://api.fireworks.ai/inference/v1', 'FIREWORKS_API_KEY'),
  sambanova: p('SambaNova', 'https://api.sambanova.ai/v1', 'SAMBANOVA_API_KEY'),
  nvidia: p('NVIDIA NIM', 'https://integrate.api.nvidia.com/v1', 'NVIDIA_API_KEY'),
  deepinfra: p('DeepInfra', 'https://api.deepinfra.com/v1/openai', 'DEEPINFRA_API_KEY'),
  huggingface: p('Hugging Face', 'https://router.huggingface.co/v1', 'HF_TOKEN'),
  cohere: p('Cohere', 'https://api.cohere.ai/compatibility/v1', 'COHERE_API_KEY'),
  perplexity: p('Perplexity', 'https://api.perplexity.ai', 'PERPLEXITY_API_KEY'),
  moonshot: p('Moonshot', 'https://api.moonshot.ai/v1', 'MOONSHOT_API_KEY'),
  zai: p('Z.ai', 'https://api.z.ai/api/paas/v4', 'ZAI_API_KEY'),
  custom: p('Andere (OpenAI compatibel)', '', null, { custom: true }),
  bundel: { name: 'Bundel (doorschakelen)', kind: 'bundle' },
};
export const KEY_ENVS = Object.values(PROVIDERS).map(x => x.env).filter(Boolean);

// Sleutels: in het geheugen, en op verzoek versleuteld op schijf met Windows DPAPI (alleen dit account kan ze lezen).
const FILE = process.env.KEYS_FILE || path.join(process.env.APPDATA || os.homedir(), 'stap-voor-stap', 'sleutels.json');
const keys = new Map();
let disk = {};
try { disk = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch {}
const ps = (script, input) => {
  const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { input, encoding: 'utf8', timeout: 20000, windowsHide: true });
  if (r.status !== 0 || !r.stdout.trim()) throw new Error('Versleutelen met Windows is niet gelukt.');
  return r.stdout.trim();
};
// De bundel: aanbieders met elk een model, op volgorde. Lukt de eerste niet, dan neemt de volgende het over.
const BFILE = path.join(process.env.DATA_DIR || path.join(process.env.APPDATA || os.homedir(), 'stap-voor-stap'), 'bundel.json');
let members = [];
try { members = JSON.parse(fs.readFileSync(BFILE, 'utf8')).members || []; } catch {}
export const bundle = () => members.map(m => ({ ...m }));
export function setBundle(list) {
  if (!Array.isArray(list) || list.length > 12) throw new Error('Een bundel heeft hoogstens 12 leden.');
  const out = list.map(m => ({ provider: String(m?.provider || ''), model: String(m?.model || '').trim().slice(0, 200) }));
  for (const m of out) {
    if (!PROVIDERS[m.provider] || m.provider === 'bundel') throw new Error('Onbekende aanbieder in de bundel.');
    if (!m.model) throw new Error(`Kies een model voor ${PROVIDERS[m.provider].name} in de bundel.`);
  }
  members = out; fs.mkdirSync(path.dirname(BFILE), { recursive: true }); fs.writeFileSync(BFILE + '.tmp', JSON.stringify({ members }, null, 1)); fs.renameSync(BFILE + '.tmp', BFILE);
}
const cool = new Map();  // lid -> tijdstip waarop het weer mag
const tag = m => m.provider + '|' + m.model;
const store = () => { fs.mkdirSync(path.dirname(FILE), { recursive: true }); fs.writeFileSync(FILE, JSON.stringify(disk)); };
function getKey(id) {
  if (keys.has(id)) return keys.get(id);
  if (disk[id]?.key) {
    try { const k = ps('$s = [Console]::In.ReadToEnd().Trim() | ConvertTo-SecureString; [Net.NetworkCredential]::new("", $s).Password', disk[id].key); keys.set(id, k); return k; } catch { return ''; }
  }
  return process.env[PROVIDERS[id].env] || '';
}
export function setKey(id, key, save) {
  if (!PROVIDERS[id] || ['ollama', 'bundle'].includes(PROVIDERS[id].kind)) throw new Error('Onbekende aanbieder.');
  key = String(key || '').trim();
  if (/[^\x21-\x7e]/.test(key)) throw new Error('De sleutel bevat ongeldige tekens.');
  if (key) keys.set(id, key); else keys.delete(id);
  if (disk[id]?.key) { delete disk[id].key; store(); }
  if (key && save) { disk[id] = { ...disk[id], key: ps('[Console]::In.ReadToEnd().Trim() | ConvertTo-SecureString -AsPlainText -Force | ConvertFrom-SecureString', key) }; store(); }
}
export function setUrl(url) {
  url = String(url || '').trim().replace(/\/+$/, '');
  const u = new URL(url);
  if (u.username || u.password || u.search) throw new Error('Zet geen sleutel in het adres.');
  if (u.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) throw new Error('Gebruik https, of een adres op deze pc.');
  // Een sleutel hoort bij een adres: bij een ander adres vervalt hij.
  if (disk.custom?.url !== url) { keys.delete('custom'); disk.custom = { url }; store(); }
}
// Een eigen adres op deze pc is ook lokaal: dan het precieze schema sturen en de lokale aanpak gebruiken.
export const isLocal = id => id === 'bundel' ? members.some(m => isLocal(m.provider)) : !!PROVIDERS[id]?.local || (!!PROVIDERS[id]?.custom && /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/.test(disk.custom?.url || ''));
export const list = () => Object.entries(PROVIDERS).map(([id, x]) => ({ id, name: x.name, local: isLocal(id), custom: !!x.custom, bundle: id === 'bundel', url: x.custom ? disk.custom?.url || '' : x.url || '',
  hasKey: id === 'bundel' ? members.length > 0 : keys.has(id) || !!disk[id]?.key || !!process.env[x.env], source: keys.has(id) && !disk[id]?.key ? 'alleen deze sessie' : disk[id]?.key ? 'versleuteld bewaard' : process.env[x.env] ? 'uit ' + x.env : '' }));

function endpoint(id) {
  const x = PROVIDERS[id]; if (!x) throw new Error('Onbekende aanbieder.');
  const url = x.custom ? disk.custom?.url : x.url, key = getKey(id);
  if (!url) throw new Error('Vul eerst het adres van de aanbieder in.');
  if (!key && !x.local && !x.custom) throw new Error(`Vul eerst een API sleutel voor ${x.name} in.`);
  const headers = { 'content-type': 'application/json' };
  if (x.kind === 'anthropic') Object.assign(headers, { 'x-api-key': key, 'anthropic-version': '2023-06-01' });
  else if (key) headers.authorization = 'Bearer ' + key;
  return { x, url, key, headers };
}
const hide = (s, key) => (key ? s.split(key).join('***') : s).slice(0, 400);

export async function models(id) {
  if (id === 'bundel') return members.length ? [{ name: 'bundel', label: 'Bundel: ' + members.map(m => PROVIDERS[m.provider]?.name.replace(/ \(.*\)$/, '') + ' ' + m.model.split('/').pop()).join(', ') }] : [];
  if (id === 'ollama') {
    let j; try { j = await (await fetch(OLLAMA + '/api/tags')).json(); } catch { throw new Error('Ollama is niet bereikbaar. Start Ollama en ververs de pagina.'); }
    return j.models.filter(m => m.size > 1e6 && !/embed/i.test(m.name)).map(m => ({ name: m.name, gb: (m.size / 1e9).toFixed(1), small: /M$/.test(m.details?.parameter_size || '') || parseFloat(m.details?.parameter_size) < 1.5 }));
  }
  const { x, url, key, headers } = endpoint(id);
  let r; try { r = await fetch(url + '/models' + (x.kind === 'anthropic' ? '?limit=100' : ''), { headers, redirect: 'error', signal: AbortSignal.timeout(15000) }); } catch (e) { throw new Error(`${x.name} is niet bereikbaar.`); }
  if (r.status === 401 || r.status === 403) throw new Error(`${x.name} weigert de sleutel (${r.status}).`);
  if (r.status === 404) return [];  // geen modellenlijst: zelf typen
  if (!r.ok) throw new Error(`${x.name}: ${r.status} ${hide(await r.text(), key)}`);
  const j = await r.json(), arr = Array.isArray(j) ? j : j.data || j.models || [];
  return arr.map(m => String(m.id || m.name || '').replace(/^models\//, '')).filter(n => n && !/embed|whisper|tts|guard|moderation|dall-e|image|rerank|transcri|audio|realtime|veo|imagen|speech|\bocr\b/i.test(n)).sort().map(name => ({ name }));
}

// Kan dit model plaatjes of geluid aan? true of false als de aanbieder het zegt, null als het onbekend is.
const probed = new Map();  // uitkomst van een proef, zolang de app draait
const SEES = /claude|gpt-4o|gpt-4\.1|gpt-[5-9]|\bo[134]\b(?!-mini)|gemini|gemma-?[34]|llava|pixtral|[-_\/.\d]vl\b|vision|minicpm-?v|moondream|llama-?4|internvl|omni/i, HEARS = /gemini|voxtral|gemma-?3n|gpt-(4o-)?audio|audio-preview|qwen[\d.]*-omni/i;
export async function senses(provider, model, guess = false) {
  const no = { image: false, audio: false };
  if (provider === 'bundel') { const all = await Promise.all(members.map(m => senses(m.provider, m.model, true).catch(() => ({})))); return { image: all.some(a => a.image), audio: all.some(a => a.audio) }; }
  const quick = async (u, o = {}) => { try { const r = await fetch(u, { ...o, redirect: 'error', signal: AbortSignal.timeout(8000) }); return r.ok ? await r.json() : null; } catch { return null; } };
  if (provider === 'ollama') {
    const c = (await quick(OLLAMA + '/api/show', { method: 'POST', body: JSON.stringify({ model }) }))?.capabilities;
    return c ? { image: c.includes('vision'), audio: c.includes('audio') } : no;
  }
  const { x, url, headers } = endpoint(provider), found = { image: null, audio: null };
  if (isLocal(provider)) {
    const base = url.replace(/\/v1$/, ''), p = await quick(base + '/props', { headers });
    if (p?.modalities) return { image: !!p.modalities.vision, audio: !!p.modalities.audio };  // llama.cpp
    const l = provider === 'lmstudio' && await quick(base + '/api/v0/models/' + encodeURIComponent(model).replace(/%2F/g, '/'), { headers });
    if (l?.type) return { image: l.type === 'vlm', audio: false };
  }
  const j = await quick(url + '/models' + (x.kind === 'anthropic' ? '?limit=100' : ''), { headers }), m = (Array.isArray(j) ? j : j?.data || j?.models || []).find(m => String(m.id || m.name || '').replace(/^models\//, '') === model);
  const inp = m?.architecture?.input_modalities || m?.input_modalities, cap = m?.capabilities;
  if (Array.isArray(inp)) return { image: inp.includes('image'), audio: inp.includes('audio') };
  if (cap && !Array.isArray(cap)) { const b = v => typeof v === 'boolean' ? v : typeof v?.supported === 'boolean' ? v.supported : null; found.image = b(cap.vision ?? cap.image_input); found.audio = b(cap.audio); }
  if (x.kind === 'anthropic') found.audio = false;
  for (const [k, re] of [['image', SEES], ['audio', HEARS]]) found[k] ??= probed.get([provider, model, k].join('|')) ?? (re.test(model) ? guess || null : k === 'audio' ? false : null);
  return found;
}
// Onbekend: een keer een klein verzoek met het bestand erbij. Weigert de aanbieder dat, dan kan het model het niet.
export async function tryMedia(provider, model, media, signal) {
  const k = [provider, model, media.kind].join('|');
  try { for await (const c of chatOne({ provider, model, messages: [{ role: 'user', content: 'Reply with only: ok', media: [media] }], temp: 0, max: 16, signal })); probed.set(k, true); return true; }
  // Een limiet, een verkeerde sleutel of geen verbinding zegt niets over het model: die fout gewoon tonen.
  catch (e) { if (signal.aborted || !e.status) throw e; if (e.status < 500) probed.set(k, false); return false; }
}
// Bijlagen bij een bericht, in de vorm die de aanbieder verwacht.
const b64 = f => fs.readFileSync(f).toString('base64');
const plain = ({ media, ...m }) => m;
function withMedia(m, kind, provider) {
  if (!m.media?.length) return plain(m);
  if (kind === 'ollama') return { ...plain(m), images: m.media.map(f => b64(f.file)) };  // Ollama neemt ook wav via dit veld
  const part = f => kind === 'anthropic' ? { type: 'image', source: { type: 'base64', media_type: f.mime, data: b64(f.file) } }
    : f.kind === 'image' ? { type: 'image_url', image_url: { url: `data:${f.mime};base64,${b64(f.file)}` } }
    : { type: 'input_audio', input_audio: provider === 'mistral' ? b64(f.file) : { data: b64(f.file), format: 'wav' } };
  return { ...plain(m), content: [...m.media.map(part), { type: 'text', text: m.content }] };
}

const bare = s => JSON.parse(JSON.stringify(s, (k, v) => ['maxLength', 'minLength', 'maxItems', 'minItems'].includes(k) ? undefined : v));
// Cloudmodellen hebben geen gegarandeerde grammatica: hier zelf controleren.
export function fits(s, v) {
  if (s.anyOf) return s.anyOf.some(x => fits(x, v));
  if (s.enum && !s.enum.includes(v)) return false;
  if (s.type === 'object') return !!v && typeof v === 'object' && !Array.isArray(v) && (s.required || []).every(k => k in v) && Object.entries(s.properties || {}).every(([k, x]) => !(k in v) || fits(x, v[k]));
  if (s.type === 'array') return Array.isArray(v) && v.length >= (s.minItems || 0) && (v.length = Math.min(v.length, s.maxItems || 999), v.every(x => fits(s.items, x)));
  if (s.type === 'integer') return Number.isInteger(v);
  return s.type ? typeof v === s.type : true;
}
export function parseJson(out, schema) {
  // Eerst zonder iets weg te halen, zodat codeblokken binnen een antwoord blijven staan.
  const raw = out.replace(/<think>[\s\S]*?<\/think>/g, ''), t = raw.replace(/```(?:json)?/g, '');
  const cut = s => s.slice(s.indexOf('{'), s.lastIndexOf('}') + 1);
  const tries = [raw, cut(raw), t, cut(t)];
  for (const s of tries) { try { const v = JSON.parse(s); if (fits(schema, v)) return v; } catch {} }
  return null;
}

async function* lines(body) {
  const dec = new TextDecoder(); let buf = '';
  for await (const c of body) { buf += dec.decode(c, { stream: true }); const l = buf.split('\n'); buf = l.pop(); yield* l; }
  if (buf) yield buf;
}
export const tooLarge = (name, limit, need) => Object.assign(new Error(`${name}: dit verzoek is te groot voor je limiet van ${limit} tokens per minuut.`), { tooLarge: true, limit, need });
const quirks = new Map();  // wat een model niet aankan, een keer leren
const sleep = (ms, signal) => new Promise((res, rej) => { const t = setTimeout(res, ms); signal.addEventListener('abort', () => { clearTimeout(t); rej(signal.reason); }, { once: true }); });

export async function* chat(o) {
  if (o.provider !== 'bundel') { yield* chatOne(o); return; }
  if (!members.length) throw new Error('De bundel is leeg. Voeg bij Instellingen aanbieders toe.');
  // Zit er een plaatje of geluid bij, dan alleen de leden die dat aankunnen.
  const need = [...new Set(o.messages.flatMap(m => (m.media || []).map(f => f.kind)))], able = [];
  for (const m of members) { const c = need.length ? await senses(m.provider, m.model, true).catch(() => ({})) : {}; if (need.every(k => c[k])) able.push(m); }
  if (!able.length) throw new Error('Geen model in de bundel kan alle bijlagen tegelijk aan.');
  const now = Date.now(), free = able.filter(m => !(cool.get(tag(m)) > now));
  // Zitten ze allemaal in de wacht, probeer dan eerst de lid die het eerst weer mag.
  const order = free.length ? free : [...able].sort((a, b) => cool.get(tag(a)) - cool.get(tag(b)));
  let last;
  for (const [i, m] of order.entries()) {
    const more = i < order.length - 1; let started = false;
    try {
      for await (const c of chatOne({ ...o, provider: m.provider, model: m.model, quick: more })) { started = true; yield c; }
      cool.delete(tag(m)); return;
    } catch (e) {
      if (started || o.signal?.aborted) throw e;
      last = e;
      // Te groot is een eigenschap van dit verzoek, geen storing: geen wachttijd.
      if (!e.tooLarge) cool.set(tag(m), Date.now() + 1000 * (e.retryAfter || (/weigert/.test(e.message) ? 600 : 60)));
      if (more) o.note?.(`${PROVIDERS[m.provider].name} (${m.model}) lukte niet: ${e.message.slice(0, 160)} Verder met ${PROVIDERS[order[i + 1].provider].name} (${order[i + 1].model}).`);
    }
  }
  throw last;
}
async function* chatOne({ provider = 'ollama', model, messages, schema, temp, max, signal, note, quick }) {
  if (provider === 'ollama') {
    const r = await fetch(OLLAMA + '/api/chat', { method: 'POST', signal, body: JSON.stringify({ model, messages: messages.map(m => withMedia(m, 'ollama')), format: schema, stream: true, think: false, keep_alive: '15m', options: { num_ctx: NUM_CTX, temperature: temp, num_predict: max } }) });
    if (!r.ok) throw new Error('Ollama: ' + (await r.text()).slice(0, 300));
    for await (const l of lines(r.body)) if (l.trim()) {
      const j = JSON.parse(l); if (j.error) throw new Error('Ollama: ' + j.error);
      yield { s: j.message?.content || '', think: j.message?.thinking || '', stat: j.done ? { tokens: j.eval_count, tps: j.eval_duration ? Math.round(j.eval_count / j.eval_duration * 1e9) : 0 } : null };
    }
    return;
  }
  const { x, url, key, headers } = endpoint(provider), q = quirks.get(provider + model) || {};
  quirks.set(provider + model, q);
  const msgs = schema ? messages.map((m, i) => i ? m : { ...m, content: m.content + '\n\nReply with ONLY one JSON object, no other text, that fits this JSON schema:\n' + JSON.stringify(schema) }) : messages;
  let r, waits = 0;
  // Geleerde limiet per minuut: vraag niet meer antwoordruimte dan er past (de aanbieder telt die mee).
  const est = Math.ceil(JSON.stringify(msgs.map(plain)).length / 3) + msgs.flatMap(m => m.media || []).reduce((n, f) => n + (f.kind === 'image' ? 1600 : fs.statSync(f.file).size / 1000 | 0), 0);
  if (q.tpm) { const room = Math.floor(q.tpm * 0.92) - est; if (room < 700) throw tooLarge(x.name, q.tpm, est + max); max = Math.min(max, room); }
  for (let n = 0; ; n++) {
    let body, route;
    if (x.kind === 'anthropic') {
      route = '/messages';
      const merged = [];
      for (const m of msgs.filter(m => m.role !== 'system')) if (merged.at(-1)?.role === m.role) { const l = merged.at(-1); l.content += '\n\n' + m.content; if (m.media) l.media = [...(l.media || []), ...m.media]; } else merged.push({ ...m });
      body = { model, system: msgs.filter(m => m.role === 'system').map(m => m.content).join('\n'), messages: merged.map(m => withMedia(m, 'anthropic')), max_tokens: max, stream: true, ...(q.noTemp ? {} : { temperature: Math.min(temp, 1) }) };
    } else {
      route = '/chat/completions';
      body = { model, messages: msgs.map(m => withMedia(m, 'openai', provider)), stream: true, [q.newMax ? 'max_completion_tokens' : 'max_tokens']: max, ...(q.noTemp ? {} : { temperature: temp }), ...(q.noUsage ? {} : { stream_options: { include_usage: true } }) };
      if (schema && !q.noFormat) body.response_format = isLocal(provider) ? { type: 'json_schema', json_schema: { name: 'stap', schema: bare(schema) } } : { type: 'json_object' };
    }
    try { r = await fetch(url + route, { method: 'POST', headers, redirect: 'error', signal, body: JSON.stringify(body) }); }
    catch (e) { if (signal.aborted) throw e; throw new Error(`${x.name} is niet bereikbaar.`); }
    if (r.ok) break;
    const err = hide(await r.text(), key);
    // Groq keurt ongeldige JSON zelf af, of een aanroep van een ingebouwd gereedschap dat er niet is. Geef de mislukte tekst door: de motor herstelt of probeert opnieuw.
    if (/json_validate_failed|failed to validate json|tool choice is none|called a tool/i.test(err)) { let g = ''; try { g = JSON.parse(err).error?.failed_generation || ''; } catch {} yield { s: g }; return; }
    if (r.status === 401 || r.status === 403) throw new Error(`${x.name} weigert de sleutel of dit model (${r.status}): ${err}`);
    // Te groot voor de limiet per minuut: onthouden, en eerst minder antwoordruimte proberen.
    const big = err.match(/Limit (\d+), Requested (\d+)/i);
    if (big && (r.status === 413 || r.status === 429)) {
      q.tpm = +big[1]; const room = Math.floor(q.tpm * 0.92) - est;
      if (room >= 700 && room < max && n < 6) { max = room; continue; }
      throw tooLarge(x.name, q.tpm, +big[2]);
    }
    // Daglimiet: wachten heeft geen zin, zeg duidelijk hoe lang het duurt.
    const day = r.status === 429 && err.match(/per day[\s\S]*?try again in ((?:\d+h)?(?:\d+m)?(?:[\d.]+s)?)/i);
    if (day) throw Object.assign(new Error(`${x.name}: de daglimiet voor ${model} is bereikt. Weer beschikbaar over ${day[1].replace(/\.\d+s$/, 's').replace('h', ' uur ').replace('m', ' min ').replace(/(\d+)s$/, '$1 s').trim()}. Kies zolang een ander model.`), { retryAfter: (+(day[1].match(/(\d+)h/) || [0, 0])[1] * 3600) + (+(day[1].match(/(\d+)m/) || [0, 0])[1] * 60) + parseFloat(day[1].match(/([\d.]+)s/)?.[1] || 0) || 3600 });
    if ((r.status === 429 || r.status >= 500) && waits < 5) {
      const wait = Math.max(1, parseFloat(r.headers.get('retry-after')) || 2 ** ++waits); waits = Math.max(waits, n + 1);
      // In een bundel niet wachten: de volgende aanbieder neemt het over.
      if (quick) throw Object.assign(new Error(`${x.name}: ${r.status === 429 ? 'limiet bereikt' : 'storing ' + r.status}.`), { retryAfter: Math.min(3600, Math.max(wait, 30)) });
      if (wait <= 90) { note?.(`${x.name}: ${r.status === 429 ? 'limiet bereikt' : 'storing ' + r.status}, opnieuw over ${Math.ceil(wait)} s.`); await sleep(wait * 1000, signal); continue; }
    }
    if ((r.status === 400 || r.status === 422) && n < 6) {
      if (/max_completion_tokens/i.test(err) && !q.newMax) { q.newMax = true; continue; }
      if (/temperature/i.test(err) && !q.noTemp) { q.noTemp = true; continue; }
      if (/stream_options|include_usage/i.test(err) && !q.noUsage) { q.noUsage = true; continue; }
      if (/response_format|json/i.test(err) && !q.noFormat && schema) { q.noFormat = true; continue; }
      if (!q.noFormat && schema) { q.noFormat = true; continue; }
    }
    throw Object.assign(new Error(`${x.name}: ${r.status} ${err}`), { status: r.status });
  }
  const t0 = Date.now(); let tokens = 0, pieces = 0;
  for await (const l of lines(r.body)) {
    if (!l.startsWith('data:')) continue;
    const d = l.slice(5).trim(); if (d === '[DONE]') break;
    let j; try { j = JSON.parse(d); } catch { continue; }
    if (j.error && /json_validate_failed|failed to validate json|tool choice is none|called a tool/i.test(JSON.stringify(j.error))) { yield { s: j.error.failed_generation || '' }; break; }
    // Strata dwingt het formaat niet af maar keurt het achteraf, en gooit bij een foutje het hele antwoord weg. Vraag voortaan zonder die controle: de motor herstelt de JSON zelf.
    if (j.error && schema && !q.noFormat && !pieces && /did not return valid json|failed the json schema|structured output/i.test(JSON.stringify(j.error))) { q.noFormat = true; yield* chatOne({ provider, model, messages, schema, temp, max, signal, note, quick }); return; }
    if (j.error) throw new Error(`${x.name}: ${hide(j.error.message || JSON.stringify(j.error), key)}`);
    let s = '', think = '';
    if (x.kind === 'anthropic') { s = j.delta?.text || ''; think = j.delta?.thinking || ''; tokens = j.usage?.output_tokens || tokens; }
    else { const c = j.choices?.[0]?.delta || {}; s = typeof c.content === 'string' ? c.content : ''; think = c.reasoning_content || c.reasoning || ''; if (typeof think !== 'string') think = ''; tokens = j.usage?.completion_tokens || j.x_groq?.usage?.completion_tokens || tokens; }
    if (s || think) { pieces++; yield { s, think }; }
  }
  tokens ||= pieces;
  yield { s: '', stat: { tokens, tps: Math.round(tokens / Math.max(0.05, (Date.now() - t0) / 1000)) } };
}
