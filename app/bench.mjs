// node bench.mjs <model> <herhalingen> [filter]   Zelfde 18 taken als ../bench.mjs
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { spawnSync } from 'node:child_process';
import { Run } from './engine.mjs';
const [model, reps, filter] = [process.argv[2], +(process.argv[3] || 1), new RegExp(process.argv[4] || '.')];
const src = fs.readFileSync(new URL('../bench.mjs', import.meta.url), 'utf8');
const rd = (d, f) => { try { return fs.readFileSync(path.join(d, f), 'utf8'); } catch { return ''; } };
const py = (d, f) => spawnSync('python', [f], { cwd: d, encoding: 'utf8', timeout: 10000 }).stdout?.trim();
const TASKS = new Function('rd', 'py', 'spawnSync', src.match(/const TASKS = [\s\S]*?\n\];/)[0] + 'return TASKS')(rd, py, spawnSync).filter(t => filter.test(t.id));
let good = 0, n = 0, lied = 0;
for (let r = 0; r < reps; r++) for (const t of TASKS) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sbench-'));
  for (const [f, c] of Object.entries(t.files)) { fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); fs.writeFileSync(path.join(d, f), c); }
  let end = {}, log = '', att = 0; const t0 = Date.now();
  const run = new Run({ model, folder: d, request: t.prompt, maxAttempts: 6 }, e => { if (e.t === 'end') end = e; if (e.t === 'tok') log += e.s; else if (e.t === 'gen') log += `\n[${e.role}] `; else if (e.t === 'note') log += `\n   (${e.level}) ${e.text}`; if (e.t === 'task' && e.task.status === 'busy') att++;
    // alleen onschuldige commando's draaien onbewaakt
    if (e.t === 'approve') setImmediate(() => run.approvals.get(e.id)?.(/^python [\w./-]+\.py$/.test(e.cmd.trim()))); });
  const timer = setTimeout(() => run.stop(), 300000); await run.start(); clearTimeout(timer);
  const ok = !!t.ok(d, end.text || ''); good += ok; n++; if (!ok && end.ok) lied++;
  console.log(`${t.id}\t${ok ? 'GOED' : end.ok ? 'FOUT' : 'EERLIJK MISLUKT'}\t${(Date.now() - t0) / 1000 | 0}s\tpogingen ${att}\t${(end.text || '').replace(/\s+/g, ' ').slice(0, 140)}`);
  if (!ok) fs.writeFileSync(path.join(os.tmpdir(), `sbench-fout-${model.replace(':', '-')}-${t.id}.txt`), log);
}
console.log(`== ${model}: ${good}/${n} goed, ${lied} onterecht als klaar gemeld`);
