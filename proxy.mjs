// Tussenlaag: opencode (OpenAI API) <-> proxy <-> Ollama. Geen dependencies.
// Kern: de grammatica dwingt geldige acties af, en "antwoord" bestaat pas als keuze
// nadat het werk aantoonbaar is gebeurd.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const env = process.env;
const PORT = +(env.PORT || 4141);
const OLLAMA = env.OLLAMA_URL || 'http://127.0.0.1:11434';
const NUM_CTX = +(env.NUM_CTX || 8192);
const TOOLS = (env.TOOLS || 'read,write,edit,glob,grep,bash').split(',');
const MAX_RETRY = 3;
const MAX_STEPS = +(env.MAX_STEPS || 30);
const DEBUG = env.DEBUG === '1';
const log = (...a) => DEBUG && console.error(...a);

const DESC = {
  read: 'Show the content of a file.',
  write: 'Create a file, or fully overwrite it. content is the complete file text.',
  edit: 'Replace oldString by newString in an existing file. oldString must be copied exactly from the file. read it first.',
  glob: 'Find files by name pattern, e.g. **/*.py',
  grep: 'Search text inside files with a regex.',
  bash: 'Run a shell command, e.g. to run a program or tests.',
};
const KEEP = { read: ['filePath'], bash: ['command'], edit: ['filePath', 'oldString', 'newString'], grep: ['pattern', 'path'] };
const MUTATING = new Set(['write', 'edit']);
const READONLY_CMD = /^\s*(ls|dir|cat|type|echo [^>]*$|pwd|head|tail|find|grep|rg|which|where|git (status|log|diff|show)|get-childitem|get-content)\b/i;

const text = c => typeof c === 'string' ? c : Array.isArray(c) ? c.map(p => p.text || '').join('\n') : '';
const clip = (s, n) => s.length <= n ? s : s.slice(0, n * 0.65 | 0) + `\n...[${s.length - n} chars omitted]...\n` + s.slice(-(n * 0.35 | 0));

export function failed(result) {
  return /^\s*(<?error|file not found|could not find|no such file|the user rejected|permission denied|.*(not permitted|prevents you from))/i.test(result)
    || /command not found|is not recognized|Traceback \(most recent call last\)|exit(ed)?( with)?( code)?:? [1-9]\d*/i.test(result);
}

// Wat is er sinds het laatste echte gebruikersbericht aantoonbaar gebeurd?
export function ledger(messages) {
  let start = 0;
  messages.forEach((m, i) => { if (m.role === 'user') start = i; });
  const results = new Map(messages.filter(m => m.role === 'tool').map(m => [m.tool_call_id, text(m.content)]));
  const calls = [];
  for (const m of messages.slice(start)) for (const c of m.tool_calls || []) {
    let args = {}; try { args = JSON.parse(c.function.arguments); } catch {}
    const result = results.get(c.id) ?? '';
    calls.push({ name: c.function.name, args, result, ok: !failed(result) });
  }
  const did = c => c.ok && (MUTATING.has(c.name) || (c.name === 'bash' && !READONLY_CMD.test(c.args.command || '')));
  return { calls, changes: calls.filter(did), inspected: calls.some(c => c.ok), ran: calls.some(c => c.name === 'bash' && c.result && !/rejected permission|prevents you from|user rejected/i.test(c.result)), errors: calls.filter(c => !c.ok).length };
}

export function actionSchema(tools, allowAnswer, allowGiveUp) {
  const variant = (name, params) => ({
    type: 'object',
    properties: { thought: { type: 'string', maxLength: 240 }, action: { type: 'string', enum: [name] }, args: params },
    required: ['thought', 'action', 'args'], additionalProperties: false,
  });
  const v = tools.map(t => variant(t.name, t.parameters));
  const say = { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false };
  if (allowAnswer) v.push(variant('answer', say));
  if (allowGiveUp) v.push(variant('give_up', say));
  return { anyOf: v };
}

function slimTools(tools) {
  return tools.map(t => t.function).filter(t => TOOLS.includes(t.name)).map(t => {
    const keep = KEEP[t.name], props = {};
    for (const [k, p] of Object.entries(t.parameters?.properties || {})) {
      if (keep ? !keep.includes(k) : (DESC[t.name] && !(t.parameters.required || []).includes(k))) continue;
      const { description, $schema, minLength, ...rest } = p; props[k] = rest;
    }
    // filePath eerst: dan kiest het model het doel voordat het inhoud schrijft
    const order = Object.keys(props).sort((a, b) => (b === 'filePath') - (a === 'filePath'));
    return { name: t.name, description: DESC[t.name] || (t.description || '').slice(0, 200),
      parameters: { type: 'object', properties: Object.fromEntries(order.map(k => [k, props[k]])),
        required: (t.parameters.required || []).filter(k => k in props), additionalProperties: false } };
  });
}

function systemPrompt(sys, tools, cwd) {
  const rules = [...sys.matchAll(/Instructions from: [^\n]*\n([\s\S]*?)(?=\nInstructions from: |\nSkills provide|$)/g)].map(m => m[1].trim()).join('\n');
  let files = []; try { files = fs.readdirSync(cwd).filter(f => !['node_modules', '.git', 'opencode.json'].includes(f)).slice(0, 40); } catch {}
  return `You are a coding agent. Always use relative paths, e.g. src/a.py.
Files in the working directory: ${files.join(', ') || '(empty)'}
Reply with ONE JSON object: {"thought": short reason, "action": name, "args": {...}}. Afterwards you get the real RESULT.
Actions:
${tools.map(t => `- ${t.name}(${Object.keys(t.parameters.properties).join(', ')}): ${t.description}`).join('\n')}
- answer(text): final reply to the user, in the user's language.
Rules: general knowledge questions: answer from your own knowledge. About files and output: only state facts you saw in a RESULT. Never invent file contents or output. Copy names, values and literal text from the user character by character, never translate them. Do one small step at a time. Do exactly what was asked, nothing extra. After an error, change your approach.
${rules ? 'Project rules:\n' + clip(rules, 2500) : ''}`;
}

// Het model ziet alleen relatieve paden: Windowspaden met backslashes gaan mis bij kleine modellen.
const rel = (s, cwd) => s.split(cwd + path.sep).join('').split(cwd.replace(/\\/g, '/') + '/').join('');
const relArgs = (a, cwd) => a.filePath ? { ...a, filePath: path.relative(cwd, path.resolve(cwd, a.filePath)).replace(/\\/g, '/') || '.' } : a;

function showResult(call, result, cwd) {
  let t = rel(result, cwd);
  if (call?.name === 'read') t = t.replace(/^<path>.*<\/path>\n?|^<type>.*<\/type>\n?|^<\/?content>\n?|^\(End of file.*\n?/gm, '').replace(/^\s*\d+: ?/gm, '');
  if (call?.name === 'glob') t = t.replace(/\\/g, '/');
  if (call?.name === 'grep') t = t.replace(/^\S.*:$/gm, l => l.replace(/\\/g, '/'));
  // Na een wijziging: laat zien wat er nu echt op schijf staat.
  if (call && MUTATING.has(call.name) && !failed(result)) {
    try { t += '\nThe file now contains:\n' + clip(fs.readFileSync(path.resolve(cwd, call.args.filePath), 'utf8'), 2500); } catch {}
  }
  if (failed(result)) t = 'FAILED: ' + t;
  return t;
}

function convert(messages, cwd) {
  const calls = new Map(), out = [];
  const lastTools = messages.filter(m => m.role === 'tool').slice(-3);
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'tool') out.push({ role: 'user', content: `RESULT of ${calls.get(m.tool_call_id)?.name}:\n${clip(showResult(calls.get(m.tool_call_id), text(m.content), cwd), lastTools.includes(m) ? 6000 : 600) || '(no output)'}` });
    else if (m.role === 'assistant') {
      for (const c of m.tool_calls || []) {
        let args = {}; try { args = JSON.parse(c.function.arguments); } catch {}
        calls.set(c.id, { name: c.function.name, args });
        out.push({ role: 'assistant', content: JSON.stringify({ thought: '', action: c.function.name, args: relArgs(args, cwd) }) });
      }
      if (!m.tool_calls?.length && text(m.content)) out.push({ role: 'assistant', content: JSON.stringify({ thought: '', action: 'answer', args: { text: text(m.content) } }) });
    } else out.push({ role: 'user', content: clip(text(m.content), 8000) });
  }
  return out;
}

// Nooit stil laten afkappen door Ollama: zelf het oudste weggooien, de opdracht blijft staan.
export function fit(system, msgs, task) {
  const budget = Math.max(2000, (NUM_CTX - 2000) * 3 - system.length);
  const kept = []; let used = task.length;
  for (let i = msgs.length - 1; i >= 0; i--) {
    used += msgs[i].content.length;
    if (used > budget && kept.length) break;
    kept.unshift(msgs[i]);
  }
  if (!kept.some(m => m.content === task)) kept.unshift({ role: 'user', content: task });
  return [{ role: 'system', content: system }, ...kept];
}

async function ollama(model, messages, format, signal, opts = {}) {
  const r = await fetch(OLLAMA + '/api/chat', { method: 'POST', signal, body: JSON.stringify({
    model, messages, format, stream: false, think: false, keep_alive: '15m',
    options: { num_ctx: NUM_CTX, temperature: 0.1, num_predict: 2000, ...opts } }) });
  const j = await r.json();
  if (j.error) throw new Error('Ollama: ' + j.error);
  return j;
}

const intents = new Map();
async function classify(model, task, signal) {
  const key = model + task;
  if (intents.has(key)) return intents.get(key);
  const j = await ollama(model, [{ role: 'system', content: `Classify the user message for a coding agent.
"change": user wants something created, edited, fixed, renamed, deleted or installed.
"run": user only wants a command, program or test executed.
"inspect": user asks about files, code or this project, so files must be read first.
"chat": greeting, general knowledge or opinion; no files involved.
Examples: "maak a.txt" change. "fix the bug in x.py" change. "run the tests" run. "voer x.py uit" run. "wat doet main.py?" inspect. "which port is in the config?" inspect. "hoi" chat. "what is a closure?" chat. "wie schreef Hamlet?" chat. "hoeveel is 12 keer 3?" chat.` },
    { role: 'user', content: clip(task, 2000) }],
    { type: 'object', properties: { kind: { type: 'string', enum: ['change', 'run', 'inspect', 'chat'] } }, required: ['kind'] }, signal, { temperature: 0, num_predict: 30 });
  let kind = 'inspect'; try { kind = JSON.parse(j.message.content).kind; } catch {}
  intents.set(key, kind); if (intents.size > 500) intents.delete(intents.keys().next().value);
  return kind;
}

const norm = s => s.split(/\r?\n/).map(l => l.trim());
// Spatiefouten in oldString herstellen, alleen als er precies een plek past.
export function repairOld(file, old) {
  if (file.split(old).length === 2) return old;
  if (file.includes(old)) return null;
  const lines = file.split('\n'), want = norm(old.replace(/^\n+|\s+$/g, '')), hits = [];
  if (!want.join('')) return null;
  for (let i = 0; i + want.length <= lines.length; i++)
    if (want.every((w, j) => lines[i + j].trim() === w)) hits.push(lines.slice(i, i + want.length).join('\n').replace(/\r$/, ''));
  return hits.length === 1 ? hits[0] : null;
}

const stripNumbers = s => {
  const l = s.split('\n').filter(x => x.trim());
  return l.length > 1 && l.every((x, i) => new RegExp('^\\s*' + (parseInt(l[0]) + i) + ': ?').test(x)) ? s.replace(/^\s*\d+: ?/gm, '') : s;
};

// Syntaxfouten weigeren voordat ze op schijf komen. Alleen als de controle beschikbaar is.
export function syntaxError(file, src) {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.json') { try { JSON.parse(src); return null; } catch (e) { return e.message; } }
  if (ext === '.py') {
    const r = spawnSync('python', ['-I', '-c', 'import ast,sys\ntry: ast.parse(sys.stdin.buffer.read())\nexcept SyntaxError as e: print(e); sys.exit(3)'], { input: src, encoding: 'utf8', timeout: 5000, windowsHide: true });
    return r.status === 3 ? r.stdout.trim() : null;
  }
  return null;
}

// Geeft null als de actie mag, anders een foutuitleg voor het model.
export function check(act, tools, led, cwd) {
  const { action, args } = act;
  if (action === 'answer' || action === 'give_up') return args?.text?.trim() ? null : 'args.text is empty.';
  const t = tools.find(t => t.name === action);
  if (!t) return `Unknown action ${action}.`;
  for (const k of t.parameters.required) if (args?.[k] === undefined || (args[k] === '' && !['newString', 'content'].includes(k))) return `args.${k} is missing or empty.`;
  for (const k of ['content', 'oldString', 'newString']) if (typeof args[k] === 'string') args[k] = stripNumbers(args[k]);
  // Dubbel ge-escapete regels: wel letterlijke \n, geen enkele echte regel.
  if (action === 'write' && !args.content.includes('\n') && /\\n/.test(args.content)) {
    const fixed = args.content.replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\"/g, '"');
    if (!syntaxError(args.filePath, fixed)) args.content = fixed;
  }
  if (action === 'bash') args.command = args.command.replace(/\\\\+/g, '\\');
  if (args.filePath) args.filePath = path.resolve(cwd, args.filePath.replace(/\\+/g, '/'));
  const p = args.filePath, exists = p && fs.existsSync(p);
  if ((action === 'read' || action === 'edit') && !exists) {
    let near = []; try { near = fs.readdirSync(fs.existsSync(path.dirname(p)) ? path.dirname(p) : cwd).slice(0, 40); } catch {}
    return `${p} does not exist. Files that do exist: ${near.join(', ') || '(none)'}`;
  }
  const seen = led.calls.some(c => c.ok && ['read', 'write', 'edit'].includes(c.name) && path.resolve(cwd, c.args.filePath || '') === p);
  if (action === 'edit') {
    if (!seen) return `You have not read ${p} yet. Use read first.`;
    if (args.oldString === args.newString) return 'oldString and newString are identical.';
    const src = fs.readFileSync(p, 'utf8'), old = repairOld(src, args.oldString);
    if (old === null) return 'oldString does not occur exactly once in the file. The file is:\n' + clip(src, 3000);
    if (old !== args.oldString) {
      // inspringing van de eerste regel overnemen als het model die liet vallen
      const pad = old.match(/^\s*/)[0], had = args.oldString.match(/^[ \t]*/)[0];
      if (pad.startsWith(had)) args.newString = args.newString.split('\n').map(l => l.trim() ? pad.slice(had.length) + l : l).join('\n');
      args.oldString = old;
    }
  }
  if (action === 'write' && exists && !seen) return `${p} already exists. Use read first, so you do not destroy its content.`;
  if (MUTATING.has(action)) {
    const old = exists ? fs.readFileSync(p, 'utf8') : null;
    const now = action === 'write' ? args.content : args.replaceAll ? old.split(args.oldString).join(args.newString) : old.replace(args.oldString, () => args.newString);
    if (old !== null && now === old) return 'This would change nothing, the file already has this content.';
    const bad = (old === null || !syntaxError(p, old)) && syntaxError(p, now);
    if (bad) return `The result would be broken (${bad}). Correct it. ${action === 'edit' ? 'Include whole lines in oldString and newString.' : ''}`;
  }
  const sig = JSON.stringify([action, args]);
  const lastChange = led.calls.findLastIndex(c => led.changes.includes(c));
  const dup = led.calls.findLastIndex(c => {
    const a = { ...c.args }; if (a.filePath) a.filePath = path.resolve(cwd, a.filePath);
    return JSON.stringify([c.name, a]) === sig;
  });
  if (dup >= 0 && (dup >= lastChange)) return 'You already did exactly this; the RESULT is above. Take the next step, or answer if the task is complete.';
  return null;
}

// Bestanden die de gebruiker noemt maar die niet bestaan: als feit meegeven, niet laten gokken.
export function missingFiles(task, cwd) {
  const named = [...new Set(task.match(/[\w./\\-]*\w\.[a-z][a-z0-9]{0,5}\b/gi) || [])].filter(f => !/^https?|^www\.|\/\//.test(f));
  if (!named.length) return [];
  const all = new Set(); let n = 0;
  const walk = (d, depth) => { try { for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    if (n++ > 20000 || e.name === 'node_modules' || e.name === '.git') continue;
    if (e.isDirectory()) { if (depth < 6) walk(path.join(d, e.name), depth + 1); } else all.add(e.name.toLowerCase());
  } } catch {} };
  walk(cwd, 0);
  return n > 20000 ? [] : named.filter(f => !all.has(path.basename(f.replace(/\\/g, '/')).toLowerCase()) && !fs.existsSync(path.resolve(cwd, f)));
}

const FAKE = /\b(ik heb|i have|i've|i)\b[^.]{0,60}\b(gemaakt|aangemaakt|aangepast|gewijzigd|geschreven|verwijderd|uitgevoerd|created|updated|modified|written|deleted|executed|ran)\b/i;

export async function decide(body, signal) {
  const sys = body.messages.filter(m => m.role === 'system').map(m => text(m.content)).join('\n');
  const cwd = sys.match(/Working directory: (.+)/)?.[1].trim() || process.cwd();
  const task = clip(text(body.messages.findLast(m => m.role === 'user')?.content), 8000);
  const tools = slimTools(body.tools);
  const led = ledger(body.messages);
  const kind = await classify(body.model, task, signal);
  const giveUp = led.errors >= 3 || led.calls.length >= MAX_STEPS;
  let answerOk = kind === 'chat' || (kind === 'inspect' && led.inspected) || (kind === 'run' && led.ran) || (kind === 'change' && led.changes.length > 0);
  const missing = kind === 'chat' ? [] : missingFiles(task, cwd);
  if (missing.length && kind === 'inspect') answerOk = true;
  const usable = led.calls.length >= MAX_STEPS ? [] : tools;
  const msgs = fit(systemPrompt(sys, tools, cwd), convert(body.messages, cwd), task);
  if (missing.length) msgs.push({ role: 'user', content: 'FACT checked on disk: ' + missing.join(', ') + ' does not exist. ' + (kind === 'inspect' ? 'Tell the user this. Do not use another file in its place.' : 'Create it only if the task asks for that.') });
  let usage = { prompt_tokens: 0, completion_tokens: 0 }, why = '';
  for (let i = 0; i <= MAX_RETRY; i++) {
    const j = await ollama(body.model, msgs, actionSchema(usable, answerOk, giveUp || (i === MAX_RETRY)), signal, { temperature: [0.1, 0.4, 0.7, 0.9][i] });
    usage.prompt_tokens += j.prompt_eval_count || 0; usage.completion_tokens += j.eval_count || 0;
    let act; try { act = JSON.parse(j.message.content); } catch { why = j.done_reason === 'length' ? 'Output was too long. Do a smaller step.' : 'Invalid JSON.'; }
    log(kind, 'answerOk=' + answerOk, j.message.content.slice(0, 400));
    if (act) {
      why = check(act, tools, led, cwd);
      if (!why && act.action === 'answer' && kind !== 'chat' && !led.changes.length && FAKE.test(act.args.text)) why = 'You claim to have done something, but no change happened. Report only what the RESULTs show, or take the action now.';
      if (!why && kind === 'change' && i < 2) {
        // Door de gebruiker genoemde bestanden moeten letterlijk zo heten en er uiteindelijk zijn.
        if (act.action === 'answer' && missing.length && !/verwijder|wis|delete|remove|hernoem|rename|verplaats|move/i.test(task)) why = `Not finished: ${missing.join(', ')} still does not exist.`;
        else if (act.action === 'write' && missing.length && !fs.existsSync(act.args.filePath) && !task.includes(path.basename(act.args.filePath))) why = `The user named ${missing.join(', ')}, not ${path.basename(act.args.filePath)}. Use the exact name.`;
        else if (act.action === 'write' && /\.(txt|md)$/i.test(act.args.filePath) && act.args.content.length < 200 && !i) {
          const odd = (act.args.content.match(/[\p{L}\d]+/gu) || []).filter(w => !task.toLowerCase().includes(w.toLowerCase()));
          if (odd.length) why = `The words "${odd.slice(0, 5).join(' ')}" are not in the user's message. If the user gave literal text, copy it exactly without translating: ${task.slice(0, 300)}. If you had to compose the text yourself, repeat the same action.`;
        }
      }
      if (!why) return { act, usage, led, kind };
    }
    // Uitweg bij verkeerde indeling: antwoorden mag, de voettekst toont dan dat er niets is uitgevoerd.
    if (why.startsWith('You already did') && led.inspected) answerOk = true;
    log('  afgekeurd:', why.slice(0, 200));
    msgs.push({ role: 'assistant', content: j.message.content.slice(0, 1500) }, { role: 'user', content: 'REJECTED, nothing was executed: ' + why });
  }
  return { act: { action: 'give_up', args: { text: 'Het model kwam niet tot een geldige stap. Laatste reden: ' + why } }, usage, led, kind };
}

function finalText({ act, led, kind }) {
  let t = act.args.text;
  if (act.action === 'give_up') t = '[NIET AFGEROND] ' + t;
  if (kind === 'change' || kind === 'run' || led.changes.length) t += '\n\n[Echt uitgevoerd: ' + (led.calls.filter(c => led.changes.includes(c) || (c.name === 'bash' && led.ran)).map(c => c.name + ' ' + (c.args.filePath ? path.basename(c.args.filePath) : clip(c.args.command || '', 80)) + (c.ok ? '' : ' (met fout)')).join('; ') || 'niets') + ']';
  return t;
}

const server = http.createServer(async (req, res) => {
  const json = (o, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  try {
    if (req.url.startsWith('/v1/models')) {
      const t = await (await fetch(OLLAMA + '/api/tags')).json();
      return json({ object: 'list', data: t.models.map(m => ({ id: m.name, object: 'model' })) });
    }
    if (req.method !== 'POST' || !req.url.startsWith('/v1/chat/completions')) return json({ error: { message: 'not found' } }, 404);
    let raw = ''; req.setEncoding('utf8'); for await (const d of req) raw += d;
    const body = JSON.parse(raw), ac = new AbortController();
    res.on('close', () => ac.abort());
    const base = { id: 'c' + Date.now(), created: Date.now() / 1000 | 0, model: body.model };
    let beat;
    if (body.stream) { res.writeHead(200, { 'content-type': 'text/event-stream' }); beat = setInterval(() => res.write(': wacht\n\n'), 5000); }
    let message, usage, finish = 'stop', error;
    try {
      if (body.tools?.length) {
        const d = await decide(body, ac.signal); usage = d.usage;
        if (d.act.action === 'answer' || d.act.action === 'give_up') message = { role: 'assistant', content: finalText(d) };
        else {
          finish = 'tool_calls';
          message = { role: 'assistant', content: null, tool_calls: [{ index: 0, id: 'call_' + Math.random().toString(36).slice(2), type: 'function', function: { name: d.act.action, arguments: JSON.stringify(d.act.args) } }] };
        }
      } else {
        const s = body.messages.filter(m => m.role === 'system').map(m => text(m.content)).join('\n');
        const plain = body.messages.filter(m => m.role !== 'system').map(m => ({ role: m.role === 'tool' ? 'user' : m.role, content: text(m.content) }));
        const j = await ollama(body.model, fit(clip(s, 6000), plain, plain.at(-1)?.content || ''), undefined, ac.signal, { num_predict: Math.min(body.max_tokens || 1500, 1500) });
        message = { role: 'assistant', content: j.message.content };
        usage = { prompt_tokens: j.prompt_eval_count || 0, completion_tokens: j.eval_count || 0 };
      }
    } catch (e) { error = e; }
    clearInterval(beat);
    if (ac.signal.aborted) return;
    if (error) {
      console.error(error.message);
      if (!body.stream) return json({ error: { message: error.message } }, 502);
      return res.end(`data: ${JSON.stringify({ error: { message: error.message } })}\n\n`);
    }
    usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
    if (!body.stream) return json({ ...base, object: 'chat.completion', choices: [{ index: 0, message, finish_reason: finish }], usage });
    const send = o => res.write(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', ...o })}\n\n`);
    send({ choices: [{ index: 0, delta: message, finish_reason: null }] });
    send({ choices: [{ index: 0, delta: {}, finish_reason: finish }], usage });
    res.end('data: [DONE]\n\n');
  } catch (e) { if (!res.headersSent) json({ error: { message: e.message } }, 500); else res.end(); }
});
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  server.listen(PORT, '127.0.0.1', () => console.log(`Proxy op http://127.0.0.1:${PORT}/v1 (context ${NUM_CTX})`));
